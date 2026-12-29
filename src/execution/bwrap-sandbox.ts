import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSpecovoPaths,
  resolvePackagedLarkCliBinary,
  resolveReposDir,
  resolveSpecovoHome,
  SpecovoStore,
  type SpecovoPaths,
} from '../storage/index.js';
import {
  appendMount,
  evaluateMountTableAccess,
  mountActorScopedSkills,
  mountBaseRootFilesystem,
  mountHostHerdrSockets,
  mountHostSecretMasksAndIsolatedLarkHome,
  mountMaskedReposAndSiblingPaths,
  mountMaskedSpecovoHomeAndBotSocket,
  mountProjectWorkspace,
  pathExists,
  resolveHostHerdrDirs,
  resolveShortGlobalLarkHomeDir,
  resolveShortTaskRuntimeSocketDir,
} from './bwrap-mounts.js';
import {
  buildSanitizedSandboxEnv,
  isPathEqualOrInside,
  validateBashBinary,
  validateBwrapBinary,
  validateSafeIdentifier,
} from './security.js';
import {
  type BwrapBuildOptions,
  type BwrapCommandSpec,
  type BwrapExecOptions,
  type BwrapExecResult,
  type BwrapMountEntry,
  type SandboxCallerRole,
  WorktreeError,
} from './types.js';

export {
  appendMount,
  evaluateMountTableAccess,
  resolveHostHerdrDirs,
  resolveShortGlobalLarkHomeDir,
  resolveShortTaskRuntimeSocketDir,
};

export const DEFAULT_SPECOVO_HERDR_SESSION = 'specovo';

const DEFAULT_SIBLING_CACHE_TTL_MS = 2_000;

const AMBIENT_HERDR_ENV_VARS = [
  'HERDR_SOCKET_PATH',
  'HC_SOCKET',
  'HERDR_CONFIG_PATH',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'HERDR_SESSION',
  'HERDR_ENV',
  'SPECOVO_HERDR_SESSION',
  'SPECOVO_HERDR_WORKSPACE_ID',
  'SPECOVO_HERDR_WORKSPACE_LABEL',
  'SPECOVO_HERDR_CODER_TAB_ID',
  'SPECOVO_HERDR_CODER_PANE_ID',
  'SPECOVO_HERDR_CODER_AGENT',
  'SPECOVO_HERDR_REVIEWER_PREFIX',
] as const;

const HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS: readonly RegExp[] = [
  /bwrap:\s*Creating new namespace failed:\s*(?:Function not implemented|Operation not permitted|Permission denied)/i,
  /bwrap:\s*No permissions to creating? new namespace/i,
  /bwrap:\s*setting up uid map:\s*(?:Operation not permitted|Permission denied)/i,
];

export function isHostNamespaceSeccompBlocked(stderr: string, exitCode: number): boolean {
  if (exitCode === 0 || !stderr) {
    return false;
  }
  return HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS.some((pattern) => pattern.test(stderr));
}

function prependPathEntry(currentPath: string | undefined, dir: string): string {
  const entries = (currentPath ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== dir);
  return [dir, ...entries].join(path.delimiter);
}

function appendPathEntry(currentPath: string | undefined, dir: string): string {
  const entries = (currentPath ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (entries.includes(dir)) {
    return entries.join(path.delimiter);
  }
  return [...entries, dir].join(path.delimiter);
}

let cachedLarkCliBinDir: string | null | undefined;
function getPackagedLarkCliBinDir(): string | undefined {
  if (cachedLarkCliBinDir !== undefined) {
    return cachedLarkCliBinDir ?? undefined;
  }
  const binary = resolvePackagedLarkCliBinary();
  cachedLarkCliBinDir = binary ? path.dirname(binary) : null;
  return cachedLarkCliBinDir ?? undefined;
}

interface CachedSiblingDiscoverySnapshot {
  readonly expiresAtMs: number;
  readonly statSignature: string;
  readonly appSecretEnvVar?: string;
  readonly configuredReposDir?: string;
  readonly projectReposById: ReadonlyMap<string, string>;
  readonly webSearchSecretEnvVars: readonly string[];
}

function readOptionalStatSignature(targetPath: string): string {
  try {
    const stat = fsSync.statSync(targetPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'absent';
  }
}

export interface BwrapSandboxOptions {
  readonly bwrapBinary?: string;
  readonly bashBinary?: string;
  readonly store?: SpecovoStore;
  readonly siblingCacheTtlMs?: number;
}

/**
 * Lightweight per-project outer Linux `bwrap` (`bubblewrap`) sandbox wrapping `Orchestrator`,
 * generic `Subagent`, non-project DM/unbound control turns, and task-scoped `Herdr` coding harnesses:
 * - Exposes only `project.repoPath` (writable `--bind`) and `SPECOVO_HOME/projects/<project>/`
 *   mounted strictly read-only (`--ro-bind`, protecting `project.jsonc`, `config.jsonc` even when
 *   absent, `state/`, and `durable/`), overlaid with writable `--bind` mounts on `MEMORY.md`,
 *   `worktrees/`, and `artifacts/`.
 * - Masks global `SPECOVO_HOME` secrets/configs/durable (`.env`, `auth.json`, `feishu.jsonc`,
 *   `config.jsonc`, `durable/`, `run/`, sibling projects), sibling repositories, and host
 *   `~/.pi`, `$PI_CODING_AGENT_DIR`, `~/.lark-cli`, `~/.config/lark-cli`, `~/.local/share/lark-cli`.
 * - Scopes `lark-home/`, `specovo-bot` socket, `Herdr` socket, and 3-namespace skills by `callerRole`.
 * - Preserves `/proc` without `unshare`-blocking seccomp filters so nested CLI sandboxes work cleanly.
 */
export class BwrapSandbox {
  private readonly defaultBwrapBinary: string;
  private readonly defaultBashBinary: string;
  private readonly defaultStore?: SpecovoStore;
  private readonly siblingCacheTtlMs: number;
  private readonly pathsCache = new Map<string, SpecovoPaths>();
  private readonly storeCache = new Map<string, SpecovoStore>();
  private readonly siblingCache = new Map<string, CachedSiblingDiscoverySnapshot>();

  public constructor(options?: BwrapSandboxOptions) {
    this.defaultBwrapBinary = validateBwrapBinary(options?.bwrapBinary ?? '/usr/bin/bwrap');
    this.defaultBashBinary = validateBashBinary(options?.bashBinary ?? '/bin/bash');
    this.defaultStore = options?.store;
    this.siblingCacheTtlMs = Math.max(0, options?.siblingCacheTtlMs ?? DEFAULT_SIBLING_CACHE_TTL_MS);
  }

  private resolveStoreAndPaths(options: Pick<BwrapBuildOptions, 'specovoHome' | 'store'>): {
    readonly specovoHome: string;
    readonly paths: SpecovoPaths;
    readonly store: SpecovoStore;
  } {
    const explicitStore = options.store ?? this.defaultStore;
    const resolvedHome = resolveSpecovoHome(options.specovoHome);
    if (explicitStore && explicitStore.homeDir === resolvedHome) {
      return {
        specovoHome: explicitStore.homeDir,
        paths: explicitStore.paths,
        store: explicitStore,
      };
    }

    let store = this.storeCache.get(resolvedHome);
    if (!store) {
      store = new SpecovoStore({ homeDir: resolvedHome });
      this.storeCache.set(resolvedHome, store);
      this.pathsCache.set(resolvedHome, store.paths);
    }
    const paths = this.pathsCache.get(resolvedHome) ?? createSpecovoPaths(resolvedHome);
    return { specovoHome: resolvedHome, paths, store };
  }

  private discoverSiblingProjectsCached(
    specovoHome: string,
    paths: SpecovoPaths,
    store: SpecovoStore,
  ): {
    readonly appSecretEnvVar?: string;
    readonly configuredReposDir?: string;
    readonly projectReposById: ReadonlyMap<string, string>;
    readonly webSearchSecretEnvVars: readonly string[];
  } {
    const now = Date.now();
    const statSignature = `${readOptionalStatSignature(paths.feishuConfigPath)}|${readOptionalStatSignature(paths.projectsDir)}|${readOptionalStatSignature(paths.webSearchConfigPath)}|${readOptionalStatSignature(paths.dotEnvPath)}`;
    const existing = this.siblingCache.get(specovoHome);
    if (
      existing &&
      now < existing.expiresAtMs &&
      existing.statSignature === statSignature
    ) {
      return existing;
    }

    let appSecretEnvVar: string | undefined;
    let configuredReposDir: string | undefined;
    const projectReposById = new Map<string, string>();
    const secretSet = new Set<string>([
      ...store.getWebSearchSecretEnvVars(),
      ...store.getDotEnvSecretEnvVars(),
    ]);

    try {
      if (store.hasFeishuConfig()) {
        const feishuCfg = store.readFeishuConfig();
        if (feishuCfg.appSecretEnvVar) {
          appSecretEnvVar = feishuCfg.appSecretEnvVar;
        }
        configuredReposDir = resolveReposDir(feishuCfg.reposDir, specovoHome);
      } else {
        configuredReposDir = resolveReposDir(undefined, specovoHome);
      }
      for (const proj of store.listValidProjects()) {
        projectReposById.set(proj.name, proj.repoPath);
      }
    } catch {
      configuredReposDir = configuredReposDir ?? resolveReposDir(undefined, specovoHome);
    }

    const snapshot: CachedSiblingDiscoverySnapshot = {
      expiresAtMs: now + this.siblingCacheTtlMs,
      statSignature,
      ...(appSecretEnvVar ? { appSecretEnvVar } : {}),
      ...(configuredReposDir ? { configuredReposDir } : {}),
      projectReposById,
      webSearchSecretEnvVars: [...secretSet],
    };
    this.siblingCache.set(specovoHome, snapshot);
    return snapshot;
  }

  /**
   * Builds and validates the lightweight per-project (or non-project DM/unbound) `bwrap`
   * command specification and mount table.
   */
  public async buildCommandSpec(options: BwrapBuildOptions): Promise<BwrapCommandSpec> {
    const { project, task, command } = options;
    if (project) {
      validateSafeIdentifier(project.name, 'project.name');
    }
    if (task?.slug) {
      validateSafeIdentifier(task.slug, 'task.slug');
    }

    const bwrapBinary = options.bwrapBinary
      ? validateBwrapBinary(options.bwrapBinary)
      : this.defaultBwrapBinary;
    const bashBinary = options.bashBinary
      ? validateBashBinary(options.bashBinary)
      : this.defaultBashBinary;

    const { specovoHome, paths, store } = this.resolveStoreAndPaths(options);
    const targetCodeRepoPath = project ? path.resolve(project.repoPath) : undefined;
    const projectDir = project ? paths.projectDir(project.name) : undefined;

    const mounts: BwrapMountEntry[] = [];
    const args: string[] = ['--die-with-parent'];

    mountBaseRootFilesystem(mounts, args);

    // Fail-closed default: callers without explicit `callerRole` run with external harness ceiling.
    const callerRole: SandboxCallerRole = options.callerRole ?? 'subagent_cli';
    const isInternalAgent = callerRole === 'orchestrator' || callerRole === 'subagent_internal';

    const discovery = this.discoverSiblingProjectsCached(specovoHome, paths, store);
    const discoveredSiblingProjectRepos: string[] = [];
    for (const [otherId, repoPath] of discovery.projectReposById.entries()) {
      if (!project || otherId !== project.name) {
        discoveredSiblingProjectRepos.push(repoPath);
      }
    }

    const discoveredSecretEnvVars = new Set<string>(['FEISHU_APP_SECRET']);
    if (options.globalAppSecretEnvVar) {
      discoveredSecretEnvVars.add(options.globalAppSecretEnvVar);
    }
    if (project?.appSecretEnvVar) {
      discoveredSecretEnvVars.add(project.appSecretEnvVar);
    }
    if (discovery.appSecretEnvVar) {
      discoveredSecretEnvVars.add(discovery.appSecretEnvVar);
    }
    for (const secretVar of discovery.webSearchSecretEnvVars) {
      discoveredSecretEnvVars.add(secretVar);
    }

    const maskedReposDirToRemountRo = await mountMaskedReposAndSiblingPaths({
      mounts,
      args,
      specovoHome,
      targetCodeRepoPath,
      configuredReposDir: discovery.configuredReposDir,
      discoveredSiblingProjectRepos,
      additionalMaskedPaths: options.additionalMaskedPaths,
    });

    await mountMaskedSpecovoHomeAndBotSocket({
      mounts,
      args,
      specovoHome,
      paths,
      callerRole,
      isInternalAgent,
      extraEnv: options.extraEnv,
    });

    const mountedSkillDirs = mountActorScopedSkills({
      mounts,
      args,
      paths,
      callerRole,
    });

    const hostHome = path.resolve(os.homedir());
    const { syntheticLarkHome } = await mountHostSecretMasksAndIsolatedLarkHome({
      mounts,
      args,
      hostHome,
      specovoHome,
      paths,
      isInternalAgent,
      targetCodeRepoPath,
      maskedReposDirToRemountRo,
    });

    await mountHostHerdrSockets({
      mounts,
      args,
      hostHome,
      specovoHome,
      callerRole,
      syntheticLarkHome,
      extraEnv: options.extraEnv,
    });

    const {
      projectArtifactsDir,
      taskArtifactsPath,
      taskRuntimePath,
      workflowWorktreePath,
    } = await mountProjectWorkspace({
      mounts,
      args,
      paths,
      project,
      targetCodeRepoPath,
      projectDir,
      task,
      extraEnv: options.extraEnv,
    });

    if (maskedReposDirToRemountRo) {
      appendMount(mounts, args, { kind: 'remount-ro', dest: maskedReposDirToRemountRo });
    }

    // Remount the `SPECOVO_HOME` tmpfs superblock read-only (non-recursive in bwrap) so attempts
    // to create files in `SPECOVO_HOME` or sibling projects fail with `EROFS`/`ENOENT` while the
    // read-only `projects/<project>/` mount keeps its writable `MEMORY.md`, `worktrees/`, and
    // `artifacts/` overlays intact.
    appendMount(mounts, args, { kind: 'remount-ro', dest: specovoHome });

    const defaultCwd = workflowWorktreePath ?? targetCodeRepoPath ?? '/tmp';
    const effectiveCwd = options.cwd ? path.resolve(options.cwd) : defaultCwd;

    const allowedCwdRoots: string[] = [...mountedSkillDirs, '/tmp'];
    if (projectDir) {
      allowedCwdRoots.push(projectDir);
    }
    if (targetCodeRepoPath) {
      allowedCwdRoots.push(targetCodeRepoPath);
    }
    if (taskArtifactsPath) {
      allowedCwdRoots.push(taskArtifactsPath);
    }
    if (taskRuntimePath) {
      allowedCwdRoots.push(taskRuntimePath);
    }
    if (!allowedCwdRoots.some((root) => isPathEqualOrInside(effectiveCwd, root))) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Sandbox working directory "${effectiveCwd}" is outside accessible workspace boundaries.`,
      );
    }

    args.push('--chdir', effectiveCwd, '--', bashBinary, '-c', command);

    if (callerRole !== 'orchestrator') {
      discoveredSecretEnvVars.add('SPECOVO_BOT_SOCK');
      discoveredSecretEnvVars.add('SPECOVO_BOT_TOKEN');
    }
    if (options.extraEnv?.SPECOVO_WORKFLOW_SLUG === undefined) {
      discoveredSecretEnvVars.add('SPECOVO_WORKFLOW_SLUG');
    }

    // Strip any ambient parent-shell Herdr env vars unless explicitly passed via `extraEnv`.
    for (const ambientKey of AMBIENT_HERDR_ENV_VARS) {
      if (options.extraEnv?.[ambientKey] === undefined) {
        discoveredSecretEnvVars.add(ambientKey);
      }
    }
    for (const hostEnvKey of Object.keys(process.env)) {
      if (
        hostEnvKey.startsWith('SPECOVO_HERDR_') &&
        options.extraEnv?.[hostEnvKey] === undefined
      ) {
        discoveredSecretEnvVars.add(hostEnvKey);
      }
    }

    const env = buildSanitizedSandboxEnv(process.env, {
      projectAppSecretEnvVar: project?.appSecretEnvVar,
      blockedEnvVars: discoveredSecretEnvVars,
      extraEnv: options.extraEnv,
    });

    if (projectArtifactsDir && options.extraEnv?.SPECOVO_ARTIFACTS_DIR === undefined) {
      env.SPECOVO_ARTIFACTS_DIR = projectArtifactsDir;
    }
    if (task?.slug && options.extraEnv?.SPECOVO_WORKFLOW_SLUG === undefined) {
      env.SPECOVO_WORKFLOW_SLUG = task.slug;
    }
    if (callerRole !== 'orchestrator' && options.extraEnv?.SPECOVO_SKILLS_DIR === undefined) {
      env.SPECOVO_SKILLS_DIR = paths.developmentSkillsDir;
    }

    if (isInternalAgent) {
      if (syntheticLarkHome) {
        if (options.extraEnv?.HOME === undefined) {
          env.HOME = syntheticLarkHome;
        }
        if (options.extraEnv?.XDG_DATA_HOME === undefined) {
          env.XDG_DATA_HOME = path.posix.join(syntheticLarkHome, '.local', 'share');
        }
      }
      const larkCliBinDir = getPackagedLarkCliBinDir();
      if (larkCliBinDir) {
        env.PATH = prependPathEntry(env.PATH, larkCliBinDir);
      }
    }

    if (callerRole === 'subagent_internal') {
      if (options.extraEnv?.HERDR_ENV === undefined) {
        env.HERDR_ENV = '1';
      }
      const effectiveHerdrSession =
        options.extraEnv?.HERDR_SESSION ??
        options.extraEnv?.SPECOVO_HERDR_SESSION ??
        DEFAULT_SPECOVO_HERDR_SESSION;
      if (options.extraEnv?.HERDR_SESSION === undefined) {
        env.HERDR_SESSION = effectiveHerdrSession;
      }
      if (options.extraEnv?.SPECOVO_HERDR_SESSION === undefined) {
        env.SPECOVO_HERDR_SESSION = effectiveHerdrSession;
      }
      const hostLocalBinDir = path.join(hostHome, '.local', 'bin');
      if (await pathExists(hostLocalBinDir)) {
        env.PATH = appendPathEntry(env.PATH, hostLocalBinDir);
      }
    }

    return {
      binary: bwrapBinary,
      args,
      mounts,
      cwd: effectiveCwd,
      ...(options.stage ? { stage: options.stage } : {}),
      env,
    };
  }

  /**
   * Executes a `bash` command inside the lightweight outer `bwrap` sandbox.
   */
  public async executeBash(options: BwrapExecOptions): Promise<BwrapExecResult> {
    const spec = await this.buildCommandSpec(options);

    const execResult = await new Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      cancelled: boolean;
    }>((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve({
          exitCode: 130,
          stdout: '',
          stderr: 'Sandbox command aborted before launch.',
          timedOut: false,
          cancelled: true,
        });
        return;
      }

      const child = spawn(spec.binary, spec.args, {
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        options.onOutput?.(chunk.toString('utf8'), 'stdout');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
        options.onOutput?.(chunk.toString('utf8'), 'stderr');
      });

      const timeoutHandle =
        options.timeoutMs && options.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGKILL');
            }, options.timeoutMs)
          : undefined;

      const onAbort = (): void => {
        cancelled = true;
        child.kill('SIGKILL');
      };

      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        options.signal?.removeEventListener('abort', onAbort);
      };

      child.on('error', (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code) => {
        cleanup();
        if (!settled) {
          settled = true;
          resolve({
            exitCode: typeof code === 'number' ? code : cancelled ? 130 : 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            timedOut,
            cancelled,
          });
        }
      });
    });

    const namespaceBlocked = isHostNamespaceSeccompBlocked(
      execResult.stderr,
      execResult.exitCode,
    );

    return {
      ...execResult,
      namespaceBlockedByHostSeccomp: namespaceBlocked,
    };
  }

  /**
   * Creates a `SandboxedBashExecutor`-compatible function wired directly to `SpecovoStore`
   * for `pi-durable` `Orchestrator` and `Subagent` unified `bash` tool execution.
   */
  public createStoreBackedBashExecutor(store: SpecovoStore) {
    return async (request: {
      readonly command: string;
      readonly cwd?: string;
      readonly stage?: BwrapBuildOptions['stage'];
      readonly callerRole?: BwrapExecOptions['callerRole'];
      readonly projectId?: string;
      readonly changeSlug?: string;
      readonly worktreePath?: string;
      readonly projectWriteAuthorized?: boolean;
      readonly env?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
    }): Promise<BwrapExecResult> => {
      const project = request.projectId ? store.readProjectConfig(request.projectId) : undefined;
      if (project && request.callerRole === 'orchestrator') {
        store.ensureProjectMemoryFile(project.name);
      }

      const task =
        project && request.changeSlug
          ? store.getWorkflowState(project.name, request.changeSlug) ?? {
              slug: request.changeSlug,
              project: project.name,
              stage: 'intake' as const,
            }
          : undefined;

      return this.executeBash({
        specovoHome: store.homeDir,
        store,
        ...(project ? { project } : {}),
        ...(task ? { task } : {}),
        ...(request.stage ? { stage: request.stage } : {}),
        callerRole: request.callerRole,
        command: request.command,
        ...(request.cwd ? { cwd: request.cwd } : {}),
        extraEnv: request.env,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        onOutput: request.onOutput,
      });
    };
  }
}

export interface ScopedControlBashParams {
  readonly command: string;
  readonly specovoHome: string;
  readonly turnEnv: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  readonly store?: SpecovoStore;
  readonly sandbox?: BwrapSandbox;
}

let defaultControlSandbox: BwrapSandbox | undefined;

/**
 * Executes a non-project DM / unbound-group `specovo-bot` bash command inside `BwrapSandbox`
 * (`callerRole: 'orchestrator'`, `project: undefined`), masking `SPECOVO_HOME` secrets,
 * host `~/.pi` / `$PI_CODING_AGENT_DIR` / `lark-cli` dirs, and sibling repos while binding
 * `SPECOVO_BOT_SOCK`, read-only `skills/workflow`, and optional `SPECOVO_HOME/lark-home`.
 */
export async function executeScopedControlBash(
  params: ScopedControlBashParams,
): Promise<BwrapExecResult> {
  const resolvedSpecovoHome = resolveSpecovoHome(params.specovoHome);
  const globalLarkHomeDir = path.join(resolvedSpecovoHome, 'lark-home');
  const hasGlobalLarkHome = await pathExists(globalLarkHomeDir);

  const extraEnv: Record<string, string> = {
    HOME: hasGlobalLarkHome ? globalLarkHomeDir : '/tmp',
    ...(hasGlobalLarkHome
      ? {
          XDG_DATA_HOME: path.join(globalLarkHomeDir, '.local', 'share'),
          XDG_CONFIG_HOME: path.join(globalLarkHomeDir, '.config'),
        }
      : {}),
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...params.turnEnv,
  };

  try {
    const sandbox =
      params.sandbox ?? (defaultControlSandbox ??= new BwrapSandbox());
    return await sandbox.executeBash({
      specovoHome: resolvedSpecovoHome,
      ...(params.store ? { store: params.store } : {}),
      callerRole: 'orchestrator',
      cwd: '/tmp',
      command: params.command,
      extraEnv,
      timeoutMs: params.timeoutMs ?? 120_000,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onOutput ? { onOutput: params.onOutput } : {}),
    });
  } catch (error) {
    return {
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 1,
      timedOut: false,
      cancelled: false,
      namespaceBlockedByHostSeccomp: false,
    };
  }
}

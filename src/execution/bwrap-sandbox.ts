import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { resolveReposDir, type SpecovoStore } from '../storage/index.js';
import { isGitRepository } from './git.js';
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
  type PathAccessEvaluation,
  type SandboxCallerRole,
  WorktreeError,
} from './types.js';
import { SingleWorktreeManager } from './worktree-manager.js';

const requireFromExecution = createRequire(import.meta.url);

export const DEFAULT_SPECOVO_HERDR_SESSION = 'specovo';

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

function resolveHostHerdrDirs(
  hostHome: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly primaryConfigDir: string;
  readonly defaultStateDir: string;
  readonly extraBindDirs: readonly string[];
} {
  const defaultConfigDir = path.join(hostHome, '.config', 'herdr');
  const defaultStateDir = path.join(hostHome, '.local', 'state', 'herdr');
  const extra = new Set<string>();

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && path.isAbsolute(xdgConfigHome)) {
    const candidate = path.join(path.resolve(xdgConfigHome), 'herdr');
    if (candidate !== defaultConfigDir) {
      extra.add(candidate);
    }
  }

  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome && path.isAbsolute(xdgStateHome)) {
    const candidate = path.join(path.resolve(xdgStateHome), 'herdr');
    if (candidate !== defaultConfigDir) {
      extra.add(candidate);
    }
  }

  if (defaultStateDir !== defaultConfigDir) {
    extra.add(defaultStateDir);
  }

  return {
    primaryConfigDir: defaultConfigDir,
    defaultStateDir,
    extraBindDirs: [...extra],
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolvePackagedLarkCliBinDir(): Promise<string | undefined> {
  try {
    const pkgJsonPath = requireFromExecution.resolve('@larksuite/cli/package.json');
    const binDir = path.join(path.dirname(pkgJsonPath), 'bin');
    return (await pathExists(binDir)) ? binDir : undefined;
  } catch {
    return undefined;
  }
}

function resolveShortGlobalLarkHomeDir(globalLarkHome: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(globalLarkHome))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-home-${digest}`);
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

const HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS: readonly RegExp[] = [
  /bwrap:\s*Creating new namespace failed:\s*(?:Function not implemented|Operation not permitted|Permission denied)/i,
  /bwrap:\s*No permissions to creating? new namespace/i,
  /bwrap:\s*setting up uid map:\s*(?:Operation not permitted|Permission denied)/i,
];

/**
 * Computes a deterministic short `/tmp/spv-<12hex>` mount path (`<= 21` chars) for a workflow's
 * `.runtime` directory so Linux `AF_UNIX` sockets (`sockaddr_un.sun_path <= 108` bytes) inside
 * `Herdr` never overflow regardless of `SPECOVO_HOME` or workflow `slug` length.
 */
export function resolveShortTaskRuntimeSocketDir(taskRuntimePath: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(taskRuntimePath))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-${digest}`);
}

export function isHostNamespaceSeccompBlocked(stderr: string, exitCode: number): boolean {
  if (exitCode === 0 || !stderr) {
    return false;
  }
  return HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS.some((pattern) => pattern.test(stderr));
}

function appendMount(mounts: BwrapMountEntry[], args: string[], entry: BwrapMountEntry): void {
  mounts.push(entry);
  switch (entry.kind) {
    case 'ro-bind':
      args.push('--ro-bind', entry.src!, entry.dest);
      break;
    case 'ro-bind-try':
      args.push('--ro-bind-try', entry.src!, entry.dest);
      break;
    case 'bind':
      args.push('--bind', entry.src!, entry.dest);
      break;
    case 'dev':
      args.push('--dev', entry.dest);
      break;
    case 'tmpfs':
      args.push('--tmpfs', entry.dest);
      break;
    case 'remount-ro':
      args.push('--remount-ro', entry.dest);
      break;
  }
}

/**
 * Evaluates effective visibility and write permission for any `candidatePath` against a
 * constructed `BwrapCommandSpec` mount table using Linux longest-prefix mount semantics.
 */
export function evaluateMountTableAccess(
  spec: BwrapCommandSpec,
  candidatePath: string,
  existingHostChecker?: (hostPath: string) => boolean,
): PathAccessEvaluation {
  const resolvedCandidate = path.resolve(candidatePath);

  interface SimMount {
    dest: string;
    kind: 'ro-bind' | 'bind' | 'dev' | 'tmpfs';
    writable: boolean;
  }

  const activeMounts: SimMount[] = [];

  for (const entry of spec.mounts) {
    const dest = path.resolve(entry.dest);

    if (entry.kind === 'ro-bind-try') {
      if (existingHostChecker && entry.src && !existingHostChecker(entry.src)) {
        continue;
      }
      activeMounts.push({ dest, kind: 'ro-bind', writable: false });
      continue;
    }

    if (entry.kind === 'remount-ro') {
      for (let i = activeMounts.length - 1; i >= 0; i -= 1) {
        if (activeMounts[i]!.dest === dest) {
          activeMounts[i]!.writable = false;
          break;
        }
      }
      continue;
    }

    if (entry.kind === 'tmpfs') {
      for (let i = activeMounts.length - 1; i >= 0; i -= 1) {
        if (isPathEqualOrInside(activeMounts[i]!.dest, dest)) {
          activeMounts.splice(i, 1);
        }
      }
      activeMounts.push({ dest, kind: 'tmpfs', writable: true });
      continue;
    }

    if (entry.kind === 'ro-bind') {
      activeMounts.push({ dest, kind: 'ro-bind', writable: false });
    } else if (entry.kind === 'bind') {
      activeMounts.push({ dest, kind: 'bind', writable: true });
    } else if (entry.kind === 'dev') {
      activeMounts.push({ dest, kind: 'dev', writable: true });
    }
  }

  let best: SimMount | undefined;
  for (const m of activeMounts) {
    if (isPathEqualOrInside(resolvedCandidate, m.dest)) {
      if (!best || m.dest.length >= best.dest.length) {
        best = m;
      }
    }
  }

  if (!best) {
    return {
      candidatePath: resolvedCandidate,
      visible: false,
      writable: false,
      matchedMountDest: '/',
      effectiveKind: 'ro-bind',
    };
  }

  if (best.kind === 'tmpfs' && best.dest !== '/tmp') {
    const isAutoCreatedMountParent = activeMounts.some(
      (child) =>
        child !== best &&
        isPathEqualOrInside(child.dest, best.dest) &&
        isPathEqualOrInside(child.dest, resolvedCandidate),
    );
    return {
      candidatePath: resolvedCandidate,
      visible: isAutoCreatedMountParent || resolvedCandidate === best.dest,
      writable: best.writable,
      matchedMountDest: best.dest,
      effectiveKind: isAutoCreatedMountParent ? 'tmpfs' : 'masked-child',
    };
  }

  return {
    candidatePath: resolvedCandidate,
    visible: true,
    writable: best.writable,
    matchedMountDest: best.dest,
    effectiveKind: best.kind,
  };
}

/**
 * Lightweight per-project outer Linux `bwrap` (`bubblewrap`) sandbox wrapping `Orchestrator`,
 * generic `Subagent`, and task-scoped `Herdr` coding harnesses:
 * - Exposes only `project.repoPath` (writable `--bind`) and `SPECOVO_HOME/projects/<project>/`
 *   mounted strictly read-only (`--ro-bind`, protecting `project.jsonc`, `config.jsonc` even when
 *   absent, `state/`, and `durable/`), overlaid with writable `--bind` mounts on `MEMORY.md`,
 *   `worktrees/`, and `artifacts/`.
 * - Masks global `SPECOVO_HOME` secrets/configs/durable (`.env`, `auth.json`, `feishu.jsonc`,
 *   `config.jsonc`, `durable/`, `run/`, sibling projects), sibling repositories, and host `~/.lark-cli`.
 * - Scopes `lark-home/`, `specovo-bot` socket, `Herdr` socket, and 3-namespace skills by `callerRole`.
 * - Preserves `/proc` without `unshare`-blocking seccomp filters so nested CLI sandboxes work cleanly.
 */
export class BwrapSandbox {
  private readonly defaultBwrapBinary: string;
  private readonly defaultBashBinary: string;

  public constructor(options?: { bwrapBinary?: string; bashBinary?: string }) {
    this.defaultBwrapBinary = validateBwrapBinary(options?.bwrapBinary ?? '/usr/bin/bwrap');
    this.defaultBashBinary = validateBashBinary(options?.bashBinary ?? '/bin/bash');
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

    const manager = new SingleWorktreeManager({ specovoHome: options.specovoHome });
    const specovoHome = manager.specovoHome;
    const targetCodeRepoPath = project ? path.resolve(project.repoPath) : undefined;
    const projectDir = project ? manager.getProjectDir(project.name) : undefined;

    const mounts: BwrapMountEntry[] = [];
    const args: string[] = ['--die-with-parent'];

    // Base root read-only filesystem + full `/proc` hierarchy without seccomp filters blocking
    // nested `unshare`/`clone` for external coding harness sandboxes.
    appendMount(mounts, args, { kind: 'ro-bind', src: '/', dest: '/' });
    appendMount(mounts, args, { kind: 'bind', src: '/proc', dest: '/proc' });
    appendMount(mounts, args, { kind: 'dev', dest: '/dev' });
    appendMount(mounts, args, { kind: 'tmpfs', dest: '/tmp' });

    // Fail-closed default: callers without explicit `callerRole` run with external harness ceiling.
    const callerRole: SandboxCallerRole = options.callerRole ?? 'subagent_cli';
    const isInternalAgent = callerRole === 'orchestrator' || callerRole === 'subagent_internal';

    // Collect sibling project repositories, managed `reposDir`, and configured Feishu secret env vars.
    const discoveredSiblingProjectRepos: string[] = [];
    const discoveredSecretEnvVars = new Set<string>(['FEISHU_APP_SECRET']);
    let configuredReposDir: string | undefined;

    if (options.globalAppSecretEnvVar) {
      discoveredSecretEnvVars.add(options.globalAppSecretEnvVar);
    }
    if (project?.appSecretEnvVar) {
      discoveredSecretEnvVars.add(project.appSecretEnvVar);
    }
    try {
      if (manager.store.hasFeishuConfig()) {
        const feishuCfg = manager.store.readFeishuConfig();
        if (feishuCfg.appSecretEnvVar) {
          discoveredSecretEnvVars.add(feishuCfg.appSecretEnvVar);
        }
        if (feishuCfg.reposDir) {
          configuredReposDir = resolveReposDir(feishuCfg.reposDir, specovoHome);
        }
      }
      for (const otherId of manager.store.listProjectIds()) {
        const otherCfg = manager.store.readProjectConfig(otherId);
        if (!project || otherId !== project.name) {
          discoveredSiblingProjectRepos.push(otherCfg.repoPath);
        }
      }
    } catch {
      // Optional store auto-discovery when SPECOVO_HOME has initialized configs.
    }

    // If `reposDir` exists on disk and does not contain `specovoHome`, mask `reposDir` with a
    // tmpfs first so unregistered sibling repositories under `reposDir` are hidden too.
    let maskedReposDirToRemountRo: string | undefined;
    if (
      configuredReposDir &&
      configuredReposDir !== '/' &&
      !isPathEqualOrInside(specovoHome, configuredReposDir) &&
      (await pathExists(configuredReposDir))
    ) {
      if (!targetCodeRepoPath || targetCodeRepoPath !== configuredReposDir) {
        appendMount(mounts, args, { kind: 'tmpfs', dest: configuredReposDir });
        maskedReposDirToRemountRo = configuredReposDir;
      }
    }

    const combinedMaskedPaths = new Set<string>([
      ...discoveredSiblingProjectRepos,
      ...(options.additionalMaskedPaths ?? []),
    ]);

    for (const rawMaskPath of combinedMaskedPaths) {
      const resolvedMask = path.resolve(rawMaskPath);
      if (
        resolvedMask === '/' ||
        isPathEqualOrInside(specovoHome, resolvedMask) ||
        (targetCodeRepoPath &&
          (resolvedMask === targetCodeRepoPath ||
            isPathEqualOrInside(targetCodeRepoPath, resolvedMask))) ||
        (maskedReposDirToRemountRo &&
          isPathEqualOrInside(resolvedMask, maskedReposDirToRemountRo))
      ) {
        continue;
      }
      if (!(await pathExists(resolvedMask))) {
        continue;
      }
      appendMount(mounts, args, { kind: 'tmpfs', dest: resolvedMask });
      appendMount(mounts, args, { kind: 'remount-ro', dest: resolvedMask });
    }

    // Mask entire `SPECOVO_HOME` (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`,
    // `durable/`, `run/`, `lark-home/`, and all sibling `projects/*`).
    appendMount(mounts, args, { kind: 'tmpfs', dest: specovoHome });

    // Expose the host-signed internal `specovo-bot` Unix socket strictly to `orchestrator`
    // (mounted AFTER `--tmpfs <specovoHome>` and BEFORE `--remount-ro <specovoHome>` so sockets
    // under `SPECOVO_HOME/run/bot-*.sock` are single-file bound while sibling `run/` files stay masked).
    if (callerRole === 'orchestrator' && options.extraEnv?.SPECOVO_BOT_SOCK) {
      const candidateSock = path.resolve(options.extraEnv.SPECOVO_BOT_SOCK);
      const isAllowedBotSock =
        candidateSock.endsWith('.sock') &&
        (isPathEqualOrInside(candidateSock, manager.paths.runDir) ||
          isPathEqualOrInside(candidateSock, os.tmpdir()) ||
          isPathEqualOrInside(candidateSock, '/tmp')) &&
        (!isPathEqualOrInside(candidateSock, specovoHome) ||
          isPathEqualOrInside(candidateSock, manager.paths.runDir));
      if (isAllowedBotSock && (await pathExists(candidateSock))) {
        appendMount(mounts, args, {
          kind: 'bind',
          src: candidateSock,
          dest: candidateSock,
        });
      }
    }

    // Expose actor-scoped platform skills strictly read-only:
    // - `orchestrator`: `SPECOVO_HOME/skills/workflow`
    // - `subagent_internal`: `SPECOVO_HOME/skills/workflow` + `SPECOVO_HOME/skills/subagent`
    // - `subagent_cli` (Herdr / external harnesses): `SPECOVO_HOME/skills/development` ONLY
    const mountedSkillDirs: string[] =
      callerRole === 'orchestrator'
        ? [manager.paths.workflowSkillsDir]
        : callerRole === 'subagent_internal'
          ? [manager.paths.workflowSkillsDir, manager.paths.subagentSkillsDir]
          : [manager.paths.developmentSkillsDir];

    for (const skillMountPath of mountedSkillDirs) {
      appendMount(mounts, args, {
        kind: 'ro-bind-try',
        src: skillMountPath,
        dest: skillMountPath,
      });
    }

    // Mask the host user's personal `~/.lark-cli` and `~/.local/share/lark-cli` whenever present.
    const hostHome = path.resolve(os.homedir());
    const hostLarkCliDir = path.join(hostHome, '.lark-cli');
    const hostLarkDataDir = path.join(hostHome, '.local', 'share', 'lark-cli');
    const [hasHostLarkCliDir, hasHostLarkDataDir] = await Promise.all([
      pathExists(hostLarkCliDir),
      pathExists(hostLarkDataDir),
    ]);

    if (hasHostLarkCliDir) {
      appendMount(mounts, args, { kind: 'tmpfs', dest: hostLarkCliDir });
      appendMount(mounts, args, { kind: 'remount-ro', dest: hostLarkCliDir });
    }
    if (hasHostLarkDataDir) {
      appendMount(mounts, args, { kind: 'tmpfs', dest: hostLarkDataDir });
      appendMount(mounts, args, { kind: 'remount-ro', dest: hostLarkDataDir });
    }

    // Mount global `SPECOVO_HOME/lark-home` strictly for internal agents (`orchestrator`, `subagent_internal`).
    let syntheticLarkHome: string | undefined;
    if (isInternalAgent) {
      const globalLarkHome = manager.paths.larkHomeDir;
      const globalLarkCliDir = path.join(globalLarkHome, '.lark-cli');
      const globalLarkDataDir = path.join(globalLarkHome, '.local', 'share', 'lark-cli');
      const [hasGlobalLarkCliDir, hasGlobalLarkDataDir] = await Promise.all([
        pathExists(globalLarkCliDir),
        pathExists(globalLarkDataDir),
      ]);

      if (hasGlobalLarkCliDir || hasGlobalLarkDataDir) {
        const canBindDirectlyOntoHostHome =
          (!hasGlobalLarkCliDir || hasHostLarkCliDir) &&
          (!hasGlobalLarkDataDir || hasHostLarkDataDir);

        if (canBindDirectlyOntoHostHome) {
          if (hasGlobalLarkCliDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkCliDir,
              dest: hostLarkCliDir,
            });
          }
          if (hasGlobalLarkDataDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkDataDir,
              dest: hostLarkDataDir,
            });
          }
        } else {
          syntheticLarkHome = resolveShortGlobalLarkHomeDir(globalLarkHome);
          if (hasGlobalLarkCliDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkCliDir,
              dest: path.posix.join(syntheticLarkHome, '.lark-cli'),
            });
          }
          if (hasGlobalLarkDataDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkDataDir,
              dest: path.posix.join(syntheticLarkHome, '.local', 'share', 'lark-cli'),
            });
          }
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.gitconfig'),
            dest: path.posix.join(syntheticLarkHome, '.gitconfig'),
          });
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.config', 'git'),
            dest: path.posix.join(syntheticLarkHome, '.config', 'git'),
          });
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.ssh'),
            dest: path.posix.join(syntheticLarkHome, '.ssh'),
          });
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.git-credentials'),
            dest: path.posix.join(syntheticLarkHome, '.git-credentials'),
          });
        }
      }
    }

    // Bind-mount the host Herdr config/state/socket directories (`~/.config/herdr`, plus
    // `$XDG_CONFIG_HOME/herdr`, `$XDG_STATE_HOME/herdr`, and `~/.local/state/herdr` if present)
    // for `subagent_internal` and `subagent_cli` so `herdr --session specovo ...` executed inside
    // `bwrap` reaches the shared host `specovo` session socket cleanly while keeping `SPECOVO_HOME`
    // secrets, sibling projects, and `SPECOVO_BOT_SOCK` strictly masked.
    if (callerRole === 'subagent_internal' || callerRole === 'subagent_cli') {
      const isSafeHerdrHostDir = (dir: string): boolean =>
        dir !== '/' &&
        !isPathEqualOrInside(dir, specovoHome) &&
        !isPathEqualOrInside(specovoHome, dir);

      const hostHerdrDirs = resolveHostHerdrDirs(hostHome, process.env);
      const mountedHerdrDirs = new Set<string>();

      if (isSafeHerdrHostDir(hostHerdrDirs.primaryConfigDir)) {
        try {
          await fs.mkdir(hostHerdrDirs.primaryConfigDir, { recursive: true });
        } catch {
          // Ignore if host home is read-only; bind only if present.
        }
        if (await pathExists(hostHerdrDirs.primaryConfigDir)) {
          mountedHerdrDirs.add(hostHerdrDirs.primaryConfigDir);
          appendMount(mounts, args, {
            kind: 'bind',
            src: hostHerdrDirs.primaryConfigDir,
            dest: hostHerdrDirs.primaryConfigDir,
          });
          if (syntheticLarkHome) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: hostHerdrDirs.primaryConfigDir,
              dest: path.posix.join(syntheticLarkHome, '.config', 'herdr'),
            });
          }
        }
      }

      const extraHerdrCandidates = new Set<string>(hostHerdrDirs.extraBindDirs);
      if (
        options.extraEnv?.XDG_CONFIG_HOME &&
        path.isAbsolute(options.extraEnv.XDG_CONFIG_HOME)
      ) {
        extraHerdrCandidates.add(
          path.join(path.resolve(options.extraEnv.XDG_CONFIG_HOME), 'herdr'),
        );
      }
      if (
        options.extraEnv?.XDG_STATE_HOME &&
        path.isAbsolute(options.extraEnv.XDG_STATE_HOME)
      ) {
        extraHerdrCandidates.add(
          path.join(path.resolve(options.extraEnv.XDG_STATE_HOME), 'herdr'),
        );
      }

      for (const candidateDir of extraHerdrCandidates) {
        if (mountedHerdrDirs.has(candidateDir) || !isSafeHerdrHostDir(candidateDir)) {
          continue;
        }
        if (await pathExists(candidateDir)) {
          mountedHerdrDirs.add(candidateDir);
          appendMount(mounts, args, {
            kind: 'bind',
            src: candidateDir,
            dest: candidateDir,
          });
          if (syntheticLarkHome && candidateDir === hostHerdrDirs.defaultStateDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: candidateDir,
              dest: path.posix.join(syntheticLarkHome, '.local', 'state', 'herdr'),
            });
          }
        }
      }
    }

    // Project Workspace Scope (shared across project `Orchestrator`, `Subagent`, and `Herdr` harnesses):
    // - Mount `project.repoPath` writable (`--bind`)
    // - Mount `SPECOVO_HOME/projects/<project>/` strictly read-only (`--ro-bind`) as the base mount
    //   so `project.jsonc`, `config.jsonc` (present or absent), `state/`, and `durable/` are read-only
    //   and creating/unlinking/renaming absent `config.jsonc` fails at kernel level (`EROFS`)
    // - Overlay writable (`--bind`) mounts on `MEMORY.md`, `worktrees/`, and `artifacts/`.
    let projectScratchTmpPath: string | undefined;
    let taskArtifactsPath: string | undefined;
    let taskRuntimePath: string | undefined;
    let shortRuntimeMount: string | undefined;
    let workflowWorktreePath: string | undefined;

    if (project && targetCodeRepoPath && projectDir) {
      if (await pathExists(targetCodeRepoPath)) {
        appendMount(mounts, args, {
          kind: 'bind',
          src: targetCodeRepoPath,
          dest: targetCodeRepoPath,
        });
      }

      await fs.mkdir(projectDir, { recursive: true });
      const projectWorktreesDir = manager.paths.worktreesDir(project.name);
      const projectArtifactsDir = manager.paths.artifactsRootDir(project.name);
      projectScratchTmpPath = manager.paths.projectScratchTmpDir(project.name);
      const projectStateDir = manager.paths.stateDir(project.name);
      const projectDurableDir = manager.paths.durableDir(project.name);
      const projectMemoryPath = manager.paths.projectMemoryPath(project.name);

      await Promise.all([
        fs.mkdir(projectWorktreesDir, { recursive: true }),
        fs.mkdir(projectArtifactsDir, { recursive: true }),
        fs.mkdir(projectScratchTmpPath, { recursive: true, mode: 0o700 }),
        fs.mkdir(projectStateDir, { recursive: true }),
        fs.mkdir(projectDurableDir, { recursive: true }),
      ]);
      if (!(await pathExists(projectMemoryPath))) {
        const memoryHandle = await fs.open(projectMemoryPath, 'a');
        await memoryHandle.close();
      }

      appendMount(mounts, args, {
        kind: 'ro-bind',
        src: projectDir,
        dest: projectDir,
      });

      appendMount(mounts, args, {
        kind: 'bind',
        src: projectMemoryPath,
        dest: projectMemoryPath,
      });
      appendMount(mounts, args, {
        kind: 'bind',
        src: projectWorktreesDir,
        dest: projectWorktreesDir,
      });
      appendMount(mounts, args, {
        kind: 'bind',
        src: projectArtifactsDir,
        dest: projectArtifactsDir,
      });

      if (task?.slug) {
        const candidateWt = manager.getWorktreePath(project.name, task.slug);
        if (await isGitRepository(candidateWt)) {
          workflowWorktreePath = candidateWt;
        }
        taskArtifactsPath = manager.getArtifactsPath(project.name, task.slug);
        taskRuntimePath = manager.getTaskRuntimePath(project.name, task.slug);
        await fs.mkdir(taskArtifactsPath, { recursive: true });

        // Only mount the legacy short `/tmp/spv-*` socket dir if an explicit custom test
        // `HERDR_SOCKET_PATH` override targeting it was provided.
        shortRuntimeMount = resolveShortTaskRuntimeSocketDir(taskRuntimePath);
        if (
          options.extraEnv?.HERDR_SOCKET_PATH &&
          isPathEqualOrInside(options.extraEnv.HERDR_SOCKET_PATH, shortRuntimeMount)
        ) {
          await fs.mkdir(taskRuntimePath, { recursive: true });
          appendMount(mounts, args, {
            kind: 'bind',
            src: taskRuntimePath,
            dest: shortRuntimeMount,
          });
        }
      }
    }

    if (maskedReposDirToRemountRo) {
      appendMount(mounts, args, { kind: 'remount-ro', dest: maskedReposDirToRemountRo });
    }

    // Remount the `SPECOVO_HOME` tmpfs superblock read-only (non-recursive in bwrap) so attempts
    // to create files in `SPECOVO_HOME` or sibling projects fail with `EROFS`/`ENOENT` while the
    // read-only `projects/<project>/` mount keeps its writable `MEMORY.md`, `worktrees/`, and
    // `artifacts/` overlays intact.
    appendMount(mounts, args, { kind: 'remount-ro', dest: specovoHome });

    const defaultCwd =
      workflowWorktreePath ?? targetCodeRepoPath ?? '/tmp';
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

    // Strip any ambient parent-shell Herdr env vars (including `HERDR_SESSION`, `HERDR_ENV`, and
    // any `SPECOVO_HERDR_*` vars) unless explicitly passed via `extraEnv`, so ambient host Herdr
    // state never leaks into `orchestrator` or `subagent_cli` sandboxes while `subagent_internal`
    // explicitly receives its configured session and `$SPECOVO_HERDR_*` bindings below.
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

    if (projectScratchTmpPath && options.extraEnv?.SPECOVO_SCRATCH_DIR === undefined) {
      env.SPECOVO_SCRATCH_DIR = projectScratchTmpPath;
    }
    if (callerRole !== 'orchestrator' && options.extraEnv?.SPECOVO_SKILLS_DIR === undefined) {
      env.SPECOVO_SKILLS_DIR = manager.paths.developmentSkillsDir;
    }
    if (taskArtifactsPath && options.extraEnv?.SPECOVO_PROOF_ARTIFACTS_DIR === undefined) {
      env.SPECOVO_PROOF_ARTIFACTS_DIR = taskArtifactsPath;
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
      const larkCliBinDir = await resolvePackagedLarkCliBinDir();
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

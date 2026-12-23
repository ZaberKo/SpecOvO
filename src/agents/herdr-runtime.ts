import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  BwrapSandbox,
  resolveShortTaskRuntimeSocketDir,
} from '../execution/bwrap-sandbox.js';
import { buildSanitizedSandboxEnv } from '../execution/security.js';
import type { ExecutionProjectConfig, ExecutionChangeState } from '../execution/types.js';
import { emitCuratedSkills } from '../storage/curated-skills.js';
import { DEFAULT_FEISHU_APP_SECRET_ENV_VAR } from '../storage/secrets.js';
import { SpecovoStore } from '../storage/store.js';
import {
  ALLOWED_CODING_HARNESSES,
  AgentRuntimeError,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  shellQuote,
  type AllowedCodingHarness,
  type ExternalCliSlot,
  type ProjectAgentConfig,
  type ResolvedDevelopmentRoleConfig,
  type TaskAgentState,
} from './types.js';

const execFileAsync = promisify(execFile);

export type HerdrAgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export interface HerdrAgentSnapshot {
  readonly name: string;
  readonly kind: string;
  readonly status: HerdrAgentStatus;
  readonly paneId: string;
  readonly tabId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly interactiveReady: boolean;
  readonly stateChangeSeq?: number;
}

export interface HerdrAgentSessionHandle {
  readonly sessionName: string;
  readonly slot: ExternalCliSlot;
  readonly harness: AllowedCodingHarness;
  readonly engine: AllowedCodingHarness;
  readonly cliSessionId: string;
  readonly freshBlankSession: boolean;
  readonly workspaceId: string;
  readonly paneId: string;
  readonly cliArgs: readonly string[];
  readonly initialSnapshot: HerdrAgentSnapshot;
}

export interface TaskHerdrSessionControllerOptions {
  readonly specovoHome: string;
  readonly project: ProjectAgentConfig;
  readonly task: TaskAgentState;
  readonly codeWorktreePath: string;
  readonly specWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly runtimeDirPath?: string;
  readonly herdrBinary?: string;
  readonly bwrapSandbox?: BwrapSandbox;
  /**
   * Hosts `herdr server` inside a task-lifetime outer `bwrap` (`post_gate_1` or `post_gate_2_sync`,
   * `--die-with-parent`) by default (`true`) so every spawned pane and coding harness inherits the task sandbox ceiling.
   */
  readonly useOuterBwrap?: boolean;
  readonly sandboxStage?: 'post_gate_1' | 'post_gate_2_sync';
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
}

export interface StartHerdrAgentSessionOptions {
  readonly slot: ExternalCliSlot;
  readonly harness?: AllowedCodingHarness;
  readonly roleConfig?: ResolvedDevelopmentRoleConfig;
  readonly cliArgs?: readonly string[];
  readonly agentName?: string;
  readonly cliSessionId?: string;
  readonly startupTimeoutMs?: number;
  readonly initialPrompt?: string;
  readonly waitForInitialPrompt?: boolean;
  readonly promptTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

const HERDR_AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

const SESSION_CONTINUATION_FLAG_PREFIXES = [
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--session-id',
  '--fork-session',
  '--conversation',
  '--session',
] as const;

const NON_INTERACTIVE_FLAG_TOKENS = new Set(['-p', '--print', 'exec']);

/**
 * Strips one-shot flags (`-p`, `--print`, `exec`) on interactive Herdr launches and
 * strips session-continuation flags (`--continue`, `--resume`, `-c`, `-r`, `--session-id`, etc.)
 * whenever `slot === 'reviewer'` so `Reviewer` sessions always start completely blank.
 */
export function sanitizeInteractiveHarnessArgs(
  rawArgs: readonly string[] | undefined,
  slot: ExternalCliSlot,
): string[] {
  if (!rawArgs || rawArgs.length === 0) {
    return [];
  }
  const sanitized: string[] = [];
  let skipNextValue = false;

  for (const token of rawArgs) {
    if (typeof token !== 'string' || token.length === 0 || /[\0\r\n]/.test(token)) {
      throw new AgentRuntimeError(
        'UNSAFE_CLI_ARGUMENT',
        'Harness argument must be a non-empty single-line string without null bytes',
      );
    }
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }

    const normalized = token.trim().toLowerCase();
    if (NON_INTERACTIVE_FLAG_TOKENS.has(normalized)) {
      continue;
    }

    if (slot === 'reviewer') {
      if (normalized === 'resume') {
        continue;
      }
      const matchesContinuation = SESSION_CONTINUATION_FLAG_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}=`),
      );
      if (matchesContinuation) {
        if (
          !normalized.includes('=') &&
          (normalized === '--resume' ||
            normalized === '-r' ||
            normalized === '--session-id' ||
            normalized === '--conversation' ||
            normalized === '--session')
        ) {
          skipNextValue = true;
        }
        continue;
      }
    }

    sanitized.push(token);
  }

  return sanitized;
}

function buildHerdrServerConfigToml(shellScriptPath: string): string {
  return [
    '[terminal]',
    `default_shell = ${JSON.stringify(shellScriptPath)}`,
    'shell_mode = "non_login"',
    '',
    '[update]',
    'version_check = false',
    'manifest_check = false',
    '',
    '[ui.toast]',
    'delivery = "off"',
    '',
    '[ui.sound]',
    'enabled = false',
    '',
    '[session]',
    'resume_agents_on_restore = false',
    '',
    '[experimental]',
    'pane_history = false',
    '',
  ].join('\n');
}

function isExecutableFileSync(filePath: string): boolean {
  try {
    const stat = fsSync.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fsSync.accessSync(filePath, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves and validates the absolute `herdr` (or `hc`) binary path on the Linux host.
 */
export function resolveHerdrBinary(
  explicitBinary?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitBinary !== undefined) {
    if (
      typeof explicitBinary !== 'string' ||
      explicitBinary.trim().length === 0 ||
      explicitBinary.includes('\0') ||
      explicitBinary.includes('..') ||
      !path.isAbsolute(explicitBinary)
    ) {
      throw new AgentRuntimeError(
        'UNSAFE_CLI_ARGUMENT',
        'herdrBinary must be an absolute path without traversal segments',
      );
    }
    const resolved = path.resolve(explicitBinary);
    const base = path.basename(resolved);
    if (base !== 'herdr' && base !== 'hc') {
      throw new AgentRuntimeError(
        'DISALLOWED_CLI_ENGINE',
        `Unsupported Herdr binary basename "${base}"; expected "herdr" or "hc"`,
      );
    }
    if (!isExecutableFileSync(resolved)) {
      throw new AgentRuntimeError(
        'UNSAFE_CLI_ARGUMENT',
        `Configured Herdr binary "${resolved}" is missing or not executable`,
      );
    }
    return resolved;
  }

  const pathDirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
  const homeDir = env.HOME ?? os.homedir();
  const localBin = path.join(homeDir, '.local', 'bin');
  if (!pathDirs.includes(localBin)) {
    pathDirs.push(localBin);
  }

  for (const binaryName of ['herdr', 'hc'] as const) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, binaryName);
      if (isExecutableFileSync(candidate)) {
        return candidate;
      }
    }
  }

  throw new AgentRuntimeError(
    'UNSAFE_CLI_ARGUMENT',
    'Herdr (`herdr` / `hc`) binary was not found on PATH (~/.local/bin/herdr)',
  );
}

function assertValidHerdrAgentName(name: string): string {
  if (!HERDR_AGENT_NAME_PATTERN.test(name)) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid Herdr agent name "${name}": must match [a-z][a-z0-9_-]{0,31}`,
    );
  }
  return name;
}

function parseHerdrAgentStatus(raw: unknown): HerdrAgentStatus {
  if (
    raw === 'idle' ||
    raw === 'working' ||
    raw === 'blocked' ||
    raw === 'done' ||
    raw === 'unknown'
  ) {
    return raw;
  }
  return 'unknown';
}

function parseAgentInfoRecord(record: Record<string, unknown>): HerdrAgentSnapshot {
  return {
    name: typeof record.name === 'string' ? record.name : '',
    kind: typeof record.agent === 'string' ? record.agent : 'unknown',
    status: parseHerdrAgentStatus(record.agent_status),
    paneId: typeof record.pane_id === 'string' ? record.pane_id : '',
    tabId: typeof record.tab_id === 'string' ? record.tab_id : '',
    workspaceId: typeof record.workspace_id === 'string' ? record.workspace_id : '',
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    interactiveReady: record.interactive_ready === true,
    ...(typeof record.state_change_seq === 'number'
      ? { stateChangeSeq: record.state_change_seq }
      : {}),
  };
}

function parseHerdrErrorFromStderr(stderr: string): { code?: string; message?: string } {
  const trimmed = stderr.trim();
  if (!trimmed) {
    return {};
  }
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line) as {
        error?: { code?: string; message?: string };
      };
      if (parsed && typeof parsed === 'object' && parsed.error) {
        return {
          code: parsed.error.code,
          message: parsed.error.message,
        };
      }
    } catch {
      // Non-JSON diagnostic line.
    }
  }
  return { message: trimmed };
}

/**
 * Manages a task-scoped `Herdr` (`herdr` / `hc`) headless server hosted inside an outer
 * `post_gate_1` `BwrapSandbox` (`--die-with-parent`), driving persistent multi-turn interactive
 * `Coder` panes and isolated fresh-session `Reviewer` panes over `HERDR_SOCKET_PATH` / `HC_SOCKET`.
 */
export class TaskHerdrSessionController {
  public readonly specovoHome: string;
  public readonly projectId: string;
  public readonly changeSlug: string;
  public readonly runtimeDir: string;
  public readonly shortRuntimeDir: string;
  public readonly socketPath: string;
  public readonly configPath: string;
  public readonly herdrBinary: string;

  private readonly project: ProjectAgentConfig;
  private readonly task: TaskAgentState;
  private readonly codeWorktreePath: string;
  private readonly specWorktreePath: string;
  private readonly artifactsDirPath: string;
  private readonly skillsDirPath: string;
  private readonly bwrapSandbox: BwrapSandbox;
  private readonly useOuterBwrap: boolean;
  private readonly sandboxStage: 'post_gate_1' | 'post_gate_2_sync';
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly startupTimeoutMs: number;

  private serverProcess: ChildProcess | null = null;
  private serverStderrTail = '';
  private startPromise: Promise<{ socketPath: string; runtimeDir: string }> | null = null;
  private disposed = false;
  private reviewerSequence = 0;
  private readonly sessionHandles = new Map<string, HerdrAgentSessionHandle>();

  public constructor(options: TaskHerdrSessionControllerOptions) {
    this.specovoHome = path.resolve(options.specovoHome);
    this.projectId = assertSafeSegment(options.project.name, 'project.name');
    this.changeSlug = assertSafeSegment(options.task.slug, 'task.slug');
    this.project = options.project;
    this.task = options.task;
    this.baseEnv = options.env ?? process.env;
    this.herdrBinary = resolveHerdrBinary(options.herdrBinary, this.baseEnv);
    this.bwrapSandbox = options.bwrapSandbox ?? new BwrapSandbox();
    this.useOuterBwrap = options.useOuterBwrap ?? true;
    this.sandboxStage = options.sandboxStage ?? 'post_gate_1';
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;

    const projectWorktreesRoot = path.join(
      this.specovoHome,
      'projects',
      this.projectId,
      'worktrees',
    );
    const taskWorktreeRoot = path.join(projectWorktreesRoot, this.changeSlug);

    this.codeWorktreePath = assertWithinDirectoryBoundary(
      projectWorktreesRoot,
      options.codeWorktreePath,
    );
    this.specWorktreePath = assertWithinDirectoryBoundary(
      projectWorktreesRoot,
      options.specWorktreePath,
    );
    this.artifactsDirPath = assertWithinDirectoryBoundary(
      projectWorktreesRoot,
      options.artifactsDirPath ?? path.join(taskWorktreeRoot, 'artifacts'),
    );
    this.runtimeDir = assertWithinDirectoryBoundary(
      projectWorktreesRoot,
      options.runtimeDirPath ?? path.join(taskWorktreeRoot, '.runtime'),
    );
    this.skillsDirPath = assertWithinDirectoryBoundary(
      this.specovoHome,
      options.skillsDirPath ?? path.join(this.specovoHome, 'skills', 'development'),
    );
    this.shortRuntimeDir = resolveShortTaskRuntimeSocketDir(this.runtimeDir);
    this.socketPath = path.join(this.shortRuntimeDir, 'h.sock');
    this.configPath = path.join(this.shortRuntimeDir, 'c.toml');
  }

  /**
   * Environment variables propagated to both `Herdr` client calls and `Subagent`'s
   * sandboxed `bash` tool so `herdr` resolves the short task-isolated `AF_UNIX` socket and XDG paths.
   */
  public getClientEnv(): Readonly<Record<string, string>> {
    return {
      HERDR_SOCKET_PATH: this.socketPath,
      HC_SOCKET: this.socketPath,
      HERDR_CONFIG_PATH: this.configPath,
      XDG_CONFIG_HOME: path.join(this.shortRuntimeDir, 'cfg'),
      XDG_DATA_HOME: path.join(this.shortRuntimeDir, 'dat'),
      XDG_STATE_HOME: path.join(this.shortRuntimeDir, 'st'),
      SPECOVO_ACTIVE_SPEC_ROOT: this.specWorktreePath,
      SPECOVO_PROOF_ARTIFACTS_DIR: this.artifactsDirPath,
      SPECOVO_SKILLS_DIR: this.skillsDirPath,
      SHELL: '/bin/bash',
    };
  }

  private collectBlockedSecretEnvVars(): Set<string> {
    const blocked = new Set<string>([DEFAULT_FEISHU_APP_SECRET_ENV_VAR]);
    try {
      const store = new SpecovoStore({ homeDir: this.specovoHome });
      const feishuCfg = store.readFeishuConfig();
      if (feishuCfg.appSecretEnvVar) {
        blocked.add(feishuCfg.appSecretEnvVar);
      }
    } catch {
      // Optional SPECOVO_HOME store lookup when standalone unit fixtures omit feishu.jsonc.
    }
    return blocked;
  }

  private buildExecEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
    const herdrDir = path.dirname(this.herdrBinary);
    const currentPath = this.baseEnv.PATH ?? process.env.PATH ?? '/usr/bin:/bin';
    const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
    if (!pathEntries.includes(herdrDir)) {
      pathEntries.unshift(herdrDir);
    }
    return buildSanitizedSandboxEnv(this.baseEnv, {
      blockedEnvVars: this.collectBlockedSecretEnvVars(),
      extraEnv: {
        PATH: pathEntries.join(path.delimiter),
        ...this.getClientEnv(),
        ...(extraEnv ?? {}),
      },
    });
  }

  private async runHerdrCommand(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ stdout: string; stderr: string }> {
    if (options?.signal?.aborted) {
      throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr command cancelled by AbortSignal');
    }
    try {
      const result = await execFileAsync(this.herdrBinary, [...args], {
        env: this.buildExecEnv(),
        timeout: options?.timeoutMs ?? 60_000,
        signal: options?.signal,
        maxBuffer: 16 * 1024 * 1024,
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      if (options?.signal?.aborted) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr command cancelled by AbortSignal');
      }
      const errObj = error as {
        stderr?: string;
        stdout?: string;
        killed?: boolean;
        signal?: string;
        message?: string;
      };
      const stderr = typeof errObj.stderr === 'string' ? errObj.stderr : '';
      const parsedErr = parseHerdrErrorFromStderr(stderr);
      const detail = parsedErr.code
        ? `${parsedErr.code}: ${parsedErr.message ?? 'unknown error'}`
        : parsedErr.message || errObj.message || 'Herdr command failed';
      const srvTail = this.serverStderrTail.trim();
      const fullDetail = srvTail ? `${detail} [server stderr: ${srvTail}]` : detail;
      const wrapped = new Error(`herdr ${args.join(' ')} failed (${fullDetail})`) as Error & {
        herdrErrorCode?: string;
        stderr?: string;
      };
      if (parsedErr.code) {
        wrapped.herdrErrorCode = parsedErr.code;
      }
      wrapped.stderr = stderr;
      throw wrapped;
    }
  }

  private async runHerdrJsonCommand<TResult = Record<string, unknown>>(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<TResult> {
    const { stdout } = await this.runHerdrCommand(args, options);
    const trimmed = stdout.trim();
    const parsed = JSON.parse(trimmed) as {
      result?: TResult;
      error?: { code?: string; message?: string };
    };
    if (parsed.error) {
      const err = new Error(
        `herdr ${args.join(' ')} returned error (${parsed.error.code ?? 'error'}: ${parsed.error.message ?? ''})`,
      ) as Error & { herdrErrorCode?: string };
      err.herdrErrorCode = parsed.error.code;
      throw err;
    }
    return (parsed.result ?? (parsed as unknown as TResult)) as TResult;
  }

  /**
   * Starts the task-scoped `herdr server` inside outer `bwrap` (`post_gate_1`) if not yet running.
   */
  public async ensureStarted(
    signal?: AbortSignal,
  ): Promise<{ socketPath: string; runtimeDir: string }> {
    if (this.disposed) {
      throw new AgentRuntimeError(
        'SUBAGENT_CANCELLED',
        `TaskHerdrSessionController for "${this.changeSlug}" has already been disposed`,
      );
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.startServerInternal(signal).catch((err) => {
      this.startPromise = null;
      throw err;
    });
    return this.startPromise;
  }

  private async startServerInternal(
    signal?: AbortSignal,
  ): Promise<{ socketPath: string; runtimeDir: string }> {
    await fs.mkdir(path.join(this.runtimeDir, 'cfg'), { recursive: true });
    await fs.mkdir(path.join(this.runtimeDir, 'dat'), { recursive: true });
    await fs.mkdir(path.join(this.runtimeDir, 'st'), { recursive: true });
    await fs.mkdir(this.artifactsDirPath, { recursive: true });
    await emitCuratedSkills({
      homeDir: this.specovoHome,
      skillsDir: path.join(this.specovoHome, 'skills'),
    });
    const hostShellWrapper = path.join(this.runtimeDir, 'shell.sh');
    const shortShellWrapper = path.join(this.shortRuntimeDir, 'shell.sh');
    await fs.writeFile(
      hostShellWrapper,
      '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(this.runtimeDir, 'c.toml'),
      buildHerdrServerConfigToml(shortShellWrapper),
      'utf8',
    );

    // Bridge `/tmp/spv-<hash> -> <runtimeDir>` on the host so host-side `herdr` client commands
    // reach the exact same `< 108`-byte `AF_UNIX` socket bound inside `bwrap`.
    try {
      const existingTarget = await fs.readlink(this.shortRuntimeDir);
      if (existingTarget !== this.runtimeDir) {
        await fs.symlink(this.runtimeDir, this.shortRuntimeDir);
      }
    } catch {
      await fs.symlink(this.runtimeDir, this.shortRuntimeDir).catch(() => undefined);
    }

    const clientEnv = this.getClientEnv();
    const execEnv = this.buildExecEnv();

    let child: ChildProcess;
    if (this.useOuterBwrap) {
      let globalAppSecretEnvVar: string | undefined;
      try {
        const store = new SpecovoStore({ homeDir: this.specovoHome });
        globalAppSecretEnvVar = store.readFeishuConfig().appSecretEnvVar;
      } catch {
        // Optional when running standalone unit tests without feishu.jsonc.
      }
      const execProject: ExecutionProjectConfig = {
        name: this.project.name,
        repoPath: this.project.repoPath,
        maintainers: this.project.maintainers,
        ...(this.project.members ? { members: this.project.members } : {}),
        initialized: this.project.initialized,
      };
      const execTask: ExecutionChangeState = {
        slug: this.task.slug,
        project: this.task.project,
        stage: this.task.stage,
        threadId: this.task.threadId,
        requesterId: this.task.requesterId,
        ...(this.task.codeBaseRef ? { codeBaseRef: this.task.codeBaseRef } : {}),
        ...(this.task.codeBaseSha ? { codeBaseSha: this.task.codeBaseSha } : {}),
        ...(this.task.codeTargetBranch ? { codeTargetBranch: this.task.codeTargetBranch } : {}),
        specWorktreePath: this.specWorktreePath,
        codeWorktreePath: this.codeWorktreePath,
        ...(this.task.riskTier ? { riskTier: this.task.riskTier } : {}),
        ...(this.task.flaggedDecisions ? { flaggedDecisions: this.task.flaggedDecisions } : {}),
        ...(this.task.checkedDecisions ? { checkedDecisions: this.task.checkedDecisions } : {}),
        ...(this.task.gate1ApprovedBy ? { gate1ApprovedBy: this.task.gate1ApprovedBy } : {}),
        ...(this.task.gate2ApprovedBy ? { gate2ApprovedBy: this.task.gate2ApprovedBy } : {}),
        ...(this.task.approvalState ? { approvalState: this.task.approvalState as never } : {}),
      };
      const bwrapSpec = await this.bwrapSandbox.buildCommandSpec({
        specovoHome: this.specovoHome,
        project: execProject,
        task: execTask,
        stage: this.sandboxStage,
        callerRole: 'subagent_cli',
        ...(globalAppSecretEnvVar ? { globalAppSecretEnvVar } : {}),
        cwd: this.codeWorktreePath,
        command: `exec ${shellQuote(this.herdrBinary)} server`,
        extraEnv: {
          ...clientEnv,
          ...(execEnv.PATH ? { PATH: execEnv.PATH } : {}),
        },
      });
      child = spawn(bwrapSpec.binary, bwrapSpec.args, {
        env: bwrapSpec.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } else {
      child = spawn(this.herdrBinary, ['server'], {
        cwd: this.codeWorktreePath,
        env: execEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    }

    this.serverProcess = child;
    this.serverStderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      this.serverStderrTail = `${this.serverStderrTail}${chunk.toString('utf8')}`.slice(-4096);
    });

    const onAbort = (): void => {
      void this.dispose();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const deadline = Date.now() + this.startupTimeoutMs;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr startup aborted');
        }
        if (child.exitCode !== null) {
          throw new Error(
            `Herdr server exited prematurely with code ${String(child.exitCode)}: ${this.serverStderrTail.trim()}`,
          );
        }
        try {
          const { stdout } = await this.runHerdrCommand(['status'], {
            timeoutMs: 2_500,
            signal,
          });
          if (stdout.includes('status: running')) {
            return {
              socketPath: this.socketPath,
              runtimeDir: this.runtimeDir,
            };
          }
        } catch {
          // Socket not yet accepting connections; retry shortly.
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      throw new Error(
        `Timed out waiting for Herdr server on ${this.socketPath}: ${this.serverStderrTail.trim()}`,
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async waitForShellReady(paneId: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const result = await this.runHerdrJsonCommand<{
          process_info?: { shell_pid?: number };
        }>(['pane', 'process-info', '--pane', paneId], {
          timeoutMs: 2_000,
          signal,
        });
        if ((result.process_info?.shell_pid ?? 0) > 0) {
          return;
        }
      } catch {
        // Shell initializing.
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  /**
   * Spawns a new interactive `Coder` or fresh-session `Reviewer` harness pane inside `Herdr`.
   * Enforces that every `Reviewer` run receives a brand-new unique pane, workspace, and
   * blank CLI session even when `Coder` and `Reviewer` share the same harness configuration.
   */
  public async startAgentSession(
    options: StartHerdrAgentSessionOptions,
  ): Promise<HerdrAgentSessionHandle> {
    await this.ensureStarted(options.signal);

    const slot = options.slot;
    const harness = options.harness ?? options.roleConfig?.harness;
    if (!harness || !ALLOWED_CODING_HARNESSES.includes(harness)) {
      throw new AgentRuntimeError(
        'DISALLOWED_CLI_ENGINE',
        `Unsupported coding harness "${String(harness)}"; allowed harnesses: ${ALLOWED_CODING_HARNESSES.join(', ')}`,
      );
    }

    let sessionName: string;
    if (slot === 'reviewer') {
      this.reviewerSequence += 1;
      const suffix = crypto.randomBytes(2).toString('hex');
      const requested = options.agentName
        ? assertValidHerdrAgentName(options.agentName)
        : `reviewer-r${this.reviewerSequence}-${suffix}`;
      if (requested === 'coder' || this.sessionHandles.has(requested)) {
        sessionName = assertValidHerdrAgentName(`reviewer-r${this.reviewerSequence}-${suffix}`);
      } else {
        sessionName = requested;
      }
    } else {
      sessionName = assertValidHerdrAgentName(options.agentName ?? 'coder');
      if (this.sessionHandles.has(sessionName)) {
        throw new AgentRuntimeError(
          'INVALID_IDENTIFIER',
          `Herdr session "${sessionName}" already exists; send prompts to it or close it before starting a duplicate`,
        );
      }
    }

    const cliSessionId =
      slot === 'reviewer' || options.cliSessionId === undefined
        ? crypto.randomUUID()
        : assertSafeSegment(options.cliSessionId, 'cliSessionId');
    const freshBlankSession = slot === 'reviewer' || options.cliSessionId === undefined;
    const cliArgs = sanitizeInteractiveHarnessArgs(
      options.cliArgs ?? options.roleConfig?.args,
      slot,
    );

    const execEnv = this.buildExecEnv();
    const workspacePathEnv = execEnv.PATH ?? '/usr/bin:/bin';

    const combinedWorkspaceEnv: Record<string, string> = {
      ...this.getClientEnv(),
      PATH: workspacePathEnv,
      SPECOVO_CLI_SLOT: slot,
      SPECOVO_CLI_HARNESS: harness,
      SPECOVO_CLI_SESSION_ID: cliSessionId,
      ...(options.extraEnv ?? {}),
    };

    const wsCreateArgs = [
      'workspace',
      'create',
      '--cwd',
      this.codeWorktreePath,
      '--label',
      sessionName,
      '--no-focus',
    ];
    for (const [key, value] of Object.entries(combinedWorkspaceEnv)) {
      wsCreateArgs.push('--env', `${key}=${value}`);
    }

    const created = await this.runHerdrJsonCommand<{
      workspace: { workspace_id: string };
      root_pane: { pane_id: string };
    }>(wsCreateArgs, {
      timeoutMs: 10_000,
      signal: options.signal,
    });

    const workspaceId = created.workspace.workspace_id;
    const paneId = created.root_pane.pane_id;

    await this.waitForShellReady(paneId, options.signal);

    const startArgs = [
      'agent',
      'start',
      sessionName,
      '--kind',
      harness,
      '--pane',
      paneId,
      '--timeout',
      String(options.startupTimeoutMs ?? 30_000),
      ...(cliArgs.length > 0 ? ['--', ...cliArgs] : []),
    ];

    let snapshot: HerdrAgentSnapshot;
    try {
      const started = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(
        startArgs,
        {
          timeoutMs: (options.startupTimeoutMs ?? 30_000) + 5_000,
          signal: options.signal,
        },
      );
      snapshot = parseAgentInfoRecord(started.agent);
    } catch (error) {
      const errCode = (error as { herdrErrorCode?: string }).herdrErrorCode;
      if (errCode === 'agent_not_ready') {
        snapshot = await this.getSession(sessionName, options.signal);
      } else {
        throw error;
      }
    }

    if (
      options.initialPrompt &&
      (snapshot.status === 'idle' || snapshot.status === 'done')
    ) {
      snapshot = await this.promptSession(sessionName, options.initialPrompt, {
        wait: options.waitForInitialPrompt ?? false,
        timeoutMs: options.promptTimeoutMs,
        signal: options.signal,
      });
    }

    const handle: HerdrAgentSessionHandle = {
      sessionName,
      slot,
      harness,
      engine: harness,
      cliSessionId,
      freshBlankSession,
      workspaceId,
      paneId,
      cliArgs,
      initialSnapshot: snapshot,
    };
    this.sessionHandles.set(sessionName, handle);
    return handle;
  }

  public getSessionHandle(target: string): HerdrAgentSessionHandle | undefined {
    return this.sessionHandles.get(target);
  }

  public async getSession(target: string, signal?: AbortSignal): Promise<HerdrAgentSnapshot> {
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(
      ['agent', 'get', target],
      { timeoutMs: 10_000, signal },
    );
    return parseAgentInfoRecord(res.agent);
  }

  public async listSessions(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    const res = await this.runHerdrJsonCommand<{ agents?: Array<Record<string, unknown>> }>(
      ['agent', 'list'],
      { timeoutMs: 10_000, signal },
    );
    return (res.agents ?? []).map((item) => parseAgentInfoRecord(item));
  }

  public async promptSession(
    target: string,
    promptText: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    if (typeof promptText !== 'string' || promptText.trim().length === 0) {
      throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'Herdr promptText must be non-empty');
    }
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'prompt', target, promptText];
    if (options?.wait ?? true) {
      args.push('--wait', '--timeout', String(timeoutMs));
    }
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
  }

  /**
   * Sends interactive text into an active `Herdr` agent session:
   * - When the agent is `idle` or `done`, uses `herdr agent prompt` (ordered bracketed paste + Enter).
   * - When the agent is `blocked` on an interactive question or dialog, delivers the reply via
   *   `herdr pane send-text <paneId>` + `herdr pane send-keys <paneId> enter`, then optionally waits
   *   for the agent to settle (`idle` / `done` / `blocked`).
   */
  public async sendToSession(
    target: string,
    text: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'Herdr input text must be non-empty');
    }
    const current = await this.getSession(target, options?.signal);
    if (current.status === 'blocked') {
      const paneId = current.paneId || this.sessionHandles.get(target)?.paneId;
      if (!paneId) {
        throw new Error(`Cannot resolve paneId for blocked Herdr agent "${target}"`);
      }
      await this.runHerdrCommand(['pane', 'send-text', paneId, text], {
        timeoutMs: 10_000,
        signal: options?.signal,
      });
      await this.runHerdrCommand(['pane', 'send-keys', paneId, 'enter'], {
        timeoutMs: 10_000,
        signal: options?.signal,
      });
      if (options?.wait ?? true) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return this.waitSession(target, {
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
      }
      return this.getSession(target, options?.signal);
    }

    return this.promptSession(target, text, options);
  }

  public async sendKeysToSession(
    target: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    await this.runHerdrCommand(['agent', 'send-keys', target, ...keys], {
      timeoutMs: 10_000,
      signal,
    });
  }

  public async waitSession(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'wait', target, '--timeout', String(timeoutMs)];
    for (const status of options?.until ?? []) {
      args.push('--until', status);
    }
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
  }

  public async readSession(
    target: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped' | 'detection';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    const lines = String(options?.lines ?? 140);
    const source = options?.source ?? 'recent-unwrapped';
    try {
      const { stdout } = await this.runHerdrCommand(
        ['agent', 'read', target, '--source', source, '--lines', lines],
        {
          timeoutMs: 15_000,
          signal: options?.signal,
        },
      );
      return stdout;
    } catch (error) {
      const handle = this.sessionHandles.get(target);
      if (handle && source !== 'detection') {
        const { stdout } = await this.runHerdrCommand(
          ['pane', 'read', handle.paneId, '--source', source, '--lines', lines],
          {
            timeoutMs: 15_000,
            signal: options?.signal,
          },
        );
        return stdout;
      }
      throw error;
    }
  }

  public async closeSession(target: string): Promise<void> {
    const handle = this.sessionHandles.get(target);
    this.sessionHandles.delete(target);
    if (handle) {
      await this.runHerdrCommand(['workspace', 'close', handle.workspaceId]).catch(() => undefined);
      return;
    }
    const snapshot = await this.getSession(target).catch(() => undefined);
    if (snapshot?.workspaceId) {
      await this.runHerdrCommand(['workspace', 'close', snapshot.workspaceId]).catch(
        () => undefined,
      );
    }
  }

  /**
   * Stops the task-scoped `Herdr` server cleanly and terminates the outer `bwrap` holder
   * (`--die-with-parent`), ensuring zero orphan CLI or child processes survive teardown.
   */
  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.sessionHandles.clear();

    if (this.startPromise) {
      await this.runHerdrCommand(['server', 'stop'], { timeoutMs: 3_000 }).catch(() => undefined);
    }

    const proc = this.serverProcess;
    this.serverProcess = null;
    this.startPromise = null;
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            proc.kill('SIGKILL');
          }
          resolve();
        }, 1_500);
        proc.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.kill('SIGTERM');
      });
    }

    await fs.unlink(this.shortRuntimeDir).catch(() => undefined);
  }
}

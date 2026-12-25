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
import { emitCuratedSkills } from '../storage/curated-skills.js';
import { DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES } from '../storage/schemas.js';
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
import type { HerdrPromptBinding } from './prompts.js';

const execFileAsync = promisify(execFile);

/**
 * Default global named host `Herdr` session shared across all active SpecOvO projects and
 * workflows (`herdr --session specovo`), attachable anytime via `herdr session attach specovo`.
 */
export const GLOBAL_SPECOVO_HERDR_SESSION = 'specovo';

export const DEFAULT_HERDR_IDLE_TIMEOUT_MS = DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES * 60_000;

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
  readonly alias?: string;
  readonly slot: ExternalCliSlot;
  readonly harness: AllowedCodingHarness;
  readonly engine: AllowedCodingHarness;
  readonly cliSessionId: string;
  readonly freshBlankSession: boolean;
  readonly workspaceId: string;
  readonly tabId?: string;
  readonly paneId: string;
  readonly cliArgs: readonly string[];
  readonly initialSnapshot: HerdrAgentSnapshot;
}

export interface TaskHerdrSessionControllerOptions {
  readonly specovoHome: string;
  readonly project: ProjectAgentConfig;
  readonly task: TaskAgentState;
  /**
   * Named host `Herdr` session (`herdr --session <sessionName>`).
   * Defaults to `GLOBAL_SPECOVO_HERDR_SESSION` (`'specovo'`); override in unit tests for isolation.
   */
  readonly sessionName?: string;
  /**
   * Optional explicit `HERDR_SOCKET_PATH` override for specialized isolated socket tests.
   * When omitted (the default), coordinates over the named host `Herdr` session (`--session`).
   */
  readonly socketPath?: string;
  /** Flattened single workflow Git worktree (`projects/<project>/worktrees/<slug>/`). */
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly runtimeDirPath?: string;
  readonly herdrBinary?: string;
  /** @deprecated Retained for caller compatibility; global `specovo` session runs directly on host. */
  readonly bwrapSandbox?: BwrapSandbox;
  /** @deprecated Retained for caller compatibility; global `specovo` session runs directly on host. */
  readonly useOuterBwrap?: boolean;
  /**
   * Idle daemon reclamation timeout in milliseconds (`0` disables).
   * Takes precedence over `herdrIdleTimeoutMinutes` when supplied.
   */
  readonly idleTimeoutMs?: number;
  /**
   * Idle daemon reclamation timeout in minutes (`0` disables; defaults to `15` minutes = `900_000` ms).
   */
  readonly herdrIdleTimeoutMinutes?: number;
  /**
   * Optional polling interval in milliseconds for checking pane idle state while the daemon is running.
   * Defaults to `clamp(idleTimeoutMs / 2, 25, 30_000)`.
   */
  readonly idleCheckIntervalMs?: number;
  /** Optional callback invoked whenever the idle monitor automatically stops the Herdr session. */
  readonly onIdleReclaimed?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number;
  readonly now?: () => number;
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

export interface RunHerdrTurnOptions {
  readonly slot: ExternalCliSlot;
  readonly prompt: string;
  readonly agentName?: string;
  readonly harness?: AllowedCodingHarness;
  readonly roleConfig?: ResolvedDevelopmentRoleConfig;
  readonly cliArgs?: readonly string[];
  readonly startupTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface RunHerdrTurnResult {
  readonly handle: HerdrAgentSessionHandle;
  readonly snapshot: HerdrAgentSnapshot;
}

const HERDR_AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const HERDR_SESSION_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Maps SpecOvO coding harness identifiers to official `herdr integration install <target>` names
 * so `Herdr` (`resume_agents_on_restore = true`) can track and auto-restore interrupted `Coder` sessions.
 */
export const HERDR_INTEGRATION_TARGETS: Readonly<Record<AllowedCodingHarness, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'antigravity-cli',
};

export type HerdrIntegrationInstallState = 'installed' | 'not_installed' | 'outdated' | 'unknown';

/**
 * Parses `herdr integration status` stdout lines (e.g. `claude: installed (...)`,
 * `antigravity-cli: not installed (...)`, `pi: outdated (...)`).
 */
export function parseHerdrIntegrationStatus(
  stdout: string,
): Map<string, HerdrIntegrationInstallState> {
  const result = new Map<string, HerdrIntegrationInstallState>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = /^([a-z0-9_-]+)(?:\s*\([^)]*\))?:\s*(.+)$/i.exec(line);
    if (!match) {
      continue;
    }
    const target = match[1]!.toLowerCase();
    const rhs = match[2]!.trim().toLowerCase();
    if (rhs.startsWith('not installed')) {
      result.set(target, 'not_installed');
    } else if (rhs.startsWith('outdated')) {
      result.set(target, 'outdated');
    } else if (rhs.startsWith('installed')) {
      result.set(target, 'installed');
    } else {
      result.set(target, 'unknown');
    }
  }
  return result;
}

const AMBIENT_HERDR_ENV_VARS = [
  'HERDR_SOCKET_PATH',
  'HC_SOCKET',
  'HERDR_CONFIG_PATH',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'HERDR_SESSION',
] as const;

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
    'resume_agents_on_restore = true',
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

function assertValidHerdrSessionName(name: string): string {
  if (!HERDR_SESSION_NAME_PATTERN.test(name)) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid Herdr session name "${name}": must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`,
    );
  }
  return name;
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

function sanitizeShortToken(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const base = cleaned.slice(0, maxLen) || fallback;
  return base;
}

function buildHerdrAgentBasePrefix(params: {
  readonly projectId: string;
  readonly changeSlug: string;
}): string {
  const rawProj = sanitizeShortToken(params.projectId, 6, 'proj');
  const shortProj = /^[a-z]/.test(rawProj) ? rawProj : `p${rawProj.slice(0, 5)}`;
  const shortSlug = sanitizeShortToken(params.changeSlug, 8, 'wf');
  const digest = crypto
    .createHash('sha256')
    .update(`${params.projectId}\0${params.changeSlug}`)
    .digest('hex')
    .slice(0, 4);
  return `${shortProj}-${shortSlug}-${digest}`;
}

/**
 * Generates the globally unique reviewer agent name prefix (`<shortProj>-<shortSlug>-<hash4>-r`)
 * matching `buildUniqueHerdrAgentName(..., { slot: 'reviewer', reviewerRound: N })` so
 * `${prefix}<N>` is always valid `[a-z][a-z0-9_-]{0,31}` and `<= 32` chars.
 */
export function buildUniqueHerdrReviewerPrefix(params: {
  readonly projectId: string;
  readonly changeSlug: string;
}): string {
  return assertValidHerdrAgentName(`${buildHerdrAgentBasePrefix(params)}-r`);
}

/**
 * Generates a globally unique `<= 32`-character live Herdr agent name
 * (`<shortProj>-<shortSlug>-<hash4>-c` / `-r<N>`) so parallel projects and workflows
 * sharing `herdr --session specovo` never collide on live agent names.
 */
export function buildUniqueHerdrAgentName(params: {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly slot: ExternalCliSlot;
  readonly reviewerRound?: number;
  readonly customName?: string;
  readonly disambiguator?: string;
}): string {
  const prefix = buildHerdrAgentBasePrefix(params);

  let suffix: string;
  if (params.slot === 'reviewer') {
    const round = Math.max(1, Math.floor(params.reviewerRound ?? 1));
    suffix = params.disambiguator ? `r${round}-${params.disambiguator}` : `r${round}`;
  } else {
    const custom = params.customName?.trim().toLowerCase();
    if (custom && custom !== 'coder') {
      const cleanCustom = sanitizeShortToken(custom, 7, 'c');
      suffix = params.disambiguator ? `c-${cleanCustom.slice(0, 4)}-${params.disambiguator}` : `c-${cleanCustom}`;
    } else {
      suffix = params.disambiguator ? `c-${params.disambiguator}` : 'c';
    }
  }

  const combined = `${prefix}-${suffix}`.slice(0, 32).replace(/[-_]+$/, '');
  return assertValidHerdrAgentName(combined);
}

function resolveHostHerdrConfigDir(env: NodeJS.ProcessEnv): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && path.isAbsolute(xdgConfigHome)) {
    return path.join(path.resolve(xdgConfigHome), 'herdr');
  }
  const homeDir = env.HOME?.trim() || os.homedir();
  return path.join(path.resolve(homeDir), '.config', 'herdr');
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

function resolveIdleTimeoutMs(options: TaskHerdrSessionControllerOptions): number {
  if (options.idleTimeoutMs !== undefined) {
    return Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? Math.floor(options.idleTimeoutMs)
      : 0;
  }
  if (options.herdrIdleTimeoutMinutes !== undefined) {
    return Number.isFinite(options.herdrIdleTimeoutMinutes) && options.herdrIdleTimeoutMinutes > 0
      ? Math.floor(options.herdrIdleTimeoutMinutes * 60_000)
      : 0;
  }
  return DEFAULT_HERDR_IDLE_TIMEOUT_MS;
}

interface SharedHerdrSessionState {
  readonly key: string;
  readonly sessionName: string;
  readonly customSocketPath?: string;
  readonly herdrBinary: string;
  readonly herdrConfigDir: string;
  serverProcess: ChildProcess | null;
  stderrLogPath: string | null;
  running: boolean;
  startPromise: Promise<void> | null;
  activeCommandCount: number;
  idleSinceMs: number | null;
  idleMonitorTimer: ReturnType<typeof setInterval> | null;
  idleCheckInProgress: boolean;
  lastEffectiveIdleTimeoutMs: number;
  lastEffectiveCheckIntervalMs: number;
  readonly lastPaneSeqs: Map<string, number | undefined>;
  readonly controllers: Set<TaskHerdrSessionController>;
}

const SHARED_HERDR_SESSIONS = new Map<string, SharedHerdrSessionState>();

function getOrCreateSharedSession(params: {
  readonly sessionName: string;
  readonly customSocketPath?: string;
  readonly herdrBinary: string;
  readonly herdrConfigDir: string;
}): SharedHerdrSessionState {
  const key = params.customSocketPath
    ? `socket:${params.customSocketPath}`
    : `session:${params.herdrConfigDir}::${params.sessionName}`;
  const existing = SHARED_HERDR_SESSIONS.get(key);
  if (existing) {
    return existing;
  }
  const created: SharedHerdrSessionState = {
    key,
    sessionName: params.sessionName,
    ...(params.customSocketPath ? { customSocketPath: params.customSocketPath } : {}),
    herdrBinary: params.herdrBinary,
    herdrConfigDir: params.herdrConfigDir,
    serverProcess: null,
    stderrLogPath: null,
    running: false,
    startPromise: null,
    activeCommandCount: 0,
    idleSinceMs: null,
    idleMonitorTimer: null,
    idleCheckInProgress: false,
    lastEffectiveIdleTimeoutMs: DEFAULT_HERDR_IDLE_TIMEOUT_MS,
    lastEffectiveCheckIntervalMs: 30_000,
    lastPaneSeqs: new Map(),
    controllers: new Set(),
  };
  SHARED_HERDR_SESSIONS.set(key, created);
  return created;
}

/**
 * Manages a workflow's dedicated Herdr **Workspace** (`<projectId>/<changeSlug>`) inside
 * SpecOvO's single global named host `Herdr` session (`herdr --session specovo`, overridable
 * via `sessionName` for isolated unit tests), driving persistent multi-turn interactive `Coder`
 * panes in the primary tab and isolated fresh-session `Reviewer` tabs inside the same workspace,
 * with shared global idle reclamation (`development.herdrIdleTimeoutMinutes` / `idleTimeoutMs`)
 * and transparent lazy restart on subsequent turns.
 */
export class TaskHerdrSessionController {
  public readonly sessionName: string;
  public readonly workspaceLabel: string;
  public readonly specovoHome: string;
  public readonly projectId: string;
  public readonly changeSlug: string;
  public readonly worktreePath: string;
  public readonly runtimeDir: string;
  public readonly shortRuntimeDir: string;
  public readonly socketPath: string;
  public readonly configPath: string;
  public readonly herdrBinary: string;

  private readonly customSocketPath?: string;
  private readonly herdrConfigDir: string;
  private readonly sharedSession: SharedHerdrSessionState;
  private readonly specRootPath: string;
  private readonly artifactsDirPath: string;
  private readonly scratchDirPath: string;
  private readonly skillsDirPath: string;
  private readonly defaultCoderAgentName: string;
  private readonly reviewerAgentPrefix: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly startupTimeoutMs: number;
  private readonly explicitIdleCheckIntervalMs?: number;
  private _idleTimeoutMs: number;
  private idleCheckIntervalMs: number;
  private readonly onIdleReclaimed?: () => void;
  private readonly nowFn: () => number;

  private disposed = false;
  private idleReclaimed = false;
  private idleReclaimedCount = 0;
  private _workspaceId: string | null = null;
  private primaryPaneId: string | null = null;
  private primaryTabId: string | null = null;
  private primaryPaneClaimed = false;
  private workspacePromise: Promise<{
    workspaceId: string;
    primaryPaneId: string;
    primaryTabId?: string;
  }> | null = null;
  private reviewerSequence = 0;
  private readonly sessionHandles = new Map<string, HerdrAgentSessionHandle>();
  private readonly sessionAliases = new Map<string, HerdrAgentSessionHandle>();
  private readonly daemonStoppedListeners = new Set<() => void>();

  public constructor(options: TaskHerdrSessionControllerOptions) {
    this.specovoHome = path.resolve(options.specovoHome);
    this.projectId = assertSafeSegment(options.project.name, 'project.name');
    this.changeSlug = assertSafeSegment(options.task.slug, 'task.slug');
    this.baseEnv = options.env ?? process.env;
    this.sessionName = assertValidHerdrSessionName(
      options.sessionName ??
        (this.baseEnv.SPECOVO_HERDR_SESSION?.trim() || GLOBAL_SPECOVO_HERDR_SESSION),
    );
    this.workspaceLabel = `${this.projectId}/${this.changeSlug}`;
    this.defaultCoderAgentName = buildUniqueHerdrAgentName({
      projectId: this.projectId,
      changeSlug: this.changeSlug,
      slot: 'coder',
    });
    this.reviewerAgentPrefix = buildUniqueHerdrReviewerPrefix({
      projectId: this.projectId,
      changeSlug: this.changeSlug,
    });
    this.herdrBinary = resolveHerdrBinary(options.herdrBinary, this.baseEnv);
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.explicitIdleCheckIntervalMs =
      options.idleCheckIntervalMs !== undefined
        ? Math.max(10, Math.floor(options.idleCheckIntervalMs))
        : undefined;
    this._idleTimeoutMs = resolveIdleTimeoutMs(options);
    this.idleCheckIntervalMs =
      this.explicitIdleCheckIntervalMs !== undefined
        ? this.explicitIdleCheckIntervalMs
        : this._idleTimeoutMs > 0
          ? Math.max(25, Math.min(Math.floor(this._idleTimeoutMs / 2), 30_000))
          : 0;
    this.onIdleReclaimed = options.onIdleReclaimed;
    this.nowFn = options.now ?? Date.now;
    this.customSocketPath = options.socketPath ? path.resolve(options.socketPath) : undefined;
    this.herdrConfigDir = resolveHostHerdrConfigDir(this.baseEnv);

    const projectDir = path.join(this.specovoHome, 'projects', this.projectId);
    const projectWorktreesRoot = path.join(projectDir, 'worktrees');
    const projectArtifactsRoot = path.join(projectDir, 'artifacts');
    const defaultWorktree = path.join(projectWorktreesRoot, this.changeSlug);
    const defaultArtifactsDir = path.join(projectArtifactsRoot, this.changeSlug);

    const resolvedWorktree = options.worktreePath ?? defaultWorktree;
    this.worktreePath = assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedWorktree);
    this.specRootPath = path.join(this.worktreePath, 'spec');

    this.artifactsDirPath = assertWithinDirectoryBoundary(
      projectDir,
      options.artifactsDirPath ?? defaultArtifactsDir,
    );
    this.scratchDirPath = assertWithinDirectoryBoundary(
      projectDir,
      path.join(projectArtifactsRoot, 'tmp'),
    );
    this.runtimeDir = assertWithinDirectoryBoundary(
      projectDir,
      options.runtimeDirPath ?? path.join(this.artifactsDirPath, '.runtime'),
    );
    this.skillsDirPath = assertWithinDirectoryBoundary(
      this.specovoHome,
      options.skillsDirPath ?? path.join(this.specovoHome, 'skills', 'development'),
    );
    this.shortRuntimeDir = resolveShortTaskRuntimeSocketDir(this.runtimeDir);
    this.socketPath =
      this.customSocketPath ??
      path.join(this.herdrConfigDir, 'sessions', this.sessionName, 'herdr.sock');
    this.configPath = path.join(
      this.specovoHome,
      'run',
      'herdr',
      this.sessionName,
      'herdr.toml',
    );

    this.sharedSession = getOrCreateSharedSession({
      sessionName: this.sessionName,
      ...(this.customSocketPath ? { customSocketPath: this.customSocketPath } : {}),
      herdrBinary: this.herdrBinary,
      herdrConfigDir: this.herdrConfigDir,
    });
  }

  /**
   * Stops (and optionally deletes) a named global `Herdr` session on the host.
   * Useful for daemon shutdown or cleaning up isolated test sessions in `afterEach`/`finally`.
   */
  public static async stopGlobalSession(
    sessionName: string = GLOBAL_SPECOVO_HERDR_SESSION,
    options?: {
      readonly herdrBinary?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly deleteSession?: boolean;
    },
  ): Promise<void> {
    const safeName = assertValidHerdrSessionName(sessionName);
    const env = options?.env ?? process.env;
    const herdrBin = resolveHerdrBinary(options?.herdrBinary, env);
    const herdrConfigDir = resolveHostHerdrConfigDir(env);
    const key = `session:${herdrConfigDir}::${safeName}`;
    const entry = SHARED_HERDR_SESSIONS.get(key);

    if (entry) {
      TaskHerdrSessionController.stopSharedIdleMonitor(entry);
    }

    const cleanEnv = { ...env };
    for (const k of AMBIENT_HERDR_ENV_VARS) {
      delete cleanEnv[k];
    }

    await execFileAsync(herdrBin, ['session', 'stop', safeName], {
      env: cleanEnv,
      timeout: 5_000,
    }).catch(async () => {
      await execFileAsync(herdrBin, ['--session', safeName, 'server', 'stop'], {
        env: cleanEnv,
        timeout: 3_000,
      }).catch(() => undefined);
    });

    if (entry?.serverProcess && entry.serverProcess.exitCode === null) {
      const proc = entry.serverProcess;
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

    if (entry) {
      entry.serverProcess = null;
      entry.running = false;
      entry.startPromise = null;
      entry.idleSinceMs = null;
      entry.lastPaneSeqs.clear();
      for (const ctrl of [...entry.controllers]) {
        ctrl.resetWorkflowHandleCache();
      }
      SHARED_HERDR_SESSIONS.delete(key);
    }

    if (options?.deleteSession) {
      await execFileAsync(herdrBin, ['session', 'delete', safeName], {
        env: cleanEnv,
        timeout: 5_000,
      }).catch(() => undefined);
    }
  }

  public get idleTimeoutMs(): number {
    return this._idleTimeoutMs;
  }

  public get workspaceId(): string | null {
    return this._workspaceId;
  }

  /**
   * Dynamically updates the controller's idle daemon reclamation timeout (in minutes; `0` disables)
   * when effective configuration changes between turns or wakes, re-arming or stopping the shared
   * idle monitor immediately as appropriate.
   */
  public setIdleTimeoutMinutes(minutes: number): void {
    const nextIdleTimeoutMs =
      Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes * 60_000) : 0;
    if (nextIdleTimeoutMs === this._idleTimeoutMs) {
      return;
    }
    this._idleTimeoutMs = nextIdleTimeoutMs;
    this.idleCheckIntervalMs =
      this.explicitIdleCheckIntervalMs !== undefined
        ? this.explicitIdleCheckIntervalMs
        : nextIdleTimeoutMs > 0
          ? Math.max(25, Math.min(Math.floor(nextIdleTimeoutMs / 2), 30_000))
          : 0;
    if (!this.disposed && this.isDaemonRunning()) {
      this.reconcileSharedIdleMonitor();
    }
  }

  public isDaemonRunning(): boolean {
    if (this.disposed) {
      return false;
    }
    if (!this.sharedSession.running) {
      return false;
    }
    if (this.sharedSession.serverProcess && this.sharedSession.serverProcess.exitCode !== null) {
      this.sharedSession.running = false;
      this.sharedSession.serverProcess = null;
      this.sharedSession.startPromise = null;
      return false;
    }
    return true;
  }

  public isIdleReclaimed(): boolean {
    return !this.disposed && this.idleReclaimed && !this.isDaemonRunning();
  }

  public getIdleReclaimCount(): number {
    return this.idleReclaimedCount;
  }

  /**
   * Subscribes to daemon stop events (both shared session idle reclamation and workflow `dispose()`).
   * Returns an unsubscribe function.
   */
  public onDaemonStopped(listener: () => void): () => void {
    this.daemonStoppedListeners.add(listener);
    return () => {
      this.daemonStoppedListeners.delete(listener);
    };
  }

  private notifyDaemonStopped(): void {
    for (const listener of [...this.daemonStoppedListeners]) {
      try {
        listener();
      } catch {
        // Never allow a listener error to break daemon cleanup.
      }
    }
  }

  private resetWorkflowHandleCache(): void {
    this._workspaceId = null;
    this.primaryPaneId = null;
    this.primaryTabId = null;
    this.primaryPaneClaimed = false;
    this.workspacePromise = null;
    this.sessionHandles.clear();
    this.sessionAliases.clear();
  }

  private resolveSharedIdlePolicy(): { timeoutMs: number; checkIntervalMs: number } {
    const activeControllers = [...this.sharedSession.controllers].filter((c) => !c.disposed);
    if (activeControllers.length === 0) {
      return {
        timeoutMs: this.sharedSession.lastEffectiveIdleTimeoutMs,
        checkIntervalMs: this.sharedSession.lastEffectiveCheckIntervalMs,
      };
    }
    let maxTimeout = 0;
    let minInterval = Number.POSITIVE_INFINITY;
    for (const ctrl of activeControllers) {
      if (ctrl._idleTimeoutMs <= 0) {
        return { timeoutMs: 0, checkIntervalMs: 0 };
      }
      if (ctrl._idleTimeoutMs > maxTimeout) {
        maxTimeout = ctrl._idleTimeoutMs;
      }
      if (ctrl.idleCheckIntervalMs > 0 && ctrl.idleCheckIntervalMs < minInterval) {
        minInterval = ctrl.idleCheckIntervalMs;
      }
    }
    const interval = Number.isFinite(minInterval)
      ? minInterval
      : Math.max(25, Math.min(Math.floor(maxTimeout / 2), 30_000));
    this.sharedSession.lastEffectiveIdleTimeoutMs = maxTimeout;
    this.sharedSession.lastEffectiveCheckIntervalMs = interval;
    return { timeoutMs: maxTimeout, checkIntervalMs: interval };
  }

  private static stopSharedIdleMonitor(session: SharedHerdrSessionState): void {
    if (session.idleMonitorTimer !== null) {
      clearInterval(session.idleMonitorTimer);
      session.idleMonitorTimer = null;
    }
  }

  private reconcileSharedIdleMonitor(): void {
    const session = this.sharedSession;
    TaskHerdrSessionController.stopSharedIdleMonitor(session);
    if (!session.running) {
      session.idleSinceMs = null;
      return;
    }
    const { timeoutMs, checkIntervalMs } = this.resolveSharedIdlePolicy();
    if (timeoutMs <= 0 || checkIntervalMs <= 0) {
      session.idleSinceMs = null;
      return;
    }
    if (session.idleSinceMs === null) {
      session.idleSinceMs = this.nowFn();
    }
    const timer = setInterval(() => {
      const driver =
        [...session.controllers].find((c) => !c.disposed) ?? this;
      void driver.checkIdleAndReclaim().catch(() => undefined);
    }, checkIntervalMs);
    timer.unref?.();
    session.idleMonitorTimer = timer;
  }

  private async withActivityTracking<T>(fn: () => Promise<T>): Promise<T> {
    this.sharedSession.activeCommandCount += 1;
    this.sharedSession.idleSinceMs = null;
    try {
      return await fn();
    } finally {
      this.sharedSession.activeCommandCount = Math.max(
        0,
        this.sharedSession.activeCommandCount - 1,
      );
      if (this.sharedSession.activeCommandCount === 0 && this.sharedSession.running) {
        this.sharedSession.idleSinceMs = null;
      }
    }
  }

  /**
   * Inspects live pane and agent activity across **all** open workspaces in the shared `Herdr`
   * session and stops the session server when zero commands are in flight and every pane across
   * every workspace has remained `idle` / `done` (zero `working` or `blocked` panes) for at least
   * the effective `idleTimeoutMs`. Returns `true` when the session was reclaimed.
   */
  public async checkIdleAndReclaim(): Promise<boolean> {
    const session = this.sharedSession;
    const { timeoutMs } = this.resolveSharedIdlePolicy();
    if (
      session.idleCheckInProgress ||
      timeoutMs <= 0 ||
      !session.running
    ) {
      return false;
    }
    if (session.activeCommandCount > 0) {
      session.idleSinceMs = null;
      return false;
    }

    session.idleCheckInProgress = true;
    try {
      const [agentSnapshots, paneRecords] = await Promise.all([
        this.listSessionsRaw(),
        this.listPanesRaw(),
      ]);
      if (!session.running || session.activeCommandCount > 0) {
        session.idleSinceMs = null;
        return false;
      }

      let hasActivePane = false;
      let stateChanged = false;
      const seenKeys = new Set<string>();

      for (const snap of agentSnapshots) {
        const key = snap.paneId || snap.name;
        seenKeys.add(key);
        if (snap.status === 'working' || snap.status === 'blocked') {
          hasActivePane = true;
        }
        const prevSeq = session.lastPaneSeqs.get(key);
        if (
          prevSeq !== undefined &&
          snap.stateChangeSeq !== undefined &&
          prevSeq !== snap.stateChangeSeq
        ) {
          stateChanged = true;
        }
        session.lastPaneSeqs.set(key, snap.stateChangeSeq);
      }

      for (const pane of paneRecords) {
        const status = parseHerdrAgentStatus(pane.agent_status);
        if (status === 'working' || status === 'blocked') {
          hasActivePane = true;
        }
      }

      for (const existingKey of [...session.lastPaneSeqs.keys()]) {
        if (!seenKeys.has(existingKey)) {
          session.lastPaneSeqs.delete(existingKey);
        }
      }

      if (hasActivePane) {
        session.idleSinceMs = null;
        return false;
      }

      const now = this.nowFn();
      if (stateChanged || session.idleSinceMs === null) {
        session.idleSinceMs = now;
        return false;
      }

      if (now - session.idleSinceMs >= timeoutMs) {
        if (session.activeCommandCount > 0 || !session.running) {
          return false;
        }
        await this.stopSharedSessionForIdle();
        return true;
      }

      return false;
    } catch {
      // Transient IPC hiccup during idle poll: keep session alive and retry on next interval.
      return false;
    } finally {
      session.idleCheckInProgress = false;
    }
  }

  /**
   * Returns the structured Herdr workspace/tab/pane/agent binding injected into `Subagent`'s
   * system prompt so `Subagent` operates strictly within its pre-provisioned workspace scope.
   */
  public getWorkspaceBinding(): HerdrPromptBinding {
    return {
      sessionName: this.sessionName,
      workspaceLabel: this.workspaceLabel,
      ...(this._workspaceId ? { workspaceId: this._workspaceId } : {}),
      ...(this.primaryTabId ? { coderTabId: this.primaryTabId } : {}),
      ...(this.primaryPaneId ? { coderPaneId: this.primaryPaneId } : {}),
      coderAgentName: this.defaultCoderAgentName,
      reviewerAgentPrefix: this.reviewerAgentPrefix,
    };
  }

  /**
   * Environment variables propagated to `Herdr` client calls, workflow workspaces/tabs, and
   * `Subagent`'s sandboxed `bash` tool so `herdr --session <sessionName>` reaches the shared
   * host session without forcing hidden `/tmp/spv-*` sockets (unless a custom test `socketPath`
   * override is explicitly passed).
   */
  public getClientEnv(): Readonly<Record<string, string>> {
    const env: Record<string, string> = {
      HERDR_ENV: '1',
      HERDR_SESSION: this.sessionName,
      SPECOVO_HERDR_SESSION: this.sessionName,
      SPECOVO_HERDR_WORKSPACE_LABEL: this.workspaceLabel,
      SPECOVO_HERDR_CODER_AGENT: this.defaultCoderAgentName,
      SPECOVO_HERDR_REVIEWER_PREFIX: this.reviewerAgentPrefix,
      ...(this._workspaceId ? { SPECOVO_HERDR_WORKSPACE_ID: this._workspaceId } : {}),
      ...(this.primaryTabId ? { SPECOVO_HERDR_CODER_TAB_ID: this.primaryTabId } : {}),
      ...(this.primaryPaneId ? { SPECOVO_HERDR_CODER_PANE_ID: this.primaryPaneId } : {}),
      SPECOVO_ACTIVE_SPEC_ROOT: this.specRootPath,
      SPECOVO_PROOF_ARTIFACTS_DIR: this.artifactsDirPath,
      SPECOVO_SCRATCH_DIR: this.scratchDirPath,
      SPECOVO_SKILLS_DIR: this.skillsDirPath,
      SHELL: '/bin/bash',
    };
    if (this.customSocketPath) {
      env.HERDR_SOCKET_PATH = this.customSocketPath;
      env.HC_SOCKET = this.customSocketPath;
    }
    return env;
  }

  private collectBlockedSecretEnvVars(): Set<string> {
    const blocked = new Set<string>([
      DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
      'SPECOVO_BOT_SOCK',
      'SPECOVO_BOT_TOKEN',
    ]);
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

    const blocked = this.collectBlockedSecretEnvVars();
    for (const ambientKey of AMBIENT_HERDR_ENV_VARS) {
      if (extraEnv?.[ambientKey] === undefined) {
        if (
          this.customSocketPath &&
          (ambientKey === 'HERDR_SOCKET_PATH' || ambientKey === 'HC_SOCKET')
        ) {
          continue;
        }
        if (ambientKey === 'HERDR_SESSION') {
          continue;
        }
        blocked.add(ambientKey);
      }
    }

    return buildSanitizedSandboxEnv(this.baseEnv, {
      blockedEnvVars: blocked,
      extraEnv: {
        PATH: pathEntries.join(path.delimiter),
        ...this.getClientEnv(),
        ...(extraEnv ?? {}),
      },
    });
  }

  private formatHerdrArgs(args: readonly string[], omitSessionFlag = false): string[] {
    if (omitSessionFlag || this.customSocketPath) {
      return [...args];
    }
    return ['--session', this.sessionName, ...args];
  }

  private readServerStderrTail(): string {
    const logPath = this.sharedSession.stderrLogPath;
    if (!logPath) {
      return '';
    }
    try {
      return fsSync.readFileSync(logPath, 'utf8').slice(-4096).trim();
    } catch {
      return '';
    }
  }

  private async runHerdrCommand(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly omitSessionFlag?: boolean;
    },
  ): Promise<{ stdout: string; stderr: string }> {
    if (options?.signal?.aborted) {
      throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr command cancelled by AbortSignal');
    }
    const fullArgs = this.formatHerdrArgs(args, options?.omitSessionFlag);
    try {
      const result = await execFileAsync(this.herdrBinary, fullArgs, {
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
      const srvTail = this.readServerStderrTail();
      const fullDetail = srvTail ? `${detail} [server stderr: ${srvTail}]` : detail;
      const wrapped = new Error(`herdr ${fullArgs.join(' ')} failed (${fullDetail})`) as Error & {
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
      readonly omitSessionFlag?: boolean;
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
   * Starts (or attaches to / lazily restarts after idle reclamation) the shared global host
   * `Herdr` session (`herdr --session <sessionName>`), and ensures this workflow's dedicated
   * Herdr Workspace (`<projectId>/<changeSlug>`) is provisioned when the worktree exists.
   */
  public async ensureStarted(
    signal?: AbortSignal,
  ): Promise<{
    socketPath: string;
    runtimeDir: string;
    sessionName: string;
    workspaceId?: string;
  }> {
    if (this.disposed) {
      throw new AgentRuntimeError(
        'SUBAGENT_CANCELLED',
        `TaskHerdrSessionController for "${this.changeSlug}" has already been disposed`,
      );
    }
    if (signal?.aborted) {
      throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr startup aborted');
    }

    const session = this.sharedSession;
    session.controllers.add(this);

    if (session.startPromise) {
      if (session.serverProcess && session.serverProcess.exitCode !== null) {
        session.startPromise = null;
        session.serverProcess = null;
        session.running = false;
        for (const ctrl of session.controllers) {
          ctrl.resetWorkflowHandleCache();
        }
      }
    }

    if (!session.startPromise) {
      session.startPromise = this.startOrAttachSharedServer(signal).catch((err) => {
        session.startPromise = null;
        session.running = false;
        throw err;
      });
    }

    await session.startPromise;

    if (!(await this.isSessionServerResponding(signal))) {
      session.running = false;
      session.startPromise = null;
      session.serverProcess = null;
      for (const ctrl of session.controllers) {
        ctrl.resetWorkflowHandleCache();
      }
      session.startPromise = this.startOrAttachSharedServer(signal).catch((err) => {
        session.startPromise = null;
        session.running = false;
        throw err;
      });
      await session.startPromise;
    }

    this.idleReclaimed = false;
    this.reconcileSharedIdleMonitor();

    let workspaceId: string | undefined;
    if (fsSync.existsSync(this.worktreePath)) {
      const ws = await this.ensureWorkspace(signal);
      workspaceId = ws.workspaceId;
    }

    return {
      socketPath: this.socketPath,
      runtimeDir: this.runtimeDir,
      sessionName: this.sessionName,
      ...(workspaceId ? { workspaceId } : {}),
    };
  }

  private async isSessionServerResponding(signal?: AbortSignal): Promise<boolean> {
    try {
      const { stdout } = await this.runHerdrCommand(['status'], {
        timeoutMs: 2_500,
        signal,
      });
      return stdout.includes('status: running');
    } catch {
      return false;
    }
  }

  private async startOrAttachSharedServer(signal?: AbortSignal): Promise<void> {
    const session = this.sharedSession;

    await fs.mkdir(this.artifactsDirPath, { recursive: true });
    await fs.mkdir(this.scratchDirPath, { recursive: true, mode: 0o700 });
    await emitCuratedSkills({
      homeDir: this.specovoHome,
      skillsDir: path.join(this.specovoHome, 'skills'),
    });

    const sessionConfigDir = path.dirname(this.configPath);
    await fs.mkdir(sessionConfigDir, { recursive: true });
    const shellWrapperPath = path.join(sessionConfigDir, 'shell.sh');
    await fs.writeFile(
      shellWrapperPath,
      '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      this.configPath,
      buildHerdrServerConfigToml(shellWrapperPath),
      'utf8',
    );

    // If the host `specovo` session is already running (started by another workflow or operator),
    // reuse it directly without spawning a duplicate server while still recording `this.configPath`.
    if (await this.isSessionServerResponding(signal)) {
      session.running = true;
      return;
    }

    const stderrLogPath = path.join(sessionConfigDir, 'server-stderr.log');
    const stderrFd = fsSync.openSync(stderrLogPath, 'w');
    session.stderrLogPath = stderrLogPath;

    const serverEnv = this.buildExecEnv({
      HERDR_CONFIG_PATH: this.configPath,
      SHELL: '/bin/bash',
    });
    const serverArgs = this.customSocketPath
      ? ['server']
      : ['--session', this.sessionName, 'server'];

    let child: ChildProcess;
    try {
      child = spawn(this.herdrBinary, serverArgs, {
        cwd: os.tmpdir(),
        env: serverEnv,
        detached: true,
        stdio: ['ignore', 'ignore', stderrFd],
      });
    } finally {
      fsSync.closeSync(stderrFd);
    }

    child.unref();
    session.serverProcess = child;

    child.once('exit', () => {
      if (session.serverProcess === child) {
        session.serverProcess = null;
        session.running = false;
        session.startPromise = null;
        TaskHerdrSessionController.stopSharedIdleMonitor(session);
        for (const ctrl of [...session.controllers]) {
          ctrl.resetWorkflowHandleCache();
        }
      }
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr startup aborted');
      }
      if (child.exitCode !== null) {
        // Another concurrent process may have raced us and won the session socket; re-check status!
        if (await this.isSessionServerResponding(signal)) {
          session.serverProcess = null;
          session.running = true;
          return;
        }
        throw new Error(
          `Herdr server (--session ${this.sessionName}) exited prematurely with code ${String(child.exitCode)}: ${this.readServerStderrTail()}`,
        );
      }
      if (await this.isSessionServerResponding(signal)) {
        session.running = true;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }

    throw new Error(
      `Timed out waiting for Herdr session "${this.sessionName}" (${this.socketPath}): ${this.readServerStderrTail()}`,
    );
  }

  private async listWorkspacesRaw(
    signal?: AbortSignal,
  ): Promise<Array<{ workspace_id: string; label?: string }>> {
    const res = await this.runHerdrJsonCommand<{
      workspaces?: Array<{ workspace_id: string; label?: string }>;
    }>(['workspace', 'list'], {
      timeoutMs: 10_000,
      signal,
    });
    return res.workspaces ?? [];
  }

  private async listPanesRaw(
    signal?: AbortSignal,
    workspaceId?: string,
  ): Promise<
    Array<{
      pane_id: string;
      tab_id?: string;
      workspace_id?: string;
      agent_status?: string;
    }>
  > {
    const res = await this.runHerdrJsonCommand<{
      panes?: Array<{
        pane_id: string;
        tab_id?: string;
        workspace_id?: string;
        agent_status?: string;
      }>;
    }>(['pane', 'list', ...(workspaceId ? ['--workspace', workspaceId] : [])], {
      timeoutMs: 10_000,
      signal,
    });
    return res.panes ?? [];
  }

  private async listTabsRaw(
    signal?: AbortSignal,
    workspaceId?: string,
  ): Promise<
    Array<{
      tab_id: string;
      label?: string;
      workspace_id?: string;
    }>
  > {
    const res = await this.runHerdrJsonCommand<{
      tabs?: Array<{
        tab_id: string;
        label?: string;
        workspace_id?: string;
      }>;
    }>(['tab', 'list', ...(workspaceId ? ['--workspace', workspaceId] : [])], {
      timeoutMs: 10_000,
      signal,
    });
    return res.tabs ?? [];
  }

  /**
   * Ensures this workflow's dedicated Herdr Workspace (`--label "${projectId}/${changeSlug}"`)
   * exists inside the shared `Herdr` session, reusing an already-open matching workspace when present,
   * verifying cached handles against live panes, and labeling Tab 1 `'coder'`.
   */
  public async ensureWorkspace(
    signal?: AbortSignal,
    initialEnv?: Readonly<Record<string, string>>,
  ): Promise<{ workspaceId: string; primaryPaneId: string; primaryTabId?: string }> {
    if (this._workspaceId && this.primaryPaneId) {
      const livePanes = await this.listPanesRaw(signal, this._workspaceId).catch(() => []);
      if (livePanes.some((p) => p.pane_id === this.primaryPaneId)) {
        return {
          workspaceId: this._workspaceId,
          primaryPaneId: this.primaryPaneId,
          ...(this.primaryTabId ? { primaryTabId: this.primaryTabId } : {}),
        };
      }
      this._workspaceId = null;
      this.primaryPaneId = null;
      this.primaryTabId = null;
      this.primaryPaneClaimed = false;
      this.sessionHandles.clear();
      this.sessionAliases.clear();
    }
    if (this.workspacePromise) {
      return this.workspacePromise;
    }

    const createOrReuse = async (): Promise<{
      workspaceId: string;
      primaryPaneId: string;
      primaryTabId?: string;
    }> => {
      const existingWorkspaces = await this.listWorkspacesRaw(signal);
      const matching = existingWorkspaces.find((ws) => ws.label === this.workspaceLabel);
      if (matching?.workspace_id) {
        const panes = await this.listPanesRaw(signal, matching.workspace_id);
        const tabs = await this.listTabsRaw(signal, matching.workspace_id).catch(() => []);
        const preferredTab =
          tabs.find((t) => t.label === 'coder') ?? tabs.find((t) => t.label === '1');
        const wsPane =
          (preferredTab ? panes.find((p) => p.tab_id === preferredTab.tab_id) : undefined) ??
          panes.find((p) => p.workspace_id === matching.workspace_id) ??
          panes[0];
        if (wsPane?.pane_id) {
          this._workspaceId = matching.workspace_id;
          this.primaryPaneId = wsPane.pane_id;
          this.primaryTabId = wsPane.tab_id ?? null;
          if (wsPane.tab_id) {
            const matchedTab = tabs.find((t) => t.tab_id === wsPane.tab_id);
            if (matchedTab && matchedTab.label === '1') {
              await this.runHerdrCommand(['tab', 'rename', wsPane.tab_id, 'coder'], {
                timeoutMs: 5_000,
                signal,
              }).catch(() => undefined);
            }
          }
          // Prune any leftover `reviewer-r*` tabs from an interrupted verification run
          // when re-attaching to a restored workspace, keeping the `coder` tab intact.
          for (const t of tabs) {
            if (
              t.tab_id &&
              t.tab_id !== wsPane.tab_id &&
              typeof t.label === 'string' &&
              /^reviewer(?:-r\d+|$)/i.test(t.label.trim())
            ) {
              await this.runHerdrCommand(['tab', 'close', t.tab_id], {
                timeoutMs: 5_000,
                signal,
              }).catch(() => undefined);
            }
          }
          return {
            workspaceId: matching.workspace_id,
            primaryPaneId: wsPane.pane_id,
            ...(wsPane.tab_id ? { primaryTabId: wsPane.tab_id } : {}),
          };
        }
      }

      await fs.mkdir(this.scratchDirPath, { recursive: true, mode: 0o700 });
      const execEnv = this.buildExecEnv();
      const workspaceEnv: Record<string, string> = {
        SPECOVO_ACTIVE_SPEC_ROOT: this.specRootPath,
        SPECOVO_PROOF_ARTIFACTS_DIR: this.artifactsDirPath,
        SPECOVO_SCRATCH_DIR: this.scratchDirPath,
        SPECOVO_SKILLS_DIR: this.skillsDirPath,
        PATH: execEnv.PATH ?? '/usr/bin:/bin',
        SHELL: '/bin/bash',
        ...(initialEnv ?? {}),
      };

      const wsCreateArgs = [
        'workspace',
        'create',
        '--label',
        this.workspaceLabel,
        '--cwd',
        this.worktreePath,
        '--no-focus',
      ];
      for (const [key, value] of Object.entries(workspaceEnv)) {
        wsCreateArgs.push('--env', `${key}=${value}`);
      }

      const created = await this.runHerdrJsonCommand<{
        workspace: { workspace_id: string };
        tab?: { tab_id: string };
        root_pane: { pane_id: string; tab_id?: string };
      }>(wsCreateArgs, {
        timeoutMs: 10_000,
        signal,
      });

      const createdTabId = created.tab?.tab_id ?? created.root_pane.tab_id;
      if (createdTabId) {
        await this.runHerdrCommand(['tab', 'rename', createdTabId, 'coder'], {
          timeoutMs: 5_000,
          signal,
        }).catch(() => undefined);
      }

      this._workspaceId = created.workspace.workspace_id;
      this.primaryPaneId = created.root_pane.pane_id;
      this.primaryTabId = createdTabId ?? null;
      this.primaryPaneClaimed = false;

      return {
        workspaceId: this._workspaceId,
        primaryPaneId: this.primaryPaneId,
        ...(this.primaryTabId ? { primaryTabId: this.primaryTabId } : {}),
      };
    };

    this.workspacePromise = createOrReuse().finally(() => {
      this.workspacePromise = null;
    });
    return this.workspacePromise;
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

  private async exportEnvInIdleShellPane(
    paneId: string,
    envVars: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const entries = Object.entries(envVars).filter(
      ([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string',
    );
    if (entries.length === 0) {
      return;
    }
    const token = crypto.randomBytes(4).toString('hex');
    const exportsCmd = entries
      .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
      .join('; ');
    const fullCmd = `${exportsCmd}; printf '__SPV_ENV_%s__\\n' ${shellQuote(token)}`;
    await this.runHerdrCommand(['pane', 'send-text', paneId, fullCmd], {
      timeoutMs: 10_000,
      signal,
    });
    await this.runHerdrCommand(['pane', 'send-keys', paneId, 'enter'], {
      timeoutMs: 10_000,
      signal,
    });
    await this.runHerdrCommand(
      [
        'pane',
        'wait-output',
        '--match',
        `__SPV_ENV_${token}__`,
        '--timeout',
        '3000',
        paneId,
      ],
      {
        timeoutMs: 5_000,
        signal,
      },
    ).catch(() => undefined);
  }

  private resolveTarget(target: string): {
    readonly liveTarget: string;
    readonly handle?: HerdrAgentSessionHandle;
  } {
    const byHandle = this.sessionHandles.get(target);
    if (byHandle) {
      return { liveTarget: byHandle.paneId || byHandle.sessionName, handle: byHandle };
    }
    const byAlias = this.sessionAliases.get(target);
    if (byAlias) {
      return { liveTarget: byAlias.paneId || byAlias.sessionName, handle: byAlias };
    }
    return { liveTarget: target };
  }

  /**
   * Spawns a new interactive `Coder` (in the workflow workspace's primary tab/pane) or
   * fresh-session `Reviewer` (in a brand-new blank tab `reviewer-r<N>` inside the same
   * workflow workspace) using globally unique `<= 32`-char agent names so parallel workflows
   * sharing `herdr --session specovo` never collide.
   */
  public async startAgentSession(
    options: StartHerdrAgentSessionOptions,
  ): Promise<HerdrAgentSessionHandle> {
    return this.withActivityTracking(async () => {
      await this.ensureStarted(options.signal);

      const slot = options.slot;
      const harness = options.harness ?? options.roleConfig?.harness;
      if (!harness || !ALLOWED_CODING_HARNESSES.includes(harness)) {
        throw new AgentRuntimeError(
          'DISALLOWED_CLI_ENGINE',
          `Unsupported coding harness "${String(harness)}"; allowed harnesses: ${ALLOWED_CODING_HARNESSES.join(', ')}`,
        );
      }

      const logicalAlias =
        slot === 'coder'
          ? assertValidHerdrAgentName(options.agentName ?? 'coder')
          : undefined;

      if (slot === 'coder' && logicalAlias && this.sessionAliases.has(logicalAlias)) {
        throw new AgentRuntimeError(
          'INVALID_IDENTIFIER',
          `Herdr session "${logicalAlias}" already exists; send prompts to it or close it before starting a duplicate`,
        );
      }

      const reviewerRound = slot === 'reviewer' ? (this.reviewerSequence += 1) : undefined;
      let uniqueAgentName = buildUniqueHerdrAgentName({
        projectId: this.projectId,
        changeSlug: this.changeSlug,
        slot,
        ...(reviewerRound !== undefined ? { reviewerRound } : {}),
        ...(slot === 'coder' && options.agentName ? { customName: options.agentName } : {}),
      });
      if (this.sessionHandles.has(uniqueAgentName)) {
        uniqueAgentName = buildUniqueHerdrAgentName({
          projectId: this.projectId,
          changeSlug: this.changeSlug,
          slot,
          ...(reviewerRound !== undefined ? { reviewerRound } : {}),
          ...(slot === 'coder' && options.agentName ? { customName: options.agentName } : {}),
          disambiguator: crypto.randomBytes(2).toString('hex'),
        });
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

      const combinedPaneEnv: Record<string, string> = {
        ...this.getClientEnv(),
        PATH: workspacePathEnv,
        SPECOVO_CLI_SLOT: slot,
        SPECOVO_CLI_HARNESS: harness,
        SPECOVO_CLI_SESSION_ID: cliSessionId,
        ...(options.extraEnv ?? {}),
      };

      let workspaceId: string;
      let paneId: string;
      let tabId: string | undefined;

      if (slot === 'coder') {
        const hadWorkspace = Boolean(this._workspaceId && this.primaryPaneId);
        const ws = await this.ensureWorkspace(options.signal, combinedPaneEnv);
        workspaceId = ws.workspaceId;

        if (!this.primaryPaneClaimed) {
          this.primaryPaneClaimed = true;
          paneId = ws.primaryPaneId;
          tabId = ws.primaryTabId;
          await this.waitForShellReady(paneId, options.signal);
          if (hadWorkspace) {
            await this.exportEnvInIdleShellPane(paneId, combinedPaneEnv, options.signal);
          }
        } else {
          const tabCreateArgs = [
            'tab',
            'create',
            '--workspace',
            workspaceId,
            '--label',
            logicalAlias ?? 'coder',
            '--cwd',
            this.worktreePath,
            '--no-focus',
          ];
          for (const [key, value] of Object.entries(combinedPaneEnv)) {
            tabCreateArgs.push('--env', `${key}=${value}`);
          }
          const createdTab = await this.runHerdrJsonCommand<{
            tab?: { tab_id: string };
            root_pane: { pane_id: string; tab_id?: string };
          }>(tabCreateArgs, {
            timeoutMs: 10_000,
            signal: options.signal,
          });
          paneId = createdTab.root_pane.pane_id;
          tabId = createdTab.tab?.tab_id ?? createdTab.root_pane.tab_id;
          await this.waitForShellReady(paneId, options.signal);
        }
      } else {
        const ws = await this.ensureWorkspace(options.signal);
        workspaceId = ws.workspaceId;
        const tabLabel = `reviewer-r${reviewerRound}`;
        const tabCreateArgs = [
          'tab',
          'create',
          '--workspace',
          workspaceId,
          '--label',
          tabLabel,
          '--cwd',
          this.worktreePath,
          '--no-focus',
        ];
        for (const [key, value] of Object.entries(combinedPaneEnv)) {
          tabCreateArgs.push('--env', `${key}=${value}`);
        }
        const createdTab = await this.runHerdrJsonCommand<{
          tab?: { tab_id: string };
          root_pane: { pane_id: string; tab_id?: string };
        }>(tabCreateArgs, {
          timeoutMs: 10_000,
          signal: options.signal,
        });
        paneId = createdTab.root_pane.pane_id;
        tabId = createdTab.tab?.tab_id ?? createdTab.root_pane.tab_id;
        await this.waitForShellReady(paneId, options.signal);
      }

      const startArgs = [
        'agent',
        'start',
        uniqueAgentName,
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
          snapshot = await this.getSessionRaw(paneId, options.signal);
        } else {
          throw error;
        }
      }

      if (
        options.initialPrompt &&
        (snapshot.status === 'idle' || snapshot.status === 'done')
      ) {
        snapshot = await this.promptSessionRaw(paneId, options.initialPrompt, {
          wait: options.waitForInitialPrompt ?? false,
          timeoutMs: options.promptTimeoutMs,
          signal: options.signal,
        });
      }

      const handle: HerdrAgentSessionHandle = {
        sessionName: uniqueAgentName,
        ...(logicalAlias ? { alias: logicalAlias } : {}),
        slot,
        harness,
        engine: harness,
        cliSessionId,
        freshBlankSession,
        workspaceId,
        ...(tabId ? { tabId } : {}),
        paneId,
        cliArgs,
        initialSnapshot: snapshot,
      };
      this.sessionHandles.set(uniqueAgentName, handle);
      this.sessionAliases.set(uniqueAgentName, handle);
      this.sessionAliases.set(paneId, handle);
      if (logicalAlias) {
        this.sessionAliases.set(logicalAlias, handle);
      }
      if (slot === 'reviewer' && reviewerRound !== undefined) {
        this.sessionAliases.set(`reviewer-r${reviewerRound}`, handle);
      }
      return handle;
    });
  }

  /**
   * Executes a rework or initial turn against `Herdr`, transparently restarting the shared
   * global session if it was previously reclaimed during an idle window.
   */
  public async runTurn(options: RunHerdrTurnOptions): Promise<RunHerdrTurnResult> {
    return this.withActivityTracking(async () => {
      await this.ensureStarted(options.signal);

      if (options.slot === 'coder') {
        const targetName = assertValidHerdrAgentName(options.agentName ?? 'coder');
        const existing = this.resolveTarget(targetName).handle;
        if (existing) {
          const snapshot = await this.sendToSessionRaw(
            existing.paneId || existing.sessionName,
            options.prompt,
            {
              wait: true,
              timeoutMs: options.timeoutMs,
              signal: options.signal,
            },
          );
          return { handle: existing, snapshot };
        }
      }

      const handle = await this.startAgentSession({
        slot: options.slot,
        ...(options.agentName ? { agentName: options.agentName } : {}),
        ...(options.harness ? { harness: options.harness } : {}),
        ...(options.roleConfig ? { roleConfig: options.roleConfig } : {}),
        ...(options.cliArgs ? { cliArgs: options.cliArgs } : {}),
        ...(options.startupTimeoutMs ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
        ...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
        initialPrompt: options.prompt,
        waitForInitialPrompt: true,
        promptTimeoutMs: options.timeoutMs,
        signal: options.signal,
      });

      const snapshot = await this.getSessionRaw(handle.paneId || handle.sessionName, options.signal);
      return { handle, snapshot };
    });
  }

  public getSessionHandle(target: string): HerdrAgentSessionHandle | undefined {
    return this.sessionHandles.get(target) ?? this.sessionAliases.get(target);
  }

  private async getSessionRaw(target: string, signal?: AbortSignal): Promise<HerdrAgentSnapshot> {
    const resolved = this.resolveTarget(target).liveTarget;
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(
      ['agent', 'get', resolved],
      { timeoutMs: 10_000, signal },
    );
    return parseAgentInfoRecord(res.agent);
  }

  public async getSession(target: string, signal?: AbortSignal): Promise<HerdrAgentSnapshot> {
    return this.getSessionRaw(target, signal);
  }

  private async listSessionsRaw(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    const res = await this.runHerdrJsonCommand<{ agents?: Array<Record<string, unknown>> }>(
      ['agent', 'list'],
      { timeoutMs: 10_000, signal },
    );
    return (res.agents ?? []).map((item) => parseAgentInfoRecord(item));
  }

  public async listSessions(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    return this.listSessionsRaw(signal);
  }

  private async promptSessionRaw(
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
    const resolved = this.resolveTarget(target).liveTarget;
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'prompt', resolved, promptText];
    if (options?.wait ?? true) {
      args.push('--wait', '--timeout', String(timeoutMs));
    }
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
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
    return this.withActivityTracking(() => this.promptSessionRaw(target, promptText, options));
  }

  private async sendToSessionRaw(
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
    const { liveTarget, handle } = this.resolveTarget(target);
    const current = await this.getSessionRaw(liveTarget, options?.signal);
    if (current.status === 'blocked') {
      const paneId = current.paneId || handle?.paneId;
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
        return this.waitSessionRaw(liveTarget, {
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
      }
      return this.getSessionRaw(liveTarget, options?.signal);
    }

    return this.promptSessionRaw(liveTarget, text, options);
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
    return this.withActivityTracking(() => this.sendToSessionRaw(target, text, options));
  }

  public async sendKeysToSession(
    target: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    const resolved = this.resolveTarget(target).liveTarget;
    await this.withActivityTracking(async () => {
      await this.runHerdrCommand(['agent', 'send-keys', resolved, ...keys], {
        timeoutMs: 10_000,
        signal,
      });
    });
  }

  private async waitSessionRaw(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    const resolved = this.resolveTarget(target).liveTarget;
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'wait', resolved, '--timeout', String(timeoutMs)];
    for (const status of options?.until ?? []) {
      args.push('--until', status);
    }
    const res = await this.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
  }

  public async waitSession(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.withActivityTracking(() => this.waitSessionRaw(target, options));
  }

  /**
   * Reads terminal output directly from a Herdr pane (`herdr --session <sessionName> pane read`).
   * Accepts either a raw `pane_id` (e.g. `w1:p1`) or a registered agent name/alias.
   */
  public async readPaneOutput(
    paneIdOrTarget: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.withActivityTracking(async () => {
      const resolved = this.resolveTarget(paneIdOrTarget);
      const paneId = resolved.handle?.paneId ?? paneIdOrTarget;
      const lines = String(options?.lines ?? 140);
      const source = options?.source ?? 'recent-unwrapped';
      const { stdout } = await this.runHerdrCommand(
        ['pane', 'read', paneId, '--source', source, '--lines', lines],
        {
          timeoutMs: 15_000,
          signal: options?.signal,
        },
      );
      return stdout;
    });
  }

  public async readSession(
    target: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped' | 'detection';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.withActivityTracking(async () => {
      const { liveTarget, handle } = this.resolveTarget(target);
      const lines = String(options?.lines ?? 140);
      const source = options?.source ?? 'recent-unwrapped';
      try {
        const { stdout } = await this.runHerdrCommand(
          ['agent', 'read', liveTarget, '--source', source, '--lines', lines],
          {
            timeoutMs: 15_000,
            signal: options?.signal,
          },
        );
        return stdout;
      } catch (error) {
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
    });
  }

  /**
   * Closes an individual agent tab/pane inside this workflow's Herdr Workspace without
   * closing the workflow's entire workspace or other active tabs.
   */
  public async closeSession(target: string): Promise<void> {
    await this.withActivityTracking(async () => {
      const { handle } = this.resolveTarget(target);
      if (handle) {
        this.sessionHandles.delete(handle.sessionName);
        for (const [aliasKey, mapped] of [...this.sessionAliases.entries()]) {
          if (mapped === handle) {
            this.sessionAliases.delete(aliasKey);
          }
        }
        if (handle.tabId) {
          await this.runHerdrCommand(['tab', 'close', handle.tabId]).catch(() => undefined);
          return;
        }
        await this.runHerdrCommand(['pane', 'close', handle.paneId]).catch(() => undefined);
        return;
      }
      const snapshot = await this.getSessionRaw(target).catch(() => undefined);
      if (snapshot?.tabId) {
        await this.runHerdrCommand(['tab', 'close', snapshot.tabId]).catch(() => undefined);
      } else if (snapshot?.paneId) {
        await this.runHerdrCommand(['pane', 'close', snapshot.paneId]).catch(() => undefined);
      }
    });
  }

  private async stopSharedServerProcess(): Promise<void> {
    const session = this.sharedSession;
    TaskHerdrSessionController.stopSharedIdleMonitor(session);
    session.lastPaneSeqs.clear();
    session.idleSinceMs = null;

    if (this.customSocketPath) {
      await this.runHerdrCommand(['server', 'stop'], {
        timeoutMs: 3_000,
        omitSessionFlag: true,
      }).catch(() => undefined);
    } else {
      await this.runHerdrCommand(['session', 'stop', this.sessionName], {
        timeoutMs: 4_000,
        omitSessionFlag: true,
      }).catch(async () => {
        await this.runHerdrCommand(['server', 'stop'], { timeoutMs: 3_000 }).catch(
          () => undefined,
        );
      });
    }

    const proc = session.serverProcess;
    session.serverProcess = null;
    session.startPromise = null;
    session.running = false;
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
  }

  /**
   * Stops the idle global `Herdr` session to reclaim host memory while keeping all live
   * workflow controllers reusable for clean lazy re-start on any subsequent turn
   * (`ensureStarted()` / `runTurn()`).
   */
  private async stopSharedSessionForIdle(): Promise<void> {
    const session = this.sharedSession;
    if (!session.running) {
      return;
    }
    await this.stopSharedServerProcess();

    for (const ctrl of [...session.controllers]) {
      ctrl.resetWorkflowHandleCache();
      if (ctrl.disposed) {
        continue;
      }
      ctrl.idleReclaimed = true;
      ctrl.idleReclaimedCount += 1;
      try {
        ctrl.onIdleReclaimed?.();
      } catch {
        // Non-fatal callback error.
      }
      ctrl.notifyDaemonStopped();
    }
  }

  /**
   * Permanently disposes this workflow's controller (called on `specovo-bot finish` or
   * `[ Abandon ]`): closes **ONLY** this workflow's Herdr Workspace (`<projectId>/<changeSlug>`),
   * leaving the global `specovo` session and all other active workflows' workspaces alive!
   */
  /**
   * Non-destructively detaches this in-memory controller on `SpecovoDaemon` shutdown
   * WITHOUT calling `herdr workspace close`, preserving the workflow's workspace/tab/agent
   * snapshot inside `Herdr` so the next startup restores it cleanly.
   */
  public detach(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const session = this.sharedSession;
    this.resetWorkflowHandleCache();
    session.controllers.delete(this);
    if (session.running) {
      this.reconcileSharedIdleMonitor();
    }
    this.notifyDaemonStopped();
  }

  /**
   * Permanently closes this workflow's Herdr Workspace (`herdr workspace close`) on
   * terminal workflow closeout (`finishWorkflow` / `abandonTask`) or isolated test teardown.
   */
  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    const session = this.sharedSession;
    if (session.running) {
      let targetWorkspaceId = this._workspaceId;
      if (!targetWorkspaceId) {
        const workspaces = await this.listWorkspacesRaw().catch(() => []);
        targetWorkspaceId =
          workspaces.find((ws) => ws.label === this.workspaceLabel)?.workspace_id ?? null;
      }
      if (targetWorkspaceId) {
        await this.runHerdrCommand(['workspace', 'close', targetWorkspaceId], {
          timeoutMs: 5_000,
        }).catch(() => undefined);
      }
    }

    this.resetWorkflowHandleCache();
    session.controllers.delete(this);
    if (session.running) {
      this.reconcileSharedIdleMonitor();
    }
    this.notifyDaemonStopped();
  }
}

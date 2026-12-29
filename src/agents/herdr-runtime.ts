import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildSanitizedSandboxEnv } from '../execution/security.js';
import { DEFAULT_FEISHU_APP_SECRET_ENV_VAR } from '../storage/secrets.js';
import { SpecovoStore } from '../storage/store.js';
import {
  SharedHerdrDaemonSupervisor,
  type HerdrRawPaneRecord,
  type HerdrSessionParticipant,
} from './herdr-daemon.js';
import {
  AMBIENT_HERDR_ENV_VARS,
  DEFAULT_HERDR_IDLE_TIMEOUT_MS,
  GLOBAL_SPECOVO_HERDR_SESSION,
  assertValidHerdrSessionName,
  buildUniqueHerdrAgentName,
  buildUniqueHerdrReviewerPrefix,
  parseHerdrErrorFromStderr,
  resolveHerdrBinary,
  resolveHostHerdrConfigDir,
  type HerdrAgentSessionHandle,
  type HerdrAgentSnapshot,
  type HerdrAgentStatus,
  type RunHerdrTurnOptions,
  type RunHerdrTurnResult,
  type StartHerdrAgentSessionOptions,
} from './herdr-naming.js';
import { HerdrSessionDriver } from './herdr-session-driver.js';
import type { HerdrPromptBinding } from './prompts.js';
import {
  AgentRuntimeError,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  type ProjectAgentConfig,
  type TaskAgentState,
} from './types.js';

export * from './herdr-naming.js';
export * from './herdr-daemon.js';
export * from './herdr-session-driver.js';

const execFileAsync = promisify(execFile);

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
  readonly bwrapSandbox?: unknown;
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

/**
 * Manages a workflow's dedicated Herdr **Workspace** (`<projectId>/<changeSlug>`) inside
 * SpecOvO's shared named host `Herdr` session (`herdr --session specovo`).
 */
export class TaskHerdrSessionController implements HerdrSessionParticipant {
  public readonly sessionName: string;
  public readonly workspaceLabel: string;
  public readonly specovoHome: string;
  public readonly projectId: string;
  public readonly changeSlug: string;
  public readonly worktreePath: string;
  public readonly runtimeDir: string;
  public readonly socketPath: string;
  public readonly configPath: string;
  public readonly herdrBinary: string;
  public readonly customSocketPath?: string;
  public readonly herdrConfigDir: string;
  public readonly projectArtifactsRootPath: string;
  public readonly projectAttachmentsDirPath: string;
  public readonly artifactsDirPath: string;
  public readonly scratchDirPath: string;
  public readonly startupTimeoutMs: number;
  public readonly nowFn: () => number;

  private readonly supervisor: SharedHerdrDaemonSupervisor;
  private readonly driver: HerdrSessionDriver;
  private readonly specRootPath: string;
  private readonly skillsDirPath: string;
  private readonly defaultCoderAgentName: string;
  private readonly reviewerAgentPrefix: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly explicitIdleCheckIntervalMs?: number;
  private _idleTimeoutMs: number;
  private _idleCheckIntervalMs: number;
  private readonly onIdleReclaimed?: () => void;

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
    this._idleCheckIntervalMs =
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

    this.worktreePath = assertWithinDirectoryBoundary(
      projectWorktreesRoot,
      options.worktreePath ?? defaultWorktree,
    );
    this.specRootPath = path.join(this.worktreePath, 'spec');
    this.projectArtifactsRootPath = assertWithinDirectoryBoundary(
      projectDir,
      projectArtifactsRoot,
    );
    this.projectAttachmentsDirPath = assertWithinDirectoryBoundary(
      projectDir,
      path.join(projectArtifactsRoot, 'attachments'),
    );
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

    this.supervisor = SharedHerdrDaemonSupervisor.getOrCreate({
      sessionName: this.sessionName,
      ...(this.customSocketPath ? { customSocketPath: this.customSocketPath } : {}),
      herdrBinary: this.herdrBinary,
      herdrConfigDir: this.herdrConfigDir,
    });
    this.driver = new HerdrSessionDriver({
      projectId: this.projectId,
      changeSlug: this.changeSlug,
      worktreePath: this.worktreePath,
      ensureStarted: (signal) => this.ensureStarted(signal),
      ensureWorkspace: (signal, initialEnv) => this.ensureWorkspace(signal, initialEnv),
      hasCachedPrimaryWorkspace: () => Boolean(this._workspaceId && this.primaryPaneId),
      claimPrimaryPane: () => {
        if (this.primaryPaneClaimed) {
          return false;
        }
        this.primaryPaneClaimed = true;
        return true;
      },
      getClientEnv: () => this.getClientEnv(),
      buildExecEnv: (extraEnv) => this.buildExecEnv(extraEnv),
      withActivityTracking: (fn) => this.supervisor.withActivityTracking(fn),
      runHerdrCommand: (args, opts) => this.runHerdrCommand(args, opts),
      runHerdrJsonCommand: (args, opts) => this.runHerdrJsonCommand(args, opts),
    });
  }

  public static async stopGlobalSession(
    sessionName: string = GLOBAL_SPECOVO_HERDR_SESSION,
    options?: {
      readonly herdrBinary?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly deleteSession?: boolean;
    },
  ): Promise<void> {
    await SharedHerdrDaemonSupervisor.stopGlobalSession(sessionName, options);
  }

  public get idleTimeoutMs(): number {
    return this._idleTimeoutMs;
  }

  public get idleCheckIntervalMs(): number {
    return this._idleCheckIntervalMs;
  }

  public get workspaceId(): string | null {
    return this._workspaceId;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public setIdleTimeoutMinutes(minutes: number): void {
    const nextIdleTimeoutMs =
      Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes * 60_000) : 0;
    if (nextIdleTimeoutMs === this._idleTimeoutMs) {
      return;
    }
    this._idleTimeoutMs = nextIdleTimeoutMs;
    this._idleCheckIntervalMs =
      this.explicitIdleCheckIntervalMs !== undefined
        ? this.explicitIdleCheckIntervalMs
        : nextIdleTimeoutMs > 0
          ? Math.max(25, Math.min(Math.floor(nextIdleTimeoutMs / 2), 30_000))
          : 0;
    if (!this.disposed && this.isDaemonRunning()) {
      this.supervisor.reconcileIdleMonitor(this.nowFn);
    }
  }

  public isDaemonRunning(): boolean {
    return !this.disposed && this.supervisor.isDaemonRunning();
  }

  public isIdleReclaimed(): boolean {
    return !this.disposed && this.idleReclaimed && !this.isDaemonRunning();
  }

  public getIdleReclaimCount(): number {
    return this.idleReclaimedCount;
  }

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

  public resetWorkflowHandleCache(): void {
    this._workspaceId = null;
    this.primaryPaneId = null;
    this.primaryTabId = null;
    this.primaryPaneClaimed = false;
    this.workspacePromise = null;
    this.driver.resetHandles();
  }

  public onSharedSessionIdleReclaimed(): void {
    this.idleReclaimed = true;
    this.idleReclaimedCount += 1;
    try {
      this.onIdleReclaimed?.();
    } catch {
      // Non-fatal callback error.
    }
    this.notifyDaemonStopped();
  }

  public async checkIdleAndReclaim(): Promise<boolean> {
    return this.supervisor.checkIdleAndReclaim(this);
  }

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
      SPECOVO_ARTIFACTS_DIR: this.projectArtifactsRootPath,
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
      for (const secretVar of store.getWebSearchSecretEnvVars()) {
        blocked.add(secretVar);
      }
      for (const dotEnvVar of store.getDotEnvSecretEnvVars()) {
        blocked.add(dotEnvVar);
      }
      if (store.hasFeishuConfig()) {
        const feishuCfg = store.readFeishuConfig();
        if (feishuCfg.appSecretEnvVar) {
          blocked.add(feishuCfg.appSecretEnvVar);
        }
      }
    } catch {
      // Optional SPECOVO_HOME store lookup when standalone unit fixtures omit feishu.jsonc.
    }
    return blocked;
  }

  public buildExecEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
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

  public async runHerdrCommand(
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
      const srvTail = this.supervisor.readServerStderrTail();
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

  public async runHerdrJsonCommand<TResult = Record<string, unknown>>(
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

  public async isSessionServerResponding(signal?: AbortSignal): Promise<boolean> {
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

    await this.supervisor.ensureServerStarted(this, signal);
    this.idleReclaimed = false;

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

  public async listPanesRaw(
    signal?: AbortSignal,
    workspaceId?: string,
  ): Promise<HerdrRawPaneRecord[]> {
    const res = await this.runHerdrJsonCommand<{
      panes?: HerdrRawPaneRecord[];
    }>(['pane', 'list', ...(workspaceId ? ['--workspace', workspaceId] : [])], {
      timeoutMs: 10_000,
      signal,
    });
    return res.panes ?? [];
  }

  public async listSessionsRaw(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    return this.driver.listSessionsRaw(signal);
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
      this.resetWorkflowHandleCache();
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
          // Prune any leftover non-working `reviewer-r*` tabs from an interrupted verification
          // run when re-attaching to a restored workspace, keeping the `coder` tab and any
          // actively `working`/`blocked` reviewer pane intact.
          for (const t of tabs) {
            if (
              t.tab_id &&
              t.tab_id !== wsPane.tab_id &&
              typeof t.label === 'string' &&
              /^reviewer(?:-r\d+|$)/i.test(t.label.trim())
            ) {
              const tabHasLiveAgent = panes.some((p) => {
                if (p.tab_id !== t.tab_id) {
                  return false;
                }
                const status = typeof p.agent_status === 'string' ? p.agent_status.trim().toLowerCase() : '';
                return status === 'working' || status === 'blocked';
              });
              if (!tabHasLiveAgent) {
                await this.runHerdrCommand(['tab', 'close', t.tab_id], {
                  timeoutMs: 5_000,
                  signal,
                }).catch(() => undefined);
              }
            }
          }
          return {
            workspaceId: matching.workspace_id,
            primaryPaneId: wsPane.pane_id,
            ...(wsPane.tab_id ? { primaryTabId: wsPane.tab_id } : {}),
          };
        }
      }

      await fs.mkdir(this.projectArtifactsRootPath, { recursive: true, mode: 0o700 });
      await fs.mkdir(this.projectAttachmentsDirPath, { recursive: true, mode: 0o700 });
      await fs.mkdir(this.scratchDirPath, { recursive: true, mode: 0o700 });
      const execEnv = this.buildExecEnv();
      const workspaceEnv: Record<string, string> = {
        SPECOVO_ACTIVE_SPEC_ROOT: this.specRootPath,
        SPECOVO_ARTIFACTS_DIR: this.projectArtifactsRootPath,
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

  public startAgentSession(
    options: StartHerdrAgentSessionOptions,
  ): Promise<HerdrAgentSessionHandle> {
    return this.driver.startAgentSession(options);
  }

  public runTurn(options: RunHerdrTurnOptions): Promise<RunHerdrTurnResult> {
    return this.driver.runTurn(options);
  }

  public getSessionHandle(target: string): HerdrAgentSessionHandle | undefined {
    return this.driver.getSessionHandle(target);
  }

  public getSession(target: string, signal?: AbortSignal): Promise<HerdrAgentSnapshot> {
    return this.driver.getSessionRaw(target, signal);
  }

  public listSessions(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    return this.driver.listSessionsRaw(signal);
  }

  public promptSession(
    target: string,
    promptText: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.driver.promptSession(target, promptText, options);
  }

  public sendToSession(
    target: string,
    text: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.driver.sendToSession(target, text, options);
  }

  public sendKeysToSession(
    target: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.driver.sendKeysToSession(target, keys, signal);
  }

  public waitSession(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.driver.waitSession(target, options);
  }

  public readPaneOutput(
    paneIdOrTarget: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.driver.readPaneOutput(paneIdOrTarget, options);
  }

  public readSession(
    target: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped' | 'detection';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.driver.readSession(target, options);
  }

  public closeSession(target: string): Promise<void> {
    return this.driver.closeSession(target);
  }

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
    this.resetWorkflowHandleCache();
    this.supervisor.detachParticipant(this);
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

    if (this.supervisor.isDaemonRunning()) {
      const targetIds = new Set<string>();
      if (this._workspaceId) {
        targetIds.add(this._workspaceId);
      }
      const workspaces = await this.listWorkspacesRaw().catch(() => []);
      for (const ws of workspaces) {
        if (ws.label === this.workspaceLabel && ws.workspace_id) {
          targetIds.add(ws.workspace_id);
        }
      }
      for (const targetWorkspaceId of targetIds) {
        await this.runHerdrCommand(['workspace', 'close', targetWorkspaceId], {
          timeoutMs: 5_000,
        }).catch(() => undefined);
      }
    }

    this.resetWorkflowHandleCache();
    this.supervisor.detachParticipant(this);
    this.notifyDaemonStopped();
  }
}

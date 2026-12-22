import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { LarkSdkBitableApiClient } from '../feishu/bitable/lark-client.js';
import {
  BitableSyncEngine,
  type BitableSyncEngineOptions,
} from '../feishu/bitable/sync-engine.js';
import type {
  BitableApiClient,
  BitableNotifier,
  BitableSyncCallbacks,
  DriveBitableRecordChangedEvent,
  InboundEventResult,
} from '../feishu/bitable/types.js';
import {
  MultiProjectFeishuGateway,
  type MultiProjectFeishuGatewayOptions,
} from '../feishu/gateway/gateway.js';
import type { DirectMessageEvent } from '../feishu/gateway/router.js';
import {
  resolveFeishuWebOrigin,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuProjectBinding,
  type FeishuSdkClient,
  type ProjectRoleRoster,
  type RoutedOrchestratorTurn,
} from '../feishu/types.js';
import type { TaskStage, TaskState } from '../storage/schemas.js';
import { SpecovoStore } from '../storage/store.js';
import { describeError } from './errors.js';
import {
  AdminClaimTokenManager,
  parseAdminClaimCommand,
} from './admin-claim.js';
import { assessNodeRuntime } from './node-runtime.js';
import {
  DaemonPidLock,
  resolveDaemonRuntimePaths,
  writeDaemonStatus,
  type DaemonLifecycleState,
  type DaemonProjectRuntime,
  type DaemonRuntimePaths,
  type DaemonRuntimeStatus,
  type ProcessLivenessCheck,
  type RecoveredHeartbeatRuntime,
  type RecoveredSessionRuntime,
} from './runtime-files.js';
import { isActiveTaskStage } from './status.js';
import { createFeishuStoreAdapter } from './store-adapters.js';
import {
  createDaemonWorkflowHandlers,
  createDefaultFeishuBitableNotifier,
  type DaemonWorkflowOptions,
} from './workflow-bridge.js';

// -----------------------------------------------------------------------------
// Dependency-injection ports
// -----------------------------------------------------------------------------

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export function createStreamLogger(stream: { write(chunk: string): unknown }): DaemonLogger {
  const emit = (level: string, message: string): void => {
    stream.write(`${new Date().toISOString()} [specovo] ${level} ${message}\n`);
  };
  return {
    info: (message) => emit('INFO', message),
    warn: (message) => emit('WARN', message),
    error: (message) => emit('ERROR', message),
  };
}

/** Subset of `GlobalFeishuGateway` (`MultiProjectFeishuGateway`) the daemon depends on. */
export interface DaemonGateway {
  readonly router?: {
    seedActiveThread(projectId: string, threadId: string, rootMessageId?: string): void;
    registerThreadAlias?(projectId: string, aliasId: string, canonicalThreadId: string): void;
  };
  startAll?(): Promise<unknown>;
  startProject(projectId: string): Promise<unknown>;
  stopAll(): void;
  getClient(projectId?: string): FeishuSdkClient | undefined;
  getBotName?(): string | undefined;
  listActiveProjectIds(): string[];
}

/** Subset of `BitableSyncEngine` the daemon depends on. */
export interface DaemonSyncEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconcileAll?(): Promise<void>;
  handleDriveBitableRecordChanged?(
    event: DriveBitableRecordChangedEvent,
  ): Promise<InboundEventResult[]>;
}

export interface SignalTarget {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  off(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

/** Read-only view handed to workflow handlers. */
export interface DaemonContext {
  readonly specovoHome: string;
  readonly store: SpecovoStore;
  readonly gateway: DaemonGateway;
  readonly logger: DaemonLogger;
  getProjectClient(projectId?: string): FeishuSdkClient | undefined;
  getSyncEngine(): DaemonSyncEngine | undefined;
}

/** A `pi-durable` thread session found on disk for a still-active task. */
export interface RecoverableThreadSession {
  readonly projectId: string;
  readonly threadId: string;
  readonly durableDir: string;
  readonly task: TaskState;
}

/** Returned by `recoverThreadSession`; hibernated back to disk on shutdown. */
export interface RecoveredThreadHandle {
  hibernate(): void | Promise<void>;
}

/** Returned by `recoverProgressHeartbeat`; stopped on shutdown. */
export interface ProgressHeartbeatHandle {
  stop(): void | Promise<void>;
}

/**
 * Workflow wiring surface (`src/workflow`). Every hook is optional so the daemon
 * runs (transport + sync + recovery bookkeeping) before the workflow is wired.
 */
export interface SpecovoWorkflowHandlers {
  onOrchestratorTurn?(turn: RoutedOrchestratorTurn, ctx: DaemonContext): void | Promise<void>;
  onCardAction?(
    projectId: string,
    event: FeishuCardActionTriggerEvent,
    ctx: DaemonContext,
  ): FeishuCardActionResponse | undefined | Promise<FeishuCardActionResponse | undefined>;
  onDirectMessage?(dm: DirectMessageEvent, ctx: DaemonContext): void | Promise<void>;
  onRolesUpdated?(projectId: string, roster: ProjectRoleRoster, ctx: DaemonContext): void | Promise<void>;
  onProjectRegistered?(project: FeishuProjectBinding, ctx: DaemonContext): void | Promise<void>;
  readonly bitableCallbacks?: BitableSyncCallbacks;
  readonly bitableNotifier?: BitableNotifier;
  /** Re-attach a durable `Orchestrator` session (e.g. via `ThreadOrchestratorManager`). */
  recoverThreadSession?(
    session: RecoverableThreadSession,
    ctx: DaemonContext,
  ): RecoveredThreadHandle | void | Promise<RecoveredThreadHandle | void>;
  /** Resume the silent in-place heartbeat of a long-running task's progress card. */
  recoverProgressHeartbeat?(
    task: TaskState,
    ctx: DaemonContext,
  ): ProgressHeartbeatHandle | void | Promise<ProgressHeartbeatHandle | void>;
  onStarted?(ctx: DaemonContext): void | Promise<void>;
  /** Release workflow resources (e.g. `ThreadOrchestratorManager.closeAll()`). */
  onShutdown?(ctx: DaemonContext): void | Promise<void>;
}

export type SpecovoWorkflowHandlersInput =
  | SpecovoWorkflowHandlers
  | ((ctx: DaemonContext) => SpecovoWorkflowHandlers | Promise<SpecovoWorkflowHandlers>);

export type GatewayFactoryOverrides = Pick<
  MultiProjectFeishuGatewayOptions,
  | 'createSdkClient'
  | 'createWsClient'
  | 'createEventDispatcher'
  | 'syncRolesOnStart'
  | 'preInitBlockMessage'
  | 'unboundNonAdminReplyMessage'
>;

export interface SpecovoDaemonOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: SpecovoStore;
  readonly logger?: DaemonLogger;
  readonly handlers?: SpecovoWorkflowHandlersInput;
  /**
   * Automatically assembles and wires `SpecovoWorkflowRuntime` (`src/workflow`) into
   * the daemon when `true` or an options object is passed (and `handlers` is omitted).
   */
  readonly workflow?: boolean | DaemonWorkflowOptions;
  /** Process signal source; `false` disables `SIGINT`/`SIGTERM` handling. */
  readonly signals?: SignalTarget | false;
  /** Invoked when a second signal arrives while a graceful stop is in progress. */
  readonly onForcedExit?: (signal: NodeJS.Signals) => void;
  readonly createGateway?: (options: MultiProjectFeishuGatewayOptions) => DaemonGateway;
  readonly gatewayOverrides?: GatewayFactoryOverrides;
  /** `false` disables Bitable sync entirely. */
  readonly bitable?: false | {
    readonly createApi?: (ctx: DaemonContext) => BitableApiClient | undefined;
    readonly createEngine?: (options: BitableSyncEngineOptions) => DaemonSyncEngine;
    readonly debounceMs?: number;
  };
  readonly nodeVersion?: string;
  readonly allowNode24?: boolean;
  readonly shutdownTimeoutMs?: number;
  /** Interval for refreshing `run/daemon-status.json`; this timer also keeps the process alive. */
  readonly statusRefreshMs?: number;
  readonly pid?: number;
  readonly isAlive?: ProcessLivenessCheck;
  readonly now?: () => Date;
}

export interface DaemonStopSummary {
  readonly reason: string;
  readonly errors: readonly string[];
}

export class NodeRuntimeUnsupportedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'NodeRuntimeUnsupportedError';
  }
}

/** Stages during which a background `Coder`/`Reviewer` run keeps a live progress-card heartbeat. */
export const HEARTBEAT_TASK_STAGES: ReadonlySet<TaskStage> = new Set<TaskStage>([
  'coding',
  'verifying',
  'merging',
]);

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
const DEFAULT_STATUS_REFRESH_MS = 30_000;
const HANDLED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

type DaemonPhase = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

function decodeThreadDirectoryName(dirName: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(dirName)) {
    return undefined;
  }
  const decoded = Buffer.from(dirName, 'base64url').toString('utf8');
  if (decoded.trim().length === 0 || Buffer.from(decoded, 'utf8').toString('base64url') !== dirName) {
    return undefined;
  }
  return decoded;
}

async function settleWithTimeout(
  label: string,
  work: () => unknown,
  timeoutMs: number,
): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([Promise.resolve().then(work).then(() => 'ok' as const), timeout]);
    return outcome === 'timeout' ? `${label} timed out after ${timeoutMs}ms` : undefined;
  } catch (error) {
    return `${label} failed: ${describeError(error)}`;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Long-running SpecOvO service process (`specovo start`):
 * - initializes `SPECOVO_HOME` (`feishu.jsonc`, `config.jsonc`, `schemas/*.schema.json`),
 * - auto-loads `~/.specovo/.env` underneath `process.env`,
 * - holds an exclusive PID lock and publishes `run/daemon-status.json`,
 * - recovers durable `Orchestrator` sessions and progress-card heartbeats of active tasks,
 * - connects the single global Feishu `WSClient` + symmetric Bitable sync engine,
 * - shuts everything down cleanly on `SIGINT`/`SIGTERM`.
 */
export class SpecovoDaemon {
  public readonly store: SpecovoStore;
  public readonly specovoHome: string;
  public readonly runtimePaths: DaemonRuntimePaths;

  private readonly options: SpecovoDaemonOptions;
  private readonly logger: DaemonLogger;
  private readonly now: () => Date;
  private readonly adminClaimManager: AdminClaimTokenManager;
  private readonly lock: DaemonPidLock;
  private readonly pid: number;

  private phase: DaemonPhase = 'idle';
  private gateway: DaemonGateway | undefined;
  private syncEngine: DaemonSyncEngine | undefined;
  private handlers: SpecovoWorkflowHandlers = {};
  private context: DaemonContext | undefined;
  private readonly sessionHandles: Array<{ session: RecoverableThreadSession; handle: RecoveredThreadHandle }> = [];
  private readonly heartbeatHandles: Array<{ task: TaskState; handle: ProgressHeartbeatHandle }> = [];
  private readonly signalListeners = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();

  private startedAt: string | undefined;
  private projectRuntimes: DaemonProjectRuntime[] = [];
  private recoveredSessions: RecoveredSessionRuntime[] = [];
  private recoveredHeartbeats: RecoveredHeartbeatRuntime[] = [];
  private bitableState: DaemonRuntimeStatus['bitableSync'] = 'disabled';
  private lastError: string | undefined;
  private statusRefreshTimer: NodeJS.Timeout | undefined;

  private stopPromise: Promise<DaemonStopSummary> | undefined;
  private resolveStopped!: (summary: DaemonStopSummary) => void;
  private readonly stoppedPromise: Promise<DaemonStopSummary>;

  public constructor(options: SpecovoDaemonOptions = {}) {
    this.options = options;
    this.store = options.store ?? new SpecovoStore({ homeDir: options.homeDir, env: options.env });
    this.specovoHome = this.store.homeDir;
    this.runtimePaths = resolveDaemonRuntimePaths(this.specovoHome);
    this.logger = options.logger ?? createStreamLogger(process.stderr);
    this.now = options.now ?? (() => new Date());
    this.adminClaimManager = new AdminClaimTokenManager({
      now: () => this.now().getTime(),
    });
    this.pid = options.pid ?? process.pid;
    this.lock = new DaemonPidLock(this.runtimePaths, this.pid, options.isAlive);
    this.stoppedPromise = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  public get state(): DaemonPhase {
    return this.phase;
  }

  public getGateway(): DaemonGateway | undefined {
    return this.gateway;
  }

  public getSyncEngine(): DaemonSyncEngine | undefined {
    return this.syncEngine;
  }

  public getRecoveredSessions(): readonly RecoveredSessionRuntime[] {
    return this.recoveredSessions;
  }

  public getRecoveredHeartbeats(): readonly RecoveredHeartbeatRuntime[] {
    return this.recoveredHeartbeats;
  }

  /** Resolves once the daemon has fully stopped (after a signal or `stop()`). */
  public waitUntilStopped(): Promise<DaemonStopSummary> {
    return this.stoppedPromise;
  }

  public async start(): Promise<void> {
    if (this.phase !== 'idle') {
      throw new Error(`SpecovoDaemon cannot start from state "${this.phase}"`);
    }
    const runtime = assessNodeRuntime(this.options.nodeVersion ?? process.versions.node, {
      allowNode24: this.options.allowNode24,
    });
    if (runtime.verdict === 'unsupported') {
      throw new NodeRuntimeUnsupportedError(runtime.message);
    }
    if (runtime.verdict === 'dev_fallback') {
      this.logger.warn(runtime.message);
    }

    this.lock.acquire(this.now());
    this.phase = 'starting';
    this.startedAt = this.now().toISOString();
    try {
      await this.store.initialize();
      this.publishStatus('starting');

      this.gateway = this.createGateway();
      this.context = this.buildContext(this.gateway);
      this.handlers = await this.resolveHandlers(this.context);

      await this.recoverDurableSessions(this.context);
      this.seedActiveThreadsOnGateway(this.gateway);
      await this.startProjectGateways(this.gateway);
      await this.recoverProgressHeartbeats(this.context);
      await this.startBitableSync(this.context);
      await this.handlers.onStarted?.(this.context);

      this.installSignalHandlers();
      this.phase = 'running';
      this.publishStatus('running');
      this.startStatusRefresh();
      this.logger.info(
        `SpecOvO daemon running (pid ${this.pid}, home ${this.specovoHome}, ${this.gateway.listActiveProjectIds().length} bound project(s))`,
      );
      const currentFeishu = this.store.readFeishuConfig();
      const claimToken = this.adminClaimManager.issueIfNeeded(currentFeishu.globalAdmins);
      if (claimToken) {
        this.logger.info(
          `No Global Admin configured yet. DM the bot in Feishu/Lark within 15 minutes: /claim ${claimToken}`,
        );
      }
    } catch (error) {
      this.lastError = describeError(error);
      this.logger.error(`Daemon startup failed: ${this.lastError}`);
      await this.teardown('startup failure', 'failed');
      throw error;
    }
  }

  /**
   * Gracefully stops the daemon. Idempotent: concurrent callers share one shutdown.
   */
  public stop(reason = 'stop requested'): Promise<DaemonStopSummary> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.phase === 'idle' || this.phase === 'stopped') {
      const summary = { reason, errors: [] };
      this.phase = 'stopped';
      this.resolveStopped(summary);
      this.stopPromise = Promise.resolve(summary);
      return this.stopPromise;
    }
    this.stopPromise = this.teardown(reason, 'stopped');
    return this.stopPromise;
  }

  // ---------------------------------------------------------------------------
  // Startup phases
  // ---------------------------------------------------------------------------

  private createGateway(): DaemonGateway {
    const effectiveEnv = this.store.getEffectiveEnv();
    const storeAdapter = createFeishuStoreAdapter(this.store, (projectId, error) => {
      this.logger.warn(`Skipping invalid project "${projectId}": ${describeError(error)}`);
    });
    const gatewayOptions: MultiProjectFeishuGatewayOptions = {
      ...this.options.gatewayOverrides,
      store: storeAdapter,
      env: effectiveEnv,
      onOrchestratorTurn: async (turn) => {
        const handler = this.handlers.onOrchestratorTurn;
        if (!handler || !this.context) {
          this.logger.warn(
            `No workflow handler wired; dropping thread turn ${turn.projectId}/${turn.threadId}`,
          );
          return;
        }
        await handler.call(this.handlers, turn, this.context);
      },
      onCardAction: async (projectId, event) => {
        const handler = this.handlers.onCardAction;
        if (!handler || !this.context) {
          return {
            toast: { type: 'warning', content: 'SpecOvO is not ready to process this action yet.' },
          };
        }
        return handler.call(this.handlers, projectId, event, this.context);
      },
      onDirectMessage: async (dm) => {
        this.logger.info(
          `Received Feishu DM from ${dm.senderId} (chatId=${dm.chatId})`,
        );
        const handledClaim = await this.handleAdminClaimDm(dm);
        if (handledClaim) {
          return;
        }
        if (this.handlers.onDirectMessage && this.context) {
          await this.handlers.onDirectMessage(dm, this.context);
        }
      },
      onRolesUpdated: async (projectId, roster) => {
        if (this.handlers.onRolesUpdated && this.context) {
          await this.handlers.onRolesUpdated(projectId, roster, this.context);
        }
      },
      onProjectRegistered: async (project) => {
        if (!this.projectRuntimes.some((entry) => entry.id === project.id)) {
          this.projectRuntimes = [...this.projectRuntimes, { id: project.id, gateway: 'connected' }];
          if (this.phase === 'running' && this.lock.isHeld) {
            try {
              this.publishStatus('running');
            } catch (error) {
              this.logger.warn(`Failed to refresh status after registering "${project.id}": ${describeError(error)}`);
            }
          }
        }
        if (this.syncEngine?.reconcileAll) {
          try {
            await this.syncEngine.reconcileAll();
          } catch (error) {
            this.logger.warn(
              `Bitable reconciliation for newly registered project "${project.id}" failed: ${describeError(error)}`,
            );
          }
        }
        if (this.handlers.onProjectRegistered && this.context) {
          await this.handlers.onProjectRegistered(project, this.context);
        }
      },
      onBitableRecordChanged: async (_projectId, event) => {
        if (this.syncEngine?.handleDriveBitableRecordChanged) {
          await this.syncEngine.handleDriveBitableRecordChanged(event);
        }
      },
      onMessageOutcome: (outcome, event) => {
        const sender = event.sender?.sender_id?.open_id ?? 'unknown';
        const chatType = event.message?.chat_type ?? 'unknown';
        const chatId = event.message?.chat_id ?? 'unknown';
        this.logger.info(
          `Inbound Feishu message (${chatType}, chat=${chatId}, sender=${sender}) -> ${outcome.kind}`,
        );
      },
      onError: (projectId, error) => {
        this.logger.error(`Feishu gateway error in project "${projectId}": ${describeError(error)}`);
      },
    };
    return this.options.createGateway
      ? this.options.createGateway(gatewayOptions)
      : new MultiProjectFeishuGateway(gatewayOptions);
  }

  private async sendDirectTextReply(recipientOpenId: string, text: string): Promise<void> {
    const client = this.gateway?.getClient();
    if (!client) {
      return;
    }
    try {
      await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: recipientOpenId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to send Feishu DM reply to "${recipientOpenId}": ${describeError(error)}`,
      );
    }
  }

  private async handleAdminClaimDm(dm: DirectMessageEvent): Promise<boolean> {
    const feishu = this.store.readFeishuConfig();
    const parsedClaim = parseAdminClaimCommand(dm.text);
    const hasAdmins = feishu.globalAdmins.some((id) => id.trim().length > 0);

    if (hasAdmins) {
      if (!parsedClaim.isClaimCommand) {
        return false;
      }
      this.adminClaimManager.invalidate();
      await this.sendDirectTextReply(
        dm.senderId,
        'Global Admin is already configured. `/claim` is permanently closed.',
      );
      return true;
    }

    if (!parsedClaim.isClaimCommand) {
      await this.sendDirectTextReply(
        dm.senderId,
        'No Global Admin is configured yet. Check your SpecOvO host startup log and DM `/claim <token>` to claim Global Admin.',
      );
      return true;
    }

    const result = this.adminClaimManager.verifyAndConsume(parsedClaim.token);
    if (!result.ok) {
      const reply =
        result.reason === 'invalid'
          ? 'Invalid claim token.'
          : 'Claim token is expired or locked. Restart `pnpm specovo start` on the host to generate a fresh one-time token.';
      await this.sendDirectTextReply(dm.senderId, reply);
      return true;
    }

    const updatedFeishu = this.store.updateFeishuConfig((current) => ({
      ...current,
      globalAdmins: [...new Set([...current.globalAdmins, dm.senderId])],
    }));
    this.logger.info(`Global Admin claimed by ${dm.senderId} via one-time pairing token`);

    if (this.syncEngine?.reconcileAll) {
      try {
        await this.syncEngine.reconcileAll();
      } catch (error) {
        this.logger.warn(
          `Failed to reconcile Bitable permissions after Global Admin claim: ${describeError(error)}`,
        );
      }
    }

    const latestFeishu = this.store.hasFeishuConfig()
      ? this.store.readFeishuConfig()
      : updatedFeishu;
    const baseToken = latestFeishu.globalConfigBaseToken?.trim();
    const baseUrl = baseToken
      ? `${resolveFeishuWebOrigin(latestFeishu)}/base/${baseToken}`
      : undefined;
    const botMention = this.gateway?.getBotName?.()?.trim()
      ? `@${this.gateway.getBotName()!.trim()}`
      : '@<bot-name>';
    const successLines = [
      `✓ You are now a SpecOvO Global Admin (${dm.senderId}).`,
      ...(baseUrl ? [`SpecOvO Global Config: ${baseUrl}`] : []),
      `Invite the bot to a project group and post \`${botMention} bind <project-name>\` or \`${botMention} bind <git-url>\` to register a repository.`,
    ];
    await this.sendDirectTextReply(dm.senderId, successLines.join('\n'));
    return true;
  }

  private buildContext(gateway: DaemonGateway): DaemonContext {
    return {
      specovoHome: this.specovoHome,
      store: this.store,
      gateway,
      logger: this.logger,
      getProjectClient: (projectId) => gateway.getClient(projectId),
      getSyncEngine: () => this.syncEngine,
    };
  }

  private async resolveHandlers(ctx: DaemonContext): Promise<SpecovoWorkflowHandlers> {
    const input = this.options.handlers;
    if (input !== undefined) {
      return typeof input === 'function' ? await input(ctx) : input;
    }
    if (this.options.workflow) {
      const effectiveEnv = this.store.getEffectiveEnv();
      const workflowOpts =
        this.options.workflow === true
          ? {
              env: effectiveEnv,
              ...(this.options.now ? { now: this.options.now } : {}),
            }
          : {
              env: effectiveEnv,
              ...(this.options.now ? { now: this.options.now } : {}),
              ...this.options.workflow,
            };
      return createDaemonWorkflowHandlers(workflowOpts)(ctx);
    }
    this.logger.warn('No workflow handlers supplied; Feishu turns will be acknowledged but not processed');
    return {};
  }

  private listActiveTasks(projectId: string): TaskState[] {
    const tasks: TaskState[] = [];
    for (const slug of this.store.listTaskSlugs(projectId)) {
      try {
        const task = this.store.readTaskState(projectId, slug);
        if (isActiveTaskStage(task.stage)) {
          tasks.push(task);
        }
      } catch (error) {
        this.logger.warn(`Skipping invalid task ${projectId}/${slug}: ${describeError(error)}`);
      }
    }
    return tasks;
  }

  /**
   * Scans `projects/<id>/durable/<base64url(threadId)>/main.jsonl` and recovers the
   * durable `Orchestrator` sessions bound to still-active tasks.
   */
  public discoverRecoverableSessions(): RecoverableThreadSession[] {
    const sessions: RecoverableThreadSession[] = [];
    for (const projectId of this.store.listProjectIds()) {
      const durableRoot = this.store.paths.durableDir(projectId);
      if (!fs.existsSync(durableRoot)) {
        continue;
      }
      const activeByThread = new Map<string, TaskState>();
      for (const task of this.listActiveTasks(projectId)) {
        activeByThread.set(task.threadId, task);
      }
      for (const entry of fs.readdirSync(durableRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const threadId = decodeThreadDirectoryName(entry.name);
        if (threadId === undefined) {
          continue;
        }
        const durableDir = path.join(durableRoot, entry.name);
        if (!fs.existsSync(path.join(durableDir, 'main.jsonl'))) {
          continue;
        }
        const task = activeByThread.get(threadId);
        if (task) {
          sessions.push({ projectId, threadId, durableDir, task });
        }
      }
    }
    sessions.sort((a, b) => `${a.projectId}/${a.threadId}`.localeCompare(`${b.projectId}/${b.threadId}`));
    return sessions;
  }

  private async recoverDurableSessions(ctx: DaemonContext): Promise<void> {
    const sessions = this.discoverRecoverableSessions();
    for (const session of sessions) {
      const base = { projectId: session.projectId, threadId: session.threadId, slug: session.task.slug };
      if (!this.handlers.recoverThreadSession) {
        this.recoveredSessions.push({ ...base, outcome: 'hibernated' });
        continue;
      }
      try {
        const handle = await this.handlers.recoverThreadSession(session, ctx);
        if (handle) {
          this.sessionHandles.push({ session, handle });
          this.recoveredSessions.push({ ...base, outcome: 'resumed' });
        } else {
          this.recoveredSessions.push({ ...base, outcome: 'hibernated' });
        }
      } catch (error) {
        const message = describeError(error);
        this.logger.error(`Failed to recover durable session ${session.projectId}/${session.task.slug}: ${message}`);
        this.recoveredSessions.push({ ...base, outcome: 'failed', error: message });
      }
    }
    if (sessions.length > 0) {
      this.logger.info(`Recovered ${sessions.length} durable Orchestrator session(s) for active tasks`);
    }
  }

  private seedActiveThreadsOnGateway(gateway: DaemonGateway): void {
    if (!gateway.router) {
      return;
    }
    for (const projectId of this.store.listProjectIds()) {
      for (const task of this.listActiveTasks(projectId)) {
        const inferredRootId = task.threadId.startsWith('thread_')
          ? task.threadId.slice('thread_'.length)
          : task.progressCardMessageId;
        gateway.router.seedActiveThread(projectId, task.threadId, inferredRootId);
      }
    }
  }

  private async startProjectGateways(gateway: DaemonGateway): Promise<void> {
    this.projectRuntimes = [];
    const projectIds = this.store.listProjectIds();

    if (projectIds.length === 0) {
      if (typeof gateway.startAll === 'function' && this.store.isGlobalBotConfigured()) {
        try {
          await gateway.startAll();
        } catch (error) {
          const message = describeError(error);
          this.logger.error(`Global Feishu gateway failed to start: ${message}`);
          this.lastError = message;
        }
      }
      return;
    }

    for (const projectId of projectIds) {
      try {
        await gateway.startProject(projectId);
        this.projectRuntimes.push({ id: projectId, gateway: 'connected' });
      } catch (error) {
        // Per-project binding isolation: one misconfigured project binding never takes down healthy groups.
        const message = describeError(error);
        this.logger.error(`Feishu gateway binding for project "${projectId}" failed: ${message}`);
        this.projectRuntimes.push({ id: projectId, gateway: 'failed', error: message });
      }
    }
  }

  private async recoverProgressHeartbeats(ctx: DaemonContext): Promise<void> {
    for (const projectId of this.store.listProjectIds()) {
      for (const task of this.listActiveTasks(projectId)) {
        if (!HEARTBEAT_TASK_STAGES.has(task.stage) || task.progressCardMessageId === undefined) {
          continue;
        }
        const base = { projectId, slug: task.slug };
        if (!this.handlers.recoverProgressHeartbeat) {
          this.recoveredHeartbeats.push({ ...base, outcome: 'pending' });
          continue;
        }
        try {
          const handle = await this.handlers.recoverProgressHeartbeat(task, ctx);
          if (handle) {
            this.heartbeatHandles.push({ task, handle });
            this.recoveredHeartbeats.push({ ...base, outcome: 'resumed' });
          } else {
            this.recoveredHeartbeats.push({ ...base, outcome: 'pending' });
          }
        } catch (error) {
          const message = describeError(error);
          this.logger.error(`Failed to resume progress heartbeat ${projectId}/${task.slug}: ${message}`);
          this.recoveredHeartbeats.push({ ...base, outcome: 'failed', error: message });
        }
      }
    }
  }

  private createDefaultBitableApi(ctx: DaemonContext): BitableApiClient | undefined {
    try {
      if (!this.store.isGlobalBotConfigured()) {
        return undefined;
      }
      const feishuConfig = this.store.readFeishuConfig();
      const creds = this.store.getGlobalBotCredentials();
      const webOrigin = resolveFeishuWebOrigin(feishuConfig);
      const gatewayClient = ctx.getProjectClient() as
        | (FeishuSdkClient & Partial<Pick<Lark.Client, 'bitable'>>)
        | undefined;
      const larkClient =
        gatewayClient && gatewayClient.bitable
          ? (gatewayClient as unknown as Lark.Client)
          : new Lark.Client({
              appId: creds.appId,
              appSecret: creds.appSecret,
              appType: Lark.AppType.SelfBuild,
              domain: feishuConfig.domain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu,
              logger: {
                error: () => {},
                warn: () => {},
                info: () => {},
                debug: () => {},
                trace: () => {},
              },
              loggerLevel: Lark.LoggerLevel.error,
            });
      return new LarkSdkBitableApiClient(larkClient, { webOrigin });
    } catch {
      return undefined;
    }
  }

  private async startBitableSync(ctx: DaemonContext): Promise<void> {
    const bitable = this.options.bitable;
    if (bitable === false) {
      this.bitableState = 'disabled';
      return;
    }
    const api = bitable?.createApi ? bitable.createApi(ctx) : this.createDefaultBitableApi(ctx);
    if (!api) {
      this.bitableState = 'disabled';
      this.logger.warn('Bitable sync disabled: global Feishu Bot credentials are not configured');
      return;
    }
    const engineOptions: BitableSyncEngineOptions = {
      store: this.store,
      api,
      ...(this.handlers.bitableCallbacks ? { callbacks: this.handlers.bitableCallbacks } : {}),
      notifier: this.handlers.bitableNotifier ?? createDefaultFeishuBitableNotifier(ctx),
      ...(bitable?.debounceMs !== undefined ? { debounceMs: bitable.debounceMs } : {}),
      onWatchError: (error, filePath) => {
        this.logger.warn(`Bitable fs.watch error on ${filePath}: ${describeError(error)}`);
      },
    };
    const engine = bitable?.createEngine
      ? bitable.createEngine(engineOptions)
      : new BitableSyncEngine(engineOptions);
    try {
      await engine.start();
      this.syncEngine = engine;
      this.bitableState = 'running';
    } catch (error) {
      // Degraded mode: local `.jsonc` stays authoritative; Feishu transport keeps running.
      this.bitableState = 'failed';
      this.lastError = `Bitable sync failed to start: ${describeError(error)}`;
      this.logger.error(this.lastError);
      await settleWithTimeout('Bitable sync cleanup', () => engine.stop(), this.shutdownTimeoutMs);
    }
  }

  // ---------------------------------------------------------------------------
  // Signals & shutdown
  // ---------------------------------------------------------------------------

  private get shutdownTimeoutMs(): number {
    return this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  private installSignalHandlers(): void {
    const target = this.resolveSignalTarget();
    if (!target) {
      return;
    }
    for (const signal of HANDLED_SIGNALS) {
      const listener = (received: NodeJS.Signals): void => {
        if (this.stopPromise) {
          this.logger.warn(`Received ${received} again during shutdown`);
          this.options.onForcedExit?.(received);
          return;
        }
        this.logger.info(`Received ${received}; shutting down gracefully`);
        void this.stop(`signal ${received}`);
      };
      target.on(signal, listener);
      this.signalListeners.set(signal, listener);
    }
  }

  private removeSignalHandlers(): void {
    const target = this.resolveSignalTarget();
    if (!target) {
      return;
    }
    for (const [signal, listener] of this.signalListeners) {
      target.off(signal, listener);
    }
    this.signalListeners.clear();
  }

  private resolveSignalTarget(): SignalTarget | undefined {
    if (this.options.signals === false) {
      return undefined;
    }
    return this.options.signals ?? process;
  }

  private startStatusRefresh(): void {
    const intervalMs = this.options.statusRefreshMs ?? DEFAULT_STATUS_REFRESH_MS;
    this.statusRefreshTimer = setInterval(() => {
      try {
        this.publishStatus('running');
      } catch (error) {
        this.logger.warn(`Failed to refresh daemon status: ${describeError(error)}`);
      }
    }, intervalMs);
  }

  private stopStatusRefresh(): void {
    if (this.statusRefreshTimer !== undefined) {
      clearInterval(this.statusRefreshTimer);
      this.statusRefreshTimer = undefined;
    }
  }

  private async teardown(reason: string, finalState: 'stopped' | 'failed'): Promise<DaemonStopSummary> {
    this.phase = 'stopping';
    this.stopStatusRefresh();
    const errors: string[] = [];
    const record = (failure: string | undefined): void => {
      if (failure) {
        errors.push(failure);
        this.logger.error(failure);
      }
    };
    if (this.lock.isHeld) {
      this.publishStatus('stopping');
    }

    // 1. Stop inbound Feishu events first so no new work starts mid-shutdown.
    if (this.gateway) {
      const gateway = this.gateway;
      record(await settleWithTimeout('Feishu WSClient teardown', () => gateway.stopAll(), this.shutdownTimeoutMs));
      this.projectRuntimes = this.projectRuntimes.map((project) =>
        project.gateway === 'connected' ? { id: project.id, gateway: 'stopped' } : project,
      );
    }

    // 2. Stop progress-card heartbeat timers.
    for (const { task, handle } of this.heartbeatHandles.splice(0)) {
      record(
        await settleWithTimeout(
          `Progress heartbeat stop (${task.projectId}/${task.slug})`,
          () => handle.stop(),
          this.shutdownTimeoutMs,
        ),
      );
    }

    // 3. Hibernate recovered durable sessions back to disk.
    for (const { session, handle } of this.sessionHandles.splice(0)) {
      record(
        await settleWithTimeout(
          `Durable session hibernation (${session.projectId}/${session.task.slug})`,
          () => handle.hibernate(),
          this.shutdownTimeoutMs,
        ),
      );
    }

    // 4. Let the workflow release its own resources (e.g. ThreadOrchestratorManager.closeAll()).
    if (this.handlers.onShutdown && this.context) {
      const ctx = this.context;
      const onShutdown = this.handlers.onShutdown.bind(this.handlers);
      record(await settleWithTimeout('Workflow shutdown hook', () => onShutdown(ctx), this.shutdownTimeoutMs));
    }

    // 5. Close Bitable fs.watch watchers and drain pending sync operations.
    if (this.syncEngine) {
      const engine = this.syncEngine;
      this.syncEngine = undefined;
      record(await settleWithTimeout('Bitable sync stop', () => engine.stop(), this.shutdownTimeoutMs));
      if (this.bitableState === 'running') {
        this.bitableState = 'stopped';
      }
    }

    this.removeSignalHandlers();
    if (errors.length > 0 && this.lastError === undefined) {
      this.lastError = errors[0];
    }
    if (this.lock.isHeld) {
      try {
        this.publishStatus(finalState, reason);
      } catch (error) {
        errors.push(`Failed to write final daemon status: ${describeError(error)}`);
      }
      try {
        this.lock.release();
      } catch (error) {
        errors.push(`Failed to release daemon lock: ${describeError(error)}`);
      }
    }
    this.phase = 'stopped';
    const summary: DaemonStopSummary = { reason, errors };
    this.logger.info(`SpecOvO daemon stopped (${reason})`);
    this.resolveStopped(summary);
    return summary;
  }

  private publishStatus(state: DaemonLifecycleState, stopReason?: string): void {
    const nowIso = this.now().toISOString();
    const status: DaemonRuntimeStatus = {
      pid: this.pid,
      state,
      nodeVersion: this.options.nodeVersion ?? process.versions.node,
      startedAt: this.startedAt ?? nowIso,
      updatedAt: nowIso,
      ...(state === 'stopped' || state === 'failed' ? { stoppedAt: nowIso } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      bitableSync: this.bitableState,
      projects: this.projectRuntimes,
      recoveredSessions: this.recoveredSessions,
      heartbeats: this.recoveredHeartbeats,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
    writeDaemonStatus(this.runtimePaths, status);
  }
}

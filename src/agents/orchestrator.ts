import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import {
  Harness,
  ROOT_CONVERSATION_ID,
  createRegistry,
  defineDoc,
  defineExtension,
  section,
  type Conversation,
  type ToolRegistration,
  type UserInput,
} from '@earendil-works/pi-durable';
import { createFitImagesExtension } from '@earendil-works/pi-durable/images/fit';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import {
  KeyedAsyncMutex,
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
} from '../execution/index.js';
import {
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
  isPathEqualOrInside,
  type Config,
  type DevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type RuntimeDevelopmentOverrides,
  type WorkflowState,
} from '../storage/index.js';
import {
  extractTurnEventObserver,
  type DisplayPathRoots,
  type StreamingTurnEventHandler,
} from '../storage/turn-events.js';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
} from './durable-env.js';
import {
  abortHalfOpenDurableRunIfPresent,
  createToolStreamingHook,
  prependTextToUserInput,
  submitAndCommitTurnWithSteerDrain,
  withStreamingTurnObserver,
} from './durable-turn.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { getSharedNodeImageProcessor } from './images.js';
import {
  SPECOVO_MODELS_META,
  resolveOrchestratorRuntimeOptions,
  resolveWorkflowRoleRuntimeOptions,
  withRoleBaseUrlModels,
  type ResolvedOrchestratorRuntimeOptions,
  type SpecovoModelsMeta,
} from './model-routing.js';
import {
  OrchestratorConfigResolver,
  hasNonEmptyDevelopmentRoleOverride,
  type TaskDevelopmentOverrideRecorder,
} from './orchestrator-config.js';
import {
  createOrchestratorTools,
  type OrchestratorToolSessionState,
} from './orchestrator-tools.js';
import {
  buildOrchestratorSystemPrompt,
  type InterruptedSubagentSummary,
} from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import { createWebAccessExtension } from './web-access.js';
import {
  ThreadSubagentController,
  ensurePlatformSkillsStaged,
} from './subagents.js';
import {
  resolveThreadDurableDirectory,
  type AsyncSubagentCompletionEvent,
  type ChangeLifecycleStage,
  type GlobalAgentConfig,
  type MailboxWakeEvent,
  type ProjectAgentConfig,
  type SandboxedBashExecutor,
  type SubagentRecord,
} from './types.js';

export {
  SPECOVO_MODELS_META,
  resolveOrchestratorRuntimeOptions,
  resolveWorkflowRoleRuntimeOptions,
  withRoleBaseUrlModels,
  withStreamingTurnObserver,
  type ResolvedOrchestratorRuntimeOptions,
  type SpecovoModelsMeta,
  type TaskDevelopmentOverrideRecorder,
};

const ORCHESTRATOR_ALLOWED_SKILL_SET: ReadonlySet<string> = new Set(
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
);

export type DurableThreadWorkflowState = {
  projectId: string;
  threadId: string;
  /** Stable 6-char lowercase alphanumeric Orchestrator root ID (`^[a-z0-9]{6}$`). */
  rootId?: string;
  requesterId: string;
  stage: ChangeLifecycleStage;
  changeSlug: string | null;
  worktreePath?: string | null;
  /** @deprecated Legacy alias preserved when reading older JSONL checkpoints. */
  specWorktreePath?: string | null;
  /** @deprecated Legacy alias preserved when reading older JSONL checkpoints. */
  codeWorktreePath?: string | null;
  turnCount: number;
};

export const ThreadWorkflowDoc = defineDoc<DurableThreadWorkflowState>({
  kind: 'specovo.thread.workflow',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({
    projectId: '',
    threadId: '',
    requesterId: '',
    stage: 'intake',
    changeSlug: null,
    worktreePath: null,
    turnCount: 0,
  }),
  checkpointWhen: () => true,
});

function cloneWorkflowDocState(doc: DurableThreadWorkflowState): DurableThreadWorkflowState {
  return {
    projectId: doc.projectId,
    threadId: doc.threadId,
    ...(doc.rootId ? { rootId: doc.rootId } : {}),
    requesterId: doc.requesterId,
    stage: doc.stage,
    changeSlug: doc.changeSlug,
    worktreePath: doc.worktreePath ?? null,
    ...(doc.specWorktreePath !== undefined ? { specWorktreePath: doc.specWorktreePath } : {}),
    ...(doc.codeWorktreePath !== undefined ? { codeWorktreePath: doc.codeWorktreePath } : {}),
    turnCount: doc.turnCount,
  };
}

interface ActiveOrchestratorSession extends OrchestratorToolSessionState {
  readonly durableDir: string;
  readonly harness: Harness;
  readonly webAccessTools?: readonly ToolRegistration<any>[];
  readonly activeTurnAbortControllers: Set<AbortController>;
  inFlightAcquisitions: number;
  interruptedByStop: boolean;
  currentSystemPrompt: string;
  currentRepoBranch?: string;
  currentProjectMemoryContent?: string;
  currentEffectiveConfig?: ResolvedEffectiveConfig;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  currentOnTextSnapshot?: (fullTextSoFar: string) => void;
  currentOnTurnEvent?: StreamingTurnEventHandler;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export type AsyncSubagentCompletionHandler = (
  event: AsyncSubagentCompletionEvent,
) => void | Promise<void>;

export type MailboxWakeHandler = (event: MailboxWakeEvent) => void | Promise<void>;

export interface ThreadOrchestratorManagerOptions {
  readonly specovoHome: string;
  readonly models: Models | (() => Models);
  readonly globalConfig: GlobalAgentConfig | (() => GlobalAgentConfig);
  readonly projectOverrideConfig?: (projectId: string) => Config | undefined;
  readonly taskDevelopmentOverrides?: (
    projectId: string,
    changeSlug: string,
  ) => Pick<WorkflowState, 'coder' | 'reviewer'> | undefined;
  readonly globalAdmins?: readonly string[] | (() => readonly string[]);
  readonly bashExecutor: SandboxedBashExecutor;
  readonly imageProcessor?: ImageProcessor;
  readonly onTaskDevelopmentOverride?: TaskDevelopmentOverrideRecorder;
  readonly onAsyncSubagentCompleted?: AsyncSubagentCompletionHandler;
  readonly onMailboxDelivery?: MailboxWakeHandler;
  /**
   * Optional explicit true-idle eviction timeout in milliseconds (`0` disables).
   * When omitted, resolves dynamically from `effectiveConfig.workflow.idleTimeoutMinutes * 60_000`.
   */
  readonly idleHibernationMs?: number;
  readonly now?: () => number;
}

export interface HandleThreadMessageInput {
  readonly projectConfig: ProjectAgentConfig;
  readonly threadId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly messageText: string;
  /** Optional multimodal `pi-durable` `UserInput` (`string | (TextContent | ImageContent)[]`); supersedes `messageText` when provided. */
  readonly messageContent?: UserInput;
  readonly messageId?: string;
  readonly changeSlug?: string | null;
  /** Flattened single workflow Git worktree (`projects/<project>/worktrees/<slug>/`). */
  readonly worktreePath?: string | null;
  readonly artifactsDirPath?: string;
  readonly coderOverride?: DevelopmentRoleConfig;
  readonly reviewerOverride?: DevelopmentRoleConfig;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly onToolStep?: (stepDescription: string) => void | Promise<void>;
  readonly onTextSnapshot?: (fullTextSoFar: string) => void;
  readonly onTurnEvent?: StreamingTurnEventHandler;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface OrchestratorTurnResult {
  readonly status: 'answered' | 'steered' | 'interrupted';
  readonly replyText: string;
  readonly conversationId?: string;
  readonly durableDir?: string;
  readonly wokeFromHibernation: boolean;
  readonly repliedSubagent?: boolean;
  readonly steeredSubagent?: boolean;
  readonly steeredActiveTurn?: boolean;
  readonly spawnedAsyncSubagentId?: string;
  readonly updatedSpecCommitSha?: string;
  readonly recordedDevelopmentOverrides?: RuntimeDevelopmentOverrides;
  readonly workflowState?: Readonly<DurableThreadWorkflowState>;
}

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly configResolver: OrchestratorConfigResolver;
  private readonly threadTurnMutex = new KeyedAsyncMutex();
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly subagentControllers = new Map<string, ThreadSubagentController>();
  private readonly threadTurnEventObservers = new Map<string, StreamingTurnEventHandler>();
  private readonly herdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly herdrStopUnsubscribers = new Map<string, () => void>();
  private readonly detachedThreads = new Map<string, string>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly pendingStartupUnfinishedRuns = new Set<string>();
  private readonly nowFn: () => number;
  private taskDevelopmentOverrideRecorder?: TaskDevelopmentOverrideRecorder;
  private asyncSubagentCompletionHandler?: AsyncSubagentCompletionHandler;
  private mailboxDeliveryHandler?: MailboxWakeHandler;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.configResolver = new OrchestratorConfigResolver({
      specovoHome: options.specovoHome,
      globalConfig: options.globalConfig,
      projectOverrideConfig: options.projectOverrideConfig,
      taskDevelopmentOverrides: options.taskDevelopmentOverrides,
      now: this.nowFn,
    });
    this.taskDevelopmentOverrideRecorder = options.onTaskDevelopmentOverride;
    this.asyncSubagentCompletionHandler = options.onAsyncSubagentCompleted;
    this.mailboxDeliveryHandler = options.onMailboxDelivery;
  }

  public promoteThreadToChange(
    projectId: string,
    threadId: string,
    changeSlug: string,
    worktreePath: string,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    this.detachedThreads.delete(key);
    const session = this.activeSessions.get(key);
    if (!session) {
      this.configResolver.clearThreadOverrides(key);
      return;
    }
    if (session.currentChangeSlug !== changeSlug) {
      this.configResolver.clearThreadOverrides(key);
      session.currentRuntimeOverrides = undefined;
    }
    const resolvedWorktree = path.resolve(worktreePath);
    session.currentChangeSlug = changeSlug;
    session.currentWorktreePath = resolvedWorktree;
    session.currentArtifactsDirPath = this.configResolver.store.paths.workflowArtifactsDir(
      projectId,
      changeSlug,
    );
    this.refreshSessionSystemPrompt(session);
    void session.conversation
      .configure({ cwd: resolvedWorktree }, BACKGROUND_CONTEXT)
      .catch(() => undefined);
  }

  public async detachWorkflowFromThread(
    projectId: string,
    threadId: string,
    expectedSlug?: string,
  ): Promise<void> {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (
      expectedSlug &&
      session?.currentChangeSlug &&
      session.currentChangeSlug !== expectedSlug
    ) {
      return;
    }

    this.configResolver.clearThreadOverrides(key);
    this.attachTaskHerdrController(projectId, threadId, undefined);
    await this.stopWorkflowSubagents(projectId, threadId);

    if (!session) {
      this.detachedThreads.set(key, expectedSlug ?? '*');
      return;
    }

    this.detachedThreads.delete(key);
    session.currentChangeSlug = undefined;
    session.currentWorktreePath = undefined;
    session.currentArtifactsDirPath = undefined;
    session.currentRuntimeOverrides = undefined;
    session.currentEffectiveConfig = undefined;
    this.refreshSessionSystemPrompt(session);

    try {
      await session.conversation.commit(async (tx) => {
        const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
        doc.changeSlug = null;
        doc.worktreePath = null;
        doc.codeWorktreePath = null;
        doc.specWorktreePath = null;
      }, BACKGROUND_CONTEXT);
    } catch {
      // Best-effort durable doc reset; acquireOrWakeSession/handleThreadMessage also enforce clean detachment.
    }

    try {
      await session.conversation.configure(
        { cwd: path.resolve(session.currentTargetRepoPath) },
        BACKGROUND_CONTEXT,
      );
    } catch {
      // Best-effort cwd re-anchor back to primary project repo.
    }
  }

  public setTaskDevelopmentOverrideRecorder(
    recorder: TaskDevelopmentOverrideRecorder | undefined,
  ): void {
    this.taskDevelopmentOverrideRecorder = recorder;
  }

  public setAsyncSubagentCompletionHandler(
    handler: AsyncSubagentCompletionHandler | undefined,
  ): void {
    this.asyncSubagentCompletionHandler = handler;
  }

  public setMailboxDeliveryHandler(handler: MailboxWakeHandler | undefined): void {
    this.mailboxDeliveryHandler = handler;
  }

  public setThreadTurnEventObserver(
    projectId: string,
    threadId: string,
    observer: StreamingTurnEventHandler | undefined,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    if (observer) {
      this.threadTurnEventObservers.set(key, observer);
    } else {
      this.threadTurnEventObservers.delete(key);
    }
  }

  private getEffectiveTurnEventObserver(
    projectId: string,
    threadId: string,
  ): StreamingTurnEventHandler | undefined {
    const key = this.sessionKey(projectId, threadId);
    const turnObserver = this.activeSessions.get(key)?.currentOnTurnEvent;
    const threadObserver = this.threadTurnEventObservers.get(key);
    if (turnObserver && threadObserver && turnObserver !== threadObserver) {
      return async (event) => {
        await turnObserver(event);
        await threadObserver(event);
      };
    }
    return turnObserver ?? threadObserver;
  }

  private getOrCreateSubagentController(
    projectId: string,
    threadId: string,
    durableDir?: string,
    preferredRootId?: string,
  ): ThreadSubagentController {
    const key = this.sessionKey(projectId, threadId);
    const existing = this.subagentControllers.get(key);
    if (existing) {
      return existing;
    }
    const resolvedDir =
      durableDir ?? resolveThreadDurableDirectory(this.options.specovoHome, projectId, threadId);
    const controller = new ThreadSubagentController({
      projectId,
      threadId,
      durableDir: resolvedDir,
      preferredRootId,
      now: this.nowFn,
    });
    this.subagentControllers.set(key, controller);
    return controller;
  }

  public getThreadRootId(projectId: string, threadId: string): string | undefined {
    const key = this.sessionKey(projectId, threadId);
    return (
      this.activeSessions.get(key)?.subagents.rootId ??
      this.subagentControllers.get(key)?.rootId
    );
  }

  public getThreadSubagentStatuses(projectId: string, threadId: string): SubagentRecord[] {
    const key = this.sessionKey(projectId, threadId);
    const controller =
      this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    return controller ? controller.status() : [];
  }

  public isOrchestratorTurnRunning(projectId: string, threadId: string): boolean {
    const session = this.activeSessions.get(this.sessionKey(projectId, threadId));
    return Boolean(session && session.activeForegroundTurns > 0);
  }

  public hasRunningSubagents(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const controller =
      this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    return Boolean(controller?.hasRunning());
  }

  public hasPendingMailboxDeliveries(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const controller =
      this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    return Boolean(controller?.hasPendingDeliveries());
  }

  public isThreadQuiescent(projectId: string, threadId: string): boolean {
    return (
      !this.isOrchestratorTurnRunning(projectId, threadId) &&
      !this.hasRunningSubagents(projectId, threadId) &&
      !this.hasPendingMailboxDeliveries(projectId, threadId)
    );
  }

  public async steerActiveTurn(
    projectId: string,
    threadId: string,
    content: UserInput,
    options?: {
      readonly senderId?: string;
      readonly senderName?: string;
      readonly messageId?: string;
    },
  ): Promise<boolean> {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (!session || session.activeForegroundTurns <= 0 || !session.acceptingSteers) {
      return false;
    }
    try {
      const steeredSub = await session.conversation.submit(
        {
          type: 'input',
          content,
          whenBusy: 'steer',
          whenIdle: 'reject',
          ...(options?.messageId ? { requestId: options.messageId } : {}),
          entry: {
            kind: 'specovo.feishu.message',
            data: {
              senderId: options?.senderId ?? 'user',
              senderName: options?.senderName ?? options?.senderId ?? 'user',
              threadId,
              steered: true,
            },
          },
        },
        BACKGROUND_CONTEXT,
      );
      session.pendingSteeredSubmissions.push(steeredSub);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolves the active `pi-ai` `Model` configured for this thread's `Orchestrator` role,
   * used to derive provider-specific `imageLimits(model)` before fitting inline Feishu images.
   */
  public resolveActiveOrchestratorModel(
    projectConfig: ProjectAgentConfig | string,
    threadId: string,
    changeSlug?: string,
  ): Model<Api> | undefined {
    const projectId =
      typeof projectConfig === 'string' ? projectConfig : projectConfig.name;
    const key = this.sessionKey(projectId, threadId);
    const liveSession = this.activeSessions.get(key);
    const effectiveSlug = changeSlug ?? liveSession?.currentChangeSlug;
    const effectiveCfg = this.resolveEffectiveConfigForThread(
      projectId,
      threadId,
      effectiveSlug,
      liveSession?.currentRuntimeOverrides,
    );
    const orchRole = effectiveCfg.workflow.orchestrator;
    const scopedModels = withRoleBaseUrlModels(
      this.getModels(),
      orchRole,
      () => this.configResolver.resolveEffectiveEnv(),
    );
    const direct = scopedModels.getModel(orchRole.provider, orchRole.model);
    if (direct) {
      return direct;
    }
    const baseModels = this.getModels();
    const fauxProvider = baseModels.getProviders().find((p) => p.id.startsWith('faux'));
    if (fauxProvider) {
      return baseModels.getModels(fauxProvider.id)?.[0];
    }
    return undefined;
  }

  /**
   * Checks `pi-durable`'s persisted request index (`submissionByRequest`) to determine whether
   * `requestId` (e.g. a Feishu `message_id`) was already admitted into this thread's conversation,
   * allowing callers to short-circuit duplicate replays BEFORE downloading attachments.
   */
  public async hasAdmittedThreadRequest(
    projectConfig: ProjectAgentConfig | string,
    threadId: string,
    requestId: string,
  ): Promise<boolean> {
    const cleanRequestId = requestId.trim();
    if (!cleanRequestId) {
      return false;
    }
    const projectId =
      typeof projectConfig === 'string' ? projectConfig : projectConfig.name;
    const key = this.sessionKey(projectId, threadId);

    const active = this.activeSessions.get(key);
    if (active) {
      const existing = await active.conversation.commit(
        (tx) => tx.submissionByRequest(active.conversation.id, cleanRequestId),
        BACKGROUND_CONTEXT,
      );
      return existing !== undefined;
    }

    const pendingOpen = this.sessionOpenLocks.get(key);
    if (pendingOpen) {
      const opened = await pendingOpen;
      const existing = await opened.conversation.commit(
        (tx) => tx.submissionByRequest(opened.conversation.id, cleanRequestId),
        BACKGROUND_CONTEXT,
      );
      return existing !== undefined;
    }

    const durableDir = resolveThreadDurableDirectory(
      this.options.specovoHome,
      projectId,
      threadId,
    );
    if (!fsSync.existsSync(path.join(durableDir, 'main.jsonl'))) {
      return false;
    }

    const storage = await openNodeJsonlStorage(durableDir, BACKGROUND_CONTEXT);
    try {
      const existing = await storage.submissionByRequest(
        ROOT_CONVERSATION_ID,
        cleanRequestId,
        BACKGROUND_CONTEXT,
      );
      return existing !== undefined;
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
    }
  }

  public async interruptThreadExecution(
    projectId: string,
    threadId: string,
  ): Promise<{
    readonly interruptedOrchestrator: boolean;
    readonly interruptedSubagentIds: string[];
  }> {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    let interruptedOrchestrator = false;

    if (session && session.activeForegroundTurns > 0) {
      interruptedOrchestrator = true;
      session.interruptedByStop = true;
      for (const ac of session.activeTurnAbortControllers) {
        if (!ac.signal.aborted) {
          ac.abort(new Error('Interrupted by user stop request'));
        }
      }
      try {
        await session.conversation.abort(BACKGROUND_CONTEXT, { background: true });
      } catch {
        // Ignore concurrent completion race.
      }
    }

    const controller = session?.subagents ?? this.subagentControllers.get(key);
    const interruptedSubagentIds = controller ? await controller.interruptAllRunning() : [];

    if (session) {
      this.maybeArmIdleHibernationTimer(session);
    }

    return {
      interruptedOrchestrator,
      interruptedSubagentIds,
    };
  }

  public async stopWorkflowSubagents(projectId: string, threadId: string): Promise<void> {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    let controller = session?.subagents ?? this.subagentControllers.get(key);
    if (!controller) {
      const durableDir = resolveThreadDurableDirectory(
        this.options.specovoHome,
        projectId,
        threadId,
      );
      const registryPath = path.join(durableDir, 'subagents', 'registry.json');
      if (fsSync.existsSync(registryPath)) {
        controller = this.getOrCreateSubagentController(projectId, threadId, durableDir);
      }
    }
    if (controller) {
      await controller.stopAll();
    }

    if (session) {
      this.maybeArmIdleHibernationTimer(session);
    }
  }

  public attachTaskHerdrController(
    projectId: string,
    threadId: string,
    controller: TaskHerdrSessionController | undefined,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    const prevUnsub = this.herdrStopUnsubscribers.get(key);
    if (prevUnsub) {
      prevUnsub();
      this.herdrStopUnsubscribers.delete(key);
    }
    if (controller) {
      this.herdrControllers.set(key, controller);
      if (controller.isDaemonRunning()) {
        const activeSession = this.activeSessions.get(key);
        if (activeSession) {
          this.cancelIdleHibernationTimer(activeSession);
        }
      }
      const unsub = controller.onDaemonStopped(() => {
        const activeSession = this.activeSessions.get(key);
        if (activeSession) {
          this.maybeArmIdleHibernationTimer(activeSession);
        }
      });
      this.herdrStopUnsubscribers.set(key, unsub);
    } else {
      this.herdrControllers.delete(key);
      const activeSession = this.activeSessions.get(key);
      if (activeSession) {
        this.maybeArmIdleHibernationTimer(activeSession);
      }
    }
  }

  public getTaskHerdrController(
    projectId: string,
    threadId: string,
  ): TaskHerdrSessionController | undefined {
    return this.herdrControllers.get(this.sessionKey(projectId, threadId));
  }

  private sessionKey(projectId: string, threadId: string): string {
    return `${projectId}::${threadId}`;
  }

  private getModels(): Models {
    return typeof this.options.models === 'function'
      ? this.options.models()
      : this.options.models;
  }

  public resolveEffectiveConfigForThread(
    projectId: string,
    threadId: string,
    changeSlug?: string,
    extraOverrides?: RuntimeDevelopmentOverrides,
  ): ResolvedEffectiveConfig {
    return this.configResolver.resolveForThread(
      this.sessionKey(projectId, threadId),
      projectId,
      changeSlug,
      extraOverrides,
    );
  }

  public isThreadActiveInMemory(projectId: string, threadId: string): boolean {
    return this.activeSessions.has(this.sessionKey(projectId, threadId));
  }

  public isThreadHibernated(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    return !this.activeSessions.has(key) && this.hibernatedThreads.has(key);
  }

  public isThreadBusy(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (session && session.activeForegroundTurns > 0) {
      return true;
    }
    if (this.hasRunningSubagents(projectId, threadId)) {
      return true;
    }
    if (this.hasPendingMailboxDeliveries(projectId, threadId)) {
      return true;
    }
    const controller =
      this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    if (controller?.hasActiveWakeCallbacks()) {
      return true;
    }
    const herdr = this.herdrControllers.get(key);
    if (herdr && herdr.isDaemonRunning()) {
      return true;
    }
    return false;
  }

  private resolveIdleTimeoutMs(session: ActiveOrchestratorSession): number {
    if (this.options.idleHibernationMs !== undefined) {
      return Number.isFinite(this.options.idleHibernationMs) && this.options.idleHibernationMs > 0
        ? Math.floor(this.options.idleHibernationMs)
        : 0;
    }
    const effective =
      session.currentEffectiveConfig ??
      this.resolveEffectiveConfigForThread(
        session.projectId,
        session.threadId,
        session.currentChangeSlug,
      );
    const minutes = effective.workflow.idleTimeoutMinutes;
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return 0;
    }
    return Math.floor(minutes * 60_000);
  }

  private cancelIdleHibernationTimer(session: ActiveOrchestratorSession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private maybeArmIdleHibernationTimer(session: ActiveOrchestratorSession): void {
    this.cancelIdleHibernationTimer(session);
    if (!this.activeSessions.has(session.key)) {
      return;
    }
    if (this.isThreadBusy(session.projectId, session.threadId)) {
      return;
    }
    const idleMs = this.resolveIdleTimeoutMs(session);
    if (idleMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.isThreadBusy(session.projectId, session.threadId)) {
        return;
      }
      void this.hibernateThread(session.projectId, session.threadId);
    }, idleMs);
    timer.unref?.();
    session.idleTimer = timer;
  }

  public async hibernateThread(projectId: string, threadId: string): Promise<boolean> {
    const key = this.sessionKey(projectId, threadId);
    return this.threadTurnMutex.runExclusive(key, async () => {
      const existing = this.activeSessions.get(key);
      if (!existing) {
        return false;
      }
      if (
        existing.inFlightAcquisitions > 0 ||
        existing.activeForegroundTurns > 0 ||
        this.isThreadBusy(projectId, threadId)
      ) {
        this.maybeArmIdleHibernationTimer(existing);
        return false;
      }
      this.cancelIdleHibernationTimer(existing);
      this.activeSessions.delete(key);
      if (!existing.subagents.hasRunning() && !existing.subagents.hasPendingDeliveries()) {
        this.subagentControllers.delete(key);
      }
      this.hibernatedThreads.add(key);
      await existing.harness.close(BACKGROUND_CONTEXT);
      return true;
    });
  }

  public async closeAll(): Promise<void> {
    for (const unsub of this.herdrStopUnsubscribers.values()) {
      unsub();
    }
    this.herdrStopUnsubscribers.clear();

    const controllers = [...this.subagentControllers.values()];
    await Promise.allSettled(controllers.map((c) => c.interruptAllRunning('daemon_shutdown')));
    this.subagentControllers.clear();
    this.threadTurnEventObservers.clear();
    this.pendingStartupUnfinishedRuns.clear();

    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      this.cancelIdleHibernationTimer(s);
    }
    await Promise.allSettled(sessions.map((s) => s.harness.close(BACKGROUND_CONTEXT)));
  }

  private resolveLiveWorktreePath(
    projectId: string,
    explicitWorktree?: string,
    changeSlug?: string,
    docWorktree?: string | null,
  ): string | undefined {
    if (explicitWorktree && explicitWorktree.trim().length > 0) {
      return path.resolve(explicitWorktree);
    }
    const paths = this.configResolver.store.paths;
    if (changeSlug) {
      try {
        const canonicalWorktree = paths.worktreeDir(projectId, changeSlug);
        if (fsSync.existsSync(canonicalWorktree)) {
          return canonicalWorktree;
        }
      } catch {
        // Ignore non-standard test slug identifiers.
      }
    }
    if (docWorktree && docWorktree.trim().length > 0) {
      const resolvedDocWt = path.resolve(docWorktree);
      if (isPathEqualOrInside(resolvedDocWt, paths.homeDir) && fsSync.existsSync(resolvedDocWt)) {
        return resolvedDocWt;
      }
    }
    return undefined;
  }

  public async recoverThreadSession(input: {
    readonly projectConfig: ProjectAgentConfig;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly worktreePath?: string;
  }): Promise<{
    readonly conversationId: string;
    readonly durableDir: string;
    readonly wokeFromHibernation: boolean;
    readonly resolvedCwd: string;
    readonly hadUnfinishedRun: boolean;
    readonly interruptedSubagents: readonly InterruptedSubagentSummary[];
    readonly pendingMailboxCount: number;
    readonly workflowState?: Readonly<DurableThreadWorkflowState>;
  }> {
    const key = this.sessionKey(input.projectConfig.name, input.threadId);
    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      input.projectConfig,
      input.threadId,
      input.worktreePath,
      input.changeSlug,
    );
    const workflowState = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );
    const resolvedCwd = session.currentWorktreePath ?? path.resolve(input.projectConfig.repoPath);
    const hadUnfinishedRun = this.pendingStartupUnfinishedRuns.has(key);
    const interruptedSubagents = session.subagents.getStartupInterruptedSubagents();
    const pendingMailboxCount = session.subagents.pendingDeliveriesCount();
    this.maybeArmIdleHibernationTimer(session);
    return {
      conversationId: String(session.conversation.id),
      durableDir: session.durableDir,
      wokeFromHibernation,
      resolvedCwd,
      hadUnfinishedRun,
      interruptedSubagents,
      pendingMailboxCount,
      ...(workflowState ? { workflowState } : {}),
    };
  }

  public async consumeThreadStartupRecoveryState(input: {
    readonly projectConfig: ProjectAgentConfig;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly worktreePath?: string;
  }): Promise<{
    readonly conversationId: string;
    readonly durableDir: string;
    readonly resolvedCwd: string;
    readonly hadUnfinishedRun: boolean;
    readonly interruptedSubagents: readonly InterruptedSubagentSummary[];
    readonly pendingMailboxCount: number;
    readonly workflowState?: Readonly<DurableThreadWorkflowState>;
  }> {
    const key = this.sessionKey(input.projectConfig.name, input.threadId);
    const { session } = await this.acquireOrWakeSession(
      input.projectConfig,
      input.threadId,
      input.worktreePath,
      input.changeSlug,
    );
    const workflowState = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );
    const resolvedCwd = session.currentWorktreePath ?? path.resolve(input.projectConfig.repoPath);
    const hadUnfinishedRun = this.pendingStartupUnfinishedRuns.delete(key);
    const interruptedSubagents = session.subagents.consumeStartupInterruptedSubagents();
    const pendingMailboxCount = session.subagents.pendingDeliveriesCount();
    this.maybeArmIdleHibernationTimer(session);
    return {
      conversationId: String(session.conversation.id),
      durableDir: session.durableDir,
      resolvedCwd,
      hadUnfinishedRun,
      interruptedSubagents,
      pendingMailboxCount,
      ...(workflowState ? { workflowState } : {}),
    };
  }

  private async acquireOrWakeSession(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    explicitWorktreePath?: string | null,
    changeSlug?: string | null,
  ): Promise<{ session: ActiveOrchestratorSession; wokeFromHibernation: boolean }> {
    const key = this.sessionKey(projectConfig.name, threadId);
    const paths = this.configResolver.store.paths;
    const explicitDetach = changeSlug === null;
    const normalizedSlug =
      typeof changeSlug === 'string' && changeSlug.trim() ? changeSlug : undefined;
    const normalizedWorktree =
      typeof explicitWorktreePath === 'string' && explicitWorktreePath.trim()
        ? explicitWorktreePath
        : undefined;
    const detachedExpected = this.detachedThreads.get(key);
    const matchesDetached = (candidateSlug?: string): boolean =>
      detachedExpected !== undefined &&
      (detachedExpected === '*' || !candidateSlug || candidateSlug === detachedExpected);

    const inMemory = this.activeSessions.get(key);
    if (inMemory) {
      const shouldDetachInMemory =
        explicitDetach ||
        (!normalizedSlug &&
          !normalizedWorktree &&
          (matchesDetached(inMemory.currentChangeSlug) ||
            (Boolean(inMemory.currentChangeSlug) &&
              this.configResolver.isWorkflowTerminalOnDisk(
                projectConfig.name,
                inMemory.currentChangeSlug,
              )) ||
            (Boolean(inMemory.currentChangeSlug) &&
              !this.resolveLiveWorktreePath(
                projectConfig.name,
                undefined,
                inMemory.currentChangeSlug,
                inMemory.currentWorktreePath,
              ))));

      if (shouldDetachInMemory) {
        this.detachedThreads.delete(key);
        this.configResolver.clearThreadOverrides(key);
        inMemory.currentChangeSlug = undefined;
        inMemory.currentWorktreePath = undefined;
        inMemory.currentArtifactsDirPath = undefined;
        inMemory.currentRuntimeOverrides = undefined;
      } else if (normalizedSlug) {
        this.detachedThreads.delete(key);
        if (inMemory.currentChangeSlug && inMemory.currentChangeSlug !== normalizedSlug) {
          this.configResolver.clearThreadOverrides(key);
          inMemory.currentRuntimeOverrides = undefined;
        }
        const slugChanged = inMemory.currentChangeSlug !== normalizedSlug;
        inMemory.currentChangeSlug = normalizedSlug;
        inMemory.currentWorktreePath = this.resolveLiveWorktreePath(
          projectConfig.name,
          normalizedWorktree,
          inMemory.currentChangeSlug,
          slugChanged ? undefined : inMemory.currentWorktreePath,
        );
        inMemory.currentArtifactsDirPath = path.join(
          paths.artifactsRootDir(projectConfig.name),
          inMemory.currentChangeSlug,
        );
      } else {
        const liveWorktree = this.resolveLiveWorktreePath(
          projectConfig.name,
          normalizedWorktree,
          inMemory.currentChangeSlug,
          inMemory.currentWorktreePath,
        );
        if (liveWorktree) {
          inMemory.currentWorktreePath = liveWorktree;
        }
        if (inMemory.currentChangeSlug && !inMemory.currentArtifactsDirPath) {
          inMemory.currentArtifactsDirPath = path.join(
            paths.artifactsRootDir(projectConfig.name),
            inMemory.currentChangeSlug,
          );
        }
      }
      inMemory.currentTargetRepoPath = path.resolve(projectConfig.repoPath);
      inMemory.currentProjectConfig = projectConfig;
      inMemory.lastActiveAt = this.nowFn();
      this.cancelIdleHibernationTimer(inMemory);
      inMemory.inFlightAcquisitions += 1;
      try {
        const currentResolvedCwd = inMemory.currentWorktreePath ?? inMemory.currentTargetRepoPath;
        await inMemory.conversation.configure({ cwd: currentResolvedCwd }, BACKGROUND_CONTEXT);
      } finally {
        inMemory.inFlightAcquisitions = Math.max(0, inMemory.inFlightAcquisitions - 1);
      }
      return { session: inMemory, wokeFromHibernation: false };
    }

    const pendingLock = this.sessionOpenLocks.get(key);
    if (pendingLock) {
      const opened = await pendingLock;
      return { session: opened, wokeFromHibernation: true };
    }

    const durableDir = resolveThreadDurableDirectory(
      this.options.specovoHome,
      projectConfig.name,
      threadId,
    );

    let existedOnDisk = this.hibernatedThreads.has(key);
    if (!existedOnDisk) {
      try {
        const stat = await fs.stat(path.join(durableDir, 'main.jsonl'));
        existedOnDisk = stat.isFile();
      } catch {
        existedOnDisk = false;
      }
    }

    const openPromise = (async (): Promise<ActiveOrchestratorSession> => {
      await fs.mkdir(durableDir, { recursive: true });
      const resolvedHome = paths.homeDir;
      const projectMemoryPath = paths.projectMemoryPath(projectConfig.name);
      try {
        await fs.access(projectMemoryPath);
      } catch {
        await fs.mkdir(path.dirname(projectMemoryPath), { recursive: true });
        await fs.writeFile(
          projectMemoryPath,
          '# Project Memory\n\nShared project-wide collaboration habits, branch preferences, and conventions across all threads.\n',
          { encoding: 'utf8', mode: 0o600 },
        );
      }
      const stagedDirs = ensurePlatformSkillsStaged(resolvedHome);
      const { workflowSkillsDir } = stagedDirs;

      const sessionBox: { ref?: ActiveOrchestratorSession } = {};

      const buildDisplayPathRoots = (): DisplayPathRoots => {
        const active = sessionBox.ref;
        const projName = active?.currentProjectConfig.name ?? projectConfig.name;
        return {
          specovoHome: resolvedHome,
          skillsDir: paths.skillsDir,
          projectDir: paths.projectDir(projName),
          repoPath: active?.currentTargetRepoPath ?? path.resolve(projectConfig.repoPath),
          ...(active?.currentWorktreePath ? { worktreePath: active.currentWorktreePath } : {}),
        };
      };

      const imageProcessor =
        this.options.imageProcessor ?? (await getSharedNodeImageProcessor());

      const orchestratorTools = createOrchestratorTools({
        specovoHome: resolvedHome,
        threadId,
        fallbackProjectConfig: projectConfig,
        stagedSkillDirs: stagedDirs,
        bashExecutor: this.options.bashExecutor,
        imageProcessor,
        getSession: () => sessionBox.ref,
        getLiveSession: () => this.activeSessions.get(key),
        getModels: () => this.getModels(),
        resolveEffectiveEnv: () => this.configResolver.resolveEffectiveEnv(),
        resolveEffectiveConfig: (projId, slug, extraOverrides) =>
          this.resolveEffectiveConfigForThread(projId, threadId, slug, extraOverrides),
        getTaskHerdrController: (projId, tid) => this.getTaskHerdrController(projId, tid),
        getTurnEventObserver: (projId, tid) => this.getEffectiveTurnEventObserver(projId, tid),
        getMailboxDeliveryHandler: () => this.mailboxDeliveryHandler,
        getAsyncSubagentCompletionHandler: () => this.asyncSubagentCompletionHandler,
        onSubagentActivityChanged: (liveSession) => {
          const activeSession = this.activeSessions.get(liveSession.key);
          if (!activeSession) {
            return;
          }
          if (this.isThreadBusy(activeSession.projectId, activeSession.threadId)) {
            this.cancelIdleHibernationTimer(activeSession);
          } else {
            this.maybeArmIdleHibernationTimer(activeSession);
          }
        },
        cancelIdleHibernation: (liveSession) => {
          const activeSession = this.activeSessions.get(liveSession.key);
          if (activeSession) {
            this.cancelIdleHibernationTimer(activeSession);
          }
        },
        now: this.nowFn,
      });

      const OrchestratorExtension = defineExtension({
        name: 'specovo-orchestrator',
        sections: [
          section(
            'specovo_orchestrator_contract',
            () => sessionBox.ref?.currentSystemPrompt ?? '',
            { tag: true },
          ),
        ],
        tools: orchestratorTools,
        hooks: [
          createToolStreamingHook({
            getObserver: () => {
              const active = sessionBox.ref;
              return this.getEffectiveTurnEventObserver(
                active?.currentProjectConfig.name ?? projectConfig.name,
                threadId,
              );
            },
            getPathRoots: buildDisplayPathRoots,
            getOnToolStep: () => sessionBox.ref?.currentOnToolStep,
          }),
        ],
      });

      const resolveActiveEffectiveConfig = (): ResolvedEffectiveConfig => {
        if (sessionBox.ref?.currentEffectiveConfig) {
          return sessionBox.ref.currentEffectiveConfig;
        }
        const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
        const activeSlug = sessionBox.ref?.currentChangeSlug ?? normalizedSlug;
        return this.resolveEffectiveConfigForThread(activeProjId, threadId, activeSlug);
      };

      const resolveLiveThreadEffectiveConfig = (): ResolvedEffectiveConfig => {
        const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
        const activeSlug = sessionBox.ref?.currentChangeSlug ?? normalizedSlug;
        return this.resolveEffectiveConfigForThread(
          activeProjId,
          threadId,
          activeSlug,
          sessionBox.ref?.currentRuntimeOverrides,
        );
      };

      const initialEffective = this.resolveEffectiveConfigForThread(
        projectConfig.name,
        threadId,
        normalizedSlug,
      );

      const webAccessExtension = createWebAccessExtension({
        specovoHome: resolvedHome,
        store: this.configResolver.store,
        projectId: projectConfig.name,
        resolveWebConfig: () => resolveLiveThreadEffectiveConfig().workflow.web,
        getModels: () => {
          const eff = resolveLiveThreadEffectiveConfig();
          return withRoleBaseUrlModels(
            this.getModels(),
            eff.workflow.orchestrator,
            () => this.configResolver.resolveEffectiveEnv(),
          );
        },
        getActiveRoleConfig: () => resolveLiveThreadEffectiveConfig().workflow.orchestrator,
        resolveEffectiveEnv: () => this.configResolver.resolveEffectiveEnv(),
      });
      const webAccessTools = webAccessExtension.tools ?? [];

      const registry = createRegistry();
      registry.install(OrchestratorExtension);
      registry.install(createFitImagesExtension(imageProcessor));
      registry.install(webAccessExtension);
      registry.install(
        createPiSkillsExtension({
          getSkillDirs: () => [workflowSkillsDir],
          filterSkill: (skill) => ORCHESTRATOR_ALLOWED_SKILL_SET.has(skill.name),
        }),
      );

      const storage = await openNodeJsonlStorage(durableDir, BACKGROUND_CONTEXT);
      const harness = await Harness.open(
        storage,
        {
          models: () => {
            const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
            const eff = resolveActiveEffectiveConfig();
            const scoped = withRoleBaseUrlModels(
              this.getModels(),
              eff.workflow.orchestrator,
              () => this.configResolver.resolveEffectiveEnv(),
            );
            return withStreamingTurnObserver(
              scoped,
              () => this.getEffectiveTurnEventObserver(activeProjId, threadId),
              () => sessionBox.ref?.currentOnTextSnapshot,
            );
          },
          registry,
          settings: () => {
            const eff = resolveActiveEffectiveConfig();
            return resolveWorkflowRoleRuntimeOptions(eff.workflow.orchestrator).harnessSettings;
          },
          env: ({ cwd }) =>
            new SandboxedDurableExecutionEnv(() => {
              const active = sessionBox.ref;
              const activeProjName = active?.currentProjectConfig.name ?? projectConfig.name;
              const activeRepoPath =
                active?.currentTargetRepoPath ?? path.resolve(projectConfig.repoPath);
              const activeWorktree = active?.currentWorktreePath;
              const effectiveCwd = activeWorktree ?? activeRepoPath ?? cwd;
              const roots = buildProjectSandboxRoots({
                specovoHome: resolvedHome,
                projectId: activeProjName,
                repoPath: activeRepoPath,
                worktreePath: activeWorktree,
                artifactsDirPath: active?.currentArtifactsDirPath,
                skillDirs: [workflowSkillsDir],
                cwd: effectiveCwd,
              });

              return {
                envId: `orchestrator:${activeProjName}:${threadId}`,
                cwd: effectiveCwd,
                projectId: activeProjName,
                callerRole: 'orchestrator',
                changeSlug: active?.currentChangeSlug,
                specovoHome: resolvedHome,
                scratchDirPath: paths.projectScratchTmpDir(activeProjName),
                maskedRoots: roots.maskedRoots,
                readableRoots: roots.readableRoots,
                writableRoots: roots.writableRoots,
                readOnlyPaths: roots.readOnlyPaths,
                readOnlyMode: false,
                worktreePath: activeWorktree,
                bashExecutor: this.options.bashExecutor,
              };
            }),
        },
        BACKGROUND_CONTEXT,
      );

      const initialOrch = initialEffective.workflow.orchestrator;
      const runtimeOpts = resolveWorkflowRoleRuntimeOptions(initialOrch);
      const initialFallbackCwd = normalizedWorktree
        ? path.resolve(normalizedWorktree)
        : path.resolve(projectConfig.repoPath);

      const conversation = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: initialOrch.provider, modelId: initialOrch.model },
          ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
          ...(runtimeOpts.compaction ? { compaction: runtimeOpts.compaction } : {}),
          modelTools: initialEffective.workflow.web.enabled
            ? null
            : { remove: webAccessTools },
          cwd: initialFallbackCwd,
        },
      });
      if (existedOnDisk && !this.hibernatedThreads.has(key)) {
        const hadUnfinishedPiRun = await abortHalfOpenDurableRunIfPresent(
          harness,
          conversation,
          BACKGROUND_CONTEXT,
        );
        if (hadUnfinishedPiRun) {
          this.pendingStartupUnfinishedRuns.add(key);
        }
      }
      harness.resume();

      const existingDoc = await harness.snapshot(
        ThreadWorkflowDoc,
        conversation.id,
        BACKGROUND_CONTEXT,
      );

      const docSlug = existingDoc?.changeSlug ?? undefined;
      const docWorktree =
        existingDoc?.worktreePath ??
        existingDoc?.codeWorktreePath ??
        existingDoc?.specWorktreePath ??
        undefined;

      let resolvedSlug: string | undefined;
      let liveWorktree: string | undefined;
      if (explicitDetach) {
        this.detachedThreads.delete(key);
        this.configResolver.clearThreadOverrides(key);
        resolvedSlug = undefined;
        liveWorktree = undefined;
      } else if (normalizedSlug) {
        this.detachedThreads.delete(key);
        if (docSlug && docSlug !== normalizedSlug) {
          this.configResolver.clearThreadOverrides(key);
        }
        resolvedSlug = normalizedSlug;
        liveWorktree = this.resolveLiveWorktreePath(
          projectConfig.name,
          normalizedWorktree,
          resolvedSlug,
          docSlug === normalizedSlug ? docWorktree : undefined,
        );
      } else {
        const candidateLiveWorktree = this.resolveLiveWorktreePath(
          projectConfig.name,
          normalizedWorktree,
          docSlug,
          docWorktree,
        );
        const shouldDetachOnWake =
          matchesDetached(docSlug) ||
          (Boolean(docSlug) &&
            this.configResolver.isWorkflowTerminalOnDisk(projectConfig.name, docSlug)) ||
          (Boolean(docSlug) && !normalizedWorktree && !candidateLiveWorktree);
        if (shouldDetachOnWake) {
          this.detachedThreads.delete(key);
          this.configResolver.clearThreadOverrides(key);
          resolvedSlug = undefined;
          liveWorktree = undefined;
        } else {
          resolvedSlug = docSlug;
          liveWorktree = candidateLiveWorktree;
        }
      }
      const currentResolvedCwd = liveWorktree ?? path.resolve(projectConfig.repoPath);

      await conversation.configure(
        {
          model: { provider: initialOrch.provider, modelId: initialOrch.model },
          thinkingLevel: runtimeOpts.thinkingLevel ?? null,
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
          compaction: runtimeOpts.compaction ?? null,
          instructions: null,
          modelTools: initialEffective.workflow.web.enabled
            ? null
            : { remove: webAccessTools },
          cwd: currentResolvedCwd,
        },
        BACKGROUND_CONTEXT,
      );

      const subagents = this.getOrCreateSubagentController(
        projectConfig.name,
        threadId,
        durableDir,
        existingDoc?.rootId,
      );

      if (existingDoc?.rootId !== subagents.rootId) {
        await conversation.commit(async (tx) => {
          const doc = await tx.doc(ThreadWorkflowDoc, conversation.id);
          doc.rootId = subagents.rootId;
        }, BACKGROUND_CONTEXT);
      }

      const sessionObj: ActiveOrchestratorSession = {
        key,
        projectId: projectConfig.name,
        threadId,
        durableDir,
        harness,
        webAccessTools,
        conversation,
        subagents,
        activeTurnAbortControllers: new Set<AbortController>(),
        inFlightAcquisitions: 0,
        pendingSteeredSubmissions: [],
        acceptingSteers: false,
        interruptedByStop: false,
        currentSystemPrompt: '',
        currentWorktreePath: liveWorktree,
        currentArtifactsDirPath: resolvedSlug
          ? path.join(paths.artifactsRootDir(projectConfig.name), resolvedSlug)
          : undefined,
        currentChangeSlug: resolvedSlug,
        currentTargetRepoPath: path.resolve(projectConfig.repoPath),
        currentProjectConfig: projectConfig,
        turnRepliedSubagent: false,
        turnSteeredSubagent: false,
        activeForegroundTurns: 0,
        lastActiveAt: this.nowFn(),
      };

      sessionBox.ref = sessionObj;
      this.hibernatedThreads.delete(key);
      this.activeSessions.set(key, sessionObj);
      return sessionObj;
    })();

    this.sessionOpenLocks.set(key, openPromise);
    try {
      const opened = await openPromise;
      return { session: opened, wokeFromHibernation: existedOnDisk };
    } finally {
      this.sessionOpenLocks.delete(key);
    }
  }

  public async handleThreadMessage(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const incomingContent: UserInput = input.messageContent ?? messageText;
    const key = this.sessionKey(projectConfig.name, threadId);

    if (input.herdrController) {
      this.attachTaskHerdrController(projectConfig.name, threadId, input.herdrController);
    }

    // Mid-run user `steer`: if an Orchestrator turn is actively running and still accepting steers,
    // steer it directly without waiting on the per-thread post-steer turn lock.
    if (this.isOrchestratorTurnRunning(projectConfig.name, threadId)) {
      const steered = await this.steerActiveTurn(
        projectConfig.name,
        threadId,
        incomingContent,
        {
          senderId,
          senderName: input.senderName,
          messageId: input.messageId,
        },
      );
      if (steered) {
        const activeSession = this.activeSessions.get(key);
        return {
          status: 'steered',
          replyText: '',
          ...(activeSession
            ? {
                conversationId: String(activeSession.conversation.id),
                durableDir: activeSession.durableDir,
              }
            : {}),
          wokeFromHibernation: false,
          steeredActiveTurn: true,
        };
      }
    }

    // Serialize foreground turns per thread so a concurrent caller arriving after
    // `acceptingSteers` flips to `false` waits cleanly until `AssistantEntry` commit,
    // Git HEAD inspection, and `session.current*` cleanup finish.
    return this.threadTurnMutex.runExclusive(key, () => this.executeForegroundTurn(input));
  }

  private async executeForegroundTurn(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const key = this.sessionKey(projectConfig.name, threadId);
    const paths = this.configResolver.store.paths;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      input.worktreePath,
      input.changeSlug,
    );

    const turnAbortController = new AbortController();
    session.activeTurnAbortControllers.add(turnAbortController);
    session.interruptedByStop = false;
    const onExternalSignalAbort = (): void => {
      if (!turnAbortController.signal.aborted) {
        turnAbortController.abort(input.signal?.reason);
      }
      void session.conversation.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => undefined);
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalSignalAbort();
      } else {
        input.signal.addEventListener('abort', onExternalSignalAbort, { once: true });
      }
    }

    session.activeForegroundTurns += 1;
    this.cancelIdleHibernationTimer(session);

    session.currentOnToolStep = input.onToolStep;
    session.currentOnTextSnapshot = input.onTextSnapshot;
    session.currentOnTurnEvent =
      input.onTurnEvent ?? extractTurnEventObserver(input.onToolStep);
    session.turnRepliedSubagent = false;
    session.turnSteeredSubagent = false;
    session.turnSpawnedAsyncSubagentId = undefined;
    session.turnUpdatedSpecCommitSha = undefined;
    session.currentExtraBashEnv = input.extraBashEnv;
    session.currentRuntimeOverrides =
      input.coderOverride || input.reviewerOverride
        ? {
            ...(input.coderOverride ? { coder: input.coderOverride } : {}),
            ...(input.reviewerOverride ? { reviewer: input.reviewerOverride } : {}),
          }
        : undefined;
    if (input.artifactsDirPath) {
      session.currentArtifactsDirPath = path.resolve(input.artifactsDirPath);
    }

    try {
      if (
        hasNonEmptyDevelopmentRoleOverride(input.coderOverride) ||
        hasNonEmptyDevelopmentRoleOverride(input.reviewerOverride)
      ) {
        await this.configResolver.persistThreadDevelopmentOverrides({
          sessionKey: key,
          projectId: projectConfig.name,
          threadId,
          ...(session.currentChangeSlug ? { changeSlug: session.currentChangeSlug } : {}),
          ...(input.coderOverride ? { coder: input.coderOverride } : {}),
          ...(input.reviewerOverride ? { reviewer: input.reviewerOverride } : {}),
          recorder: this.taskDevelopmentOverrideRecorder,
        });
      }

      const committedWorkflow = await session.conversation.commit(async (tx) => {
        const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
        doc.projectId = projectConfig.name;
        doc.threadId = threadId;
        doc.rootId = session.subagents.rootId;
        if (!doc.requesterId) {
          doc.requesterId = senderId;
        }
        if (session.currentChangeSlug) {
          doc.changeSlug = session.currentChangeSlug;
          doc.worktreePath = session.currentWorktreePath ?? null;
        } else {
          doc.changeSlug = null;
          doc.worktreePath = null;
          doc.codeWorktreePath = null;
          doc.specWorktreePath = null;
        }
        doc.turnCount += 1;
        return cloneWorkflowDocState(doc);
      }, BACKGROUND_CONTEXT);

      const activeChangeSlug =
        session.currentChangeSlug ?? committedWorkflow.changeSlug ?? undefined;
      const effectiveConfig = this.resolveEffectiveConfigForThread(
        projectConfig.name,
        threadId,
        activeChangeSlug,
        session.currentRuntimeOverrides,
      );
      session.currentEffectiveConfig = effectiveConfig;

      const projectMemoryPath = paths.projectMemoryPath(projectConfig.name);
      let projectMemoryContent = '';
      try {
        const rawMemory = await fs.readFile(projectMemoryPath, 'utf8');
        projectMemoryContent =
          rawMemory.length > 8192 ? `${rawMemory.slice(0, 8192)}\n...(truncated)` : rawMemory;
      } catch {
        projectMemoryContent = '';
      }
      const currentRepoBranch = (await isGitRepository(projectConfig.repoPath))
        ? ((await getSymbolicHeadBranch(projectConfig.repoPath)) ?? undefined)
        : undefined;

      session.currentRepoBranch = currentRepoBranch;
      session.currentProjectMemoryContent = projectMemoryContent;
      this.refreshSessionSystemPrompt(session, effectiveConfig, activeChangeSlug);

      const preTurnHead =
        session.currentWorktreePath && (await isGitRepository(session.currentWorktreePath))
          ? ((await getRefSha(session.currentWorktreePath, 'HEAD')) ?? undefined)
          : undefined;

      const orchRole = effectiveConfig.workflow.orchestrator;
      const turnRuntimeOpts = resolveWorkflowRoleRuntimeOptions(orchRole);
      const currentResolvedCwd =
        session.currentWorktreePath ?? path.resolve(projectConfig.repoPath);
      await session.conversation.configure(
        {
          model: { provider: orchRole.provider, modelId: orchRole.model },
          thinkingLevel: turnRuntimeOpts.thinkingLevel ?? null,
          ...(turnRuntimeOpts.maxTurns !== undefined ? { maxTurns: turnRuntimeOpts.maxTurns } : {}),
          compaction: turnRuntimeOpts.compaction ?? null,
          instructions: null,
          cwd: currentResolvedCwd,
          ...(session.webAccessTools
            ? {
                modelTools: effectiveConfig.workflow.web.enabled
                  ? null
                  : { remove: session.webAccessTools },
              }
            : {}),
        },
        BACKGROUND_CONTEXT,
      );

      // Drain any unclaimed mailbox deliveries targeting this Orchestrator's rootId.
      const queuedDeliveries = session.subagents.drainPendingForOrchestrator();
      const incomingContent: UserInput = input.messageContent ?? messageText;
      const effectiveContent: UserInput =
        queuedDeliveries.length > 0
          ? prependTextToUserInput(
              queuedDeliveries.map((d) => d.content).join('\n\n'),
              incomingContent,
            )
          : incomingContent;

      const baseCtx = input.context ?? BACKGROUND_CONTEXT;
      const submitCtx = withAbortSignal(turnAbortController.signal, baseCtx);

      const outcome = await submitAndCommitTurnWithSteerDrain({
        conversation: session.conversation,
        content: effectiveContent,
        ...(input.messageId ? { requestId: input.messageId } : {}),
        entry: {
          kind: 'specovo.feishu.message',
          data: {
            senderId,
            senderName: input.senderName ?? senderId,
            threadId,
          },
        },
        submitContext: submitCtx,
        waitContext: baseCtx,
        commitContext: BACKGROUND_CONTEXT,
        pendingSteeredSubmissions: session.pendingSteeredSubmissions,
        setAcceptingSteers: (accepting) => {
          session.acceptingSteers = accepting;
        },
        isInterrupted: () => session.interruptedByStop || turnAbortController.signal.aborted,
        label: 'Orchestrator turn',
      });

      if (outcome.status === 'interrupted') {
        const latestWorkflow = await session.harness.snapshot(
          ThreadWorkflowDoc,
          session.conversation.id,
          BACKGROUND_CONTEXT,
        );
        return {
          status: 'interrupted',
          replyText: '',
          conversationId: String(session.conversation.id),
          durableDir: session.durableDir,
          wokeFromHibernation,
          workflowState: latestWorkflow,
        };
      }

      const recordedDevelopmentOverrides = this.configResolver.getThreadOverrides(key);

      if (
        session.currentWorktreePath &&
        session.currentChangeSlug &&
        (await isGitRepository(session.currentWorktreePath))
      ) {
        const postTurnHead = (await getRefSha(session.currentWorktreePath, 'HEAD')) ?? undefined;
        if (postTurnHead && postTurnHead !== preTurnHead) {
          session.turnUpdatedSpecCommitSha = postTurnHead;
        }
      }

      // If `specovo-bot start <slug>` promoted this thread mid-turn, persist the new attachment into ThreadWorkflowDoc.
      if (
        session.currentChangeSlug &&
        session.currentChangeSlug !== committedWorkflow.changeSlug
      ) {
        await session.conversation.commit(async (tx) => {
          const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
          doc.changeSlug = session.currentChangeSlug ?? null;
          doc.worktreePath = session.currentWorktreePath ?? null;
        }, BACKGROUND_CONTEXT);
      }

      const latestWorkflow = await session.harness.snapshot(
        ThreadWorkflowDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );

      return {
        status: 'answered',
        replyText: outcome.replyText,
        conversationId: String(session.conversation.id),
        durableDir: session.durableDir,
        wokeFromHibernation,
        ...(session.turnRepliedSubagent ? { repliedSubagent: true } : {}),
        ...(session.turnSteeredSubagent ? { steeredSubagent: true } : {}),
        ...(session.turnSpawnedAsyncSubagentId
          ? { spawnedAsyncSubagentId: session.turnSpawnedAsyncSubagentId }
          : {}),
        ...(session.turnUpdatedSpecCommitSha
          ? { updatedSpecCommitSha: session.turnUpdatedSpecCommitSha }
          : {}),
        ...(recordedDevelopmentOverrides ? { recordedDevelopmentOverrides } : {}),
        workflowState: latestWorkflow,
      };
    } finally {
      input.signal?.removeEventListener('abort', onExternalSignalAbort);
      session.acceptingSteers = false;
      session.pendingSteeredSubmissions.length = 0;
      session.activeTurnAbortControllers.delete(turnAbortController);
      session.activeForegroundTurns = Math.max(0, session.activeForegroundTurns - 1);
      session.currentEffectiveConfig = undefined;
      session.currentOnToolStep = undefined;
      session.currentOnTextSnapshot = undefined;
      session.currentOnTurnEvent = undefined;
      this.maybeArmIdleHibernationTimer(session);
    }
  }

  private refreshSessionSystemPrompt(
    session: ActiveOrchestratorSession,
    explicitEffectiveConfig?: ResolvedEffectiveConfig,
    explicitChangeSlug?: string,
  ): void {
    const projectConfig = session.currentProjectConfig;
    const paths = this.configResolver.store.paths;
    const activeChangeSlug = explicitChangeSlug ?? session.currentChangeSlug;
    const effectiveConfig =
      explicitEffectiveConfig ??
      this.resolveEffectiveConfigForThread(
        projectConfig.name,
        session.threadId,
        activeChangeSlug,
        session.currentRuntimeOverrides,
      );
    session.currentEffectiveConfig = effectiveConfig;
    session.currentSystemPrompt = buildOrchestratorSystemPrompt({
      projectId: projectConfig.name,
      threadId: session.threadId,
      rootId: session.subagents.rootId,
      ...(projectConfig.chatId ? { chatId: projectConfig.chatId } : {}),
      ...(session.currentRepoBranch ? { currentRepoBranch: session.currentRepoBranch } : {}),
      repoPath: projectConfig.repoPath,
      projectMemoryPath: paths.projectMemoryPath(projectConfig.name),
      projectMemoryContent: session.currentProjectMemoryContent ?? '',
      projectDurableDirPath: paths.durableDir(projectConfig.name),
      threadDurableDirPath: paths.threadDurableDir(projectConfig.name, session.threadId),
      projectStateDirPath: paths.stateDir(projectConfig.name),
      projectArtifactsDirPath: paths.artifactsRootDir(projectConfig.name),
      ...(activeChangeSlug ? { activeChangeSlug } : {}),
      ...(session.currentWorktreePath ? { worktreePath: session.currentWorktreePath } : {}),
      ...(session.currentArtifactsDirPath
        ? { artifactsDirPath: session.currentArtifactsDirPath }
        : {}),
      developmentSkillsDirPath: paths.developmentSkillsDir,
      effectiveDevelopment: effectiveConfig.development,
      webEnabled: effectiveConfig.workflow.web.enabled,
    });
  }
}

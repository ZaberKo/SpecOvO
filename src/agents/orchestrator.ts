import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  section,
  type Conversation,
  type ConversationStreamOptions,
  type HarnessSettings,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-durable/tools';
import { Type } from 'typebox';
import {
  checkPreSyncSpecImmutability,
  getRefSha,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import {
  SandboxedDurableExecutionEnv,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { createDefaultLegacySpecBootstrapSkill } from './legacy-bootstrap-skill.js';
import {
  buildOrchestratorSystemPrompt,
  countInterviewQuestions,
  inspectConclusionFirstReply,
  type ConclusionFirstInspection,
} from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  buildHerdrCliLaunchSpec,
  resolveExecutionSlots,
} from './slots.js';
import {
  ensureWorkflowSkillsStaged,
  runGenericSubagent,
  startGenericSubagent,
  type GenericSubagentHandle,
  type GenericSubagentResult,
  type PendingSubagentQuestion,
} from './subagents.js';
import {
  AgentRuntimeError,
  isMaintainer,
  resolveThreadDurableDirectory,
  shellQuote,
  type AsyncSubagentCompletionEvent,
  type GlobalAgentConfig,
  type LegacyRepoModuleSummary,
  type LegacySpecBootstrapSkillHook,
  type OrchestratorModelConfig,
  type OrchestratorThinkingLevel,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ProvisionedProjectWorkspace,
  type SandboxCeilingStage,
  type SandboxedBashExecutor,
  type TaskLifecycleStage,
  type WorktreeLifecyclePort,
} from './types.js';

const VALID_THINKING_LEVELS: ReadonlySet<OrchestratorThinkingLevel> = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const VALID_CACHE_RETENTIONS = new Set(['none', 'short', 'long'] as const);
const VALID_TRANSPORTS = new Set(['sse', 'websocket', 'websocket-cached', 'auto'] as const);

export interface ResolvedOrchestratorRuntimeOptions {
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly maxTurns?: number;
  readonly harnessSettings?: HarnessSettings;
}

/**
 * Resolves `config.jsonc` `orchestrator.thinkingLevel` and `orchestrator.parameters`
 * into concrete `pi-durable` conversation & `HarnessSettings.stream` options.
 */
export function resolveOrchestratorRuntimeOptions(
  cfg: OrchestratorModelConfig,
): ResolvedOrchestratorRuntimeOptions {
  const params = cfg.parameters;
  let thinkingLevel: OrchestratorThinkingLevel | undefined = cfg.thinkingLevel;
  if (!thinkingLevel && typeof params?.thinkingLevel === 'string') {
    const candidate = params.thinkingLevel.trim().toLowerCase() as OrchestratorThinkingLevel;
    if (VALID_THINKING_LEVELS.has(candidate)) {
      thinkingLevel = candidate;
    }
  }

  let maxTurns: number | undefined;
  if (
    typeof params?.maxTurns === 'number' &&
    Number.isInteger(params.maxTurns) &&
    params.maxTurns >= 1
  ) {
    maxTurns = params.maxTurns;
  }

  const stream: ConversationStreamOptions = {};
  if (
    typeof params?.timeoutMs === 'number' &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
  ) {
    stream.timeoutMs = Math.floor(params.timeoutMs);
  }
  if (
    typeof params?.maxRetries === 'number' &&
    Number.isInteger(params.maxRetries) &&
    params.maxRetries >= 0
  ) {
    stream.maxRetries = params.maxRetries;
  }
  if (
    typeof params?.maxRetryDelayMs === 'number' &&
    Number.isFinite(params.maxRetryDelayMs) &&
    params.maxRetryDelayMs > 0
  ) {
    stream.maxRetryDelayMs = Math.floor(params.maxRetryDelayMs);
  }
  if (
    typeof params?.cacheRetention === 'string' &&
    VALID_CACHE_RETENTIONS.has(params.cacheRetention as 'none' | 'short' | 'long')
  ) {
    stream.cacheRetention = params.cacheRetention as 'none' | 'short' | 'long';
  }
  if (
    typeof params?.transport === 'string' &&
    VALID_TRANSPORTS.has(
      params.transport as 'sse' | 'websocket' | 'websocket-cached' | 'auto',
    )
  ) {
    stream.transport = params.transport as 'sse' | 'websocket' | 'websocket-cached' | 'auto';
  }

  const hasStreamOptions = Object.keys(stream).length > 0;
  return {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(hasStreamOptions ? { harnessSettings: { stream } } : {}),
  };
}

export type LegacyRepoModuleSummaryJson = {
  modules: string[];
  detectedStack: string[];
  entrypoints: string[];
  candidateCapabilities?: string[];
  verificationCommands?: string[];
  competingDependencies?: string[];
  ambiguitySignals?: string[];
};

export type LiveThreadProgressJson = {
  stage: 'coding' | 'verifying' | 'outcome_review' | 'blocked';
  action: string;
  elapsedMs: number;
  reworkRound: number;
  maxReworkRounds: number;
  updatedAt: number;
};

export type PendingSubagentQuestionJson = {
  questionId: string;
  question: string;
  contextSummary?: string;
  sessionName?: string;
  askedAt: number;
};

export type DurableThreadWorkflowState = {
  projectId: string;
  threadId: string;
  requesterId: string;
  stage: TaskLifecycleStage;
  sandboxStage: SandboxCeilingStage;
  changeSlug: string | null;
  specWorktreePath: string | null;
  codeWorktreePath: string | null;
  onboardingMode: 'empty_repo_grill' | 'legacy_bootstrap' | null;
  legacyProbeSummary: LegacyRepoModuleSummaryJson | null;
  workspaceProvisioned: boolean;
  gate1Approved: boolean;
  turnCount: number;
  liveProgress?: LiveThreadProgressJson | null;
  pendingSubagentQuestion?: PendingSubagentQuestionJson | null;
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
    sandboxStage: 'pre_gate_1',
    changeSlug: null,
    specWorktreePath: null,
    codeWorktreePath: null,
    onboardingMode: null,
    legacyProbeSummary: null,
    workspaceProvisioned: false,
    gate1Approved: false,
    turnCount: 0,
    liveProgress: null,
    pendingSubagentQuestion: null,
  }),
  checkpointWhen: () => true,
});

function cloneWorkflowDocState(doc: DurableThreadWorkflowState): DurableThreadWorkflowState {
  return {
    projectId: doc.projectId,
    threadId: doc.threadId,
    requesterId: doc.requesterId,
    stage: doc.stage,
    sandboxStage: doc.sandboxStage,
    changeSlug: doc.changeSlug,
    specWorktreePath: doc.specWorktreePath,
    codeWorktreePath: doc.codeWorktreePath,
    onboardingMode: doc.onboardingMode,
    legacyProbeSummary: doc.legacyProbeSummary
      ? {
          modules: [...doc.legacyProbeSummary.modules],
          detectedStack: [...doc.legacyProbeSummary.detectedStack],
          entrypoints: [...doc.legacyProbeSummary.entrypoints],
          ...(doc.legacyProbeSummary.candidateCapabilities
            ? { candidateCapabilities: [...doc.legacyProbeSummary.candidateCapabilities] }
            : {}),
          ...(doc.legacyProbeSummary.verificationCommands
            ? { verificationCommands: [...doc.legacyProbeSummary.verificationCommands] }
            : {}),
          ...(doc.legacyProbeSummary.competingDependencies
            ? { competingDependencies: [...doc.legacyProbeSummary.competingDependencies] }
            : {}),
          ...(doc.legacyProbeSummary.ambiguitySignals
            ? { ambiguitySignals: [...doc.legacyProbeSummary.ambiguitySignals] }
            : {}),
        }
      : null,
    workspaceProvisioned: doc.workspaceProvisioned,
    gate1Approved: doc.gate1Approved,
    turnCount: doc.turnCount,
    liveProgress: doc.liveProgress ? { ...doc.liveProgress } : null,
    pendingSubagentQuestion: doc.pendingSubagentQuestion
      ? { ...doc.pendingSubagentQuestion }
      : null,
  };
}

function toJsonProbeSummary(summary: LegacyRepoModuleSummary): LegacyRepoModuleSummaryJson {
  return {
    modules: [...summary.modules],
    detectedStack: [...summary.detectedStack],
    entrypoints: [...summary.entrypoints],
    ...(summary.candidateCapabilities
      ? { candidateCapabilities: [...summary.candidateCapabilities] }
      : {}),
    ...(summary.verificationCommands
      ? { verificationCommands: [...summary.verificationCommands] }
      : {}),
    ...(summary.competingDependencies
      ? { competingDependencies: [...summary.competingDependencies] }
      : {}),
    ...(summary.ambiguitySignals ? { ambiguitySignals: [...summary.ambiguitySignals] } : {}),
  };
}

export interface BackgroundSubagentHandle {
  readonly subagentId?: string;
  readonly subagentConversationId: string;
  readonly changeSlug: string;
  readonly label?: string;
  isRunning(): boolean;
  latestHeartbeat(): ProgressHeartbeatEvent | undefined;
  pendingQuestion(): PendingSubagentQuestion | undefined;
  deliverBotReply(input: {
    readonly replyText: string;
    readonly answeredBy: string;
    readonly questionId?: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  steerSubagent(input: {
    readonly guidance: string;
    readonly steeredBy: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  cancel(): Promise<void>;
  readonly result: Promise<unknown>;
}

interface ActiveOrchestratorSession {
  readonly key: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly durableDir: string;
  readonly harness: Harness;
  readonly conversation: Conversation;
  currentSystemPrompt: string;
  currentSandboxStage: SandboxCeilingStage;
  currentSpecWorktreePath?: string;
  currentCodeWorktreePath?: string;
  currentArtifactsDirPath?: string;
  currentChangeSlug?: string;
  currentApprovedSpecCommitSha?: string;
  currentTargetRepoPath: string;
  currentProjectConfig: ProjectAgentConfig;
  currentTurnSenderId?: string;
  currentTurnSenderIsAuthorized: boolean;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  turnRepliedSubagent: boolean;
  turnSteeredSubagent: boolean;
  turnDeniedUnauthorizedEdit: boolean;
  turnSpawnedAsyncSubagentId?: string;
  turnUpdatedSpecCommitSha?: string;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export type ApprovedSpecCommitRecorder = (input: {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly commitSha: string;
}) => void | Promise<void>;

export type AsyncSubagentCompletionHandler = (
  event: AsyncSubagentCompletionEvent,
) => void | Promise<void>;

export interface ThreadOrchestratorManagerOptions {
  readonly specovoHome: string;
  readonly models: Models | (() => Models);
  readonly globalConfig: GlobalAgentConfig | (() => GlobalAgentConfig);
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort: WorktreeLifecyclePort;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly onApprovedSpecCommit?: ApprovedSpecCommitRecorder;
  readonly onAsyncSubagentCompleted?: AsyncSubagentCompletionHandler;
  readonly onSubagentProgress?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onSubagentAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
  readonly idleHibernationMs?: number;
  readonly now?: () => number;
}

export interface HandleThreadMessageInput {
  readonly projectConfig: ProjectAgentConfig;
  readonly threadId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly messageText: string;
  readonly messageId?: string;
  readonly changeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly sandboxStage?: SandboxCeilingStage;
  readonly approvedSpecCommitSha?: string;
  readonly coderPresetOverride?: string;
  readonly reviewerPresetOverride?: string;
  readonly herdrController?: TaskHerdrSessionController;
  readonly allowBatchQuestions?: boolean;
  readonly onToolStep?: (stepDescription: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface OrchestratorTurnResult {
  readonly status: 'answered' | 'blocked_uninitialized' | 'unauthorized_mid_task_edit';
  readonly replyText: string;
  readonly conversationId?: string;
  readonly durableDir?: string;
  readonly wokeFromHibernation: boolean;
  readonly provisionedWorkspace?: ProvisionedProjectWorkspace;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly repliedSubagent?: boolean;
  readonly steeredSubagent?: boolean;
  readonly spawnedAsyncSubagentId?: string;
  readonly updatedSpecCommitSha?: string;
  readonly conclusionFirst: ConclusionFirstInspection;
  readonly interviewQuestionCount: number;
  readonly workflowState?: Readonly<DurableThreadWorkflowState>;
}

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`, installing
 * `createPiSkillsExtension` (`<available_skills>`) and exposing strictly 3 custom
 * inter-agent primitives (`spawn_subagent`, `reply_subagent`, `steer_subagent`)
 * alongside built-in `read`, `write`, `edit`, and `bwrap`-wrapped `bash`.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly backgroundRuns = new Map<string, BackgroundSubagentHandle>();
  private readonly herdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly nowFn: () => number;
  private readonly legacyBootstrapSkill: LegacySpecBootstrapSkillHook;
  private approvedSpecCommitRecorder?: ApprovedSpecCommitRecorder;
  private asyncSubagentCompletionHandler?: AsyncSubagentCompletionHandler;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.legacyBootstrapSkill =
      options.legacyBootstrapSkill ?? createDefaultLegacySpecBootstrapSkill();
    this.approvedSpecCommitRecorder = options.onApprovedSpecCommit;
    this.asyncSubagentCompletionHandler = options.onAsyncSubagentCompleted;
  }

  public setApprovedSpecCommitRecorder(
    recorder: ApprovedSpecCommitRecorder | undefined,
  ): void {
    this.approvedSpecCommitRecorder = recorder;
  }

  public setAsyncSubagentCompletionHandler(
    handler: AsyncSubagentCompletionHandler | undefined,
  ): void {
    this.asyncSubagentCompletionHandler = handler;
  }

  public attachTaskHerdrController(
    projectId: string,
    threadId: string,
    controller: TaskHerdrSessionController | undefined,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    if (controller) {
      this.herdrControllers.set(key, controller);
    } else {
      this.herdrControllers.delete(key);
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

  private getGlobalConfig(): GlobalAgentConfig {
    return typeof this.options.globalConfig === 'function'
      ? this.options.globalConfig()
      : this.options.globalConfig;
  }

  private getModels(): Models {
    return typeof this.options.models === 'function'
      ? this.options.models()
      : this.options.models;
  }

  private resolveOrchestratorModelRef(): ModelRef {
    const cfg = this.getGlobalConfig().orchestrator;
    const modelId = cfg.modelId ?? cfg.model;
    if (!modelId || modelId.trim().length === 0) {
      throw new AgentRuntimeError(
        'INVALID_IDENTIFIER',
        'orchestrator.model (or orchestrator.modelId) must be configured in config.jsonc',
      );
    }
    return {
      provider: cfg.provider,
      modelId: modelId.trim(),
    };
  }

  public isThreadActiveInMemory(projectId: string, threadId: string): boolean {
    return this.activeSessions.has(this.sessionKey(projectId, threadId));
  }

  public isThreadHibernated(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    return !this.activeSessions.has(key) && this.hibernatedThreads.has(key);
  }

  public attachBackgroundSubagent(
    projectId: string,
    threadId: string,
    handle: BackgroundSubagentHandle,
    options?: { readonly notifyOnCompletion?: boolean },
  ): void {
    const key = this.sessionKey(projectId, threadId);
    this.backgroundRuns.set(key, handle);
    const attachedAt = this.nowFn();
    const shouldNotify = options?.notifyOnCompletion === true;

    void handle.result.then(
      async (rawResult) => {
        if (this.backgroundRuns.get(key) === handle) {
          this.backgroundRuns.delete(key);
        }
        if (shouldNotify && this.asyncSubagentCompletionHandler) {
          const genRes = rawResult as Partial<GenericSubagentResult> | undefined;
          await this.asyncSubagentCompletionHandler({
            projectId,
            threadId,
            changeSlug: handle.changeSlug,
            subagentId: handle.subagentId ?? handle.subagentConversationId,
            ...(handle.label ? { label: handle.label } : {}),
            status: 'completed',
            answerText: typeof genRes?.answerText === 'string' ? genRes.answerText : '',
            ...(typeof genRes?.transcriptEntryCount === 'number'
              ? { transcriptEntryCount: genRes.transcriptEntryCount }
              : {}),
            elapsedMs:
              typeof genRes?.elapsedMs === 'number'
                ? genRes.elapsedMs
                : Math.max(0, this.nowFn() - attachedAt),
          });
        }
      },
      async (error: unknown) => {
        if (this.backgroundRuns.get(key) === handle) {
          this.backgroundRuns.delete(key);
        }
        if (shouldNotify && this.asyncSubagentCompletionHandler) {
          const isCancelled =
            error instanceof AgentRuntimeError && error.code === 'SUBAGENT_CANCELLED';
          await this.asyncSubagentCompletionHandler({
            projectId,
            threadId,
            changeSlug: handle.changeSlug,
            subagentId: handle.subagentId ?? handle.subagentConversationId,
            ...(handle.label ? { label: handle.label } : {}),
            status: isCancelled ? 'cancelled' : 'error',
            answerText: '',
            errorMessage: error instanceof Error ? error.message : String(error),
            elapsedMs: Math.max(0, this.nowFn() - attachedAt),
          });
        }
      },
    );
  }

  public attachBackgroundSpecApply(
    projectId: string,
    threadId: string,
    handle: BackgroundSubagentHandle,
  ): void {
    this.attachBackgroundSubagent(projectId, threadId, handle, { notifyOnCompletion: false });
  }

  public getActiveBackgroundSubagent(
    projectId: string,
    threadId: string,
    subagentId?: string,
  ): BackgroundSubagentHandle | undefined {
    const handle = this.backgroundRuns.get(this.sessionKey(projectId, threadId));
    if (!handle || !handle.isRunning()) {
      return undefined;
    }
    if (
      subagentId &&
      handle.subagentId !== subagentId &&
      handle.subagentConversationId !== subagentId
    ) {
      return undefined;
    }
    return handle;
  }

  public getActiveBackgroundRun(
    projectId: string,
    threadId: string,
  ): BackgroundSubagentHandle | undefined {
    return this.getActiveBackgroundSubagent(projectId, threadId);
  }

  /**
   * Centrally records a `report_progress` update from a background `Subagent` into
   * `Orchestrator`'s durable `ThreadWorkflowDoc` and passive transcript (`type: "write"`)
   * without burning an extra `Orchestrator` LLM turn.
   */
  public async recordSubagentProgress(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    event: ProgressHeartbeatEvent,
  ): Promise<void> {
    const { session } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      undefined,
      undefined,
      event.changeSlug,
    );
    await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.liveProgress = {
        stage: event.stage,
        action: event.action,
        elapsedMs: event.elapsedMs,
        reworkRound: event.reworkRound ?? 1,
        maxReworkRounds: event.maxReworkRounds,
        updatedAt: event.timestamp,
      };
    }, BACKGROUND_CONTEXT);
    await session.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'specovo.subagent.progress',
          data: {
            changeSlug: event.changeSlug,
            stage: event.stage,
            action: event.action,
            reworkRound: event.reworkRound ?? 1,
            maxReworkRounds: event.maxReworkRounds,
            elapsedMs: event.elapsedMs,
          },
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
  }

  /**
   * Centrally records a live `ask_bot` question parked by a background `Subagent` into
   * `Orchestrator`'s durable `ThreadWorkflowDoc` and passive transcript.
   */
  public async recordSubagentQuestion(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    question: PendingSubagentQuestion,
  ): Promise<void> {
    const { session } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      undefined,
      undefined,
      question.changeSlug,
    );
    await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.pendingSubagentQuestion = {
        questionId: question.questionId,
        question: question.question,
        ...(question.contextSummary ? { contextSummary: question.contextSummary } : {}),
        ...(question.sessionName ? { sessionName: question.sessionName } : {}),
        askedAt: question.askedAt,
      };
    }, BACKGROUND_CONTEXT);
    await session.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'specovo.subagent.ask_bot',
          data: {
            questionId: question.questionId,
            changeSlug: question.changeSlug,
            question: question.question,
            ...(question.contextSummary ? { contextSummary: question.contextSummary } : {}),
            ...(question.sessionName ? { sessionName: question.sessionName } : {}),
          },
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
  }

  private armIdleHibernationTimer(session: ActiveOrchestratorSession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    const idleMs = this.options.idleHibernationMs;
    if (idleMs !== undefined && idleMs > 0) {
      const timer = setTimeout(() => {
        void this.hibernateThread(session.projectId, session.threadId);
      }, idleMs);
      timer.unref?.();
      session.idleTimer = timer;
    }
  }

  /**
   * Hibernates an idle thread's `Orchestrator` session to disk under
   * `projects/<id>/durable/`, freeing in-memory `Harness` resources.
   */
  public async hibernateThread(projectId: string, threadId: string): Promise<boolean> {
    const key = this.sessionKey(projectId, threadId);
    const existing = this.activeSessions.get(key);
    if (!existing) {
      return false;
    }
    if (existing.idleTimer !== undefined) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
    }
    this.activeSessions.delete(key);
    this.hibernatedThreads.add(key);
    await existing.harness.close(BACKGROUND_CONTEXT);
    return true;
  }

  public async closeAll(): Promise<void> {
    const runningHandles = [...this.backgroundRuns.values()];
    this.backgroundRuns.clear();
    await Promise.allSettled(runningHandles.map((h) => h.cancel()));

    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      if (s.idleTimer !== undefined) {
        clearTimeout(s.idleTimer);
      }
    }
    await Promise.allSettled(sessions.map((s) => s.harness.close(BACKGROUND_CONTEXT)));
  }

  /**
   * Re-opens and wakes a persisted `pi-durable` thread session from disk on daemon
   * startup without dispatching a new LLM prompt turn.
   */
  public async recoverThreadSession(input: {
    readonly projectConfig: ProjectAgentConfig;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly specWorktreePath?: string;
    readonly codeWorktreePath?: string;
  }): Promise<{
    readonly conversationId: string;
    readonly durableDir: string;
    readonly wokeFromHibernation: boolean;
    readonly workflowState?: Readonly<DurableThreadWorkflowState>;
  }> {
    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      input.projectConfig,
      input.threadId,
      input.specWorktreePath,
      input.codeWorktreePath,
      input.changeSlug,
    );
    const workflowState = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
    return {
      conversationId: String(session.conversation.id),
      durableDir: session.durableDir,
      wokeFromHibernation,
      ...(workflowState ? { workflowState } : {}),
    };
  }

  private async acquireOrWakeSession(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    specWorktreePath?: string,
    codeWorktreePath?: string,
    changeSlug?: string,
  ): Promise<{ session: ActiveOrchestratorSession; wokeFromHibernation: boolean }> {
    const key = this.sessionKey(projectConfig.id, threadId);
    const inMemory = this.activeSessions.get(key);
    if (inMemory) {
      if (specWorktreePath) inMemory.currentSpecWorktreePath = specWorktreePath;
      if (codeWorktreePath) inMemory.currentCodeWorktreePath = codeWorktreePath;
      if (changeSlug) inMemory.currentChangeSlug = changeSlug;
      inMemory.currentTargetRepoPath = projectConfig.repoPath;
      inMemory.currentProjectConfig = projectConfig;
      inMemory.lastActiveAt = this.nowFn();
      return { session: inMemory, wokeFromHibernation: false };
    }

    const pendingLock = this.sessionOpenLocks.get(key);
    if (pendingLock) {
      const opened = await pendingLock;
      return { session: opened, wokeFromHibernation: true };
    }

    const durableDir = resolveThreadDurableDirectory(
      this.options.specovoHome,
      projectConfig.id,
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
      const workflowSkillsDir = ensureWorkflowSkillsStaged(this.options.specovoHome);
      const cliSkillsDir = path.join(path.resolve(this.options.specovoHome), 'skills', 'cli');

      const manager = this;
      const sessionBox: { ref?: ActiveOrchestratorSession } = {};
      const optionsRef = this.options;
      const modelRefFn = (): ModelRef => manager.resolveOrchestratorModelRef();
      const getActiveRunFn = (subagentId?: string): BackgroundSubagentHandle | undefined =>
        manager.getActiveBackgroundSubagent(projectConfig.id, threadId, subagentId);

      const commitBotSpecRevisionIfDirty = async (
        active: ActiveOrchestratorSession,
        reasonLabel: string,
      ): Promise<string | undefined> => {
        const specWorktree = active.currentSpecWorktreePath;
        const slug = active.currentChangeSlug;
        if (!specWorktree || !slug || !(await isGitRepository(specWorktree))) {
          return undefined;
        }
        await checkPreSyncSpecImmutability({
          specWorktreePath: specWorktree,
          baseBranch: active.currentProjectConfig.baseBranch,
          restoreOnViolation: true,
        });
        const changeRel = `changes/${slug}`;
        const statusRes = await runGit(specWorktree, ['status', '--porcelain', '--', changeRel], {
          allowFailure: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          await runGit(specWorktree, ['add', '-A', '--', changeRel]);
          const stagedRes = await runGit(
            specWorktree,
            ['diff', '--cached', '--name-only', '--', changeRel],
            { allowFailure: true },
          );
          if (stagedRes.exitCode === 0 && stagedRes.stdout.trim().length > 0) {
            await runGit(specWorktree, [
              'commit',
              '-m',
              `plan(${slug}): ${reasonLabel}`,
            ]);
          }
        }
        const headSha = (await getRefSha(specWorktree, 'HEAD')) ?? undefined;
        if (headSha) {
          active.currentApprovedSpecCommitSha = headSha;
          active.turnUpdatedSpecCommitSha = headSha;
          await this.approvedSpecCommitRecorder?.({
            projectId: active.currentProjectConfig.id,
            changeSlug: slug,
            commitSha: headSha,
          });
        }
        return headSha;
      };

      const unifiedBashTool = createUnifiedBwrapBashTool({
        bashExecutor: this.options.bashExecutor,
        onStep: async () => {
          await sessionBox.ref?.currentOnToolStep?.('Running sandboxed bash command...');
        },
        getExecutionTarget: () => {
          const active = sessionBox.ref;
          return {
            projectId: projectConfig.id,
            stage: active?.currentSandboxStage ?? 'pre_gate_1',
            callerRole: 'orchestrator',
            cwd: active?.currentSpecWorktreePath ?? projectConfig.repoPath,
            changeSlug: active?.currentChangeSlug,
            specWorktreePath: active?.currentSpecWorktreePath,
            codeWorktreePath: active?.currentCodeWorktreePath,
          };
        },
      });

      const spawnSubagentTool = defineTool({
        name: 'spawn_subagent',
        description:
          'Spawn a blank-context generic Subagent (read + bwrap bash + report_progress + ask_bot + <available_skills>). Use mode="sync" (default, readOnly=true) for read-only reconnaissance, Feishu Doc/IM reading, or Gate-1 pre-review; use mode="async" (readOnly=false in post_gate_1) for non-blocking background spec-apply/spec-verify CLI supervision.',
        parameters: Type.Object(
          {
            task: Type.String({
              minLength: 1,
              description:
                'Focused task brief for the blank-context generic Subagent (include absolute workspace paths and expected output format).',
            }),
            mode: Type.Optional(
              Type.Union([Type.Literal('sync'), Type.Literal('async')], {
                description:
                  '"sync" (default) waits for answer; "async" starts in background and returns subagentId immediately.',
              }),
            ),
            readOnly: Type.Optional(
              Type.Boolean({
                description:
                  'Whether to confine Subagent to kernel read_only mounts (defaults to true in sync mode; forced true in pre_gate_1/read_only stages).',
              }),
            ),
            label: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Optional short label (e.g. "explore", "gate1-review", "spec-apply", "spec-verify").',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs, _api, toolContext) {
          const args = rawArgs as {
            task: string;
            mode?: 'sync' | 'async';
            readOnly?: boolean;
            label?: string;
          };
          const active = sessionBox.ref;
          if (!active) {
            return { output: [{ type: 'text', text: 'Orchestrator session is not active.' }] };
          }
          const activeProj = active.currentProjectConfig;
          const mode: 'sync' | 'async' = args.mode ?? 'sync';
          const stageForcesReadOnly =
            active.currentSandboxStage === 'pre_gate_1' ||
            active.currentSandboxStage === 'read_only';
          const effectiveReadOnly = stageForcesReadOnly
            ? true
            : (args.readOnly ?? mode !== 'async');

          const roots = [
            activeProj.repoPath,
            workflowSkillsDir,
            active.currentSpecWorktreePath,
            active.currentCodeWorktreePath,
            active.currentArtifactsDirPath,
            '/tmp',
          ].filter((p): p is string => Boolean(p));

          const targetCwd =
            !effectiveReadOnly && active.currentCodeWorktreePath
              ? active.currentCodeWorktreePath
              : active.currentSpecWorktreePath ?? activeProj.repoPath;

          const activeHerdr = effectiveReadOnly
            ? undefined
            : manager.getTaskHerdrController(activeProj.id, threadId);

          if (mode === 'sync') {
            await active.currentOnToolStep?.(
              args.label
                ? `Running blank-context Subagent (${args.label})...`
                : 'Running blank-context Subagent...',
            );
            const runtimeOpts = resolveOrchestratorRuntimeOptions(
              manager.getGlobalConfig().orchestrator,
            );
            const result = await runGenericSubagent({
              projectId: activeProj.id,
              threadId,
              baseBranch: activeProj.baseBranch,
              task: args.task,
              mode: 'sync',
              readOnly: effectiveReadOnly,
              label: args.label,
              models: manager.getModels(),
              model: modelRefFn(),
              ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
              ...(runtimeOpts.harnessSettings
                ? { harnessSettings: runtimeOpts.harnessSettings }
                : {}),
              cwd: targetCwd,
              readableRoots: roots,
              bashExecutor: optionsRef.bashExecutor,
              specovoHome: optionsRef.specovoHome,
              workflowSkillsDirPath: workflowSkillsDir,
              cliSkillsDirPath: cliSkillsDir,
              artifactsDirPath: active.currentArtifactsDirPath,
              changeSlug: active.currentChangeSlug,
              specWorktreePath: active.currentSpecWorktreePath,
              codeWorktreePath: active.currentCodeWorktreePath,
              sandboxStage: effectiveReadOnly ? 'read_only' : active.currentSandboxStage,
              approvedSpecCommitSha: active.currentApprovedSpecCommitSha,
              worktreePort: optionsRef.worktreePort,
              herdrController: activeHerdr,
              authorConversationId: active.conversation.id,
              context: toolContext,
              now: manager.nowFn,
            });
            assert.equal(
              result.blankInitialTranscriptVerified,
              true,
              'Sync generic Subagent must start with a verified blank initial transcript',
            );
            return {
              output: [{ type: 'text', text: result.answerText }],
              details: {
                subagentId: result.subagentConversationId,
                mode: 'sync',
                readOnly: effectiveReadOnly,
                label: args.label ?? null,
              },
            };
          }

          // mode === 'async'
          if (!active.currentTurnSenderIsAuthorized) {
            active.turnDeniedUnauthorizedEdit = true;
            return {
              output: [
                {
                  type: 'text',
                  text: 'Permission denied: only the task requester or a Project Maintainer may spawn background async Subagents.',
                },
              ],
            };
          }

          const updatedSpecSha = await commitBotSpecRevisionIfDirty(
            active,
            'commit change package before spawning async subagent',
          );

          await active.currentOnToolStep?.(
            args.label
              ? `Launching background Subagent (${args.label})...`
              : 'Launching background async Subagent...',
          );

          const asyncRuntimeOpts = resolveOrchestratorRuntimeOptions(
            manager.getGlobalConfig().orchestrator,
          );
          const handle: GenericSubagentHandle = await startGenericSubagent({
            projectId: activeProj.id,
            threadId,
            baseBranch: activeProj.baseBranch,
            task: args.task,
            mode: 'async',
            readOnly: effectiveReadOnly,
            label: args.label,
            models: manager.getModels(),
            model: modelRefFn(),
            ...(asyncRuntimeOpts.thinkingLevel
              ? { thinkingLevel: asyncRuntimeOpts.thinkingLevel }
              : {}),
            ...(asyncRuntimeOpts.harnessSettings
              ? { harnessSettings: asyncRuntimeOpts.harnessSettings }
              : {}),
            cwd: targetCwd,
            readableRoots: roots,
            bashExecutor: optionsRef.bashExecutor,
            specovoHome: optionsRef.specovoHome,
            workflowSkillsDirPath: workflowSkillsDir,
            cliSkillsDirPath: cliSkillsDir,
            artifactsDirPath: active.currentArtifactsDirPath,
            changeSlug: active.currentChangeSlug,
            specWorktreePath: active.currentSpecWorktreePath,
            codeWorktreePath: active.currentCodeWorktreePath,
            sandboxStage: effectiveReadOnly ? 'read_only' : active.currentSandboxStage,
            approvedSpecCommitSha: updatedSpecSha ?? active.currentApprovedSpecCommitSha,
            worktreePort: optionsRef.worktreePort,
            herdrController: activeHerdr,
            authorConversationId: active.conversation.id,
            maxReworkRounds: manager.getGlobalConfig().orchestrator.maxReworkRounds ?? 3,
            onProgressReport: async (ev) => {
              await manager.recordSubagentProgress(activeProj, threadId, ev);
              await optionsRef.onSubagentProgress?.(ev);
            },
            onAskBot: async (q) => {
              await manager.recordSubagentQuestion(activeProj, threadId, q);
              await optionsRef.onSubagentAskBot?.(q);
            },
            now: manager.nowFn,
          });

          manager.attachBackgroundSubagent(activeProj.id, threadId, handle, {
            notifyOnCompletion: true,
          });
          active.turnSpawnedAsyncSubagentId = handle.subagentId;

          return {
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  subagentId: handle.subagentId,
                  status: 'started',
                  mode: 'async',
                  label: args.label ?? null,
                }),
              },
            ],
            details: {
              subagentId: handle.subagentId,
              mode: 'async',
              readOnly: effectiveReadOnly,
              label: args.label ?? null,
            },
          };
        },
      });

      const replySubagentTool = defineTool({
        name: 'reply_subagent',
        description:
          'Deliver the task requester or Project Maintainer clarification back to a parked background Subagent (`ask_bot`) so it resumes and relays the answer into the live Herdr session.',
        parameters: Type.Object(
          {
            replyText: Type.String({
              minLength: 1,
              description: 'Clarification text to deliver to the parked background Subagent.',
            }),
            questionId: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Optional pending questionId from ask_bot.',
              }),
            ),
            subagentId: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Optional target background subagentId.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs, api, toolContext) {
          const args = rawArgs as {
            replyText: string;
            questionId?: string;
            subagentId?: string;
          };
          const active = sessionBox.ref;
          if (!active) {
            return { output: [{ type: 'text', text: 'Orchestrator session is not active.' }] };
          }
          if (!active.currentTurnSenderIsAuthorized) {
            active.turnDeniedUnauthorizedEdit = true;
            return {
              output: [
                {
                  type: 'text',
                  text: 'Permission denied: only the task requester or a Project Maintainer may answer background Subagent clarifications.',
                },
              ],
            };
          }
          const bgRun = getActiveRunFn(args.subagentId);
          if (!bgRun) {
            return {
              output: [{ type: 'text', text: 'No matching active background Subagent is currently running.' }],
            };
          }
          const updatedSpecSha = await commitBotSpecRevisionIfDirty(
            active,
            'revise change package from thread reply clarification',
          );
          const delivered = await bgRun.deliverBotReply({
            replyText: args.replyText,
            answeredBy: active.currentTurnSenderId ?? 'user',
            ...(args.questionId ? { questionId: args.questionId } : {}),
            ...(updatedSpecSha ? { updatedSpecCommitSha: updatedSpecSha } : {}),
          });
          if (!delivered) {
            return {
              output: [
                {
                  type: 'text',
                  text: 'Background Subagent does not have a matching parked ask_bot question; use steer_subagent if sending proactive mid-run guidance.',
                },
              ],
            };
          }
          active.turnRepliedSubagent = true;
          await api.commit(async (tx) => {
            const doc = await tx.doc(ThreadWorkflowDoc, active.conversation.id);
            doc.pendingSubagentQuestion = null;
          }, toolContext);
          return {
            output: [
              {
                type: 'text',
                text: 'Delivered clarification signal to background Subagent; live Herdr session resumed.',
              },
            ],
          };
        },
      });

      const steerSubagentTool = defineTool({
        name: 'steer_subagent',
        description:
          'Steer the running background Subagent (and its live Herdr session) with incremental guidance or newly committed changes/<slug>/ requirement updates without killing Herdr or rolling back Code worktree.',
        parameters: Type.Object(
          {
            guidance: Type.String({
              minLength: 1,
              description:
                'Concise incremental guidance for the background Subagent / live Coder (if requirements changed, update changes/<slug>/ files FIRST before calling steer_subagent).',
            }),
            subagentId: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Optional target background subagentId.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs) {
          const { guidance, subagentId } = rawArgs as {
            guidance: string;
            subagentId?: string;
          };
          const active = sessionBox.ref;
          if (!active) {
            return { output: [{ type: 'text', text: 'Orchestrator session is not active.' }] };
          }
          if (!active.currentTurnSenderIsAuthorized) {
            active.turnDeniedUnauthorizedEdit = true;
            return {
              output: [
                {
                  type: 'text',
                  text: 'Permission denied: only the task requester or a Project Maintainer may steer the background Subagent or modify requirements.',
                },
              ],
            };
          }
          const bgRun = getActiveRunFn(subagentId);
          if (!bgRun) {
            return {
              output: [{ type: 'text', text: 'No matching active background Subagent is currently running.' }],
            };
          }
          const updatedSpecSha = await commitBotSpecRevisionIfDirty(
            active,
            'revise change package from live thread steer',
          );
          const ok = await bgRun.steerSubagent({
            guidance,
            steeredBy: active.currentTurnSenderId ?? 'user',
            ...(updatedSpecSha ? { updatedSpecCommitSha: updatedSpecSha } : {}),
          });
          if (ok) {
            active.turnSteeredSubagent = true;
          }
          return {
            output: [
              {
                type: 'text',
                text: ok
                  ? 'Committed any changes/<slug>/ Spec revision and delivered live steering guidance to background Subagent.'
                  : 'Could not steer background Subagent (run already finishing).',
              },
            ],
          };
        },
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
        tools: [
          createReadTool(),
          createWriteTool(),
          createEditTool(),
          unifiedBashTool,
          spawnSubagentTool,
          replySubagentTool,
          steerSubagentTool,
        ],
      });

      const registry = createRegistry();
      registry.install(OrchestratorExtension);
      registry.install(
        createPiSkillsExtension({
          getSkillDirs: () => [workflowSkillsDir],
        }),
      );

      const storage = await openNodeJsonlStorage(durableDir, BACKGROUND_CONTEXT);
      const harness = await Harness.open(
        storage,
        {
          models: () => this.getModels(),
          registry,
          settings: () =>
            resolveOrchestratorRuntimeOptions(this.getGlobalConfig().orchestrator).harnessSettings,
          env: ({ cwd }) =>
            new SandboxedDurableExecutionEnv(() => {
              const active = sessionBox.ref;
              const readableRoots = [
                projectConfig.repoPath,
                workflowSkillsDir,
                active?.currentSpecWorktreePath,
                active?.currentCodeWorktreePath,
                active?.currentArtifactsDirPath,
                '/tmp',
              ].filter((p): p is string => Boolean(p));
              const writableRoots =
                active && !active.currentTurnSenderIsAuthorized
                  ? []
                  : active?.currentSandboxStage === 'post_gate_2_sync'
                    ? [active.currentSpecWorktreePath, active.currentCodeWorktreePath].filter(
                        (p): p is string => Boolean(p),
                      )
                    : [active?.currentSpecWorktreePath].filter((p): p is string => Boolean(p));

              return {
                envId: `orchestrator:${projectConfig.id}:${threadId}`,
                cwd: active?.currentSpecWorktreePath ?? cwd ?? projectConfig.repoPath,
                projectId: projectConfig.id,
                stage: active?.currentSandboxStage ?? 'pre_gate_1',
                callerRole: 'orchestrator',
                changeSlug: active?.currentChangeSlug,
                readableRoots,
                writableRoots,
                specWorktreePath: active?.currentSpecWorktreePath,
                codeWorktreePath: active?.currentCodeWorktreePath,
                bashExecutor: this.options.bashExecutor,
              };
            }),
        },
        BACKGROUND_CONTEXT,
      );

      const modelRef = this.resolveOrchestratorModelRef();
      const runtimeOpts = resolveOrchestratorRuntimeOptions(this.getGlobalConfig().orchestrator);

      const conversation = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: modelRef,
          ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
          cwd: specWorktreePath ?? projectConfig.repoPath,
        },
      });
      harness.resume();

      const existingDoc = await harness.snapshot(
        ThreadWorkflowDoc,
        conversation.id,
        BACKGROUND_CONTEXT,
      );

      const sessionObj: ActiveOrchestratorSession = {
        key,
        projectId: projectConfig.id,
        threadId,
        durableDir,
        harness,
        conversation,
        currentSystemPrompt: '',
        currentSandboxStage: existingDoc?.sandboxStage ?? 'pre_gate_1',
        currentSpecWorktreePath:
          specWorktreePath ?? existingDoc?.specWorktreePath ?? undefined,
        currentCodeWorktreePath:
          codeWorktreePath ?? existingDoc?.codeWorktreePath ?? undefined,
        currentChangeSlug: changeSlug ?? existingDoc?.changeSlug ?? undefined,
        currentTargetRepoPath: projectConfig.repoPath,
        currentProjectConfig: projectConfig,
        currentTurnSenderIsAuthorized: true,
        turnRepliedSubagent: false,
        turnSteeredSubagent: false,
        turnDeniedUnauthorizedEdit: false,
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

  private resolveLaunchHintsForPrompt(input: {
    projectConfig: ProjectAgentConfig;
    changeSlug?: string;
    specWorktreePath?: string;
    codeWorktreePath?: string;
    artifactsDirPath?: string;
    cliSkillsDirPath: string;
    coderPresetOverride?: string;
    reviewerPresetOverride?: string;
  }): { coderLaunchHint?: string; reviewerLaunchHint?: string } {
    if (!input.changeSlug || !input.specWorktreePath || !input.codeWorktreePath) {
      return {};
    }
    try {
      const slots = resolveExecutionSlots(this.getGlobalConfig(), input.projectConfig, {
        ...(input.coderPresetOverride ? { coder: input.coderPresetOverride } : {}),
        ...(input.reviewerPresetOverride ? { reviewer: input.reviewerPresetOverride } : {}),
      });
      const coderSpec = buildHerdrCliLaunchSpec({
        resolvedSlot: slots.coder,
        codeWorktreePath: input.codeWorktreePath,
        specWorktreePath: input.specWorktreePath,
        changeSlug: input.changeSlug,
        artifactsDirPath: input.artifactsDirPath,
        skillsDirPath: input.cliSkillsDirPath,
      });
      const reviewerSpec = buildHerdrCliLaunchSpec({
        resolvedSlot: slots.reviewer,
        codeWorktreePath: input.codeWorktreePath,
        specWorktreePath: input.specWorktreePath,
        changeSlug: input.changeSlug,
        artifactsDirPath: input.artifactsDirPath,
        skillsDirPath: input.cliSkillsDirPath,
      });
      const quoteArgs = (args: readonly string[]): string =>
        args.map((a) => shellQuote(a)).join(' ');
      return {
        coderLaunchHint: `herdr agent start coder --kind ${coderSpec.engine} --pane <pane_id> -- ${quoteArgs(coderSpec.cliArgs)}`,
        reviewerLaunchHint: `herdr agent start reviewer-r<N> --kind ${reviewerSpec.engine} --pane <pane_id> -- ${quoteArgs(reviewerSpec.cliArgs)}`,
      };
    } catch {
      return {};
    }
  }

  /**
   * Handles an incoming `@Bot` thread intake, follow-up reply, gate wakeup, or
   * async `Subagent` completion wakeup.
   */
  public async handleThreadMessage(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const senderIsMaintainer = isMaintainer(projectConfig, senderId);

    // 1. Pre-initialization regular Member @Bot polite blocker (zero session creation).
    if (!projectConfig.initialized && !senderIsMaintainer) {
      const politeReply =
        'This project awaits initial Spec setup by a Project Maintainer before accepting member requests.';
      return {
        status: 'blocked_uninitialized',
        replyText: politeReply,
        wokeFromHibernation: false,
        conclusionFirst: inspectConclusionFirstReply(politeReply),
        interviewQuestionCount: 0,
      };
    }

    if (input.herdrController) {
      this.attachTaskHerdrController(projectConfig.id, threadId, input.herdrController);
    }

    // 2. Check active background Subagent for progress Q&A, ask_bot reply, or live steering.
    const activeRun = this.getActiveBackgroundSubagent(projectConfig.id, threadId);
    let activeRunStatusNote: string | undefined;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      input.specWorktreePath,
      input.codeWorktreePath,
      input.changeSlug,
    );
    session.currentOnToolStep = input.onToolStep;
    session.turnRepliedSubagent = false;
    session.turnSteeredSubagent = false;
    session.turnDeniedUnauthorizedEdit = false;
    session.turnSpawnedAsyncSubagentId = undefined;
    session.turnUpdatedSpecCommitSha = undefined;
    session.currentTurnSenderId = senderId;
    if (input.artifactsDirPath) {
      session.currentArtifactsDirPath = input.artifactsDirPath;
    }
    if (input.approvedSpecCommitSha) {
      session.currentApprovedSpecCommitSha = input.approvedSpecCommitSha;
    }

    const resolvedSandboxStage: SandboxCeilingStage =
      input.sandboxStage ??
      (!projectConfig.initialized
        ? 'pre_gate_1'
        : session.currentCodeWorktreePath
          ? 'post_gate_1'
          : 'pre_gate_1');
    session.currentSandboxStage = resolvedSandboxStage;

    // Preserve Orchestrator's own uncommitted `grill.md` and `changes/<slug>/` drafts while
    // scrubbing baseline living `spec/` paths before post_gate_1 turns.
    if (
      resolvedSandboxStage === 'post_gate_1' &&
      session.currentSpecWorktreePath &&
      (await isGitRepository(session.currentSpecWorktreePath))
    ) {
      await checkPreSyncSpecImmutability({
        specWorktreePath: session.currentSpecWorktreePath,
        baseBranch: projectConfig.baseBranch,
        restoreOnViolation: true,
      });
    }

    try {
      let currentWorkflow = await session.harness.snapshot(
        ThreadWorkflowDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );

      const effectiveRequester = currentWorkflow?.requesterId || senderId;
      const senderAuthorizedForTaskEdits =
        senderIsMaintainer || senderId === effectiveRequester;
      session.currentTurnSenderIsAuthorized = senderAuthorizedForTaskEdits;

      if (activeRun && activeRun.isRunning()) {
        const hb = activeRun.latestHeartbeat();
        const lp = currentWorkflow?.liveProgress;
        const useDocProgress = Boolean(lp && (!hb || lp.updatedAt >= hb.timestamp));
        const pendingQ = activeRun.pendingQuestion();
        const statusParts: string[] = [];
        if (useDocProgress && lp) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${lp.stage}, action="${lp.action}", round=${lp.reworkRound}/${lp.maxReworkRounds}, elapsedMs=${lp.elapsedMs}.`,
          );
        } else if (hb) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${hb.stage}, action="${hb.action}", round=${hb.reworkRound ?? 1}/${hb.maxReworkRounds}, elapsedMs=${hb.elapsedMs}.`,
          );
        } else {
          statusParts.push(
            `[Live Background Subagent Status]: change="${activeRun.changeSlug}" is actively running (subagentId=${activeRun.subagentId ?? activeRun.subagentConversationId}).`,
          );
        }
        if (pendingQ) {
          statusParts.push(
            `[Parked ask_bot Question Awaiting reply_subagent (questionId=${pendingQ.questionId})]: "${pendingQ.question}"`,
          );
        }
        statusParts.push(
          senderAuthorizedForTaskEdits
            ? '[Sender Authorization]: Authorized task requester / Maintainer (may answer via reply_subagent, or update changes/<slug>/ and guide live Coder via steer_subagent without killing or rolling back Code worktree).'
            : '[Sender Authorization]: Read-only group Member (may ask progress questions ONLY; do NOT modify files or call reply_subagent / steer_subagent / async spawn_subagent).',
        );
        activeRunStatusNote = statusParts.join('\n');
      }

      // 3. First-time Maintainer onboarding provisioning & empty-repo vs Legacy Spec Bootstrap branching.
      let provisionedWorkspace: ProvisionedProjectWorkspace | undefined;
      let onboardingMode: 'empty_repo_grill' | 'legacy_bootstrap' | null =
        currentWorkflow?.onboardingMode ?? null;
      let legacyProbeSummary: LegacyRepoModuleSummaryJson | null =
        currentWorkflow?.legacyProbeSummary ?? null;

      if (!projectConfig.initialized && senderIsMaintainer && !currentWorkflow?.workspaceProvisioned) {
        if (this.options.worktreePort.provisionInitialWorkspace) {
          provisionedWorkspace = await this.options.worktreePort.provisionInitialWorkspace(
            projectConfig.id,
          );
          if (provisionedWorkspace.specWorktreePath && !session.currentSpecWorktreePath) {
            session.currentSpecWorktreePath = provisionedWorkspace.specWorktreePath;
          }
        }

        const repoEmpty = this.options.worktreePort.isTargetRepoEmpty
          ? await this.options.worktreePort.isTargetRepoEmpty(projectConfig.repoPath)
          : true;

        if (repoEmpty) {
          onboardingMode = 'empty_repo_grill';
        } else {
          onboardingMode = 'legacy_bootstrap';
          await session.currentOnToolStep?.('Probing pre-existing repository modules...');
          const probed = await this.legacyBootstrapSkill.probeRepository(
            projectConfig.repoPath,
            this.options.bashExecutor,
            projectConfig.id,
          );
          legacyProbeSummary = toJsonProbeSummary(probed);
        }
      }

      // Commit durable workflow state update in pi-durable BEFORE running the turn.
      const committedWorkflow = await session.conversation.commit(async (tx) => {
        const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
        doc.projectId = projectConfig.id;
        doc.threadId = threadId;
        if (!doc.requesterId) {
          doc.requesterId = senderId;
        }
        if (input.changeSlug) {
          doc.changeSlug = input.changeSlug;
        }
        if (session.currentSpecWorktreePath) {
          doc.specWorktreePath = session.currentSpecWorktreePath;
        }
        if (session.currentCodeWorktreePath) {
          doc.codeWorktreePath = session.currentCodeWorktreePath;
        }
        doc.sandboxStage = resolvedSandboxStage;
        if (resolvedSandboxStage !== 'pre_gate_1') {
          doc.gate1Approved = true;
        }
        if (!projectConfig.initialized) {
          doc.stage = 'initializing';
          doc.sandboxStage = 'pre_gate_1';
        }
        if (onboardingMode !== null) {
          doc.onboardingMode = onboardingMode;
        }
        if (legacyProbeSummary !== null) {
          doc.legacyProbeSummary = legacyProbeSummary;
        }
        if (provisionedWorkspace || !projectConfig.initialized) {
          doc.workspaceProvisioned = true;
        }
        doc.turnCount += 1;
        return cloneWorkflowDocState(doc);
      }, BACKGROUND_CONTEXT);
      currentWorkflow = committedWorkflow;

      // 4. If Legacy Spec Bootstrap Skill provides a custom handleInterviewTurn hook, invoke it and persist entries durably.
      if (
        !projectConfig.initialized &&
        onboardingMode === 'legacy_bootstrap' &&
        this.legacyBootstrapSkill.handleInterviewTurn &&
        legacyProbeSummary !== null
      ) {
        const hookTurn = await this.legacyBootstrapSkill.handleInterviewTurn({
          projectId: projectConfig.id,
          threadId,
          maintainerId: senderId,
          repoPath: projectConfig.repoPath,
          specWorktreePath: session.currentSpecWorktreePath,
          messageText,
          probeSummary: legacyProbeSummary,
        });

        if (hookTurn.updatedGrillMarkdown && session.currentSpecWorktreePath) {
          const grillPath = path.join(session.currentSpecWorktreePath, 'grill.md');
          await fs.mkdir(path.dirname(grillPath), { recursive: true });
          await fs.writeFile(grillPath, hookTurn.updatedGrillMarkdown, 'utf8');
        }

        await session.conversation.submit(
          {
            type: 'write',
            entry: {
              kind: 'specovo.legacy-bootstrap.turn',
              data: {
                maintainerId: senderId,
                messageText,
                replyText: hookTurn.replyText,
                converged: hookTurn.converged,
              },
            },
          },
          BACKGROUND_CONTEXT,
        );

        this.armIdleHibernationTimer(session);
        const qCount = countInterviewQuestions(hookTurn.replyText);
        if (!input.allowBatchQuestions && qCount > 1) {
          throw new AgentRuntimeError(
            'INVALID_AUDIT_VERDICT',
            `Legacy Spec Bootstrap Skill reply emitted ${qCount} structured question blocks in one turn; must ask strictly 1 question at a time`,
          );
        }

        return {
          status: 'answered',
          replyText: hookTurn.replyText,
          conversationId: String(session.conversation.id),
          durableDir: session.durableDir,
          wokeFromHibernation,
          provisionedWorkspace,
          onboardingMode,
          conclusionFirst: inspectConclusionFirstReply(hookTurn.replyText),
          interviewQuestionCount: qCount,
          workflowState: committedWorkflow,
        };
      }

      // 5. Build lean system prompt (workflow skills come from `createPiSkillsExtension` `<available_skills>`).
      const legacyCustomSection =
        onboardingMode === 'legacy_bootstrap' &&
        legacyProbeSummary !== null &&
        this.legacyBootstrapSkill.buildSystemPromptSection
          ? this.legacyBootstrapSkill.buildSystemPromptSection(legacyProbeSummary)
          : undefined;

      const liveHb = activeRun?.latestHeartbeat();
      const docLp = committedWorkflow.liveProgress;
      const preferDocLp = Boolean(docLp && (!liveHb || docLp.updatedAt >= liveHb.timestamp));
      const liveProgressForPrompt =
        preferDocLp && docLp
          ? {
              stage: docLp.stage,
              action: docLp.action,
              reworkRound: docLp.reworkRound,
              maxReworkRounds: docLp.maxReworkRounds,
              elapsedMs: docLp.elapsedMs,
            }
          : liveHb
            ? {
                stage: liveHb.stage,
                action: liveHb.action,
                reworkRound: liveHb.reworkRound,
                maxReworkRounds: liveHb.maxReworkRounds,
                elapsedMs: liveHb.elapsedMs,
              }
            : undefined;
      const pendingQ =
        activeRun?.pendingQuestion() ?? committedWorkflow.pendingSubagentQuestion ?? undefined;

      const cliSkillsDirPath = path.join(path.resolve(this.options.specovoHome), 'skills', 'cli');
      const launchHints =
        resolvedSandboxStage === 'post_gate_1' || resolvedSandboxStage === 'post_gate_2_sync'
          ? this.resolveLaunchHintsForPrompt({
              projectConfig,
              changeSlug: committedWorkflow.changeSlug ?? undefined,
              specWorktreePath: session.currentSpecWorktreePath,
              codeWorktreePath: session.currentCodeWorktreePath,
              artifactsDirPath: session.currentArtifactsDirPath,
              cliSkillsDirPath,
              coderPresetOverride: input.coderPresetOverride,
              reviewerPresetOverride: input.reviewerPresetOverride,
            })
          : {};

      session.currentSystemPrompt = buildOrchestratorSystemPrompt({
        projectId: projectConfig.id,
        threadId,
        baseBranch: projectConfig.baseBranch,
        initialized: projectConfig.initialized,
        onboardingMode: onboardingMode ?? undefined,
        legacyProbeSummary: legacyProbeSummary ?? undefined,
        legacyCustomSection,
        activeChangeSlug: committedWorkflow.changeSlug ?? undefined,
        specWorktreePath: session.currentSpecWorktreePath,
        codeWorktreePath: session.currentCodeWorktreePath,
        artifactsDirPath: session.currentArtifactsDirPath,
        cliSkillsDirPath,
        sandboxStage: resolvedSandboxStage,
        ...launchHints,
        maxReworkRounds: this.getGlobalConfig().orchestrator.maxReworkRounds ?? 3,
        ...(liveProgressForPrompt ? { liveProgress: liveProgressForPrompt } : {}),
        ...(pendingQ
          ? {
              pendingSubagentQuestion: {
                questionId: pendingQ.questionId,
                question: pendingQ.question,
                ...(pendingQ.contextSummary ? { contextSummary: pendingQ.contextSummary } : {}),
                ...(pendingQ.sessionName ? { sessionName: pendingQ.sessionName } : {}),
              },
            }
          : {}),
      });

      const turnRuntimeOpts = resolveOrchestratorRuntimeOptions(
        this.getGlobalConfig().orchestrator,
      );
      await session.conversation.configure(
        {
          model: this.resolveOrchestratorModelRef(),
          thinkingLevel: turnRuntimeOpts.thinkingLevel ?? null,
          ...(turnRuntimeOpts.maxTurns !== undefined ? { maxTurns: turnRuntimeOpts.maxTurns } : {}),
          cwd: session.currentSpecWorktreePath ?? projectConfig.repoPath,
        },
        BACKGROUND_CONTEXT,
      );

      const effectiveContent = activeRunStatusNote
        ? `${activeRunStatusNote}\n\n${messageText}`
        : messageText;

      const baseCtx = input.context ?? BACKGROUND_CONTEXT;
      const turnCtx = input.signal ? withAbortSignal(input.signal, baseCtx) : baseCtx;

      const submission = await session.conversation.submit(
        {
          type: 'input',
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
        },
        turnCtx,
      );

      const settled = await submission.wait(turnCtx);
      if (settled.status !== 'done' || settled.type !== 'input') {
        this.armIdleHibernationTimer(session);
        throw new Error(
          `Orchestrator turn settled without answer (settled=${JSON.stringify(settled)})`,
        );
      }

      const assistantEntry = await session.conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const assistantMsg = assistantEntry?.model?.[0];
      const replyText = assistantMsg ? contentText(assistantMsg.content).trim() : '';
      assert.ok(replyText.length >= 0);

      const latestWorkflow = await session.harness.snapshot(
        ThreadWorkflowDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );

      if (
        resolvedSandboxStage === 'post_gate_1' &&
        session.currentSpecWorktreePath &&
        session.currentChangeSlug &&
        (await isGitRepository(session.currentSpecWorktreePath))
      ) {
        await checkPreSyncSpecImmutability({
          specWorktreePath: session.currentSpecWorktreePath,
          baseBranch: projectConfig.baseBranch,
          restoreOnViolation: true,
        });
        const postTurnHead = (await getRefSha(session.currentSpecWorktreePath, 'HEAD')) ?? undefined;
        if (postTurnHead && postTurnHead !== session.currentApprovedSpecCommitSha) {
          session.currentApprovedSpecCommitSha = postTurnHead;
          session.turnUpdatedSpecCommitSha = postTurnHead;
          await this.approvedSpecCommitRecorder?.({
            projectId: projectConfig.id,
            changeSlug: session.currentChangeSlug,
            commitSha: postTurnHead,
          });
        }
      }

      this.armIdleHibernationTimer(session);

      return {
        status: session.turnDeniedUnauthorizedEdit ? 'unauthorized_mid_task_edit' : 'answered',
        replyText,
        conversationId: String(session.conversation.id),
        durableDir: session.durableDir,
        wokeFromHibernation,
        provisionedWorkspace,
        onboardingMode: onboardingMode ?? undefined,
        ...(session.turnRepliedSubagent ? { repliedSubagent: true } : {}),
        ...(session.turnSteeredSubagent ? { steeredSubagent: true } : {}),
        ...(session.turnSpawnedAsyncSubagentId
          ? { spawnedAsyncSubagentId: session.turnSpawnedAsyncSubagentId }
          : {}),
        ...(session.turnUpdatedSpecCommitSha
          ? { updatedSpecCommitSha: session.turnUpdatedSpecCommitSha }
          : {}),
        conclusionFirst: inspectConclusionFirstReply(replyText),
        interviewQuestionCount: countInterviewQuestions(replyText),
        workflowState: latestWorkflow,
      };
    } finally {
      session.currentOnToolStep = undefined;
    }
  }
}

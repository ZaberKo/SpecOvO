import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import {
  contentText,
  ModelsError,
  type AnyModel,
  type Api,
  type AuthOperationOptions,
  type Context as AiContext,
  type Model,
  type Models,
  type ModelsApiStreamOptions,
  type Provider,
} from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  LiveDoc,
  ToolTask,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  hook,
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
  extractTurnEventObserver,
  formatToolBlock,
  type DisplayPathRoots,
  type StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import {
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import {
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
  SpecovoStore,
  loadSpecovoDotEnv,
  resolveEffectiveConfigFromLayers,
  type Config,
  type DevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
  type RuntimeDevelopmentOverrides,
  type WorkflowState,
  type WorkflowCompactionSettings,
} from '../storage/index.js';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import {
  buildOrchestratorSystemPrompt,
  countInterviewQuestions,
  inspectConclusionFirstReply,
  type ConclusionFirstInspection,
  type InterruptedSubagentSummary,
} from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  SendMessageParametersSchema,
  ThreadSubagentController,
  ensurePlatformSkillsStaged,
  extractToolResultText,
  withStreamingTextObserver,
  withStreamingTurnObserver,
  type GenericSubagentResult,
  type PendingSubagentQuestion,
  type SubagentRuntimeLaunchContext,
} from './subagents.js';
import {
  AgentRuntimeError,
  resolveThreadDurableDirectory,
  type AsyncSubagentCompletionEvent,
  type ChangeLifecycleStage,
  type GlobalAgentConfig,
  type LegacyRepoModuleSummary,
  type LegacySpecBootstrapSkillHook,
  type MailboxDelivery,
  type MailboxWakeEvent,
  type OrchestratorModelConfig,
  type OrchestratorThinkingLevel,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ProvisionedProjectWorkspace,
  type SandboxCeilingStage,
  type SandboxedBashExecutor,
  type SubagentRecord,
  type WorktreeLifecyclePort,
} from './types.js';

export { withStreamingTextObserver, withStreamingTurnObserver };

const ORCHESTRATOR_ALLOWED_SKILL_SET: ReadonlySet<string> = new Set(
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
);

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
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
}

/**
 * Resolves `workflow.{orchestrator,subagent}` (`thinkingLevel`, `maxTurns`, `stream`,
 * `retry`, `compaction`, plus optional legacy `parameters`) into concrete `pi-durable`
 * conversation & `HarnessSettings` options.
 */
export function resolveWorkflowRoleRuntimeOptions(
  cfg: OrchestratorModelConfig | ResolvedWorkflowRoleConfig,
): ResolvedOrchestratorRuntimeOptions {
  const params = cfg.parameters;
  let thinkingLevel: OrchestratorThinkingLevel | undefined = cfg.thinkingLevel;
  if (!thinkingLevel && typeof params?.thinkingLevel === 'string') {
    const candidate = params.thinkingLevel.trim().toLowerCase() as OrchestratorThinkingLevel;
    if (VALID_THINKING_LEVELS.has(candidate)) {
      thinkingLevel = candidate;
    }
  }

  let maxTurns: number | undefined = cfg.maxTurns;
  if (
    maxTurns === undefined &&
    typeof params?.maxTurns === 'number' &&
    Number.isInteger(params.maxTurns) &&
    params.maxTurns >= 1
  ) {
    maxTurns = params.maxTurns;
  }

  const stream: ConversationStreamOptions = cfg.stream ? { ...cfg.stream } : {};
  if (
    stream.timeoutMs === undefined &&
    typeof params?.timeoutMs === 'number' &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
  ) {
    stream.timeoutMs = Math.floor(params.timeoutMs);
  }
  if (
    stream.maxRetries === undefined &&
    typeof params?.maxRetries === 'number' &&
    Number.isInteger(params.maxRetries) &&
    params.maxRetries >= 0
  ) {
    stream.maxRetries = params.maxRetries;
  }
  if (
    stream.maxRetryDelayMs === undefined &&
    typeof params?.maxRetryDelayMs === 'number' &&
    Number.isFinite(params.maxRetryDelayMs) &&
    params.maxRetryDelayMs > 0
  ) {
    stream.maxRetryDelayMs = Math.floor(params.maxRetryDelayMs);
  }
  if (
    stream.cacheRetention === undefined &&
    typeof params?.cacheRetention === 'string' &&
    VALID_CACHE_RETENTIONS.has(params.cacheRetention as 'none' | 'short' | 'long')
  ) {
    stream.cacheRetention = params.cacheRetention as 'none' | 'short' | 'long';
  }
  if (
    stream.transport === undefined &&
    typeof params?.transport === 'string' &&
    VALID_TRANSPORTS.has(
      params.transport as 'sse' | 'websocket' | 'websocket-cached' | 'auto',
    )
  ) {
    stream.transport = params.transport as 'sse' | 'websocket' | 'websocket-cached' | 'auto';
  }

  const hasStreamOptions = Object.keys(stream).length > 0;
  const harnessSettings: HarnessSettings = {
    ...(hasStreamOptions ? { stream } : {}),
    ...(cfg.retry ? { retry: cfg.retry } : {}),
    ...(cfg.compaction ? { compaction: cfg.compaction } : {}),
  };
  const hasHarnessSettings = Object.keys(harnessSettings).length > 0;

  return {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(cfg.compaction ? { compaction: cfg.compaction } : {}),
    ...(hasHarnessSettings ? { harnessSettings } : {}),
  };
}

export const resolveOrchestratorRuntimeOptions = resolveWorkflowRoleRuntimeOptions;

const SPECOVO_MODELS_META = Symbol.for('specovo.models.meta');

interface AttachedModelsMeta {
  readonly baseProviders?: ReadonlyMap<string, Provider<Api>>;
  readonly resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
}

function resolveRoleWireApi(
  parameters: ResolvedWorkflowRoleConfig['parameters'],
  fallback: Api,
): Api {
  const rawApi = typeof parameters?.api === 'string' ? parameters.api.trim().toLowerCase() : '';
  if (rawApi === 'anthropic-messages') {
    return 'anthropic-messages';
  }
  if (rawApi === 'openai-responses') {
    return 'openai-responses';
  }
  if (rawApi === 'openai-completions') {
    return 'openai-completions';
  }
  return fallback;
}

/**
 * Wraps a shared `Models` catalog in a non-mutating per-role view enforcing exact
 * `role.baseUrl` (restoring native built-in provider `baseUrl` when `role.baseUrl`
 * is unset so sibling project/role proxies never hijack un-overridden traffic),
 * per-role `role.apiKeyEnvVar` isolation (preventing same-provider credential bleed),
 * and per-role custom endpoint `parameters` (`api`, `contextWindow`, `maxTokens`, `reasoning`).
 */
export function withRoleBaseUrlModels(
  baseModels: Models,
  role: Pick<
    ResolvedWorkflowRoleConfig,
    'provider' | 'model' | 'baseUrl' | 'apiKeyEnvVar' | 'parameters'
  >,
  envOrResolver?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv),
): Models {
  const customBaseUrl = role.baseUrl?.trim().replace(/\/+$/, '') || undefined;
  const meta = (baseModels as unknown as Record<symbol, AttachedModelsMeta | undefined>)[
    SPECOVO_MODELS_META
  ];
  const nativeProvider = meta?.baseProviders?.get(role.provider);

  const resolveEnv = (): NodeJS.ProcessEnv => {
    if (envOrResolver !== undefined && typeof envOrResolver !== 'function') {
      return envOrResolver;
    }
    if (meta?.resolveEffectiveEnv) {
      return meta.resolveEffectiveEnv();
    }
    if (typeof envOrResolver === 'function') {
      return envOrResolver();
    }
    return process.env;
  };

  const resolveNativeBaseUrlForModel = (modelId: string, fallback: string): string => {
    if (!nativeProvider) {
      return fallback;
    }
    const nativeMatch = nativeProvider.getModels().find((m) => m.id === modelId);
    return nativeMatch?.baseUrl ?? nativeProvider.baseUrl ?? fallback;
  };

  const applyRoleParameters = <TApi extends Api>(
    model: Model<TApi>,
    effectiveBaseUrl: string,
  ): Model<TApi> => {
    const isCustomProvider = !nativeProvider && customBaseUrl !== undefined;
    const ctxParam = role.parameters?.contextWindow;
    const maxTokensParam = role.parameters?.maxTokens;
    const reasoningParam = role.parameters?.reasoning;
    const nextApi = isCustomProvider
      ? (resolveRoleWireApi(role.parameters, model.api) as TApi)
      : model.api;
    return {
      ...model,
      api: nextApi,
      baseUrl: effectiveBaseUrl,
      ...(typeof ctxParam === 'number' && Number.isInteger(ctxParam) && ctxParam >= 1024
        ? { contextWindow: ctxParam }
        : {}),
      ...(typeof maxTokensParam === 'number' &&
      Number.isInteger(maxTokensParam) &&
      maxTokensParam >= 256
        ? { maxTokens: maxTokensParam }
        : {}),
      ...(typeof reasoningParam === 'boolean' ? { reasoning: reasoningParam } : {}),
    };
  };

  const rewriteIfTarget = <TApi extends Api>(model: Model<TApi>): Model<TApi> => {
    if (model.provider !== role.provider) {
      return model;
    }
    const effectiveBaseUrl =
      customBaseUrl ?? resolveNativeBaseUrlForModel(model.id, model.baseUrl);
    return applyRoleParameters(model, effectiveBaseUrl);
  };

  const resolveRoleApiKeyOverride = (): string | undefined => {
    const envVar = role.apiKeyEnvVar?.trim();
    if (envVar) {
      const env = resolveEnv();
      const raw = env[envVar];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return raw.trim();
      }
      if (meta) {
        throw new ModelsError(
          'auth',
          `Required secret environment variable "${envVar}" for provider "${role.provider}" is not set`,
        );
      }
      return undefined;
    }
    if (meta && !nativeProvider && customBaseUrl !== undefined) {
      return '';
    }
    return undefined;
  };

  const withScopedOptions = <TOpts extends { apiKey?: string } | undefined>(
    providerId: string,
    options: TOpts,
  ): TOpts => {
    if (providerId !== role.provider || options?.apiKey !== undefined) {
      return options;
    }
    const scopedKey = resolveRoleApiKeyOverride();
    if (scopedKey === undefined) {
      return options;
    }
    return {
      ...(options ?? {}),
      apiKey: scopedKey,
    } as TOpts;
  };

  const proxy = Object.create(baseModels) as Models;
  return Object.assign(proxy, {
    getProvider(id: string): Provider<Api> | undefined {
      const found = baseModels.getProvider(id);
      if (!found || id !== role.provider) {
        return found;
      }
      const targetUrl = customBaseUrl ?? nativeProvider?.baseUrl ?? found.baseUrl;
      return targetUrl !== undefined ? { ...found, baseUrl: targetUrl } : found;
    },
    getModel(provider: string, id: string): Model<Api> | undefined {
      const found = baseModels.getModel(provider, id);
      if (found) {
        return provider === role.provider ? rewriteIfTarget(found) : found;
      }
      if (provider === role.provider && id === role.model && customBaseUrl) {
        const template =
          nativeProvider?.getModels()[0] ?? baseModels.getModels(provider)[0];
        const fallbackApi = template?.api ?? 'openai-completions';
        const api = nativeProvider
          ? fallbackApi
          : resolveRoleWireApi(role.parameters, fallbackApi);
        return applyRoleParameters(
          {
            ...(template ? { ...template } : {}),
            id: role.model,
            name: role.model,
            api,
            provider: role.provider,
            baseUrl: customBaseUrl,
            reasoning: template?.reasoning ?? false,
            input: template?.input ?? ['text', 'image'],
            cost: template?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: template?.contextWindow ?? 128_000,
            maxTokens: template?.maxTokens ?? 16_384,
            type: 'chat',
          },
          customBaseUrl,
        );
      }
      return undefined;
    },
    getModels(provider?: string): readonly Model<Api>[] {
      const list = baseModels.getModels(provider).map((m) => rewriteIfTarget(m));
      if (
        (provider === undefined || provider === role.provider) &&
        customBaseUrl &&
        !list.some((m) => m.provider === role.provider && m.id === role.model) &&
        baseModels.getProvider(role.provider)
      ) {
        const synth = proxy.getModel(role.provider, role.model);
        if (synth) {
          list.push(synth);
        }
      }
      return list;
    },
    async checkAuth(providerId: string, options?: AuthOperationOptions) {
      if (providerId === role.provider && role.apiKeyEnvVar?.trim()) {
        options?.signal?.throwIfAborted();
        const envVar = role.apiKeyEnvVar.trim();
        const raw = resolveEnv()[envVar];
        if (typeof raw === 'string' && raw.trim().length > 0) {
          return { source: envVar, type: 'api_key' as const };
        }
        return undefined;
      }
      return baseModels.checkAuth(providerId, options);
    },
    async getAuth(
      providerOrModel: string | AnyModel,
      overrides?: Parameters<Models['getAuth']>[1],
    ) {
      const providerId =
        typeof providerOrModel === 'string' ? providerOrModel : providerOrModel.provider;
      if (providerId !== role.provider || overrides?.apiKey !== undefined) {
        return baseModels.getAuth(providerOrModel as never, overrides);
      }
      const scopedKey = resolveRoleApiKeyOverride();
      if (scopedKey === undefined) {
        return baseModels.getAuth(providerOrModel as never, overrides);
      }
      return baseModels.getAuth(providerOrModel as never, {
        ...overrides,
        apiKey: scopedKey,
      });
    },
    stream<TApi extends Api>(
      model: Model<TApi>,
      context: AiContext,
      options?: ModelsApiStreamOptions<TApi>,
    ) {
      return baseModels.stream(
        rewriteIfTarget(model),
        context,
        withScopedOptions(model.provider, options),
      );
    },
    complete<TApi extends Api>(
      model: Model<TApi>,
      context: AiContext,
      options?: ModelsApiStreamOptions<TApi>,
    ) {
      return baseModels.complete(
        rewriteIfTarget(model),
        context,
        withScopedOptions(model.provider, options),
      );
    },
    streamSimple(
      model: Model<Api>,
      context: Parameters<Models['streamSimple']>[1],
      options?: Parameters<Models['streamSimple']>[2],
    ) {
      return baseModels.streamSimple(
        rewriteIfTarget(model),
        context,
        withScopedOptions(model.provider, options),
      );
    },
    completeSimple(
      model: Model<Api>,
      context: Parameters<Models['completeSimple']>[1],
      options?: Parameters<Models['completeSimple']>[2],
    ) {
      return baseModels.completeSimple(
        rewriteIfTarget(model),
        context,
        withScopedOptions(model.provider, options),
      );
    },
  });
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
  /** Stable 6-char lowercase alphanumeric Orchestrator root ID (`^[a-z0-9]{6}$`). */
  rootId?: string;
  requesterId: string;
  stage: ChangeLifecycleStage;
  /** @deprecated 4-stage ceilings are retired; kept optional for reading older JSONL checkpoints. */
  sandboxStage?: SandboxCeilingStage;
  changeSlug: string | null;
  worktreePath?: string | null;
  /** @deprecated Legacy alias preserved when reading older JSONL checkpoints. */
  specWorktreePath?: string | null;
  /** @deprecated Legacy alias preserved when reading older JSONL checkpoints. */
  codeWorktreePath?: string | null;
  /** @deprecated Legacy onboarding field preserved for reading older JSONL checkpoints. */
  onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap' | null;
  /** @deprecated Legacy onboarding field preserved for reading older JSONL checkpoints. */
  legacyProbeSummary?: LegacyRepoModuleSummaryJson | null;
  workspaceProvisioned?: boolean;
  gate1Approved?: boolean;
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
    changeSlug: null,
    worktreePath: null,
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
    ...(doc.rootId ? { rootId: doc.rootId } : {}),
    requesterId: doc.requesterId,
    stage: doc.stage,
    changeSlug: doc.changeSlug,
    worktreePath: doc.worktreePath ?? null,
    ...(doc.sandboxStage ? { sandboxStage: doc.sandboxStage } : {}),
    ...(doc.specWorktreePath !== undefined ? { specWorktreePath: doc.specWorktreePath } : {}),
    ...(doc.codeWorktreePath !== undefined ? { codeWorktreePath: doc.codeWorktreePath } : {}),
    turnCount: doc.turnCount,
    liveProgress: doc.liveProgress ? { ...doc.liveProgress } : null,
    pendingSubagentQuestion: doc.pendingSubagentQuestion
      ? { ...doc.pendingSubagentQuestion }
      : null,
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
  readonly subagents: ThreadSubagentController;
  readonly activeTurnAbortControllers: Set<AbortController>;
  readonly pendingSteeredSubmissions: Array<Awaited<ReturnType<Conversation['submit']>>>;
  acceptingSteers: boolean;
  interruptedByStop: boolean;
  currentSystemPrompt: string;
  currentWorktreePath?: string;
  currentArtifactsDirPath?: string;
  currentChangeSlug?: string;
  currentTargetRepoPath: string;
  currentProjectConfig: ProjectAgentConfig;
  currentRuntimeOverrides?: RuntimeDevelopmentOverrides;
  currentTurnSenderId?: string;
  currentExtraBashEnv?: Readonly<Record<string, string>>;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  currentOnTextSnapshot?: (fullTextSoFar: string) => void;
  currentOnTurnEvent?: StreamingTurnEventHandler;
  turnRepliedSubagent: boolean;
  turnSteeredSubagent: boolean;
  turnSpawnedAsyncSubagentId?: string;
  turnUpdatedSpecCommitSha?: string;
  activeForegroundTurns: number;
  activeSyncSubagents: number;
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

export type MailboxWakeHandler = (event: MailboxWakeEvent) => void | Promise<void>;

export type TaskDevelopmentOverrideRecorder = (input: {
  readonly projectId: string;
  readonly threadId: string;
  readonly changeSlug?: string;
  readonly coder?: DevelopmentRoleConfig;
  readonly reviewer?: DevelopmentRoleConfig;
}) => void | Promise<void>;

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
  /** @deprecated Optional transitional hook no longer required by single-worktree Orchestrator. */
  readonly worktreePort?: WorktreeLifecyclePort;
  /** @deprecated Legacy bootstrap skill hook is retired; ignored. */
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly onApprovedSpecCommit?: ApprovedSpecCommitRecorder;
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
  readonly messageId?: string;
  readonly changeSlug?: string | null;
  /** Flattened single workflow Git worktree (`projects/<project>/worktrees/<slug>/`). */
  readonly worktreePath?: string | null;
  readonly artifactsDirPath?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly approvedSpecCommitSha?: string;
  readonly coderOverride?: DevelopmentRoleConfig;
  readonly reviewerOverride?: DevelopmentRoleConfig;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly allowBatchQuestions?: boolean;
  readonly onToolStep?: (stepDescription: string) => void | Promise<void>;
  readonly onTextSnapshot?: (fullTextSoFar: string) => void;
  readonly onTurnEvent?: StreamingTurnEventHandler;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface OrchestratorTurnResult {
  readonly status:
    | 'answered'
    | 'steered'
    | 'interrupted'
    | 'blocked_uninitialized'
    | 'unauthorized_mid_task_edit';
  readonly replyText: string;
  readonly conversationId?: string;
  readonly durableDir?: string;
  readonly wokeFromHibernation: boolean;
  /** @deprecated Legacy field retained as optional for transitional callers. */
  readonly provisionedWorkspace?: ProvisionedProjectWorkspace;
  /** @deprecated Legacy field retained as optional for transitional callers. */
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly repliedSubagent?: boolean;
  readonly steeredSubagent?: boolean;
  readonly steeredActiveTurn?: boolean;
  readonly spawnedAsyncSubagentId?: string;
  readonly updatedSpecCommitSha?: string;
  readonly recordedDevelopmentOverrides?: RuntimeDevelopmentOverrides;
  readonly conclusionFirst: ConclusionFirstInspection;
  readonly interviewQuestionCount: number;
  readonly workflowState?: Readonly<DurableThreadWorkflowState>;
}

function hasNonEmptyDevelopmentRoleOverride(
  role: DevelopmentRoleConfig | undefined,
): role is DevelopmentRoleConfig {
  return Boolean(
    role &&
      (role.harness !== undefined ||
        role.model !== undefined ||
        role.thinkingLevel !== undefined ||
        role.permission !== undefined ||
        role.args !== undefined),
  );
}

function isPathInsideDir(candidatePath: string, parentDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedParent = path.resolve(parentDir);
  if (resolvedCandidate === resolvedParent) {
    return true;
  }
  const prefix = resolvedParent.endsWith(path.sep)
    ? resolvedParent
    : `${resolvedParent}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`, installing
 * 15-skill scoped `createPiSkillsExtension` (`<available_skills>`) and exposing strictly
 * 3 symmetric Mailbox primitives (`subagent_spawn`, `send_message`, `subagent_status`)
 * alongside built-in `read`, `write`, `edit`, and per-project `bwrap`-wrapped `bash`,
 * with true-idle session eviction (`workflow.idleTimeoutMinutes`) and self-healing `cwd`
 * re-anchoring on wake/recovery.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly subagentControllers = new Map<string, ThreadSubagentController>();
  private readonly threadTurnEventObservers = new Map<string, StreamingTurnEventHandler>();
  private readonly backgroundRuns = new Map<string, BackgroundSubagentHandle>();
  private readonly activeBackgroundHandles = new Map<string, Set<BackgroundSubagentHandle>>();
  private readonly herdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly herdrStopUnsubscribers = new Map<string, () => void>();
  private readonly threadDevelopmentOverrides = new Map<string, RuntimeDevelopmentOverrides>();
  private readonly detachedThreads = new Map<string, string>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly pendingStartupUnfinishedRuns = new Set<string>();
  private readonly nowFn: () => number;
  private approvedSpecCommitRecorder?: ApprovedSpecCommitRecorder;
  private taskDevelopmentOverrideRecorder?: TaskDevelopmentOverrideRecorder;
  private asyncSubagentCompletionHandler?: AsyncSubagentCompletionHandler;
  private mailboxDeliveryHandler?: MailboxWakeHandler;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.approvedSpecCommitRecorder = options.onApprovedSpecCommit;
    this.taskDevelopmentOverrideRecorder = options.onTaskDevelopmentOverride;
    this.asyncSubagentCompletionHandler = options.onAsyncSubagentCompleted;
    this.mailboxDeliveryHandler = options.onMailboxDelivery;
  }

  /**
   * Promotes an active pre-workflow bound-group thread session into a tracked single-worktree
   * workflow in-place (invoked immediately when `specovo-bot start <workflow-slug>` succeeds).
   */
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
      this.threadDevelopmentOverrides.delete(key);
      return;
    }
    if (session.currentChangeSlug !== changeSlug) {
      this.threadDevelopmentOverrides.delete(key);
      session.currentRuntimeOverrides = undefined;
    }
    const resolvedWorktree = path.resolve(worktreePath);
    session.currentChangeSlug = changeSlug;
    session.currentWorktreePath = resolvedWorktree;
    session.currentArtifactsDirPath = path.join(
      path.resolve(this.options.specovoHome),
      'projects',
      projectId,
      'artifacts',
      changeSlug,
    );
    void session.conversation
      .configure({ cwd: resolvedWorktree }, BACKGROUND_CONTEXT)
      .catch(() => undefined);
  }

  /**
   * Cleanly detaches a completed/abandoned workflow from its persistent Feishu thread session
   * while preserving 100% of the conversation history so the same thread can host 0..N
   * sequential workflows without leaking worktree `cwd` or per-workflow development overrides.
   */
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

    this.threadDevelopmentOverrides.delete(key);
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

    try {
      await session.conversation.commit(async (tx) => {
        const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
        doc.changeSlug = null;
        doc.worktreePath = null;
        doc.codeWorktreePath = null;
        doc.specWorktreePath = null;
        doc.liveProgress = null;
        doc.pendingSubagentQuestion = null;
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

  public setApprovedSpecCommitRecorder(
    recorder: ApprovedSpecCommitRecorder | undefined,
  ): void {
    this.approvedSpecCommitRecorder = recorder;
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

  /**
   * Registers a live `StreamingTurnEventHandler` observer for a thread so an active
   * `StreamingReplyCardSession` receives BOTH `Orchestrator`'s own `StreamingTurnEvent`s
   * and every running `Subagent`'s nested events (`thinking_*`, `tool_*`, `text_*`,
   * `subagent_start`, `subagent_end`).
   */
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
    return this.activeSessions.get(key)?.subagents.rootId ?? this.subagentControllers.get(key)?.rootId;
  }

  public getThreadSubagentStatuses(projectId: string, threadId: string): SubagentRecord[] {
    const key = this.sessionKey(projectId, threadId);
    const controller = this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    return controller ? controller.status() : [];
  }

  public isOrchestratorTurnRunning(projectId: string, threadId: string): boolean {
    const session = this.activeSessions.get(this.sessionKey(projectId, threadId));
    return Boolean(session && session.activeForegroundTurns > 0);
  }

  public hasRunningSubagents(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const controller = this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    if (controller?.hasRunning()) {
      return true;
    }
    const bgSet = this.activeBackgroundHandles.get(key);
    if (bgSet && bgSet.size > 0) {
      for (const handle of bgSet) {
        if (handle.isRunning()) {
          return true;
        }
      }
      return true;
    }
    return false;
  }

  public hasPendingMailboxDeliveries(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const controller = this.activeSessions.get(key)?.subagents ?? this.subagentControllers.get(key);
    return Boolean(controller?.hasPendingDeliveries());
  }

  public isThreadQuiescent(projectId: string, threadId: string): boolean {
    return (
      !this.isOrchestratorTurnRunning(projectId, threadId) &&
      !this.hasRunningSubagents(projectId, threadId) &&
      !this.hasPendingMailboxDeliveries(projectId, threadId)
    );
  }

  /**
   * Steers an active in-flight `Orchestrator` turn with a new user message (`whenBusy: 'steer'`).
   * Returns `true` if delivered into the running turn, `false` if no turn is currently running.
   */
  public async steerActiveTurn(
    projectId: string,
    threadId: string,
    text: string,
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
          content: text,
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
   * Non-destructive `[ Stop ]` interrupt: aborts any in-flight `Orchestrator` turn and
   * aborts any `running` `Subagent`s for that thread into `status = 'interrupted'`
   * (NEVER `'stopped'`, and NEVER disposing `Herdr`), so a later `send_message` seamlessly
   * resumes the `interrupted` `Subagent`.
   */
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

  /**
   * Permanently stops (`status = 'stopped'`) all subagents belonging to a finished or abandoned
   * workflow and clears pending mailbox deliveries from them while preserving JSONL history on disk.
   */
  public async stopWorkflowSubagents(projectId: string, threadId: string): Promise<void> {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    let controller = session?.subagents ?? this.subagentControllers.get(key);
    if (!controller) {
      const durableDir = resolveThreadDurableDirectory(this.options.specovoHome, projectId, threadId);
      const registryPath = path.join(durableDir, 'subagents', 'registry.json');
      if (fsSync.existsSync(registryPath)) {
        controller = this.getOrCreateSubagentController(projectId, threadId, durableDir);
      }
    }
    if (controller) {
      await controller.stopAll();
    }

    const bgSet = this.activeBackgroundHandles.get(key);
    if (bgSet && bgSet.size > 0) {
      const handles = [...bgSet];
      bgSet.clear();
      this.activeBackgroundHandles.delete(key);
      this.backgroundRuns.delete(key);
      await Promise.allSettled(handles.map((h) => h.cancel()));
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

  private readProjectOverrideConfig(projectId: string): Config | undefined {
    if (this.options.projectOverrideConfig) {
      return this.options.projectOverrideConfig(projectId);
    }
    try {
      const overridePath = path.join(
        path.resolve(this.options.specovoHome),
        'projects',
        projectId,
        'config.jsonc',
      );
      if (fsSync.existsSync(overridePath)) {
        const store = new SpecovoStore({ homeDir: this.options.specovoHome });
        return store.readProjectOverrideConfig(projectId);
      }
    } catch {
      // Optional when standalone tests omit projects/<id>/config.jsonc.
    }
    return undefined;
  }

  private readTaskDevelopmentOverrides(
    projectId: string,
    changeSlug?: string,
  ): Pick<WorkflowState, 'coder' | 'reviewer'> | undefined {
    if (!changeSlug) {
      return undefined;
    }
    if (this.options.taskDevelopmentOverrides) {
      return this.options.taskDevelopmentOverrides(projectId, changeSlug);
    }
    try {
      const statePath = path.join(
        path.resolve(this.options.specovoHome),
        'projects',
        projectId,
        'state',
        `${changeSlug}.jsonc`,
      );
      if (fsSync.existsSync(statePath)) {
        const store = new SpecovoStore({ homeDir: this.options.specovoHome });
        const task = store.readWorkflowState(projectId, changeSlug);
        return {
          ...(task.coder ? { coder: task.coder } : {}),
          ...(task.reviewer ? { reviewer: task.reviewer } : {}),
        };
      }
    } catch {
      // Optional when standalone tests omit state/<slug>.jsonc.
    }
    return undefined;
  }

  private isWorkflowTerminalOnDisk(projectId: string, changeSlug?: string): boolean {
    if (!changeSlug) {
      return false;
    }
    try {
      const statePath = path.join(
        path.resolve(this.options.specovoHome),
        'projects',
        projectId,
        'state',
        `${changeSlug}.jsonc`,
      );
      if (!fsSync.existsSync(statePath)) {
        return false;
      }
      const store = new SpecovoStore({ homeDir: this.options.specovoHome });
      const task = store.readWorkflowState(projectId, changeSlug);
      return (
        task.stage === 'merged' ||
        task.stage === 'abandoned' ||
        task.stage === 'reverted'
      );
    } catch {
      return false;
    }
  }

  private mergeRuntimeOverrides(
    base: RuntimeDevelopmentOverrides | undefined,
    incoming: RuntimeDevelopmentOverrides | undefined,
  ): RuntimeDevelopmentOverrides | undefined {
    if (!base && !incoming) {
      return undefined;
    }
    const coder =
      base?.coder || incoming?.coder
        ? { ...(base?.coder ?? {}), ...(incoming?.coder ?? {}) }
        : undefined;
    const reviewer =
      base?.reviewer || incoming?.reviewer
        ? { ...(base?.reviewer ?? {}), ...(incoming?.reviewer ?? {}) }
        : undefined;
    if (!coder && !reviewer) {
      return undefined;
    }
    return {
      ...(coder ? { coder } : {}),
      ...(reviewer ? { reviewer } : {}),
    };
  }

  public resolveEffectiveConfigForThread(
    projectId: string,
    threadId: string,
    changeSlug?: string,
    extraOverrides?: RuntimeDevelopmentOverrides,
  ): ResolvedEffectiveConfig {
    const globalConfig = this.getGlobalConfig();
    const projectOverrideConfig = this.readProjectOverrideConfig(projectId);
    const taskState = this.readTaskDevelopmentOverrides(projectId, changeSlug);
    const threadOverrides = this.threadDevelopmentOverrides.get(
      this.sessionKey(projectId, threadId),
    );
    const runtimeOverrides = this.mergeRuntimeOverrides(threadOverrides, extraOverrides);

    return resolveEffectiveConfigFromLayers({
      globalConfig,
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      ...(taskState ? { taskState } : {}),
      ...(runtimeOverrides ? { runtimeOverrides } : {}),
    });
  }

  private async persistThreadDevelopmentOverrides(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly coder?: DevelopmentRoleConfig;
    readonly reviewer?: DevelopmentRoleConfig;
  }): Promise<RuntimeDevelopmentOverrides | undefined> {
    const cleanCoder = hasNonEmptyDevelopmentRoleOverride(input.coder) ? input.coder : undefined;
    const cleanReviewer = hasNonEmptyDevelopmentRoleOverride(input.reviewer)
      ? input.reviewer
      : undefined;
    if (!cleanCoder && !cleanReviewer) {
      return undefined;
    }
    const key = this.sessionKey(input.projectId, input.threadId);
    const merged = this.mergeRuntimeOverrides(this.threadDevelopmentOverrides.get(key), {
      ...(cleanCoder ? { coder: cleanCoder } : {}),
      ...(cleanReviewer ? { reviewer: cleanReviewer } : {}),
    });
    if (merged) {
      this.threadDevelopmentOverrides.set(key, merged);
    }

    if (this.taskDevelopmentOverrideRecorder) {
      await this.taskDevelopmentOverrideRecorder({
        projectId: input.projectId,
        threadId: input.threadId,
        ...(input.changeSlug ? { changeSlug: input.changeSlug } : {}),
        ...(merged?.coder ? { coder: merged.coder } : {}),
        ...(merged?.reviewer ? { reviewer: merged.reviewer } : {}),
      });
    } else if (input.changeSlug) {
      try {
        const statePath = path.join(
          path.resolve(this.options.specovoHome),
          'projects',
          input.projectId,
          'state',
          `${input.changeSlug}.jsonc`,
        );
        if (fsSync.existsSync(statePath)) {
          const store = new SpecovoStore({ homeDir: this.options.specovoHome });
          store.updateWorkflowState(input.projectId, input.changeSlug, (current) => ({
            ...current,
            ...(merged?.coder ? { coder: { ...(current.coder ?? {}), ...merged.coder } } : {}),
            ...(merged?.reviewer
              ? { reviewer: { ...(current.reviewer ?? {}), ...merged.reviewer } }
              : {}),
            updatedAt: new Date(this.nowFn()).toISOString(),
          }));
        }
      } catch {
        // Non-fatal in standalone unit tests without state/<slug>.jsonc.
      }
    }
    return merged;
  }

  public isThreadActiveInMemory(projectId: string, threadId: string): boolean {
    return this.activeSessions.has(this.sessionKey(projectId, threadId));
  }

  public isThreadHibernated(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    return !this.activeSessions.has(key) && this.hibernatedThreads.has(key);
  }

  /**
   * Returns `true` whenever a thread has an active foreground turn, active sync/async `Subagent`,
   * pending Mailbox deliveries, or running attached `Herdr` daemon. A session is eligible for
   * true-idle eviction ONLY when `isThreadBusy(...) === false`.
   */
  public isThreadBusy(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (session && (session.activeForegroundTurns > 0 || session.activeSyncSubagents > 0)) {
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

  public attachBackgroundSubagent(
    projectId: string,
    threadId: string,
    handle: BackgroundSubagentHandle,
    options?: { readonly notifyOnCompletion?: boolean },
  ): void {
    const key = this.sessionKey(projectId, threadId);
    this.backgroundRuns.set(key, handle);
    let bgSet = this.activeBackgroundHandles.get(key);
    if (!bgSet) {
      bgSet = new Set();
      this.activeBackgroundHandles.set(key, bgSet);
    }
    bgSet.add(handle);

    // Cancel any pending idle eviction countdown immediately while the background run is active.
    const activeSession = this.activeSessions.get(key);
    if (activeSession) {
      this.cancelIdleHibernationTimer(activeSession);
    }

    const attachedAt = this.nowFn();
    const shouldNotify = options?.notifyOnCompletion === true;

    const cleanupHandle = (): void => {
      if (this.backgroundRuns.get(key) === handle) {
        this.backgroundRuns.delete(key);
      }
      const set = this.activeBackgroundHandles.get(key);
      if (set) {
        set.delete(handle);
        if (set.size === 0) {
          this.activeBackgroundHandles.delete(key);
        }
      }
    };

    void handle.result
      .then(
        async (rawResult) => {
          cleanupHandle();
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
          cleanupHandle();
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
      )
      .finally(() => {
        const sessionNow = this.activeSessions.get(key);
        if (sessionNow) {
          this.maybeArmIdleHibernationTimer(sessionNow);
        }
      });
  }

  public getActiveBackgroundSubagent(
    projectId: string,
    threadId: string,
    subagentId?: string,
  ): BackgroundSubagentHandle | undefined {
    const key = this.sessionKey(projectId, threadId);
    if (subagentId) {
      const bgSet = this.activeBackgroundHandles.get(key);
      if (bgSet) {
        for (const h of bgSet) {
          if (
            h.isRunning() &&
            (h.subagentId === subagentId || h.subagentConversationId === subagentId)
          ) {
            return h;
          }
        }
      }
      return undefined;
    }
    const handle = this.backgroundRuns.get(key);
    if (handle && handle.isRunning()) {
      return handle;
    }
    const bgSet = this.activeBackgroundHandles.get(key);
    if (bgSet) {
      for (const h of bgSet) {
        if (h.isRunning()) {
          return h;
        }
      }
    }
    return undefined;
  }

  public getActiveBackgroundRun(
    projectId: string,
    threadId: string,
  ): BackgroundSubagentHandle | undefined {
    return this.getActiveBackgroundSubagent(projectId, threadId);
  }

  private resolveIdleTimeoutMs(session: ActiveOrchestratorSession): number {
    if (this.options.idleHibernationMs !== undefined) {
      return Number.isFinite(this.options.idleHibernationMs) && this.options.idleHibernationMs > 0
        ? Math.floor(this.options.idleHibernationMs)
        : 0;
    }
    const effective = this.resolveEffectiveConfigForThread(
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

  /**
   * Hibernates a thread's `Orchestrator` session to disk under
   * `projects/<id>/durable/`, freeing in-memory `Harness` resources.
   */
  public async hibernateThread(projectId: string, threadId: string): Promise<boolean> {
    const key = this.sessionKey(projectId, threadId);
    const existing = this.activeSessions.get(key);
    if (!existing) {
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

    const runningHandles: BackgroundSubagentHandle[] = [];
    for (const set of this.activeBackgroundHandles.values()) {
      for (const h of set) {
        runningHandles.push(h);
      }
    }
    this.activeBackgroundHandles.clear();
    this.backgroundRuns.clear();
    await Promise.allSettled(runningHandles.map((h) => h.cancel()));

    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      this.cancelIdleHibernationTimer(s);
    }
    await Promise.allSettled(sessions.map((s) => s.harness.close(BACKGROUND_CONTEXT)));
  }

  /**
   * Resolves the current live flattened worktree path (`projects/<project>/worktrees/<slug>/`),
   * automatically healing stale server paths persisted in `ThreadWorkflowDoc` after cross-server migration.
   */
  private resolveLiveWorktreePath(
    projectId: string,
    explicitWorktree?: string,
    changeSlug?: string,
    docWorktree?: string | null,
  ): string | undefined {
    if (explicitWorktree && explicitWorktree.trim().length > 0) {
      return path.resolve(explicitWorktree);
    }
    const resolvedHome = path.resolve(this.options.specovoHome);
    if (changeSlug) {
      const canonicalWorktree = path.join(
        resolvedHome,
        'projects',
        projectId,
        'worktrees',
        changeSlug,
      );
      if (fsSync.existsSync(canonicalWorktree)) {
        return canonicalWorktree;
      }
    }
    if (docWorktree && docWorktree.trim().length > 0) {
      const resolvedDocWt = path.resolve(docWorktree);
      if (isPathInsideDir(resolvedDocWt, resolvedHome) && fsSync.existsSync(resolvedDocWt)) {
        return resolvedDocWt;
      }
    }
    return undefined;
  }

  /**
   * Re-opens and wakes a persisted `pi-durable` thread session from disk on daemon
   * startup without dispatching a new LLM prompt turn, dynamically re-anchoring `cwd`
   * via `conversation.configure({ cwd })` for seamless cross-server migration.
   */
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
    const explicitWorktree = input.worktreePath;
    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      input.projectConfig,
      input.threadId,
      explicitWorktree,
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

  /**
   * Inspects and consumes one-time startup crash/restart markers for an existing bound-group
   * durable thread session (aborting any half-open `pi.live.run` on open if not already opened).
   */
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
    const explicitDetach = changeSlug === null;
    const normalizedSlug = typeof changeSlug === 'string' && changeSlug.trim() ? changeSlug : undefined;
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
              this.isWorkflowTerminalOnDisk(projectConfig.name, inMemory.currentChangeSlug)) ||
            (Boolean(inMemory.currentChangeSlug) &&
              !this.getActiveBackgroundSubagent(projectConfig.name, threadId) &&
              !this.resolveLiveWorktreePath(
                projectConfig.name,
                undefined,
                inMemory.currentChangeSlug,
                inMemory.currentWorktreePath,
              ))));

      if (shouldDetachInMemory) {
        this.detachedThreads.delete(key);
        this.threadDevelopmentOverrides.delete(key);
        inMemory.currentChangeSlug = undefined;
        inMemory.currentWorktreePath = undefined;
        inMemory.currentArtifactsDirPath = undefined;
        inMemory.currentRuntimeOverrides = undefined;
      } else if (normalizedSlug) {
        this.detachedThreads.delete(key);
        if (inMemory.currentChangeSlug && inMemory.currentChangeSlug !== normalizedSlug) {
          this.threadDevelopmentOverrides.delete(key);
          inMemory.currentRuntimeOverrides = undefined;
        }
        const slugChanged = inMemory.currentChangeSlug !== normalizedSlug;
        inMemory.currentChangeSlug = normalizedSlug;
        const liveWorktree = this.resolveLiveWorktreePath(
          projectConfig.name,
          normalizedWorktree,
          inMemory.currentChangeSlug,
          slugChanged ? undefined : inMemory.currentWorktreePath,
        );
        inMemory.currentWorktreePath = liveWorktree;
        inMemory.currentArtifactsDirPath = path.join(
          path.resolve(this.options.specovoHome),
          'projects',
          projectConfig.name,
          'artifacts',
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
            path.resolve(this.options.specovoHome),
            'projects',
            projectConfig.name,
            'artifacts',
            inMemory.currentChangeSlug,
          );
        }
      }
      inMemory.currentTargetRepoPath = path.resolve(projectConfig.repoPath);
      inMemory.currentProjectConfig = projectConfig;
      inMemory.lastActiveAt = this.nowFn();
      const currentResolvedCwd = inMemory.currentWorktreePath ?? inMemory.currentTargetRepoPath;
      await inMemory.conversation.configure({ cwd: currentResolvedCwd }, BACKGROUND_CONTEXT);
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
      const resolvedHome = path.resolve(this.options.specovoHome);
      const projectMemoryPath = path.join(
        resolvedHome,
        'projects',
        projectConfig.name,
        'MEMORY.md',
      );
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
      const { workflowSkillsDir, subagentSkillsDir, developmentSkillsDir } = stagedDirs;

      const manager = this;
      const sessionBox: { ref?: ActiveOrchestratorSession } = {};
      const optionsRef = this.options;

      const commitBotSpecRevisionIfDirty = async (
        active: ActiveOrchestratorSession,
        reasonLabel: string,
      ): Promise<string | undefined> => {
        const worktree = active.currentWorktreePath;
        if (!worktree || !(await isGitRepository(worktree))) {
          return undefined;
        }
        const slug = active.currentChangeSlug;
        const specRel = fsSync.existsSync(path.join(worktree, 'spec'))
          ? 'spec'
          : slug && fsSync.existsSync(path.join(worktree, 'changes', slug))
            ? path.posix.join('changes', slug)
            : undefined;
        if (!specRel) {
          return undefined;
        }

        const statusRes = await runGit(worktree, ['status', '--porcelain', '--', specRel], {
          allowFailure: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          await runGit(worktree, ['add', '-A', '--', specRel]);
          const stagedRes = await runGit(
            worktree,
            ['diff', '--cached', '--name-only', '--', specRel],
            { allowFailure: true },
          );
          if (stagedRes.exitCode === 0 && stagedRes.stdout.trim().length > 0) {
            const commitMsg = slug ? `plan(${slug}): ${reasonLabel}` : `spec: ${reasonLabel}`;
            await runGit(worktree, ['commit', '-m', commitMsg]);
          }
        }
        const headSha = (await getRefSha(worktree, 'HEAD')) ?? undefined;
        if (headSha) {
          active.turnUpdatedSpecCommitSha = headSha;
          if (slug) {
            await this.approvedSpecCommitRecorder?.({
              projectId: active.currentProjectConfig.name,
              changeSlug: slug,
              commitSha: headSha,
            });
          }
        }
        return headSha;
      };

      const buildSubagentLaunchContext = (
        active: ActiveOrchestratorSession,
      ): SubagentRuntimeLaunchContext => {
        const activeProj = active.currentProjectConfig;
        const effectiveCfg = manager.resolveEffectiveConfigForThread(
          activeProj.name,
          threadId,
          active.currentChangeSlug,
          active.currentRuntimeOverrides,
        );
        const subagentRole = effectiveCfg.workflow.subagent;
        const subagentRuntimeOpts = resolveWorkflowRoleRuntimeOptions(subagentRole);
        const subagentModelRef: ModelRef = {
          provider: subagentRole.provider,
          modelId: subagentRole.model,
        };
        const subagentModels = withRoleBaseUrlModels(
          manager.getModels(),
          subagentRole,
          () =>
            loadSpecovoDotEnv(
              path.join(path.resolve(manager.options.specovoHome), '.env'),
              process.env,
            ),
        );
        const targetCwd = active.currentWorktreePath ?? activeProj.repoPath;
        const activeHerdr = manager.getTaskHerdrController(activeProj.name, threadId);

        return {
          projectId: activeProj.name,
          ...(activeProj.chatId ? { chatId: activeProj.chatId } : {}),
          repoPath: activeProj.repoPath,
          cwd: targetCwd,
          ...(active.currentWorktreePath ? { worktreePath: active.currentWorktreePath } : {}),
          ...(active.currentArtifactsDirPath
            ? { artifactsDirPath: active.currentArtifactsDirPath }
            : {}),
          ...(active.currentChangeSlug ? { changeSlug: active.currentChangeSlug } : {}),
          models: subagentModels,
          model: subagentModelRef,
          ...(subagentRuntimeOpts.thinkingLevel
            ? { thinkingLevel: subagentRuntimeOpts.thinkingLevel }
            : {}),
          ...(subagentRuntimeOpts.compaction
            ? { compaction: subagentRuntimeOpts.compaction }
            : {}),
          ...(subagentRuntimeOpts.harnessSettings
            ? { harnessSettings: subagentRuntimeOpts.harnessSettings }
            : {}),
          ...(subagentRuntimeOpts.maxTurns !== undefined
            ? { maxTurns: subagentRuntimeOpts.maxTurns }
            : {}),
          bashExecutor: optionsRef.bashExecutor,
          specovoHome: optionsRef.specovoHome,
          workflowSkillsDirPath: workflowSkillsDir,
          subagentSkillsDirPath: subagentSkillsDir,
          developmentSkillsDirPath: developmentSkillsDir,
          effectiveDevelopment: effectiveCfg.development,
          ...(activeHerdr ? { herdrController: activeHerdr } : {}),
          getTurnEventObserver: () =>
            manager.getEffectiveTurnEventObserver(activeProj.name, threadId),
          deliverToOrchestrator: async (
            delivery: MailboxDelivery,
            record: SubagentRecord,
            acknowledge: () => void,
            rawResult?: string,
          ): Promise<'delivered' | 'queued'> => {
            const liveSession = manager.activeSessions.get(key);
            if (
              liveSession &&
              liveSession.activeForegroundTurns > 0 &&
              liveSession.acceptingSteers
            ) {
              try {
                const steeredSub = await liveSession.conversation.submit(
                  {
                    type: 'input',
                    content: delivery.content,
                    whenBusy: 'steer',
                    whenIdle: 'reject',
                    entry: {
                      kind: 'specovo.subagent.mailbox',
                      data: {
                        deliveryId: delivery.id,
                        from: delivery.from,
                        to: delivery.to,
                        kind: delivery.kind,
                        description: delivery.description,
                      },
                    },
                  },
                  BACKGROUND_CONTEXT,
                );
                liveSession.pendingSteeredSubmissions.push(steeredSub);
                acknowledge();
                return 'delivered';
              } catch {
                // Race: Orchestrator turn finished right before steer landed; fall through to idle wake.
              }
            }

            if (!manager.mailboxDeliveryHandler && !manager.asyncSubagentCompletionHandler) {
              return 'queued';
            }

            // Acknowledge before dispatching wake callbacks so `hasPendingMailboxDeliveries()`
            // and `isThreadQuiescent()` reflect delivery immediately inside the callback, while
            // `hasActiveWakeCallbacks()` keeps `isThreadBusy()` true until async callbacks settle.
            acknowledge();
            const elapsedMs = Math.max(0, manager.nowFn() - record.startedAt);
            const resolvedSlug = delivery.changeSlug ?? liveSession?.currentChangeSlug;
            if (manager.mailboxDeliveryHandler) {
              await manager.mailboxDeliveryHandler({
                projectId: activeProj.name,
                threadId,
                rootId: active.subagents.rootId,
                ...(resolvedSlug ? { changeSlug: resolvedSlug } : {}),
                delivery,
                subagentStatus: record.status,
                elapsedMs,
              });
            }
            if (manager.asyncSubagentCompletionHandler) {
              await manager.asyncSubagentCompletionHandler({
                projectId: activeProj.name,
                threadId,
                ...(resolvedSlug ? { changeSlug: resolvedSlug } : {}),
                subagentId: delivery.from,
                label: delivery.description,
                description: delivery.description,
                deliveryId: delivery.id,
                deliveryKind: delivery.kind,
                deliveryContent: delivery.content,
                status: record.status === 'failed' ? 'error' : 'completed',
                answerText: rawResult ?? delivery.content,
                ...(record.status === 'failed'
                  ? { errorMessage: rawResult ?? delivery.content }
                  : {}),
                elapsedMs,
              });
            }
            return 'delivered';
          },
          onStateChanged: () => {
            const liveSession = manager.activeSessions.get(key);
            if (!liveSession) {
              return;
            }
            if (manager.isThreadBusy(activeProj.name, threadId)) {
              manager.cancelIdleHibernationTimer(liveSession);
            } else {
              manager.maybeArmIdleHibernationTimer(liveSession);
            }
          },
        };
      };

      const unifiedBashTool = createUnifiedBwrapBashTool({
        bashExecutor: this.options.bashExecutor,
        getExecutionTarget: () => {
          const active = sessionBox.ref;
          const activeWorktree = active?.currentWorktreePath;
          return {
            projectId: projectConfig.name,
            callerRole: 'orchestrator',
            cwd: activeWorktree ?? active?.currentTargetRepoPath ?? projectConfig.repoPath,
            changeSlug: active?.currentChangeSlug,
            ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
            ...(active?.currentExtraBashEnv ? { env: active.currentExtraBashEnv } : {}),
          };
        },
      });

      const subagentSpawnTool = defineTool({
        name: 'subagent_spawn',
        description:
          'Start one asynchronous persistent subagent in your working directory. Results and messages arrive automatically.',
        parameters: Type.Object(
          {
            description: Type.String({
              pattern: '\\S',
              description: 'Short title for this task.',
            }),
            task: Type.String({
              pattern: '\\S',
              description: 'Instructions, scope, context and expected result.',
            }),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs, api) {
          const args = rawArgs as {
            description: string;
            task: string;
          };
          const active = sessionBox.ref;
          if (!active) {
            return {
              output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
              isError: true,
            };
          }
          try {
            await commitBotSpecRevisionIfDirty(
              active,
              'commit spec before spawning subagent',
            );
            const activeHerdr = manager.getTaskHerdrController(
              active.currentProjectConfig.name,
              threadId,
            );
            if (activeHerdr && typeof activeHerdr.ensureStarted === 'function') {
              await activeHerdr.ensureStarted();
            }
            const record = await active.subagents.spawn({
              description: args.description,
              task: args.task,
              parentToolCallId: api.callId,
              runtime: buildSubagentLaunchContext(active),
            });
            active.turnSpawnedAsyncSubagentId = record.id;
            manager.cancelIdleHibernationTimer(active);
            return {
              output: [
                {
                  type: 'text',
                  text: JSON.stringify({ id: record.id, status: 'running' }),
                },
              ],
              details: {
                id: record.id,
                description: record.description,
                status: 'running',
              },
            };
          } catch (err) {
            return {
              output: [
                {
                  type: 'text',
                  text: err instanceof Error ? err.message : String(err),
                },
              ],
              isError: true,
            };
          }
        },
      });

      const sendMessageTool = defineTool({
        name: 'send_message',
        description:
          'Send a message to a direct subagent. A running subagent receives it via steer after its current step. An idle, failed, or interrupted subagent resumes its persistent conversation. Stopped subagents cannot resume.',
        parameters: SendMessageParametersSchema,
        replay: 'unsafe',
        async execute(rawArgs, api) {
          const args = rawArgs as {
            id: string;
            message: string;
          };
          const active = sessionBox.ref;
          if (!active) {
            return {
              output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
              isError: true,
            };
          }
          try {
            // Validate target child & non-stopped state before committing spec files.
            const [target] = active.subagents.status(args.id);
            if (!target) {
              throw new Error(
                `Not a direct subagent: ${args.id}. Call subagent_status without an ID to list your direct subagents.`,
              );
            }
            if (target.status === 'stopped') {
              throw new Error('Cannot message a stopped subagent.');
            }
            await commitBotSpecRevisionIfDirty(
              active,
              'commit spec before messaging subagent',
            );
            const activeHerdr = manager.getTaskHerdrController(
              active.currentProjectConfig.name,
              threadId,
            );
            if (activeHerdr && typeof activeHerdr.ensureStarted === 'function') {
              await activeHerdr.ensureStarted();
            }
            const { record, mode } = await active.subagents.sendToChild({
              id: args.id,
              message: args.message,
              parentToolCallId: api.callId,
              runtime: buildSubagentLaunchContext(active),
            });
            if (mode === 'steered') {
              active.turnSteeredSubagent = true;
            } else {
              active.turnRepliedSubagent = true;
            }
            manager.cancelIdleHibernationTimer(active);
            return {
              output: [{ type: 'text', text: `Message sent to ${args.id}.` }],
              details: {
                id: args.id,
                to: args.id,
                description: record.description,
                status: 'running',
              },
            };
          } catch (err) {
            return {
              output: [
                {
                  type: 'text',
                  text: err instanceof Error ? err.message : String(err),
                },
              ],
              isError: true,
            };
          }
        },
      });

      const subagentStatusTool = defineTool({
        name: 'subagent_status',
        description:
          'List direct subagents or inspect one by ID, including its latest result.',
        parameters: Type.Object(
          {
            id: Type.Optional(
              Type.String({
                pattern: '^[a-z0-9]{6}$',
                description: 'Six-character agent ID.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'safe',
        async execute(rawArgs) {
          const args = rawArgs as { id?: string };
          const active = sessionBox.ref;
          if (!active) {
            return {
              output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
              isError: true,
            };
          }
          try {
            const children = active.subagents.status(args.id);
            if (!args.id) {
              return {
                output: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      children.map(({ id, status, description }) => ({
                        id,
                        status,
                        description,
                      })),
                    ),
                  },
                ],
              };
            }
            const c = children[0]!;
            const lines = [
              `ID: ${c.id}`,
              `Status: ${c.status}`,
              `Description: ${c.description}`,
            ];
            if (c.result) {
              lines.push('Result:', '<result>', c.result, '</result>');
            }
            return {
              output: [{ type: 'text', text: lines.join('\n') }],
              details: {
                id: c.id,
                status: c.status,
                description: c.description,
              },
            };
          } catch (err) {
            return {
              output: [
                {
                  type: 'text',
                  text: err instanceof Error ? err.message : String(err),
                },
              ],
              isError: true,
            };
          }
        },
      });

      const toolStartTimes = new Map<string, number>();
      const buildDisplayPathRoots = (): DisplayPathRoots => {
        const active = sessionBox.ref;
        const projName = active?.currentProjectConfig.name ?? projectConfig.name;
        return {
          specovoHome: resolvedHome,
          skillsDir: path.join(resolvedHome, 'skills'),
          projectDir: path.join(resolvedHome, 'projects', projName),
          repoPath: active?.currentTargetRepoPath ?? path.resolve(projectConfig.repoPath),
          ...(active?.currentWorktreePath ? { worktreePath: active.currentWorktreePath } : {}),
        };
      };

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
          subagentSpawnTool,
          sendMessageTool,
          subagentStatusTool,
        ],
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call) => {
              if (call.parent) {
                return undefined;
              }
              toolStartTimes.set(call.id, Date.now());
              const active = sessionBox.ref;
              const pathRoots = buildDisplayPathRoots();
              const observer = manager.getEffectiveTurnEventObserver(
                active?.currentProjectConfig.name ?? projectConfig.name,
                threadId,
              );
              if (observer) {
                try {
                  await observer({
                    type: 'tool_start',
                    toolCallId: call.id,
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    pathRoots,
                  });
                } catch {
                  // Never block tool execution due to a UI observer error.
                }
              } else if (active?.currentOnToolStep) {
                try {
                  const formatted = formatToolBlock({
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    status: 'running',
                    pathRoots,
                  });
                  await active.currentOnToolStep(formatted.title);
                } catch {
                  // Never block tool execution due to a UI observer error.
                }
              }
              return undefined;
            },
            afterTool: async (call, result) => {
              if (call.parent) {
                return undefined;
              }
              const startedAt = toolStartTimes.get(call.id);
              toolStartTimes.delete(call.id);
              const durationMs =
                startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
              const active = sessionBox.ref;
              const observer = manager.getEffectiveTurnEventObserver(
                active?.currentProjectConfig.name ?? projectConfig.name,
                threadId,
              );
              if (observer) {
                try {
                  await observer({
                    type: 'tool_end',
                    toolCallId: call.id,
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    outputText: extractToolResultText(result),
                    isError: Boolean(result.isError),
                    ...(durationMs !== undefined ? { durationMs } : {}),
                    pathRoots: buildDisplayPathRoots(),
                  });
                } catch {
                  // Never alter tool execution result due to a UI observer error.
                }
              }
              return undefined;
            },
          }),
        ],
      });

      const registry = createRegistry();
      registry.install(OrchestratorExtension);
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
            const activeSlug = sessionBox.ref?.currentChangeSlug ?? normalizedSlug;
            const eff = this.resolveEffectiveConfigForThread(activeProjId, threadId, activeSlug);
            const scoped = withRoleBaseUrlModels(
              this.getModels(),
              eff.workflow.orchestrator,
              () =>
                loadSpecovoDotEnv(
                  path.join(path.resolve(this.options.specovoHome), '.env'),
                  process.env,
                ),
            );
            return withStreamingTurnObserver(
              scoped,
              () => this.getEffectiveTurnEventObserver(activeProjId, threadId),
              () => sessionBox.ref?.currentOnTextSnapshot,
            );
          },
          registry,
          settings: () => {
            const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
            const activeSlug = sessionBox.ref?.currentChangeSlug ?? normalizedSlug;
            const eff = this.resolveEffectiveConfigForThread(activeProjId, threadId, activeSlug);
            return resolveWorkflowRoleRuntimeOptions(eff.workflow.orchestrator).harnessSettings;
          },
          env: ({ cwd }) =>
            new SandboxedDurableExecutionEnv(() => {
              const active = sessionBox.ref;
              const activeRepoPath = active?.currentTargetRepoPath ?? path.resolve(projectConfig.repoPath);
              const activeWorktree = active?.currentWorktreePath;
              const effectiveCwd = activeWorktree ?? activeRepoPath ?? cwd;
              const roots = buildProjectSandboxRoots({
                specovoHome: resolvedHome,
                projectId: projectConfig.name,
                repoPath: activeRepoPath,
                worktreePath: activeWorktree,
                artifactsDirPath: active?.currentArtifactsDirPath,
                skillDirs: [workflowSkillsDir],
                cwd: effectiveCwd,
              });

              return {
                envId: `orchestrator:${projectConfig.name}:${threadId}`,
                cwd: effectiveCwd,
                projectId: projectConfig.name,
                callerRole: 'orchestrator',
                changeSlug: active?.currentChangeSlug,
                specovoHome: resolvedHome,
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

      const initialEffective = this.resolveEffectiveConfigForThread(
        projectConfig.name,
        threadId,
        normalizedSlug,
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
          cwd: initialFallbackCwd,
        },
      });
      if (existedOnDisk && !this.hibernatedThreads.has(key)) {
        const preResumeLive = await harness.snapshot(
          LiveDoc,
          conversation.id,
          BACKGROUND_CONTEXT,
        );
        const preResumeInspect = await harness.inspect(BACKGROUND_CONTEXT);
        const hadUnfinishedPiRun =
          preResumeLive?.run !== undefined ||
          preResumeInspect.tasks.length > 0 ||
          preResumeInspect.submissions.length > 0;
        if (hadUnfinishedPiRun) {
          this.pendingStartupUnfinishedRuns.add(key);
          await conversation.abort(BACKGROUND_CONTEXT, { background: true });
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
        this.threadDevelopmentOverrides.delete(key);
        resolvedSlug = undefined;
        liveWorktree = undefined;
      } else if (normalizedSlug) {
        this.detachedThreads.delete(key);
        if (docSlug && docSlug !== normalizedSlug) {
          this.threadDevelopmentOverrides.delete(key);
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
          (Boolean(docSlug) && this.isWorkflowTerminalOnDisk(projectConfig.name, docSlug)) ||
          (Boolean(docSlug) && !normalizedWorktree && !candidateLiveWorktree);
        if (shouldDetachOnWake) {
          this.detachedThreads.delete(key);
          this.threadDevelopmentOverrides.delete(key);
          resolvedSlug = undefined;
          liveWorktree = undefined;
        } else {
          resolvedSlug = docSlug;
          liveWorktree = candidateLiveWorktree;
        }
      }
      const currentResolvedCwd = liveWorktree ?? path.resolve(projectConfig.repoPath);

      // Self-healing cross-server migration: dynamically re-anchor persisted `cwd` in
      // `doc-*.jsonl` on every session open/wake so moved SPECOVO_HOME / repoPath prefixes work immediately,
      // and clear any migrated unbound-group `instructions` so only `specovo_orchestrator_contract` applies.
      await conversation.configure(
        {
          model: { provider: initialOrch.provider, modelId: initialOrch.model },
          thinkingLevel: runtimeOpts.thinkingLevel ?? null,
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
          compaction: runtimeOpts.compaction ?? null,
          instructions: null,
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
        conversation,
        subagents,
        activeTurnAbortControllers: new Set<AbortController>(),
        pendingSteeredSubmissions: [],
        acceptingSteers: false,
        interruptedByStop: false,
        currentSystemPrompt: '',
        currentWorktreePath: liveWorktree,
        currentArtifactsDirPath: resolvedSlug
          ? path.join(resolvedHome, 'projects', projectConfig.name, 'artifacts', resolvedSlug)
          : undefined,
        currentChangeSlug: resolvedSlug,
        currentTargetRepoPath: path.resolve(projectConfig.repoPath),
        currentProjectConfig: projectConfig,
        turnRepliedSubagent: false,
        turnSteeredSubagent: false,
        activeForegroundTurns: 0,
        activeSyncSubagents: 0,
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

  /**
   * Handles an incoming `@Bot` thread intake, follow-up reply, structured approval/revision
   * wake event, or async `Subagent` completion wakeup.
   */
  public async handleThreadMessage(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const explicitWorktree = input.worktreePath;

    if (input.herdrController) {
      this.attachTaskHerdrController(projectConfig.name, threadId, input.herdrController);
    }

    // Mid-run user `steer`: if an Orchestrator turn is already running in this thread,
    // steer it cleanly instead of queuing a conflicting foreground turn.
    if (this.isOrchestratorTurnRunning(projectConfig.name, threadId)) {
      const steered = await this.steerActiveTurn(projectConfig.name, threadId, messageText, {
        senderId,
        senderName: input.senderName,
        messageId: input.messageId,
      });
      if (steered) {
        const activeSession = this.activeSessions.get(
          this.sessionKey(projectConfig.name, threadId),
        );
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
          conclusionFirst: inspectConclusionFirstReply(''),
          interviewQuestionCount: 0,
        };
      }
    }

    const activeRun = this.getActiveBackgroundSubagent(projectConfig.name, threadId);
    let activeRunStatusNote: string | undefined;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      explicitWorktree,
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
    session.currentTurnSenderId = senderId;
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
      const currentWorkflow = await session.harness.snapshot(
        ThreadWorkflowDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );

      if (activeRun && activeRun.isRunning()) {
        const hb = activeRun.latestHeartbeat();
        const lp = currentWorkflow?.liveProgress;
        const useDocProgress = Boolean(lp && (!hb || lp.updatedAt >= hb.timestamp));
        const pendingQ = activeRun.pendingQuestion();
        const statusParts: string[] = [];
        if (useDocProgress && lp) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${lp.stage}, action="${lp.action}", round=${lp.reworkRound}, elapsedMs=${lp.elapsedMs}.`,
          );
        } else if (hb) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${hb.stage}, action="${hb.action}", round=${hb.reworkRound ?? 1}, elapsedMs=${hb.elapsedMs}.`,
          );
        } else {
          statusParts.push(
            `[Live Background Subagent Status]: change="${activeRun.changeSlug}" is actively running (subagentId=${activeRun.subagentId ?? activeRun.subagentConversationId}).`,
          );
        }
        if (pendingQ) {
          statusParts.push(
            `[Pending Subagent Message (id=${pendingQ.questionId})]: "${pendingQ.question}"`,
          );
        }
        activeRunStatusNote = statusParts.join('\n');
      }

      if (
        hasNonEmptyDevelopmentRoleOverride(input.coderOverride) ||
        hasNonEmptyDevelopmentRoleOverride(input.reviewerOverride)
      ) {
        await this.persistThreadDevelopmentOverrides({
          projectId: projectConfig.name,
          threadId,
          ...(session.currentChangeSlug ? { changeSlug: session.currentChangeSlug } : {}),
          ...(input.coderOverride ? { coder: input.coderOverride } : {}),
          ...(input.reviewerOverride ? { reviewer: input.reviewerOverride } : {}),
        });
      }

      // Commit durable workflow state update in pi-durable BEFORE running the turn.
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
          doc.liveProgress = null;
          doc.pendingSubagentQuestion = null;
        }
        doc.turnCount += 1;
        return cloneWorkflowDocState(doc);
      }, BACKGROUND_CONTEXT);

      const liveHb = activeRun?.latestHeartbeat();
      const docLp = committedWorkflow.liveProgress;
      const preferDocLp = Boolean(docLp && (!liveHb || docLp.updatedAt >= liveHb.timestamp));
      const liveProgressForPrompt =
        preferDocLp && docLp
          ? {
              stage: docLp.stage,
              action: docLp.action,
              reworkRound: docLp.reworkRound,
              elapsedMs: docLp.elapsedMs,
            }
          : liveHb
            ? {
                stage: liveHb.stage,
                action: liveHb.action,
                reworkRound: liveHb.reworkRound,
                elapsedMs: liveHb.elapsedMs,
              }
            : undefined;
      const pendingQ =
        activeRun?.pendingQuestion() ?? committedWorkflow.pendingSubagentQuestion ?? undefined;

      const activeChangeSlug = session.currentChangeSlug ?? committedWorkflow.changeSlug ?? undefined;
      const effectiveConfig = this.resolveEffectiveConfigForThread(
        projectConfig.name,
        threadId,
        activeChangeSlug,
        session.currentRuntimeOverrides,
      );
      const developmentSkillsDirPath = path.join(
        path.resolve(this.options.specovoHome),
        'skills',
        'development',
      );
      const projectMemoryPath = path.join(
        path.resolve(this.options.specovoHome),
        'projects',
        projectConfig.name,
        'MEMORY.md',
      );
      let projectMemoryContent = '';
      try {
        const rawMemory = await fs.readFile(projectMemoryPath, 'utf8');
        projectMemoryContent =
          rawMemory.length > 8192 ? `${rawMemory.slice(0, 8192)}\n...(truncated)` : rawMemory;
      } catch {
        projectMemoryContent = '';
      }
      const currentRepoBranch =
        (await isGitRepository(projectConfig.repoPath))
          ? ((await getSymbolicHeadBranch(projectConfig.repoPath)) ?? undefined)
          : undefined;

      const projectScratchDirPath = path.join(
        path.resolve(this.options.specovoHome),
        'projects',
        projectConfig.name,
        'artifacts',
        'tmp',
      );

      session.currentSystemPrompt = buildOrchestratorSystemPrompt({
        projectId: projectConfig.name,
        threadId,
        ...(projectConfig.chatId ? { chatId: projectConfig.chatId } : {}),
        ...(currentRepoBranch ? { currentRepoBranch } : {}),
        repoPath: projectConfig.repoPath,
        projectMemoryPath,
        projectMemoryContent,
        projectScratchDirPath,
        activeChangeSlug,
        worktreePath: session.currentWorktreePath,
        artifactsDirPath: session.currentArtifactsDirPath,
        developmentSkillsDirPath,
        effectiveDevelopment: effectiveConfig.development,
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
        },
        BACKGROUND_CONTEXT,
      );

      // Drain any unclaimed mailbox deliveries targeting this Orchestrator's rootId.
      const queuedDeliveries = session.subagents.drainPendingForOrchestrator();
      const contentParts: string[] = [];
      if (queuedDeliveries.length > 0) {
        contentParts.push(queuedDeliveries.map((d) => d.content).join('\n\n'));
      }
      if (activeRunStatusNote) {
        contentParts.push(activeRunStatusNote);
      }
      contentParts.push(messageText);
      const effectiveContent = contentParts.join('\n\n');

      const baseCtx = input.context ?? BACKGROUND_CONTEXT;
      const submitCtx = withAbortSignal(turnAbortController.signal, baseCtx);

      session.acceptingSteers = true;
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
        submitCtx,
      );

      let settled = await submission.wait(baseCtx);
      // If a `whenBusy: "steer"` landed during the final non-tool generation, `pi-durable`
      // settles `submission` at the `final` boundary and immediately starts a continuation run
      // for the steered submission. Drain all steered submissions before releasing the turn.
      while (
        !session.interruptedByStop &&
        !turnAbortController.signal.aborted &&
        !(settled.status === 'unanswered' && settled.reason === 'aborted') &&
        session.pendingSteeredSubmissions.length > 0
      ) {
        const nextSteered = session.pendingSteeredSubmissions.shift()!;
        settled = await nextSteered.wait(baseCtx);
      }
      session.acceptingSteers = false;
      if (
        session.interruptedByStop ||
        turnAbortController.signal.aborted ||
        (settled.status === 'unanswered' && settled.reason === 'aborted')
      ) {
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
          conclusionFirst: inspectConclusionFirstReply(''),
          interviewQuestionCount: 0,
          workflowState: latestWorkflow,
        };
      }
      if (settled.status !== 'done' || settled.type !== 'input') {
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

      const recordedDevelopmentOverrides = this.threadDevelopmentOverrides.get(
        this.sessionKey(projectConfig.name, threadId),
      );

      if (
        session.currentWorktreePath &&
        session.currentChangeSlug &&
        (await isGitRepository(session.currentWorktreePath))
      ) {
        const postTurnHead = (await getRefSha(session.currentWorktreePath, 'HEAD')) ?? undefined;
        if (postTurnHead && postTurnHead !== preTurnHead) {
          session.turnUpdatedSpecCommitSha = postTurnHead;
          await this.approvedSpecCommitRecorder?.({
            projectId: projectConfig.name,
            changeSlug: session.currentChangeSlug,
            commitSha: postTurnHead,
          });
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
        replyText,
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
        conclusionFirst: inspectConclusionFirstReply(replyText),
        interviewQuestionCount: countInterviewQuestions(replyText),
        workflowState: latestWorkflow,
      };
    } finally {
      input.signal?.removeEventListener('abort', onExternalSignalAbort);
      session.acceptingSteers = false;
      session.pendingSteeredSubmissions.length = 0;
      session.activeTurnAbortControllers.delete(turnAbortController);
      session.activeForegroundTurns = Math.max(0, session.activeForegroundTurns - 1);
      session.currentOnToolStep = undefined;
      session.currentOnTextSnapshot = undefined;
      session.currentOnTurnEvent = undefined;
      this.maybeArmIdleHibernationTimer(session);
    }
  }
}

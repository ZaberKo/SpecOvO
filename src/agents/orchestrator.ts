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
  createAssistantMessageEventStream,
  ModelsError,
  type AnyModel,
  type Api,
  type AssistantMessageEventStream,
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
import { Value } from 'typebox/value';
import {
  SPEC_REPO_BRANCH,
  checkPreSyncSpecImmutability,
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import {
  DevelopmentRoleConfigSchema,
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
  ensurePlatformSkillsStaged,
  extractLastJsonFence,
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
  type ChangeLifecycleStage,
  type WorktreeLifecyclePort,
} from './types.js';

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
    // For custom non-built-in providers where `role.apiKeyEnvVar` is omitted, ensure keyless
    // empty apiKey so another role's global `apiKeyEnvVar` never bleeds across endpoints.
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

function teeStreamForTextDeltas(
  source: AssistantMessageEventStream,
  onTextSnapshot: (fullTextSoFar: string) => void,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    let sawToolCall = false;
    try {
      for await (const event of source) {
        if (event.type === 'toolcall_start') {
          sawToolCall = true;
        }
        if (event.type === 'text_delta' && !sawToolCall) {
          const partialText = contentText(event.partial.content);
          if (partialText.trim().length > 0) {
            try {
              onTextSnapshot(partialText);
            } catch {
              // Never fail LLM streaming due to a UI callback error.
            }
          }
        }
        out.push(event);
      }
      const finalMsg = await source.result().catch(() => undefined);
      out.end(finalMsg);
    } catch {
      out.end();
    }
  })();
  return out;
}

/**
 * Wraps a `Models` registry so live assistant `text_delta` snapshots (excluding raw `thinking_delta`
 * chain-of-thought and excluding tool-call turns) flow incrementally into `getOnTextSnapshot()`.
 */
export function withStreamingTextObserver(
  baseModels: Models,
  getOnTextSnapshot: () => ((fullTextSoFar: string) => void) | undefined,
): Models {
  return Object.assign(Object.create(Object.getPrototypeOf(baseModels) as object), baseModels, {
    stream<TApi extends Api>(
      model: Model<TApi>,
      context: AiContext,
      options?: ModelsApiStreamOptions<TApi>,
    ) {
      const source = baseModels.stream(model, context, options);
      const handler = getOnTextSnapshot();
      return handler ? teeStreamForTextDeltas(source, handler) : source;
    },
    streamSimple(
      model: Model<Api>,
      context: Parameters<Models['streamSimple']>[1],
      options?: Parameters<Models['streamSimple']>[2],
    ) {
      const source = baseModels.streamSimple(model, context, options);
      const handler = getOnTextSnapshot();
      return handler ? teeStreamForTextDeltas(source, handler) : source;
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
  requesterId: string;
  stage: ChangeLifecycleStage;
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
  currentRuntimeOverrides?: RuntimeDevelopmentOverrides;
  currentTurnSenderId?: string;
  currentTurnSenderIsAuthorized: boolean;
  currentTurnProjectWriteAuthorized: boolean;
  currentExtraBashEnv?: Readonly<Record<string, string>>;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  currentOnTextSnapshot?: (fullTextSoFar: string) => void;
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
  readonly worktreePort: WorktreeLifecyclePort;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly onApprovedSpecCommit?: ApprovedSpecCommitRecorder;
  readonly onTaskDevelopmentOverride?: TaskDevelopmentOverrideRecorder;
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
  readonly coderOverride?: DevelopmentRoleConfig;
  readonly reviewerOverride?: DevelopmentRoleConfig;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly allowBatchQuestions?: boolean;
  readonly onToolStep?: (stepDescription: string) => void | Promise<void>;
  readonly onTextSnapshot?: (fullTextSoFar: string) => void;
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

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`, installing
 * 15-skill scoped `createPiSkillsExtension` (`<available_skills>`) and exposing strictly
 * 3 custom inter-agent primitives (`spawn_subagent`, `reply_subagent`, `steer_subagent`)
 * alongside built-in `read`, `write`, `edit`, and `bwrap`-wrapped `bash`.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly backgroundRuns = new Map<string, BackgroundSubagentHandle>();
  private readonly herdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly threadDevelopmentOverrides = new Map<string, RuntimeDevelopmentOverrides>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly nowFn: () => number;
  private readonly legacyBootstrapSkill: LegacySpecBootstrapSkillHook;
  private approvedSpecCommitRecorder?: ApprovedSpecCommitRecorder;
  private taskDevelopmentOverrideRecorder?: TaskDevelopmentOverrideRecorder;
  private asyncSubagentCompletionHandler?: AsyncSubagentCompletionHandler;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.legacyBootstrapSkill =
      options.legacyBootstrapSkill ?? createDefaultLegacySpecBootstrapSkill();
    this.approvedSpecCommitRecorder = options.onApprovedSpecCommit;
    this.taskDevelopmentOverrideRecorder = options.onTaskDevelopmentOverride;
    this.asyncSubagentCompletionHandler = options.onAsyncSubagentCompleted;
  }

  /**
   * Promotes an active pre-workflow bound-group thread session into a tracked workflow
   * in-place (invoked immediately when `specovo-bot start <workflow-slug>` succeeds).
   */
  public promoteThreadToChange(
    projectId: string,
    threadId: string,
    changeSlug: string,
    specWorktreePath: string,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (!session) {
      return;
    }
    session.currentChangeSlug = changeSlug;
    session.currentSpecWorktreePath = specWorktreePath;
    session.currentSandboxStage = 'pre_gate_1';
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

  private getGlobalAdmins(): readonly string[] {
    if (this.options.globalAdmins) {
      return typeof this.options.globalAdmins === 'function'
        ? this.options.globalAdmins()
        : this.options.globalAdmins;
    }
    try {
      const feishuPath = path.join(path.resolve(this.options.specovoHome), 'feishu.jsonc');
      if (fsSync.existsSync(feishuPath)) {
        const store = new SpecovoStore({ homeDir: this.options.specovoHome });
        return store.readFeishuConfig().globalAdmins;
      }
    } catch {
      // Optional in standalone unit fixtures without feishu.jsonc.
    }
    return [];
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
    const key = this.sessionKey(projectConfig.name, threadId);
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
      const projectMemoryPath = path.join(
        path.resolve(this.options.specovoHome),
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
      const stagedDirs = ensurePlatformSkillsStaged(this.options.specovoHome);
      const { workflowSkillsDir, subagentSkillsDir, developmentSkillsDir } = stagedDirs;

      const manager = this;
      const sessionBox: { ref?: ActiveOrchestratorSession } = {};
      const optionsRef = this.options;
      const getActiveRunFn = (subagentId?: string): BackgroundSubagentHandle | undefined =>
        manager.getActiveBackgroundSubagent(projectConfig.name, threadId, subagentId);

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
          baseBranch: SPEC_REPO_BRANCH,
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
            projectId: active.currentProjectConfig.name,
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
            projectId: projectConfig.name,
            stage: active?.currentSandboxStage ?? 'pre_gate_1',
            callerRole: 'orchestrator',
            cwd: active?.currentSpecWorktreePath ?? projectConfig.repoPath,
            changeSlug: active?.currentChangeSlug,
            specWorktreePath: active?.currentSpecWorktreePath,
            codeWorktreePath: active?.currentCodeWorktreePath,
            projectWriteAuthorized: Boolean(active?.currentTurnProjectWriteAuthorized),
            ...(active?.currentExtraBashEnv ? { env: active.currentExtraBashEnv } : {}),
          };
        },
      });

      const spawnSubagentTool = defineTool({
        name: 'spawn_subagent',
        description:
          'Spawn a blank-context generic Subagent (read + bwrap bash + report_progress + ask_bot + 12 scoped <available_skills>). Use mode="sync" (default, readOnly=true) for read-only reconnaissance or Feishu Doc/IM reading; use mode="async" (readOnly=false in post_gate_1) for non-blocking background spec-apply/spec-verify Herdr supervision. Pass coderOverride / reviewerOverride whenever the user requested specific coding/review harnesses or models in chat.',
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
                description:
                  'Optional short label (e.g. "explore", "gate1-review", "spec-apply", "spec-verify").',
              }),
            ),
            coderOverride: Type.Optional(DevelopmentRoleConfigSchema),
            reviewerOverride: Type.Optional(DevelopmentRoleConfigSchema),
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
            coderOverride?: DevelopmentRoleConfig;
            reviewerOverride?: DevelopmentRoleConfig;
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

          if (
            active.currentTurnSenderIsAuthorized &&
            (hasNonEmptyDevelopmentRoleOverride(args.coderOverride) ||
              hasNonEmptyDevelopmentRoleOverride(args.reviewerOverride))
          ) {
            await manager.persistThreadDevelopmentOverrides({
              projectId: activeProj.name,
              threadId,
              ...(active.currentChangeSlug ? { changeSlug: active.currentChangeSlug } : {}),
              ...(args.coderOverride ? { coder: args.coderOverride } : {}),
              ...(args.reviewerOverride ? { reviewer: args.reviewerOverride } : {}),
            });
          }

          const effectiveCfg = manager.resolveEffectiveConfigForThread(
            activeProj.name,
            threadId,
            active.currentChangeSlug,
            {
              ...(active.currentRuntimeOverrides ?? {}),
              ...(args.coderOverride ? { coder: args.coderOverride } : {}),
              ...(args.reviewerOverride ? { reviewer: args.reviewerOverride } : {}),
            },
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

          const roots = [
            activeProj.repoPath,
            workflowSkillsDir,
            subagentSkillsDir,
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
            : manager.getTaskHerdrController(activeProj.name, threadId);

          if (mode === 'sync') {
            await active.currentOnToolStep?.(
              args.label
                ? `Running blank-context Subagent (${args.label})...`
                : 'Running blank-context Subagent...',
            );
            const result = await runGenericSubagent({
              projectId: activeProj.name,
              threadId,
              baseBranch: SPEC_REPO_BRANCH,
              task: args.task,
              mode: 'sync',
              readOnly: effectiveReadOnly,
              label: args.label,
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
              cwd: targetCwd,
              readableRoots: roots,
              bashExecutor: optionsRef.bashExecutor,
              specovoHome: optionsRef.specovoHome,
              workflowSkillsDirPath: workflowSkillsDir,
              subagentSkillsDirPath: subagentSkillsDir,
              developmentSkillsDirPath: developmentSkillsDir,
              effectiveDevelopment: effectiveCfg.development,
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

          const handle: GenericSubagentHandle = await startGenericSubagent({
            projectId: activeProj.name,
            threadId,
            baseBranch: SPEC_REPO_BRANCH,
            task: args.task,
            mode: 'async',
            readOnly: effectiveReadOnly,
            label: args.label,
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
            cwd: targetCwd,
            readableRoots: roots,
            bashExecutor: optionsRef.bashExecutor,
            specovoHome: optionsRef.specovoHome,
            workflowSkillsDirPath: workflowSkillsDir,
            subagentSkillsDirPath: subagentSkillsDir,
            developmentSkillsDirPath: developmentSkillsDir,
            effectiveDevelopment: effectiveCfg.development,
            artifactsDirPath: active.currentArtifactsDirPath,
            changeSlug: active.currentChangeSlug,
            specWorktreePath: active.currentSpecWorktreePath,
            codeWorktreePath: active.currentCodeWorktreePath,
            sandboxStage: effectiveReadOnly ? 'read_only' : active.currentSandboxStage,
            approvedSpecCommitSha: updatedSpecSha ?? active.currentApprovedSpecCommitSha,
            worktreePort: optionsRef.worktreePort,
            herdrController: activeHerdr,
            authorConversationId: active.conversation.id,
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

          manager.attachBackgroundSubagent(activeProj.name, threadId, handle, {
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
              output: [
                { type: 'text', text: 'No matching active background Subagent is currently running.' },
              ],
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
              output: [
                { type: 'text', text: 'No matching active background Subagent is currently running.' },
              ],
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
          filterSkill: (skill) => ORCHESTRATOR_ALLOWED_SKILL_SET.has(skill.name),
        }),
      );

      const storage = await openNodeJsonlStorage(durableDir, BACKGROUND_CONTEXT);
      const harness = await Harness.open(
        storage,
        {
          models: () => {
            const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
            const activeSlug = sessionBox.ref?.currentChangeSlug ?? changeSlug;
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
            return withStreamingTextObserver(
              scoped,
              () => sessionBox.ref?.currentOnTextSnapshot,
            );
          },
          registry,
          settings: () => {
            const activeProjId = sessionBox.ref?.currentProjectConfig.name ?? projectConfig.name;
            const activeSlug = sessionBox.ref?.currentChangeSlug ?? changeSlug;
            const eff = this.resolveEffectiveConfigForThread(activeProjId, threadId, activeSlug);
            return resolveWorkflowRoleRuntimeOptions(eff.workflow.orchestrator).harnessSettings;
          },
          env: ({ cwd }) =>
            new SandboxedDurableExecutionEnv(() => {
              const active = sessionBox.ref;
              const readableRoots = [
                projectConfig.repoPath,
                projectMemoryPath,
                workflowSkillsDir,
                active?.currentSpecWorktreePath,
                active?.currentCodeWorktreePath,
                active?.currentArtifactsDirPath,
                '/tmp',
              ].filter((p): p is string => Boolean(p));
              const writableSet = new Set<string>();
              if (active?.currentTurnProjectWriteAuthorized) {
                writableSet.add(projectMemoryPath);
                writableSet.add(projectConfig.repoPath);
              }
              if (
                (!active || active.currentTurnSenderIsAuthorized) &&
                active?.currentSandboxStage !== 'read_only'
              ) {
                if (active?.currentSpecWorktreePath) {
                  writableSet.add(active.currentSpecWorktreePath);
                }
                if (
                  active?.currentSandboxStage === 'post_gate_2_sync' &&
                  active?.currentCodeWorktreePath
                ) {
                  writableSet.add(active.currentCodeWorktreePath);
                }
              }
              const writableRoots = [...writableSet];

              return {
                envId: `orchestrator:${projectConfig.name}:${threadId}`,
                cwd: active?.currentSpecWorktreePath ?? cwd ?? projectConfig.repoPath,
                projectId: projectConfig.name,
                stage: active?.currentSandboxStage ?? 'pre_gate_1',
                callerRole: 'orchestrator',
                changeSlug: active?.currentChangeSlug,
                projectWriteAuthorized: Boolean(active?.currentTurnProjectWriteAuthorized),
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

      const initialEffective = this.resolveEffectiveConfigForThread(
        projectConfig.name,
        threadId,
        changeSlug,
      );
      const initialOrch = initialEffective.workflow.orchestrator;
      const runtimeOpts = resolveWorkflowRoleRuntimeOptions(initialOrch);

      const conversation = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: initialOrch.provider, modelId: initialOrch.model },
          ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
          ...(runtimeOpts.compaction ? { compaction: runtimeOpts.compaction } : {}),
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
        projectId: projectConfig.name,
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
        currentTurnProjectWriteAuthorized: false,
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

  /**
   * Handles an incoming `@Bot` thread intake, follow-up reply, gate wakeup, or
   * async `Subagent` completion wakeup.
   */
  public async handleThreadMessage(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const globalAdmins = this.getGlobalAdmins();
    const senderIsMaintainer = isMaintainer(projectConfig, senderId, globalAdmins);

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
      this.attachTaskHerdrController(projectConfig.name, threadId, input.herdrController);
    }

    // 2. Check active background Subagent for progress Q&A, ask_bot reply, or live steering.
    const activeRun = this.getActiveBackgroundSubagent(projectConfig.name, threadId);
    let activeRunStatusNote: string | undefined;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      input.specWorktreePath,
      input.codeWorktreePath,
      input.changeSlug,
    );
    const projectWriteAuthorized =
      projectConfig.maintainers.includes(senderId) ||
      (!projectConfig.initialized && senderIsMaintainer);
    session.currentTurnProjectWriteAuthorized = projectWriteAuthorized;
    session.currentOnToolStep = input.onToolStep;
    session.currentOnTextSnapshot = input.onTextSnapshot;
    session.turnRepliedSubagent = false;
    session.turnSteeredSubagent = false;
    session.turnDeniedUnauthorizedEdit = false;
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
        baseBranch: SPEC_REPO_BRANCH,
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
            projectConfig.name,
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
            projectConfig.name,
          );
          legacyProbeSummary = toJsonProbeSummary(probed);
        }
      }

      // Commit durable workflow state update in pi-durable BEFORE running the turn.
      const committedWorkflow = await session.conversation.commit(async (tx) => {
        const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
        doc.projectId = projectConfig.name;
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
        if (resolvedSandboxStage === 'post_gate_1' || resolvedSandboxStage === 'post_gate_2_sync') {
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
          projectId: projectConfig.name,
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

      // 5. Build lean system prompt (14 workflow + lark skills come from `createPiSkillsExtension` `<available_skills>`).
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

      const activeChangeSlug = committedWorkflow.changeSlug ?? undefined;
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

      session.currentSystemPrompt = buildOrchestratorSystemPrompt({
        projectId: projectConfig.name,
        threadId,
        ...(currentRepoBranch ? { currentRepoBranch } : {}),
        repoPath: projectConfig.repoPath,
        projectMemoryPath,
        projectMemoryContent,
        projectWriteAuthorized,
        initialized: projectConfig.initialized,
        onboardingMode: onboardingMode ?? undefined,
        legacyProbeSummary: legacyProbeSummary ?? undefined,
        legacyCustomSection,
        activeChangeSlug,
        specWorktreePath: session.currentSpecWorktreePath,
        codeWorktreePath: session.currentCodeWorktreePath,
        artifactsDirPath: session.currentArtifactsDirPath,
        developmentSkillsDirPath,
        sandboxStage: resolvedSandboxStage,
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

      const orchRole = effectiveConfig.workflow.orchestrator;
      const turnRuntimeOpts = resolveWorkflowRoleRuntimeOptions(orchRole);
      await session.conversation.configure(
        {
          model: { provider: orchRole.provider, modelId: orchRole.model },
          thinkingLevel: turnRuntimeOpts.thinkingLevel ?? null,
          ...(turnRuntimeOpts.maxTurns !== undefined ? { maxTurns: turnRuntimeOpts.maxTurns } : {}),
          compaction: turnRuntimeOpts.compaction ?? null,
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

      // Check for optional structured fenced JSON `developmentOverrides` emitted during intake turns.
      let recordedDevelopmentOverrides = this.threadDevelopmentOverrides.get(
        this.sessionKey(projectConfig.name, threadId),
      );
      if (senderAuthorizedForTaskEdits) {
        const parsedFence = extractLastJsonFence(replyText);
        if (typeof parsedFence === 'object' && parsedFence !== null && !Array.isArray(parsedFence)) {
          const rawDevOverrides = (parsedFence as { developmentOverrides?: unknown })
            .developmentOverrides;
          if (
            typeof rawDevOverrides === 'object' &&
            rawDevOverrides !== null &&
            !Array.isArray(rawDevOverrides)
          ) {
            const devObj = rawDevOverrides as { coder?: unknown; reviewer?: unknown };
            const validCoder =
              devObj.coder !== undefined && Value.Check(DevelopmentRoleConfigSchema, devObj.coder)
                ? devObj.coder
                : undefined;
            const validReviewer =
              devObj.reviewer !== undefined &&
              Value.Check(DevelopmentRoleConfigSchema, devObj.reviewer)
                ? devObj.reviewer
                : undefined;
            if (validCoder || validReviewer) {
              const persisted = await this.persistThreadDevelopmentOverrides({
                projectId: projectConfig.name,
                threadId,
                ...(activeChangeSlug ? { changeSlug: activeChangeSlug } : {}),
                ...(validCoder ? { coder: validCoder } : {}),
                ...(validReviewer ? { reviewer: validReviewer } : {}),
              });
              if (persisted) {
                recordedDevelopmentOverrides = persisted;
              }
            }
          }
        }
      }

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
          baseBranch: SPEC_REPO_BRANCH,
          restoreOnViolation: true,
        });
        const postTurnHead = (await getRefSha(session.currentSpecWorktreePath, 'HEAD')) ?? undefined;
        if (postTurnHead && postTurnHead !== session.currentApprovedSpecCommitSha) {
          session.currentApprovedSpecCommitSha = postTurnHead;
          session.turnUpdatedSpecCommitSha = postTurnHead;
          await this.approvedSpecCommitRecorder?.({
            projectId: projectConfig.name,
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
        ...(recordedDevelopmentOverrides
          ? { recordedDevelopmentOverrides }
          : {}),
        conclusionFirst: inspectConclusionFirstReply(replyText),
        interviewQuestionCount: countInterviewQuestions(replyText),
        workflowState: latestWorkflow,
      };
    } finally {
      session.currentOnToolStep = undefined;
      session.currentOnTextSnapshot = undefined;
    }
  }
}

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
  type ToolExecutionResult,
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
  type StreamingTurnEvent,
  type StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import {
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
  buildProjectSandboxRoots,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import {
  buildOrchestratorSystemPrompt,
  countInterviewQuestions,
  inspectConclusionFirstReply,
  type ConclusionFirstInspection,
} from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  ensurePlatformSkillsStaged,
  runGenericSubagent,
  startGenericSubagent,
  type GenericSubagentHandle,
  type GenericSubagentResult,
  type PendingSubagentQuestion,
} from './subagents.js';
import {
  AgentRuntimeError,
  resolveThreadDurableDirectory,
  type AsyncSubagentCompletionEvent,
  type ChangeLifecycleStage,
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

function extractToolResultText(result: ToolExecutionResult): string {
  const parts: string[] = [];
  if (Array.isArray(result.output)) {
    for (const item of result.output) {
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  const combined = parts.join('\n').trim();
  if (combined) {
    return combined;
  }
  if (Array.isArray(result.diagnostics) && result.diagnostics.length > 0) {
    return result.diagnostics
      .map((diag) => diag.message)
      .filter((msg) => typeof msg === 'string' && msg.trim().length > 0)
      .join('\n');
  }
  return '';
}

let nextStreamObserverSeq = 0;

function teeStreamForTurnEvents(
  source: AssistantMessageEventStream,
  onTurnEvent?: StreamingTurnEventHandler,
  onTextSnapshot?: (fullTextSoFar: string) => void,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const streamId = `stream_${++nextStreamObserverSeq}`;
  const thinkingStartedAt = new Map<number, number>();
  const thinkingFrozenDurationMs = new Map<number, number>();
  const freezeThinkingDurations = (): void => {
    const now = Date.now();
    for (const [idx, startedAt] of thinkingStartedAt) {
      if (!thinkingFrozenDurationMs.has(idx)) {
        thinkingFrozenDurationMs.set(idx, Math.max(0, now - startedAt));
      }
    }
  };
  const emitTurnEvent = (event: StreamingTurnEvent): void => {
    if (!onTurnEvent) {
      return;
    }
    try {
      const res = onTurnEvent(event);
      if (res && typeof (res as Promise<void>).catch === 'function') {
        void (res as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Never fail LLM streaming due to a UI callback error.
    }
  };

  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === 'thinking_start') {
          thinkingStartedAt.set(event.contentIndex, Date.now());
          thinkingFrozenDurationMs.delete(event.contentIndex);
          emitTurnEvent({
            type: 'thinking_start',
            streamId,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'thinking_delta') {
          const block = event.partial.content[event.contentIndex];
          const fullThinking =
            block && block.type === 'thinking' ? block.thinking : undefined;
          emitTurnEvent({
            type: 'thinking_delta',
            streamId,
            delta: event.delta,
            ...(fullThinking !== undefined ? { fullThinking } : {}),
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'thinking_end') {
          const startedAt = thinkingStartedAt.get(event.contentIndex);
          const frozenDurationMs = thinkingFrozenDurationMs.get(event.contentIndex);
          thinkingStartedAt.delete(event.contentIndex);
          thinkingFrozenDurationMs.delete(event.contentIndex);
          const durationMs =
            frozenDurationMs ??
            (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
          emitTurnEvent({
            type: 'thinking_end',
            streamId,
            content: event.content,
            ...(durationMs !== undefined ? { durationMs } : {}),
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'text_start') {
          freezeThinkingDurations();
          emitTurnEvent({
            type: 'text_start',
            streamId,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'text_delta') {
          freezeThinkingDurations();
          const block = event.partial.content[event.contentIndex];
          const fullText = block && block.type === 'text' ? block.text : undefined;
          emitTurnEvent({
            type: 'text_delta',
            streamId,
            delta: event.delta,
            ...(fullText !== undefined ? { fullText } : {}),
            contentIndex: event.contentIndex,
          });
          if (onTextSnapshot) {
            const partialText = contentText(event.partial.content);
            if (partialText.trim().length > 0) {
              try {
                onTextSnapshot(partialText);
              } catch {
                // Never fail LLM streaming due to a UI callback error.
              }
            }
          }
        } else if (event.type === 'text_end') {
          emitTurnEvent({
            type: 'text_end',
            streamId,
            content: event.content,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'toolcall_start' || event.type === 'toolcall_delta') {
          freezeThinkingDurations();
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
 * Wraps a `Models` registry so live assistant `thinking_*` and `text_*` events across ALL
 * rounds of a multi-round turn flow incrementally into `getOnTurnEvent()` (and optional
 * legacy `getOnTextSnapshot()`).
 */
export function withStreamingTurnObserver(
  baseModels: Models,
  getOnTurnEvent: () => StreamingTurnEventHandler | undefined,
  getOnTextSnapshot?: () => ((fullTextSoFar: string) => void) | undefined,
): Models {
  return Object.assign(Object.create(Object.getPrototypeOf(baseModels) as object), baseModels, {
    stream<TApi extends Api>(
      model: Model<TApi>,
      context: AiContext,
      options?: ModelsApiStreamOptions<TApi>,
    ) {
      const source = baseModels.stream(model, context, options);
      const turnHandler = getOnTurnEvent();
      const textHandler = getOnTextSnapshot?.();
      return turnHandler || textHandler
        ? teeStreamForTurnEvents(source, turnHandler, textHandler)
        : source;
    },
    streamSimple(
      model: Model<Api>,
      context: Parameters<Models['streamSimple']>[1],
      options?: Parameters<Models['streamSimple']>[2],
    ) {
      const source = baseModels.streamSimple(model, context, options);
      const turnHandler = getOnTurnEvent();
      const textHandler = getOnTextSnapshot?.();
      return turnHandler || textHandler
        ? teeStreamForTurnEvents(source, turnHandler, textHandler)
        : source;
    },
  });
}

/**
 * Wraps a `Models` registry so live assistant `text_delta` snapshots across all rounds
 * flow incrementally into `getOnTextSnapshot()`.
 */
export function withStreamingTextObserver(
  baseModels: Models,
  getOnTextSnapshot: () => ((fullTextSoFar: string) => void) | undefined,
): Models {
  return withStreamingTurnObserver(baseModels, () => undefined, getOnTextSnapshot);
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
  readonly onSubagentProgress?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onSubagentAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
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
  readonly status: 'answered' | 'blocked_uninitialized' | 'unauthorized_mid_task_edit';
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
 * 3 custom inter-agent primitives (`spawn_subagent`, `reply_subagent`, `steer_subagent`)
 * alongside built-in `read`, `write`, `edit`, and per-project `bwrap`-wrapped `bash`,
 * with true-idle session eviction (`workflow.idleTimeoutMinutes`) and self-healing `cwd`
 * re-anchoring on wake/recovery.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly backgroundRuns = new Map<string, BackgroundSubagentHandle>();
  private readonly activeBackgroundHandles = new Map<string, Set<BackgroundSubagentHandle>>();
  private readonly herdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly herdrStopUnsubscribers = new Map<string, () => void>();
  private readonly threadDevelopmentOverrides = new Map<string, RuntimeDevelopmentOverrides>();
  private readonly detachedThreads = new Map<string, string>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly nowFn: () => number;
  private approvedSpecCommitRecorder?: ApprovedSpecCommitRecorder;
  private taskDevelopmentOverrideRecorder?: TaskDevelopmentOverrideRecorder;
  private asyncSubagentCompletionHandler?: AsyncSubagentCompletionHandler;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.approvedSpecCommitRecorder = options.onApprovedSpecCommit;
    this.taskDevelopmentOverrideRecorder = options.onTaskDevelopmentOverride;
    this.asyncSubagentCompletionHandler = options.onAsyncSubagentCompleted;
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
   * parked `ask_bot` question, or running attached `Herdr` daemon. A session is eligible for
   * true-idle eviction ONLY when `isThreadBusy(...) === false`.
   */
  public isThreadBusy(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    const session = this.activeSessions.get(key);
    if (session && (session.activeForegroundTurns > 0 || session.activeSyncSubagents > 0)) {
      return true;
    }

    const bgSet = this.activeBackgroundHandles.get(key);
    if (bgSet && bgSet.size > 0) {
      for (const handle of bgSet) {
        if (handle.isRunning() || handle.pendingQuestion() !== undefined) {
          return true;
        }
      }
      // Keep busy until all attached handles have settled and removed themselves from the set.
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
    this.maybeArmIdleHibernationTimer(session);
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
    this.maybeArmIdleHibernationTimer(session);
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
    this.hibernatedThreads.add(key);
    await existing.harness.close(BACKGROUND_CONTEXT);
    return true;
  }

  public async closeAll(): Promise<void> {
    for (const unsub of this.herdrStopUnsubscribers.values()) {
      unsub();
    }
    this.herdrStopUnsubscribers.clear();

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
    readonly workflowState?: Readonly<DurableThreadWorkflowState>;
  }> {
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
    this.maybeArmIdleHibernationTimer(session);
    return {
      conversationId: String(session.conversation.id),
      durableDir: session.durableDir,
      wokeFromHibernation,
      resolvedCwd,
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
      const getActiveRunFn = (subagentId?: string): BackgroundSubagentHandle | undefined =>
        manager.getActiveBackgroundSubagent(projectConfig.name, threadId, subagentId);

      const commitBotSpecRevisionIfDirty = async (
        active: ActiveOrchestratorSession,
        reasonLabel: string,
      ): Promise<string | undefined> => {
        const worktree = active.currentWorktreePath;
        const slug = active.currentChangeSlug;
        if (!worktree || !slug || !(await isGitRepository(worktree))) {
          return undefined;
        }
        const nestedChangeRel = path.posix.join('spec', 'changes', slug);
        const rootChangeRel = path.posix.join('changes', slug);
        const changeRel = fsSync.existsSync(path.join(worktree, 'spec', 'changes', slug))
          ? nestedChangeRel
          : fsSync.existsSync(path.join(worktree, 'changes', slug))
            ? rootChangeRel
            : nestedChangeRel;

        const statusRes = await runGit(worktree, ['status', '--porcelain', '--', changeRel], {
          allowFailure: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          await runGit(worktree, ['add', '-A', '--', changeRel]);
          const stagedRes = await runGit(
            worktree,
            ['diff', '--cached', '--name-only', '--', changeRel],
            { allowFailure: true },
          );
          if (stagedRes.exitCode === 0 && stagedRes.stdout.trim().length > 0) {
            await runGit(worktree, [
              'commit',
              '-m',
              `plan(${slug}): ${reasonLabel}`,
            ]);
          }
        }
        const headSha = (await getRefSha(worktree, 'HEAD')) ?? undefined;
        if (headSha) {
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

      const spawnSubagentTool = defineTool({
        name: 'spawn_subagent',
        description:
          'Spawn a blank-context generic Subagent (unshackled read/write/edit + per-project bwrap bash + report_progress + ask_bot + 12 scoped <available_skills>). Use mode="sync" (default) for parallel reconnaissance or Feishu Doc/IM reading; use mode="async" for non-blocking background spec-apply/spec-verify Herdr supervision. Pass coderOverride / reviewerOverride whenever the user requested specific coding/review harnesses or models in chat.',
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
                  'Optional reconnaissance mode hint instructing Subagent not to modify tracked repository files.',
              }),
            ),
            label: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  'Optional short label (e.g. "explore", "spec-apply", "spec-verify").',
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
          const effectiveReadOnly = args.readOnly ?? false;

          if (
            hasNonEmptyDevelopmentRoleOverride(args.coderOverride) ||
            hasNonEmptyDevelopmentRoleOverride(args.reviewerOverride)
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

          const targetCwd = active.currentWorktreePath ?? activeProj.repoPath;
          const activeHerdr = manager.getTaskHerdrController(activeProj.name, threadId);

          if (mode === 'sync') {
            active.activeSyncSubagents += 1;
            manager.cancelIdleHibernationTimer(active);
            try {
              const result = await runGenericSubagent({
                projectId: activeProj.name,
                ...(activeProj.chatId ? { chatId: activeProj.chatId } : {}),
                repoPath: activeProj.repoPath,
                threadId,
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
                worktreePath: active.currentWorktreePath,
                bashExecutor: optionsRef.bashExecutor,
                specovoHome: optionsRef.specovoHome,
                workflowSkillsDirPath: workflowSkillsDir,
                subagentSkillsDirPath: subagentSkillsDir,
                developmentSkillsDirPath: developmentSkillsDir,
                effectiveDevelopment: effectiveCfg.development,
                artifactsDirPath: active.currentArtifactsDirPath,
                changeSlug: active.currentChangeSlug,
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
            } finally {
              active.activeSyncSubagents = Math.max(0, active.activeSyncSubagents - 1);
            }
          }

          // mode === 'async'
          await commitBotSpecRevisionIfDirty(
            active,
            'commit change package before spawning async subagent',
          );

          const handle: GenericSubagentHandle = await startGenericSubagent({
            projectId: activeProj.name,
            ...(activeProj.chatId ? { chatId: activeProj.chatId } : {}),
            repoPath: activeProj.repoPath,
            threadId,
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
            worktreePath: active.currentWorktreePath,
            bashExecutor: optionsRef.bashExecutor,
            specovoHome: optionsRef.specovoHome,
            workflowSkillsDirPath: workflowSkillsDir,
            subagentSkillsDirPath: subagentSkillsDir,
            developmentSkillsDirPath: developmentSkillsDir,
            effectiveDevelopment: effectiveCfg.development,
            artifactsDirPath: active.currentArtifactsDirPath,
            changeSlug: active.currentChangeSlug,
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
          'Deliver thread clarification back to a parked background Subagent (`ask_bot`) so it resumes and relays the answer into the live Herdr session.',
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
          'Steer the running background Subagent (and its live Herdr session) with incremental guidance or newly committed spec/changes/<slug>/ requirement updates without killing Herdr or rolling back the worktree.',
        parameters: Type.Object(
          {
            guidance: Type.String({
              minLength: 1,
              description:
                'Concise incremental guidance for the background Subagent / live Coder (if requirements changed, update spec/changes/<slug>/ files FIRST before calling steer_subagent).',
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
                  ? 'Committed any spec/changes/<slug>/ revision and delivered live steering guidance to background Subagent.'
                  : 'Could not steer background Subagent (run already finishing).',
              },
            ],
          };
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
          spawnSubagentTool,
          replySubagentTool,
          steerSubagentTool,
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
              if (active?.currentOnTurnEvent) {
                try {
                  await active.currentOnTurnEvent({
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
              if (active?.currentOnTurnEvent) {
                try {
                  await active.currentOnTurnEvent({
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
              () => sessionBox.ref?.currentOnTurnEvent,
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

      const sessionObj: ActiveOrchestratorSession = {
        key,
        projectId: projectConfig.name,
        threadId,
        durableDir,
        harness,
        conversation,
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

    const activeRun = this.getActiveBackgroundSubagent(projectConfig.name, threadId);
    let activeRunStatusNote: string | undefined;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      explicitWorktree,
      input.changeSlug,
    );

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
            `[Parked ask_bot Question Awaiting reply_subagent (questionId=${pendingQ.questionId})]: "${pendingQ.question}"`,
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

      session.currentSystemPrompt = buildOrchestratorSystemPrompt({
        projectId: projectConfig.name,
        threadId,
        ...(projectConfig.chatId ? { chatId: projectConfig.chatId } : {}),
        ...(currentRepoBranch ? { currentRepoBranch } : {}),
        repoPath: projectConfig.repoPath,
        projectMemoryPath,
        projectMemoryContent,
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
      session.activeForegroundTurns = Math.max(0, session.activeForegroundTurns - 1);
      session.currentOnToolStep = undefined;
      session.currentOnTextSnapshot = undefined;
      session.currentOnTurnEvent = undefined;
      this.maybeArmIdleHibernationTimer(session);
    }
  }
}

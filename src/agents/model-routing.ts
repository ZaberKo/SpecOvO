import {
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
import type {
  ConversationStreamOptions,
  HarnessSettings,
} from '@earendil-works/pi-durable';
import type {
  OrchestratorThinkingLevel,
  ResolvedWorkflowRoleConfig,
  WorkflowCompactionSettings,
  WorkflowRoleConfig,
} from './types.js';

export const SPECOVO_MODELS_META = Symbol.for('specovo.models.meta');

export interface SpecovoModelsMeta {
  readonly baseProviders?: ReadonlyMap<string, Provider<Api>>;
  readonly resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
}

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
  cfg: WorkflowRoleConfig | ResolvedWorkflowRoleConfig,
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
  const meta = (baseModels as unknown as Record<symbol, SpecovoModelsMeta | undefined>)[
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

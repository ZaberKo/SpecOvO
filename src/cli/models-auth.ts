import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createProvider,
  envApiKeyAuth,
  type Api,
  type AuthContext,
  type AuthOperationOptions,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type MutableModels,
  type Provider,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { GlobalConfig } from '../storage/schemas.js';
import type { SpecovoStore } from '../storage/store.js';

export interface CreateConfiguredModelsOptions {
  readonly store: SpecovoStore;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Optional path to a local `pi` coding-agent `auth.json` file (`~/.pi/agent/auth.json`
   * or `$PI_CODING_AGENT_DIR/auth.json`). Pass `null` to disable reading host `~/.pi` auth.
   */
  readonly piAuthPath?: string | null;
}

function resolveDefaultPiAuthPath(env: NodeJS.ProcessEnv): string {
  const customAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (customAgentDir) {
    return path.join(customAgentDir, 'auth.json');
  }
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, '.pi', 'agent', 'auth.json');
}

function isValidCredential(value: unknown): value is Credential {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.type === 'api_key') {
    return record.key === undefined || typeof record.key === 'string';
  }
  if (record.type === 'oauth') {
    return (
      typeof record.refresh === 'string' &&
      typeof record.access === 'string' &&
      typeof record.expires === 'number'
    );
  }
  return false;
}

async function readPiAuthFile(filePath: string | null): Promise<Map<string, Credential>> {
  const result = new Map<string, Credential>();
  if (!filePath) {
    return result;
  }
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return result;
    }
    for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidCredential(entry)) {
        result.set(providerId, entry);
      }
    }
  } catch {
    // Missing or unreadable `~/.pi/agent/auth.json` is non-fatal.
  }
  return result;
}

async function writePiAuthFileAtomic(
  filePath: string,
  entries: ReadonlyMap<string, Credential>,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const serialized: Record<string, Credential> = {};
  for (const [providerId, cred] of entries.entries()) {
    serialized[providerId] = cred;
  }
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.specovo-${process.pid}-${Date.now()}.tmp`,
  );
  await fs.writeFile(tempPath, `${JSON.stringify(serialized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tempPath, filePath);
}

/**
 * `CredentialStore` bridging:
 * 1. `config.jsonc` `orchestrator.apiKeyEnvVar` resolved exclusively from startup `env`
 *    (never persisting env-sourced API keys to disk);
 * 2. Optional local `~/.pi/agent/auth.json` OAuth / API credentials (serializing OAuth
 *    token refresh mutations safely per provider).
 */
export class SpecovoCredentialStore implements CredentialStore {
  private readonly store: SpecovoStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly piAuthPath: string | null;
  private readonly locks = new Map<string, Promise<unknown>>();
  private cachedPiCreds: Map<string, Credential> | undefined;

  public constructor(options: CreateConfiguredModelsOptions) {
    this.store = options.store;
    this.env = options.env ?? process.env;
    this.piAuthPath =
      options.piAuthPath === undefined
        ? resolveDefaultPiAuthPath(this.env)
        : options.piAuthPath;
  }

  private resolveConfiguredEnvCredential(providerId: string): Credential | undefined {
    try {
      const cfg = this.store.readGlobalConfig();
      const envVar = cfg.orchestrator.apiKeyEnvVar;
      if (!envVar || cfg.orchestrator.provider !== providerId) {
        return undefined;
      }
      const raw = this.env[envVar];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return { type: 'api_key', key: raw.trim() };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async ensurePiCreds(): Promise<Map<string, Credential>> {
    if (!this.cachedPiCreds) {
      this.cachedPiCreds = await readPiAuthFile(this.piAuthPath);
    }
    return this.cachedPiCreds;
  }

  private async withProviderLock<T>(providerId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(providerId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    this.locks.set(providerId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(providerId) === run) {
        this.locks.delete(providerId);
      }
    }
  }

  public async read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const envCred = this.resolveConfiguredEnvCredential(providerId);
    if (envCred) {
      return envCred;
    }
    const piCreds = await this.ensurePiCreds();
    return piCreds.get(providerId);
  }

  public async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const byProvider = new Map<string, Credential['type']>();
    const piCreds = await this.ensurePiCreds();
    for (const [providerId, cred] of piCreds.entries()) {
      byProvider.set(providerId, cred.type);
    }
    try {
      const cfg = this.store.readGlobalConfig();
      const envCred = this.resolveConfiguredEnvCredential(cfg.orchestrator.provider);
      if (envCred) {
        byProvider.set(cfg.orchestrator.provider, envCred.type);
      }
    } catch {
      // Ignore unreadable global config during listing.
    }
    return [...byProvider.entries()].map(([providerId, type]) => ({ providerId, type }));
  }

  public async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.withProviderLock(providerId, async () => {
      options?.signal?.throwIfAborted();
      const envCred = this.resolveConfiguredEnvCredential(providerId);
      if (envCred) {
        // Environment-sourced credentials are immutable at runtime and never persisted to disk.
        const updated = await fn(envCred);
        return updated ?? envCred;
      }
      const piCreds = await this.ensurePiCreds();
      const current = piCreds.get(providerId);
      const next = await fn(current);
      if (next !== undefined) {
        piCreds.set(providerId, next);
        if (this.piAuthPath) {
          await writePiAuthFileAtomic(this.piAuthPath, piCreds);
        }
        return next;
      }
      return current;
    });
  }

  public async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.withProviderLock(providerId, async () => {
      options?.signal?.throwIfAborted();
      const piCreds = await this.ensurePiCreds();
      if (piCreds.delete(providerId) && this.piAuthPath) {
        await writePiAuthFileAtomic(this.piAuthPath, piCreds);
      }
    });
  }
}

export function createSpecovoAuthContext(env: NodeJS.ProcessEnv = process.env): AuthContext {
  const home = env.HOME?.trim() || os.homedir();
  return {
    async env(name: string): Promise<string | undefined> {
      const value = env[name];
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    },
    async fileExists(candidatePath: string): Promise<boolean> {
      try {
        const resolved = candidatePath.startsWith('~')
          ? `${home}${candidatePath.slice(1)}`
          : candidatePath;
        await fs.access(resolved);
        return true;
      } catch {
        return false;
      }
    },
  };
}

interface ConfiguredModelsState {
  readonly baseProviders: Map<string, Provider<Api>>;
  overriddenProviderId?: string;
}

const configuredModelsState = new WeakMap<MutableModels, ConfiguredModelsState>();

function normalizeCustomBaseUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid orchestrator.baseUrl "${trimmed}": must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid orchestrator.baseUrl "${trimmed}": protocol must be http: or https:`,
    );
  }
  return trimmed;
}

function resolveCustomWireApi(
  parameters: GlobalConfig['orchestrator']['parameters'],
): { apiName: 'openai-completions' | 'openai-responses' | 'anthropic-messages'; streams: ProviderStreams } {
  const rawApi = typeof parameters?.api === 'string' ? parameters.api.trim().toLowerCase() : '';
  if (rawApi === 'anthropic-messages') {
    return { apiName: 'anthropic-messages', streams: anthropicMessagesApi() };
  }
  if (rawApi === 'openai-responses') {
    return { apiName: 'openai-responses', streams: openAIResponsesApi() };
  }
  return { apiName: 'openai-completions', streams: openAICompletionsApi() };
}

function buildSyntheticChatModel(params: {
  providerId: string;
  modelId: string;
  api: Api;
  baseUrl: string;
  parameters?: GlobalConfig['orchestrator']['parameters'];
  template?: Model<Api>;
}): Model<Api> {
  const ctxParam = params.parameters?.contextWindow;
  const maxTokensParam = params.parameters?.maxTokens;
  const reasoningParam = params.parameters?.reasoning;

  const contextWindow =
    typeof ctxParam === 'number' && Number.isInteger(ctxParam) && ctxParam >= 1024
      ? ctxParam
      : (params.template?.contextWindow ?? 128_000);
  const maxTokens =
    typeof maxTokensParam === 'number' && Number.isInteger(maxTokensParam) && maxTokensParam >= 256
      ? maxTokensParam
      : (params.template?.maxTokens ?? 16_384);
  const reasoning =
    typeof reasoningParam === 'boolean'
      ? reasoningParam
      : (params.template?.reasoning ?? false);

  return {
    ...(params.template ? { ...params.template } : {}),
    id: params.modelId,
    name: params.modelId,
    api: params.api,
    provider: params.providerId,
    baseUrl: params.baseUrl,
    reasoning,
    input: params.template?.input ?? ['text', 'image'],
    cost: params.template?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    type: 'chat',
  };
}

function wrapBuiltinProviderWithBaseUrl(
  baseProvider: Provider<Api>,
  baseUrl: string,
  configuredModelId: string,
  parameters?: GlobalConfig['orchestrator']['parameters'],
): Provider<Api> {
  const rewriteChatModels = (models: readonly Model<Api>[]): readonly Model<Api>[] => {
    const rewritten = models.map((m) => ({ ...m, baseUrl }));
    const hasConfigured = rewritten.some((m) => m.id === configuredModelId);
    if (!hasConfigured && configuredModelId.trim().length > 0) {
      const template = rewritten[0];
      rewritten.push(
        buildSyntheticChatModel({
          providerId: baseProvider.id,
          modelId: configuredModelId.trim(),
          api: template?.api ?? 'openai-completions',
          baseUrl,
          parameters,
          template,
        }),
      );
    }
    return rewritten;
  };

  return {
    ...baseProvider,
    baseUrl,
    getModels: () => rewriteChatModels(baseProvider.getModels()),
    ...(baseProvider.getAllModels
      ? {
          getAllModels: () => {
            const all = baseProvider.getAllModels!().map((m) =>
              'baseUrl' in m ? { ...m, baseUrl } : m,
            );
            const hasConfigured = all.some(
              (m) => (m.type === undefined || m.type === 'chat') && m.id === configuredModelId,
            );
            if (!hasConfigured && configuredModelId.trim().length > 0) {
              const firstChat = baseProvider.getModels()[0];
              all.push(
                buildSyntheticChatModel({
                  providerId: baseProvider.id,
                  modelId: configuredModelId.trim(),
                  api: firstChat?.api ?? 'openai-completions',
                  baseUrl,
                  parameters,
                  template: firstChat,
                }),
              );
            }
            return all;
          },
        }
      : {}),
    stream: (model, context, options) =>
      baseProvider.stream({ ...model, baseUrl }, context, options),
    streamSimple: (model, context, options) =>
      baseProvider.streamSimple({ ...model, baseUrl }, context, options),
  };
}

function buildCustomEndpointProvider(
  cfg: GlobalConfig['orchestrator'],
  baseUrl: string,
): Provider<Api> {
  const { apiName, streams } = resolveCustomWireApi(cfg.parameters);
  const envVar = cfg.apiKeyEnvVar?.trim();
  const syntheticModel = buildSyntheticChatModel({
    providerId: cfg.provider,
    modelId: cfg.model.trim(),
    api: apiName,
    baseUrl,
    parameters: cfg.parameters,
  });

  const apiKeyAuth = envVar
    ? envApiKeyAuth(`${cfg.provider} API key`, [envVar])
    : {
        name: `${cfg.provider} (keyless / custom endpoint)`,
        login: async () => ({ type: 'api_key' as const, key: '' }),
        resolve: async ({ credential }: { credential?: Credential }) => ({
          auth: {
            apiKey: credential?.type === 'api_key' ? (credential.key ?? '') : '',
          },
          source: credential?.type === 'api_key' ? 'credential' : 'keyless',
        }),
      };

  return createProvider({
    id: cfg.provider,
    name: `${cfg.provider} (custom)`,
    baseUrl,
    auth: { apiKey: apiKeyAuth },
    models: [syntheticModel],
    api: streams,
  });
}

function ensureConfiguredModelsState(models: MutableModels): ConfiguredModelsState {
  let state = configuredModelsState.get(models);
  if (!state) {
    const baseProviders = new Map<string, Provider<Api>>();
    for (const provider of models.getProviders()) {
      baseProviders.set(provider.id, provider);
    }
    state = { baseProviders };
    configuredModelsState.set(models, state);
  }
  return state;
}

/**
 * Synchronizes `config.jsonc` `orchestrator.baseUrl` (both built-in provider proxy overrides
 * and custom OpenAI-compatible / Anthropic-messages endpoints) onto `models`.
 * Restores any previously overridden built-in provider if `baseUrl` is later removed.
 */
export function syncConfiguredOrchestratorModels(
  models: MutableModels,
  globalConfig: GlobalConfig,
): void {
  const state = ensureConfiguredModelsState(models);

  // Restore any previous override cleanly so hot reloads never stack wrappers.
  if (state.overriddenProviderId !== undefined) {
    const prevId = state.overriddenProviderId;
    const original = state.baseProviders.get(prevId);
    if (original) {
      models.setProvider(original);
    } else {
      models.deleteProvider(prevId);
    }
    state.overriddenProviderId = undefined;
  }

  const baseUrl = normalizeCustomBaseUrl(globalConfig.orchestrator.baseUrl);
  if (!baseUrl) {
    return;
  }

  const providerId = globalConfig.orchestrator.provider.trim();
  const baseProvider = state.baseProviders.get(providerId);
  if (baseProvider) {
    models.setProvider(
      wrapBuiltinProviderWithBaseUrl(
        baseProvider,
        baseUrl,
        globalConfig.orchestrator.model,
        globalConfig.orchestrator.parameters,
      ),
    );
  } else {
    models.setProvider(buildCustomEndpointProvider(globalConfig.orchestrator, baseUrl));
  }
  state.overriddenProviderId = providerId;
}

/**
 * Constructs a `builtinModels()` catalog wired with SpecOvO's environment-first
 * `orchestrator.apiKeyEnvVar` bridge, ambient provider env lookup, optional
 * host `~/.pi/agent/auth.json` credential support, and `orchestrator.baseUrl`
 * proxy / custom-endpoint overrides.
 */
export function createConfiguredModels(options: CreateConfiguredModelsOptions): MutableModels {
  const env = options.env ?? process.env;
  const models = builtinModels({
    credentials: new SpecovoCredentialStore(options),
    authContext: createSpecovoAuthContext(env),
  });
  ensureConfiguredModelsState(models);
  try {
    if (fsSync.existsSync(options.store.paths.configPath)) {
      syncConfiguredOrchestratorModels(models, options.store.readGlobalConfig());
    }
  } catch {
    // Invalid or uninitialized config.jsonc is handled cleanly by doctor / startup validation.
  }
  return models;
}

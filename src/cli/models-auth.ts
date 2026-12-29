import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createProvider,
  type Api,
  type ApiKeyAuth,
  type AuthContext,
  type AuthOperationOptions,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type MutableModels,
  type Models,
  type Provider,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { atomicWriteFile } from '../storage/jsonc.js';
import type { Config, WorkflowRoleConfig } from '../storage/schemas.js';
import { loadSpecovoDotEnv } from '../storage/secrets.js';
import { resolveEffectiveConfigFromLayers, type SpecovoStore } from '../storage/store.js';

export const SPECOVO_MODELS_META = Symbol.for('specovo.models.meta');

export interface SpecovoModelsMeta {
  readonly baseProviders: ReadonlyMap<string, Provider<Api>>;
  resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
}

export interface CreateConfiguredModelsOptions {
  readonly store: SpecovoStore;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Optional override for SpecOvO's primary `0600` OAuth/credential store
   * (defaults to `store.paths.authPath`, i.e. `~/.specovo/auth.json`).
   */
  readonly specovoAuthPath?: string | null;
  /**
   * Optional path to a local `pi` coding-agent `auth.json` fallback file
   * (`~/.pi/agent/auth.json` or `$PI_CODING_AGENT_DIR/auth.json`).
   * Pass `null` to disable reading host `~/.pi` auth.
   */
  readonly piAuthPath?: string | null;
}

export function resolveDefaultPiAuthPath(env: NodeJS.ProcessEnv): string {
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

async function readAuthFile(filePath: string | null): Promise<Map<string, Credential>> {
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
    // Missing or unreadable auth.json is non-fatal.
  }
  return result;
}

async function writeAuthFileAtomic(
  filePath: string,
  entries: ReadonlyMap<string, Credential>,
): Promise<void> {
  const serialized: Record<string, Credential> = {};
  for (const [providerId, cred] of entries.entries()) {
    serialized[providerId] = cred;
  }
  await atomicWriteFile(filePath, `${JSON.stringify(serialized, null, 2)}\n`, {
    mode: 0o600,
  });
  await fs.chmod(filePath, 0o600);
}

interface ResolvedRoleSummary {
  readonly scope: 'global_orchestrator' | 'global_subagent' | 'project_orchestrator' | 'project_subagent';
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKeyEnvVar?: string;
  readonly parameters?: Record<string, string | number | boolean>;
}

function collectConfiguredWorkflowRoles(
  globalConfig: Config,
  projectOverrides: readonly Config[] = [],
): ResolvedRoleSummary[] {
  const roles: ResolvedRoleSummary[] = [];
  const globalEffective = resolveEffectiveConfigFromLayers({ globalConfig });
  roles.push(
    { scope: 'global_orchestrator', ...globalEffective.workflow.orchestrator },
    { scope: 'global_subagent', ...globalEffective.workflow.subagent },
  );

  for (const override of projectOverrides) {
    try {
      const effective = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig: override,
      });
      roles.push(
        { scope: 'project_orchestrator', ...effective.workflow.orchestrator },
        { scope: 'project_subagent', ...effective.workflow.subagent },
      );
    } catch {
      // Invalid project overrides are reported by `specovo doctor`.
    }
  }
  return roles;
}

function readAllProjectOverridesSafe(store: SpecovoStore): Config[] {
  const overrides: Config[] = [];
  try {
    for (const projectId of store.listProjectIds()) {
      try {
        const override = store.readProjectOverrideConfig(projectId);
        if (override) {
          overrides.push(override);
        }
      } catch {
        // Ignore invalid override during background auth resolution.
      }
    }
  } catch {
    // Ignore missing projects directory.
  }
  return overrides;
}

/**
 * `CredentialStore` bridging:
 * 1. Global baseline `workflow.orchestrator.apiKeyEnvVar` resolved from
 *    `process.env > ~/.specovo/.env` (never persisting env-sourced API keys to disk,
 *    and never bleeding subagent or project-specific `apiKeyEnvVar`s onto shared providers;
 *    role-specific `apiKeyEnvVar` overrides are scoped per-role by `withRoleBaseUrlModels`);
 * 2. Primary `0600` `~/.specovo/auth.json` written by `specovo login` and OAuth token refreshes;
 * 3. Optional host `~/.pi/agent/auth.json` read fallback.
 */
export class SpecovoCredentialStore implements CredentialStore {
  private readonly store: SpecovoStore;
  private readonly explicitEnv: NodeJS.ProcessEnv | undefined;
  private readonly specovoAuthPath: string | null;
  private readonly piAuthPath: string | null;
  private readonly locks = new Map<string, Promise<unknown>>();
  private cachedSpecovoCreds: Map<string, Credential> | undefined;
  private cachedSpecovoSignature: string | undefined;
  private cachedPiCreds: Map<string, Credential> | undefined;
  private cachedPiSignature: string | undefined;

  public constructor(options: CreateConfiguredModelsOptions) {
    this.store = options.store;
    this.explicitEnv = options.env;
    const baseEnv = options.env ?? process.env;
    this.specovoAuthPath =
      options.specovoAuthPath === undefined
        ? options.store.paths.authPath
        : options.specovoAuthPath;
    this.piAuthPath =
      options.piAuthPath === undefined
        ? resolveDefaultPiAuthPath(baseEnv)
        : options.piAuthPath;
  }

  private getEffectiveEnv(): NodeJS.ProcessEnv {
    if (this.explicitEnv !== undefined) {
      return loadSpecovoDotEnv(this.store.paths.dotEnvPath, this.explicitEnv);
    }
    return this.store.getEffectiveEnv();
  }

  private resolveGlobalOrchestratorEnvCredential(providerId: string): Credential | undefined {
    try {
      if (!this.store.hasGlobalConfig()) {
        return undefined;
      }
      const globalCfg = this.store.readGlobalConfig();
      const orch = globalCfg.workflow?.orchestrator;
      if (!orch?.apiKeyEnvVar || orch.provider !== providerId) {
        return undefined;
      }
      const env = this.getEffectiveEnv();
      const raw = env[orch.apiKeyEnvVar];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return { type: 'api_key', key: raw.trim() };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async statAuthSignature(filePath: string | null): Promise<string> {
    if (!filePath) {
      return 'disabled';
    }
    try {
      const stat = await fs.stat(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return 'missing';
    }
  }

  private async ensureSpecovoCreds(forceReload = false): Promise<Map<string, Credential>> {
    const sig = await this.statAuthSignature(this.specovoAuthPath);
    if (forceReload || !this.cachedSpecovoCreds || sig !== this.cachedSpecovoSignature) {
      this.cachedSpecovoCreds = await readAuthFile(this.specovoAuthPath);
      this.cachedSpecovoSignature = sig;
    }
    return this.cachedSpecovoCreds;
  }

  private async ensurePiCreds(forceReload = false): Promise<Map<string, Credential>> {
    const sig = await this.statAuthSignature(this.piAuthPath);
    if (forceReload || !this.cachedPiCreds || sig !== this.cachedPiSignature) {
      this.cachedPiCreds = await readAuthFile(this.piAuthPath);
      this.cachedPiSignature = sig;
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
    const envCred = this.resolveGlobalOrchestratorEnvCredential(providerId);
    if (envCred) {
      return envCred;
    }
    const specovoCreds = await this.ensureSpecovoCreds();
    const own = specovoCreds.get(providerId);
    if (own) {
      return own;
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
    const specovoCreds = await this.ensureSpecovoCreds();
    for (const [providerId, cred] of specovoCreds.entries()) {
      byProvider.set(providerId, cred.type);
    }
    try {
      if (this.store.hasGlobalConfig()) {
        const orch = this.store.readGlobalConfig().workflow?.orchestrator;
        if (orch?.provider) {
          const envCred = this.resolveGlobalOrchestratorEnvCredential(orch.provider);
          if (envCred) {
            byProvider.set(orch.provider, envCred.type);
          }
        }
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
      const specovoCreds = await this.ensureSpecovoCreds(true);
      const piCreds = await this.ensurePiCreds(true);
      const envCred = this.resolveGlobalOrchestratorEnvCredential(providerId);

      const current =
        specovoCreds.get(providerId) ?? piCreds.get(providerId) ?? envCred;
      const next = await fn(current);
      if (next === undefined) {
        return current;
      }
      if (envCred && next === envCred) {
        return envCred;
      }
      const latestSpecovoCreds = await this.ensureSpecovoCreds(true);
      latestSpecovoCreds.set(providerId, next);
      if (this.specovoAuthPath) {
        await writeAuthFileAtomic(this.specovoAuthPath, latestSpecovoCreds);
        this.cachedSpecovoCreds = latestSpecovoCreds;
        this.cachedSpecovoSignature = await this.statAuthSignature(this.specovoAuthPath);
      } else if (this.piAuthPath) {
        const latestPiCreds = await this.ensurePiCreds(true);
        latestPiCreds.set(providerId, next);
        await writeAuthFileAtomic(this.piAuthPath, latestPiCreds);
        this.cachedPiCreds = latestPiCreds;
        this.cachedPiSignature = await this.statAuthSignature(this.piAuthPath);
      }
      return next;
    });
  }

  public async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.withProviderLock(providerId, async () => {
      options?.signal?.throwIfAborted();
      const specovoCreds = await this.ensureSpecovoCreds(true);
      if (specovoCreds.delete(providerId) && this.specovoAuthPath) {
        await writeAuthFileAtomic(this.specovoAuthPath, specovoCreds);
        this.cachedSpecovoCreds = specovoCreds;
        this.cachedSpecovoSignature = await this.statAuthSignature(this.specovoAuthPath);
      }
    });
  }
}

export function createSpecovoAuthContext(
  envOrResolver: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = process.env,
): AuthContext {
  const resolveEnv =
    typeof envOrResolver === 'function' ? envOrResolver : () => envOrResolver;
  return {
    async env(name: string): Promise<string | undefined> {
      const env = resolveEnv();
      const value = env[name];
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    },
    async fileExists(candidatePath: string): Promise<boolean> {
      try {
        const env = resolveEnv();
        const home = env.HOME?.trim() || os.homedir();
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

interface ConfiguredModelsState extends SpecovoModelsMeta {
  readonly baseProviders: Map<string, Provider<Api>>;
  readonly overriddenProviderIds: Set<string>;
  resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
}

const configuredModelsState = new WeakMap<Models, ConfiguredModelsState>();

export function normalizeCustomBaseUrl(
  raw: string | undefined,
  fieldLabel = 'workflow.baseUrl',
): string | undefined {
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
    throw new Error(`Invalid ${fieldLabel} "${trimmed}": must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${fieldLabel} "${trimmed}": protocol must be http: or https:`);
  }
  return trimmed;
}

type CustomWireApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

function resolveCustomWireApiName(
  parameters: WorkflowRoleConfig['parameters'],
): CustomWireApi {
  const rawApi = typeof parameters?.api === 'string' ? parameters.api.trim().toLowerCase() : '';
  if (rawApi === 'anthropic-messages') {
    return 'anthropic-messages';
  }
  if (rawApi === 'openai-responses') {
    return 'openai-responses';
  }
  return 'openai-completions';
}

function buildSyntheticChatModel(params: {
  providerId: string;
  modelId: string;
  api: Api;
  baseUrl: string;
  parameters?: WorkflowRoleConfig['parameters'];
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

interface ProviderModelSpec {
  readonly modelId: string;
  readonly baseUrl: string;
  readonly parameters?: WorkflowRoleConfig['parameters'];
}

interface ProviderCustomGroup {
  readonly providerId: string;
  /** Set ONLY when global `workflow.orchestrator` itself sets `baseUrl` on this provider. */
  readonly globalOrchestratorBaseUrl?: string;
  readonly fallbackBaseUrl: string;
  readonly modelSpecs: readonly ProviderModelSpec[];
  readonly globalOrchestratorApiKeyEnvVar?: string;
  readonly allowKeyless: boolean;
}

function wrapBuiltinProviderWithBaseUrl(
  baseProvider: Provider<Api>,
  group: ProviderCustomGroup,
): Provider<Api> {
  // Never clobber the built-in provider's native `baseUrl` on `sharedModels` when only
  // `subagent` or a specific project override set `baseUrl`!
  const defaultCatalogBaseUrl = group.globalOrchestratorBaseUrl;

  const rewriteChatModels = (models: readonly Model<Api>[]): readonly Model<Api>[] => {
    const rewritten = defaultCatalogBaseUrl
      ? models.map((m) => ({ ...m, baseUrl: defaultCatalogBaseUrl }))
      : [...models];
    const template = models[0];
    for (const spec of group.modelSpecs) {
      const trimmed = spec.modelId.trim();
      if (!trimmed || rewritten.some((m) => m.id === trimmed)) {
        continue;
      }
      rewritten.push(
        buildSyntheticChatModel({
          providerId: baseProvider.id,
          modelId: trimmed,
          api: template?.api ?? 'openai-completions',
          baseUrl: spec.baseUrl,
          parameters: spec.parameters,
          template,
        }),
      );
    }
    return rewritten;
  };

  return {
    ...baseProvider,
    ...(defaultCatalogBaseUrl ? { baseUrl: defaultCatalogBaseUrl } : {}),
    getModels: () => rewriteChatModels(baseProvider.getModels()),
    ...(baseProvider.getAllModels
      ? {
          getAllModels: () => {
            const all = baseProvider.getAllModels!().map((m) =>
              defaultCatalogBaseUrl && 'baseUrl' in m
                ? { ...m, baseUrl: defaultCatalogBaseUrl }
                : m,
            );
            const firstChat = baseProvider.getModels()[0];
            for (const spec of group.modelSpecs) {
              const trimmed = spec.modelId.trim();
              if (
                !trimmed ||
                all.some((m) => (m.type === undefined || m.type === 'chat') && m.id === trimmed)
              ) {
                continue;
              }
              all.push(
                buildSyntheticChatModel({
                  providerId: baseProvider.id,
                  modelId: trimmed,
                  api: firstChat?.api ?? 'openai-completions',
                  baseUrl: spec.baseUrl,
                  parameters: spec.parameters,
                  template: firstChat,
                }),
              );
            }
            return all;
          },
        }
      : {}),
    // Honor `model.baseUrl` per request (set by `withRoleBaseUrlModels` or catalog default)
    // instead of clobbering `model.baseUrl` with another role's `baseUrl`.
    stream: (model, context, options) => baseProvider.stream(model, context, options),
    streamSimple: (model, context, options) => baseProvider.streamSimple(model, context, options),
  };
}

function buildCustomEndpointProvider(group: ProviderCustomGroup): Provider<Api> {
  const catalogBaseUrl = group.globalOrchestratorBaseUrl ?? group.fallbackBaseUrl;
  const syntheticModels = group.modelSpecs.map((spec) =>
    buildSyntheticChatModel({
      providerId: group.providerId,
      modelId: spec.modelId.trim(),
      api: resolveCustomWireApiName(spec.parameters),
      baseUrl: spec.baseUrl,
      parameters: spec.parameters,
    }),
  );

  const apiKeyAuth: ApiKeyAuth = {
    name: group.globalOrchestratorApiKeyEnvVar
      ? `${group.providerId} API key`
      : `${group.providerId} (keyless / custom endpoint)`,
    login: async () => ({ type: 'api_key' as const, key: '' }),
    resolve: async ({ ctx, credential }) => {
      if (credential?.type === 'api_key' && credential.key !== undefined) {
        return {
          auth: { apiKey: credential.key },
          source: credential.key.length > 0 ? 'credential' : 'keyless',
        };
      }
      if (group.globalOrchestratorApiKeyEnvVar) {
        const val = await ctx.env(group.globalOrchestratorApiKeyEnvVar);
        if (val) {
          return {
            auth: { apiKey: val },
            source: group.globalOrchestratorApiKeyEnvVar,
          };
        }
      }
      if (group.allowKeyless) {
        return {
          auth: { apiKey: '' },
          source: 'keyless',
        };
      }
      return undefined;
    },
  };

  return createProvider<CustomWireApi>({
    id: group.providerId,
    name: `${group.providerId} (custom)`,
    baseUrl: catalogBaseUrl,
    auth: { apiKey: apiKeyAuth },
    models: syntheticModels as readonly Model<CustomWireApi>[],
    api: {
      'openai-completions': openAICompletionsApi(),
      'openai-responses': openAIResponsesApi(),
      'anthropic-messages': anthropicMessagesApi(),
    },
  });
}

function ensureConfiguredModelsState(
  models: MutableModels,
  resolveEffectiveEnv?: () => NodeJS.ProcessEnv,
): ConfiguredModelsState {
  let state = configuredModelsState.get(models);
  if (!state) {
    const baseProviders = new Map<string, Provider<Api>>();
    for (const provider of models.getProviders()) {
      baseProviders.set(provider.id, provider);
    }
    state = {
      baseProviders,
      overriddenProviderIds: new Set(),
      ...(resolveEffectiveEnv ? { resolveEffectiveEnv } : {}),
    };
    configuredModelsState.set(models, state);
    (models as unknown as Record<symbol, SpecovoModelsMeta>)[SPECOVO_MODELS_META] = state;
  } else if (resolveEffectiveEnv) {
    state.resolveEffectiveEnv = resolveEffectiveEnv;
  }
  return state;
}

/**
 * Synchronizes `config.jsonc` `workflow.{orchestrator,subagent}.baseUrl` custom models
 * and custom OpenAI-compatible / Anthropic-messages endpoints across global and
 * per-project override configs onto `models`, without hijacking built-in provider
 * `baseUrl`s for un-overridden roles or projects.
 */
export function syncConfiguredWorkflowModels(
  models: MutableModels,
  globalConfig: Config,
  projectOverrides: readonly Config[] = [],
): void {
  const state = ensureConfiguredModelsState(models);

  for (const prevId of state.overriddenProviderIds) {
    const original = state.baseProviders.get(prevId);
    if (original) {
      models.setProvider(original);
    } else {
      models.deleteProvider(prevId);
    }
  }
  state.overriddenProviderIds.clear();

  const roles = collectConfiguredWorkflowRoles(globalConfig, projectOverrides);
  const grouped = new Map<
    string,
    {
      globalOrchestratorBaseUrl?: string;
      fallbackBaseUrl?: string;
      modelSpecs: ProviderModelSpec[];
      globalOrchestratorApiKeyEnvVar?: string;
      allowKeyless: boolean;
    }
  >();

  for (const role of roles) {
    const baseUrl = normalizeCustomBaseUrl(role.baseUrl);
    if (!baseUrl) {
      continue;
    }
    const providerId = role.provider.trim();
    let entry = grouped.get(providerId);
    if (!entry) {
      entry = {
        modelSpecs: [],
        allowKeyless: false,
      };
      grouped.set(providerId, entry);
    }
    if (!entry.fallbackBaseUrl) {
      entry.fallbackBaseUrl = baseUrl;
    }
    if (role.scope === 'global_orchestrator') {
      entry.globalOrchestratorBaseUrl = baseUrl;
      if (role.apiKeyEnvVar?.trim()) {
        entry.globalOrchestratorApiKeyEnvVar = role.apiKeyEnvVar.trim();
      } else {
        entry.allowKeyless = true;
      }
    } else if (!role.apiKeyEnvVar?.trim() && !entry.globalOrchestratorApiKeyEnvVar) {
      entry.allowKeyless = true;
    }

    const trimmedModel = role.model.trim();
    if (trimmedModel && !entry.modelSpecs.some((s) => s.modelId === trimmedModel)) {
      entry.modelSpecs.push({
        modelId: trimmedModel,
        baseUrl,
        ...(role.parameters ? { parameters: role.parameters } : {}),
      });
    }
  }

  for (const [providerId, entry] of grouped.entries()) {
    const group: ProviderCustomGroup = {
      providerId,
      ...(entry.globalOrchestratorBaseUrl
        ? { globalOrchestratorBaseUrl: entry.globalOrchestratorBaseUrl }
        : {}),
      fallbackBaseUrl: entry.fallbackBaseUrl!,
      modelSpecs: entry.modelSpecs,
      ...(entry.globalOrchestratorApiKeyEnvVar
        ? { globalOrchestratorApiKeyEnvVar: entry.globalOrchestratorApiKeyEnvVar }
        : {}),
      allowKeyless: entry.allowKeyless,
    };
    const baseProvider = state.baseProviders.get(providerId);
    if (baseProvider) {
      models.setProvider(wrapBuiltinProviderWithBaseUrl(baseProvider, group));
    } else {
      models.setProvider(buildCustomEndpointProvider(group));
    }
    state.overriddenProviderIds.add(providerId);
  }
}

/**
 * Constructs a `builtinModels()` catalog wired with SpecOvO's `.env` + process env
 * `apiKeyEnvVar` bridge, `0600` `~/.specovo/auth.json` (`specovo login`), optional
 * host `~/.pi/agent/auth.json` fallback, and `workflow.{orchestrator,subagent}.baseUrl`
 * custom-endpoint / proxy support.
 */
export function createConfiguredModels(options: CreateConfiguredModelsOptions): MutableModels {
  const resolveEnv = (): NodeJS.ProcessEnv => {
    if (options.env !== undefined) {
      return loadSpecovoDotEnv(options.store.paths.dotEnvPath, options.env);
    }
    return options.store.getEffectiveEnv();
  };
  const models = builtinModels({
    credentials: new SpecovoCredentialStore(options),
    authContext: createSpecovoAuthContext(resolveEnv),
  });
  ensureConfiguredModelsState(models, resolveEnv);
  try {
    if (fsSync.existsSync(options.store.paths.configPath)) {
      const globalCfg = options.store.readGlobalConfig();
      const projectOverrides = readAllProjectOverridesSafe(options.store);
      syncConfiguredWorkflowModels(models, globalCfg, projectOverrides);
    }
  } catch {
    // Invalid or uninitialized config.jsonc is handled cleanly by doctor / startup validation.
  }
  return models;
}

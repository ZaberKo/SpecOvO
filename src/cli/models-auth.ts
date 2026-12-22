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
import type { Config, WorkflowRoleConfig } from '../storage/schemas.js';
import { loadSpecovoDotEnv } from '../storage/secrets.js';
import { resolveEffectiveConfigFromLayers, type SpecovoStore } from '../storage/store.js';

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
  await fs.chmod(tempPath, 0o600);
  await fs.rename(tempPath, filePath);
  await fs.chmod(filePath, 0o600);
}

interface ResolvedRoleSummary {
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
  roles.push(globalEffective.workflow.orchestrator, globalEffective.workflow.subagent);

  for (const override of projectOverrides) {
    try {
      const effective = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig: override,
      });
      roles.push(effective.workflow.orchestrator, effective.workflow.subagent);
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
 * 1. `config.jsonc` `workflow.{orchestrator,subagent}.apiKeyEnvVar` resolved from
 *    `process.env > ~/.specovo/.env` (never persisting env-sourced API keys to disk);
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
  private cachedPiCreds: Map<string, Credential> | undefined;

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

  private collectConfiguredEnvCredentials(): Map<string, Credential> {
    const byProvider = new Map<string, Credential>();
    try {
      if (!this.store.hasGlobalConfig()) {
        return byProvider;
      }
      const globalCfg = this.store.readGlobalConfig();
      const projectOverrides = readAllProjectOverridesSafe(this.store);
      const roles = collectConfiguredWorkflowRoles(globalCfg, projectOverrides);
      const env = this.getEffectiveEnv();
      for (const role of roles) {
        if (!role.apiKeyEnvVar || byProvider.has(role.provider)) {
          continue;
        }
        const raw = env[role.apiKeyEnvVar];
        if (typeof raw === 'string' && raw.trim().length > 0) {
          byProvider.set(role.provider, { type: 'api_key', key: raw.trim() });
        }
      }
    } catch {
      // Ignore unreadable global config during credential lookup.
    }
    return byProvider;
  }

  private resolveConfiguredEnvCredential(providerId: string): Credential | undefined {
    return this.collectConfiguredEnvCredentials().get(providerId);
  }

  private async ensureSpecovoCreds(): Promise<Map<string, Credential>> {
    if (!this.cachedSpecovoCreds) {
      this.cachedSpecovoCreds = await readAuthFile(this.specovoAuthPath);
    }
    return this.cachedSpecovoCreds;
  }

  private async ensurePiCreds(): Promise<Map<string, Credential>> {
    if (!this.cachedPiCreds) {
      this.cachedPiCreds = await readAuthFile(this.piAuthPath);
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
    for (const [providerId, cred] of this.collectConfiguredEnvCredentials().entries()) {
      byProvider.set(providerId, cred.type);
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
      const specovoCreds = await this.ensureSpecovoCreds();
      const piCreds = await this.ensurePiCreds();
      const envCred = this.resolveConfiguredEnvCredential(providerId);

      const current =
        specovoCreds.get(providerId) ?? piCreds.get(providerId) ?? envCred;
      const next = await fn(current);
      if (next === undefined) {
        return current;
      }
      // Never persist unchanged env-sourced API keys to auth.json.
      if (envCred && next === envCred) {
        return envCred;
      }
      specovoCreds.set(providerId, next);
      if (this.specovoAuthPath) {
        await writeAuthFileAtomic(this.specovoAuthPath, specovoCreds);
      } else if (this.piAuthPath) {
        piCreds.set(providerId, next);
        await writeAuthFileAtomic(this.piAuthPath, piCreds);
      }
      return next;
    });
  }

  public async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.withProviderLock(providerId, async () => {
      options?.signal?.throwIfAborted();
      const specovoCreds = await this.ensureSpecovoCreds();
      if (specovoCreds.delete(providerId) && this.specovoAuthPath) {
        await writeAuthFileAtomic(this.specovoAuthPath, specovoCreds);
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

interface ConfiguredModelsState {
  readonly baseProviders: Map<string, Provider<Api>>;
  readonly overriddenProviderIds: Set<string>;
}

const configuredModelsState = new WeakMap<MutableModels, ConfiguredModelsState>();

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

function resolveCustomWireApi(
  parameters: WorkflowRoleConfig['parameters'],
): {
  apiName: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  streams: ProviderStreams;
} {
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

interface ProviderCustomGroup {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly modelSpecs: ReadonlyArray<{
    readonly modelId: string;
    readonly parameters?: WorkflowRoleConfig['parameters'];
  }>;
  readonly apiKeyEnvVars: readonly string[];
  readonly primaryParameters?: WorkflowRoleConfig['parameters'];
}

function wrapBuiltinProviderWithBaseUrl(
  baseProvider: Provider<Api>,
  group: ProviderCustomGroup,
): Provider<Api> {
  const rewriteChatModels = (models: readonly Model<Api>[]): readonly Model<Api>[] => {
    const rewritten = models.map((m) => ({ ...m, baseUrl: group.baseUrl }));
    const template = rewritten[0];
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
          baseUrl: group.baseUrl,
          parameters: spec.parameters,
          template,
        }),
      );
    }
    return rewritten;
  };

  return {
    ...baseProvider,
    baseUrl: group.baseUrl,
    getModels: () => rewriteChatModels(baseProvider.getModels()),
    ...(baseProvider.getAllModels
      ? {
          getAllModels: () => {
            const all = baseProvider.getAllModels!().map((m) =>
              'baseUrl' in m ? { ...m, baseUrl: group.baseUrl } : m,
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
                  baseUrl: group.baseUrl,
                  parameters: spec.parameters,
                  template: firstChat,
                }),
              );
            }
            return all;
          },
        }
      : {}),
    stream: (model, context, options) =>
      baseProvider.stream({ ...model, baseUrl: group.baseUrl }, context, options),
    streamSimple: (model, context, options) =>
      baseProvider.streamSimple({ ...model, baseUrl: group.baseUrl }, context, options),
  };
}

function buildCustomEndpointProvider(group: ProviderCustomGroup): Provider<Api> {
  const { apiName, streams } = resolveCustomWireApi(group.primaryParameters);
  const syntheticModels = group.modelSpecs.map((spec) =>
    buildSyntheticChatModel({
      providerId: group.providerId,
      modelId: spec.modelId.trim(),
      api: apiName,
      baseUrl: group.baseUrl,
      parameters: spec.parameters,
    }),
  );

  const apiKeyAuth =
    group.apiKeyEnvVars.length > 0
      ? envApiKeyAuth(`${group.providerId} API key`, [...group.apiKeyEnvVars])
      : {
          name: `${group.providerId} (keyless / custom endpoint)`,
          login: async () => ({ type: 'api_key' as const, key: '' }),
          resolve: async ({ credential }: { credential?: Credential }) => ({
            auth: {
              apiKey: credential?.type === 'api_key' ? (credential.key ?? '') : '',
            },
            source: credential?.type === 'api_key' ? 'credential' : 'keyless',
          }),
        };

  return createProvider({
    id: group.providerId,
    name: `${group.providerId} (custom)`,
    baseUrl: group.baseUrl,
    auth: { apiKey: apiKeyAuth },
    models: syntheticModels,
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
    state = { baseProviders, overriddenProviderIds: new Set() };
    configuredModelsState.set(models, state);
  }
  return state;
}

/**
 * Synchronizes `config.jsonc` `workflow.{orchestrator,subagent}.baseUrl` overrides
 * (both built-in provider proxy URLs and custom OpenAI-compatible / Anthropic-messages
 * endpoints) across global and per-project override configs onto `models`.
 */
export function syncConfiguredWorkflowModels(
  models: MutableModels,
  globalConfig: Config,
  projectOverrides: readonly Config[] = [],
): void {
  const state = ensureConfiguredModelsState(models);

  // Restore any previous overrides cleanly so hot reloads never stack wrappers.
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
      baseUrl: string;
      modelSpecs: Array<{ modelId: string; parameters?: WorkflowRoleConfig['parameters'] }>;
      apiKeyEnvVars: Set<string>;
      primaryParameters?: WorkflowRoleConfig['parameters'];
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
        baseUrl,
        modelSpecs: [],
        apiKeyEnvVars: new Set(),
        ...(role.parameters ? { primaryParameters: role.parameters } : {}),
      };
      grouped.set(providerId, entry);
    }
    if (!entry.modelSpecs.some((s) => s.modelId === role.model.trim())) {
      entry.modelSpecs.push({
        modelId: role.model.trim(),
        ...(role.parameters ? { parameters: role.parameters } : {}),
      });
    }
    if (role.apiKeyEnvVar?.trim()) {
      entry.apiKeyEnvVars.add(role.apiKeyEnvVar.trim());
    }
  }

  for (const [providerId, entry] of grouped.entries()) {
    const group: ProviderCustomGroup = {
      providerId,
      baseUrl: entry.baseUrl,
      modelSpecs: entry.modelSpecs,
      apiKeyEnvVars: [...entry.apiKeyEnvVars],
      ...(entry.primaryParameters ? { primaryParameters: entry.primaryParameters } : {}),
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

export const syncConfiguredOrchestratorModels = syncConfiguredWorkflowModels;

/**
 * Constructs a `builtinModels()` catalog wired with SpecOvO's `.env` + process env
 * `apiKeyEnvVar` bridge, `0600` `~/.specovo/auth.json` (`specovo login`), optional
 * host `~/.pi/agent/auth.json` fallback, and `workflow.{orchestrator,subagent}.baseUrl`
 * proxy / custom-endpoint overrides.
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
  ensureConfiguredModelsState(models);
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

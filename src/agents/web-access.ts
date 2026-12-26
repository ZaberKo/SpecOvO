import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AnyModel, Api, Model, Models, Usage } from '@earendil-works/pi-ai';
import {
  defineExtension,
  defineTool,
  type Extension,
  type JsonObject,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { Type, type Static } from 'typebox';
import {
  atomicWriteFileSync,
  createSpecovoPaths,
  DEFAULT_WORKFLOW_WEB_ENABLED,
  parseJsonc,
  SpecovoStore,
  type ResolvedWorkflowRoleConfig,
  type ResolvedWorkflowWebConfig,
} from '../storage/index.js';

export const WEB_ACCESS_TOOL_NAMES = [
  'web_search',
  'fetch_content',
  'get_search_content',
  'source_check',
] as const;
export type WebAccessToolName = (typeof WEB_ACCESS_TOOL_NAMES)[number];

const DIRECT_IMAGE_REJECTION_MESSAGE =
  'Direct binary image responses are not returned inline by fetch_content in SpecOvO; fetch HTML, Markdown, JSON, plain text, or PDF documents instead.';

const MAX_STORED_RESULTS = 50;
const MAX_CACHED_RUNTIMES = 16;

interface WebToolContentItem {
  readonly type: 'text' | 'image';
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

interface VendoredWebToolResult {
  readonly content: readonly WebToolContentItem[];
  readonly details: Record<string, unknown>;
  readonly isError?: boolean;
  readonly usage?: Usage;
}

interface VendoredToolNames {
  readonly webSearch: string;
  readonly sourceCheck: string;
  readonly fetchContent: string;
  readonly getSearchContent: string;
}

interface VendoredWebToolCoreSettings {
  readonly toolNames: VendoredToolNames;
  readonly enabledTools: Record<keyof VendoredToolNames, boolean>;
  readonly maxInlineContentChars: number;
  readonly fetchModes: unknown;
}

interface VendoredPageAnswerRequest {
  readonly question: string;
  readonly pageText: string;
  readonly sourceUrl: string;
  readonly model?: string;
  readonly images?: ReadonlyArray<{
    readonly data: string;
    readonly mimeType: string;
    readonly label?: string;
  }>;
}

interface VendoredWebToolCoreInstance {
  webSearch(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    call?: { readonly extensionContext?: unknown },
  ): Promise<VendoredWebToolResult>;
  fetchContent(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    call?: { readonly extensionContext?: unknown },
  ): Promise<VendoredWebToolResult>;
  getSearchContent(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<VendoredWebToolResult>;
  sourceCheck(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    call?: { readonly extensionContext?: unknown },
  ): Promise<VendoredWebToolResult>;
}

interface VendoredWebToolCoreModule {
  readonly DEFAULT_TOOL_NAMES: VendoredToolNames;
  loadConfig(): Record<string, unknown>;
  isToolEnabled(config: Record<string, unknown>, key: keyof VendoredToolNames): boolean;
  getMaxInlineContentChars(config?: Record<string, unknown>): number;
  resolveFetchModeConfig(config: Record<string, unknown>): unknown;
  createWebToolCore(host: {
    readonly settings: VendoredWebToolCoreSettings;
    storeFetchedContent(id: string, data: unknown): void;
    publishResult?(data: { readonly id: string }): void;
    answerFromPage?(
      request: VendoredPageAnswerRequest,
      extensionContext: unknown,
      signal?: AbortSignal,
    ): Promise<{ readonly text: string; readonly usage?: Usage }>;
    readonly extractOptions?: { readonly rejectDirectImages?: string };
  }): VendoredWebToolCoreInstance;
  markToolError<T extends VendoredWebToolResult>(result: T): T;
}

interface VendoredStorageModule {
  storeResult(id: string, data: unknown): void;
  deleteResult(id: string): void;
}

interface VendoredPageQueryModule {
  answerFromPage(
    input: VendoredPageAnswerRequest,
    ctx: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly usage?: Usage }>;
}

interface VendoredRetrievalOnlyModule {
  getRetrievalOnlyPolicy(config?: Record<string, unknown>): { readonly enabled: boolean };
}

interface LoadedWebToolRuntime {
  readonly key: string;
  readonly managedDir: string;
  readonly enabledTools: Record<keyof VendoredToolNames, boolean>;
  readonly core: VendoredWebToolCoreInstance;
  readonly markToolError: VendoredWebToolCoreModule['markToolError'];
}

interface ModuleResolveContext {
  readonly conditions: readonly string[];
  readonly importAttributes: Record<string, string>;
  readonly parentURL?: string;
}

interface ModuleResolveResult {
  readonly format?: string | null;
  readonly importAttributes?: Record<string, string>;
  readonly shortCircuit?: boolean;
  readonly url: string;
}

type NextResolve = (
  specifier: string,
  context?: ModuleResolveContext,
) => ModuleResolveResult;

interface NodeModuleWithRegisterHooks {
  registerHooks?: (hooks: {
    resolve?: (
      specifier: string,
      context: ModuleResolveContext,
      nextResolve: NextResolve,
    ) => ModuleResolveResult;
  }) => unknown;
}

const requireFromHere = nodeModule.createRequire(import.meta.url);
let hooksInstalled = false;
let cachedRepoRoot: string | undefined;
let ephemeralFallbackHomeDir: string | undefined;
let importMutexChain: Promise<void> = Promise.resolve();
const runtimeCache = new Map<string, LoadedWebToolRuntime>();
const envOverlayRefCounts = new Map<string, number>();

interface CachedAuthFileSnapshot {
  readonly mtimeMs: number;
  readonly size: number;
  readonly oauthProviders: ReadonlySet<string>;
}
const authFileCache = new Map<string, CachedAuthFileSnapshot>();

function resolveSpecovoRepoRoot(): string {
  if (cachedRepoRoot) {
    return cachedRepoRoot;
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidatePkg = path.join(dir, 'package.json');
    if (fs.existsSync(candidatePkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidatePkg, 'utf8')) as {
          readonly name?: string;
        };
        if (parsed.name === 'specovo') {
          cachedRepoRoot = dir;
          return dir;
        }
      } catch {
        // Keep walking up.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  cachedRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  return cachedRepoRoot;
}

function ensureVendorBundlePresent(): string {
  const repoRoot = resolveSpecovoRepoRoot();
  const vendorDir = path.join(repoRoot, 'dist', 'vendor', 'pi-web-access');
  const entryFile = path.join(vendorDir, 'web-tool-core.js');
  const loaderPath = path.join(vendorDir, '_loader.cjs');
  if (!fs.existsSync(entryFile) || !fs.existsSync(loaderPath)) {
    const buildScript = path.join(repoRoot, 'scripts', 'build-web-access-core.mjs');
    execFileSync(process.execPath, [buildScript], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  }
  return vendorDir;
}

function ensureVendorResolveHookInstalled(): void {
  if (hooksInstalled) {
    return;
  }
  const registerHooksFn = (nodeModule as unknown as NodeModuleWithRegisterHooks).registerHooks;
  if (typeof registerHooksFn !== 'function') {
    throw new Error(
      'Node.js runtime does not support module.registerHooks (requires Node.js >= 22.15 / 26 LTS)',
    );
  }
  const piWebAccessPkgUrl = pathToFileURL(
    requireFromHere.resolve('pi-web-access/package.json'),
  ).href;

  registerHooksFn({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('/dist/vendor/pi-web-access/')) {
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          const parentSearch = new URL(context.parentURL).search;
          const resolved = nextResolve(specifier, context);
          if (parentSearch && !resolved.url.includes('?')) {
            return { ...resolved, url: `${resolved.url}${parentSearch}` };
          }
          return resolved;
        }
        if (
          !specifier.startsWith('node:') &&
          !specifier.startsWith('file:') &&
          !specifier.startsWith('/')
        ) {
          return nextResolve(specifier, { ...context, parentURL: piWebAccessPkgUrl });
        }
      }
      return nextResolve(specifier, context);
    },
  });
  hooksInstalled = true;
}

function withSerializedImport<T>(task: () => Promise<T>): Promise<T> {
  const run = importMutexChain.then(task, task);
  importMutexChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const SCRUBBED_AMBIENT_COOKIE_ENV_VARS = [
  'PI_ALLOW_BROWSER_COOKIES',
  'FEYNMAN_ALLOW_BROWSER_COOKIES',
] as const;

let cookieScrubActiveCount = 0;
const savedAmbientCookieEnv = new Map<string, string>();

async function withEffectiveEnvOverlay<T>(
  effectiveEnv: NodeJS.ProcessEnv | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (cookieScrubActiveCount === 0) {
    for (const cookieKey of SCRUBBED_AMBIENT_COOKIE_ENV_VARS) {
      const existingVal = process.env[cookieKey];
      if (existingVal !== undefined) {
        savedAmbientCookieEnv.set(cookieKey, existingVal);
        delete process.env[cookieKey];
      }
    }
  }
  cookieScrubActiveCount += 1;

  const injectedKeys: string[] = [];
  if (effectiveEnv) {
    for (const [key, value] of Object.entries(effectiveEnv)) {
      if (
        typeof value !== 'string' ||
        value.length === 0 ||
        (SCRUBBED_AMBIENT_COOKIE_ENV_VARS as readonly string[]).includes(key)
      ) {
        continue;
      }
      const existingCount = envOverlayRefCounts.get(key) ?? 0;
      if (existingCount > 0) {
        envOverlayRefCounts.set(key, existingCount + 1);
        injectedKeys.push(key);
      } else if (process.env[key] === undefined) {
        process.env[key] = value;
        envOverlayRefCounts.set(key, 1);
        injectedKeys.push(key);
      }
    }
  }

  try {
    return await fn();
  } finally {
    for (const key of injectedKeys) {
      const nextCount = (envOverlayRefCounts.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        envOverlayRefCounts.delete(key);
        delete process.env[key];
      } else {
        envOverlayRefCounts.set(key, nextCount);
      }
    }
    cookieScrubActiveCount = Math.max(0, cookieScrubActiveCount - 1);
    if (cookieScrubActiveCount === 0) {
      for (const [cookieKey, prevVal] of savedAmbientCookieEnv.entries()) {
        process.env[cookieKey] = prevVal;
      }
      savedAmbientCookieEnv.clear();
    }
  }
}

function resolveEphemeralFallbackHomeDir(): string {
  if (!ephemeralFallbackHomeDir || !fs.existsSync(ephemeralFallbackHomeDir)) {
    ephemeralFallbackHomeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'specovo-web-access-ephemeral-'),
    );
    fs.chmodSync(ephemeralFallbackHomeDir, 0o700);
  }
  return ephemeralFallbackHomeDir;
}

function materializeEffectiveRuntimeDir(params: {
  readonly store: SpecovoStore;
  readonly providerOverride?: string | readonly string[];
}): { readonly targetDir: string; readonly serializedConfig: string } {
  const base = params.store.materializeManagedWebSearchConfig();
  if (params.providerOverride === undefined) {
    const serialized = `${JSON.stringify(base.sanitizedConfig, null, 2)}\n`;
    return {
      targetDir: base.dirPath,
      serializedConfig: serialized,
    };
  }

  const overlaid: Record<string, unknown> = {
    ...base.sanitizedConfig,
    provider: Array.isArray(params.providerOverride)
      ? [...params.providerOverride]
      : params.providerOverride,
  };
  if (Object.prototype.hasOwnProperty.call(overlaid, 'searchProvider')) {
    overlaid.searchProvider = overlaid.provider;
  }
  const serialized = `${JSON.stringify(overlaid, null, 2)}\n`;
  const profileHash = crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 12);
  const profileDir = path.join(base.dirPath, 'profiles', profileHash);
  const profileConfigPath = path.join(profileDir, 'web-search.json');

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(profileDir, 0o700);

  let upToDate = false;
  if (fs.existsSync(profileConfigPath)) {
    try {
      if (fs.readFileSync(profileConfigPath, 'utf8') === serialized) {
        fs.chmodSync(profileConfigPath, 0o600);
        upToDate = true;
      }
    } catch {
      upToDate = false;
    }
  }
  if (!upToDate) {
    atomicWriteFileSync(profileConfigPath, serialized, { mode: 0o600 });
    fs.chmodSync(profileConfigPath, 0o600);
  }

  return {
    targetDir: profileDir,
    serializedConfig: serialized,
  };
}

async function getOrLoadWebToolRuntime(params: {
  readonly store: SpecovoStore;
  readonly providerOverride?: string | readonly string[];
}): Promise<LoadedWebToolRuntime> {
  ensureVendorResolveHookInstalled();
  const vendorDir = ensureVendorBundlePresent();
  const { targetDir, serializedConfig } = materializeEffectiveRuntimeDir(params);
  const runtimeKey = crypto
    .createHash('sha256')
    .update(`${targetDir}\0${serializedConfig}`)
    .digest('hex')
    .slice(0, 16);

  const cached = runtimeCache.get(runtimeKey);
  if (cached) {
    runtimeCache.delete(runtimeKey);
    runtimeCache.set(runtimeKey, cached);
    return cached;
  }

  return withSerializedImport(async () => {
    const doubleCheck = runtimeCache.get(runtimeKey);
    if (doubleCheck) {
      return doubleCheck;
    }

    const previousPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = targetDir;
    let coreMod: VendoredWebToolCoreModule;
    let storageMod: VendoredStorageModule;
    let pageQueryMod: VendoredPageQueryModule;
    let retrievalOnlyMod: VendoredRetrievalOnlyModule;
    try {
      const nativeDynamicImport = requireFromHere(path.join(vendorDir, '_loader.cjs')) as <
        T = unknown,
      >(
        specifier: string,
      ) => Promise<T>;
      const query = `?cfg=${runtimeKey}`;
      [coreMod, storageMod, pageQueryMod, retrievalOnlyMod] = await Promise.all([
        nativeDynamicImport<VendoredWebToolCoreModule>(
          `${pathToFileURL(path.join(vendorDir, 'web-tool-core.js')).href}${query}`,
        ),
        nativeDynamicImport<VendoredStorageModule>(
          `${pathToFileURL(path.join(vendorDir, 'storage.js')).href}${query}`,
        ),
        nativeDynamicImport<VendoredPageQueryModule>(
          `${pathToFileURL(path.join(vendorDir, 'page-query.js')).href}${query}`,
        ),
        nativeDynamicImport<VendoredRetrievalOnlyModule>(
          `${pathToFileURL(path.join(vendorDir, 'retrieval-only.js')).href}${query}`,
        ),
      ]);
    } finally {
      if (previousPiDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousPiDir;
      }
    }

    const config = coreMod.loadConfig();
    retrievalOnlyMod.getRetrievalOnlyPolicy(config);
    const enabledTools: Record<keyof VendoredToolNames, boolean> = {
      webSearch: coreMod.isToolEnabled(config, 'webSearch'),
      sourceCheck: coreMod.isToolEnabled(config, 'sourceCheck'),
      fetchContent: coreMod.isToolEnabled(config, 'fetchContent'),
      getSearchContent: coreMod.isToolEnabled(config, 'getSearchContent'),
    };
    const settings: VendoredWebToolCoreSettings = {
      toolNames: { ...coreMod.DEFAULT_TOOL_NAMES },
      enabledTools,
      maxInlineContentChars: coreMod.getMaxInlineContentChars(config),
      fetchModes: coreMod.resolveFetchModeConfig(config),
    };

    const storedIds: string[] = [];
    const remember = (id: string): void => {
      storedIds.push(id);
      while (storedIds.length > MAX_STORED_RESULTS) {
        const oldest = storedIds.shift();
        if (oldest) {
          storageMod.deleteResult(oldest);
        }
      }
    };

    const core = coreMod.createWebToolCore({
      settings,
      storeFetchedContent(id, data) {
        storageMod.storeResult(id, data);
        remember(id);
      },
      publishResult(data) {
        remember(data.id);
      },
      answerFromPage(request, extensionContext, signal) {
        return pageQueryMod.answerFromPage(request, extensionContext, signal);
      },
      extractOptions: {
        rejectDirectImages: DIRECT_IMAGE_REJECTION_MESSAGE,
      },
    });

    const loaded: LoadedWebToolRuntime = {
      key: runtimeKey,
      managedDir: targetDir,
      enabledTools,
      core,
      markToolError: coreMod.markToolError,
    };

    if (runtimeCache.size >= MAX_CACHED_RUNTIMES) {
      const oldestKey = runtimeCache.keys().next().value;
      if (oldestKey !== undefined) {
        runtimeCache.delete(oldestKey);
      }
    }
    runtimeCache.set(runtimeKey, loaded);
    return loaded;
  });
}

function readOAuthProvidersSync(authFilePath: string | undefined): ReadonlySet<string> {
  if (!authFilePath || !fs.existsSync(authFilePath)) {
    return new Set();
  }
  try {
    const stat = fs.statSync(authFilePath);
    const cached = authFileCache.get(authFilePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.oauthProviders;
    }
    const parsed = parseJsonc(fs.readFileSync(authFilePath, 'utf8'), authFilePath);
    const oauthProviders = new Set<string>();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [providerId, cred] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          cred &&
          typeof cred === 'object' &&
          !Array.isArray(cred) &&
          (cred as { readonly type?: unknown }).type === 'oauth'
        ) {
          oauthProviders.add(providerId);
        }
      }
    }
    authFileCache.set(authFilePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      oauthProviders,
    });
    return oauthProviders;
  } catch {
    return new Set();
  }
}

export interface BridgedModelRegistry {
  getAll(): readonly Model<Api>[];
  getAvailable(): readonly Model<Api>[];
  find(provider: string, id: string): Model<Api> | undefined;
  findOfType: Models['getModelOfType'];
  classify: Models['classify'];
  isUsingOAuth(model: { readonly provider: string }): boolean;
  getProviderAuth(providerId: string): ReturnType<Models['getAuth']>;
  getApiKeyAndHeaders(model: AnyModel): Promise<
    | {
        readonly ok: true;
        readonly apiKey?: string;
        readonly headers?: Record<string, string | null>;
        readonly baseUrl?: string;
      }
    | {
        readonly ok: false;
        readonly error: string;
      }
  >;
  streamSimple: Models['streamSimple'];
}

export interface BridgedExtensionContext {
  readonly hasUI: false;
  readonly model: Model<Api> | undefined;
  readonly scopedModels: readonly never[];
  readonly sessionManager: {
    getSessionId(): string;
  };
  readonly modelRegistry: BridgedModelRegistry;
}

/**
 * Bridges `@earendil-works/pi-ai` `Models` + active role `Model` + `SPECOVO_HOME/auth.json`
 * OAuth state into the `ExtensionContext` contract expected by `pi-web-access` `WebToolCore`.
 */
export async function buildWebToolExtensionContext(params: {
  readonly models: Models;
  readonly currentModel?: Model<Api>;
  readonly sessionId: string;
  readonly authPath?: string;
  readonly activeRoleConfig?: Pick<
    ResolvedWorkflowRoleConfig,
    'provider' | 'model' | 'apiKeyEnvVar'
  >;
  readonly signal?: AbortSignal;
}): Promise<BridgedExtensionContext> {
  const { models, currentModel, sessionId, authPath, activeRoleConfig, signal } = params;
  const allModels = models.getModels();
  const availableModels = await models
    .getAvailable(undefined, signal ? { signal } : undefined)
    .catch(() => allModels);
  const oauthProviders = readOAuthProvidersSync(authPath);

  const modelRegistry: BridgedModelRegistry = {
    getAll: () => [...models.getModels()],
    getAvailable: () => availableModels,
    find: (provider, id) => models.getModel(provider, id),
    findOfType: (type, provider, id) => models.getModelOfType(type, provider, id),
    classify: (model, context, options) => models.classify(model, context, options),
    isUsingOAuth: (candidate) => {
      if (
        activeRoleConfig &&
        activeRoleConfig.provider === candidate.provider &&
        activeRoleConfig.apiKeyEnvVar?.trim()
      ) {
        return false;
      }
      return oauthProviders.has(candidate.provider);
    },
    getProviderAuth: (providerId) => models.getAuth(providerId),
    getApiKeyAndHeaders: async (model) => {
      try {
        const resolved = await models.getAuth(model);
        if (!resolved) {
          return {
            ok: false,
            error: `No credentials configured for provider "${model.provider}"`,
          };
        }
        return {
          ok: true,
          ...(resolved.auth.apiKey !== undefined ? { apiKey: resolved.auth.apiKey } : {}),
          ...(resolved.auth.headers !== undefined ? { headers: resolved.auth.headers } : {}),
          ...(resolved.auth.baseUrl !== undefined ? { baseUrl: resolved.auth.baseUrl } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    streamSimple: (model, context, options) => models.streamSimple(model, context, options),
  };

  return {
    hasUI: false,
    model: currentModel,
    scopedModels: [],
    sessionManager: {
      getSessionId: () => sessionId,
    },
    modelRegistry,
  };
}

/**
 * Validates `fetch_content` `url` / `urls` targets at the `pi-durable` adapter boundary
 * BEFORE `WebToolCore` executes, rejecting local filesystem paths, relative PDF/video paths,
 * `file://` URIs, and any non-`http:`/`https:` schemes.
 */
export function validateHttpFetchTargets(params: {
  readonly url?: unknown;
  readonly urls?: unknown;
}):
  | { readonly ok: true; readonly urls: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const candidates: unknown[] = [];
  if (Array.isArray(params.urls) && params.urls.length > 0) {
    candidates.push(...params.urls);
  } else if (params.url !== undefined) {
    candidates.push(params.url);
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      error:
        "No URL provided. Pass 'url' (an http:// or https:// URL) or 'urls' (a non-empty array of http:// or https:// URLs).",
    };
  }

  const normalizedUrls: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      return {
        ok: false,
        error: 'Each URL passed to fetch_content must be a non-empty http:// or https:// URL string.',
      };
    }
    const trimmed = candidate.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      return {
        ok: false,
        error: `Rejected target "${trimmed}": fetch_content only permits http:// and https:// URLs (local filesystem paths and non-HTTP schemes are forbidden).`,
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        ok: false,
        error: `Rejected invalid URL "${trimmed}": must be a valid absolute http:// or https:// URL.`,
      };
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return {
        ok: false,
        error: `Rejected target "${trimmed}": fetch_content only permits http:// and https:// URLs with a valid hostname.`,
      };
    }
    normalizedUrls.push(trimmed);
  }

  return { ok: true, urls: normalizedUrls };
}

function repairStringifiedArrayFields<T>(rawArgs: unknown, arrayKeys: readonly string[]): T {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return rawArgs as T;
  }
  const source = rawArgs as Record<string, unknown>;
  let cloned: Record<string, unknown> | undefined;
  for (const key of arrayKeys) {
    const val = source[key];
    if (typeof val !== 'string') {
      continue;
    }
    const trimmed = val.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        cloned ??= { ...source };
        cloned[key] = parsed;
      }
    } catch {
      // Leave untouched for schema validation.
    }
  }
  return (cloned ?? source) as T;
}

function toJsonObjectSafe(details: Record<string, unknown> | undefined): JsonObject {
  if (!details) {
    return {};
  }
  try {
    const converted = JSON.parse(JSON.stringify(details)) as unknown;
    if (converted && typeof converted === 'object' && !Array.isArray(converted)) {
      return converted as JsonObject;
    }
  } catch {
    // Fall back to empty details object if non-serializable values were attached.
  }
  return {};
}

function convertWebToolResult(result: VendoredWebToolResult): ToolExecutionResult<JsonObject> {
  const output: NonNullable<ToolExecutionResult['output']> = [];
  for (const block of result.content) {
    if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      output.push({
        type: 'image',
        data: block.data,
        mimeType: block.mimeType,
      });
    } else if (block.type === 'text' && typeof block.text === 'string') {
      output.push({
        type: 'text',
        text: block.text,
      });
    }
  }
  if (output.length === 0) {
    output.push({ type: 'text', text: '' });
  }

  return {
    output,
    details: toJsonObjectSafe(result.details),
    ...(result.isError ? { isError: true } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

function buildDisabledToolResult(reason: string, toolName: string): ToolExecutionResult<JsonObject> {
  return {
    output: [{ type: 'text', text: `Error: ${reason}` }],
    details: { error: reason, tool: toolName },
    isError: true,
  };
}

const ProviderSelectionSchema = Type.Union(
  [Type.String(), Type.Array(Type.String(), { minItems: 1 })],
  {
    description:
      'auto (default), all, a search provider name, or an array of provider names; omit to use the configured default.',
  },
);

const RecencyFilterSchema = Type.Union([
  Type.Literal('day'),
  Type.Literal('week'),
  Type.Literal('month'),
  Type.Literal('year'),
]);

export const WebSearchParametersSchema = Type.Object(
  {
    queries: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Preferred; up to 3 varied search queries run concurrently.',
      }),
    ),
    query: Type.Optional(Type.String({ description: 'Single search query.' })),
    objective: Type.Optional(
      Type.String({
        maxLength: 4096,
        description: 'High-level research objective (used by Exa and Parallel).',
      }),
    ),
    numResults: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 20, description: 'Results per query (default 5).' }),
    ),
    includeContent: Type.Optional(
      Type.Boolean({ description: 'Also fetch full page content for top results.' }),
    ),
    recencyFilter: Type.Optional(RecencyFilterSchema),
    domainFilter: Type.Optional(
      Type.Array(Type.String(), { description: 'Allowed domains, or prefix "-" to exclude.' }),
    ),
    category: Type.Optional(Type.String({ description: 'Exa category filter, e.g. "news".' })),
    model: Type.Optional(
      Type.String({
        description: 'Optional provider-specific search model override.',
      }),
    ),
    provider: Type.Optional(ProviderSelectionSchema),
  },
  { additionalProperties: false },
);
export type WebSearchParameters = Static<typeof WebSearchParametersSchema>;

export const FetchContentParametersSchema = Type.Object(
  {
    url: Type.Optional(Type.String({ description: 'HTTP or HTTPS URL to fetch.' })),
    urls: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Multiple HTTP or HTTPS URLs to fetch in parallel.',
      }),
    ),
    mode: Type.Optional(
      Type.Union(
        [
          Type.Literal('readable'),
          Type.Literal('raw'),
          Type.Literal('answer'),
          Type.Literal('extract'),
        ],
        {
          description:
            'readable (default markdown), raw (exact response text), answer (targeted Q&A using prompt), or extract (structured fields).',
        },
      ),
    ),
    prompt: Type.Optional(
      Type.String({
        description: 'Question to answer from the fetched page when mode is "answer".',
      }),
    ),
    answerModel: Type.Optional(
      Type.String({
        description: 'Optional "provider/model-id" override when mode is "answer".',
      }),
    ),
    fields: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: 'Structured field definitions when mode is "extract".',
      }),
    ),
  },
  { additionalProperties: false },
);
export type FetchContentParameters = Static<typeof FetchContentParametersSchema>;

export const GetSearchContentParametersSchema = Type.Object(
  {
    responseId: Type.String({
      minLength: 1,
      description: 'Stored responseId returned by web_search, fetch_content, or source_check.',
    }),
    query: Type.Optional(Type.String()),
    queryIndex: Type.Optional(Type.Integer({ minimum: 0 })),
    url: Type.Optional(Type.String()),
    urlIndex: Type.Optional(Type.Integer({ minimum: 0 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Characters to return; omit for the configured maximum page size.',
      }),
    ),
    findText: Type.Optional(
      Type.Union(
        [
          Type.String({ minLength: 1, maxLength: 500 }),
          Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 10 }),
        ],
        { description: 'Search passages within stored content instead of offset paging.' },
      ),
    ),
    findMode: Type.Optional(
      Type.Union([
        Type.Literal('exact'),
        Type.Literal('case-insensitive'),
        Type.Literal('fuzzy'),
      ]),
    ),
  },
  { additionalProperties: false },
);
export type GetSearchContentParameters = Static<typeof GetSearchContentParametersSchema>;

export const SourceCheckParametersSchema = Type.Object(
  {
    claim: Type.String({
      minLength: 1,
      description: 'Specific factual assertion or claim to verify against cited web sources.',
    }),
    queries: Type.Optional(
      Type.Array(Type.String(), { description: 'Optional custom queries (defaults to claim).' }),
    ),
    numResults: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 20, description: 'Results per query (default 5).' }),
    ),
    fetchContent: Type.Optional(
      Type.Boolean({ description: 'Fetch top 5 pages to extract exact cited passages.' }),
    ),
    recencyFilter: Type.Optional(RecencyFilterSchema),
    domainFilter: Type.Optional(
      Type.Array(Type.String(), { description: 'Allowed domains, or prefix "-" to exclude.' }),
    ),
    provider: Type.Optional(ProviderSelectionSchema),
  },
  { additionalProperties: false },
);
export type SourceCheckParameters = Static<typeof SourceCheckParametersSchema>;

export interface CreateWebAccessExtensionOptions {
  readonly specovoHome?: string;
  readonly store?: SpecovoStore;
  readonly resolveWebConfig?: () => ResolvedWorkflowWebConfig;
  readonly getModels?: () => Models;
  readonly getActiveRoleConfig?: () =>
    | Pick<ResolvedWorkflowRoleConfig, 'provider' | 'model' | 'apiKeyEnvVar'>
    | undefined;
  readonly resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
}

/**
 * Creates the in-repo `pi-durable` Web Access `Extension` wrapping `pi-web-access`'s
 * host-neutral `WebToolCore` (`web_search`, `fetch_content`, `get_search_content`, `source_check`).
 */
export function createWebAccessExtension(
  options: CreateWebAccessExtensionOptions = {},
): Extension<ToolRegistration<any, JsonValue, JsonValue>> {
  let cachedStore: SpecovoStore | undefined = options.store;

  const resolveStore = (): SpecovoStore => {
    if (cachedStore) {
      return cachedStore;
    }
    const homeDir = options.specovoHome
      ? path.resolve(options.specovoHome)
      : resolveEphemeralFallbackHomeDir();
    cachedStore = new SpecovoStore({ homeDir });
    return cachedStore;
  };

  const resolveWebConfig = (): ResolvedWorkflowWebConfig => {
    if (options.resolveWebConfig) {
      return options.resolveWebConfig();
    }
    return { enabled: DEFAULT_WORKFLOW_WEB_ENABLED };
  };

  const resolveEffectiveEnv = (): NodeJS.ProcessEnv => {
    if (options.resolveEffectiveEnv) {
      return options.resolveEffectiveEnv();
    }
    return resolveStore().getEffectiveEnv();
  };

  const prepareCallContext = async (
    api: ToolExecutionApi<JsonObject>,
    context: Context,
    providerOverride?: string | readonly string[],
  ): Promise<{
    readonly runtime: LoadedWebToolRuntime;
    readonly extensionContext: BridgedExtensionContext;
    readonly effectiveEnv: NodeJS.ProcessEnv;
  }> => {
    const store = resolveStore();
    const effectiveEnv = resolveEffectiveEnv();
    const models = options.getModels?.() ?? api.models;
    const agent = await api.agent(context);
    const activeRole = options.getActiveRoleConfig?.();
    const currentModel = agent.model
      ? models.getModel(agent.model.provider, agent.model.modelId)
      : activeRole
        ? models.getModel(activeRole.provider, activeRole.model)
        : undefined;
    const authPath = options.specovoHome
      ? createSpecovoPaths(path.resolve(options.specovoHome)).authPath
      : store.paths.authPath;

    const [runtime, extensionContext] = await Promise.all([
      getOrLoadWebToolRuntime({
        store,
        providerOverride,
      }),
      buildWebToolExtensionContext({
        models,
        currentModel,
        sessionId: String(api.conversationId),
        authPath,
        activeRoleConfig: activeRole,
        signal: context.abortSignal,
      }),
    ]);

    return { runtime, extensionContext, effectiveEnv };
  };

  const webSearchTool = defineTool({
    name: 'web_search',
    description:
      'Search the web for sources or answers. Full results are stored for retrieval with get_search_content by responseId. Prefer 2-4 varied queries.',
    parameters: WebSearchParametersSchema,
    replay: 'safe',
    prepareArguments: (rawArgs) =>
      repairStringifiedArrayFields<WebSearchParameters>(rawArgs, ['queries', 'domainFilter']),
    async execute(args, api, context) {
      const webCfg = resolveWebConfig();
      if (!webCfg.enabled) {
        return buildDisabledToolResult(
          'Web retrieval tools (web_search) are disabled for this project by workflow.web.enabled = false.',
          'web_search',
        );
      }
      const { runtime, extensionContext, effectiveEnv } = await prepareCallContext(
        api,
        context,
        webCfg.provider,
      );
      if (!runtime.enabledTools.webSearch) {
        return buildDisabledToolResult(
          'web_search is disabled in SPECOVO_HOME/web-search.json.',
          'web_search',
        );
      }
      const { proxy: _ignoredProxy, ...safeSearchArgs } = args as Record<string, unknown>;
      const result = await withEffectiveEnvOverlay(effectiveEnv, async () =>
        runtime.markToolError(
          await runtime.core.webSearch(safeSearchArgs, context.abortSignal, {
            extensionContext,
          }),
        ),
      );
      return convertWebToolResult(result);
    },
  });

  const fetchContentTool = defineTool({
    name: 'fetch_content',
    description:
      'Fetch web pages, Markdown/JSON endpoints, remote PDFs, and GitHub repositories over HTTP(S). Full content is stored for retrieval with get_search_content by responseId.',
    parameters: FetchContentParametersSchema,
    replay: 'safe',
    prepareArguments: (rawArgs) =>
      repairStringifiedArrayFields<FetchContentParameters>(rawArgs, ['urls']),
    async execute(args, api, context) {
      const webCfg = resolveWebConfig();
      if (!webCfg.enabled) {
        return buildDisabledToolResult(
          'Web retrieval tools (fetch_content) are disabled for this project by workflow.web.enabled = false.',
          'fetch_content',
        );
      }
      const targetValidation = validateHttpFetchTargets(args);
      if (!targetValidation.ok) {
        return {
          output: [{ type: 'text', text: `Error: ${targetValidation.error}` }],
          details: { error: targetValidation.error },
          isError: true,
        };
      }

      const { runtime, extensionContext, effectiveEnv } = await prepareCallContext(
        api,
        context,
        webCfg.provider,
      );
      if (!runtime.enabledTools.fetchContent) {
        return buildDisabledToolResult(
          'fetch_content is disabled in SPECOVO_HOME/web-search.json.',
          'fetch_content',
        );
      }

      const sanitizedArgs: Record<string, unknown> = {
        ...(args.urls !== undefined
          ? { urls: [...targetValidation.urls] }
          : { url: targetValidation.urls[0] }),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.answerModel !== undefined ? { answerModel: args.answerModel } : {}),
        ...(args.fields !== undefined ? { fields: args.fields } : {}),
      };

      const result = await withEffectiveEnvOverlay(effectiveEnv, async () =>
        runtime.markToolError(
          await runtime.core.fetchContent(sanitizedArgs, context.abortSignal, {
            extensionContext,
          }),
        ),
      );
      return convertWebToolResult(result);
    },
  });

  const getSearchContentTool = defineTool({
    name: 'get_search_content',
    description:
      'Page through or search stored content returned by web_search, fetch_content, or source_check using its responseId.',
    parameters: GetSearchContentParametersSchema,
    replay: 'safe',
    prepareArguments: (rawArgs) =>
      repairStringifiedArrayFields<GetSearchContentParameters>(rawArgs, ['findText']),
    async execute(args, api, context) {
      const webCfg = resolveWebConfig();
      if (!webCfg.enabled) {
        return buildDisabledToolResult(
          'Web retrieval tools (get_search_content) are disabled for this project by workflow.web.enabled = false.',
          'get_search_content',
        );
      }
      const { runtime, effectiveEnv } = await prepareCallContext(
        api,
        context,
        webCfg.provider,
      );
      if (!runtime.enabledTools.getSearchContent) {
        return buildDisabledToolResult(
          'get_search_content is disabled in SPECOVO_HOME/web-search.json.',
          'get_search_content',
        );
      }
      const result = await withEffectiveEnvOverlay(effectiveEnv, async () =>
        runtime.markToolError(
          await runtime.core.getSearchContent(
            args as Record<string, unknown>,
            context.abortSignal,
          ),
        ),
      );
      return convertWebToolResult(result);
    },
  });

  const sourceCheckTool = defineTool({
    name: 'source_check',
    description:
      'Gather cited web sources and passages about a specific factual claim for verification.',
    parameters: SourceCheckParametersSchema,
    replay: 'safe',
    prepareArguments: (rawArgs) =>
      repairStringifiedArrayFields<SourceCheckParameters>(rawArgs, ['queries', 'domainFilter']),
    async execute(args, api, context) {
      const webCfg = resolveWebConfig();
      if (!webCfg.enabled) {
        return buildDisabledToolResult(
          'Web retrieval tools (source_check) are disabled for this project by workflow.web.enabled = false.',
          'source_check',
        );
      }
      const { runtime, extensionContext, effectiveEnv } = await prepareCallContext(
        api,
        context,
        webCfg.provider,
      );
      if (!runtime.enabledTools.sourceCheck) {
        return buildDisabledToolResult(
          'source_check is disabled in SPECOVO_HOME/web-search.json.',
          'source_check',
        );
      }
      const { proxy: _ignoredProxy, ...safeSourceCheckArgs } = args as Record<string, unknown>;
      const result = await withEffectiveEnvOverlay(effectiveEnv, async () =>
        runtime.markToolError(
          await runtime.core.sourceCheck(safeSourceCheckArgs, context.abortSignal, {
            extensionContext,
          }),
        ),
      );
      return convertWebToolResult(result);
    },
  });

  return defineExtension({
    name: 'specovo-web-access',
    tools: [
      webSearchTool,
      fetchContentTool,
      getSearchContentTool,
      sourceCheckTool,
    ] as ToolRegistration<any, JsonValue, JsonValue>[],
  });
}

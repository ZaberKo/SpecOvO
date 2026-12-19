import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AuthContext,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  MutableModels,
} from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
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

/**
 * Constructs a `builtinModels()` catalog wired with SpecOvO's environment-first
 * `orchestrator.apiKeyEnvVar` bridge, ambient provider env lookup, and optional
 * host `~/.pi/agent/auth.json` credential support.
 */
export function createConfiguredModels(options: CreateConfiguredModelsOptions): MutableModels {
  const env = options.env ?? process.env;
  return builtinModels({
    credentials: new SpecovoCredentialStore(options),
    authContext: createSpecovoAuthContext(env),
  });
}

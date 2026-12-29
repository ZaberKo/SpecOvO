import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export interface ConfigProviderCatalog {
  listProviders(): Array<{ id: string; label: string }>;
  listModels(providerId: string): Array<{ id: string; label: string }>;
  /**
   * Optional list of provider IDs authenticated in `auth.json`
   * (`~/.specovo/auth.json` + `~/.pi/agent/auth.json`).
   * When provided, workflow `provider/model` dropdowns enumerate ONLY models
   * from these authenticated providers (plus the currently configured value).
   */
  listAuthenticatedProviders?(): string[];
}

function isValidAuthJsonCredential(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "api_key") {
    return record.key === undefined || typeof record.key === "string";
  }
  if (record.type === "oauth") {
    return (
      typeof record.refresh === "string" &&
      typeof record.access === "string" &&
      typeof record.expires === "number"
    );
  }
  return false;
}

function readAuthJsonProviderKeysSync(filePath: string | null | undefined): string[] {
  if (!filePath) {
    return [];
  }
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return [];
    }
    const keys: string[] = [];
    for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = providerId.trim();
      if (cleanId && isValidAuthJsonCredential(entry)) {
        keys.push(cleanId);
      }
    }
    return keys;
  } catch {
    return [];
  }
}

function resolveDefaultPiAuthJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  const customAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (customAgentDir) {
    return path.join(customAgentDir, "auth.json");
  }
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, ".pi", "agent", "auth.json");
}

/**
 * Synchronously reads authenticated provider IDs from `~/.specovo/auth.json`
 * and optional host `~/.pi/agent/auth.json` without exposing any secret values.
 */
export function readAuthenticatedAuthJsonProviders(options: {
  readonly specovoAuthPath?: string | null;
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
}): string[] {
  const resolvedEnv = typeof options.env === "function" ? options.env() : options.env;
  const effectivePiPath =
    options.piAuthPath === undefined
      ? resolveDefaultPiAuthJsonPath(resolvedEnv)
      : options.piAuthPath;
  const set = new Set<string>();
  for (const id of readAuthJsonProviderKeysSync(options.specovoAuthPath)) {
    set.add(id);
  }
  for (const id of readAuthJsonProviderKeysSync(effectivePiPath)) {
    set.add(id);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export interface CreatePiAiProviderCatalogOptions {
  readonly models?: Models;
  readonly specovoAuthPath?: string | null;
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
}

/**
 * Default provider/model catalog backed by `@earendil-works/pi-ai` `builtinModels()`,
 * optionally scoped to providers authenticated in `auth.json` (`~/.specovo/auth.json`
 * + `~/.pi/agent/auth.json`).
 */
export function createPiAiProviderCatalog(
  modelsOrOptions?: Models | CreatePiAiProviderCatalogOptions,
): ConfigProviderCatalog {
  const isModelsArg =
    modelsOrOptions !== undefined &&
    typeof (modelsOrOptions as Models).getProviders === "function";
  const opts: CreatePiAiProviderCatalogOptions = isModelsArg
    ? { models: modelsOrOptions as Models }
    : ((modelsOrOptions as CreatePiAiProviderCatalogOptions | undefined) ?? {});

  const registry = opts.models ?? builtinModels();
  const hasAuthPaths =
    opts.specovoAuthPath !== undefined || opts.piAuthPath !== undefined;

  return {
    listProviders(): Array<{ id: string; label: string }> {
      return registry
        .getProviders()
        .map((p) => ({
          id: p.id,
          label: p.name && p.name !== p.id ? `${p.id} (${p.name})` : p.id,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },
    listModels(providerId: string): Array<{ id: string; label: string }> {
      const cleanProvider = providerId.trim();
      if (!cleanProvider) {
        return [];
      }
      const rawModels = registry.getModels(cleanProvider) ?? [];
      return rawModels.map((m) => ({
        id: m.id,
        label: m.id,
      }));
    },
    ...(hasAuthPaths
      ? {
          listAuthenticatedProviders(): string[] {
            return readAuthenticatedAuthJsonProviders({
              specovoAuthPath: opts.specovoAuthPath,
              piAuthPath: opts.piAuthPath,
              env: opts.env,
            });
          },
        }
      : {}),
  };
}

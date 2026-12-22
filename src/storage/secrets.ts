import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MissingSecretEnvError, SecretIsolationError, StorageError } from './errors.js';
import { atomicWriteFileSync } from './jsonc.js';

export const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const DEFAULT_FEISHU_APP_SECRET_ENV_VAR = 'FEISHU_APP_SECRET';

const FORBIDDEN_SECRET_FIELD_NAMES = new Set([
  'appSecret',
  'app_secret',
  'apiKey',
  'api_key',
  'secretKey',
  'secret_key',
  'accessToken',
  'access_token',
  'botSecret',
  'bot_secret',
  'clientSecret',
  'client_secret',
  'password',
  'privateKey',
  'private_key',
]);

const ENV_REF_FIELD_NAMES = new Set(['appSecretEnvVar', 'apiKeyEnvVar']);

const RAW_SECRET_VALUE_PATTERN =
  /^(?:sk-[a-zA-Z0-9_-]{16,}|Bearer\s+\S{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/**
 * Recursively asserts that an object destined for `.jsonc` serialization
 * contains zero raw secret fields or secret literal values.
 */
export function assertNoEmbeddedSecrets(value: unknown, currentPath = ''): void {
  if (value === null || value === undefined) {
    return;
  }

  if (typeof value === 'string') {
    if (RAW_SECRET_VALUE_PATTERN.test(value)) {
      throw new SecretIsolationError(
        currentPath || '/',
        'Raw credential or private key literal must never be persisted to .jsonc files',
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoEmbeddedSecrets(value[index], `${currentPath}/${index}`);
    }
    return;
  }

  if (typeof value === 'object') {
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${currentPath}/${key}`;
      if (FORBIDDEN_SECRET_FIELD_NAMES.has(key)) {
        throw new SecretIsolationError(
          nextPath,
          `Forbidden secret field "${key}"; store secrets in ~/.specovo/.env and reference only uppercase env var names`,
        );
      }
      if (ENV_REF_FIELD_NAMES.has(key) && entryValue !== undefined) {
        if (typeof entryValue !== 'string' || !ENV_VAR_NAME_PATTERN.test(entryValue)) {
          throw new SecretIsolationError(
            nextPath,
            `Field "${key}" must be an uppercase environment variable name matching ${ENV_VAR_NAME_PATTERN.source}`,
          );
        }
      }
      assertNoEmbeddedSecrets(entryValue, nextPath);
    }
  }
}

function unquoteDotEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return '';
  }

  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1]!;
        i += 1;
        if (next === 'n') {
          out += '\n';
        } else if (next === 'r') {
          out += '\r';
        } else if (next === 't') {
          out += '\t';
        } else {
          out += next;
        }
        continue;
      }
      out += ch;
    }
    return out;
  }

  // Unquoted value: strip inline ` # comment` when preceded by whitespace.
  const commentIndex = trimmed.search(/\s+#/);
  const withoutComment = commentIndex >= 0 ? trimmed.slice(0, commentIndex).trimEnd() : trimmed;
  return withoutComment;
}

export function formatDotEnvValue(value: string): string {
  if (/^[a-zA-Z0-9._:/@-]+$/.test(value)) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/**
 * Parses a `.env` file into key/value pairs without mutating `process.env`.
 */
export function parseDotEnv(content: string): Record<string, string> {
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const result: Record<string, string> = {};

  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trimStart()
      : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      continue;
    }
    const rawValue = withoutExport.slice(eqIndex + 1);
    result[key] = unquoteDotEnvValue(rawValue);
  }

  return result;
}

export function readSpecovoDotEnv(dotEnvPath: string): Record<string, string> {
  if (!fs.existsSync(dotEnvPath)) {
    return {};
  }
  return parseDotEnv(fs.readFileSync(dotEnvPath, 'utf8'));
}

/**
 * Merges `~/.specovo/.env` underneath `baseEnv`, strictly preserving any
 * pre-existing non-empty variables in `baseEnv` (`process.env > .env`).
 */
export function loadSpecovoDotEnv(
  dotEnvPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const fileEntries = readSpecovoDotEnv(dotEnvPath);
  const merged: NodeJS.ProcessEnv = { ...fileEntries };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && value !== '') {
      merged[key] = value;
    } else if (!(key in fileEntries)) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Populates `targetEnv` (`process.env` by default) from `~/.specovo/.env`
 * without overwriting any pre-existing non-empty environment variables.
 */
export function applySpecovoDotEnvToProcessEnv(
  dotEnvPath: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const fileEntries = readSpecovoDotEnv(dotEnvPath);
  const applied: Record<string, string> = {};
  for (const [key, value] of Object.entries(fileEntries)) {
    const current = targetEnv[key];
    if (current === undefined || current === '') {
      targetEnv[key] = value;
      applied[key] = value;
    }
  }
  return applied;
}

/**
 * Atomically upserts key/value secrets into `~/.specovo/.env` with strict
 * owner-only `0600` permissions while preserving existing comments and
 * unrelated variables. Passing `null` or `undefined` removes a key.
 */
export function upsertSpecovoDotEnv(
  dotEnvPath: string,
  updates: Readonly<Record<string, string | null | undefined>>,
): void {
  const validUpdates = new Map<string, string | null>();
  for (const [key, val] of Object.entries(updates)) {
    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      throw new SecretIsolationError(
        key,
        `Environment variable key "${key}" in .env must match ${ENV_VAR_NAME_PATTERN.source}`,
      );
    }
    validUpdates.set(key, val === undefined ? null : val);
  }

  const existingContent = fs.existsSync(dotEnvPath)
    ? fs.readFileSync(dotEnvPath, 'utf8')
    : '# SpecOvO local secrets (mode 0600; never synced to Feishu or exposed inside external harnesses)\n';

  const seenKeys = new Set<string>();
  const outputLines: string[] = [];

  for (const rawLine of existingContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      outputLines.push(rawLine);
      continue;
    }
    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trimStart()
      : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      outputLines.push(rawLine);
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!validUpdates.has(key)) {
      outputLines.push(rawLine);
      continue;
    }
    seenKeys.add(key);
    const replacement = validUpdates.get(key) ?? null;
    if (replacement !== null) {
      outputLines.push(`${key}=${formatDotEnvValue(replacement)}`);
    }
  }

  // Trim trailing blank lines before appending newly added keys cleanly.
  while (outputLines.length > 0 && outputLines[outputLines.length - 1] === '') {
    outputLines.pop();
  }

  for (const [key, val] of validUpdates.entries()) {
    if (!seenKeys.has(key) && val !== null) {
      outputLines.push(`${key}=${formatDotEnvValue(val)}`);
    }
  }

  const serialized = `${outputLines.join('\n')}\n`;
  atomicWriteFileSync(dotEnvPath, serialized, { mode: 0o600 });
  fs.chmodSync(dotEnvPath, 0o600);
}

/**
 * Resolves a secret from an environment dictionary (such as `store.getEffectiveEnv()`).
 * Never logs or includes secret values in thrown errors.
 */
export function resolveSecretFromEnv(
  envVarName: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof envVarName !== 'string' || !ENV_VAR_NAME_PATTERN.test(envVarName)) {
    throw new SecretIsolationError(
      'envVarName',
      `Invalid secret environment variable identifier "${String(envVarName)}"`,
    );
  }

  const raw = env[envVarName];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new MissingSecretEnvError(envVarName);
  }

  const trimmed = raw.trim();
  assert.ok(trimmed.length > 0, 'Resolved secret must be non-empty');
  return trimmed;
}

export interface ResolvedBotCredentials {
  readonly appId: string;
  readonly appSecret: string;
  readonly appSecretEnvVar: string;
}

export function resolveGlobalBotCredentials(
  feishuConfig: { readonly appId: string; readonly appSecretEnvVar?: string },
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBotCredentials {
  const appId = feishuConfig.appId.trim();
  if (appId.length === 0) {
    throw new StorageError(
      'Global Feishu Bot appId is not configured in feishu.jsonc (run `specovo setup`)',
      'ERR_SPECOVO_UNCONFIGURED_BOT',
    );
  }
  const appSecretEnvVar = feishuConfig.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
  return {
    appId,
    appSecret: resolveSecretFromEnv(appSecretEnvVar, env),
    appSecretEnvVar,
  };
}

export function isGlobalBotConfigured(
  feishuConfig: { readonly appId: string; readonly appSecretEnvVar?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!feishuConfig || feishuConfig.appId.trim().length === 0) {
    return false;
  }
  const envVar = feishuConfig.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
  const secret = env[envVar];
  return typeof secret === 'string' && secret.trim().length > 0;
}

export function resolveWorkflowRoleApiKey(
  roleConfig: { readonly apiKeyEnvVar?: string },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const envVar = roleConfig.apiKeyEnvVar;
  if (envVar === undefined) {
    return undefined;
  }
  return resolveSecretFromEnv(envVar, env);
}

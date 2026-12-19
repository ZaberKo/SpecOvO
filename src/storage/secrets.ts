import assert from 'node:assert/strict';
import { MissingSecretEnvError, SecretIsolationError } from './errors.js';

export const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;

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
          `Forbidden secret field "${key}"; store only an environment variable reference (e.g. appSecretEnvVar or apiKeyEnvVar)`,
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

/**
 * Resolves a secret exclusively from process environment variables.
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
}

export function resolveProjectBotCredentials(
  project: { readonly appId: string; readonly appSecretEnvVar: string },
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBotCredentials {
  return {
    appId: project.appId,
    appSecret: resolveSecretFromEnv(project.appSecretEnvVar, env),
  };
}

export function resolveOrchestratorApiKey(
  config: { readonly orchestrator: { readonly apiKeyEnvVar?: string } },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const envVar = config.orchestrator.apiKeyEnvVar;
  if (envVar === undefined) {
    return undefined;
  }
  return resolveSecretFromEnv(envVar, env);
}

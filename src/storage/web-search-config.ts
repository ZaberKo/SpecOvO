import fs from 'node:fs';
import { SchemaValidationError, SecretIsolationError } from './errors.js';
import { atomicWriteFileSync, parseJsonc } from './jsonc.js';
import { assertPathWithinBoundary, type SpecovoPaths } from './paths.js';
import { assertNoEmbeddedSecrets } from './secrets.js';

/**
 * Matches `$ENV_VAR` or `${ENV_VAR}` uppercase environment-variable references
 * permitted in `SPECOVO_HOME/web-search.json`.
 */
export const WEB_SEARCH_ENV_REF_PATTERN =
  /^\$(?:([A-Z][A-Z0-9_]*)|\{([A-Z][A-Z0-9_]*)\})$/;

const CREDENTIAL_PROPERTY_PATTERN =
  /(?:^apiKey$|^api_key$|ApiKey$|_api_key$|Secret$|_secret$|^secret$|Token$|_token$|^token$|Password$|_password$|^password$)/i;

const HEADERS_MAP_PROPERTY_PATTERN = /(?:^headers$|Headers$)/;

const FORBIDDEN_CREDENTIAL_HEADER_NAME_PATTERN =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)$/i;

const RAW_AUTH_HEADER_VALUE_PATTERN = /^(?:Bearer|Basic|Token|Key|ApiKey|Digest)\s+\S+/i;

const FALLBACK_ENV_REF_SCAN_PATTERN =
  /\$(?:([A-Z][A-Z0-9_]*)|\{([A-Z][A-Z0-9_]*)\})/g;

export interface ValidatedWebSearchConfig {
  readonly config: Record<string, unknown>;
  readonly referencedEnvVars: readonly string[];
}

export interface MaterializedWebSearchConfig {
  readonly dirPath: string;
  readonly configPath: string;
  readonly sanitizedConfig: Record<string, unknown>;
  readonly referencedEnvVars: readonly string[];
}

export function isWebSearchCredentialPropertyName(key: string): boolean {
  return CREDENTIAL_PROPERTY_PATTERN.test(key);
}

function validateAndScrubCredentialFields(
  value: unknown,
  referencedEnvVars: Set<string>,
  currentPath = '',
  insideHeadersMap = false,
  currentKey?: string,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (insideHeadersMap) {
      if (trimmed.startsWith('!') || trimmed.startsWith('$!') || trimmed.startsWith('$$')) {
        throw new SecretIsolationError(
          currentPath || '/',
          'Shell-command credential values ("!command") are forbidden in web-search.json headers; store raw secrets in ~/.specovo/.env and reference "$ENV_VAR" via apiKey',
        );
      }
      if (
        RAW_AUTH_HEADER_VALUE_PATTERN.test(trimmed) ||
        (currentKey !== undefined &&
          FORBIDDEN_CREDENTIAL_HEADER_NAME_PATTERN.test(currentKey) &&
          trimmed.length > 0)
      ) {
        throw new SecretIsolationError(
          currentPath || '/',
          'Authorization and credential headers are forbidden in web-search.json header maps; store secrets in ~/.specovo/.env and configure apiKey: "$ENV_VAR" with apiKeyHeader',
        );
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) =>
      validateAndScrubCredentialFields(
        item,
        referencedEnvVars,
        `${currentPath}/${index}`,
        insideHeadersMap,
        currentKey,
      ),
    );
  }

  if (typeof value === 'object') {
    const scrubbed: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${currentPath}/${key}`;

      if (insideHeadersMap) {
        if (
          (FORBIDDEN_CREDENTIAL_HEADER_NAME_PATTERN.test(key) ||
            isWebSearchCredentialPropertyName(key)) &&
          entryValue !== undefined &&
          entryValue !== null
        ) {
          throw new SecretIsolationError(
            nextPath,
            `Credential header "${key}" is forbidden in web-search.json header maps; store secrets in ~/.specovo/.env and configure apiKey: "$ENV_VAR" with apiKeyHeader`,
          );
        }
        scrubbed[key] = validateAndScrubCredentialFields(
          entryValue,
          referencedEnvVars,
          nextPath,
          true,
          key,
        );
        continue;
      }

      if (key === 'privateKey' || key === 'private_key') {
        // Leave intact for `assertNoEmbeddedSecrets` to reject immediately.
        scrubbed[key] = entryValue;
        continue;
      }

      if (isWebSearchCredentialPropertyName(key) && entryValue !== undefined && entryValue !== null) {
        if (typeof entryValue !== 'string') {
          throw new SecretIsolationError(
            nextPath,
            `Credential field "${key}" in web-search.json must be an uppercase environment variable reference like "$API_KEY" resolved from ~/.specovo/.env`,
          );
        }
        const trimmed = entryValue.trim();
        if (
          trimmed.startsWith('!') ||
          trimmed.startsWith('$!') ||
          trimmed.startsWith('$$')
        ) {
          throw new SecretIsolationError(
            nextPath,
            `Shell-command ("!command") and escaped literal credentials are forbidden in "${key}"; store raw secrets in ~/.specovo/.env and reference "$ENV_VAR"`,
          );
        }
        const match = WEB_SEARCH_ENV_REF_PATTERN.exec(trimmed);
        if (!match) {
          throw new SecretIsolationError(
            nextPath,
            `Raw credential literal in "${key}" is forbidden in web-search.json; store the secret in ~/.specovo/.env and reference "$ENV_VAR"`,
          );
        }
        const envVarName = match[1] ?? match[2];
        if (envVarName) {
          referencedEnvVars.add(envVarName);
        }
        continue;
      }

      if (key === 'proxy' && typeof entryValue === 'string' && entryValue.trim().length > 0) {
        try {
          const parsedProxy = new URL(entryValue.trim());
          if (parsedProxy.password.length > 0 || parsedProxy.username.length > 0) {
            throw new SecretIsolationError(
              nextPath,
              'Proxy URL in web-search.json must not embed inline username or password credentials',
            );
          }
        } catch (err) {
          if (err instanceof SecretIsolationError) {
            throw err;
          }
          // Non-URL proxy syntax errors are surfaced by pi-web-access proxy validation.
        }
      }

      const childInsideHeadersMap = HEADERS_MAP_PROPERTY_PATTERN.test(key);
      scrubbed[key] = validateAndScrubCredentialFields(
        entryValue,
        referencedEnvVars,
        nextPath,
        childInsideHeadersMap,
        key,
      );
    }
    return scrubbed;
  }

  return value;
}

/**
 * Validates a parsed `web-search.json` payload, enforcing zero embedded raw secrets,
 * zero `!command` shell execution strings, and `$ENV_VAR`-only credential references.
 */
export function validateWebSearchConfigObject(
  parsed: unknown,
  sourcePath?: string,
): ValidatedWebSearchConfig {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SchemaValidationError(
      'WebSearchConfig',
      [
        {
          path: '/',
          keyword: 'type',
          message: 'web-search.json root must be a JSON object',
        },
      ],
      sourcePath,
    );
  }

  const referencedEnvVars = new Set<string>();
  const scrubbed = validateAndScrubCredentialFields(parsed, referencedEnvVars);
  assertNoEmbeddedSecrets(scrubbed);

  const sortedVars = [...referencedEnvVars].sort();
  return {
    config: { ...(parsed as Record<string, unknown>) },
    referencedEnvVars: sortedVars,
  };
}

/**
 * Produces the sanitized runtime `web-search.json` object materialized for `WebToolCore`,
 * disabling host browser-cookie scraping, unsandboxed host `git clone`, and custom `curl` binaries.
 */
export function sanitizeWebSearchConfigForRuntime(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...config };
  delete sanitized.browserCookies;
  delete sanitized.chromeProfile;
  delete sanitized.authFetch;
  delete sanitized.curatorRemote;
  delete sanitized.autoOpenBrowser;

  if (
    sanitized.fetchContent !== null &&
    typeof sanitized.fetchContent === 'object' &&
    !Array.isArray(sanitized.fetchContent)
  ) {
    const fetchContentCopy: Record<string, unknown> = {
      ...(sanitized.fetchContent as Record<string, unknown>),
    };
    delete fetchContentCopy.curl;
    if (Object.keys(fetchContentCopy).length > 0) {
      sanitized.fetchContent = fetchContentCopy;
    } else {
      delete sanitized.fetchContent;
    }
  }

  if (typeof sanitized.proxy === 'string' && sanitized.proxy.trim().length > 0) {
    sanitized.lockProxy = true;
  } else {
    delete sanitized.lockProxy;
  }

  sanitized.allowBrowserCookies = false;
  sanitized.githubClone = { enabled: false };
  sanitized.video = { enabled: false };
  return sanitized;
}

/**
 * Reads and validates optional `SPECOVO_HOME/web-search.json` (with `.jsonc` comment tolerance).
 * Returns an empty config and zero referenced env vars when the file is absent.
 */
export function readWebSearchConfigAtPath(filePath: string): ValidatedWebSearchConfig {
  if (!fs.existsSync(filePath)) {
    return { config: {}, referencedEnvVars: [] };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = parseJsonc(raw, filePath);
  return validateWebSearchConfigObject(parsed, filePath);
}

/**
 * Fail-closed helper returning all `$ENV_VAR` names referenced in `SPECOVO_HOME/web-search.json`
 * so `bwrap` and `Herdr` strip them even if the file contains a syntax or validation error.
 */
export function discoverWebSearchSecretEnvVarsAtPath(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    return [...readWebSearchConfigAtPath(filePath).referencedEnvVars];
  } catch {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const fallbackVars = new Set<string>();
      for (const match of raw.matchAll(FALLBACK_ENV_REF_SCAN_PATTERN)) {
        const name = match[1] ?? match[2];
        if (name) {
          fallbackVars.add(name);
        }
      }
      return [...fallbackVars].sort();
    } catch {
      return [];
    }
  }
}

/**
 * Validates optional `SPECOVO_HOME/web-search.json` and atomically materializes
 * `0600` `SPECOVO_HOME/run/web-access/web-search.json` inside `0700` `run/web-access/`.
 */
export function materializeManagedWebSearchConfigSync(
  paths: SpecovoPaths,
): MaterializedWebSearchConfig {
  assertPathWithinBoundary(paths.homeDir, paths.webSearchConfigPath);
  assertPathWithinBoundary(paths.homeDir, paths.managedWebAccessDir);
  assertPathWithinBoundary(paths.managedWebAccessDir, paths.managedWebSearchConfigPath);

  const validated = readWebSearchConfigAtPath(paths.webSearchConfigPath);
  const sanitizedConfig = sanitizeWebSearchConfigForRuntime(validated.config);
  const serialized = `${JSON.stringify(sanitizedConfig, null, 2)}\n`;

  fs.mkdirSync(paths.managedWebAccessDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.managedWebAccessDir, 0o700);

  let alreadyUpToDate = false;
  if (fs.existsSync(paths.managedWebSearchConfigPath)) {
    try {
      const existing = fs.readFileSync(paths.managedWebSearchConfigPath, 'utf8');
      if (existing === serialized) {
        fs.chmodSync(paths.managedWebSearchConfigPath, 0o600);
        alreadyUpToDate = true;
      }
    } catch {
      alreadyUpToDate = false;
    }
  }

  if (!alreadyUpToDate) {
    atomicWriteFileSync(paths.managedWebSearchConfigPath, serialized, { mode: 0o600 });
    fs.chmodSync(paths.managedWebSearchConfigPath, 0o600);
  }

  return {
    dirPath: paths.managedWebAccessDir,
    configPath: paths.managedWebSearchConfigPath,
    sanitizedConfig,
    referencedEnvVars: validated.referencedEnvVars,
  };
}

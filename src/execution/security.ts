import path from 'node:path';
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  isPathEqualOrInside,
} from '../storage/paths.js';
import { ExecutionSecurityError } from './types.js';

export { isPathEqualOrInside };

const DEFAULT_ALLOWED_BWRAP_BINARIES = new Set<string>(['/usr/bin/bwrap', '/bin/bwrap']);
const DEFAULT_ALLOWED_BASH_BINARIES = new Set<string>(['/bin/bash', '/usr/bin/bash']);

const SENSITIVE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /APP_SECRET/i,
  /FEISHU_SECRET/i,
  /LARK_SECRET/i,
  /ENCRYPT_KEY/i,
  /VERIFICATION_TOKEN/i,
];

const RETIRED_ARTIFACT_ENV_KEYS = new Set<string>([
  'SPECOVO_PROOF_ARTIFACTS_DIR',
  'SPECOVO_SCRATCH_DIR',
]);

const AMBIENT_ARTIFACT_ENV_KEYS = new Set<string>([
  ...RETIRED_ARTIFACT_ENV_KEYS,
  'SPECOVO_ARTIFACTS_DIR',
]);

/**
 * Validates identifiers used in directory names and branch slugs (e.g. `projectId`, `slug`)
 * against path traversal, option injection, control characters, and Git `.lock` suffixes,
 * delegating base identifier checks to `src/storage/paths.ts`.
 */
export function validateSafeIdentifier(value: string, label: string): string {
  try {
    assertSafeIdentifier(value, label);
  } catch (error) {
    throw new ExecutionSecurityError(
      'INVALID_IDENTIFIER',
      error instanceof Error ? error.message : `${label} is not a valid safe identifier.`,
    );
  }
  if (value.endsWith('.lock') || value.endsWith('.')) {
    throw new ExecutionSecurityError(
      'INVALID_IDENTIFIER',
      `${label} must not end with "." or ".lock".`,
    );
  }
  return value;
}

/**
 * Validates a Git branch name (such as configured `baseBranch`) per `git-check-ref-format`
 * rules and rejects leading dashes to prevent Git CLI flag injection.
 */
export function validateBranchRefName(branchName: string, label = 'baseBranch'): string {
  if (
    typeof branchName !== 'string' ||
    branchName.trim().length === 0 ||
    branchName !== branchName.trim()
  ) {
    throw new ExecutionSecurityError(
      'INVALID_BRANCH_REF',
      `${label} must be a non-empty trimmed Git branch name.`,
    );
  }
  if (branchName.startsWith('-') || branchName.startsWith('/') || branchName.endsWith('/')) {
    throw new ExecutionSecurityError(
      'INVALID_BRANCH_REF',
      `${label} cannot start with "-" or start/end with "/".`,
    );
  }
  if (
    branchName.includes('\0') ||
    branchName.includes('..') ||
    branchName.includes('//') ||
    branchName.includes('@{') ||
    branchName.includes('\\') ||
    branchName === '@' ||
    branchName.endsWith('.') ||
    branchName.endsWith('.lock')
  ) {
    throw new ExecutionSecurityError(
      'INVALID_BRANCH_REF',
      `${label} contains prohibited Git ref sequences.`,
    );
  }
  for (let i = 0; i < branchName.length; i += 1) {
    const code = branchName.charCodeAt(i);
    const ch = branchName[i]!;
    if (
      code <= 0x20 ||
      code === 0x7f ||
      ch === '~' ||
      ch === '^' ||
      ch === ':' ||
      ch === '?' ||
      ch === '*' ||
      ch === '['
    ) {
      throw new ExecutionSecurityError(
        'INVALID_BRANCH_REF',
        `${label} contains invalid Git ref character at index ${i}.`,
      );
    }
  }
  const segments = branchName.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith('.') || segment.endsWith('.lock')) {
      throw new ExecutionSecurityError(
        'INVALID_BRANCH_REF',
        `${label} contains an invalid path component in branch ref.`,
      );
    }
  }
  return branchName;
}

/**
 * Resolves `targetPath` and verifies it is equal to `boundaryDir` or strictly inside `boundaryDir`
 * (including ancestor/target symlink `realpathSync` verification by default), delegating to
 * `assertPathWithinBoundary` in `src/storage/paths.ts`.
 */
export function assertWithinBoundary(
  targetPath: string,
  boundaryDir: string,
  label: string,
  options?: { allowEqual?: boolean; checkRealPathIfExists?: boolean },
): string {
  try {
    return assertPathWithinBoundary(boundaryDir, targetPath, {
      allowEqual: options?.allowEqual ?? false,
      checkRealPathIfExists: options?.checkRealPathIfExists !== false,
    });
  } catch (error) {
    throw new ExecutionSecurityError(
      'PATH_BOUNDARY_VIOLATION',
      `${label} resolved outside permitted directory boundary (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
}

/**
 * Validates that a system binary path matches the strict execution allowlist.
 */
export function validateBwrapBinary(
  binaryPath = '/usr/bin/bwrap',
  customAllowlist?: ReadonlySet<string>,
): string {
  const allowlist = customAllowlist ?? DEFAULT_ALLOWED_BWRAP_BINARIES;
  const normalized = path.resolve(binaryPath);
  if (!allowlist.has(normalized)) {
    throw new ExecutionSecurityError(
      'UNTRUSTED_BINARY',
      `bwrap binary path "${normalized}" is not in the approved system binary allowlist.`,
    );
  }
  return normalized;
}

/**
 * Validates that the shell binary inside `bwrap` matches the strict allowlist.
 */
export function validateBashBinary(
  binaryPath = '/bin/bash',
  customAllowlist?: ReadonlySet<string>,
): string {
  const allowlist = customAllowlist ?? DEFAULT_ALLOWED_BASH_BINARIES;
  const normalized = path.resolve(binaryPath);
  if (!allowlist.has(normalized)) {
    throw new ExecutionSecurityError(
      'UNTRUSTED_BINARY',
      `bash binary path "${normalized}" is not in the approved system binary allowlist.`,
    );
  }
  return normalized;
}

/**
 * Produces a sanitized environment map for child agent/CLI execution inside `bwrap`,
 * stripping Feishu Bot `appSecret` environment variables so secrets never leak to
 * untrusted shell commands while preserving local CLI login session paths.
 */
export function buildSanitizedSandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: {
    projectAppSecretEnvVar?: string;
    blockedEnvVars?: Iterable<string | undefined>;
    extraEnv?: Readonly<Record<string, string>>;
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  const blockedExact = new Set<string>();
  if (options.projectAppSecretEnvVar && options.projectAppSecretEnvVar.trim().length > 0) {
    blockedExact.add(options.projectAppSecretEnvVar.trim());
  }
  if (options.blockedEnvVars) {
    for (const key of options.blockedEnvVars) {
      if (typeof key === 'string' && key.trim().length > 0) {
        blockedExact.add(key.trim());
      }
    }
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (blockedExact.has(key) || AMBIENT_ARTIFACT_ENV_KEYS.has(key)) {
      continue;
    }
    if (SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
      continue;
    }
    env[key] = value;
  }

  env.GIT_TERMINAL_PROMPT = '0';

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (
        blockedExact.has(key) ||
        RETIRED_ARTIFACT_ENV_KEYS.has(key) ||
        SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key))
      ) {
        continue;
      }
      env[key] = value;
    }
  }

  return env;
}

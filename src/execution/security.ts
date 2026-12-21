import fs from 'node:fs';
import path from 'node:path';
import { ExecutionSecurityError } from './types.js';

const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const DEFAULT_ALLOWED_BWRAP_BINARIES = new Set<string>(['/usr/bin/bwrap', '/bin/bwrap']);
const DEFAULT_ALLOWED_BASH_BINARIES = new Set<string>(['/bin/bash', '/usr/bin/bash']);

const SENSITIVE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /APP_SECRET/i,
  /FEISHU_SECRET/i,
  /LARK_SECRET/i,
  /ENCRYPT_KEY/i,
  /VERIFICATION_TOKEN/i,
];

/**
 * Validates identifiers used in directory names and branch slugs (e.g. `projectId`, `slug`)
 * against path traversal, option injection, and control characters.
 */
export function validateSafeIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ExecutionSecurityError('INVALID_IDENTIFIER', `${label} must be a non-empty string.`);
  }
  if (value.includes('\0') || value.includes('..') || value.includes('/') || value.includes('\\')) {
    throw new ExecutionSecurityError(
      'INVALID_IDENTIFIER',
      `${label} contains prohibited path separator or traversal characters.`,
    );
  }
  if (!SAFE_IDENTIFIER_PATTERN.test(value)) {
    throw new ExecutionSecurityError(
      'INVALID_IDENTIFIER',
      `${label} must match ${SAFE_IDENTIFIER_PATTERN.source} (received invalid identifier).`,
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
  if (typeof branchName !== 'string' || branchName.trim().length === 0 || branchName !== branchName.trim()) {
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
 * with an explicit trailing `path.sep` check to prevent prefix-matching bypasses
 * (e.g. `/sandbox-evil` bypassing `/sandbox`).
 */
export function assertWithinBoundary(
  targetPath: string,
  boundaryDir: string,
  label: string,
  options?: { allowEqual?: boolean; checkRealPathIfExists?: boolean },
): string {
  if (!targetPath || targetPath.includes('\0') || !boundaryDir || boundaryDir.includes('\0')) {
    throw new ExecutionSecurityError('PATH_BOUNDARY_VIOLATION', `${label} contains empty or NUL path.`);
  }
  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedTarget = path.resolve(targetPath);
  const allowEqual = options?.allowEqual ?? false;

  const boundaryPrefix = resolvedBoundary === path.sep ? path.sep : `${resolvedBoundary}${path.sep}`;
  const isInside =
    (allowEqual && resolvedTarget === resolvedBoundary) || resolvedTarget.startsWith(boundaryPrefix);

  if (!isInside) {
    throw new ExecutionSecurityError(
      'PATH_BOUNDARY_VIOLATION',
      `${label} resolved outside permitted directory boundary.`,
    );
  }

  if (options?.checkRealPathIfExists !== false && fs.existsSync(resolvedBoundary) && fs.existsSync(resolvedTarget)) {
    const realBoundary = fs.realpathSync(resolvedBoundary);
    const realTarget = fs.realpathSync(resolvedTarget);
    const realPrefix = realBoundary === path.sep ? path.sep : `${realBoundary}${path.sep}`;
    const isRealInside =
      (allowEqual && realTarget === realBoundary) || realTarget.startsWith(realPrefix);
    if (!isRealInside) {
      throw new ExecutionSecurityError(
        'PATH_BOUNDARY_VIOLATION',
        `${label} symlink realpath escapes permitted directory boundary.`,
      );
    }
  }

  return resolvedTarget;
}

/**
 * Checks whether `candidatePath` is equal to or nested beneath `parentPath`
 * using canonical path boundary semantics.
 */
export function isPathEqualOrInside(candidatePath: string, parentPath: string): boolean {
  const resolvedParent = path.resolve(parentPath);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedCandidate === resolvedParent) {
    return true;
  }
  const prefix = resolvedParent === path.sep ? path.sep : `${resolvedParent}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

/**
 * Validates that a system binary path matches the strict execution allowlist.
 */
export function validateBwrapBinary(binaryPath = '/usr/bin/bwrap', customAllowlist?: ReadonlySet<string>): string {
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
export function validateBashBinary(binaryPath = '/bin/bash', customAllowlist?: ReadonlySet<string>): string {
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
    if (blockedExact.has(key)) {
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
      if (blockedExact.has(key) || SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
        continue;
      }
      env[key] = value;
    }
  }

  return env;
}

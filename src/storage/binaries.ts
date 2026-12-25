import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PathSecurityError } from './errors.js';
import type { CodingHarness } from './schemas.js';

export function isExecutableFileSync(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface ResolveExecutableOnPathOptions {
  readonly extraDirs?: readonly string[];
  readonly predicate?: (candidatePath: string) => boolean;
}

/**
 * Searches absolute directories in `env.PATH` (followed by optional `extraDirs`)
 * for an executable regular file named `binaryName`.
 */
export function resolveExecutableOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveExecutableOnPathOptions,
): string | undefined {
  if (
    typeof binaryName !== 'string' ||
    binaryName.trim().length === 0 ||
    binaryName.includes('/') ||
    binaryName.includes('\\') ||
    binaryName.includes('\0') ||
    binaryName === '.' ||
    binaryName === '..'
  ) {
    return undefined;
  }

  const trimmedName = binaryName.trim();
  const seenDirs = new Set<string>();
  const searchDirs: string[] = [];

  for (const rawEntry of (env.PATH ?? '').split(path.delimiter)) {
    const dir = rawEntry.trim();
    if (!dir || !path.isAbsolute(dir) || seenDirs.has(dir)) {
      continue;
    }
    seenDirs.add(dir);
    searchDirs.push(dir);
  }

  for (const extra of options?.extraDirs ?? []) {
    const dir = extra.trim();
    if (!dir || !path.isAbsolute(dir) || seenDirs.has(dir)) {
      continue;
    }
    seenDirs.add(dir);
    searchDirs.push(dir);
  }

  for (const dir of searchDirs) {
    const candidate = path.join(dir, trimmedName);
    if (!isExecutableFileSync(candidate)) {
      continue;
    }
    if (options?.predicate && !options.predicate(candidate)) {
      continue;
    }
    return candidate;
  }

  return undefined;
}

function isNpmLarkShim(filePath: string): boolean {
  try {
    const resolved = fs.realpathSync(filePath);
    return resolved.endsWith(path.join('scripts', 'run.js'));
  } catch {
    return false;
  }
}

/**
 * Resolves the native `lark-cli` binary packaged under `@larksuite/cli/bin/lark-cli`
 * or installed directly on `PATH` (skipping the npm `scripts/run.js` download shim).
 */
export function resolvePackagedLarkCliBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve('@larksuite/cli/package.json');
    const candidate = path.join(path.dirname(pkgJsonPath), 'bin', 'lark-cli');
    if (isExecutableFileSync(candidate)) {
      return candidate;
    }
  } catch {
    // Package not installed or unresolvable in this environment; fall back to PATH.
  }

  return resolveExecutableOnPath('lark-cli', env, {
    predicate: (candidate) => !isNpmLarkShim(candidate),
  });
}

export interface ResolveHerdrBinaryOptions {
  readonly throwIfNotFound?: boolean;
}

/**
 * Resolves the host `herdr` (or `hc`) binary from an explicit override, `env.PATH`,
 * or fallback user directories (`~/.local/bin`, `~/.cargo/bin`).
 */
export function resolveHerdrBinary(
  override: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  options: { readonly throwIfNotFound: true },
): string;
export function resolveHerdrBinary(
  override?: string | null,
  env?: NodeJS.ProcessEnv,
  options?: ResolveHerdrBinaryOptions,
): string | undefined;
export function resolveHerdrBinary(
  override?: string | null,
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveHerdrBinaryOptions,
): string | undefined {
  const throwIfNotFound = options?.throwIfNotFound === true;

  if (override === null) {
    if (throwIfNotFound) {
      throw new PathSecurityError('Herdr binary resolution is disabled (override is null)');
    }
    return undefined;
  }

  if (override !== undefined) {
    if (typeof override !== 'string' || override.trim().length === 0) {
      if (throwIfNotFound) {
        throw new PathSecurityError(
          'herdrBinary must be a non-empty absolute path without traversal segments',
        );
      }
      // Fall through to PATH lookup when non-throwing callers pass an empty string.
    } else {
      const trimmed = override.trim();
      if (trimmed.includes('\0') || trimmed.includes('..') || !path.isAbsolute(trimmed)) {
        if (throwIfNotFound) {
          throw new PathSecurityError(
            'herdrBinary must be an absolute path without traversal segments',
          );
        }
        return undefined;
      }
      const resolved = path.resolve(trimmed);
      if (throwIfNotFound) {
        const base = path.basename(resolved);
        if (base !== 'herdr' && base !== 'hc') {
          throw new PathSecurityError(
            `Unsupported Herdr binary basename "${base}"; expected "herdr" or "hc"`,
          );
        }
      }
      if (isExecutableFileSync(resolved)) {
        return resolved;
      }
      if (throwIfNotFound) {
        throw new PathSecurityError(
          `Configured Herdr binary "${resolved}" is missing or not executable`,
        );
      }
      return undefined;
    }
  }

  const homeDir =
    typeof env.HOME === 'string' && env.HOME.trim().length > 0
      ? env.HOME.trim()
      : os.homedir();
  const extraDirs = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
  ];

  for (const binaryName of ['herdr', 'hc'] as const) {
    const found = resolveExecutableOnPath(binaryName, env, { extraDirs });
    if (found) {
      return found;
    }
  }

  if (throwIfNotFound) {
    throw new PathSecurityError(
      'Herdr (`herdr` / `hc`) binary was not found on PATH (~/.local/bin/herdr or ~/.cargo/bin/herdr)',
    );
  }
  return undefined;
}

/**
 * Maps SpecOvO coding harness identifiers to official `herdr integration install <target>` names
 * so `Herdr` (`resume_agents_on_restore = true`) can track and auto-restore interrupted `Coder` sessions.
 */
export const HERDR_INTEGRATION_TARGETS: Readonly<Record<CodingHarness, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'antigravity-cli',
};

export type HerdrIntegrationInstallState = 'installed' | 'not_installed' | 'outdated' | 'unknown';

/**
 * Parses `herdr integration status` stdout lines (e.g. `claude: installed (...)`,
 * `antigravity-cli: not installed (...)`, `pi: outdated (...)`).
 */
export function parseHerdrIntegrationStatus(
  stdout: string,
): Map<string, HerdrIntegrationInstallState> {
  const result = new Map<string, HerdrIntegrationInstallState>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = /^([a-z0-9_-]+)(?:\s*\([^)]*\))?:\s*(.+)$/i.exec(line);
    if (!match) {
      continue;
    }
    const target = match[1]!.toLowerCase();
    const rhs = match[2]!.trim().toLowerCase();
    if (rhs.startsWith('not installed')) {
      result.set(target, 'not_installed');
    } else if (rhs.startsWith('outdated')) {
      result.set(target, 'outdated');
    } else if (rhs.startsWith('installed')) {
      result.set(target, 'installed');
    } else {
      result.set(target, 'unknown');
    }
  }
  return result;
}

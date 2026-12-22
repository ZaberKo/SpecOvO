import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';

const LARK_PROFILE_STAMP_FILE = '.specovo-profile-stamp';
const LARK_CLI_TIMEOUT_MS = 15_000;

function isExecutableFileSync(filePath: string): boolean {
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

  const rawPath = env.PATH ?? '';
  for (const segment of rawPath.split(path.delimiter)) {
    const dir = segment.trim();
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, 'lark-cli');
    if (isExecutableFileSync(candidate) && !isNpmLarkShim(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export interface EnsureGlobalLarkCliProfileOptions {
  readonly larkHomeDir: string;
  readonly appId: string;
  readonly appSecret?: string;
  readonly brand?: 'feishu' | 'lark';
  readonly larkCliBinary?: string;
}

export interface EnsureGlobalLarkCliProfileResult {
  readonly configured: boolean;
  readonly larkHomeDir: string;
  readonly binaryPath?: string;
}

interface SpawnOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

function runLarkCliCommand(
  binaryPath: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdinText?: string;
    readonly timeoutMs?: number;
  },
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(binaryPath, [...args], {
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
      }
    }, options.timeoutMs ?? LARK_CLI_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr, error });
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });

    if (options.stdinText !== undefined) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin.
      });
      child.stdin.end(options.stdinText, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

function computeProfileStamp(appId: string, appSecret: string, brand: 'feishu' | 'lark'): string {
  return crypto
    .createHash('sha256')
    .update(`${appId}:${appSecret}:${brand}`)
    .digest('hex');
}

function buildIsolatedLarkEnv(larkHomeDir: string): NodeJS.ProcessEnv {
  return {
    HOME: larkHomeDir,
    XDG_CONFIG_HOME: path.join(larkHomeDir, '.config'),
    XDG_DATA_HOME: path.join(larkHomeDir, '.local', 'share'),
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  };
}

/**
 * Initializes or refreshes the single global `0700` isolated `lark-cli` profile
 * under `SPECOVO_HOME/lark-home/`.
 *
 * Uses a SHA-256 stamp (never persisting any raw secret) so repeated calls are
 * instant no-ops when `(appId, appSecret, brand)` has not changed.
 */
export async function ensureGlobalLarkCliProfile(
  options: EnsureGlobalLarkCliProfileOptions,
): Promise<EnsureGlobalLarkCliProfileResult> {
  const larkHomeDir = path.resolve(options.larkHomeDir);
  await fsp.mkdir(larkHomeDir, { recursive: true, mode: 0o700 });
  await fsp.chmod(larkHomeDir, 0o700);

  const binaryPath = options.larkCliBinary ?? resolvePackagedLarkCliBinary();
  const brand = options.brand ?? 'feishu';
  const larkCliDir = path.join(larkHomeDir, '.lark-cli');
  const configJsonPath = path.join(larkCliDir, 'config.json');
  const stampPath = path.join(larkHomeDir, LARK_PROFILE_STAMP_FILE);

  const trimmedAppId = options.appId.trim();
  const trimmedSecret = options.appSecret?.trim();
  if (!trimmedAppId || !trimmedSecret || !binaryPath || !isExecutableFileSync(binaryPath)) {
    await fsp.mkdir(larkCliDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(larkCliDir, 0o700);
    return {
      configured: false,
      larkHomeDir,
      ...(binaryPath ? { binaryPath } : {}),
    };
  }

  const expectedStamp = computeProfileStamp(trimmedAppId, trimmedSecret, brand);
  if (fs.existsSync(configJsonPath) && fs.existsSync(stampPath)) {
    try {
      const currentStamp = (await fsp.readFile(stampPath, 'utf8')).trim();
      if (currentStamp === expectedStamp) {
        return {
          configured: true,
          larkHomeDir,
          binaryPath,
        };
      }
    } catch {
      // Re-initialize if stamp cannot be read.
    }
  }

  const isolatedEnv = buildIsolatedLarkEnv(larkHomeDir);
  await runLarkCliCommand(
    binaryPath,
    ['config', 'init', '--app-id', trimmedAppId, '--app-secret-stdin', '--brand', brand],
    {
      env: isolatedEnv,
      stdinText: `${trimmedSecret}\n`,
    },
  );

  // `lark-cli config init` persists `.lark-cli/config.json` and encrypted credentials
  // BEFORE attempting online app verification (which may fail offline or with test IDs).
  if (!fs.existsSync(configJsonPath)) {
    await fsp.mkdir(larkCliDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(larkCliDir, 0o700);
    return {
      configured: false,
      larkHomeDir,
      binaryPath,
    };
  }

  // Best-effort: configure bot identity as default (`allowFailure`).
  await runLarkCliCommand(binaryPath, ['config', 'default-as', 'bot'], {
    env: isolatedEnv,
    timeoutMs: 5_000,
  });

  atomicWriteFileSync(stampPath, `${expectedStamp}\n`, { mode: 0o600 });

  return {
    configured: true,
    larkHomeDir,
    binaryPath,
  };
}

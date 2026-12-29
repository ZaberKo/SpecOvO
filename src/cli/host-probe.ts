import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * Result of a probe command executed with `execFile` (never through a shell).
 */
export interface ProbeCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the binary could not be spawned at all (e.g. `ENOENT`). */
  readonly spawnError?: string;
}

export interface ProbeFileStat {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly mode: number;
  readonly uid: number;
}

/**
 * Host access port used by `specovo doctor` / `specovo status`. Every method is
 * read-only and side-effect free, which keeps diagnostics deterministic in tests.
 */
export interface HostProbe {
  /** Node.js runtime version without the leading `v` (e.g. `26.0.0`). */
  nodeVersion(): string;
  platform(): NodeJS.Platform;
  /** Effective user id of the current process (`undefined` on non-POSIX hosts). */
  currentUid(): number | undefined;
  /** Resolves an executable by bare name through `PATH` (and optional `~/.local/bin`, `~/.cargo/bin` fallback dirs). */
  resolveExecutable(
    name: string,
    options?: { readonly includeUserLocalBins?: boolean },
  ): Promise<string | undefined>;
  /** Returns true when `absolutePath` is an executable regular file. */
  isExecutableFile(absolutePath: string): Promise<boolean>;
  stat(absolutePath: string): Promise<ProbeFileStat | undefined>;
  /** Checks whether the current process can write into `absolutePath`. */
  isWritable(absolutePath: string): Promise<boolean>;
  /** Reads a small text file (e.g. `/proc/sys/user/max_user_namespaces`). */
  readTextFile(absolutePath: string): Promise<string | undefined>;
  /** Executes an allowlisted absolute binary path with fixed arguments. */
  runCommand(
    absoluteBinary: string,
    args: readonly string[],
    options?: { readonly cwd?: string; readonly timeoutMs?: number },
  ): Promise<ProbeCommandResult>;
  /** Canonical path with symlinks resolved, if the path exists. */
  realPath(absolutePath: string): Promise<string | undefined>;
  /** Directory of the installed `@larksuite/cli` npm package, if resolvable. */
  larkCliPackageDir(): string | undefined;
}

const BARE_EXECUTABLE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

export interface NodeHostProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Default `HostProbe` backed by Node.js built-ins.
 */
export class NodeHostProbe implements HostProbe {
  private readonly env: NodeJS.ProcessEnv;

  public constructor(options: NodeHostProbeOptions = {}) {
    this.env = options.env ?? process.env;
  }

  public nodeVersion(): string {
    return process.versions.node;
  }

  public platform(): NodeJS.Platform {
    return process.platform;
  }

  public currentUid(): number | undefined {
    return typeof process.getuid === 'function' ? process.getuid() : undefined;
  }

  public async resolveExecutable(
    name: string,
    options?: { readonly includeUserLocalBins?: boolean },
  ): Promise<string | undefined> {
    if (!BARE_EXECUTABLE_NAME_PATTERN.test(name)) {
      return undefined;
    }
    const searchPath = this.env.PATH ?? '';
    const candidateDirs = searchPath.split(path.delimiter);
    if (options?.includeUserLocalBins) {
      const homeDir =
        typeof this.env.HOME === 'string' && this.env.HOME.trim().length > 0
          ? this.env.HOME.trim()
          : os.homedir();
      candidateDirs.push(path.join(homeDir, '.local', 'bin'));
      candidateDirs.push(path.join(homeDir, '.cargo', 'bin'));
    }
    const seen = new Set<string>();
    for (const rawDir of candidateDirs) {
      const cleanDir = rawDir.trim();
      if (cleanDir.length === 0 || !path.isAbsolute(cleanDir) || seen.has(cleanDir)) {
        // Relative PATH entries are ignored to avoid resolving binaries from the CWD.
        continue;
      }
      seen.add(cleanDir);
      const candidate = path.join(cleanDir, name);
      if (await this.isExecutableFile(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  public async isExecutableFile(absolutePath: string): Promise<boolean> {
    if (!path.isAbsolute(absolutePath)) {
      return false;
    }
    try {
      const stats = await fsp.stat(absolutePath);
      if (!stats.isFile()) {
        return false;
      }
      await fsp.access(absolutePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  public async stat(absolutePath: string): Promise<ProbeFileStat | undefined> {
    try {
      const stats = await fsp.stat(absolutePath);
      return {
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        mode: stats.mode,
        uid: stats.uid,
      };
    } catch {
      return undefined;
    }
  }

  public async isWritable(absolutePath: string): Promise<boolean> {
    try {
      await fsp.access(absolutePath, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  public async readTextFile(absolutePath: string): Promise<string | undefined> {
    try {
      return await fsp.readFile(absolutePath, 'utf8');
    } catch {
      return undefined;
    }
  }

  public runCommand(
    absoluteBinary: string,
    args: readonly string[],
    options: { readonly cwd?: string; readonly timeoutMs?: number } = {},
  ): Promise<ProbeCommandResult> {
    if (!path.isAbsolute(absoluteBinary)) {
      return Promise.resolve({
        exitCode: 127,
        stdout: '',
        stderr: '',
        spawnError: `Refusing to execute non-absolute binary path "${absoluteBinary}"`,
      });
    }
    return new Promise((resolve) => {
      execFile(
        absoluteBinary,
        [...args],
        {
          cwd: options.cwd,
          env: { ...this.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
          timeout: options.timeoutMs ?? 10_000,
          maxBuffer: PROBE_MAX_BUFFER_BYTES,
          shell: false,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
            return;
          }
          const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          if (typeof code === 'string') {
            resolve({
              exitCode: 127,
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              spawnError: code,
            });
            return;
          }
          resolve({
            exitCode: typeof code === 'number' ? code : 1,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
          });
        },
      );
    });
  }

  public async realPath(absolutePath: string): Promise<string | undefined> {
    try {
      return await fsp.realpath(absolutePath);
    } catch {
      return undefined;
    }
  }

  public larkCliPackageDir(): string | undefined {
    try {
      const require = createRequire(import.meta.url);
      const manifestPath = require.resolve('@larksuite/cli/package.json');
      return path.dirname(manifestPath);
    } catch {
      return undefined;
    }
  }
}

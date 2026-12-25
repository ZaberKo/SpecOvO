import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateBranchRefName } from './security.js';
import { GitExecutionError } from './types.js';

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_GIT_AUTHOR_NAME = 'SpecOvO Service';
const DEFAULT_GIT_AUTHOR_EMAIL = 'specovo@localhost';

export interface RunGitOptions {
  allowFailure?: boolean;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface RunGitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Executes `git` safely via `execFile` (`shell: false`) with non-interactive terminal guards
 * and deterministic fallback author/committer metadata.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: RunGitOptions,
): Promise<RunGitResult> {
  const resolvedCwd = path.resolve(cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || DEFAULT_GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || DEFAULT_GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || DEFAULT_GIT_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || DEFAULT_GIT_AUTHOR_EMAIL,
    ...options?.env,
  };

  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd: resolvedCwd,
      env,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: options?.timeoutMs ?? 60_000,
    });
    return {
      exitCode: 0,
      stdout,
      stderr,
    };
  } catch (err: unknown) {
    const execErr = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : '';
    const stderr =
      typeof execErr.stderr === 'string'
        ? execErr.stderr
        : (execErr.message ?? 'Unknown git failure');

    if (options?.allowFailure) {
      return { exitCode, stdout, stderr };
    }

    throw new GitExecutionError(
      `git ${args[0] ?? ''} failed in ${resolvedCwd} (exit ${exitCode}): ${stderr.trim()}`,
      args,
      exitCode,
      stderr,
    );
  }
}

export async function isGitRepository(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(dirPath, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export async function getSymbolicHeadBranch(repoPath: string): Promise<string | null> {
  const res = await runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    allowFailure: true,
  });
  if (res.exitCode !== 0) {
    return null;
  }
  const branch = res.stdout.trim();
  return branch.length > 0 ? branch : null;
}

export async function hasAnyCommits(repoPath: string): Promise<boolean> {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    allowFailure: true,
  });
  return res.exitCode === 0;
}

export async function getRefSha(repoPath: string, ref: string): Promise<string | null> {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    allowFailure: true,
  });
  if (res.exitCode !== 0) {
    return null;
  }
  return res.stdout.trim();
}

export async function branchExists(repoPath: string, branchName: string): Promise<boolean> {
  validateBranchRefName(branchName, 'branchName');
  const res = await runGit(
    repoPath,
    ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
    {
      allowFailure: true,
    },
  );
  return res.exitCode === 0;
}

export async function getMergeBase(repoPath: string, refA: string, refB: string): Promise<string> {
  const res = await runGit(repoPath, ['merge-base', refA, refB]);
  return res.stdout.trim();
}

export async function getCommitParents(repoPath: string, commitSha: string): Promise<string[]> {
  const res = await runGit(repoPath, ['rev-list', '--parents', '-n', '1', commitSha]);
  const tokens = res.stdout.trim().split(/\s+/).filter(Boolean);
  return tokens.slice(1);
}

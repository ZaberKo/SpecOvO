import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { PathSecurityError } from './errors.js';

export const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function expandLeadingTilde(inputPath: string, homeDir: string): string {
  if (inputPath === '~') {
    return homeDir;
  }
  if (inputPath.startsWith('~/')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Resolves `SPECOVO_HOME` cleanly:
 * 1. Explicit `customHome` argument if non-empty
 * 2. `SPECOVO_HOME` environment variable if non-empty
 * 3. Default `~/.specovo`
 */
export function resolveSpecovoHome(
  customHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const homeDir = os.homedir();
  const raw =
    customHome !== undefined && customHome.trim().length > 0
      ? customHome.trim()
      : env.SPECOVO_HOME !== undefined && env.SPECOVO_HOME.trim().length > 0
        ? env.SPECOVO_HOME.trim()
        : path.join(homeDir, '.specovo');

  const expanded = expandLeadingTilde(raw, homeDir);
  const resolved = path.resolve(expanded);
  assert.ok(path.isAbsolute(resolved), 'Resolved SPECOVO_HOME must be absolute');
  if (resolved === path.parse(resolved).root) {
    throw new PathSecurityError('SPECOVO_HOME must not resolve to filesystem root');
  }
  return resolved;
}

export function assertSafeIdentifier(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !SAFE_IDENTIFIER_PATTERN.test(value) ||
    value.includes('..') ||
    path.basename(value) !== value
  ) {
    throw new PathSecurityError(
      `Invalid ${label} "${String(value)}": must match ${SAFE_IDENTIFIER_PATTERN.source} without traversal segments`,
    );
  }
  return value;
}

export function assertIsoDateString(value: string): string {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value)) {
    throw new PathSecurityError(
      `Invalid chat-log date "${String(value)}": expected YYYY-MM-DD`,
    );
  }
  return value;
}

/**
 * Strictly verifies that `candidatePath` resides inside `boundaryDir`
 * using a trailing `path.sep` check to prevent partial-prefix bypasses
 * (e.g. `/var/lib/specovo-evil` vs `/var/lib/specovo`).
 */
export function assertPathWithinBoundary(
  boundaryDir: string,
  candidatePath: string,
  allowExactBoundary = false,
): string {
  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (allowExactBoundary && resolvedCandidate === resolvedBoundary) {
    return resolvedCandidate;
  }
  const prefix = resolvedBoundary.endsWith(path.sep)
    ? resolvedBoundary
    : resolvedBoundary + path.sep;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new PathSecurityError(
      `Path "${resolvedCandidate}" escapes storage boundary "${resolvedBoundary}"`,
    );
  }
  return resolvedCandidate;
}

/**
 * Ensures zero Target-Repository pollution: `SPECOVO_HOME` and all SpecOvO
 * internal paths must never reside inside a Target Code Repository, nor may
 * `repoPath` point inside `SPECOVO_HOME`.
 */
export function assertTargetRepoIsolated(specovoHome: string, repoPath: string): void {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
    throw new PathSecurityError('Target repository repoPath must be a non-empty path');
  }
  const resolvedHome = path.resolve(specovoHome);
  const resolvedRepo = path.resolve(repoPath);

  if (resolvedHome === resolvedRepo) {
    throw new PathSecurityError(
      `Target repository "${resolvedRepo}" must not equal SPECOVO_HOME "${resolvedHome}"`,
    );
  }

  const homePrefix = resolvedHome.endsWith(path.sep)
    ? resolvedHome
    : resolvedHome + path.sep;
  const repoPrefix = resolvedRepo.endsWith(path.sep)
    ? resolvedRepo
    : resolvedRepo + path.sep;

  if (resolvedHome.startsWith(repoPrefix)) {
    throw new PathSecurityError(
      `SPECOVO_HOME "${resolvedHome}" must not reside inside target repository "${resolvedRepo}" (zero target-repo pollution rule)`,
    );
  }
  if (resolvedRepo.startsWith(homePrefix)) {
    throw new PathSecurityError(
      `Target repository "${resolvedRepo}" must not reside inside SPECOVO_HOME "${resolvedHome}"`,
    );
  }
}

export interface SpecovoPaths {
  readonly homeDir: string;
  readonly configPath: string;
  readonly schemasDir: string;
  readonly skillsDir: string;
  readonly workflowSkillsDir: string;
  readonly cliSkillsDir: string;
  readonly configSchemaPath: string;
  readonly projectSchemaPath: string;
  readonly taskSchemaPath: string;
  readonly projectsDir: string;
  projectDir(projectId: string): string;
  projectConfigPath(projectId: string): string;
  stateDir(projectId: string): string;
  taskStatePath(projectId: string, slug: string): string;
  specRepoDir(projectId: string): string;
  worktreesDir(projectId: string): string;
  taskWorktreeRootDir(projectId: string, slug: string): string;
  specWorktreeDir(projectId: string, slug: string): string;
  codeWorktreeDir(projectId: string, slug: string): string;
  taskArtifactsDir(projectId: string, slug: string): string;
  taskRuntimeDir(projectId: string, slug: string): string;
  chatLogDir(projectId: string): string;
  chatLogFilePath(projectId: string, dateStr: string): string;
  durableDir(projectId: string): string;
}

export function createSpecovoPaths(specovoHome: string): SpecovoPaths {
  const homeDir = path.resolve(specovoHome);
  const schemasDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'schemas'));
  const skillsDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'skills'));
  const workflowSkillsDir = assertPathWithinBoundary(
    skillsDir,
    path.join(skillsDir, 'workflow'),
  );
  const cliSkillsDir = assertPathWithinBoundary(skillsDir, path.join(skillsDir, 'cli'));
  const projectsDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'projects'));

  const projectDir = (projectId: string): string => {
    const safeId = assertSafeIdentifier(projectId, 'projectId');
    return assertPathWithinBoundary(projectsDir, path.join(projectsDir, safeId));
  };

  const stateDir = (projectId: string): string => {
    return assertPathWithinBoundary(homeDir, path.join(projectDir(projectId), 'state'));
  };

  const worktreesDir = (projectId: string): string => {
    return assertPathWithinBoundary(homeDir, path.join(projectDir(projectId), 'worktrees'));
  };

  const taskWorktreeRootDir = (projectId: string, slug: string): string => {
    const safeSlug = assertSafeIdentifier(slug, 'slug');
    return assertPathWithinBoundary(
      worktreesDir(projectId),
      path.join(worktreesDir(projectId), safeSlug),
    );
  };

  const chatLogDir = (projectId: string): string => {
    return assertPathWithinBoundary(homeDir, path.join(projectDir(projectId), 'chat-log'));
  };

  return {
    homeDir,
    configPath: assertPathWithinBoundary(homeDir, path.join(homeDir, 'config.jsonc')),
    schemasDir,
    skillsDir,
    workflowSkillsDir,
    cliSkillsDir,
    configSchemaPath: assertPathWithinBoundary(
      schemasDir,
      path.join(schemasDir, 'config.schema.json'),
    ),
    projectSchemaPath: assertPathWithinBoundary(
      schemasDir,
      path.join(schemasDir, 'project.schema.json'),
    ),
    taskSchemaPath: assertPathWithinBoundary(
      schemasDir,
      path.join(schemasDir, 'task.schema.json'),
    ),
    projectsDir,
    projectDir,
    projectConfigPath(projectId: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'project.jsonc'),
      );
    },
    stateDir,
    taskStatePath(projectId: string, slug: string): string {
      const safeSlug = assertSafeIdentifier(slug, 'slug');
      return assertPathWithinBoundary(
        stateDir(projectId),
        path.join(stateDir(projectId), `${safeSlug}.jsonc`),
      );
    },
    specRepoDir(projectId: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'spec'),
      );
    },
    worktreesDir,
    taskWorktreeRootDir,
    specWorktreeDir(projectId: string, slug: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(taskWorktreeRootDir(projectId, slug), 'spec'),
      );
    },
    codeWorktreeDir(projectId: string, slug: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(taskWorktreeRootDir(projectId, slug), 'code'),
      );
    },
    taskArtifactsDir(projectId: string, slug: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(taskWorktreeRootDir(projectId, slug), 'artifacts'),
      );
    },
    taskRuntimeDir(projectId: string, slug: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(taskWorktreeRootDir(projectId, slug), '.runtime'),
      );
    },
    chatLogDir,
    chatLogFilePath(projectId: string, dateStr: string): string {
      const safeDate = assertIsoDateString(dateStr);
      return assertPathWithinBoundary(
        chatLogDir(projectId),
        path.join(chatLogDir(projectId), `${safeDate}.jsonl`),
      );
    },
    durableDir(projectId: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'durable'),
      );
    },
  };
}

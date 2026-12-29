import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PathSecurityError } from './errors.js';

export const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const SAFE_DURABLE_KEY_PATTERN = /^[a-zA-Z0-9._-]{1,255}$/;
export const DEFAULT_REPOS_DIR_NAME = 'specovo-repos';
export const SESSION_CURSOR_FILE_NAME = 'cursor.json';
export const THREAD_PENDING_FILES_FILE_NAME = 'pending-files.json';
export const ACTIVE_STREAMS_FILE_NAME = 'active-streams.json';
export const BOT_CARDS_FILE_NAME = 'bot-cards.json';
export const CLOUD_DOCS_MIRROR_FILE_NAME = 'cloud-docs-mirror.json';
export const PROJECT_SCRATCH_TMP_DIR_NAME = 'tmp';
export const PROJECT_ATTACHMENTS_DIR_NAME = 'attachments';
export const RESERVED_WORKFLOW_SLUGS: ReadonlySet<string> = new Set([
  PROJECT_SCRATCH_TMP_DIR_NAME,
  PROJECT_ATTACHMENTS_DIR_NAME,
]);

export function encodeDurableSessionKey(rawKey: string, label = 'sessionKey'): string {
  if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
    throw new PathSecurityError(`Invalid ${label}: must be a non-empty string`);
  }
  return Buffer.from(rawKey.trim(), 'utf8').toString('base64url');
}

export function decodeDurableSessionKey(encoded: string): string | undefined {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
    if (decoded.trim().length === 0 || encodeDurableSessionKey(decoded) !== encoded) {
      return undefined;
    }
    return decoded;
  } catch {
    return undefined;
  }
}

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
 * Resolves the host-managed workspace root (`reposDir`) where Feishu/Lark `@Bot bind`
 * creates or clones project repositories without exposing server filesystem paths in chat.
 * Defaults to `~/specovo-repos` and MUST remain strictly isolated from `SPECOVO_HOME`.
 */
export function resolveReposDir(
  configuredReposDir?: string,
  specovoHome?: string,
): string {
  const homeDir = os.homedir();
  const raw =
    configuredReposDir !== undefined && configuredReposDir.trim().length > 0
      ? configuredReposDir.trim()
      : path.join(homeDir, DEFAULT_REPOS_DIR_NAME);
  const expanded = expandLeadingTilde(raw, homeDir);
  const resolved = path.resolve(expanded);
  assert.ok(path.isAbsolute(resolved), 'Resolved reposDir must be absolute');
  if (resolved === path.parse(resolved).root) {
    throw new PathSecurityError('reposDir must not resolve to filesystem root');
  }
  if (specovoHome) {
    assertTargetRepoIsolated(specovoHome, resolved);
  }
  return resolved;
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

export function assertValidWorkflowSlugIdentifier(value: string, label = 'slug'): string {
  const safe = assertSafeIdentifier(value, label);
  if (RESERVED_WORKFLOW_SLUGS.has(safe)) {
    throw new PathSecurityError(
      `Invalid ${label} "${safe}": "${safe}" is reserved under projects/<project>/artifacts/ ("tmp" and "attachments" cannot be used as workflow slugs)`,
    );
  }
  return safe;
}

/**
 * Validates a single durable session directory key (e.g. `base64url(openId)` or
 * `base64url(chatId:threadId)` or a safe identifier) against path traversal.
 */
export function assertSafeDurableKey(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !SAFE_DURABLE_KEY_PATTERN.test(value) ||
    value === '.' ||
    value === '..' ||
    value.includes('..') ||
    path.basename(value) !== value
  ) {
    throw new PathSecurityError(
      `Invalid ${label} "${String(value)}": must be a safe single path segment without traversal`,
    );
  }
  return value;
}

export interface PathBoundaryCheckOptions {
  readonly allowEqual?: boolean;
  readonly checkRealPathIfExists?: boolean;
}

/**
 * Checks whether `candidatePath` is lexically equal to or nested beneath `boundaryDir`
 * using canonical trailing `path.sep` boundary semantics.
 */
export function isPathEqualOrInside(candidatePath: string, boundaryDir: string): boolean {
  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedCandidate === resolvedBoundary) {
    return true;
  }
  const prefix = resolvedBoundary.endsWith(path.sep)
    ? resolvedBoundary
    : `${resolvedBoundary}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

function resolveCanonicalOrLexicalPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return resolveRealPathWithMissingSuffix(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Checks whether `pathA` and `pathB` are identical or one resides inside the other,
 * resolving symlinks across existing targets and ancestors unless `checkRealPathIfExists` is `false`.
 */
export function doPathsOverlap(
  pathA: string,
  pathB: string,
  options?: { readonly checkRealPathIfExists?: boolean },
): boolean {
  if (isPathEqualOrInside(pathA, pathB) || isPathEqualOrInside(pathB, pathA)) {
    return true;
  }
  if (options?.checkRealPathIfExists === false) {
    return false;
  }
  const realA = resolveCanonicalOrLexicalPath(pathA);
  const realB = resolveCanonicalOrLexicalPath(pathB);
  if (realA === path.resolve(pathA) && realB === path.resolve(pathB)) {
    return false;
  }
  return isPathEqualOrInside(realA, realB) || isPathEqualOrInside(realB, realA);
}

export function resolveRealPathWithMissingSuffix(targetPath: string, maxSymlinkHops = 40): string {
  let current = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const realExisting = fs.realpathSync(current);
      return trailingSegments.length > 0
        ? path.resolve(realExisting, ...trailingSegments.reverse())
        : realExisting;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ELOOP') {
        throw new PathSecurityError(
          `Symlink loop detected while resolving path "${targetPath}"`,
        );
      }

      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          hops += 1;
          if (hops > maxSymlinkHops) {
            throw new PathSecurityError(
              `Exceeded symlink resolution depth while resolving path "${targetPath}"`,
            );
          }
          const rawLink = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), rawLink);
          current =
            trailingSegments.length > 0
              ? path.resolve(resolvedLink, ...[...trailingSegments].reverse())
              : resolvedLink;
          trailingSegments.length = 0;
          continue;
        }
      } catch {
        // Segment does not exist on disk; walk up to the nearest existing ancestor.
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return trailingSegments.length > 0
          ? path.resolve(current, ...trailingSegments.reverse())
          : current;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Strictly verifies that `candidatePath` resides inside `boundaryDir`
 * using a trailing `path.sep` check to prevent partial-prefix bypasses
 * (e.g. `/var/lib/specovo-evil` vs `/var/lib/specovo`), and optionally
 * resolves `fs.realpathSync` across existing targets/ancestors (including dangling symlinks)
 * when `checkRealPathIfExists` is `true`.
 */
export function assertPathWithinBoundary(
  boundaryDir: string,
  candidatePath: string,
  options: boolean | PathBoundaryCheckOptions = false,
): string {
  if (
    typeof boundaryDir !== 'string' ||
    boundaryDir.length === 0 ||
    boundaryDir.includes('\0') ||
    typeof candidatePath !== 'string' ||
    candidatePath.length === 0 ||
    candidatePath.includes('\0')
  ) {
    throw new PathSecurityError(
      'Boundary check failed: path must be a non-empty string without NUL bytes',
    );
  }

  const allowEqual = typeof options === 'boolean' ? options : (options.allowEqual ?? false);
  const checkRealPath =
    typeof options === 'object' && options !== null && options.checkRealPathIfExists === true;

  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedCandidate = path.resolve(candidatePath);

  const boundaryPrefix = resolvedBoundary.endsWith(path.sep)
    ? resolvedBoundary
    : `${resolvedBoundary}${path.sep}`;
  const isLexicalInside =
    (allowEqual && resolvedCandidate === resolvedBoundary) ||
    resolvedCandidate.startsWith(boundaryPrefix);

  if (!isLexicalInside) {
    throw new PathSecurityError(
      `Path "${resolvedCandidate}" escapes storage boundary "${resolvedBoundary}"`,
    );
  }

  if (checkRealPath) {
    const realBoundary = resolveRealPathWithMissingSuffix(resolvedBoundary);
    const realCandidate = resolveRealPathWithMissingSuffix(resolvedCandidate);
    const realPrefix = realBoundary.endsWith(path.sep)
      ? realBoundary
      : `${realBoundary}${path.sep}`;
    const isRealInside =
      (allowEqual && realCandidate === realBoundary) ||
      realCandidate.startsWith(realPrefix);
    if (!isRealInside) {
      throw new PathSecurityError(
        `Path "${resolvedCandidate}" (realpath "${realCandidate}") escapes storage boundary "${resolvedBoundary}" (realpath "${realBoundary}")`,
      );
    }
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
  readonly dotEnvPath: string;
  readonly authPath: string;
  readonly feishuConfigPath: string;
  readonly configPath: string;
  readonly webSearchConfigPath: string;
  readonly larkHomeDir: string;
  readonly schemasDir: string;
  readonly feishuSchemaPath: string;
  readonly configSchemaPath: string;
  readonly projectSchemaPath: string;
  readonly taskSchemaPath: string;
  readonly skillsDir: string;
  readonly workflowSkillsDir: string;
  readonly subagentSkillsDir: string;
  readonly developmentSkillsDir: string;
  readonly globalDurableDir: string;
  readonly runDir: string;
  readonly managedWebAccessDir: string;
  readonly managedWebSearchConfigPath: string;
  readonly activeStreamsPath: string;
  readonly projectsDir: string;
  dmDurableDir(openIdBase64OrSafe: string): string;
  dmCursorPath(openId: string): string;
  unboundDurableDir(key: string): string;
  projectDir(project: string): string;
  projectConfigPath(project: string): string;
  projectOverrideConfigPath(project: string): string;
  projectMemoryPath(project: string): string;
  stateDir(project: string): string;
  botCardsStatePath(projectId: string): string;
  cloudDocsMirrorStatePath(projectId: string): string;
  workflowStatePath(projectId: string, slug: string): string;
  worktreesDir(projectId: string): string;
  worktreeDir(projectId: string, slug: string): string;
  /** Alias of `worktreeDir` kept for downstream callers during Phase-4 migration. */
  taskWorktreeRootDir(projectId: string, slug: string): string;
  /** @deprecated Alias of `worktreeDir` kept temporarily for downstream callers during Phase-4 migration. */
  codeWorktreeDir(projectId: string, slug: string): string;
  artifactsRootDir(projectId: string): string;
  projectAttachmentsDir(projectId: string): string;
  projectScratchTmpDir(projectId: string): string;
  workflowArtifactsDir(projectId: string, slug: string): string;
  /** Alias of `workflowArtifactsDir` returning `projects/<project>/artifacts/<slug>`. */
  taskArtifactsDir(projectId: string, slug: string): string;
  taskRuntimeDir(projectId: string, slug: string): string;
  durableDir(projectId: string): string;
  threadDurableDir(projectId: string, threadId: string): string;
  threadCursorPath(projectId: string, threadId: string): string;
  threadPendingFilesPath(projectId: string, threadId: string): string;
}

export function createSpecovoPaths(specovoHome: string): SpecovoPaths {
  const homeDir = path.resolve(specovoHome);
  const schemasDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'schemas'));
  const skillsDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'skills'));
  const workflowSkillsDir = assertPathWithinBoundary(
    skillsDir,
    path.join(skillsDir, 'workflow'),
  );
  const subagentSkillsDir = assertPathWithinBoundary(
    skillsDir,
    path.join(skillsDir, 'subagent'),
  );
  const developmentSkillsDir = assertPathWithinBoundary(
    skillsDir,
    path.join(skillsDir, 'development'),
  );
  const globalDurableDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'durable'));
  const runDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'run'));
  const managedWebAccessDir = assertPathWithinBoundary(
    runDir,
    path.join(runDir, 'web-access'),
  );
  const managedWebSearchConfigPath = assertPathWithinBoundary(
    managedWebAccessDir,
    path.join(managedWebAccessDir, 'web-search.json'),
  );
  const activeStreamsPath = assertPathWithinBoundary(
    runDir,
    path.join(runDir, ACTIVE_STREAMS_FILE_NAME),
  );
  const dmDurableRootDir = assertPathWithinBoundary(
    globalDurableDir,
    path.join(globalDurableDir, 'dm'),
  );
  const unboundDurableRootDir = assertPathWithinBoundary(
    globalDurableDir,
    path.join(globalDurableDir, 'unbound'),
  );
  const projectsDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'projects'));
  const larkHomeDir = assertPathWithinBoundary(homeDir, path.join(homeDir, 'lark-home'));

  const dmDurableDir = (openIdBase64OrSafe: string): string => {
    const safeKey = assertSafeDurableKey(openIdBase64OrSafe, 'dmDurableKey');
    return assertPathWithinBoundary(dmDurableRootDir, path.join(dmDurableRootDir, safeKey));
  };

  const unboundDurableDir = (key: string): string => {
    const safeKey = assertSafeDurableKey(key, 'unboundDurableKey');
    return assertPathWithinBoundary(
      unboundDurableRootDir,
      path.join(unboundDurableRootDir, safeKey),
    );
  };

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

  const worktreeDir = (projectId: string, slug: string): string => {
    const safeSlug = assertValidWorkflowSlugIdentifier(slug, 'slug');
    return assertPathWithinBoundary(
      worktreesDir(projectId),
      path.join(worktreesDir(projectId), safeSlug),
    );
  };

  const artifactsRootDir = (projectId: string): string => {
    return assertPathWithinBoundary(homeDir, path.join(projectDir(projectId), 'artifacts'));
  };

  const projectAttachmentsDir = (projectId: string): string => {
    return assertPathWithinBoundary(
      artifactsRootDir(projectId),
      path.join(artifactsRootDir(projectId), PROJECT_ATTACHMENTS_DIR_NAME),
    );
  };

  const projectScratchTmpDir = (projectId: string): string => {
    return assertPathWithinBoundary(
      artifactsRootDir(projectId),
      path.join(artifactsRootDir(projectId), PROJECT_SCRATCH_TMP_DIR_NAME),
    );
  };

  const workflowArtifactsDir = (projectId: string, slug: string): string => {
    const safeSlug = assertValidWorkflowSlugIdentifier(slug, 'slug');
    return assertPathWithinBoundary(
      artifactsRootDir(projectId),
      path.join(artifactsRootDir(projectId), safeSlug),
    );
  };

  return {
    homeDir,
    dotEnvPath: assertPathWithinBoundary(homeDir, path.join(homeDir, '.env')),
    authPath: assertPathWithinBoundary(homeDir, path.join(homeDir, 'auth.json')),
    feishuConfigPath: assertPathWithinBoundary(homeDir, path.join(homeDir, 'feishu.jsonc')),
    configPath: assertPathWithinBoundary(homeDir, path.join(homeDir, 'config.jsonc')),
    webSearchConfigPath: assertPathWithinBoundary(homeDir, path.join(homeDir, 'web-search.json')),
    larkHomeDir,
    schemasDir,
    feishuSchemaPath: assertPathWithinBoundary(
      schemasDir,
      path.join(schemasDir, 'feishu.schema.json'),
    ),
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
    skillsDir,
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
    globalDurableDir,
    runDir,
    managedWebAccessDir,
    managedWebSearchConfigPath,
    activeStreamsPath,
    projectsDir,
    dmDurableDir,
    dmCursorPath(openId: string): string {
      const dir = dmDurableDir(encodeDurableSessionKey(openId, 'openId'));
      return assertPathWithinBoundary(dir, path.join(dir, SESSION_CURSOR_FILE_NAME));
    },
    unboundDurableDir,
    projectDir,
    projectConfigPath(projectId: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'project.jsonc'),
      );
    },
    projectOverrideConfigPath(project: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(project), 'config.jsonc'),
      );
    },
    projectMemoryPath(project: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(project), 'MEMORY.md'),
      );
    },
    stateDir,
    botCardsStatePath(projectId: string): string {
      return assertPathWithinBoundary(
        stateDir(projectId),
        path.join(stateDir(projectId), BOT_CARDS_FILE_NAME),
      );
    },
    cloudDocsMirrorStatePath(projectId: string): string {
      return assertPathWithinBoundary(
        stateDir(projectId),
        path.join(stateDir(projectId), CLOUD_DOCS_MIRROR_FILE_NAME),
      );
    },
    workflowStatePath(projectId: string, slug: string): string {
      const safeSlug = assertValidWorkflowSlugIdentifier(slug, 'slug');
      return assertPathWithinBoundary(
        stateDir(projectId),
        path.join(stateDir(projectId), `${safeSlug}.jsonc`),
      );
    },
    worktreesDir,
    worktreeDir,
    taskWorktreeRootDir: worktreeDir,
    codeWorktreeDir: worktreeDir,
    artifactsRootDir,
    projectAttachmentsDir,
    projectScratchTmpDir,
    workflowArtifactsDir,
    taskArtifactsDir: workflowArtifactsDir,
    taskRuntimeDir(projectId: string, slug: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(workflowArtifactsDir(projectId, slug), '.runtime'),
      );
    },
    durableDir(projectId: string): string {
      return assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'durable'),
      );
    },
    threadDurableDir(projectId: string, threadId: string): string {
      const projectDurableRoot = assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'durable'),
      );
      const encoded = assertSafeDurableKey(
        encodeDurableSessionKey(threadId, 'threadId'),
        'threadDurableKey',
      );
      return assertPathWithinBoundary(
        projectDurableRoot,
        path.join(projectDurableRoot, encoded),
      );
    },
    threadCursorPath(projectId: string, threadId: string): string {
      const projectDurableRoot = assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'durable'),
      );
      const encoded = assertSafeDurableKey(
        encodeDurableSessionKey(threadId, 'threadId'),
        'threadDurableKey',
      );
      const threadDir = assertPathWithinBoundary(
        projectDurableRoot,
        path.join(projectDurableRoot, encoded),
      );
      return assertPathWithinBoundary(
        threadDir,
        path.join(threadDir, SESSION_CURSOR_FILE_NAME),
      );
    },
    threadPendingFilesPath(projectId: string, threadId: string): string {
      const projectDurableRoot = assertPathWithinBoundary(
        homeDir,
        path.join(projectDir(projectId), 'durable'),
      );
      const encoded = assertSafeDurableKey(
        encodeDurableSessionKey(threadId, 'threadId'),
        'threadDurableKey',
      );
      const threadDir = assertPathWithinBoundary(
        projectDurableRoot,
        path.join(projectDurableRoot, encoded),
      );
      return assertPathWithinBoundary(
        threadDir,
        path.join(threadDir, THREAD_PENDING_FILES_FILE_NAME),
      );
    },
  };
}

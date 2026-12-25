import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSpecTreeRoot, runGit } from '../execution/index.js';
import { assertPathWithinBoundary, assertSafeIdentifier } from '../storage/paths.js';
import { WorkflowError } from './errors.js';

function assertInsideChangeBoundary(boundary: string, candidate: string, label: string): string {
  try {
    return assertPathWithinBoundary(boundary, candidate, { allowEqual: true });
  } catch {
    throw new WorkflowError(
      'INVALID_CHANGE_PACKAGE',
      `${label} "${path.resolve(candidate)}" escapes boundary "${path.resolve(boundary)}"`,
    );
  }
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export function resolveSpecRootLayout(repoOrWorktreePath: string): {
  specRoot: string;
  gitPrefix: string;
} {
  const resolved = path.resolve(repoOrWorktreePath);
  const nested = path.join(resolved, 'spec');
  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    if (fsSync.existsSync(path.join(nested, marker))) {
      return { specRoot: nested, gitPrefix: 'spec/' };
    }
  }
  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    if (fsSync.existsSync(path.join(resolved, marker))) {
      return { specRoot: resolved, gitPrefix: '' };
    }
  }
  return { specRoot: nested, gitPrefix: 'spec/' };
}

export function resolveChangeDir(worktreePath: string, slug: string): string {
  const safeSlug = assertSafeIdentifier(slug, 'slug');
  const { specRoot } = resolveSpecRootLayout(worktreePath);
  const changesRoot = path.join(specRoot, 'changes');
  return assertInsideChangeBoundary(changesRoot, path.join(changesRoot, safeSlug), 'changeDir');
}

/**
 * Checks whether `<worktree>/spec/changes/<slug>/tasks.md` exists and is non-empty.
 */
export async function hasChangeTasksMarkdown(
  worktreePath: string,
  slug: string,
): Promise<boolean> {
  try {
    const changeDir = resolveChangeDir(worktreePath, slug);
    const content = await readOptional(path.join(changeDir, 'tasks.md'));
    return content !== undefined && content.trim().length > 0;
  } catch {
    return false;
  }
}

function matchesArchivedSlugDir(dirName: string, slug: string): boolean {
  return (
    dirName === slug ||
    dirName.endsWith(`-${slug}`) ||
    dirName.includes(`-${slug}-`)
  );
}

/**
 * Scans `<rootDir>/spec/changes/archive/` (newest matching folder first) for an archived `tasks.md`
 * belonging to `slug`.
 */
export async function readArchivedTasksMarkdown(
  rootDir: string,
  slug: string,
): Promise<{ found: boolean; content?: string }> {
  try {
    const { specRootPath } = await resolveSpecTreeRoot(rootDir);
    const archiveDir = path.join(specRootPath, 'changes', 'archive');
    const entries = await fs.readdir(archiveDir, { withFileTypes: true });
    const matchingDirs = entries
      .filter((entry) => entry.isDirectory() && matchesArchivedSlugDir(entry.name, slug))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const dirName of matchingDirs) {
      const content = await readOptional(path.join(archiveDir, dirName, 'tasks.md'));
      if (content !== undefined) {
        return { found: true, content };
      }
    }
  } catch {
    // Archive directory does not exist.
  }
  return { found: false };
}

/**
 * Reads `tasks.md` for `slug` from the active worktree change directory first, falling back to
 * `<repoPath>/spec/changes/archive/` or `<worktreePath>/spec/changes/archive/` after `spec-sync`.
 */
export async function readWorkflowTasksMarkdown(
  repoPath: string,
  worktreePath: string,
  slug: string,
): Promise<{ found: boolean; content?: string }> {
  try {
    const changeDir = resolveChangeDir(worktreePath, slug);
    const content = await readOptional(path.join(changeDir, 'tasks.md'));
    if (content !== undefined) {
      return { found: true, content };
    }
  } catch {
    // Not present in active worktree change dir.
  }
  const fromRepoArchive = await readArchivedTasksMarkdown(repoPath, slug);
  if (fromRepoArchive.found) {
    return fromRepoArchive;
  }
  return readArchivedTasksMarkdown(worktreePath, slug);
}

/**
 * Resolves the archived change directory name under `<repoPath>/spec/changes/archive/` for `slug`,
 * falling back to `slug` when no timestamp-prefixed archive directory is present.
 */
export async function detectArchivedChangeFolderName(
  repoPath: string,
  slug: string,
): Promise<string> {
  try {
    const { specRootPath } = await resolveSpecTreeRoot(repoPath);
    const archiveDir = path.join(specRootPath, 'changes', 'archive');
    const entries = await fs.readdir(archiveDir, { withFileTypes: true });
    const matches = entries
      .filter((entry) => entry.isDirectory() && matchesArchivedSlugDir(entry.name, slug))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    if (matches[0]) {
      return matches[0];
    }
  } catch {
    // Archive folder may not exist.
  }
  return slug;
}

/**
 * Lists living spec paths (relative to `<repo>/spec/`) changed between two commits in the target repository.
 */
export async function listChangedLivingSpecPaths(
  repoPath: string,
  fromSha: string,
  toSha: string,
): Promise<string[]> {
  const { specRoot, gitPrefix } = resolveSpecRootLayout(repoPath);
  const diff = await runGit(repoPath, [
    'diff',
    '--name-only',
    fromSha,
    toSha,
    '--',
    `${gitPrefix}OVERVIEW.md`,
    `${gitPrefix}CONSTITUTION.md`,
    `${gitPrefix}specs`,
  ]);
  const results: string[] = [];
  for (const rawLine of diff.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (gitPrefix && !line.startsWith(gitPrefix)) {
      continue;
    }
    const rel = gitPrefix ? line.slice(gitPrefix.length) : line;
    const full = assertInsideChangeBoundary(
      specRoot,
      path.join(specRoot, ...rel.split('/')),
      'livingSpecPath',
    );
    if ((await readOptional(full)) !== undefined) {
      results.push(rel);
    }
  }
  return results.sort();
}

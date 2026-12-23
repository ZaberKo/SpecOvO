import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeIdentifier } from '../storage/index.js';
import { runGit } from '../execution/index.js';
import type { CanonicalSpecFileContent } from '../feishu/docs/index.js';
import { WorkflowError } from './errors.js';

/**
 * Snapshot of a change package (`<worktree>/spec/changes/<slug>/`) read from a workflow worktree.
 */
export interface ChangePackageSnapshot {
  readonly slug: string;
  readonly specWorktreePath: string;
  readonly changeDir: string;
  readonly proposalMarkdown: string;
  readonly tasksMarkdown?: string;
  /** Delta capability specs keyed WITHOUT the `specs/` prefix (e.g. `auth/session.md`). */
  readonly deltaSpecs: Readonly<Record<string, string>>;
  /** Canonical review-mappable files relative to the change root (`proposal.md`, `specs/**`). */
  readonly canonicalFiles: readonly CanonicalSpecFileContent[];
  readonly baselineOverviewMarkdown?: string;
  readonly baselineConstitutionMarkdown?: string;
}

function assertInside(boundary: string, candidate: string, label: string): string {
  const resolvedBoundary = path.resolve(boundary);
  const resolved = path.resolve(candidate);
  if (resolved !== resolvedBoundary && !resolved.startsWith(`${resolvedBoundary}${path.sep}`)) {
    throw new WorkflowError(
      'INVALID_CHANGE_PACKAGE',
      `${label} "${resolved}" escapes boundary "${resolvedBoundary}"`,
    );
  }
  return resolved;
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

async function listMarkdownFilesRecursive(rootDir: string, relPrefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const collected: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collected.push(...(await listMarkdownFilesRecursive(path.join(rootDir, entry.name), relPath)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      collected.push(relPath);
    }
  }
  return collected.sort();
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
  return assertInside(changesRoot, path.join(changesRoot, safeSlug), 'changeDir');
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

/**
 * Reads the canonical change package from `<worktree>/spec/changes/<slug>/`.
 */
export async function readChangePackage(
  worktreePath: string,
  slug: string,
): Promise<ChangePackageSnapshot> {
  const changeDir = resolveChangeDir(worktreePath, slug);
  const proposalMarkdown = await readOptional(path.join(changeDir, 'proposal.md'));
  if (proposalMarkdown === undefined || proposalMarkdown.trim().length === 0) {
    throw new WorkflowError(
      'INVALID_CHANGE_PACKAGE',
      `Change package "${slug}" is missing a non-empty proposal.md in its workflow worktree.`,
    );
  }
  const tasksMarkdown = await readOptional(path.join(changeDir, 'tasks.md'));

  const deltaSpecs: Record<string, string> = {};
  const canonicalFiles: CanonicalSpecFileContent[] = [
    { relativePath: 'proposal.md', content: proposalMarkdown },
  ];
  const deltaRoot = path.join(changeDir, 'specs');
  for (const relFile of await listMarkdownFilesRecursive(deltaRoot)) {
    const fullPath = assertInside(deltaRoot, path.join(deltaRoot, ...relFile.split('/')), 'deltaSpec');
    const content = await fs.readFile(fullPath, 'utf8');
    deltaSpecs[relFile] = content;
    canonicalFiles.push({ relativePath: `specs/${relFile}`, content });
  }

  const { specRoot } = resolveSpecRootLayout(worktreePath);
  const baselineOverviewMarkdown = await readOptional(path.join(specRoot, 'OVERVIEW.md'));
  const baselineConstitutionMarkdown = await readOptional(path.join(specRoot, 'CONSTITUTION.md'));

  return {
    slug,
    specWorktreePath: path.resolve(worktreePath),
    changeDir,
    proposalMarkdown,
    ...(tasksMarkdown !== undefined ? { tasksMarkdown } : {}),
    deltaSpecs,
    canonicalFiles,
    ...(baselineOverviewMarkdown !== undefined ? { baselineOverviewMarkdown } : {}),
    ...(baselineConstitutionMarkdown !== undefined ? { baselineConstitutionMarkdown } : {}),
  };
}

/**
 * Lists paths (relative to `changes/<slug>/`) with uncommitted edits in the workflow worktree.
 */
export async function listUncommittedChangePaths(
  worktreePath: string,
  slug: string,
): Promise<string[]> {
  resolveChangeDir(worktreePath, slug);
  const { gitPrefix } = resolveSpecRootLayout(worktreePath);
  const changeRelDir = `${gitPrefix}changes/${slug}`;
  const prefix = `${changeRelDir}/`;
  const status = await runGit(worktreePath, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--',
    changeRelDir,
  ]);
  const paths = new Set<string>();
  for (const rawLine of status.stdout.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      continue;
    }
    const filePart = rawLine.slice(3).trim();
    const target = filePart.includes(' -> ') ? filePart.split(' -> ').pop() ?? filePart : filePart;
    const unquoted = target.replace(/^"|"$/g, '');
    if (unquoted.startsWith(prefix)) {
      paths.add(unquoted.slice(prefix.length));
    }
  }
  return [...paths].sort();
}

/**
 * Stages and commits pending edits under `<worktree>/spec/changes/<slug>/` onto `specovo/<slug>`.
 * Returns the committed paths relative to the change root.
 */
export async function commitChangePackage(
  worktreePath: string,
  slug: string,
  message: string,
): Promise<string[]> {
  const changed = await listUncommittedChangePaths(worktreePath, slug);
  const { gitPrefix } = resolveSpecRootLayout(worktreePath);
  const grillRelPath = `${gitPrefix}grill.md`;
  const changeRelDir = `${gitPrefix}changes/${slug}`;
  const grillStatus = await runGit(worktreePath, [
    'status',
    '--porcelain',
    '--',
    grillRelPath,
  ]);
  const hasRootGrillChange = grillStatus.stdout.trim().length > 0;
  if (changed.length === 0 && !hasRootGrillChange) {
    return [];
  }
  const pathsToStage = hasRootGrillChange
    ? ['add', '-A', '--', changeRelDir, grillRelPath]
    : ['add', '-A', '--', changeRelDir];
  await runGit(worktreePath, pathsToStage);
  const staged = await runGit(worktreePath, ['diff', '--cached', '--name-only']);
  if (staged.stdout.trim().length > 0) {
    await runGit(worktreePath, ['commit', '-m', message]);
  }
  return changed;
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
    const full = assertInside(specRoot, path.join(specRoot, ...rel.split('/')), 'livingSpecPath');
    if ((await readOptional(full)) !== undefined) {
      results.push(rel);
    }
  }
  return results.sort();
}

/**
 * Extracts the first sentence of an H2 section (used for 1-sentence goal summaries).
 */
export function extractH2Section(markdown: string, heading: string): string {
  const lines = markdown.split(/\r?\n/);
  const target = heading.toLowerCase();
  const collected: string[] = [];
  let capturing = false;
  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (capturing) {
        break;
      }
      capturing = (h2[1] ?? '').trim().toLowerCase() === target;
      continue;
    }
    if (capturing) {
      collected.push(line);
    }
  }
  return collected.join('\n').trim();
}

export function extractBulletItems(section: string): string[] {
  return section
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

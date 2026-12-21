import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeSegment, assertWithinDirectoryBoundary } from './types.js';

export interface Gate1PackageReadiness {
  readonly ready: boolean;
  readonly reason?: string;
  readonly hasOpenGrillFrontier: boolean;
  readonly grillAtRoot: boolean;
  readonly proposalDigest?: string;
  readonly declaredCapabilities: readonly string[];
  readonly actualSpecFiles: readonly string[];
  readonly isZeroCapabilityGlobalUpdate: boolean;
}

async function readTextIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function listRelativeMarkdownFiles(rootDir: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRelativeMarkdownFiles(full, rel)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(rel);
    }
  }
  return files.sort();
}

function extractH2Body(markdown: string, headingName: string): string | undefined {
  const escaped = headingName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRegex = new RegExp(`^##\\s+${escaped}\\b[^\\n]*$`, 'im');
  const match = headingRegex.exec(markdown);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const rest = markdown.slice(match.index + match[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

/**
 * Checks whether a `grill.md` file still contains unresolved items under `## Open Frontier`.
 */
export function hasUnresolvedOpenFrontier(grillMarkdown: string): boolean {
  const frontier = extractH2Body(grillMarkdown, 'Open Frontier');
  if (!frontier) {
    return false;
  }
  const withoutComments = frontier.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!withoutComments) {
    return false;
  }
  for (const rawLine of withoutComments.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^[-*+]\s+/, '')
      .replace(/^\[\s*[xX]?\s*\]\s*/, '')
      .trim();
    if (!cleaned) {
      continue;
    }
    if (/^(?:\(?\s*(?:none|empty|converged|n\/a|0)\b.*)$/i.test(cleaned)) {
      continue;
    }
    if (/^-x-|^\s*\[[xX]\]/.test(rawLine.trim())) {
      continue;
    }
    return true;
  }
  return false;
}

function parseProposalCapabilities(proposalMarkdown: string): {
  readonly isNone: boolean;
  readonly paths: readonly string[];
} {
  const body = extractH2Body(proposalMarkdown, 'Affected Capabilities');
  if (!body) {
    return { isNone: false, paths: [] };
  }
  const stripped = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (/^(?:[-*+]\s*)?\(?\s*none\b/i.test(stripped)) {
    return { isNone: true, paths: [] };
  }
  const paths = new Set<string>();
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const backtick = /`([^`]+\.md)`/.exec(line);
    const candidate = backtick
      ? backtick[1]!
      : line
          .replace(/^[-*+]\s+/, '')
          .replace(/\s*\([^)]*\)\s*$/, '')
          .trim();
    if (!candidate.endsWith('.md')) {
      continue;
    }
    const normalized = candidate
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^spec\/specs\//, '')
      .replace(/^specs\//, '');
    if (normalized.length > 0) {
      paths.add(normalized);
    }
  }
  return { isNone: false, paths: [...paths].sort() };
}

async function resolveActiveSpecRoot(specWorktreePath: string): Promise<string> {
  const resolved = path.resolve(specWorktreePath);
  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(resolved, marker));
      return resolved;
    } catch {
      // Check next marker.
    }
  }
  const nested = path.join(resolved, 'spec');
  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(nested, marker));
      return nested;
    } catch {
      // Check next marker.
    }
  }
  return resolved;
}

/**
 * Computes a combined SHA-256 hex digest across `<specWorktree>/changes/<slug>/{proposal.md, specs/**, tasks.md}`
 * (or `undefined` when `proposal.md` is absent) to detect whether a turn authored or revised any change-package artifact.
 */
export async function readProposalDigest(
  specWorktreePath: string,
  slug: string,
): Promise<string | undefined> {
  const safeSlug = assertSafeSegment(slug, 'slug');
  const specRoot = await resolveActiveSpecRoot(specWorktreePath);
  const changesDir = path.join(specRoot, 'changes');
  const changeDir = assertWithinDirectoryBoundary(changesDir, path.join(changesDir, safeSlug));
  const proposal = await readTextIfPresent(path.join(changeDir, 'proposal.md'));
  if (proposal === undefined) {
    return undefined;
  }
  const hash = crypto.createHash('sha256');
  hash.update('proposal.md\0', 'utf8');
  hash.update(proposal, 'utf8');
  const tasks = await readTextIfPresent(path.join(changeDir, 'tasks.md'));
  if (tasks !== undefined) {
    hash.update('\0tasks.md\0', 'utf8');
    hash.update(tasks, 'utf8');
  }
  const specsDir = path.join(changeDir, 'specs');
  for (const relSpec of await listRelativeMarkdownFiles(specsDir)) {
    const specBody = await readTextIfPresent(path.join(specsDir, ...relSpec.split('/')));
    if (specBody !== undefined) {
      hash.update(`\0specs/${relSpec}\0`, 'utf8');
      hash.update(specBody, 'utf8');
    }
  }
  return hash.digest('hex');
}

/**
 * Validates whether `<specWorktree>/changes/<slug>/` is complete and ready to enter
 * Gate-1 pre-review (`proposal.md` present, `grill.md` has zero open frontier items,
 * `Affected Capabilities` matches `specs/**` 1:1, and `tasks.md` has checklist items when
 * capabilities are affected).
 */
export async function inspectGate1PackageReadiness(
  specWorktreePath: string,
  slug: string,
): Promise<Gate1PackageReadiness> {
  const safeSlug = assertSafeSegment(slug, 'slug');
  const specRoot = await resolveActiveSpecRoot(specWorktreePath);
  const changesDir = path.join(specRoot, 'changes');
  const changeDir = assertWithinDirectoryBoundary(changesDir, path.join(changesDir, safeSlug));

  const rootGrillPath = path.join(specRoot, 'grill.md');
  const rootGrill = await readTextIfPresent(rootGrillPath);
  const grillAtRoot = rootGrill !== undefined;
  if (rootGrill !== undefined && hasUnresolvedOpenFrontier(rootGrill)) {
    return {
      ready: false,
      reason: 'grill.md still lists unresolved ## Open Frontier items.',
      hasOpenGrillFrontier: true,
      grillAtRoot: true,
      declaredCapabilities: [],
      actualSpecFiles: [],
      isZeroCapabilityGlobalUpdate: false,
    };
  }

  const changeGrill = await readTextIfPresent(path.join(changeDir, 'grill.md'));
  if (changeGrill !== undefined && hasUnresolvedOpenFrontier(changeGrill)) {
    return {
      ready: false,
      reason: `changes/${safeSlug}/grill.md still lists unresolved ## Open Frontier items.`,
      hasOpenGrillFrontier: true,
      grillAtRoot,
      declaredCapabilities: [],
      actualSpecFiles: [],
      isZeroCapabilityGlobalUpdate: false,
    };
  }

  const proposalMarkdown = await readTextIfPresent(path.join(changeDir, 'proposal.md'));
  if (!proposalMarkdown || proposalMarkdown.trim().length === 0) {
    return {
      ready: false,
      reason: `changes/${safeSlug}/proposal.md has not been written yet.`,
      hasOpenGrillFrontier: false,
      grillAtRoot,
      declaredCapabilities: [],
      actualSpecFiles: [],
      isZeroCapabilityGlobalUpdate: false,
    };
  }

  const proposalDigest = crypto.createHash('sha256').update(proposalMarkdown, 'utf8').digest('hex');
  const parsedCaps = parseProposalCapabilities(proposalMarkdown);
  const actualSpecFiles = await listRelativeMarkdownFiles(path.join(changeDir, 'specs'));
  const globalUpdates = extractH2Body(proposalMarkdown, 'Global Updates');
  const hasGlobalUpdates = Boolean(
    globalUpdates && globalUpdates.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0,
  );

  if (parsedCaps.isNone) {
    if (actualSpecFiles.length > 0) {
      return {
        ready: false,
        reason: `proposal.md declares "Affected Capabilities: None" but delta spec files exist under changes/${safeSlug}/specs/: ${actualSpecFiles.join(', ')}.`,
        hasOpenGrillFrontier: false,
        grillAtRoot,
        proposalDigest,
        declaredCapabilities: [],
        actualSpecFiles,
        isZeroCapabilityGlobalUpdate: true,
      };
    }
    if (!hasGlobalUpdates) {
      return {
        ready: false,
        reason:
          'proposal.md declares "Affected Capabilities: None" without a non-empty "## Global Updates" section.',
        hasOpenGrillFrontier: false,
        grillAtRoot,
        proposalDigest,
        declaredCapabilities: [],
        actualSpecFiles: [],
        isZeroCapabilityGlobalUpdate: false,
      };
    }
    return {
      ready: true,
      hasOpenGrillFrontier: false,
      grillAtRoot,
      proposalDigest,
      declaredCapabilities: [],
      actualSpecFiles: [],
      isZeroCapabilityGlobalUpdate: true,
    };
  }

  if (parsedCaps.paths.length === 0) {
    return {
      ready: false,
      reason:
        'proposal.md "## Affected Capabilities" must list `<domain>/<capability>.md` entries or `None`.',
      hasOpenGrillFrontier: false,
      grillAtRoot,
      proposalDigest,
      declaredCapabilities: [],
      actualSpecFiles,
      isZeroCapabilityGlobalUpdate: false,
    };
  }

  const mismatch =
    parsedCaps.paths.length !== actualSpecFiles.length ||
    parsedCaps.paths.some((cap, index) => cap !== actualSpecFiles[index]);
  if (mismatch) {
    return {
      ready: false,
      reason: `1:1 mismatch between proposal.md Affected Capabilities [${parsedCaps.paths.join(', ')}] and delta spec files [${actualSpecFiles.join(', ')}].`,
      hasOpenGrillFrontier: false,
      grillAtRoot,
      proposalDigest,
      declaredCapabilities: parsedCaps.paths,
      actualSpecFiles,
      isZeroCapabilityGlobalUpdate: false,
    };
  }

  const tasksMarkdown = await readTextIfPresent(path.join(changeDir, 'tasks.md'));
  const isTasklessBaselineBootstrap =
    tasksMarkdown === undefined && safeSlug === 'initialize-baseline-spec' && hasGlobalUpdates;
  if (!isTasklessBaselineBootstrap) {
    const checklistMatches = tasksMarkdown?.match(/^-\s*\[[ xX]\]\s+.+$/gm) ?? [];
    if (checklistMatches.length === 0) {
      return {
        ready: false,
        reason: `Code-bearing change package changes/${safeSlug}/tasks.md is missing or has zero "- [ ]" checklist items.`,
        hasOpenGrillFrontier: false,
        grillAtRoot,
        proposalDigest,
        declaredCapabilities: parsedCaps.paths,
        actualSpecFiles,
        isZeroCapabilityGlobalUpdate: false,
      };
    }
  }

  return {
    ready: true,
    hasOpenGrillFrontier: false,
    grillAtRoot,
    proposalDigest,
    declaredCapabilities: parsedCaps.paths,
    actualSpecFiles,
    isZeroCapabilityGlobalUpdate: false,
  };
}

/**
 * Moves a converged `<specWorktree>/grill.md` (with zero unresolved `Open Frontier`
 * items) into `<specWorktree>/changes/<slug>/grill.md` without using `rm`.
 */
export async function archiveConvergedRootGrillToChange(
  specWorktreePath: string,
  slug: string,
): Promise<boolean> {
  const safeSlug = assertSafeSegment(slug, 'slug');
  const specRoot = await resolveActiveSpecRoot(specWorktreePath);
  const rootGrillPath = path.join(specRoot, 'grill.md');
  const rootGrill = await readTextIfPresent(rootGrillPath);
  if (rootGrill === undefined || hasUnresolvedOpenFrontier(rootGrill)) {
    return false;
  }
  const changesDir = path.join(specRoot, 'changes');
  const changeDir = assertWithinDirectoryBoundary(changesDir, path.join(changesDir, safeSlug));
  await fs.mkdir(changeDir, { recursive: true });
  const destGrillPath = path.join(changeDir, 'grill.md');
  await fs.rename(rootGrillPath, destGrillPath);
  return true;
}

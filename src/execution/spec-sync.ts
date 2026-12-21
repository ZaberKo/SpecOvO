import fs from 'node:fs/promises';
import path from 'node:path';
import { getRefSha, runGit } from './git.js';
import { assertWithinBoundary, validateBranchRefName, validateSafeIdentifier } from './security.js';
import {
  ExecutionError,
  type PostSpecSyncIntegrityOptions,
  type PostSpecSyncIntegrityResult,
  type SpecRuleContradiction,
  type SpecSyncOptions,
  type SpecSyncResult,
} from './types.js';
import { normalizeCapabilityPath, resolveSpecTreeRoot } from './worktree-manager.js';

interface ParsedCapabilityRef {
  canonicalPath: string; // e.g. `specs/auth/login.md`
  retired: boolean;
  isNew: boolean;
}

interface GlobalUpdateSection {
  targetFile: 'OVERVIEW.md' | 'CONSTITUTION.md';
  sectionHeading: string; // e.g. `## 1. Mission & Positioning`
  body: string;
}

interface ParsedProposal {
  affectedCapabilities: ParsedCapabilityRef[];
  explicitNone: boolean;
  globalUpdates: GlobalUpdateSection[];
}

interface RequirementBlock {
  heading: string; // text after `### `
  replacesHeading?: string; // extracted from `Replaces: ### <Old Name>`
  body: string; // lines beneath `### <heading>` excluding `Replaces:` line
}

interface ParsedDeltaCapability {
  title: string;
  purposeAndScope?: string;
  conceptsAndState?: string;
  uxAndTaste?: string;
  hasExplicitDeltaSections: boolean;
  added: RequirementBlock[];
  modified: RequirementBlock[];
  removed: RequirementBlock[];
  standaloneRequirements: RequirementBlock[];
}

function normalizeProseForComparison(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--'))
    .join('\n');
}

function unwrapBackticks(text: string): string {
  const trimmed = text.trim();
  const match = /^`(.+)`$/.exec(trimmed);
  return match?.[1] ? match[1].trim() : trimmed;
}

/**
 * Parses `proposal.md` into `Affected Capabilities` (including `(retired)` / `(new)` flags)
 * and `## Global Updates` subsections for `OVERVIEW.md` and `CONSTITUTION.md`.
 */
export function parseProposalForSync(markdown: string): ParsedProposal {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let topSection = '';
  const affectedCapabilities: ParsedCapabilityRef[] = [];
  let explicitNone = false;

  const globalUpdates: GlobalUpdateSection[] = [];
  let currentGlobalTarget: 'OVERVIEW.md' | 'CONSTITUTION.md' | null = null;
  let currentGlobalSubheading: string | null = null;
  let currentGlobalBuffer: string[] = [];

  const flushGlobalSubsection = (): void => {
    if (currentGlobalTarget && currentGlobalSubheading) {
      const body = currentGlobalBuffer.join('\n').trim();
      if (body.length > 0) {
        globalUpdates.push({
          targetFile: currentGlobalTarget,
          sectionHeading: currentGlobalSubheading,
          body,
        });
      }
    }
    currentGlobalSubheading = null;
    currentGlobalBuffer = [];
  };

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      flushGlobalSubsection();
      currentGlobalTarget = null;
      topSection = h2[1]!.trim();
      continue;
    }

    if (topSection.toLowerCase() === 'affected capabilities') {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('<!--')) {
        continue;
      }
      const cleanedBullet = trimmed.replace(/^[-*+]\s+/, '').trim();
      if (/^`?none`?$/i.test(cleanedBullet)) {
        explicitNone = true;
        continue;
      }
      const retired = /\(\s*retired\s*\)/i.test(cleanedBullet);
      const isNew = /\(\s*new\s*\)/i.test(cleanedBullet);
      const normalized = normalizeCapabilityPath(cleanedBullet);
      if (normalized) {
        affectedCapabilities.push({
          canonicalPath: normalized,
          retired,
          isNew,
        });
      }
      continue;
    }

    if (topSection.toLowerCase() === 'global updates') {
      const h3 = /^###\s+(.+?)\s*$/.exec(line);
      if (h3) {
        flushGlobalSubsection();
        const rawTarget = unwrapBackticks(h3[1]!);
        if (/OVERVIEW\.md$/i.test(rawTarget)) {
          currentGlobalTarget = 'OVERVIEW.md';
        } else if (/CONSTITUTION\.md$/i.test(rawTarget)) {
          currentGlobalTarget = 'CONSTITUTION.md';
        } else {
          currentGlobalTarget = null;
        }
        continue;
      }

      const h4 = /^####\s+(.+?)\s*$/.exec(line);
      if (h4 && currentGlobalTarget) {
        flushGlobalSubsection();
        let rawSub = unwrapBackticks(h4[1]!);
        if (!rawSub.startsWith('## ')) {
          rawSub = `## ${rawSub.replace(/^#+\s*/, '')}`;
        }
        currentGlobalSubheading = rawSub;
        continue;
      }

      if (currentGlobalTarget && currentGlobalSubheading) {
        currentGlobalBuffer.push(line);
      }
    }
  }

  flushGlobalSubsection();

  return {
    affectedCapabilities,
    explicitNone,
    globalUpdates,
  };
}

function parseRequirementBlocks(sectionBody: string): RequirementBlock[] {
  const lines = sectionBody.replace(/\r\n/g, '\n').split('\n');
  const blocks: RequirementBlock[] = [];
  let currentHeading: string | null = null;
  let replacesHeading: string | undefined;
  let bodyLines: string[] = [];

  const flush = (): void => {
    if (currentHeading !== null) {
      blocks.push({
        heading: currentHeading,
        replacesHeading,
        body: bodyLines.join('\n').trim(),
      });
    }
    currentHeading = null;
    replacesHeading = undefined;
    bodyLines = [];
  };

  for (const line of lines) {
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flush();
      currentHeading = h3[1]!.trim();
      continue;
    }

    if (currentHeading !== null) {
      const replacesMatch =
        /^(?:>\s*|\*\s*|_\s*)?Replaces:\s*(?:###\s*)?`?([^`*_]+?)`?\s*(?:\*|_)?$/i.exec(
          line.trim(),
        );
      if (replacesMatch?.[1] && bodyLines.every((l) => l.trim().length === 0)) {
        replacesHeading = replacesMatch[1].replace(/^###\s*/, '').trim();
        continue;
      }
      bodyLines.push(line);
    }
  }

  flush();
  return blocks;
}

export function parseCapabilitySpec(markdown: string): ParsedDeltaCapability {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let title = '';
  const sections = new Map<string, string[]>();
  let currentH2: string | null = null;

  for (const line of lines) {
    if (!title && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      currentH2 = h2[1]!.trim();
      if (!sections.has(currentH2)) {
        sections.set(currentH2, []);
      }
      continue;
    }
    if (currentH2 !== null) {
      sections.get(currentH2)!.push(line);
    }
  }

  const getSection = (nameLower: string): string | undefined => {
    for (const [key, content] of sections.entries()) {
      if (key.toLowerCase() === nameLower) {
        const joined = content.join('\n').trim();
        return joined.length > 0 ? joined : undefined;
      }
    }
    return undefined;
  };

  const addedRaw = getSection('added requirements');
  const modifiedRaw = getSection('modified requirements');
  const removedRaw = getSection('removed requirements');
  const standaloneRaw = getSection('requirements & scenarios');

  const hasExplicitDeltaSections =
    addedRaw !== undefined || modifiedRaw !== undefined || removedRaw !== undefined;

  return {
    title: title || 'Capability Specification',
    purposeAndScope: getSection('purpose & scope'),
    conceptsAndState: getSection('concepts & state'),
    uxAndTaste: getSection('ux & taste constraints'),
    hasExplicitDeltaSections,
    added: addedRaw ? parseRequirementBlocks(addedRaw) : [],
    modified: modifiedRaw ? parseRequirementBlocks(modifiedRaw) : [],
    removed: removedRaw ? parseRequirementBlocks(removedRaw) : [],
    standaloneRequirements: standaloneRaw ? parseRequirementBlocks(standaloneRaw) : [],
  };
}

function renderLivingCapabilityMarkdown(params: {
  title: string;
  purposeAndScope?: string;
  conceptsAndState?: string;
  requirements: RequirementBlock[];
  uxAndTaste?: string;
}): string {
  const parts: string[] = [`# ${params.title}`];

  if (params.purposeAndScope) {
    parts.push(`## Purpose & Scope\n\n${params.purposeAndScope}`);
  }
  if (params.conceptsAndState) {
    parts.push(`## Concepts & State\n\n${params.conceptsAndState}`);
  }

  const reqBlocks = params.requirements.map((req) =>
    req.body.length > 0 ? `### ${req.heading}\n\n${req.body}` : `### ${req.heading}`,
  );
  parts.push(
    `## Requirements & Scenarios\n\n${
      reqBlocks.length > 0 ? reqBlocks.join('\n\n') : '(No active requirements)'
    }`,
  );

  if (params.uxAndTaste) {
    parts.push(`## UX & Taste Constraints\n\n${params.uxAndTaste}`);
  }

  return `${parts.join('\n\n')}\n`;
}

async function readGitBlobIfExists(
  worktreePath: string,
  commitSha: string | undefined,
  relPosixPath: string,
): Promise<string | null> {
  if (!commitSha) {
    return null;
  }
  const res = await runGit(worktreePath, ['show', `${commitSha}:${relPosixPath}`], {
    allowFailure: true,
  });
  return res.exitCode === 0 ? res.stdout : null;
}

async function listMarkdownRecursive(dirPath: string, relBase = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listMarkdownRecursive(full, rel)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(rel);
    }
  }
  return results.sort();
}

function verifyTasksMdCompleted(tasksMarkdown: string, slug: string): void {
  const lines = tasksMarkdown.replace(/\r\n/g, '\n').split('\n');
  let checkedCount = 0;
  const uncheckedItems: string[] = [];

  for (const line of lines) {
    if (/^\s*-\s+\[\s\]\s+/.test(line)) {
      uncheckedItems.push(line.trim());
    } else if (/^\s*-\s+\[[xX]\]\s+/.test(line)) {
      checkedCount += 1;
    }
  }

  if (uncheckedItems.length > 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Cannot sync change "${slug}": ${uncheckedItems.length} unchecked task(s) remain in tasks.md.`,
    );
  }
  if (checkedCount === 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Cannot sync change "${slug}": tasks.md contains zero completed "- [x]" items.`,
    );
  }
}

function mergeGlobalSectionIntoDocument(
  existingMarkdown: string,
  sectionHeading: string,
  incomingBody: string,
  isOverview: boolean,
): { updatedMarkdown: string; changed: boolean } {
  const lines = existingMarkdown.replace(/\r\n/g, '\n').split('\n');
  const targetNormalized = sectionHeading.trim().toLowerCase();

  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^##\s+/.test(line)) {
      if (startIdx === -1 && line.trim().toLowerCase() === targetNormalized) {
        startIdx = i;
      } else if (startIdx !== -1) {
        endIdx = i;
        break;
      }
    }
  }

  let nextLines: string[];
  if (startIdx === -1) {
    nextLines = [...lines];
    if (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() !== '') {
      nextLines.push('');
    }
    nextLines.push(sectionHeading.trim(), '', incomingBody.trim(), '');
  } else {
    const existingSlice = lines.slice(startIdx + 1, endIdx);
    const commentLines = existingSlice.filter((l) => l.trim().startsWith('<!--'));
    const existingNonComment = existingSlice
      .filter((l) => !l.trim().startsWith('<!--'))
      .join('\n')
      .trim();

    let mergedBody: string;
    if (
      !existingNonComment ||
      existingNonComment === '(Pending foundational setup)' ||
      normalizeProseForComparison(existingNonComment) === normalizeProseForComparison(incomingBody)
    ) {
      mergedBody = incomingBody.trim();
    } else if (normalizeProseForComparison(existingNonComment).includes(normalizeProseForComparison(incomingBody))) {
      mergedBody = existingNonComment;
    } else if (normalizeProseForComparison(incomingBody).includes(normalizeProseForComparison(existingNonComment))) {
      mergedBody = incomingBody.trim();
    } else {
      // Append non-duplicate paragraphs/bullets idempotently.
      const existingNormalizedLines = new Set(
        existingNonComment
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
      );
      const additions = incomingBody
        .trim()
        .split('\n')
        .filter((l) => {
          const t = l.trim();
          return t.length === 0 || !existingNormalizedLines.has(t);
        })
        .join('\n')
        .trim();
      mergedBody = additions ? `${existingNonComment}\n\n${additions}` : existingNonComment;
    }

    const replacementBlock: string[] = [lines[startIdx]!, ''];
    if (commentLines.length > 0) {
      replacementBlock.push(...commentLines);
    }
    replacementBlock.push(mergedBody, '');
    nextLines = [...lines.slice(0, startIdx), ...replacementBlock, ...lines.slice(endIdx)];
  }

  let output = `${nextLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
  if (isOverview && !output.includes('(Pending foundational setup)')) {
    output = output.replace(
      /^>\s*Status:\s*Initial skeleton.*$/m,
      '> Status: Active (maintained via `spec-sync`).',
    );
  }

  return {
    updatedMarkdown: output,
    changed: output !== existingMarkdown.replace(/\r\n/g, '\n'),
  };
}

async function updateOverviewCapabilityMap(
  specRootPath: string,
  overviewMarkdown: string,
): Promise<{ updatedMarkdown: string; changed: boolean }> {
  const specsDir = path.join(specRootPath, 'specs');
  const relSpecFiles = await listMarkdownRecursive(specsDir);

  let mapBody: string;
  if (relSpecFiles.length === 0) {
    mapBody = '(No accepted capabilities yet)';
  } else {
    const bullets: string[] = [];
    for (const rel of relSpecFiles) {
      const fullPath = path.join(specsDir, ...rel.split('/'));
      const content = await fs.readFile(fullPath, 'utf8');
      const parsed = parseCapabilitySpec(content);
      const firstSentence = parsed.purposeAndScope
        ? parsed.purposeAndScope.split(/\r?\n/)[0]!.trim()
        : parsed.title;
      bullets.push(`- [specs/${rel}](specs/${rel}): ${firstSentence}`);
    }
    mapBody = bullets.join('\n');
  }

  const lines = overviewMarkdown.replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^##\s+/.test(line)) {
      if (startIdx === -1 && /^##\s+(?:3\.\s*)?capability map\s*$/i.test(line.trim())) {
        startIdx = i;
      } else if (startIdx !== -1) {
        endIdx = i;
        break;
      }
    }
  }

  let nextLines: string[];
  if (startIdx === -1) {
    nextLines = [...lines, '', '## 3. Capability Map', '', mapBody];
  } else {
    const commentLines = lines
      .slice(startIdx + 1, endIdx)
      .filter((l) => l.trim().startsWith('<!--'));
    const replacement: string[] = [lines[startIdx]!, ''];
    if (commentLines.length > 0) {
      replacement.push(...commentLines);
    }
    replacement.push(mapBody, '');
    nextLines = [...lines.slice(0, startIdx), ...replacement, ...lines.slice(endIdx)];
  }

  const output = `${nextLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
  return {
    updatedMarkdown: output,
    changed: output !== overviewMarkdown.replace(/\r\n/g, '\n'),
  };
}

function formatUtcDate(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function computeNonCollidingArchiveName(
  archiveDir: string,
  slug: string,
  now: Date,
): Promise<string> {
  const baseName = /^\d{4}-\d{2}-\d{2}-/.test(slug) ? slug : `${formatUtcDate(now)}-${slug}`;
  let candidate = baseName;
  let suffix = 2;

  while (true) {
    try {
      await fs.access(path.join(archiveDir, candidate));
      candidate = `${baseName}-${suffix}`;
      suffix += 1;
    } catch {
      return candidate;
    }
  }
}

/**
 * Executes idempotent `spec-sync` inside a task's `Spec worktree`:
 * 1. Validates `proposal.md` 1:1 `Affected Capabilities` and `tasks.md` completion;
 * 2. Detects genuine concurrent rule contradictions introduced on `baseBranch` since branching;
 * 3. Merges `ADDED` / `MODIFIED` (`Replaces:`) / `REMOVED` and retired capabilities into `specs/**`;
 * 4. Merges `## Global Updates` into `OVERVIEW.md` / `CONSTITUTION.md` and updates `Capability Map`;
 * 5. Non-destructively moves `changes/<slug>` into `changes/archive/<YYYY-MM-DD>-<slug>` (`-2`/`-3` on collision) via `git mv` and commits.
 */
export async function runSpecSyncInWorktree(options: SpecSyncOptions): Promise<SpecSyncResult> {
  const specWorktreePath = path.resolve(options.specWorktreePath);
  const slug = validateSafeIdentifier(options.slug, 'slug');
  validateBranchRefName(options.baseBranch, 'baseBranch');
  const now = options.now ?? new Date();
  const requireAllTasksChecked = options.requireAllTasksChecked ?? true;

  const { specRootPath, relPrefix } = await resolveSpecTreeRoot(specWorktreePath);
  const toRepoRelPosix = (subPath: string): string =>
    relPrefix ? `${relPrefix}/${subPath}` : subPath;

  const changeDir = assertWithinBoundary(
    path.join(specRootPath, 'changes', slug),
    path.join(specRootPath, 'changes'),
    'changeDir',
  );

  try {
    const stat = await fs.stat(changeDir);
    if (!stat.isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Active change directory "${changeDir}" does not exist in Spec worktree.`,
    );
  }

  const proposalPath = path.join(changeDir, 'proposal.md');
  let proposalContent: string;
  try {
    proposalContent = await fs.readFile(proposalPath, 'utf8');
  } catch {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Missing proposal.md inside "${changeDir}".`,
    );
  }

  const parsedProposal = parseProposalForSync(proposalContent);

  // Verify 1:1 set match between `Affected Capabilities` and `changes/<slug>/specs/**/*.md`.
  const deltaSpecsDir = path.join(changeDir, 'specs');
  const deltaRelFiles = await listMarkdownRecursive(deltaSpecsDir);
  const actualDeltaSet = new Set(deltaRelFiles.map((f) => `specs/${f}`));
  const declaredSet = new Set(parsedProposal.affectedCapabilities.map((c) => c.canonicalPath));

  if (parsedProposal.explicitNone && actualDeltaSet.size > 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `proposal.md declares Affected Capabilities: None, but ${actualDeltaSet.size} delta file(s) exist under changes/${slug}/specs/.`,
    );
  }

  const missingOnDisk = [...declaredSet].filter((c) => !actualDeltaSet.has(c));
  const undeclaredOnDisk = [...actualDeltaSet].filter((c) => !declaredSet.has(c));
  if (missingOnDisk.length > 0 || undeclaredOnDisk.length > 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `1:1 Affected Capabilities mismatch for "${slug}": missing=${missingOnDisk.join(',') || 'none'}, undeclared=${undeclaredOnDisk.join(',') || 'none'}.`,
    );
  }

  // Verify tasks.md completion (or zero-code Global Updates rule when tasks.md is omitted).
  const tasksPath = path.join(changeDir, 'tasks.md');
  let hasTasksMd = false;
  try {
    const tasksContent = await fs.readFile(tasksPath, 'utf8');
    hasTasksMd = true;
    if (requireAllTasksChecked) {
      verifyTasksMdCompleted(tasksContent, slug);
    }
  } catch (err) {
    if (err instanceof ExecutionError) {
      throw err;
    }
    hasTasksMd = false;
  }

  const isTasklessBaselineBootstrap =
    slug === 'initialize-baseline-spec' && !requireAllTasksChecked;
  if (!hasTasksMd && declaredSet.size > 0 && !isTasklessBaselineBootstrap) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Change "${slug}" modifies capabilities (${[...declaredSet].join(', ')}) without a tasks.md checklist.`,
    );
  }
  if (!hasTasksMd && parsedProposal.globalUpdates.length === 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Zero-code change "${slug}" omits tasks.md without defining ## Global Updates in proposal.md.`,
    );
  }

  // Phase A: Detect genuine concurrent rule contradictions BEFORE mutating any living `spec/` files.
  const contradictions: SpecRuleContradiction[] = [];

  for (const capRef of parsedProposal.affectedCapabilities) {
    const deltaFullPath = path.join(changeDir, ...capRef.canonicalPath.split('/'));
    const deltaContent = await fs.readFile(deltaFullPath, 'utf8');
    const parsedDelta = parseCapabilitySpec(deltaContent);

    const livingFullPath = path.join(specRootPath, ...capRef.canonicalPath.split('/'));
    let livingContent: string | null = null;
    try {
      livingContent = await fs.readFile(livingFullPath, 'utf8');
    } catch {
      livingContent = null;
    }

    const branchPointContent = await readGitBlobIfExists(
      specWorktreePath,
      options.mergeBaseSha,
      toRepoRelPosix(capRef.canonicalPath),
    );

    const livingParsed = livingContent ? parseCapabilitySpec(livingContent) : null;
    const branchPointParsed = branchPointContent ? parseCapabilitySpec(branchPointContent) : null;

    const livingMap = new Map<string, RequirementBlock>();
    for (const req of livingParsed?.standaloneRequirements ?? []) {
      livingMap.set(req.heading, req);
    }

    const branchPointMap = new Map<string, RequirementBlock>();
    for (const req of branchPointParsed?.standaloneRequirements ?? []) {
      branchPointMap.set(req.heading, req);
    }

    // 1. Concurrent new capability collision: Task B declared `(new)` (and living file did not exist at branchPoint),
    //    but concurrent Task A already created the same capability with conflicting requirements!
    if (
      capRef.isNew &&
      branchPointContent === null &&
      livingContent !== null &&
      normalizeProseForComparison(livingContent) !== normalizeProseForComparison(deltaContent)
    ) {
      const incomingReqs = parsedDelta.hasExplicitDeltaSections
        ? parsedDelta.added
        : parsedDelta.standaloneRequirements;
      for (const req of incomingReqs) {
        const existing = livingMap.get(req.heading);
        if (existing && normalizeProseForComparison(existing.body) !== normalizeProseForComparison(req.body)) {
          contradictions.push({
            capabilityPath: capRef.canonicalPath,
            requirementHeading: req.heading,
            reason: `Concurrent change already created "${capRef.canonicalPath}" with a conflicting definition for "### ${req.heading}".`,
            baselineSummary: existing.body.split('\n')[0] ?? '',
            deltaSummary: req.body.split('\n')[0] ?? '',
          });
        }
      }
    }

    // 2. ADDED requirement conflicts with an existing requirement of the same name (non-idempotent).
    for (const addedReq of parsedDelta.added) {
      const existing = livingMap.get(addedReq.heading);
      if (
        existing &&
        normalizeProseForComparison(existing.body) !== normalizeProseForComparison(addedReq.body)
      ) {
        contradictions.push({
          capabilityPath: capRef.canonicalPath,
          requirementHeading: addedReq.heading,
          reason: `Requirement "### ${addedReq.heading}" already exists in "${capRef.canonicalPath}" with conflicting rules.`,
          baselineSummary: existing.body.split('\n')[0] ?? '',
          deltaSummary: addedReq.body.split('\n')[0] ?? '',
        });
      }
    }

    // 3. MODIFIED requirement conflicts: target missing or concurrently modified on baseBranch since mergeBaseSha.
    for (const modReq of parsedDelta.modified) {
      const lookupHeading = modReq.replacesHeading ?? modReq.heading;
      const currentTarget = livingMap.get(lookupHeading);
      const alreadyAppliedTarget = livingMap.get(modReq.heading);

      if (!currentTarget) {
        const isAlreadyIdempotentlySynced =
          alreadyAppliedTarget &&
          normalizeProseForComparison(alreadyAppliedTarget.body) ===
            normalizeProseForComparison(modReq.body);

        if (!isAlreadyIdempotentlySynced) {
          contradictions.push({
            capabilityPath: capRef.canonicalPath,
            requirementHeading: lookupHeading,
            reason: `Cannot apply MODIFIED requirement "### ${modReq.heading}": target "### ${lookupHeading}" does not exist in living "${capRef.canonicalPath}" (missing or removed concurrently).`,
            baselineSummary: '<missing>',
            deltaSummary: modReq.body.split('\n')[0] ?? '',
          });
        }
        continue;
      }

      if (branchPointParsed) {
        const originalAtBranch = branchPointMap.get(lookupHeading);
        if (
          originalAtBranch &&
          normalizeProseForComparison(originalAtBranch.body) !==
            normalizeProseForComparison(currentTarget.body) &&
          normalizeProseForComparison(currentTarget.body) !==
            normalizeProseForComparison(modReq.body)
        ) {
          contradictions.push({
            capabilityPath: capRef.canonicalPath,
            requirementHeading: lookupHeading,
            reason: `Concurrent change modified "### ${lookupHeading}" in "${capRef.canonicalPath}" after this task branched.`,
            baselineSummary: currentTarget.body.split('\n')[0] ?? '',
            deltaSummary: modReq.body.split('\n')[0] ?? '',
          });
        }
      }
    }

    // 4. REMOVED requirement conflicts: concurrently modified on baseBranch since mergeBaseSha.
    for (const remReq of parsedDelta.removed) {
      const currentTarget = livingMap.get(remReq.heading);
      if (currentTarget && branchPointParsed) {
        const originalAtBranch = branchPointMap.get(remReq.heading);
        if (
          originalAtBranch &&
          normalizeProseForComparison(originalAtBranch.body) !==
            normalizeProseForComparison(currentTarget.body)
        ) {
          contradictions.push({
            capabilityPath: capRef.canonicalPath,
            requirementHeading: remReq.heading,
            reason: `Concurrent change modified "### ${remReq.heading}" in "${capRef.canonicalPath}" while this change attempts to REMOVE it.`,
            baselineSummary: currentTarget.body.split('\n')[0] ?? '',
            deltaSummary: 'REMOVED',
          });
        }
      }
    }
  }

  if (contradictions.length > 0) {
    return {
      syncedCapabilities: [],
      removedCapabilities: [],
      updatedOverview: false,
      updatedConstitution: false,
      archiveRelativePath: '',
      contradictions,
    };
  }

  // Phase B: Apply idempotent 1:1 capability updates to `specs/<domain>/<capability>.md`.
  const syncedCapabilities: string[] = [];
  const removedCapabilities: string[] = [];

  for (const capRef of parsedProposal.affectedCapabilities) {
    const deltaFullPath = path.join(changeDir, ...capRef.canonicalPath.split('/'));
    const deltaContent = await fs.readFile(deltaFullPath, 'utf8');
    const parsedDelta = parseCapabilitySpec(deltaContent);

    const livingFullPath = assertWithinBoundary(
      path.join(specRootPath, ...capRef.canonicalPath.split('/')),
      path.join(specRootPath, 'specs'),
      'livingCapabilityPath',
    );

    let livingContent: string | null = null;
    try {
      livingContent = await fs.readFile(livingFullPath, 'utf8');
    } catch {
      livingContent = null;
    }

    if (capRef.retired && livingContent === null) {
      continue;
    }

    if (livingContent === null) {
      // Brand-new capability file: emit clean present-tense specification without delta labels.
      const requirements = parsedDelta.hasExplicitDeltaSections
        ? [...parsedDelta.added, ...parsedDelta.modified]
        : parsedDelta.standaloneRequirements;
      const rendered = renderLivingCapabilityMarkdown({
        title: parsedDelta.title,
        purposeAndScope: parsedDelta.purposeAndScope,
        conceptsAndState: parsedDelta.conceptsAndState,
        requirements,
        uxAndTaste: parsedDelta.uxAndTaste,
      });
      await fs.mkdir(path.dirname(livingFullPath), { recursive: true });
      await fs.writeFile(livingFullPath, rendered, 'utf8');
      syncedCapabilities.push(capRef.canonicalPath);
      continue;
    }

    const parsedLiving = parseCapabilitySpec(livingContent);
    let nextReqs = [...parsedLiving.standaloneRequirements];

    if (parsedDelta.hasExplicitDeltaSections) {
      // 1. REMOVED
      const removedNames = new Set(parsedDelta.removed.map((r) => r.heading));
      nextReqs = nextReqs.filter((r) => !removedNames.has(r.heading));

      // 2. MODIFIED (with Replaces: rename support)
      for (const mod of parsedDelta.modified) {
        const targetName = mod.replacesHeading ?? mod.heading;
        const idx = nextReqs.findIndex(
          (r) => r.heading === targetName || r.heading === mod.heading,
        );
        const cleanBlock: RequirementBlock = { heading: mod.heading, body: mod.body };
        if (idx >= 0) {
          nextReqs[idx] = cleanBlock;
        } else {
          nextReqs.push(cleanBlock);
        }
      }

      // 3. ADDED (idempotent)
      for (const added of parsedDelta.added) {
        const existingIdx = nextReqs.findIndex((r) => r.heading === added.heading);
        const cleanBlock: RequirementBlock = { heading: added.heading, body: added.body };
        if (existingIdx >= 0) {
          nextReqs[existingIdx] = cleanBlock;
        } else {
          nextReqs.push(cleanBlock);
        }
      }
    } else {
      // Standalone full capability spec merging idempotently into existing living file.
      for (const incoming of parsedDelta.standaloneRequirements) {
        const existingIdx = nextReqs.findIndex((r) => r.heading === incoming.heading);
        if (existingIdx >= 0) {
          nextReqs[existingIdx] = incoming;
        } else {
          nextReqs.push(incoming);
        }
      }
    }

    if (capRef.retired && nextReqs.length === 0) {
      const repoRelPath = toRepoRelPosix(capRef.canonicalPath);
      const rmRes = await runGit(specWorktreePath, ['rm', '-f', '--', repoRelPath], {
        allowFailure: true,
      });
      if (rmRes.exitCode !== 0) {
        await fs.unlink(livingFullPath);
      }
      removedCapabilities.push(capRef.canonicalPath);
      continue;
    }

    const rendered = renderLivingCapabilityMarkdown({
      title:
        parsedDelta.title !== 'Capability Specification'
          ? parsedDelta.title
          : parsedLiving.title,
      purposeAndScope: parsedDelta.purposeAndScope ?? parsedLiving.purposeAndScope,
      conceptsAndState: parsedDelta.conceptsAndState ?? parsedLiving.conceptsAndState,
      requirements: nextReqs,
      uxAndTaste: parsedDelta.uxAndTaste ?? parsedLiving.uxAndTaste,
    });

    await fs.writeFile(livingFullPath, rendered, 'utf8');
    syncedCapabilities.push(capRef.canonicalPath);
  }

  // Phase C: Apply `## Global Updates` into `OVERVIEW.md` and `CONSTITUTION.md` + sync `Capability Map`.
  const overviewPath = path.join(specRootPath, 'OVERVIEW.md');
  const constitutionPath = path.join(specRootPath, 'CONSTITUTION.md');

  let overviewContent = '';
  try {
    overviewContent = await fs.readFile(overviewPath, 'utf8');
  } catch {
    overviewContent = '# System Overview\n\n## 1. Mission & Positioning\n\n(Pending foundational setup)\n\n## 2. Glossary\n\n(Pending foundational setup)\n\n## 3. Capability Map\n\n(No accepted capabilities yet)\n';
  }

  let constitutionContent = '';
  try {
    constitutionContent = await fs.readFile(constitutionPath, 'utf8');
  } catch {
    constitutionContent = '# Project Constitution\n\n## 1. Tech Stack & Dependency Allowlist\n\n(Pending foundational setup)\n\n## 2. Architectural & Security Boundaries\n\n(Pending foundational setup)\n\n## 3. Conventions & Taste\n\n(Pending foundational setup)\n';
  }

  let updatedOverview = false;
  let updatedConstitution = false;

  for (const update of parsedProposal.globalUpdates) {
    if (update.targetFile === 'OVERVIEW.md') {
      const res = mergeGlobalSectionIntoDocument(
        overviewContent,
        update.sectionHeading,
        update.body,
        true,
      );
      overviewContent = res.updatedMarkdown;
      if (res.changed) {
        updatedOverview = true;
      }
    } else if (update.targetFile === 'CONSTITUTION.md') {
      const res = mergeGlobalSectionIntoDocument(
        constitutionContent,
        update.sectionHeading,
        update.body,
        false,
      );
      constitutionContent = res.updatedMarkdown;
      if (res.changed) {
        updatedConstitution = true;
      }
    }
  }

  const mapRes = await updateOverviewCapabilityMap(specRootPath, overviewContent);
  overviewContent = mapRes.updatedMarkdown;
  if (mapRes.changed) {
    updatedOverview = true;
  }

  if (updatedOverview) {
    await fs.writeFile(overviewPath, overviewContent, 'utf8');
  }
  if (updatedConstitution) {
    await fs.writeFile(constitutionPath, constitutionContent, 'utf8');
  }

  // Phase D: Non-destructive archive move via `git mv` with `-2` / `-3` collision handling.
  const archiveDir = path.join(specRootPath, 'changes', 'archive');
  await fs.mkdir(archiveDir, { recursive: true });
  const archiveFolderName = await computeNonCollidingArchiveName(archiveDir, slug, now);
  const archiveRelativePath = toRepoRelPosix(`changes/archive/${archiveFolderName}`);
  const changeRelativePath = toRepoRelPosix(`changes/${slug}`);

  // Stage any untracked files inside `changes/<slug>` first so `git mv` moves the entire folder cleanly.
  await runGit(specWorktreePath, ['add', '--', changeRelativePath]);
  await runGit(specWorktreePath, ['mv', changeRelativePath, archiveRelativePath]);

  const specStageTarget = relPrefix || '.';
  await runGit(specWorktreePath, ['add', '-A', '--', specStageTarget]);

  const statusAfterSync = await runGit(specWorktreePath, ['status', '--porcelain']);
  let commitSha: string | undefined;
  if (statusAfterSync.stdout.trim().length > 0) {
    const commitMsg =
      options.commitMessage ?? `Sync spec change ${slug} and archive to ${archiveFolderName}`;
    await runGit(specWorktreePath, ['commit', '-m', commitMsg]);
    commitSha = (await getRefSha(specWorktreePath, 'HEAD')) ?? undefined;
  } else {
    commitSha = (await getRefSha(specWorktreePath, 'HEAD')) ?? undefined;
  }

  return {
    syncedCapabilities,
    removedCapabilities,
    updatedOverview,
    updatedConstitution,
    archiveRelativePath,
    commitSha,
    contradictions: [],
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractOverviewCapabilityMapSection(overviewMarkdown: string): string | null {
  const lines = overviewMarkdown.replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^##\s+/.test(line)) {
      if (startIdx === -1 && /^##\s+(?:3\.\s*)?capability map\s*$/i.test(line.trim())) {
        startIdx = i;
      } else if (startIdx !== -1) {
        endIdx = i;
        break;
      }
    }
  }

  if (startIdx === -1) {
    return null;
  }
  return lines.slice(startIdx + 1, endIdx).join('\n');
}

/**
 * Locates the newest archived change directory under `changes/archive/` matching
 * `<slug>`, `<slug>-<N>`, `<YYYY-MM-DD>-<slug>`, or `<YYYY-MM-DD>-<slug>-<N>`.
 */
export async function findLatestArchivedChangeFolder(
  specWorktreePath: string,
  rawSlug: string,
): Promise<{
  folderName: string;
  archiveFullPath: string;
  archiveRelativePath: string;
} | null> {
  const slug = validateSafeIdentifier(rawSlug, 'slug');
  const { specRootPath, relPrefix } = await resolveSpecTreeRoot(path.resolve(specWorktreePath));
  const archiveDir = path.join(specRootPath, 'changes', 'archive');

  let entries;
  try {
    entries = await fs.readdir(archiveDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const pattern = new RegExp(`^(?:(\\d{4}-\\d{2}-\\d{2})-)?${escapeRegExp(slug)}(?:-(\\d+))?$`);
  const matches: Array<{ folderName: string; dateKey: string; suffixNum: number }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const m = pattern.exec(entry.name);
    if (!m) {
      continue;
    }
    const dateKey = m[1] ?? '';
    const suffixNum = m[2] ? Number.parseInt(m[2], 10) : 1;
    matches.push({ folderName: entry.name, dateKey, suffixNum });
  }

  if (matches.length === 0) {
    return null;
  }

  matches.sort((a, b) => {
    const dateCmp = b.dateKey.localeCompare(a.dateKey);
    if (dateCmp !== 0) {
      return dateCmp;
    }
    if (b.suffixNum !== a.suffixNum) {
      return b.suffixNum - a.suffixNum;
    }
    return b.folderName.localeCompare(a.folderName);
  });

  const newest = matches[0]!;
  const archiveFullPath = assertWithinBoundary(
    path.join(archiveDir, newest.folderName),
    archiveDir,
    'archiveDir',
  );
  const archiveRelativePath = relPrefix
    ? `${relPrefix}/changes/archive/${newest.folderName}`
    : `changes/archive/${newest.folderName}`;

  return {
    folderName: newest.folderName,
    archiveFullPath,
    archiveRelativePath,
  };
}

/**
 * Deterministic post-sync completeness & integrity verifier run after `Orchestrator` executes
 * `workflow/spec-sync/SKILL.md` (or after `runSpecSyncInWorktree`):
 * - `changes/<slug>` no longer exists unarchived in `Spec worktree`;
 * - A matching archived folder exists under `changes/archive/` with valid `proposal.md`;
 * - `tasks.md` has 0 unchecked `- [ ]` and `>= 1` checked `- [x]` (or honors zero-code `## Global Updates` / `initialize-baseline-spec` rule);
 * - Every non-retired capability in `Affected Capabilities` exists under living `specs/**` and is referenced in `OVERVIEW.md` `## 3. Capability Map`;
 * - Every `(retired)` capability no longer exists under living `specs/**`;
 * - Living `OVERVIEW.md` and `CONSTITUTION.md` exist and are non-empty;
 * - `git status --porcelain` in `specWorktreePath` is clean (all synced changes committed).
 */
export async function verifyPostSpecSyncIntegrity(
  options: PostSpecSyncIntegrityOptions,
): Promise<PostSpecSyncIntegrityResult> {
  const specWorktreePath = path.resolve(options.specWorktreePath);
  const slug = validateSafeIdentifier(options.slug, 'slug');
  const requireAllTasksChecked = options.requireAllTasksChecked ?? true;

  const { specRootPath } = await resolveSpecTreeRoot(specWorktreePath);

  // 1. Verify `changes/<slug>` no longer exists unarchived in `Spec worktree`.
  const activeChangeDir = assertWithinBoundary(
    path.join(specRootPath, 'changes', slug),
    path.join(specRootPath, 'changes'),
    'changeDir',
  );
  let activeChangeStillExists = false;
  try {
    await fs.access(activeChangeDir);
    activeChangeStillExists = true;
  } catch {
    activeChangeStillExists = false;
  }
  if (activeChangeStillExists) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": unarchived directory "${activeChangeDir}" still exists in Spec worktree.`,
    );
  }

  // 2. Locate newest matching archived folder under `changes/archive/`.
  const archived = await findLatestArchivedChangeFolder(specWorktreePath, slug);
  if (!archived) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": no archived folder matching "${slug}" found under changes/archive/.`,
    );
  }

  // 3. Read archived `proposal.md` (and `tasks.md` if present).
  const archivedProposalPath = path.join(archived.archiveFullPath, 'proposal.md');
  let proposalContent: string;
  try {
    proposalContent = await fs.readFile(archivedProposalPath, 'utf8');
  } catch {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": archived proposal.md missing at "${archivedProposalPath}".`,
    );
  }
  const parsedProposal = parseProposalForSync(proposalContent);

  const archivedTasksPath = path.join(archived.archiveFullPath, 'tasks.md');
  let hasTasksMd = false;
  try {
    const tasksContent = await fs.readFile(archivedTasksPath, 'utf8');
    hasTasksMd = true;
    if (requireAllTasksChecked) {
      verifyTasksMdCompleted(tasksContent, slug);
    }
  } catch (err) {
    if (err instanceof ExecutionError) {
      throw err;
    }
    hasTasksMd = false;
  }

  const isTasklessBaselineBootstrap =
    slug === 'initialize-baseline-spec' && !requireAllTasksChecked;
  if (!hasTasksMd && parsedProposal.affectedCapabilities.length > 0 && !isTasklessBaselineBootstrap) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": archived change modifies capabilities without a tasks.md checklist.`,
    );
  }
  if (!hasTasksMd && parsedProposal.globalUpdates.length === 0 && !isTasklessBaselineBootstrap) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": archived zero-code change omits tasks.md without defining ## Global Updates in proposal.md.`,
    );
  }

  // 4. Verify living `OVERVIEW.md` and `CONSTITUTION.md` exist and are non-empty.
  const overviewPath = path.join(specRootPath, 'OVERVIEW.md');
  const constitutionPath = path.join(specRootPath, 'CONSTITUTION.md');

  let overviewContent: string;
  try {
    overviewContent = await fs.readFile(overviewPath, 'utf8');
  } catch {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": living OVERVIEW.md is missing.`,
    );
  }
  if (overviewContent.trim().length === 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": living OVERVIEW.md is empty.`,
    );
  }

  let constitutionContent: string;
  try {
    constitutionContent = await fs.readFile(constitutionPath, 'utf8');
  } catch {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": living CONSTITUTION.md is missing.`,
    );
  }
  if (constitutionContent.trim().length === 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": living CONSTITUTION.md is empty.`,
    );
  }

  // 5. Verify every non-retired capability exists under living `specs/**` and is referenced in
  //    living `OVERVIEW.md` `## 3. Capability Map`, and every `(retired)` capability is absent.
  const capabilityMapSection = extractOverviewCapabilityMapSection(overviewContent);
  const syncedCapabilities: string[] = [];
  const removedCapabilities: string[] = [];

  for (const capRef of parsedProposal.affectedCapabilities) {
    const livingFullPath = assertWithinBoundary(
      path.join(specRootPath, ...capRef.canonicalPath.split('/')),
      path.join(specRootPath, 'specs'),
      'livingCapabilityPath',
    );

    if (capRef.retired) {
      let stillExists = false;
      try {
        await fs.access(livingFullPath);
        stillExists = true;
      } catch {
        stillExists = false;
      }
      if (stillExists) {
        throw new ExecutionError(
          'SPEC_SYNC_INVALID',
          `Post-sync verification failed for "${slug}": retired capability "${capRef.canonicalPath}" still exists under living specs/.`,
        );
      }
      removedCapabilities.push(capRef.canonicalPath);
    } else {
      let capContent: string;
      try {
        capContent = await fs.readFile(livingFullPath, 'utf8');
      } catch {
        throw new ExecutionError(
          'SPEC_SYNC_INVALID',
          `Post-sync verification failed for "${slug}": living capability "${capRef.canonicalPath}" does not exist.`,
        );
      }
      if (capContent.trim().length === 0) {
        throw new ExecutionError(
          'SPEC_SYNC_INVALID',
          `Post-sync verification failed for "${slug}": living capability "${capRef.canonicalPath}" is empty.`,
        );
      }
      if (capabilityMapSection === null || !capabilityMapSection.includes(capRef.canonicalPath)) {
        throw new ExecutionError(
          'SPEC_SYNC_INVALID',
          `Post-sync verification failed for "${slug}": living OVERVIEW.md Capability Map does not reference "${capRef.canonicalPath}".`,
        );
      }
      syncedCapabilities.push(capRef.canonicalPath);
    }
  }

  // 6. Verify `git status --porcelain` in `specWorktreePath` is clean (all synced changes committed).
  const statusRes = await runGit(specWorktreePath, ['status', '--porcelain']);
  if (statusRes.stdout.trim().length > 0) {
    throw new ExecutionError(
      'SPEC_SYNC_INVALID',
      `Post-sync verification failed for "${slug}": Spec worktree has uncommitted changes:\n${statusRes.stdout.trim()}`,
    );
  }

  return {
    archiveRelativePath: archived.archiveRelativePath,
    syncedCapabilities,
    removedCapabilities,
  };
}

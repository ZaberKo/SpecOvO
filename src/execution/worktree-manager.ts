import fs from 'node:fs/promises';
import path from 'node:path';
import {
  RESERVED_WORKFLOW_SLUGS,
  assertTargetRepoIsolated,
  createSpecovoPaths,
  resolveSpecovoHome,
  type SpecovoPaths,
  SpecovoStore,
} from '../storage/index.js';
import {
  branchExists,
  getRefSha,
  getSymbolicHeadBranch,
  hasAnyCommits,
  isGitRepository,
  runGit,
} from './git.js';
import { assertWithinBoundary, validateSafeIdentifier } from './security.js';
import {
  type CapabilityOverlapNotice,
  type ExecutionProjectConfig,
  ExecutionSecurityError,
  WorktreeError,
  type WorktreeProvisionResult,
  type WorktreeRepairResult,
} from './types.js';

function validateWorkflowSlug(slug: string, label = 'slug'): string {
  const safe = validateSafeIdentifier(slug, label);
  if (RESERVED_WORKFLOW_SLUGS.has(safe)) {
    throw new ExecutionSecurityError(
      'INVALID_IDENTIFIER',
      `Workflow ${label} "${safe}" is reserved under projects/<project>/artifacts/ ("tmp" and "attachments" cannot be used as workflow slugs).`,
    );
  }
  return safe;
}

export interface ResolvedCodeBaseRef {
  readonly baseRef: string;
  readonly startPoint: string;
  readonly baseCommitSha: string;
  readonly targetBranch?: string;
}

/**
 * Resolves an optional Git base ref (local branch, remote-tracking branch, tag, or commit SHA)
 * in `targetRepoPath`. When `requestedBaseRef` is omitted, defaults to the repository's current `HEAD`.
 */
export async function resolveCodeBaseRef(
  targetRepoPath: string,
  requestedBaseRef?: string,
  options?: { readonly initializeEmptyRepo?: boolean },
): Promise<ResolvedCodeBaseRef> {
  const resolvedRepo = path.resolve(targetRepoPath);
  if (!(await isGitRepository(resolvedRepo))) {
    throw new WorktreeError(
      'WORKTREE_ERROR',
      `Target repository "${resolvedRepo}" is not an initialized Git repository.`,
    );
  }

  const trimmed = requestedBaseRef?.trim();
  const repoHasCommits = await hasAnyCommits(resolvedRepo);
  const currentBranch = await getSymbolicHeadBranch(resolvedRepo);

  // Handle brand-new empty Git repositories (unborn HEAD with zero commits).
  if (!repoHasCommits) {
    const unbornBranch = currentBranch ?? 'main';
    if (trimmed && trimmed !== unbornBranch) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Git ref "${trimmed}" was not found in the empty project repository (unborn branch is "${unbornBranch}").`,
      );
    }
    if (options?.initializeEmptyRepo) {
      await runGit(resolvedRepo, [
        'commit',
        '--allow-empty',
        '-m',
        `Initialize empty ${unbornBranch} branch`,
      ]);
      const initSha = await getRefSha(resolvedRepo, 'HEAD');
      if (!initSha) {
        throw new WorktreeError(
          'WORKTREE_ERROR',
          `Failed to initialize empty repository on branch "${unbornBranch}".`,
        );
      }
      return {
        baseRef: unbornBranch,
        startPoint: `refs/heads/${unbornBranch}`,
        baseCommitSha: initSha,
        targetBranch: unbornBranch,
      };
    }
    return {
      baseRef: unbornBranch,
      startPoint: `refs/heads/${unbornBranch}`,
      baseCommitSha: '',
      targetBranch: unbornBranch,
    };
  }

  if (trimmed !== undefined && trimmed.length > 0) {
    if (
      trimmed.startsWith('-') ||
      /\s/.test(trimmed) ||
      trimmed.includes('\0') ||
      trimmed.includes('..') ||
      trimmed.includes('~{')
    ) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Invalid Git base ref "${trimmed}".`,
      );
    }

    // 1. Local branch (`refs/heads/<ref>`) -> mergeable branch target.
    const localBranchSha = await getRefSha(resolvedRepo, `refs/heads/${trimmed}`);
    if (localBranchSha) {
      return {
        baseRef: trimmed,
        startPoint: `refs/heads/${trimmed}`,
        baseCommitSha: localBranchSha,
        targetBranch: trimmed,
      };
    }

    // 2. Arbitrary commit-ish (tag, commit SHA, `origin/<branch>`, `HEAD~1`, etc.) -> detached base.
    const directSha = await getRefSha(resolvedRepo, trimmed);
    if (directSha) {
      return {
        baseRef: trimmed,
        startPoint: directSha,
        baseCommitSha: directSha,
      };
    }

    // 3. Remote-tracking fallback (`refs/remotes/origin/<ref>`).
    const remoteSha = await getRefSha(resolvedRepo, `refs/remotes/origin/${trimmed}`);
    if (remoteSha) {
      return {
        baseRef: trimmed,
        startPoint: remoteSha,
        baseCommitSha: remoteSha,
      };
    }

    throw new WorktreeError(
      'WORKTREE_ERROR',
      `Git ref "${trimmed}" was not found in the project repository.`,
    );
  }

  // Omitted `--base`: resolve from current repository `HEAD`.
  const headSha = await getRefSha(resolvedRepo, 'HEAD');
  if (!headSha) {
    throw new WorktreeError(
      'WORKTREE_ERROR',
      'Unable to resolve current HEAD commit in the project repository.',
    );
  }
  if (currentBranch) {
    return {
      baseRef: currentBranch,
      startPoint: `refs/heads/${currentBranch}`,
      baseCommitSha: headSha,
      targetBranch: currentBranch,
    };
  }
  return {
    baseRef: headSha,
    startPoint: headSha,
    baseCommitSha: headSha,
  };
}

export const INITIAL_OVERVIEW_SKELETON = `# System Overview

> Status: Initial skeleton (populated via \`spec-sync\` once foundational setup is accepted).

## 1. Mission & Positioning

<!-- One or two sentences defining what core problem this system solves, who it serves, and what it deliberately excludes. -->
(Pending foundational setup)

## 2. Glossary

<!-- Core domain terms and definitions (optionally noting ambiguous synonyms to avoid). -->
(Pending foundational setup)

## 3. Capability Map

<!-- Indexes ONLY implemented and accepted capabilities living under spec/specs/<domain>/<capability>.md; maintained by spec-sync. -->
(No accepted capabilities yet)
`;

export const INITIAL_CONSTITUTION_SKELETON = `# Project Constitution

> **Authority**: Only explicit user approval may modify this document (synced via \`spec-sync\`). Agents must treat every rule below as an invariant.

## 1. Tech Stack & Dependency Allowlist

<!-- Approved runtime, language, package manager, and third-party libraries. Introducing any dependency outside this list requires explicit user approval in proposal.md before implementation. -->
(Pending foundational setup)

## 2. Architectural & Security Boundaries

<!-- Module boundaries, core invariants, data and permission rules. -->
(Pending foundational setup)

## 3. Conventions & Taste

<!-- Project-wide code conventions, error-handling rules, and product/UX taste standards. -->
(Pending foundational setup)
`;

/**
 * Resolves the canonical `spec/` directory inside a target repository or flattened workflow
 * worktree (`<worktree>/spec/{OVERVIEW.md, CONSTITUTION.md, specs/, changes/}`), falling back
 * to the passed directory itself if root-level spec markers already exist there.
 */
export async function resolveSpecTreeRoot(
  repoOrWorktreePath: string,
): Promise<{ specRootPath: string; relPrefix: string }> {
  const resolvedRoot = path.resolve(repoOrWorktreePath);
  const nestedSpecDir = path.join(resolvedRoot, 'spec');

  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(nestedSpecDir, marker));
      return { specRootPath: nestedSpecDir, relPrefix: 'spec' };
    } catch {
      // Check next nested marker.
    }
  }

  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(resolvedRoot, marker));
      return { specRootPath: resolvedRoot, relPrefix: '' };
    } catch {
      // Check next root-level marker.
    }
  }

  return { specRootPath: nestedSpecDir, relPrefix: 'spec' };
}

/**
 * Normalizes a capability path such as `` "`auth/login.md` (new)" ``, `"auth/login.md"`,
 * or `"spec/specs/auth/login.md"` into canonical `"specs/<domain>/<capability>.md"`.
 */
export function normalizeCapabilityPath(rawEntry: string): string | null {
  let cleaned = rawEntry.trim();
  if (!cleaned) {
    return null;
  }
  cleaned = cleaned.replace(/^[-*+]\s+/, '').trim();
  const backtickMatch = /^`([^`]+)`/.exec(cleaned);
  if (backtickMatch?.[1]) {
    cleaned = backtickMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/\s*\((?:new|modified|retired|added|removed)\)\s*$/i, '').trim();
  }

  if (!cleaned || /^none$/i.test(cleaned) || cleaned.startsWith('(')) {
    return null;
  }

  cleaned = cleaned.replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.startsWith('spec/specs/')) {
    cleaned = cleaned.slice('spec/'.length);
  } else if (!cleaned.startsWith('specs/')) {
    cleaned = `specs/${cleaned}`;
  }

  if (!cleaned.endsWith('.md')) {
    return null;
  }
  return cleaned;
}

/**
 * Extracts `Affected Capabilities` paths from a `proposal.md` markdown document.
 */
export function parseAffectedCapabilitiesFromProposal(proposalMarkdown: string): string[] {
  const lines = proposalMarkdown.split(/\r?\n/);
  let inSection = false;
  const capabilities = new Set<string>();

  for (const line of lines) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      inSection = headingMatch[1]?.trim().toLowerCase() === 'affected capabilities';
      continue;
    }
    if (!inSection) {
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('<!--')) {
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed) || trimmed.endsWith('.md') || trimmed.includes('.md')) {
      const normalized = normalizeCapabilityPath(trimmed);
      if (normalized) {
        capabilities.add(normalized);
      }
    }
  }

  return [...capabilities].sort();
}

async function listMarkdownFilesRecursive(dirPath: string, relativeBase = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    const rel = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = await listMarkdownFilesRecursive(full, rel);
      results.push(...nested);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(rel);
    }
  }
  return results;
}

async function collectChangeCapabilitiesFromWorktree(
  worktreePath: string,
  preferredSlug?: string,
): Promise<Set<string>> {
  const { specRootPath } = await resolveSpecTreeRoot(worktreePath);
  const changesDir = path.join(specRootPath, 'changes');
  const collected = new Set<string>();

  let changeNames: string[] = [];
  if (preferredSlug) {
    changeNames = [preferredSlug];
  } else {
    try {
      const entries = await fs.readdir(changesDir, { withFileTypes: true });
      changeNames = entries
        .filter((e) => e.isDirectory() && e.name !== 'archive')
        .map((e) => e.name);
    } catch {
      changeNames = [];
    }
  }

  if (preferredSlug) {
    try {
      await fs.access(path.join(changesDir, preferredSlug));
    } catch {
      try {
        const entries = await fs.readdir(changesDir, { withFileTypes: true });
        changeNames = entries
          .filter((e) => e.isDirectory() && e.name !== 'archive')
          .map((e) => e.name);
      } catch {
        changeNames = [];
      }
    }
  }

  for (const changeName of changeNames) {
    const changeDir = path.join(changesDir, changeName);
    const proposalPath = path.join(changeDir, 'proposal.md');
    try {
      const content = await fs.readFile(proposalPath, 'utf8');
      for (const cap of parseAffectedCapabilitiesFromProposal(content)) {
        collected.add(cap);
      }
    } catch {
      // proposal.md may not exist yet during early intake.
    }

    const deltaSpecsDir = path.join(changeDir, 'specs');
    const relMdFiles = await listMarkdownFilesRecursive(deltaSpecsDir);
    for (const relMd of relMdFiles) {
      const normalized = normalizeCapabilityPath(`specs/${relMd}`);
      if (normalized) {
        collected.add(normalized);
      }
    }
  }

  return collected;
}

export interface SingleWorktreeManagerOptions {
  specovoHome?: string;
  store?: SpecovoStore;
}

/**
 * Manages single-repository flattened Git worktrees directly at
 * `projects/<project>/worktrees/<slug>/` on branch `specovo/<slug>` (carrying both
 * `<worktree>/spec/` and project code together), sibling `projects/<project>/artifacts/<slug>/`,
 * sibling `Affected Capabilities` overlap detection, and startup `git worktree repair`.
 */
export class SingleWorktreeManager {
  public readonly specovoHome: string;
  public readonly paths: SpecovoPaths;
  public readonly store: SpecovoStore;

  public constructor(options?: SingleWorktreeManagerOptions) {
    this.specovoHome = options?.store
      ? options.store.homeDir
      : resolveSpecovoHome(options?.specovoHome);
    this.paths = options?.store ? options.store.paths : createSpecovoPaths(this.specovoHome);
    this.store = options?.store ?? new SpecovoStore({ homeDir: this.specovoHome });
  }

  public getProjectDir(projectId: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    return this.paths.projectDir(projectId);
  }

  public getProjectWorktreesDir(projectId: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    return this.paths.worktreesDir(projectId);
  }

  public getWorktreePath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateWorkflowSlug(slug, 'slug');
    return this.paths.worktreeDir(projectId, slug);
  }

  public getProjectScratchTmpPath(projectId: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    return this.paths.projectScratchTmpDir(projectId);
  }

  public getArtifactsPath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateWorkflowSlug(slug, 'slug');
    return this.paths.workflowArtifactsDir(projectId, slug);
  }

  public getBranchName(slug: string): string {
    validateWorkflowSlug(slug, 'slug');
    return `specovo/${slug}`;
  }

  public getTaskArtifactsPath(projectId: string, slug: string): string {
    return this.getArtifactsPath(projectId, slug);
  }

  public getTaskRuntimePath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateWorkflowSlug(slug, 'slug');
    return this.paths.taskRuntimeDir(projectId, slug);
  }

  /**
   * Returns true if `repoPath` has zero commits or zero tracked source files.
   */
  public async isTargetRepoEmpty(repoPath: string): Promise<boolean> {
    const resolved = path.resolve(repoPath);
    if (!(await isGitRepository(resolved))) {
      return true;
    }
    if (!(await hasAnyCommits(resolved))) {
      return true;
    }
    const tracked = await runGit(resolved, ['ls-files']);
    return tracked.stdout.trim().length === 0;
  }

  /**
   * Scans active sibling worktrees under `projects/<project>/worktrees/*` for overlapping
   * `Affected Capabilities` in `<worktree>/spec/changes/*` without blocking parallel work.
   */
  public async scanSiblingCapabilityOverlaps(
    project: ExecutionProjectConfig,
    slug: string,
    plannedCapabilities?: readonly string[],
  ): Promise<CapabilityOverlapNotice[]> {
    validateSafeIdentifier(project.name, 'project.name');
    validateWorkflowSlug(slug, 'slug');

    const targetCapabilities = new Set<string>();
    if (plannedCapabilities) {
      for (const raw of plannedCapabilities) {
        const normalized = normalizeCapabilityPath(raw);
        if (normalized) {
          targetCapabilities.add(normalized);
        }
      }
    }

    const ownWorktreePath = this.getWorktreePath(project.name, slug);
    try {
      await fs.access(ownWorktreePath);
      const diskCaps = await collectChangeCapabilitiesFromWorktree(ownWorktreePath, slug);
      for (const cap of diskCaps) {
        targetCapabilities.add(cap);
      }
    } catch {
      // Worktree may not have change files on disk yet during early intake.
    }

    if (targetCapabilities.size === 0) {
      return [];
    }

    const worktreesDir = this.getProjectWorktreesDir(project.name);
    let siblingEntries;
    try {
      siblingEntries = await fs.readdir(worktreesDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const notices: CapabilityOverlapNotice[] = [];
    for (const entry of siblingEntries) {
      if (!entry.isDirectory() || entry.name === slug || entry.name.startsWith('.')) {
        continue;
      }
      const siblingSlug = entry.name;
      const siblingWorktreePath = path.join(worktreesDir, siblingSlug);

      const siblingCaps = await collectChangeCapabilitiesFromWorktree(
        siblingWorktreePath,
        siblingSlug,
      );
      const overlapping = [...targetCapabilities]
        .filter((cap) => siblingCaps.has(cap))
        .sort();

      if (overlapping.length > 0) {
        notices.push({
          siblingSlug,
          overlappingCapabilities: overlapping,
          siblingWorktreePath,
        });
      }
    }

    return notices.sort((a, b) => a.siblingSlug.localeCompare(b.siblingSlug));
  }

  /**
   * Enforces the deterministic 4-layer `<workflow-slug>` uniqueness check across:
   * 1. Persisted `state/<slug>.jsonc` (active or historical) & `worktrees/<slug>/` directory,
   * 2. Local `refs/heads/specovo/<slug>` & remote-tracking `refs/remotes/origin/specovo/<slug>` branches,
   * 3. Target base commit tree `spec/changes/<slug>` & `spec/changes/archive/*-<slug>`.
   */
  public async assertWorkflowSlugAvailable(options: {
    project: ExecutionProjectConfig;
    slug: string;
    baseRef?: string;
  }): Promise<void> {
    const { project, slug, baseRef } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateWorkflowSlug(slug, 'slug');
    assertTargetRepoIsolated(this.specovoHome, project.repoPath);

    if (this.store.listWorkflowSlugs(project.name).includes(slug)) {
      const existing = this.store.getWorkflowState(project.name, slug);
      const stageSuffix = existing?.stage ? ` (stage: ${existing.stage})` : '';
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Workflow slug "${slug}" already exists in project "${project.name}"${stageSuffix}. Choose a different semantic slug.`,
      );
    }

    const worktreePath = this.getWorktreePath(project.name, slug);
    try {
      await fs.access(worktreePath);
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Workflow slug "${slug}" already has an existing worktree directory in project "${project.name}". Choose a different semantic slug.`,
      );
    } catch (err) {
      if (err instanceof WorktreeError) {
        throw err;
      }
      // Directory does not exist — good.
    }

    const targetRepoPath = path.resolve(project.repoPath);
    if (!(await isGitRepository(targetRepoPath))) {
      return;
    }

    const branch = this.getBranchName(slug);
    if (await branchExists(targetRepoPath, branch)) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Git branch "${branch}" already exists in project "${project.name}". Choose a different semantic slug.`,
      );
    }
    const remoteBranchSha = await getRefSha(targetRepoPath, `refs/remotes/origin/${branch}`);
    if (remoteBranchSha) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Remote Git branch "origin/${branch}" already exists in project "${project.name}". Choose a different semantic slug.`,
      );
    }

    if (await hasAnyCommits(targetRepoPath)) {
      const resolvedBase = await resolveCodeBaseRef(targetRepoPath, baseRef, {
        initializeEmptyRepo: false,
      });
      if (resolvedBase.baseCommitSha) {
        const changesTree = await runGit(
          targetRepoPath,
          ['ls-tree', '--name-only', `${resolvedBase.baseCommitSha}:spec/changes`],
          { allowFailure: true },
        );
        if (changesTree.exitCode === 0 && changesTree.stdout) {
          const changeNames = changesTree.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          if (changeNames.includes(slug)) {
            throw new WorktreeError(
              'WORKTREE_ERROR',
              `Change directory "spec/changes/${slug}" already exists on base ref "${resolvedBase.baseRef}" in project "${project.name}". Choose a different semantic slug.`,
            );
          }
        }

        const archiveTree = await runGit(
          targetRepoPath,
          ['ls-tree', '--name-only', `${resolvedBase.baseCommitSha}:spec/changes/archive`],
          { allowFailure: true },
        );
        if (archiveTree.exitCode === 0 && archiveTree.stdout) {
          const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const datedArchivePattern = new RegExp(
            `^\\d{4}-\\d{2}-\\d{2}-${escapedSlug}(?:-\\d+)?$`,
          );
          const matchedArchive = archiveTree.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((name) => name === slug || datedArchivePattern.test(name));
          if (matchedArchive) {
            throw new WorktreeError(
              'WORKTREE_ERROR',
              `Workflow slug "${slug}" already exists in archived specs ("spec/changes/archive/${matchedArchive}") on base ref "${resolvedBase.baseRef}". Choose a different semantic slug.`,
            );
          }
        }
      }
    }
  }

  /**
   * Provisions one flattened Git worktree directly at `projects/<project>/worktrees/<slug>/`
   * on branch `specovo/<slug>` starting from `baseRef` (branch, tag, or commit SHA; defaulting
   * to `HEAD` and auto-initializing an empty commit on unborn repos), creates sibling
   * `projects/<project>/artifacts/<slug>/` outside Git, and scans sibling worktrees for
   * overlapping `Affected Capabilities`.
   */
  public async provisionWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
    baseRef?: string;
    plannedCapabilities?: readonly string[];
  }): Promise<WorktreeProvisionResult> {
    const { project, slug, baseRef, plannedCapabilities } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateWorkflowSlug(slug, 'slug');
    assertTargetRepoIsolated(this.specovoHome, project.repoPath);

    const targetRepoPath = path.resolve(project.repoPath);
    if (!(await isGitRepository(targetRepoPath))) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Target repository "${targetRepoPath}" is not an initialized Git repository.`,
      );
    }

    const worktreePath = this.getWorktreePath(project.name, slug);
    const artifactsPath = this.getArtifactsPath(project.name, slug);
    if (
      worktreePath === targetRepoPath ||
      worktreePath.startsWith(`${targetRepoPath}${path.sep}`)
    ) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Worktree "${worktreePath}" must reside under SPECOVO_HOME and never inside target repository.`,
      );
    }

    const resolvedBase = await resolveCodeBaseRef(targetRepoPath, baseRef, {
      initializeEmptyRepo: true,
    });

    this.store.ensureProjectArtifactsDirs(project.name);
    await runGit(targetRepoPath, ['worktree', 'prune']);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await fs.mkdir(artifactsPath, { recursive: true });

    const branch = this.getBranchName(slug);
    const worktreeAlreadyExists = await isGitRepository(worktreePath);
    if (worktreeAlreadyExists) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Worktree "${worktreePath}" already exists in project "${project.name}". Choose a different semantic slug.`,
      );
    }
    const hasBranch = await branchExists(targetRepoPath, branch);
    if (hasBranch) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Git branch "${branch}" already exists in project "${project.name}". Choose a different semantic slug.`,
      );
    }
    await runGit(targetRepoPath, [
      'worktree',
      'add',
      '-b',
      branch,
      worktreePath,
      resolvedBase.startPoint,
    ]);

    const overlaps = await this.scanSiblingCapabilityOverlaps(project, slug, plannedCapabilities);

    return {
      slug,
      branch,
      worktreePath,
      artifactsPath,
      targetRepoPath,
      baseRef: resolvedBase.baseRef,
      baseCommitSha: resolvedBase.baseCommitSha,
      ...(resolvedBase.targetBranch ? { targetBranch: resolvedBase.targetBranch } : {}),
      overlaps,
    };
  }

  /**
   * Executes `git -C <repoPath> worktree repair <existingWorktreeDirs...>` across any
   * existing `projects/<project>/worktrees/*` directories so bidirectional `.git` pointers
   * self-heal automatically after migrating `SPECOVO_HOME` and `reposDir` to a new host or prefix.
   */
  public async repairProjectWorktrees(
    project: Pick<ExecutionProjectConfig, 'name' | 'repoPath'>,
  ): Promise<WorktreeRepairResult> {
    validateSafeIdentifier(project.name, 'project.name');
    assertTargetRepoIsolated(this.specovoHome, project.repoPath);

    const targetRepoPath = path.resolve(project.repoPath);
    if (!(await isGitRepository(targetRepoPath))) {
      return {
        repoPath: targetRepoPath,
        repairedWorktreePaths: [],
        repaired: false,
      };
    }

    const worktreesDir = this.getProjectWorktreesDir(project.name);
    let entries;
    try {
      entries = await fs.readdir(worktreesDir, { withFileTypes: true });
    } catch {
      return {
        repoPath: targetRepoPath,
        repairedWorktreePaths: [],
        repaired: false,
      };
    }

    const existingWorktreeDirs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) {
        continue;
      }
      const candidate = assertWithinBoundary(
        path.join(worktreesDir, entry.name),
        worktreesDir,
        'worktreeDir',
      );
      try {
        await fs.access(path.join(candidate, '.git'));
        existingWorktreeDirs.push(candidate);
      } catch {
        // Ignore non-worktree directories.
      }
    }

    existingWorktreeDirs.sort();
    if (existingWorktreeDirs.length === 0) {
      return {
        repoPath: targetRepoPath,
        repairedWorktreePaths: [],
        repaired: false,
      };
    }

    await runGit(targetRepoPath, ['worktree', 'repair', ...existingWorktreeDirs]);
    return {
      repoPath: targetRepoPath,
      repairedWorktreePaths: existingWorktreeDirs,
      repaired: true,
    };
  }

  /**
   * Repairs worktree pointers for all provided projects (or all registered projects in `store`).
   */
  public async repairAllProjectWorktrees(
    projects?: readonly Pick<ExecutionProjectConfig, 'name' | 'repoPath'>[],
  ): Promise<WorktreeRepairResult[]> {
    const list = projects ?? this.store.listProjects();
    const results: WorktreeRepairResult[] = [];
    for (const project of list) {
      results.push(await this.repairProjectWorktrees(project));
    }
    return results;
  }

  /**
   * Tears down `projects/<project>/worktrees/<slug>/` and optionally deletes branch
   * `specovo/<slug>` (preserving the branch when `preserveBranch` is true, e.g. for
   * completed detached-ref workflows), while leaving target repository branches untouched.
   */
  public async teardownWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
    deleteBranch?: boolean;
    preserveBranch?: boolean;
  }): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    const { project, slug } = options;
    const deleteBranch = (options.deleteBranch ?? true) && !options.preserveBranch;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(slug, 'slug');

    const targetRepoPath = path.resolve(project.repoPath);
    const worktreePath = this.getWorktreePath(project.name, slug);
    const branch = this.getBranchName(slug);

    assertWithinBoundary(
      worktreePath,
      this.getProjectWorktreesDir(project.name),
      'worktreePath',
    );

    let removedWorktree = false;
    let deletedBranch = false;

    if (await isGitRepository(targetRepoPath)) {
      const removeRes = await runGit(
        targetRepoPath,
        ['worktree', 'remove', '--force', worktreePath],
        { allowFailure: true },
      );
      if (removeRes.exitCode === 0) {
        removedWorktree = true;
      }

      try {
        await fs.access(worktreePath);
        await fs.rm(worktreePath, { recursive: true, force: true });
        removedWorktree = true;
      } catch {
        // Already removed by `git worktree remove --force`.
      }

      await runGit(targetRepoPath, ['worktree', 'prune'], { allowFailure: true });

      if (deleteBranch && (await branchExists(targetRepoPath, branch))) {
        await runGit(targetRepoPath, ['branch', '-D', branch]);
        deletedBranch = true;
      }
    }

    return { removedWorktree, deletedBranch };
  }
}

/** @deprecated Alias of `SingleWorktreeManager` retained for Phase-4 wiring. */
export const DualWorktreeManager = SingleWorktreeManager;
/** @deprecated Alias of `SingleWorktreeManager` retained for Phase-4 wiring. */
export type DualWorktreeManager = SingleWorktreeManager;

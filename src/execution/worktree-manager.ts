import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertTargetRepoIsolated,
  createSpecovoPaths,
  resolveSpecovoHome,
  type SpecovoPaths,
  SpecovoStore,
} from '../storage/index.js';
import { resolveVerifiedGate1Approver } from './auth-guard.js';
import {
  assertPrimaryCheckoutPinned,
  branchExists,
  ensureLooseBranchRef,
  getRefSha,
  getSymbolicHeadBranch,
  hasAnyCommits,
  isGitRepository,
  runGit,
} from './git.js';
import {
  assertWithinBoundary,
  validateSafeIdentifier,
} from './security.js';
import {
  type CapabilityOverlapNotice,
  type CodeWorktreeProvisionResult,
  type ExecutionProjectConfig,
  type ExecutionChangeState,
  type SpecWorktreeProvisionResult,
  WorktreeError,
} from './types.js';

/**
 * Single authoritative trunk branch of every standalone `Spec Repo` (`projects/<project>/spec/`),
 * mirrored 1:1 to Feishu Cloud Docs.
 */
export const SPEC_REPO_BRANCH = 'main';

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
      `Target Code Repo "${resolvedRepo}" is not an initialized Git repository.`,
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

    // 1. Local branch (`refs/heads/<ref>`) -> mergeable branch target!
    const localBranchSha = await getRefSha(resolvedRepo, `refs/heads/${trimmed}`);
    if (localBranchSha) {
      return {
        baseRef: trimmed,
        startPoint: `refs/heads/${trimmed}`,
        baseCommitSha: localBranchSha,
        targetBranch: trimmed,
      };
    }

    // 2. Arbitrary commit-ish (tag, commit SHA, `origin/<branch>`, `HEAD~1`, etc.) -> detached base!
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
 * Resolves the canonical `spec/` directory inside a `Spec Repo` (`projects/<id>/spec/`) or
 * `Spec worktree` (`projects/<id>/worktrees/<slug>/spec/`), defaulting to the flattened root
 * layout (`{OVERVIEW.md, CONSTITUTION.md, specs/, changes/}` directly at repository root) while
 * still recognizing legacy nested `<repo>/spec/...` fixtures if explicitly passed.
 */
export async function resolveSpecTreeRoot(
  repoOrWorktreePath: string,
): Promise<{ specRootPath: string; relPrefix: string }> {
  const resolvedRoot = path.resolve(repoOrWorktreePath);

  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(resolvedRoot, marker));
      return { specRootPath: resolvedRoot, relPrefix: '' };
    } catch {
      // Check next root-level marker.
    }
  }

  const nestedSpecDir = path.join(resolvedRoot, 'spec');
  for (const marker of ['OVERVIEW.md', 'CONSTITUTION.md', 'specs', 'changes', 'grill.md']) {
    try {
      await fs.access(path.join(nestedSpecDir, marker));
      return { specRootPath: nestedSpecDir, relPrefix: 'spec' };
    } catch {
      // Check next nested marker.
    }
  }

  return { specRootPath: resolvedRoot, relPrefix: '' };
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
  // Strip markdown list marker if present
  cleaned = cleaned.replace(/^[-*+]\s+/, '').trim();
  // Extract leading backticked path if formatted like `- \`auth/login.md\` (new)`
  const backtickMatch = /^`([^`]+)`/.exec(cleaned);
  if (backtickMatch?.[1]) {
    cleaned = backtickMatch[1].trim();
  } else {
    // Strip trailing parenthetical annotations like `(new)`, `(modified)`, `(retired)`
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

async function collectChangeCapabilitiesFromSpecWorktree(
  specWorktreePath: string,
  preferredSlug?: string,
): Promise<Set<string>> {
  const { specRootPath } = await resolveSpecTreeRoot(specWorktreePath);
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

  // If preferredSlug folder doesn't exist yet, also check any active non-archive change directory in this worktree.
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
      // proposal.md may not be drafted yet during early spec-grill intake.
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

export interface DualWorktreeManagerOptions {
  specovoHome?: string;
  store?: SpecovoStore;
}

/**
 * Manages standalone flattened `Spec Repo` (`projects/<project>/spec/` on single-trunk `main`)
 * and external `Target Code Repo` worktrees, supporting flexible per-workflow `--base <ref>`
 * resolution (branch, tag, or commit SHA), sibling `Affected Capabilities` overlap detection
 * at intake, Maintainer-gated `Code worktree` creation, and whole-worktree transactional rollback.
 */
export class DualWorktreeManager {
  public readonly specovoHome: string;
  public readonly paths: SpecovoPaths;
  public readonly store: SpecovoStore;

  public constructor(options?: DualWorktreeManagerOptions) {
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

  public getSpecRepoPath(projectId: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    return this.paths.specRepoDir(projectId);
  }

  public getProjectWorktreesDir(projectId: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    return this.paths.worktreesDir(projectId);
  }

  public getTaskWorktreeRoot(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateSafeIdentifier(slug, 'slug');
    return this.paths.taskWorktreeRootDir(projectId, slug);
  }

  public getSpecWorktreePath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateSafeIdentifier(slug, 'slug');
    return this.paths.specWorktreeDir(projectId, slug);
  }

  public getCodeWorktreePath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateSafeIdentifier(slug, 'slug');
    return this.paths.codeWorktreeDir(projectId, slug);
  }

  public getTaskArtifactsPath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateSafeIdentifier(slug, 'slug');
    return this.paths.taskArtifactsDir(projectId, slug);
  }

  public getTaskRuntimePath(projectId: string, slug: string): string {
    validateSafeIdentifier(projectId, 'projectId');
    validateSafeIdentifier(slug, 'slug');
    return this.paths.taskRuntimeDir(projectId, slug);
  }

  public getSpecBranchName(slug: string): string {
    validateSafeIdentifier(slug, 'slug');
    return `specovo/spec/${slug}`;
  }

  public getCodeBranchName(slug: string): string {
    validateSafeIdentifier(slug, 'slug');
    return `specovo/code/${slug}`;
  }

  /**
   * Initializes the flattened standalone `Spec Repo` under `projects/<project>/spec/` if not yet created,
   * holding `OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, and `changes/archive/` directly at root and
   * pinning its single-trunk primary working tree on `main` (1:1 mirrored to Feishu Cloud Docs).
   */
  public async ensureSpecRepo(project: ExecutionProjectConfig): Promise<string> {
    validateSafeIdentifier(project.name, 'project.name');
    assertTargetRepoIsolated(this.specovoHome, project.repoPath);
    const specRepoPath = this.getSpecRepoPath(project.name);

    await fs.mkdir(specRepoPath, { recursive: true });

    const alreadyGit = await isGitRepository(specRepoPath);
    if (!alreadyGit) {
      await runGit(specRepoPath, ['init', `--initial-branch=${SPEC_REPO_BRANCH}`]);
    }

    const hasCommits = await hasAnyCommits(specRepoPath);
    if (!hasCommits) {
      await runGit(specRepoPath, ['symbolic-ref', 'HEAD', `refs/heads/${SPEC_REPO_BRANCH}`]);
      await fs.mkdir(path.join(specRepoPath, 'specs'), { recursive: true });
      await fs.mkdir(path.join(specRepoPath, 'changes', 'archive'), { recursive: true });

      const overviewPath = path.join(specRepoPath, 'OVERVIEW.md');
      const constitutionPath = path.join(specRepoPath, 'CONSTITUTION.md');
      try {
        await fs.access(overviewPath);
      } catch {
        await fs.writeFile(overviewPath, INITIAL_OVERVIEW_SKELETON, 'utf8');
      }
      try {
        await fs.access(constitutionPath);
      } catch {
        await fs.writeFile(constitutionPath, INITIAL_CONSTITUTION_SKELETON, 'utf8');
      }

      await runGit(specRepoPath, ['add', 'OVERVIEW.md', 'CONSTITUTION.md']);
      await runGit(specRepoPath, [
        'commit',
        '-m',
        `Initialize Spec Repo skeleton on ${SPEC_REPO_BRANCH}`,
      ]);
    }

    await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');
    return specRepoPath;
  }

  /**
   * Returns true if `repoPath` has zero commits or zero tracked source files
   * (used during Maintainer first-time `@Bot` onboarding to distinguish empty vs. legacy repos).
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
   * Verifies that `Spec Repo` keeps its primary checkout pinned cleanly on `main`.
   * (`Target Code Repo` is intentionally flexible and not locked to a static branch.)
   */
  public async verifyPrimaryCheckoutsPinned(
    project: ExecutionProjectConfig,
  ): Promise<void> {
    const specRepoPath = this.getSpecRepoPath(project.name);
    if (await isGitRepository(specRepoPath)) {
      await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');
    }
  }

  /**
   * Scans active sibling `Spec` worktrees under `projects/<project>/worktrees/<sibling>/spec` to detect
   * overlapping `Affected Capabilities` without blocking parallel workflow execution.
   */
  public async scanSiblingCapabilityOverlaps(
    project: ExecutionProjectConfig,
    slug: string,
    plannedCapabilities?: readonly string[],
  ): Promise<CapabilityOverlapNotice[]> {
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(slug, 'slug');

    const targetCapabilities = new Set<string>();
    if (plannedCapabilities) {
      for (const raw of plannedCapabilities) {
        const normalized = normalizeCapabilityPath(raw);
        if (normalized) {
          targetCapabilities.add(normalized);
        }
      }
    }

    const ownSpecWorktreePath = this.getSpecWorktreePath(project.name, slug);
    try {
      await fs.access(ownSpecWorktreePath);
      const diskCaps = await collectChangeCapabilitiesFromSpecWorktree(ownSpecWorktreePath, slug);
      for (const cap of diskCaps) {
        targetCapabilities.add(cap);
      }
    } catch {
      // Worktree may not have change files on disk yet when called right at intake.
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
      const siblingSpecPath = path.join(worktreesDir, siblingSlug, 'spec');
      try {
        const stat = await fs.stat(siblingSpecPath);
        if (!stat.isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }

      const siblingCaps = await collectChangeCapabilitiesFromSpecWorktree(
        siblingSpecPath,
        siblingSlug,
      );
      const overlapping = [...targetCapabilities]
        .filter((cap) => siblingCaps.has(cap))
        .sort();

      if (overlapping.length > 0) {
        notices.push({
          siblingSlug,
          overlappingCapabilities: overlapping,
          siblingWorktreePath: siblingSpecPath,
        });
      }
    }

    return notices.sort((a, b) => a.siblingSlug.localeCompare(b.siblingSlug));
  }

  /**
   * Provisions an isolated `Spec worktree` (`projects/<project>/worktrees/<slug>/spec`) on branch
   * `specovo/spec/<slug>` off `Spec Repo` `main` at thread intake and scans sibling active
   * worktrees for `Affected Capabilities` overlaps.
   */
  public async provisionSpecWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
    plannedCapabilities?: readonly string[];
  }): Promise<SpecWorktreeProvisionResult> {
    const { project, slug, plannedCapabilities } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(slug, 'slug');

    const specRepoPath = await this.ensureSpecRepo(project);

    const worktreePath = this.getSpecWorktreePath(project.name, slug);
    const branch = this.getSpecBranchName(slug);
    const baseCommitSha = await getRefSha(specRepoPath, `refs/heads/${SPEC_REPO_BRANCH}`);
    if (!baseCommitSha) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Spec Repo trunk branch "${SPEC_REPO_BRANCH}" has no commit in "${specRepoPath}".`,
      );
    }

    await runGit(specRepoPath, ['worktree', 'prune']);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });

    const worktreeAlreadyExists = await isGitRepository(worktreePath);
    if (!worktreeAlreadyExists) {
      const hasBranch = await branchExists(specRepoPath, branch);
      if (hasBranch) {
        await runGit(specRepoPath, ['worktree', 'add', worktreePath, branch]);
      } else {
        await runGit(specRepoPath, [
          'worktree',
          'add',
          '-b',
          branch,
          worktreePath,
          SPEC_REPO_BRANCH,
        ]);
      }
    }

    await ensureLooseBranchRef(specRepoPath, path.join(specRepoPath, '.git'), branch);
    await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');

    const overlaps = await this.scanSiblingCapabilityOverlaps(project, slug, plannedCapabilities);

    return {
      slug,
      branch,
      worktreePath,
      specRepoPath,
      baseBranch: SPEC_REPO_BRANCH,
      baseCommitSha,
      overlaps,
    };
  }

  /**
   * Provisions an isolated `Code worktree` (`projects/<project>/worktrees/<slug>/code`) on branch
   * `specovo/code/<slug>` starting from the workflow's `codeBaseRef` (branch, tag, or commit SHA;
   * defaulting to current `Target Code Repo` `HEAD` when omitted) strictly after deterministic
   * backend verification of a `Maintainer`'s Gate-1 approval.
   */
  public async provisionCodeWorktree(options: {
    project: ExecutionProjectConfig;
    task: ExecutionChangeState;
    maintainerId?: string;
  }): Promise<CodeWorktreeProvisionResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    // Deterministic backend Gate-1 Maintainer authorization check (refuses intake / unapproved plan_review).
    const approvedBy = resolveVerifiedGate1Approver(project, task, maintainerId);

    const targetRepoPath = path.resolve(project.repoPath);
    if (!(await isGitRepository(targetRepoPath))) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Target Code Repo "${targetRepoPath}" is not an initialized Git repository.`,
      );
    }

    const worktreePath = this.getCodeWorktreePath(project.name, task.slug);
    if (
      worktreePath === targetRepoPath ||
      worktreePath.startsWith(`${targetRepoPath}${path.sep}`)
    ) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Code worktree "${worktreePath}" must reside under SPECOVO_HOME and never inside Target Code Repo.`,
      );
    }

    const resolvedBase = await resolveCodeBaseRef(targetRepoPath, task.codeBaseRef, {
      initializeEmptyRepo: true,
    });
    const targetBranch = task.codeTargetBranch ?? resolvedBase.targetBranch;

    await runGit(targetRepoPath, ['worktree', 'prune']);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });

    const branch = this.getCodeBranchName(task.slug);
    const worktreeAlreadyExists = await isGitRepository(worktreePath);
    if (!worktreeAlreadyExists) {
      const hasBranch = await branchExists(targetRepoPath, branch);
      if (hasBranch) {
        await runGit(targetRepoPath, ['worktree', 'add', worktreePath, branch]);
      } else {
        await runGit(targetRepoPath, [
          'worktree',
          'add',
          '-b',
          branch,
          worktreePath,
          resolvedBase.startPoint,
        ]);
      }
    }

    await ensureLooseBranchRef(targetRepoPath, path.join(targetRepoPath, '.git'), branch);

    return {
      slug: task.slug,
      branch,
      worktreePath,
      targetRepoPath,
      baseRef: resolvedBase.baseRef,
      baseCommitSha: resolvedBase.baseCommitSha,
      ...(targetBranch ? { targetBranch } : {}),
      approvedBy,
    };
  }

  /**
   * Whole-worktree cleanup helper used during `[ Abandon & Close ]` workflow teardown:
   * discards the workflow's `Code worktree` and `specovo/code/<slug>` branch as a single
   * unit while leaving `Target Code Repo` untouched.
   */
  public async rollbackCodeWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
  }): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    const { project, slug } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(slug, 'slug');

    const targetRepoPath = path.resolve(project.repoPath);
    const codeWorktreePath = this.getCodeWorktreePath(project.name, slug);
    const codeBranch = this.getCodeBranchName(slug);

    assertWithinBoundary(
      codeWorktreePath,
      this.getTaskWorktreeRoot(project.name, slug),
      'codeWorktreePath',
    );

    let removedWorktree = false;
    let deletedBranch = false;

    if (await isGitRepository(targetRepoPath)) {
      const removeRes = await runGit(
        targetRepoPath,
        ['worktree', 'remove', '--force', codeWorktreePath],
        { allowFailure: true },
      );
      if (removeRes.exitCode === 0) {
        removedWorktree = true;
      }

      try {
        await fs.access(codeWorktreePath);
        await fs.rm(codeWorktreePath, { recursive: true, force: true });
        removedWorktree = true;
      } catch {
        // Already removed by `git worktree remove --force`.
      }

      await runGit(targetRepoPath, ['worktree', 'prune'], { allowFailure: true });

      if (await branchExists(targetRepoPath, codeBranch)) {
        await runGit(targetRepoPath, ['branch', '-D', codeBranch]);
        deletedBranch = true;
      }
    }

    return { removedWorktree, deletedBranch };
  }

  /**
   * Tears down both `Code worktree` and `Spec worktree` for an abandoned or completed workflow.
   */
  public async teardownTaskWorktrees(options: {
    project: ExecutionProjectConfig;
    slug: string;
    deleteBranches?: boolean;
    preserveCodeBranch?: boolean;
  }): Promise<void> {
    const { project, slug } = options;
    const deleteBranches = options.deleteBranches ?? true;
    const deleteCodeBranch = deleteBranches && !options.preserveCodeBranch;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(slug, 'slug');

    if (deleteCodeBranch) {
      await this.rollbackCodeWorktree({ project, slug });
    } else {
      const targetRepoPath = path.resolve(project.repoPath);
      const codeWorktreePath = this.getCodeWorktreePath(project.name, slug);
      if (await isGitRepository(targetRepoPath)) {
        await runGit(targetRepoPath, ['worktree', 'remove', '--force', codeWorktreePath], {
          allowFailure: true,
        });
        await fs.rm(codeWorktreePath, { recursive: true, force: true });
        await runGit(targetRepoPath, ['worktree', 'prune'], { allowFailure: true });
      }
    }

    const specRepoPath = this.getSpecRepoPath(project.name);
    const specWorktreePath = this.getSpecWorktreePath(project.name, slug);
    const specBranch = this.getSpecBranchName(slug);

    if (await isGitRepository(specRepoPath)) {
      await runGit(specRepoPath, ['worktree', 'remove', '--force', specWorktreePath], {
        allowFailure: true,
      });
      await fs.rm(specWorktreePath, { recursive: true, force: true });
      await runGit(specRepoPath, ['worktree', 'prune'], { allowFailure: true });

      if (deleteBranches && (await branchExists(specRepoPath, specBranch))) {
        await runGit(specRepoPath, ['branch', '-D', specBranch]);
      }
    }

    const taskRoot = this.getTaskWorktreeRoot(project.name, slug);
    try {
      const remaining = await fs.readdir(taskRoot);
      if (remaining.length === 0) {
        await fs.rmdir(taskRoot);
      }
    } catch {
      // Directory already absent.
    }
  }
}

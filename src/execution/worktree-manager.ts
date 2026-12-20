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
  hasAnyCommits,
  isGitRepository,
  runGit,
} from './git.js';
import {
  assertWithinBoundary,
  validateBranchRefName,
  validateSafeIdentifier,
} from './security.js';
import {
  type CapabilityOverlapNotice,
  type CodeWorktreeProvisionResult,
  type ExecutionProjectConfig,
  type ExecutionTaskState,
  type SpecWorktreeProvisionResult,
  WorktreeError,
} from './types.js';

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
 * Manages standalone flattened `Spec Repo` (`projects/<id>/spec/`) and external `Target Code Repo`
 * worktrees, enforcing configured `baseBranch` pinning, sibling `Affected Capabilities` overlap
 * detection at intake, Maintainer-gated `Code worktree` creation, and whole-worktree transactional rollback.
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
   * Initializes the flattened standalone `Spec Repo` under `projects/<id>/spec/` if not yet created,
   * holding `OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, and `changes/archive/` directly at root and
   * pinning its primary working tree on `project.baseBranch` (never assuming `main`).
   */
  public async ensureSpecRepo(project: ExecutionProjectConfig): Promise<string> {
    validateSafeIdentifier(project.id, 'project.id');
    const baseBranch = validateBranchRefName(project.baseBranch, 'project.baseBranch');
    assertTargetRepoIsolated(this.specovoHome, project.repoPath);
    const specRepoPath = this.getSpecRepoPath(project.id);

    await fs.mkdir(specRepoPath, { recursive: true });

    const alreadyGit = await isGitRepository(specRepoPath);
    if (!alreadyGit) {
      await runGit(specRepoPath, ['init', `--initial-branch=${baseBranch}`]);
    }

    const hasCommits = await hasAnyCommits(specRepoPath);
    if (!hasCommits) {
      // Ensure HEAD points to configured baseBranch before creating the initial skeleton commit.
      await runGit(specRepoPath, ['symbolic-ref', 'HEAD', `refs/heads/${baseBranch}`]);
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
        `Initialize Spec Repo skeleton on ${baseBranch}`,
      ]);
    }

    await assertPrimaryCheckoutPinned(specRepoPath, baseBranch, 'Spec Repo');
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
   * Verifies that both `Spec Repo` and `Target Code Repo` keep their primary checkouts
   * pinned cleanly on `project.baseBranch`.
   */
  public async verifyPrimaryCheckoutsPinned(
    project: ExecutionProjectConfig,
    options?: { allowUnbornTargetRepo?: boolean },
  ): Promise<void> {
    const baseBranch = validateBranchRefName(project.baseBranch, 'project.baseBranch');
    const specRepoPath = this.getSpecRepoPath(project.id);
    if (await isGitRepository(specRepoPath)) {
      await assertPrimaryCheckoutPinned(specRepoPath, baseBranch, 'Spec Repo');
    }
    const targetRepoPath = path.resolve(project.repoPath);
    if (await isGitRepository(targetRepoPath)) {
      await assertPrimaryCheckoutPinned(targetRepoPath, baseBranch, 'Target Code Repo', {
        allowUnbornHead: options?.allowUnbornTargetRepo ?? false,
      });
    }
  }

  /**
   * Scans active sibling `Spec` worktrees under `projects/<id>/worktrees/<sibling>/spec` to detect
   * overlapping `Affected Capabilities` without blocking parallel task execution.
   */
  public async scanSiblingCapabilityOverlaps(
    project: ExecutionProjectConfig,
    slug: string,
    plannedCapabilities?: readonly string[],
  ): Promise<CapabilityOverlapNotice[]> {
    validateSafeIdentifier(project.id, 'project.id');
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

    const ownSpecWorktreePath = this.getSpecWorktreePath(project.id, slug);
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

    const worktreesDir = this.getProjectWorktreesDir(project.id);
    let siblingEntries;
    try {
      siblingEntries = await fs.readdir(worktreesDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const notices: CapabilityOverlapNotice[] = [];
    for (const entry of siblingEntries) {
      if (!entry.isDirectory() || entry.name === slug) {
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
   * Provisions an isolated `Spec worktree` (`projects/<id>/worktrees/<slug>/spec`) on branch
   * `specovo/spec/<slug>` off `project.baseBranch` at thread intake and scans sibling active
   * worktrees for `Affected Capabilities` overlaps.
   */
  public async provisionSpecWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
    plannedCapabilities?: readonly string[];
  }): Promise<SpecWorktreeProvisionResult> {
    const { project, slug, plannedCapabilities } = options;
    validateSafeIdentifier(project.id, 'project.id');
    validateSafeIdentifier(slug, 'slug');
    const baseBranch = validateBranchRefName(project.baseBranch, 'project.baseBranch');

    const specRepoPath = await this.ensureSpecRepo(project);
    if (await isGitRepository(path.resolve(project.repoPath))) {
      await assertPrimaryCheckoutPinned(
        path.resolve(project.repoPath),
        baseBranch,
        'Target Code Repo',
        { allowUnbornHead: true },
      );
    }

    const worktreePath = this.getSpecWorktreePath(project.id, slug);
    const branch = this.getSpecBranchName(slug);
    const baseCommitSha = await getRefSha(specRepoPath, `refs/heads/${baseBranch}`);
    if (!baseCommitSha) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Configured baseBranch "${baseBranch}" has no commit in Spec Repo "${specRepoPath}".`,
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
        await runGit(specRepoPath, ['worktree', 'add', '-b', branch, worktreePath, baseBranch]);
      }
    }

    await ensureLooseBranchRef(specRepoPath, path.join(specRepoPath, '.git'), branch);
    await assertPrimaryCheckoutPinned(specRepoPath, baseBranch, 'Spec Repo');

    const overlaps = await this.scanSiblingCapabilityOverlaps(project, slug, plannedCapabilities);

    return {
      slug,
      branch,
      worktreePath,
      specRepoPath,
      baseBranch,
      baseCommitSha,
      overlaps,
    };
  }

  /**
   * Provisions an isolated `Code worktree` (`projects/<id>/worktrees/<slug>/code`) on branch
   * `specovo/code/<slug>` off `project.baseBranch` strictly after deterministic backend
   * verification of a `Maintainer`'s Gate-1 approval.
   */
  public async provisionCodeWorktree(options: {
    project: ExecutionProjectConfig;
    task: ExecutionTaskState;
    maintainerId?: string;
  }): Promise<CodeWorktreeProvisionResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.id, 'project.id');
    validateSafeIdentifier(task.slug, 'task.slug');
    const baseBranch = validateBranchRefName(project.baseBranch, 'project.baseBranch');

    // Deterministic backend Gate-1 Maintainer authorization check (refuses intake / unapproved plan_review).
    const approvedBy = resolveVerifiedGate1Approver(project, task, maintainerId);

    const targetRepoPath = path.resolve(project.repoPath);
    if (!(await isGitRepository(targetRepoPath))) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Target Code Repo "${targetRepoPath}" is not an initialized Git repository.`,
      );
    }

    const worktreePath = this.getCodeWorktreePath(project.id, task.slug);
    if (
      worktreePath === targetRepoPath ||
      worktreePath.startsWith(`${targetRepoPath}${path.sep}`)
    ) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Code worktree "${worktreePath}" must reside under SPECOVO_HOME and never inside Target Code Repo.`,
      );
    }

    await assertPrimaryCheckoutPinned(targetRepoPath, baseBranch, 'Target Code Repo', {
      allowUnbornHead: true,
    });
    if (!(await hasAnyCommits(targetRepoPath))) {
      await runGit(targetRepoPath, [
        'commit',
        '--allow-empty',
        '-m',
        `Initialize empty ${baseBranch} base branch`,
      ]);
    }
    const baseCommitSha = await getRefSha(targetRepoPath, `refs/heads/${baseBranch}`);
    if (!baseCommitSha) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Configured baseBranch "${baseBranch}" does not exist in Target Code Repo "${targetRepoPath}".`,
      );
    }

    await runGit(targetRepoPath, ['worktree', 'prune']);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });

    const branch = this.getCodeBranchName(task.slug);
    const worktreeAlreadyExists = await isGitRepository(worktreePath);
    if (!worktreeAlreadyExists) {
      const hasBranch = await branchExists(targetRepoPath, branch);
      if (hasBranch) {
        await runGit(targetRepoPath, ['worktree', 'add', worktreePath, branch]);
      } else {
        await runGit(targetRepoPath, ['worktree', 'add', '-b', branch, worktreePath, baseBranch]);
      }
    }

    await ensureLooseBranchRef(targetRepoPath, path.join(targetRepoPath, '.git'), branch);
    await assertPrimaryCheckoutPinned(targetRepoPath, baseBranch, 'Target Code Repo');

    return {
      slug: task.slug,
      branch,
      worktreePath,
      targetRepoPath,
      baseBranch,
      baseCommitSha,
      approvedBy,
    };
  }

  /**
   * Whole-worktree transactional rollback for `[ Pause & Revise Requirement ]`, mid-task
   * requirement pivots, or task cancellation: discards the task's `Code worktree` and
   * `specovo/code/<slug>` branch as a single unit while leaving `Target Code Repo` untouched.
   */
  public async rollbackCodeWorktree(options: {
    project: ExecutionProjectConfig;
    slug: string;
  }): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    const { project, slug } = options;
    validateSafeIdentifier(project.id, 'project.id');
    validateSafeIdentifier(slug, 'slug');
    const baseBranch = validateBranchRefName(project.baseBranch, 'project.baseBranch');

    const targetRepoPath = path.resolve(project.repoPath);
    const codeWorktreePath = this.getCodeWorktreePath(project.id, slug);
    const codeBranch = this.getCodeBranchName(slug);

    // Ensure codeWorktreePath is strictly inside SPECOVO_HOME/projects/<id>/worktrees/<slug>
    assertWithinBoundary(
      codeWorktreePath,
      this.getTaskWorktreeRoot(project.id, slug),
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

      if (await hasAnyCommits(targetRepoPath)) {
        await assertPrimaryCheckoutPinned(targetRepoPath, baseBranch, 'Target Code Repo');
      }
    }

    return { removedWorktree, deletedBranch };
  }

  /**
   * Tears down both `Code worktree` and `Spec worktree` for an abandoned or completed task.
   */
  public async teardownTaskWorktrees(options: {
    project: ExecutionProjectConfig;
    slug: string;
    deleteBranches?: boolean;
  }): Promise<void> {
    const { project, slug } = options;
    const deleteBranches = options.deleteBranches ?? true;
    validateSafeIdentifier(project.id, 'project.id');
    validateSafeIdentifier(slug, 'slug');

    if (deleteBranches) {
      await this.rollbackCodeWorktree({ project, slug });
    } else {
      const targetRepoPath = path.resolve(project.repoPath);
      const codeWorktreePath = this.getCodeWorktreePath(project.id, slug);
      if (await isGitRepository(targetRepoPath)) {
        await runGit(targetRepoPath, ['worktree', 'remove', '--force', codeWorktreePath], {
          allowFailure: true,
        });
        await fs.rm(codeWorktreePath, { recursive: true, force: true });
        await runGit(targetRepoPath, ['worktree', 'prune'], { allowFailure: true });
      }
    }

    const specRepoPath = this.getSpecRepoPath(project.id);
    const specWorktreePath = this.getSpecWorktreePath(project.id, slug);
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

    const taskRoot = this.getTaskWorktreeRoot(project.id, slug);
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

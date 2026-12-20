import fs from 'node:fs/promises';
import path from 'node:path';
import { getMergeBase, runGit } from './git.js';
import { assertWithinBoundary, validateBranchRefName } from './security.js';
import { type PreSyncGuardResult, PreSyncViolationError } from './types.js';

/**
 * Returns true if a POSIX-normalized repository-relative path inside `Spec Repo`
 * belongs to the living baseline `spec/` ledger (`OVERVIEW.md`, `CONSTITUTION.md`,
 * `specs/**`, or `changes/archive/**`), supporting both `<repo>/spec/...` and `<repo>/...` layouts.
 */
export function isProtectedBaselineSpecPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) {
    return false;
  }

  const stripped = normalized.startsWith('spec/')
    ? normalized.slice('spec/'.length)
    : normalized;

  if (stripped === 'OVERVIEW.md' || stripped === 'CONSTITUTION.md') {
    return true;
  }
  if (stripped === 'specs' || stripped.startsWith('specs/')) {
    return true;
  }
  if (stripped === 'changes/archive' || stripped.startsWith('changes/archive/')) {
    return true;
  }
  return false;
}

/**
 * Returns true if a path inside `Spec worktree` is the active change's `tasks.md`
 * checklist (`changes/<slug>/tasks.md`), which `Coder` is allowed to check off (`- [x]`).
 */
export function isEditableTasksChecklistPath(relPath: string, slug: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const stripped = normalized.startsWith('spec/')
    ? normalized.slice('spec/'.length)
    : normalized;
  return stripped === `changes/${slug}/tasks.md`;
}

/**
 * Returns true if a path inside `changes/<slug>/` is a locked post-Gate-1 Spec definition
 * (`proposal.md`, `specs/**`, or `grill.md`) rather than `tasks.md` checkpoint tracking.
 */
export function isLockedPostGate1ChangeSpecPath(relPath: string, slug: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const stripped = normalized.startsWith('spec/')
    ? normalized.slice('spec/'.length)
    : normalized;
  const prefix = `changes/${slug}/`;
  if (!stripped.startsWith(prefix)) {
    return false;
  }
  return !isEditableTasksChecklistPath(stripped, slug);
}

export interface CheckPreSyncGuardOptions {
  specWorktreePath: string;
  baseBranch: string;
  restoreOnViolation?: boolean;
  /**
   * Optional post-Gate-1 lock reference (e.g. Gate-1 approved commit SHA on `specovo/spec/<slug>`).
   * When provided along with `slug`, mutations to `changes/<slug>/proposal.md` or
   * `changes/<slug>/specs/**` after Gate 1 are also detected and restored while allowing `tasks.md`.
   */
  approvedGate1CommitSha?: string;
  slug?: string;
}

async function fileExistsInGitCommit(
  worktreePath: string,
  commitish: string,
  relPosixPath: string,
): Promise<boolean> {
  const res = await runGit(worktreePath, ['cat-file', '-e', `${commitish}:${relPosixPath}`], {
    allowFailure: true,
  });
  return res.exitCode === 0;
}

async function pruneEmptyParentsUpTo(filePath: string, stopAtDir: string): Promise<void> {
  const resolvedStop = path.resolve(stopAtDir);
  let current = path.dirname(path.resolve(filePath));
  while (
    current !== resolvedStop &&
    current.startsWith(`${resolvedStop}${path.sep}`)
  ) {
    try {
      const items = await fs.readdir(current);
      if (items.length > 0) {
        break;
      }
      await fs.rmdir(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

export async function restoreSpecPathsFromRef(
  specWorktreePath: string,
  sourceRef: string,
  relPosixPaths: readonly string[],
): Promise<string[]> {
  const restored: string[] = [];

  for (const relPath of relPosixPaths) {
    const fullPath = assertWithinBoundary(
      path.join(specWorktreePath, ...relPath.split('/')),
      specWorktreePath,
      'protectedSpecPath',
    );
    const existedInSource = await fileExistsInGitCommit(specWorktreePath, sourceRef, relPath);

    if (existedInSource) {
      await runGit(specWorktreePath, ['checkout', sourceRef, '--', relPath]);
      restored.push(relPath);
    } else {
      await runGit(
        specWorktreePath,
        ['rm', '-f', '--ignore-unmatch', '--', relPath],
        { allowFailure: true },
      );
      try {
        await fs.unlink(fullPath);
      } catch {
        // Already removed by `git rm -f` or absent.
      }
      await pruneEmptyParentsUpTo(fullPath, specWorktreePath);
      restored.push(relPath);
    }
  }

  // If the agent had already committed the unauthorized mutation onto `specovo/spec/<slug>`,
  // record a deterministic restoration commit for ONLY those protected paths so HEAD also matches `sourceRef`.
  if (restored.length > 0) {
    const stagedDiff = await runGit(specWorktreePath, [
      'diff',
      '--cached',
      '--name-only',
      '--',
      ...restored,
    ]);
    const stagedPaths = stagedDiff.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (stagedPaths.length > 0) {
      await runGit(specWorktreePath, [
        'commit',
        '-m',
        `Restore protected spec paths from ${sourceRef}`,
        '--',
        ...stagedPaths,
      ]);
    }
  }

  return restored;
}

/**
 * Inspects and optionally restores any paths in `Spec worktree` that drifted from an
 * approved commit SHA (`approvedCommitSha`), permitting `changes/<slug>/tasks.md`
 * checkbox edits only when `allowTasksChecklistEdit` is `true`.
 */
export async function checkLockedCommitSpecImmutability(options: {
  specWorktreePath: string;
  approvedCommitSha: string;
  slug: string;
  allowTasksChecklistEdit?: boolean;
  excludeProtectedBaseline?: boolean;
  restoreOnViolation?: boolean;
}): Promise<PreSyncGuardResult> {
  const specWorktreePath = path.resolve(options.specWorktreePath);
  const allowTasksChecklist = options.allowTasksChecklistEdit ?? true;
  const excludeBaseline = options.excludeProtectedBaseline ?? false;
  const restoreOnViolation = options.restoreOnViolation ?? true;

  const [workingDiff, stagedDiff, committedDiff, untrackedFiles] = await Promise.all([
    runGit(specWorktreePath, ['diff', '--name-only', options.approvedCommitSha]),
    runGit(specWorktreePath, ['diff', '--cached', '--name-only', options.approvedCommitSha]),
    runGit(specWorktreePath, ['diff', '--name-only', options.approvedCommitSha, 'HEAD']),
    runGit(specWorktreePath, ['ls-files', '--others', '--exclude-standard']),
  ]);

  const candidates = new Set<string>();
  for (const chunk of [
    workingDiff.stdout,
    stagedDiff.stdout,
    committedDiff.stdout,
    untrackedFiles.stdout,
  ]) {
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (allowTasksChecklist && isEditableTasksChecklistPath(trimmed, options.slug)) {
        continue;
      }
      if (excludeBaseline && isProtectedBaselineSpecPath(trimmed)) {
        continue;
      }
      candidates.add(trimmed);
    }
  }

  const violatedPaths = [...candidates].sort();
  if (violatedPaths.length === 0) {
    return { clean: true, violatedPaths: [], restoredPaths: [] };
  }

  const restoredPaths = restoreOnViolation
    ? await restoreSpecPathsFromRef(specWorktreePath, options.approvedCommitSha, violatedPaths)
    : [];

  return {
    clean: false,
    violatedPaths,
    restoredPaths: [...new Set(restoredPaths)].sort(),
  };
}

/**
 * Deterministic `git diff` guard inspecting `Spec worktree` prior to `post_gate_2_sync`
 * and restoring any unauthorized edits, deletions, or additions to `OVERVIEW.md`,
 * `CONSTITUTION.md`, `specs/**`, or `changes/archive/**` from `baseBranch`.
 */
export async function checkPreSyncSpecImmutability(
  options: CheckPreSyncGuardOptions,
): Promise<PreSyncGuardResult> {
  const specWorktreePath = path.resolve(options.specWorktreePath);
  const baseBranch = validateBranchRefName(options.baseBranch, 'baseBranch');
  const restoreOnViolation = options.restoreOnViolation ?? true;

  const mergeBase = await getMergeBase(specWorktreePath, 'HEAD', baseBranch);

  const committedDiff = await runGit(specWorktreePath, [
    'diff',
    '--name-only',
    mergeBase,
    'HEAD',
  ]);
  const workingDiff = await runGit(specWorktreePath, ['diff', '--name-only', mergeBase]);
  const stagedDiff = await runGit(specWorktreePath, [
    'diff',
    '--cached',
    '--name-only',
    mergeBase,
  ]);
  const untrackedFiles = await runGit(specWorktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
  ]);

  const candidatePaths = new Set<string>();
  for (const chunk of [
    committedDiff.stdout,
    workingDiff.stdout,
    stagedDiff.stdout,
    untrackedFiles.stdout,
  ]) {
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        candidatePaths.add(trimmed);
      }
    }
  }

  const baselineViolations = [...candidatePaths]
    .filter((p) => isProtectedBaselineSpecPath(p))
    .sort();

  const lockedChangeViolations: string[] = [];
  if (options.approvedGate1CommitSha && options.slug) {
    const lockedRes = await checkLockedCommitSpecImmutability({
      specWorktreePath,
      approvedCommitSha: options.approvedGate1CommitSha,
      slug: options.slug,
      allowTasksChecklistEdit: true,
      excludeProtectedBaseline: true,
      restoreOnViolation: false,
    });
    lockedChangeViolations.push(...lockedRes.violatedPaths);
  }

  const allViolated = [...new Set([...baselineViolations, ...lockedChangeViolations])].sort();
  if (allViolated.length === 0) {
    return {
      clean: true,
      violatedPaths: [],
      restoredPaths: [],
    };
  }

  const restoredPaths: string[] = [];
  if (restoreOnViolation) {
    if (baselineViolations.length > 0) {
      const restoredBaseline = await restoreSpecPathsFromRef(
        specWorktreePath,
        baseBranch,
        baselineViolations,
      );
      restoredPaths.push(...restoredBaseline);
    }
    if (lockedChangeViolations.length > 0 && options.approvedGate1CommitSha) {
      const restoredLocked = await restoreSpecPathsFromRef(
        specWorktreePath,
        options.approvedGate1CommitSha,
        lockedChangeViolations,
      );
      restoredPaths.push(...restoredLocked);
    }
  }

  return {
    clean: false,
    violatedPaths: allViolated,
    restoredPaths: [...new Set(restoredPaths)].sort(),
  };
}

/**
 * Runs `checkPreSyncSpecImmutability`, restores any mutated baseline `spec/` paths
 * from `baseBranch`, and throws `PreSyncViolationError` to block stage progression.
 */
export async function enforcePreSyncSpecGuard(
  options: CheckPreSyncGuardOptions,
): Promise<PreSyncGuardResult> {
  const result = await checkPreSyncSpecImmutability({
    ...options,
    restoreOnViolation: options.restoreOnViolation ?? true,
  });

  if (!result.clean) {
    throw new PreSyncViolationError(
      `Pre-sync guard blocked unauthorized mutation of protected spec paths: ${result.violatedPaths.join(', ')}`,
      result.violatedPaths,
      result.restoredPaths,
    );
  }

  return result;
}

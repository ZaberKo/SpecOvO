import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SpecovoStore } from '../storage/index.js';
import { assertVerifiedMaintainer, resolveVerifiedGate2Approver } from './auth-guard.js';
import {
  branchExists,
  getCommitParents,
  getMergeBase,
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from './git.js';
import { assertWithinBoundary, validateBranchRefName, validateSafeIdentifier } from './security.js';
import {
  ExecutionError,
  type MergeAcceptedTaskOptions,
  type PairedMergeResult,
  type PairedRevertResult,
  type RevertMergedTaskOptions,
  WorktreeError,
} from './types.js';
import { SingleWorktreeManager, resolveSpecTreeRoot } from './worktree-manager.js';

/**
 * Per-key FIFO asynchronous mutex ensuring lock-free parallel workflow development
 * across worktrees while strictly serializing final merges and reverts per project.
 */
export class KeyedAsyncMutex {
  private readonly tails = new Map<string, Promise<void>>();

  public isLocked(key: string): boolean {
    return this.tails.has(key);
  }

  public async acquire(key: string): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      releaseCurrent();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    };
  }

  public async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

async function resetBranchAndWorktreeToSha(
  repoOrWorktreePath: string,
  targetSha: string,
  branchRef?: string,
): Promise<void> {
  if (branchRef) {
    await runGit(repoOrWorktreePath, ['update-ref', `refs/heads/${branchRef}`, targetSha]);
  } else {
    await runGit(repoOrWorktreePath, ['update-ref', 'HEAD', targetSha]);
  }
  await runGit(repoOrWorktreePath, ['read-tree', '--reset', '-u', 'HEAD']);
}

async function abortOrCleanStagedRevert(repoPath: string): Promise<void> {
  const abortRes = await runGit(repoPath, ['revert', '--abort'], { allowFailure: true });
  if (abortRes.exitCode !== 0) {
    await runGit(repoPath, ['revert', '--quit'], { allowFailure: true });
  }
  await runGit(repoPath, ['read-tree', '--reset', '-u', 'HEAD']);
}

async function listUnmergedFiles(worktreePath: string): Promise<string[]> {
  const res = await runGit(worktreePath, ['diff', '--name-only', '--diff-filter=U'], {
    allowFailure: true,
  });
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

async function isMergeInProgress(worktreePath: string): Promise<boolean> {
  const res = await runGit(worktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    allowFailure: true,
  });
  return res.exitCode === 0;
}

async function assertTrackedWorkingTreeClean(
  repoPath: string,
  branchName: string,
  repoLabel: string,
): Promise<void> {
  const statusRes = await runGit(repoPath, ['status', '--porcelain', '-uno']);
  if (statusRes.stdout.trim().length > 0) {
    throw new WorktreeError(
      'PRIMARY_CHECKOUT_DIRTY',
      `${repoLabel} primary checkout on "${branchName}" has dirty tracked modifications:\n${statusRes.stdout.trim()}`,
    );
  }
}

interface BranchCheckoutHandle {
  readonly worktreePath: string;
  readonly isTemporary: boolean;
  cleanup(): Promise<void>;
}

/**
 * Acquires a clean working tree checked out on `targetBranch`:
 * - Reuses `targetRepoPath` directly if it is already on `targetBranch` (verifying tracked cleanliness);
 * - Otherwise provisions an ephemeral Git worktree under `worktreesDir/.<prefix>-<slug>-<hex>`
 *   so merging or reverting never touches or switches the user's primary checkout branch.
 */
async function acquireBranchCheckoutHandle(params: {
  readonly targetRepoPath: string;
  readonly targetBranch: string;
  readonly worktreesDir: string;
  readonly prefix: 'merge' | 'revert';
  readonly slug: string;
}): Promise<BranchCheckoutHandle> {
  const currentBranch = await getSymbolicHeadBranch(params.targetRepoPath);
  if (currentBranch === params.targetBranch) {
    await assertTrackedWorkingTreeClean(
      params.targetRepoPath,
      params.targetBranch,
      'Target repository',
    );
    return {
      worktreePath: params.targetRepoPath,
      isTemporary: false,
      cleanup: async () => undefined,
    };
  }

  await fsp.mkdir(params.worktreesDir, { recursive: true });
  const suffix = crypto.randomBytes(4).toString('hex');
  const tempWorktreePath = path.join(
    params.worktreesDir,
    `.${params.prefix}-${params.slug}-${suffix}`,
  );
  await runGit(params.targetRepoPath, ['worktree', 'prune'], { allowFailure: true });
  await runGit(params.targetRepoPath, ['worktree', 'add', tempWorktreePath, params.targetBranch]);

  return {
    worktreePath: tempWorktreePath,
    isTemporary: true,
    cleanup: async () => {
      await runGit(
        params.targetRepoPath,
        ['worktree', 'remove', '--force', tempWorktreePath],
        { allowFailure: true },
      );
      await fsp.rm(tempWorktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(params.targetRepoPath, ['worktree', 'prune'], { allowFailure: true });
    },
  };
}

async function resolveMergeTargetBranch(
  targetRepoPath: string,
  task: { readonly codeTargetBranch?: string; readonly codeBaseRef?: string },
): Promise<string | undefined> {
  if (task.codeTargetBranch?.trim()) {
    return validateBranchRefName(task.codeTargetBranch.trim(), 'codeTargetBranch');
  }
  if (task.codeBaseRef?.trim()) {
    const ref = task.codeBaseRef.trim();
    if (await getRefSha(targetRepoPath, `refs/heads/${ref}`)) {
      return ref;
    }
    // Detached commit SHA, tag, or remote-tracking ref -> keep output on `specovo/<slug>`.
    return undefined;
  }
  const currentBranch = await getSymbolicHeadBranch(targetRepoPath);
  return currentBranch ?? undefined;
}

async function detectArchivedChangePath(
  worktreePath: string,
  slug: string,
): Promise<string | undefined> {
  const { specRootPath, relPrefix } = await resolveSpecTreeRoot(worktreePath);
  const archiveDir = path.join(specRootPath, 'changes', 'archive');
  let entries;
  try {
    entries = await fsp.readdir(archiveDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const suffixPattern = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-\\d+)?$`);
  const matches = entries
    .filter((entry) => entry.isDirectory() && suffixPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const latest = matches.at(-1);
  if (!latest) {
    return undefined;
  }
  return relPrefix ? `${relPrefix}/changes/archive/${latest}` : `changes/archive/${latest}`;
}

/**
 * Implements single-repository serialized merging (`specovo/<slug>` onto `codeTargetBranch`
 * via `--no-ff`, carrying both project code and `<repo>/spec/` atomically) and `Maintainer`-only
 * single-repository `git revert -m 1 <codeCommitSha>`.
 */
export class SingleRepoMerger {
  public readonly worktreeManager: SingleWorktreeManager;
  public readonly projectMutex: KeyedAsyncMutex;

  public constructor(options?: {
    specovoHome?: string;
    store?: SpecovoStore;
    worktreeManager?: SingleWorktreeManager;
    projectMutex?: KeyedAsyncMutex;
  }) {
    this.worktreeManager =
      options?.worktreeManager ??
      new SingleWorktreeManager({
        specovoHome: options?.specovoHome,
        store: options?.store,
      });
    this.projectMutex = options?.projectMutex ?? new KeyedAsyncMutex();
  }

  /**
   * Executes the per-project mutex-serialized single-repository merge:
   * 1. Verifies `Maintainer` Feishu ID & Outcome Acceptance approval;
   * 2. When `codeTargetBranch` is set and has advanced since branching, pulls latest
   *    `codeTargetBranch` into `projects/<project>/worktrees/<slug>/` (invoking `reconcileCode`
   *    if provided or aborting cleanly on Git conflicts);
   * 3. Advances `codeTargetBranch` in `project.repoPath` via non-force `--no-ff` merge commit
   *    (reusing primary checkout when already on `codeTargetBranch` and tracked-clean, or using
   *    a temporary merge worktree when primary checkout is on another branch; preserving
   *    `specovo/<slug>` when `codeTargetBranch` is omitted for detached refs);
   * 4. Records `codeCommitSha` in `projects/<project>/state/<slug>.jsonc` and optionally tears
   *    down `projects/<project>/worktrees/<slug>/`.
   */
  public async mergeAcceptedTask(options: MergeAcceptedTaskOptions): Promise<PairedMergeResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    assertVerifiedMaintainer(project, maintainerId, 'Outcome Acceptance single-repo merge');
    resolveVerifiedGate2Approver(project, task, maintainerId);

    return this.projectMutex.runExclusive(project.name, async () => {
      const targetRepoPath = path.resolve(project.repoPath);
      const worktreePath = this.worktreeManager.getWorktreePath(project.name, task.slug);

      if (!(await isGitRepository(worktreePath))) {
        throw new WorktreeError(
          'WORKTREE_ERROR',
          `Workflow worktree "${worktreePath}" does not exist for "${task.slug}".`,
        );
      }

      const dirtyStatus = await runGit(worktreePath, ['status', '--porcelain']);
      if (dirtyStatus.stdout.trim().length > 0) {
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          `Workflow worktree "${worktreePath}" has uncommitted changes prior to merge:\n${dirtyStatus.stdout.trim()}`,
        );
      }

      const branchName =
        task.branch ?? task.codeBranch ?? this.worktreeManager.getBranchName(task.slug);
      const codeTargetBranch = await resolveMergeTargetBranch(targetRepoPath, task);
      const archiveRelativePath = await detectArchivedChangePath(worktreePath, task.slug);

      let reconciledCode = false;

      if (codeTargetBranch) {
        const preWorktreeSha = await getRefSha(worktreePath, 'HEAD');
        if (!preWorktreeSha) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Unable to resolve HEAD commit in workflow worktree "${worktreePath}".`,
          );
        }

        const latestBaseSha = await getRefSha(targetRepoPath, `refs/heads/${codeTargetBranch}`);
        if (!latestBaseSha) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Target repository branch "${codeTargetBranch}" ref not found.`,
          );
        }

        const mergeBaseSha = await getMergeBase(
          worktreePath,
          'HEAD',
          `refs/heads/${codeTargetBranch}`,
        );
        const baseBranchAdvanced = mergeBaseSha !== latestBaseSha;
        let hasGitConflicts = false;
        let conflictedFiles: string[] = [];

        if (baseBranchAdvanced) {
          const mergeRes = await runGit(
            worktreePath,
            ['merge', '--no-edit', `refs/heads/${codeTargetBranch}`],
            { allowFailure: true },
          );
          conflictedFiles = await listUnmergedFiles(worktreePath);
          hasGitConflicts = mergeRes.exitCode !== 0 || conflictedFiles.length > 0;
        }

        if (hasGitConflicts && !options.reconcileCode) {
          await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
          await resetBranchAndWorktreeToSha(worktreePath, preWorktreeSha);
          throw new ExecutionError(
            'CODE_RECONCILIATION_FAILED',
            `Target branch "${codeTargetBranch}" conflicted with "${task.slug}" (${conflictedFiles.join(', ')}) and no reconciliation handler was provided.`,
          );
        }

        if ((baseBranchAdvanced || hasGitConflicts) && options.reconcileCode) {
          let reconOutcome;
          try {
            reconOutcome = await options.reconcileCode({
              project,
              task,
              worktreePath,
              specWorktreePath: worktreePath,
              codeWorktreePath: worktreePath,
              targetBranch: codeTargetBranch,
              previousMergeBaseSha: mergeBaseSha,
              latestBaseSha,
              baseBranchAdvanced,
              hasGitConflicts,
              conflictedFiles,
              archiveRelativePath,
            });
          } catch (err) {
            await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
            await resetBranchAndWorktreeToSha(worktreePath, preWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Merge reconciliation threw an error for "${task.slug}": ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }

          if (!reconOutcome.resolved || !reconOutcome.verifiedByReviewer) {
            await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
            await resetBranchAndWorktreeToSha(worktreePath, preWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Merge reconciliation did not pass verification for "${task.slug}" (${reconOutcome.summary ?? 'unverified'}).`,
            );
          }

          const filesWithConflictMarkers: string[] = [];
          for (const relConflict of conflictedFiles) {
            const fullConflictPath = assertWithinBoundary(
              path.join(worktreePath, ...relConflict.split('/')),
              worktreePath,
              'conflictedFilePath',
            );
            try {
              const fileText = await fsp.readFile(fullConflictPath, 'utf8');
              if (
                /^<{7}\s/m.test(fileText) &&
                /^={7}$/m.test(fileText) &&
                /^>{7}\s/m.test(fileText)
              ) {
                filesWithConflictMarkers.push(relConflict);
              }
            } catch {
              // File may have been intentionally deleted during conflict resolution.
            }
          }

          if (filesWithConflictMarkers.length > 0) {
            await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
            await resetBranchAndWorktreeToSha(worktreePath, preWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Unresolved Git conflict markers remain after reconciliation: ${filesWithConflictMarkers.join(', ')}`,
            );
          }

          const postReconStatus = await runGit(worktreePath, ['status', '--porcelain']);
          const mergeStillOpen = await isMergeInProgress(worktreePath);
          if (postReconStatus.stdout.trim().length > 0 || mergeStillOpen) {
            await runGit(worktreePath, ['add', '-A']);
            const remainingConflicts = await listUnmergedFiles(worktreePath);
            if (remainingConflicts.length > 0) {
              await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
              await resetBranchAndWorktreeToSha(worktreePath, preWorktreeSha);
              throw new ExecutionError(
                'CODE_RECONCILIATION_FAILED',
                `Unresolved Git conflict entries remain after reconciliation: ${remainingConflicts.join(', ')}`,
              );
            }
            const stagedCheck = await runGit(worktreePath, ['status', '--porcelain']);
            if (
              stagedCheck.stdout.trim().length > 0 ||
              (await isMergeInProgress(worktreePath))
            ) {
              await runGit(worktreePath, [
                'commit',
                '--no-edit',
                '-m',
                `Reconcile ${task.slug} with ${codeTargetBranch}`,
              ]);
            }
          }

          reconciledCode = true;
        }
      }

      let codeCommitSha: string | undefined;

      if (codeTargetBranch) {
        const mergeHandle = await acquireBranchCheckoutHandle({
          targetRepoPath,
          targetBranch: codeTargetBranch,
          worktreesDir: this.worktreeManager.getProjectWorktreesDir(project.name),
          prefix: 'merge',
          slug: task.slug,
        });
        const prevTargetSha = await getRefSha(
          targetRepoPath,
          `refs/heads/${codeTargetBranch}`,
        );
        try {
          await runGit(mergeHandle.worktreePath, [
            'merge',
            '--no-ff',
            '-m',
            `Merge change ${task.slug}`,
            branchName,
          ]);
          codeCommitSha = (await getRefSha(mergeHandle.worktreePath, 'HEAD')) ?? undefined;
          if (!codeCommitSha) {
            throw new Error('Missing HEAD commit SHA after target repository merge.');
          }
        } catch (err) {
          await runGit(mergeHandle.worktreePath, ['merge', '--abort'], {
            allowFailure: true,
          });
          if (prevTargetSha) {
            await resetBranchAndWorktreeToSha(
              mergeHandle.worktreePath,
              prevTargetSha,
              codeTargetBranch,
            );
          }
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Single-repository merge failed for "${task.slug}": ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        } finally {
          await mergeHandle.cleanup();
        }
      } else {
        // Detached commit/tag base: preserve the verified output branch `specovo/<slug>`.
        codeCommitSha = (await getRefSha(worktreePath, 'HEAD')) ?? undefined;
      }

      if (!codeCommitSha) {
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          `Failed to resolve merged commit SHA for "${task.slug}".`,
        );
      }

      const workflowStatePath = this.worktreeManager.paths.workflowStatePath(
        project.name,
        task.slug,
      );
      if (
        fs.existsSync(workflowStatePath) &&
        fs.existsSync(this.worktreeManager.paths.configPath)
      ) {
        this.worktreeManager.store.updateWorkflowState(project.name, task.slug, (current) => ({
          ...current,
          stage: 'merged',
          branch: branchName,
          ...(codeTargetBranch ? { codeTargetBranch } : {}),
          codeCommitSha,
          updatedAt: new Date().toISOString(),
        }));
      }

      if (options.onMerged) {
        await options.onMerged({
          projectId: project.name,
          slug: task.slug,
          codeCommitSha,
          specCommitSha: codeCommitSha,
          archiveRelativePath,
        });
      }

      if (options.cleanupWorktreesOnMerge) {
        await this.worktreeManager.teardownWorktree({
          project,
          slug: task.slug,
          deleteBranch: true,
          preserveBranch: !codeTargetBranch,
        });
      }

      return {
        status: 'merged',
        codeCommitSha,
        specCommitSha: codeCommitSha,
        ...(archiveRelativePath ? { archiveRelativePath } : {}),
        reconciledCode,
      };
    });
  }

  /**
   * Executes `Maintainer`-only single-repository `git revert -m 1 <codeCommitSha>` (reverting
   * both code and `<repo>/spec/` atomically in one commit via direct checkout or temporary
   * revert worktree when primary checkout is on another branch), aborting cleanly on conflict.
   */
  public async revertMergedTask(
    options: RevertMergedTaskOptions,
  ): Promise<PairedRevertResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    assertVerifiedMaintainer(project, maintainerId, 'single-repository git revert');

    if (task.project !== project.name) {
      throw new ExecutionError(
        'PAIRED_MERGE_FAILED',
        `Workflow "${task.slug}" belongs to project "${task.project}", not "${project.name}".`,
      );
    }

    const commitToRevert = task.codeCommitSha ?? task.specCommitSha;
    if (!commitToRevert) {
      throw new ExecutionError(
        'PAIRED_MERGE_FAILED',
        `Workflow "${task.slug}" does not have a recorded codeCommitSha to revert.`,
      );
    }

    return this.projectMutex.runExclusive(project.name, async () => {
      const targetRepoPath = path.resolve(project.repoPath);

      let revertBranch: string | undefined;
      if (
        task.codeTargetBranch?.trim() &&
        (await branchExists(targetRepoPath, task.codeTargetBranch.trim()))
      ) {
        revertBranch = task.codeTargetBranch.trim();
      } else if (
        task.branch?.trim() &&
        (await branchExists(targetRepoPath, task.branch.trim()))
      ) {
        revertBranch = task.branch.trim();
      } else if (
        task.codeBranch?.trim() &&
        (await branchExists(targetRepoPath, task.codeBranch.trim()))
      ) {
        revertBranch = task.codeBranch.trim();
      } else {
        const currentBranch = await getSymbolicHeadBranch(targetRepoPath);
        if (currentBranch) {
          revertBranch = currentBranch;
        }
      }

      if (!revertBranch) {
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          `Unable to determine target branch in target repository to revert "${task.slug}".`,
        );
      }

      const revertHandle = await acquireBranchCheckoutHandle({
        targetRepoPath,
        targetBranch: revertBranch,
        worktreesDir: this.worktreeManager.getProjectWorktreesDir(project.name),
        prefix: 'revert',
        slug: task.slug,
      });

      try {
        const parents = await getCommitParents(revertHandle.worktreePath, commitToRevert);
        const revertArgs =
          parents.length >= 2
            ? ['revert', '--no-commit', '-m', '1', commitToRevert]
            : ['revert', '--no-commit', commitToRevert];

        const stageRes = await runGit(revertHandle.worktreePath, revertArgs, {
          allowFailure: true,
        });
        const unmerged = await listUnmergedFiles(revertHandle.worktreePath);
        if (stageRes.exitCode !== 0 || unmerged.length > 0) {
          await abortOrCleanStagedRevert(revertHandle.worktreePath);
          return {
            status: 'aborted_on_conflict',
            conflictRepo: 'code',
            conflictDetails:
              stageRes.stderr.trim() ||
              `Conflicting files in target repository: ${unmerged.join(', ')}`,
          };
        }

        await runGit(revertHandle.worktreePath, [
          'commit',
          '--allow-empty',
          '-m',
          `Revert change ${task.slug} (${commitToRevert})`,
        ]);
        const codeRevertCommitSha = await getRefSha(revertHandle.worktreePath, 'HEAD');
        if (!codeRevertCommitSha) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            'Failed to resolve revert commit SHA in target repository.',
          );
        }

        const workflowStatePath = this.worktreeManager.paths.workflowStatePath(
          project.name,
          task.slug,
        );
        if (
          fs.existsSync(workflowStatePath) &&
          fs.existsSync(this.worktreeManager.paths.configPath)
        ) {
          this.worktreeManager.store.updateWorkflowState(project.name, task.slug, (current) => ({
            ...current,
            stage: 'reverted',
            revertCodeCommitSha: codeRevertCommitSha,
            updatedAt: new Date().toISOString(),
          }));
        }

        if (options.onReverted) {
          await options.onReverted({
            projectId: project.name,
            slug: task.slug,
            codeRevertCommitSha,
            specRevertCommitSha: codeRevertCommitSha,
          });
        }

        return {
          status: 'reverted',
          codeRevertCommitSha,
          specRevertCommitSha: codeRevertCommitSha,
        };
      } finally {
        await revertHandle.cleanup();
      }
    });
  }
}

/** @deprecated Alias of `SingleRepoMerger` retained for Phase-4 wiring. */
export const SpecFirstMerger = SingleRepoMerger;
/** @deprecated Alias of `SingleRepoMerger` retained for Phase-4 wiring. */
export type SpecFirstMerger = SingleRepoMerger;

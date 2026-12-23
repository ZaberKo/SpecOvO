import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SpecovoStore } from '../storage/index.js';
import { assertVerifiedMaintainer, resolveVerifiedGate2Approver } from './auth-guard.js';
import {
  assertPrimaryCheckoutPinned,
  branchExists,
  getCommitParents,
  getMergeBase,
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from './git.js';
import { enforcePreSyncSpecGuard } from './pre-sync-guard.js';
import { assertWithinBoundary, validateBranchRefName, validateSafeIdentifier } from './security.js';
import {
  findLatestArchivedChangeFolder,
  runSpecSyncInWorktree,
  verifyPostSpecSyncIntegrity,
} from './spec-sync.js';
import {
  ExecutionError,
  type MergeAcceptedTaskOptions,
  type PairedMergeResult,
  type PairedRevertResult,
  type RevertMergedTaskOptions,
  WorktreeError,
} from './types.js';
import {
  DualWorktreeManager,
  SPEC_REPO_BRANCH,
  resolveSpecTreeRoot,
} from './worktree-manager.js';

/**
 * Per-key FIFO asynchronous mutex ensuring lock-free parallel workflow development
 * across worktrees while strictly serializing Gate-2 merges and paired reverts per project.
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
      'Target Code Repo',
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
    const branch = validateBranchRefName(task.codeTargetBranch.trim(), 'codeTargetBranch');
    return branch;
  }
  if (task.codeBaseRef?.trim()) {
    const ref = task.codeBaseRef.trim();
    if (await getRefSha(targetRepoPath, `refs/heads/${ref}`)) {
      return ref;
    }
    // Detached commit SHA, tag, or remote-tracking ref -> keep output on `specovo/code/<slug>`.
    return undefined;
  }
  const currentBranch = await getSymbolicHeadBranch(targetRepoPath);
  return currentBranch ?? undefined;
}

/**
 * Implements `Spec`-first serialized Gate-2 merging (single-trunk `Spec Repo` `main` paired with
 * per-workflow `Target Code Repo` target branch or detached branch preservation) and
 * `Maintainer`-only one-click paired `git revert`.
 */
export class SpecFirstMerger {
  public readonly worktreeManager: DualWorktreeManager;
  public readonly projectMutex: KeyedAsyncMutex;

  public constructor(options?: {
    specovoHome?: string;
    store?: SpecovoStore;
    worktreeManager?: DualWorktreeManager;
    projectMutex?: KeyedAsyncMutex;
  }) {
    this.worktreeManager =
      options?.worktreeManager ??
      new DualWorktreeManager({
        specovoHome: options?.specovoHome,
        store: options?.store,
      });
    this.projectMutex = options?.projectMutex ?? new KeyedAsyncMutex();
  }

  /**
   * Executes the per-project mutex-serialized Gate-2 merge:
   * 1. Verifies `Maintainer` Feishu ID & Gate-2 approval;
   * 2. Verifies pre-sync baseline `spec/` immutability, pulls latest `Spec Repo` `main` into `Spec worktree`,
   *    and verifies/runs `spec-sync` (pausing for `Maintainer` arbitration on genuine rule contradictions);
   * 3. When `Code worktree` exists and a local `codeTargetBranch` applies, merges latest `codeTargetBranch`
   *    into `Code worktree`, invoking `Coder` + fresh `Reviewer` reconciliation whenever `codeTargetBranch`
   *    advanced since branching or Git conflicts occur;
   * 4. Advances `Spec Repo` `main` and `Target Code Repo` `codeTargetBranch` via non-force merge commits
   *    (`--no-ff`, using a temporary merge worktree when primary checkout is on another branch) in a single
   *    atomic paired transaction — or records `specovo/code/<slug>` tip when detached.
   */
  public async mergeAcceptedTask(options: MergeAcceptedTaskOptions): Promise<PairedMergeResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    // Deterministic backend Maintainer & Gate-2 verification before acquiring project lock.
    assertVerifiedMaintainer(project, maintainerId, 'Gate-2 Spec-first merge');
    resolveVerifiedGate2Approver(project, task, maintainerId);

    return this.projectMutex.runExclusive(project.name, async () => {
      const specRepoPath = this.worktreeManager.getSpecRepoPath(project.name);
      const targetRepoPath = path.resolve(project.repoPath);

      const specWorktreePath = task.specWorktreePath
        ? assertWithinBoundary(
            task.specWorktreePath,
            this.worktreeManager.getTaskWorktreeRoot(project.name, task.slug),
            'task.specWorktreePath',
          )
        : this.worktreeManager.getSpecWorktreePath(project.name, task.slug);

      const candidateCodeWorktreePath = task.codeWorktreePath
        ? assertWithinBoundary(
            task.codeWorktreePath,
            this.worktreeManager.getTaskWorktreeRoot(project.name, task.slug),
            'task.codeWorktreePath',
          )
        : this.worktreeManager.getCodeWorktreePath(project.name, task.slug);

      const hasCodeWorktree = await isGitRepository(candidateCodeWorktreePath);
      const codeTargetBranch = hasCodeWorktree
        ? await resolveMergeTargetBranch(targetRepoPath, task)
        : undefined;

      await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');

      // Detect whether `Orchestrator` already completed semantic `workflow/spec-sync/SKILL.md`
      // on `specovo/spec/<slug>` (archiving `changes/<slug>` into `changes/archive/*` and committing).
      const { specRootPath } = await resolveSpecTreeRoot(specWorktreePath);
      const activeChangeDir = assertWithinBoundary(
        path.join(specRootPath, 'changes', task.slug),
        path.join(specRootPath, 'changes'),
        'changeDir',
      );
      let hasActiveChangeDir = false;
      try {
        await fsp.access(activeChangeDir);
        hasActiveChangeDir = true;
      } catch {
        hasActiveChangeDir = false;
      }
      const existingArchivedFolder = !hasActiveChangeDir
        ? await findLatestArchivedChangeFolder(specWorktreePath, task.slug)
        : null;
      const isPreSyncedByOrchestrator = !hasActiveChangeDir && existingArchivedFolder !== null;

      if (isPreSyncedByOrchestrator) {
        const preSyncStatus = await runGit(specWorktreePath, ['status', '--porcelain']);
        if (preSyncStatus.stdout.trim().length > 0) {
          throw new ExecutionError(
            'SPEC_SYNC_INVALID',
            `Spec worktree "${specWorktreePath}" has uncommitted post-sync changes for "${task.slug}".`,
          );
        }
      } else {
        // Guard against any pre-sync mutation to living `spec/` inside `Spec worktree` prior to sync.
        await enforcePreSyncSpecGuard({
          specWorktreePath,
          baseBranch: SPEC_REPO_BRANCH,
        });

        // Commit any staged/unstaged changes inside `changes/<slug>/` on `specovo/spec/<slug>` before pulling `main`.
        const preSyncStatus = await runGit(specWorktreePath, ['status', '--porcelain']);
        if (preSyncStatus.stdout.trim().length > 0) {
          await runGit(specWorktreePath, ['add', '-A']);
          await enforcePreSyncSpecGuard({
            specWorktreePath,
            baseBranch: SPEC_REPO_BRANCH,
          });
          const remainingStatus = await runGit(specWorktreePath, ['status', '--porcelain']);
          if (remainingStatus.stdout.trim().length > 0) {
            await runGit(specWorktreePath, [
              'commit',
              '-m',
              `Finalize change package ${task.slug} prior to spec-sync`,
            ]);
          }
        }
      }

      const preSpecWorktreeSha = await getRefSha(specWorktreePath, 'HEAD');
      if (!preSpecWorktreeSha) {
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          `Unable to resolve HEAD commit in Spec worktree "${specWorktreePath}".`,
        );
      }

      // Step 1: Pull latest `Spec Repo` `main` into `Spec worktree`, then either verify
      // `Orchestrator`'s pre-synced semantic merge or run programmatic `spec-sync` + verification.
      const specMergeBaseSha = await getMergeBase(specWorktreePath, 'HEAD', SPEC_REPO_BRANCH);
      const latestSpecBaseSha = await getRefSha(specRepoPath, `refs/heads/${SPEC_REPO_BRANCH}`);
      if (!latestSpecBaseSha) {
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          `Spec Repo trunk branch "${SPEC_REPO_BRANCH}" ref not found.`,
        );
      }

      if (specMergeBaseSha !== latestSpecBaseSha) {
        const specPullRes = await runGit(
          specWorktreePath,
          ['merge', '--no-edit', SPEC_REPO_BRANCH],
          { allowFailure: true },
        );
        if (specPullRes.exitCode !== 0) {
          const conflicts = await listUnmergedFiles(specWorktreePath);
          await runGit(specWorktreePath, ['merge', '--abort'], { allowFailure: true });
          await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
          return {
            status: 'paused_for_arbitration',
            reconciledCode: false,
            contradictions: [
              {
                capabilityPath: conflicts[0] ?? 'spec/',
                requirementHeading: 'Git Merge Conflict',
                reason: `Git merge conflict pulling latest Spec "${SPEC_REPO_BRANCH}" into Spec worktree: ${conflicts.join(', ')}`,
                baselineSummary: latestSpecBaseSha,
                deltaSummary: preSpecWorktreeSha,
              },
            ],
          };
        }
      }

      let archiveRelativePath: string;
      if (isPreSyncedByOrchestrator) {
        const integrity = await verifyPostSpecSyncIntegrity({
          specWorktreePath,
          slug: task.slug,
          requireAllTasksChecked: options.requireAllTasksChecked,
        });
        archiveRelativePath = integrity.archiveRelativePath;
      } else {
        const syncResult = await runSpecSyncInWorktree({
          specWorktreePath,
          slug: task.slug,
          baseBranch: SPEC_REPO_BRANCH,
          mergeBaseSha: specMergeBaseSha,
          now: options.now,
          requireAllTasksChecked: options.requireAllTasksChecked,
        });

        if (syncResult.contradictions.length > 0) {
          await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
          return {
            status: 'paused_for_arbitration',
            reconciledCode: false,
            contradictions: syncResult.contradictions,
          };
        }

        const integrity = await verifyPostSpecSyncIntegrity({
          specWorktreePath,
          slug: task.slug,
          requireAllTasksChecked: options.requireAllTasksChecked,
        });
        archiveRelativePath = integrity.archiveRelativePath;
      }

      // Step 2: When `codeTargetBranch` is set, merge latest `codeTargetBranch` into `Code worktree`
      // and reconcile via `Coder` + fresh `Reviewer` if advanced or conflicted.
      let reconciledCode = false;
      let preCodeWorktreeSha: string | null = null;

      if (hasCodeWorktree && codeTargetBranch) {
        preCodeWorktreeSha = await getRefSha(candidateCodeWorktreePath, 'HEAD');
        if (!preCodeWorktreeSha) {
          await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Unable to resolve HEAD commit in Code worktree "${candidateCodeWorktreePath}".`,
          );
        }

        const latestCodeBaseSha = await getRefSha(
          targetRepoPath,
          `refs/heads/${codeTargetBranch}`,
        );
        if (!latestCodeBaseSha) {
          await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Target Code Repo branch "${codeTargetBranch}" ref not found.`,
          );
        }

        const codeMergeBaseSha = await getMergeBase(
          candidateCodeWorktreePath,
          'HEAD',
          `refs/heads/${codeTargetBranch}`,
        );
        const baseBranchAdvanced = codeMergeBaseSha !== latestCodeBaseSha;
        let hasGitConflicts = false;
        let conflictedFiles: string[] = [];

        if (baseBranchAdvanced) {
          const codeMergeRes = await runGit(
            candidateCodeWorktreePath,
            ['merge', '--no-edit', `refs/heads/${codeTargetBranch}`],
            { allowFailure: true },
          );
          conflictedFiles = await listUnmergedFiles(candidateCodeWorktreePath);
          hasGitConflicts = codeMergeRes.exitCode !== 0 || conflictedFiles.length > 0;
        }

        if (baseBranchAdvanced || hasGitConflicts) {
          if (!options.reconcileCode) {
            await runGit(candidateCodeWorktreePath, ['merge', '--abort'], {
              allowFailure: true,
            });
            await resetBranchAndWorktreeToSha(candidateCodeWorktreePath, preCodeWorktreeSha);
            await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Code target branch "${codeTargetBranch}" advanced (conflicts=${hasGitConflicts}), requiring Coder+Reviewer reconciliation before merge.`,
            );
          }

          let reconOutcome;
          try {
            reconOutcome = await options.reconcileCode({
              project,
              task,
              specWorktreePath,
              codeWorktreePath: candidateCodeWorktreePath,
              targetBranch: codeTargetBranch,
              previousMergeBaseSha: codeMergeBaseSha,
              latestBaseSha: latestCodeBaseSha,
              baseBranchAdvanced,
              hasGitConflicts,
              conflictedFiles,
              archiveRelativePath,
            });
          } catch (err) {
            await runGit(candidateCodeWorktreePath, ['merge', '--abort'], {
              allowFailure: true,
            });
            await resetBranchAndWorktreeToSha(candidateCodeWorktreePath, preCodeWorktreeSha);
            await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Coder+Reviewer merge reconciliation threw an error for "${task.slug}": ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }

          if (!reconOutcome.resolved || !reconOutcome.verifiedByReviewer) {
            await runGit(candidateCodeWorktreePath, ['merge', '--abort'], {
              allowFailure: true,
            });
            await resetBranchAndWorktreeToSha(candidateCodeWorktreePath, preCodeWorktreeSha);
            await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Coder+Reviewer reconciliation did not pass verification for "${task.slug}" (${reconOutcome.summary ?? 'unverified'}).`,
            );
          }

          // Verify previously conflicted files no longer contain raw Git conflict markers before staging.
          const filesWithConflictMarkers: string[] = [];
          for (const relConflict of conflictedFiles) {
            const fullConflictPath = assertWithinBoundary(
              path.join(candidateCodeWorktreePath, ...relConflict.split('/')),
              candidateCodeWorktreePath,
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
              // File may have been intentionally deleted as the conflict resolution.
            }
          }

          if (filesWithConflictMarkers.length > 0) {
            await runGit(candidateCodeWorktreePath, ['merge', '--abort'], {
              allowFailure: true,
            });
            await resetBranchAndWorktreeToSha(candidateCodeWorktreePath, preCodeWorktreeSha);
            await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
            throw new ExecutionError(
              'CODE_RECONCILIATION_FAILED',
              `Unresolved Git conflict markers remain after reconciliation: ${filesWithConflictMarkers.join(', ')}`,
            );
          }

          const postReconStatus = await runGit(candidateCodeWorktreePath, [
            'status',
            '--porcelain',
          ]);
          const mergeStillOpen = await isMergeInProgress(candidateCodeWorktreePath);
          if (postReconStatus.stdout.trim().length > 0 || mergeStillOpen) {
            await runGit(candidateCodeWorktreePath, ['add', '-A']);
            const remainingConflicts = await listUnmergedFiles(candidateCodeWorktreePath);
            if (remainingConflicts.length > 0) {
              await runGit(candidateCodeWorktreePath, ['merge', '--abort'], {
                allowFailure: true,
              });
              await resetBranchAndWorktreeToSha(candidateCodeWorktreePath, preCodeWorktreeSha);
              await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
              throw new ExecutionError(
                'CODE_RECONCILIATION_FAILED',
                `Unresolved Git conflict entries remain after reconciliation: ${remainingConflicts.join(', ')}`,
              );
            }
            const stagedCheck = await runGit(candidateCodeWorktreePath, [
              'status',
              '--porcelain',
            ]);
            if (
              stagedCheck.stdout.trim().length > 0 ||
              (await isMergeInProgress(candidateCodeWorktreePath))
            ) {
              await runGit(candidateCodeWorktreePath, [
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

      // Step 3: Advance `Spec Repo` `main` and `Target Code Repo` `codeTargetBranch` (or preserve detached branch) atomically.
      await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');

      let codeMergeHandle: BranchCheckoutHandle | undefined;
      if (hasCodeWorktree && codeTargetBranch) {
        codeMergeHandle = await acquireBranchCheckoutHandle({
          targetRepoPath,
          targetBranch: codeTargetBranch,
          worktreesDir: this.worktreeManager.getProjectWorktreesDir(project.name),
          prefix: 'merge',
          slug: task.slug,
        });
      }

      const prevSpecBaseSha = await getRefSha(specRepoPath, `refs/heads/${SPEC_REPO_BRANCH}`);
      const prevCodeBaseSha =
        hasCodeWorktree && codeTargetBranch
          ? await getRefSha(targetRepoPath, `refs/heads/${codeTargetBranch}`)
          : null;

      if (!prevSpecBaseSha || (hasCodeWorktree && codeTargetBranch && !prevCodeBaseSha)) {
        await codeMergeHandle?.cleanup();
        await resetBranchAndWorktreeToSha(specWorktreePath, preSpecWorktreeSha);
        throw new ExecutionError(
          'PAIRED_MERGE_FAILED',
          'Unable to snapshot pre-merge branch SHAs before atomic paired merge.',
        );
      }

      const specBranchName =
        task.specBranch ?? this.worktreeManager.getSpecBranchName(task.slug);
      const codeBranchName =
        task.codeBranch ?? this.worktreeManager.getCodeBranchName(task.slug);

      let specCommitSha: string | undefined;
      let codeCommitSha: string | undefined;

      try {
        await runGit(specRepoPath, [
          'merge',
          '--no-ff',
          '-m',
          `Merge spec change ${task.slug}`,
          specBranchName,
        ]);
        specCommitSha = (await getRefSha(specRepoPath, 'HEAD')) ?? undefined;
        if (!specCommitSha) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Failed to resolve Spec merge commit SHA on "${SPEC_REPO_BRANCH}".`,
          );
        }

        if (hasCodeWorktree) {
          if (codeTargetBranch && codeMergeHandle) {
            try {
              await runGit(codeMergeHandle.worktreePath, [
                'merge',
                '--no-ff',
                '-m',
                `Merge code change ${task.slug}`,
                codeBranchName,
              ]);
              codeCommitSha = (await getRefSha(codeMergeHandle.worktreePath, 'HEAD')) ?? undefined;
              if (!codeCommitSha) {
                throw new Error('Missing HEAD commit SHA after Target Code Repo merge.');
              }
            } catch (err) {
              await runGit(codeMergeHandle.worktreePath, ['merge', '--abort'], {
                allowFailure: true,
              });
              if (prevCodeBaseSha) {
                await resetBranchAndWorktreeToSha(
                  codeMergeHandle.worktreePath,
                  prevCodeBaseSha,
                  codeTargetBranch,
                );
              }
              await resetBranchAndWorktreeToSha(specRepoPath, prevSpecBaseSha, SPEC_REPO_BRANCH);
              throw new ExecutionError(
                'PAIRED_MERGE_FAILED',
                `Atomic paired merge aborted because Target Code Repo merge failed: ${err instanceof Error ? err.message : String(err)}`,
                { cause: err },
              );
            }
          } else {
            // Detached commit/tag base: preserve the verified output branch `specovo/code/<slug>`.
            codeCommitSha = (await getRefSha(candidateCodeWorktreePath, 'HEAD')) ?? undefined;
          }
        }
      } finally {
        await codeMergeHandle?.cleanup();
      }

      // Persist paired commit SHAs to `projects/<project>/state/<slug>.jsonc` when workflow state exists.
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
          ...(codeTargetBranch ? { codeTargetBranch } : {}),
          specCommitSha,
          ...(codeCommitSha ? { codeCommitSha } : {}),
          updatedAt: new Date().toISOString(),
        }));
      }

      if (options.onMerged) {
        await options.onMerged({
          projectId: project.name,
          slug: task.slug,
          specCommitSha,
          codeCommitSha,
          archiveRelativePath,
        });
      }

      if (options.cleanupWorktreesOnMerge) {
        await this.worktreeManager.teardownTaskWorktrees({
          project,
          slug: task.slug,
          deleteBranches: true,
          preserveCodeBranch: hasCodeWorktree && !codeTargetBranch,
        });
      }

      return {
        status: 'merged',
        specCommitSha,
        codeCommitSha,
        archiveRelativePath,
        reconciledCode,
      };
    });
  }

  /**
   * Executes `Maintainer`-only one-click paired `git revert` on `codeCommitSha` and `specCommitSha`:
   * tests both reverts cleanly via `--no-commit` under the per-project mutex first (using a temporary
   * revert worktree if `Target Code Repo` primary checkout is currently on another branch), and aborts
   * BOTH repositories completely untouched if subsequent commits conflict on either branch.
   */
  public async revertMergedTask(
    options: RevertMergedTaskOptions,
  ): Promise<PairedRevertResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    assertVerifiedMaintainer(project, maintainerId, 'one-click paired git revert');

    if (task.project !== project.name) {
      throw new ExecutionError(
        'PAIRED_MERGE_FAILED',
        `Workflow "${task.slug}" belongs to project "${task.project}", not "${project.name}".`,
      );
    }
    if (!task.specCommitSha) {
      throw new ExecutionError(
        'PAIRED_MERGE_FAILED',
        `Workflow "${task.slug}" does not have a recorded specCommitSha to revert.`,
      );
    }

    return this.projectMutex.runExclusive(project.name, async () => {
      const specRepoPath = this.worktreeManager.getSpecRepoPath(project.name);
      const targetRepoPath = path.resolve(project.repoPath);
      const hasCodeCommit = Boolean(task.codeCommitSha);

      await assertPrimaryCheckoutPinned(specRepoPath, SPEC_REPO_BRANCH, 'Spec Repo');

      let codeRevertBranch: string | undefined;
      if (hasCodeCommit) {
        if (task.codeTargetBranch?.trim() && (await branchExists(targetRepoPath, task.codeTargetBranch.trim()))) {
          codeRevertBranch = task.codeTargetBranch.trim();
        } else if (task.codeBranch?.trim() && (await branchExists(targetRepoPath, task.codeBranch.trim()))) {
          codeRevertBranch = task.codeBranch.trim();
        } else {
          const currentBranch = await getSymbolicHeadBranch(targetRepoPath);
          if (currentBranch) {
            codeRevertBranch = currentBranch;
          }
        }
        if (!codeRevertBranch) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            `Unable to determine target branch in Target Code Repo to revert "${task.slug}".`,
          );
        }
      }

      let codeRevertHandle: BranchCheckoutHandle | undefined;
      if (hasCodeCommit && codeRevertBranch) {
        codeRevertHandle = await acquireBranchCheckoutHandle({
          targetRepoPath,
          targetBranch: codeRevertBranch,
          worktreesDir: this.worktreeManager.getProjectWorktreesDir(project.name),
          prefix: 'revert',
          slug: task.slug,
        });
      }

      try {
        const specParents = await getCommitParents(specRepoPath, task.specCommitSha!);
        const specRevertArgs =
          specParents.length >= 2
            ? ['revert', '--no-commit', '-m', '1', task.specCommitSha!]
            : ['revert', '--no-commit', task.specCommitSha!];

        // Phase 1A: Stage revert in Spec Repo (`--no-commit`).
        const specStageRes = await runGit(specRepoPath, specRevertArgs, {
          allowFailure: true,
        });
        const specUnmerged = await listUnmergedFiles(specRepoPath);
        if (specStageRes.exitCode !== 0 || specUnmerged.length > 0) {
          await abortOrCleanStagedRevert(specRepoPath);
          return {
            status: 'aborted_on_conflict',
            conflictRepo: 'spec',
            conflictDetails:
              specStageRes.stderr.trim() ||
              `Conflicting files in Spec Repo: ${specUnmerged.join(', ')}`,
          };
        }

        // Phase 1B: Stage revert in Target Code Repo (`--no-commit`).
        if (hasCodeCommit && codeRevertHandle) {
          const codeParents = await getCommitParents(
            codeRevertHandle.worktreePath,
            task.codeCommitSha!,
          );
          const codeRevertArgs =
            codeParents.length >= 2
              ? ['revert', '--no-commit', '-m', '1', task.codeCommitSha!]
              : ['revert', '--no-commit', task.codeCommitSha!];

          const codeStageRes = await runGit(codeRevertHandle.worktreePath, codeRevertArgs, {
            allowFailure: true,
          });
          const codeUnmerged = await listUnmergedFiles(codeRevertHandle.worktreePath);
          if (codeStageRes.exitCode !== 0 || codeUnmerged.length > 0) {
            // Abort BOTH repos so neither repository has any revert commit or dirty state!
            await abortOrCleanStagedRevert(codeRevertHandle.worktreePath);
            await abortOrCleanStagedRevert(specRepoPath);
            return {
              status: 'aborted_on_conflict',
              conflictRepo: 'code',
              conflictDetails:
                codeStageRes.stderr.trim() ||
                `Conflicting files in Target Code Repo: ${codeUnmerged.join(', ')}`,
            };
          }
        }

        // Phase 2: Both repositories reverted cleanly with zero conflicts; commit both atomically.
        const prevSpecHead = await getRefSha(specRepoPath, 'HEAD');

        await runGit(specRepoPath, [
          'commit',
          '--allow-empty',
          '-m',
          `Revert spec change ${task.slug} (${task.specCommitSha})`,
        ]);
        const specRevertCommitSha = await getRefSha(specRepoPath, 'HEAD');
        if (!specRevertCommitSha) {
          throw new ExecutionError(
            'PAIRED_MERGE_FAILED',
            'Failed to resolve Spec Repo revert commit SHA.',
          );
        }

        let codeRevertCommitSha: string | undefined;
        if (hasCodeCommit && codeRevertHandle) {
          try {
            await runGit(codeRevertHandle.worktreePath, [
              'commit',
              '--allow-empty',
              '-m',
              `Revert code change ${task.slug} (${task.codeCommitSha})`,
            ]);
            codeRevertCommitSha =
              (await getRefSha(codeRevertHandle.worktreePath, 'HEAD')) ?? undefined;
          } catch (err) {
            await abortOrCleanStagedRevert(codeRevertHandle.worktreePath);
            if (prevSpecHead) {
              await resetBranchAndWorktreeToSha(specRepoPath, prevSpecHead, SPEC_REPO_BRANCH);
            }
            throw new ExecutionError(
              'PAIRED_MERGE_FAILED',
              `Paired revert commit failed in Target Code Repo: ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }
        }

        // Persist paired revert SHAs to `projects/<project>/state/<slug>.jsonc` when workflow state exists.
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
            revertSpecCommitSha: specRevertCommitSha,
            ...(codeRevertCommitSha ? { revertCodeCommitSha: codeRevertCommitSha } : {}),
            updatedAt: new Date().toISOString(),
          }));
        }

        if (options.onReverted) {
          await options.onReverted({
            projectId: project.name,
            slug: task.slug,
            specRevertCommitSha,
            codeRevertCommitSha,
          });
        }

        return {
          status: 'reverted',
          specRevertCommitSha,
          codeRevertCommitSha,
        };
      } finally {
        await codeRevertHandle?.cleanup();
      }
    });
  }
}

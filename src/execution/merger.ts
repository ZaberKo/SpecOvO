import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SpecovoStore } from '../storage/index.js';
import { assertProjectMemberOrMaintainer } from './auth-guard.js';
import {
  branchExists,
  getCommitParents,
  getRefSha,
  getSymbolicHeadBranch,
  runGit,
} from './git.js';
import { validateSafeIdentifier } from './security.js';
import {
  ExecutionError,
  type PairedRevertResult,
  type RevertMergedTaskOptions,
  WorktreeError,
} from './types.js';
import { SingleWorktreeManager } from './worktree-manager.js';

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
  readonly prefix: 'revert';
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

/**
 * Coordinates per-project serialized Git operations and bound-group member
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
   * Executes bound-group member single-repository `git revert -m 1 <codeCommitSha>` (reverting
   * both code and `<repo>/spec/` atomically in one commit via direct checkout or temporary
   * revert worktree when primary checkout is on another branch), aborting cleanly on conflict.
   */
  public async revertMergedTask(
    options: RevertMergedTaskOptions,
  ): Promise<PairedRevertResult> {
    const { project, task, maintainerId } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    assertProjectMemberOrMaintainer(project, maintainerId, 'single-repository git revert');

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

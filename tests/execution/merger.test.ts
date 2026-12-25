import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExecutionError,
  GateAuthorizationError,
  KeyedAsyncMutex,
  SingleRepoMerger,
  SingleWorktreeManager,
  getCommitParents,
  getRefSha,
  getSymbolicHeadBranch,
  runGit,
  type ExecutionChangeState,
  type ExecutionProjectConfig,
} from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

async function initTempSingleRepo(repoDir: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(repoDir, 'src', 'auth.ts'),
    'export function login(): string {\n  return "v1";\n}\n',
    'utf8',
  );
  await fs.mkdir(path.join(repoDir, 'spec', 'specs', 'auth'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
  await fs.writeFile(
    path.join(repoDir, 'spec', 'specs', 'auth', 'login.md'),
    '# Login\n\n### Session\nReturns v1.\n',
    'utf8',
  );
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', `Initial codebase and spec on ${baseBranch}`]);
}

describe('SingleRepoMerger & single-repo git revert (Task 2.1)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoPath: string;
  let store: SpecovoStore;
  let manager: SingleWorktreeManager;
  let merger: SingleRepoMerger;
  let project: ExecutionProjectConfig;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-exec-merge-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoPath = path.join(tempRoot, 'target-repo');

    await initTempSingleRepo(targetRepoPath, 'develop');

    store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    store.writeProjectConfig({
      name: 'core-api',
      repoPath: targetRepoPath,
      chatId: 'oc_core',
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_dev'],
      initialized: true,
    });

    project = store.readProjectConfig('core-api');
    manager = new SingleWorktreeManager({ store });
    merger = new SingleRepoMerger({ store, worktreeManager: manager });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('merges specovo/<slug> onto codeTargetBranch via --no-ff (direct checkout) carrying code and <repo>/spec/ atomically and reverts both in one commit', async () => {
    const wt = await manager.provisionWorktree({ project, slug: 'feat-session' });

    // Commit both code and synced `<worktree>/spec/` archive in the single worktree
    await fs.writeFile(
      path.join(wt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v2-session";\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(wt.worktreePath, 'spec', 'specs', 'auth', 'login.md'),
      '# Login\n\n### Session\nReturns v2-session.\n',
      'utf8',
    );
    const archiveDir = path.join(wt.worktreePath, 'spec', 'changes', 'archive', '2026-12-23-feat-session');
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, 'proposal.md'), '# Proposal\n', 'utf8');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Implement session and sync spec']);

    const savedTask = store.writeWorkflowState({
      slug: 'feat-session',
      project: project.name,
      threadId: 'omt_1',
      requesterId: 'ou_member_dev',
      stage: 'merging',
      branch: wt.branch,
      codeBaseRef: wt.baseRef,
      codeBaseSha: wt.baseCommitSha,
      codeTargetBranch: wt.targetBranch,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    });

    const merged = await merger.mergeAcceptedTask({
      project,
      task: savedTask,
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });

    expect(merged.status).toBe('merged');
    expect(merged.codeCommitSha).toBeTruthy();
    expect(merged.archiveRelativePath).toBe('spec/changes/archive/2026-12-23-feat-session');

    // Merge commit is a real `--no-ff` merge commit with 2 parents
    const parents = await getCommitParents(targetRepoPath, merged.codeCommitSha!);
    expect(parents).toHaveLength(2);

    // Both code and `<repo>/spec/` landed atomically on `develop`
    expect(await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8')).toContain(
      'v2-session',
    );
    expect(
      await fs.readFile(path.join(targetRepoPath, 'spec', 'specs', 'auth', 'login.md'), 'utf8'),
    ).toContain('Returns v2-session.');

    // Worktree & branch cleaned up; state ledger updated
    await expect(fs.access(wt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/feat-session')).toBeNull();
    const afterMergeState = store.readWorkflowState(project.name, 'feat-session');
    expect(afterMergeState.stage).toBe('merged');
    expect(afterMergeState.codeCommitSha).toBe(merged.codeCommitSha);

    // Maintainer triggers single-repo `git revert -m 1 <codeCommitSha>`
    const reverted = await merger.revertMergedTask({
      project,
      task: afterMergeState,
      maintainerId: 'ou_maint_lead',
    });
    expect(reverted.status).toBe('reverted');
    expect(reverted.codeRevertCommitSha).toBeTruthy();

    // Both code AND `<repo>/spec/` reverted atomically in a single commit!
    expect(await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8')).toContain(
      'return "v1"',
    );
    expect(
      await fs.readFile(path.join(targetRepoPath, 'spec', 'specs', 'auth', 'login.md'), 'utf8'),
    ).toContain('Returns v1.');
    const afterRevertState = store.readWorkflowState(project.name, 'feat-session');
    expect(afterRevertState.stage).toBe('reverted');
    expect(afterRevertState.revertCodeCommitSha).toBe(reverted.codeRevertCommitSha);
  });

  it('merges and reverts via temporary worktree when primary checkout is on a different branch without switching primary HEAD', async () => {
    // Create branch `dev` while keeping primary checkout on `develop`
    await runGit(targetRepoPath, ['branch', 'dev']);

    const wt = await manager.provisionWorktree({
      project,
      slug: 'feat-on-dev',
      baseRef: 'dev',
    });
    await fs.writeFile(
      path.join(wt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "dev-feature";\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(wt.worktreePath, 'spec', 'OVERVIEW.md'),
      '# Overview updated on dev\n',
      'utf8',
    );
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Feature targeting dev']);

    const task: ExecutionChangeState = {
      slug: 'feat-on-dev',
      project: project.name,
      stage: 'merging',
      branch: wt.branch,
      codeBaseRef: 'dev',
      codeTargetBranch: 'dev',
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };

    const mergeRes = await merger.mergeAcceptedTask({
      project,
      task,
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(mergeRes.status).toBe('merged');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
    expect(await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8')).toContain(
      'return "v1"',
    );
    // Verify `dev` branch received both code and spec changes
    const devAuth = await runGit(targetRepoPath, ['show', 'dev:src/auth.ts']);
    expect(devAuth.stdout).toContain('dev-feature');
    const devSpec = await runGit(targetRepoPath, ['show', 'dev:spec/OVERVIEW.md']);
    expect(devSpec.stdout).toContain('# Overview updated on dev');

    // Revert on `dev` without switching primary checkout off `develop`
    const revertRes = await merger.revertMergedTask({
      project,
      task: {
        slug: 'feat-on-dev',
        project: project.name,
        codeTargetBranch: 'dev',
        codeCommitSha: mergeRes.codeCommitSha,
      },
      maintainerId: 'ou_maint_lead',
    });
    expect(revertRes.status).toBe('reverted');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
    const devAuthAfterRevert = await runGit(targetRepoPath, ['show', 'dev:src/auth.ts']);
    expect(devAuthAfterRevert.stdout).toContain('return "v1"');
  });

  it('preserves specovo/<slug> branch on detached --base commit merges and aborts cleanly on revert conflicts', async () => {
    const initialSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    const detachedWt = await manager.provisionWorktree({
      project,
      slug: 'detached-patch',
      baseRef: initialSha,
    });
    await fs.writeFile(path.join(detachedWt.worktreePath, 'src', 'patch.ts'), 'export const p = 1;\n', 'utf8');
    await runGit(detachedWt.worktreePath, ['add', '.']);
    await runGit(detachedWt.worktreePath, ['commit', '-m', 'Detached patch']);
    const patchSha = (await getRefSha(detachedWt.worktreePath, 'HEAD'))!;

    const detachedMerge = await merger.mergeAcceptedTask({
      project,
      task: {
        slug: 'detached-patch',
        project: project.name,
        stage: 'merging',
        branch: detachedWt.branch,
        codeBaseRef: initialSha,
        approvalState: {
          gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
        },
      },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(detachedMerge.status).toBe('merged');
    expect(detachedMerge.codeCommitSha).toBe(patchSha);
    // Worktree removed, but `specovo/detached-patch` branch is preserved!
    await expect(fs.access(detachedWt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/detached-patch')).toBe(patchSha);

    // Now test clean abort on `git revert` conflict
    const wt = await manager.provisionWorktree({ project, slug: 'feat-conflict' });
    await fs.writeFile(
      path.join(wt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v2";\n}\n',
      'utf8',
    );
    await runGit(wt.worktreePath, ['commit', '-am', 'Change login to v2']);
    const merged = await merger.mergeAcceptedTask({
      project,
      task: {
        slug: 'feat-conflict',
        project: project.name,
        stage: 'merging',
        branch: wt.branch,
        codeTargetBranch: 'develop',
        approvalState: {
          gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
        },
      },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });

    // Follow-up commit modifies the same line on `develop`, making revert conflict
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v3-incompatible";\n}\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['commit', '-am', 'Modify login to v3']);
    const headBeforeRevert = await getRefSha(targetRepoPath, 'HEAD');

    const conflictRevert = await merger.revertMergedTask({
      project,
      task: {
        slug: 'feat-conflict',
        project: project.name,
        codeTargetBranch: 'develop',
        codeCommitSha: merged.codeCommitSha,
      },
      maintainerId: 'ou_maint_lead',
    });
    expect(conflictRevert.status).toBe('aborted_on_conflict');
    expect(conflictRevert.conflictRepo).toBe('code');
    expect(await getRefSha(targetRepoPath, 'HEAD')).toBe(headBeforeRevert);
    const statusAfterAbort = await runGit(targetRepoPath, ['status', '--porcelain']);
    expect(statusAfterAbort.stdout.trim()).toBe('');
  });

  it('reconciles concurrent target-branch commits, enforces project group member authorization, and serializes per-project merges', async () => {
    const wt = await manager.provisionWorktree({ project, slug: 'reconcile-me' });
    await fs.writeFile(
      path.join(wt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "from-feature";\n}\n',
      'utf8',
    );
    await runGit(wt.worktreePath, ['commit', '-am', 'Feature modifies auth.ts']);

    // Concurrent commit on `develop` touches the same line -> Git conflict!
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "from-develop";\n}\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['commit', '-am', 'Concurrent develop edit']);

    const baseTask: ExecutionChangeState = {
      slug: 'reconcile-me',
      project: project.name,
      stage: 'merging',
      branch: wt.branch,
      codeTargetBranch: 'develop',
      approvalState: {
        gate2: { status: 'approved', approvedBy: 'ou_member_dev' },
      },
    };

    // 1. Non-group outsider cannot merge or revert
    await expect(
      merger.mergeAcceptedTask({
        project,
        task: baseTask,
        maintainerId: 'ou_outsider',
      }),
    ).rejects.toThrow(GateAuthorizationError);

    await expect(
      merger.revertMergedTask({
        project,
        task: { ...baseTask, codeCommitSha: '0000000' },
        maintainerId: 'ou_outsider',
      }),
    ).rejects.toThrow(GateAuthorizationError);

    // 2. Without `reconcileCode`, Git conflict aborts cleanly and throws `CODE_RECONCILIATION_FAILED`
    await expect(
      merger.mergeAcceptedTask({
        project,
        task: baseTask,
        maintainerId: 'ou_member_dev',
      }),
    ).rejects.toThrow(ExecutionError);

    // 3. Bound-group Member (as well as Maintainer) can merge when `reconcileCode` resolves the conflict!
    const reconciledMerge = await merger.mergeAcceptedTask({
      project,
      task: baseTask,
      maintainerId: 'ou_member_dev',
      reconcileCode: async (ctx) => {
        expect(ctx.hasGitConflicts).toBe(true);
        expect(ctx.conflictedFiles).toContain('src/auth.ts');
        await fs.writeFile(
          path.join(ctx.worktreePath, 'src', 'auth.ts'),
          'export function login(): string {\n  return "merged-both";\n}\n',
          'utf8',
        );
        return { resolved: true, verifiedByReviewer: true };
      },
      cleanupWorktreesOnMerge: true,
    });
    expect(revertedOrMergedStatus(reconciledMerge.status)).toBe('merged');
    expect(reconciledMerge.reconciledCode).toBe(true);
    expect(await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8')).toContain(
      'merged-both',
    );

    // Bound-group Member can also revert the merged commit cleanly
    const memberRevert = await merger.revertMergedTask({
      project,
      task: {
        ...baseTask,
        codeCommitSha: reconciledMerge.codeCommitSha,
      },
      maintainerId: 'ou_member_dev',
    });
    expect(memberRevert.status).toBe('reverted');

    // 4. Verify KeyedAsyncMutex serializes execution in FIFO order per project
    const mutex = new KeyedAsyncMutex();
    const order: number[] = [];
    await Promise.all([
      mutex.runExclusive('core-api', async () => {
        await new Promise((r) => setTimeout(r, 25));
        order.push(1);
      }),
      mutex.runExclusive('core-api', async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);
  });
});

function revertedOrMergedStatus(status: string): string {
  return status;
}

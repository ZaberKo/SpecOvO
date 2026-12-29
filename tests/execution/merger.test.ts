import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GateAuthorizationError,
  KeyedAsyncMutex,
  SingleRepoMerger,
  SingleWorktreeManager,
  getCommitParents,
  getRefSha,
  getSymbolicHeadBranch,
  runGit,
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

  it('reverts a --no-ff merged workflow commit on the primary checkout branch, restoring code and <repo>/spec/ atomically', async () => {
    const wt = await manager.provisionWorktree({ project, slug: 'feat-session' });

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
    const archiveDir = path.join(
      wt.worktreePath,
      'spec',
      'changes',
      'archive',
      '2026-12-23-feat-session',
    );
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, 'proposal.md'), '# Proposal\n', 'utf8');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Implement session and sync spec']);

    await runGit(targetRepoPath, ['merge', '--no-ff', '-m', 'Merge feat-session', wt.branch]);
    const mergedSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    const parents = await getCommitParents(targetRepoPath, mergedSha);
    expect(parents).toHaveLength(2);

    await manager.teardownWorktree({ project, slug: 'feat-session', deleteBranch: true });

    const savedTask = store.writeWorkflowState({
      slug: 'feat-session',
      project: project.name,
      threadId: 'omt_1',
      requesterId: 'ou_member_dev',
      stage: 'merged',
      branch: wt.branch,
      codeBaseRef: wt.baseRef,
      codeBaseSha: wt.baseCommitSha,
      codeTargetBranch: wt.targetBranch,
      codeCommitSha: mergedSha,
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

    const reverted = await merger.revertMergedTask({
      project,
      task: savedTask,
      maintainerId: 'ou_maint_lead',
    });
    expect(reverted.status).toBe('reverted');
    expect(reverted.codeRevertCommitSha).toBeTruthy();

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

  it('reverts via temporary worktree when primary checkout is on a different branch without switching primary HEAD', async () => {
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

    const tempDevMergeDir = path.join(tempRoot, 'dev-merge-wt');
    await runGit(targetRepoPath, ['worktree', 'add', tempDevMergeDir, 'dev']);
    await runGit(tempDevMergeDir, ['merge', '--no-ff', '-m', 'Merge feat-on-dev', wt.branch]);
    const mergedSha = (await getRefSha(tempDevMergeDir, 'HEAD'))!;
    await runGit(targetRepoPath, ['worktree', 'remove', '--force', tempDevMergeDir]);
    await manager.teardownWorktree({ project, slug: 'feat-on-dev', deleteBranch: true });

    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
    expect((await runGit(targetRepoPath, ['show', 'dev:src/auth.ts'])).stdout).toContain(
      'dev-feature',
    );

    const revertRes = await merger.revertMergedTask({
      project,
      task: {
        slug: 'feat-on-dev',
        project: project.name,
        codeTargetBranch: 'dev',
        codeCommitSha: mergedSha,
      },
      maintainerId: 'ou_maint_lead',
    });
    expect(revertRes.status).toBe('reverted');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
    const devAuthAfterRevert = await runGit(targetRepoPath, ['show', 'dev:src/auth.ts']);
    expect(devAuthAfterRevert.stdout).toContain('return "v1"');
  });

  it('aborts cleanly on revert conflicts, enforces project group member authorization, and serializes per-project mutex jobs', async () => {
    const wt = await manager.provisionWorktree({ project, slug: 'feat-conflict' });
    await fs.writeFile(
      path.join(wt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v2";\n}\n',
      'utf8',
    );
    await runGit(wt.worktreePath, ['commit', '-am', 'Change login to v2']);
    await runGit(targetRepoPath, ['merge', '--no-ff', '-m', 'Merge feat-conflict', wt.branch]);
    const mergedSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    await manager.teardownWorktree({ project, slug: 'feat-conflict', deleteBranch: true });

    // Non-group outsider cannot revert
    await expect(
      merger.revertMergedTask({
        project,
        task: {
          slug: 'feat-conflict',
          project: project.name,
          codeTargetBranch: 'develop',
          codeCommitSha: mergedSha,
        },
        maintainerId: 'ou_outsider',
      }),
    ).rejects.toThrow(GateAuthorizationError);

    // Follow-up commit modifies the same line on `develop`, making revert conflict
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v3-incompatible";\n}\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['commit', '-am', 'Modify login to v3']);
    const headBeforeRevert = await getRefSha(targetRepoPath, 'HEAD');

    // Bound-group Member is authorized; conflicting revert aborts cleanly leaving working tree untouched
    const conflictRevert = await merger.revertMergedTask({
      project,
      task: {
        slug: 'feat-conflict',
        project: project.name,
        codeTargetBranch: 'develop',
        codeCommitSha: mergedSha,
      },
      maintainerId: 'ou_member_dev',
    });
    expect(conflictRevert.status).toBe('aborted_on_conflict');
    expect(conflictRevert.conflictRepo).toBe('code');
    expect(await getRefSha(targetRepoPath, 'HEAD')).toBe(headBeforeRevert);
    const statusAfterAbort = await runGit(targetRepoPath, ['status', '--porcelain']);
    expect(statusAfterAbort.stdout.trim()).toBe('');

    // KeyedAsyncMutex serializes execution in FIFO order per project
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

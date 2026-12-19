import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DualWorktreeManager,
  ExecutionSecurityError,
  GateAuthorizationError,
  WorktreeError,
  getRefSha,
  getSymbolicHeadBranch,
  runGit,
  type ExecutionProjectConfig,
  type ExecutionTaskState,
} from '../../src/execution/index.js';
import { PathSecurityError } from '../../src/storage/index.js';

async function initTempTargetCodeRepo(repoDir: string, baseBranch = 'develop'): Promise<string> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Target Application\n', 'utf8');
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'src', 'index.ts'), 'export const version = 1;\n', 'utf8');
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', `Initial target commit on ${baseBranch}`]);
  const sha = await getRefSha(repoDir, 'HEAD');
  expect(sha).toBeTruthy();
  return sha!;
}

describe('DualWorktreeManager (Task 2.1)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoPath: string;
  let project: ExecutionProjectConfig;
  let manager: DualWorktreeManager;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-exec-wt-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoPath = path.join(tempRoot, 'target-code-repo');
    await initTempTargetCodeRepo(targetRepoPath, 'develop');

    project = {
      id: 'auth-service',
      repoPath: targetRepoPath,
      baseBranch: 'develop',
      maintainers: ['ou_maint_alice', 'ou_maint_bob'],
      members: ['ou_member_charlie'],
      initialized: true,
    };
    manager = new DualWorktreeManager({ specovoHome });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('pins standalone Spec Repo and Target Code Repo on configured non-main baseBranch with zero target-repo pollution', async () => {
    const targetEntriesBefore = (await fs.readdir(targetRepoPath)).sort();

    const specRepoPath = await manager.ensureSpecRepo(project);
    expect(specRepoPath).toBe(path.join(specovoHome, 'projects', 'auth-service', 'spec-repo'));
    expect(await getSymbolicHeadBranch(specRepoPath)).toBe('develop');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');

    await manager.verifyPrimaryCheckoutsPinned(project);

    const targetEntriesAfter = (await fs.readdir(targetRepoPath)).sort();
    expect(targetEntriesAfter).toEqual(targetEntriesBefore);
    expect(targetEntriesAfter).not.toContain('spec');
    expect(targetEntriesAfter).not.toContain('.specovo');
  });

  it('branches Spec worktree off develop and reports sibling Affected Capabilities overlaps without blocking parallel execution', async () => {
    // Task 1: `refactor-login` targets `specs/auth/login.md` and `specs/auth/token.md`
    const first = await manager.provisionSpecWorktree({
      project,
      slug: 'refactor-login',
    });
    expect(first.branch).toBe('specovo/spec/refactor-login');
    expect(first.baseBranch).toBe('develop');
    expect(first.overlaps).toEqual([]);

    const firstChangeDir = path.join(first.worktreePath, 'spec', 'changes', 'refactor-login');
    await fs.mkdir(path.join(firstChangeDir, 'specs', 'auth'), { recursive: true });
    await fs.writeFile(
      path.join(firstChangeDir, 'proposal.md'),
      [
        '# Change Proposal: Refactor Login',
        '',
        '## Why',
        'Simplify session handshake.',
        '',
        '## Affected Capabilities',
        '- `auth/login.md` (modified)',
        '- `auth/token.md` (new)',
        '',
        '## Out of Scope',
        '- OAuth SSO',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(firstChangeDir, 'specs', 'auth', 'login.md'),
      '# Login\n\n## ADDED Requirements\n\n### Rate Limit\nUsers MUST be rate-limited.\n',
      'utf8',
    );

    // Task 2: second active thread plans changes touching `specs/auth/login.md`
    const second = await manager.provisionSpecWorktree({
      project,
      slug: 'add-mfa-prompt',
      plannedCapabilities: ['specs/auth/login.md', 'specs/auth/mfa.md'],
    });

    expect(second.branch).toBe('specovo/spec/add-mfa-prompt');
    expect(second.baseBranch).toBe('develop');
    expect(second.baseCommitSha).toBe(first.baseCommitSha);
    expect(await getSymbolicHeadBranch(first.specRepoPath)).toBe('develop');

    expect(second.overlaps).toEqual([
      {
        siblingSlug: 'refactor-login',
        overlappingCapabilities: ['specs/auth/login.md'],
        siblingWorktreePath: first.worktreePath,
      },
    ]);

    // Also verify disk-based overlap rescan once Task 2 writes its own proposal.md
    const secondChangeDir = path.join(second.worktreePath, 'spec', 'changes', 'add-mfa-prompt');
    await fs.mkdir(secondChangeDir, { recursive: true });
    await fs.writeFile(
      path.join(secondChangeDir, 'proposal.md'),
      '## Affected Capabilities\n- specs/auth/login.md\n',
      'utf8',
    );
    const rescanned = await manager.scanSiblingCapabilityOverlaps(project, 'add-mfa-prompt');
    expect(rescanned).toHaveLength(1);
    expect(rescanned[0]?.siblingSlug).toBe('refactor-login');
    expect(rescanned[0]?.overlappingCapabilities).toEqual(['specs/auth/login.md']);
  });

  it('refuses premature Code worktree provisioning before verified Maintainer Gate-1 approval', async () => {
    await manager.provisionSpecWorktree({ project, slug: 'premature-code' });

    // 1. Task still in `intake`
    const intakeTask: ExecutionTaskState = {
      slug: 'premature-code',
      projectId: project.id,
      stage: 'intake',
      approvalState: {},
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: intakeTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 2. Task in `plan_review` without Gate-1 approval record
    const planReviewTask: ExecutionTaskState = {
      slug: 'premature-code',
      projectId: project.id,
      stage: 'plan_review',
      approvalState: {
        gate1: { status: 'pending' },
      },
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: planReviewTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 3. Task claiming `coding` stage but approved by a regular Member (not a Maintainer!)
    const forgedMemberApprovalTask: ExecutionTaskState = {
      slug: 'premature-code',
      projectId: project.id,
      stage: 'coding',
      approvalState: {
        gate1: {
          status: 'approved',
          approvedBy: 'ou_member_charlie',
        },
      },
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: forgedMemberApprovalTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 4. Yellow risk tier with unticked `checkedDecisions` blocked by anti-rubber-stamp guard
    const unconfirmedYellowTask: ExecutionTaskState = {
      slug: 'premature-code',
      projectId: project.id,
      stage: 'coding',
      riskTier: 'yellow',
      flaggedDecisions: ['decision-timeout', 'decision-webhook'],
      checkedDecisions: ['decision-timeout'],
      approvalState: {
        gate1: {
          status: 'approved',
          approvedBy: 'ou_maint_alice',
        },
      },
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: unconfirmedYellowTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 5. Verified Maintainer Gate-1 approval with all yellow items confirmed succeeds cleanly
    const approvedTask: ExecutionTaskState = {
      ...unconfirmedYellowTask,
      checkedDecisions: ['decision-timeout', 'decision-webhook'],
    };
    const codeWt = await manager.provisionCodeWorktree({
      project,
      task: approvedTask,
    });
    expect(codeWt.branch).toBe('specovo/code/premature-code');
    expect(codeWt.baseBranch).toBe('develop');
    expect(codeWt.approvedBy).toBe('ou_maint_alice');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
  });

  it('performs whole-worktree transactional rollback on mid-coding requirement revision without leaving partial commits', async () => {
    const baseHeadBefore = await getRefSha(targetRepoPath, 'refs/heads/develop');
    await manager.provisionSpecWorktree({ project, slug: 'export-csv' });

    const codingTask: ExecutionTaskState = {
      slug: 'export-csv',
      projectId: project.id,
      stage: 'coding',
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_bob' },
      },
    };
    const codeWt = await manager.provisionCodeWorktree({ project, task: codingTask });

    // Simulate Coder completing 2 of 5 tasks with real commits + dirty work-in-progress file
    await fs.writeFile(path.join(codeWt.worktreePath, 'src', 'csv1.ts'), 'export const step1 = true;\n', 'utf8');
    await runGit(codeWt.worktreePath, ['add', '.']);
    await runGit(codeWt.worktreePath, ['commit', '-m', 'Task 1/5 complete']);

    await fs.writeFile(path.join(codeWt.worktreePath, 'src', 'csv2.ts'), 'export const step2 = true;\n', 'utf8');
    await runGit(codeWt.worktreePath, ['add', '.']);
    await runGit(codeWt.worktreePath, ['commit', '-m', 'Task 2/5 complete']);

    await fs.writeFile(path.join(codeWt.worktreePath, 'src', 'wip3.ts'), 'partial code', 'utf8');

    // Requester triggers `[ Pause & Revise Requirement ]`
    const rollback = await manager.rollbackCodeWorktree({ project, slug: 'export-csv' });
    expect(rollback.removedWorktree).toBe(true);
    expect(rollback.deletedBranch).toBe(true);

    // Code worktree directory and `specovo/code/export-csv` branch are completely gone
    await expect(fs.access(codeWt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/code/export-csv')).toBeNull();

    // Primary Target Code Repo and `develop` remain untouched with zero partial commits
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseHeadBefore);
    const status = await runGit(targetRepoPath, ['status', '--porcelain']);
    expect(status.stdout.trim()).toBe('');

    // Re-provisioning after re-passing Gate 1 starts cleanly from `develop` again
    const reprovisioned = await manager.provisionCodeWorktree({ project, task: codingTask });
    expect(reprovisioned.baseCommitSha).toBe(baseHeadBefore);
    await expect(fs.access(path.join(reprovisioned.worktreePath, 'src', 'csv1.ts'))).rejects.toThrow();
  });

  it('rejects dirty primary checkouts, wrong primary branches, traversal slugs, and overlapping repo/home boundaries', async () => {
    await expect(
      manager.provisionSpecWorktree({ project, slug: '../escape' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionSpecWorktree({ project, slug: '--upload-pack=evil' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionSpecWorktree({
        project: { ...project, baseBranch: '-bad-flag' },
        slug: 'valid-slug',
      }),
    ).rejects.toThrow(ExecutionSecurityError);

    // Reject Target Code Repo inside SPECOVO_HOME
    await expect(
      manager.ensureSpecRepo({
        ...project,
        repoPath: path.join(specovoHome, 'nested-target'),
      }),
    ).rejects.toThrow(PathSecurityError);

    // Reject primary Target Code Repo checked out on wrong branch (`feature-x` instead of `develop`)
    await runGit(targetRepoPath, ['checkout', '-b', 'feature-x']);
    await expect(
      manager.provisionSpecWorktree({ project, slug: 'branch-check' }),
    ).rejects.toThrow(WorktreeError);

    // Restore branch to `develop`, then dirty a tracked file and confirm dirty primary checkout is rejected
    await runGit(targetRepoPath, ['checkout', 'develop']);
    await fs.writeFile(path.join(targetRepoPath, 'src', 'index.ts'), 'export const dirty = true;\n', 'utf8');
    await expect(
      manager.provisionSpecWorktree({ project, slug: 'dirty-check' }),
    ).rejects.toThrow(WorktreeError);
  });
});

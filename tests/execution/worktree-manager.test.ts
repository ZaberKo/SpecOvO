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
  type ExecutionChangeState,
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
      name: 'auth-service',
      repoPath: targetRepoPath,
      maintainers: ['ou_maint_alice', 'ou_maint_bob'],
      members: ['ou_member_charlie'],
      initialized: true,
    };
    manager = new DualWorktreeManager({ specovoHome });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('pins standalone Spec Repo on single-trunk main while keeping Target Code Repo flexible with zero target-repo pollution', async () => {
    const targetEntriesBefore = (await fs.readdir(targetRepoPath)).sort();

    const specRepoPath = await manager.ensureSpecRepo(project);
    expect(specRepoPath).toBe(path.join(specovoHome, 'projects', 'auth-service', 'spec'));
    expect(await getSymbolicHeadBranch(specRepoPath)).toBe('main');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');

    await manager.verifyPrimaryCheckoutsPinned(project);

    const targetEntriesAfter = (await fs.readdir(targetRepoPath)).sort();
    expect(targetEntriesAfter).toEqual(targetEntriesBefore);
    expect(targetEntriesAfter).not.toContain('spec');
    expect(targetEntriesAfter).not.toContain('.specovo');
  });

  it('branches Spec worktree off Spec Repo main and reports sibling Affected Capabilities overlaps without blocking parallel execution', async () => {
    // Task 1: `refactor-login` targets `specs/auth/login.md` and `specs/auth/token.md`
    const first = await manager.provisionSpecWorktree({
      project,
      slug: 'refactor-login',
    });
    expect(first.branch).toBe('specovo/spec/refactor-login');
    expect(first.baseBranch).toBe('main');
    expect(first.overlaps).toEqual([]);

    const firstChangeDir = path.join(first.worktreePath, 'changes', 'refactor-login');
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
    expect(second.baseBranch).toBe('main');
    expect(second.baseCommitSha).toBe(first.baseCommitSha);
    expect(await getSymbolicHeadBranch(first.specRepoPath)).toBe('main');

    expect(second.overlaps).toEqual([
      {
        siblingSlug: 'refactor-login',
        overlappingCapabilities: ['specs/auth/login.md'],
        siblingWorktreePath: first.worktreePath,
      },
    ]);

    // Also verify disk-based overlap rescan once Task 2 writes its own proposal.md
    const secondChangeDir = path.join(second.worktreePath, 'changes', 'add-mfa-prompt');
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
    const intakeTask: ExecutionChangeState = {
      slug: 'premature-code',
      project: project.name,
      stage: 'intake',
      approvalState: {},
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: intakeTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 2. Task in `plan_review` without Gate-1 approval record
    const planReviewTask: ExecutionChangeState = {
      slug: 'premature-code',
      project: project.name,
      stage: 'plan_review',
      approvalState: {
        gate1: { status: 'pending' },
      },
    };
    await expect(
      manager.provisionCodeWorktree({ project, task: planReviewTask }),
    ).rejects.toThrow(GateAuthorizationError);

    // 3. Task claiming `coding` stage but approved by a regular Member (not a Maintainer!)
    const forgedMemberApprovalTask: ExecutionChangeState = {
      slug: 'premature-code',
      project: project.name,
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
    const unconfirmedYellowTask: ExecutionChangeState = {
      slug: 'premature-code',
      project: project.name,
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
    const approvedTask: ExecutionChangeState = {
      ...unconfirmedYellowTask,
      checkedDecisions: ['decision-timeout', 'decision-webhook'],
    };
    const codeWt = await manager.provisionCodeWorktree({
      project,
      task: approvedTask,
    });
    expect(codeWt.branch).toBe('specovo/code/premature-code');
    expect(codeWt.baseRef).toBe('develop');
    expect(codeWt.targetBranch).toBe('develop');
    expect(codeWt.approvedBy).toBe('ou_maint_alice');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
  });

  it('provisions Code worktrees off arbitrary --base refs (non-default branch, tag, or commit SHA) while primary checkout stays on another branch', async () => {
    const initialSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    await runGit(targetRepoPath, ['tag', 'v1.0.0']);
    await runGit(targetRepoPath, ['checkout', '-b', 'release-v2']);
    await fs.writeFile(path.join(targetRepoPath, 'src', 'index.ts'), 'export const version = 2;\n', 'utf8');
    await runGit(targetRepoPath, ['commit', '-am', 'Bump version to 2 on release-v2']);
    const releaseSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    // Primary checkout switches back to `develop`
    await runGit(targetRepoPath, ['checkout', 'develop']);

    // 1. Branch-based `--base release-v2`
    const branchCodeWt = await manager.provisionCodeWorktree({
      project,
      task: {
        slug: 'hotfix-v2',
        project: project.name,
        stage: 'coding',
        codeBaseRef: 'release-v2',
        approvalState: { gate1: { status: 'approved', approvedBy: 'ou_maint_alice' } },
      },
    });
    expect(branchCodeWt.baseRef).toBe('release-v2');
    expect(branchCodeWt.baseCommitSha).toBe(releaseSha);
    expect(branchCodeWt.targetBranch).toBe('release-v2');
    expect(await fs.readFile(path.join(branchCodeWt.worktreePath, 'src', 'index.ts'), 'utf8')).toContain('version = 2');
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');

    // 2. Commit-SHA / Tag-based `--base <sha>` (detached -> targetBranch omitted)
    const shaCodeWt = await manager.provisionCodeWorktree({
      project,
      task: {
        slug: 'patch-old-commit',
        project: project.name,
        stage: 'coding',
        codeBaseRef: initialSha,
        approvalState: { gate1: { status: 'approved', approvedBy: 'ou_maint_bob' } },
      },
    });
    expect(shaCodeWt.baseRef).toBe(initialSha);
    expect(shaCodeWt.baseCommitSha).toBe(initialSha);
    expect(shaCodeWt.targetBranch).toBeUndefined();
    expect(await fs.readFile(path.join(shaCodeWt.worktreePath, 'src', 'index.ts'), 'utf8')).toContain('version = 1');

    // 3. Invalid `--base` ref fails cleanly
    await expect(
      manager.provisionCodeWorktree({
        project,
        task: {
          slug: 'bad-base',
          project: project.name,
          stage: 'coding',
          codeBaseRef: 'nonexistent-ref-xyz',
          approvalState: { gate1: { status: 'approved', approvedBy: 'ou_maint_bob' } },
        },
      }),
    ).rejects.toThrow(WorktreeError);
  });

  it('performs whole-worktree teardown on [ Abandon & Close ] without leaving partial commits on Target Code Repo', async () => {
    const baseHeadBefore = await getRefSha(targetRepoPath, 'refs/heads/develop');
    await manager.provisionSpecWorktree({ project, slug: 'export-csv' });

    const codingTask: ExecutionChangeState = {
      slug: 'export-csv',
      project: project.name,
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

    // Requester triggers `[ Abandon & Close ]` -> whole Code worktree + Spec worktree torn down cleanly
    await manager.teardownTaskWorktrees({ project, slug: 'export-csv' });

    // Code worktree directory and `specovo/code/export-csv` branch are completely gone
    await expect(fs.access(codeWt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/code/export-csv')).toBeNull();

    // Primary Target Code Repo and `develop` remain untouched with zero partial commits
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseHeadBefore);
    const status = await runGit(targetRepoPath, ['status', '--porcelain']);
    expect(status.stdout.trim()).toBe('');
  });

  it('rejects traversal slugs, overlapping repo/home boundaries, and dirty Spec Repo checkouts while permitting flexible Target Code Repo branches', async () => {
    await expect(
      manager.provisionSpecWorktree({ project, slug: '../escape' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionSpecWorktree({ project, slug: '--upload-pack=evil' }),
    ).rejects.toThrow(ExecutionSecurityError);

    // Reject Target Code Repo inside SPECOVO_HOME
    await expect(
      manager.ensureSpecRepo({
        ...project,
        repoPath: path.join(specovoHome, 'nested-target'),
      }),
    ).rejects.toThrow(PathSecurityError);

    // Target Code Repo on another branch (`feature-x`) does NOT block Spec worktree provisioning!
    await runGit(targetRepoPath, ['checkout', '-b', 'feature-x']);
    const flexibleSpec = await manager.provisionSpecWorktree({ project, slug: 'branch-check' });
    expect(flexibleSpec.baseBranch).toBe('main');

    // Dirty Spec Repo primary checkout IS still rejected
    const specRepoPath = manager.getSpecRepoPath(project.name);
    await fs.writeFile(path.join(specRepoPath, 'OVERVIEW.md'), 'dirty', 'utf8');
    await expect(
      manager.provisionSpecWorktree({ project, slug: 'dirty-spec-check' }),
    ).rejects.toThrow(WorktreeError);
  });
});

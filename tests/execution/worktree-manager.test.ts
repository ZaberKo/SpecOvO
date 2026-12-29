import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DualWorktreeManager,
  ExecutionSecurityError,
  SingleWorktreeManager,
  WorktreeError,
  getRefSha,
  getSymbolicHeadBranch,
  runGit,
  type ExecutionProjectConfig,
} from '../../src/execution/index.js';
import { PathSecurityError } from '../../src/storage/index.js';

async function initTempTargetCodeRepo(repoDir: string, baseBranch = 'develop'): Promise<string> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Target Application\n', 'utf8');
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'src', 'index.ts'), 'export const version = 1;\n', 'utf8');
  await fs.mkdir(path.join(repoDir, 'spec', 'specs', 'auth'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'spec', 'OVERVIEW.md'), '# System Overview\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
  await fs.writeFile(
    path.join(repoDir, 'spec', 'specs', 'auth', 'login.md'),
    '# Login\n\n## Requirements & Scenarios\n\n### Session\nSessions MUST expire.\n',
    'utf8',
  );
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', `Initial target commit on ${baseBranch}`]);
  const sha = await getRefSha(repoDir, 'HEAD');
  expect(sha).toBeTruthy();
  return sha!;
}

describe('SingleWorktreeManager (Task 2.1)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoPath: string;
  let project: ExecutionProjectConfig;
  let manager: SingleWorktreeManager;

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
    manager = new SingleWorktreeManager({ specovoHome });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('provisions one flattened Git worktree directly at projects/<project>/worktrees/<slug>/ carrying <worktree>/spec/ and code together plus sibling artifacts/<slug>/', async () => {
    expect(DualWorktreeManager).toBe(SingleWorktreeManager);

    // Add a second branch `dev` with distinct spec/code content while primary checkout stays on `develop`
    await runGit(targetRepoPath, ['checkout', '-b', 'dev']);
    await fs.writeFile(path.join(targetRepoPath, 'spec', 'OVERVIEW.md'), '# Overview on dev\n', 'utf8');
    await fs.writeFile(path.join(targetRepoPath, 'src', 'index.ts'), 'export const version = 2;\n', 'utf8');
    await runGit(targetRepoPath, ['commit', '-am', 'Advance dev branch']);
    const devSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    await runGit(targetRepoPath, ['checkout', 'develop']);

    const targetEntriesBefore = (await fs.readdir(targetRepoPath)).sort();

    const wt = await manager.provisionWorktree({
      project,
      slug: 'add-oauth',
      baseRef: 'dev',
    });

    expect(wt.slug).toBe('add-oauth');
    expect(wt.branch).toBe('specovo/add-oauth');
    expect(wt.baseRef).toBe('dev');
    expect(wt.baseCommitSha).toBe(devSha);
    expect(wt.targetBranch).toBe('dev');
    expect(wt.worktreePath).toBe(
      path.join(specovoHome, 'projects', 'auth-service', 'worktrees', 'add-oauth'),
    );
    expect(wt.artifactsPath).toBe(
      path.join(specovoHome, 'projects', 'auth-service', 'artifacts', 'add-oauth'),
    );

    // Both `<worktree>/spec/OVERVIEW.md` and code live together directly under `worktrees/add-oauth/`
    expect(await fs.readFile(path.join(wt.worktreePath, 'spec', 'OVERVIEW.md'), 'utf8')).toBe(
      '# Overview on dev\n',
    );
    expect(await fs.readFile(path.join(wt.worktreePath, 'src', 'index.ts'), 'utf8')).toContain(
      'version = 2',
    );

    // Zero nested `worktrees/add-oauth/code` or standalone `projects/auth-service/spec`
    await expect(fs.access(path.join(wt.worktreePath, 'code'))).rejects.toThrow();
    await expect(
      fs.access(path.join(specovoHome, 'projects', 'auth-service', 'spec')),
    ).rejects.toThrow();

    // Sibling `artifacts/add-oauth/` exists outside the Git worktree so `git status` stays clean
    const artifactsStat = await fs.stat(wt.artifactsPath);
    expect(artifactsStat.isDirectory()).toBe(true);
    await fs.writeFile(path.join(wt.artifactsPath, 'proof.png'), 'png-bytes', 'utf8');
    const wtStatus = await runGit(wt.worktreePath, ['status', '--porcelain']);
    expect(wtStatus.stdout.trim()).toBe('');

    // Target repo primary checkout stays untouched on `develop`
    expect(await getSymbolicHeadBranch(targetRepoPath)).toBe('develop');
    expect((await fs.readdir(targetRepoPath)).sort()).toEqual(targetEntriesBefore);
  });

  it('auto-initializes unborn empty repositories and supports detached tag/SHA --base refs', async () => {
    // 1. Unborn empty repo
    const emptyRepoDir = path.join(tempRoot, 'empty-repo');
    await fs.mkdir(emptyRepoDir, { recursive: true });
    await runGit(emptyRepoDir, ['init', '--initial-branch=main']);
    const emptyProject: ExecutionProjectConfig = {
      name: 'empty-app',
      repoPath: emptyRepoDir,
      maintainers: ['ou_maint_alice'],
      members: [],
      initialized: false,
    };

    expect(await manager.isTargetRepoEmpty(emptyRepoDir)).toBe(true);
    const emptyWt = await manager.provisionWorktree({
      project: emptyProject,
      slug: 'bootstrap',
    });
    expect(emptyWt.branch).toBe('specovo/bootstrap');
    expect(emptyWt.baseRef).toBe('main');
    expect(emptyWt.targetBranch).toBe('main');
    expect(emptyWt.baseCommitSha).toMatch(/^[0-9a-f]{40}$/);

    // 2. Detached commit SHA / tag `--base` leaves `targetBranch` undefined
    const initialSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    await runGit(targetRepoPath, ['tag', 'v1.0.0']);

    const shaWt = await manager.provisionWorktree({
      project,
      slug: 'patch-old-commit',
      baseRef: initialSha,
    });
    expect(shaWt.baseRef).toBe(initialSha);
    expect(shaWt.baseCommitSha).toBe(initialSha);
    expect(shaWt.targetBranch).toBeUndefined();

    const tagWt = await manager.provisionWorktree({
      project,
      slug: 'patch-tag',
      baseRef: 'v1.0.0',
    });
    expect(tagWt.baseRef).toBe('v1.0.0');
    expect(tagWt.baseCommitSha).toBe(initialSha);
    expect(tagWt.targetBranch).toBeUndefined();

    // 3. Unknown `--base` ref fails cleanly
    await expect(
      manager.provisionWorktree({
        project,
        slug: 'bad-base',
        baseRef: 'nonexistent-ref-xyz',
      }),
    ).rejects.toThrow(WorktreeError);
  });

  it('scans sibling worktrees/*/spec/changes/* for overlapping Affected Capabilities without blocking parallel work', async () => {
    const first = await manager.provisionWorktree({
      project,
      slug: 'refactor-login',
    });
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

    const second = await manager.provisionWorktree({
      project,
      slug: 'add-mfa-prompt',
      plannedCapabilities: ['specs/auth/login.md', 'specs/auth/mfa.md'],
    });
    expect(second.branch).toBe('specovo/add-mfa-prompt');
    expect(second.overlaps).toEqual([
      {
        siblingSlug: 'refactor-login',
        overlappingCapabilities: ['specs/auth/login.md'],
        siblingWorktreePath: first.worktreePath,
      },
    ]);

    const secondChangeDir = path.join(second.worktreePath, 'spec', 'changes', 'add-mfa-prompt');
    await fs.mkdir(secondChangeDir, { recursive: true });
    await fs.writeFile(
      path.join(secondChangeDir, 'proposal.md'),
      '## Affected Capabilities\n- specs/auth/login.md\n',
      'utf8',
    );
    const rescanned = await manager.scanSiblingCapabilityOverlaps(project, 'add-mfa-prompt');
    expect(rescanned).toEqual([
      {
        siblingSlug: 'refactor-login',
        overlappingCapabilities: ['specs/auth/login.md'],
        siblingWorktreePath: first.worktreePath,
      },
    ]);
  });

  it('self-heals moved SPECOVO_HOME and target repository worktree pointers via git worktree repair', async () => {
    const wt = await manager.provisionWorktree({
      project,
      slug: 'migrate-me',
    });
    await fs.writeFile(path.join(wt.worktreePath, 'src', 'feature.ts'), 'export const migrated = true;\n', 'utf8');
    await runGit(wt.worktreePath, ['add', 'src/feature.ts']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Commit before server migration']);

    // Simulate moving BOTH SPECOVO_HOME and target repository to a new host directory prefix!
    const migratedRoot = path.join(tempRoot, 'new-server-prefix');
    const migratedHome = path.join(migratedRoot, 'specovo-home');
    const migratedRepo = path.join(migratedRoot, 'target-code-repo');
    await fs.mkdir(migratedRoot, { recursive: true });
    await fs.rename(specovoHome, migratedHome);
    await fs.rename(targetRepoPath, migratedRepo);

    const migratedManager = new SingleWorktreeManager({ specovoHome: migratedHome });
    const migratedProject: ExecutionProjectConfig = {
      ...project,
      repoPath: migratedRepo,
    };
    const migratedWorktreePath = migratedManager.getWorktreePath(project.name, 'migrate-me');

    // Before repair, git inside the moved worktree fails because `.git` still points to the old path
    const beforeRepair = await runGit(migratedWorktreePath, ['status'], { allowFailure: true });
    expect(beforeRepair.exitCode).not.toBe(0);

    // Running `repairProjectWorktrees` heals bidirectional `.git` pointers automatically
    const repairResult = await migratedManager.repairProjectWorktrees(migratedProject);
    expect(repairResult.repaired).toBe(true);
    expect(repairResult.repoPath).toBe(migratedRepo);
    expect(repairResult.repairedWorktreePaths).toEqual([migratedWorktreePath]);

    // `git status` and new commits inside the migrated worktree now succeed immediately!
    const afterRepairStatus = await runGit(migratedWorktreePath, ['status', '--porcelain']);
    expect(afterRepairStatus.stdout.trim()).toBe('');

    await fs.writeFile(
      path.join(migratedWorktreePath, 'src', 'after-move.ts'),
      'export const healed = true;\n',
      'utf8',
    );
    await runGit(migratedWorktreePath, ['add', 'src/after-move.ts']);
    await runGit(migratedWorktreePath, ['commit', '-m', 'Commit after git worktree repair']);
    expect(await getRefSha(migratedRepo, 'refs/heads/specovo/migrate-me')).toBe(
      await getRefSha(migratedWorktreePath, 'HEAD'),
    );
  });

  it('tears down flattened worktree cleanly on [ Abandon & Close ] (and preserves branch when preserveBranch is true)', async () => {
    const baseHeadBefore = await getRefSha(targetRepoPath, 'refs/heads/develop');
    const wt = await manager.provisionWorktree({ project, slug: 'export-csv' });

    await fs.writeFile(path.join(wt.worktreePath, 'src', 'csv.ts'), 'export const csv = 1;\n', 'utf8');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Partial work']);
    await fs.writeFile(path.join(wt.worktreePath, 'src', 'wip.ts'), 'dirty', 'utf8');
    await fs.writeFile(path.join(wt.artifactsPath, 'capture.png'), 'keep-me', 'utf8');

    const teardown = await manager.teardownWorktree({ project, slug: 'export-csv' });
    expect(teardown.removedWorktree).toBe(true);
    expect(teardown.deletedBranch).toBe(true);

    await expect(fs.access(wt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/export-csv')).toBeNull();
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseHeadBefore);
    // Sibling artifacts survive teardown cleanly
    expect(await fs.readFile(path.join(wt.artifactsPath, 'capture.png'), 'utf8')).toBe('keep-me');

    // Detached-ref workflow teardown with `preserveBranch: true` keeps `specovo/<slug>` branch
    const detachedWt = await manager.provisionWorktree({
      project,
      slug: 'detached-keep',
      baseRef: baseHeadBefore!,
    });
    await manager.teardownWorktree({
      project,
      slug: 'detached-keep',
      preserveBranch: true,
    });
    await expect(fs.access(detachedWt.worktreePath)).rejects.toThrow();
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/detached-keep')).toBe(baseHeadBefore);
  });

  it('rejects traversal slugs and target repositories nested inside SPECOVO_HOME', async () => {
    await expect(
      manager.provisionWorktree({ project, slug: '../escape' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionWorktree({ project, slug: '--upload-pack=evil' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionWorktree({
        project: {
          ...project,
          repoPath: path.join(specovoHome, 'nested-target'),
        },
        slug: 'bad-nesting',
      }),
    ).rejects.toThrow(PathSecurityError);
  });

  it('enforces 4-layer workflow slug uniqueness across state/, worktrees/, Git branches, and base-tree spec/changes + archive', async () => {
    // 1. Existing `state/<slug>.jsonc` (even historical `merged`)
    manager.store.writeWorkflowState({
      slug: 'hist-auth',
      project: project.name,
      threadId: 'omt_hist_1',
      requesterId: 'ou_maint_alice',
      stage: 'merged',
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    });
    await expect(
      manager.assertWorkflowSlugAvailable({ project, slug: 'hist-auth' }),
    ).rejects.toThrow(/already exists.*stage: merged/);

    // 2. Existing Git branch `specovo/<slug>` without `state/` record (e.g. after SPECOVO_HOME reset)
    await runGit(targetRepoPath, ['branch', 'specovo/stale-branch', 'HEAD']);
    await expect(
      manager.assertWorkflowSlugAvailable({ project, slug: 'stale-branch' }),
    ).rejects.toThrow(/Git branch "specovo\/stale-branch" already exists/);
    await expect(
      manager.provisionWorktree({ project, slug: 'stale-branch' }),
    ).rejects.toThrow(/Git branch "specovo\/stale-branch" already exists/);

    // 3. Existing `spec/changes/<slug>` or `spec/changes/archive/<YYYY-MM-DD>-<slug>` on target base ref
    await fs.mkdir(path.join(targetRepoPath, 'spec', 'changes', 'active-in-tree'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(targetRepoPath, 'spec', 'changes', 'active-in-tree', 'proposal.md'),
      '## Why\nTest\n',
      'utf8',
    );
    await fs.mkdir(
      path.join(targetRepoPath, 'spec', 'changes', 'archive', '2026-12-15-archived-feat'),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(
        targetRepoPath,
        'spec',
        'changes',
        'archive',
        '2026-12-15-archived-feat',
        'proposal.md',
      ),
      '## Why\nArchived\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['add', 'spec/changes']);
    await runGit(targetRepoPath, ['commit', '-m', 'Add active and archived changes']);

    await expect(
      manager.assertWorkflowSlugAvailable({ project, slug: 'active-in-tree' }),
    ).rejects.toThrow(/spec\/changes\/active-in-tree/);
    await expect(
      manager.assertWorkflowSlugAvailable({ project, slug: 'archived-feat' }),
    ).rejects.toThrow(/spec\/changes\/archive\/2026-12-15-archived-feat/);

    // Fresh distinct semantic slug passes cleanly
    await expect(
      manager.assertWorkflowSlugAvailable({ project, slug: 'archived-feat-v2' }),
    ).resolves.toBeUndefined();
  });
});

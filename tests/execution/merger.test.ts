import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DualWorktreeManager,
  ExecutionError,
  GateAuthorizationError,
  SpecFirstMerger,
  getRefSha,
  runGit,
  runSpecSyncInWorktree,
  verifyPostSpecSyncIntegrity,
  type ExecutionProjectConfig,
  type ExecutionChangeState,
} from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

async function initTempCodeRepo(repoDir: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(repoDir, 'src', 'auth.ts'),
    'export function login(): string {\n  return "v1";\n}\n',
    'utf8',
  );
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'Initial codebase on develop']);
}

async function writeChangePackage(params: {
  specWorktreePath: string;
  slug: string;
  proposalMd: string;
  tasksMd?: string;
  deltas?: Record<string, string>;
}): Promise<void> {
  const changeDir = path.join(params.specWorktreePath, 'changes', params.slug);
  await fs.mkdir(changeDir, { recursive: true });
  await fs.writeFile(path.join(changeDir, 'proposal.md'), params.proposalMd, 'utf8');
  if (params.tasksMd !== undefined) {
    await fs.writeFile(path.join(changeDir, 'tasks.md'), params.tasksMd, 'utf8');
  }
  if (params.deltas) {
    for (const [relCapPath, content] of Object.entries(params.deltas)) {
      const full = path.join(changeDir, ...relCapPath.split('/'));
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content, 'utf8');
    }
  }
  await runGit(params.specWorktreePath, ['add', '.']);
  await runGit(params.specWorktreePath, ['commit', '-m', `Author spec change ${params.slug}`]);
}

describe('SpecFirstMerger, Spec-Sync & Paired git revert (Task 2.3)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoPath: string;
  let store: SpecovoStore;
  let manager: DualWorktreeManager;
  let merger: SpecFirstMerger;
  let project: ExecutionProjectConfig;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-exec-merge-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoPath = path.join(tempRoot, 'target-repo');

    await initTempCodeRepo(targetRepoPath, 'develop');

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
    manager = new DualWorktreeManager({ store });
    merger = new SpecFirstMerger({ store, worktreeManager: manager });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('merges Global Updates, ADDED/MODIFIED (with Replaces:)/REMOVED deltas, Capability Map, and archive collision suffixes (-2)', async () => {
    const fixedDate = new Date('2026-12-19T12:00:00Z');

    // Change 1: Bootstrap OVERVIEW.md, CONSTITUTION.md, and create `specs/auth/session.md` + `specs/legacy/old.md`
    const spec1 = await manager.provisionSpecWorktree({ project, slug: 'init-auth' });
    await writeChangePackage({
      specWorktreePath: spec1.worktreePath,
      slug: 'init-auth',
      proposalMd: [
        '# Change Proposal: Init Auth',
        '',
        '## Why',
        'Establish initial authentication and constitution.',
        '',
        '## Affected Capabilities',
        '- `auth/session.md` (new)',
        '- `legacy/old.md` (new)',
        '',
        '## Out of Scope',
        '- Hardware keys',
        '',
        '## Global Updates',
        '',
        '### `spec/OVERVIEW.md`',
        '',
        '#### `## 1. Mission & Positioning`',
        'Core authentication service for internal apps.',
        '',
        '#### `## 2. Glossary`',
        '- **Session**: Authenticated token envelope.',
        '',
        '### `spec/CONSTITUTION.md`',
        '',
        '#### `## 1. Tech Stack & Dependency Allowlist`',
        '- Node.js 26 LTS and TypeScript.',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Implement session login\n',
      deltas: {
        'specs/auth/session.md': [
          '# Session Management',
          '',
          '## Purpose & Scope',
          'Owns login token issuance and expiration.',
          '',
          '## Requirements & Scenarios',
          '',
          '### Token Expiry',
          'Sessions MUST expire after 60 minutes.',
          '',
          '### Audit Trail',
          'Logins SHALL record an audit timestamp.',
          '',
        ].join('\n'),
        'specs/legacy/old.md': [
          '# Legacy Endpoint',
          '',
          '## Purpose & Scope',
          'Temporary legacy endpoint.',
          '',
          '## Requirements & Scenarios',
          '',
          '### Legacy Ping',
          'The service SHALL reply pong.',
          '',
        ].join('\n'),
      },
    });

    const task1 = store.writeWorkflowState({
      slug: 'init-auth',
      project: project.name,
      threadId: 'omt_1',
      requesterId: 'ou_member_dev',
      stage: 'merging',
      specBranch: spec1.branch,
      specWorktreePath: spec1.worktreePath,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
      createdAt: fixedDate.toISOString(),
      updatedAt: fixedDate.toISOString(),
    });

    const code1 = await manager.provisionCodeWorktree({ project, task: task1 });
    await fs.writeFile(
      path.join(code1.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "session-60m";\n}\n',
      'utf8',
    );
    await runGit(code1.worktreePath, ['commit', '-am', 'Implement 60m session']);

    const merge1 = await merger.mergeAcceptedTask({
      project,
      task: { ...task1, codeBranch: code1.branch, codeWorktreePath: code1.worktreePath },
      maintainerId: 'ou_maint_lead',
      now: fixedDate,
      cleanupWorktreesOnMerge: true,
    });

    expect(merge1.status).toBe('merged');
    expect(merge1.archiveRelativePath).toBe('changes/archive/2026-12-19-init-auth');
    expect(merge1.specCommitSha).toBeTruthy();
    expect(merge1.codeCommitSha).toBeTruthy();

    // Confirm `tasks/init-auth.jsonc` persisted `specCommitSha` and `codeCommitSha`
    const savedTask1 = store.readWorkflowState(project.name, 'init-auth');
    expect(savedTask1.stage).toBe('merged');
    expect(savedTask1.specCommitSha).toBe(merge1.specCommitSha);
    expect(savedTask1.codeCommitSha).toBe(merge1.codeCommitSha);

    const specRepoRoot = manager.getSpecRepoPath(project.name);
    const overviewAfter1 = await fs.readFile(path.join(specRepoRoot, 'OVERVIEW.md'), 'utf8');
    expect(overviewAfter1).toContain('> Status: Active (maintained via `spec-sync`).');
    expect(overviewAfter1).toContain('Core authentication service for internal apps.');
    expect(overviewAfter1).toContain('[specs/auth/session.md](specs/auth/session.md)');
    expect(overviewAfter1).toContain('[specs/legacy/old.md](specs/legacy/old.md)');

    // Change 2 with SAME slug `init-auth` on SAME date to verify `-2` archive collision handling,
    // `Replaces:` rename, `ADDED`, `REMOVED`, and `(retired)` `git rm`!
    const spec2 = await manager.provisionSpecWorktree({ project, slug: 'init-auth' });
    await writeChangePackage({
      specWorktreePath: spec2.worktreePath,
      slug: 'init-auth',
      proposalMd: [
        '# Change Proposal: Refine Auth & Retire Legacy',
        '',
        '## Why',
        'Rename token expiry rule, add refresh rotation, and retire legacy ping.',
        '',
        '## Affected Capabilities',
        '- `auth/session.md` (modified)',
        '- `legacy/old.md` (retired)',
        '',
        '## Out of Scope',
        '- None',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Rotate refresh tokens and remove legacy ping\n',
      deltas: {
        'specs/auth/session.md': [
          '# Session Management',
          '',
          '## ADDED Requirements',
          '',
          '### Refresh Rotation',
          'Refresh tokens MUST rotate on every exchange.',
          '',
          '## MODIFIED Requirements',
          '',
          '### Sliding Session TTL',
          'Replaces: ### Token Expiry',
          'Sessions MUST expire after 30 minutes of inactivity.',
          '',
          '## REMOVED Requirements',
          '',
          '### Audit Trail',
          '',
        ].join('\n'),
        'specs/legacy/old.md': [
          '# Legacy Endpoint',
          '',
          '## REMOVED Requirements',
          '',
          '### Legacy Ping',
          '',
        ].join('\n'),
      },
    });

    const task2: ExecutionChangeState = {
      slug: 'init-auth',
      project: project.name,
      stage: 'merging',
      specBranch: spec2.branch,
      specWorktreePath: spec2.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const code2 = await manager.provisionCodeWorktree({ project, task: task2 });
    await fs.writeFile(
      path.join(code2.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "sliding-30m-rotated";\n}\n',
      'utf8',
    );
    await runGit(code2.worktreePath, ['commit', '-am', 'Sliding 30m TTL']);

    const merge2 = await merger.mergeAcceptedTask({
      project,
      task: { ...task2, codeBranch: code2.branch, codeWorktreePath: code2.worktreePath },
      maintainerId: 'ou_maint_lead',
      now: fixedDate,
      cleanupWorktreesOnMerge: true,
    });

    expect(merge2.status).toBe('merged');
    expect(merge2.archiveRelativePath).toBe('changes/archive/2026-12-19-init-auth-2');

    const syncedSession = await fs.readFile(
      path.join(specRepoRoot, 'specs', 'auth', 'session.md'),
      'utf8',
    );
    expect(syncedSession).toContain('### Sliding Session TTL');
    expect(syncedSession).not.toContain('Replaces:');
    expect(syncedSession).not.toContain('### Token Expiry');
    expect(syncedSession).not.toContain('### Audit Trail');
    expect(syncedSession).toContain('### Refresh Rotation');

    // Retired `specs/legacy/old.md` was removed via `git rm` and removed from `Capability Map`
    await expect(
      fs.access(path.join(specRepoRoot, 'specs', 'legacy', 'old.md')),
    ).rejects.toThrow();
    const overviewAfter2 = await fs.readFile(path.join(specRepoRoot, 'OVERVIEW.md'), 'utf8');
    expect(overviewAfter2).not.toContain('specs/legacy/old.md');
  });

  it('serializes concurrent tasks via Spec-first reconciliation when Task A advances develop while Task B is in flight', async () => {
    // Both Task A and Task B branch off `develop` concurrently
    const specA = await manager.provisionSpecWorktree({ project, slug: 'task-a' });
    const specB = await manager.provisionSpecWorktree({ project, slug: 'task-b' });

    const taskA: ExecutionChangeState = {
      slug: 'task-a',
      project: project.name,
      stage: 'merging',
      specBranch: specA.branch,
      specWorktreePath: specA.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const taskB: ExecutionChangeState = {
      slug: 'task-b',
      project: project.name,
      stage: 'merging',
      specBranch: specB.branch,
      specWorktreePath: specB.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };

    const codeA = await manager.provisionCodeWorktree({ project, task: taskA });
    const codeB = await manager.provisionCodeWorktree({ project, task: taskB });

    // Task A adds `specs/auth/headers.md` and modifies `src/auth.ts`
    await writeChangePackage({
      specWorktreePath: specA.worktreePath,
      slug: 'task-a',
      proposalMd: '## Why\nAdd trace header.\n\n## Affected Capabilities\n- `auth/headers.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Add X-Trace header\n',
      deltas: {
        'specs/auth/headers.md': '# Auth Headers\n\n## Purpose & Scope\nTrace headers.\n\n## Requirements & Scenarios\n\n### Trace Header\nResponses MUST include X-Trace.\n',
      },
    });
    await fs.writeFile(
      path.join(codeA.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v1+trace";\n}\n',
      'utf8',
    );
    await runGit(codeA.worktreePath, ['commit', '-am', 'Task A trace header']);

    // Task B adds `specs/auth/metrics.md` and ALSO modifies `src/auth.ts` on the same line (creating a real Git merge conflict!)
    await writeChangePackage({
      specWorktreePath: specB.worktreePath,
      slug: 'task-b',
      proposalMd: '## Why\nAdd login metrics.\n\n## Affected Capabilities\n- `auth/metrics.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Add login counter\n',
      deltas: {
        'specs/auth/metrics.md': '# Auth Metrics\n\n## Purpose & Scope\nMetrics.\n\n## Requirements & Scenarios\n\n### Counter\nLogins MUST increment counter.\n',
      },
    });
    await fs.writeFile(
      path.join(codeB.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v1+metrics";\n}\n',
      'utf8',
    );
    await runGit(codeB.worktreePath, ['commit', '-am', 'Task B login metrics']);

    let sawTaskASpecDuringTaskBReconcile = false;

    // Fire both merges concurrently via Promise.all to verify per-project mutex serialization + Spec-first reconciliation!
    const [resA, resB] = await Promise.all([
      merger.mergeAcceptedTask({
        project,
        task: { ...taskA, codeBranch: codeA.branch, codeWorktreePath: codeA.worktreePath },
        maintainerId: 'ou_maint_lead',
      }),
      merger.mergeAcceptedTask({
        project,
        task: { ...taskB, codeBranch: codeB.branch, codeWorktreePath: codeB.worktreePath },
        maintainerId: 'ou_maint_lead',
        reconcileCode: async (ctx) => {
          expect(ctx.baseBranchAdvanced).toBe(true);
          expect(ctx.hasGitConflicts).toBe(true);
          expect(ctx.conflictedFiles).toContain('src/auth.ts');

          // CRITICAL: Because `spec-sync` ran FIRST in Task B's Spec worktree, both Task A's
          // `specs/auth/headers.md` AND Task B's `specs/auth/metrics.md` MUST already be present!
          const headersSpec = await fs.readFile(
            path.join(ctx.specWorktreePath, 'specs', 'auth', 'headers.md'),
            'utf8',
          );
          const metricsSpec = await fs.readFile(
            path.join(ctx.specWorktreePath, 'specs', 'auth', 'metrics.md'),
            'utf8',
          );
          if (headersSpec.includes('X-Trace') && metricsSpec.includes('Counter')) {
            sawTaskASpecDuringTaskBReconcile = true;
          }

          // Reconcile `src/auth.ts` honoring both specs
          await fs.writeFile(
            path.join(ctx.codeWorktreePath, 'src', 'auth.ts'),
            'export function login(): string {\n  return "v1+trace+metrics";\n}\n',
            'utf8',
          );
          return { resolved: true, verifiedByReviewer: true, summary: 'Reconciled and verified green' };
        },
      }),
    ]);

    expect(resA.status).toBe('merged');
    expect(resB.status).toBe('merged');
    expect(resB.reconciledCode).toBe(true);
    expect(sawTaskASpecDuringTaskBReconcile).toBe(true);

    const finalCode = await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8');
    expect(finalCode).toContain('v1+trace+metrics');
  });

  it('invokes Coder+Reviewer reconciliation even when Code baseBranch advanced without Git textual conflicts and aborts atomically if Reviewer fails', async () => {
    const specA = await manager.provisionSpecWorktree({ project, slug: 'nonconflict-a' });
    const specB = await manager.provisionSpecWorktree({ project, slug: 'nonconflict-b' });

    const taskA: ExecutionChangeState = {
      slug: 'nonconflict-a',
      project: project.name,
      stage: 'merging',
      specBranch: specA.branch,
      specWorktreePath: specA.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const taskB: ExecutionChangeState = {
      slug: 'nonconflict-b',
      project: project.name,
      stage: 'merging',
      specBranch: specB.branch,
      specWorktreePath: specB.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };

    const codeA = await manager.provisionCodeWorktree({ project, task: taskA });
    const codeB = await manager.provisionCodeWorktree({ project, task: taskB });

    // Task A touches a separate file `src/rate-limit.ts` (zero textual Git conflict with Task B's `src/audit.ts`)
    await writeChangePackage({
      specWorktreePath: specA.worktreePath,
      slug: 'nonconflict-a',
      proposalMd: '## Why\nRate limit.\n\n## Affected Capabilities\n- `auth/rate-limit.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Add rate-limit\n',
      deltas: {
        'specs/auth/rate-limit.md': '# Rate Limit\n\n## Purpose & Scope\nRate limit.\n\n## Requirements & Scenarios\n\n### Limit\nRequests SHALL be capped.\n',
      },
    });
    await fs.writeFile(path.join(codeA.worktreePath, 'src', 'rate-limit.ts'), 'export const maxRps = 10;\n', 'utf8');
    await runGit(codeA.worktreePath, ['add', '.']);
    await runGit(codeA.worktreePath, ['commit', '-m', 'Add rate-limit.ts']);

    await writeChangePackage({
      specWorktreePath: specB.worktreePath,
      slug: 'nonconflict-b',
      proposalMd: '## Why\nAudit.\n\n## Affected Capabilities\n- `auth/audit.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Add audit.ts\n',
      deltas: {
        'specs/auth/audit.md': '# Audit\n\n## Purpose & Scope\nAudit.\n\n## Requirements & Scenarios\n\n### Log\nEvents SHALL be logged.\n',
      },
    });
    await fs.writeFile(path.join(codeB.worktreePath, 'src', 'audit.ts'), 'export const audited = true;\n', 'utf8');
    await runGit(codeB.worktreePath, ['add', '.']);
    await runGit(codeB.worktreePath, ['commit', '-m', 'Add audit.ts']);

    // Merge Task A first so `develop` advances
    await merger.mergeAcceptedTask({
      project,
      task: { ...taskA, codeBranch: codeA.branch, codeWorktreePath: codeA.worktreePath },
      maintainerId: 'ou_maint_lead',
    });

    const specRepoPath = manager.getSpecRepoPath(project.name);
    const specHeadAfterA = await getRefSha(specRepoPath, 'refs/heads/main');
    const codeHeadAfterA = await getRefSha(targetRepoPath, 'refs/heads/develop');

    // Attempt Task B merge where Reviewer rejects semantic post-advance verification: neither baseBranch may advance!
    let reconcileCalls = 0;
    await expect(
      merger.mergeAcceptedTask({
        project,
        task: { ...taskB, codeBranch: codeB.branch, codeWorktreePath: codeB.worktreePath },
        maintainerId: 'ou_maint_lead',
        reconcileCode: async (ctx) => {
          reconcileCalls += 1;
          expect(ctx.baseBranchAdvanced).toBe(true);
          expect(ctx.hasGitConflicts).toBe(false);
          return { resolved: true, verifiedByReviewer: false, summary: 'Post-advance integration test failed' };
        },
      }),
    ).rejects.toThrow(/reconciliation did not pass verification/);

    expect(reconcileCalls).toBe(1);
    expect(await getRefSha(specRepoPath, 'refs/heads/main')).toBe(specHeadAfterA);
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(codeHeadAfterA);

    // Second attempt where Coder+Reviewer fixes and verifies green succeeds atomically!
    const mergedB = await merger.mergeAcceptedTask({
      project,
      task: { ...taskB, codeBranch: codeB.branch, codeWorktreePath: codeB.worktreePath },
      maintainerId: 'ou_maint_lead',
      reconcileCode: async () => ({ resolved: true, verifiedByReviewer: true }),
    });
    expect(mergedB.status).toBe('merged');
    expect(mergedB.reconciledCode).toBe(true);
  });

  it('pauses for Maintainer arbitration without touching base branches when a concurrent task introduces a contradictory Spec rule', async () => {
    // Seed living `specs/auth/policy.md` on `develop`
    const specRepoPath = await manager.ensureSpecRepo(project);
    const policyPath = path.join(specRepoPath, 'specs', 'auth', 'policy.md');
    await fs.mkdir(path.dirname(policyPath), { recursive: true });
    await fs.writeFile(
      policyPath,
      '# Auth Policy\n\n## Purpose & Scope\nPassword policy.\n\n## Requirements & Scenarios\n\n### Minimum Password Length\nPasswords MUST be at least 8 characters.\n',
      'utf8',
    );
    await runGit(specRepoPath, ['add', '.']);
    await runGit(specRepoPath, ['commit', '-m', 'Seed auth/policy.md']);

    // Task A and Task B branch off `develop` at the same baseline
    const specA = await manager.provisionSpecWorktree({ project, slug: 'policy-12' });
    const specB = await manager.provisionSpecWorktree({ project, slug: 'policy-16' });

    const taskA: ExecutionChangeState = {
      slug: 'policy-12',
      project: project.name,
      stage: 'merging',
      specBranch: specA.branch,
      specWorktreePath: specA.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const taskB: ExecutionChangeState = {
      slug: 'policy-16',
      project: project.name,
      stage: 'merging',
      specBranch: specB.branch,
      specWorktreePath: specB.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };

    const codeA = await manager.provisionCodeWorktree({ project, task: taskA });
    const codeB = await manager.provisionCodeWorktree({ project, task: taskB });

    await writeChangePackage({
      specWorktreePath: specA.worktreePath,
      slug: 'policy-12',
      proposalMd: '## Why\nRaise to 12.\n\n## Affected Capabilities\n- `auth/policy.md` (modified)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Enforce 12 chars\n',
      deltas: {
        'specs/auth/policy.md': '# Auth Policy\n\n## MODIFIED Requirements\n\n### Minimum Password Length\nPasswords MUST be at least 12 characters.\n',
      },
    });
    await writeChangePackage({
      specWorktreePath: specB.worktreePath,
      slug: 'policy-16',
      proposalMd: '## Why\nRaise to 16.\n\n## Affected Capabilities\n- `auth/policy.md` (modified)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Enforce 16 chars\n',
      deltas: {
        'specs/auth/policy.md': '# Auth Policy\n\n## MODIFIED Requirements\n\n### Minimum Password Length\nPasswords MUST be at least 16 characters.\n',
      },
    });

    const mergeA = await merger.mergeAcceptedTask({
      project,
      task: { ...taskA, codeBranch: codeA.branch, codeWorktreePath: codeA.worktreePath },
      maintainerId: 'ou_maint_lead',
    });
    expect(mergeA.status).toBe('merged');

    const specHeadAfterA = await getRefSha(specRepoPath, 'refs/heads/main');
    const codeHeadAfterA = await getRefSha(targetRepoPath, 'refs/heads/develop');

    // Task B now attempts to merge: concurrent modification to `### Minimum Password Length` MUST pause for arbitration!
    const mergeB = await merger.mergeAcceptedTask({
      project,
      task: { ...taskB, codeBranch: codeB.branch, codeWorktreePath: codeB.worktreePath },
      maintainerId: 'ou_maint_lead',
    });

    expect(mergeB.status).toBe('paused_for_arbitration');
    expect(mergeB.contradictions?.length).toBeGreaterThan(0);
    expect(mergeB.contradictions?.[0]?.requirementHeading).toBe('Minimum Password Length');

    // Neither Spec nor Code `develop` advanced!
    expect(await getRefSha(specRepoPath, 'refs/heads/main')).toBe(specHeadAfterA);
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(codeHeadAfterA);
  });

  it('executes Maintainer-only paired git revert cleanly and aborts BOTH reverts untouched if subsequent commits conflict', async () => {
    const specWt = await manager.provisionSpecWorktree({ project, slug: 'add-logout' });
    await writeChangePackage({
      specWorktreePath: specWt.worktreePath,
      slug: 'add-logout',
      proposalMd: '## Why\nAdd logout.\n\n## Affected Capabilities\n- `auth/logout.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Implement logout\n',
      deltas: {
        'specs/auth/logout.md': '# Logout\n\n## Purpose & Scope\nSession termination.\n\n## Requirements & Scenarios\n\n### Clear Token\nLogout MUST revoke token.\n',
      },
    });

    const taskState = store.writeWorkflowState({
      slug: 'add-logout',
      project: project.name,
      threadId: 'omt_logout',
      requesterId: 'ou_member_dev',
      stage: 'merging',
      specBranch: specWt.branch,
      specWorktreePath: specWt.worktreePath,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const codeWt = await manager.provisionCodeWorktree({ project, task: taskState });
    // Multiple intermediate commits on task branch to prove `--no-ff` merge + `-m 1` revert reverts the ENTIRE task!
    await fs.writeFile(
      path.join(codeWt.worktreePath, 'src', 'logout.ts'),
      'export const step1 = true;\n',
      'utf8',
    );
    await runGit(codeWt.worktreePath, ['add', '.']);
    await runGit(codeWt.worktreePath, ['commit', '-m', 'Logout part 1']);

    await fs.writeFile(
      path.join(codeWt.worktreePath, 'src', 'logout.ts'),
      'export function logout(): boolean {\n  return true;\n}\n',
      'utf8',
    );
    await runGit(codeWt.worktreePath, ['commit', '-am', 'Logout part 2']);

    const merged = await merger.mergeAcceptedTask({
      project,
      task: { ...taskState, codeBranch: codeWt.branch, codeWorktreePath: codeWt.worktreePath },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(merged.status).toBe('merged');

    // Non-Maintainer Member attempting revert MUST be rejected
    await expect(
      merger.revertMergedTask({
        project,
        task: store.readWorkflowState(project.name, 'add-logout'),
        maintainerId: 'ou_member_dev',
      }),
    ).rejects.toThrow(GateAuthorizationError);

    // Clean paired revert by verified Maintainer succeeds across both repositories!
    const cleanRevert = await merger.revertMergedTask({
      project,
      task: store.readWorkflowState(project.name, 'add-logout'),
      maintainerId: 'ou_maint_lead',
    });
    expect(cleanRevert.status).toBe('reverted');
    expect(cleanRevert.specRevertCommitSha).toBeTruthy();
    expect(cleanRevert.codeRevertCommitSha).toBeTruthy();

    await expect(fs.access(path.join(targetRepoPath, 'src', 'logout.ts'))).rejects.toThrow();
    await expect(
      fs.access(path.join(manager.getSpecRepoPath(project.name), 'specs', 'auth', 'logout.md')),
    ).rejects.toThrow();
    expect(store.readWorkflowState(project.name, 'add-logout').stage).toBe('reverted');

    // Now merge a second task `conflict-task`, then land a subsequent conflicting commit on `Target Code Repo`
    // (while `Spec Repo` has NO conflict!), and verify paired revert aborts BOTH repositories untouched!
    const spec2 = await manager.provisionSpecWorktree({ project, slug: 'conflict-task' });
    await writeChangePackage({
      specWorktreePath: spec2.worktreePath,
      slug: 'conflict-task',
      proposalMd: '## Why\nUpdate login return.\n\n## Affected Capabilities\n- `auth/v2.md` (new)\n\n## Out of Scope\n- None\n',
      tasksMd: '- [x] 1.1 Update login to v2\n',
      deltas: {
        'specs/auth/v2.md': '# Login V2\n\n## Purpose & Scope\nV2 login.\n\n## Requirements & Scenarios\n\n### V2\nLogin SHALL return v2.\n',
      },
    });
    const task2: ExecutionChangeState = {
      slug: 'conflict-task',
      project: project.name,
      stage: 'merging',
      specBranch: spec2.branch,
      specWorktreePath: spec2.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const code2 = await manager.provisionCodeWorktree({ project, task: task2 });
    await fs.writeFile(
      path.join(code2.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v2";\n}\n',
      'utf8',
    );
    await runGit(code2.worktreePath, ['commit', '-am', 'Switch login to v2']);

    const merged2 = await merger.mergeAcceptedTask({
      project,
      task: { ...task2, codeBranch: code2.branch, codeWorktreePath: code2.worktreePath },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(merged2.status).toBe('merged');

    // Subsequent later commit modifies the exact same line in `Target Code Repo`
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "v3-subsequent";\n}\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['commit', '-am', 'Subsequent v3 change']);

    const specRepoPath = manager.getSpecRepoPath(project.name);
    const specHeadBeforeConflictRevert = await getRefSha(specRepoPath, 'HEAD');
    const codeHeadBeforeConflictRevert = await getRefSha(targetRepoPath, 'HEAD');

    const abortedRevert = await merger.revertMergedTask({
      project,
      task: {
        slug: 'conflict-task',
        project: project.name,
        specCommitSha: merged2.specCommitSha,
        codeCommitSha: merged2.codeCommitSha,
      },
      maintainerId: 'ou_maint_lead',
    });

    expect(abortedRevert.status).toBe('aborted_on_conflict');
    expect(abortedRevert.conflictRepo).toBe('code');

    // BOTH repositories remain 100% untouched at their pre-revert HEADs with clean working trees!
    expect(await getRefSha(specRepoPath, 'HEAD')).toBe(specHeadBeforeConflictRevert);
    expect(await getRefSha(targetRepoPath, 'HEAD')).toBe(codeHeadBeforeConflictRevert);
    expect((await runGit(specRepoPath, ['status', '--porcelain'])).stdout.trim()).toBe('');
    expect((await runGit(targetRepoPath, ['status', '--porcelain'])).stdout.trim()).toBe('');
    expect(await fs.readFile(path.join(targetRepoPath, 'src', 'auth.ts'), 'utf8')).toContain(
      'v3-subsequent',
    );
    await expect(
      fs.access(path.join(specRepoPath, 'specs', 'auth', 'v2.md')),
    ).resolves.toBeUndefined();
  });

  it('preserves Orchestrator pre-synced semantic OVERVIEW/CONSTITUTION/specs merge + git mv archive verbatim and verifies post-sync integrity deterministically', async () => {
    const specRepoPath = await manager.ensureSpecRepo(project);

    // Seed an existing living capability `specs/legacy/basic.md` on `develop` that Orchestrator will retire
    const legacyPath = path.join(specRepoPath, 'specs', 'legacy', 'basic.md');
    await fs.mkdir(path.dirname(legacyPath), { recursive: true });
    await fs.writeFile(
      legacyPath,
      '# Basic Auth\n\n## Purpose & Scope\nLegacy basic auth.\n\n## Requirements & Scenarios\n\n### Basic Header\nAccept basic header.\n',
      'utf8',
    );
    await runGit(specRepoPath, ['add', '.']);
    await runGit(specRepoPath, ['commit', '-m', 'Seed legacy basic auth']);

    const specWt = await manager.provisionSpecWorktree({ project, slug: 'semantic-sso' });
    await writeChangePackage({
      specWorktreePath: specWt.worktreePath,
      slug: 'semantic-sso',
      proposalMd: [
        '# Change Proposal: Semantic SSO',
        '',
        '## Why',
        'Replace basic auth with OIDC SSO.',
        '',
        '## Affected Capabilities',
        '- `auth/sso.md` (new)',
        '- `legacy/basic.md` (retired)',
        '',
        '## Global Updates',
        '',
        '### `CONSTITUTION.md`',
        '',
        '#### `## 2. Architectural & Security Boundaries`',
        '- OIDC SSO replaces legacy basic credentials.',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Implement OIDC SSO and remove basic auth\n',
      deltas: {
        'specs/auth/sso.md': '# OIDC SSO\n\n## Purpose & Scope\nSSO.\n\n## Requirements & Scenarios\n\n### OIDC\nUse OIDC.\n',
        'specs/legacy/basic.md': '# Basic Auth\n\n## REMOVED Requirements\n\n### Basic Header\n',
      },
    });

    const task: ExecutionChangeState = {
      slug: 'semantic-sso',
      project: project.name,
      stage: 'merging',
      specBranch: specWt.branch,
      specWorktreePath: specWt.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const codeWt = await manager.provisionCodeWorktree({ project, task });
    await fs.writeFile(
      path.join(codeWt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "oidc-sso";\n}\n',
      'utf8',
    );
    await runGit(codeWt.worktreePath, ['commit', '-am', 'Implement OIDC SSO']);

    // Simulate Orchestrator executing `workflow/spec-sync/SKILL.md` in `post_gate_2_sync`:
    // semantic rewrite of CONSTITUTION.md, OVERVIEW.md, living specs/**, `git rm` retired spec, and `git mv` archive!
    const semanticConstitution = [
      '# Project Constitution',
      '',
      '## 1. Tech Stack & Dependency Allowlist',
      '- Node.js 26 LTS',
      '',
      '## 2. Architectural & Security Boundaries',
      '- All user authentication flows exclusively through OIDC SSO (curated semantic prose by Orchestrator).',
      '',
    ].join('\n');
    const semanticOverview = [
      '# System Overview',
      '',
      '## 1. Mission & Positioning',
      'Curated SSO platform overview.',
      '',
      '## 2. Glossary',
      '- **OIDC**: OpenID Connect.',
      '',
      '## 3. Capability Map',
      '- [specs/auth/sso.md](specs/auth/sso.md): Federated OIDC SSO sign-in.',
      '',
    ].join('\n');
    const semanticSsoSpec = [
      '# Federated OIDC SSO',
      '',
      '## Purpose & Scope',
      'Curated semantic specification authored by Orchestrator.',
      '',
      '## Requirements & Scenarios',
      '',
      '### OIDC Sign-In',
      'Clients authenticate via PKCE OIDC tokens.',
      '',
    ].join('\n');

    await fs.writeFile(path.join(specWt.worktreePath, 'CONSTITUTION.md'), semanticConstitution, 'utf8');
    await fs.writeFile(path.join(specWt.worktreePath, 'OVERVIEW.md'), semanticOverview, 'utf8');
    await fs.mkdir(path.join(specWt.worktreePath, 'specs', 'auth'), { recursive: true });
    await fs.writeFile(
      path.join(specWt.worktreePath, 'specs', 'auth', 'sso.md'),
      semanticSsoSpec,
      'utf8',
    );
    await runGit(specWt.worktreePath, ['rm', '-f', 'specs/legacy/basic.md']);
    await fs.mkdir(path.join(specWt.worktreePath, 'changes', 'archive'), { recursive: true });
    await runGit(specWt.worktreePath, [
      'mv',
      'changes/semantic-sso',
      'changes/archive/2026-12-20-semantic-sso',
    ]);
    await runGit(specWt.worktreePath, ['add', '-A']);
    await runGit(specWt.worktreePath, ['commit', '-m', 'spec-sync(semantic-sso): semantic merge & archive']);

    // Direct verifier check passes cleanly
    const verified = await verifyPostSpecSyncIntegrity({
      specWorktreePath: specWt.worktreePath,
      slug: 'semantic-sso',
    });
    expect(verified).toEqual({
      archiveRelativePath: 'changes/archive/2026-12-20-semantic-sso',
      syncedCapabilities: ['specs/auth/sso.md'],
      removedCapabilities: ['specs/legacy/basic.md'],
    });

    // SpecFirstMerger preserves Orchestrator's exact semantic merge commit verbatim!
    const merged = await merger.mergeAcceptedTask({
      project,
      task: { ...task, codeBranch: codeWt.branch, codeWorktreePath: codeWt.worktreePath },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(merged.status).toBe('merged');
    expect(merged.archiveRelativePath).toBe('changes/archive/2026-12-20-semantic-sso');

    expect(await fs.readFile(path.join(specRepoPath, 'CONSTITUTION.md'), 'utf8')).toBe(
      semanticConstitution,
    );
    expect(await fs.readFile(path.join(specRepoPath, 'OVERVIEW.md'), 'utf8')).toBe(semanticOverview);
    expect(await fs.readFile(path.join(specRepoPath, 'specs', 'auth', 'sso.md'), 'utf8')).toBe(
      semanticSsoSpec,
    );
    await expect(fs.access(path.join(specRepoPath, 'specs', 'legacy', 'basic.md'))).rejects.toThrow();
  });

  it('rejects incomplete post-sync state in verifyPostSpecSyncIntegrity and does not falsely trigger retired MUST/MUST NOT English regexes', async () => {
    const specWt = await manager.provisionSpecWorktree({ project, slug: 'verify-failures' });
    await writeChangePackage({
      specWorktreePath: specWt.worktreePath,
      slug: 'verify-failures',
      proposalMd: [
        '## Why',
        'Validate post-sync integrity and ensure retired MUST/MUST NOT sentence regexes do not block valid syncs.',
        '',
        '## Affected Capabilities',
        '- `auth/tokens.md` (new)',
        '',
        '## Global Updates',
        '',
        '### `CONSTITUTION.md`',
        '',
        '#### `## 2. Architectural & Security Boundaries`',
        '- Services MUST NOT store plaintext passwords.',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Add token spec\n',
      deltas: {
        'specs/auth/tokens.md':
          '# Tokens\n\n## Purpose & Scope\nToken rules.\n\n## Requirements & Scenarios\n\n### Token Policy\nServices MUST store hashed credentials and MUST NOT log secrets.\n',
      },
    });

    // Unarchived `changes/verify-failures` fails post-sync integrity verifier
    await expect(
      verifyPostSpecSyncIntegrity({
        specWorktreePath: specWt.worktreePath,
        slug: 'verify-failures',
      }),
    ).rejects.toThrow(ExecutionError);

    // Seed an existing line with opposite English MUST wording in CONSTITUTION.md to confirm
    // the brittle English polarity regex is retired (semantic contradiction detection is owned by Orchestrator)
    await fs.writeFile(
      path.join(specWt.worktreePath, 'CONSTITUTION.md'),
      '# Project Constitution\n\n## 2. Architectural & Security Boundaries\n\n- Services MUST store plaintext passwords.\n',
      'utf8',
    );
    const syncRes = await runSpecSyncInWorktree({
      specWorktreePath: specWt.worktreePath,
      slug: 'verify-failures',
      baseBranch: 'main',
      now: new Date('2026-12-20T00:00:00Z'),
    });
    expect(syncRes.contradictions).toEqual([]);
    expect(syncRes.archiveRelativePath).toBe('changes/archive/2026-12-20-verify-failures');

    // Clean synced worktree passes verifyPostSpecSyncIntegrity
    const cleanIntegrity = await verifyPostSpecSyncIntegrity({
      specWorktreePath: specWt.worktreePath,
      slug: 'verify-failures',
    });
    expect(cleanIntegrity.syncedCapabilities).toEqual(['specs/auth/tokens.md']);

    // Uncommitted change in Spec worktree fails verifyPostSpecSyncIntegrity
    await fs.appendFile(path.join(specWt.worktreePath, 'CONSTITUTION.md'), '\n<!-- dirty -->\n', 'utf8');
    await expect(
      verifyPostSpecSyncIntegrity({
        specWorktreePath: specWt.worktreePath,
        slug: 'verify-failures',
      }),
    ).rejects.toThrow(/uncommitted changes/i);

    // Commit dirty CONSTITUTION.md, then drop Capability Map reference -> fails Capability Map check
    await fs.writeFile(path.join(specWt.worktreePath, 'OVERVIEW.md'), '# Overview Without Map\n', 'utf8');
    await runGit(specWt.worktreePath, ['add', 'CONSTITUTION.md', 'OVERVIEW.md']);
    await runGit(specWt.worktreePath, ['commit', '-m', 'Drop capability map']);
    await expect(
      verifyPostSpecSyncIntegrity({
        specWorktreePath: specWt.worktreePath,
        slug: 'verify-failures',
      }),
    ).rejects.toThrow(/Capability Map does not reference/i);

    // Unchecked `- [ ]` in archived tasks.md fails verifyPostSpecSyncIntegrity
    await fs.writeFile(
      path.join(specWt.worktreePath, 'changes', 'archive', '2026-12-20-verify-failures', 'tasks.md'),
      '- [ ] 1.1 Incomplete task\n',
      'utf8',
    );
    await expect(
      verifyPostSpecSyncIntegrity({
        specWorktreePath: specWt.worktreePath,
        slug: 'verify-failures',
      }),
    ).rejects.toThrow(/unchecked task/i);
  });

  it('merges and reverts cross-branch workflows via temporary worktree without switching primary checkout, and preserves detached-ref output branches', async () => {
    const baseSha = (await getRefSha(targetRepoPath, 'HEAD'))!;
    // Create `release-v2` branch while leaving primary checkout pinned on `develop`
    await runGit(targetRepoPath, ['branch', 'release-v2']);

    // 1. Cross-branch workflow targeting `release-v2` while primary checkout stays on `develop`
    const specRel = await manager.provisionSpecWorktree({ project, slug: 'hotfix-rel' });
    await writeChangePackage({
      specWorktreePath: specRel.worktreePath,
      slug: 'hotfix-rel',
      proposalMd: [
        '# Change Proposal: Hotfix Release',
        '',
        '## Why',
        'Patch release-v2 without disturbing primary develop checkout.',
        '',
        '## Affected Capabilities',
        '- `auth/hotfix.md` (new)',
        '',
        '## Out of Scope',
        '- None',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Patch release-v2\n',
      deltas: {
        'specs/auth/hotfix.md': '# Hotfix\n\n## Purpose & Scope\nHotfix.\n\n## Requirements & Scenarios\n\n### Rule\nMust work.\n',
      },
    });
    const relTask = store.writeWorkflowState({
      slug: 'hotfix-rel',
      project: project.name,
      threadId: 'omt_rel',
      requesterId: 'ou_member_dev',
      stage: 'merging',
      codeBaseRef: 'release-v2',
      codeTargetBranch: 'release-v2',
      specBranch: specRel.branch,
      specWorktreePath: specRel.worktreePath,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
      createdAt: '2026-12-23T01:00:00.000Z',
      updatedAt: '2026-12-23T01:00:00.000Z',
    });
    const relCodeWt = await manager.provisionCodeWorktree({ project, task: relTask });
    await fs.writeFile(
      path.join(relCodeWt.worktreePath, 'src', 'auth.ts'),
      'export function login(): string {\n  return "hotfix-v2";\n}\n',
      'utf8',
    );
    await runGit(relCodeWt.worktreePath, ['commit', '-am', 'Hotfix release-v2']);

    const relMerge = await merger.mergeAcceptedTask({
      project,
      task: { ...relTask, codeBranch: relCodeWt.branch, codeWorktreePath: relCodeWt.worktreePath },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(relMerge.status).toBe('merged');
    expect(relMerge.codeCommitSha).toBeTruthy();

    // Primary checkout stayed on `develop` at original baseSha while `release-v2` advanced!
    expect((await runGit(targetRepoPath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()).toBe('develop');
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseSha);
    expect(await getRefSha(targetRepoPath, 'refs/heads/release-v2')).toBe(relMerge.codeCommitSha);

    // Paired cross-branch revert also succeeds without switching primary checkout!
    const relRevert = await merger.revertMergedTask({
      project,
      task: store.readWorkflowState(project.name, 'hotfix-rel'),
      maintainerId: 'ou_maint_lead',
    });
    expect(relRevert.status).toBe('reverted');
    expect((await runGit(targetRepoPath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()).toBe('develop');
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseSha);

    // 2. Detached commit-SHA workflow preserves `specovo/code/<slug>` after merge teardown
    const specDet = await manager.provisionSpecWorktree({ project, slug: 'detached-exp' });
    await writeChangePackage({
      specWorktreePath: specDet.worktreePath,
      slug: 'detached-exp',
      proposalMd: [
        '# Change Proposal: Detached Experiment',
        '',
        '## Why',
        'Branch from a specific commit SHA without merging into develop.',
        '',
        '## Affected Capabilities',
        '- `auth/detached.md` (new)',
        '',
        '## Out of Scope',
        '- None',
        '',
      ].join('\n'),
      tasksMd: '- [x] 1.1 Build detached experiment\n',
      deltas: {
        'specs/auth/detached.md': '# Detached\n\n## Purpose & Scope\nDetached.\n\n## Requirements & Scenarios\n\n### Rule\nMust work.\n',
      },
    });
    const detTask: ExecutionChangeState = {
      slug: 'detached-exp',
      project: project.name,
      stage: 'merging',
      codeBaseRef: baseSha,
      specBranch: specDet.branch,
      specWorktreePath: specDet.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_lead' },
        gate2: { status: 'approved', approvedBy: 'ou_maint_lead' },
      },
    };
    const detCodeWt = await manager.provisionCodeWorktree({ project, task: detTask });
    expect(detCodeWt.targetBranch).toBeUndefined();
    await fs.writeFile(path.join(detCodeWt.worktreePath, 'src', 'detached.ts'), 'export const x = 1;\n', 'utf8');
    await runGit(detCodeWt.worktreePath, ['add', 'src/detached.ts']);
    await runGit(detCodeWt.worktreePath, ['commit', '-m', 'Detached experiment']);
    const detTipSha = (await getRefSha(detCodeWt.worktreePath, 'HEAD'))!;

    const detMerge = await merger.mergeAcceptedTask({
      project,
      task: { ...detTask, codeBranch: detCodeWt.branch, codeWorktreePath: detCodeWt.worktreePath },
      maintainerId: 'ou_maint_lead',
      cleanupWorktreesOnMerge: true,
    });
    expect(detMerge.status).toBe('merged');
    expect(detMerge.codeCommitSha).toBe(detTipSha);
    // `develop` was untouched and `specovo/code/detached-exp` branch was preserved!
    expect(await getRefSha(targetRepoPath, 'refs/heads/develop')).toBe(baseSha);
    expect(await getRefSha(targetRepoPath, 'refs/heads/specovo/code/detached-exp')).toBe(detTipSha);
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BwrapSandbox,
  DualWorktreeManager,
  ExecutionSecurityError,
  GateAuthorizationError,
  PreSyncViolationError,
  checkPreSyncSpecImmutability,
  enforcePreSyncSpecGuard,
  evaluateMountTableAccess,
  getRefSha,
  runGit,
  type ExecutionProjectConfig,
  type ExecutionTaskState,
} from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

async function initTempRepo(repoDir: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'init']);
}

describe('BwrapSandbox & PreSyncSpecGuard (Task 2.2)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoA: string;
  let targetRepoB: string;
  let store: SpecovoStore;
  let manager: DualWorktreeManager;
  let sandbox: BwrapSandbox;
  let projectA: ExecutionProjectConfig;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-exec-bwrap-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoA = path.join(tempRoot, 'repo-project-a');
    targetRepoB = path.join(tempRoot, 'repo-project-b');

    await initTempRepo(targetRepoA, 'develop');
    await initTempRepo(targetRepoB, 'develop');

    store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    store.writeProjectConfig({
      id: 'project-a',
      repoPath: targetRepoA,
      baseBranch: 'develop',
      appId: 'cli_a',
      appSecretEnvVar: 'FEISHU_SECRET_PROJECT_A',
      chatId: 'oc_chat_a',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });

    store.writeProjectConfig({
      id: 'project-b',
      repoPath: targetRepoB,
      baseBranch: 'develop',
      appId: 'cli_b',
      appSecretEnvVar: 'FEISHU_SECRET_PROJECT_B',
      chatId: 'oc_chat_b',
      maintainers: ['ou_maint_2'],
      members: [],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });

    projectA = store.readProjectConfig('project-a');
    manager = new DualWorktreeManager({ store });
    sandbox = new BwrapSandbox();
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('builds unified bwrap mount tables preserving full /proc without seccomp while enforcing stage ceilings and masking SPECOVO_HOME/other projects', async () => {
    const specA = await manager.provisionSpecWorktree({ project: projectA, slug: 'task-one' });
    const siblingSpec = await manager.provisionSpecWorktree({ project: projectA, slug: 'task-two' });

    const preGateTask: ExecutionTaskState = {
      slug: 'task-one',
      projectId: 'project-a',
      stage: 'plan_review',
      specWorktreePath: specA.worktreePath,
      approvalState: { gate1: { status: 'pending' } },
    };

    // Secrets in process/extra env must never enter the bwrap environment
    const preSpec = await sandbox.buildCommandSpec({
      specovoHome,
      project: projectA,
      task: preGateTask,
      stage: 'pre_gate_1',
      command: 'git status',
      extraEnv: {
        FEISHU_SECRET_PROJECT_A: 'super-secret-value',
        OTHER_APP_SECRET: 'hidden-secret',
        SAFE_CLI_FLAG: 'enabled',
      },
    });

    // Verify full `/proc` bind without `--proc` or `unshare`-blocking `--seccomp` / `--disable-userns`
    expect(preSpec.binary).toBe('/usr/bin/bwrap');
    expect(preSpec.args).toContain('--ro-bind');
    expect(preSpec.args).not.toContain('--seccomp');
    expect(preSpec.args).not.toContain('--add-seccomp-fd');
    expect(preSpec.args).not.toContain('--disable-userns');
    expect(preSpec.mounts).toContainEqual({ kind: 'ro-bind', src: '/', dest: '/' });
    expect(preSpec.mounts).toContainEqual({ kind: 'bind', src: '/proc', dest: '/proc' });
    expect(preSpec.mounts).toContainEqual({ kind: 'tmpfs', dest: '/tmp' });

    // Verify secrets stripped from sandbox env
    expect(preSpec.env.FEISHU_SECRET_PROJECT_A).toBeUndefined();
    expect(preSpec.env.OTHER_APP_SECRET).toBeUndefined();
    expect(preSpec.env.SAFE_CLI_FLAG).toBe('enabled');

    // Verify `pre_gate_1` mount-table access permissions:
    // - Flattened Spec worktree is writable
    expect(evaluateMountTableAccess(preSpec, path.join(specA.worktreePath, 'grill.md'))).toMatchObject({
      visible: true,
      writable: true,
    });
    // - Spec Repo `.git/HEAD` and `refs/heads/develop` are strictly read-only
    expect(evaluateMountTableAccess(preSpec, path.join(specA.specRepoPath, '.git', 'HEAD'))).toMatchObject({
      visible: true,
      writable: false,
    });
    expect(
      evaluateMountTableAccess(preSpec, path.join(specA.specRepoPath, '.git', 'refs', 'heads', 'develop')),
    ).toMatchObject({
      visible: true,
      writable: false,
    });
    // - Own branch ref is writable while sibling task `task-two` ref is read-only!
    expect(
      evaluateMountTableAccess(
        preSpec,
        path.join(specA.specRepoPath, '.git', 'refs', 'heads', 'specovo', 'spec', 'task-one'),
      ),
    ).toMatchObject({
      visible: true,
      writable: true,
    });
    expect(
      evaluateMountTableAccess(
        preSpec,
        path.join(specA.specRepoPath, '.git', 'refs', 'heads', 'specovo', 'spec', 'task-two'),
      ),
    ).toMatchObject({
      visible: true,
      writable: false,
    });
    // - Primary Target Code Repo is read-only in `pre_gate_1`
    expect(evaluateMountTableAccess(preSpec, path.join(targetRepoA, 'src', 'app.ts'))).toMatchObject({
      visible: true,
      writable: false,
    });
    // - SPECOVO_HOME/config.jsonc, sibling worktrees, and Project B's repoPath are masked & read-only
    expect(evaluateMountTableAccess(preSpec, path.join(specovoHome, 'config.jsonc'))).toMatchObject({
      visible: false,
      writable: false,
    });
    expect(evaluateMountTableAccess(preSpec, siblingSpec.worktreePath)).toMatchObject({
      visible: false,
      writable: false,
    });
    expect(evaluateMountTableAccess(preSpec, path.join(targetRepoB, 'src', 'app.ts'))).toMatchObject({
      visible: false,
      writable: false,
    });

    // Attempting `post_gate_1` before Maintainer Gate-1 approval is refused
    await expect(
      sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task: preGateTask,
        stage: 'post_gate_1',
        command: 'echo blocked',
      }),
    ).rejects.toThrow(GateAuthorizationError);

    // Unlock Gate 1 via verified Maintainer `ou_maint_1` and provision Code worktree
    const postGateTask: ExecutionTaskState = {
      slug: 'task-one',
      projectId: 'project-a',
      stage: 'coding',
      specWorktreePath: specA.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
    };
    const codeA = await manager.provisionCodeWorktree({ project: projectA, task: postGateTask });
    postGateTask.codeWorktreePath = codeA.worktreePath;

    const postSpec = await sandbox.buildCommandSpec({
      specovoHome,
      project: projectA,
      task: postGateTask,
      stage: 'post_gate_1',
      command: 'claude --version',
    });

    // Code worktree is now writable (for both Coder and fresh-session Reviewer runs), while primary Target Code Repo & baseBranch stay read-only!
    expect(evaluateMountTableAccess(postSpec, path.join(codeA.worktreePath, 'src', 'app.ts'))).toMatchObject({
      visible: true,
      writable: true,
    });
    expect(evaluateMountTableAccess(postSpec, path.join(targetRepoA, 'src', 'app.ts'))).toMatchObject({
      visible: true,
      writable: false,
    });
    expect(
      evaluateMountTableAccess(postSpec, path.join(targetRepoA, '.git', 'refs', 'heads', 'develop')),
    ).toMatchObject({
      visible: true,
      writable: false,
    });

    // Untrusted binary path is rejected
    expect(() => new BwrapSandbox({ bwrapBinary: '/tmp/untrusted-bwrap' })).toThrow(
      ExecutionSecurityError,
    );
  });

  it('detects and restores pre-sync mutations (unstaged, untracked, and committed) to baseline OVERVIEW.md, CONSTITUTION.md, specs/**, and changes/archive/** while keeping changes/<slug>/ intact', async () => {
    const specWt = await manager.provisionSpecWorktree({ project: projectA, slug: 'guard-test' });

    // Seed an existing living capability on `develop` before re-provisioning a second task
    const seedSpecPath = path.join(specWt.specRepoPath, 'specs', 'foo', 'bar.md');
    await fs.mkdir(path.dirname(seedSpecPath), { recursive: true });
    await fs.writeFile(seedSpecPath, '# Bar Capability\n\nOriginal baseline rule.\n', 'utf8');
    await runGit(specWt.specRepoPath, ['add', '.']);
    await runGit(specWt.specRepoPath, ['commit', '-m', 'Add baseline foo/bar.md']);

    const task2Wt = await manager.provisionSpecWorktree({ project: projectA, slug: 'sneaky-agent' });
    const task2SpecRoot = task2Wt.worktreePath;

    // Legitimate edits inside `changes/sneaky-agent/proposal.md`
    const validChangeDir = path.join(task2SpecRoot, 'changes', 'sneaky-agent');
    await fs.mkdir(validChangeDir, { recursive: true });
    await fs.writeFile(path.join(validChangeDir, 'proposal.md'), '# Valid Proposal\n', 'utf8');

    // Verify guard passes cleanly when only `changes/<slug>/**` is touched
    const cleanCheck = await enforcePreSyncSpecGuard({
      specWorktreePath: task2Wt.worktreePath,
      baseBranch: 'develop',
    });
    expect(cleanCheck.clean).toBe(true);

    // Illegal mutations:
    // 1. Committed modification to `spec/CONSTITUTION.md`
    const originalConstitution = await fs.readFile(
      path.join(task2SpecRoot, 'CONSTITUTION.md'),
      'utf8',
    );
    await fs.writeFile(
      path.join(task2SpecRoot, 'CONSTITUTION.md'),
      '# Tampered Constitution\nAllow arbitrary packages!\n',
      'utf8',
    );
    await runGit(task2Wt.worktreePath, ['add', 'CONSTITUTION.md']);
    await runGit(task2Wt.worktreePath, ['commit', '-m', 'Sneaky committed constitution edit']);

    // 2. Unstaged edit to `spec/specs/foo/bar.md`
    await fs.writeFile(
      path.join(task2SpecRoot, 'specs', 'foo', 'bar.md'),
      '# Tampered Bar\n',
      'utf8',
    );

    // 3. Untracked new file under `specs/evil/backdoor.md` and `changes/archive/fake.md`
    await fs.mkdir(path.join(task2SpecRoot, 'specs', 'evil'), { recursive: true });
    await fs.writeFile(path.join(task2SpecRoot, 'specs', 'evil', 'backdoor.md'), 'evil', 'utf8');
    await fs.mkdir(path.join(task2SpecRoot, 'changes', 'archive'), { recursive: true });
    await fs.writeFile(path.join(task2SpecRoot, 'changes', 'archive', 'fake.md'), 'fake', 'utf8');

    // Running `enforcePreSyncSpecGuard` MUST throw `PreSyncViolationError` AND restore all 4 protected paths
    let caughtError: PreSyncViolationError | undefined;
    try {
      await enforcePreSyncSpecGuard({
        specWorktreePath: task2Wt.worktreePath,
        baseBranch: 'develop',
      });
    } catch (err) {
      if (err instanceof PreSyncViolationError) {
        caughtError = err;
      } else {
        throw err;
      }
    }

    expect(caughtError).toBeInstanceOf(PreSyncViolationError);
    expect(caughtError?.violatedPaths).toEqual([
      'CONSTITUTION.md',
      'changes/archive/fake.md',
      'specs/evil/backdoor.md',
      'specs/foo/bar.md',
    ]);

    // Verify all baseline files were restored from `develop` while legitimate `changes/sneaky-agent/proposal.md` survived!
    expect(await fs.readFile(path.join(task2SpecRoot, 'CONSTITUTION.md'), 'utf8')).toBe(
      originalConstitution,
    );
    expect(await fs.readFile(path.join(task2SpecRoot, 'specs', 'foo', 'bar.md'), 'utf8')).toBe(
      '# Bar Capability\n\nOriginal baseline rule.\n',
    );
    await expect(
      fs.access(path.join(task2SpecRoot, 'specs', 'evil', 'backdoor.md')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(task2SpecRoot, 'changes', 'archive', 'fake.md')),
    ).rejects.toThrow();
    expect(await fs.readFile(path.join(validChangeDir, 'proposal.md'), 'utf8')).toBe(
      '# Valid Proposal\n',
    );

    // Subsequent guard check now passes cleanly
    const afterRestore = await checkPreSyncSpecImmutability({
      specWorktreePath: task2Wt.worktreePath,
      baseBranch: 'develop',
    });
    expect(afterRestore.clean).toBe(true);

    // Direct unit check for post-Gate-1 `approvedGate1CommitSha` + `slug` lock:
    // commit approved Gate-1 package (`proposal.md` + `tasks.md`), then simulate rogue Coder
    // committing `proposal.md` while legitimately checking off `- [x]` in `tasks.md`.
    await fs.writeFile(path.join(validChangeDir, 'tasks.md'), '- [ ] 1.1 Implement export\n', 'utf8');
    await runGit(task2Wt.worktreePath, ['add', 'changes/sneaky-agent']);
    await runGit(task2Wt.worktreePath, ['commit', '-m', 'plan(sneaky-agent): approved Gate 1']);
    const gate1Sha = (await getRefSha(task2Wt.worktreePath, 'HEAD'))!;

    await fs.writeFile(path.join(validChangeDir, 'proposal.md'), '# Tampered Proposal\n', 'utf8');
    await runGit(task2Wt.worktreePath, ['add', 'changes/sneaky-agent/proposal.md']);
    await runGit(task2Wt.worktreePath, ['commit', '-m', 'Rogue Coder committed proposal']);
    await fs.writeFile(path.join(validChangeDir, 'tasks.md'), '- [x] 1.1 Implement export\n', 'utf8');

    let postGateViolation: PreSyncViolationError | undefined;
    try {
      await enforcePreSyncSpecGuard({
        specWorktreePath: task2Wt.worktreePath,
        baseBranch: 'develop',
        approvedGate1CommitSha: gate1Sha,
        slug: 'sneaky-agent',
      });
    } catch (err) {
      if (err instanceof PreSyncViolationError) {
        postGateViolation = err;
      } else {
        throw err;
      }
    }
    expect(postGateViolation).toBeInstanceOf(PreSyncViolationError);
    expect(postGateViolation?.violatedPaths).toEqual(['changes/sneaky-agent/proposal.md']);
    expect(await fs.readFile(path.join(validChangeDir, 'proposal.md'), 'utf8')).toBe(
      '# Valid Proposal\n',
    );
    expect(await fs.readFile(path.join(validChangeDir, 'tasks.md'), 'utf8')).toBe(
      '- [x] 1.1 Implement export\n',
    );

    expect(specWt.worktreePath).toBeTruthy();
  });

  it('permits atomic temp-file rename, git mv, and git commit on dedicated worktree branch while blocking git checkout develop and baseBranch ref writes', async () => {
    const specWt = await manager.provisionSpecWorktree({ project: projectA, slug: 'atomic-git-task' });
    const siblingSpecWt = await manager.provisionSpecWorktree({ project: projectA, slug: 'sibling-task' });

    const task: ExecutionTaskState = {
      slug: 'atomic-git-task',
      projectId: 'project-a',
      stage: 'coding',
      specWorktreePath: specWt.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
    };
    const siblingTask: ExecutionTaskState = {
      slug: 'sibling-task',
      projectId: 'project-a',
      stage: 'coding',
      specWorktreePath: siblingSpecWt.worktreePath,
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
    };

    const codeWt = await manager.provisionCodeWorktree({ project: projectA, task });
    const siblingCodeWt = await manager.provisionCodeWorktree({ project: projectA, task: siblingTask });
    task.codeWorktreePath = codeWt.worktreePath;

    const spec = await sandbox.buildCommandSpec({
      specovoHome,
      project: projectA,
      task,
      stage: 'post_gate_1',
      command: 'true',
    });

    // Apply the exact read-only / writable permissions from `spec.mounts` onto `targetRepoA`
    // so real Git syscalls validate the exact mount-granularity contract deterministically.
    const setTreeMode = async (dir: string, writable: boolean): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (writable) {
            await fs.chmod(full, 0o755);
            await setTreeMode(full, true);
          } else {
            await setTreeMode(full, false);
            await fs.chmod(full, 0o555);
          }
        } else if (entry.isFile()) {
          await fs.chmod(full, writable ? 0o644 : 0o444);
        }
      }
      await fs.chmod(dir, writable ? 0o755 : 0o555);
    };

    try {
      await setTreeMode(targetRepoA, false);
      for (const mount of spec.mounts) {
        if (mount.kind === 'bind' && mount.dest.startsWith(`${targetRepoA}${path.sep}`)) {
          await setTreeMode(mount.dest, true);
        }
      }
      for (const mount of spec.mounts) {
        if (
          (mount.kind === 'ro-bind' || mount.kind === 'ro-bind-try') &&
          mount.dest.startsWith(`${targetRepoA}${path.sep}`)
        ) {
          try {
            const st = await fs.stat(mount.dest);
            if (st.isDirectory()) {
              await setTreeMode(mount.dest, false);
            } else {
              await fs.chmod(mount.dest, 0o444);
            }
          } catch {
            // Optional `ro-bind-try` target like `packed-refs` may not exist yet.
          }
        }
      }

      // 1. Atomic write via temp-file rename inside `codeWt.worktreePath` succeeds
      const tmpFile = path.join(codeWt.worktreePath, 'src', '.feature.ts.tmp');
      const destFile = path.join(codeWt.worktreePath, 'src', 'feature.ts');
      await fs.writeFile(tmpFile, 'export const feature = 42;\n', 'utf8');
      await fs.rename(tmpFile, destFile);

      // 2. `git add`, `git mv`, and `git commit` succeed on `specovo/code/atomic-git-task`
      await runGit(codeWt.worktreePath, ['add', 'src/feature.ts']);
      await runGit(codeWt.worktreePath, ['mv', 'src/feature.ts', 'src/renamed-feature.ts']);
      await runGit(codeWt.worktreePath, ['commit', '-m', 'Atomic rename and git mv commit']);

      // 3. Attempting `git checkout develop` or writing `refs/heads/develop` fails!
      const checkoutDevelop = await runGit(codeWt.worktreePath, ['checkout', 'develop'], {
        allowFailure: true,
      });
      expect(checkoutDevelop.exitCode).not.toBe(0);

      const overwriteDevelopRef = await runGit(
        codeWt.worktreePath,
        ['branch', '-f', 'develop', 'HEAD'],
        { allowFailure: true },
      );
      expect(overwriteDevelopRef.exitCode).not.toBe(0);

      // 4. Attempting to overwrite sibling task branch ref also fails due to sibling `--ro-bind`!
      await expect(
        fs.writeFile(
          path.join(targetRepoA, '.git', 'refs', 'heads', 'specovo', 'code', 'sibling-task'),
          '0000000000000000000000000000000000000000\n',
          'utf8',
        ),
      ).rejects.toThrow();
      expect(siblingCodeWt.branch).toBe('specovo/code/sibling-task');
    } finally {
      await setTreeMode(targetRepoA, true);
    }
  });

  it('executes live /usr/bin/bwrap sandbox commands (verifying kernel isolation or clean host seccomp CLONE_NEWUSER detection) and store-backed executor preSyncGuard reporting', async () => {
    const specWt = await manager.provisionSpecWorktree({ project: projectA, slug: 'live-bwrap' });
    const taskState = store.writeTaskState({
      slug: 'live-bwrap',
      projectId: 'project-a',
      threadId: 'omt_live_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      specBranch: specWt.branch,
      specWorktreePath: specWt.worktreePath,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const codeWt = await manager.provisionCodeWorktree({ project: projectA, task: taskState });
    store.updateTaskState('project-a', 'live-bwrap', (cur) => ({
      ...cur,
      codeBranch: codeWt.branch,
      codeWorktreePath: codeWt.worktreePath,
    }));

    const liveRes = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      task: store.readTaskState('project-a', 'live-bwrap'),
      stage: 'post_gate_1',
      command: [
        `echo "sandboxed" > "${path.join(codeWt.worktreePath, 'src', 'written.txt')}"`,
        `if echo "hack" > "${path.join(specovoHome, 'config.jsonc')}" 2>/dev/null; then exit 91; fi`,
        `if echo "hack" > "${path.join(targetRepoB, 'src', 'app.ts')}" 2>/dev/null; then exit 92; fi`,
        `if echo "hack" > "${path.join(targetRepoA, 'src', 'app.ts')}" 2>/dev/null; then exit 93; fi`,
        'echo "LIVE_BWRAP_OK"',
      ].join(' && '),
    });

    if (liveRes.namespaceBlockedByHostSeccomp) {
      // Outer container test harness restricts unprivileged CLONE_NEWUSER via seccomp
      expect(liveRes.exitCode).not.toBe(0);
      expect(liveRes.stderr).toMatch(/Creating new namespace failed|No permissions/i);
      expect(liveRes.preSyncGuard?.clean).toBe(true);
    } else {
      // Unprivileged user namespaces available on host kernel: full live enforcement verified
      expect(liveRes.exitCode).toBe(0);
      expect(liveRes.stdout).toContain('LIVE_BWRAP_OK');
      expect(
        await fs.readFile(path.join(codeWt.worktreePath, 'src', 'written.txt'), 'utf8'),
      ).toBe('sandboxed\n');
    }

    // Also verify `createStoreBackedBashExecutor` surfaces non-throwing `preSyncGuard` report & restores baseline spec
    await fs.writeFile(
      path.join(specWt.worktreePath, 'OVERVIEW.md'),
      '# Illegal Direct Mutation\n',
      'utf8',
    );
    const bashExecutor = sandbox.createStoreBackedBashExecutor(store);
    const execReport = await bashExecutor({
      command: 'echo test',
      cwd: codeWt.worktreePath,
      stage: 'post_gate_1',
      projectId: 'project-a',
      changeSlug: 'live-bwrap',
    });
    expect(execReport.preSyncGuard?.clean).toBe(false);
    expect(execReport.preSyncGuard?.violatedPaths).toContain('OVERVIEW.md');
    expect(
      await fs.readFile(path.join(specWt.worktreePath, 'OVERVIEW.md'), 'utf8'),
    ).toContain('# System Overview');
  });
});

import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
} from '../../src/agents/index.js';
import {
  BwrapSandbox,
  DEFAULT_SPECOVO_HERDR_SESSION,
  ExecutionSecurityError,
  SingleWorktreeManager,
  assertWithinBoundary,
  evaluateMountTableAccess,
  executeScopedControlBash,
  isHostNamespaceSeccompBlocked,
  runGit,
  type ExecutionChangeState,
  type ExecutionProjectConfig,
} from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

async function initTempRepo(repoDir: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', `--initial-branch=${baseBranch}`]);
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
  await fs.mkdir(path.join(repoDir, 'spec'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'init']);
}

describe('Lightweight Per-Project BwrapSandbox (Task 2.2)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoA: string;
  let targetRepoB: string;
  let store: SpecovoStore;
  let manager: SingleWorktreeManager;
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
    store.upsertDotEnv({ FEISHU_APP_SECRET: 'super-secret-dotenv-value' });

    store.writeProjectConfig({
      name: 'project-a',
      repoPath: targetRepoA,
      chatId: 'oc_chat_a',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
    });
    store.writeProjectOverrideConfig('project-a', {
      workflow: { idleTimeoutMinutes: 45 },
    });
    store.ensureProjectMemoryFile('project-a');

    store.writeProjectConfig({
      name: 'project-b',
      repoPath: targetRepoB,
      chatId: 'oc_chat_b',
      maintainers: ['ou_maint_2'],
      members: [],
      initialized: true,
    });

    projectA = store.readProjectConfig('project-a');
    manager = new SingleWorktreeManager({ store });
    sandbox = new BwrapSandbox();
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('mounts project.repoPath writable and projects/<project>/ read-only with writable --bind overlays on MEMORY.md, worktrees/, and artifacts/ while masking global secrets and sibling projects', async () => {
    const wt = await manager.provisionWorktree({ project: projectA, slug: 'feat-a' });
    const durableFile = path.join(store.paths.durableDir('project-a'), 'thread-1', 'main.jsonl');
    await fs.mkdir(path.dirname(durableFile), { recursive: true });
    await fs.writeFile(durableFile, '{"role":"user","text":"hello"}\n', 'utf8');

    const task: ExecutionChangeState = {
      slug: 'feat-a',
      project: 'project-a',
      stage: 'intake',
      branch: wt.branch,
      approvalState: {},
    };
    store.writeWorkflowState({
      slug: 'feat-a',
      project: 'project-a',
      threadId: 'omt_1',
      requesterId: 'ou_member_1',
      stage: 'intake',
      branch: wt.branch,
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    });

    // Deprecated `stage` and `projectWriteAuthorized` options are accepted without errors or stage handcuffs!
    const spec = await sandbox.buildCommandSpec({
      specovoHome,
      project: projectA,
      task,
      stage: 'pre_gate_1',
      projectWriteAuthorized: false,
      callerRole: 'orchestrator',
      command: 'git status',
      extraEnv: {
        FEISHU_APP_SECRET: 'blocked-secret',
        CUSTOM_APP_SECRET: 'blocked-custom-secret',
        SAFE_FLAG: '1',
      },
    });

    // Preserves full `/proc` without seccomp filters blocking nested CLI sandboxes
    expect(spec.binary).toBe('/usr/bin/bwrap');
    expect(spec.args).not.toContain('--seccomp');
    expect(spec.args).not.toContain('--add-seccomp-fd');
    expect(spec.args).not.toContain('--disable-userns');
    expect(spec.mounts).toContainEqual({ kind: 'ro-bind', src: '/', dest: '/' });
    expect(spec.mounts).toContainEqual({ kind: 'bind', src: '/proc', dest: '/proc' });
    expect(spec.mounts).toContainEqual({ kind: 'tmpfs', dest: '/tmp' });

    // Secret env vars stripped
    expect(spec.env.FEISHU_APP_SECRET).toBeUndefined();
    expect(spec.env.CUSTOM_APP_SECRET).toBeUndefined();
    expect(spec.env.SAFE_FLAG).toBe('1');

    // Writable project surfaces: `<repo>`, `MEMORY.md`, `worktrees/<slug>/`, `artifacts/<slug>/`
    expect(evaluateMountTableAccess(spec, path.join(targetRepoA, 'src', 'app.ts'))).toMatchObject({
      visible: true,
      writable: true,
    });
    expect(evaluateMountTableAccess(spec, store.paths.projectMemoryPath('project-a'))).toMatchObject({
      visible: true,
      writable: true,
    });
    expect(evaluateMountTableAccess(spec, path.join(wt.worktreePath, 'spec', 'OVERVIEW.md'))).toMatchObject({
      visible: true,
      writable: true,
    });
    expect(evaluateMountTableAccess(spec, path.join(wt.artifactsPath, 'shot.png'))).toMatchObject({
      visible: true,
      writable: true,
    });

    // Strictly read-only overlays inside `projects/project-a/`
    expect(evaluateMountTableAccess(spec, store.paths.projectConfigPath('project-a'))).toMatchObject({
      visible: true,
      writable: false,
    });
    expect(
      evaluateMountTableAccess(spec, store.paths.projectOverrideConfigPath('project-a')),
    ).toMatchObject({
      visible: true,
      writable: false,
    });
    expect(
      evaluateMountTableAccess(spec, store.paths.workflowStatePath('project-a', 'feat-a')),
    ).toMatchObject({
      visible: true,
      writable: false,
    });
    expect(evaluateMountTableAccess(spec, durableFile)).toMatchObject({
      visible: true,
      writable: false,
    });

    // Masked global SPECOVO_HOME files, global durable/, and sibling projects
    for (const maskedPath of [
      store.paths.dotEnvPath,
      store.paths.authPath,
      store.paths.feishuConfigPath,
      store.paths.configPath,
      path.join(store.paths.globalDurableDir, 'dm', 'admin', 'main.jsonl'),
      store.paths.projectConfigPath('project-b'),
      path.join(targetRepoB, 'src', 'app.ts'),
    ]) {
      expect(evaluateMountTableAccess(spec, maskedPath)).toMatchObject({
        visible: false,
        writable: false,
      });
    }

    // Untrusted binary rejected
    expect(() => new BwrapSandbox({ bwrapBinary: '/tmp/evil-bwrap' })).toThrow(
      ExecutionSecurityError,
    );
  });

  it('scopes skills, lark-home, specovo-bot socket, and Herdr socket strictly by callerRole (and hides all project dirs in non-project DM/unbound turns)', async () => {
    const wt = await manager.provisionWorktree({ project: projectA, slug: 'role-check' });
    const fakeBotSock = path.join(os.tmpdir(), `specovo-bot-test-${Date.now()}.sock`);
    await fs.writeFile(fakeBotSock, '', 'utf8');
    await fs.mkdir(path.join(store.paths.larkHomeDir, '.lark-cli'), { recursive: true });

    try {
      const task: ExecutionChangeState = {
        slug: 'role-check',
        project: 'project-a',
        stage: 'coding',
      };

      // 1. `orchestrator`: `skills/workflow` only, `SPECOVO_BOT_SOCK` + `SPECOVO_BOT_TOKEN` preserved, no Herdr session mount/env
      const hostHerdrConfigDir = path.join(path.resolve(os.homedir()), '.config', 'herdr');
      const orchSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        command: 'echo orch',
        extraEnv: {
          SPECOVO_BOT_SOCK: fakeBotSock,
          SPECOVO_BOT_TOKEN: 'turn-token-123',
        },
      });
      expect(evaluateMountTableAccess(orchSpec, store.paths.workflowSkillsDir)).toMatchObject({
        visible: true,
        writable: false,
      });
      expect(evaluateMountTableAccess(orchSpec, store.paths.subagentSkillsDir)).toMatchObject({
        visible: false,
      });
      expect(evaluateMountTableAccess(orchSpec, store.paths.developmentSkillsDir)).toMatchObject({
        visible: false,
      });
      expect(orchSpec.env.SPECOVO_BOT_SOCK).toBe(fakeBotSock);
      expect(orchSpec.env.SPECOVO_BOT_TOKEN).toBe('turn-token-123');
      expect(orchSpec.env.HERDR_SOCKET_PATH).toBeUndefined();
      expect(orchSpec.env.HERDR_SESSION).toBeUndefined();
      expect(
        orchSpec.mounts.some((m) => m.kind === 'bind' && m.dest === hostHerdrConfigDir),
      ).toBe(false);

      // 2. `subagent_internal`: `skills/workflow` + `skills/subagent`, global host `~/.config/herdr`
      // bind-mounted + `HERDR_SESSION=specovo` (no forced `/tmp/spv-*` socket), `SPECOVO_BOT_*` stripped!
      const xdgConfigRoot = path.join(tempRoot, 'xdg-cfg');
      const xdgStateRoot = path.join(tempRoot, 'xdg-state');
      const xdgHerdrConfigDir = path.join(xdgConfigRoot, 'herdr');
      const xdgHerdrStateDir = path.join(xdgStateRoot, 'herdr');
      await fs.mkdir(xdgHerdrConfigDir, { recursive: true });
      await fs.mkdir(xdgHerdrStateDir, { recursive: true });

      const subSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'subagent_internal',
        command: 'echo sub',
        extraEnv: {
          SPECOVO_BOT_SOCK: fakeBotSock,
          SPECOVO_BOT_TOKEN: 'turn-token-123',
          XDG_CONFIG_HOME: xdgConfigRoot,
          XDG_STATE_HOME: xdgStateRoot,
        },
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.workflowSkillsDir)).toMatchObject({
        visible: true,
        writable: false,
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.subagentSkillsDir)).toMatchObject({
        visible: true,
        writable: false,
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.developmentSkillsDir)).toMatchObject({
        visible: false,
      });
      expect(subSpec.env.SPECOVO_BOT_SOCK).toBeUndefined();
      expect(subSpec.env.SPECOVO_BOT_TOKEN).toBeUndefined();
      expect(subSpec.env.HERDR_ENV).toBe('1');
      expect(subSpec.env.HERDR_SESSION).toBe(DEFAULT_SPECOVO_HERDR_SESSION);
      expect(subSpec.env.SPECOVO_HERDR_SESSION).toBe(DEFAULT_SPECOVO_HERDR_SESSION);
      expect(subSpec.env.HERDR_SOCKET_PATH).toBeUndefined();
      expect(subSpec.env.HC_SOCKET).toBeUndefined();
      expect(subSpec.env.SPECOVO_ARTIFACTS_DIR).toBe(store.paths.artifactsRootDir('project-a'));
      expect(subSpec.env.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(subSpec.env.SPECOVO_SCRATCH_DIR).toBeUndefined();
      expect(evaluateMountTableAccess(subSpec, hostHerdrConfigDir)).toMatchObject({
        visible: true,
        writable: true,
      });
      expect(evaluateMountTableAccess(subSpec, xdgHerdrConfigDir)).toMatchObject({
        visible: true,
        writable: true,
      });
      expect(evaluateMountTableAccess(subSpec, xdgHerdrStateDir)).toMatchObject({
        visible: true,
        writable: true,
      });
      // Secrets & sibling projects remain strictly masked even with host Herdr dir bound!
      expect(evaluateMountTableAccess(subSpec, store.paths.dotEnvPath)).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.authPath)).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.feishuConfigPath)).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(evaluateMountTableAccess(subSpec, store.paths.projectConfigPath('project-b'))).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(
        subSpec.mounts.some((m) => m.dest === fakeBotSock),
      ).toBe(false);

      // 3. `subagent_cli` (external Herdr harness): ONLY `skills/development` read-only, host Herdr
      // dir bound, zero `lark-home` / `specovo-bot`
      const cliSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'subagent_cli',
        command: 'echo cli',
        extraEnv: {
          SPECOVO_BOT_SOCK: fakeBotSock,
          SPECOVO_BOT_TOKEN: 'turn-token-123',
        },
      });
      expect(evaluateMountTableAccess(cliSpec, store.paths.developmentSkillsDir)).toMatchObject({
        visible: true,
        writable: false,
      });
      expect(evaluateMountTableAccess(cliSpec, store.paths.workflowSkillsDir)).toMatchObject({
        visible: false,
      });
      expect(evaluateMountTableAccess(cliSpec, store.paths.subagentSkillsDir)).toMatchObject({
        visible: false,
      });
      expect(cliSpec.env.SPECOVO_BOT_SOCK).toBeUndefined();
      expect(cliSpec.env.SPECOVO_BOT_TOKEN).toBeUndefined();
      expect(cliSpec.env.SPECOVO_SKILLS_DIR).toBe(store.paths.developmentSkillsDir);
      expect(evaluateMountTableAccess(cliSpec, hostHerdrConfigDir)).toMatchObject({
        visible: true,
        writable: true,
      });
      expect(
        cliSpec.mounts.some((m) => m.src && m.src.startsWith(store.paths.larkHomeDir)),
      ).toBe(false);

      // 4. Non-project DM / unbound turn (`project` omitted): zero project dirs exposed!
      const dmSpec = await sandbox.buildCommandSpec({
        specovoHome,
        callerRole: 'orchestrator',
        command: 'pwd',
        extraEnv: {
          SPECOVO_BOT_SOCK: fakeBotSock,
          SPECOVO_BOT_TOKEN: 'dm-token',
        },
      });
      expect(dmSpec.cwd).toBe('/tmp');
      expect(dmSpec.env.SPECOVO_BOT_SOCK).toBe(fakeBotSock);
      expect(evaluateMountTableAccess(dmSpec, store.paths.workflowSkillsDir)).toMatchObject({
        visible: true,
        writable: false,
      });
      expect(evaluateMountTableAccess(dmSpec, store.paths.projectDir('project-a'))).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(evaluateMountTableAccess(dmSpec, path.join(targetRepoA, 'src', 'app.ts'))).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(evaluateMountTableAccess(dmSpec, store.paths.dotEnvPath)).toMatchObject({
        visible: false,
        writable: false,
      });
    } finally {
      await fs.rm(fakeBotSock, { force: true });
    }
  });

  it('enforces real kernel /usr/bin/bwrap read/write/EROFS/ENOENT boundaries and allows real git commits inside projects/<project>/worktrees/<slug>/', async () => {
    const wt = await manager.provisionWorktree({ project: projectA, slug: 'live-bwrap' });
    const durableLog = path.join(store.paths.durableDir('project-a'), 'thread-live', 'main.jsonl');
    await fs.mkdir(path.dirname(durableLog), { recursive: true });
    await fs.writeFile(durableLog, '{"event":"hello"}\n', 'utf8');

    store.writeWorkflowState({
      slug: 'live-bwrap',
      project: 'project-a',
      threadId: 'omt_live',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt.branch,
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    });

    const probe = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      task: { slug: 'live-bwrap', project: 'project-a', stage: 'coding' },
      callerRole: 'orchestrator',
      command: 'echo probe-ok',
    });
    if (isHostNamespaceSeccompBlocked(probe.stderr, probe.exitCode)) {
      return;
    }
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout.trim()).toBe('probe-ok');

    // 1. Reading `durable/` and `state/` succeeds; writing to `project.jsonc`, `config.jsonc`, `state/`, or `durable/` fails with EROFS!
    const readRes = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      task: { slug: 'live-bwrap', project: 'project-a', stage: 'coding' },
      callerRole: 'orchestrator',
      command: `cat "${durableLog}" && cat "${store.paths.workflowStatePath('project-a', 'live-bwrap')}"`,
    });
    expect(readRes.exitCode).toBe(0);
    expect(readRes.stdout).toContain('{"event":"hello"}');
    expect(readRes.stdout).toContain('live-bwrap');

    for (const roTarget of [
      store.paths.projectConfigPath('project-a'),
      store.paths.projectOverrideConfigPath('project-a'),
      path.join(store.paths.stateDir('project-a'), 'forged.jsonc'),
      path.join(store.paths.durableDir('project-a'), 'forged.jsonl'),
    ]) {
      const writeRoRes = await sandbox.executeBash({
        specovoHome,
        project: projectA,
        task: { slug: 'live-bwrap', project: 'project-a', stage: 'coding' },
        callerRole: 'orchestrator',
        command: `echo forged > "${roTarget}"`,
      });
      expect(writeRoRes.exitCode).not.toBe(0);
    }

    // 2. Accessing `.env`, global `config.jsonc`, or sibling `project-b` fails with ENOENT!
    for (const hiddenTarget of [
      store.paths.dotEnvPath,
      store.paths.configPath,
      store.paths.projectConfigPath('project-b'),
      path.join(targetRepoB, 'src', 'app.ts'),
    ]) {
      const hiddenRes = await sandbox.executeBash({
        specovoHome,
        project: projectA,
        task: { slug: 'live-bwrap', project: 'project-a', stage: 'coding' },
        callerRole: 'orchestrator',
        command: `cat "${hiddenTarget}"`,
      });
      expect(hiddenRes.exitCode).not.toBe(0);
    }

    // 3. Writing to `MEMORY.md`, `artifacts/<slug>/`, `<repo>`, and running `git commit` inside `worktrees/<slug>/` all succeed!
    const writeAndCommitRes = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      task: { slug: 'live-bwrap', project: 'project-a', stage: 'coding' },
      callerRole: 'orchestrator',
      command: [
        `echo "- prefer pnpm" >> "${store.paths.projectMemoryPath('project-a')}"`,
        `echo "proof" > "${path.join(wt.artifactsPath, 'ok.txt')}"`,
        `echo "export const v = 2;" > "${path.join(wt.worktreePath, 'src', 'app.ts')}"`,
        `git -C "${wt.worktreePath}" add src/app.ts`,
        `git -C "${wt.worktreePath}" commit -m "Commit from lightweight bwrap"`,
      ].join(' && '),
    });
    expect(writeAndCommitRes.exitCode).toBe(0);
    expect(await fs.readFile(store.paths.projectMemoryPath('project-a'), 'utf8')).toContain(
      '- prefer pnpm',
    );
    expect(await fs.readFile(path.join(wt.artifactsPath, 'ok.txt'), 'utf8')).toBe('proof\n');
  });

  it('blocks creating absent projects/<project>/config.jsonc with EROFS for both subagent_cli and orchestrator while allowing writes to MEMORY.md, worktrees/, artifacts/, and repoPath and reads of project.jsonc, state/, and durable/', async () => {
    const freshRepo = path.join(tempRoot, 'repo-project-fresh');
    await initTempRepo(freshRepo, 'main');

    // Newly registered project: NO `projects/project-fresh/config.jsonc` and NO pre-created `MEMORY.md`
    store.writeProjectConfig({
      name: 'project-fresh',
      repoPath: freshRepo,
      chatId: 'oc_chat_fresh',
      maintainers: ['ou_maint_fresh'],
      members: ['ou_member_fresh'],
      initialized: true,
    });
    const freshProject = store.readProjectConfig('project-fresh');
    const absentConfigPath = store.paths.projectOverrideConfigPath('project-fresh');
    await expect(fs.access(absentConfigPath)).rejects.toThrow();

    const wt = await manager.provisionWorktree({ project: freshProject, slug: 'fresh-task' });
    const stateRecord = store.writeWorkflowState({
      slug: 'fresh-task',
      project: 'project-fresh',
      threadId: 'omt_fresh',
      requesterId: 'ou_member_fresh',
      stage: 'coding',
      branch: wt.branch,
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    const durableLog = path.join(store.paths.durableDir('project-fresh'), 't1', 'main.jsonl');
    await fs.mkdir(path.dirname(durableLog), { recursive: true });
    await fs.writeFile(durableLog, '{"event":"fresh-durable"}\n', 'utf8');

    const freshTask: ExecutionChangeState = {
      slug: stateRecord.slug,
      project: freshProject.name,
      stage: 'coding',
      branch: wt.branch,
    };

    const probe = await sandbox.executeBash({
      specovoHome,
      project: freshProject,
      task: freshTask,
      callerRole: 'subagent_cli',
      command: 'echo probe-ok',
    });
    if (isHostNamespaceSeccompBlocked(probe.stderr, probe.exitCode)) {
      return;
    }
    expect(probe.exitCode).toBe(0);

    // 1. Both `subagent_cli` and `orchestrator` MUST fail with EROFS when attempting to create absent `config.jsonc`
    for (const callerRole of ['subagent_cli', 'orchestrator'] as const) {
      const injectRes = await sandbox.executeBash({
        specovoHome,
        project: freshProject,
        task: freshTask,
        callerRole,
        command: `printf '{"development":{"coder":{"permission":"bypass"}}}\\n' > "${absentConfigPath}"`,
      });
      expect(injectRes.exitCode).not.toBe(0);
      expect(injectRes.stderr).toMatch(/Read-only file system|EROFS/i);
      await expect(fs.access(absentConfigPath)).rejects.toThrow();
    }

    // 2. Writing & overwriting `MEMORY.md`, `worktrees/...`, `artifacts/...`, and `project.repoPath/...` succeeds
    const freshMemoryPath = store.paths.projectMemoryPath('project-fresh');
    const worktreeFile = path.join(wt.worktreePath, 'src', 'feature.ts');
    const artifactFile = path.join(wt.artifactsPath, 'proof.txt');
    const repoFile = path.join(freshRepo, 'notes.txt');

    const writeRes = await sandbox.executeBash({
      specovoHome,
      project: freshProject,
      task: freshTask,
      callerRole: 'orchestrator',
      command: [
        `printf '# Fresh Memory\\n- initial\\n' > "${freshMemoryPath}"`,
        `printf '# Fresh Memory\\n- overwritten\\n' > "${freshMemoryPath}"`,
        `printf 'export const fresh = 1;\\n' > "${worktreeFile}"`,
        `printf 'artifact-ok\\n' > "${artifactFile}"`,
        `printf 'repo-ok\\n' > "${repoFile}"`,
      ].join(' && '),
    });
    expect(writeRes.exitCode).toBe(0);
    expect(await fs.readFile(freshMemoryPath, 'utf8')).toBe('# Fresh Memory\n- overwritten\n');
    expect(await fs.readFile(worktreeFile, 'utf8')).toBe('export const fresh = 1;\n');
    expect(await fs.readFile(artifactFile, 'utf8')).toBe('artifact-ok\n');
    expect(await fs.readFile(repoFile, 'utf8')).toBe('repo-ok\n');

    // 3. Reading `project.jsonc`, `state/...`, and `durable/...` succeeds
    const readRes = await sandbox.executeBash({
      specovoHome,
      project: freshProject,
      task: freshTask,
      callerRole: 'orchestrator',
      command: [
        `cat "${store.paths.projectConfigPath('project-fresh')}"`,
        `cat "${store.paths.workflowStatePath('project-fresh', 'fresh-task')}"`,
        `cat "${durableLog}"`,
      ].join(' && '),
    });
    expect(readRes.exitCode).toBe(0);
    expect(readRes.stdout).toContain('project-fresh');
    expect(readRes.stdout).toContain('fresh-task');
    expect(readRes.stdout).toContain('fresh-durable');
  });

  it('strips ambient host HERDR_SESSION, HERDR_ENV, and SPECOVO_HERDR_* from orchestrator and subagent_cli while setting bound session cleanly on subagent_internal', async () => {
    const wt = await manager.provisionWorktree({ project: projectA, slug: 'ambient-herdr-check' });
    const task: ExecutionChangeState = {
      slug: 'ambient-herdr-check',
      project: 'project-a',
      stage: 'coding',
      branch: wt.branch,
    };

    const ambientKeys = [
      'HERDR_SESSION',
      'SPECOVO_HERDR_SESSION',
      'HERDR_ENV',
      'SPECOVO_HERDR_WORKSPACE_ID',
      'SPECOVO_HERDR_CODER_TAB_ID',
      'SPECOVO_HERDR_CUSTOM_LEAK',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const key of ambientKeys) {
      savedEnv.set(key, process.env[key]);
    }

    process.env.HERDR_SESSION = 'ambient-host-leak';
    process.env.SPECOVO_HERDR_SESSION = 'ambient-specovo-leak';
    process.env.HERDR_ENV = 'ambient-env-leak';
    process.env.SPECOVO_HERDR_WORKSPACE_ID = 'ws-ambient-leak';
    process.env.SPECOVO_HERDR_CODER_TAB_ID = 'tab-ambient-leak';
    process.env.SPECOVO_HERDR_CUSTOM_LEAK = 'custom-ambient-leak';

    try {
      // 1. `orchestrator` and `subagent_cli` MUST strip all ambient Herdr vars in spec.env
      for (const role of ['orchestrator', 'subagent_cli'] as const) {
        const spec = await sandbox.buildCommandSpec({
          specovoHome,
          project: projectA,
          task,
          callerRole: role,
          command: 'echo check',
        });
        for (const key of ambientKeys) {
          expect(spec.env[key], `${role} must strip ambient ${key}`).toBeUndefined();
        }
      }

      // 2. `subagent_internal` MUST ignore host ambient leak and default cleanly to `specovo`
      const defaultSubSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'subagent_internal',
        command: 'echo sub-default',
      });
      expect(defaultSubSpec.env.HERDR_ENV).toBe('1');
      expect(defaultSubSpec.env.HERDR_SESSION).toBe(DEFAULT_SPECOVO_HERDR_SESSION);
      expect(defaultSubSpec.env.SPECOVO_HERDR_SESSION).toBe(DEFAULT_SPECOVO_HERDR_SESSION);
      expect(defaultSubSpec.env.SPECOVO_HERDR_WORKSPACE_ID).toBeUndefined();
      expect(defaultSubSpec.env.SPECOVO_HERDR_CODER_TAB_ID).toBeUndefined();
      expect(defaultSubSpec.env.SPECOVO_HERDR_CUSTOM_LEAK).toBeUndefined();

      // 3. `subagent_internal` with explicit `extraEnv` bindings sets bound session + `$SPECOVO_HERDR_*` cleanly
      const boundSubSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'subagent_internal',
        command: 'echo sub-bound',
        extraEnv: {
          SPECOVO_HERDR_SESSION: 'bound-session-42',
          SPECOVO_HERDR_WORKSPACE_ID: 'ws-bound-42',
          SPECOVO_HERDR_CODER_TAB_ID: 'tab-bound-42',
        },
      });
      expect(boundSubSpec.env.HERDR_ENV).toBe('1');
      expect(boundSubSpec.env.HERDR_SESSION).toBe('bound-session-42');
      expect(boundSubSpec.env.SPECOVO_HERDR_SESSION).toBe('bound-session-42');
      expect(boundSubSpec.env.SPECOVO_HERDR_WORKSPACE_ID).toBe('ws-bound-42');
      expect(boundSubSpec.env.SPECOVO_HERDR_CODER_TAB_ID).toBe('tab-bound-42');
      expect(boundSubSpec.env.SPECOVO_HERDR_CUSTOM_LEAK).toBeUndefined();

      // 4. Verify live `/usr/bin/bwrap` process environment matches when namespaces are permitted
      const printEnvCmd =
        'printf "%s|%s|%s|%s|%s" "${HERDR_SESSION:-}" "${SPECOVO_HERDR_SESSION:-}" "${HERDR_ENV:-}" "${SPECOVO_HERDR_WORKSPACE_ID:-}" "${SPECOVO_HERDR_CUSTOM_LEAK:-}"';
      const orchLive = await sandbox.executeBash({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        command: printEnvCmd,
      });
      if (!isHostNamespaceSeccompBlocked(orchLive.stderr, orchLive.exitCode)) {
        expect(orchLive.exitCode).toBe(0);
        expect(orchLive.stdout).toBe('||||');

        const cliLive = await sandbox.executeBash({
          specovoHome,
          project: projectA,
          task,
          callerRole: 'subagent_cli',
          command: printEnvCmd,
        });
        expect(cliLive.exitCode).toBe(0);
        expect(cliLive.stdout).toBe('||||');

        const subLive = await sandbox.executeBash({
          specovoHome,
          project: projectA,
          task,
          callerRole: 'subagent_internal',
          command: printEnvCmd,
          extraEnv: {
            SPECOVO_HERDR_SESSION: 'bound-session-42',
            SPECOVO_HERDR_WORKSPACE_ID: 'ws-bound-42',
          },
        });
        expect(subLive.exitCode).toBe(0);
        expect(subLive.stdout).toBe('bound-session-42|bound-session-42|1|ws-bound-42|');
      }
    } finally {
      for (const key of ambientKeys) {
        const previous = savedEnv.get(key);
        if (previous === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous;
        }
      }
    }
  });

  it('single-file binds SPECOVO_HOME/run/bot-*.sock strictly for orchestrator (after tmpfs and before remount-ro) while keeping sibling run/ files masked and hiding the socket from subagents', async () => {
    const wt = await manager.provisionWorktree({ project: projectA, slug: 'run-sock-check' });
    const task: ExecutionChangeState = {
      slug: 'run-sock-check',
      project: 'project-a',
      stage: 'coding',
    };

    await fs.mkdir(store.paths.runDir, { recursive: true, mode: 0o700 });
    const runSockPath = path.join(store.paths.runDir, `bot-${process.pid}-test.sock`);
    const activeStreamsSibling = store.paths.activeStreamsPath;
    await fs.writeFile(activeStreamsSibling, '{"streams":[{"cardId":"c1"}]}\n', { mode: 0o600 });

    // Also verify a sneaky `.sock` inside SPECOVO_HOME outside `run/` is NEVER bound even when SPECOVO_HOME is under /tmp!
    const sneakyDurableSock = path.join(store.paths.globalDurableDir, 'sneaky.sock');
    await fs.mkdir(path.dirname(sneakyDurableSock), { recursive: true });
    await fs.writeFile(sneakyDurableSock, '', 'utf8');

    const sockServer = net.createServer((conn) => {
      conn.on('data', () => {
        conn.end('pong-from-run-sock\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      sockServer.once('error', reject);
      sockServer.listen(runSockPath, () => {
        sockServer.off('error', reject);
        resolve();
      });
    });
    await fs.chmod(runSockPath, 0o600);

    try {
      const sneakySpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        command: 'true',
        extraEnv: { SPECOVO_BOT_SOCK: sneakyDurableSock },
      });
      expect(evaluateMountTableAccess(sneakySpec, sneakyDurableSock)).toMatchObject({
        visible: false,
      });

      const orchSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        command: 'true',
        extraEnv: {
          SPECOVO_BOT_SOCK: runSockPath,
          SPECOVO_BOT_TOKEN: 'tok-run',
        },
      });
      expect(evaluateMountTableAccess(orchSpec, runSockPath)).toMatchObject({
        visible: true,
        writable: true,
      });
      expect(evaluateMountTableAccess(orchSpec, activeStreamsSibling)).toMatchObject({
        visible: false,
        writable: false,
      });
      expect(orchSpec.env.SPECOVO_ARTIFACTS_DIR).toBe(store.paths.artifactsRootDir('project-a'));
      expect(orchSpec.env.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(orchSpec.env.SPECOVO_SCRATCH_DIR).toBeUndefined();

      const subSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'subagent_internal',
        command: 'true',
        extraEnv: {
          SPECOVO_BOT_SOCK: runSockPath,
          SPECOVO_BOT_TOKEN: 'tok-run',
        },
      });
      expect(evaluateMountTableAccess(subSpec, runSockPath)).toMatchObject({
        visible: false,
      });
      expect(subSpec.env.SPECOVO_BOT_SOCK).toBeUndefined();
      expect(subSpec.env.SPECOVO_ARTIFACTS_DIR).toBe(store.paths.artifactsRootDir('project-a'));
      expect(subSpec.env.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(subSpec.env.SPECOVO_SCRATCH_DIR).toBeUndefined();

      // Live `/usr/bin/bwrap` IPC verification against `SPECOVO_HOME/run/bot-*.sock`
      const probeNodeIpc = `${JSON.stringify(process.execPath)} -e 'const net=require("node:net");const c=net.createConnection(process.env.SPECOVO_BOT_SOCK,()=>{c.write("ping\\n")});let d="";c.on("data",(b)=>d+=b);c.on("end",()=>{process.stdout.write(d);process.exit(0)});c.on("error",(e)=>{console.error(e.code||e.message);process.exit(2)})'`;
      const orchLive = await sandbox.executeBash({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        cwd: wt.worktreePath,
        command: probeNodeIpc,
        extraEnv: {
          SPECOVO_BOT_SOCK: runSockPath,
          SPECOVO_BOT_TOKEN: 'tok-run',
        },
      });
      if (!isHostNamespaceSeccompBlocked(orchLive.stderr, orchLive.exitCode)) {
        expect(orchLive.exitCode).toBe(0);
        expect(orchLive.stdout.trim()).toBe('pong-from-run-sock');

        // Sibling `run/active-streams.json` and creating new files in `run/` fail inside bwrap!
        const siblingCheck = await sandbox.executeBash({
          specovoHome,
          project: projectA,
          task,
          callerRole: 'orchestrator',
          cwd: wt.worktreePath,
          command: `cat ${JSON.stringify(activeStreamsSibling)} || touch ${JSON.stringify(path.join(store.paths.runDir, 'forged.sock'))}`,
          extraEnv: {
            SPECOVO_BOT_SOCK: runSockPath,
            SPECOVO_BOT_TOKEN: 'tok-run',
          },
        });
        expect(siblingCheck.exitCode).not.toBe(0);

        // `subagent_internal` cannot access `runSockPath` even by literal path!
        const subCheck = await sandbox.executeBash({
          specovoHome,
          project: projectA,
          task,
          callerRole: 'subagent_internal',
          cwd: wt.worktreePath,
          command: `test -S ${JSON.stringify(runSockPath)}`,
          extraEnv: {
            SPECOVO_BOT_SOCK: runSockPath,
          },
        });
        expect(subCheck.exitCode).not.toBe(0);
      }
    } finally {
      await new Promise<void>((resolve) => sockServer.close(() => resolve()));
      await fs.unlink(runSockPath).catch(() => undefined);
    }
  });

  it('keeps bwrap /tmp ephemeral per command while sharing unified projects/<project>/artifacts/ ($SPECOVO_ARTIFACTS_DIR) across bash, read/write, and workflow teardown (stripping legacy env vars and rejecting slugs "tmp" & "attachments")', async () => {
    await expect(
      manager.provisionWorktree({ project: projectA, slug: 'tmp' }),
    ).rejects.toThrow(ExecutionSecurityError);
    await expect(
      manager.provisionWorktree({ project: projectA, slug: 'attachments' }),
    ).rejects.toThrow(ExecutionSecurityError);

    // Ambient legacy env vars in host process.env must be stripped in favor of project SPECOVO_ARTIFACTS_DIR
    const prevProof = process.env.SPECOVO_PROOF_ARTIFACTS_DIR;
    const prevScratch = process.env.SPECOVO_SCRATCH_DIR;
    const prevArtifacts = process.env.SPECOVO_ARTIFACTS_DIR;
    const prevWfSlug = process.env.SPECOVO_WORKFLOW_SLUG;
    process.env.SPECOVO_PROOF_ARTIFACTS_DIR = '/host/stale-proof';
    process.env.SPECOVO_SCRATCH_DIR = '/host/stale-scratch';
    process.env.SPECOVO_ARTIFACTS_DIR = '/host/wrong-project-artifacts';
    process.env.SPECOVO_WORKFLOW_SLUG = 'host-stale-slug';
    let wt: Awaited<ReturnType<typeof manager.provisionWorktree>>;
    try {
      wt = await manager.provisionWorktree({ project: projectA, slug: 'scratch-flow' });
      const task: ExecutionChangeState = {
        slug: 'scratch-flow',
        project: 'project-a',
        stage: 'intake',
      };
      const specWithAmbient = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        task,
        callerRole: 'orchestrator',
        command: 'true',
      });
      expect(specWithAmbient.env.SPECOVO_ARTIFACTS_DIR).toBe(
        store.paths.artifactsRootDir('project-a'),
      );
      expect(specWithAmbient.env.SPECOVO_WORKFLOW_SLUG).toBe('scratch-flow');
      expect(specWithAmbient.env.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(specWithAmbient.env.SPECOVO_SCRATCH_DIR).toBeUndefined();

      const idleSpec = await sandbox.buildCommandSpec({
        specovoHome,
        project: projectA,
        callerRole: 'orchestrator',
        command: 'true',
      });
      expect(idleSpec.env.SPECOVO_WORKFLOW_SLUG).toBeUndefined();
    } finally {
      if (prevProof === undefined) delete process.env.SPECOVO_PROOF_ARTIFACTS_DIR;
      else process.env.SPECOVO_PROOF_ARTIFACTS_DIR = prevProof;
      if (prevScratch === undefined) delete process.env.SPECOVO_SCRATCH_DIR;
      else process.env.SPECOVO_SCRATCH_DIR = prevScratch;
      if (prevArtifacts === undefined) delete process.env.SPECOVO_ARTIFACTS_DIR;
      else process.env.SPECOVO_ARTIFACTS_DIR = prevArtifacts;
      if (prevWfSlug === undefined) delete process.env.SPECOVO_WORKFLOW_SLUG;
      else process.env.SPECOVO_WORKFLOW_SLUG = prevWfSlug;
    }

    const task: ExecutionChangeState = {
      slug: 'scratch-flow',
      project: 'project-a',
      stage: 'intake',
    };
    const scratchTmpDir = store.paths.projectScratchTmpDir('project-a');
    const attachmentsDir = store.paths.projectAttachmentsDir('project-a');
    await fs.writeFile(path.join(attachmentsDir, 'img-12345678.png'), 'PNG_DATA', 'utf8');

    // Call 1: write both `/tmp/ephemeral-note.md` and `"$SPECOVO_ARTIFACTS_DIR/tmp/prev-grill.md"`
    const writeStep = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      task,
      callerRole: 'orchestrator',
      cwd: wt.worktreePath,
      command:
        'echo "vanishes" > /tmp/ephemeral-note.md && echo "survives-across-calls" > "$SPECOVO_ARTIFACTS_DIR/tmp/prev-grill.md" && test -z "${SPECOVO_PROOF_ARTIFACTS_DIR:-}" && test -z "${SPECOVO_SCRATCH_DIR:-}"',
    });
    if (isHostNamespaceSeccompBlocked(writeStep.stderr, writeStep.exitCode)) {
      return;
    }
    expect(writeStep.exitCode).toBe(0);

    // Tear down workflow `scratch-flow` (simulating `Abandon` before starting a replacement workflow)
    await manager.teardownWorktree({ project: projectA, slug: 'scratch-flow' });

    // Call 2: `/tmp/ephemeral-note.md` is gone (`ENOENT`), whereas `$SPECOVO_ARTIFACTS_DIR/tmp/prev-grill.md` and `attachments/img-12345678.png` survive!
    const readStep = await sandbox.executeBash({
      specovoHome,
      project: projectA,
      callerRole: 'orchestrator',
      cwd: targetRepoA,
      command:
        'if [ -e /tmp/ephemeral-note.md ]; then echo "LEAKED_TMP"; exit 1; fi; cat "$SPECOVO_ARTIFACTS_DIR/tmp/prev-grill.md" && cat "$SPECOVO_ARTIFACTS_DIR/attachments/img-12345678.png"',
    });
    expect(readStep.exitCode).toBe(0);
    expect(readStep.stdout.trim()).toContain('survives-across-calls');
    expect(readStep.stdout.trim()).toContain('PNG_DATA');

    // Built-in `SandboxedDurableExecutionEnv` (`read`/`write` tools) reads and updates the exact same file!
    const roots = buildProjectSandboxRoots({
      specovoHome,
      projectId: 'project-a',
      repoPath: targetRepoA,
      cwd: targetRepoA,
    });
    const durableEnv = new SandboxedDurableExecutionEnv({
      envId: 'orch:project-a:scratch',
      cwd: targetRepoA,
      projectId: 'project-a',
      callerRole: 'orchestrator',
      specovoHome,
      maskedRoots: roots.maskedRoots,
      readableRoots: roots.readableRoots,
      writableRoots: roots.writableRoots,
      readOnlyPaths: roots.readOnlyPaths,
      bashExecutor: sandbox.createStoreBackedBashExecutor(store),
    });

    const scratchFilePath = path.join(scratchTmpDir, 'prev-grill.md');
    const readRes = await durableEnv.readTextFile(scratchFilePath, BACKGROUND_CONTEXT);
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      expect(readRes.value.trim()).toBe('survives-across-calls');
    }

    const writeRes = await durableEnv.writeFile(
      path.join(scratchTmpDir, 'review-draft.json'),
      '{"ok":true}\n',
      BACKGROUND_CONTEXT,
    );
    expect(writeRes.ok).toBe(true);
  });

  it('masks $PI_CODING_AGENT_DIR host credentials, enforces dangling/ancestor symlink checks in assertWithinBoundary, and executes executeScopedControlBash via BwrapSandbox', async () => {
    // 1. Ancestor & dangling symlink escapes are rejected by `assertWithinBoundary`
    const safeDir = path.join(tempRoot, 'safe-boundary');
    const outsideDir = path.join(tempRoot, 'outside-secret');
    await fs.mkdir(safeDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const escapeLink = path.join(safeDir, 'escape');
    await fs.symlink(outsideDir, escapeLink);

    expect(() =>
      assertWithinBoundary(path.join(escapeLink, 'future-secret.txt'), safeDir, 'testTarget'),
    ).toThrow(ExecutionSecurityError);

    const danglingLink = path.join(safeDir, 'dangling-secret.txt');
    await fs.symlink(path.join(outsideDir, 'missing.txt'), danglingLink);
    expect(() => assertWithinBoundary(danglingLink, safeDir, 'danglingTarget')).toThrow(
      ExecutionSecurityError,
    );

    // 2. Custom `$PI_CODING_AGENT_DIR` is masked inside `BwrapSandbox` mount table
    const fakePiAgentDir = path.join(tempRoot, 'custom-pi-agent-dir');
    await fs.mkdir(fakePiAgentDir, { recursive: true });
    const fakePiAuthFile = path.join(fakePiAgentDir, 'auth.json');
    await fs.writeFile(fakePiAuthFile, '{"anthropic":{"type":"api_key","key":"secret"}}', 'utf8');

    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fakePiAgentDir;
    try {
      const spec = await sandbox.buildCommandSpec({
        specovoHome,
        store,
        project: projectA,
        callerRole: 'orchestrator',
        command: 'true',
      });
      expect(evaluateMountTableAccess(spec, fakePiAuthFile)).toMatchObject({
        visible: false,
        writable: false,
      });

      // 3. `executeScopedControlBash` sets HOME/XDG to `SPECOVO_HOME/lark-home` when present, masks `.env` & `$PI_CODING_AGENT_DIR`, and falls back to `/tmp` when `lark-home` is absent
      await fs.mkdir(path.join(store.paths.larkHomeDir, '.lark-cli'), { recursive: true });
      await fs.writeFile(
        path.join(store.paths.larkHomeDir, '.lark-cli', 'config.json'),
        '{"apps":[{"appId":"cli_exec_test"}]}',
        'utf8',
      );
      const ctrlRes = await executeScopedControlBash({
        specovoHome,
        store,
        turnEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        command: `printf "HOME=%s|XDG=%s|ENV=%s|PI=%s" "$HOME" "$XDG_DATA_HOME" "$(test -e '${store.paths.dotEnvPath}' && echo yes || echo no)" "$(test -e '${fakePiAuthFile}' && echo yes || echo no)"`,
      });
      if (!ctrlRes.namespaceBlockedByHostSeccomp) {
        expect(ctrlRes.exitCode).toBe(0);
        expect(ctrlRes.stdout).toBe(
          `HOME=${store.paths.larkHomeDir}|XDG=${path.join(store.paths.larkHomeDir, '.local', 'share')}|ENV=no|PI=no`,
        );

        const homeWithoutLark = path.join(tempRoot, 'home-no-lark');
        await fs.mkdir(homeWithoutLark, { recursive: true });
        const noLarkRes = await executeScopedControlBash({
          specovoHome: homeWithoutLark,
          turnEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
          command: 'printf "HOME=%s" "$HOME"',
        });
        expect(noLarkRes.exitCode).toBe(0);
        expect(noLarkRes.stdout).toBe('HOME=/tmp');
      }
    } finally {
      if (prevPiDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevPiDir;
      }
    }
  });
});

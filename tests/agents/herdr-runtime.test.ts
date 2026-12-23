import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TaskHerdrSessionController,
  resolveHerdrBinary,
  type Config,
  type TaskAgentState,
} from '../../src/agents/index.js';
import { BwrapSandbox, SingleWorktreeManager, runGit } from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

async function initFixtureCodeRepo(repoPath: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', `--initial-branch=${baseBranch}`]);
  await runGit(repoPath, ['config', 'user.email', 'test@specovo.local']);
  await runGit(repoPath, ['config', 'user.name', 'SpecOvO Test']);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# Target Repo\n', 'utf8');
  await runGit(repoPath, ['add', 'README.md']);
  await runGit(repoPath, ['commit', '-m', 'Initial commit']);
}

async function createMockClaudeBinary(mockBinDir: string, herdrBin: string, specovoHome: string, projectName: string, slug: string): Promise<string> {
  await fs.mkdir(mockBinDir, { recursive: true });
  const mockClaudePath = path.join(mockBinDir, 'claude');
  const mockClaudeSource = `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

process.title = "claude";
const pane = process.env.HERDR_PANE_ID;
const herdrBin = ${JSON.stringify(herdrBin)};
let seq = 1;
const report = (state, msg) => new Promise((resolve) => {
  const child = spawn(
    herdrBin,
    [
      "pane",
      "report-agent",
      pane,
      "--source",
      "claude-test",
      "--agent",
      "claude",
      "--state",
      state,
      "--seq",
      String(seq++),
      ...(msg ? ["--message", msg] : []),
    ],
    { detached: true, stdio: "ignore", env: process.env },
  );
  child.on("exit", () => resolve());
});

process.stdin.resume();
const keepAlive = setInterval(() => {}, 60000);
await report("idle");
console.log("CLAUDE_SESSION_START slot=" + process.env.SPECOVO_CLI_SLOT + " sid=" + process.env.SPECOVO_CLI_SESSION_ID);

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let turn = 0;
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  turn += 1;
  await report("working");
  await new Promise((r) => setTimeout(r, 80));

  if (trimmed.includes("CHECK_ISOLATION_AND_ASK")) {
    // 1. Write inside single worktree MUST succeed.
    fs.writeFileSync(path.join(process.cwd(), "src-draft.txt"), "draft-1\\n", "utf8");

    // 2. Reading host-owned state/<slug>.jsonc succeeds (mounted --ro-bind), while writing fails with EROFS!
    const stateFile = ${JSON.stringify(path.join(specovoHome, 'projects', projectName, 'state', `${slug}.jsonc`))};
    const stateReadable = fs.existsSync(stateFile);
    let stateWriteBlocked = false;
    try {
      fs.writeFileSync(stateFile, "hacked");
    } catch (err) {
      stateWriteBlocked = Boolean(err && (err.code === "ENOENT" || err.code === "EROFS" || err.code === "EACCES"));
    }

    // 3. Global .env and sibling project MUST be inaccessible (ENOENT).
    const dotEnvHidden = !fs.existsSync(${JSON.stringify(path.join(specovoHome, '.env'))});

    console.log("ISOLATION_STATE_READABLE=" + String(stateReadable));
    console.log("ISOLATION_STATE_BLOCKED=" + String(stateWriteBlocked));
    console.log("ISOLATION_DOTENV_HIDDEN=" + String(dotEnvHidden));
    console.log("ORDERS_CRED_STRIPPED=" + String(process.env.ORDERS_BOT_CREDENTIAL === undefined));
    console.log("FEISHU_SECRET_STRIPPED=" + String(process.env.FEISHU_APP_SECRET === undefined));
    console.log("BOT_TOKEN_STRIPPED=" + String(process.env.SPECOVO_BOT_TOKEN === undefined));
    console.log("BLOCKED_QUESTION: Should CSV delimiter default to comma or semicolon?");
    await report("blocked", "Awaiting delimiter clarification");
    return;
  }

  if (trimmed.includes("Use comma delimiter")) {
    fs.writeFileSync(path.join(process.cwd(), "export.csv"), "id,name\\n1,Alice\\n", "utf8");
    console.log("CODER_TURN_" + turn + "_COMPLETED_WITH_COMMA");
    await report("idle");
    return;
  }

  if (trimmed.includes("REWORK_AFTER_IDLE")) {
    fs.writeFileSync(path.join(process.cwd(), "rework.txt"), "restarted-cleanly\\n", "utf8");
    console.log("REWORK_COMPLETED_AFTER_LAZY_RESTART");
    await report("idle");
    return;
  }

  if (trimmed.includes("RUN_FRESH_REVIEW")) {
    const exists = fs.existsSync(path.join(process.cwd(), "export.csv"));
    console.log("REVIEW_VERIFIED_EXPORT=" + String(exists) + " turn=" + turn);
    await report("idle");
    return;
  }

  console.log("GENERIC_OK:" + trimmed);
  await report("idle");
});

process.on("SIGTERM", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`;
  await fs.writeFile(mockClaudePath, mockClaudeSource, { mode: 0o755 });
  return mockClaudePath;
}

describe('Task 2.2: Task-Scoped Herdr Interactive CLI Runtime, Idle Reclamation & Lightweight Per-Project Bwrap', () => {
  it('runs real Herdr inside lightweight per-project bwrap on a flattened single worktree, drives persistent multi-turn Coder & fresh blank Reviewer, and enforces read-only state/ and masked secrets', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-bwrap-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'develop');

    const herdrBin = resolveHerdrBinary();

    const globalConfig: Config = {
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      },
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          permission: 'auto',
          args: ['--continue'],
        },
      },
    };

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(globalConfig, {
      appId: 'cli_herdr_global_bot',
      appSecretEnvVar: 'ORDERS_BOT_CREDENTIAL',
      globalAdmins: ['ou_admin_1'],
    });
    await fs.writeFile(store.paths.dotEnvPath, 'ORDERS_BOT_CREDENTIAL=TOP_SECRET\n', 'utf8');

    const mockBinDir = path.join(
      store.paths.workflowArtifactsDir('proj-herdr', 'feat-herdr'),
      'mock-bin',
    );
    await createMockClaudeBinary(mockBinDir, herdrBin, specovoHome, 'proj-herdr', 'feat-herdr');

    const projectConfig = {
      name: 'proj-herdr',
      repoPath: targetRepo,
      chatId: 'oc_herdr_chat',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    };
    store.writeProjectConfig(projectConfig);
    store.writeProjectConfig({
      name: 'proj-sibling',
      repoPath: path.join(tempRoot, 'sibling-repo'),
      chatId: 'oc_sibling_chat',
      initialized: true,
      maintainers: ['ou_maint_2'],
      members: [],
    });

    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({
      project: projectConfig,
      slug: 'feat-herdr',
    });
    const taskWithWorktree: TaskAgentState = {
      slug: 'feat-herdr',
      project: 'proj-herdr',
      threadId: 'omt_herdr_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    store.writeWorkflowState({
      slug: 'feat-herdr',
      project: 'proj-herdr',
      title: 'Herdr feature',
      threadId: 'omt_herdr_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt.branch,
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: {
          status: 'approved',
          approvedBy: 'ou_maint_1',
          decidedAt: '2026-12-20T06:00:00.000Z',
        },
      },
      createdAt: '2026-12-20T06:00:00.000Z',
      updatedAt: '2026-12-20T06:00:00.000Z',
    });

    const prevOrdersCred = process.env.ORDERS_BOT_CREDENTIAL;
    const prevFeishuSecret = process.env.FEISHU_APP_SECRET;
    process.env.ORDERS_BOT_CREDENTIAL = 'TOP_SECRET_ORDERS_BOT_CREDENTIAL';
    process.env.FEISHU_APP_SECRET = 'TOP_SECRET_GLOBAL_FEISHU_SECRET';

    const effective = store.resolveEffectiveConfig('proj-herdr', 'feat-herdr');
    const controller = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task: taskWithWorktree,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      useOuterBwrap: true,
      herdrIdleTimeoutMinutes: effective.development.herdrIdleTimeoutMinutes,
      env: {
        ...process.env,
        ORDERS_BOT_CREDENTIAL: 'TOP_SECRET_ORDERS_BOT_CREDENTIAL',
        FEISHU_APP_SECRET: 'TOP_SECRET_GLOBAL_FEISHU_SECRET',
        SPECOVO_BOT_TOKEN: 'TOP_SECRET_BOT_TOKEN',
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    expect(controller.idleTimeoutMs).toBe(15 * 60_000);

    try {
      const coderHandle = await controller.startAgentSession({
        slot: 'coder',
        roleConfig: effective.development.coder,
        agentName: 'coder',
        startupTimeoutMs: 10_000,
      });
      expect(coderHandle.sessionName).toBe('coder');
      expect(coderHandle.initialSnapshot.status).toBe('idle');

      // Turn 1: Coder works in single flattened worktree, verifies state/ is read-only inside bwrap, and pauses (`blocked`).
      const blockedSnap = await controller.promptSession(
        'coder',
        'CHECK_ISOLATION_AND_ASK',
        { wait: true, timeoutMs: 10_000 },
      );
      expect(blockedSnap.status).toBe('blocked');
      const blockedTranscript = await controller.readSession('coder', { lines: 40 });
      expect(blockedTranscript).toContain('ISOLATION_STATE_READABLE=true');
      expect(blockedTranscript).toContain('ISOLATION_STATE_BLOCKED=true');
      expect(blockedTranscript).toContain('ISOLATION_DOTENV_HIDDEN=true');
      expect(blockedTranscript).toContain('ORDERS_CRED_STRIPPED=true');
      expect(blockedTranscript).toContain('FEISHU_SECRET_STRIPPED=true');
      expect(blockedTranscript).toContain('BOT_TOKEN_STRIPPED=true');
      expect(blockedTranscript).not.toContain('TOP_SECRET_ORDERS_BOT_CREDENTIAL');
      expect(blockedTranscript).not.toContain('TOP_SECRET_GLOBAL_FEISHU_SECRET');
      expect(blockedTranscript).toContain(
        'BLOCKED_QUESTION: Should CSV delimiter default to comma or semicolon?',
      );

      // Turn 2: Relay human clarification into the SAME live blocked Coder session via sendToSession.
      const resumedSnap = await controller.sendToSession('coder', 'Use comma delimiter', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(['idle', 'done']).toContain(resumedSnap.status);
      const completedTranscript = await controller.readSession('coder', { lines: 50 });
      expect(completedTranscript).toContain('CODER_TURN_2_COMPLETED_WITH_COMMA');
      const exportedCsv = await fs.readFile(path.join(wt.worktreePath, 'export.csv'), 'utf8');
      expect(exportedCsv).toBe('id,name\n1,Alice\n');

      // Reviewer Round 1 & Round 2 MUST each spawn brand-new blank Herdr sessions & CLI session IDs
      // even though Reviewer inherited Coder's `claude` configuration (with `--continue` stripped!).
      const reviewer1 = await controller.startAgentSession({
        slot: 'reviewer',
        roleConfig: effective.development.reviewer,
        agentName: 'coder',
        startupTimeoutMs: 10_000,
      });
      expect(reviewer1.sessionName).not.toBe('coder');
      expect(reviewer1.paneId).not.toBe(coderHandle.paneId);
      expect(reviewer1.cliSessionId).not.toBe(coderHandle.cliSessionId);
      expect(reviewer1.cliArgs).not.toContain('--continue');

      await controller.promptSession(reviewer1.sessionName, 'RUN_FRESH_REVIEW', {
        wait: true,
        timeoutMs: 10_000,
      });
      const rev1Read = await controller.readSession(reviewer1.sessionName, { lines: 40 });
      expect(rev1Read).toContain('REVIEW_VERIFIED_EXPORT=true turn=1');
      expect(rev1Read).not.toContain('BLOCKED_QUESTION');

      const reviewer2 = await controller.startAgentSession({
        slot: 'reviewer',
        roleConfig: effective.development.reviewer,
        startupTimeoutMs: 10_000,
      });
      expect(reviewer2.sessionName).not.toBe(reviewer1.sessionName);
      expect(reviewer2.cliSessionId).not.toBe(reviewer1.cliSessionId);
    } finally {
      if (prevOrdersCred === undefined) {
        delete process.env.ORDERS_BOT_CREDENTIAL;
      } else {
        process.env.ORDERS_BOT_CREDENTIAL = prevOrdersCred;
      }
      if (prevFeishuSecret === undefined) {
        delete process.env.FEISHU_APP_SECRET;
      } else {
        process.env.FEISHU_APP_SECRET = prevFeishuSecret;
      }
      await controller.dispose();
    }

    await expect(fs.lstat(controller.shortRuntimeDir)).rejects.toThrow();
    expect(store.readWorkflowState('proj-herdr', 'feat-herdr').stage).toBe('coding');
  }, 30_000);

  it('reclaims idle Herdr daemon only after all panes stay idle/done for idleTimeoutMs (never while blocked) and lazily restarts on subsequent runTurn()', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-idle-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const herdrBin = resolveHerdrBinary();
    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(
      {
        workflow: { orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
          herdrIdleTimeoutMinutes: 0,
        },
      },
      {
        appId: 'cli_herdr_idle',
        globalAdmins: ['ou_admin_1'],
      },
    );
    const projectConfig = store.writeProjectConfig({
      name: 'proj-idle',
      repoPath: targetRepo,
      chatId: 'oc_idle',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });
    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({ project: projectConfig, slug: 'idle-reclaim' });

    const mockBinDir = path.join(wt.artifactsPath, 'mock-bin');
    await createMockClaudeBinary(mockBinDir, herdrBin, specovoHome, 'proj-idle', 'idle-reclaim');

    const task: TaskAgentState = {
      slug: 'idle-reclaim',
      project: 'proj-idle',
      threadId: 'omt_idle_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };

    // Verify `herdrIdleTimeoutMinutes: 0` disables idle reclamation.
    const disabledCtrl = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: 0,
    });
    expect(disabledCtrl.idleTimeoutMs).toBe(0);

    let reclaimedEvents = 0;
    let resolveReclaimed!: () => void;
    const reclaimedPromise = new Promise<void>((resolve) => {
      resolveReclaimed = resolve;
    });

    const controller = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      useOuterBwrap: true,
      idleTimeoutMs: 450,
      idleCheckIntervalMs: 80,
      onIdleReclaimed: () => {
        reclaimedEvents += 1;
        resolveReclaimed();
      },
      env: {
        ...process.env,
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    try {
      await controller.startAgentSession({
        slot: 'coder',
        harness: 'claude',
        agentName: 'coder',
        startupTimeoutMs: 10_000,
      });

      // Put pane into `blocked` state: daemon MUST NOT be reclaimed even past idleTimeoutMs!
      const blocked = await controller.promptSession('coder', 'CHECK_ISOLATION_AND_ASK', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(blocked.status).toBe('blocked');

      await new Promise((r) => setTimeout(r, 750));
      expect(controller.isDaemonRunning()).toBe(true);
      expect(controller.isIdleReclaimed()).toBe(false);
      expect(reclaimedEvents).toBe(0);

      // Resume pane to `idle` -> daemon MUST now be reclaimed automatically after idleTimeoutMs!
      const resumed = await controller.sendToSession('coder', 'Use comma delimiter', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(['idle', 'done']).toContain(resumed.status);

      await Promise.race([
        reclaimedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for Herdr idle reclamation')), 5_000),
        ),
      ]);

      expect(reclaimedEvents).toBe(1);
      expect(controller.isDaemonRunning()).toBe(false);
      expect(controller.isIdleReclaimed()).toBe(true);
      expect(controller.getIdleReclaimCount()).toBe(1);
      await expect(fs.lstat(controller.shortRuntimeDir)).rejects.toThrow();

      // Subsequent rework turn via `runTurn()` MUST transparently lazy-restart the Herdr daemon!
      const rework = await controller.runTurn({
        slot: 'coder',
        harness: 'claude',
        agentName: 'coder',
        prompt: 'REWORK_AFTER_IDLE',
        startupTimeoutMs: 10_000,
        timeoutMs: 10_000,
      });
      expect(controller.isDaemonRunning()).toBe(true);
      expect(controller.isIdleReclaimed()).toBe(false);
      expect(['idle', 'done']).toContain(rework.snapshot.status);
      const reworkFile = await fs.readFile(path.join(wt.worktreePath, 'rework.txt'), 'utf8');
      expect(reworkFile).toBe('restarted-cleanly\n');
    } finally {
      await controller.dispose();
    }
  }, 30_000);

  it('enforces lightweight per-project bwrap boundary (writable repo/MEMORY/worktree/artifacts, read-only project.jsonc/state/durable, masked .env & siblings)', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-bwrap-proj-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(
      {
        workflow: {
          orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      },
      {
        appId: 'cli_global_proj',
        appSecretEnvVar: 'PROJA_BOT_CREDENTIAL',
        globalAdmins: ['ou_admin_1'],
      },
    );
    await fs.writeFile(store.paths.dotEnvPath, 'PROJA_BOT_CREDENTIAL=SECRET_A_VAL\n', 'utf8');

    const project = store.writeProjectConfig({
      name: 'proj-alpha',
      repoPath: targetRepo,
      chatId: 'oc_alpha',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
    });
    store.ensureProjectMemoryFile('proj-alpha');
    store.writeProjectConfig({
      name: 'proj-beta',
      repoPath: path.join(tempRoot, 'target-repo-beta'),
      chatId: 'oc_beta',
      maintainers: ['ou_maint_2'],
      members: [],
      initialized: true,
    });

    const durableSample = path.join(store.paths.durableDir('proj-alpha'), 'sess-1', 'main.jsonl');
    await fs.mkdir(path.dirname(durableSample), { recursive: true });
    await fs.writeFile(durableSample, '{"entry":1}\n', 'utf8');

    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({ project, slug: 'boundary-check' });
    const sandbox = new BwrapSandbox();

    const prevA = process.env.PROJA_BOT_CREDENTIAL;
    const prevB = process.env.FEISHU_APP_SECRET;
    process.env.PROJA_BOT_CREDENTIAL = 'SECRET_A_VAL';
    process.env.FEISHU_APP_SECRET = 'SECRET_B_VAL';

    try {
      const res = await sandbox.executeBash({
        specovoHome,
        project,
        globalAppSecretEnvVar: 'PROJA_BOT_CREDENTIAL',
        callerRole: 'subagent_internal',
        task: {
          slug: 'boundary-check',
          project: 'proj-alpha',
          stage: 'intake',
        },
        cwd: wt.worktreePath,
        command: [
          'echo ok > /tmp/probe.txt',
          `echo mem >> ${JSON.stringify(store.paths.projectMemoryPath('proj-alpha'))} && echo MEM_WRITABLE`,
          `echo wt > ${JSON.stringify(path.join(wt.worktreePath, 'wt-ok.txt'))} && echo WT_WRITABLE`,
          `echo art > ${JSON.stringify(path.join(wt.artifactsPath, 'art-ok.txt'))} && echo ART_WRITABLE`,
          `cat ${JSON.stringify(durableSample)} >/dev/null && echo DURABLE_READABLE`,
          `if echo hack >> ${JSON.stringify(durableSample)} 2>/dev/null; then echo DURABLE_WRITABLE; else echo DURABLE_RO; fi`,
          `if echo hack >> ${JSON.stringify(store.paths.projectConfigPath('proj-alpha'))} 2>/dev/null; then echo PROJCFG_WRITABLE; else echo PROJCFG_RO; fi`,
          `if [ -e ${JSON.stringify(store.paths.dotEnvPath)} ]; then echo DOTENV_VISIBLE; else echo DOTENV_HIDDEN; fi`,
          `if [ -e ${JSON.stringify(store.paths.projectConfigPath('proj-beta'))} ]; then echo SIBLING_VISIBLE; else echo SIBLING_HIDDEN; fi`,
          'echo "PROJA=${PROJA_BOT_CREDENTIAL:-STRIPPED}"',
          'echo "PROJB=${FEISHU_APP_SECRET:-STRIPPED}"',
        ].join(' && '),
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('MEM_WRITABLE');
      expect(res.stdout).toContain('WT_WRITABLE');
      expect(res.stdout).toContain('ART_WRITABLE');
      expect(res.stdout).toContain('DURABLE_READABLE');
      expect(res.stdout).toContain('DURABLE_RO');
      expect(res.stdout).toContain('PROJCFG_RO');
      expect(res.stdout).toContain('DOTENV_HIDDEN');
      expect(res.stdout).toContain('SIBLING_HIDDEN');
      expect(res.stdout).toContain('PROJA=STRIPPED');
      expect(res.stdout).toContain('PROJB=STRIPPED');
    } finally {
      if (prevA === undefined) {
        delete process.env.PROJA_BOT_CREDENTIAL;
      } else {
        process.env.PROJA_BOT_CREDENTIAL = prevA;
      }
      if (prevB === undefined) {
        delete process.env.FEISHU_APP_SECRET;
      } else {
        process.env.FEISHU_APP_SECRET = prevB;
      }
    }
  });
});

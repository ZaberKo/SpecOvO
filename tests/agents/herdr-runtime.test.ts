import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TaskHerdrSessionController,
  resolveExecutionSlots,
  resolveHerdrBinary,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
  type TaskAgentState,
} from '../../src/agents/index.js';
import { BwrapSandbox, DualWorktreeManager, runGit } from '../../src/execution/index.js';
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

describe('Task 9.2: Task-Scoped Herdr Interactive CLI Runtime & Kernel read_only Bwrap Ceiling', () => {
  it('runs real Herdr inside outer post_gate_1 bwrap, drives persistent multi-turn interactive Coder (idle -> blocked -> sendToSession -> done) & fresh blank Reviewer sessions, and blocks state/ or baseBranch writes', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-bwrap-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'develop');

    const herdrBin = resolveHerdrBinary();
    const nodeBin = process.execPath;

    const globalConfig = {
      globalAdmins: ['ou_admin_1'],
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        maxReworkRounds: 3,
      },
      agents: {
        cc: {
          cli: 'claude' as const,
          model: 'claude-sonnet-4-6',
          args: ['--continue'],
        },
      },
    };

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(globalConfig);

    // Place the mock interactive `claude` CLI inside task `artifacts/mock-bin` so it is visible inside `post_gate_1` `bwrap` (since `/tmp` is mounted as a fresh tmpfs inside `bwrap`).
    const mockBinDir = path.join(
      store.paths.taskArtifactsDir('proj-herdr', 'feat-herdr'),
      'mock-bin',
    );
    await fs.mkdir(mockBinDir, { recursive: true });
    const mockClaudePath = path.join(mockBinDir, 'claude');
    const mockClaudeSource = `#!${nodeBin}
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
  await new Promise((r) => setTimeout(r, 120));

  if (trimmed.includes("CHECK_ISOLATION_AND_ASK")) {
    // 1. Write inside Code worktree MUST succeed.
    fs.writeFileSync(path.join(process.cwd(), "src-draft.txt"), "draft-1\\n", "utf8");

    // 2. Attempting to tamper with Tier-3 state/<slug>.jsonc MUST fail inside bwrap.
    let stateBlocked = false;
    try {
      fs.writeFileSync(${JSON.stringify(path.join(specovoHome, 'projects', 'proj-herdr', 'state', 'feat-herdr.jsonc'))}, "hacked");
    } catch (err) {
      stateBlocked = err && (err.code === "ENOENT" || err.code === "EROFS");
    }

    console.log("ISOLATION_STATE_BLOCKED=" + String(stateBlocked));
    console.log("ORDERS_CRED_STRIPPED=" + String(process.env.ORDERS_BOT_CREDENTIAL === undefined));
    console.log("SIBLING_CRED_STRIPPED=" + String(process.env.SIBLING_BOT_CREDENTIAL === undefined));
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

    const projectConfig = {
      id: 'proj-herdr',
      name: 'Herdr Test Project',
      repoPath: targetRepo,
      baseBranch: 'develop',
      appId: 'cli_herdr_app',
      appSecretEnvVar: 'ORDERS_BOT_CREDENTIAL',
      chatId: 'oc_herdr_chat',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      defaults: { coder: 'cc', reviewer: 'cc' },
    };
    store.writeProjectConfig(projectConfig);
    store.writeProjectConfig({
      id: 'proj-sibling',
      name: 'Sibling Project',
      repoPath: path.join(tempRoot, 'sibling-repo'),
      baseBranch: 'main',
      appId: 'cli_sibling_app',
      appSecretEnvVar: 'SIBLING_BOT_CREDENTIAL',
      chatId: 'oc_sibling_chat',
      initialized: true,
      maintainers: ['ou_maint_2'],
      members: [],
      defaults: { coder: 'cc', reviewer: 'cc' },
    });

    const worktrees = new DualWorktreeManager({ store });
    const specWt = await worktrees.provisionSpecWorktree({
      project: projectConfig,
      slug: 'feat-herdr',
    });
    const approvedTask = {
      slug: 'feat-herdr',
      projectId: 'proj-herdr',
      threadId: 'omt_herdr_1',
      requesterId: 'ou_member_1',
      stage: 'coding' as const,
      specWorktreePath: specWt.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    const codeWt = await worktrees.provisionCodeWorktree({
      project: projectConfig,
      task: approvedTask,
    });
    const taskWithWorktrees: TaskAgentState = {
      ...approvedTask,
      codeWorktreePath: codeWt.worktreePath,
    };
    store.writeTaskState({
      slug: 'feat-herdr',
      projectId: 'proj-herdr',
      title: 'Herdr feature',
      threadId: 'omt_herdr_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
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
    const prevSiblingCred = process.env.SIBLING_BOT_CREDENTIAL;
    process.env.ORDERS_BOT_CREDENTIAL = 'TOP_SECRET_ORDERS_BOT_CREDENTIAL';
    process.env.SIBLING_BOT_CREDENTIAL = 'TOP_SECRET_SIBLING_BOT_CREDENTIAL';

    const slots = resolveExecutionSlots(globalConfig, projectConfig, taskWithWorktrees);
    const controller = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task: taskWithWorktrees,
      codeWorktreePath: codeWt.worktreePath,
      specWorktreePath: specWt.worktreePath,
      herdrBinary: herdrBin,
      useOuterBwrap: true,
      env: {
        ...process.env,
        ORDERS_BOT_CREDENTIAL: 'TOP_SECRET_ORDERS_BOT_CREDENTIAL',
        SIBLING_BOT_CREDENTIAL: 'TOP_SECRET_SIBLING_BOT_CREDENTIAL',
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    try {
      const coderHandle = await controller.startAgentSession({
        resolvedSlot: slots.coder,
        agentName: 'coder',
        startupTimeoutMs: 10_000,
      });
      expect(coderHandle.sessionName).toBe('coder');
      expect(coderHandle.initialSnapshot.status).toBe('idle');

      // Turn 1: Coder works in Code worktree, verifies state/ is masked inside bwrap, and pauses (`blocked`) with a question.
      const blockedSnap = await controller.promptSession(
        'coder',
        'CHECK_ISOLATION_AND_ASK',
        { wait: true, timeoutMs: 10_000 },
      );
      expect(blockedSnap.status).toBe('blocked');
      const blockedTranscript = await controller.readSession('coder', { lines: 40 });
      expect(blockedTranscript).toContain('ISOLATION_STATE_BLOCKED=true');
      expect(blockedTranscript).toContain('ORDERS_CRED_STRIPPED=true');
      expect(blockedTranscript).toContain('SIBLING_CRED_STRIPPED=true');
      expect(blockedTranscript).not.toContain('TOP_SECRET_ORDERS_BOT_CREDENTIAL');
      expect(blockedTranscript).not.toContain('TOP_SECRET_SIBLING_BOT_CREDENTIAL');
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
      const exportedCsv = await fs.readFile(path.join(codeWt.worktreePath, 'export.csv'), 'utf8');
      expect(exportedCsv).toBe('id,name\n1,Alice\n');

      // Reviewer Round 1 & Round 2 MUST each spawn brand-new blank Herdr sessions & CLI session IDs
      // even though Coder and Reviewer share the exact same `cc` preset (with `--continue` stripped!).
      const reviewer1 = await controller.startAgentSession({
        resolvedSlot: slots.reviewer,
        agentName: 'coder', // Attempting to collide with `coder` MUST still isolate into a fresh reviewer session!
        startupTimeoutMs: 10_000,
      });
      expect(reviewer1.sessionName).not.toBe('coder');
      expect(reviewer1.paneId).not.toBe(coderHandle.paneId);
      expect(reviewer1.cliSessionId).not.toBe(coderHandle.cliSessionId);
      expect(reviewer1.launchSpec.cliArgs).not.toContain('--continue');

      await controller.promptSession(reviewer1.sessionName, 'RUN_FRESH_REVIEW', {
        wait: true,
        timeoutMs: 10_000,
      });
      const rev1Read = await controller.readSession(reviewer1.sessionName, { lines: 40 });
      expect(rev1Read).toContain('REVIEW_VERIFIED_EXPORT=true turn=1');
      expect(rev1Read).not.toContain('BLOCKED_QUESTION');

      const reviewer2 = await controller.startAgentSession({
        resolvedSlot: slots.reviewer,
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
      if (prevSiblingCred === undefined) {
        delete process.env.SIBLING_BOT_CREDENTIAL;
      } else {
        process.env.SIBLING_BOT_CREDENTIAL = prevSiblingCred;
      }
      await controller.dispose();
    }

    // Short `/tmp/spv-<hash>` socket symlink is unlinked on dispose (zero dangling `/tmp` symlinks).
    await expect(fs.lstat(controller.shortRuntimeDir)).rejects.toThrow();

    // Tier-3 state ledger on host remains completely intact and untampered.
    expect(store.readTaskState('proj-herdr', 'feat-herdr').stage).toBe('coding');
  }, 30_000);

  it('enforces kernel-level read_only bwrap ceiling (--ro-bind on Spec & Code trees, writable /tmp only)', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-bwrap-ro-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize({
      globalAdmins: ['ou_admin_1'],
      orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6', maxReworkRounds: 3 },
      agents: { cc: { cli: 'claude', args: [] } },
    });
    const project = {
      id: 'proj-ro',
      name: 'RO Project',
      repoPath: targetRepo,
      baseBranch: 'main',
      appId: 'cli_ro',
      appSecretEnvVar: 'PROJA_BOT_CREDENTIAL',
      chatId: 'oc_ro',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'cc' },
    };
    store.writeProjectConfig(project);
    store.writeProjectConfig({
      id: 'proj-b',
      name: 'Sibling B Project',
      repoPath: path.join(tempRoot, 'target-repo-b'),
      baseBranch: 'main',
      appId: 'cli_b',
      appSecretEnvVar: 'PROJB_BOT_CREDENTIAL',
      chatId: 'oc_b',
      maintainers: ['ou_maint_2'],
      members: [],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'cc' },
    });

    const prevA = process.env.PROJA_BOT_CREDENTIAL;
    const prevB = process.env.PROJB_BOT_CREDENTIAL;
    process.env.PROJA_BOT_CREDENTIAL = 'SECRET_A_VAL';
    process.env.PROJB_BOT_CREDENTIAL = 'SECRET_B_VAL';

    const worktrees = new DualWorktreeManager({ store });
    const specWt = await worktrees.provisionSpecWorktree({
      project,
      slug: 'explore-task',
    });
    const sandbox = new BwrapSandbox();

    try {
      const res = await sandbox.executeBash({
        specovoHome,
        project,
        task: {
          slug: 'explore-task',
          projectId: 'proj-ro',
          stage: 'intake',
          specWorktreePath: specWt.worktreePath,
        },
        stage: 'read_only',
        cwd: targetRepo,
        command: [
          'echo ok > /tmp/probe.txt',
          `if touch ${JSON.stringify(path.join(targetRepo, 'hacked.txt'))} 2>/dev/null; then echo CODE_WRITABLE; else echo CODE_RO; fi`,
          `if touch ${JSON.stringify(path.join(specWt.worktreePath, 'hacked-spec.md'))} 2>/dev/null; then echo SPEC_WRITABLE; else echo SPEC_RO; fi`,
          'echo "PROJA=${PROJA_BOT_CREDENTIAL:-STRIPPED}"',
          'echo "PROJB=${PROJB_BOT_CREDENTIAL:-STRIPPED}"',
          'cat /tmp/probe.txt',
        ].join(' && '),
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('CODE_RO');
      expect(res.stdout).toContain('SPEC_RO');
      expect(res.stdout).toContain('PROJA=STRIPPED');
      expect(res.stdout).toContain('PROJB=STRIPPED');
      expect(res.stdout).not.toContain('SECRET_A_VAL');
      expect(res.stdout).not.toContain('SECRET_B_VAL');
      expect(res.stdout).toContain('ok');
    } finally {
      if (prevA === undefined) {
        delete process.env.PROJA_BOT_CREDENTIAL;
      } else {
        process.env.PROJA_BOT_CREDENTIAL = prevA;
      }
      if (prevB === undefined) {
        delete process.env.PROJB_BOT_CREDENTIAL;
      } else {
        process.env.PROJB_BOT_CREDENTIAL = prevB;
      }
    }
  });
});

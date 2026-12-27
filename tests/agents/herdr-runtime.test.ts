import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  GLOBAL_SPECOVO_HERDR_SESSION,
  HERDR_INTEGRATION_TARGETS,
  TaskHerdrSessionController,
  buildUniqueHerdrAgentName,
  buildUniqueHerdrReviewerPrefix,
  parseHerdrIntegrationStatus,
  resolveHerdrBinary,
  sanitizeInteractiveHarnessArgs,
  type Config,
  type TaskAgentState,
} from '../../src/agents/index.js';

const execFileAsync = promisify(execFile);
import {
  BwrapSandbox,
  SingleWorktreeManager,
  isHostNamespaceSeccompBlocked,
  runGit,
} from '../../src/execution/index.js';
import {
  SpecovoStore,
  resolveEffectiveConfigFromLayers,
} from '../../src/storage/index.js';

async function initFixtureCodeRepo(repoPath: string, baseBranch = 'develop'): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', `--initial-branch=${baseBranch}`]);
  await runGit(repoPath, ['config', 'user.email', 'test@specovo.local']);
  await runGit(repoPath, ['config', 'user.name', 'SpecOvO Test']);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# Target Repo\n', 'utf8');
  await runGit(repoPath, ['add', 'README.md']);
  await runGit(repoPath, ['commit', '-m', 'Initial commit']);
}

function makeIsolatedSessionName(prefix: string): string {
  return `specovo-test-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

async function createMockClaudeBinary(mockBinDir: string, herdrBin: string): Promise<string> {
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

  if (trimmed.includes("CHECK_ENV_AND_ASK")) {
    fs.writeFileSync(path.join(process.cwd(), "src-draft.txt"), "draft-1\\n", "utf8");
    console.log("ARTIFACTS_DIR=" + String(process.env.SPECOVO_ARTIFACTS_DIR || ""));
    console.log("LEGACY_ARTIFACTS_STRIPPED=" + String(process.env.SPECOVO_PROOF_ARTIFACTS_DIR === undefined && process.env.SPECOVO_SCRATCH_DIR === undefined));
    console.log("SKILLS_DIR=" + String(process.env.SPECOVO_SKILLS_DIR || ""));
    console.log("HERDR_SESSION_VAL=" + String(process.env.HERDR_SESSION || ""));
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

  if (trimmed.includes("PING_B")) {
    fs.writeFileSync(path.join(process.cwd(), "workflow-b.txt"), "alive-after-a-disposed\\n", "utf8");
    console.log("WORKFLOW_B_STILL_ALIVE turn=" + turn);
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

describe('Task 5.1: Global Named Host Herdr Session (specovo), Per-Workflow Workspaces, Fresh Reviewer Tabs & Shared Idle Reclamation', () => {
  it('resolves 4-layer development.{coder,reviewer} inheritance, sanitizes interactive harness args for coder vs reviewer, and parses Herdr integration status', () => {
    const resolved = resolveEffectiveConfigFromLayers({
      globalConfig: {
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
            args: ['--continue', '--verbose'],
          },
          reviewer: {
            harness: 'codex',
            model: 'gpt-5-codex',
            permission: 'auto',
          },
        },
      },
      projectOverrideConfig: {
        development: {
          coder: { model: 'claude-opus-4-6' },
          herdrIdleTimeoutMinutes: 20,
        },
      },
      taskState: {
        coder: {
          harness: 'pi',
          model: 'openai-codex/gpt-5',
          thinkingLevel: 'high',
        },
      },
      runtimeOverrides: {
        reviewer: {
          thinkingLevel: 'medium',
        },
      },
    });

    expect(resolved.development.coder).toEqual({
      harness: 'pi',
      model: 'openai-codex/gpt-5',
      thinkingLevel: 'high',
      permission: 'auto',
      args: [],
    });
    expect(resolved.development.reviewer).toEqual({
      harness: 'codex',
      model: 'gpt-5-codex',
      thinkingLevel: 'medium',
      permission: 'auto',
      args: [],
    });
    expect(resolved.development.herdrIdleTimeoutMinutes).toBe(20);

    expect(
      sanitizeInteractiveHarnessArgs(
        [
          '--continue',
          '-c',
          '-p',
          '--print',
          'exec',
          'resume',
          '--resume',
          'old-session',
          '--resume=inline-id',
          '-r',
          'short-id',
          '--session-id',
          'sid-1',
          '--fork-session',
          '--conversation',
          'conv-1',
          '--session',
          'sess-1',
          '--verbose',
        ],
        'reviewer',
      ),
    ).toEqual(['--verbose']);

    expect(
      sanitizeInteractiveHarnessArgs(['--continue', '-p', '--print', 'exec', '--verbose'], 'coder'),
    ).toEqual(['--continue', '--verbose']);

    expect(() => sanitizeInteractiveHarnessArgs(['bad\0arg'], 'coder')).toThrow(
      /single-line string without null bytes/,
    );

    expect(HERDR_INTEGRATION_TARGETS).toEqual({
      claude: 'claude',
      codex: 'codex',
      pi: 'pi',
      agy: 'antigravity-cli',
    });

    const parsedStatus = parseHerdrIntegrationStatus(
      [
        'claude: installed (/home/user/.claude/settings.json)',
        'codex: outdated (v0.1 -> v0.2)',
        'antigravity-cli: not installed',
      ].join('\n'),
    );
    expect(parsedStatus.get('claude')).toBe('installed');
    expect(parsedStatus.get('codex')).toBe('outdated');
    expect(parsedStatus.get('antigravity-cli')).toBe('not_installed');
  });

  it('defaults to GLOBAL_SPECOVO_HERDR_SESSION ("specovo"), formats globally unique <=32-char agent names, and exposes clean getClientEnv() without forced /tmp/spv-* sockets', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-meta-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(
      {
        workflow: { orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
        development: { coder: { harness: 'claude', permission: 'auto' } },
      },
      { appId: 'cli_meta', globalAdmins: ['ou_admin_1'] },
    );
    const project = store.writeProjectConfig({
      name: 'very-long-project-alpha-service',
      repoPath: targetRepo,
      chatId: 'oc_meta',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: [],
    });
    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({
      project,
      slug: 'very-long-workflow-slug-feature-one',
    });

    try {
      expect(GLOBAL_SPECOVO_HERDR_SESSION).toBe('specovo');
      const ctrl = new TaskHerdrSessionController({
        specovoHome,
        project,
        task: {
          slug: wt.slug,
          project: project.name,
          stage: 'coding',
          threadId: 'omt_meta',
          requesterId: 'ou_maint_1',
        },
        worktreePath: wt.worktreePath,
      });

      expect(ctrl.sessionName).toBe('specovo');
      expect(ctrl.workspaceLabel).toBe(`${project.name}/${wt.slug}`);
      const clientEnv = ctrl.getClientEnv();
      expect(clientEnv).toMatchObject({
        HERDR_ENV: '1',
        HERDR_SESSION: 'specovo',
        SPECOVO_HERDR_SESSION: 'specovo',
        SPECOVO_ACTIVE_SPEC_ROOT: path.join(wt.worktreePath, 'spec'),
        SPECOVO_ARTIFACTS_DIR: path.dirname(wt.artifactsPath),
        SPECOVO_SKILLS_DIR: path.join(specovoHome, 'skills', 'development'),
        SHELL: '/bin/bash',
      });
      expect(clientEnv.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(clientEnv.SPECOVO_SCRATCH_DIR).toBeUndefined();
      expect(clientEnv.HERDR_SOCKET_PATH).toBeUndefined();
      expect(clientEnv.HC_SOCKET).toBeUndefined();

      const coderNameA = buildUniqueHerdrAgentName({
        projectId: 'very-long-project-alpha-service',
        changeSlug: 'very-long-workflow-slug-feature-one',
        slot: 'coder',
      });
      const coderNameB = buildUniqueHerdrAgentName({
        projectId: 'very-long-project-alpha-service',
        changeSlug: 'very-long-workflow-slug-feature-two',
        slot: 'coder',
      });
      const reviewerName = buildUniqueHerdrAgentName({
        projectId: 'very-long-project-alpha-service',
        changeSlug: 'very-long-workflow-slug-feature-one',
        slot: 'reviewer',
        reviewerRound: 2,
      });
      const reviewerPrefix = buildUniqueHerdrReviewerPrefix({
        projectId: 'very-long-project-alpha-service',
        changeSlug: 'very-long-workflow-slug-feature-one',
      });

      expect(coderNameA.length).toBeLessThanOrEqual(32);
      expect(coderNameB.length).toBeLessThanOrEqual(32);
      expect(reviewerName.length).toBeLessThanOrEqual(32);
      expect(coderNameA).not.toBe(coderNameB);
      expect(reviewerName).toMatch(/-r2$/);
      expect(reviewerName).toBe(`${reviewerPrefix}2`);
      expect(reviewerPrefix).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
      expect(coderNameA).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);

      expect(clientEnv).toMatchObject({
        SPECOVO_HERDR_WORKSPACE_LABEL: `${project.name}/${wt.slug}`,
        SPECOVO_HERDR_CODER_AGENT: coderNameA,
        SPECOVO_HERDR_REVIEWER_PREFIX: reviewerPrefix,
      });
      expect(ctrl.getWorkspaceBinding()).toEqual({
        sessionName: 'specovo',
        workspaceLabel: `${project.name}/${wt.slug}`,
        coderAgentName: coderNameA,
        reviewerAgentPrefix: reviewerPrefix,
      });

      // Constructor resolves SPECOVO_HERDR_SESSION from env when options.sessionName is omitted.
      const envScopedCtrl = new TaskHerdrSessionController({
        specovoHome,
        project,
        task: {
          slug: wt.slug,
          project: project.name,
          stage: 'coding',
          threadId: 'omt_meta_env',
          requesterId: 'ou_maint_1',
        },
        worktreePath: wt.worktreePath,
        env: {
          ...process.env,
          SPECOVO_HERDR_SESSION: '  custom-env-session  ',
        },
      });
      expect(envScopedCtrl.sessionName).toBe('custom-env-session');
      expect(envScopedCtrl.getWorkspaceBinding().sessionName).toBe('custom-env-session');
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('renames Tab 1 to "coder", populates getWorkspaceBinding() & getClientEnv() IDs, and self-heals after external workspace closure or external server stop/restart', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-heal-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const herdrBin = resolveHerdrBinary();
    const testSession = makeIsolatedSessionName('heal-ws');
    const extSession = makeIsolatedSessionName('heal-ext');

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(
      {
        workflow: { orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
        development: { coder: { harness: 'claude', permission: 'auto' } },
      },
      { appId: 'cli_heal', globalAdmins: ['ou_admin_1'] },
    );
    const project = store.writeProjectConfig({
      name: 'proj-heal',
      repoPath: targetRepo,
      chatId: 'oc_heal',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: [],
    });
    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({ project, slug: 'heal-flow' });

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      'HERDR_SOCKET_PATH',
      'HC_SOCKET',
      'HERDR_CONFIG_PATH',
      'HERDR_PANE_ID',
      'HERDR_TAB_ID',
      'HERDR_WORKSPACE_ID',
      'HERDR_SESSION',
    ]) {
      delete cleanEnv[k];
    }

    const ctrl = new TaskHerdrSessionController({
      specovoHome,
      project,
      task: {
        slug: wt.slug,
        project: project.name,
        stage: 'coding',
        threadId: 'omt_heal_1',
        requesterId: 'ou_maint_1',
      },
      sessionName: testSession,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: 0,
      env: cleanEnv,
    });

    const extCtrl = new TaskHerdrSessionController({
      specovoHome,
      project,
      task: {
        slug: wt.slug,
        project: project.name,
        stage: 'coding',
        threadId: 'omt_heal_ext',
        requesterId: 'ou_maint_1',
      },
      sessionName: extSession,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: 0,
      env: cleanEnv,
    });

    let externalServerProc: ReturnType<typeof spawn> | undefined;

    try {
      // 1. ensureStarted() creates workspace, renames Tab 1 to 'coder', and populates binding & env.
      const started = await ctrl.ensureStarted();
      expect(started.workspaceId).toBeTruthy();

      // Attaching a second workflow controller to the already-responding session MUST NOT
      // rewrite or replace `shell.sh` in-place (preventing Linux ETXTBSY races).
      const shellShPath = path.join(path.dirname(ctrl.configPath), 'shell.sh');
      const shellStatBefore = await fs.stat(shellShPath);
      const wtSecond = await worktrees.provisionWorktree({ project, slug: 'heal-flow-2' });
      const secondCtrl = new TaskHerdrSessionController({
        specovoHome,
        project,
        task: {
          slug: wtSecond.slug,
          project: project.name,
          stage: 'coding',
          threadId: 'omt_heal_2',
          requesterId: 'ou_maint_1',
        },
        sessionName: testSession,
        worktreePath: wtSecond.worktreePath,
        herdrBinary: herdrBin,
        herdrIdleTimeoutMinutes: 0,
        env: cleanEnv,
      });
      await secondCtrl.ensureStarted();
      const shellStatAfter = await fs.stat(shellShPath);
      expect(shellStatAfter.ino).toBe(shellStatBefore.ino);
      expect(shellStatAfter.mtimeMs).toBe(shellStatBefore.mtimeMs);
      await secondCtrl.dispose();

      const binding1 = ctrl.getWorkspaceBinding();
      const expectedCoderAgent = buildUniqueHerdrAgentName({
        projectId: project.name,
        changeSlug: wt.slug,
        slot: 'coder',
      });
      const expectedReviewerPrefix = buildUniqueHerdrReviewerPrefix({
        projectId: project.name,
        changeSlug: wt.slug,
      });
      expect(binding1).toMatchObject({
        sessionName: testSession,
        workspaceLabel: `${project.name}/${wt.slug}`,
        workspaceId: started.workspaceId,
        coderAgentName: expectedCoderAgent,
        reviewerAgentPrefix: expectedReviewerPrefix,
      });
      expect(binding1.coderTabId).toBeTruthy();
      expect(binding1.coderPaneId).toBeTruthy();

      expect(ctrl.getClientEnv()).toMatchObject({
        HERDR_SESSION: testSession,
        SPECOVO_HERDR_SESSION: testSession,
        SPECOVO_HERDR_WORKSPACE_LABEL: `${project.name}/${wt.slug}`,
        SPECOVO_HERDR_WORKSPACE_ID: binding1.workspaceId,
        SPECOVO_HERDR_CODER_TAB_ID: binding1.coderTabId,
        SPECOVO_HERDR_CODER_PANE_ID: binding1.coderPaneId,
        SPECOVO_HERDR_CODER_AGENT: expectedCoderAgent,
        SPECOVO_HERDR_REVIEWER_PREFIX: expectedReviewerPrefix,
      });

      const tabList1 = await execFileAsync(
        herdrBin,
        ['--session', testSession, 'tab', 'list', '--workspace', binding1.workspaceId!],
        { env: cleanEnv, timeout: 5_000 },
      );
      const parsedTabs1 = JSON.parse(tabList1.stdout) as {
        result?: { tabs?: Array<{ tab_id: string; label?: string }> };
      };
      const primaryTab1 = parsedTabs1.result?.tabs?.find((t) => t.tab_id === binding1.coderTabId);
      expect(primaryTab1?.label).toBe('coder');

      // 2. Self-heal if workspace is closed externally while the Herdr server remains running!
      await execFileAsync(
        herdrBin,
        ['--session', testSession, 'workspace', 'close', binding1.workspaceId!],
        { env: cleanEnv, timeout: 5_000 },
      );
      const healedWs = await ctrl.ensureStarted();
      expect(healedWs.workspaceId).toBeTruthy();
      expect(healedWs.workspaceId).not.toBe(binding1.workspaceId);

      const binding2 = ctrl.getWorkspaceBinding();
      expect(binding2.workspaceId).toBe(healedWs.workspaceId);
      expect(binding2.coderTabId).toBeTruthy();
      expect(binding2.coderPaneId).toBeTruthy();
      expect(binding2.coderPaneId).not.toBe(binding1.coderPaneId);
      expect(ctrl.getClientEnv()).toMatchObject({
        SPECOVO_HERDR_WORKSPACE_ID: binding2.workspaceId,
        SPECOVO_HERDR_CODER_TAB_ID: binding2.coderTabId,
        SPECOVO_HERDR_CODER_PANE_ID: binding2.coderPaneId,
      });

      const tabList2 = await execFileAsync(
        herdrBin,
        ['--session', testSession, 'tab', 'list', '--workspace', binding2.workspaceId!],
        { env: cleanEnv, timeout: 5_000 },
      );
      const parsedTabs2 = JSON.parse(tabList2.stdout) as {
        result?: { tabs?: Array<{ tab_id: string; label?: string }> };
      };
      expect(
        parsedTabs2.result?.tabs?.find((t) => t.tab_id === binding2.coderTabId)?.label,
      ).toBe('coder');

      // 3. Attach to an already-running external Herdr server (serverProcess === null),
      // pre-create an unlabeled ('1') matching workspace to verify reuse renames it to 'coder',
      // then stop that external server externally and verify ensureStarted() detects & recovers!
      externalServerProc = spawn(herdrBin, ['--session', extSession, 'server'], {
        cwd: os.tmpdir(),
        env: cleanEnv,
        detached: true,
        stdio: 'ignore',
      });
      externalServerProc.unref();

      const waitDeadline = Date.now() + 8_000;
      while (Date.now() < waitDeadline) {
        const statusRes = await execFileAsync(herdrBin, ['--session', extSession, 'status'], {
          env: cleanEnv,
          timeout: 2_000,
        }).catch(() => ({ stdout: '' }));
        if (statusRes.stdout.includes('status: running')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }

      // Pre-create workspace with default tab label '1' so extCtrl reuses it and renames tab to 'coder'.
      await execFileAsync(
        herdrBin,
        [
          '--session',
          extSession,
          'workspace',
          'create',
          '--label',
          `${project.name}/${wt.slug}`,
          '--cwd',
          wt.worktreePath,
          '--no-focus',
        ],
        { env: cleanEnv, timeout: 5_000 },
      );

      const extAttached = await extCtrl.ensureStarted();
      expect(extAttached.workspaceId).toBeTruthy();
      const extBinding1 = extCtrl.getWorkspaceBinding();
      expect(extBinding1.coderTabId).toBeTruthy();
      const extTabs1 = await execFileAsync(
        herdrBin,
        ['--session', extSession, 'tab', 'list', '--workspace', extBinding1.workspaceId!],
        { env: cleanEnv, timeout: 5_000 },
      );
      const parsedExtTabs1 = JSON.parse(extTabs1.stdout) as {
        result?: { tabs?: Array<{ tab_id: string; label?: string }> };
      };
      expect(
        parsedExtTabs1.result?.tabs?.find((t) => t.tab_id === extBinding1.coderTabId)?.label,
      ).toBe('coder');

      // Externally stop the attached server while extCtrl still has cached startPromise & serverProcess === null.
      await execFileAsync(herdrBin, ['session', 'stop', extSession], {
        env: cleanEnv,
        timeout: 5_000,
      });

      // Calling ensureStarted() MUST detect the dead external server, reset caches, restart, and re-provision!
      const extHealed = await extCtrl.ensureStarted();
      expect(extHealed.workspaceId).toBeTruthy();
      expect(extCtrl.isDaemonRunning()).toBe(true);
      const extBinding2 = extCtrl.getWorkspaceBinding();
      expect(extBinding2.workspaceId).toBe(extHealed.workspaceId);
      expect(extBinding2.coderTabId).toBeTruthy();
      expect(extBinding2.coderPaneId).toBeTruthy();
      const extTabs2 = await execFileAsync(
        herdrBin,
        ['--session', extSession, 'tab', 'list', '--workspace', extBinding2.workspaceId!],
        { env: cleanEnv, timeout: 5_000 },
      );
      const parsedExtTabs2 = JSON.parse(extTabs2.stdout) as {
        result?: { tabs?: Array<{ tab_id: string; label?: string }> };
      };
      expect(
        parsedExtTabs2.result?.tabs?.find((t) => t.tab_id === extBinding2.coderTabId)?.label,
      ).toBe('coder');
    } finally {
      await ctrl.dispose().catch(() => undefined);
      await extCtrl.dispose().catch(() => undefined);
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        herdrBinary: herdrBin,
        deleteSession: true,
      });
      await TaskHerdrSessionController.stopGlobalSession(extSession, {
        herdrBinary: herdrBin,
        deleteSession: true,
      });
      if (externalServerProc && externalServerProc.exitCode === null) {
        externalServerProc.kill('SIGTERM');
      }
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('coordinates parallel workflows over one shared named host Herdr session, isolates each workflow into its own Workspace with Coder primary pane + fresh Reviewer tabs, allows bwrap Subagent to query it, and closes ONLY the disposed workflow Workspace', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-shared-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const repoA = path.join(tempRoot, 'repo-alpha');
    const repoB = path.join(tempRoot, 'repo-beta');
    await initFixtureCodeRepo(repoA, 'develop');
    await initFixtureCodeRepo(repoB, 'main');

    const herdrBin = resolveHerdrBinary();
    const testSession = makeIsolatedSessionName('shared');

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

    const mockBinDir = path.join(tempRoot, 'mock-bin');
    await createMockClaudeBinary(mockBinDir, herdrBin);

    const projectA = store.writeProjectConfig({
      name: 'proj-alpha',
      repoPath: repoA,
      chatId: 'oc_alpha_chat',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });
    const projectB = store.writeProjectConfig({
      name: 'proj-beta',
      repoPath: repoB,
      chatId: 'oc_beta_chat',
      initialized: true,
      maintainers: ['ou_maint_2'],
      members: ['ou_member_2'],
    });

    const worktrees = new SingleWorktreeManager({ store });
    const wtA = await worktrees.provisionWorktree({ project: projectA, slug: 'feat-alpha' });
    const wtB = await worktrees.provisionWorktree({ project: projectB, slug: 'feat-beta' });

    const taskA: TaskAgentState = {
      slug: 'feat-alpha',
      project: 'proj-alpha',
      threadId: 'omt_alpha_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wtA.branch,
      worktreePath: wtA.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    const taskB: TaskAgentState = {
      slug: 'feat-beta',
      project: 'proj-beta',
      threadId: 'omt_beta_1',
      requesterId: 'ou_member_2',
      stage: 'coding',
      branch: wtB.branch,
      worktreePath: wtB.worktreePath,
      gate1ApprovedBy: 'ou_maint_2',
    };

    const effectiveA = store.resolveEffectiveConfig('proj-alpha', 'feat-alpha');
    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ORDERS_BOT_CREDENTIAL: 'TOP_SECRET_ORDERS_BOT_CREDENTIAL',
      FEISHU_APP_SECRET: 'TOP_SECRET_GLOBAL_FEISHU_SECRET',
      SPECOVO_BOT_TOKEN: 'TOP_SECRET_BOT_TOKEN',
      PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
    };

    const controllerA = new TaskHerdrSessionController({
      specovoHome,
      project: projectA,
      task: taskA,
      sessionName: testSession,
      worktreePath: wtA.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: effectiveA.development.herdrIdleTimeoutMinutes,
      env: sharedEnv,
    });
    const controllerB = new TaskHerdrSessionController({
      specovoHome,
      project: projectB,
      task: taskB,
      sessionName: testSession,
      worktreePath: wtB.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: effectiveA.development.herdrIdleTimeoutMinutes,
      env: sharedEnv,
    });

    expect(controllerA.idleTimeoutMs).toBe(15 * 60_000);

    try {
      // Start both workflows' Coder panes concurrently in the SAME global Herdr session!
      const [coderA, coderB] = await Promise.all([
        controllerA.startAgentSession({
          slot: 'coder',
          roleConfig: effectiveA.development.coder,
          agentName: 'coder',
          startupTimeoutMs: 12_000,
        }),
        controllerB.startAgentSession({
          slot: 'coder',
          roleConfig: effectiveA.development.coder,
          agentName: 'coder',
          startupTimeoutMs: 12_000,
        }),
      ]);

      // Dedicated workspaces per workflow, globally unique <=32-char agent names!
      expect(coderA.workspaceId).not.toBe(coderB.workspaceId);
      expect(coderA.sessionName).not.toBe(coderB.sessionName);
      expect(coderA.sessionName.length).toBeLessThanOrEqual(32);
      expect(coderB.sessionName.length).toBeLessThanOrEqual(32);
      expect(coderA.initialSnapshot.status).toBe('idle');
      expect(coderB.initialSnapshot.status).toBe('idle');

      // Turn 1 on Workflow A (addressed by logical alias 'coder'): blocks with question and verifies sanitized env
      const blockedSnap = await controllerA.promptSession('coder', 'CHECK_ENV_AND_ASK', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(blockedSnap.status).toBe('blocked');
      const blockedTranscript = await controllerA.readPaneOutput(coderA.paneId, { lines: 40 });
      expect(blockedTranscript).toContain(`ARTIFACTS_DIR=${path.dirname(wtA.artifactsPath)}`);
      expect(blockedTranscript).toContain('LEGACY_ARTIFACTS_STRIPPED=true');
      expect(blockedTranscript).toContain(`HERDR_SESSION_VAL=${testSession}`);
      expect(blockedTranscript).toContain('ORDERS_CRED_STRIPPED=true');
      expect(blockedTranscript).toContain('FEISHU_SECRET_STRIPPED=true');
      expect(blockedTranscript).toContain('BOT_TOKEN_STRIPPED=true');
      expect(blockedTranscript).not.toContain('TOP_SECRET_ORDERS_BOT_CREDENTIAL');
      expect(blockedTranscript).not.toContain('TOP_SECRET_GLOBAL_FEISHU_SECRET');
      expect(blockedTranscript).toContain(
        'BLOCKED_QUESTION: Should CSV delimiter default to comma or semicolon?',
      );

      // Turn 2: Relay human clarification into the SAME live blocked Coder session
      const resumedSnap = await controllerA.sendToSession('coder', 'Use comma delimiter', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(['idle', 'done']).toContain(resumedSnap.status);
      const completedTranscript = await controllerA.readSession('coder', { lines: 50 });
      expect(completedTranscript).toContain('CODER_TURN_2_COMPLETED_WITH_COMMA');
      const exportedCsv = await fs.readFile(path.join(wtA.worktreePath, 'export.csv'), 'utf8');
      expect(exportedCsv).toBe('id,name\n1,Alice\n');

      // Reviewer Round 1 & Round 2 MUST run in brand-new blank Tabs inside Workflow A's SAME Workspace!
      const reviewer1 = await controllerA.startAgentSession({
        slot: 'reviewer',
        roleConfig: effectiveA.development.reviewer,
        agentName: 'coder',
        startupTimeoutMs: 12_000,
      });
      expect(reviewer1.workspaceId).toBe(coderA.workspaceId);
      expect(reviewer1.tabId).toBeDefined();
      expect(reviewer1.tabId).not.toBe(coderA.tabId);
      expect(reviewer1.paneId).not.toBe(coderA.paneId);
      expect(reviewer1.sessionName).not.toBe(coderA.sessionName);
      expect(reviewer1.cliSessionId).not.toBe(coderA.cliSessionId);
      expect(reviewer1.cliArgs).not.toContain('--continue');

      await controllerA.promptSession(reviewer1.paneId, 'RUN_FRESH_REVIEW', {
        wait: true,
        timeoutMs: 10_000,
      });
      const rev1Read = await controllerA.readSession(reviewer1.sessionName, { lines: 40 });
      expect(rev1Read).toContain('REVIEW_VERIFIED_EXPORT=true turn=1');
      expect(rev1Read).not.toContain('BLOCKED_QUESTION');

      const reviewer2 = await controllerA.startAgentSession({
        slot: 'reviewer',
        roleConfig: effectiveA.development.reviewer,
        startupTimeoutMs: 12_000,
      });
      expect(reviewer2.workspaceId).toBe(coderA.workspaceId);
      expect(reviewer2.tabId).not.toBe(reviewer1.tabId);
      expect(reviewer2.paneId).not.toBe(reviewer1.paneId);
      expect(reviewer2.sessionName).not.toBe(reviewer1.sessionName);
      expect(reviewer2.cliSessionId).not.toBe(reviewer1.cliSessionId);

      // Verify Subagent inside real bwrap can reach the host Herdr session while keeping secrets masked!
      const sandbox = new BwrapSandbox();
      const bwrapCheck = await sandbox.executeBash({
        specovoHome,
        project: projectA,
        task: { slug: 'feat-alpha', project: 'proj-alpha', stage: 'coding' },
        callerRole: 'subagent_internal',
        cwd: wtA.worktreePath,
        extraEnv: {
          HERDR_SESSION: testSession,
          SPECOVO_HERDR_SESSION: testSession,
        },
        command: `${JSON.stringify(herdrBin)} --session ${JSON.stringify(testSession)} workspace list && test ! -e ${JSON.stringify(store.paths.dotEnvPath)} && echo BWRAP_HERDR_OK`,
      });
      if (!isHostNamespaceSeccompBlocked(bwrapCheck.stderr, bwrapCheck.exitCode)) {
        expect(bwrapCheck.exitCode).toBe(0);
        expect(bwrapCheck.stdout).toContain('proj-alpha/feat-alpha');
        expect(bwrapCheck.stdout).toContain('proj-beta/feat-beta');
        expect(bwrapCheck.stdout).toContain('BWRAP_HERDR_OK');
      }

      // Disposing Workflow A MUST close ONLY Workflow A's workspace, leaving the shared session
      // and Workflow B's workspace completely alive!
      await controllerA.dispose();
      expect(controllerA.isDaemonRunning()).toBe(false);
      expect(controllerB.isDaemonRunning()).toBe(true);

      const remainingSessions = await controllerB.listSessions();
      expect(remainingSessions.some((s) => s.workspaceId === coderA.workspaceId)).toBe(false);
      expect(remainingSessions.some((s) => s.workspaceId === coderB.workspaceId)).toBe(true);

      // Workflow B continues operating smoothly after Workflow A disposed!
      const snapB = await controllerB.promptSession('coder', 'PING_B', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(['idle', 'done']).toContain(snapB.status);
      const fileB = await fs.readFile(path.join(wtB.worktreePath, 'workflow-b.txt'), 'utf8');
      expect(fileB).toBe('alive-after-a-disposed\n');
    } finally {
      await controllerA.dispose().catch(() => undefined);
      await controllerB.dispose().catch(() => undefined);
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        herdrBinary: herdrBin,
        deleteSession: true,
      });
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('reclaims the shared Herdr session only after ALL panes across ALL open workspaces stay idle/done for idleTimeoutMs (never while any workspace pane is blocked) and lazily restarts on runTurn()', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-idle-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    await initFixtureCodeRepo(targetRepo, 'main');

    const herdrBin = resolveHerdrBinary();
    const testSession = makeIsolatedSessionName('idle');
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
    const wt1 = await worktrees.provisionWorktree({ project: projectConfig, slug: 'idle-reclaim-1' });
    const wt2 = await worktrees.provisionWorktree({ project: projectConfig, slug: 'idle-reclaim-2' });

    const mockBinDir = path.join(tempRoot, 'mock-bin');
    await createMockClaudeBinary(mockBinDir, herdrBin);

    const task1: TaskAgentState = {
      slug: 'idle-reclaim-1',
      project: 'proj-idle',
      threadId: 'omt_idle_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt1.branch,
      worktreePath: wt1.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    const task2: TaskAgentState = {
      slug: 'idle-reclaim-2',
      project: 'proj-idle',
      threadId: 'omt_idle_2',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt2.branch,
      worktreePath: wt2.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };

    // Verify `herdrIdleTimeoutMinutes: 0` disables idle reclamation.
    const disabledCtrl = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task: task1,
      sessionName: makeIsolatedSessionName('disabled'),
      worktreePath: wt1.worktreePath,
      herdrBinary: herdrBin,
      herdrIdleTimeoutMinutes: 0,
    });
    expect(disabledCtrl.idleTimeoutMs).toBe(0);

    let reclaimedEvents = 0;
    let resolveReclaimed!: () => void;
    const reclaimedPromise = new Promise<void>((resolve) => {
      resolveReclaimed = resolve;
    });

    const controller1 = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task: task1,
      sessionName: testSession,
      worktreePath: wt1.worktreePath,
      herdrBinary: herdrBin,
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
    const controller2 = new TaskHerdrSessionController({
      specovoHome,
      project: projectConfig,
      task: task2,
      sessionName: testSession,
      worktreePath: wt2.worktreePath,
      herdrBinary: herdrBin,
      idleTimeoutMs: 450,
      idleCheckIntervalMs: 80,
      env: {
        ...process.env,
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    try {
      await controller1.startAgentSession({
        slot: 'coder',
        harness: 'claude',
        agentName: 'coder',
        startupTimeoutMs: 12_000,
      });
      await controller2.startAgentSession({
        slot: 'coder',
        harness: 'claude',
        agentName: 'coder',
        startupTimeoutMs: 12_000,
      });

      // Put Workflow 1's pane into `blocked` while Workflow 2 is `idle`:
      // shared session MUST NOT be reclaimed even past idleTimeoutMs!
      const blocked = await controller1.promptSession('coder', 'CHECK_ENV_AND_ASK', {
        wait: true,
        timeoutMs: 10_000,
      });
      expect(blocked.status).toBe('blocked');

      await new Promise((r) => setTimeout(r, 750));
      expect(controller1.isDaemonRunning()).toBe(true);
      expect(controller2.isDaemonRunning()).toBe(true);
      expect(controller1.isIdleReclaimed()).toBe(false);
      expect(reclaimedEvents).toBe(0);

      // Resume Workflow 1's pane to `idle` -> ALL panes across ALL workspaces are now idle,
      // so the shared session MUST automatically stop after idleTimeoutMs!
      const resumed = await controller1.sendToSession('coder', 'Use comma delimiter', {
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
      expect(controller1.isDaemonRunning()).toBe(false);
      expect(controller2.isDaemonRunning()).toBe(false);
      expect(controller1.isIdleReclaimed()).toBe(true);
      expect(controller2.isIdleReclaimed()).toBe(true);
      expect(controller1.getIdleReclaimCount()).toBe(1);

      // Subsequent rework turn via `runTurn()` MUST transparently lazy-restart the shared session!
      const rework = await controller1.runTurn({
        slot: 'coder',
        harness: 'claude',
        agentName: 'coder',
        prompt: 'REWORK_AFTER_IDLE',
        startupTimeoutMs: 12_000,
        timeoutMs: 10_000,
      });
      expect(controller1.isDaemonRunning()).toBe(true);
      expect(controller1.isIdleReclaimed()).toBe(false);
      expect(['idle', 'done']).toContain(rework.snapshot.status);
      const reworkFile = await fs.readFile(path.join(wt1.worktreePath, 'rework.txt'), 'utf8');
      expect(reworkFile).toBe('restarted-cleanly\n');
    } finally {
      await controller1.dispose().catch(() => undefined);
      await controller2.dispose().catch(() => undefined);
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        herdrBinary: herdrBin,
        deleteSession: true,
      });
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }, 45_000);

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
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('enables resume_agents_on_restore=true, preserves workspace snapshots across detach + session stop, and prunes leftover reviewer-r* tabs on restore', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-herdr-restore-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepo = path.join(tempRoot, 'target-repo');
    const sessionName = makeIsolatedSessionName('restore');
    const herdrBin = resolveHerdrBinary();
    await initFixtureCodeRepo(targetRepo, 'main');

    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize(
      {
        workflow: { orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
        development: { coder: { harness: 'claude', permission: 'auto' } },
      },
      { appId: 'cli_restore', globalAdmins: ['ou_admin_1'] },
    );
    const project = store.writeProjectConfig({
      name: 'proj-restore',
      repoPath: targetRepo,
      chatId: 'oc_restore',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: [],
    });
    const worktrees = new SingleWorktreeManager({ store });
    const wt = await worktrees.provisionWorktree({ project, slug: 'feat-restore' });

    const taskState: TaskAgentState = {
      slug: wt.slug,
      project: project.name,
      threadId: 'omt_restore_1',
      requesterId: 'ou_maint_1',
      stage: 'verifying',
    };

    try {
      const ctrl1 = new TaskHerdrSessionController({
        specovoHome,
        project,
        task: taskState,
        sessionName,
        worktreePath: wt.worktreePath,
        artifactsDirPath: wt.artifactsPath,
        skillsDirPath: store.paths.developmentSkillsDir,
      });
      await ctrl1.ensureStarted();

      const generatedToml = await fs.readFile(ctrl1.configPath, 'utf8');
      expect(generatedToml).toContain('resume_agents_on_restore = true');

      const binding1 = ctrl1.getWorkspaceBinding();
      expect(binding1.workspaceId).toBeTruthy();

      // Simulate an interrupted Reviewer tab left open inside the workspace before shutdown/reboot
      await execFileAsync(herdrBin, [
        '--session',
        sessionName,
        'tab',
        'create',
        '--workspace',
        binding1.workspaceId!,
        '--label',
        'reviewer-r1',
        '--cwd',
        wt.worktreePath,
        '--no-focus',
      ]);

      // Detach without closing workspace and stop the Herdr session snapshot (daemon shutdown / host reboot)
      ctrl1.detach();
      await TaskHerdrSessionController.stopGlobalSession(sessionName);

      // Restart via a fresh controller instance and verify workspace + coder tab survived while reviewer-r1 was pruned
      const ctrl2 = new TaskHerdrSessionController({
        specovoHome,
        project,
        task: taskState,
        sessionName,
        worktreePath: wt.worktreePath,
        artifactsDirPath: wt.artifactsPath,
        skillsDirPath: store.paths.developmentSkillsDir,
      });
      await ctrl2.ensureStarted();
      const binding2 = ctrl2.getWorkspaceBinding();
      expect(binding2.workspaceId).toBeTruthy();
      expect(binding2.coderPaneId).toBeTruthy();

      const { stdout: tabsStdout } = await execFileAsync(herdrBin, [
        '--session',
        sessionName,
        'tab',
        'list',
        '--workspace',
        binding2.workspaceId!,
      ]);
      const parsedTabs = JSON.parse(tabsStdout) as {
        result?: { tabs?: Array<{ label?: string }> };
        tabs?: Array<{ label?: string }>;
      };
      const tabLabels = (parsedTabs.result?.tabs ?? parsedTabs.tabs ?? []).map((t) => t.label);
      expect(tabLabels).toContain('coder');
      expect(tabLabels.some((l) => l?.startsWith('reviewer'))).toBe(false);

      await ctrl2.dispose();
    } finally {
      await TaskHerdrSessionController.stopGlobalSession(sessionName, {
        deleteSession: true,
      });
    }
  }, 25_000);
});

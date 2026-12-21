import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildExternalCliInvocation,
  buildReviewerCliPrompt,
  resolveExecutionSlots,
  resolveHerdrBinary,
  startSpecApplySubagent,
  type GlobalAgentConfig,
  type PendingSubagentQuestion,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type SandboxedBashRequest,
  type TaskAgentState,
} from '../../src/agents/index.js';
import { DualWorktreeManager, runGit } from '../../src/execution/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

describe('Task 12.3: Generic Subagent Herdr Supervision (bash + report_progress + ask_bot) & Deterministic Slot Runner', () => {
  let tempRoot: string;
  let specovoHome: string;
  let specWorktreeDir: string;
  let codeWorktreeDir: string;

  const globalConfig: GlobalAgentConfig = {
    globalAdmins: ['ou_admin_1'],
    orchestrator: {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      maxReworkRounds: 3,
    },
    agents: {
      cc: {
        cli: 'claude',
        model: 'claude-sonnet-4-6',
        args: ['--continue', '--verbose'],
      },
      'cc-opus': {
        cli: 'claude',
        model: 'claude-opus-4-6',
        args: [],
      },
      codex: {
        cli: 'codex',
        model: 'gpt-5-codex',
        args: [],
      },
      agy: {
        cli: 'agy',
        model: 'gemini-3-pro',
        args: ['--resume', 'old-session-id'],
      },
    },
  };

  let projectConfig: ProjectAgentConfig;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-apply-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    specWorktreeDir = path.join(
      specovoHome,
      'projects',
      'proj-beta',
      'worktrees',
      'add-export',
      'spec',
    );
    codeWorktreeDir = path.join(
      specovoHome,
      'projects',
      'proj-beta',
      'worktrees',
      'add-export',
      'code',
    );

    await fs.mkdir(path.join(specWorktreeDir, 'specs', 'export'), { recursive: true });
    await fs.mkdir(path.join(specWorktreeDir, 'changes', 'archive', '2026-12-01-old'), {
      recursive: true,
    });
    await fs.mkdir(
      path.join(specWorktreeDir, 'changes', 'add-export', 'specs', 'export'),
      { recursive: true },
    );
    await fs.mkdir(codeWorktreeDir, { recursive: true });

    await fs.writeFile(path.join(specWorktreeDir, 'OVERVIEW.md'), '# Overview\n', 'utf8');
    await fs.writeFile(path.join(specWorktreeDir, 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
    await fs.writeFile(
      path.join(specWorktreeDir, 'specs', 'export', 'csv.md'),
      '# CSV Spec\n',
      'utf8',
    );
    await runGit(specWorktreeDir, ['init', '--initial-branch=develop']);
    await runGit(specWorktreeDir, ['config', 'user.email', 'test@specovo.local']);
    await runGit(specWorktreeDir, ['config', 'user.name', 'SpecOvO Test']);
    await runGit(specWorktreeDir, ['add', 'OVERVIEW.md', 'CONSTITUTION.md', 'specs']);
    await runGit(specWorktreeDir, ['commit', '-m', 'Baseline spec on develop']);
    await runGit(specWorktreeDir, ['checkout', '-b', 'specovo/spec/add-export']);

    await fs.writeFile(
      path.join(specWorktreeDir, 'changes', 'add-export', 'proposal.md'),
      '# Proposal: Add Export\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specWorktreeDir, 'changes', 'add-export', 'specs', 'export', 'csv.md'),
      '## ADDED Requirements\n### CSV Export\nSHALL export rows.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specWorktreeDir, 'changes', 'add-export', 'tasks.md'),
      '- [ ] 1.1 Implement CSV export\n',
      'utf8',
    );
    await runGit(specWorktreeDir, ['add', 'changes/add-export']);
    await runGit(specWorktreeDir, ['commit', '-m', 'plan(add-export): draft change package']);

    projectConfig = {
      id: 'proj-beta',
      repoPath: path.join(tempRoot, 'external-target-repo'),
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      defaults: {
        coder: 'cc',
        reviewer: 'codex',
      },
    };
  });

  it('resolves 3-tier Coder/Reviewer presets locally, constructs direct sandboxed bash invocations, and points Reviewer CLI to live-verify/SKILL.md', () => {
    const resolved = resolveExecutionSlots(globalConfig, projectConfig, {
      coder: 'cc-opus',
    });
    expect(resolved.coder.presetKey).toBe('cc-opus');
    expect(resolved.coder.source).toBe('task_override');
    expect(resolved.reviewer.presetKey).toBe('codex');
    expect(resolved.reviewer.source).toBe('project_default');

    expect(() =>
      resolveExecutionSlots(globalConfig, projectConfig, { reviewer: 'unknown-agent' }),
    ).toThrow(/unknown-agent.*cc, cc-opus, codex/i);

    const reviewerPrompt = buildReviewerCliPrompt({
      changeSlug: 'add-export',
      specWorktreePath: specWorktreeDir,
      codeWorktreePath: codeWorktreeDir,
      skillsDirPath: path.join(specovoHome, 'skills', 'cli'),
      round: 1,
    });
    expect(reviewerPrompt).toContain('live-verify/SKILL.md');
    expect(reviewerPrompt).not.toContain('spec-verify/SKILL.md');

    const allSlots = {
      claudeReviewer: resolveExecutionSlots(globalConfig, projectConfig, {
        reviewer: 'cc',
      }).reviewer,
      codexCoder: resolveExecutionSlots(globalConfig, projectConfig, {
        coder: 'codex',
      }).coder,
      agyReviewer: resolveExecutionSlots(globalConfig, projectConfig, {
        reviewer: 'agy',
      }).reviewer,
    };

    const claudeCmd = buildExternalCliInvocation({
      resolvedSlot: allSlots.claudeReviewer,
      prompt: 'Verify spec scenarios $(evil)',
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      changeSlug: 'add-export',
      specovoHome,
      projectId: 'proj-beta',
    });
    expect(claudeCmd.binary).toBe('claude');
    expect(claudeCmd.argv).not.toContain('-p');
    expect(claudeCmd.argv).toContain('--settings');
    expect(claudeCmd.argv).toContain('{"sandbox":{"enabled":true}}');
    expect(claudeCmd.argv).toContain('--permission-mode');
    expect(claudeCmd.argv).toContain('--add-dir');
    expect(claudeCmd.argv).toContain(codeWorktreeDir);
    expect(claudeCmd.argv).toContain(specWorktreeDir);
    expect(claudeCmd.argv).not.toContain('--continue');
    expect(claudeCmd.command).toContain("'Verify spec scenarios $(evil)'");

    const codexCmd = buildExternalCliInvocation({
      resolvedSlot: allSlots.codexCoder,
      prompt: 'Implement tasks.md',
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      changeSlug: 'add-export',
      specovoHome,
      projectId: 'proj-beta',
    });
    expect(codexCmd.argv.slice(0, 5)).toEqual([
      'codex',
      '--no-alt-screen',
      '--no-daemon',
      '--sandbox',
      'workspace-write',
    ]);
    expect(codexCmd.argv).not.toContain('exec');
    expect(codexCmd.argv).toContain(specWorktreeDir);

    const agyCmd = buildExternalCliInvocation({
      resolvedSlot: allSlots.agyReviewer,
      prompt: 'Review build',
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      changeSlug: 'add-export',
      specovoHome,
      projectId: 'proj-beta',
    });
    expect(agyCmd.argv).toContain('--no-server');
    expect(agyCmd.argv).toContain('--sandbox');
    expect(agyCmd.argv).toContain('--mode');
    expect(agyCmd.argv).toContain('-i');
    expect(agyCmd.argv).not.toContain('--resume');
    expect(agyCmd.argv).not.toContain('old-session-id');
  });

  it('refuses execution before Gate-1 Maintainer approval', async () => {
    const unapprovedTask: TaskAgentState = {
      slug: 'add-export',
      projectId: 'proj-beta',
      threadId: 'omt_1',
      requesterId: 'ou_member_1',
      stage: 'plan_review',
    };

    await expect(
      startSpecApplySubagent({
        specovoHome,
        globalConfig,
        projectConfig,
        taskState: unapprovedTask,
        codeWorktreePath: codeWorktreeDir,
        specWorktreePath: specWorktreeDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toMatchObject({ code: 'GATE1_LOCK_REQUIRED' });
  });

  it('runs fresh blank Reviewer CLI sessions even when Coder & Reviewer share preset `cc`, auto-reworks Must Fix defects, and emits heartbeats', async () => {
    const samePresetProject: ProjectAgentConfig = {
      ...projectConfig,
      defaults: { coder: 'cc', reviewer: 'cc' },
    };
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      projectId: 'proj-beta',
      threadId: 'omt_same_cc',
      requesterId: 'ou_member_1',
      stage: 'coding',
      approvalState: {
        gate1: { status: 'approved', approved: true, approvedBy: 'ou_maint_1' },
      },
    };

    const bashRequests: SandboxedBashRequest[] = [];
    const heartbeats: ProgressHeartbeatEvent[] = [];
    let reviewerCallCount = 0;

    const handle = await startSpecApplySubagent({
      specovoHome,
      globalConfig,
      projectConfig: samePresetProject,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      heartbeatIntervalMs: 15,
      onHeartbeat(ev) {
        heartbeats.push(ev);
      },
      bashExecutor: async (req) => {
        bashRequests.push(req);
        if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
          await fs.writeFile(
            path.join(specWorktreeDir, 'changes', 'add-export', 'tasks.md'),
            '- [x] 1.1 Implement CSV export\n',
            'utf8',
          );
          return { exitCode: 0, stdout: 'Implemented CSV export.\n', stderr: '' };
        }

        reviewerCallCount += 1;
        if (reviewerCallCount === 1) {
          return {
            exitCode: 0,
            stdout: [
              'Verification Round 1:',
              '```json',
              JSON.stringify({
                mustFix: [
                  {
                    section: 'code_and_test_quality',
                    summary: 'Missing error-path test for malformed CSV row',
                    file: 'tests/csv.test.ts',
                    line: 42,
                  },
                ],
                notes: [],
                notVerifiedBoundaries: [],
                implicitDecisions: [],
              }),
              '```',
            ].join('\n'),
            stderr: '',
          };
        }

        return {
          exitCode: 0,
          stdout: [
            'Verification Round 2:',
            '```json',
            JSON.stringify({
              mustFix: [],
              notes: [{ section: 'code_and_test_quality', summary: 'Clean test coverage.' }],
              notVerifiedBoundaries: [],
              implicitDecisions: [],
            }),
            '```',
          ].join('\n'),
          stderr: '',
        };
      },
    });

    const outcome = await handle.result;
    expect(outcome.status).toBe('ready_for_gate_2');
    expect(outcome.roundsUsed).toBe(2);
    expect(outcome.cliInvocations).toHaveLength(4);

    const sessionIds = outcome.cliInvocations.map((inv) => inv.sessionId);
    expect(new Set(sessionIds).size).toBe(4);

    for (const req of bashRequests) {
      expect(req.stage).toBe('post_gate_1');
      expect(req.command).toContain(specWorktreeDir);
      expect(req.command).toContain('changes/archive/');
    }

    expect(bashRequests[2]!.command).toContain('Missing error-path test for malformed CSV row');
    expect(heartbeats.map((h) => h.stage)).toEqual(
      expect.arrayContaining(['coding', 'verifying', 'outcome_review']),
    );
  });

  it('stops after bounded maxReworkRounds when Reviewer Must Fix defects persist', async () => {
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      projectId: 'proj-beta',
      threadId: 'omt_exhaust',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

    const handle = await startSpecApplySubagent({
      specovoHome,
      globalConfig,
      projectConfig,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      maxReworkRounds: 3,
      heartbeatIntervalMs: 0,
      bashExecutor: async (req) => {
        if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
          return { exitCode: 0, stdout: 'Attempted fix', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout: 'Must Fix: Race condition in stream flush remains unresolved.',
          stderr: '',
        };
      },
    });

    const outcome = await handle.result;
    expect(outcome.status).toBe('exhausted_rework');
    expect(outcome.roundsUsed).toBe(3);
    expect(outcome.cliInvocations).toHaveLength(6);
    expect(outcome.reviewerReport?.mustFix).toHaveLength(1);
    expect(handle.latestHeartbeat()?.stage).toBe('blocked');
  });

  it('enforces Bot-only Spec authority while allowing Bot-committed steerSubagent Spec updates to run an incremental Coder pass', async () => {
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      projectId: 'proj-beta',
      threadId: 'omt_lock',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

    const rogueHandle = await startSpecApplySubagent({
      specovoHome,
      globalConfig,
      projectConfig,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      heartbeatIntervalMs: 0,
      bashExecutor: async () => {
        await fs.appendFile(
          path.join(specWorktreeDir, 'CONSTITUTION.md'),
          '\n- Unauthorized constitution edit\n',
          'utf8',
        );
        return { exitCode: 0, stdout: 'done', stderr: '' };
      },
    });

    await expect(rogueHandle.result).rejects.toMatchObject({
      code: 'SPEC_LOCK_VIOLATION',
    });
    await runGit(specWorktreeDir, ['checkout', '--', 'CONSTITUTION.md']);

    const coderPromptsSeen: string[] = [];
    let unblockFirstCoder!: () => void;
    const firstCoderEntered = new Promise<void>((resolve) => {
      let called = false;
      unblockFirstCoder = () => {
        if (!called) {
          called = true;
          resolve();
        }
      };
    });
    let releaseFirstCoder!: () => void;
    const firstCoderGate = new Promise<void>((resolve) => {
      releaseFirstCoder = resolve;
    });

    const steeredHandle = await startSpecApplySubagent({
      specovoHome,
      globalConfig,
      projectConfig,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      heartbeatIntervalMs: 0,
      bashExecutor: async (req) => {
        if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
          coderPromptsSeen.push(req.command);
          if (coderPromptsSeen.length === 1) {
            unblockFirstCoder();
            await firstCoderGate;
          }
          return { exitCode: 0, stdout: 'Coder completed incremental slice', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout: '```json\n{"mustFix": [], "notes": []}\n```',
          stderr: '',
        };
      },
    });

    await firstCoderEntered;
    await fs.appendFile(
      path.join(specWorktreeDir, 'changes', 'add-export', 'proposal.md'),
      '\n- Added phone column via live Bot steer\n',
      'utf8',
    );
    await runGit(specWorktreeDir, ['add', 'changes/add-export/proposal.md']);
    await runGit(specWorktreeDir, ['commit', '-m', 'plan(add-export): add phone column from steer']);
    const newBotShaRes = await runGit(specWorktreeDir, ['rev-parse', 'HEAD']);
    const newBotSha = newBotShaRes.stdout.trim();

    const steeredOk = await steeredHandle.steerSubagent({
      guidance: 'Re-read changes/add-export/proposal.md and add the phone column incrementally.',
      steeredBy: 'ou_member_1',
      updatedSpecCommitSha: newBotSha,
    });
    expect(steeredOk).toBe(true);
    releaseFirstCoder();

    const steeredOutcome = await steeredHandle.result;
    expect(steeredOutcome.status).toBe('ready_for_gate_2');
    expect(coderPromptsSeen).toHaveLength(2);
    expect(coderPromptsSeen[1]).toContain('add the phone column incrementally');
  });

  it('drives interactive Herdr Coder + fresh Reviewer panes through generic Subagent native `bash` (`herdr` CLI) + `report_progress` + `ask_bot` (zero herdr_* or complete_execution tools)', async () => {
    const supRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-exec-sup-'));
    const supHome = path.join(supRoot, 'specovo-home');
    const supRepo = path.join(supRoot, 'target-repo');
    await fs.mkdir(supRepo, { recursive: true });
    await runGit(supRepo, ['init', '--initial-branch=develop']);
    await runGit(supRepo, ['config', 'user.email', 'test@specovo.local']);
    await runGit(supRepo, ['config', 'user.name', 'SpecOvO Test']);
    await fs.writeFile(path.join(supRepo, 'README.md'), '# Target\n', 'utf8');
    await runGit(supRepo, ['add', 'README.md']);
    await runGit(supRepo, ['commit', '-m', 'init']);

    const herdrBin = resolveHerdrBinary();
    const fauxSup = fauxProvider({
      provider: 'faux-sup',
      models: [{ id: 'faux-sup-v1' }],
    });
    const supModels = createModels();
    supModels.setProvider(fauxSup.provider);

    const supGlobal = {
      globalAdmins: ['ou_admin_1'],
      orchestrator: {
        provider: 'faux-sup',
        model: 'faux-sup-v1',
        maxReworkRounds: 3,
      },
      agents: {
        cc: { cli: 'claude' as const, model: 'claude-sonnet-4-6', args: [] },
      },
    };
    const store = new SpecovoStore({ homeDir: supHome });
    await store.initialize(supGlobal);

    const mockBinDir = path.join(store.paths.taskArtifactsDir('proj-sup', 'live-relay'), 'mock-bin');
    await fs.mkdir(mockBinDir, { recursive: true });
    const mockClaude = path.join(mockBinDir, 'claude');
    await fs.writeFile(
      mockClaude,
      `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
process.title = "claude";
const pane = process.env.HERDR_PANE_ID;
let seq = 1;
const report = (state, msg) => new Promise((resolve) => {
  const child = spawn(${JSON.stringify(herdrBin)}, ["pane", "report-agent", pane, "--source", "mock", "--agent", "claude", "--state", state, "--seq", String(seq++), ...(msg ? ["--message", msg] : [])], { detached: true, stdio: "ignore", env: process.env });
  child.on("exit", () => resolve());
});
process.stdin.resume();
setInterval(() => {}, 60000);
await report("idle");
console.log("CLAUDE_SUP_READY");
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  await report("working");
  await new Promise((r) => setTimeout(r, 80));
  if (line.includes("START_BUILD")) {
    console.log("CODER_QUESTION: Use local test port 5432 or 5433?");
    await report("blocked", "Waiting on local port choice");
    return;
  }
  if (line.includes("5432")) {
    fs.writeFileSync(path.join(process.cwd(), "port.txt"), "5432\\n", "utf8");
    console.log("CODER_FINISHED_WITH_5432");
    await report("idle");
    return;
  }
  console.log("REVIEWER_ALL_GREEN");
  await report("idle");
});
`,
      { mode: 0o755 },
    );

    const supProj = {
      id: 'proj-sup',
      name: 'Supervisor Project',
      repoPath: supRepo,
      baseBranch: 'develop',
      appId: 'cli_sup',
      appSecretEnvVar: 'SUP_SECRET',
      chatId: 'oc_sup',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      defaults: { coder: 'cc', reviewer: 'cc' },
    };
    store.writeProjectConfig(supProj);

    const wm = new DualWorktreeManager({ store });
    const specWt = await wm.provisionSpecWorktree({ project: supProj, slug: 'live-relay' });
    const task = {
      slug: 'live-relay',
      projectId: 'proj-sup',
      threadId: 'omt_sup_1',
      requesterId: 'ou_member_1',
      stage: 'coding' as const,
      specWorktreePath: specWt.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    const codeWt = await wm.provisionCodeWorktree({ project: supProj, task });
    store.writeTaskState({
      slug: 'live-relay',
      projectId: 'proj-sup',
      title: 'Live Relay',
      threadId: 'omt_sup_1',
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

    const startCoderViaNativeHerdrCmd = [
      `WS=$(herdr workspace create --cwd ${JSON.stringify(codeWt.worktreePath)} --label coder --no-focus --env PATH=${JSON.stringify(`${mockBinDir}:${path.dirname(herdrBin)}:${process.env.PATH ?? '/usr/bin:/bin'}`)})`,
      `PANE=$(node -e 'const d = JSON.parse(process.argv[1]); console.log((d.result || d).root_pane.pane_id);' "$WS")`,
      `sleep 0.4`,
      `herdr agent start coder --kind claude --pane "$PANE" --timeout 15000`,
      `herdr agent prompt coder "START_BUILD" --wait --timeout 15000 || true`,
      `herdr agent read coder --lines 40`,
    ].join(' && ');

    const relayAndReviewViaNativeHerdrCmd = [
      `CPANE=$(node -e 'const d = JSON.parse(process.argv[1]); console.log((d.result || d).agent.pane_id);' "$(herdr agent get coder)")`,
      `herdr pane send-text "$CPANE" "Use local port 5432"`,
      `herdr pane send-keys "$CPANE" enter`,
      `sleep 0.1`,
      `herdr agent wait coder --until idle --until done --timeout 15000`,
      `herdr agent read coder --lines 40`,
      `RWS=$(herdr workspace create --cwd ${JSON.stringify(codeWt.worktreePath)} --label reviewer-r1 --no-focus --env PATH=${JSON.stringify(`${mockBinDir}:${path.dirname(herdrBin)}:${process.env.PATH ?? '/usr/bin:/bin'}`)})`,
      `RPANE=$(node -e 'const d = JSON.parse(process.argv[1]); console.log((d.result || d).root_pane.pane_id);' "$RWS")`,
      `sleep 0.4`,
      `herdr agent start reviewer-r1 --kind claude --pane "$RPANE" --timeout 15000`,
      `herdr agent prompt reviewer-r1 "VERIFY_BUILD" --wait --timeout 15000`,
      `herdr agent read reviewer-r1 --lines 40`,
    ].join(' && ');

    let observedSubagentTools: string[] = [];

    const extractToolNames = (ctx: TranscriptContext): string[] => {
      const tools = new Set<string>();
      for (const msg of ctx.messages) {
        if (msg.role === 'system') {
          for (const t of msg.toolsAdded ?? []) tools.add(t.name);
          for (const r of msg.toolsRemoved ?? []) tools.delete(r.name);
        }
      }
      return [...tools].sort();
    };

    fauxSup.setResponses([
      // Step 1: Generic Subagent calls `report_progress` and runs native `herdr` CLI via `bash`!
      (ctx) => {
        observedSubagentTools = extractToolNames(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall('report_progress', {
              stage: 'coding',
              summary: 'Starting interactive Coder in Herdr via bash',
              round: 1,
            }),
            fauxToolCall('bash', { command: startCoderViaNativeHerdrCmd }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Step 2: Generic Subagent sees CODER_QUESTION in herdr output and parks via `ask_bot`!
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('CODER_QUESTION');
        return fauxAssistantMessage(
          [
            fauxToolCall('ask_bot', {
              question: 'Coder asks: Use local test port 5432 or 5433?',
              sessionName: 'coder',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Step 3: Woken by `deliverBotReply` -> relays answer to live Coder & runs fresh Reviewer via native `herdr` in `bash`!
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('用本地 5432 测试端口就行');
        return fauxAssistantMessage(
          [
            fauxToolCall('report_progress', {
              stage: 'verifying',
              summary: 'Running fresh-session Reviewer in new Herdr pane',
              round: 1,
            }),
            fauxToolCall('bash', { command: relayAndReviewViaNativeHerdrCmd }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Step 4: Reviewer passed -> returns final fenced ```json ... ``` summary (zero `complete_execution` tool!)
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('REVIEWER_ALL_GREEN');
        return fauxAssistantMessage(
          [
            'Coding and fresh-session Reviewer verification passed.',
            '```json',
            JSON.stringify({
              status: 'ready_for_gate_2',
              roundsUsed: 1,
              mustFix: [],
              notes: [],
              scenarioProofs: [
                {
                  scenario: 'Local test port 5432 configuration',
                  surface: 'cli',
                  observedResult: 'port.txt written with 5432',
                  verified: true,
                },
              ],
              blastRadius: {
                safetyFact: 'Primary target repo checkout remained untouched',
                proofLevel: 'executed_code',
                result: 'git status clean on develop',
              },
              implicitDecisions: [
                {
                  headline: 'Local test port set to 5432 per thread clarification',
                  rationale: 'Requester confirmed port 5432 via ask_bot -> reply_subagent.',
                  file: 'port.txt',
                },
              ],
            }),
            '```',
          ].join('\n'),
        );
      },
    ]);

    const reportedProgress: ProgressHeartbeatEvent[] = [];
    let observedAsk: PendingSubagentQuestion | undefined;

    const handle = await startSpecApplySubagent({
      specovoHome: supHome,
      globalConfig: supGlobal,
      projectConfig: supProj,
      taskState: { ...task, codeWorktreePath: codeWt.worktreePath },
      codeWorktreePath: codeWt.worktreePath,
      specWorktreePath: specWt.worktreePath,
      useHerdrSupervisor: true,
      useOuterBwrapForHerdr: true,
      herdrBinary: herdrBin,
      models: supModels,
      subagentModel: { provider: 'faux-sup', modelId: 'faux-sup-v1' },
      heartbeatIntervalMs: 0,
      env: {
        ...process.env,
        PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
      onProgressReport(ev) {
        reportedProgress.push(ev);
      },
      onAskBot(q) {
        observedAsk = q;
        setTimeout(() => {
          void handle.deliverBotReply({
            questionId: q.questionId,
            replyText: '用本地 5432 测试端口就行',
            answeredBy: 'ou_member_1',
          });
        }, 60);
      },
    });

    const outcome = await handle.result;
    // Generic Subagent has ONLY the 4 minimal tools: ask_bot, bash, read, report_progress!
    expect(observedSubagentTools).toEqual(['ask_bot', 'bash', 'read', 'report_progress']);
    expect(outcome.status).toBe('ready_for_gate_2');
    expect(observedAsk?.question).toContain('5432 or 5433');
    expect(reportedProgress.some((p) => p.stage === 'blocked')).toBe(true);
    expect(reportedProgress.some((p) => p.stage === 'verifying')).toBe(true);
    expect(await fs.readFile(path.join(codeWt.worktreePath, 'port.txt'), 'utf8')).toBe('5432\n');
    expect(outcome.reviewerReport?.implicitDecisions[0]?.headline).toContain('5432');
  }, 30_000);
});

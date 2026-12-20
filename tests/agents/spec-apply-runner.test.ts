import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AgentRuntimeError,
  buildExternalCliInvocation,
  resolveExecutionSlots,
  resolveHerdrBinary,
  routeGate2Rejection,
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

describe('Task 4.3: spec-apply Execution Subagent, Direct bash CLI Runner & Zero-Bypass Spec Lock', () => {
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

    await fs.writeFile(
      path.join(specWorktreeDir, 'OVERVIEW.md'),
      '# Overview\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specWorktreeDir, 'CONSTITUTION.md'),
      '# Constitution\n',
      'utf8',
    );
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

  it('resolves 3-tier Coder/Reviewer presets locally, rejects dangling presets, and constructs direct sandboxed bash invocations for codex, claude, and agy', () => {
    // Task overrides `coder` -> `cc-opus`, inherits `reviewer` -> `codex`
    const resolved = resolveExecutionSlots(globalConfig, projectConfig, {
      coder: 'cc-opus',
    });
    expect(resolved.coder.presetKey).toBe('cc-opus');
    expect(resolved.coder.source).toBe('task_override');
    expect(resolved.reviewer.presetKey).toBe('codex');
    expect(resolved.reviewer.source).toBe('project_default');

    // Dangling preset rejected naming allowed presets:
    expect(() =>
      resolveExecutionSlots(globalConfig, projectConfig, { reviewer: 'unknown-agent' }),
    ).toThrow(/unknown-agent.*cc, cc-opus, codex/i);

    // Direct CLI command construction across all 3 allowlisted engines (zero acpx, native --sandbox & allowed dirs):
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
    // `--continue` in `cc` preset MUST be stripped on Reviewer runs!
    expect(claudeCmd.argv).not.toContain('--continue');
    // Command substitution safely single-quoted:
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
    // `--resume old-session-id` in `agy` preset MUST be stripped on Reviewer runs!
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
          // Coder is allowed to check off tasks.md `- [ ]` -> `- [x]` during post_gate_1!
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
    expect(outcome.cliInvocations).toHaveLength(4); // Coder R1, Reviewer R1, Coder R2, Reviewer R2

    // Every single CLI session ID must be unique — Reviewer NEVER reuses Coder's session even when both are `cc`!
    const sessionIds = outcome.cliInvocations.map((inv) => inv.sessionId);
    expect(new Set(sessionIds).size).toBe(4);

    // Every command included external Spec worktree path and excluded changes/archive/
    for (const req of bashRequests) {
      expect(req.stage).toBe('post_gate_1');
      expect(req.command).toContain(specWorktreeDir);
      expect(req.command).toContain('changes/archive/');
    }

    // Round 2 Coder prompt received Round 1 Reviewer's Must Fix defect!
    expect(bashRequests[2]!.command).toContain('Missing error-path test for malformed CSV row');

    // Heartbeats emitted across coding -> verifying -> auto-rework -> outcome_review:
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

  it('enforces zero-bypass post-Gate-1 Spec/CONSTITUTION.md lock and routes Gate-2 requirement rejections back through Code worktree rollback + Gate 1 without auto-promoting CONSTITUTION.md', async () => {
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      projectId: 'proj-beta',
      threadId: 'omt_lock',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

    // 1. Coder attempts out-of-band edit to spec/CONSTITUTION.md during post_gate_1 -> immediately blocked!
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

    // 2. Gate-2 rejection requesting a new business rule in Chinese (zero English keyword regexes!):
    const triageFaux = fauxProvider({
      provider: 'faux-triage',
      models: [{ id: 'faux-triage-v1' }],
    });
    const triageModels = createModels();
    triageModels.setProvider(triageFaux.provider);
    const triageModel = { provider: 'faux-triage', modelId: 'faux-triage-v1' } as const;

    triageFaux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('classify_gate2_feedback', {
            kind: 'requirement_or_constitution_change',
            explicitlyMentionsGlobalRule: false,
            rationale: 'Maintainer asked to switch pagination from page numbers to cursors.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('classify_gate2_feedback', {
            kind: 'implementation_bug',
            explicitlyMentionsGlobalRule: false,
            rationale: 'Null pointer crash on empty CSV array violates approved Spec.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    ]);

    const rolledBackSlugs: string[] = [];
    const worktreePort = {
      async rollbackCodeWorktree(_projId: string, slug: string) {
        rolledBackSlugs.push(slug);
      },
    };

    const reqChangeDecision = await routeGate2Rejection({
      projectConfig,
      taskState: { ...approvedTask, stage: 'outcome_review' },
      maintainerId: 'ou_maint_1',
      rejectionRemark: '把导出接口的分页从页码改成游标 cursor 分页。',
      models: triageModels,
      triageModel,
      worktreePort,
    });

    expect(reqChangeDecision.kind).toBe('requirement_or_constitution_change');
    expect(reqChangeDecision.action).toBe('rollback_to_gate_1');
    expect(reqChangeDecision.rolledBackCodeWorktree).toBe(true);
    expect(reqChangeDecision.autoPromotedToConstitution).toBe(false);
    expect(reqChangeDecision.nextStage).toBe('intake');
    expect(rolledBackSlugs).toEqual(['add-export']);

    // 3. Gate-2 rejection reporting an implementation bug against unchanged Spec:
    const bugfixDecision = await routeGate2Rejection({
      projectConfig,
      taskState: { ...approvedTask, stage: 'outcome_review' },
      maintainerId: 'ou_maint_1',
      rejectionRemark: '当 CSV 行数组为空时触发空指针异常。',
      models: triageModels,
      triageModel,
      worktreePort,
    });

    expect(bugfixDecision.kind).toBe('implementation_bug');
    expect(bugfixDecision.action).toBe('incremental_code_bugfix');
    expect(bugfixDecision.rolledBackCodeWorktree).toBe(false);
    expect(bugfixDecision.autoPromotedToConstitution).toBe(false);
    expect(bugfixDecision.nextStage).toBe('coding');
    expect(rolledBackSlugs).toEqual(['add-export']); // unchanged
  });

  it('runs Execution Subagent as a non-coding pi-durable LLM supervisor over Herdr: blocks direct write/edit, parks on ask_bot until deliverBotReply wakes it, relays answer into live Coder, and finishes via complete_execution', async () => {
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
      approvalState: { gate1: { status: 'approved', approvedBy: 'ou_maint_1', decidedAt: '2026-12-20T06:00:00.000Z' } },
      createdAt: '2026-12-20T06:00:00.000Z',
      updatedAt: '2026-12-20T06:00:00.000Z',
    });

    fauxSup.setResponses([
      // Step 1: Execution Subagent starts interactive Coder in Herdr -> Coder pauses (`blocked`) with port question
      fauxAssistantMessage(
        [
          fauxToolCall('report_progress', {
            stage: 'coding',
            action: 'Starting interactive Coder in Herdr',
            reworkRound: 1,
          }),
          fauxToolCall('herdr_start_session', {
            slot: 'coder',
            agentName: 'coder',
            initialPrompt: 'START_BUILD',
            wait: true,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      // Step 2: Execution Subagent sees `"status": "blocked"` and calls `ask_bot` (which parks via pi-durable ToolPark!)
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
      // Step 3: Woken by `deliverBotReply` signal -> relays answer into live Coder via `herdr_send` and starts fresh Reviewer
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('用本地 5432 测试端口就行');
        return fauxAssistantMessage(
          [
            fauxToolCall('herdr_send', {
              sessionName: 'coder',
              text: 'Use local port 5432 (用本地 5432 测试端口就行)',
              wait: true,
            }),
            fauxToolCall('herdr_start_session', {
              slot: 'reviewer',
              initialPrompt: 'VERIFY_BUILD',
              wait: true,
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Step 4: Reviewer passed -> completes via structured `complete_execution`
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('REVIEWER_ALL_GREEN');
        return fauxAssistantMessage(
          [
            fauxToolCall('complete_execution', {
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
          ],
          { stopReason: 'toolUse' },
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
    expect(outcome.status).toBe('ready_for_gate_2');
    expect(observedAsk?.question).toContain('5432 or 5433');
    expect(reportedProgress.some((p) => p.stage === 'blocked')).toBe(true);
    expect(reportedProgress.some((p) => p.stage === 'outcome_review')).toBe(true);
    expect(await fs.readFile(path.join(codeWt.worktreePath, 'port.txt'), 'utf8')).toBe('5432\n');
    expect(outcome.reviewerReport?.implicitDecisions[0]?.headline).toContain('5432');
  }, 30_000);
});

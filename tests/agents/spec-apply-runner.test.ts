import crypto from 'node:crypto';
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
  TaskHerdrSessionController,
  buildReviewerCliPrompt,
  resolveHerdrBinary,
  sanitizeInteractiveHarnessArgs,
  startSpecApplySubagent,
  type Config,
  type MailboxDelivery,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type SandboxedBashRequest,
  type TaskAgentState,
} from '../../src/agents/index.js';
import { SingleWorktreeManager, runGit } from '../../src/execution/index.js';
import {
  SpecovoStore,
  resolveEffectiveConfigFromLayers,
} from '../../src/storage/index.js';

describe('Task 4.1: Single-Worktree Spec-Apply Runner, Unshackled Herdr Supervision & Semantic Rework', () => {
  let tempRoot: string;
  let specovoHome: string;
  let worktreeDir: string;
  let artifactsDir: string;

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
        args: ['--continue', '--verbose'],
      },
      reviewer: {
        harness: 'codex',
        model: 'gpt-5-codex',
        permission: 'auto',
      },
    },
  };

  let projectConfig: ProjectAgentConfig;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-apply-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    worktreeDir = path.join(specovoHome, 'projects', 'proj-beta', 'worktrees', 'add-export');
    artifactsDir = path.join(specovoHome, 'projects', 'proj-beta', 'artifacts', 'add-export');

    const specRoot = path.join(worktreeDir, 'spec');
    await fs.mkdir(path.join(specRoot, 'specs', 'export'), { recursive: true });
    await fs.mkdir(path.join(specRoot, 'changes', 'archive', '2026-12-01-old'), {
      recursive: true,
    });
    await fs.mkdir(path.join(specRoot, 'changes', 'add-export', 'specs', 'export'), {
      recursive: true,
    });
    await fs.mkdir(artifactsDir, { recursive: true });

    await fs.writeFile(path.join(specRoot, 'OVERVIEW.md'), '# Overview\n', 'utf8');
    await fs.writeFile(path.join(specRoot, 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
    await fs.writeFile(path.join(specRoot, 'specs', 'export', 'csv.md'), '# CSV Spec\n', 'utf8');
    await runGit(worktreeDir, ['init', '--initial-branch=develop']);
    await runGit(worktreeDir, ['config', 'user.email', 'test@specovo.local']);
    await runGit(worktreeDir, ['config', 'user.name', 'SpecOvO Test']);
    await runGit(worktreeDir, ['add', 'spec']);
    await runGit(worktreeDir, ['commit', '-m', 'Baseline spec on develop']);
    await runGit(worktreeDir, ['checkout', '-b', 'specovo/add-export']);

    await fs.writeFile(
      path.join(specRoot, 'changes', 'add-export', 'proposal.md'),
      '# Proposal: Add Export\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specRoot, 'changes', 'add-export', 'specs', 'export', 'csv.md'),
      '## ADDED Requirements\n### CSV Export\nSHALL export rows.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specRoot, 'changes', 'add-export', 'tasks.md'),
      '- [ ] 1.1 Implement CSV export\n',
      'utf8',
    );
    await runGit(worktreeDir, ['add', 'spec/changes/add-export']);
    await runGit(worktreeDir, ['commit', '-m', 'plan(add-export): draft change package']);

    projectConfig = {
      name: 'proj-beta',
      repoPath: path.join(tempRoot, 'external-target-repo'),
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    };
  });

  it('resolves 4-layer development.{coder,reviewer} inheritance (including pi harness & herdrIdleTimeoutMinutes), strips Reviewer continuation flags, and points Reviewer to single-worktree <worktree>/spec/ and development/spec-verify/SKILL.md', () => {
    const resolved = resolveEffectiveConfigFromLayers({
      globalConfig,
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
      permission: 'auto',
      args: [],
    });
    expect(resolved.development.herdrIdleTimeoutMinutes).toBe(20);

    const reviewerPrompt = buildReviewerCliPrompt({
      changeSlug: 'add-export',
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      skillsDirPath: path.join(specovoHome, 'skills', 'development'),
      round: 1,
    });
    expect(reviewerPrompt).toContain(`Single workflow Git worktree: \`${worktreeDir}\``);
    expect(reviewerPrompt).toContain(`${worktreeDir}/spec/changes/add-export`);
    expect(reviewerPrompt).toContain('skills/development/spec-verify/SKILL.md');
    expect(reviewerPrompt).not.toContain('live-verify/SKILL.md');

    expect(
      sanitizeInteractiveHarnessArgs(
        ['--continue', '-p', '--resume', 'old-session', '--verbose'],
        'reviewer',
      ),
    ).toEqual(['--verbose']);
    expect(
      sanitizeInteractiveHarnessArgs(['--continue', '-p', '--verbose'], 'coder'),
    ).toEqual(['--continue', '--verbose']);
  });

  it('refuses execution before Gate-1 Maintainer approval unless requireGate1Approval is false', async () => {
    const unapprovedTask: TaskAgentState = {
      slug: 'add-export',
      project: 'proj-beta',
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
        worktreePath: worktreeDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toMatchObject({ code: 'GATE1_LOCK_REQUIRED' });
  });

  it(
    'runs fresh blank Reviewer sessions even when Reviewer inherits Coder harness, reworks progressing Must Fix defects, and emits heartbeats',
    async () => {
    const sameHarnessGlobal: Config = {
      workflow: globalConfig.workflow,
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          permission: 'auto',
          args: ['--continue'],
        },
      },
    };
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      project: 'proj-beta',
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
      globalConfig: sameHarnessGlobal,
      projectConfig,
      taskState: approvedTask,
      worktreePath: worktreeDir,
      heartbeatIntervalMs: 15,
      onHeartbeat(ev) {
        heartbeats.push(ev);
      },
      bashExecutor: async (req) => {
        bashRequests.push(req);
        if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
          await fs.writeFile(
            path.join(worktreeDir, 'spec', 'changes', 'add-export', 'tasks.md'),
            '- [x] 1.1 Implement CSV export\n',
            'utf8',
          );
          return { exitCode: 0, stdout: 'Implemented CSV export.\n', stderr: '' };
        }

        // Reviewer inherited `claude` from Coder, but `--continue` MUST be stripped!
        expect(req.command).not.toContain('--continue');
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
      expect(req.worktreePath).toBe(worktreeDir);
      expect(req.command).toContain(worktreeDir);
      if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
        expect(req.command).toContain('skills/development/spec-apply/SKILL.md');
        expect(req.command).toContain('never archive changes');
      } else {
        expect(req.command).toContain('changes/archive/');
        expect(req.command).toContain('skills/development/spec-verify/SKILL.md');
      }
      expect(req.env?.SPECOVO_SKILLS_DIR).toBe(path.join(specovoHome, 'skills', 'development'));
      expect(req.env?.SPECOVO_PROOF_ARTIFACTS_DIR).toBe(artifactsDir);
    }

    expect(bashRequests[2]!.command).toContain('Missing error-path test for malformed CSV row');
    expect(heartbeats.map((h) => h.stage)).toEqual(
      expect.arrayContaining(['coding', 'verifying', 'outcome_review']),
    );
  }, 20_000);

  it('escalates to exhausted_rework when identical Must Fix defects repeat across rounds without progress', async () => {
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      project: 'proj-beta',
      threadId: 'omt_stagnant',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

    const handle = await startSpecApplySubagent({
      specovoHome,
      globalConfig,
      projectConfig,
      taskState: approvedTask,
      worktreePath: worktreeDir,
      heartbeatIntervalMs: 0,
      bashExecutor: async (req) => {
        if (req.env?.SPECOVO_CLI_SLOT === 'coder') {
          return { exitCode: 0, stdout: 'Attempted fix', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout:
            '```json\n{"mustFix":[{"section":"code_and_test_quality","summary":"Race condition in stream flush remains unresolved.","file":"src/stream.ts"}]}\n```',
          stderr: '',
        };
      },
    });

    const outcome = await handle.result;
    expect(outcome.status).toBe('exhausted_rework');
    expect(outcome.roundsUsed).toBe(2);
    expect(outcome.cliInvocations).toHaveLength(4);
    expect(outcome.reviewerReport?.mustFix).toHaveLength(1);
    expect(handle.latestHeartbeat()?.stage).toBe('blocked');
  });

  it('supports live steerSubagent incremental Coder passes in the existing single worktree', async () => {
    const approvedTask: TaskAgentState = {
      slug: 'add-export',
      project: 'proj-beta',
      threadId: 'omt_steer',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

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
      worktreePath: worktreeDir,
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
      path.join(worktreeDir, 'spec', 'changes', 'add-export', 'proposal.md'),
      '\n- Added phone column via live Bot steer\n',
      'utf8',
    );
    await runGit(worktreeDir, ['add', 'spec/changes/add-export/proposal.md']);
    await runGit(worktreeDir, ['commit', '-m', 'plan(add-export): add phone column from steer']);

    const steeredOk = await steeredHandle.steerSubagent({
      guidance: 'Re-read spec/changes/add-export/proposal.md and add the phone column incrementally.',
      steeredBy: 'ou_member_1',
    });
    expect(steeredOk).toBe(true);
    releaseFirstCoder();

    const steeredOutcome = await steeredHandle.result;
    expect(steeredOutcome.status).toBe('ready_for_gate_2');
    expect(coderPromptsSeen).toHaveLength(2);
    expect(coderPromptsSeen[1]).toContain('add the phone column incrementally');
  });

  it('drives interactive Herdr Coder + fresh Reviewer panes through unshackled generic Subagent in a flattened single worktree', async () => {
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

    const supGlobal: Config = {
      workflow: {
        orchestrator: {
          provider: 'faux-sup',
          model: 'faux-sup-v1',
        },
      },
      development: {
        coder: { harness: 'claude', model: 'claude-sonnet-4-6', permission: 'auto' },
      },
    };
    const store = new SpecovoStore({ homeDir: supHome });
    await store.initialize(supGlobal, {
      appId: 'cli_sup',
      appSecretEnvVar: 'SUP_SECRET',
      globalAdmins: ['ou_admin_1'],
    });

    const mockBinDir = path.join(store.paths.workflowArtifactsDir('proj-sup', 'live-relay'), 'mock-bin');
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

    const supProj = store.writeProjectConfig({
      name: 'proj-sup',
      repoPath: supRepo,
      chatId: 'oc_sup',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    const wm = new SingleWorktreeManager({ store });
    const wt = await wm.provisionWorktree({ project: supProj, slug: 'live-relay' });
    const task: TaskAgentState = {
      slug: 'live-relay',
      project: 'proj-sup',
      threadId: 'omt_sup_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      gate1ApprovedBy: 'ou_maint_1',
    };
    store.writeWorkflowState({
      slug: 'live-relay',
      project: 'proj-sup',
      title: 'Live Relay',
      threadId: 'omt_sup_1',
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

    const startCoderViaNativeHerdrCmd = [
      `WS=$(herdr workspace create --cwd ${JSON.stringify(wt.worktreePath)} --label coder --no-focus --env PATH=${JSON.stringify(`${mockBinDir}:${path.dirname(herdrBin)}:${process.env.PATH ?? '/usr/bin:/bin'}`)})`,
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
      `RWS=$(herdr workspace create --cwd ${JSON.stringify(wt.worktreePath)} --label reviewer-r1 --no-focus --env PATH=${JSON.stringify(`${mockBinDir}:${path.dirname(herdrBin)}:${process.env.PATH ?? '/usr/bin:/bin'}`)})`,
      `RPANE=$(node -e 'const d = JSON.parse(process.argv[1]); console.log((d.result || d).root_pane.pane_id);' "$RWS")`,
      `sleep 0.4`,
      `herdr agent start reviewer-r1 --kind claude --pane "$RPANE" --timeout 15000`,
      `herdr agent prompt reviewer-r1 "VERIFY_BUILD" --wait --timeout 15000`,
      `herdr agent read reviewer-r1 --lines 40`,
    ].join(' && ');

    let observedSubagentTools: string[] = [];
    let observedSubagentPrompt = '';
    let releaseWaitAfterQuestion!: () => void;
    const waitAfterQuestionGate = new Promise<void>((resolve) => {
      releaseWaitAfterQuestion = resolve;
    });

    const extractPromptAndTools = (ctx: TranscriptContext) => {
      const tools = new Set<string>();
      const parts: string[] = [];
      for (const msg of ctx.messages) {
        if (msg.role === 'system') {
          if (typeof msg.content === 'string') parts.push(msg.content);
          if (msg.sections) {
            for (const val of Object.values(msg.sections)) {
              if (typeof val === 'string') parts.push(val);
            }
          }
          for (const t of msg.toolsAdded ?? []) tools.add(t.name);
          for (const r of msg.toolsRemoved ?? []) tools.delete(r.name);
        }
      }
      return { tools: [...tools].sort(), prompt: parts.join('\n\n') };
    };

    fauxSup.setResponses([
      (ctx) => {
        const info = extractPromptAndTools(ctx);
        observedSubagentTools = info.tools;
        observedSubagentPrompt = info.prompt;
        return fauxAssistantMessage(
          [
            fauxToolCall('read', {
              path: path.join(
                store.paths.subagentSkillsDir,
                'coding-harnesses',
                'references',
                'claude.md',
              ),
            }),
            fauxToolCall('bash', { command: startCoderViaNativeHerdrCmd }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        const allMessagesJson = JSON.stringify(ctx.messages);
        expect(allMessagesJson).toContain('--permission-mode');
        expect(allMessagesJson).toContain('CODER_QUESTION');
        expect(allMessagesJson).toContain('Parent ID: root01');
        return fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: 'root01',
              message: 'Coder asks: Use local test port 5432 or 5433?',
            }),
            fauxToolCall('bash', { command: 'sleep 0.25' }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('用本地 5432 测试端口就行');
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: relayAndReviewViaNativeHerdrCmd })],
          { stopReason: 'toolUse' },
        );
      },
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
                  rationale: 'Requester confirmed port 5432 via bidirectional send_message.',
                  file: 'port.txt',
                },
              ],
            }),
            '```',
          ].join('\n'),
        );
      },
    ]);

    let observedDelivery: MailboxDelivery | undefined;

    const testSessionName = `specovo-test-sup-${crypto.randomBytes(4).toString('hex')}`;
    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    const herdrController = new TaskHerdrSessionController({
      specovoHome: supHome,
      project: supProj,
      task,
      sessionName: testSessionName,
      worktreePath: wt.worktreePath,
      herdrBinary: herdrBin,
      env: testEnv,
    });

    try {
      const handle = await startSpecApplySubagent({
        specovoHome: supHome,
        globalConfig: supGlobal,
        projectConfig: supProj,
        taskState: task,
        worktreePath: wt.worktreePath,
        herdrController,
        useHerdrSupervisor: true,
        useOuterBwrapForHerdr: true,
        parentId: 'root01',
        subagentId: 'sub001',
        herdrBinary: herdrBin,
        models: supModels,
        subagentModel: { provider: 'faux-sup', modelId: 'faux-sup-v1' },
        heartbeatIntervalMs: 0,
        env: testEnv,
        onSendMessage(delivery) {
          observedDelivery = delivery;
          setTimeout(() => {
            void handle.deliverBotReply({
              questionId: delivery.id,
              replyText: '用本地 5432 测试端口就行',
              answeredBy: 'ou_member_1',
            });
            releaseWaitAfterQuestion();
          }, 40);
        },
      });

      await waitAfterQuestionGate;
      const outcome = await handle.result;
      // Generic Subagent exposes strictly 5 clean tools (no ask_bot or report_progress)!
      expect(observedSubagentTools).toEqual([
        'bash',
        'edit',
        'read',
        'send_message',
        'write',
      ]);
      expect(observedSubagentPrompt).toContain('<name>coding-harnesses</name>');
      expect(observedSubagentPrompt).toContain('<name>herdr</name>');
      expect(observedSubagentPrompt).not.toContain('<name>spec-grill</name>');
      expect(observedSubagentPrompt).not.toContain('<name>spec-apply</name>');
      expect(observedSubagentPrompt).not.toContain('<name>spec-verify</name>');
      expect(outcome.status).toBe('ready_for_gate_2');
      expect(observedDelivery?.content).toContain('5432 or 5433');
      expect(observedDelivery?.from).toBe('sub001');
      expect(observedDelivery?.to).toBe('root01');
      expect(await fs.readFile(path.join(wt.worktreePath, 'port.txt'), 'utf8')).toBe('5432\n');
      expect(outcome.reviewerReport?.implicitDecisions[0]?.headline).toContain('5432');
    } finally {
      await herdrController.dispose().catch(() => undefined);
      await TaskHerdrSessionController.stopGlobalSession(testSessionName, {
        herdrBinary: herdrBin,
        deleteSession: true,
      }).catch(() => undefined);
    }
  }, 30_000);
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AgentRuntimeError,
  SandboxedDurableExecutionEnv,
  ThreadOrchestratorManager,
  startSpecApplySubagent,
  type AsyncSubagentCompletionEvent,
  type GlobalAgentConfig,
  type LegacySpecBootstrapSkillHook,
  type ProjectAgentConfig,
  type SandboxedBashExecutor,
  type SandboxedBashRequest,
  type TaskAgentState,
  type WorktreeLifecyclePort,
} from '../../src/agents/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

describe('Task 12.3: Persistent Per-Thread Orchestrator with 3 Minimal Inter-Agent Tools & <available_skills>', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoDir: string;
  let specWorktreeDir: string;
  let codeWorktreeDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-orch-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoDir = path.join(tempRoot, 'target-repo');
    specWorktreeDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'worktrees',
      'fix-export',
      'spec',
    );
    codeWorktreeDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'worktrees',
      'fix-export',
      'code',
    );

    await fs.mkdir(targetRepoDir, { recursive: true });
    await fs.mkdir(path.join(specWorktreeDir, 'specs'), { recursive: true });
    await fs.mkdir(path.join(specWorktreeDir, 'changes', 'fix-export'), {
      recursive: true,
    });
    await fs.mkdir(codeWorktreeDir, { recursive: true });

    await fs.writeFile(
      path.join(specWorktreeDir, 'OVERVIEW.md'),
      '# Project Overview\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specWorktreeDir, 'CONSTITUTION.md'),
      '# Project Constitution\n',
      'utf8',
    );
  });

  function extractPromptAndTools(ctx: TranscriptContext): {
    promptText: string;
    toolNames: string[];
  } {
    const parts: string[] = [];
    const tools = new Set<string>();
    for (const msg of ctx.messages) {
      if (msg.role === 'system') {
        if (typeof msg.content === 'string') parts.push(msg.content);
        else parts.push(msg.content.map((c) => c.text).join('\n'));
        if (msg.sections) {
          for (const val of Object.values(msg.sections)) {
            if (typeof val === 'string') parts.push(val);
          }
        }
        for (const t of msg.toolsAdded ?? []) tools.add(t.name);
        for (const r of msg.toolsRemoved ?? []) tools.delete(r.name);
      }
    }
    return { promptText: parts.join('\n\n'), toolNames: [...tools].sort() };
  }

  function createTestSetup(overrides?: {
    repoEmpty?: boolean;
    legacyHook?: LegacySpecBootstrapSkillHook;
  }) {
    const faux = fauxProvider({
      provider: 'faux-test',
      models: [{ id: 'faux-orchestrator-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const globalConfig: GlobalAgentConfig = {
      globalAdmins: ['ou_admin_1'],
      orchestrator: {
        provider: 'faux-test',
        model: 'faux-orchestrator-v1',
        maxReworkRounds: 3,
      },
      agents: {
        cc: { cli: 'claude', model: 'claude-sonnet-4-6', args: [] },
        codex: { cli: 'codex', args: [] },
      },
    };

    const projectConfig: ProjectAgentConfig = {
      id: 'proj-alpha',
      repoPath: targetRepoDir,
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1', 'ou_member_2'],
      defaults: { coder: 'cc', reviewer: 'codex' },
    };

    const provisions: string[] = [];

    const worktreePort: WorktreeLifecyclePort = {
      async provisionInitialWorkspace(projectId) {
        provisions.push(projectId);
        return {
          specRepoPath: path.join(specovoHome, 'projects', projectId, 'spec'),
          specWorktreePath: specWorktreeDir,
          controlBaseToken: 'bascn_init_1',
          cloudDocsRootToken: 'fldcn_init_1',
        };
      },
      async isTargetRepoEmpty() {
        return overrides?.repoEmpty ?? true;
      },
    };

    const bashCalls: SandboxedBashRequest[] = [];
    const bashExecutor: SandboxedBashExecutor = async (req) => {
      bashCalls.push(req);
      if (req.command.includes('lark-cli im')) {
        return {
          exitCode: 0,
          stdout: 'Bob: CSV export drops leading zeros on postal codes when UTF-8 BOM is enabled.\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    return {
      faux,
      models,
      globalConfig,
      projectConfig,
      worktreePort,
      bashExecutor,
      provisions,
      bashCalls,
    };
  }

  it('installs <available_skills> + strictly 3 custom inter-agent tools, delegates read-only sync spawn_subagent, hibernates to disk, and resumes full durable state on wake', async () => {
    const setup = createTestSetup();
    let observedOrchTools: string[] = [];
    let observedOrchSystemPrompt = '';

    setup.faux.setResponses([
      // Orchestrator Turn 1: spawns sync read-only Subagent to inspect Feishu group history via lark-cli
      (ctx) => {
        const extracted = extractPromptAndTools(ctx);
        observedOrchTools = extracted.toolNames;
        observedOrchSystemPrompt = extracted.promptText;
        return fauxAssistantMessage(
          [
            fauxToolCall('spawn_subagent', {
              task: 'Use lark-cli im to fetch the earlier CSV export postal-code discussion and summarize it.',
              mode: 'sync',
              readOnly: true,
              label: 'lark-im-lookup',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Generic Subagent Turn 1: invokes bash with lark-cli im
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'lark-cli im +messages-list --chat-id oc_test' })],
        { stopReason: 'toolUse' },
      ),
      // Generic Subagent Turn 2: returns concise factual summary
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('postal codes');
        return fauxAssistantMessage(
          'Earlier group discussion noted that CSV export drops leading zeros on postal codes when UTF-8 BOM is enabled.',
        );
      },
      // Orchestrator Turn 1 final reply after receiving sync Subagent answer
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('postal codes');
        return fauxAssistantMessage(
          'Found the earlier CSV export postal-code leading-zero discussion via read-only Subagent.\n\n❓ **Preserve Leading Zeros Formatting**: Should postal codes be quoted as strings in CSV output or prefixed with a tab formula?\n\n➡️ **Recommended**: Quote string-typed columns strictly in RFC 4180 double quotes so spreadsheets and parsers preserve raw values safely.',
        );
      },
      // Orchestrator Turn 2 after hibernation and reopen in fresh manager
      (ctx) => {
        const fullHistory = JSON.stringify(ctx.messages);
        expect(fullHistory).toContain('fix the export issue discussed in the group earlier');
        expect(fullHistory).toContain('Preserve Leading Zeros Formatting');
        return fauxAssistantMessage(
          'Confirmed RFC 4180 double-quoted string columns for CSV export.\n\n- Scope is now converged with zero open frontier questions; ready to compile the Gate-1 change plan.',
        );
      },
    ]);

    const manager1 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
    });

    const turn1 = await manager1.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_export_thread_1',
      senderId: 'ou_member_1',
      senderName: 'Bob',
      messageText: 'fix the export issue discussed in the group earlier',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
    });

    expect(turn1.status).toBe('answered');
    expect(turn1.wokeFromHibernation).toBe(false);
    expect(turn1.conclusionFirst.valid).toBe(true);
    expect(turn1.interviewQuestionCount).toBe(1);

    // Strictly 4 built-in tools (read, write, edit, bash) + 3 custom tools (spawn_subagent, reply_subagent, steer_subagent):
    expect(observedOrchTools).toEqual([
      'bash',
      'edit',
      'read',
      'reply_subagent',
      'spawn_subagent',
      'steer_subagent',
      'write',
    ]);
    expect(observedOrchSystemPrompt).toContain('<available_skills>');
    expect(observedOrchSystemPrompt).toContain('<name>spec-grill</name>');
    expect(observedOrchSystemPrompt).toContain('<name>spec-sync</name>');
    expect(observedOrchSystemPrompt).not.toContain('search_chat_log');
    expect(observedOrchSystemPrompt).not.toContain('delegate_explore_subagent');
    expect(observedOrchSystemPrompt).not.toContain('submit_gate1_review');

    // Sync Subagent ran bash under kernel read_only + subagent_internal callerRole!
    expect(setup.bashCalls).toHaveLength(1);
    expect(setup.bashCalls[0]?.stage).toBe('read_only');
    expect(setup.bashCalls[0]?.callerRole).toBe('subagent_internal');

    // Hibernate thread to disk and verify memory release.
    expect(manager1.isThreadActiveInMemory('proj-alpha', 'omt_export_thread_1')).toBe(true);
    const hibernated = await manager1.hibernateThread('proj-alpha', 'omt_export_thread_1');
    expect(hibernated).toBe(true);
    expect(manager1.isThreadActiveInMemory('proj-alpha', 'omt_export_thread_1')).toBe(false);
    expect(manager1.isThreadHibernated('proj-alpha', 'omt_export_thread_1')).toBe(true);

    expect(turn1.durableDir).toBeDefined();
    const mainJsonlStat = await fs.stat(path.join(turn1.durableDir!, 'main.jsonl'));
    expect(mainJsonlStat.isFile()).toBe(true);

    await manager1.closeAll();

    // Reopen fresh manager instance and reply in thread.
    const manager2 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
    });

    const turn2 = await manager2.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_export_thread_1',
      senderId: 'ou_member_1',
      senderName: 'Bob',
      messageText: 'Use RFC 4180 double quotes as recommended.',
    });

    expect(turn2.status).toBe('answered');
    expect(turn2.wokeFromHibernation).toBe(true);
    expect(turn2.workflowState?.turnCount).toBe(2);
    expect(turn2.workflowState?.changeSlug).toBe('fix-export');
    expect(turn2.conclusionFirst.valid).toBe(true);

    await manager2.closeAll();
  });

  it('spawns non-blocking async Subagent via spawn_subagent in post_gate_1, returns immediately, and invokes onAsyncSubagentCompleted when settled', async () => {
    const setup = createTestSetup();
    const completionEvents: AsyncSubagentCompletionEvent[] = [];
    let releaseBackgroundSubagent!: () => void;
    const backgroundGate = new Promise<void>((resolve) => {
      releaseBackgroundSubagent = resolve;
    });
    let completionResolved!: () => void;
    const completionDone = new Promise<void>((resolve) => {
      completionResolved = resolve;
    });

    const gatedBash: SandboxedBashExecutor = async (req) => {
      if (req.command.includes('herdr agent start')) {
        await backgroundGate;
        return { exitCode: 0, stdout: 'CODER_DONE\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    let observedPostGatePrompt = '';
    let orchStep = 0;
    let subagentStep = 0;
    const asyncRouter = (ctx: TranscriptContext) => {
      const { promptText } = extractPromptAndTools(ctx);
      const isSubagent = promptText.includes('You are a blank-context SpecOvO generic');
      if (!isSubagent) {
        orchStep += 1;
        if (orchStep === 1) {
          observedPostGatePrompt = promptText;
          return fauxAssistantMessage(
            [
              fauxToolCall('spawn_subagent', {
                task: 'Launch Coder in Herdr via bash and report completion.',
                mode: 'async',
                readOnly: false,
                label: 'spec-apply',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        const toolResultText = JSON.stringify(ctx.messages.at(-1));
        expect(toolResultText).toContain('started');
        expect(toolResultText).toContain('spec-apply');
        return fauxAssistantMessage(
          'Started background coding Subagent in isolated Code worktree; thread stays responsive.',
        );
      }

      subagentStep += 1;
      if (subagentStep === 1) {
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'herdr agent start coder --kind claude' })],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Coding completed cleanly with all tasks checked off.');
    };

    setup.faux.setResponses([asyncRouter, asyncRouter, asyncRouter, asyncRouter]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: gatedBash,
      worktreePort: setup.worktreePort,
      onAsyncSubagentCompleted(ev) {
        completionEvents.push(ev);
        completionResolved();
      },
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_async_1',
      senderId: 'ou_maint_1',
      messageText: 'Gate 1 approved; begin spec-apply.',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
      codeWorktreePath: codeWorktreeDir,
      sandboxStage: 'post_gate_1',
    });

    expect(turn.status).toBe('answered');
    expect(turn.spawnedAsyncSubagentId).toBeTruthy();
    expect(observedPostGatePrompt).toContain('Resolved Coder CLI launch');
    expect(observedPostGatePrompt).toContain('Resolved Reviewer CLI launch');
    // Background Subagent is STILL running after Orchestrator returned!
    expect(manager.getActiveBackgroundSubagent('proj-alpha', 'omt_async_1')).toBeTruthy();
    expect(completionEvents).toHaveLength(0);

    // Release background Subagent and await completion callback!
    releaseBackgroundSubagent();
    await completionDone;

    expect(completionEvents).toHaveLength(1);
    expect(completionEvents[0]?.status).toBe('completed');
    expect(completionEvents[0]?.label).toBe('spec-apply');
    expect(completionEvents[0]?.subagentId).toBe(turn.spawnedAsyncSubagentId);
    expect(completionEvents[0]?.answerText).toContain('Coding completed cleanly');

    await manager.closeAll();
  });

  it('blocks regular Members before initialization and dispatches Maintainers to empty-repo grill vs Legacy Spec Bootstrap Skill hook', async () => {
    const legacyProbes: string[] = [];
    const legacyHook: LegacySpecBootstrapSkillHook = {
      async probeRepository(repoPath) {
        legacyProbes.push(repoPath);
        return {
          modules: ['src/billing', 'src/export'],
          detectedStack: ['Node.js', 'TypeScript'],
          entrypoints: ['src/index.ts'],
        };
      },
      async handleInterviewTurn(turnInput) {
        return {
          replyText: `Probed ${turnInput.probeSummary.modules.length} legacy modules in repository.\n\n❓ **Primary Billing Domain Boundary**: Should \`src/billing\` remain in-scope for automated Spec governance?\n\n➡️ **Recommended**: Include both \`src/billing\` and \`src/export\` in the baseline Capability Map.`,
          converged: false,
          updatedGrillMarkdown:
            '# Spec Grill State\n\n## Seed Intent\nBootstrap legacy repo.\n\n## Settled Decisions\n\n## Open Frontier\n- Billing domain boundary\n',
        };
      },
    };

    const setup = createTestSetup({ repoEmpty: false, legacyHook });
    const uninitializedProject: ProjectAgentConfig = {
      ...setup.projectConfig,
      initialized: false,
    };

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
      legacyBootstrapSkill: legacyHook,
    });

    const memberBlocked = await manager.handleThreadMessage({
      projectConfig: uninitializedProject,
      threadId: 'omt_member_try',
      senderId: 'ou_member_1',
      messageText: '@Bot add dark mode',
    });

    expect(memberBlocked.status).toBe('blocked_uninitialized');
    expect(memberBlocked.replyText).toContain('Project Maintainer');
    expect(setup.provisions).toHaveLength(0);
    expect(manager.isThreadActiveInMemory('proj-alpha', 'omt_member_try')).toBe(false);

    const maintLegacy = await manager.handleThreadMessage({
      projectConfig: uninitializedProject,
      threadId: 'omt_maint_init_legacy',
      senderId: 'ou_maint_1',
      messageText: '@Bot initialize this repository',
    });

    expect(maintLegacy.status).toBe('answered');
    expect(maintLegacy.onboardingMode).toBe('legacy_bootstrap');
    expect(setup.provisions).toEqual(['proj-alpha']);
    expect(legacyProbes).toEqual([targetRepoDir]);
    expect(maintLegacy.interviewQuestionCount).toBe(1);
    const persistedGrill = await fs.readFile(path.join(specWorktreeDir, 'grill.md'), 'utf8');
    expect(persistedGrill).toContain('Bootstrap legacy repo');

    await manager.closeAll();

    const emptySetup = createTestSetup({ repoEmpty: true });
    emptySetup.faux.setResponses([
      fauxAssistantMessage(
        'Initialized empty repository workspace for foundational Spec setup.\n\n❓ **Core Mission & Tech Stack**: What primary runtime and dependency allowlist should CONSTITUTION.md enforce?\n\n➡️ **Recommended**: Target Node.js 26 LTS with strict TypeScript and pnpm.',
      ),
    ]);
    const emptyManager = new ThreadOrchestratorManager({
      specovoHome,
      models: emptySetup.models,
      globalConfig: emptySetup.globalConfig,
      bashExecutor: emptySetup.bashExecutor,
      worktreePort: emptySetup.worktreePort,
    });

    const maintEmpty = await emptyManager.handleThreadMessage({
      projectConfig: { ...emptySetup.projectConfig, initialized: false },
      threadId: 'omt_maint_init_empty',
      senderId: 'ou_maint_1',
      messageText: '@Bot start project setup',
    });

    expect(maintEmpty.status).toBe('answered');
    expect(maintEmpty.onboardingMode).toBe('empty_repo_grill');
    expect(maintEmpty.interviewQuestionCount).toBe(1);

    await emptyManager.closeAll();
  });

  it('answers Chinese progress queries without `?` from centralized state, relays reply_subagent clarifications, blocks unauthorized Member edits, and steers active Subagent via steer_subagent', async () => {
    const setup = createTestSetup();
    setup.faux.setResponses([
      fauxAssistantMessage('Initial Export Spec drafted for Gate 1.'),
      // Turn 2: Chinese progress question WITHOUT `?` ("现在跑到哪一步了")
      (ctx) => {
        const fullContext = JSON.stringify(ctx);
        expect(fullContext).toContain('Live Background Subagent Status');
        expect(fullContext).toContain('Running interactive Coder (cc) in Herdr');
        return fauxAssistantMessage(
          '当前正在隔离 Code worktree 中执行第 1/3 轮交互式 Coder 构建。',
        );
      },
      // Turn 3a: Unauthorized third member tries `reply_subagent`
      fauxAssistantMessage(
        [fauxToolCall('reply_subagent', { replyText: '用外部 9999 端口' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('仅任务发起人或项目 Maintainer 可以回复运行中的构建提问。'),
      // Turn 3b: Authorized requester answers WITHOUT `?`
      fauxAssistantMessage(
        [fauxToolCall('reply_subagent', { replyText: '用本地 5432 测试端口就行' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已将本地 5432 测试端口确认传递给实时运行的 Coder 会话继续执行。'),
      // Turn 4: Unauthorized third member tries `steer_subagent`
      fauxAssistantMessage(
        [
          fauxToolCall('steer_subagent', {
            guidance: 'Unauthorized member tried to alter export columns',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('仅任务发起人或项目 Maintainer 可以修改当前需求或引导构建。'),
      // Turn 5: Authorized requester adds requirement in Chinese -> updates `changes/fix-export/` and steers
      fauxAssistantMessage(
        [
          fauxToolCall('write', {
            path: 'changes/fix-export/proposal.md',
            content:
              '# Change Proposal: CSV User Export\n\n## Why\nExport users including phone column.\n\n## Affected Capabilities\n- `export/users.md` (new)\n\n## Out of Scope\n- XLSX\n',
          }),
          fauxToolCall('steer_subagent', {
            guidance:
              '已将手机号列写入 changes/fix-export/proposal.md，请在现有 Code worktree 中增量补齐手机号列导出。',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        '已更新 changes/fix-export/ 规格并通过 steer 实时引导后台 Coder 在现有 Code worktree 中增量补齐手机号列。',
      ),
      // Turn 6: Post-Gate-1 turn with `codeWorktreePath` -> `bash` runs in `post_gate_1`
      fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已在 post_gate_1 阶段完成只读检查。'),
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
    });

    await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'Add CSV user export',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
    });

    let subagentSignalAborted = false;
    let deliveredClarification: string | undefined;
    const blockingBash: SandboxedBashExecutor = ({ signal }) =>
      new Promise((resolve) => {
        if (signal?.aborted) {
          subagentSignalAborted = true;
          resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true });
          return;
        }
        signal?.addEventListener(
          'abort',
          () => {
            subagentSignalAborted = true;
            resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true });
          },
          { once: true },
        );
      });

    const approvedTask: TaskAgentState = {
      slug: 'fix-export',
      projectId: 'proj-alpha',
      threadId: 'omt_live_build',
      requesterId: 'ou_member_1',
      stage: 'coding',
      gate1ApprovedBy: 'ou_maint_1',
    };

    const rawHandle = await startSpecApplySubagent({
      specovoHome,
      globalConfig: setup.globalConfig,
      projectConfig: setup.projectConfig,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      bashExecutor: blockingBash,
      heartbeatIntervalMs: 50,
    });

    let deliveredSteerGuidance: string | undefined;
    const bgHandle = {
      ...rawHandle,
      latestHeartbeat: () => undefined,
      pendingQuestion: () => ({
        questionId: 'q_port_1',
        projectId: 'proj-alpha',
        changeSlug: 'fix-export',
        threadId: 'omt_live_build',
        question: '本地集成测试应该用 5432 还是 5433 端口？',
        sessionName: 'coder',
        askedAt: Date.now(),
      }),
      deliverBotReply: async (reply: { replyText: string }) => {
        deliveredClarification = reply.replyText;
        return true;
      },
      steerSubagent: async (steer: { guidance: string }) => {
        deliveredSteerGuidance = steer.guidance;
        return true;
      },
    };

    await manager.recordSubagentProgress(setup.projectConfig, 'omt_live_build', {
      projectId: 'proj-alpha',
      changeSlug: 'fix-export',
      threadId: 'omt_live_build',
      stage: 'coding',
      action: 'Running interactive Coder (cc) in Herdr',
      elapsedMs: 1200,
      reworkRound: 1,
      maxReworkRounds: 3,
      timestamp: Date.now(),
    });
    manager.attachBackgroundSubagent('proj-alpha', 'omt_live_build', bgHandle);
    expect(bgHandle.isRunning()).toBe(true);

    const qaReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: '现在跑到哪一步了',
    });
    expect(qaReply.status).toBe('answered');
    expect(bgHandle.isRunning()).toBe(true);
    expect(subagentSignalAborted).toBe(false);

    const unauthRelay = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_2',
      messageText: '用外部 9999 端口',
    });
    expect(unauthRelay.status).toBe('unauthorized_mid_task_edit');
    expect(unauthRelay.repliedSubagent).toBeFalsy();
    expect(deliveredClarification).toBeUndefined();

    const relayReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: '用本地 5432 测试端口就行',
    });
    expect(relayReply.status).toBe('answered');
    expect(relayReply.repliedSubagent).toBe(true);
    expect(deliveredClarification).toBe('用本地 5432 测试端口就行');
    expect(bgHandle.isRunning()).toBe(true);

    const unauthChatPivot = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_2',
      messageText: '把导出改成 JSON 格式',
    });
    expect(unauthChatPivot.status).toBe('unauthorized_mid_task_edit');
    expect(deliveredSteerGuidance).toBeUndefined();
    expect(bgHandle.isRunning()).toBe(true);

    const steerReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: '导出还需要加一列手机号',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
    });
    expect(steerReply.status).toBe('answered');
    expect(steerReply.steeredSubagent).toBe(true);
    expect(subagentSignalAborted).toBe(false);
    expect(bgHandle.isRunning()).toBe(true);
    expect(deliveredSteerGuidance).toContain('手机号列');
    expect(
      await fs.readFile(path.join(specWorktreeDir, 'changes', 'fix-export', 'proposal.md'), 'utf8'),
    ).toContain('phone column');

    let observedBashStage: string | undefined;
    const managerWithStageProbe = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: async (req) => {
        observedBashStage = req.stage;
        return { exitCode: 0, stdout: `${req.cwd}\n`, stderr: '' };
      },
      worktreePort: setup.worktreePort,
    });
    const postGateTurn = await managerWithStageProbe.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_post_gate_probe',
      senderId: 'ou_member_1',
      messageText: 'Check code worktree',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
      codeWorktreePath: codeWorktreeDir,
    });
    expect(postGateTurn.workflowState?.sandboxStage).toBe('post_gate_1');
    expect(observedBashStage).toBe('post_gate_1');
    await managerWithStageProbe.closeAll();

    await manager.closeAll();
    await expect(rawHandle.result).rejects.toThrow(AgentRuntimeError);
  });

  it('enforces directory boundary and pre-sync baseline spec immutability in SandboxedDurableExecutionEnv', async () => {
    const env = new SandboxedDurableExecutionEnv({
      envId: 'test-env',
      cwd: specWorktreeDir,
      projectId: 'proj-alpha',
      stage: 'pre_gate_1',
      readableRoots: [specWorktreeDir, targetRepoDir],
      writableRoots: [specWorktreeDir],
      specWorktreePath: specWorktreeDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });

    const allowedWrite = await env.writeFile(
      path.join(specWorktreeDir, 'grill.md'),
      '# Grill\n',
      BACKGROUND_CONTEXT,
    );
    expect(allowedWrite.ok).toBe(true);

    const blockedBaselineWrite = await env.writeFile(
      path.join(specWorktreeDir, 'CONSTITUTION.md'),
      'tampered',
      BACKGROUND_CONTEXT,
    );
    expect(blockedBaselineWrite.ok).toBe(false);
    if (!blockedBaselineWrite.ok) {
      expect(blockedBaselineWrite.error.code).toBe('permission_denied');
    }

    const blockedCodeWrite = await env.writeFile(
      path.join(targetRepoDir, 'hacked.ts'),
      'export const x = 1;',
      BACKGROUND_CONTEXT,
    );
    expect(blockedCodeWrite.ok).toBe(false);

    const blockedConfigRead = await env.readTextFile(
      path.join(specovoHome, 'config.jsonc'),
      BACKGROUND_CONTEXT,
    );
    expect(blockedConfigRead.ok).toBe(false);
  });

  it('integrates seamlessly with SpecovoStore (.jsonc configs + staged <available_skills> workflow skills)', async () => {
    const storeHome = path.join(tempRoot, 'real-specovo-store');
    const store = new SpecovoStore({ homeDir: storeHome });
    store.initializeSync({
      globalAdmins: ['ou_admin_1'],
      orchestrator: {
        provider: 'faux-store-test',
        model: 'faux-store-model',
        maxReworkRounds: 3,
      },
      agents: {
        cc: { cli: 'claude', model: 'claude-sonnet-4-6', args: [] },
        codex: { cli: 'codex', args: [] },
      },
    });

    const project = store.writeProjectConfig({
      id: 'proj-store',
      repoPath: targetRepoDir,
      baseBranch: 'develop',
      appId: 'cli_a1b2c3',
      appSecretEnvVar: 'FEISHU_SECRET_PROJ_STORE',
      chatId: 'oc_chat_store',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });

    const faux = fauxProvider({
      provider: 'faux-store-test',
      models: [{ id: 'faux-store-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    let capturedPrompt = '';
    faux.setResponses([
      (ctx) => {
        capturedPrompt = extractPromptAndTools(ctx).promptText;
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'lark-cli im +messages-list --keyword UTC+8' })],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('Timezone header in CSV export');
        return fauxAssistantMessage(
          'Located Charlie’s UTC+8 timezone report via lark-cli.',
        );
      },
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome: store.homeDir,
      models,
      globalConfig: () => store.readGlobalConfig(),
      bashExecutor: async () => ({
        exitCode: 0,
        stdout: 'Charlie: Timezone header in CSV export fails for UTC+8 offsets.\n',
        stderr: '',
      }),
      worktreePort: {},
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_store_1',
      senderId: 'ou_member_1',
      messageText: 'Check the UTC+8 export issue mentioned earlier',
    });

    expect(turn.status).toBe('answered');
    expect(turn.replyText).toContain('UTC+8');
    expect(capturedPrompt).toContain('<available_skills>');
    expect(capturedPrompt).toContain('<name>spec-plan</name>');

    await manager.closeAll();
  });
});

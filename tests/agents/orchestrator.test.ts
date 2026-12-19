import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentRuntimeError,
  SandboxedDurableExecutionEnv,
  ThreadOrchestratorManager,
  startSpecApplySubagent,
  type ChatLogEntry,
  type ChatLogSearchPort,
  type GlobalAgentConfig,
  type LegacySpecBootstrapSkillHook,
  type ProjectAgentConfig,
  type SandboxedBashExecutor,
  type TaskAgentState,
  type WorktreeLifecyclePort,
} from '../../src/agents/index.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { SpecovoStore } from '../../src/storage/index.js';

describe('Task 4.1: Persistent Per-Thread Pi Durable Orchestrator', () => {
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
    await fs.mkdir(path.join(specWorktreeDir, 'spec', 'specs'), { recursive: true });
    await fs.mkdir(path.join(specWorktreeDir, 'spec', 'changes', 'fix-export'), {
      recursive: true,
    });
    await fs.mkdir(codeWorktreeDir, { recursive: true });

    await fs.writeFile(
      path.join(specWorktreeDir, 'spec', 'OVERVIEW.md'),
      '# Project Overview\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specWorktreeDir, 'spec', 'CONSTITUTION.md'),
      '# Project Constitution\n',
      'utf8',
    );
  });

  afterEach(async () => {
    // Move temp directories out of active handle scope only via non-rm test teardown?
    // Note: Global rule forbids executing `rm` shell commands; keep temp dirs under os.tmpdir() untouched!
  });

  function createTestSetup(overrides?: {
    chatEntries?: ChatLogEntry[];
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

    const chatEntries: ChatLogEntry[] = overrides?.chatEntries ?? [
      {
        messageId: 'om_group_1',
        senderId: 'ou_member_2',
        senderName: 'Alice',
        isBotMention: false,
        text: 'Raw casual chatter about lunch that must never flood Orchestrator prompt.',
        timestamp: '2026-12-19T08:00:00.000Z',
      },
      {
        messageId: 'om_group_2',
        senderId: 'ou_member_1',
        senderName: 'Bob',
        isBotMention: false,
        text: 'CSV export drops leading zeros on postal codes when UTF-8 BOM is enabled.',
        timestamp: '2026-12-19T09:15:00.000Z',
      },
    ];

    const chatLogPort: ChatLogSearchPort = {
      search(_projectId, query) {
        return chatEntries.filter((entry) => {
          if (query.onlyBotMentions && !entry.isBotMention) return false;
          if (query.senderId && entry.senderId !== query.senderId) return false;
          if (
            query.keyword &&
            !entry.text.toLowerCase().includes(query.keyword.toLowerCase())
          ) {
            return false;
          }
          if (query.regex && !new RegExp(query.regex, 'i').test(entry.text)) {
            return false;
          }
          return true;
        });
      },
      listRecentBotInvocations() {
        return [
          {
            threadId: 'omt_prev_1',
            senderName: 'Alice',
            summary: 'Add audit log pagination',
            timestamp: '2026-12-18T18:00:00.000Z',
            stage: 'merged',
          },
        ];
      },
    };

    const rollbacks: Array<{ projectId: string; changeSlug: string }> = [];
    const provisions: string[] = [];

    const worktreePort: WorktreeLifecyclePort = {
      async rollbackCodeWorktree(projectId, changeSlug) {
        rollbacks.push({ projectId, changeSlug });
      },
      async provisionInitialWorkspace(projectId) {
        provisions.push(projectId);
        return {
          specRepoPath: path.join(specovoHome, 'projects', projectId, 'spec-repo'),
          specWorktreePath: specWorktreeDir,
          controlBaseToken: 'bascn_init_1',
          cloudDocsRootToken: 'fldcn_init_1',
        };
      },
      async isTargetRepoEmpty() {
        return overrides?.repoEmpty ?? true;
      },
    };

    const bashCalls: string[] = [];
    const bashExecutor: SandboxedBashExecutor = async (req) => {
      bashCalls.push(req.command);
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    return {
      faux,
      models,
      globalConfig,
      projectConfig,
      chatLogPort,
      worktreePort,
      bashExecutor,
      rollbacks,
      provisions,
      bashCalls,
    };
  }

  it('queries chat-log agentically without upfront raw chat flooding, hibernates to disk, and resumes full durable state on wake', async () => {
    const setup = createTestSetup();
    const seenSystemTexts: string[] = [];

    setup.faux.setResponses([
      (ctx) => {
        seenSystemTexts.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage(
          [fauxToolCall('search_chat_log', { keyword: 'export' })],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        const serializedMessages = JSON.stringify(ctx.messages);
        expect(serializedMessages).toContain('postal codes');
        expect(serializedMessages).not.toContain('lunch');
        return fauxAssistantMessage(
          'Found the earlier CSV export postal-code leading-zero discussion in group history.\n\n❓ **Preserve Leading Zeros Formatting**: Should postal codes be quoted as strings in CSV output or prefixed with a tab formula?\n\n➡️ **Recommended**: Quote string-typed columns strictly in RFC 4180 double quotes so spreadsheets and parsers preserve raw values safely.',
        );
      },
      (ctx) => {
        // After hibernation and reopen in a new manager instance, prior turn history MUST still be present!
        const fullHistory = JSON.stringify(ctx.messages);
        expect(fullHistory).toContain('fix the export issue discussed in the group earlier');
        expect(fullHistory).toContain('Preserve Leading Zeros Formatting');
        return fauxAssistantMessage(
          'Confirmed RFC 4180 double-quoted string columns for CSV export.\n\n- Scope is now converged with zero open frontier questions; confirm to compile the Gate-1 change plan.',
        );
      },
    ]);

    const manager1 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      chatLogPort: setup.chatLogPort,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
      includeRecentBotInvocations: true,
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
    expect(turn1.chatLogQueriesExecuted).toHaveLength(1);
    expect(turn1.chatLogQueriesExecuted[0]?.keyword).toBe('export');
    expect(turn1.conclusionFirst.valid).toBe(true);
    expect(turn1.interviewQuestionCount).toBe(1);

    // System prompt must never contain raw group chat messages, only search instructions + compact @Bot summary.
    expect(seenSystemTexts[0]).toContain('search_chat_log');
    expect(seenSystemTexts[0]).toContain('Add audit log pagination');
    expect(seenSystemTexts[0]).not.toContain('lunch');
    expect(seenSystemTexts[0]).not.toContain('postal codes');

    // Hibernate thread to disk and verify memory release.
    expect(manager1.isThreadActiveInMemory('proj-alpha', 'omt_export_thread_1')).toBe(true);
    const hibernated = await manager1.hibernateThread('proj-alpha', 'omt_export_thread_1');
    expect(hibernated).toBe(true);
    expect(manager1.isThreadActiveInMemory('proj-alpha', 'omt_export_thread_1')).toBe(false);
    expect(manager1.isThreadHibernated('proj-alpha', 'omt_export_thread_1')).toBe(true);

    // Verify JSONL durable files actually exist on disk under projects/<id>/durable/.
    expect(turn1.durableDir).toBeDefined();
    const mainJsonlStat = await fs.stat(path.join(turn1.durableDir!, 'main.jsonl'));
    expect(mainJsonlStat.isFile()).toBe(true);

    await manager1.closeAll();

    // Open a completely fresh manager instance (simulating hours of idle hibernation / restart) and reply in thread.
    const manager2 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      chatLogPort: setup.chatLogPort,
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
      chatLogPort: setup.chatLogPort,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
      legacyBootstrapSkill: legacyHook,
    });

    // 1. Non-Maintainer Member @Bot attempt before initialization -> blocked politely with zero provisioning!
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

    // 2. Maintainer @Bot on non-empty repo -> provisions workspace & runs Legacy Spec Bootstrap Skill 1-question interview!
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
    const persistedGrill = await fs.readFile(
      path.join(specWorktreeDir, 'spec', 'grill.md'),
      'utf8',
    );
    expect(persistedGrill).toContain('Bootstrap legacy repo');

    await manager.closeAll();

    // 3. Maintainer @Bot on empty repo -> foundational Day-0 spec-grill!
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
      chatLogPort: emptySetup.chatLogPort,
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

  it('answers casual Q&A non-blockingly while background Subagent runs, rejects unauthorized Member pause, and cancels + rolls back Code worktree on requirement pivot', async () => {
    const setup = createTestSetup();
    setup.faux.setResponses([
      fauxAssistantMessage('Initial Export Spec drafted and submitted to Gate 1.'),
      (ctx) => {
        const latestPrompt = JSON.stringify(ctx.messages.at(-1));
        expect(latestPrompt).toContain('Live Background Subagent Status');
        return fauxAssistantMessage(
          'Coder CLI (`cc`) is currently running step 1/3 in the isolated Code worktree.',
        );
      },
      (ctx) => {
        const latestPrompt = JSON.stringify(ctx.messages.at(-1));
        expect(latestPrompt).toContain('Active background Subagent was cancelled');
        return fauxAssistantMessage(
          'Cancelled the running build, rolled back the Code worktree, and updated the Spec delta to include the phone number column for Gate-1 re-approval.',
        );
      },
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      chatLogPort: setup.chatLogPort,
      bashExecutor: setup.bashExecutor,
      worktreePort: setup.worktreePort,
    });

    // Establish thread ownership by requester `ou_member_1`.
    await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'Add CSV user export',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktreeDir,
    });

    // Launch a real long-running background spec-apply Subagent that blocks inside bash until aborted.
    let subagentSignalAborted = false;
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

    const bgHandle = await startSpecApplySubagent({
      specovoHome,
      globalConfig: setup.globalConfig,
      projectConfig: setup.projectConfig,
      taskState: approvedTask,
      codeWorktreePath: codeWorktreeDir,
      specWorktreePath: specWorktreeDir,
      bashExecutor: blockingBash,
      heartbeatIntervalMs: 50,
    });

    manager.attachBackgroundSpecApply('proj-alpha', 'omt_live_build', bgHandle);
    expect(bgHandle.isRunning()).toBe(true);

    // 1. Casual progress question -> immediate reply, Subagent stays running untouched!
    const qaReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'which step is running now?',
    });

    expect(qaReply.status).toBe('answered');
    expect(qaReply.cancelledSubagent).toBe(false);
    expect(qaReply.rolledBackCodeWorktree).toBe(false);
    expect(bgHandle.isRunning()).toBe(true);
    expect(subagentSignalAborted).toBe(false);
    expect(setup.rollbacks).toHaveLength(0);

    // 2. Unrelated Member (`ou_member_2`) tries `[ Pause & Revise Requirement ]` -> rejected!
    const unauthorizedPause = await manager.handlePauseAndRevise({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      operatorId: 'ou_member_2',
      changeSlug: 'fix-export',
    });

    expect(unauthorizedPause.authorized).toBe(false);
    expect(unauthorizedPause.cancelledSubagent).toBe(false);
    expect(bgHandle.isRunning()).toBe(true);
    expect(setup.rollbacks).toHaveLength(0);

    // 3. Requester (`ou_member_1`) pivots requirement mid-flight -> cancels Subagent + rolls back Code worktree!
    const pivotReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'also add a phone number column to the export',
      changeSlug: 'fix-export',
    });

    expect(pivotReply.status).toBe('answered');
    expect(pivotReply.cancelledSubagent).toBe(true);
    expect(pivotReply.rolledBackCodeWorktree).toBe(true);
    expect(subagentSignalAborted).toBe(true);
    expect(setup.rollbacks).toEqual([{ projectId: 'proj-alpha', changeSlug: 'fix-export' }]);
    expect(pivotReply.workflowState?.stage).toBe('intake');
    expect(pivotReply.workflowState?.gate1Approved).toBe(false);

    await expect(bgHandle.result).rejects.toThrow(AgentRuntimeError);
    await manager.closeAll();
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

    // Allowed write to spec/grill.md inside Spec worktree during pre_gate_1:
    const allowedWrite = await env.writeFile(
      path.join(specWorktreeDir, 'spec', 'grill.md'),
      '# Grill\n',
      BACKGROUND_CONTEXT,
    );
    expect(allowedWrite.ok).toBe(true);

    // Blocked write to baseline spec/CONSTITUTION.md prior to post_gate_2_sync:
    const blockedBaselineWrite = await env.writeFile(
      path.join(specWorktreeDir, 'spec', 'CONSTITUTION.md'),
      'tampered',
      BACKGROUND_CONTEXT,
    );
    expect(blockedBaselineWrite.ok).toBe(false);
    if (!blockedBaselineWrite.ok) {
      expect(blockedBaselineWrite.error.code).toBe('permission_denied');
    }

    // Blocked write to Target Code Repo during pre_gate_1:
    const blockedCodeWrite = await env.writeFile(
      path.join(targetRepoDir, 'hacked.ts'),
      'export const x = 1;',
      BACKGROUND_CONTEXT,
    );
    expect(blockedCodeWrite.ok).toBe(false);

    // Blocked traversal read outside allowed roots (e.g. SPECOVO_HOME/config.jsonc):
    const blockedConfigRead = await env.readTextFile(
      path.join(specovoHome, 'config.jsonc'),
      BACKGROUND_CONTEXT,
    );
    expect(blockedConfigRead.ok).toBe(false);
  });

  it('integrates seamlessly with SpecovoStore (.jsonc configs and JSONL chat-log search)', async () => {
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

    store.appendChatLogSync('proj-store', {
      messageId: 'om_real_1',
      senderId: 'ou_member_1',
      senderName: 'Charlie',
      isBotMention: false,
      text: 'Timezone header in CSV export fails for UTC+8 offsets.',
      timestamp: '2026-12-19T10:30:00.000Z',
    });

    const faux = fauxProvider({
      provider: 'faux-store-test',
      models: [{ id: 'faux-store-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('search_chat_log', { keyword: 'UTC+8' })],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('Timezone header in CSV export');
        return fauxAssistantMessage(
          'Located Charlie’s UTC+8 timezone report in the local JSONL chat log.',
        );
      },
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome: store.homeDir,
      models,
      globalConfig: () => store.readGlobalConfig(),
      chatLogPort: store,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      worktreePort: {
        async rollbackCodeWorktree() {},
      },
      includeRecentBotInvocations: true,
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_store_1',
      senderId: 'ou_member_1',
      messageText: 'Check the UTC+8 export issue mentioned earlier',
    });

    expect(turn.status).toBe('answered');
    expect(turn.chatLogQueriesExecuted[0]?.keyword).toBe('UTC+8');
    expect(turn.replyText).toContain('UTC+8');

    await manager.closeAll();
  });
});

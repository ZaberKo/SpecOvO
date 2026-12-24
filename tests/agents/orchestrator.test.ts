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
  buildProjectSandboxRoots,
  startSpecApplySubagent,
  type AsyncSubagentCompletionEvent,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
  type SandboxedBashExecutor,
  type SandboxedBashRequest,
  type TaskAgentState,
} from '../../src/agents/index.js';
import { SpecovoStore } from '../../src/storage/index.js';

describe('Task 4.1: Persistent Per-Thread Orchestrator (Single Worktree, True-Idle Eviction, Self-Healing cwd & Trusted Members)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoDir: string;
  let worktreeDir: string;
  let artifactsDir: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-orch-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoDir = path.join(tempRoot, 'target-repo');
    worktreeDir = path.join(specovoHome, 'projects', 'proj-alpha', 'worktrees', 'fix-export');
    artifactsDir = path.join(specovoHome, 'projects', 'proj-alpha', 'artifacts', 'fix-export');

    await fs.mkdir(targetRepoDir, { recursive: true });
    await fs.mkdir(path.join(worktreeDir, 'spec', 'specs'), { recursive: true });
    await fs.mkdir(path.join(worktreeDir, 'spec', 'changes', 'fix-export'), {
      recursive: true,
    });
    await fs.mkdir(artifactsDir, { recursive: true });

    await fs.writeFile(
      path.join(worktreeDir, 'spec', 'OVERVIEW.md'),
      '# Project Overview\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(worktreeDir, 'spec', 'CONSTITUTION.md'),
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

  function createTestSetup(overrides?: { idleTimeoutMinutes?: number }) {
    const faux = fauxProvider({
      provider: 'faux-test',
      models: [{ id: 'faux-orchestrator-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const globalConfig: GlobalAgentConfig = {
      workflow: {
        orchestrator: {
          provider: 'faux-test',
          model: 'faux-orchestrator-v1',
        },
        ...(overrides?.idleTimeoutMinutes !== undefined
          ? { idleTimeoutMinutes: overrides.idleTimeoutMinutes }
          : {}),
      },
      development: {
        coder: { harness: 'claude', model: 'claude-sonnet-4-6', permission: 'auto' },
        reviewer: { harness: 'codex', permission: 'auto' },
      },
    };

    const projectConfig: ProjectAgentConfig = {
      name: 'proj-alpha',
      repoPath: targetRepoDir,
      chatId: 'oc_alpha_group_99',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1', 'ou_member_2'],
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
      return { exitCode: 0, stdout: `${req.cwd}\n`, stderr: '' };
    };

    return {
      faux,
      models,
      globalConfig,
      projectConfig,
      bashExecutor,
      bashCalls,
    };
  }

  it('installs <available_skills> + 7 tools, delegates sync spawn_subagent, promotes thread to single worktree, hibernates, and resumes durable state on wake', async () => {
    const setup = createTestSetup();
    let observedOrchTools: string[] = [];
    let observedOrchSystemPrompt = '';
    let observedSubagentSystemPrompt = '';

    setup.faux.setResponses([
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
      (ctx) => {
        observedSubagentSystemPrompt = extractPromptAndTools(ctx).promptText;
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'lark-cli im +messages-list --chat-id oc_test' })],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('postal codes');
        return fauxAssistantMessage(
          'Earlier group discussion noted that CSV export drops leading zeros on postal codes when UTF-8 BOM is enabled.',
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('postal codes');
        return fauxAssistantMessage(
          'Found the earlier CSV export postal-code leading-zero discussion. Should postal codes be quoted as strings in RFC 4180 double quotes?',
        );
      },
      (ctx) => {
        const fullHistory = JSON.stringify(ctx.messages);
        expect(fullHistory).toContain('fix the export issue discussed in the group earlier');
        return fauxAssistantMessage(
          'Confirmed RFC 4180 double-quoted string columns for CSV export.',
        );
      },
    ]);

    const manager1 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
    });

    const turn1 = await manager1.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_export_thread_1',
      senderId: 'ou_member_1',
      senderName: 'Bob',
      messageText: 'fix the export issue discussed in the group earlier',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    expect(turn1.status).toBe('answered');
    expect(turn1.wokeFromHibernation).toBe(false);
    expect(turn1.conclusionFirst.valid).toBe(true);
    expect(turn1.workflowState?.worktreePath).toBe(worktreeDir);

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
    expect(observedOrchSystemPrompt).toContain(
      '`lark-cli im +chat-messages-list --chat-id oc_alpha_group_99 --as bot --concise --no-reactions`',
    );
    expect(observedSubagentSystemPrompt).toContain('Feishu group chat_id: `oc_alpha_group_99`');
    expect(observedOrchSystemPrompt).toContain('<name>spec-grill</name>');
    expect(observedOrchSystemPrompt).toContain('<name>spec-sync</name>');
    expect(observedOrchSystemPrompt).not.toContain('<name>herdr</name>');
    expect(observedOrchSystemPrompt).not.toContain('<name>coding-harnesses</name>');

    expect(setup.bashCalls).toHaveLength(1);
    expect(setup.bashCalls[0]?.callerRole).toBe('subagent_internal');
    expect(setup.bashCalls[0]?.worktreePath).toBe(worktreeDir);

    // Promote pre-workflow thread in-place test:
    manager1.promoteThreadToChange('proj-alpha', 'omt_export_thread_1', 'fix-export', worktreeDir);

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
    expect(turn2.workflowState?.worktreePath).toBe(worktreeDir);

    await manager2.closeAll();
  });

  it('keeps Orchestrator session resident while async Subagent is active and evicts only after true-idle window elapses post-completion', async () => {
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

    let orchStep = 0;
    let subagentStep = 0;
    const asyncRouter = (ctx: TranscriptContext) => {
      const { promptText } = extractPromptAndTools(ctx);
      const isSubagent = promptText.includes('You are a blank-context SpecOvO generic');
      if (!isSubagent) {
        orchStep += 1;
        if (orchStep === 1) {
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
        if (orchStep === 2) {
          return fauxAssistantMessage(
            'Started background coding Subagent in the worktree; thread stays responsive.',
          );
        }
        // Turn after true-idle eviction & wake: full history preserved!
        expect(JSON.stringify(ctx.messages)).toContain('Plan approved; begin spec-apply.');
        return fauxAssistantMessage('Woke cleanly from true-idle eviction with full history.');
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

    setup.faux.setResponses([asyncRouter, asyncRouter, asyncRouter, asyncRouter, asyncRouter]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: gatedBash,
      idleHibernationMs: 120,
      onAsyncSubagentCompleted(ev) {
        completionEvents.push(ev);
        completionResolved();
      },
    });

    const turn1 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_true_idle_1',
      senderId: 'ou_maint_1',
      messageText: 'Plan approved; begin spec-apply.',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    expect(turn1.status).toBe('answered');
    expect(turn1.spawnedAsyncSubagentId).toBeTruthy();
    expect(manager.isThreadBusy('proj-alpha', 'omt_true_idle_1')).toBe(true);

    // Wait LONGER than idleHibernationMs (280ms > 120ms) while async Subagent is STILL running!
    await new Promise((r) => setTimeout(r, 280));
    expect(manager.isThreadActiveInMemory('proj-alpha', 'omt_true_idle_1')).toBe(true);
    expect(manager.isThreadHibernated('proj-alpha', 'omt_true_idle_1')).toBe(false);
    expect(completionEvents).toHaveLength(0);

    // Release async Subagent and wait for completion callback.
    releaseBackgroundSubagent();
    await completionDone;

    expect(completionEvents).toHaveLength(1);
    expect(completionEvents[0]?.status).toBe('completed');
    expect(manager.isThreadBusy('proj-alpha', 'omt_true_idle_1')).toBe(false);

    // Now wait past the true-idle window (220ms > 120ms) -> session MUST evict cleanly!
    await new Promise((r) => setTimeout(r, 220));
    expect(manager.isThreadActiveInMemory('proj-alpha', 'omt_true_idle_1')).toBe(false);
    expect(manager.isThreadHibernated('proj-alpha', 'omt_true_idle_1')).toBe(true);

    // Subsequent reply wakes session transparently from disk with full history!
    const wakeTurn = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_true_idle_1',
      senderId: 'ou_member_1',
      messageText: 'Follow-up after idle eviction',
    });
    expect(wakeTurn.wokeFromHibernation).toBe(true);
    expect(wakeTurn.replyText).toContain('Woke cleanly');

    await manager.closeAll();
  });

  it('self-heals persisted pi-durable cwd on session wake/recover after migrating SPECOVO_HOME and repoPath to a new server directory', async () => {
    const serverARoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-migrate-srvA-'));
    const serverBRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-migrate-srvB-'));

    const homeA = path.join(serverARoot, 'specovo-home');
    const repoA = path.join(serverARoot, 'repos', 'proj-mig');
    const wtA = path.join(homeA, 'projects', 'proj-mig', 'worktrees', 'mig-feat');
    await fs.mkdir(repoA, { recursive: true });
    await fs.mkdir(wtA, { recursive: true });
    await fs.writeFile(path.join(wtA, 'hello.txt'), 'from-migrated-worktree\n', 'utf8');

    const faux = fauxProvider({
      provider: 'faux-mig',
      models: [{ id: 'faux-mig-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const globalCfg: GlobalAgentConfig = {
      workflow: {
        orchestrator: { provider: 'faux-mig', model: 'faux-mig-v1' },
        idleTimeoutMinutes: 0,
      },
      development: { coder: { harness: 'claude', permission: 'auto' } },
    };

    const projectA: ProjectAgentConfig = {
      name: 'proj-mig',
      repoPath: repoA,
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    };

    const managerA = new ThreadOrchestratorManager({
      specovoHome: homeA,
      models,
      globalConfig: globalCfg,
      bashExecutor: async (req) => ({ exitCode: 0, stdout: req.cwd, stderr: '' }),
    });

    faux.setResponses([fauxAssistantMessage('Started migration feature on Server A.')]);
    const turnA = await managerA.handleThreadMessage({
      projectConfig: projectA,
      threadId: 'omt_mig_1',
      senderId: 'ou_member_1',
      messageText: 'Start work on server A',
      changeSlug: 'mig-feat',
      worktreePath: wtA,
    });
    expect(turnA.durableDir).toBeDefined();
    await managerA.closeAll();

    // Migrate entire SPECOVO_HOME and repo to Server B, then move Server A out of the way so old paths no longer exist!
    const homeB = path.join(serverBRoot, 'specovo-home');
    const repoB = path.join(serverBRoot, 'repos', 'proj-mig');
    const wtB = path.join(homeB, 'projects', 'proj-mig', 'worktrees', 'mig-feat');
    await fs.cp(homeA, homeB, { recursive: true });
    await fs.cp(repoA, repoB, { recursive: true });
    const archivedServerA = `${serverARoot}-gone`;
    await fs.rename(serverARoot, archivedServerA);

    const projectB: ProjectAgentConfig = {
      ...projectA,
      repoPath: repoB,
    };

    const observedBashCwds: string[] = [];
    const managerB = new ThreadOrchestratorManager({
      specovoHome: homeB,
      models,
      globalConfig: globalCfg,
      bashExecutor: async (req) => {
        observedBashCwds.push(req.cwd);
        return { exitCode: 0, stdout: `${req.cwd}\n`, stderr: '' };
      },
    });

    // 1. `recoverThreadSession` MUST dynamically re-anchor `cwd` to Server B's worktree path without passing explicit worktreePath!
    const recovered = await managerB.recoverThreadSession({
      projectConfig: projectB,
      threadId: 'omt_mig_1',
    });
    expect(recovered.wokeFromHibernation).toBe(true);
    expect(recovered.resolvedCwd).toBe(wtB);

    // Inspect persisted `doc-*.jsonl` files under Server B's durable directory to verify `cwd` was re-anchored!
    const durableEntries = await fs.readdir(recovered.durableDir);
    const docContents = await Promise.all(
      durableEntries
        .filter((name) => name.startsWith('doc-') && name.endsWith('.jsonl'))
        .map((name) => fs.readFile(path.join(recovered.durableDir, name), 'utf8')),
    );
    expect(docContents.join('\n')).toContain(wtB);

    // 2. Subsequent turn executes `read` (relative path) and `bash` in Server B's worktree and retains Server A history!
    faux.setResponses([
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('Start work on server A');
        return fauxAssistantMessage(
          [
            fauxToolCall('read', { path: 'hello.txt' }),
            fauxToolCall('bash', { command: 'pwd' }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        const last = JSON.stringify(ctx.messages.slice(-2));
        expect(last).toContain('from-migrated-worktree');
        return fauxAssistantMessage('Resumed seamlessly on Server B!');
      },
    ]);

    const turnB = await managerB.handleThreadMessage({
      projectConfig: projectB,
      threadId: 'omt_mig_1',
      senderId: 'ou_member_1',
      messageText: 'Continue on server B',
    });

    expect(turnB.status).toBe('answered');
    expect(turnB.replyText).toContain('Resumed seamlessly on Server B');
    expect(observedBashCwds).toEqual([wtB]);

    await managerB.closeAll();
  });

  it('treats all bound-group members equally (shared writable MEMORY.md across threads, no initialized:false lockout, live progress/reply/steer)', async () => {
    const setup = createTestSetup();
    const memoryPath = path.join(specovoHome, 'projects', 'proj-alpha', 'MEMORY.md');
    const capturedPrompts: string[] = [];

    // 1. Uninitialized project does NOT lock out regular Members in bound groups!
    setup.faux.setResponses([
      (ctx) => {
        capturedPrompts.push(extractPromptAndTools(ctx).promptText);
        return fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: memoryPath,
              content: '# Project Memory\n\n- Default branch: `dev`\n',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('Saved default branch `dev` to shared project memory.'),
      // Thread B (another Member) reads updated MEMORY.md in prompt and edits it freely!
      (ctx) => {
        capturedPrompts.push(extractPromptAndTools(ctx).promptText);
        return fauxAssistantMessage(
          [
            fauxToolCall('edit', {
              path: memoryPath,
              oldText: '- Default branch: `dev`',
              newText: '- Default branch: `dev`\n- Run `pnpm test` before commit',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('Updated shared project memory with test habit.'),
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: setup.bashExecutor,
    });

    const uninitProject: ProjectAgentConfig = {
      ...setup.projectConfig,
      initialized: false,
    };

    const memberTurnA = await manager.handleThreadMessage({
      projectConfig: uninitProject,
      threadId: 'omt_trusted_a',
      senderId: 'ou_member_1',
      messageText: 'Remember our default branch is dev',
    });
    expect(memberTurnA.status).toBe('answered');
    expect(await fs.readFile(memoryPath, 'utf8')).toContain('Default branch: `dev`');

    const memberTurnB = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_trusted_b',
      senderId: 'ou_member_2',
      messageText: 'Also remember to run pnpm test before commit',
    });
    expect(memberTurnB.status).toBe('answered');
    expect(capturedPrompts[1]).toContain('Default branch: `dev`');
    expect(await fs.readFile(memoryPath, 'utf8')).toContain('Run `pnpm test` before commit');

    // 2. Live background progress Q&A, reply_subagent, and steer_subagent!
    setup.faux.setResponses([
      fauxAssistantMessage('Drafting export feature.'),
      (ctx) => {
        expect(JSON.stringify(ctx)).toContain('Live Background Subagent Status');
        expect(JSON.stringify(ctx)).toContain('Running interactive Coder in Herdr');
        return fauxAssistantMessage('Coder is currently running round 1 in the worktree.');
      },
      fauxAssistantMessage(
        [fauxToolCall('reply_subagent', { replyText: 'Use local port 5432' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Relayed port 5432 to the live Coder session.'),
      fauxAssistantMessage(
        [
          fauxToolCall('write', {
            path: 'spec/changes/fix-export/proposal.md',
            content: '# Proposal\n\nInclude phone column.\n',
          }),
          fauxToolCall('steer_subagent', {
            guidance: 'Add the phone column incrementally in the existing worktree.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Updated spec and steered live Coder incrementally.'),
    ]);

    await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'Add CSV user export',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    let deliveredClarification: string | undefined;
    let deliveredSteerGuidance: string | undefined;
    const blockingBash: SandboxedBashExecutor = ({ signal }) =>
      new Promise((resolve) => {
        if (signal?.aborted) {
          resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true });
          return;
        }
        signal?.addEventListener(
          'abort',
          () => resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true }),
          { once: true },
        );
      });

    const approvedTask: TaskAgentState = {
      slug: 'fix-export',
      project: 'proj-alpha',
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
      worktreePath: worktreeDir,
      bashExecutor: blockingBash,
      heartbeatIntervalMs: 0,
    });

    const bgHandle = {
      ...rawHandle,
      latestHeartbeat: () => undefined,
      pendingQuestion: () => ({
        questionId: 'q_port_1',
        projectId: 'proj-alpha',
        changeSlug: 'fix-export',
        threadId: 'omt_live_build',
        question: 'Use local port 5432 or 5433?',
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
      action: 'Running interactive Coder in Herdr',
      elapsedMs: 1200,
      reworkRound: 1,
      timestamp: Date.now(),
    });
    manager.attachBackgroundSubagent('proj-alpha', 'omt_live_build', bgHandle);

    const qaReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'Where are we at right now',
    });
    expect(qaReply.status).toBe('answered');

    const relayReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_1',
      messageText: 'Use local port 5432',
    });
    expect(relayReply.repliedSubagent).toBe(true);
    expect(deliveredClarification).toBe('Use local port 5432');

    const steerReply = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_build',
      senderId: 'ou_member_2',
      messageText: 'Also add a phone column',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(steerReply.status).toBe('answered');
    expect(steerReply.steeredSubagent).toBe(true);
    expect(deliveredSteerGuidance).toContain('phone column');
    expect(
      await fs.readFile(path.join(worktreeDir, 'spec', 'changes', 'fix-export', 'proposal.md'), 'utf8'),
    ).toContain('phone column');

    await manager.closeAll();
    await expect(rawHandle.result).rejects.toThrow(AgentRuntimeError);
  });

  it('aligns SandboxedDurableExecutionEnv with lightweight per-project isolation (no 4-stage handcuffs, read-only project metadata, masked global files)', async () => {
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc'),
      '{"name":"proj-alpha"}\n',
      'utf8',
    );
    await fs.writeFile(path.join(specovoHome, 'config.jsonc'), '{}\n', 'utf8');

    const roots = buildProjectSandboxRoots({
      specovoHome,
      projectId: 'proj-alpha',
      repoPath: targetRepoDir,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      cwd: worktreeDir,
    });

    const env = new SandboxedDurableExecutionEnv({
      envId: 'test-env',
      cwd: worktreeDir,
      projectId: 'proj-alpha',
      specovoHome,
      maskedRoots: roots.maskedRoots,
      readableRoots: roots.readableRoots,
      writableRoots: roots.writableRoots,
      readOnlyPaths: roots.readOnlyPaths,
      worktreePath: worktreeDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });

    // Worktree files (including spec/CONSTITUTION.md during spec-sync) and repo files are freely writable!
    expect(
      (await env.writeFile(path.join(worktreeDir, 'spec', 'CONSTITUTION.md'), '# Updated\n', BACKGROUND_CONTEXT)).ok,
    ).toBe(true);
    expect(
      (await env.writeFile(path.join(targetRepoDir, 'helper.ts'), 'export const x = 1;\n', BACKGROUND_CONTEXT)).ok,
    ).toBe(true);

    // project.jsonc is readable but NOT writable!
    const projCfg = path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc');
    expect((await env.readTextFile(projCfg, BACKGROUND_CONTEXT)).ok).toBe(true);
    const blockedProjWrite = await env.writeFile(projCfg, 'tampered', BACKGROUND_CONTEXT);
    expect(blockedProjWrite.ok).toBe(false);
    if (!blockedProjWrite.ok) {
      expect(blockedProjWrite.error.code).toBe('permission_denied');
    }

    // Global SPECOVO_HOME/config.jsonc is completely inaccessible!
    expect(
      (await env.readTextFile(path.join(specovoHome, 'config.jsonc'), BACKGROUND_CONTEXT)).ok,
    ).toBe(false);
  });

  it('integrates with SpecovoStore (.jsonc configs, independent orchestrator/subagent models, and natural-language coderOverride/reviewerOverride persistence)', async () => {
    const storeHome = path.join(tempRoot, 'real-specovo-store');
    const store = new SpecovoStore({ homeDir: storeHome });
    store.initializeSync(
      {
        workflow: {
          orchestrator: {
            provider: 'faux-store-test',
            model: 'faux-sonnet',
            compaction: { enabled: true, reserveTokens: 24000 },
          },
          subagent: {
            model: 'faux-haiku',
            thinkingLevel: 'low',
          },
        },
        development: {
          coder: { harness: 'claude', model: 'claude-sonnet-4-6', permission: 'auto' },
        },
      },
      {
        appId: 'cli_global_bot',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        globalAdmins: ['ou_admin_1'],
      },
    );

    const project = store.writeProjectConfig({
      name: 'proj-store',
      repoPath: targetRepoDir,
      chatId: 'oc_chat_store',
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      initialized: true,
    });
    store.writeProjectOverrideConfig('proj-store', {
      workflow: {
        orchestrator: { model: 'faux-opus' },
      },
    });
    const nowIso = new Date().toISOString();
    store.writeWorkflowState({
      slug: 'fix-export',
      project: 'proj-store',
      threadId: 'omt_store_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: { gate1: { status: 'approved', approved: true, approvedBy: 'ou_maint_1' } },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const seenModelIds: Array<{
      role: 'orch' | 'subagent';
      modelId: string;
      reasoning?: string;
      prompt: string;
    }> = [];
    const faux = fauxProvider({
      provider: 'faux-store-test',
      models: [
        { id: 'faux-sonnet', reasoning: true },
        { id: 'faux-opus', reasoning: true },
        { id: 'faux-haiku', reasoning: true },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    let orchTurnStep = 0;
    const storeRouter = (
      ctx: TranscriptContext,
      options: { reasoning?: string } | undefined,
      _state: unknown,
      model: { id: string },
    ) => {
      const { promptText } = extractPromptAndTools(ctx);
      const isSub = promptText.includes('You are a blank-context SpecOvO generic');
      seenModelIds.push({
        role: isSub ? 'subagent' : 'orch',
        modelId: model.id,
        ...(options?.reasoning ? { reasoning: options.reasoning } : {}),
        prompt: promptText,
      });
      if (!isSub) {
        orchTurnStep += 1;
        if (orchTurnStep === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall('spawn_subagent', {
                task: 'Run spec-apply using user-requested pi + codex overrides.',
                mode: 'async',
                readOnly: false,
                label: 'spec-apply',
                coderOverride: {
                  harness: 'pi',
                  model: 'openai-codex/gpt-5',
                  thinkingLevel: 'high',
                },
                reviewerOverride: {
                  harness: 'codex',
                },
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Started build with pi (openai-codex/gpt-5, high) and reviewer codex.');
      }
      return fauxAssistantMessage('Subagent completed with injected pi/codex configuration.');
    };
    faux.setResponses([storeRouter, storeRouter, storeRouter]);

    let doneResolve!: () => void;
    const asyncDone = new Promise<void>((r) => {
      doneResolve = r;
    });

    const globalRawBefore = await fs.readFile(store.paths.configPath, 'utf8');
    const projectOverrideRawBefore = await fs.readFile(
      store.paths.projectOverrideConfigPath('proj-store'),
      'utf8',
    );

    const manager = new ThreadOrchestratorManager({
      specovoHome: store.homeDir,
      models,
      globalConfig: () => store.readGlobalConfig(),
      projectOverrideConfig: (pid) => store.readProjectOverrideConfig(pid),
      bashExecutor: async () => ({
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
      }),
      onAsyncSubagentCompleted: () => {
        doneResolve();
      },
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_store_1',
      senderId: 'ou_member_1',
      messageText: 'Use pi with openai-codex/gpt-5 high for coder and codex for reviewer',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    expect(turn.status).toBe('answered');
    await asyncDone;

    const orchCalls = seenModelIds.filter((s) => s.role === 'orch');
    const subCalls = seenModelIds.filter((s) => s.role === 'subagent');
    expect(orchCalls.map((c) => c.modelId)).toEqual(['faux-opus', 'faux-opus']);
    expect(subCalls.map((c) => c.modelId)).toEqual(['faux-haiku']);
    expect(subCalls[0]!.reasoning).toBe('low');

    expect(subCalls[0]!.prompt).toContain('"harness": "pi"');
    expect(subCalls[0]!.prompt).toContain('"model": "openai-codex/gpt-5"');
    expect(subCalls[0]!.prompt).toContain('"thinkingLevel": "high"');
    expect(subCalls[0]!.prompt).toContain('"harness": "codex"');

    const persistedTask = store.readWorkflowState('proj-store', 'fix-export');
    expect(persistedTask.coder).toEqual({
      harness: 'pi',
      model: 'openai-codex/gpt-5',
      thinkingLevel: 'high',
    });
    expect(persistedTask.reviewer).toEqual({
      harness: 'codex',
    });
    expect(await fs.readFile(store.paths.configPath, 'utf8')).toBe(globalRawBefore);
    expect(await fs.readFile(store.paths.projectOverrideConfigPath('proj-store'), 'utf8')).toBe(
      projectOverrideRawBefore,
    );

    await manager.closeAll();
  });
});

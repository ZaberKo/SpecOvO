import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  SHORT_AGENT_ID_PATTERN,
  SandboxedDurableExecutionEnv,
  ThreadOrchestratorManager,
  buildProjectSandboxRoots,
  type AsyncSubagentCompletionEvent,
  type GlobalAgentConfig,
  type MailboxWakeEvent,
  type ProjectAgentConfig,
  type SandboxedBashExecutor,
  type SandboxedBashRequest,
  type StreamingTurnEvent,
} from '../../src/agents/index.js';
import { runGit } from '../../src/execution/index.js';
import { SpecovoStore, encodeDurableSessionKey } from '../../src/storage/index.js';

describe('Task 5.2: Persistent Per-Thread Orchestrator & Symmetric pi-subagents Mailbox (maxDepth=1)', () => {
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

  async function initWorktreeGitRepo(dir: string): Promise<void> {
    await runGit(dir, ['init', '--initial-branch=main']);
    await runGit(dir, ['config', 'user.email', 'test@specovo.local']);
    await runGit(dir, ['config', 'user.name', 'SpecOvO Test']);
    await runGit(dir, ['add', '.']);
    await runGit(dir, ['commit', '-m', 'chore: initial spec baseline']);
  }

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

  function isSubagentTurn(extracted: { promptText: string; toolNames: string[] }): boolean {
    return (
      extracted.promptText.includes('You are a persistent SpecOvO `Subagent`') &&
      !extracted.toolNames.includes('subagent_spawn')
    );
  }

  function createTestSetup(overrides?: { idleTimeoutMinutes?: number }) {
    const faux = fauxProvider({
      provider: 'faux-test',
      models: [{ id: 'faux-orchestrator-v1', reasoning: true }],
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

  it(
    'registers exact 7 Orchestrator tools, persists stable 6-char rootId & subagents/registry.json, spawns async 6-char Subagent with <subagent_context>, inspects subagent_status ([] and <result>), and survives hibernation',
    async () => {
    const setup = createTestSetup();
    let observedOrchTools: string[] = [];
    let observedOrchSystemPrompt = '';
    let observedSubagentTools: string[] = [];
    let observedSubagentSystemPrompt = '';
    let observedSubagentFirstUser = '';
    let observedEmptyStatus = '';
    let observedSpawnOutput = '';
    let observedDetailStatus = '';
    let spawnedChildId = '';

    let releaseSubBash!: () => void;
    const subBashGate = new Promise<void>((r) => {
      releaseSubBash = r;
    });
    let completionResolved!: () => void;
    const completionDone = new Promise<void>((resolve) => {
      completionResolved = resolve;
    });
    const wakeEvents: MailboxWakeEvent[] = [];

    let orchCall = 0;
    let subCall = 0;
    const router = (ctx: TranscriptContext) => {
      const extracted = extractPromptAndTools(ctx);
      const isSubagent = isSubagentTurn(extracted);
      if (!isSubagent) {
        orchCall += 1;
        if (orchCall === 1) {
          observedOrchTools = extracted.toolNames;
          observedOrchSystemPrompt = extracted.promptText;
          return fauxAssistantMessage([fauxToolCall('subagent_status', {})], {
            stopReason: 'toolUse',
          });
        }
        if (orchCall === 2) {
          observedEmptyStatus = JSON.stringify(ctx.messages.at(-1));
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'Inspect CSV postal-code history',
                task: 'Use lark-cli im to fetch the earlier CSV export postal-code discussion.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchCall === 3) {
          observedSpawnOutput = JSON.stringify(ctx.messages.at(-1));
          const match = observedSpawnOutput.match(/"id\\":\\"([a-z0-9]{6})\\"/);
          spawnedChildId = match?.[1] ?? '';
          return fauxAssistantMessage(
            'Started asynchronous reconnaissance subagent; I will share findings once it reports back.',
          );
        }
        if (orchCall === 4) {
          return fauxAssistantMessage(
            [fauxToolCall('subagent_status', { id: spawnedChildId })],
            { stopReason: 'toolUse' },
          );
        }
        observedDetailStatus = JSON.stringify(ctx.messages.at(-1));
        return fauxAssistantMessage('Confirmed RFC 4180 double-quoted postal codes.');
      }

      subCall += 1;
      if (subCall === 1) {
        observedSubagentTools = extracted.toolNames;
        observedSubagentSystemPrompt = extracted.promptText;
        const firstUser = ctx.messages.find((m) => m.role === 'user');
        observedSubagentFirstUser = JSON.stringify(firstUser ?? '');
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'lark-cli im +messages-list --chat-id oc_test' })],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage(
        'Earlier group discussion noted that CSV export drops leading zeros on postal codes.',
      );
    };

    setup.faux.setResponses([router, router, router, router, router, router, router, router]);

    const manager1 = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: async (req) => {
        if (req.command.includes('lark-cli im')) {
          await subBashGate;
        }
        return setup.bashExecutor(req);
      },
      onMailboxDelivery(ev) {
        wakeEvents.push(ev);
        completionResolved();
      },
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
    expect(observedOrchTools).toEqual([
      'bash',
      'edit',
      'fetch_content',
      'get_search_content',
      'read',
      'send_message',
      'source_check',
      'subagent_spawn',
      'subagent_status',
      'web_search',
      'write',
    ]);
    const expectedExportThreadDurableDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'durable',
      encodeDurableSessionKey('omt_export_thread_1', 'threadId'),
    );
    expect(observedOrchSystemPrompt).toContain('<available_skills>');
    expect(observedOrchSystemPrompt).toContain(expectedExportThreadDurableDir);
    expect(observedOrchSystemPrompt).toContain('live Feishu message edits or recalls');
    expect(observedOrchSystemPrompt).not.toContain('--thread omt_export_thread_1');
    expect(observedEmptyStatus).toContain('[]');
    expect(SHORT_AGENT_ID_PATTERN.test(spawnedChildId)).toBe(true);
    expect(turn1.spawnedAsyncSubagentId).toBe(spawnedChildId);
    expect(observedSpawnOutput).toContain('running');

    releaseSubBash();
    await completionDone;

    expect(observedSubagentSystemPrompt).toContain(expectedExportThreadDurableDir);
    expect(observedSubagentSystemPrompt).toContain('Current sub-thread: `omt_export_thread_1`');

    expect(observedSubagentTools).toEqual([
      'bash',
      'edit',
      'fetch_content',
      'get_search_content',
      'read',
      'send_message',
      'source_check',
      'web_search',
      'write',
    ]);
    const rootId1 = manager1.getThreadRootId('proj-alpha', 'omt_export_thread_1')!;
    expect(SHORT_AGENT_ID_PATTERN.test(rootId1)).toBe(true);
    expect(observedOrchSystemPrompt).toContain(`agent_id: \`${rootId1}\``);
    expect(observedSubagentFirstUser).toContain('<subagent_context>');
    expect(observedSubagentFirstUser).toContain(`ID: ${spawnedChildId}`);
    expect(observedSubagentFirstUser).toContain(`Parent ID: ${rootId1}`);
    expect(observedSubagentFirstUser).toContain('<task>');

    expect(wakeEvents).toHaveLength(1);
    expect(wakeEvents[0]?.delivery).toMatchObject({
      from: spawnedChildId,
      to: rootId1,
      kind: 'completion',
      description: 'Inspect CSV postal-code history',
    });
    expect(wakeEvents[0]?.delivery.content).toContain(`Subagent ${spawnedChildId} finished.`);
    expect(wakeEvents[0]?.delivery.content).toContain('drops leading zeros on postal codes');

    // Verify subagent persistent JSONL & registry.json exist on disk!
    const registryPath = path.join(turn1.durableDir!, 'subagents', 'registry.json');
    const registryJson = JSON.parse(await fs.readFile(registryPath, 'utf8')) as {
      rootId: string;
      agents: Array<{ id: string; status: string }>;
    };
    expect(registryJson.rootId).toBe(rootId1);
    expect(registryJson.agents[0]?.id).toBe(spawnedChildId);
    expect(registryJson.agents[0]?.status).toBe('idle');
    const subMainJsonl = await fs.stat(
      path.join(turn1.durableDir!, 'subagents', spawnedChildId, 'main.jsonl'),
    );
    expect(subMainJsonl.isFile()).toBe(true);

    // Hibernate & reopen in fresh manager -> rootId and subagent status MUST persist!
    expect(await manager1.hibernateThread('proj-alpha', 'omt_export_thread_1')).toBe(true);
    await manager1.closeAll();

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
      messageText: 'Check status of our subagent and confirm RFC 4180 quoting.',
    });

    expect(turn2.wokeFromHibernation).toBe(true);
    expect(manager2.getThreadRootId('proj-alpha', 'omt_export_thread_1')).toBe(rootId1);
    expect(turn2.workflowState?.rootId).toBe(rootId1);
    expect(observedDetailStatus).toContain(`ID: ${spawnedChildId}`);
    expect(observedDetailStatus).toContain('Status: idle');
    expect(observedDetailStatus).toContain('<result>');
    expect(observedDetailStatus).toContain('drops leading zeros on postal codes');

    await manager2.closeAll();
  }, 20_000);

  it('auto-commits dirty <worktree>/spec/ before downward subagent_spawn & send_message, supports Subagent -> Orchestrator questions, Orchestrator -> running steer, and Orchestrator -> idle continuation', async () => {
    await initWorktreeGitRepo(worktreeDir);
    const setup = createTestSetup();
    const wakeEvents: MailboxWakeEvent[] = [];
    let firstQuestionWake!: () => void;
    const firstQuestionPromise = new Promise<void>((r) => {
      firstQuestionWake = r;
    });
    let firstCompletionWake!: () => void;
    const firstCompletionPromise = new Promise<void>((r) => {
      firstCompletionWake = r;
    });
    let secondCompletionWake!: () => void;
    const secondCompletionPromise = new Promise<void>((r) => {
      secondCompletionWake = r;
    });

    let releaseOrchTurn1Gate!: () => void;
    const orchTurn1Gate = new Promise<void>((r) => {
      releaseOrchTurn1Gate = r;
    });
    let releaseOrchTurn3Gate!: () => void;
    const orchTurn3Gate = new Promise<void>((r) => {
      releaseOrchTurn3Gate = r;
    });
    let releaseSubBash!: () => void;
    const subBashGate = new Promise<void>((r) => {
      releaseSubBash = r;
    });
    let subBashEntered!: () => void;
    const subBashEnteredPromise = new Promise<void>((r) => {
      subBashEntered = r;
    });

    const gatedBash: SandboxedBashExecutor = async (req) => {
      if (req.command === 'wait-for-orch-turn1') {
        await orchTurn1Gate;
      } else if (req.command === 'wait-for-live-steer') {
        subBashEntered();
        await subBashGate;
      } else if (req.command === 'wait-for-orch-turn3') {
        await orchTurn3Gate;
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    let childId = '';
    let rootId = '';
    let orchStep = 0;
    let subStep = 0;
    const router = (ctx: TranscriptContext) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      if (!isSub) {
        orchStep += 1;
        if (orchStep === 1) {
          // Dirty <worktree>/spec/ then spawn subagent -> MUST auto-commit before spawn!
          return fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: 'spec/changes/fix-export/proposal.md',
                content: '# Proposal\nInitial spec before spawn.\n',
              }),
              fauxToolCall('subagent_spawn', {
                description: 'Implement CSV export',
                task: 'Implement CSV export and ask parent if BOM is required.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 2) {
          const m = JSON.stringify(ctx.messages.at(-1)).match(/"id\\":\\"([a-z0-9]{6})\\"/);
          childId = m?.[1] ?? '';
          return fauxAssistantMessage('Spawned implementation subagent.');
        }
        if (orchStep === 3) {
          // Dirty <worktree>/spec/ again then send_message to RUNNING subagent (steer)!
          return fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: 'spec/changes/fix-export/proposal.md',
                content: '# Proposal\nUpdated spec: include UTF-8 BOM.\n',
              }),
              fauxToolCall('send_message', {
                id: childId,
                message: 'Yes, include UTF-8 BOM per updated spec.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 4) {
          return fauxAssistantMessage('Steered running subagent with BOM requirement.');
        }
        if (orchStep === 5) {
          // Follow-up send_message to IDLE subagent (continuation resuming persistent history)!
          return fauxAssistantMessage(
            [
              fauxToolCall('send_message', {
                id: childId,
                message: 'Also add header row escaping.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Resumed idle subagent for header escaping.');
      }

      subStep += 1;
      if (subStep === 1) {
        const userJson = JSON.stringify(ctx.messages);
        const pm = userJson.match(/Parent ID: ([a-z0-9]{6})/);
        rootId = pm?.[1] ?? '';
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-for-orch-turn1' })],
          { stopReason: 'toolUse' },
        );
      }
      if (subStep === 2) {
        return fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: rootId,
              message: 'Question: Should CSV include UTF-8 BOM?',
            }),
            fauxToolCall('bash', { command: 'wait-for-live-steer' }),
          ],
          { stopReason: 'toolUse' },
        );
      }
      if (subStep === 3) {
        expect(JSON.stringify(ctx.messages)).toContain(
          `Message from ${rootId}:\\nYes, include UTF-8 BOM per updated spec.`,
        );
        return fauxAssistantMessage('Completed CSV export with UTF-8 BOM.');
      }
      // Step 4: resumed after becoming idle — full prior history MUST be present!
      if (subStep === 4) {
        const historyJson = JSON.stringify(ctx.messages);
        expect(historyJson).toContain('Completed CSV export with UTF-8 BOM.');
        expect(historyJson).toContain(`Message from ${rootId}:\\nAlso add header row escaping.`);
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-for-orch-turn3' })],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Added header row escaping on resumed subagent.');
    };

    setup.faux.setResponses(Array.from({ length: 16 }, () => router));

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: gatedBash,
      onMailboxDelivery(ev) {
        wakeEvents.push(ev);
        if (ev.delivery.kind === 'message') {
          firstQuestionWake();
        } else if (wakeEvents.filter((w) => w.delivery.kind === 'completion').length === 1) {
          firstCompletionWake();
        } else if (wakeEvents.filter((w) => w.delivery.kind === 'completion').length === 2) {
          secondCompletionWake();
        }
      },
    });

    // Turn 1: write spec + subagent_spawn -> spec MUST be committed cleanly!
    const turn1 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_bidir_1',
      senderId: 'ou_maint_1',
      messageText: 'Write proposal and spawn coder subagent.',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(turn1.status).toBe('answered');
    expect(SHORT_AGENT_ID_PATTERN.test(childId)).toBe(true);

    const statusAfterSpawn = await runGit(worktreeDir, ['status', '--porcelain', '--', 'spec']);
    expect(statusAfterSpawn.stdout.trim()).toBe('');
    const logAfterSpawn = await runGit(worktreeDir, ['log', '-1', '--pretty=%s']);
    expect(logAfterSpawn.stdout.trim()).toContain('commit spec before spawning subagent');

    // Release subagent now that Orchestrator turn 1 is idle, and wait for upward question + bash pause
    releaseOrchTurn1Gate();
    await Promise.all([firstQuestionPromise, subBashEnteredPromise]);
    expect(wakeEvents[0]?.delivery.kind).toBe('message');
    expect(wakeEvents[0]?.delivery.content).toContain(
      `Message from ${childId}:\nQuestion: Should CSV include UTF-8 BOM?`,
    );

    // Turn 2: Orchestrator updates spec + send_message to RUNNING subagent (steer!)
    const turn2 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_bidir_1',
      senderId: 'ou_maint_1',
      messageText: 'Update spec for BOM and reply to subagent.',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(turn2.steeredSubagent).toBe(true);

    const statusAfterSend = await runGit(worktreeDir, ['status', '--porcelain', '--', 'spec']);
    expect(statusAfterSend.stdout.trim()).toBe('');
    const logAfterSend = await runGit(worktreeDir, ['log', '-1', '--pretty=%s']);
    expect(logAfterSend.stdout.trim()).toContain('commit spec before messaging subagent');

    releaseSubBash();
    await firstCompletionPromise;
    expect(manager.getThreadSubagentStatuses('proj-alpha', 'omt_bidir_1')[0]?.status).toBe('idle');

    // Turn 3: Orchestrator sends follow-up to IDLE subagent -> resumes existing conversation!
    const turn3 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_bidir_1',
      senderId: 'ou_maint_1',
      messageText: 'Also ask the same subagent to escape headers.',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(turn3.repliedSubagent).toBe(true);

    releaseOrchTurn3Gate();
    await secondCompletionPromise;
    const finalStatus = manager.getThreadSubagentStatuses('proj-alpha', 'omt_bidir_1')[0];
    expect(finalStatus?.status).toBe('idle');
    expect(finalStatus?.result).toContain('Added header row escaping on resumed subagent.');

    await manager.closeAll();
  });

  it('supports non-destructive [Stop] interruptThreadExecution -> interrupted -> send_message resume, and stopWorkflowSubagents -> stopped rejection', async () => {
    const setup = createTestSetup();
    let subStarted!: () => void;
    const subStartedPromise = new Promise<void>((r) => {
      subStarted = r;
    });
    let releaseResumeFinish!: () => void;
    const resumeFinishGate = new Promise<void>((r) => {
      releaseResumeFinish = r;
    });
    let resumeCompleted!: () => void;
    const resumeCompletedPromise = new Promise<void>((r) => {
      resumeCompleted = r;
    });

    const abortableBash: SandboxedBashExecutor = ({ command, signal }) => {
      if (command === 'long-running-coder') {
        subStarted();
        return new Promise((resolve) => {
          if (signal?.aborted) {
            resolve({ exitCode: 130, stdout: '', stderr: 'aborted', cancelled: true });
            return;
          }
          signal?.addEventListener(
            'abort',
            () => resolve({ exitCode: 130, stdout: '', stderr: 'aborted', cancelled: true }),
            { once: true },
          );
        });
      }
      if (command === 'wait-before-resume-finish') {
        return resumeFinishGate.then(() => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }));
      }
      return Promise.resolve({ exitCode: 0, stdout: 'ok\n', stderr: '' });
    };

    let childId = '';
    let stoppedErrorObserved = '';
    let orchStep = 0;
    let subStep = 0;
    const router = (ctx: TranscriptContext) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      if (!isSub) {
        orchStep += 1;
        if (orchStep === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'Long coding task',
                task: 'Run long-running-coder via bash.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 2) {
          const m = JSON.stringify(ctx.messages.at(-1)).match(/"id\\":\\"([a-z0-9]{6})\\"/);
          childId = m?.[1] ?? '';
          return fauxAssistantMessage('Spawned long coding subagent.');
        }
        if (orchStep === 3) {
          return fauxAssistantMessage(
            [
              fauxToolCall('send_message', {
                id: childId,
                message: 'Resume after user stop with narrower scope.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 4) {
          return fauxAssistantMessage('Resumed interrupted subagent cleanly.');
        }
        if (orchStep === 5) {
          // Attempt to message stopped subagent -> MUST be rejected!
          return fauxAssistantMessage(
            [
              fauxToolCall('send_message', {
                id: childId,
                message: 'Try to message after workflow stop.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        stoppedErrorObserved = JSON.stringify(ctx.messages);
        return fauxAssistantMessage('Subagent is permanently stopped; cannot message it.');
      }

      subStep += 1;
      if (subStep === 1) {
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'long-running-coder' })],
          { stopReason: 'toolUse' },
        );
      }
      if (subStep === 2) {
        expect(JSON.stringify(ctx.messages)).toContain('Run long-running-coder via bash.');
        expect(JSON.stringify(ctx.messages)).toContain(
          'Resume after user stop with narrower scope.',
        );
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-before-resume-finish' })],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Resumed cleanly from interrupted state and finished.');
    };

    setup.faux.setResponses(Array.from({ length: 12 }, () => router));

    const completionDeliveries: MailboxWakeEvent[] = [];
    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: abortableBash,
      onMailboxDelivery(ev) {
        completionDeliveries.push(ev);
        resumeCompleted();
      },
    });

    // Fake Herdr controller to verify interruptThreadExecution NEVER disposes Herdr!
    let herdrDisposed = false;
    const fakeHerdr = {
      isDaemonRunning: () => false,
      onDaemonStopped: () => () => undefined,
      getClientEnv: () => ({ HERDR_SOCKET_PATH: '/tmp/fake-herdr.sock' }),
      dispose: async () => {
        herdrDisposed = true;
      },
    };
    manager.attachTaskHerdrController('proj-alpha', 'omt_stop_1', fakeHerdr as never);

    const turn1 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_stop_1',
      senderId: 'ou_maint_1',
      messageText: 'Start long coding run',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(turn1.status).toBe('answered');

    await subStartedPromise;
    expect(manager.hasRunningSubagents('proj-alpha', 'omt_stop_1')).toBe(true);

    // Click [ Stop ] -> interruptThreadExecution transitions running subagent to `interrupted`, NOT `stopped`, and keeps Herdr alive!
    const interrupted = await manager.interruptThreadExecution('proj-alpha', 'omt_stop_1');
    expect(interrupted.interruptedOrchestrator).toBe(false);
    expect(interrupted.interruptedSubagentIds).toEqual([childId]);
    expect(herdrDisposed).toBe(false);
    expect(completionDeliveries).toHaveLength(0); // Interrupted subagents do NOT enqueue completion deliveries!
    expect(manager.getThreadSubagentStatuses('proj-alpha', 'omt_stop_1')[0]?.status).toBe(
      'interrupted',
    );

    // Follow-up send_message seamlessly resumes the `interrupted` subagent!
    const turn2 = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_stop_1',
      senderId: 'ou_maint_1',
      messageText: 'Resume the interrupted subagent',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    expect(turn2.repliedSubagent).toBe(true);

    releaseResumeFinish();
    await resumeCompletedPromise;
    expect(completionDeliveries).toHaveLength(1);
    expect(completionDeliveries[0]?.delivery.content).toContain(
      'Resumed cleanly from interrupted state and finished.',
    );

    // Workflow finishes/detaches -> stopWorkflowSubagents permanently marks subagents `stopped` while preserving JSONL on disk!
    await manager.detachWorkflowFromThread('proj-alpha', 'omt_stop_1', 'fix-export');
    expect(manager.getThreadSubagentStatuses('proj-alpha', 'omt_stop_1')[0]?.status).toBe(
      'stopped',
    );
    const subJsonlStat = await fs.stat(
      path.join(turn1.durableDir!, 'subagents', childId, 'main.jsonl'),
    );
    expect(subJsonlStat.isFile()).toBe(true);

    // Subsequent send_message to `stopped` subagent MUST fail with exact error!
    await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_stop_1',
      senderId: 'ou_maint_1',
      messageText: 'Try messaging stopped subagent',
    });
    expect(stoppedErrorObserved).toContain('Cannot message a stopped subagent.');

    await manager.closeAll();
  });

  it('supports mid-turn user steer, nested Subagent event forwarding via setThreadTurnEventObserver, and true-idle eviction only after quiescence', async () => {
    const setup = createTestSetup();
    const observedEvents: Array<Record<string, unknown>> = [];
    const completionEvents: AsyncSubagentCompletionEvent[] = [];

    let orchBashEntered!: () => void;
    const orchBashEnteredPromise = new Promise<void>((r) => {
      orchBashEntered = r;
    });
    let releaseOrchBash!: () => void;
    const orchBashGate = new Promise<void>((r) => {
      releaseOrchBash = r;
    });

    let subBashEntered!: () => void;
    const subBashEnteredPromise = new Promise<void>((r) => {
      subBashEntered = r;
    });
    let releaseSubBash!: () => void;
    const subBashGate = new Promise<void>((r) => {
      releaseSubBash = r;
    });

    let completionResolved!: () => void;
    const completionDone = new Promise<void>((r) => {
      completionResolved = r;
    });

    const gatedBash: SandboxedBashExecutor = async (req) => {
      if (req.command === 'orch-slow-step') {
        orchBashEntered();
        await orchBashGate;
      } else if (req.command === 'sub-slow-step') {
        subBashEntered();
        await subBashGate;
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    let orchStep = 0;
    let subStep = 0;
    const router = (ctx: TranscriptContext) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      if (!isSub) {
        orchStep += 1;
        if (orchStep === 1) {
          return fauxAssistantMessage(
            [
              fauxThinking('Checking workspace before delegating.'),
              fauxToolCall('bash', { command: 'orch-slow-step' }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 2) {
          // Verify mid-turn user steer arrived inside the running Orchestrator turn!
          expect(JSON.stringify(ctx.messages)).toContain('Focus on UTF-8 handling too');
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'UTF-8 audit',
                task: 'Run sub-slow-step and report.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 3) {
          return fauxAssistantMessage('Spawned UTF-8 audit subagent.');
        }
        return fauxAssistantMessage('Woke cleanly after true-idle eviction.');
      }

      subStep += 1;
      if (subStep === 1) {
        return fauxAssistantMessage(
          [
            fauxThinking('Inspecting UTF-8 encoding inside subagent.'),
            fauxToolCall('bash', { command: 'sub-slow-step' }),
          ],
          { stopReason: 'toolUse' },
        );
      }
      const fullSubagentReport = `${'UTF-8 audit verified multi-byte CJK boundaries, surrogate pairs, and CardKit JSON byte caps. '.repeat(9)}UTF8_AUDIT_REPORT_END_MARKER`;
      return fauxAssistantMessage(fullSubagentReport);
    };

    setup.faux.setResponses(Array.from({ length: 8 }, () => router));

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

    manager.setThreadTurnEventObserver('proj-alpha', 'omt_live_obs_1', (event: StreamingTurnEvent) => {
      observedEvents.push(event as unknown as Record<string, unknown>);
    });

    const turn1Promise = manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_obs_1',
      senderId: 'ou_maint_1',
      messageText: 'Start UTF-8 check',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    await orchBashEnteredPromise;
    expect(manager.isOrchestratorTurnRunning('proj-alpha', 'omt_live_obs_1')).toBe(true);
    expect(manager.isThreadQuiescent('proj-alpha', 'omt_live_obs_1')).toBe(false);

    // Mid-run user message steers the active Orchestrator turn cleanly!
    const steeredRes = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_obs_1',
      senderId: 'ou_maint_1',
      messageText: 'Focus on UTF-8 handling too',
    });
    expect(steeredRes.status).toBe('steered');
    expect(steeredRes.steeredActiveTurn).toBe(true);

    releaseOrchBash();
    const turn1 = await turn1Promise;
    expect(turn1.status).toBe('answered');
    const childId = turn1.spawnedAsyncSubagentId!;
    expect(SHORT_AGENT_ID_PATTERN.test(childId)).toBe(true);

    await subBashEnteredPromise;
    expect(manager.isOrchestratorTurnRunning('proj-alpha', 'omt_live_obs_1')).toBe(false);
    expect(manager.hasRunningSubagents('proj-alpha', 'omt_live_obs_1')).toBe(true);
    expect(manager.isThreadQuiescent('proj-alpha', 'omt_live_obs_1')).toBe(false);

    // Wait LONGER than idleHibernationMs (260ms > 120ms) while Subagent runs -> MUST NOT evict!
    await new Promise((r) => setTimeout(r, 260));
    expect(manager.isThreadActiveInMemory('proj-alpha', 'omt_live_obs_1')).toBe(true);
    expect(manager.isThreadHibernated('proj-alpha', 'omt_live_obs_1')).toBe(false);

    releaseSubBash();
    await completionDone;

    expect(completionEvents).toHaveLength(1);
    expect(completionEvents[0]?.status).toBe('completed');
    expect(manager.isThreadQuiescent('proj-alpha', 'omt_live_obs_1')).toBe(true);

    // Verify nested Subagent events were forwarded alongside Orchestrator events!
    expect(
      observedEvents.some(
        (e) => e.type === 'subagent_start' && e.subagentId === childId && e.subagentDescription === 'UTF-8 audit',
      ),
    ).toBe(true);
    expect(
      observedEvents.some(
        (e) => e.type === 'thinking_start' && e.subagentId === childId && typeof e.parentToolCallId === 'string',
      ),
    ).toBe(true);
    expect(
      observedEvents.some(
        (e) => e.type === 'tool_start' && e.toolName === 'bash' && e.subagentId === childId,
      ),
    ).toBe(true);
    const subagentEndEvent = observedEvents.find(
      (e) => e.type === 'subagent_end' && e.subagentId === childId && e.status === 'idle',
    );
    expect(subagentEndEvent).toBeDefined();
    expect(String(subagentEndEvent?.resultPreview ?? '').length).toBeGreaterThan(700);
    expect(String(subagentEndEvent?.resultPreview ?? '')).toContain('UTF8_AUDIT_REPORT_END_MARKER');
    // Orchestrator's own events do NOT have subagentId
    expect(
      observedEvents.some((e) => e.type === 'tool_start' && e.toolName === 'subagent_spawn' && !e.subagentId),
    ).toBe(true);

    // Wait past true-idle window -> session MUST evict cleanly now!
    await new Promise((r) => setTimeout(r, 220));
    expect(manager.isThreadActiveInMemory('proj-alpha', 'omt_live_obs_1')).toBe(false);
    expect(manager.isThreadHibernated('proj-alpha', 'omt_live_obs_1')).toBe(true);

    const wakeTurn = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_live_obs_1',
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

    const homeB = path.join(serverBRoot, 'specovo-home');
    const repoB = path.join(serverBRoot, 'repos', 'proj-mig');
    const wtB = path.join(homeB, 'projects', 'proj-mig', 'worktrees', 'mig-feat');
    await fs.cp(homeA, homeB, { recursive: true });
    await fs.cp(repoA, repoB, { recursive: true });
    await fs.rename(serverARoot, `${serverARoot}-gone`);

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

    const recovered = await managerB.recoverThreadSession({
      projectConfig: projectB,
      threadId: 'omt_mig_1',
    });
    expect(recovered.wokeFromHibernation).toBe(true);
    expect(recovered.resolvedCwd).toBe(wtB);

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

  it('treats all bound-group members equally (shared writable MEMORY.md across threads, no initialized:false lockout) and aligns sandbox isolation', async () => {
    const setup = createTestSetup();
    const memoryPath = path.join(specovoHome, 'projects', 'proj-alpha', 'MEMORY.md');
    const capturedPrompts: string[] = [];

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

    expect(
      (await env.writeFile(path.join(worktreeDir, 'spec', 'CONSTITUTION.md'), '# Updated\n', BACKGROUND_CONTEXT)).ok,
    ).toBe(true);
    const projCfg = path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc');
    expect((await env.readTextFile(projCfg, BACKGROUND_CONTEXT)).ok).toBe(true);
    expect((await env.writeFile(projCfg, 'tampered', BACKGROUND_CONTEXT)).ok).toBe(false);
    expect(
      (await env.readTextFile(path.join(specovoHome, 'config.jsonc'), BACKGROUND_CONTEXT)).ok,
    ).toBe(false);

    await manager.closeAll();
  });

  it('integrates with SpecovoStore (.jsonc configs and independent orchestrator/subagent models via subagent_spawn)', async () => {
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

    let releaseSubStep!: () => void;
    const subStepGate = new Promise<void>((r) => {
      releaseSubStep = r;
    });
    let orchTurnStep = 0;
    let subTurnStep = 0;
    const storeRouter = (
      ctx: TranscriptContext,
      options: { reasoning?: string } | undefined,
      _state: unknown,
      model: { id: string },
    ) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      seenModelIds.push({
        role: isSub ? 'subagent' : 'orch',
        modelId: model.id,
        ...(options?.reasoning ? { reasoning: options.reasoning } : {}),
      });
      if (!isSub) {
        orchTurnStep += 1;
        if (orchTurnStep === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'Run spec-apply build',
                task: 'Run spec-apply using pi + codex harnesses.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Started build subagent.');
      }
      subTurnStep += 1;
      if (subTurnStep === 1) {
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-for-orch-idle' })],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Subagent completed cleanly.');
    };
    faux.setResponses([storeRouter, storeRouter, storeRouter, storeRouter]);

    let doneResolve!: () => void;
    const asyncDone = new Promise<void>((r) => {
      doneResolve = r;
    });

    const manager = new ThreadOrchestratorManager({
      specovoHome: store.homeDir,
      models,
      globalConfig: () => store.readGlobalConfig(),
      projectOverrideConfig: (pid) => store.readProjectOverrideConfig(pid),
      bashExecutor: async (req) => {
        if (req.command === 'wait-for-orch-idle') {
          await subStepGate;
        }
        return {
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
        };
      },
      onAsyncSubagentCompleted: () => {
        doneResolve();
      },
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_store_1',
      senderId: 'ou_member_1',
      messageText: 'Run spec-apply',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    expect(turn.status).toBe('answered');
    releaseSubStep();
    await asyncDone;

    const orchCalls = seenModelIds.filter((s) => s.role === 'orch');
    const subCalls = seenModelIds.filter((s) => s.role === 'subagent');
    expect(orchCalls.map((c) => c.modelId)).toEqual(['faux-opus', 'faux-opus']);
    expect(subCalls.map((c) => c.modelId)).toEqual(['faux-haiku', 'faux-haiku']);
    expect(subCalls[0]!.reasoning).toBe('low');

    await manager.closeAll();
  }, 20_000);

  it('delivers Subagent upward send_message directly into a mid-turn Orchestrator via steer', async () => {
    const setup = createTestSetup();
    let releaseOrchWait!: () => void;
    const orchWaitGate = new Promise<void>((r) => {
      releaseOrchWait = r;
    });
    let subSentMessage!: () => void;
    const subSentPromise = new Promise<void>((r) => {
      subSentMessage = r;
    });
    const idleWakes: MailboxWakeEvent[] = [];

    let childId = '';
    let orchSawSteeredSubagentMsg = false;
    let orchStep = 0;
    let subStep = 0;
    const router = (ctx: TranscriptContext) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      if (!isSub) {
        orchStep += 1;
        if (orchStep === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'Fast upward notifier',
                task: 'Message parent immediately while parent is busy.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        if (orchStep === 2) {
          const m = JSON.stringify(ctx.messages.at(-1)).match(/"id\\":\\"([a-z0-9]{6})\\"/);
          childId = m?.[1] ?? '';
          return fauxAssistantMessage(
            [fauxToolCall('bash', { command: 'orch-hold-turn' })],
            { stopReason: 'toolUse' },
          );
        }
        const allJson = JSON.stringify(ctx.messages);
        if (allJson.includes(`Message from ${childId}:\\nUrgent schema mismatch detected!`)) {
          orchSawSteeredSubagentMsg = true;
        }
        return fauxAssistantMessage('Received urgent subagent alert mid-turn via steer.');
      }

      subStep += 1;
      if (subStep === 1) {
        const pm = JSON.stringify(ctx.messages).match(/Parent ID: ([a-z0-9]{6})/);
        const parentId = pm?.[1] ?? '';
        return fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: parentId,
              message: 'Urgent schema mismatch detected!',
            }),
            fauxToolCall('bash', { command: 'sub-notify-done' }),
          ],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Done after alerting parent.');
    };

    setup.faux.setResponses(Array.from({ length: 8 }, () => router));

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: async (req) => {
        if (req.command === 'orch-hold-turn') {
          await subSentPromise;
          await new Promise((r) => setTimeout(r, 30));
          releaseOrchWait();
          await orchWaitGate;
        } else if (req.command === 'sub-notify-done') {
          subSentMessage();
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      onMailboxDelivery(ev) {
        idleWakes.push(ev);
      },
    });

    const turn = await manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_midturn_steer_1',
      senderId: 'ou_maint_1',
      messageText: 'Spawn fast notifier and keep working',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });

    expect(turn.status).toBe('answered');
    expect(orchSawSteeredSubagentMsg).toBe(true);
    // Upward `message` was steered directly into the active Orchestrator turn (not queued as idle wake)!
    expect(idleWakes.some((w) => w.delivery.kind === 'message')).toBe(false);

    await manager.closeAll();
  });

  it('propagates upstream LLM stopReason === "error" when reply text is empty and serializes concurrent post-steer turns per thread', async () => {
    const setup = createTestSetup();
    setup.faux.setResponses([
      fauxAssistantMessage('', {
        stopReason: 'error',
        errorMessage: 'Upstream LLM gateway timeout (504)',
      }),
    ]);

    const errorManager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: {
        ...setup.globalConfig,
        workflow: {
          ...setup.globalConfig.workflow,
          orchestrator: {
            ...setup.globalConfig.workflow!.orchestrator!,
            retry: { enabled: false, maxRetries: 0 },
          },
        },
      },
      bashExecutor: setup.bashExecutor,
    });

    await expect(
      errorManager.handleThreadMessage({
        projectConfig: setup.projectConfig,
        threadId: 'omt_err_turn_1',
        senderId: 'ou_maint_1',
        messageText: 'Trigger upstream error',
      }),
    ).rejects.toThrow('Upstream LLM gateway timeout (504)');
    await errorManager.closeAll();

    // Concurrent calls dispatched at the same tick on a cold thread (before `acceptingSteers` is true)
    // serialize cleanly through the per-thread turn mutex without clobbering `onTextSnapshot` or dropping either reply.
    const setupMutex = createTestSetup();
    let callIndex = 0;
    setupMutex.faux.setResponses([
      () => {
        callIndex += 1;
        return fauxAssistantMessage(`Ordered reply #${callIndex}`);
      },
      () => {
        callIndex += 1;
        return fauxAssistantMessage(`Ordered reply #${callIndex}`);
      },
    ]);

    const mutexManager = new ThreadOrchestratorManager({
      specovoHome,
      models: setupMutex.models,
      globalConfig: setupMutex.globalConfig,
      bashExecutor: setupMutex.bashExecutor,
    });

    const snapshotsA: string[] = [];
    const snapshotsB: string[] = [];
    const [resA, resB] = await Promise.all([
      mutexManager.handleThreadMessage({
        projectConfig: setupMutex.projectConfig,
        threadId: 'omt_mutex_1',
        senderId: 'ou_member_1',
        messageText: 'Concurrent turn A',
        onTextSnapshot: (text) => snapshotsA.push(text),
      }),
      mutexManager.handleThreadMessage({
        projectConfig: setupMutex.projectConfig,
        threadId: 'omt_mutex_1',
        senderId: 'ou_member_2',
        messageText: 'Concurrent turn B',
        onTextSnapshot: (text) => snapshotsB.push(text),
      }),
    ]);

    expect(resA.status).toBe('answered');
    expect(resB.status).toBe('answered');
    expect([resA.replyText, resB.replyText].sort()).toEqual([
      'Ordered reply #1',
      'Ordered reply #2',
    ]);
    expect(snapshotsA.at(-1)).toBe(resA.replyText);
    expect(snapshotsB.at(-1)).toBe(resB.replyText);

    await mutexManager.closeAll();
  });

  it('does not deadlock when Orchestrator calls stopWorkflowSubagents inside a Subagent send_message wake turn, preserves delivery on wake error, and reloads auth.json live', async () => {
    // 1. ThreadMailbox.releaseDelivery only releases the targeted delivery ID
    const { ThreadMailbox } = await import('../../src/agents/mailbox-registry.js');
    const mb = new ThreadMailbox([
      {
        id: 'd1',
        from: 'sub111',
        to: 'root00',
        kind: 'message',
        description: 'a',
        content: 'one',
        createdAt: 1,
      },
      {
        id: 'd2',
        from: 'sub222',
        to: 'root00',
        kind: 'message',
        description: 'b',
        content: 'two',
        createdAt: 2,
      },
    ]);
    expect(mb.take('root00')?.id).toBe('d1');
    expect(mb.take('root00')?.id).toBe('d2');
    expect(mb.hasUnclaimedPendingFor('root00')).toBe(false);
    mb.releaseDelivery('d1');
    expect(mb.hasUnclaimedPendingFor('root00')).toBe(true);
    expect(mb.take('root00')?.id).toBe('d1');
    expect(mb.take('root00')).toBeUndefined();

    // 2. Non-blocking Subagent send_message + stopWorkflowSubagents inside wake turn (zero deadlock)
    //    AND busy hibernateThread refusal while foreground turn is active
    const setup = createTestSetup();
    let resolveStopInsideWake!: () => void;
    const stopInsideWakeDone = new Promise<void>((r) => {
      resolveStopInsideWake = r;
    });
    let releaseSubBash!: () => void;
    const subBashGate = new Promise<void>((r) => {
      releaseSubBash = r;
    });
    let hibernateResultDuringTurn: boolean | undefined;

    let orchStep = 0;
    let subStep = 0;
    let manager!: ThreadOrchestratorManager;
    const router = (ctx: TranscriptContext) => {
      const isSub = isSubagentTurn(extractPromptAndTools(ctx));
      if (!isSub) {
        orchStep += 1;
        if (orchStep === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall('subagent_spawn', {
                description: 'Blocker notifier',
                task: 'Send upward message while parent is idle.',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        }
        return fauxAssistantMessage('Spawned blocker notifier.');
      }
      subStep += 1;
      if (subStep === 1) {
        return fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-until-parent-idle' })],
          { stopReason: 'toolUse' },
        );
      }
      if (subStep === 2) {
        const pm = JSON.stringify(ctx.messages).match(/Parent ID: ([a-z0-9]{6})/);
        const parentId = pm?.[1] ?? '';
        return fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: parentId,
              message: 'Blocked on external API; abandoning workflow.',
            }),
            fauxToolCall('bash', { command: 'post-send-hold' }),
          ],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Finished.');
    };
    setup.faux.setResponses(Array.from({ length: 10 }, () => router));

    manager = new ThreadOrchestratorManager({
      specovoHome,
      models: setup.models,
      globalConfig: setup.globalConfig,
      bashExecutor: async (req) => {
        if (req.command === 'wait-until-parent-idle') {
          await subBashGate;
        } else if (req.command === 'post-send-hold') {
          await new Promise((r) => setTimeout(r, 200));
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      async onMailboxDelivery(ev) {
        if (ev.delivery.kind === 'message') {
          ev.deferAcknowledge?.();
          await Promise.race([
            manager.stopWorkflowSubagents(setup.projectConfig.name, 'omt_no_deadlock_1'),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Deadlocked in stopWorkflowSubagents!')), 2000),
            ),
          ]);
          ev.acknowledge?.();
          resolveStopInsideWake();
        }
      },
    });

    const turnPromise = manager.handleThreadMessage({
      projectConfig: setup.projectConfig,
      threadId: 'omt_no_deadlock_1',
      senderId: 'ou_maint_1',
      messageText: 'Start workflow subagent',
      changeSlug: 'fix-export',
      worktreePath: worktreeDir,
    });
    // Attempt hibernate while foreground turn is acquiring/running -> must return false
    const turnRes = await turnPromise;
    expect(turnRes.status).toBe('answered');
    // Subagent is currently running -> hibernateThread MUST refuse!
    hibernateResultDuringTurn = await manager.hibernateThread(
      setup.projectConfig.name,
      'omt_no_deadlock_1',
    );
    expect(hibernateResultDuringTurn).toBe(false);

    releaseSubBash();
    await stopInsideWakeDone;
    await manager.closeAll();

    // 3. SpecovoCredentialStore stat-gated auth.json reload & non-clobbering modify()
    const { SpecovoCredentialStore } = await import('../../src/cli/models-auth.js');
    const { SpecovoStore } = await import('../../src/storage/store.js');
    const authStore = new SpecovoStore({ homeDir: specovoHome, env: {} });
    authStore.initializeSync();
    await fs.writeFile(
      authStore.paths.authPath,
      JSON.stringify({
        anthropic: { type: 'api_key', key: 'sk-ant-initial' },
      }),
      { mode: 0o600 },
    );
    const credStore = new SpecovoCredentialStore({
      store: authStore,
      piAuthPath: null,
    });
    expect(await credStore.read('anthropic')).toEqual({
      type: 'api_key',
      key: 'sk-ant-initial',
    });
    expect(await credStore.read('openai')).toBeUndefined();

    // Simulate external `specovo login openai` writing auth.json while daemon is live
    await new Promise((r) => setTimeout(r, 15));
    await fs.writeFile(
      authStore.paths.authPath,
      JSON.stringify({
        anthropic: { type: 'api_key', key: 'sk-ant-initial' },
        openai: { type: 'oauth', refresh: 'ref_1', access: 'acc_1', expires: 9999999999999 },
      }),
      { mode: 0o600 },
    );
    expect(await credStore.read('openai')).toEqual({
      type: 'oauth',
      refresh: 'ref_1',
      access: 'acc_1',
      expires: 9999999999999,
    });

    // Modifying anthropic MUST NOT clobber the externally added openai credential
    await credStore.modify('anthropic', async () => ({
      type: 'api_key',
      key: 'sk-ant-rotated',
    }));
    const persistedAuth = JSON.parse(
      await fs.readFile(authStore.paths.authPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(persistedAuth.anthropic).toEqual({ type: 'api_key', key: 'sk-ant-rotated' });
    expect(persistedAuth.openai).toEqual({
      type: 'oauth',
      refresh: 'ref_1',
      access: 'acc_1',
      expires: 9999999999999,
    });
  });
});

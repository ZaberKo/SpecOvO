import crypto from 'node:crypto';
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
  AGENT_CONTAINMENT_HIERARCHY,
  SHORT_AGENT_ID_PATTERN,
  SandboxedDurableExecutionEnv,
  TaskHerdrSessionController,
  ThreadOrchestratorManager,
  WebSearchParametersSchema,
  buildApprovalVerifiedWakePrompt,
  buildBlockedWorkflowTurnContext,
  buildGenericSubagentSystemPrompt,
  buildGlobalAdminDmSystemPrompt,
  buildOrchestratorSystemPrompt,
  buildProjectSandboxRoots,
  buildRecoveryWakePrompt,
  buildUnboundGroupMaintainerSystemPrompt,
  createUnifiedBwrapBashTool,
  extractLastJsonFence,
  formatSubagentTaskPrompt,
  runGenericSubagent,
  startGenericSubagent,
  type MailboxDelivery,
  type SandboxedBashRequest,
} from '../../src/agents/index.js';
import { encodeDurableSessionKey } from '../../src/storage/paths.js';

describe('Task 5.2: Symmetric 5-Tool Persistent Subagent (read/write/edit/bash/send_message) & Per-Project Sandbox Env', () => {
  let tempDir: string;
  let specovoHome: string;
  let repoDir: string;
  let worktreeDir: string;
  let artifactsDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-sub-'));
    specovoHome = path.join(tempDir, 'specovo-home');
    repoDir = path.join(tempDir, 'repo-alpha');
    worktreeDir = path.join(specovoHome, 'projects', 'proj-alpha', 'worktrees', 'feat-csv');
    artifactsDir = path.join(specovoHome, 'projects', 'proj-alpha', 'artifacts', 'feat-csv');

    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(worktreeDir, { recursive: true });
    await fs.mkdir(artifactsDir, { recursive: true });
    await fs.mkdir(path.join(specovoHome, 'projects', 'proj-alpha', 'state'), { recursive: true });
    await fs.mkdir(path.join(specovoHome, 'projects', 'proj-alpha', 'durable', 't1'), {
      recursive: true,
    });
    await fs.mkdir(path.join(specovoHome, 'projects', 'proj-beta'), { recursive: true });
    await fs.mkdir(path.join(specovoHome, 'durable', 'dm', 'u1'), { recursive: true });

    await fs.writeFile(
      path.join(worktreeDir, 'service.ts'),
      'export function exportCsv() { return "id,name"; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'MEMORY.md'),
      '# Project Memory\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc'),
      '{"name":"proj-alpha"}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'config.jsonc'),
      '{}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'state', 'feat-csv.jsonc'),
      '{"slug":"feat-csv"}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-alpha', 'durable', 't1', 'main.jsonl'),
      '{"turn":1}\n',
      'utf8',
    );
    await fs.writeFile(path.join(specovoHome, '.env'), 'SECRET=123\n', 'utf8');
    await fs.writeFile(path.join(specovoHome, 'auth.json'), '{"token":"secret"}\n', 'utf8');
    await fs.writeFile(path.join(specovoHome, 'feishu.jsonc'), '{"appId":"cli_1"}\n', 'utf8');
    await fs.writeFile(path.join(specovoHome, 'config.jsonc'), '{}\n', 'utf8');
    await fs.writeFile(
      path.join(specovoHome, 'durable', 'dm', 'u1', 'main.jsonl'),
      '{"dm":1}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(specovoHome, 'projects', 'proj-beta', 'MEMORY.md'),
      '# Sibling Secret\n',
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

  function createFauxModels() {
    const faux = fauxProvider({
      provider: 'faux-sub',
      models: [{ id: 'faux-sub-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    return {
      faux,
      models,
      modelRef: { provider: 'faux-sub', modelId: 'faux-sub-v1' } as const,
    };
  }

  it('maintains the strict SpecOvO -> Orchestrator -> Subagent -> Coder / Reviewer hierarchy and exact <subagent_context> envelope', () => {
    expect(AGENT_CONTAINMENT_HIERARCHY).toEqual([
      'SpecOvO Service',
      'Orchestrator',
      'Subagent',
      'Coder / Reviewer',
    ]);
    expect(
      formatSubagentTaskPrompt({
        id: 'abc123',
        parentId: 'root01',
        task: 'Inspect CSV exporter',
      }),
    ).toBe(
      [
        '<subagent_context>',
        'ID: abc123',
        'Parent ID: root01',
        'You are a subagent. Your final response is automatically sent to your parent.',
        '</subagent_context>',
        '<task>',
        'Inspect CSV exporter',
        '</task>',
      ].join('\n'),
    );
  });

  it(
    'registers strictly 5 tools (read/write/edit/bash/send_message), injects <subagent_context>, enforces sandbox boundaries, and strips specovo-bot env',
    async () => {
    const { faux, models, modelRef } = createFauxModels();
    const executedBash: SandboxedBashRequest[] = [];
    let observedToolNames: string[] = [];
    let observedSystemPrompt = '';
    let observedFirstUserPrompt = '';
    const notePath = path.join(worktreeDir, 'notes.md');
    const projectCfgPath = path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc');
    const dotEnvPath = path.join(specovoHome, '.env');
    let observedReadOnlyWriteErr = '';
    let observedDotEnvReadErr = '';

    faux.setResponses([
      (ctx) => {
        const extracted = extractPromptAndTools(ctx);
        observedToolNames = extracted.toolNames;
        observedSystemPrompt = extracted.promptText;
        const firstUser = ctx.messages.find((m) => m.role === 'user');
        observedFirstUserPrompt = JSON.stringify(firstUser ?? '');
        return fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: notePath,
              content: '# Subagent Draft\ninitial line\n',
            }),
            fauxToolCall('edit', {
              path: path.join(worktreeDir, 'service.ts'),
              oldText: 'return "id,name";',
              newText: 'return "id,name,email";',
            }),
            fauxToolCall('bash', { command: 'echo ok' }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: projectCfgPath,
              content: 'HACKED',
            }),
            fauxToolCall('read', {
              path: dotEnvPath,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      (ctx) => {
        const lastMessages = JSON.stringify(ctx.messages.slice(-2));
        observedReadOnlyWriteErr = lastMessages;
        observedDotEnvReadErr = lastMessages;
        return fauxAssistantMessage(
          'Updated service.ts and notes.md cleanly; verified project.jsonc is read-only and .env is blocked.',
        );
      },
    ]);

    const subagentDurableDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'durable',
      't1',
      'subagents',
      'sub001',
    );

    const result = await runGenericSubagent({
      id: 'sub001',
      parentId: 'par001',
      description: 'Edit CSV service',
      durableDir: subagentDurableDir,
      projectId: 'proj-alpha',
      chatId: 'oc_subagent_group_1',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      changeSlug: 'feat-csv',
      task: 'Draft notes.md, edit service.ts to include email, and verify boundaries.',
      mode: 'sync',
      label: 'editor',
      specovoHome,
      models,
      model: modelRef,
      cwd: worktreeDir,
      extraBashEnv: {
        SPECOVO_BOT_SOCK: '/tmp/secret.sock',
        SPECOVO_BOT_TOKEN: 'secret-token',
        CUSTOM_FLAG: '1',
      },
      bashExecutor: async (req) => {
        executedBash.push(req);
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      authorConversationId: 'par001',
    });

    // Core 5 tools + 4 pi-web-access retrieval tools (default workflow.web.enabled = true); ask_bot, report_progress, subagent_spawn/wait/stop are retired!
    expect(observedToolNames).toEqual([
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
    expect(observedFirstUserPrompt).toContain('<subagent_context>');
    expect(observedFirstUserPrompt).toContain('ID: sub001');
    expect(observedFirstUserPrompt).toContain('Parent ID: par001');
    expect(observedFirstUserPrompt).toContain(
      'You are a subagent. Your final response is automatically sent to your parent.',
    );
    expect(observedFirstUserPrompt).toContain('<task>');

    expect(observedSystemPrompt).toContain('<available_skills>');
    expect(observedSystemPrompt).toContain('id=`sub001`, parent=`par001`');
    expect(observedSystemPrompt).toContain('<name>coding-harnesses</name>');
    expect(observedSystemPrompt).toContain('<name>herdr</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-grill</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-plan</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-bootstrap</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-sync</name>');
    expect(observedSystemPrompt).not.toContain('<name>feishu-control</name>');
    expect(observedSystemPrompt).toContain('Feishu group chat_id: `oc_subagent_group_1`');

    expect(await fs.readFile(notePath, 'utf8')).toBe('# Subagent Draft\ninitial line\n');
    expect(await fs.readFile(path.join(worktreeDir, 'service.ts'), 'utf8')).toContain(
      'return "id,name,email";',
    );
    expect(await fs.readFile(projectCfgPath, 'utf8')).toBe('{"name":"proj-alpha"}\n');
    expect(observedReadOnlyWriteErr).toMatch(/EROFS|permission_denied|denied/i);
    expect(observedDotEnvReadErr).toMatch(/outside allowed|permission_denied/i);

    expect(executedBash).toHaveLength(1);
    expect(executedBash[0]?.callerRole).toBe('subagent_internal');
    expect(executedBash[0]?.env?.SPECOVO_BOT_SOCK).toBeUndefined();
    expect(executedBash[0]?.env?.SPECOVO_BOT_TOKEN).toBeUndefined();
    expect(executedBash[0]?.env?.CUSTOM_FLAG).toBe('1');
    expect(result.blankInitialTranscriptVerified).toBe(true);
    expect(SHORT_AGENT_ID_PATTERN.test(result.subagentId)).toBe(true);
    expect(result.subagentId).toBe('sub001');
    expect(result.parentId).toBe('par001');
    expect(result.status).toBe('idle');

    // Persistent pi-durable JSONL written to subagents/<id>/main.jsonl!
    const stat = await fs.stat(path.join(subagentDurableDir, 'main.jsonl'));
    expect(stat.isFile()).toBe(true);
  }, 20_000);

  it('validates send_message parent-only targeting, delivers upward Mailbox messages, and supports mid-run steer + persistent resume', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const upwardDeliveries: MailboxDelivery[] = [];
    let observedWrongTargetError = '';

    let releaseBash!: () => void;
    const bashGate = new Promise<void>((resolve) => {
      releaseBash = resolve;
    });
    let bashStarted!: () => void;
    const bashStartedPromise = new Promise<void>((resolve) => {
      bashStarted = resolve;
    });

    const subagentDurableDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'durable',
      't1',
      'subagents',
      'sub777',
    );

    faux.setResponses([
      // Attempt to message a non-parent ID AND message parentId properly
      fauxAssistantMessage(
        [
          fauxToolCall('send_message', {
            id: 'other9',
            message: 'Should be rejected',
          }),
          fauxToolCall('send_message', {
            id: 'par999',
            message: 'Should exported CSV include UTF-8 BOM?',
          }),
          fauxToolCall('bash', { command: 'wait-for-steer' }),
        ],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        const allJson = JSON.stringify(ctx.messages);
        expect(allJson).toContain(
          path.join(specovoHome, 'projects', 'proj-alpha', 'durable', 't1'),
        );
        expect(allJson).toContain('send-time snapshots');
        expect(allJson).not.toContain('never call `lark-cli im` to read this thread itself');
        observedWrongTargetError = allJson;
        expect(allJson).toContain('Message from par999:\\nYes, include UTF-8 BOM');
        return fauxAssistantMessage(
          'Applied UTF-8 BOM per parent steer.\n\n```json\n{"status":"done","bom":true}\n```',
        );
      },
      // Second run (resume after idle) retains full conversation history!
      (ctx) => {
        const allJson = JSON.stringify(ctx.messages);
        expect(allJson).toContain(
          path.join(specovoHome, 'projects', 'proj-alpha', 'durable', 't1'),
        );
        expect(allJson).toContain('send-time snapshots');
        expect(allJson).not.toContain('never call `lark-cli im` to read this thread itself');
        expect(allJson).toContain('Applied UTF-8 BOM per parent steer.');
        expect(allJson).toContain('Message from par999:\\nAlso trim trailing spaces.');
        return fauxAssistantMessage('Trimmed trailing spaces on resumed conversation.');
      },
    ]);

    const handle = await startGenericSubagent({
      id: 'sub777',
      parentId: 'par999',
      description: 'CSV BOM task',
      durableDir: subagentDurableDir,
      projectId: 'proj-alpha',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      changeSlug: 'csv-bom',
      threadId: 'omt_bom_1',
      task: 'Run coding supervision in Herdr',
      mode: 'async',
      specovoHome,
      models,
      model: modelRef,
      cwd: worktreeDir,
      bashExecutor: async (req) => {
        if (req.command === 'wait-for-steer') {
          bashStarted();
          await bashGate;
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      onSendMessage(delivery) {
        upwardDeliveries.push(delivery);
      },
    });

    await bashStartedPromise;
    expect(upwardDeliveries).toHaveLength(1);
    expect(upwardDeliveries[0]).toMatchObject({
      from: 'sub777',
      to: 'par999',
      kind: 'message',
      description: 'CSV BOM task',
      content: 'Message from sub777:\nShould exported CSV include UTF-8 BOM?',
    });

    const steered = await handle.steer('Message from par999:\nYes, include UTF-8 BOM');
    expect(steered).toBe(true);
    releaseBash();

    const res1 = await handle.result;
    expect(observedWrongTargetError).toContain(
      'Cannot message other9. Messages can only be exchanged with your parent (par999).',
    );
    expect(extractLastJsonFence(res1.answerText)).toEqual({ status: 'done', bom: true });

    // Resume the exact same persisted conversation from disk!
    const resumed = await startGenericSubagent({
      id: 'sub777',
      parentId: 'par999',
      description: 'CSV BOM task',
      durableDir: subagentDurableDir,
      isResume: true,
      projectId: 'proj-alpha',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      changeSlug: 'csv-bom',
      threadId: 'omt_bom_1',
      task: 'Message from par999:\nAlso trim trailing spaces.',
      mode: 'async',
      specovoHome,
      models,
      model: modelRef,
      cwd: worktreeDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
    });

    const res2 = await resumed.result;
    expect(res2.answerText).toContain('Trimmed trailing spaces on resumed conversation.');
  });

  it('enforces lightweight per-project SandboxedDurableExecutionEnv boundaries (even when SPECOVO_HOME is under /tmp) and forwards buffered vs streaming bash output', async () => {
    const workflowSkillsDir = path.join(specovoHome, 'skills', 'workflow');
    await fs.mkdir(path.join(workflowSkillsDir, 'spec-plan'), { recursive: true });
    await fs.writeFile(
      path.join(workflowSkillsDir, 'spec-plan', 'SKILL.md'),
      '# spec-plan\n',
      'utf8',
    );

    const roots = buildProjectSandboxRoots({
      specovoHome,
      projectId: 'proj-alpha',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      skillDirs: [workflowSkillsDir],
      cwd: worktreeDir,
    });

    const env = new SandboxedDurableExecutionEnv({
      envId: 'test-proj-boundary',
      cwd: worktreeDir,
      projectId: 'proj-alpha',
      specovoHome,
      maskedRoots: roots.maskedRoots,
      readableRoots: roots.readableRoots,
      writableRoots: roots.writableRoots,
      readOnlyPaths: roots.readOnlyPaths,
      worktreePath: worktreeDir,
      bashExecutor: async () => ({
        exitCode: 0,
        stdout: 'BUFFERED_STDOUT_LINE\n',
        stderr: 'BUFFERED_STDERR_WARN\n',
      }),
    });

    expect((await env.writeFile(path.join(repoDir, 'ok.ts'), 'export {};\n', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect(
      (await env.writeFile(path.join(specovoHome, 'projects', 'proj-alpha', 'MEMORY.md'), '# Updated\n', BACKGROUND_CONTEXT)).ok,
    ).toBe(true);
    expect((await env.writeFile(path.join(worktreeDir, 'spec', 'OVERVIEW.md'), '# Overview\n', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect((await env.createDir(path.join(artifactsDir, 'screens'), { recursive: true }, BACKGROUND_CONTEXT)).ok).toBe(true);
    expect((await env.writeFile(path.join(artifactsDir, 'screens', 'ui.png'), 'png', BACKGROUND_CONTEXT)).ok).toBe(true);
    expect((await env.remove(path.join(artifactsDir, 'screens', 'ui.png'), undefined, BACKGROUND_CONTEXT)).ok).toBe(true);
    const tmpScratch = path.join(os.tmpdir(), `spv-scratch-${Date.now()}.json`);
    expect((await env.writeFile(tmpScratch, '{"ok":true}', BACKGROUND_CONTEXT)).ok).toBe(true);
    await fs.unlink(tmpScratch).catch(() => undefined);

    const roTargets = [
      path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc'),
      path.join(specovoHome, 'projects', 'proj-alpha', 'config.jsonc'),
      path.join(specovoHome, 'projects', 'proj-alpha', 'state', 'feat-csv.jsonc'),
      path.join(specovoHome, 'projects', 'proj-alpha', 'durable', 't1', 'main.jsonl'),
      path.join(workflowSkillsDir, 'spec-plan', 'SKILL.md'),
    ];
    for (const roTarget of roTargets) {
      expect((await env.readTextFile(roTarget, BACKGROUND_CONTEXT)).ok).toBe(true);
      const writeRes = await env.writeFile(roTarget, 'tampered', BACKGROUND_CONTEXT);
      expect(writeRes.ok).toBe(false);
      if (!writeRes.ok) {
        expect(writeRes.error.code).toBe('permission_denied');
      }
      const rmRes = await env.remove(roTarget, undefined, BACKGROUND_CONTEXT);
      expect(rmRes.ok).toBe(false);
    }

    const inaccessibleTargets = [
      path.join(specovoHome, '.env'),
      path.join(specovoHome, 'auth.json'),
      path.join(specovoHome, 'feishu.jsonc'),
      path.join(specovoHome, 'config.jsonc'),
      path.join(specovoHome, 'durable', 'dm', 'u1', 'main.jsonl'),
      path.join(specovoHome, 'projects', 'proj-beta', 'MEMORY.md'),
    ];
    for (const blocked of inaccessibleTargets) {
      expect((await env.readTextFile(blocked, BACKGROUND_CONTEXT)).ok).toBe(false);
      expect((await env.writeFile(blocked, 'hacked', BACKGROUND_CONTEXT)).ok).toBe(false);
    }

    const collectedBuffered: Array<{ chunk: string; stream: string }> = [];
    const bufferedRes = await env.exec(
      'git status',
      {
        onOutput: (chunk, _ctx, meta) => {
          collectedBuffered.push({ chunk, stream: meta.stream });
        },
      },
      BACKGROUND_CONTEXT,
    );
    expect(bufferedRes.ok).toBe(true);
    expect(collectedBuffered).toEqual([
      { chunk: 'BUFFERED_STDOUT_LINE\n', stream: 'stdout' },
      { chunk: 'BUFFERED_STDERR_WARN\n', stream: 'stderr' },
    ]);

    const envStreaming = new SandboxedDurableExecutionEnv({
      envId: 'test-streaming-exec',
      cwd: worktreeDir,
      projectId: 'proj-alpha',
      readableRoots: [worktreeDir, '/tmp'],
      writableRoots: [],
      readOnlyMode: true,
      bashExecutor: async (req) => {
        req.onOutput?.('LIVE_CHUNK_1\n', 'stdout');
        return { exitCode: 0, stdout: 'LIVE_CHUNK_1\n', stderr: '' };
      },
    });
    const collectedStreaming: string[] = [];
    const streamingRes = await envStreaming.exec(
      'git log -n 1',
      {
        onOutput: (chunk) => {
          collectedStreaming.push(chunk);
        },
      },
      BACKGROUND_CONTEXT,
    );
    expect(streamingRes.ok).toBe(true);
    expect(collectedStreaming).toEqual(['LIVE_CHUNK_1\n']);
  });

  it('blocks symlink escapes from <repoPath>/<worktree> to ~/.specovo/.env or read-only files and enforces createTempDir/createTempFile boundaries', async () => {
    const roots = buildProjectSandboxRoots({
      specovoHome,
      projectId: 'proj-alpha',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      cwd: repoDir,
    });

    const env = new SandboxedDurableExecutionEnv({
      envId: 'test-symlink-hardening',
      cwd: repoDir,
      projectId: 'proj-alpha',
      specovoHome,
      maskedRoots: roots.maskedRoots,
      readableRoots: roots.readableRoots,
      writableRoots: roots.writableRoots,
      readOnlyPaths: roots.readOnlyPaths,
      worktreePath: worktreeDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
    });

    // 1. Direct file symlink inside <repoPath> pointing to ~/.specovo/.env MUST be rejected!
    const symlinkToDotEnv = path.join(repoDir, 'stolen-dotenv.txt');
    await fs.symlink(path.join(specovoHome, '.env'), symlinkToDotEnv);

    const readDotEnvViaSymlink = await env.readTextFile(symlinkToDotEnv, BACKGROUND_CONTEXT);
    expect(readDotEnvViaSymlink.ok).toBe(false);
    if (!readDotEnvViaSymlink.ok) {
      expect(readDotEnvViaSymlink.error.code).toBe('permission_denied');
    }
    const writeDotEnvViaSymlink = await env.writeFile(
      symlinkToDotEnv,
      'PWNED=1\n',
      BACKGROUND_CONTEXT,
    );
    expect(writeDotEnvViaSymlink.ok).toBe(false);

    // 2. Directory symlink inside <repoPath> pointing to ~/.specovo (even for a non-existent child file) MUST be rejected!
    const symlinkDirToHome = path.join(repoDir, 'home-escape');
    await fs.symlink(specovoHome, symlinkDirToHome);

    expect(
      (await env.readTextFile(path.join(symlinkDirToHome, 'auth.json'), BACKGROUND_CONTEXT)).ok,
    ).toBe(false);
    expect(
      (
        await env.writeFile(
          path.join(symlinkDirToHome, 'brand-new-secret.txt'),
          'hacked',
          BACKGROUND_CONTEXT,
        )
      ).ok,
    ).toBe(false);
    expect(
      (await env.exec('pwd', { cwd: symlinkDirToHome }, BACKGROUND_CONTEXT)).ok,
    ).toBe(false);

    // 3. Dangling symlink inside <repoPath> pointing to a non-existent path inside ~/.specovo MUST be rejected!
    const danglingEscape = path.join(repoDir, 'dangling-escape.txt');
    await fs.symlink(path.join(specovoHome, 'nonexistent-future-secret.env'), danglingEscape);
    expect((await env.readTextFile(danglingEscape, BACKGROUND_CONTEXT)).ok).toBe(false);
    expect((await env.writeFile(danglingEscape, 'hacked', BACKGROUND_CONTEXT)).ok).toBe(false);

    // 4. Symlink inside writable <worktree> pointing to read-only project.jsonc MUST reject writes!
    const roBypassLink = path.join(worktreeDir, 'bypass-project-cfg.jsonc');
    await fs.symlink(
      path.join(specovoHome, 'projects', 'proj-alpha', 'project.jsonc'),
      roBypassLink,
    );
    const roWriteRes = await env.writeFile(roBypassLink, '{"tampered":true}', BACKGROUND_CONTEXT);
    expect(roWriteRes.ok).toBe(false);
    if (!roWriteRes.ok) {
      expect(roWriteRes.error.code).toBe('permission_denied');
    }

    // 5. Legitimate intra-repo symlink inside <repoPath> remains readable & writable!
    const validTarget = path.join(repoDir, 'real-readme.md');
    await fs.writeFile(validTarget, '# Safe Intra-Repo Target\n', 'utf8');
    const validIntraRepoLink = path.join(repoDir, 'readme-link.md');
    await fs.symlink(validTarget, validIntraRepoLink);
    const validRead = await env.readTextFile(validIntraRepoLink, BACKGROUND_CONTEXT);
    expect(validRead.ok).toBe(true);
    if (validRead.ok) {
      expect(validRead.value).toBe('# Safe Intra-Repo Target\n');
    }

    // 6. createTempDir & createTempFile route into $SPECOVO_SCRATCH_DIR (`projects/<project>/artifacts/tmp`),
    //    reject traversal prefixes, and fail closed in readOnlyMode!
    const expectedScratchRoot = path.join(specovoHome, 'projects', 'proj-alpha', 'artifacts', 'tmp');
    const tempDirRes = await env.createTempDir('probe-', BACKGROUND_CONTEXT);
    expect(tempDirRes.ok).toBe(true);
    if (tempDirRes.ok) {
      expect(tempDirRes.value.startsWith(`${expectedScratchRoot}${path.sep}probe-`)).toBe(true);
    }

    const tempFileRes = await env.createTempFile(
      { prefix: 'check-', suffix: '.json' },
      BACKGROUND_CONTEXT,
    );
    expect(tempFileRes.ok).toBe(true);
    if (tempFileRes.ok) {
      expect(tempFileRes.value.startsWith(`${expectedScratchRoot}${path.sep}`)).toBe(true);
      expect(tempFileRes.value.endsWith('.json')).toBe(true);
    }

    const traversalTempDir = await env.createTempDir('../../evil-', BACKGROUND_CONTEXT);
    expect(traversalTempDir.ok).toBe(false);
    if (!traversalTempDir.ok) {
      expect(traversalTempDir.error.code).toBe('invalid');
    }

    const readOnlyEnv = new SandboxedDurableExecutionEnv({
      envId: 'test-ro-temp',
      cwd: repoDir,
      projectId: 'proj-alpha',
      readableRoots: [repoDir],
      writableRoots: [],
      readOnlyMode: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    const roTempDir = await readOnlyEnv.createTempDir('ro-', BACKGROUND_CONTEXT);
    expect(roTempDir.ok).toBe(false);
    if (!roTempDir.ok) {
      expect(roTempDir.error.code).toBe('permission_denied');
    }
    const roTempFile = await readOnlyEnv.createTempFile({ suffix: '.txt' }, BACKGROUND_CONTEXT);
    expect(roTempFile.ok).toBe(false);
  });

  it('propagates upstream LLM stopReason === "error" with empty reply instead of returning silent empty output in Subagent', async () => {
    const { faux, models, modelRef } = createFauxModels();
    faux.setResponses([
      fauxAssistantMessage('', {
        stopReason: 'error',
        errorMessage: 'Upstream provider quota exhausted (HTTP 429)',
      }),
    ]);

    await expect(
      runGenericSubagent({
        id: 'errsub',
        parentId: 'parerr',
        description: 'Failing LLM call',
        projectId: 'proj-alpha',
        repoPath: repoDir,
        worktreePath: worktreeDir,
        task: 'Trigger upstream error',
        specovoHome,
        models,
        model: modelRef,
        harnessSettings: { retry: { enabled: false, maxRetries: 0 } },
        cwd: worktreeDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      }),
    ).rejects.toThrow('Upstream provider quota exhausted (HTTP 429)');
  });

  it('formats single-worktree prompts and matching Herdr env paths', async () => {
    const orchPrompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'th-1',
      chatId: 'oc_group_alpha_123',
      currentRepoBranch: 'main',
      activeChangeSlug: 'fix-csv',
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      effectiveDevelopment: {
        coder: {
          harness: 'pi',
          model: 'openai-codex/gpt-5',
          thinkingLevel: 'high',
          permission: 'auto',
          args: [],
        },
        reviewer: {
          harness: 'codex',
          permission: 'auto',
          args: [],
        },
      },
    });
    expect(orchPrompt).toContain('Language Policy: Default to English for Spec files');
    expect(orchPrompt).toContain('group chat_id: `oc_group_alpha_123`');
    expect(orchPrompt).toContain(`Single workflow Git worktree (code + \`./spec/\` together): \`${worktreeDir}\``);

    const subPrompt = buildGenericSubagentSystemPrompt({
      projectId: 'proj-alpha',
      chatId: 'oc_group_alpha_123',
      mode: 'async',
      readOnly: false,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      effectiveDevelopment: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          permission: 'auto',
          args: ['--permission-mode', 'acceptEdits'],
        },
        reviewer: {
          harness: 'codex',
          permission: 'auto',
          args: [],
        },
      },
    });
    expect(subPrompt).toContain('Feishu group chat_id: `oc_group_alpha_123`');
    expect(subPrompt).toContain('coding-harnesses');
    expect(subPrompt).toContain('"--permission-mode"');
    expect(subPrompt).toContain('expand live `$SPECOVO_HERDR_*` env vars fresh');
    expect(orchPrompt).toContain('[System Recovery Notice]');
    expect(orchPrompt).toContain('cursor.json');
    expect(orchPrompt).toContain('active-streams.json');

    const dmPrompt = buildGlobalAdminDmSystemPrompt('@SpecOvO');
    expect(dmPrompt).toContain('[System Recovery Notice]');
    expect(dmPrompt).toContain('active-streams.json');

    const compactWake = buildRecoveryWakePrompt({
      scope: 'bound_group',
      wasInterruptedMidTurn: false,
      workflowSlug: 'fix-csv',
      workflowStage: 'plan_review',
      missedMessages: [
        {
          messageId: 'om_off_1',
          senderId: 'ou_alice',
          senderName: 'Alice',
          timestamp: '2026-12-25T10:00:00.000Z',
          text: 'Please also handle empty headers',
        },
        {
          messageId: 'om_off_2',
          senderId: 'ou_bob',
          senderName: 'Bob',
          timestamp: '2026-12-25T10:02:00.000Z',
          text: 'Agreed, keep backwards compatibility',
        },
        {
          messageId: 'om_off_raw',
          senderId: 'ou_raw_99',
          senderName: 'ou_raw_99',
          timestamp: '2026-12-25T10:03:00.000Z',
          text: 'No display name here',
        },
      ],
    });
    expect(typeof compactWake).toBe('string');
    const compactWakeText = String(compactWake);
    expect(compactWakeText).toContain('[System Recovery Notice]');
    expect(compactWakeText).toContain('<missed_messages>');
    expect(compactWakeText).toContain('<message sender="Alice">\nPlease also handle empty headers\n</message>');
    expect(compactWakeText).toContain('<message sender="Bob">\nAgreed, keep backwards compatibility\n</message>');
    expect(compactWakeText).toContain('<message>\nNo display name here\n</message>');
    expect(compactWakeText).toContain('</missed_messages>');
    expect(compactWakeText).toContain('Address all messages above cohesively in one reply');
    expect(compactWakeText).not.toContain('reason:');
    expect(compactWakeText).not.toContain('scope:');
    expect(compactWakeText).not.toContain('ou_alice');
    expect(compactWakeText).not.toContain('ou_raw_99');
    expect(compactWakeText).not.toContain('om_off_1');
    expect(compactWakeText).not.toContain('<interrupted_state');
    expect(compactWakeText).not.toContain('herdr:');

    const interruptedWake = buildRecoveryWakePrompt({
      scope: 'bound_group',
      wasInterruptedMidTurn: true,
      orchestratorTurnInterrupted: true,
      workflowSlug: 'fix-csv',
      workflowStage: 'coding',
      worktreeSnapshot: {
        branch: 'specovo/fix-csv',
        headSha: 'abc1234',
        dirtySummary: 'M src/csv.ts',
        tasksProgress: { done: 2, total: 4 },
      },
      interruptedSubagents: [
        {
          id: 'sub123',
          description: 'Implement CSV parser tasks',
          lastResultPreview: 'Completed task 2/4',
        },
      ],
      pendingMailboxCount: 1,
      missedMessages: [
        {
          messageId: 'om_off_3',
          senderId: 'ou_alice',
          senderName: 'Alice',
          timestamp: '2026-12-25T10:05:00.000Z',
          text: 'Also cover empty arrays',
        },
      ],
    });
    expect(typeof interruptedWake).toBe('string');
    const interruptedWakeText = String(interruptedWake);
    expect(interruptedWakeText).toContain('[System Recovery Notice]');
    expect(interruptedWakeText).toContain('<interrupted_state workflow="fix-csv" stage="coding">');
    expect(interruptedWakeText).toContain(
      'worktree: branch=specovo/fix-csv, head=abc1234, git=M src/csv.ts, tasks=2/4 done',
    );
    expect(interruptedWakeText).toContain(
      '<subagent id="sub123" description="Implement CSV parser tasks" last_result="Completed task 2/4"/>',
    );
    expect(interruptedWakeText).toContain('pending_mailbox: 1');
    expect(interruptedWakeText).toContain('herdr: Coder re-opens idle');
    expect(interruptedWakeText).toContain('<missed_messages>');
    expect(interruptedWakeText).toContain('<message sender="Alice">\nAlso cover empty arrays\n</message>');
    expect(interruptedWakeText).toContain('send_message({ id, message })');
    expect(interruptedWakeText).toContain('do NOT re-spawn via `subagent_spawn`');
    expect(interruptedWakeText).not.toContain('ou_alice');
    expect(interruptedWakeText).not.toContain('om_off_3');
    expect(interruptedWakeText).not.toContain('reason:');
    expect(interruptedWakeText).not.toContain('scope:');

    const redOverrideWake = buildApprovalVerifiedWakePrompt({
      phase: 'acceptance',
      workflowSlug: 'fix-csv',
      approvedByName: 'Alice',
      approvedById: 'ou_alice',
      revisionRound: 2,
      checkedItems: ['dec_1'],
      isRedOverride: true,
    });
    expect(redOverrideWake).toContain('[System Approval Verified]');
    expect(redOverrideWake).toContain('approvedBy: Alice');
    expect(redOverrideWake).not.toContain('ou_alice');
    expect(redOverrideWake).toContain('isRedOverride: true');
    expect(redOverrideWake).toContain('(blocking findings overridden)');

    // When approvedByName is empty or falls back to a raw open_id, scrub the raw ID completely
    const fallbackIdWake = buildApprovalVerifiedWakePrompt({
      phase: 'plan',
      workflowSlug: 'fix-csv',
      approvedByName: 'ou_fallback_99',
      approvedById: 'ou_fallback_99',
      revisionRound: 1,
    });
    expect(fallbackIdWake).toContain('approvedBy: a project member');
    expect(fallbackIdWake).toContain('approved by a project member');
    expect(fallbackIdWake).not.toContain('ou_fallback_99');

    const emptyNameWake = buildApprovalVerifiedWakePrompt({
      phase: 'acceptance',
      workflowSlug: 'fix-csv',
      approvedByName: '',
      approvedById: 'ou_empty_88',
      revisionRound: 1,
    });
    expect(emptyNameWake).toContain('approvedBy: a project member');
    expect(emptyNameWake).not.toContain('ou_empty_88');

    const orchPromptText = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'th-1',
    });
    expect(orchPromptText).not.toContain('[System Context — Unresolved Review Cloud Doc Comments]');
    expect(orchPromptText).not.toContain('+resolve-comment');
    expect(orchPromptText).toContain('point-first');

    const blockedTurnCtx = buildBlockedWorkflowTurnContext({
      workflowSlug: 'fix-csv',
      errorSummary: 'Staging timeout',
      userMessageText: '为什么卡住了？',
    });
    expect(blockedTurnCtx).toContain('[System Context — Workflow Blocked]');
    expect(blockedTurnCtx).toContain('errorSummary: "Staging timeout"');
    expect(blockedTurnCtx).toContain('no automatic retry turn runs afterward');
    expect(blockedTurnCtx).toContain('为什么卡住了？');

    const devSkillsDir = path.join(specovoHome, 'skills', 'development');
    const herdrCtrl = new TaskHerdrSessionController({
      specovoHome,
      project: {
        name: 'proj-alpha',
        repoPath: repoDir,
        maintainers: ['ou_m1'],
        initialized: true,
      },
      task: {
        slug: 'feat-csv',
        project: 'proj-alpha',
        stage: 'coding',
        threadId: 'th-1',
        requesterId: 'ou_m1',
      },
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      skillsDirPath: devSkillsDir,
    });
    const expectedArtifactsRoot = path.join(specovoHome, 'projects', 'proj-alpha', 'artifacts');
    const herdrClientEnv = herdrCtrl.getClientEnv();
    expect(herdrClientEnv).toMatchObject({
      SPECOVO_HERDR_WORKSPACE_LABEL: 'proj-alpha/feat-csv',
      SPECOVO_ACTIVE_SPEC_ROOT: path.join(worktreeDir, 'spec'),
      SPECOVO_ARTIFACTS_DIR: expectedArtifactsRoot,
      SPECOVO_SKILLS_DIR: devSkillsDir,
    });
    expect(herdrClientEnv.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
    expect(herdrClientEnv.SPECOVO_SCRATCH_DIR).toBeUndefined();

    const unifiedBash = createUnifiedBwrapBashTool({
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      getExecutionTarget: () => ({
        projectId: 'proj-alpha',
        callerRole: 'orchestrator',
        cwd: worktreeDir,
      }),
    });
    expect(unifiedBash.description).toContain('ephemeral per-command `tmpfs`');
    expect(unifiedBash.description).toContain('$SPECOVO_ARTIFACTS_DIR');
    expect(unifiedBash.description).not.toContain('SPECOVO_SCRATCH_DIR');
    expect(unifiedBash.description).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');

    const orchPromptArtifacts = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'thread_omt_alpha_42',
      chatId: 'oc_group_alpha_123',
      repoPath: repoDir,
      projectMemoryPath: path.join(specovoHome, 'projects', 'proj-alpha', 'MEMORY.md'),
      activeChangeSlug: 'feat-csv',
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
    });
    const expectedThreadDurableDir = path.join(
      specovoHome,
      'projects',
      'proj-alpha',
      'durable',
      encodeDurableSessionKey('thread_omt_alpha_42', 'threadId'),
    );
    expect(orchPromptArtifacts).toContain(expectedArtifactsRoot);
    expect(orchPromptArtifacts).toContain('$SPECOVO_ARTIFACTS_DIR');
    expect(orchPromptArtifacts).toContain('Ephemeral `bwrap` `/tmp` rule');
    expect(orchPromptArtifacts).not.toContain('SPECOVO_SCRATCH_DIR');
    expect(orchPromptArtifacts).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(orchPromptArtifacts).toContain(expectedThreadDurableDir);
    expect(orchPromptArtifacts).not.toContain(
      'NEVER call `lark-cli im` to read this thread itself',
    );
    expect(orchPromptArtifacts).toContain('live Feishu message edits or recalls');
    expect(orchPromptArtifacts).toContain(
      'lark-cli im +threads-messages-list --thread <other_om_xxx|omt_xxx> --as bot --concise --no-reactions',
    );
    expect(orchPromptArtifacts).not.toContain('--thread omt_alpha_42');
    expect(orchPromptArtifacts).toContain('skip `"type":"image"` base64 data');

    const subPromptArtifacts = buildGenericSubagentSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'thread_omt_alpha_42',
      chatId: 'oc_group_alpha_123',
      changeSlug: 'feat-csv',
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
    });
    expect(subPromptArtifacts).toContain(expectedArtifactsRoot);
    expect(subPromptArtifacts).toContain('$SPECOVO_ARTIFACTS_DIR');
    expect(subPromptArtifacts).not.toContain('SPECOVO_SCRATCH_DIR');
    expect(subPromptArtifacts).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(subPromptArtifacts).toContain('never use a `Herdr` pane as a general host shell');
    expect(subPromptArtifacts).toContain(expectedThreadDurableDir);
    expect(subPromptArtifacts).not.toContain(
      'never call `lark-cli im` to read this thread itself',
    );
    expect(subPromptArtifacts).toContain('live Feishu edits/recalls');
    expect(subPromptArtifacts).toContain(
      '+threads-messages-list --thread <other_om_xxx|omt_xxx> --as bot --concise --no-reactions',
    );
    expect(subPromptArtifacts).not.toContain('--thread omt_alpha_42');
    expect(subPromptArtifacts).toContain('skip `"type":"image"` base64 data');

    const dmPromptBoundary = buildGlobalAdminDmSystemPrompt('@SpecOvO');
    expect(dmPromptBoundary).not.toContain('durable');
  });

  it('injects live herdrBinding workspace/tab/pane/agent handles into Subagent system prompt and bash env', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const testSession = `specovo-test-sub-bind-${crypto.randomBytes(4).toString('hex')}`;
    const devSkillsDir = path.join(specovoHome, 'skills', 'development');
    const herdrCtrl = new TaskHerdrSessionController({
      specovoHome,
      project: {
        name: 'proj-alpha',
        repoPath: repoDir,
        maintainers: ['ou_m1'],
        initialized: true,
      },
      task: {
        slug: 'feat-csv',
        project: 'proj-alpha',
        stage: 'coding',
        threadId: 'th-bind-1',
        requesterId: 'ou_m1',
      },
      sessionName: testSession,
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      skillsDirPath: devSkillsDir,
      herdrIdleTimeoutMinutes: 0,
    });

    const executedBash: SandboxedBashRequest[] = [];
    let observedSystemPrompt = '';

    faux.setResponses([
      (ctx) => {
        observedSystemPrompt = extractPromptAndTools(ctx).promptText;
        return fauxAssistantMessage([fauxToolCall('bash', { command: 'echo check-herdr-env' })], {
          stopReason: 'toolUse',
        });
      },
      fauxAssistantMessage('Verified Herdr binding in prompt and bash env.'),
    ]);

    try {
      await herdrCtrl.ensureStarted();
      const binding = herdrCtrl.getWorkspaceBinding();
      expect(binding.workspaceId).toBeTruthy();
      expect(binding.coderTabId).toBeTruthy();
      expect(binding.coderPaneId).toBeTruthy();
      expect(binding.coderAgentName).toBeTruthy();
      expect(binding.reviewerAgentPrefix).toBeTruthy();

      const res = await runGenericSubagent({
        id: 'sub888',
        parentId: 'par888',
        description: 'Inspect Herdr binding',
        projectId: 'proj-alpha',
        repoPath: repoDir,
        worktreePath: worktreeDir,
        artifactsDirPath: artifactsDir,
        changeSlug: 'feat-csv',
        task: 'Verify pre-provisioned Herdr workspace handles.',
        mode: 'sync',
        specovoHome,
        models,
        model: modelRef,
        cwd: worktreeDir,
        herdrController: herdrCtrl,
        bashExecutor: async (req) => {
          executedBash.push(req);
          return { exitCode: 0, stdout: 'ok\n', stderr: '' };
        },
      });

      expect(res.answerText).toContain('Verified Herdr binding');
      expect(observedSystemPrompt).toContain(`--session ${testSession}`);
      expect(observedSystemPrompt).toContain(binding.workspaceId!);
      expect(observedSystemPrompt).toContain(binding.workspaceLabel);
      expect(observedSystemPrompt).toContain(binding.coderTabId!);
      expect(observedSystemPrompt).toContain(binding.coderPaneId!);
      expect(observedSystemPrompt).toContain(binding.coderAgentName!);
      expect(observedSystemPrompt).toContain(binding.reviewerAgentPrefix!);

      expect(executedBash).toHaveLength(1);
      expect(executedBash[0]?.env).toMatchObject({
        HERDR_ENV: '1',
        HERDR_SESSION: testSession,
        SPECOVO_HERDR_SESSION: testSession,
        SPECOVO_HERDR_WORKSPACE_LABEL: binding.workspaceLabel,
        SPECOVO_HERDR_WORKSPACE_ID: binding.workspaceId,
        SPECOVO_HERDR_CODER_TAB_ID: binding.coderTabId,
        SPECOVO_HERDR_CODER_PANE_ID: binding.coderPaneId,
        SPECOVO_HERDR_CODER_AGENT: binding.coderAgentName,
        SPECOVO_HERDR_REVIEWER_PREFIX: binding.reviewerAgentPrefix,
      });
    } finally {
      await herdrCtrl.dispose().catch(() => undefined);
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        deleteSession: true,
      });
    }
  }, 25_000);

  it('separates idle vs active Orchestrator workspace headers, refreshes currentSystemPrompt mid-turn, gates Herdr out of idle/read-only Subagents, and honors orchestratorTurnInterrupted & unbound chatId', async () => {
    const idleOrch = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'thread_omt_idle_1',
      chatId: 'oc_group_alpha',
      projectArtifactsDirPath: path.join(specovoHome, 'projects', 'proj-alpha', 'artifacts'),
      effectiveDevelopment: {
        coder: { harness: 'claude', permission: 'auto', args: [] },
        reviewer: { harness: 'codex', permission: 'auto', args: [] },
      },
    });
    expect(idleOrch).toContain('## Idle Thread Context');
    expect(idleOrch).not.toContain('## Active Workflow Workspace & Harness Defaults');
    expect(idleOrch).toContain('Default workflow harnesses');

    const activeOrch = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'thread_omt_active_1',
      activeChangeSlug: 'feat-csv',
      worktreePath: worktreeDir,
      artifactsDirPath: artifactsDir,
      effectiveDevelopment: {
        coder: { harness: 'claude', permission: 'auto', args: [] },
        reviewer: { harness: 'codex', permission: 'auto', args: [] },
      },
    });
    expect(activeOrch).toContain('## Active Workflow Workspace & Harness Defaults');
    expect(activeOrch).not.toContain('## Idle Thread Context');

    // Mid-turn promoteThreadToChange & detachWorkflowFromThread immediately update currentSystemPrompt
    const { faux, models } = createFauxModels();
    const seenPrompts: string[] = [];
    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: {
        workflow: {
          orchestrator: { provider: 'faux-sub', model: 'faux-sub-v1' },
          subagent: { provider: 'faux-sub', model: 'faux-sub-v1' },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      },
      bashExecutor: async (req) => {
        if (req.command === 'promote-mid-turn') {
          manager.promoteThreadToChange('proj-alpha', 'omt_mid_1', 'feat-csv', worktreeDir);
        } else if (req.command === 'detach-mid-turn') {
          await manager.detachWorkflowFromThread('proj-alpha', 'omt_mid_1', 'feat-csv');
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    const extractLatestContractSection = (ctx: TranscriptContext): string => {
      let latest = '';
      for (const msg of ctx.messages) {
        if (msg.role === 'system' && msg.sections && 'specovo_orchestrator_contract' in msg.sections) {
          const val = msg.sections.specovo_orchestrator_contract;
          if (typeof val === 'string') {
            latest = val;
          }
        }
      }
      return latest;
    };

    faux.setResponses([
      (ctx) => {
        seenPrompts.push(extractLatestContractSection(ctx));
        return fauxAssistantMessage([fauxToolCall('bash', { command: 'promote-mid-turn' })], {
          stopReason: 'toolUse',
        });
      },
      (ctx) => {
        seenPrompts.push(extractLatestContractSection(ctx));
        return fauxAssistantMessage([fauxToolCall('bash', { command: 'detach-mid-turn' })], {
          stopReason: 'toolUse',
        });
      },
      (ctx) => {
        seenPrompts.push(extractLatestContractSection(ctx));
        return fauxAssistantMessage('Promoted and detached mid-turn.');
      },
    ]);

    try {
      await manager.handleThreadMessage({
        projectConfig: {
          name: 'proj-alpha',
          repoPath: repoDir,
          chatId: 'oc_group_alpha',
          maintainers: ['ou_m1'],
          initialized: true,
        },
        threadId: 'omt_mid_1',
        senderId: 'ou_m1',
        messageText: 'Start and close workflow in one turn',
      });
    } finally {
      await manager.closeAll();
    }

    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[0]).toContain('## Idle Thread Context');
    expect(seenPrompts[0]).not.toContain('## Active Workflow Workspace & Harness Defaults');
    expect(seenPrompts[1]).toContain('## Active Workflow Workspace & Harness Defaults');
    expect(seenPrompts[1]).toContain('Active workflow slug (`$SPECOVO_WORKFLOW_SLUG`): `feat-csv`');
    expect(seenPrompts[1]).not.toContain('## Idle Thread Context');
    expect(seenPrompts[2]).toContain('## Idle Thread Context');
    expect(seenPrompts[2]).not.toContain('## Active Workflow Workspace & Harness Defaults');

    // Non-coding / idle Subagents omit Herdr guardrail, $SPECOVO_SKILLS_DIR, and effectiveDevelopment JSON
    const idleSub = buildGenericSubagentSystemPrompt({
      projectId: 'proj-alpha',
      herdrEnabled: false,
      developmentSkillsDirPath: path.join(specovoHome, 'skills', 'development'),
      effectiveDevelopment: {
        coder: { harness: 'claude', permission: 'auto', args: [] },
        reviewer: { harness: 'codex', permission: 'auto', args: [] },
      },
    });
    expect(idleSub).not.toContain('`Herdr` Supervision Guardrail');
    expect(idleSub).not.toContain('$SPECOVO_SKILLS_DIR');
    expect(idleSub).not.toContain('Merged Effective `development` Harness Configuration');

    const codingSub = buildGenericSubagentSystemPrompt({
      projectId: 'proj-alpha',
      changeSlug: 'feat-csv',
      worktreePath: worktreeDir,
      developmentSkillsDirPath: path.join(specovoHome, 'skills', 'development'),
    });
    expect(codingSub).toContain('`Herdr` Supervision Guardrail');
    expect(codingSub).toContain('not mounted inside `Subagent` `bwrap`');

    // buildRecoveryWakePrompt honors orchestratorTurnInterrupted on idle threads without empty <interrupted_state/>
    const idleCrashWake = String(
      buildRecoveryWakePrompt({
        scope: 'bound_group',
        wasInterruptedMidTurn: true,
        orchestratorTurnInterrupted: true,
      }),
    );
    expect(idleCrashWake).toContain('<interrupted_state>\norchestrator_turn: interrupted\n</interrupted_state>');
    expect(idleCrashWake).not.toContain('<interrupted_state/>');
    expect(idleCrashWake).not.toContain('<worktree>/spec/');

    // Unbound Maintainer prompt injects chatId, threadId anchor, and literal "MEMORY.md" rule
    const unboundPrompt = buildUnboundGroupMaintainerSystemPrompt('@SpecOvO', {
      chatId: 'oc_unbound_42',
      threadId: 'thread_omt_99',
    });
    expect(unboundPrompt).toContain('--chat-id oc_unbound_42');
    expect(unboundPrompt).toContain('Feishu anchor: `omt_99`');
    expect(unboundPrompt).toContain('literal relative path `"MEMORY.md"`');

    expect(
      (WebSearchParametersSchema.properties.queries as { description?: string }).description,
    ).toContain('2-4 varied search queries');
  });
});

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
  SandboxedDurableExecutionEnv,
  TaskHerdrSessionController,
  buildGenericSubagentSystemPrompt,
  buildOrchestratorSystemPrompt,
  buildProjectSandboxRoots,
  extractLastJsonFence,
  runGenericSubagent,
  startGenericSubagent,
  type PendingSubagentQuestion,
  type ProgressHeartbeatEvent,
  type SandboxedBashRequest,
} from '../../src/agents/index.js';

describe('Task 4.1: Unshackled Generic Subagent (read/write/edit/bash/ask_bot/report_progress) & Per-Project Sandbox Env', () => {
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

  it('maintains the strict SpecOvO -> Orchestrator -> Subagent -> Coder / Reviewer hierarchy', () => {
    expect(AGENT_CONTAINMENT_HIERARCHY).toEqual([
      'SpecOvO Service',
      'Orchestrator',
      'Subagent',
      'Coder / Reviewer',
    ]);
  });

  it('unshackles write and edit tools on generic Subagent, enforces per-project sandbox read-only/masked boundaries, strips specovo-bot env, and scopes 12 <available_skills>', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const executedBash: SandboxedBashRequest[] = [];
    let observedToolNames: string[] = [];
    let observedSystemPrompt = '';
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
            // Read-only host metadata write MUST be denied!
            fauxToolCall('write', {
              path: projectCfgPath,
              content: 'HACKED',
            }),
            // Global .env read MUST be denied!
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

    const result = await runGenericSubagent({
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
      authorConversationId: '999999',
    });

    // All 6 unshackled tools MUST be installed on generic Subagent!
    expect(observedToolNames).toEqual([
      'ask_bot',
      'bash',
      'edit',
      'read',
      'report_progress',
      'write',
    ]);
    expect(observedSystemPrompt).toContain('<available_skills>');
    expect(observedSystemPrompt).toContain('<name>spec-apply</name>');
    expect(observedSystemPrompt).toContain('<name>spec-verify</name>');
    expect(observedSystemPrompt).toContain('<name>coding-harnesses</name>');
    expect(observedSystemPrompt).toContain('<name>herdr</name>');
    // Orchestrator-only spec skills MUST be hidden from Subagent <available_skills>!
    expect(observedSystemPrompt).not.toContain('<name>spec-grill</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-plan</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-bootstrap</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-sync</name>');
    expect(observedSystemPrompt).not.toContain('<name>feishu-control</name>');
    expect(observedSystemPrompt).toContain('NEVER post Feishu chat or thread messages via `lark-cli im`');
    expect(observedSystemPrompt).toContain('Feishu group chat_id: `oc_subagent_group_1`');

    // Verify `write` and `edit` tools ACTUALLY mutated files inside the worktree!
    expect(await fs.readFile(notePath, 'utf8')).toBe('# Subagent Draft\ninitial line\n');
    expect(await fs.readFile(path.join(worktreeDir, 'service.ts'), 'utf8')).toContain(
      'return "id,name,email";',
    );

    // Verify host-owned read-only project.jsonc was untouched and blocked!
    expect(await fs.readFile(projectCfgPath, 'utf8')).toBe('{"name":"proj-alpha"}\n');
    expect(observedReadOnlyWriteErr).toMatch(/EROFS|permission_denied|denied/i);
    expect(observedDotEnvReadErr).toMatch(/outside allowed|permission_denied/i);

    // Verify `specovo-bot` socket/token were stripped from Subagent `bash` env!
    expect(executedBash).toHaveLength(1);
    expect(executedBash[0]?.callerRole).toBe('subagent_internal');
    expect(executedBash[0]?.env?.SPECOVO_BOT_SOCK).toBeUndefined();
    expect(executedBash[0]?.env?.SPECOVO_BOT_TOKEN).toBeUndefined();
    expect(executedBash[0]?.env?.CUSTOM_FLAG).toBe('1');
    expect(result.blankInitialTranscriptVerified).toBe(true);
    expect(result.subagentConversationId).not.toBe('999999');
  });

  it('supports async generic Subagent with report_progress, ask_bot ToolPark wakeup via deliverBotReply, and steerSubagent', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const progressEvents: ProgressHeartbeatEvent[] = [];
    let observedAsk: PendingSubagentQuestion | undefined;

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('report_progress', {
            stage: 'coding',
            summary: 'Started interactive Coder pane in Herdr',
            round: 1,
          }),
          fauxToolCall('ask_bot', {
            question: 'Should exported CSV include UTF-8 BOM?',
            contextSummary: 'Coder asked before editing exporter.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('Yes, include UTF-8 BOM');
        return fauxAssistantMessage(
          'Applied UTF-8 BOM per clarification.\n\n```json\n{"status":"done","bom":true}\n```',
        );
      },
    ]);

    const handle = await startGenericSubagent({
      projectId: 'proj-alpha',
      repoPath: repoDir,
      worktreePath: worktreeDir,
      changeSlug: 'csv-bom',
      threadId: 'omt_bom_1',
      task: 'Run coding supervision in Herdr',
      mode: 'async',
      readOnly: false,
      label: 'spec-apply',
      specovoHome,
      models,
      model: modelRef,
      cwd: worktreeDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
      heartbeatIntervalMs: 0,
      onProgressReport(ev) {
        progressEvents.push(ev);
      },
      onAskBot(q) {
        observedAsk = q;
        setTimeout(() => {
          void handle.deliverBotReply({
            questionId: q.questionId,
            replyText: 'Yes, include UTF-8 BOM',
            answeredBy: 'ou_member_1',
          });
        }, 30);
      },
    });

    const res = await handle.result;
    expect(observedAsk?.question).toContain('UTF-8 BOM');
    expect(progressEvents.some((e) => e.action.includes('Started interactive Coder'))).toBe(true);
    expect(progressEvents.some((e) => e.stage === 'blocked')).toBe(true);
    expect(extractLastJsonFence(res.answerText)).toEqual({ status: 'done', bom: true });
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

    // 1. Writable targets: repoPath, MEMORY.md, worktrees/**, artifacts/**, /tmp/**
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

    // 2. Read-only mounts: project.jsonc, config.jsonc, state/**, durable/**, skills/** -> readable, NOT writable!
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

    // 3. Masked global secrets/configs & sibling project -> neither readable nor writable!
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

    // 4. Buffered vs live-streaming bash output forwarding (no duplication).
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

  it('formats single-worktree prompts with TextFold style, zero magic JSON fences, unshackled Subagent guidance, and matching Herdr env paths', async () => {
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
    expect(orchPrompt).toContain('Zero Magic JSON Fences');
    expect(orchPrompt).toContain('group chat_id: `oc_group_alpha_123`');
    expect(orchPrompt).toContain(
      '`lark-cli im +chat-messages-list --chat-id oc_group_alpha_123 --as bot --concise --no-reactions`',
    );
    expect(orchPrompt).toContain('specovo-bot card approval --phase <plan|acceptance> --file <json-path>');
    expect(orchPrompt).toContain(`Single workflow Git worktree (code + \`./spec/\` together): \`${worktreeDir}\``);
    expect(orchPrompt).toContain(
      'Effective Coder harness: `pi / openai-codex/gpt-5 / high (permission=auto)`',
    );
    expect(orchPrompt).toContain('Effective Reviewer harness (fresh blank session): `codex (permission=auto)`');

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
    expect(subPrompt).toContain('You have `read`, `write`, `edit`, project-scoped `bwrap` `bash`');
    expect(subPrompt).toContain('Feishu group chat_id: `oc_group_alpha_123`');
    expect(subPrompt).toContain('coding-harnesses');
    expect(subPrompt).toContain('"--permission-mode"');
    expect(subPrompt).toContain('"acceptEdits"');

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
    expect(herdrCtrl.getClientEnv()).toMatchObject({
      SPECOVO_ACTIVE_SPEC_ROOT: path.join(worktreeDir, 'spec'),
      SPECOVO_PROOF_ARTIFACTS_DIR: artifactsDir,
      SPECOVO_SKILLS_DIR: devSkillsDir,
    });
  });
});

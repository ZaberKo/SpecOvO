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
  AgentRuntimeError,
  SandboxedDurableExecutionEnv,
  extractLastJsonFence,
  runFreshGateReviewSubagent,
  runGenericSubagent,
  startGenericSubagent,
  synthesizeGateAuditVerdict,
  validatePreApprovalAuditVerdict,
  type PendingSubagentQuestion,
  type ProgressHeartbeatEvent,
  type ReviewerRunReport,
  type SandboxedBashRequest,
} from '../../src/agents/index.js';

describe('Task 12.3: Single Generic Subagent, <available_skills> & Fresh Gate Review Synthesis', () => {
  let tempDir: string;
  let specovoHome: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-sub-'));
    specovoHome = path.join(tempDir, 'specovo-home');
    await fs.writeFile(
      path.join(tempDir, 'service.ts'),
      'export function exportCsv() { return "id,name"; }\n',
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
      provider: 'faux-audit',
      models: [{ id: 'faux-auditor-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    return {
      faux,
      models,
      modelRef: { provider: 'faux-audit', modelId: 'faux-auditor-v1' } as const,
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

  it('runs generic Subagent in blank context with <available_skills>, lark-cli guardrails, strictly 4 tools (read/bash/report_progress/ask_bot), and kernel read_only stage', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const executedBash: SandboxedBashRequest[] = [];
    let observedToolNames: string[] = [];
    let observedSystemPrompt = '';

    faux.setResponses([
      (ctx) => {
        const extracted = extractPromptAndTools(ctx);
        observedToolNames = extracted.toolNames;
        observedSystemPrompt = extracted.promptText;
        return fauxAssistantMessage(
          [
            fauxToolCall('bash', {
              command:
                'grep exportCsv service.ts > /tmp/explore-probe.txt && cat /tmp/explore-probe.txt',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('exportCsv');
        return fauxAssistantMessage(
          [fauxToolCall('read', { path: path.join(tempDir, 'service.ts') })],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain('exportCsv');
        return fauxAssistantMessage(
          'The existing `exportCsv()` helper returns a comma-separated `"id,name"` header.',
        );
      },
    ]);

    const result = await runGenericSubagent({
      projectId: 'proj-alpha',
      task: 'Inspect service.ts and summarize exportCsv()',
      mode: 'sync',
      readOnly: true,
      label: 'explore',
      specovoHome,
      models,
      model: modelRef,
      cwd: tempDir,
      readableRoots: [tempDir, '/tmp'],
      bashExecutor: async (req) => {
        executedBash.push(req);
        return { exitCode: 0, stdout: 'export function exportCsv()\n', stderr: '' };
      },
      authorConversationId: '999999',
    });

    expect(observedToolNames).toEqual(['ask_bot', 'bash', 'read', 'report_progress']);
    expect(observedSystemPrompt).toContain('<available_skills>');
    expect(observedSystemPrompt).toContain('<name>spec-apply</name>');
    expect(observedSystemPrompt).toContain('<name>spec-verify</name>');
    expect(observedSystemPrompt).toContain('<name>coding-harnesses</name>');
    // Orchestrator-only spec skills MUST be hidden from Subagent <available_skills>!
    expect(observedSystemPrompt).not.toContain('<name>spec-grill</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-plan</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-bootstrap</name>');
    expect(observedSystemPrompt).not.toContain('<name>spec-sync</name>');
    expect(observedSystemPrompt).toContain('NEVER post Feishu chat or thread messages via `lark-cli im`');
    expect(observedSystemPrompt).toContain('NEVER mutate Project Control Base or Global Config Base');

    expect(executedBash).toHaveLength(1);
    expect(executedBash[0]?.stage).toBe('read_only');
    expect(executedBash[0]?.callerRole).toBe('subagent_internal');
    expect(result.blankInitialTranscriptVerified).toBe(true);
    expect(result.answerText).toContain('exportCsv()');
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
      changeSlug: 'csv-bom',
      threadId: 'omt_bom_1',
      task: 'Run coding supervision in Herdr',
      mode: 'async',
      readOnly: false,
      label: 'spec-apply',
      specovoHome,
      models,
      model: modelRef,
      cwd: tempDir,
      readableRoots: [tempDir, '/tmp'],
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

  it('grades clean routine Gate-1 Spec package as green via fresh generic Subagent fenced JSON (zero submit_audit_verdict tool)', async () => {
    const { faux, models, modelRef } = createFauxModels();
    let seenTools: string[] = [];

    faux.setResponses([
      (ctx) => {
        seenTools = extractPromptAndTools(ctx).toolNames;
        const userMessages = ctx.messages.filter((m) => m.role === 'user');
        expect(userMessages).toHaveLength(1);
        return fauxAssistantMessage(
          [
            'Independent Gate-1 review complete.',
            '```json',
            JSON.stringify({
              gate: 'gate_1',
              riskTier: 'green',
              recommendation: 'Recommend Accept',
              summary: 'Routine CSV column addition with 1:1 spec coverage and zero Global Updates.',
              checklistItems: [],
              blockingReasons: [],
            }),
            '```',
          ].join('\n'),
        );
      },
    ]);

    const audit = await runFreshGateReviewSubagent({
      models,
      model: modelRef,
      specovoHome,
      authorConversationId: '42',
      artifacts: {
        gate: 'gate_1',
        changeSlug: 'add-csv-timestamp',
        proposalMarkdown: [
          '# Change Proposal: Add CSV Timestamp',
          '',
          '## Why',
          'Include export generation timestamp header.',
          '',
          '## Affected Capabilities',
          '- `export/csv.md` (modified)',
          '',
          '## Out of Scope',
          '- Excel XLSX format.',
        ].join('\n'),
        deltaSpecs: {
          'export/csv.md':
            '## ADDED Requirements\n\n### Export Timestamp Header\nThe CSV exporter SHALL prepend an ISO-8601 timestamp.',
        },
        tasksMarkdown: '- [ ] 1.1 Add timestamp column and unit test.\n',
      },
    });

    expect(seenTools).not.toContain('submit_audit_verdict');
    expect(audit.blankInitialTranscriptVerified).toBe(true);
    expect(audit.auditorConversationId).not.toBe('42');
    expect(audit.verdict.riskTier).toBe('green');
    expect(audit.verdict.recommendation).toBe('Recommend Accept');
    expect(audit.verdict.checklistItems).toHaveLength(0);
    expect(audit.verdict.blockingReasons).toHaveLength(0);
  });

  it('escalates Gate-1 Global Updates and [AI-Assumption] deterministically to yellow even if Subagent returns green', async () => {
    const { faux, models, modelRef } = createFauxModels();

    faux.setResponses([
      fauxAssistantMessage(
        '```json\n{"gate":"gate_1","riskTier":"green","recommendation":"Recommend Accept","summary":"Looks fine.","checklistItems":[],"blockingReasons":[]}\n```',
      ),
    ]);

    const audit = await runFreshGateReviewSubagent({
      models,
      model: modelRef,
      artifacts: {
        gate: 'gate_1',
        changeSlug: 'add-rate-limiter',
        proposalMarkdown: [
          '# Change Proposal: Add Rate Limiter',
          '',
          '## Why',
          'Protect export API from bursts.',
          '',
          '## Affected Capabilities',
          '- `export/rate-limit.md` (new)',
          '',
          '## Out of Scope',
          '- Distributed Redis cluster.',
          '',
          '## Global Updates',
          '### `spec/CONSTITUTION.md`',
          '- Add token-bucket memory cap boundary.',
        ].join('\n'),
        deltaSpecs: {
          'export/rate-limit.md':
            '## Requirements & Scenarios\n\n### Per-User Burst Cap\n[AI Assumption] Default burst limit set to 60 requests per minute.',
        },
        tasksMarkdown: '- [ ] 1.1 Implement token bucket limiter.\n',
      },
    });

    expect(audit.verdict.riskTier).toBe('yellow');
    expect(audit.verdict.recommendation).toBe('Recommend Accept');
    expect(audit.verdict.checklistItems.map((i) => i.category)).toEqual(
      expect.arrayContaining(['global_update_or_dependency', 'plan_ai_assumption']),
    );
  });

  it('surfaces coding-time implicit decision, Not verified boundary, and postGate1SpecDeltas as Gate-2 yellow checklist items', async () => {
    const reviewerReport: ReviewerRunReport = {
      sessionId: 'rev-session-1',
      harness: 'codex',
      engine: 'codex',
      round: 1,
      passed: true,
      mustFix: [],
      notes: [],
      notVerifiedBoundaries: ['Live customer ERP webhook endpoint (no staging credentials)'],
      implicitDecisions: [
        {
          headline: '30-second retry timeout introduced during coding',
          rationale:
            'Coder implemented a 30-second retry timeout that was not explicitly stated in the Gate-1 approved Spec.',
          file: 'src/export/client.ts',
        },
      ],
      rawOutput: 'Passed with 1 implicit decision and 1 unverified external boundary.',
    };

    const verdict = synthesizeGateAuditVerdict(
      {
        gate: 'gate_2',
        changeSlug: 'erp-webhook-export',
        approvedProposalMarkdown: [
          '# Change Proposal: ERP Webhook Export',
          '## Why',
          'Push export notifications.',
          '## Affected Capabilities',
          '- `export/webhook.md`',
          '## Out of Scope',
          '- Retry UI.',
        ].join('\n'),
        approvedDeltaSpecs: {
          'export/webhook.md': '### Webhook Delivery\nSHALL send HTTP POST on completion.',
        },
        tasksMarkdown: '- [x] 1.1 Implement webhook client and unit tests.\n',
        postGate1SpecDeltas: [
          {
            filePath: 'changes/erp-webhook-export/specs/export/webhook.md',
            summary: 'Added exponential backoff note via mid-run Bot steer',
          },
        ],
        reviewerReport,
      },
      extractLastJsonFence(
        '```json\n{"riskTier":"yellow","recommendation":"Recommend Accept","summary":"Confirm implicit decision and boundary.","checklistItems":[],"blockingReasons":[]}\n```',
      ),
    );

    expect(verdict.riskTier).toBe('yellow');
    expect(verdict.recommendation).toBe('Recommend Accept');
    expect(verdict.checklistItems).toHaveLength(3);
    expect(verdict.checklistItems.map((i) => i.category)).toEqual(
      expect.arrayContaining([
        'post_gate_1_spec_delta',
        'coding_implicit_decision',
        'not_verified_boundary',
      ]),
    );
  });

  it('grades structured package.json prohibited dependency (zod) and unresolved Gate-2 Must Fix defects as red without false-flagging Chinese negation prose', () => {
    // 0. Chinese prose mentioning "严禁使用 zod" MUST NOT be falsely blocked as red!
    const chineseClean = synthesizeGateAuditVerdict({
      gate: 'gate_1',
      changeSlug: 'cn-clean-spec',
      proposalMarkdown: [
        '# Change Proposal',
        '## Why',
        '严禁使用 zod 或 acpx，所有校验必须使用 typebox。',
        '## Affected Capabilities',
        '- `validation/input.md`',
        '## Out of Scope',
        '- UI',
      ].join('\n'),
      deltaSpecs: {
        'validation/input.md': '### Validation\n严禁引入 zod，必须使用 typebox 校验。',
      },
      tasksMarkdown: '- [ ] 1.1 Validate with typebox.\n',
      packageJsonContent: JSON.stringify({ dependencies: { typebox: '^1.1.7' } }),
    });
    expect(chineseClean.riskTier).toBe('green');

    // 1. Structured package.json declaring `zod` -> deterministically forced red!
    const gate1Red = synthesizeGateAuditVerdict({
      gate: 'gate_1',
      changeSlug: 'bad-zod-dep',
      proposalMarkdown: [
        '# Change Proposal',
        '## Why',
        'Add schema validation.',
        '## Affected Capabilities',
        '- `validation/input.md`',
        '## Out of Scope',
        '- UI',
      ].join('\n'),
      deltaSpecs: {
        'validation/input.md': '### Validation\nSHALL parse requests.',
      },
      tasksMarkdown: '- [ ] 1.1 Install schema validator.\n',
      packageJsonContent: JSON.stringify({ dependencies: { zod: '^3.23.0' } }),
    });
    expect(gate1Red.riskTier).toBe('red');
    expect(gate1Red.recommendation).toBe('Recommend Reject');
    expect(gate1Red.blockingReasons.join(' ')).toMatch(/zod/i);

    // 2. Gate 2 with unresolved Reviewer Must Fix & unchecked task -> red!
    const gate2Red = synthesizeGateAuditVerdict({
      gate: 'gate_2',
      changeSlug: 'incomplete-build',
      approvedProposalMarkdown:
        '# Proposal\n## Affected Capabilities\n- `api/export.md`\n## Out of Scope\n- None',
      approvedDeltaSpecs: { 'api/export.md': '### Export\nSHALL handle errors.' },
      tasksMarkdown: '- [x] 1.1 Happy path\n- [ ] 1.2 Error path tests\n',
      reviewerReport: {
        sessionId: 'rev-2',
        harness: 'claude',
        engine: 'claude',
        round: 3,
        passed: false,
        mustFix: [
          {
            severity: 'must_fix',
            section: 'code_and_test_quality',
            summary: 'Missing error-path test for HTTP 500 response.',
            file: 'tests/export.test.ts',
            line: 24,
          },
        ],
        notes: [],
        notVerifiedBoundaries: [],
        implicitDecisions: [],
        rawOutput: 'Failed',
      },
    });
    expect(gate2Red.riskTier).toBe('red');
    expect(gate2Red.recommendation).toBe('Recommend Reject');
    expect(gate2Red.blockingReasons.length).toBeGreaterThanOrEqual(2);

    // Invalid inconsistent verdict payload rejected by TypeBox + node:assert validator:
    expect(() =>
      validatePreApprovalAuditVerdict({
        gate: 'gate_1',
        riskTier: 'green',
        recommendation: 'Recommend Reject',
        summary: 'Inconsistent',
        checklistItems: [],
        blockingReasons: [],
      }),
    ).toThrow(AgentRuntimeError);
  });

  it('forwards buffered stdout/stderr from non-streaming SandboxedBashExecutor in SandboxedDurableExecutionEnv.exec without duplicating streamed chunks', async () => {
    const envBuffered = new SandboxedDurableExecutionEnv({
      envId: 'test-buffered-exec',
      cwd: tempDir,
      projectId: 'proj-alpha',
      stage: 'pre_gate_1',
      readableRoots: [tempDir, '/tmp'],
      writableRoots: [],
      readOnlyMode: true,
      bashExecutor: async () => ({
        exitCode: 0,
        stdout: 'BUFFERED_STDOUT_LINE\n',
        stderr: 'BUFFERED_STDERR_WARN\n',
      }),
    });

    const collectedBuffered: Array<{ chunk: string; stream: string }> = [];
    const bufferedRes = await envBuffered.exec(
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
      cwd: tempDir,
      projectId: 'proj-alpha',
      stage: 'pre_gate_1',
      readableRoots: [tempDir, '/tmp'],
      writableRoots: [],
      readOnlyMode: true,
      bashExecutor: async (req) => {
        req.onOutput?.('LIVE_CHUNK_1\n', 'stdout');
        return {
          exitCode: 0,
          stdout: 'LIVE_CHUNK_1\n',
          stderr: '',
        };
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

  it('enforces language, zero-emoji low-pressure typography, Herdr env propagation, and stage-scoped launch hints in runtime prompts', async () => {
    const {
      buildOrchestratorSystemPrompt,
      buildGenericSubagentSystemPrompt,
      TaskHerdrSessionController,
    } = await import('../../src/agents/index.js');
    const { buildBatchRevisionPrompt } = await import('../../src/workflow/revision-author.js');

    const postGate1Prompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'th-1',
      baseBranch: 'main',
      initialized: true,
      activeChangeSlug: 'fix-csv',
      sandboxStage: 'post_gate_1',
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
    expect(postGate1Prompt).toContain(
      'Language Policy: Default strictly to English for ALL Spec files',
    );
    expect(postGate1Prompt).toContain('ALL internal agent-to-agent communication');
    expect(postGate1Prompt).toContain('match the user\'s thread language');
    expect(postGate1Prompt).toContain('Zero-Emoji, Airy Brevity');
    expect(postGate1Prompt).not.toContain('❓');
    expect(postGate1Prompt).toContain('never run `herdr` directly inside `Orchestrator` `bash`');
    expect(postGate1Prompt).toContain('never run `lark-cli docs +create`');
    expect(postGate1Prompt).toContain('Effective Coder harness: `pi / openai-codex/gpt-5 / high (permission=auto)`');
    expect(postGate1Prompt).toContain('Effective Reviewer harness (fresh blank session): `codex (permission=auto)`');

    const postGate2Prompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'th-1',
      baseBranch: 'main',
      initialized: true,
      activeChangeSlug: 'fix-csv',
      sandboxStage: 'post_gate_2_sync',
      effectiveDevelopment: {
        coder: { harness: 'claude', permission: 'auto', args: [] },
        reviewer: { harness: 'codex', permission: 'auto', args: [] },
      },
    });
    // `post_gate_2_sync` runs `spec-sync`, so Coder/Reviewer summaries are omitted to prevent distraction.
    expect(postGate2Prompt).not.toContain('Effective Coder harness');

    const subPrompt = buildGenericSubagentSystemPrompt({
      projectId: 'proj-alpha',
      mode: 'async',
      readOnly: false,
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
    expect(subPrompt).toContain('never execute `Orchestrator`-only skills');
    expect(subPrompt).toContain('NEVER run `lark-cli docs +create`');
    expect(subPrompt).toContain('coding-harnesses');
    expect(subPrompt).toContain('"--permission-mode"');
    expect(subPrompt).toContain('"acceptEdits"');

    const worktreeRoot = path.join(tempDir, 'projects', 'proj-alpha', 'worktrees', 'fix-csv');
    const codeWt = path.join(worktreeRoot, 'code');
    const specWt = path.join(worktreeRoot, 'spec');
    const artifactsDir = path.join(worktreeRoot, 'artifacts');
    const devSkillsDir = path.join(tempDir, 'skills', 'development');
    await fs.mkdir(codeWt, { recursive: true });
    await fs.mkdir(specWt, { recursive: true });
    const herdrCtrl = new TaskHerdrSessionController({
      specovoHome: tempDir,
      project: {
        id: 'proj-alpha',
        repoPath: tempDir,
        baseBranch: 'main',
        maintainers: ['ou_m1'],
        initialized: true,
      },
      task: {
        slug: 'fix-csv',
        projectId: 'proj-alpha',
        stage: 'coding',
        threadId: 'th-1',
        requesterId: 'ou_m1',
      },
      codeWorktreePath: codeWt,
      specWorktreePath: specWt,
      artifactsDirPath: artifactsDir,
      skillsDirPath: devSkillsDir,
    });
    expect(herdrCtrl.getClientEnv()).toMatchObject({
      SPECOVO_ACTIVE_SPEC_ROOT: specWt,
      SPECOVO_PROOF_ARTIFACTS_DIR: artifactsDir,
      SPECOVO_SKILLS_DIR: devSkillsDir,
    });

    const revPrompt = buildBatchRevisionPrompt({
      project: {
        id: 'proj-alpha',
        repoPath: tempDir,
        baseBranch: 'main',
        chatId: 'oc_1',
        maintainers: ['ou_m1'],
        members: [],
        initialized: true,
      },
      task: {
        slug: 'fix-csv',
        projectId: 'proj-alpha',
        threadId: 'th-1',
        requesterId: 'ou_m1',
        stage: 'intake',
        revisionRound: 1,
        flaggedDecisions: [],
        checkedDecisions: [],
        approvalState: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      reason: 'gate1_request_changes',
      operatorId: 'ou_m1',
      specWorktreePath: specWt,
      changeDir: path.join(specWt, 'changes', 'fix-csv'),
      docToken: 'doxcn_gate1_test',
      comments: [],
      nextRound: 2,
    });
    expect(revPrompt).toContain('Review Cloud Doc token: doxcn_gate1_test');
    expect(revPrompt).toContain('do NOT call `+resolve-comment` manually');
  });
});

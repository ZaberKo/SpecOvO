import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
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
  runExploreSubagent,
  runPreApprovalAuditorSubagent,
  validatePreApprovalAuditVerdict,
  type ReviewerRunReport,
  type SandboxedBashRequest,
} from '../../src/agents/index.js';

describe('Task 4.2: Stateless Research & Fresh-Context Pre-Approval Auditor Subagents', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-agents-sub-'));
    await fs.writeFile(
      path.join(tempDir, 'service.ts'),
      'export function exportCsv() { return "id,name"; }\n',
      'utf8',
    );
  });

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

  it('runs stateless Explore Subagent in blank context under kernel read_only stage without brittle shell-command regex blocks', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const executedBash: SandboxedBashRequest[] = [];

    faux.setResponses([
      // Attempt 1: read-only bash pipeline writing ephemeral scratch to /tmp -> allowed & routed with stage="read_only"!
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'grep exportCsv service.ts > /tmp/explore-probe.txt && cat /tmp/explore-probe.txt' })],
        { stopReason: 'toolUse' },
      ),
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

    const result = await runExploreSubagent({
      projectId: 'proj-alpha',
      prompt: 'Inspect service.ts and summarize exportCsv()',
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

    expect(executedBash).toHaveLength(1);
    expect(executedBash[0]?.stage).toBe('read_only');
    expect(result.answerText).toContain('exportCsv()');
    expect(result.subagentConversationId).not.toBe('999999');
  });

  it('grades clean routine Gate-1 Spec package as green (Recommend Accept) in a fresh blank-context Subagent', async () => {
    const { faux, models, modelRef } = createFauxModels();

    faux.setResponses([
      (ctx) => {
        // Verify blank initial context: zero prior conversation messages before the single audit prompt!
        const userMessages = ctx.messages.filter((m) => m.role === 'user');
        expect(userMessages).toHaveLength(1);
        return fauxAssistantMessage(
          [
            fauxToolCall('submit_audit_verdict', {
              gate: 'gate_1',
              riskTier: 'green',
              recommendation: 'Recommend Accept',
              summary: 'Routine CSV column addition with 1:1 spec coverage and zero Global Updates.',
              checklistItems: [],
              blockingReasons: [],
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
    ]);

    const audit = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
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

    expect(audit.blankInitialTranscriptVerified).toBe(true);
    expect(audit.auditorConversationId).not.toBe('42');
    expect(audit.verdict.riskTier).toBe('green');
    expect(audit.verdict.recommendation).toBe('Recommend Accept');
    expect(audit.verdict.checklistItems).toHaveLength(0);
    expect(audit.verdict.blockingReasons).toHaveLength(0);
  });

  it('grades Gate-1 proposal with Global Updates and AI-assumed plan default as yellow with discrete checklist items', async () => {
    const { faux, models, modelRef } = createFauxModels();

    // Even if the model tries to return `green`, deterministic artifact checks escalate Global Updates + AI assumptions to `yellow`!
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_1',
            riskTier: 'green',
            recommendation: 'Recommend Accept',
            summary: 'Looks fine.',
            checklistItems: [],
            blockingReasons: [],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    ]);

    const audit = await runPreApprovalAuditorSubagent({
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

  it('surfaces coding-time implicit 30-second retry assumption and Not verified webhook boundary as Gate-2 yellow checklist items', async () => {
    const { faux, models, modelRef } = createFauxModels();

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_2',
            riskTier: 'yellow',
            recommendation: 'Recommend Accept',
            summary:
              'Recommend Accept conditional on confirming 30-second retry timeout and external webhook boundary.',
            checklistItems: [
              {
                id: 'item-retry',
                category: 'coding_implicit_decision',
                headline: '30-second retry timeout introduced during coding',
                rationale:
                  'Coder implemented a 30-second retry timeout not explicitly stated in Gate-1 approved Spec.',
                sourcePath: 'src/export/client.ts',
              },
            ],
            blockingReasons: [],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    ]);

    const reviewerReport: ReviewerRunReport = {
      sessionId: 'rev-session-1',
      presetKey: 'codex',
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

    const audit = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
      artifacts: {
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
        reviewerReport,
      },
    });

    expect(audit.verdict.riskTier).toBe('yellow');
    expect(audit.verdict.recommendation).toBe('Recommend Accept');
    expect(audit.verdict.checklistItems).toHaveLength(2);
    expect(
      audit.verdict.checklistItems.some(
        (item) =>
          item.category === 'coding_implicit_decision' &&
          item.headline.includes('30-second retry timeout'),
      ),
    ).toBe(true);
    expect(
      audit.verdict.checklistItems.some(
        (item) =>
          item.category === 'not_verified_boundary' &&
          item.headline.includes('ERP webhook'),
      ),
    ).toBe(true);
  });

  it('grades structured package.json prohibited dependency (zod) and unresolved Gate-2 Must Fix defects as red without false-flagging Chinese negation prose', async () => {
    const { faux, models, modelRef } = createFauxModels();

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_1',
            riskTier: 'green',
            recommendation: 'Recommend Accept',
            summary: 'Clean Chinese constitution note.',
            checklistItems: [],
            blockingReasons: [],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_1',
            riskTier: 'green',
            recommendation: 'Recommend Accept',
            summary: 'Attempted rubber stamp on structured package.json with zod.',
            checklistItems: [],
            blockingReasons: [],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_2',
            riskTier: 'red',
            recommendation: 'Recommend Reject',
            summary: 'Recommend Reject due to unresolved missing error-path test.',
            checklistItems: [],
            blockingReasons: ['Missing error-path test for HTTP 500 response.'],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('submit_audit_verdict', {
            gate: 'gate_2',
            riskTier: 'green',
            recommendation: 'Recommend Accept',
            summary: 'All Reviewer scenarios passed.',
            checklistItems: [],
            blockingReasons: [],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    ]);

    // 0. Chinese prose mentioning "严禁使用 zod" MUST NOT be falsely blocked as red!
    const chineseNegationAudit = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
      artifacts: {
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
      },
    });
    expect(chineseNegationAudit.verdict.riskTier).toBe('green');

    // 1. Structured package.json declaring `zod` -> deterministically forced red!
    const gate1Red = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
      artifacts: {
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
      },
    });

    expect(gate1Red.verdict.riskTier).toBe('red');
    expect(gate1Red.verdict.recommendation).toBe('Recommend Reject');
    expect(gate1Red.verdict.blockingReasons.join(' ')).toMatch(/zod/i);

    // 2. Gate 2 with unresolved Reviewer Must Fix & unchecked task -> red!
    const gate2Red = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
      artifacts: {
        gate: 'gate_2',
        changeSlug: 'incomplete-build',
        approvedProposalMarkdown:
          '# Proposal\n## Affected Capabilities\n- `api/export.md`\n## Out of Scope\n- None',
        approvedDeltaSpecs: { 'api/export.md': '### Export\nSHALL handle errors.' },
        tasksMarkdown: '- [x] 1.1 Happy path\n- [ ] 1.2 Error path tests\n',
        reviewerReport: {
          sessionId: 'rev-2',
          presetKey: 'cc',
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
      },
    });
    expect(gate2Red.verdict.riskTier).toBe('red');

    // 3. Gate 2 with Bot-steered post-Gate-1 Spec delta elevates deterministically to `yellow` with explicit confirmation item!
    const gate2WithPostGate1SpecDelta = await runPreApprovalAuditorSubagent({
      models,
      model: modelRef,
      artifacts: {
        gate: 'gate_2',
        changeSlug: 'page-orders',
        approvedProposalMarkdown:
          '# Proposal\n## Affected Capabilities\n- `orders/pagination.md`\n## Out of Scope\n- None',
        approvedDeltaSpecs: {
          'orders/pagination.md': '### Cursor Query\nSHALL accept cursor pagination.',
        },
        tasksMarkdown: '- [x] 1.1 Implement cursor pagination\n',
        postGate1SpecDeltas: [
          {
            filePath: 'changes/page-orders/specs/orders/pagination.md',
            summary: 'Modified since Gate 1 (plan(page-orders): switch to cursor pagination)',
          },
        ],
        reviewerReport: {
          sessionId: 'rev-3',
          presetKey: 'cc',
          engine: 'claude',
          round: 1,
          passed: true,
          mustFix: [],
          notes: [],
          notVerifiedBoundaries: [],
          implicitDecisions: [],
          rawOutput: 'Passed',
        },
      },
    });
    expect(gate2WithPostGate1SpecDelta.verdict.riskTier).toBe('yellow');
    expect(
      gate2WithPostGate1SpecDelta.verdict.checklistItems.some(
        (item) =>
          item.category === 'post_gate_1_spec_delta' &&
          item.headline.includes('changes/page-orders/specs/orders/pagination.md'),
      ),
    ).toBe(true);

    expect(gate2Red.verdict.riskTier).toBe('red');
    expect(gate2Red.verdict.recommendation).toBe('Recommend Reject');
    expect(gate2Red.verdict.blockingReasons.length).toBeGreaterThanOrEqual(2);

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
});

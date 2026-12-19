import fs from 'node:fs/promises';
import path from 'node:path';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import { branchExists } from '../../src/execution/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  PROGRESS_CARD_ACTIONS,
} from '../../src/feishu/cards/index.js';
import {
  WorkflowError,
  buildBaselineChangeFiles,
  createSpecovoWorkflowRuntime,
  deriveTaskSlugFromPrompt,
  resolveChangeDir,
} from '../../src/workflow/index.js';
import {
  createSimulatedCliBashExecutor,
  createWorkflowTestSandbox,
  writeChangeFilesInWorktree,
} from './helpers.js';

describe('Task 5.1 & 5.2: Mid-Execution Interruption, Retry Recovery & Security Boundaries', () => {
  it('answers casual in-flight Q&A without disturbing running spec-apply Subagent, then cancels Subagent and rolls back Code worktree on mid-flight requirement change', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    let coderStartedResolve!: () => void;
    const coderStarted = new Promise<void>((resolve) => {
      coderStartedResolve = resolve;
    });

    sb.fauxOrch.setResponses([
      fauxAssistantMessage('Captured contact CSV export request; ready to compile Gate-1 plan.'),
      fauxAssistantMessage('Coder CLI is currently running step 1.1 in the sandboxed Code worktree.'),
      fauxAssistantMessage(
        'Cancelled active build and rolled back Code worktree. Updating Spec delta to add the phone number column before re-submitting Gate 1.',
      ),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: async (req) => {
        if (req.command.includes('Execute spec-apply for approved change')) {
          coderStartedResolve();
          return new Promise((resolve) => {
            const finishCancel = () => {
              resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true });
            };
            if (req.signal?.aborted) {
              finishCancel();
              return;
            }
            req.signal?.addEventListener('abort', finishCancel, { once: true });
          });
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'export-contacts',
        threadId: 'omt_inflight_1',
        rootMessageId: 'om_root_inflight_1',
        requesterId: 'ou_member_1',
      });

      // Requester opens the Orchestrator thread during intake
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'omt_inflight_1',
        rootMessageId: 'om_root_inflight_1',
        messageId: 'om_root_inflight_1',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Export contacts to CSV',
        rawText: '@Bot Export contacts to CSV',
        timestamp: new Date().toISOString(),
      });

      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'export-contacts',
        proposalMd: [
          '# Change Proposal: Export Contacts CSV',
          '',
          '## Why',
          'Export contact list to CSV.',
          '',
          '## Affected Capabilities',
          '- `contacts/export.md` (new)',
          '',
          '## Out of Scope',
          '- vCard export',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Export contact email column\n',
        deltaSpecs: {
          'contacts/export.md': [
            '# Contacts CSV Export',
            '',
            '## Purpose & Scope',
            'Exports contact rows.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Contact Columns',
            'Exports SHALL include name and email columns.',
            '',
          ].join('\n'),
        },
      });

      const g1 = await runtime.gate.submitGate1ForReview('export-svc', 'export-contacts');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'export-contacts',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });

      // Wait until background Coder CLI is actively running
      await coderStarted;
      expect(runtime.gate.isExecutionRunning('export-svc', 'export-contacts')).toBe(true);
      const runningTask = sb.store.readTaskState('export-svc', 'export-contacts');
      const codeWt = runningTask.codeWorktreePath!;

      // 1. Casual progress question in-thread -> answered immediately without disturbing Subagent!
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'omt_inflight_1',
        rootMessageId: 'om_root_inflight_1',
        messageId: 'om_qa_1',
        senderId: 'ou_member_2',
        senderName: 'Teammate',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Which step is running now?',
        rawText: 'Which step is running now?',
        timestamp: new Date().toISOString(),
      });
      expect(runtime.gate.isExecutionRunning('export-svc', 'export-contacts')).toBe(true);

      // 1b. Non-requester Member (`ou_member_2`) attempting mid-flight requirement edit is denied without cancelling Subagent!
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'omt_inflight_1',
        rootMessageId: 'om_root_inflight_1',
        messageId: 'om_unauth_pivot',
        senderId: 'ou_member_2',
        senderName: 'Teammate',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Also add a home address column to the export',
        rawText: 'Also add a home address column to the export',
        timestamp: new Date().toISOString(),
      });
      expect(runtime.gate.isExecutionRunning('export-svc', 'export-contacts')).toBe(true);

      // 2. Requester (`ou_member_1`) modifies requirements mid-execution -> cancels Subagent & rolls back Code worktree!
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'omt_inflight_1',
        rootMessageId: 'om_root_inflight_1',
        messageId: 'om_pivot_1',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Also add a phone number column to the export',
        rawText: 'Also add a phone number column to the export',
        timestamp: new Date().toISOString(),
      });
      await runtime.gate.whenIdle();

      expect(runtime.gate.isExecutionRunning('export-svc', 'export-contacts')).toBe(false);
      await expect(fs.access(codeWt)).rejects.toThrow();
      expect(await branchExists(sb.targetRepoPath, 'specovo/code/export-contacts')).toBe(false);

      const resetTask = sb.store.readTaskState('export-svc', 'export-contacts');
      expect(resetTask.stage).toBe('intake');
      expect(resetTask.codeWorktreePath).toBeUndefined();
      expect(resetTask.approvalState.gate1?.status).toBe('changes_requested');
    } finally {
      await runtime.dispose();
    }
  });

  it('transitions task to blocked when Coder fails, restricts [ Retry ] strictly to Maintainers, and recovers cleanly on retry', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    let failNextCoder = true;
    const sim = createSimulatedCliBashExecutor();
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: async (req) => {
        if (failNextCoder && req.command.includes('Execute spec-apply')) {
          failNextCoder = false;
          return { exitCode: 1, stdout: '', stderr: 'Simulated transient CLI network error' };
        }
        return sim.bashExecutor(req);
      },
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'flaky-cli-task',
        threadId: 'omt_retry_1',
        rootMessageId: 'om_root_retry_1',
        requesterId: 'ou_member_1',
      });

      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'flaky-cli-task',
        proposalMd: [
          '# Change Proposal: Add Health Ping',
          '',
          '## Why',
          'Expose deterministic health check helper.',
          '',
          '## Affected Capabilities',
          '- `health/ping.md` (new)',
          '',
          '## Out of Scope',
          '- Prometheus scraping',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Implement health ping\n',
        deltaSpecs: {
          'health/ping.md': [
            '# Health Ping',
            '',
            '## Purpose & Scope',
            'Returns health status.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Ping Response',
            'Health check MUST return ok.',
            '',
          ].join('\n'),
        },
      });

      const g1 = await runtime.gate.submitGate1ForReview('export-svc', 'flaky-cli-task');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'flaky-cli-task',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      expect(sb.store.readTaskState('export-svc', 'flaky-cli-task').stage).toBe('blocked');

      // Regular Member cannot tap `[ Retry ]`
      const deniedRetry = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Requester' },
        action: {
          value: {
            projectId: 'export-svc',
            taskSlug: 'flaky-cli-task',
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      });
      expect(deniedRetry.toast?.type).toBe('error');

      // Maintainer taps `[ Retry ]` -> recovers and reaches Gate 2 (`outcome_review`)!
      const okRetry = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            projectId: 'export-svc',
            taskSlug: 'flaky-cli-task',
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      });
      expect(okRetry.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      expect(sb.store.readTaskState('export-svc', 'flaky-cli-task').stage).toBe('outcome_review');
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects path-traversal capability keys, invalid change slugs, and collision-proof slug derivation', async () => {
    expect(() => resolveChangeDir('/tmp/spec-wt', '../escape')).toThrow();
    expect(() =>
      buildBaselineChangeFiles('proj-a', {
        capabilities: {
          '../escape/bad.md': '# Bad\n',
        },
      }),
    ).toThrow(WorkflowError);
    expect(() =>
      buildBaselineChangeFiles('proj-a', {
        capabilities: {
          'flat.md': '# Missing domain folder\n',
        },
      }),
    ).toThrow(WorkflowError);

    const existing = new Set(['fix-csv-export', 'fix-csv-export-omt123']);
    const derived = deriveTaskSlugFromPrompt('Fix CSV export!', 'omt_123', existing);
    expect(derived).toBe('fix-csv-export-omt123-2');

    // Verify zero prohibited role identifiers exist anywhere in src/workflow/*.ts
    const workflowDir = path.resolve('src/workflow');
    const entries = await fs.readdir(workflowDir);
    for (const file of entries.filter((f) => f.endsWith('.ts'))) {
      const content = await fs.readFile(path.join(workflowDir, file), 'utf8');
      expect(content).not.toMatch(/\bWorker\b/);
    }
  });
});

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import { branchExists, getRefSha, runGit } from '../../src/execution/index.js';
import { CHANGES_FLOW_FIELDS } from '../../src/feishu/bitable/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  PROGRESS_CARD_ACTIONS,
} from '../../src/feishu/cards/index.js';
import { ReviewDocLockedError } from '../../src/feishu/docs/index.js';
import { DocxBlockType } from '../../src/feishu/types.js';
import { createSpecovoWorkflowRuntime } from '../../src/workflow/index.js';
import {
  createSimulatedCliBashExecutor,
  createWorkflowTestSandbox,
  writeChangeFilesInWorktree,
} from './helpers.js';

describe('Task 5.1: End-to-End Gate-1 & Gate-2 State Machine, Batch Revisions & Reconciliation', () => {
  it('enforces Maintainer authorization, yellow anti-rubber-stamp checker lock, sibling DM card lock, Bitable Gate-2 approval, paired Spec-first merge, Merged archive card, and Bitable one-click revert', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a', 'ou_maint_b'],
      members: ['ou_member_1'],
    });

    const { bashExecutor, recordedRequests } = createSimulatedCliBashExecutor({
      onReviewerRun: () => ({
        mustFix: [],
        notes: [{ section: 'code_and_test_quality', summary: 'CSV export verified live.' }],
        notVerifiedBoundaries: [],
        implicitDecisions: [
          {
            headline: 'Defaulted batch stream flush timeout to 30 seconds',
            rationale: 'Gate-1 Spec omitted explicit stream flush timeout; defaulted to 30s.',
            file: 'src/add-csv-export.ts',
          },
        ],
      }),
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor,
      resolveMemberName: (_pid, openId) =>
        openId === 'ou_maint_a'
          ? 'Maintainer Alice'
          : openId === 'ou_maint_b'
            ? 'Maintainer Bob'
            : 'Dev Member',
    });

    const syncEngine = new sb.BitableSyncEngine({
      store: sb.store,
      api: sb.bitableApi,
      provisioner: sb.provisioner,
      callbacks: runtime.gate.createBitableCallbacks(),
    });
    runtime.gate.attachBitableSync(syncEngine);
    await syncEngine.reconcileAll();

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'add-csv-export',
        threadId: 'omt_csv_1',
        rootMessageId: 'om_root_csv_1',
        requesterId: 'ou_member_1',
        requesterName: 'Dev Member',
        title: 'Add RFC 4180 CSV Export',
      });

      // Code worktree MUST NOT exist prior to Gate-1 approval.
      expect(task.codeWorktreePath).toBeUndefined();

      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'add-csv-export',
        proposalMd: [
          '# Change Proposal: Add RFC 4180 CSV Export',
          '',
          '## Why',
          'Allow users to download filtered records as RFC 4180 CSV.',
          '',
          '## Affected Capabilities',
          '- `export/csv.md` (new)',
          '',
          '## Out of Scope',
          '- Excel binary `.xlsx` exports',
          '',
          '## Global Updates',
          '',
          '### `spec/OVERVIEW.md`',
          '',
          '#### `## 2. Glossary`',
          '- **CSV Stream**: RFC 4180 UTF-8 comma-separated export.',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Implement RFC 4180 CSV formatter\n',
        deltaSpecs: {
          'export/csv.md': [
            '# CSV Export',
            '',
            '## Purpose & Scope',
            'Owns RFC 4180 CSV serialization.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Quoted Strings',
            'The service MUST wrap string fields containing commas in double quotes.',
            '',
          ].join('\n'),
        },
      });

      const gate1Sub = await runtime.gate.submitGate1ForReview('export-svc', 'add-csv-export');
      expect(gate1Sub.riskTier).toBe('yellow');
      expect(gate1Sub.dispatchedMaintainers).toEqual(['ou_maint_a', 'ou_maint_b']);
      expect(runtime.gate.getMirror('export-svc').isReviewDocLocked(gate1Sub.reviewDocId)).toBe(
        true,
      );

      // 1. Non-Maintainer Member attempts DM approval -> rejected by backend TypeScript.
      const unauthorizedRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Dev Member' },
        action: {
          value: {
            approvalSessionId: gate1Sub.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'add-csv-export',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(unauthorizedRes.toast?.type).toBe('error');
      expect(sb.store.readTaskState('export-svc', 'add-csv-export').stage).toBe('plan_review');

      // 2. Maintainer Alice taps [ Approve ] WITHOUT ticking yellow checker -> blocked!
      const untickedRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: gate1Sub.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'add-csv-export',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(untickedRes.toast?.type).toBe('warning');
      expect(untickedRes.toast?.content).toContain('confirm all flagged items');
      expect(sb.store.readTaskState('export-svc', 'add-csv-export').stage).toBe('plan_review');

      // 3. Maintainer Alice ticks the flagged decision checker, then approves Gate 1.
      const flaggedId = sb.store.readTaskState('export-svc', 'add-csv-export')
        .flaggedDecisions[0]!;
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          checked: true,
          value: {
            approvalSessionId: gate1Sub.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'add-csv-export',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
            decisionId: flaggedId,
          },
        },
      });

      const approvedGate1Res = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: gate1Sub.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'add-csv-export',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approvedGate1Res.toast?.type).toBe('success');

      // Verify sibling Maintainer Bob's DM card locked in-place immediately!
      const bobDmRecord = runtime.gate
        .getActiveApprovalSession('export-svc', 'add-csv-export', 'gate_1')!
        .getDispatchedCards()
        .get('ou_maint_b')!;
      const bobLockedCardJson = JSON.stringify(sb.feishu.cards.get(bobDmRecord.cardId));
      expect(bobLockedCardJson).toContain('Handled by Maintainer Alice: Approved');

      // Wait for background Coder + fresh-session Reviewer + Gate-2 pre-review submission.
      await runtime.gate.whenIdle();

      // Verify Coder and Reviewer ran in distinct sessions even though both slots use preset `cc`.
      const cliRuns = recordedRequests.filter(
        (r) =>
          r.command.includes('Execute spec-apply') ||
          r.command.includes('Perform an independent, fresh-context Gate-2 verification'),
      );
      expect(cliRuns).toHaveLength(2);
      expect(cliRuns[0]?.env?.SPECOVO_CLI_SESSION_ID).toBeTruthy();
      expect(cliRuns[1]?.env?.SPECOVO_CLI_SESSION_ID).toBeTruthy();
      expect(cliRuns[0]?.env?.SPECOVO_CLI_SESSION_ID).not.toBe(
        cliRuns[1]?.env?.SPECOVO_CLI_SESSION_ID,
      );

      const atGate2 = sb.store.readTaskState('export-svc', 'add-csv-export');
      expect(atGate2.stage).toBe('outcome_review');
      expect(atGate2.riskTier).toBe('yellow'); // Implicit 30s timeout surfaced as yellow!
      expect(atGate2.gate2DocToken).toBeTruthy();

      // 4. Maintainer Bob approves Gate 2 via `Changes Flow Table` (Bitable):
      // Empty remark on yellow gate MUST be rejected by anti-rubber-stamp guard first.
      const binding = sb.provisioner.getProjectBinding('export-svc')!;
      const rows = await sb.bitableApi.listRecords(
        binding.appToken,
        binding.changesFlowTableId,
      );
      const taskRow = rows.find(
        (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === 'add-csv-export',
      )!;

      sb.bitableApi.simulateUserUiEdit({
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        fields: {
          [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
          [CHANGES_FLOW_FIELDS.approvalRemark]: '',
        },
      });
      const blockedBitable = await syncEngine.handleInboundEvent({
        action: 'record_edited',
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        operatorId: 'ou_maint_b',
        fields: {
          [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
          [CHANGES_FLOW_FIELDS.approvalRemark]: '',
        },
      });
      expect(blockedBitable.status).toBe('rejected_anti_rubber_stamp');

      // Maintainer Bob enters explicit confirmation remark in Changes Flow Table -> unlocks Gate 2!
      const validRemark = 'Confirmed 30s batch stream flush timeout is acceptable';
      sb.bitableApi.simulateUserUiEdit({
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        fields: {
          [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
          [CHANGES_FLOW_FIELDS.approvalRemark]: validRemark,
        },
      });
      const acceptedBitable = await syncEngine.handleInboundEvent({
        action: 'record_edited',
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        operatorId: 'ou_maint_b',
        fields: {
          [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
          [CHANGES_FLOW_FIELDS.approvalRemark]: validRemark,
        },
      });
      expect(acceptedBitable.status).toBe('applied');

      // Both Alice and Bob's Gate-2 DM cards lock in-place from the Bitable decision!
      const gate2Controller = runtime.gate.getActiveApprovalSession(
        'export-svc',
        'add-csv-export',
        'gate_2',
      )!;
      expect(gate2Controller.isLocked()).toBe(true);
      const aliceGate2Card = sb.feishu.cards.get(
        gate2Controller.getDispatchedCards().get('ou_maint_a')!.cardId,
      );
      expect(JSON.stringify(aliceGate2Card)).toContain('Handled by Maintainer Bob: Approved');

      await runtime.gate.whenIdle();

      // 5. Verify paired Spec & Code baseBranch (`develop`) merge, Cloud Docs archive, and Merged card!
      const mergedTask = sb.store.readTaskState('export-svc', 'add-csv-export');
      expect(mergedTask.stage).toBe('merged');
      expect(mergedTask.specCommitSha).toBeTruthy();
      expect(mergedTask.codeCommitSha).toBeTruthy();

      const specRepoPath = runtime.worktreeManager.getSpecRepoPath('export-svc');
      const livingCsvSpec = await fs.readFile(
        path.join(specRepoPath, 'specs', 'export', 'csv.md'),
        'utf8',
      );
      expect(livingCsvSpec).toContain('wrap string fields containing commas in double quotes');
      const mergedImpl = await fs.readFile(
        path.join(sb.targetRepoPath, 'src', 'add-csv-export.ts'),
        'utf8',
      );
      expect(mergedImpl).toContain('implemented_add_csv_export');

      // Cloud Docs mirrored living specs & moved changes/add-csv-export to changes/archive/
      const mirrorSnap = runtime.gate.getMirror('export-svc').getSnapshot();
      expect(mirrorSnap.documents['OVERVIEW']).toBeTruthy();
      expect(mirrorSnap.documents['specs/export/csv']).toBeTruthy();
      expect(sb.feishu.movedFolders.length).toBeGreaterThanOrEqual(1);

      // Thread progress card archived cleanly to `Merged` with ZERO buttons (and no Revert button)
      const progressController = runtime.gate.getProgressCard('export-svc', 'add-csv-export')!;
      expect(progressController.getState().stage).toBe('merged');
      const progressCardJson = JSON.stringify(
        sb.feishu.cards.get(progressController.getCardId()!),
      );
      expect(progressCardJson).toContain('Merged');
      expect(progressCardJson).not.toContain('Revert');
      expect(progressCardJson).not.toContain('"tag":"button"');

      // 6. Maintainer triggers one-click paired `git revert` from `Changes Flow Table`!
      sb.bitableApi.simulateUserUiEdit({
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        fields: {
          [CHANGES_FLOW_FIELDS.oneClickRevert]: 'Revert',
        },
      });
      const revertRes = await syncEngine.handleInboundEvent({
        action: 'record_edited',
        appToken: binding.appToken,
        tableId: binding.changesFlowTableId,
        recordId: taskRow.recordId,
        operatorId: 'ou_maint_a',
        fields: {
          [CHANGES_FLOW_FIELDS.oneClickRevert]: 'Revert',
        },
      });
      expect(revertRes.status).toBe('applied');
      const revertedTask = sb.store.readTaskState('export-svc', 'add-csv-export');
      expect(revertedTask.stage).toBe('reverted');
      expect(revertedTask.revertSpecCommitSha).toBeTruthy();
      expect(revertedTask.revertCodeCommitSha).toBeTruthy();
    } finally {
      await syncEngine.stop();
      await runtime.dispose();
    }
  });

  it('processes batch inline Cloud Doc comments on Gate-1 [ Request Changes ], maps quotes to canonical Git files, resolves comment threads, and renders Round 2 with Revision Delta and collapsed untouched sections', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: createSimulatedCliBashExecutor().bashExecutor,
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'batch-comment-rev',
        threadId: 'omt_batch_1',
        rootMessageId: 'om_root_batch_1',
        requesterId: 'ou_member_1',
      });

      const changeDir = await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'batch-comment-rev',
        proposalMd: [
          '# Change Proposal: Batch Export & Audit Logging',
          '',
          '## Why',
          'Export filtered rows up to 5,000 items per batch and log export downloads.',
          '',
          '## Affected Capabilities',
          '- `export/csv.md` (new)',
          '- `audit/download-log.md` (new)',
          '',
          '## Out of Scope',
          '- Scheduled email delivery',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Implement CSV batch limit and download audit entry\n',
        deltaSpecs: {
          'export/csv.md': [
            '# CSV Batch Export',
            '',
            '## Purpose & Scope',
            'Owns CSV export pagination and delimiter rules.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Batch Row Ceiling',
            'Each CSV export request SHALL return at most 5,000 rows.',
            '',
            '### Column Delimiter',
            'Exports MUST separate columns using ASCII comma delimiters.',
            '',
          ].join('\n'),
          'audit/download-log.md': [
            '# Export Download Audit Log',
            '',
            '## Purpose & Scope',
            'Records every export download event.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Immutable Download Entry',
            'Every completed export MUST append an immutable operator timestamp entry.',
            '',
          ].join('\n'),
        },
      });

      const round1 = await runtime.gate.submitGate1ForReview('export-svc', 'batch-comment-rev');
      expect(round1.round).toBe(1);
      expect(round1.riskTier).toBe('green');

      // Review Cloud Doc MUST stay locked against accidental rewrites while Maintainers comment.
      const mirror = runtime.gate.getMirror('export-svc');
      expect(mirror.isReviewDocLocked(round1.reviewDocId)).toBe(true);
      await expect(
        mirror.publishReviewDocForGate({
          changeSlug: 'batch-comment-rev',
          reviewInput: {
            gate: 'gate_1',
            taskSlug: 'batch-comment-rev',
            title: 'Attempted background overwrite',
            revisionRound: 1,
            goalSummary: 'Should fail while locked.',
            outOfScope: [],
            removedOrBreaking: [],
            items: [],
          },
          allowUnlockForNextRound: false,
        }),
      ).rejects.toBeInstanceOf(ReviewDocLockedError);

      // Maintainer highlights 3 passages across `proposal.md` and `specs/export/csv.md`
      // (leaving `specs/audit/download-log.md` untouched!).
      sb.feishu.seedDocComments(round1.reviewDocId, [
        {
          commentId: 'cmt_1',
          userId: 'ou_maint_a',
          isWhole: false,
          isSolved: false,
          quote: 'Export filtered rows up to 5,000 items per batch',
          replies: [{ replyId: 'r_1', text: 'Raise the batch cap in proposal Why to 10,000 items.' }],
        },
        {
          commentId: 'cmt_2',
          userId: 'ou_maint_a',
          isWhole: false,
          isSolved: false,
          quote: 'Each CSV export request SHALL return at most 5,000 rows.',
          replies: [{ replyId: 'r_2', text: 'Update this clause to 10,000 rows.' }],
        },
        {
          commentId: 'cmt_3',
          userId: 'ou_maint_a',
          isWhole: false,
          isSolved: false,
          quote: 'Exports MUST separate columns using ASCII comma delimiters.',
          replies: [{ replyId: 'r_3', text: 'Clarify CRLF line endings per RFC 4180.' }],
        },
      ]);

      // Queue Orchestrator tool calls to edit `proposal.md` and `specs/export/csv.md` ONLY.
      const updatedProposal = [
        '# Change Proposal: Batch Export & Audit Logging',
        '',
        '## Why',
        'Export filtered rows up to 10,000 items per batch and log export downloads.',
        '',
        '## Affected Capabilities',
        '- `export/csv.md` (new)',
        '- `audit/download-log.md` (new)',
        '',
        '## Out of Scope',
        '- Scheduled email delivery',
        '',
      ].join('\n');

      const updatedCsvSpec = [
        '# CSV Batch Export',
        '',
        '## Purpose & Scope',
        'Owns CSV export pagination and delimiter rules.',
        '',
        '## Requirements & Scenarios',
        '',
        '### Batch Row Ceiling',
        'Each CSV export request SHALL return at most 10,000 rows.',
        '',
        '### Column Delimiter',
        'Exports MUST separate columns using ASCII comma delimiters and terminate rows with CRLF per RFC 4180.',
        '',
      ].join('\n');

      sb.fauxOrch.setResponses([
        (ctx) => {
          const prompt = JSON.stringify(ctx.messages);
          // Verify quote-to-canonical-file mapping reached Orchestrator!
          expect(prompt).toContain('proposal.md:');
          expect(prompt).toContain('specs/export/csv.md:');
          return fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: path.join(changeDir, 'proposal.md'),
                content: updatedProposal,
              }),
              fauxToolCall('write', {
                path: path.join(changeDir, 'specs', 'export', 'csv.md'),
                content: updatedCsvSpec,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage(
          [
            'Updated batch ceiling to 10,000 rows and specified RFC 4180 CRLF endings.',
            '',
            '```json',
            JSON.stringify(
              {
                resolutions: {
                  cmt_1: 'Raised proposal.md batch limit to 10,000 items.',
                  cmt_2: 'Updated Batch Row Ceiling clause to 10,000 rows.',
                  cmt_3: 'Added explicit RFC 4180 CRLF line-ending requirement.',
                },
              },
              null,
              2,
            ),
            '```',
          ].join('\n'),
        ),
      ]);

      // Maintainer clicks `[ Request Changes ]` on the DM approval card.
      const reqChangesRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: round1.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'batch-comment-rev',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES,
          },
        },
      });
      expect(reqChangesRes.toast?.type).toBe('info');

      await runtime.gate.whenIdle();

      // 1. All 3 inline comments replied to & marked `is_solved = true`
      expect(sb.feishu.postedCommentReplies.map((r) => r.commentId)).toEqual([
        'cmt_1',
        'cmt_2',
        'cmt_3',
      ]);
      expect(sb.feishu.solvedCommentIds.map((s) => s.commentId)).toEqual([
        'cmt_1',
        'cmt_2',
        'cmt_3',
      ]);

      // 2. Canonical Git files inside Spec worktree updated
      const diskCsv = await fs.readFile(
        path.join(changeDir, 'specs', 'export', 'csv.md'),
        'utf8',
      );
      expect(diskCsv).toContain('10,000 rows');
      expect(diskCsv).toContain('CRLF per RFC 4180');

      // 3. Round 2 published with pinned `Revision Delta vs. Last Review (Round 2)` callout
      //    and untouched `specs/audit/download-log.md` section collapsed (`folded: true`)!
      const round2Task = sb.store.readTaskState('export-svc', 'batch-comment-rev');
      expect(round2Task.stage).toBe('plan_review');
      expect(round2Task.revisionRound).toBe(2);

      const round2Doc = sb.feishu.docs.get(round2Task.gate1DocToken!)!;
      const docPlain = sb.feishu.extractDocPlainText(round2Task.gate1DocToken!);
      expect(docPlain).toContain('Revision Delta vs. Last Review (Round 2)');
      expect(docPlain).toContain('Raised proposal.md batch limit to 10,000 items.');

      const l1Headings = round2Doc.blocks.filter((b) => b.block_type === DocxBlockType.Heading1);
      const untouchedAuditHeading = l1Headings.find((b) =>
        (b.heading1?.elements.map((e) => e.text_run?.content ?? '').join('') ?? '').includes(
          'immutable operator timestamp entry',
        ),
      );
      expect(untouchedAuditHeading).toBeDefined();
      expect(untouchedAuditHeading?.heading1?.style?.folded).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it('runs Gate-2 [ Request Changes ] uniformly in the existing Code worktree (keeping Spec untouched for bugfixes, updating changes/<slug>/ with Spec Delta Since Gate 1 surfacing for requirement tweaks, and never auto-promoting into CONSTITUTION.md)', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const coderPrompts: string[] = [];
    const { bashExecutor } = createSimulatedCliBashExecutor({
      onCoderRun: async ({ req, round, codeWorktreePath, specWorktreePath, slug }) => {
        coderPrompts.push(req.command);
        await fs.mkdir(path.join(codeWorktreePath, 'src'), { recursive: true });
        await fs.writeFile(
          path.join(codeWorktreePath, 'src', 'pagination.ts'),
          `export const paginationBuildRound = ${round};\n`,
          'utf8',
        );
        await runGit(codeWorktreePath, ['add', '-A']);
        const st = await runGit(codeWorktreePath, ['status', '--porcelain']);
        if (st.stdout.trim().length > 0) {
          await runGit(codeWorktreePath, ['commit', '-m', `Coder pass ${round}`]);
        }
        const tasksFile = path.join(specWorktreePath, 'changes', slug, 'tasks.md');
        const raw = await fs.readFile(tasksFile, 'utf8');
        await fs.writeFile(tasksFile, raw.replace(/^-\s*\[\s\]\s+/gm, '- [x] '), 'utf8');
      },
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor,
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'page-orders',
        threadId: 'omt_orders_1',
        rootMessageId: 'om_root_orders_1',
        requesterId: 'ou_member_1',
      });

      const changeDir = await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'page-orders',
        proposalMd: [
          '# Change Proposal: Paginate Order History',
          '',
          '## Why',
          'Support paginated order history queries.',
          '',
          '## Affected Capabilities',
          '- `orders/pagination.md` (new)',
          '',
          '## Out of Scope',
          '- GraphQL subscriptions',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Implement page-number pagination endpoint\n',
        deltaSpecs: {
          'orders/pagination.md': [
            '# Order Pagination',
            '',
            '## Purpose & Scope',
            'Owns order list pagination.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Page Number Query',
            'The endpoint SHALL accept 1-based `page` and `pageSize` parameters.',
            '',
          ].join('\n'),
        },
      });

      const specPath = path.join(changeDir, 'specs', 'orders', 'pagination.md');
      const constitutionPath = path.join(task.specWorktreePath!, 'CONSTITUTION.md');
      const specBeforeGate1 = await fs.readFile(specPath, 'utf8');
      const constitutionBefore = await fs.readFile(constitutionPath, 'utf8');

      // Pass Gate 1 -> run Coder + Reviewer -> reach Gate-2 Round 1.
      const g1 = await runtime.gate.submitGate1ForReview('export-svc', 'page-orders');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'page-orders',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      const atGate2R1 = sb.store.readTaskState('export-svc', 'page-orders');
      expect(atGate2R1.stage).toBe('outcome_review');
      const codeWorktreeBeforeBugfix = atGate2R1.codeWorktreePath!;

      // Part A: Gate-2 implementation bug rejection -> Bot leaves Spec untouched + incremental Coder+Reviewer fix!
      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Pure implementation off-by-one bug; active Spec delta requires no edits.'),
      ]);
      sb.feishu.seedDocComments(atGate2R1.gate2DocToken!, [
        {
          commentId: 'cmt_bug_1',
          userId: 'ou_maint_a',
          isWhole: false,
          isSolved: false,
          quote: 'Fresh-session Reviewer verified all scenarios',
          replies: [
            {
              replyId: 'r_bug_1',
              text: 'Off-by-one bug when page=1 returns duplicate trailing item on empty filter.',
            },
          ],
        },
      ]);

      const gate2R1Session = runtime.gate.getActiveApprovalSession(
        'export-svc',
        'page-orders',
        'gate_2',
      )!;
      const g2R1SessionId = (
        sb.feishu.cards.get(gate2R1Session.getDispatchedCards().get('ou_maint_a')!.cardId)!
          .body.elements.find((e) => e.tag === 'form') as unknown as {
          elements: Array<{ value?: { approvalSessionId?: string } }>;
        }
      )?.elements
        .flatMap((el) => ('columns' in el ? (el as { columns: Array<{ elements: Array<{ value?: { approvalSessionId?: string } }> }> }).columns.flatMap((c) => c.elements) : [el]))
        .find((el) => el.value?.approvalSessionId)?.value?.approvalSessionId;
      expect(g2R1SessionId).toBeTruthy();

      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g2R1SessionId,
            projectId: 'export-svc',
            taskSlug: 'page-orders',
            gate: 'gate_2',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES,
          },
        },
      });
      await runtime.gate.whenIdle();

      // Verify Spec & CONSTITUTION remained 100% untouched, Code worktree kept & updated,
      // comment resolved, and Gate-2 Round 2 published!
      expect(await fs.readFile(specPath, 'utf8')).toBe(specBeforeGate1);
      expect(await fs.readFile(constitutionPath, 'utf8')).toBe(constitutionBefore);
      expect(coderPrompts).toHaveLength(2);
      expect(coderPrompts[1]).toContain('Off-by-one bug');
      expect(sb.feishu.solvedCommentIds.some((c) => c.commentId === 'cmt_bug_1')).toBe(true);

      const atGate2R2 = sb.store.readTaskState('export-svc', 'page-orders');
      expect(atGate2R2.stage).toBe('outcome_review');
      expect(atGate2R2.revisionRound).toBe(2);
      expect(atGate2R2.codeWorktreePath).toBe(codeWorktreeBeforeBugfix);
      expect(sb.feishu.extractDocPlainText(atGate2R2.gate2DocToken!)).toContain(
        'Revision Delta vs. Last Review (Round 2)',
      );

      // Part B: Gate-2 requirement change rejection (in Chinese without English regex keywords!)
      // -> Bot updates `changes/page-orders/` + runs incremental Coder + fresh Reviewer directly in the EXISTING Code worktree + publishes Gate-2 Round 3 with `Spec Delta Since Gate 1`!
      sb.fauxAuditor.setResponses(
        Array.from({ length: 16 }, () =>
          fauxAssistantMessage('Deterministic pre-review complete.'),
        ),
      );
      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: specPath,
              content: [
                '# Order Pagination',
                '',
                '## Purpose & Scope',
                'Owns cursor-based order list pagination.',
                '',
                '## Requirements & Scenarios',
                '',
                '### Cursor Query',
                'The endpoint SHALL accept opaque `cursor` and `limit` query parameters.',
                '',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Switched order pagination delta spec to opaque cursors for incremental Gate-2 rework.'),
      ]);

      const gate2R2Controller = runtime.gate.getActiveApprovalSession(
        'export-svc',
        'page-orders',
        'gate_2',
      )!;
      await gate2R2Controller.resolveFromBitable({
        maintainerId: 'ou_maint_a',
        maintainerName: 'Maintainer Alice',
        decision: 'Rejected',
        remark: '把订单分页从 1-based 页码改成不透明游标 cursor 分页。',
      });
      await runtime.gate.whenIdle();

      // Code worktree & `specovo/code/page-orders` branch remain intact for incremental rework!
      await expect(fs.access(codeWorktreeBeforeBugfix)).resolves.toBeUndefined();
      expect(await branchExists(sb.targetRepoPath, 'specovo/code/page-orders')).toBe(true);

      // Zero heuristic auto-promotion into CONSTITUTION.md!
      expect(await fs.readFile(constitutionPath, 'utf8')).toBe(constitutionBefore);

      // Incremental Coder + fresh Reviewer ran and published Gate-2 Round 3 (`outcome_review`) with `Spec Delta Since Gate 1`!
      expect(coderPrompts).toHaveLength(3);
      expect(await fs.readFile(specPath, 'utf8')).toContain('opaque `cursor`');
      const atGate2R3 = sb.store.readTaskState('export-svc', 'page-orders');
      expect(atGate2R3.stage).toBe('outcome_review');
      expect(atGate2R3.revisionRound).toBe(3);
      expect(atGate2R3.codeWorktreePath).toBe(codeWorktreeBeforeBugfix);
      expect(atGate2R3.riskTier).toBe('yellow');
      const gate2R3Plain = sb.feishu.extractDocPlainText(atGate2R3.gate2DocToken!);
      expect(gate2R3Plain).toContain('Spec Delta Since Gate 1');
      expect(gate2R3Plain).toContain('changes/page-orders/specs/orders/pagination.md');
    } finally {
      await runtime.dispose();
    }
  });

  it('serializes concurrent Gate-2 merges Spec-first and reconciles post-advance Code conflicts via Coder + fresh-session Reviewer before atomically advancing both base branches', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    let reconciliationCoderInvoked = false;
    let reconciliationReviewerInvoked = false;

    const { bashExecutor } = createSimulatedCliBashExecutor({
      onCoderRun: async ({ req, codeWorktreePath, specWorktreePath, slug }) => {
        const exportTsPath = path.join(codeWorktreePath, 'src', 'export.ts');
        if (req.command.includes('Post-advance Spec-first merge reconciliation')) {
          reconciliationCoderInvoked = true;
          // Verify Spec-first invariant: Task A's synced living spec is ALREADY present in Task B's Spec worktree!
          const syncedOverview = await fs.readFile(
            path.join(specWorktreePath, 'OVERVIEW.md'),
            'utf8',
          );
          expect(syncedOverview).toContain('export/bom.md');

          // Resolve Git conflict combining Task A (UTF-8 BOM) and Task B (RFC 4180 quoting).
          await fs.writeFile(
            exportTsPath,
            [
              'export const UTF8_BOM = "\\uFEFF";',
              'export function exportCsv(rows: string[][]): string {',
              '  const body = rows.map((r) => r.map((c) => `"${c}"`).join(",")).join("\\r\\n");',
              '  return `${UTF8_BOM}${body}`;',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
          return;
        }

        if (slug === 'task-a-bom') {
          await fs.writeFile(
            exportTsPath,
            [
              'export const UTF8_BOM = "\\uFEFF";',
              'export function exportCsv(rows: string[][]): string {',
              '  return `${UTF8_BOM}${rows.map((r) => r.join(",")).join("\\n")}`;',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
        } else {
          await fs.writeFile(
            exportTsPath,
            [
              'export function exportCsv(rows: string[][]): string {',
              '  return rows.map((r) => r.map((c) => `"${c}"`).join(",")).join("\\r\\n");',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
        }

        await runGit(codeWorktreePath, ['add', '-A']);
        await runGit(codeWorktreePath, ['commit', '-m', `Implement ${slug}`]);
        const tasksFile = path.join(specWorktreePath, 'changes', slug, 'tasks.md');
        const raw = await fs.readFile(tasksFile, 'utf8');
        await fs.writeFile(tasksFile, raw.replace(/^-\s*\[\s\]\s+/gm, '- [x] '), 'utf8');
      },
      onReviewerRun: async ({ codeWorktreePath }) => {
        const currentCode = await fs.readFile(path.join(codeWorktreePath, 'src', 'export.ts'), 'utf8');
        if (currentCode.includes('UTF8_BOM') && currentCode.includes('\\r\\n')) {
          reconciliationReviewerInvoked = true;
        }
        return { mustFix: [], notes: [], notVerifiedBoundaries: [], implicitDecisions: [] };
      },
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor,
    });

    try {
      // Both Task A and Task B branch off the initial `develop` commit in parallel (zero pre-coding lock!).
      const taskA = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'task-a-bom',
        threadId: 'omt_a',
        rootMessageId: 'om_root_a',
        requesterId: 'ou_member_1',
      });
      const taskB = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'task-b-quoting',
        threadId: 'omt_b',
        rootMessageId: 'om_root_b',
        requesterId: 'ou_member_2',
      });

      await writeChangeFilesInWorktree({
        specWorktreePath: taskA.specWorktreePath!,
        slug: 'task-a-bom',
        proposalMd: [
          '# Change Proposal: Add UTF-8 BOM Prefix',
          '',
          '## Why',
          'Prefix CSV downloads with UTF-8 BOM for spreadsheet compatibility.',
          '',
          '## Affected Capabilities',
          '- `export/bom.md` (new)',
          '',
          '## Out of Scope',
          '- UTF-16 encoding',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Prepend UTF-8 BOM to exportCsv\n',
        deltaSpecs: {
          'export/bom.md': [
            '# UTF-8 BOM Prefix',
            '',
            '## Purpose & Scope',
            'Owns UTF-8 BOM header prefixing.',
            '',
            '## Requirements & Scenarios',
            '',
            '### BOM Header',
            'CSV output MUST start with UTF-8 BOM (`\\uFEFF`).',
            '',
          ].join('\n'),
        },
      });

      await writeChangeFilesInWorktree({
        specWorktreePath: taskB.specWorktreePath!,
        slug: 'task-b-quoting',
        proposalMd: [
          '# Change Proposal: Quote CSV Cells with CRLF',
          '',
          '## Why',
          'Quote CSV cells and emit CRLF line breaks.',
          '',
          '## Affected Capabilities',
          '- `export/quoting.md` (new)',
          '',
          '## Out of Scope',
          '- Custom escape characters',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Wrap cells in quotes and join rows with CRLF\n',
        deltaSpecs: {
          'export/quoting.md': [
            '# CSV Cell Quoting',
            '',
            '## Purpose & Scope',
            'Owns cell quoting and CRLF row delimiters.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Cell Quoting',
            'Every cell SHALL be enclosed in double quotes with CRLF row endings.',
            '',
          ].join('\n'),
        },
      });

      // Approve Gate 1 on BOTH tasks so both Code worktrees build off the same base commit!
      const g1A = await runtime.gate.submitGate1ForReview('export-svc', 'task-a-bom');
      const g1B = await runtime.gate.submitGate1ForReview('export-svc', 'task-b-quoting');

      for (const sub of [g1A, g1B]) {
        await runtime.handleCardAction({
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: sub.approvalSessionId,
              projectId: 'export-svc',
              taskSlug: sub.slug,
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
      }
      await runtime.gate.whenIdle();

      expect(sb.store.readTaskState('export-svc', 'task-a-bom').stage).toBe('outcome_review');
      expect(sb.store.readTaskState('export-svc', 'task-b-quoting').stage).toBe('outcome_review');

      // Task A merges at Gate 2 first, advancing `develop` on both Spec Repo and Target Code Repo.
      await runtime.gate
        .getActiveApprovalSession('export-svc', 'task-a-bom', 'gate_2')!
        .resolveFromBitable({
          maintainerId: 'ou_maint_a',
          maintainerName: 'Maintainer Alice',
          decision: 'Approved',
        });
      await runtime.gate.whenIdle();
      expect(sb.store.readTaskState('export-svc', 'task-a-bom').stage).toBe('merged');

      // Task B merges at Gate 2 second -> triggers Spec-first sync + Coder & fresh Reviewer reconciliation!
      await runtime.gate
        .getActiveApprovalSession('export-svc', 'task-b-quoting', 'gate_2')!
        .resolveFromBitable({
          maintainerId: 'ou_maint_a',
          maintainerName: 'Maintainer Alice',
          decision: 'Approved',
        });
      await runtime.gate.whenIdle();

      expect(reconciliationCoderInvoked).toBe(true);
      expect(reconciliationReviewerInvoked).toBe(true);

      const finalTaskB = sb.store.readTaskState('export-svc', 'task-b-quoting');
      expect(finalTaskB.stage).toBe('merged');
      expect(finalTaskB.specCommitSha).toBeTruthy();
      expect(finalTaskB.codeCommitSha).toBeTruthy();

      // Target Code Repo primary checkout on `develop` has BOTH features cleanly reconciled without conflict markers!
      const mergedCode = await fs.readFile(path.join(sb.targetRepoPath, 'src', 'export.ts'), 'utf8');
      expect(mergedCode).toContain('UTF8_BOM');
      expect(mergedCode).toContain('\\r\\n');
      expect(mergedCode).not.toContain('<<<<<<<');

      const headSha = await getRefSha(sb.targetRepoPath, 'refs/heads/develop');
      expect(headSha).toBe(finalTaskB.codeCommitSha);
    } finally {
      await runtime.dispose();
    }
  });

  it('enforces requester/Maintainer permissions on [ Abandon & Close ], and blocks direct approval of red Blocking Issues without two-step override + reason', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: createSimulatedCliBashExecutor().bashExecutor,
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'export-svc',
        slug: 'bad-zod-dep',
        threadId: 'omt_red_1',
        rootMessageId: 'om_root_red_1',
        requesterId: 'ou_member_1',
      });

      // Introduce prohibited `zod` in proposal -> fresh generic Subagent pre-review emits fenced JSON `red` verdict!
      sb.fauxAuditor.setResponses([
        fauxAssistantMessage(
          [
            'Independent Gate-1 pre-review detected prohibited `zod` dependency.',
            '',
            '```json',
            JSON.stringify(
              {
                gate: 'gate_1',
                riskTier: 'red',
                recommendation: 'Recommend Reject',
                summary:
                  'Recommend Reject: CONSTITUTION.md prohibits zod; use TypeBox + node:assert.',
                checklistItems: [],
                blockingReasons: [
                  'Prohibited dependency "zod" proposed against CONSTITUTION.md allowlist.',
                ],
              },
              null,
              2,
            ),
            '```',
          ].join('\n'),
        ),
        ...Array.from({ length: 8 }, () =>
          fauxAssistantMessage('Deterministic pre-review complete.'),
        ),
      ]);
      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'bad-zod-dep',
        proposalMd: [
          '# Change Proposal: Add Schema Validator',
          '',
          '## Why',
          'Validate payloads using zod schemas.',
          '',
          '## Affected Capabilities',
          '- `validation/schema.md` (new)',
          '',
          '## Out of Scope',
          '- CLI commands',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Add validator\n',
        deltaSpecs: {
          'validation/schema.md': [
            '# Payload Validation',
            '',
            '## Purpose & Scope',
            'Validates incoming JSON.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Schema Check',
            'The handler MUST validate requests.',
            '',
          ].join('\n'),
        },
      });

      const redSub = await runtime.gate.submitGate1ForReview('export-svc', 'bad-zod-dep');
      expect(redSub.riskTier).toBe('red');

      // Direct `[ Approve ]` on a `red` card MUST fail closed.
      const directApprove = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: redSub.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'bad-zod-dep',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(directApprove.toast?.type).toBe('error');

      // Unrelated Member (`ou_member_2`) cannot pause or abandon `ou_member_1`'s task!
      const deniedPause = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_2', name: 'Other Member' },
        action: {
          value: {
            projectId: 'export-svc',
            taskSlug: 'bad-zod-dep',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(deniedPause.toast?.type).toBe('error');
      expect(sb.store.readTaskState('export-svc', 'bad-zod-dep').stage).toBe('plan_review');

      // Requester (`ou_member_1`) taps `[ Abandon & Close ]` -> worktrees torn down & task abandoned.
      const allowedAbandon = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Requester' },
        action: {
          value: {
            projectId: 'export-svc',
            taskSlug: 'bad-zod-dep',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(allowedAbandon.toast?.type).toBe('info');
      await runtime.gate.whenIdle();

      expect(sb.store.readTaskState('export-svc', 'bad-zod-dep').stage).toBe('abandoned');
      await expect(fs.access(task.specWorktreePath!)).rejects.toThrow();
    } finally {
      await runtime.dispose();
    }
  });
});

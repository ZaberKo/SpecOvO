import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import { TaskHerdrSessionController, type SandboxedBashRequest } from '../../src/agents/index.js';
import { runGit } from '../../src/execution/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  ConfigPanelController,
  PROGRESS_CARD_ACTIONS,
  ProjectDashboardController,
  STREAMING_CARD_ACTIONS,
} from '../../src/feishu/cards/index.js';
import { parseReviewMarkdown } from '../../src/feishu/docs/index.js';
import {
  BotControlServer,
  WorkflowError,
  createSpecovoWorkflowRuntime,
} from '../../src/workflow/index.js';
import {
  createWorkflowTestSandbox,
  writeChangeFilesInWorktree,
} from './helpers.js';

describe('Single-Worktree In-Thread Approval Cards, Orchestrator Wake Flows, Single-Repo Merge & Revert', () => {
  it('runs Plan Review & Outcome Acceptance in-thread (TextFold zoom, Maintainer-only Approve, Orchestrator wake, spec-sync archive, single-repo merge, Cloud Docs sync, chat_tab Board Doc & 2-step Revert)', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a', 'ou_maint_b'],
      members: ['ou_member_1'],
    });

    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });
    await dashboard.ensureProjectDashboard('export-svc');

    const seenWakePrompts: string[] = [];
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Provision flattened single worktree via `startWorkflowIntake`
      const started = await runtime.gate.startWorkflowIntake({
        projectId: 'export-svc',
        slug: 'add-csv-export',
        threadId: 'omt_csv_1',
        rootMessageId: 'om_csv_root',
        requesterId: 'ou_member_1',
        requesterName: 'Alice Dev',
        title: 'Add UTF-8 CSV export',
      });

      // Portable WorkflowState contains ZERO hardcoded host worktree paths!
      expect('specWorktreePath' in started).toBe(false);
      expect('codeWorktreePath' in started).toBe(false);
      expect(started.branch).toBe('specovo/add-csv-export');
      expect(started.codeTargetBranch).toBe('develop');

      const worktreePath = runtime.worktreeManager.getWorktreePath('export-svc', 'add-csv-export');
      await writeChangeFilesInWorktree({
        worktreePath,
        slug: 'add-csv-export',
        proposalMd: '# Change Proposal: Add CSV Export\n\n## Why\nSupport UTF-8 CSV downloads.\n',
        tasksMd: '- [ ] 1.1 Implement UTF-8 BOM CSV exporter\n',
        deltaSpecs: {
          'export/csv.md': '# CSV Export\n\n### UTF-8 BOM\nExported CSV files SHALL include UTF-8 BOM.\n',
        },
      });
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', 'plan(add-csv-export): author change package']);

      // 2. Explicit `submitApprovalCard` (`phase: "plan"`) posts in-thread Approval Card with zero separate Review Cloud Doc
      const planSub = await runtime.gate.submitApprovalCard({
        projectId: 'export-svc',
        slug: 'add-csv-export',
        phase: 'plan',
        replyToMessageId: 'om_csv_root',
        submission: parseReviewMarkdown(
          [
            '# Add UTF-8 CSV Export',
            '',
            'Support UTF-8 BOM CSV downloads for spreadsheets.',
            '',
            'Out of scope: XLSX binary export',
            '',
            '1. Prepend UTF-8 BOM by default for Excel compatibility. Excel on Windows misdetects UTF-8 without BOM while adding only 3 leading bytes. Exported CSV files prepend `\\uFEFF` by default.',
            '2. Quote fields containing commas or newlines per RFC 4180. Standard CSV escaping avoids column shifts on user text. Fields with commas, quotes, or newlines are double-quoted.',
          ].join('\n'),
        ),
      });

      expect(planSub.phase).toBe('plan');
      expect(planSub.riskTier).toBe('green');
      expect(planSub.round).toBe(1);

      const afterPlanSub = sb.store.readWorkflowState('export-svc', 'add-csv-export');
      expect(afterPlanSub.stage).toBe('plan_review');
      expect(afterPlanSub.approvalCardId).toBe(planSub.approvalCardId);
      expect(afterPlanSub.planDocToken).toBeUndefined();

      // Board Cloud Doc & top `chat_tab` were mounted and synced!
      const projectMeta = sb.store.readProjectConfig('export-svc');
      expect(projectMeta.boardDocToken).toBeTruthy();
      expect(projectMeta.boardChatTabId).toBeTruthy();
      expect(sb.feishu.chatTabs.get('oc_export_group')?.length).toBe(1);

      // 3. Regular Member CAN zoom `[ Full ]` on the in-thread Approval Card, but CANNOT click `[ Approve ]`!
      const zoomRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Dev' },
        action: {
          value: {
            approvalSessionId: planSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
            zoomLevel: 'full',
          },
        },
      });
      expect(zoomRes.card?.data).toBeTruthy();
      expect(JSON.stringify(zoomRes.card?.data)).toContain('uFEFF');

      // Non-group outsider clicking `[ Approve ]` is deterministically denied!
      const outsiderApproveDenied = await runtime.handleCardAction({
        operator: { open_id: 'ou_outsider', name: 'Outsider' },
        action: {
          value: {
            approvalSessionId: planSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(outsiderApproveDenied.toast?.type).toBe('error');
      expect(outsiderApproveDenied.toast?.content).toContain('Permission denied');

      // 4. Queue Orchestrator wake responses, then verify 1-click `[ Approve ]` succeeds directly on `🟡` Plan Review card without checkbox gating!
      sb.fauxOrch.setResponses([
        (ctx) => {
          const lastUser = JSON.stringify(ctx.messages.at(-1));
          seenWakePrompts.push(lastUser);
          return fauxAssistantMessage('Plan approved. Launching implementation now.');
        },
        async (ctx) => {
          const lastUser = JSON.stringify(ctx.messages.at(-1));
          seenWakePrompts.push(lastUser);
          // Simulate Orchestrator's `spec-sync`: update living `spec/specs/export/csv.md` and archive `spec/changes/add-csv-export/`
          await fs.mkdir(path.join(worktreePath, 'spec', 'specs', 'export'), { recursive: true });
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'OVERVIEW.md'),
            '# Overview\n\n- `export/csv.md`: UTF-8 BOM CSV export.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'specs', 'export', 'csv.md'),
            '# CSV Export\n\n### UTF-8 BOM\nExported CSV files SHALL include UTF-8 BOM.\n',
            'utf8',
          );
          await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'archive'), { recursive: true });
          await runGit(worktreePath, [
            'mv',
            'spec/changes/add-csv-export',
            'spec/changes/archive/2026-12-23-add-csv-export',
          ]);
          await runGit(worktreePath, ['add', '-A']);
          await runGit(worktreePath, [
            'commit',
            '-m',
            'sync(add-csv-export): merge spec deltas and archive change',
          ]);
          return fauxAssistantMessage('Synced living spec and archived change.');
        },
      ]);

      const planApproved = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            approvalSessionId: planSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(planApproved.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      const codingState = sb.store.readWorkflowState('export-svc', 'add-csv-export');
      expect(codingState.stage).toBe('coding');
      expect(codingState.approvalState.gate1?.status).toBe('approved');
      expect(codingState.approvalState.gate1?.approvedBy).toBe('ou_maint_a');
      expect(seenWakePrompts[0]).toContain('[System Approval Verified]');
      expect(seenWakePrompts[0]).toContain('phase: plan');

      // 5. Simulate coding commit inside the single flattened worktree and post Outcome Acceptance card
      await fs.writeFile(
        path.join(worktreePath, 'src', 'export.ts'),
        'export function exportCsv(rows: string[][]): string {\n  return "\\uFEFF" + rows.map((r) => r.join(",")).join("\\n");\n}\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(worktreePath, 'spec', 'changes', 'add-csv-export', 'tasks.md'),
        '- [x] 1.1 Implement UTF-8 BOM CSV exporter\n',
        'utf8',
      );
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', 'add-csv-export: implement UTF-8 BOM']);

      const acceptSub = await runtime.gate.submitApprovalCard({
        projectId: 'export-svc',
        slug: 'add-csv-export',
        phase: 'acceptance',
        replyToMessageId: 'om_csv_root',
        submission: parseReviewMarkdown(
          [
            '# Add UTF-8 CSV Export',
            '',
            'Implemented and verified UTF-8 BOM CSV exporter with 0 Must Fix.',
            '',
            '1. Verified UTF-8 BOM prefix and RFC 4180 quoting in live tests. All unit and live CLI assertions passed cleanly. Output begins with 0xEF 0xBB 0xBF.',
          ].join('\n'),
        ),
      });
      expect(acceptSub.phase).toBe('acceptance');
      expect(acceptSub.approvalCardId).not.toBe(planSub.approvalCardId);

      // 6. Maintainer clicks `[ Approve ]` on Acceptance Card -> transitions to `merging` and wakes Orchestrator
      //    (Host does NOT auto-merge!). Orchestrator runs `spec-sync`, merges onto `develop`, and calls `finishWorkflow`!
      const acceptApproved = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_b', name: 'Carol Maintainer' },
        action: {
          value: {
            approvalSessionId: acceptSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(acceptApproved.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      expect(seenWakePrompts[1]).toContain('[System Approval Verified]');
      expect(seenWakePrompts[1]).toContain('phase: acceptance');

      // Host retired auto-merge: workflow stays `merging` until Orchestrator merges & invokes `specovo-bot finish`!
      expect(sb.store.readWorkflowState('export-svc', 'add-csv-export').stage).toBe('merging');

      // Orchestrator merges `specovo/add-csv-export` onto `develop` and calls `finishWorkflow` (`specovo-bot finish`)!
      await runGit(sb.targetRepoPath, ['checkout', 'develop']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        'specovo/add-csv-export',
        '-m',
        'merge(add-csv-export): merge approved change into develop',
      ]);
      const finishedState = await runtime.gate.finishWorkflow({
        projectId: 'export-svc',
        slug: 'add-csv-export',
        operatorId: 'ou_maint_b',
      });

      const mergedState = sb.store.readWorkflowState('export-svc', 'add-csv-export');
      expect(finishedState.stage).toBe('merged');
      expect(mergedState.stage).toBe('merged');
      expect(mergedState.mergedAt).toBeTruthy();
      expect(mergedState.codeCommitSha).toBeTruthy();
      expect(mergedState.progressCardId).toBeTruthy();
      expect(mergedState.progressMessageId).toBeTruthy();
      expect(sb.feishu.pinnedMessageIds).toContain(mergedState.progressMessageId);
      expect(sb.feishu.unpinnedMessageIds).toContain(mergedState.progressMessageId);

      // Target repository `develop` now carries BOTH the implemented code AND `<repo>/spec/` atomically!
      const targetCode = await fs.readFile(path.join(sb.targetRepoPath, 'src', 'export.ts'), 'utf8');
      expect(targetCode).toContain('\\uFEFF');
      const targetSpec = await fs.readFile(
        path.join(sb.targetRepoPath, 'spec', 'specs', 'export', 'csv.md'),
        'utf8',
      );
      expect(targetSpec).toContain('UTF-8 BOM');

      // Flattened worktree was torn down cleanly
      await expect(fs.access(worktreePath)).rejects.toThrow();

      // Living `<repo>/spec/` Cloud Docs mirror was synced cleanly (with zero pre-merge Review Doc folders)
      expect(sb.feishu.docs.size).toBeGreaterThanOrEqual(2);
      expect(sb.feishu.movedFolders).toHaveLength(0);

      // 7. Non-group outsider is denied on Revert; bound-group Member (`ou_member_1`) executes single-repo Revert atomically!
      const outsiderRevert = await runtime.gate.revertMergedTask({
        projectId: 'export-svc',
        taskSlug: 'add-csv-export',
        operatorId: 'ou_outsider',
        codeCommitSha: mergedState.codeCommitSha,
      });
      expect(outsiderRevert.ok).toBe(false);

      const memberRevert = await runtime.gate.revertMergedTask({
        projectId: 'export-svc',
        taskSlug: 'add-csv-export',
        operatorId: 'ou_member_1',
        codeCommitSha: mergedState.codeCommitSha,
      });
      expect(memberRevert.ok).toBe(true);
      expect(memberRevert.revertCodeCommitSha).toBeTruthy();
      expect(sb.store.readWorkflowState('export-svc', 'add-csv-export').stage).toBe('reverted');

      const revertedCode = await fs.readFile(path.join(sb.targetRepoPath, 'src', 'export.ts'), 'utf8');
      expect(revertedCode).not.toContain('\\uFEFF');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('routes in-thread user messages during plan_review/outcome_review directly without Review Cloud Doc comment polling and auto-supersedes stale Approval Cards on follow-up rounds', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'rev-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const seenTurnPrompts: string[] = [];
    sb.fauxOrch.setResponses([
      (ctx) => {
        seenTurnPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('Got your thread feedback; updating the plan now.');
      },
      (ctx) => {
        seenTurnPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('Handled your follow-up question directly.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'rev-proj',
        slug: 'refine-auth',
        threadId: 'omt_rev_1',
        rootMessageId: 'om_rev_root',
        requesterId: 'ou_member_1',
      });

      // Round 1 Plan Review card
      const r1 = await runtime.gate.submitApprovalCard({
        projectId: 'rev-proj',
        slug: 'refine-auth',
        phase: 'plan',
        replyToMessageId: 'om_rev_root',
        submission: parseReviewMarkdown(
          [
            '# Refine Auth Tokens',
            '',
            'Shorten session TTL to 15 minutes.',
            '',
            '1. Set access token TTL to 15 minutes. Reduces exposure window. Tokens expire after 900 seconds.',
          ].join('\n'),
        ),
      });

      // Verify ZERO Drive comments API calls occur when a reviewer sends an in-thread message!
      let driveCommentCallCount = 0;
      const originalRequest = sb.feishu.client.request;
      sb.feishu.client.request = (async (req: { method?: string; url?: string }) => {
        if (req.url?.includes('/comments')) {
          driveCommentCallCount += 1;
        }
        return originalRequest(req as never);
      }) as typeof sb.feishu.client.request;

      try {
        await runtime.handleRoutedTurn({
          projectId: 'rev-proj',
          chatId: 'oc_export_group',
          threadId: 'omt_rev_1',
          rootMessageId: 'om_rev_root',
          messageId: 'om_rev_reply_1',
          senderId: 'ou_maint_a',
          senderName: 'Bob Maintainer',
          senderRole: 'Maintainer',
          text: '1 改成 30 分钟，另外补上 logout 失效说明',
          rawText: '1 改成 30 分钟，另外补上 logout 失效说明',
          isBotMention: false,
          timestamp: new Date().toISOString(),
          isInitialization: false,
        });

        await runtime.handleRoutedTurn({
          projectId: 'rev-proj',
          chatId: 'oc_export_group',
          threadId: 'omt_rev_1',
          rootMessageId: 'om_rev_root',
          messageId: 'om_rev_reply_2',
          senderId: 'ou_member_1',
          senderName: 'Member One',
          senderRole: 'Member',
          text: '顺便问一下 refresh token 存在哪里？',
          rawText: '顺便问一下 refresh token 存在哪里？',
          isBotMention: false,
          timestamp: new Date().toISOString(),
          isInitialization: false,
        });
      } finally {
        sb.feishu.client.request = originalRequest;
      }

      expect(driveCommentCallCount).toBe(0);
      expect(seenTurnPrompts).toHaveLength(2);
      expect(seenTurnPrompts[0]).toContain('1 改成 30 分钟，另外补上 logout 失效说明');
      expect(seenTurnPrompts[0]).not.toContain('[System Context — Unresolved Review Cloud Doc Comments]');
      expect(seenTurnPrompts[1]).toContain('顺便问一下 refresh token 存在哪里？');

      // Orchestrator posts Round 2 -> Round 1 card is automatically superseded in-place!
      const r2 = await runtime.gate.submitApprovalCard({
        projectId: 'rev-proj',
        slug: 'refine-auth',
        phase: 'plan',
        replyToMessageId: 'om_rev_root',
        submission: parseReviewMarkdown(
          [
            '# Refine Auth Tokens',
            '',
            'Set session TTL to 30 minutes with refresh rotation.',
            '',
            'Revision: Updated access token TTL from 15m to 30m per thread feedback',
            '',
            '1. Set access token TTL to 30 minutes with refresh rotation. Matches reviewer feedback. Access tokens expire after 1800 seconds.',
          ].join('\n'),
        ),
      });
      expect(r2.round).toBe(2);
      expect(JSON.stringify(sb.feishu.cards.get(r1.approvalCardId))).toContain('Superseded by Round 2');

      // Instead of clicking R2's buttons, user discusses in-thread and Orchestrator posts Round 3 ->
      // R2 card MUST be automatically superseded in-place!
      const r3 = await runtime.gate.submitApprovalCard({
        projectId: 'rev-proj',
        slug: 'refine-auth',
        phase: 'plan',
        replyToMessageId: 'om_rev_root',
        submission: parseReviewMarkdown(
          [
            '# Refine Auth Tokens',
            '',
            'Set session TTL to 30 minutes and add immediate revoke.',
            '',
            '1. Set access token TTL to 30 minutes with immediate revoke. Updated after thread chat. Revokes immediately on logout.',
          ].join('\n'),
        ),
      });
      expect(r3.round).toBe(3);

      // Round 2 card in FakeFeishuEnvironment was updated to `Superseded by Round 3` and rejects clicks!
      const r2CardJson = JSON.stringify(sb.feishu.cards.get(r2.approvalCardId));
      expect(r2CardJson).toContain('Superseded by Round 3');

      const staleClick = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            approvalSessionId: r2.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(staleClick.toast?.type).toBe('info');
      expect(staleClick.toast?.content).toContain('Superseded by Round 3');
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('merges zero-code spec-only plans (no tasks.md) directly after Plan [ Approve ] + spec-sync archive', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'docs-only-proj',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'docs-only-proj',
        slug: 'bootstrap-baseline',
        threadId: 'omt_zero_code',
        rootMessageId: 'om_zero_code',
        requesterId: 'ou_maint_a',
      });

      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'docs-only-proj',
        'bootstrap-baseline',
      );
      // Zero-code change: `proposal.md` + delta spec, intentionally OMITTING `tasks.md`!
      await writeChangeFilesInWorktree({
        worktreePath,
        slug: 'bootstrap-baseline',
        proposalMd: '# Change Proposal: Bootstrap Baseline Spec\n\n## Why\nCapture foundational baseline.\n',
        deltaSpecs: {
          'core/overview.md': '# Core Overview\n\n### Baseline\nSystem SHALL maintain clean architecture.\n',
        },
      });
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', 'plan(bootstrap-baseline): initial baseline']);

      sb.fauxOrch.setResponses([
        async () => {
          await fs.mkdir(path.join(worktreePath, 'spec', 'specs', 'core'), { recursive: true });
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'OVERVIEW.md'),
            '# System Overview\n\nBaseline captured.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'CONSTITUTION.md'),
            '# Project Constitution\n\nInvariants captured.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'specs', 'core', 'overview.md'),
            '# Core Overview\n\n### Baseline\nSystem SHALL maintain clean architecture.\n',
            'utf8',
          );
          await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'archive'), { recursive: true });
          await runGit(worktreePath, [
            'mv',
            'spec/changes/bootstrap-baseline',
            'spec/changes/archive/2026-12-23-bootstrap-baseline',
          ]);
          await runGit(worktreePath, ['add', '-A']);
          await runGit(worktreePath, ['commit', '-m', 'sync(bootstrap-baseline): merge baseline spec']);
          return fauxAssistantMessage('Baseline spec synced and archived.');
        },
      ]);

      const planSub = await runtime.gate.submitApprovalCard({
        projectId: 'docs-only-proj',
        slug: 'bootstrap-baseline',
        phase: 'plan',
        replyToMessageId: 'om_zero_code',
        submission: parseReviewMarkdown(
          [
            '# Bootstrap Baseline Spec',
            '',
            'Capture foundational OVERVIEW.md and CONSTITUTION.md.',
            '',
            '1. Establish foundational OVERVIEW.md and CONSTITUTION.md. Zero-code baseline capture requires no tasks.md. Creates spec/OVERVIEW.md, spec/CONSTITUTION.md, and spec/specs/core/overview.md.',
          ].join('\n'),
        ),
      });

      const approved = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Member One' },
        action: {
          value: {
            approvalSessionId: planSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approved.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      // Zero-code approval transitions to `merging`; Orchestrator merges into `main` and calls `finishWorkflow`!
      expect(sb.store.readWorkflowState('docs-only-proj', 'bootstrap-baseline').stage).toBe('merging');
      await runGit(sb.targetRepoPath, ['checkout', 'main']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        'specovo/bootstrap-baseline',
        '-m',
        'merge(bootstrap-baseline): merge zero-code baseline spec',
      ]);
      await runtime.gate.finishWorkflow({
        projectId: 'docs-only-proj',
        slug: 'bootstrap-baseline',
        operatorId: 'ou_maint_a',
      });

      const finalState = sb.store.readWorkflowState('docs-only-proj', 'bootstrap-baseline');
      expect(finalState.stage).toBe('merged');
      expect(finalState.codeCommitSha).toBeTruthy();

      const overview = await fs.readFile(path.join(sb.targetRepoPath, 'spec', 'OVERVIEW.md'), 'utf8');
      expect(overview).toContain('Baseline captured.');
      await expect(fs.access(worktreePath)).rejects.toThrow();
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('enforces bound-group member permissions on [ Abandon & Close ] and blocks direct Approve on red Blocking Findings', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'guard-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'guard-proj',
        slug: 'red-blocker',
        threadId: 'omt_guard_1',
        rootMessageId: 'om_guard_1',
        requesterId: 'ou_member_1',
      });

      const redSub = await runtime.gate.submitApprovalCard({
        projectId: 'guard-proj',
        slug: 'red-blocker',
        phase: 'plan',
        replyToMessageId: 'om_guard_1',
        submission: parseReviewMarkdown(
          [
            '# Red Blocker Check',
            '',
            'Verify blocking finding override protection.',
            '',
            'Blocking: Unapproved third-party dependency outside CONSTITUTION.md',
            '',
            '1. Confirm unapproved dependency exception. Needs explicit override. Adds external package.',
          ].join('\n'),
        ),
      });
      expect(redSub.riskTier).toBe('red');

      // Direct Approve on red Blocking Issue is rejected!
      const directRedApprove = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maint A' },
        action: {
          value: {
            approvalSessionId: redSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(directRedApprove.toast?.type).toBe('error');

      // Non-group outsider (`ou_outsider`) cannot Abandon & Close the workflow!
      const outsiderAbandon = await runtime.handleCardAction({
        operator: { open_id: 'ou_outsider' },
        action: {
          value: {
            projectId: 'guard-proj',
            taskSlug: 'red-blocker',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(outsiderAbandon.toast?.type).toBe('error');

      // Another bound-group Member (`ou_member_2`, NOT the original requester) CAN initiate 2-step Abandon!
      const worktreePath = runtime.worktreeManager.getWorktreePath('guard-proj', 'red-blocker');
      const step1Abandon = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_2' },
        action: {
          value: {
            projectId: 'guard-proj',
            taskSlug: 'red-blocker',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(step1Abandon.toast?.type).toBe('warning');
      const step1Json = JSON.stringify(step1Abandon.card?.data);
      expect(step1Json).toContain('prog_abandon_row');
      expect(step1Json).toContain('Delete worktree and abandon workflow?');
      expect(step1Json).toContain('"content":"Confirm"');
      await expect(fs.access(worktreePath)).resolves.toBeUndefined();

      // Step 2: Confirm Abandon tears down worktree, marks abandoned, collapses card, and Unpins Workflow Card!
      const okAbandon = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        action: {
          value: {
            projectId: 'guard-proj',
            taskSlug: 'red-blocker',
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      expect(okAbandon.toast?.type).toBe('info');
      expect(okAbandon.card?.data.body.elements).toHaveLength(2);
      expect(JSON.stringify(okAbandon.card?.data)).toContain(
        "<text_tag color='neutral'>Abandoned</text_tag>",
      );
      await runtime.gate.whenIdle();

      const abandonedState = sb.store.readWorkflowState('guard-proj', 'red-blocker');
      expect(abandonedState.stage).toBe('abandoned');
      expect(sb.feishu.unpinnedMessageIds).toContain(abandonedState.progressMessageId);
      await expect(fs.access(worktreePath)).rejects.toThrow();
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('propagates effective development.herdrIdleTimeoutMinutes (project override & 0 to disable) from SpecovoStore to TaskHerdrSessionController on creation and subsequent wakes', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'herdr-idle-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    // Configure a custom project-level override (42 minutes => 2_520_000 ms).
    sb.store.writeProjectOverrideConfig('herdr-idle-proj', {
      development: {
        herdrIdleTimeoutMinutes: 42,
      },
    });
    expect(sb.store.resolveEffectiveConfig('herdr-idle-proj').development.herdrIdleTimeoutMinutes).toBe(42);

    const testSession = `specovo-test-gw-idle-${crypto.randomBytes(4).toString('hex')}`;
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      useHerdrSupervisor: true,
      herdrSessionName: testSession,
    });

    try {
      // Task 1: starts under project override `herdrIdleTimeoutMinutes: 42`.
      await runtime.gate.startWorkflowIntake({
        projectId: 'herdr-idle-proj',
        slug: 'herdr-override',
        threadId: 'omt_herdr_1',
        rootMessageId: 'om_herdr_root_1',
        requesterId: 'ou_member_1',
        title: 'Verify Herdr idle timeout wiring',
      });
      const wt1 = runtime.worktreeManager.getWorktreePath('herdr-idle-proj', 'herdr-override');
      await writeChangeFilesInWorktree({
        worktreePath: wt1,
        slug: 'herdr-override',
        proposalMd: '# Proposal\n\nVerify Herdr idle timeout propagation.\n',
        tasksMd: '- [ ] 1.1 Implement feature\n',
      });
      await runGit(wt1, ['add', '-A']);
      await runGit(wt1, ['commit', '-m', 'plan(herdr-override): seed tasks']);

      const plan1 = await runtime.gate.submitApprovalCard({
        projectId: 'herdr-idle-proj',
        slug: 'herdr-override',
        phase: 'plan',
        replyToMessageId: 'om_herdr_root_1',
        submission: parseReviewMarkdown(
          [
            '# Herdr Override Plan',
            '',
            'Check custom herdrIdleTimeoutMinutes wiring.',
            '',
            '1. Wire custom Herdr idle timeout. Uses effective config from SpecovoStore.',
          ].join('\n'),
        ),
      });

      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Plan approved; starting coding with Herdr controller.'),
        fauxAssistantMessage('Applying requested acceptance revisions.'),
        fauxAssistantMessage('Starting second task with idle reclamation disabled.'),
      ]);

      const approve1 = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            approvalSessionId: plan1.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approve1.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      const ctrl1 = runtime.orchestrator.getTaskHerdrController('herdr-idle-proj', 'omt_herdr_1');
      expect(ctrl1).toBeDefined();
      expect(ctrl1!.idleTimeoutMs).toBe(42 * 60_000);

      // Now update project config on disk to `0` (disable idle eviction) and trigger a subsequent
      // acceptance revision wake reusing the same controller.
      sb.store.writeProjectOverrideConfig('herdr-idle-proj', {
        development: {
          herdrIdleTimeoutMinutes: 0,
        },
      });
      expect(sb.store.resolveEffectiveConfig('herdr-idle-proj').development.herdrIdleTimeoutMinutes).toBe(0);

      await runtime.gate.submitApprovalCard({
        projectId: 'herdr-idle-proj',
        slug: 'herdr-override',
        phase: 'acceptance',
        replyToMessageId: 'om_herdr_root_1',
        submission: parseReviewMarkdown(
          [
            '# Herdr Override Acceptance',
            '',
            'Verify dynamic herdrIdleTimeoutMinutes update on subsequent wake.',
            '',
            '1. Implementation ready for check. All unit tests pass.',
          ].join('\n'),
        ),
      });

      await runtime.handleRoutedTurn({
        projectId: 'herdr-idle-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_herdr_1',
        rootMessageId: 'om_herdr_root_1',
        messageId: 'om_herdr_rev_msg',
        senderId: 'ou_maint_a',
        senderName: 'Bob Maintainer',
        senderRole: 'Maintainer',
        text: 'Please refine edge-case handling.',
        rawText: 'Please refine edge-case handling.',
        isBotMention: false,
        timestamp: new Date().toISOString(),
        isInitialization: false,
      });
      await runtime.gate.whenIdle();

      const ctrl1AfterUpdate = runtime.orchestrator.getTaskHerdrController('herdr-idle-proj', 'omt_herdr_1');
      expect(ctrl1AfterUpdate).toBe(ctrl1);
      expect(ctrl1AfterUpdate!.idleTimeoutMs).toBe(0);

      // Task 2: freshly constructed while `herdrIdleTimeoutMinutes: 0` is already configured on disk.
      await runtime.gate.startWorkflowIntake({
        projectId: 'herdr-idle-proj',
        slug: 'herdr-disabled',
        threadId: 'omt_herdr_2',
        rootMessageId: 'om_herdr_root_2',
        requesterId: 'ou_member_1',
        title: 'Verify Herdr zero-timeout creation',
      });
      const wt2 = runtime.worktreeManager.getWorktreePath('herdr-idle-proj', 'herdr-disabled');
      await writeChangeFilesInWorktree({
        worktreePath: wt2,
        slug: 'herdr-disabled',
        proposalMd: '# Proposal\n\nVerify zero timeout on initial creation.\n',
        tasksMd: '- [ ] 1.1 Implement feature\n',
      });
      await runGit(wt2, ['add', '-A']);
      await runGit(wt2, ['commit', '-m', 'plan(herdr-disabled): seed tasks']);

      const plan2 = await runtime.gate.submitApprovalCard({
        projectId: 'herdr-idle-proj',
        slug: 'herdr-disabled',
        phase: 'plan',
        replyToMessageId: 'om_herdr_root_2',
        submission: parseReviewMarkdown(
          [
            '# Herdr Disabled Plan',
            '',
            'Check herdrIdleTimeoutMinutes: 0 on fresh controller.',
            '',
            '1. Disable Herdr idle reclamation. Sets idleTimeoutMs to 0.',
          ].join('\n'),
        ),
      });

      const approve2 = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            approvalSessionId: plan2.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approve2.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      const ctrl2 = runtime.orchestrator.getTaskHerdrController('herdr-idle-proj', 'omt_herdr_2');
      expect(ctrl2).toBeDefined();
      expect(ctrl2!.idleTimeoutMs).toBe(0);
    } finally {
      await runtime.dispose();
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        deleteSession: true,
      });
    }
  }, 30_000);

  it('lazily re-hydrates in-thread Approval Cards ([ Points | Brief | Full ] + [ Approve ]) and Thread Progress Cards ([ Retry ] + [ Abandon ]) on a fresh GateWorkflowEngine after daemon restart', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'restart-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    // Engine #1 (pre-restart): create 3 workflows — 1 pending plan_review with yellow checker ticked,
    // 1 blocked for [ Retry ], and 1 blocked for [ Abandon ].
    const runtime1 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    let planApprovalSessionId = '';
    let planApprovalCardId = '';
    let planApprovalMsgId = '';
    try {
      await runtime1.gate.startWorkflowIntake({
        projectId: 'restart-proj',
        slug: 'restart-plan',
        threadId: 'omt_restart_plan',
        rootMessageId: 'om_restart_plan',
        requesterId: 'ou_member_1',
        title: 'Survive Restart Plan',
      });
      const planWt = runtime1.worktreeManager.getWorktreePath('restart-proj', 'restart-plan');
      await writeChangeFilesInWorktree({
        worktreePath: planWt,
        slug: 'restart-plan',
        proposalMd: '# Proposal\n\nSurvive daemon restart cleanly.\n',
        tasksMd: '- [ ] 1.1 Implement restart support\n',
      });
      await runGit(planWt, ['add', '-A']);
      await runGit(planWt, ['commit', '-m', 'plan(restart-plan): seed']);

      const planSub = await runtime1.gate.submitApprovalCard({
        projectId: 'restart-proj',
        slug: 'restart-plan',
        phase: 'plan',
        replyToMessageId: 'om_restart_plan',
        submission: parseReviewMarkdown(
          [
            '# Survive Restart Plan',
            '',
            'Verify Approval Card re-hydration across restarts.',
            '',
            '1. Persist canonical review Markdown to artifacts dir. Allows per-item unfold and full TextFold zoom after daemon restart. Full detail: review-plan-r1.md is written atomically under artifacts/restart-plan/.',
          ].join('\n'),
        ),
      });
      planApprovalSessionId = planSub.approvalSessionId;
      planApprovalCardId = planSub.approvalCardId;
      planApprovalMsgId = planSub.approvalCardMessageId ?? '';

      // Verify canonical submission Markdown was persisted under artifacts/<slug>/review-plan-r1.md!
      const persistedReviewPath = path.join(
        runtime1.worktreeManager.getArtifactsPath('restart-proj', 'restart-plan'),
        'review-plan-r1.md',
      );
      const persistedMd = parseReviewMarkdown(await fs.readFile(persistedReviewPath, 'utf8'), {
        allowResolvedImageKeys: true,
      });
      expect(persistedMd.title).toBe('Survive Restart Plan');

      // Seed two blocked workflows for post-restart Progress Card [ Retry ] and [ Abandon ]
      await runtime1.gate.startWorkflowIntake({
        projectId: 'restart-proj',
        slug: 'restart-retry',
        threadId: 'omt_restart_retry',
        rootMessageId: 'om_restart_retry',
        requesterId: 'ou_member_1',
        title: 'Blocked Retry Task',
      });
      sb.store.updateWorkflowState('restart-proj', 'restart-retry', (cur) => ({
        ...cur,
        stage: 'blocked',
      }));

      await runtime1.gate.startWorkflowIntake({
        projectId: 'restart-proj',
        slug: 'restart-abandon',
        threadId: 'omt_restart_abandon',
        rootMessageId: 'om_restart_abandon',
        requesterId: 'ou_member_1',
        title: 'Blocked Abandon Task',
      });
      sb.store.updateWorkflowState('restart-proj', 'restart-abandon', (cur) => ({
        ...cur,
        stage: 'blocked',
      }));
    } finally {
      await runtime1.dispose();
    }

    // Engine #2 (fresh post-restart instance over the exact same SPECOVO_HOME, empty in-memory maps!)
    const seenPrompts: string[] = [];
    sb.fauxOrch.setResponses([
      (ctx) => {
        seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('Resumed coding after post-restart approval.');
      },
      (ctx) => {
        seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('Resumed planning after post-restart retry.');
      },
    ]);

    const runtime2 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Regular Member clicks item 1 twice (`Points -> Brief -> Full`) and `[ Full ]` zoom on pre-restart Approval Card -> re-hydrates from review-plan-r1.md!
      const toggleBriefAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Member' },
        context: { open_message_id: planApprovalMsgId },
        action: {
          value: {
            approvalSessionId: planApprovalSessionId,
            projectId: 'restart-proj',
            taskSlug: 'restart-plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
            itemIndex: 0,
            zoomLevel: 'points',
            itemLevels: {},
          },
        },
      });
      const briefAfterRestartJson = JSON.stringify(toggleBriefAfterRestart.card?.data);
      expect(briefAfterRestartJson).toContain(
        'Allows per-item unfold and full TextFold zoom after daemon restart.',
      );
      expect(briefAfterRestartJson).not.toContain('review-plan-r1.md is written atomically');

      const toggleFullAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Member' },
        context: { open_message_id: planApprovalMsgId },
        action: {
          value: {
            approvalSessionId: planApprovalSessionId,
            projectId: 'restart-proj',
            taskSlug: 'restart-plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
            itemIndex: 0,
            zoomLevel: 'points',
            itemLevels: { '0': 'brief' },
          },
        },
      });
      expect(JSON.stringify(toggleFullAfterRestart.card?.data)).toContain(
        'review-plan-r1.md is written atomically',
      );

      const zoomAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Member' },
        context: { open_message_id: planApprovalMsgId },
        action: {
          value: {
            approvalSessionId: planApprovalSessionId,
            projectId: 'restart-proj',
            taskSlug: 'restart-plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
            zoomLevel: 'full',
          },
        },
      });
      expect(JSON.stringify(zoomAfterRestart.card?.data)).toContain(
        'review-plan-r1.md is written atomically',
      );

      // 2. Maintainer clicks [ Approve ] on pre-restart Approval Card (yellow checker already restored!) -> wakes Orchestrator!
      const approveAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        context: { open_message_id: planApprovalMsgId },
        action: {
          value: {
            approvalSessionId: planApprovalSessionId,
            projectId: 'restart-proj',
            taskSlug: 'restart-plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approveAfterRestart.toast?.type).toBe('success');
      expect(JSON.stringify(approveAfterRestart.card?.data)).toContain('Approved by');
      await runtime2.gate.whenIdle();
      expect(sb.store.readWorkflowState('restart-proj', 'restart-plan').stage).toBe('coding');

      // 3. Maintainer clicks [ Retry ] on pre-restart blocked Progress Card -> lazily re-hydrates & retries!
      const retryAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            projectId: 'restart-proj',
            taskSlug: 'restart-retry',
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      });
      expect(retryAfterRestart.toast?.type).toBe('success');
      await runtime2.gate.whenIdle();
      expect(sb.store.readWorkflowState('restart-proj', 'restart-retry').stage).toBe('intake');
      expect(seenPrompts.some((p) => p.includes('[System Retry Triggered'))).toBe(true);

      // 4. Requester clicks 2-step [ Abandon ] -> [ Confirm Abandon ] on pre-restart blocked Workflow Card -> lazily re-hydrates, tears down worktree, marks abandoned & Unpins!
      const abandonWt = runtime2.worktreeManager.getWorktreePath('restart-proj', 'restart-abandon');
      const abandonStep1 = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Member' },
        action: {
          value: {
            projectId: 'restart-proj',
            taskSlug: 'restart-abandon',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(abandonStep1.toast?.type).toBe('warning');
      expect(JSON.stringify(abandonStep1.card?.data)).toContain(
        'Delete worktree and abandon workflow?',
      );
      expect(JSON.stringify(abandonStep1.card?.data)).toContain('"content":"Confirm"');

      const abandonAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Alice Member' },
        action: {
          value: {
            projectId: 'restart-proj',
            taskSlug: 'restart-abandon',
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      expect(abandonAfterRestart.toast?.type).toBe('info');
      await runtime2.gate.whenIdle();
      const restartAbandoned = sb.store.readWorkflowState('restart-proj', 'restart-abandon');
      expect(restartAbandoned.stage).toBe('abandoned');
      expect(sb.feishu.unpinnedMessageIds).toContain(restartAbandoned.progressMessageId);
      await expect(fs.access(abandonWt)).rejects.toThrow();
    } finally {
      await runtime2.dispose();
    }
  }, 25_000);

  it('completes a pending merging workflow after an in-thread spec-sync arbitration turn and broadcasts the headerless Merged Delivery Card to the main group chat', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'arb-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'arb-proj',
        slug: 'arb-sync-fix',
        threadId: 'omt_arb_1',
        rootMessageId: 'om_arb_root',
        requesterId: 'ou_member_1',
        requesterName: 'Alice Dev',
        title: 'Arbitrated Spec Sync Fix',
      });
      const wt = runtime.worktreeManager.getWorktreePath('arb-proj', 'arb-sync-fix');
      await writeChangeFilesInWorktree({
        worktreePath: wt,
        slug: 'arb-sync-fix',
        proposalMd: '# Proposal\n\nFix rate limit window.\n',
        deltaSpecs: {
          'api/limits.md': '# Rate Limits\n\nLimit requests to 120 rpm.\n',
        },
      });
      await runGit(wt, ['add', '-A']);
      await runGit(wt, ['commit', '-m', 'plan(arb-sync-fix): zero-code spec delta']);

      // Turn 1 (on Plan [ Approve ]): Orchestrator pauses for spec contradiction arbitration WITHOUT archiving!
      // Turn 2 (user replies in-thread with arbitration): Orchestrator archives spec/changes/arb-sync-fix/ -> runtime finishes merge!
      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          'Found a contradiction between existing 60 rpm limit and proposed 120 rpm limit. Should we keep 120 rpm?',
        ),
        async () => {
          await fs.mkdir(path.join(wt, 'spec', 'specs', 'api'), { recursive: true });
          await fs.writeFile(
            path.join(wt, 'spec', 'specs', 'api', 'limits.md'),
            '# Rate Limits\n\nLimit requests to 120 rpm (arbitrated).\n',
            'utf8',
          );
          await fs.mkdir(path.join(wt, 'spec', 'changes', 'archive'), { recursive: true });
          await runGit(wt, [
            'mv',
            'spec/changes/arb-sync-fix',
            'spec/changes/archive/2026-12-24-arb-sync-fix',
          ]);
          await runGit(wt, ['add', '-A']);
          await runGit(wt, ['commit', '-m', 'sync(arb-sync-fix): resolve contradiction and archive']);
          return fauxAssistantMessage('Resolved contradiction and archived spec/changes/arb-sync-fix/.');
        },
      ]);

      const planSub = await runtime.gate.submitApprovalCard({
        projectId: 'arb-proj',
        slug: 'arb-sync-fix',
        phase: 'plan',
        replyToMessageId: 'om_arb_root',
        submission: parseReviewMarkdown(
          [
            '# Arbitrated Spec Sync Fix',
            '',
            'Update API rate limit spec to 120 rpm.',
            '',
            '1. Raise rate limit to 120 rpm. Zero-code spec update. Updates api/limits.md to 120 rpm.',
          ].join('\n'),
        ),
      });

      const appr = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        action: {
          value: {
            approvalSessionId: planSub.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(appr.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      // Still `merging` awaiting user arbitration because spec/changes/arb-sync-fix/ was not archived yet!
      expect(sb.store.readWorkflowState('arb-proj', 'arb-sync-fix').stage).toBe('merging');

      // Requester replies in-thread with arbitration -> Orchestrator resolves & archives across turns WITHOUT premature host auto-merge!
      await runtime.handleRoutedTurn({
        projectId: 'arb-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_arb_1',
        rootMessageId: 'om_arb_root',
        messageId: 'om_arb_reply_1',
        senderId: 'ou_member_1',
        senderName: 'Alice Dev',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Yes, use 120 rpm and archive it.',
        rawText: 'Yes, use 120 rpm and archive it.',
        timestamp: new Date().toISOString(),
      });
      await runtime.gate.whenIdle();

      // Still `merging` until Orchestrator finishes Git merge onto `develop` and invokes `finishWorkflow`!
      expect(sb.store.readWorkflowState('arb-proj', 'arb-sync-fix').stage).toBe('merging');

      await runGit(sb.targetRepoPath, ['checkout', 'develop']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        'specovo/arb-sync-fix',
        '-m',
        'merge(arb-sync-fix): merge arbitrated spec fix',
      ]);
      await runtime.gate.finishWorkflow({
        projectId: 'arb-proj',
        slug: 'arb-sync-fix',
        operatorId: 'ou_maint_a',
      });

      const merged = sb.store.readWorkflowState('arb-proj', 'arb-sync-fix');
      expect(merged.stage).toBe('merged');
      expect(merged.codeCommitSha).toBeTruthy();
      expect(sb.feishu.unpinnedMessageIds).toContain(merged.progressMessageId);
      await expect(fs.access(wt)).rejects.toThrow();

      // Zero-code spec-only Workflow Card accurately renders spec-only stepper and emits ZERO hardcoded English text spam
      const mergedProgressCardJson = JSON.stringify(sb.feishu.cards.get(merged.progressCardId!));
      expect(mergedProgressCardJson).toContain(
        "<font color='grey'>– Apply & Verify (spec-only)</font>",
      );
      expect(
        sb.feishu.threadReplies.some((r) =>
          (r.text ?? '').includes('has been synced and merged cleanly'),
        ),
      ).toBe(false);

      // Main-group headerless Merged Delivery Card was broadcast to project.chatId (`oc_export_group`)!
      const mergedBroadcast = sb.feishu.dmMessages.find(
        (m) =>
          m.receiveId === 'oc_export_group' &&
          m.cardId &&
          JSON.stringify(sb.feishu.cards.get(m.cardId)).includes("<text_tag color='green'>Merged</text_tag>"),
      );
      expect(mergedBroadcast).toBeDefined();
      const broadcastCard = sb.feishu.cards.get(mergedBroadcast!.cardId)!;
      expect(broadcastCard.schema).toBe('2.0');
      expect(broadcastCard.header).toBeUndefined();
      const broadcastJson = JSON.stringify(broadcastCard);
      expect(broadcastJson).toContain('Arbitrated Spec Sync Fix');
      expect(broadcastJson).toContain('`arb-sync-fix`');
      expect(broadcastJson).toContain('`develop`');
      expect(broadcastJson).toContain(merged.codeCommitSha!.slice(0, 7));
      expect(broadcastJson).toContain('Alice Dev');
      expect(broadcastJson).not.toContain('Review Doc');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('survives strict Feishu CardKit 2.0 server sequence enforcement across multi-step Abandon -> Cancel -> Abandon -> Confirm, isolates progress-card update faults, and self-heals stale terminal cards', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'seq-heal-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    // Enforce strict Feishu server-side `sequence` monotonicity on `sb.feishu.client.cardkit.v1.card.update`!
    const serverSeqByCard = new Map<string, number>();
    const origCreate = sb.feishu.client.cardkit.v1.card.create;
    const origUpdate = sb.feishu.client.cardkit.v1.card.update;
    sb.feishu.client.cardkit.v1.card.create = async (payload) => {
      const res = await origCreate(payload);
      if (res.data?.card_id) {
        serverSeqByCard.set(res.data.card_id, 1);
      }
      return res;
    };
    let forceCardUpdateError = false;
    sb.feishu.client.cardkit.v1.card.update = async (payload) => {
      if (forceCardUpdateError) {
        return { code: 99999, msg: 'Transient CardKit 503 error' };
      }
      const cardId = payload?.path.card_id ?? '';
      const seq = payload?.data.sequence ?? 0;
      const currentSeq = serverSeqByCard.get(cardId) ?? 1;
      if (seq <= currentSeq) {
        return {
          code: 300309,
          msg: 'ErrMsg: sequence number compare failed;',
        };
      }
      serverSeqByCard.set(cardId, seq);
      return origUpdate(payload);
    };

    const advanceOnCallback = (cardId: string | undefined, res: { card?: { type: string } }) => {
      if (cardId && res.card?.type === 'raw') {
        serverSeqByCard.set(cardId, (serverSeqByCard.get(cardId) ?? 1) + 1);
      }
    };

    let boardRefreshCount = 0;
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    runtime.gate.attachDashboard({
      ensureProjectDashboard: async () => undefined,
      refreshProjectDashboard: async () => {
        boardRefreshCount += 1;
      },
    });

    try {
      // 1. Start workflow and exercise full [ Abandon ] -> [ Cancel ] -> [ Abandon ] -> [ Confirm ] under strict serverSeq
      await runtime.gate.startWorkflowIntake({
        projectId: 'seq-heal-proj',
        slug: 'abandon-seq-fix',
        threadId: 'omt_seq_1',
        rootMessageId: 'om_seq_root',
        requesterId: 'ou_member_1',
        requesterName: 'Alice Dev',
        title: 'Abandon Sequence Fix',
      });
      const initialTask = sb.store.readWorkflowState('seq-heal-proj', 'abandon-seq-fix');
      const cardId = initialTask.progressCardId;
      const msgId = initialTask.progressMessageId;
      expect(cardId).toBeTruthy();
      expect(msgId).toBeTruthy();

      const boardRefreshesBefore = boardRefreshCount;

      const s1 = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: msgId },
        action: {
          value: {
            projectId: 'seq-heal-proj',
            taskSlug: 'abandon-seq-fix',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      advanceOnCallback(cardId, s1);
      expect(JSON.stringify(s1.card?.data)).toContain('Delete worktree and abandon workflow?');

      const s2 = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: msgId },
        action: {
          value: {
            projectId: 'seq-heal-proj',
            taskSlug: 'abandon-seq-fix',
            action: PROGRESS_CARD_ACTIONS.CANCEL_ABANDON,
          },
        },
      });
      advanceOnCallback(cardId, s2);
      expect(JSON.stringify(s2.card?.data)).not.toContain('prog_abandon_row');

      const s3 = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: msgId },
        action: {
          value: {
            projectId: 'seq-heal-proj',
            taskSlug: 'abandon-seq-fix',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      advanceOnCallback(cardId, s3);

      const s4 = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: msgId },
        action: {
          value: {
            projectId: 'seq-heal-proj',
            taskSlug: 'abandon-seq-fix',
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      advanceOnCallback(cardId, s4);
      await runtime.gate.whenIdle();

      expect(s4.toast?.type).toBe('info');
      expect(s4.card?.data.body.elements).toHaveLength(2);
      expect(JSON.stringify(s4.card?.data)).toContain('~~Abandon Sequence Fix~~');
      expect(JSON.stringify(s4.card?.data)).toContain(
        'Worktree deleted · reply in this thread anytime to start a new workflow',
      );
      expect(sb.store.readWorkflowState('seq-heal-proj', 'abandon-seq-fix').stage).toBe('abandoned');
      expect(sb.feishu.unpinnedMessageIds).toContain(msgId);
      expect(boardRefreshCount).toBeGreaterThan(boardRefreshesBefore);
      expect(runtime.gate.getRecentFailures()).toHaveLength(0);

      // 2. Fault isolation: even if cardkit.v1.card.update fails with a hard error during abandonTask,
      //    worktree teardown, unpin, and Project Board refresh STILL complete!
      await runtime.gate.startWorkflowIntake({
        projectId: 'seq-heal-proj',
        slug: 'fault-isolated-abandon',
        threadId: 'omt_seq_2',
        rootMessageId: 'om_seq_root_2',
        requesterId: 'ou_member_1',
        requesterName: 'Alice Dev',
      });
      const faultTask = sb.store.readWorkflowState('seq-heal-proj', 'fault-isolated-abandon');
      const refreshesBeforeFault = boardRefreshCount;
      forceCardUpdateError = true;
      await runtime.gate.abandonTask('seq-heal-proj', 'fault-isolated-abandon', 'ou_member_1');
      forceCardUpdateError = false;

      expect(sb.store.readWorkflowState('seq-heal-proj', 'fault-isolated-abandon').stage).toBe(
        'abandoned',
      );
      expect(sb.feishu.unpinnedMessageIds).toContain(faultTask.progressMessageId);
      expect(boardRefreshCount).toBeGreaterThan(refreshesBeforeFault);
    } finally {
      await runtime.dispose();
    }

    // 3. Self-healing stale card on a fresh runtime (no in-memory progressCards controller):
    //    Clicking [ Confirm ] on an already-abandoned workflow returns the collapsed 2-line tombstone & unpins!
    const runtimeFresh = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      const staleClick = await runtimeFresh.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: 'om_stale_card_msg' },
        action: {
          value: {
            projectId: 'seq-heal-proj',
            taskSlug: 'abandon-seq-fix',
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      expect(staleClick.toast).toEqual({
        type: 'info',
        content: 'Workflow "abandon-seq-fix" is already abandoned.',
      });
      expect(staleClick.card?.type).toBe('raw');
      expect(staleClick.card?.data.body.elements).toHaveLength(2);
      expect(JSON.stringify(staleClick.card?.data)).toContain(
        "<text_tag color='neutral'>Abandoned</text_tag>",
      );
      expect(JSON.stringify(staleClick.card?.data)).toContain('~~Abandon Sequence Fix~~');
      expect(sb.feishu.unpinnedMessageIds).toContain('om_stale_card_msg');
    } finally {
      await runtimeFresh.dispose();
    }
  }, 25_000);

  it('preserves tasks.md checklist on code-bearing Merged Workflow Card and self-heals post-restart clicks on already-resolved Approval Cards', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'merged-heal-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const runtime1 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    let planSessionId = '';
    let planMsgId = '';

    try {
      await runtime1.gate.startWorkflowIntake({
        projectId: 'merged-heal-proj',
        slug: 'code-checklist-merge',
        threadId: 'omt_merge_chk_1',
        rootMessageId: 'om_merge_chk_root',
        requesterId: 'ou_member_1',
        requesterName: 'Alice Dev',
        title: 'Add Waveform Zoom',
      });
      const wt = runtime1.worktreeManager.getWorktreePath(
        'merged-heal-proj',
        'code-checklist-merge',
      );
      await writeChangeFilesInWorktree({
        worktreePath: wt,
        slug: 'code-checklist-merge',
        proposalMd: '# Proposal\n\nAdd waveform zoom.\n',
        tasksMd: [
          '# Tasks',
          '- [x] 1.1 Build zoom state store',
          '- [x] 1.2 Wire wheel & pinch gestures',
          '- [x] 1.3 Render zoomed waveform canvas',
          '- [x] 1.4 Verify 60fps zoom tests',
        ].join('\n'),
        deltaSpecs: {
          'ui/waveform.md': '# Waveform\n\nSupport 1x-16x zoom.\n',
        },
      });
      await runGit(wt, ['add', '-A']);
      await runGit(wt, ['commit', '-m', 'feat(code-checklist-merge): complete tasks']);

      const planRes = await runtime1.gate.submitApprovalCard({
        projectId: 'merged-heal-proj',
        slug: 'code-checklist-merge',
        phase: 'plan',
        replyToMessageId: 'om_merge_chk_root',
        submission: parseReviewMarkdown(
          [
            '# Add Waveform Zoom',
            '',
            'Add smooth 1x-16x zoom controls to the waveform timeline.',
            '',
            '1. Cap waveform zoom between 1x and 16x. Keeps canvas memory bounded. Zoom clamps cleanly to [1, 16].',
          ].join('\n'),
        ),
      });
      planSessionId = planRes.approvalSessionId;
      planMsgId = planRes.approvalCardMessageId ?? '';

      // Mark gate1 & gate2 approved and merge into develop, then call finishWorkflow
      sb.store.updateWorkflowState('merged-heal-proj', 'code-checklist-merge', (cur) => ({
        ...cur,
        stage: 'merging',
        approvalState: {
          gate1: {
            status: 'approved',
            approved: true,
            approvedBy: 'ou_maint_a',
            approvedByName: 'Bob Maintainer',
            approvedAt: new Date().toISOString(),
          },
          gate2: {
            status: 'approved',
            approved: true,
            approvedBy: 'ou_maint_a',
            approvedByName: 'Bob Maintainer',
            approvedAt: new Date().toISOString(),
          },
        },
      }));

      await runGit(sb.targetRepoPath, ['checkout', 'develop']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        'specovo/code-checklist-merge',
        '-m',
        'merge(code-checklist-merge): merge waveform zoom',
      ]);

      const merged = await runtime1.gate.finishWorkflow({
        projectId: 'merged-heal-proj',
        slug: 'code-checklist-merge',
        operatorId: 'ou_maint_a',
      });
      expect(merged.stage).toBe('merged');

      const mergedCardJson = JSON.stringify(sb.feishu.cards.get(merged.progressCardId!));
      expect(mergedCardJson).toContain('Apply (4/4 tasks)');
      expect(mergedCardJson).toContain('Tasks (4 / 4)');
      expect(mergedCardJson).not.toContain('spec-only');
      expect(
        sb.feishu.threadReplies.some((r) =>
          (r.text ?? '').includes('has been synced and merged cleanly'),
        ),
      ).toBe(false);
    } finally {
      await runtime1.dispose();
    }

    // Fresh post-restart runtime: clicking the old Plan Approval Card on an already-merged workflow
    // self-heals by returning the locked Approved card from review-plan-r1.json on disk!
    const runtime2 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      const healed = await runtime2.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Bob Maintainer' },
        context: { open_message_id: planMsgId },
        action: {
          value: {
            approvalSessionId: planSessionId,
            projectId: 'merged-heal-proj',
            taskSlug: 'code-checklist-merge',
            phase: 'plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(healed.toast?.type).toBe('info');
      expect(healed.toast?.content).toContain('Already approved by Bob Maintainer');
      expect(healed.card?.type).toBe('raw');
      const healedJson = JSON.stringify(healed.card?.data);
      expect(healedJson).toContain("<text_tag color='green'>Approved</text_tag>");
      expect(healedJson).not.toContain('Reviewed Items');
      expect(healedJson).toContain('tf_box_0');
      expect(healedJson).toContain('az_pts');
      expect(healedJson).toContain("<font color='green'>✓</font> **Approved by Bob Maintainer**");
      expect(healedJson).not.toContain('btn_locked_status');
      expect(healedJson).not.toContain('btn_approve');

      // Stateless post-merge / post-restart zoom switch to `Full` works without a nagging toast!
      const zoomedAfterRestart = await runtime2.handleCardAction({
        operator: { open_id: 'ou_maint_a' },
        context: { open_message_id: planMsgId },
        action: {
          value: {
            approvalSessionId: planSessionId,
            projectId: 'merged-heal-proj',
            taskSlug: 'code-checklist-merge',
            phase: 'plan',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
            zoomLevel: 'full',
          },
        },
      });
      expect(zoomedAfterRestart.toast).toBeUndefined();
      expect(JSON.stringify(zoomedAfterRestart.card?.data)).toContain(
        "<font color='green'>✓</font> **Approved by Bob Maintainer**",
      );
    } finally {
      await runtime2.dispose();
    }
  }, 25_000);

  it('keeps a SINGLE StreamingReplyCard open across Orchestrator -> subagent_spawn -> Subagent nested events -> Mailbox completion wakeup -> Orchestrator final reply', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'quiescent-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    // Separate Orchestrator (`faux-orch`) and Subagent (`faux-auditor`) models for deterministic sequencing.
    sb.store.writeProjectOverrideConfig('quiescent-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    let releaseSubagent!: () => void;
    const subagentGate = new Promise<void>((resolve) => {
      releaseSubagent = resolve;
    });
    let subagentStarted!: () => void;
    const subagentStartedPromise = new Promise<void>((resolve) => {
      subagentStarted = resolve;
    });

    sb.fauxOrch.setResponses([
      // Turn 1 step 1: Orchestrator calls `subagent_spawn`
      fauxAssistantMessage(
        [
          fauxThinking('Delegating implementation recon to a background subagent.'),
          fauxToolCall('subagent_spawn', {
            description: 'Inspect export pipeline',
            task: 'Check src/export.ts and summarize findings.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      // Turn 1 step 2: Orchestrator yields while subagent runs in background
      fauxAssistantMessage('Started background subagent to inspect the export pipeline.'),
      // Turn 2 (Mailbox completion wakeup): Orchestrator produces final reply on the SAME card
      (ctx) => {
        const lastMsg = JSON.stringify(ctx.messages.at(-1));
        expect(lastMsg).toContain('Subagent ');
        expect(lastMsg).toContain('finished.');
        expect(lastMsg).toContain('Export pipeline uses UTF-8 cleanly.');
        return fauxAssistantMessage([
          fauxThinking('Subagent finished cleanly; synthesizing final answer.'),
          fauxText('All done: Export pipeline uses UTF-8 cleanly and is ready.'),
        ]);
      },
    ]);

    sb.fauxAuditor.setResponses([
      async () => {
        subagentStarted();
        await subagentGate;
        return fauxAssistantMessage(
          [
            fauxThinking('Checking repository layout inside subagent.'),
            fauxToolCall('bash', { command: 'echo export-ok' }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('Export pipeline uses UTF-8 cleanly.'),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'export-ok\n', stderr: '' }),
    });

    try {
      await runtime.handleRoutedTurn({
        projectId: 'quiescent-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_quiescent_1',
        rootMessageId: 'om_quiescent_1',
        messageId: 'om_quiescent_1',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Inspect export pipeline',
        rawText: '@SpecOvO Inspect export pipeline',
        timestamp: new Date().toISOString(),
      });

      await subagentStartedPromise;

      // Turn 1 returned, but Subagent is still running -> card MUST stay open with [ Stop ] visible!
      const streamingRepliesDuringRun = sb.feishu.threadReplies.filter((r) => Boolean(r.cardId));
      expect(streamingRepliesDuringRun).toHaveLength(1);
      const singleCardId = streamingRepliesDuringRun[0]!.cardId!;
      const openCard = sb.feishu.cards.get(singleCardId)!;
      expect(openCard.config?.streaming_mode).toBe(true);
      expect(JSON.stringify(openCard)).toContain('str_stop_btn');
      expect(JSON.stringify(openCard)).toContain('Running…');

      // Release Subagent -> nested Thinking/Tool events stream into the SAME card -> Mailbox wakes Orchestrator -> seals!
      releaseSubagent();
      await runtime.gate.whenIdle();

      // Still strictly ONE single streaming reply card created in the entire thread!
      const streamingRepliesAfterFinish = sb.feishu.threadReplies.filter((r) => Boolean(r.cardId));
      expect(streamingRepliesAfterFinish).toHaveLength(1);
      expect(streamingRepliesAfterFinish[0]!.cardId).toBe(singleCardId);

      const finalCard = sb.feishu.cards.get(singleCardId)!;
      const finalJson = JSON.stringify(finalCard);
      expect(finalCard.config?.streaming_mode).toBe(false);
      expect(finalJson).not.toContain('str_stop_btn');
      expect(finalJson).toContain('Inspect export pipeline');
      expect(finalJson).toContain('Checking repository layout inside subagent.');
      expect(finalJson).toContain('✓ $ echo export-ok');
      expect(finalJson).toContain('All done: Export pipeline uses UTF-8 cleanly and is ready.');
      expect(runtime.orchestrator.isThreadQuiescent('quiescent-proj', 'omt_quiescent_1')).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('seals Card A cleanly on a mid-run user message and opens Card B adopting live Subagent nested events until quiescence', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'handoff-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    sb.store.writeProjectOverrideConfig('handoff-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    let subagentPhase1Done!: () => void;
    const subagentPhase1Promise = new Promise<void>((resolve) => {
      subagentPhase1Done = resolve;
    });
    let releaseSubagentPhase2!: () => void;
    const subagentPhase2Gate = new Promise<void>((resolve) => {
      releaseSubagentPhase2 = resolve;
    });

    sb.fauxOrch.setResponses([
      // Turn 1: spawns long-running Subagent
      fauxAssistantMessage(
        [
          fauxToolCall('subagent_spawn', {
            description: 'Long code scan',
            task: 'Scan code modules.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Launched long code scan.'),
      // Turn 2 (mid-run human user message): answers user while Subagent still runs
      fauxAssistantMessage('Got your note — keeping an eye on the running scan.'),
      // Turn 3 (Mailbox completion wakeup): appends final summary on Card B and seals Card B
      fauxAssistantMessage('Scan finished: all modules look good.'),
    ]);

    sb.fauxAuditor.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking('Phase 1 subagent analysis on Card A.'),
          fauxToolCall('bash', { command: 'echo phase-1' }),
        ],
        { stopReason: 'toolUse' },
      ),
      async () => {
        subagentPhase1Done();
        await subagentPhase2Gate;
        return fauxAssistantMessage(
          [
            fauxThinking('Phase 2 subagent analysis adopted by Card B.'),
            fauxToolCall('bash', { command: 'echo phase-2' }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('Scan complete: 0 issues.'),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async (req) => ({
        exitCode: 0,
        stdout: req.command.includes('phase-2') ? 'phase-2\n' : 'phase-1\n',
        stderr: '',
      }),
    });

    try {
      await runtime.handleRoutedTurn({
        projectId: 'handoff-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_handoff_1',
        rootMessageId: 'om_handoff_root',
        messageId: 'om_handoff_root',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Start code scan',
        rawText: '@SpecOvO Start code scan',
        timestamp: new Date().toISOString(),
      });

      await subagentPhase1Promise;

      // Card A is open before user sends mid-run follow-up
      const cardAId = sb.feishu.threadReplies.find((r) => Boolean(r.cardId))!.cardId!;
      expect(sb.feishu.cards.get(cardAId)!.config?.streaming_mode).toBe(true);
      expect(JSON.stringify(sb.feishu.cards.get(cardAId))).toContain('str_stop_btn');

      // Mid-run user message arrives while Subagent is still running!
      await runtime.handleRoutedTurn({
        projectId: 'handoff-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_handoff_1',
        rootMessageId: 'om_handoff_root',
        messageId: 'om_handoff_msg_2',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Also check edge cases',
        rawText: 'Also check edge cases',
        timestamp: new Date().toISOString(),
      });

      // Card A was sealed cleanly (no [ Stop ] button!), and Card B is now open with [ Stop ]!
      const streamingCardIds = sb.feishu.threadReplies
        .filter((r) => Boolean(r.cardId))
        .map((r) => r.cardId!);
      expect(streamingCardIds).toHaveLength(2);
      const cardBId = streamingCardIds[1]!;

      const cardASealed = sb.feishu.cards.get(cardAId)!;
      expect(cardASealed.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(cardASealed)).not.toContain('str_stop_btn');

      const cardBOpen = sb.feishu.cards.get(cardBId)!;
      expect(cardBOpen.config?.streaming_mode).toBe(true);
      expect(JSON.stringify(cardBOpen)).toContain('str_stop_btn');

      // Now release Subagent Phase 2 -> nested events stream into Card B -> Mailbox completion seals Card B!
      releaseSubagentPhase2();
      await runtime.gate.whenIdle();

      // Still strictly 2 cards total (Card A sealed above user msg, Card B sealed below user msg)!
      expect(sb.feishu.threadReplies.filter((r) => Boolean(r.cardId))).toHaveLength(2);

      const cardBFinal = sb.feishu.cards.get(cardBId)!;
      const cardBJson = JSON.stringify(cardBFinal);
      expect(cardBFinal.config?.streaming_mode).toBe(false);
      expect(cardBJson).not.toContain('str_stop_btn');
      expect(cardBJson).toContain('Phase 2 subagent analysis adopted by Card B.');
      expect(cardBJson).toContain('✓ $ echo phase-2');
      expect(cardBJson).toContain('Scan finished: all modules look good.');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('handles non-destructive [ Stop ] (stream.stop) without deleting worktree or closing Herdr, then resumes the interrupted Subagent via send_message', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'stop-resume-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    sb.store.writeProjectOverrideConfig('stop-resume-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    let subagentInFlight!: () => void;
    const subagentInFlightPromise = new Promise<void>((resolve) => {
      subagentInFlight = resolve;
    });
    let releaseResumeFinish!: () => void;
    const resumeFinishGate = new Promise<void>((resolve) => {
      releaseResumeFinish = resolve;
    });
    let capturedSubagentId = '';

    sb.fauxOrch.setResponses([
      // Turn 1: spawns Subagent
      fauxAssistantMessage(
        [
          fauxToolCall('subagent_spawn', {
            description: 'Implement widget',
            task: 'Build widget in worktree.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        const toolMsg = JSON.stringify(ctx.messages.at(-1));
        const match =
          /"id":"([a-z0-9]{6})"/.exec(toolMsg) ?? /\\"id\\":\\"([a-z0-9]{6})\\"/.exec(toolMsg);
        if (match?.[1]) {
          capturedSubagentId = match[1];
        }
        return fauxAssistantMessage('Spawned subagent to implement widget.');
      },
      // Turn 2 (after [ Stop ]): user asks to resume -> Orchestrator calls `send_message` to the interrupted Subagent!
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: capturedSubagentId,
              message: 'Resume widget implementation with smaller batch size.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      fauxAssistantMessage('Sent resume instructions to interrupted subagent.'),
      // Turn 3 (Mailbox completion after resume): Orchestrator delivers final answer
      fauxAssistantMessage('Resumed subagent finished widget cleanly.'),
    ]);

    sb.fauxAuditor.setResponses([
      // First run: stalls inside an abortable bash command until [ Stop ] fires!
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'sleep-until-stopped' })],
        { stopReason: 'toolUse' },
      ),
      // Second run (resumed via `send_message`): waits briefly so Turn 2 yields, then finishes cleanly!
      async (ctx) => {
        const allText = JSON.stringify(ctx.messages);
        expect(allText).toContain('Resume widget implementation with smaller batch size.');
        await resumeFinishGate;
        return fauxAssistantMessage('Widget implemented with smaller batch size.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async (req) => {
        if (req.command === 'sleep-until-stopped') {
          subagentInFlight();
          return new Promise((resolve) => {
            const finishAborted = () =>
              resolve({ exitCode: 130, stdout: '', stderr: 'aborted', cancelled: true });
            if (req.signal?.aborted) {
              finishAborted();
              return;
            }
            req.signal?.addEventListener('abort', finishAborted, { once: true });
          });
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'stop-resume-proj',
        slug: 'widget-work',
        threadId: 'omt_stop_1',
        rootMessageId: 'om_stop_root',
        requesterId: 'ou_member_1',
        title: 'Widget Work',
      });
      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'stop-resume-proj',
        'widget-work',
      );

      // Attach a mock Herdr controller to verify `[ Stop ]` NEVER disposes Herdr!
      let herdrDisposed = false;
      const fakeHerdr = {
        isDaemonRunning: () => true,
        onDaemonStopped: () => () => undefined,
        getClientEnv: () => ({ HERDR_SOCKET_PATH: '/tmp/fake-herdr.sock' }),
        setIdleTimeoutMinutes: () => undefined,
        dispose: async () => {
          herdrDisposed = true;
        },
      } as unknown as TaskHerdrSessionController;
      runtime.orchestrator.attachTaskHerdrController('stop-resume-proj', 'omt_stop_1', fakeHerdr);

      await runtime.handleRoutedTurn({
        projectId: 'stop-resume-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_stop_1',
        rootMessageId: 'om_stop_root',
        messageId: 'om_stop_msg_1',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Start building widget',
        rawText: '@SpecOvO Start building widget',
        timestamp: new Date().toISOString(),
      });

      await subagentInFlightPromise;
      expect(capturedSubagentId).toMatch(/^[a-z0-9]{6}$/);

      const openCardId = runtime.gate
        .getStreamingCardRegistry()
        .get('stop-resume-proj', 'omt_stop_1')!
        .getCardId()!;
      expect(JSON.stringify(sb.feishu.cards.get(openCardId))).toContain('str_stop_btn');

      // Unauthorized non-member cannot click [ Stop ]
      const deniedStop = await runtime.handleCardAction({
        operator: { open_id: 'ou_outsider' },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.STOP,
            scope: 'bound_group',
            projectId: 'stop-resume-proj',
            threadId: 'omt_stop_1',
          },
        },
      });
      expect(deniedStop.toast?.type).toBe('error');

      // Bound-group Member clicks [ Stop ]!
      const stopRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.STOP,
            scope: 'bound_group',
            projectId: 'stop-resume-proj',
            threadId: 'omt_stop_1',
          },
        },
      });
      expect(stopRes.toast).toEqual({ type: 'info', content: 'Stopped current execution' });

      // Subagent is marked `interrupted` (NOT `stopped`), card finalized without `[ Stop ]`,
      // worktree untouched, and Herdr NOT disposed!
      const statusesAfterStop = runtime.orchestrator.getThreadSubagentStatuses(
        'stop-resume-proj',
        'omt_stop_1',
      );
      expect(statusesAfterStop.find((s) => s.id === capturedSubagentId)?.status).toBe('interrupted');
      expect(herdrDisposed).toBe(false);
      await expect(fs.access(worktreePath)).resolves.toBeUndefined();

      const stoppedCard = sb.feishu.cards.get(openCardId)!;
      expect(stoppedCard.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(stoppedCard)).not.toContain('str_stop_btn');
      expect(JSON.stringify(stoppedCard)).toContain('Stopped');

      // User follows up -> Orchestrator calls `send_message` -> resumes the `interrupted` Subagent!
      await runtime.handleRoutedTurn({
        projectId: 'stop-resume-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_stop_1',
        rootMessageId: 'om_stop_root',
        messageId: 'om_stop_msg_2',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Use smaller batch size and resume',
        rawText: 'Use smaller batch size and resume',
        timestamp: new Date().toISOString(),
      });
      releaseResumeFinish();
      await runtime.gate.whenIdle();

      const statusesAfterResume = runtime.orchestrator.getThreadSubagentStatuses(
        'stop-resume-proj',
        'omt_stop_1',
      );
      expect(statusesAfterResume.find((s) => s.id === capturedSubagentId)?.status).toBe('idle');

      const latestReplyCard = [...sb.feishu.threadReplies]
        .reverse()
        .find((r) => Boolean(r.cardId) && r.cardId !== openCardId)!;
      expect(JSON.stringify(sb.feishu.cards.get(latestReplyCard.cardId!))).toContain(
        'Resumed subagent finished widget cleanly.',
      );
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('wires `specovo-bot stage apply/verify --note` and automatically polls tasks.md checkboxes onto the Workflow Card without report_progress', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'stage-poll-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });
    await dashboard.ensureProjectDashboard('stage-poll-proj');

    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
    });
    await botControl.start();

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      progressHeartbeatIntervalMs: 40,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // Calling setWorkflowStage on a thread with no active workflow throws WorkflowError('WORKFLOW_NOT_FOUND', ...)
      await expect(
        runtime.gate.setWorkflowStage({
          projectId: 'stage-poll-proj',
          senderId: 'ou_member_1',
          threadId: 'omt_missing_wf',
          stageVerb: 'apply',
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof WorkflowError && err.code === 'WORKFLOW_NOT_FOUND',
      );

      await runtime.gate.startWorkflowIntake({
        projectId: 'stage-poll-proj',
        slug: 'poll-tasks-wf',
        threadId: 'omt_stage_1',
        rootMessageId: 'om_stage_root',
        requesterId: 'ou_member_1',
        title: 'Stage & Poll Workflow',
      });

      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'stage-poll-proj',
        'poll-tasks-wf',
      );
      const tasksPath = path.join(worktreePath, 'spec', 'changes', 'poll-tasks-wf', 'tasks.md');
      await writeChangeFilesInWorktree({
        worktreePath,
        slug: 'poll-tasks-wf',
        proposalMd: '# Proposal\n\nPoll tasks.md automatically.\n',
        tasksMd: [
          '- [ ] 1.1 Create schema',
          '- [ ] 1.2 Implement API',
          '- [ ] 1.3 Wire UI',
          '- [ ] 1.4 Add tests',
          '',
        ].join('\n'),
      });

      const claims = {
        scope: 'bound_group' as const,
        projectId: 'stage-poll-proj',
        senderId: 'ou_member_1',
        chatId: 'oc_export_group',
        threadId: 'omt_stage_1',
        rootMessageId: 'om_stage_root',
        messageId: 'om_stage_root',
        exp: Date.now() + 60_000,
      };

      // 1. `specovo-bot stage apply --note "Implementing API routes"` updates state & Workflow Card
      const applyRes = await botControl.executeArgs(claims, [
        'stage',
        'apply',
        '--note',
        'Implementing API routes',
      ]);
      expect(applyRes.ok).toBe(true);
      const applyState = sb.store.readWorkflowState('stage-poll-proj', 'poll-tasks-wf');
      expect(applyState.stage).toBe('coding');

      const cardAfterApply = JSON.stringify(sb.feishu.cards.get(applyState.progressCardId!));
      expect(cardAfterApply).toContain('Apply (0/4 tasks)');
      expect(cardAfterApply).toContain('Tasks (0 / 4)');
      expect(cardAfterApply).toContain('Implementing API routes');

      // 2. Coder ticks 2 checkboxes on disk in `tasks.md` with ZERO `report_progress` calls!
      await fs.writeFile(
        tasksPath,
        [
          '- [x] 1.1 Create schema',
          '- [x] 1.2 Implement API',
          '- [ ] 1.3 Wire UI',
          '- [ ] 1.4 Add tests',
          '',
        ].join('\n'),
        'utf8',
      );

      // Wait briefly for the automatic disk poller (40ms interval) to refresh the Workflow Card in-place!
      await new Promise((resolve) => setTimeout(resolve, 140));

      const cardAfterPoll = JSON.stringify(sb.feishu.cards.get(applyState.progressCardId!));
      expect(cardAfterPoll).toContain('Apply (2/4 tasks)');
      expect(cardAfterPoll).toContain('Tasks (2 / 4)');

      // 3. `specovo-bot stage verify --note "Running fresh reviewer verification"` transitions to verifying
      await fs.writeFile(
        tasksPath,
        [
          '- [x] 1.1 Create schema',
          '- [x] 1.2 Implement API',
          '- [x] 1.3 Wire UI',
          '- [x] 1.4 Add tests',
          '',
        ].join('\n'),
        'utf8',
      );
      const verifyRes = await botControl.executeArgs(claims, [
        'stage',
        'verify',
        '--note',
        'Running fresh reviewer verification',
      ]);
      expect(verifyRes.ok).toBe(true);
      expect(sb.store.readWorkflowState('stage-poll-proj', 'poll-tasks-wf').stage).toBe('verifying');

      const cardAfterVerify = JSON.stringify(sb.feishu.cards.get(applyState.progressCardId!));
      expect(cardAfterVerify).toContain('Apply (4/4 tasks)');
      expect(cardAfterVerify).toContain('Tasks (4 / 4)');
      expect(cardAfterVerify).toContain('Running fresh reviewer verification');
      expect(cardAfterVerify).toContain("<text_tag color='indigo'>Verify</text_tag>");
    } finally {
      await runtime.dispose();
      await botControl.close();
    }
  }, 20_000);

  it('attaches a live TaskHerdrSessionController on fast-track `specovo-bot stage apply` (without Plan Approve) and lazily re-ensures it on post-restart user turns and mailbox wakeups', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'fast-herdr-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });
    await dashboard.ensureProjectDashboard('fast-herdr-proj');

    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
    });
    await botControl.start();

    const testSession = `specovo-test-gw-fast-${crypto.randomBytes(4).toString('hex')}`;
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      useHerdrSupervisor: true,
      herdrSessionName: testSession,
    });

    let restartedUserRuntime: ReturnType<typeof createSpecovoWorkflowRuntime> | undefined;
    let restartedMailboxRuntime: ReturnType<typeof createSpecovoWorkflowRuntime> | undefined;

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'fast-herdr-proj',
        slug: 'fast-apply-herdr',
        threadId: 'omt_fast_herdr_1',
        rootMessageId: 'om_fast_herdr_root',
        requesterId: 'ou_maint_a',
        title: 'Fast-Track Apply Herdr Bridge',
      });

      // Before stage transition, no Herdr controller is attached yet.
      expect(
        runtime.orchestrator.getTaskHerdrController('fast-herdr-proj', 'omt_fast_herdr_1'),
      ).toBeUndefined();

      const claims = {
        scope: 'bound_group' as const,
        projectId: 'fast-herdr-proj',
        senderId: 'ou_maint_a',
        chatId: 'oc_export_group',
        threadId: 'omt_fast_herdr_1',
        rootMessageId: 'om_fast_herdr_root',
        messageId: 'om_fast_herdr_root',
        exp: Date.now() + 60_000,
      };

      // Maintainer fast-tracks directly via `specovo-bot stage apply` WITHOUT clicking Plan [ Approve ]!
      const applyRes = await botControl.executeArgs(claims, [
        'stage',
        'apply',
        '--note',
        'Fast-track implementation',
      ]);
      expect(applyRes.ok).toBe(true);
      expect(sb.store.readWorkflowState('fast-herdr-proj', 'fast-apply-herdr').stage).toBe(
        'coding',
      );

      const ctrl = runtime.orchestrator.getTaskHerdrController(
        'fast-herdr-proj',
        'omt_fast_herdr_1',
      );
      expect(ctrl).toBeDefined();
      expect(ctrl!.isDaemonRunning()).toBe(true);
      const clientEnv = ctrl!.getClientEnv();
      expect(clientEnv.HERDR_ENV).toBe('1');
      expect(clientEnv.SPECOVO_SKILLS_DIR).toBe(sb.store.paths.developmentSkillsDir);
      expect(clientEnv.SPECOVO_ARTIFACTS_DIR).toBe(
        sb.store.paths.artifactsRootDir('fast-herdr-proj'),
      );
      expect(clientEnv.SPECOVO_PROOF_ARTIFACTS_DIR).toBeUndefined();
      expect(clientEnv.SPECOVO_SCRATCH_DIR).toBeUndefined();

      // Simulate daemon restart: a fresh runtime over the same store has no in-memory Herdr controller
      // until a mid-run user turn (`handleRoutedTurn`) arrives while stage === 'coding'.
      restartedUserRuntime = createSpecovoWorkflowRuntime({
        store: sb.store,
        getClient: () => sb.feishu.client,
        models: sb.models,
        bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
        useHerdrSupervisor: true,
        herdrSessionName: testSession,
      });
      expect(
        restartedUserRuntime.orchestrator.getTaskHerdrController(
          'fast-herdr-proj',
          'omt_fast_herdr_1',
        ),
      ).toBeUndefined();

      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Continuing mid-run coding after daemon restart.'),
      ]);
      await restartedUserRuntime.handleRoutedTurn({
        projectId: 'fast-herdr-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_fast_herdr_1',
        rootMessageId: 'om_fast_herdr_root',
        messageId: 'om_fast_herdr_msg_2',
        senderId: 'ou_maint_a',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: 'Please also cover edge case X.',
        rawText: 'Please also cover edge case X.',
        timestamp: new Date().toISOString(),
      });
      const restartedUserCtrl = restartedUserRuntime.orchestrator.getTaskHerdrController(
        'fast-herdr-proj',
        'omt_fast_herdr_1',
      );
      expect(restartedUserCtrl).toBeDefined();
      expect(restartedUserCtrl!.isDaemonRunning()).toBe(true);

      // Simulate daemon restart before a Mailbox completion wakeup while stage === 'verifying'.
      sb.store.updateWorkflowState('fast-herdr-proj', 'fast-apply-herdr', (cur) => ({
        ...cur,
        stage: 'verifying',
      }));
      restartedMailboxRuntime = createSpecovoWorkflowRuntime({
        store: sb.store,
        getClient: () => sb.feishu.client,
        models: sb.models,
        bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
        useHerdrSupervisor: true,
        herdrSessionName: testSession,
      });
      expect(
        restartedMailboxRuntime.orchestrator.getTaskHerdrController(
          'fast-herdr-proj',
          'omt_fast_herdr_1',
        ),
      ).toBeUndefined();

      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Processed subagent verification update after restart.'),
      ]);
      await restartedMailboxRuntime.gate.handleMailboxDelivery({
        projectId: 'fast-herdr-proj',
        threadId: 'omt_fast_herdr_1',
        rootId: 'root00',
        changeSlug: 'fast-apply-herdr',
        delivery: {
          id: 'mbx-post-restart-1',
          from: 'sub123',
          to: 'root00',
          kind: 'completion',
          description: 'Verification subagent',
          content: 'Verification completed cleanly.',
          createdAt: Date.now(),
          changeSlug: 'fast-apply-herdr',
        },
        subagentStatus: 'idle',
        elapsedMs: 100,
      });
      await restartedMailboxRuntime.gate.whenIdle();

      const restartedMailboxCtrl = restartedMailboxRuntime.orchestrator.getTaskHerdrController(
        'fast-herdr-proj',
        'omt_fast_herdr_1',
      );
      expect(restartedMailboxCtrl).toBeDefined();
      expect(restartedMailboxCtrl!.isDaemonRunning()).toBe(true);
    } finally {
      await restartedMailboxRuntime?.dispose();
      await restartedUserRuntime?.dispose();
      await runtime.dispose();
      await botControl.close();
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        deleteSession: true,
      });
    }
  }, 25_000);

  it('wakes Herdr on outcome_review user turns (never intake/plan_review) and re-populates live Herdr workspace IDs before post-idle subagent_spawn & send_message', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'outcome-herdr-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    sb.store.writeProjectOverrideConfig('outcome-herdr-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    const testSession = `specovo-test-gw-outcome-${crypto.randomBytes(4).toString('hex')}`;
    const observedSubagentBashEnvs: Array<Readonly<Record<string, string>> | undefined> = [];

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async (req: SandboxedBashRequest) => {
        if (req.callerRole === 'subagent_internal') {
          observedSubagentBashEnvs.push(req.env);
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
      useHerdrSupervisor: true,
      herdrSessionName: testSession,
    });

    let restartedOutcomeRuntime: ReturnType<typeof createSpecovoWorkflowRuntime> | undefined;

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'outcome-herdr-proj',
        slug: 'outcome-tweak',
        threadId: 'omt_outcome_1',
        rootMessageId: 'om_outcome_root',
        requesterId: 'ou_maint_a',
        title: 'Outcome Review Herdr Wake',
      });

      // 1. Pre-Apply turns (`intake` & `plan_review`) MUST NOT eagerly attach a Herdr controller.
      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Answering intake question without Herdr.'),
        fauxAssistantMessage('Answering plan review question without Herdr.'),
      ]);

      await runtime.handleRoutedTurn({
        projectId: 'outcome-herdr-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_outcome_1',
        rootMessageId: 'om_outcome_root',
        messageId: 'om_outcome_intake_1',
        senderId: 'ou_maint_a',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: 'Clarifying scope during intake.',
        rawText: 'Clarifying scope during intake.',
        timestamp: new Date().toISOString(),
      });
      expect(
        runtime.orchestrator.getTaskHerdrController('outcome-herdr-proj', 'omt_outcome_1'),
      ).toBeUndefined();

      sb.store.updateWorkflowState('outcome-herdr-proj', 'outcome-tweak', (cur) => ({
        ...cur,
        stage: 'plan_review',
      }));
      await runtime.handleRoutedTurn({
        projectId: 'outcome-herdr-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_outcome_1',
        rootMessageId: 'om_outcome_root',
        messageId: 'om_outcome_plan_1',
        senderId: 'ou_maint_a',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: 'Tweaking plan wording.',
        rawText: 'Tweaking plan wording.',
        timestamp: new Date().toISOString(),
      });
      expect(
        runtime.orchestrator.getTaskHerdrController('outcome-herdr-proj', 'omt_outcome_1'),
      ).toBeUndefined();

      // 2. Move workflow to `outcome_review` on disk and simulate a fresh post-restart runtime:
      //    user turn MUST lazily attach & start Herdr with populated workspace IDs!
      sb.store.updateWorkflowState('outcome-herdr-proj', 'outcome-tweak', (cur) => ({
        ...cur,
        stage: 'outcome_review',
      }));

      restartedOutcomeRuntime = createSpecovoWorkflowRuntime({
        store: sb.store,
        getClient: () => sb.feishu.client,
        models: sb.models,
        bashExecutor: async (req: SandboxedBashRequest) => {
          if (req.callerRole === 'subagent_internal') {
            observedSubagentBashEnvs.push(req.env);
          }
          return { exitCode: 0, stdout: 'ok\n', stderr: '' };
        },
        useHerdrSupervisor: true,
        herdrSessionName: testSession,
      });

      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Ready to inspect outcome review feedback.'),
      ]);
      await restartedOutcomeRuntime.handleRoutedTurn({
        projectId: 'outcome-herdr-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_outcome_1',
        rootMessageId: 'om_outcome_root',
        messageId: 'om_outcome_rev_1',
        senderId: 'ou_maint_a',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: 'Can you tweak one edge case before I click Approve?',
        rawText: 'Can you tweak one edge case before I click Approve?',
        timestamp: new Date().toISOString(),
      });

      const outcomeCtrl = restartedOutcomeRuntime.orchestrator.getTaskHerdrController(
        'outcome-herdr-proj',
        'omt_outcome_1',
      );
      expect(outcomeCtrl).toBeDefined();
      expect(outcomeCtrl!.isDaemonRunning()).toBe(true);
      const initialBinding = outcomeCtrl!.getWorkspaceBinding();
      expect(initialBinding.workspaceId).toBeTruthy();
      expect(initialBinding.coderTabId).toBeTruthy();
      expect(initialBinding.coderPaneId).toBeTruthy();

      // 3. Simulate idle reclamation / external stop of the shared Herdr session, then run an
      //    Orchestrator turn that calls `subagent_spawn`: `subagent_spawn` MUST call
      //    `activeHerdr.ensureStarted()` BEFORE launching Subagent so Subagent gets live IDs!
      await TaskHerdrSessionController.stopGlobalSession(testSession);
      expect(outcomeCtrl!.isDaemonRunning()).toBe(false);

      let spawnedSubagentId = '';
      let subagentSystemPrompt1 = '';
      let subagentSystemPrompt2 = '';

      sb.fauxOrch.setResponses([
        // Orchestrator turn 1: spawns Subagent after Herdr was stopped
        fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Post-idle Coder tweak',
              task: 'Apply quick edge-case tweak inside Herdr.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          const toolMsg = JSON.stringify(ctx.messages.slice(-2));
          const match = /\\"id\\":\\"([a-z0-9]{6})\\"/.exec(toolMsg);
          if (match?.[1]) {
            spawnedSubagentId = match[1];
          }
          return fauxAssistantMessage('Spawned subagent for tweak.');
        },
        // Mailbox completion wakeup for Subagent run 1
        fauxAssistantMessage('Subagent finished first tweak.'),
      ]);
      sb.fauxAuditor.setResponses([
        // Subagent run 1: captures prompt and executes bash
        (ctx) => {
          subagentSystemPrompt1 = JSON.stringify(ctx.messages.filter((m) => m.role === 'system'));
          return fauxAssistantMessage([fauxToolCall('bash', { command: 'echo run1' })], {
            stopReason: 'toolUse',
          });
        },
        fauxAssistantMessage('Run 1 completed with live Herdr env.'),
      ]);

      await restartedOutcomeRuntime.orchestrator.handleThreadMessage({
        projectConfig: sb.store.readProjectConfig('outcome-herdr-proj'),
        threadId: 'omt_outcome_1',
        senderId: 'ou_maint_a',
        messageText: 'Spawn a subagent to apply the tweak.',
        changeSlug: 'outcome-tweak',
        worktreePath: restartedOutcomeRuntime.worktreeManager.getWorktreePath(
          'outcome-herdr-proj',
          'outcome-tweak',
        ),
      });
      await restartedOutcomeRuntime.gate.whenIdle();

      expect(spawnedSubagentId).toMatch(/^[a-z0-9]{6}$/);
      expect(outcomeCtrl!.isDaemonRunning()).toBe(true);
      const bindingAfterSpawn = outcomeCtrl!.getWorkspaceBinding();
      expect(bindingAfterSpawn.workspaceId).toBeTruthy();
      expect(bindingAfterSpawn.coderTabId).toBeTruthy();
      expect(bindingAfterSpawn.coderPaneId).toBeTruthy();
      expect(subagentSystemPrompt1).toContain(bindingAfterSpawn.workspaceId!);
      expect(subagentSystemPrompt1).toContain(bindingAfterSpawn.coderPaneId!);
      expect(observedSubagentBashEnvs).toHaveLength(1);
      expect(observedSubagentBashEnvs[0]).toMatchObject({
        HERDR_SESSION: testSession,
        SPECOVO_HERDR_WORKSPACE_ID: bindingAfterSpawn.workspaceId,
        SPECOVO_HERDR_CODER_TAB_ID: bindingAfterSpawn.coderTabId,
        SPECOVO_HERDR_CODER_PANE_ID: bindingAfterSpawn.coderPaneId,
        SPECOVO_HERDR_CODER_AGENT: bindingAfterSpawn.coderAgentName,
        SPECOVO_HERDR_REVIEWER_PREFIX: bindingAfterSpawn.reviewerAgentPrefix,
      });

      // 4. Stop Herdr again, then have Orchestrator call `send_message` to resume the idle Subagent:
      //    `send_message` MUST ALSO wake `activeHerdr.ensureStarted()` BEFORE resuming Subagent!
      await TaskHerdrSessionController.stopGlobalSession(testSession);
      expect(outcomeCtrl!.isDaemonRunning()).toBe(false);

      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: spawnedSubagentId,
              message: 'Please run one more verification check in Herdr.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Sent follow-up message to subagent.'),
        fauxAssistantMessage('Subagent finished resumed verification.'),
      ]);
      sb.fauxAuditor.setResponses([
        (ctx) => {
          subagentSystemPrompt2 = JSON.stringify(ctx.messages.filter((m) => m.role === 'system'));
          return fauxAssistantMessage([fauxToolCall('bash', { command: 'echo run2' })], {
            stopReason: 'toolUse',
          });
        },
        fauxAssistantMessage('Run 2 completed after send_message Herdr wake.'),
      ]);

      await restartedOutcomeRuntime.orchestrator.handleThreadMessage({
        projectConfig: sb.store.readProjectConfig('outcome-herdr-proj'),
        threadId: 'omt_outcome_1',
        senderId: 'ou_maint_a',
        messageText: 'Ask the subagent to do one more check.',
        changeSlug: 'outcome-tweak',
        worktreePath: restartedOutcomeRuntime.worktreeManager.getWorktreePath(
          'outcome-herdr-proj',
          'outcome-tweak',
        ),
      });
      await restartedOutcomeRuntime.gate.whenIdle();

      expect(outcomeCtrl!.isDaemonRunning()).toBe(true);
      const bindingAfterSend = outcomeCtrl!.getWorkspaceBinding();
      expect(bindingAfterSend.workspaceId).toBeTruthy();
      expect(bindingAfterSend.coderTabId).toBeTruthy();
      expect(bindingAfterSend.coderPaneId).toBeTruthy();
      expect(subagentSystemPrompt2).toContain(bindingAfterSend.workspaceId!);
      expect(subagentSystemPrompt2).toContain(bindingAfterSend.coderPaneId!);
      expect(observedSubagentBashEnvs).toHaveLength(2);
      expect(observedSubagentBashEnvs[1]).toMatchObject({
        HERDR_SESSION: testSession,
        SPECOVO_HERDR_WORKSPACE_ID: bindingAfterSend.workspaceId,
        SPECOVO_HERDR_CODER_TAB_ID: bindingAfterSend.coderTabId,
        SPECOVO_HERDR_CODER_PANE_ID: bindingAfterSend.coderPaneId,
        SPECOVO_HERDR_CODER_AGENT: bindingAfterSend.coderAgentName,
        SPECOVO_HERDR_REVIEWER_PREFIX: bindingAfterSend.reviewerAgentPrefix,
      });
    } finally {
      await restartedOutcomeRuntime?.dispose();
      await runtime.dispose();
      await TaskHerdrSessionController.stopGlobalSession(testSession, {
        deleteSession: true,
      });
    }
  }, 35_000);

  it('decouples finishWorkflow from approvalState and auto-locks dangling unclicked Approval Cards on stage advance, merge, and abandon', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'decoupled-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Start workflow and publish a Plan Approval Card (never click its buttons!)
      await runtime.gate.startWorkflowIntake({
        projectId: 'decoupled-proj',
        slug: 'chat-approved-feature',
        threadId: 'omt_decoupled_1',
        rootMessageId: 'om_decoupled_1',
        requesterId: 'ou_member_1',
      });
      const planCard = await runtime.gate.submitApprovalCard({
        projectId: 'decoupled-proj',
        slug: 'chat-approved-feature',
        phase: 'plan',
        replyToMessageId: 'om_decoupled_1',
        submission: parseReviewMarkdown(
          '# Chat Approved Feature\n\nVerify conversational stage advance locks dangling Plan card.\n\n1. Add helper module. Simple utility. Adds helper.ts.',
        ),
      });
      expect(
        runtime.gate.getActiveApprovalSession('decoupled-proj', 'chat-approved-feature', 'plan'),
      ).toBeDefined();

      // Advance conversationally via `setWorkflowStage('apply')` -> Plan card auto-locks in-place!
      await runtime.gate.setWorkflowStage({
        projectId: 'decoupled-proj',
        slug: 'chat-approved-feature',
        senderId: 'ou_member_2',
        threadId: 'omt_decoupled_1',
        stageVerb: 'apply',
      });
      expect(
        runtime.gate.getActiveApprovalSession('decoupled-proj', 'chat-approved-feature', 'plan'),
      ).toBeUndefined();
      const lockedPlanJson = JSON.stringify(sb.feishu.cards.get(planCard.approvalCardId));
      expect(lockedPlanJson).toContain("<text_tag color='neutral'>Closed</text_tag>");
      expect(lockedPlanJson).not.toContain('btn_approve');
      expect(lockedPlanJson).not.toContain('appr_rev_form');

      // 2. Publish Acceptance Approval Card (never click its buttons!), merge on Git, and call `finishWorkflow` directly!
      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'decoupled-proj',
        'chat-approved-feature',
      );
      await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'chat-approved-feature'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(worktreePath, 'spec', 'changes', 'chat-approved-feature', 'tasks.md'),
        '- [x] 1.1 Implement feature\n',
        'utf8',
      );
      await fs.mkdir(path.join(worktreePath, 'src'), { recursive: true });
      await fs.writeFile(path.join(worktreePath, 'src', 'helper.ts'), 'export const h = 1;\n', 'utf8');
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', 'Implement chat-approved feature']);

      const acceptCard = await runtime.gate.submitApprovalCard({
        projectId: 'decoupled-proj',
        slug: 'chat-approved-feature',
        phase: 'acceptance',
        replyToMessageId: 'om_decoupled_1',
        submission: parseReviewMarkdown(
          '# Chat Approved Feature\n\nVerify finishWorkflow succeeds with zero card approvalState and locks Acceptance card.\n\n1. Helper tests green. All assertions pass. Unit tests passed.',
        ),
      });
      expect(
        sb.store.readWorkflowState('decoupled-proj', 'chat-approved-feature').approvalState.gate2
          ?.status,
      ).toBe('pending');

      await runGit(sb.targetRepoPath, ['checkout', 'develop']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        'specovo/chat-approved-feature',
        '-m',
        'merge(chat-approved-feature)',
      ]);

      // Decoupled `finishWorkflow` MUST succeed with zero prior `[ Approve ]` click!
      const finished = await runtime.gate.finishWorkflow({
        projectId: 'decoupled-proj',
        slug: 'chat-approved-feature',
        operatorId: 'ou_member_2',
      });
      expect(finished.stage).toBe('merged');
      expect(finished.codeCommitSha).toBeTruthy();
      expect(
        runtime.gate.getActiveApprovalSession(
          'decoupled-proj',
          'chat-approved-feature',
          'acceptance',
        ),
      ).toBeUndefined();
      const lockedAcceptJson = JSON.stringify(sb.feishu.cards.get(acceptCard.approvalCardId));
      expect(lockedAcceptJson).toContain("<text_tag color='neutral'>Closed</text_tag>");
      expect(lockedAcceptJson).not.toContain('btn_approve');
      expect(lockedAcceptJson).not.toContain('appr_rev_form');

      // 3. Start a second workflow with a dangling Plan card and abandon it via a non-requester Member -> auto-locks card!
      await runtime.gate.startWorkflowIntake({
        projectId: 'decoupled-proj',
        slug: 'abandon-dangling',
        threadId: 'omt_decoupled_2',
        rootMessageId: 'om_decoupled_2',
        requesterId: 'ou_member_1',
      });
      const abandonPlanCard = await runtime.gate.submitApprovalCard({
        projectId: 'decoupled-proj',
        slug: 'abandon-dangling',
        phase: 'plan',
        replyToMessageId: 'om_decoupled_2',
        submission: parseReviewMarkdown(
          '# Abandon Dangling\n\nVerify abandon auto-locks dangling Approval Card.\n\n1. Draft item. Draft. Draft detail.',
        ),
      });
      await runtime.gate.abandonTask('decoupled-proj', 'abandon-dangling', 'ou_member_2');
      expect(sb.store.readWorkflowState('decoupled-proj', 'abandon-dangling').stage).toBe(
        'abandoned',
      );
      expect(
        runtime.gate.getActiveApprovalSession('decoupled-proj', 'abandon-dangling', 'plan'),
      ).toBeUndefined();
      const lockedAbandonJson = JSON.stringify(sb.feishu.cards.get(abandonPlanCard.approvalCardId));
      expect(lockedAbandonJson).toContain("<text_tag color='neutral'>Closed</text_tag>");
      expect(lockedAbandonJson).not.toContain('btn_approve');
      expect(lockedAbandonJson).not.toContain('appr_rev_form');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('queues [ Approve ] behind an active busy-thread run without interrupting Card 1, posts zero plain-text system bubbles, opens Card 2 upon quiescence, and drops stale queued wakes', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'queue-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'queue-proj',
        slug: 'busy-approve-queue',
        threadId: 'omt_queue_1',
        rootMessageId: 'om_queue_root_1',
        requesterId: 'ou_member_1',
      });
      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'queue-proj',
        'busy-approve-queue',
      );
      await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'busy-approve-queue'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(worktreePath, 'spec', 'changes', 'busy-approve-queue', 'tasks.md'),
        '- [ ] 1.1 Implement queued feature\n',
        'utf8',
      );

      const planCard = await runtime.gate.submitApprovalCard({
        projectId: 'queue-proj',
        slug: 'busy-approve-queue',
        phase: 'plan',
        replyToMessageId: 'om_queue_root_1',
        submission: parseReviewMarkdown(
          '# Busy Queue Feature\n\nVerify busy-thread queue mode on [ Approve ].\n\n1. Queue approval wakes cleanly after busy runs. No mid-run card interruption. Wait for quiescence before opening Card 2.',
        ),
      });

      // Controlled gate to hold Turn 1 (Card 1) open in flight while user clicks `[ Approve ]`!
      let markTurn1Entered!: () => void;
      const turn1Entered = new Promise<void>((resolve) => {
        markTurn1Entered = resolve;
      });
      let releaseTurn1!: () => void;
      const turn1Gate = new Promise<void>((resolve) => {
        releaseTurn1 = resolve;
      });
      const turnPrompts: string[] = [];

      sb.fauxOrch.setResponses([
        async (ctx) => {
          turnPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          markTurn1Entered();
          await turn1Gate;
          return fauxAssistantMessage('Turn 1 finished answering your question.');
        },
        (ctx) => {
          turnPrompts.push(JSON.stringify(ctx.messages.at(-1)));
          return fauxAssistantMessage('Turn 2 received queued approval and started apply.');
        },
      ]);

      // Start Turn 1 (a user chat turn opening Streaming Reply Card 1)
      const turn1Promise = runtime.handleRoutedTurn({
        projectId: 'queue-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_queue_1',
        rootMessageId: 'om_queue_root_1',
        messageId: 'om_user_q1',
        senderId: 'ou_member_1',
        senderName: 'Member One',
        senderRole: 'Member',
        text: 'Quick question while I review the plan card',
        rawText: 'Quick question while I review the plan card',
        isBotMention: true,
        timestamp: new Date().toISOString(),
        isInitialization: false,
      });

      await turn1Entered;

      // Capture active Card 1 ID while Turn 1 is actively running!
      const activeCard1Session = runtime.gate
        .getStreamingCardRegistry()
        .get('queue-proj', 'omt_queue_1');
      expect(activeCard1Session).toBeDefined();
      const card1Id = activeCard1Session!.getCardId()!;
      expect(card1Id).toBeTruthy();
      expect(activeCard1Session!.isClosed()).toBe(false);

      const repliesCountBeforeApprove = sb.feishu.threadReplies.length;

      // Bound-group Member (`ou_member_2`) clicks `[ Approve ]` WHILE Turn 1 is actively running!
      const approveRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_2', name: 'Member Two' },
        action: {
          value: {
            approvalSessionId: planCard.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });

      // (1) Synchronously returns locked `Approved` Approval Card UI + `"queued"` toast!
      expect(approveRes.toast?.type).toBe('success');
      expect(approveRes.toast?.content).toContain('queued');
      expect(JSON.stringify(approveRes.card?.data)).toContain('Approved by Member Two');

      // Card 1 MUST remain open and un-interrupted while Turn 1 is still running!
      expect(activeCard1Session!.isClosed()).toBe(false);
      expect(
        runtime.gate.getStreamingCardRegistry().get('queue-proj', 'omt_queue_1')?.getCardId(),
      ).toBe(card1Id);
      // Workflow stage has NOT prematurely transitioned & Card 2 has NOT opened yet while Turn 1 is busy!
      expect(sb.store.readWorkflowState('queue-proj', 'busy-approve-queue').stage).toBe(
        'plan_review',
      );
      expect(sb.feishu.threadReplies.length).toBe(repliesCountBeforeApprove);

      // (2) Release Turn 1 -> Card 1 seals cleanly at `idle`, then queued approval wake dequeues and opens Card 2!
      releaseTurn1();
      await turn1Promise;
      await runtime.gate.whenIdle();

      expect(activeCard1Session!.isClosed()).toBe(true);
      expect(sb.feishu.cards.get(card1Id)?.config?.streaming_mode).toBe(false);
      expect(sb.store.readWorkflowState('queue-proj', 'busy-approve-queue').stage).toBe('coding');
      expect(sb.store.readWorkflowState('queue-proj', 'busy-approve-queue').approvalState.gate1?.approvedBy).toBe(
        'ou_member_2',
      );

      // Card 2 was opened as a brand-new streaming card distinct from Card 1!
      const newRepliesAfterApprove = sb.feishu.threadReplies.slice(repliesCountBeforeApprove);
      const card2Reply = newRepliesAfterApprove.find(
        (r) => r.msgType === 'interactive' && r.cardId && r.cardId !== card1Id,
      );
      expect(card2Reply).toBeDefined();
      expect(sb.feishu.cards.get(card2Reply!.cardId!)?.config?.streaming_mode).toBe(false);

      // (3) Zero visible `[System Approval Verified]` plain-text chat messages were posted to Feishu!
      const textReplies = sb.feishu.threadReplies.filter((r) => r.msgType === 'text');
      expect(textReplies.some((r) => (r.text ?? '').includes('[System Approval Verified]'))).toBe(
        false,
      );
      expect(turnPrompts).toHaveLength(2);
      expect(turnPrompts[1]).toContain('[System Approval Verified]');
      expect(turnPrompts[1]).toContain('Member Two');

      // (4) Stale queued wake drop: if Turn 3 supersedes the Approval Card (Round 2) while Round 1's
      //     `[ Approve ]` wake is queued, Round 1's stale wake is dropped cleanly without opening a spurious card!
      const accR1 = await runtime.gate.submitApprovalCard({
        projectId: 'queue-proj',
        slug: 'busy-approve-queue',
        phase: 'acceptance',
        replyToMessageId: 'om_queue_root_1',
        submission: parseReviewMarkdown(
          '# Busy Queue Feature R1\n\nAcceptance Round 1.\n\n1. Round 1 check. R1. R1 details.',
        ),
      });

      let markTurn3Entered!: () => void;
      const turn3Entered = new Promise<void>((resolve) => {
        markTurn3Entered = resolve;
      });
      let releaseTurn3!: () => void;
      const turn3Gate = new Promise<void>((resolve) => {
        releaseTurn3 = resolve;
      });

      sb.fauxOrch.setResponses([
        async () => {
          markTurn3Entered();
          await turn3Gate;
          // During busy Turn 3, publish Round 2 Approval Card superseding Round 1!
          await runtime.gate.submitApprovalCard({
            projectId: 'queue-proj',
            slug: 'busy-approve-queue',
            phase: 'acceptance',
            replyToMessageId: 'om_queue_root_1',
            submission: parseReviewMarkdown(
              '# Busy Queue Feature R2\n\nAcceptance Round 2.\n\n1. Round 2 check. R2. R2 details.',
            ),
          });
          return fauxAssistantMessage('Published Round 2 acceptance card during Turn 3.');
        },
        // If stale wake erroneously fired, this extra response would be consumed — assert it is NOT!
        fauxAssistantMessage('SHOULD_NOT_RUN_STALE_WAKE'),
      ]);

      const turn3Promise = runtime.handleRoutedTurn({
        projectId: 'queue-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_queue_1',
        rootMessageId: 'om_queue_root_1',
        messageId: 'om_user_q3',
        senderId: 'ou_member_1',
        senderName: 'Member One',
        senderRole: 'Member',
        text: 'Publish round 2 acceptance card',
        rawText: 'Publish round 2 acceptance card',
        isBotMention: true,
        timestamp: new Date().toISOString(),
        isInitialization: false,
      });

      await turn3Entered;

      // Click `[ Approve ]` on Round 1 while Turn 3 is running (and about to publish Round 2) -> queued toast immediately!
      const staleApproveRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Member One' },
        action: {
          value: {
            approvalSessionId: accR1.approvalSessionId,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(staleApproveRes.toast?.type).toBe('success');
      expect(staleApproveRes.toast?.content).toBe('Approved — queued after current run');

      const repliesBeforeTurn3Done = sb.feishu.threadReplies.length;
      releaseTurn3();
      await turn3Promise;
      await runtime.gate.whenIdle();

      // Only Round 2's Approval Card was posted during Turn 3 — zero spurious streaming reply card from stale Round 1 wake!
      const repliesAfterTurn3 = sb.feishu.threadReplies.slice(repliesBeforeTurn3Done);
      expect(repliesAfterTurn3).toHaveLength(1);
      expect(sb.store.readWorkflowState('queue-proj', 'busy-approve-queue').stage).toBe(
        'outcome_review',
      );
      expect(sb.store.readWorkflowState('queue-proj', 'busy-approve-queue').revisionRound).toBe(2);
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('handles blocked workflows in a single turn without duplicate plain-text alerts or automatic post-turn retry, while preserving explicit [ Retry ] button recovery and stage-transition error clearing', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'blocked-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const seenPrompts: string[] = [];
    sb.fauxOrch.setResponses([
      (ctx) => {
        seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('这是因为上游 staging 数据库连接超时，你希望重试还是先跳过该检查？');
      },
      async (ctx) => {
        seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        await runtime.gate.setWorkflowStage({
          projectId: 'blocked-proj',
          slug: 'blocked-flow',
          senderId: 'ou_member_1',
          threadId: 'omt_blocked_1',
          rootMessageId: 'om_blocked_root_1',
          stageVerb: 'apply',
          note: '按本地 mock 方案继续实现',
        });
        return fauxAssistantMessage('已切回 Apply 阶段并按本地 mock 方案继续。');
      },
      (ctx) => {
        seenPrompts.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('收到按钮重试指令，继续执行。');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'blocked-proj',
        slug: 'blocked-flow',
        threadId: 'omt_blocked_1',
        rootMessageId: 'om_blocked_root_1',
        requesterId: 'ou_member_1',
      });

      // Transition workflow to `blocked` with an errorSummary on the pinned Workflow Card
      sb.store.updateWorkflowState('blocked-proj', 'blocked-flow', (cur) => ({
        ...cur,
        stage: 'blocked',
      }));
      const progressCard = runtime.gate.getProgressCard('blocked-proj', 'blocked-flow')!;
      await progressCard.updateProgress({
        stage: 'blocked',
        errorSummary:
          "Staging DB connection timed out after 30s reading '/home/zaber/.specovo/projects/blocked-proj/config.jsonc' (cursor.json) for https://github.com/acme/repo.git",
      });

      // Verify sanitized errorSummary on both the rendered Workflow Card and in-memory state!
      const blockedWfCardJson = JSON.stringify(
        sb.feishu.cards.get(progressCard.getCardId()!),
      );
      expect(blockedWfCardJson).not.toContain('/home/zaber');
      expect(blockedWfCardJson).not.toContain('.specovo');
      expect(blockedWfCardJson).not.toContain('config.jsonc');
      expect(blockedWfCardJson).not.toContain('cursor.json');
      expect(blockedWfCardJson).toContain('https://github.com/acme/repo.git');
      expect(progressCard.getState().errorSummary).not.toContain('/home/zaber');
      expect(progressCard.getState().errorSummary).not.toContain('config.jsonc');
      expect(progressCard.getState().errorSummary).toContain('https://github.com/acme/repo.git');

      // Zero hardcoded English plain-text `Blocked on ...` chat bubbles!
      const plainTextAlerts = sb.feishu.threadReplies.filter((r) => r.msgType === 'text');
      expect(plainTextAlerts).toHaveLength(0);

      // 1. User asks `"为什么报错了？"` in-thread -> strictly ONE turn / ONE streaming card, stage remains `blocked`!
      const repliesBeforeQuestion = sb.feishu.threadReplies.length;
      await runtime.handleRoutedTurn({
        projectId: 'blocked-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_blocked_1',
        rootMessageId: 'om_blocked_root_1',
        messageId: 'om_blocked_q1',
        senderId: 'ou_member_1',
        senderName: 'Member One',
        senderRole: 'Member',
        text: '为什么报错了？',
        rawText: '为什么报错了？',
        isBotMention: false,
        timestamp: new Date().toISOString(),
        isInitialization: false,
      });
      await runtime.gate.whenIdle();

      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain('[System Context — Workflow Blocked]');
      expect(seenPrompts[0]).toContain('Staging DB connection timed out after 30s');
      expect(seenPrompts[0]).toContain('https://github.com/acme/repo.git');
      expect(seenPrompts[0]).not.toContain('/home/zaber');
      expect(seenPrompts[0]).not.toContain('config.jsonc');
      expect(seenPrompts[0]).not.toContain('automatically retry execution');
      // Strictly 1 reply card opened (zero post-turn `tryContextualThreadRetry` second card!), and stage stays `blocked`!
      expect(sb.feishu.threadReplies.length - repliesBeforeQuestion).toBe(1);
      expect(sb.store.readWorkflowState('blocked-proj', 'blocked-flow').stage).toBe('blocked');

      // 2. User provides guidance -> Orchestrator transitions out of `blocked` via `setWorkflowStage` (`specovo-bot stage apply`), clearing `errorSummary` in 1 single turn!
      const repliesBeforeResume = sb.feishu.threadReplies.length;
      await runtime.handleRoutedTurn({
        projectId: 'blocked-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_blocked_1',
        rootMessageId: 'om_blocked_root_1',
        messageId: 'om_blocked_q2',
        senderId: 'ou_member_1',
        senderName: 'Member One',
        senderRole: 'Member',
        text: '先改成本地 mock 继续做',
        rawText: '先改成本地 mock 继续做',
        isBotMention: false,
        timestamp: new Date().toISOString(),
        isInitialization: false,
      });
      await runtime.gate.whenIdle();

      expect(seenPrompts).toHaveLength(2);
      expect(sb.feishu.threadReplies.length - repliesBeforeResume).toBe(1);
      expect(sb.store.readWorkflowState('blocked-proj', 'blocked-flow').stage).toBe('coding');
      expect(progressCard.getState().errorSummary).toBeUndefined();

      // 3. Explicit `[ Retry ]` button on a `blocked` Workflow Card still triggers `[System Retry Triggered]` cleanly!
      sb.store.updateWorkflowState('blocked-proj', 'blocked-flow', (cur) => ({
        ...cur,
        stage: 'blocked',
      }));
      await progressCard.updateProgress({
        stage: 'blocked',
        errorSummary: 'Transient git fetch error',
      });
      const retryBtnRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Member One' },
        action: {
          value: {
            projectId: 'blocked-proj',
            taskSlug: 'blocked-flow',
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      });
      expect(retryBtnRes.toast?.type).toBe('success');
      await runtime.gate.whenIdle();
      expect(seenPrompts).toHaveLength(3);
      expect(seenPrompts[2]).toContain('[System Retry Triggered');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('omits Review Doc Cloud Docs and links across Approval Card, Workflow Card, and post-restart stage transitions after plan <- acceptance rewind', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'doc-sync-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const runtime1 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    let progressCardId = '';
    try {
      await runtime1.gate.startWorkflowIntake({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        threadId: 'omt_rewind_1',
        rootMessageId: 'om_rewind_root_1',
        requesterId: 'ou_member_1',
      });
      progressCardId = sb.store.readWorkflowState('doc-sync-proj', 'rewind-doc-flow').progressCardId ?? '';

      const planR1 = await runtime1.gate.submitApprovalCard({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        phase: 'plan',
        replyToMessageId: 'om_rewind_root_1',
        submission: parseReviewMarkdown(
          '# Rewind Flow\n\nPlan Round 1.\n\n1. Plan R1. Rationale. Details.',
        ),
      });

      const acceptR1 = await runtime1.gate.submitApprovalCard({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        phase: 'acceptance',
        replyToMessageId: 'om_rewind_root_1',
        submission: parseReviewMarkdown(
          '# Rewind Flow\n\nAcceptance Round 1.\n\n1. Accept R1. Rationale. Details.',
        ),
      });
      expect(acceptR1.approvalCardId).not.toBe(planR1.approvalCardId);

      // Rewind back to `plan` and publish Plan Round 2
      await runtime1.gate.setWorkflowStage({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        senderId: 'ou_member_1',
        threadId: 'omt_rewind_1',
        rootMessageId: 'om_rewind_root_1',
        stageVerb: 'plan',
      });
      const planR2 = await runtime1.gate.submitApprovalCard({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        phase: 'plan',
        replyToMessageId: 'om_rewind_root_1',
        submission: parseReviewMarkdown(
          '# Rewind Flow\n\nPlan Round 2 after rewind.\n\n1. Plan R2. Rationale. Details.',
        ),
      });
      expect(planR2.round).toBe(2);

      const stateAfterRewind = sb.store.readWorkflowState('doc-sync-proj', 'rewind-doc-flow');
      expect(stateAfterRewind.planDocToken).toBeUndefined();
      expect(stateAfterRewind.acceptanceDocToken).toBeUndefined();
      expect(stateAfterRewind.reviewDocToken).toBeUndefined();
    } finally {
      await runtime1.dispose();
    }

    // Fresh post-restart runtime #2: callback re-hydration on Workflow Card emits zero Review Doc links!
    const runtime2 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Member One' },
        action: {
          value: {
            projectId: 'doc-sync-proj',
            taskSlug: 'rewind-doc-flow',
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      const wfCancelStep = await runtime2.handleCardAction({
        operator: { open_id: 'ou_member_1', name: 'Member One' },
        action: {
          value: {
            projectId: 'doc-sync-proj',
            taskSlug: 'rewind-doc-flow',
            action: PROGRESS_CARD_ACTIONS.CANCEL_ABANDON,
          },
        },
      });
      const rehydratedWfJson = JSON.stringify(wfCancelStep.card?.data);
      expect(rehydratedWfJson).not.toContain('Review Doc');
      expect(rehydratedWfJson).not.toContain('/docx/');
    } finally {
      await runtime2.dispose();
    }

    // Fresh post-restart runtime #3: advancing via `setWorkflowStage('apply')` updates Workflow Card cleanly with zero Review Doc links!
    const runtime3 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      await runtime3.gate.setWorkflowStage({
        projectId: 'doc-sync-proj',
        slug: 'rewind-doc-flow',
        senderId: 'ou_member_1',
        threadId: 'omt_rewind_1',
        rootMessageId: 'om_rewind_root_1',
        stageVerb: 'apply',
        note: 'Post-restart apply',
      });
      const latestProgressJson = JSON.stringify(sb.feishu.cards.get(progressCardId));
      expect(latestProgressJson).not.toContain('Review Doc');
      expect(latestProgressJson).toContain('Post-restart apply');
    } finally {
      await runtime3.dispose();
    }
  }, 25_000);

  it('rejects zero-commit merged finish, resolves exact landed merge commit SHA when target branch advances, preserves post-restart revisionRound, and round-trips ambiguous goal prefixes', async () => {
    // 1. Ambiguous goal prefix round-trip in serializeReviewMarkdown
    const { serializeReviewMarkdown } = await import('../../src/feishu/docs/review-schema.js');
    const serializedSpecialGoal = serializeReviewMarkdown({
      title: 'Special Goal Prefix',
      goal: '1. Keep 100% compatibility with existing REST payloads while removing dead shims.',
      items: [
        {
          index: 1,
          markdown: 'Validate payload schema. Reject unknown keys. Emit structured diagnostics.',
          point: 'Validate payload schema.',
          secondSentence: 'Reject unknown keys.',
          restAfterPoint: 'Reject unknown keys. Emit structured diagnostics.',
          hasMoreFromPoints: true,
          hasMoreFromBrief: true,
        },
      ],
    });
    const reparsedSpecialGoal = parseReviewMarkdown(serializedSpecialGoal, {
      allowResolvedImageKeys: true,
    });
    expect(reparsedSpecialGoal.goal).toBe(
      '1. Keep 100% compatibility with existing REST payloads while removing dead shims.',
    );
    expect(reparsedSpecialGoal.items).toHaveLength(1);

    // 2. Zero-commit merged finish rejection + exact landed merge commit SHA resolution + post-restart revisionRound
    const sb = await createWorkflowTestSandbox({
      projectId: 'closeout-proj',
      baseBranch: 'dev',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });
    const runtime1 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      await runtime1.gate.startWorkflowIntake({
        projectId: 'closeout-proj',
        slug: 'zero-commit-check',
        threadId: 'omt_zero_1',
        rootMessageId: 'om_zero_root_1',
        requesterId: 'ou_member_1',
      });

      // Advance target branch `dev` with a teammate commit while workflow has zero commits:
      // merged finish MUST fail instead of hijacking target branch HEAD!
      await fs.writeFile(
        path.join(sb.targetRepoPath, 'early-teammate.txt'),
        'early teammate commit\n',
        'utf8',
      );
      await runGit(sb.targetRepoPath, ['add', 'early-teammate.txt']);
      await runGit(sb.targetRepoPath, ['commit', '-m', 'chore: early teammate commit']);

      await expect(
        runtime1.gate.finishWorkflow({
          projectId: 'closeout-proj',
          slug: 'zero-commit-check',
          operatorId: 'ou_member_1',
          targetBranch: 'dev',
        }),
      ).rejects.toThrow(/no new commits beyond base/i);

      // Publish R1 plan, advance to apply, then simulate daemon restart and re-plan -> MUST be R2!
      const r1 = await runtime1.gate.submitApprovalCard({
        projectId: 'closeout-proj',
        slug: 'zero-commit-check',
        phase: 'plan',
        replyToMessageId: 'om_zero_root_1',
        submission: parseReviewMarkdown(
          '# Plan R1\n\nInitial plan summary.\n\n1. Add feature flag. Keep default safe. Add unit test.',
        ),
      });
      expect(r1.round).toBe(1);
      await runtime1.gate.setWorkflowStage({
        projectId: 'closeout-proj',
        slug: 'zero-commit-check',
        senderId: 'ou_member_1',
        threadId: 'omt_zero_1',
        stageVerb: 'apply',
      });
    } finally {
      await runtime1.dispose();
    }

    const runtime2 = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });
    try {
      const r2 = await runtime2.gate.submitApprovalCard({
        projectId: 'closeout-proj',
        slug: 'zero-commit-check',
        phase: 'plan',
        replyToMessageId: 'om_zero_root_1',
        submission: parseReviewMarkdown(
          '# Plan R2\n\nRevised plan summary.\n\n1. Add feature flag v2. Keep default safe. Add unit test.',
        ),
      });
      expect(r2.round).toBe(2);

      // Commit on workflow worktree, merge --no-ff onto dev (recording mergeCommitSha),
      // then push an UNRELATED teammate commit onto dev before calling finishWorkflow!
      const wt = runtime2.worktreeManager.getWorktreePath('closeout-proj', 'zero-commit-check');
      await fs.writeFile(path.join(wt, 'feature.txt'), 'landed feature\n', 'utf8');
      await runGit(wt, ['add', 'feature.txt']);
      await runGit(wt, ['commit', '-m', 'feat: landed feature']);

      await runGit(sb.targetRepoPath, ['merge', '--no-ff', 'specovo/zero-commit-check', '-m', 'Merge zero-commit-check']);
      const exactMergeSha = (await runGit(sb.targetRepoPath, ['rev-parse', 'HEAD'])).stdout.trim();

      await fs.writeFile(path.join(sb.targetRepoPath, 'teammate.txt'), 'unrelated teammate commit\n', 'utf8');
      await runGit(sb.targetRepoPath, ['add', 'teammate.txt']);
      await runGit(sb.targetRepoPath, ['commit', '-m', 'chore: unrelated teammate commit']);
      const newerDevHead = (await runGit(sb.targetRepoPath, ['rev-parse', 'HEAD'])).stdout.trim();
      expect(newerDevHead).not.toBe(exactMergeSha);

      const finished = await runtime2.gate.finishWorkflow({
        projectId: 'closeout-proj',
        slug: 'zero-commit-check',
        operatorId: 'ou_member_1',
        targetBranch: 'dev',
      });
      expect(finished.stage).toBe('merged');
      // MUST record exactMergeSha, NOT newerDevHead!
      expect(finished.codeCommitSha).toBe(exactMergeSha);
    } finally {
      await runtime2.dispose();
    }
  }, 25_000);
});

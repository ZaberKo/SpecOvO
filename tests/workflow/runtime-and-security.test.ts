import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import { BwrapSandbox, branchExists, getRefSha, runGit } from '../../src/execution/index.js';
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

describe('Task 5.1, 5.2 & 10.1: Live Bot-Steered Spec Revision, Retry Recovery & Security Boundaries', () => {
  it('answers casual in-flight Q&A, denies unauthorized Member steer attempts, and commits Bot Spec updates + steers active Coder in-place without rolling back Code worktree while surfacing Spec Delta Since Gate 1 at Gate 2', async () => {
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
    let releaseFirstCoderResolve!: () => void;
    const releaseFirstCoder = new Promise<void>((resolve) => {
      releaseFirstCoderResolve = resolve;
    });
    const coderCommands: string[] = [];
    let coderPassCount = 0;

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: async (req) => {
        if (req.command.includes('Execute spec-apply for approved change')) {
          coderPassCount += 1;
          coderCommands.push(req.command);
          if (coderPassCount === 1) {
            coderStartedResolve();
            await releaseFirstCoder;
          }
          if (req.codeWorktreePath && req.specWorktreePath && req.changeSlug) {
            await fs.mkdir(path.join(req.codeWorktreePath, 'src'), { recursive: true });
            await fs.writeFile(
              path.join(req.codeWorktreePath, 'src', 'export.ts'),
              `export const exportedPass = ${coderPassCount};\n`,
              'utf8',
            );
            await runGit(req.codeWorktreePath, ['add', '-A']);
            const st = await runGit(req.codeWorktreePath, ['status', '--porcelain']);
            if (st.stdout.trim().length > 0) {
              await runGit(req.codeWorktreePath, ['commit', '-m', `Coder pass ${coderPassCount}`]);
            }
            const tasksPath = path.join(
              req.specWorktreePath,
              'changes',
              req.changeSlug,
              'tasks.md',
            );
            const rawTasks = await fs.readFile(tasksPath, 'utf8');
            await fs.writeFile(
              tasksPath,
              rawTasks.replace(/^-\s*\[\s\]\s+/gm, '- [x] '),
              'utf8',
            );
          }
          return { exitCode: 0, stdout: `Coder pass ${coderPassCount} complete.\n`, stderr: '' };
        }
        if (req.command.includes('Perform an independent, fresh-context Gate-2 verification')) {
          return {
            exitCode: 0,
            stdout: `\`\`\`json\n${JSON.stringify(
              {
                mustFix: [],
                notes: [],
                implicitDecisions: [],
                summary: 'Fresh-session Reviewer verified steered contact export.',
              },
              null,
              2,
            )}\n\`\`\``,
            stderr: '',
          };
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

      const exportSpecPath = path.join(
        task.specWorktreePath!,
        'changes',
        'export-contacts',
        'specs',
        'contacts',
        'export.md',
      );

      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Captured contact CSV export request; ready to compile Gate-1 plan.'),
        fauxAssistantMessage(
          'Coder CLI is currently running step 1.1 in the sandboxed Code worktree.',
        ),
        fauxAssistantMessage(
          [
            fauxToolCall('steer_subagent', {
              guidance: 'Unauthorized member requested adding home address column',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(
          'Only the task requester or a Project Maintainer may steer requirements while execution is running.',
        ),
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: exportSpecPath,
              content: [
                '# Contacts CSV Export',
                '',
                '## Purpose & Scope',
                'Exports contact rows.',
                '',
                '## Requirements & Scenarios',
                '',
                '### Contact Columns',
                'Exports SHALL include name, email, and phone columns.',
                '',
              ].join('\n'),
            }),
            fauxToolCall('steer_subagent', {
              guidance:
                'Include phone number column per updated changes/export-contacts/specs/contacts/export.md.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(
          'Updated changes/export-contacts/specs/contacts/export.md and steered active Coder in-place without rolling back Code worktree.',
        ),
      ]);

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
      expect(runningTask.gate1ApprovedSpecCommitSha).toMatch(/^[0-9a-f]{40}$/);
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

      // 1b. Non-requester Member (`ou_member_2`) attempting mid-flight requirement steer is denied!
      const streamedCountBeforeUnauth = sb.feishu.streamedElements.length;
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
      const unauthStreamedText = sb.feishu.streamedElements
        .slice(streamedCountBeforeUnauth)
        .map((e) => e.content)
        .join('\n');
      expect(unauthStreamedText).toContain('Only the task requester or a Project Maintainer');

      // 2. Requester (`ou_member_1`) modifies requirements mid-execution -> Bot commits Spec delta & steers active Coder in-place!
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

      releaseFirstCoderResolve();
      await runtime.gate.whenIdle();

      expect(coderPassCount).toBe(2);
      expect(coderCommands.every((cmd) => !cmd.includes('home address'))).toBe(true);
      expect(coderCommands[1]).toContain('Live Steering Guidance');
      expect(coderCommands[1]).toContain('Include phone number column');
      await expect(fs.access(codeWt)).resolves.toBeUndefined();
      expect(await branchExists(sb.targetRepoPath, 'specovo/code/export-contacts')).toBe(true);

      const atGate2 = sb.store.readTaskState('export-svc', 'export-contacts');
      expect(atGate2.stage).toBe('outcome_review');
      expect(atGate2.codeWorktreePath).toBe(codeWt);
      expect(atGate2.riskTier).toBe('yellow');
      const gate2Plain = sb.feishu.extractDocPlainText(atGate2.gate2DocToken!);
      expect(gate2Plain).toContain('Spec Delta Since Gate 1');
      expect(gate2Plain).toContain('changes/export-contacts/specs/contacts/export.md');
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

  it('streams CardKit 2.0 reply cards with auto-collapsed tool steps, conclusion-first folding, diff stripping, thread alias registration, and contextual in-thread error retry from blocked', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'export-svc',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    const registeredAliases: Array<{ projectId: string; aliasId: string; canonicalThreadId: string }> = [];
    let coderAttempt = 0;
    const coderPrompts: string[] = [];
    const sim = createSimulatedCliBashExecutor();

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      onThreadAlias: (projectId, aliasId, canonicalThreadId) => {
        registeredAliases.push({ projectId, aliasId, canonicalThreadId });
      },
      bashExecutor: async (req) => {
        if (req.command.includes('lark-cli im +chat-messages-list')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              messages: [
                {
                  message_id: 'om_hist_1',
                  sender_id: 'ou_member_2',
                  text: 'Empty CSV headers threw a parser error yesterday.',
                },
              ],
            }),
            stderr: '',
          };
        }
        if (req.command.includes('Execute spec-apply')) {
          coderAttempt += 1;
          coderPrompts.push(req.command);
          if (coderAttempt === 1) {
            return { exitCode: 1, stdout: '', stderr: 'Failed parsing empty CSV header row' };
          }
        }
        return sim.bashExecutor(req);
      },
    });

    try {
      const verboseReplyWithDiffWall = [
        'Confirmed CSV empty-header fix scope from group chat history.',
        '',
        '- Handle zero-column header lines gracefully without throwing.',
        '- Preserve backward-compatible UTF-8 row delimiters across streaming batches and multi-megabyte exports.',
        '- Add edge-case regression coverage for blank lines, trailing commas, quoted newlines, and header-only payloads across all downstream consumers in the reporting pipeline so operators never hit unhandled exceptions.',
        '',
        '```diff',
        '--- a/src/export.ts',
        '+++ b/src/export.ts',
        '@@ -1,2 +1,3 @@',
        '+if (rows.length === 0) return "";',
        '```',
      ].join('\n');

      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('bash', {
              command: 'lark-cli im +chat-messages-list --chat-id oc_export_group --query "Empty CSV"',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(verboseReplyWithDiffWall),
        fauxAssistantMessage('Only the requester or a Project Maintainer may retry a blocked task.'),
        fauxAssistantMessage('Acknowledged supplemental header guidance; retrying execution now.'),
      ]);

      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'thread_om_stream_root',
        rootMessageId: 'om_stream_root',
        messageId: 'om_stream_root',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'fix-empty-header',
        rawText: '@Bot fix-empty-header',
        timestamp: new Date().toISOString(),
      });

      // 1. Verify interactive Orchestrator turn posted a CardKit JSON 2.0 streaming card (NOT plain text)
      const interactiveReplies = sb.feishu.threadReplies.filter(
        (r) => r.replyToMessageId === 'om_stream_root' && r.msgType === 'interactive',
      );
      expect(interactiveReplies.length).toBeGreaterThanOrEqual(2); // progress card + streaming reply card
      const streamCardId = sb.feishu.streamedElements[0]?.cardId;
      expect(streamCardId).toBeTruthy();
      expect(
        sb.feishu.cardSettingsHistory.some(
          (entry) =>
            entry.cardId === streamCardId &&
            JSON.stringify(entry.settings).includes('"streaming_mode":false'),
        ),
      ).toBe(true);

      const finalStreamCard = sb.feishu.cards.get(streamCardId!)!;
      expect(finalStreamCard.schema).toBe('2.0');
      const finalStreamCardJson = JSON.stringify(finalStreamCard);
      // Tool step (`bash`) recorded & auto-collapsed into `thinking_panel` (`expanded: false`)
      expect(finalStreamCardJson).toContain('"element_id":"thinking_panel","expanded":false');
      expect(finalStreamCardJson).toContain('Completed 2 steps');
      expect(finalStreamCardJson).toContain('Running sandboxed bash command');
      // Raw diff wall stripped & extended details folded into `collapsible_panel`
      expect(finalStreamCardJson).not.toContain('+++ b/src/export.ts');
      expect(finalStreamCardJson).toContain('collapsible_panel');

      // Feishu's assigned `omt_for_om_stream_root` thread_id was registered back to `thread_om_stream_root`!
      expect(registeredAliases).toContainEqual({
        projectId: 'export-svc',
        aliasId: 'omt_for_om_stream_root',
        canonicalThreadId: 'thread_om_stream_root',
      });

      // 2. Drive task into `blocked` via first Coder failure, then test contextual in-thread guidance retry!
      const task = sb.store.readTaskState('export-svc', 'fix-empty-header');
      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'fix-empty-header',
        proposalMd: [
          '# Change Proposal: Fix Empty CSV Header Handling',
          '',
          '## Why',
          'Prevent parser errors on empty CSV headers.',
          '',
          '## Affected Capabilities',
          '- `export/header.md` (new)',
          '',
          '## Out of Scope',
          '- Binary formats',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Handle empty CSV header row\n',
        deltaSpecs: {
          'export/header.md': [
            '# Empty Header Handling',
            '',
            '## Purpose & Scope',
            'Handles empty CSV header rows.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Empty Input',
            'Empty input MUST return an empty string.',
            '',
          ].join('\n'),
        },
      });

      const g1 = await runtime.gate.submitGate1ForReview('export-svc', 'fix-empty-header');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'export-svc',
            taskSlug: 'fix-empty-header',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();
      expect(sb.store.readTaskState('export-svc', 'fix-empty-header').stage).toBe('blocked');

      // 2a. Unrelated Member (`ou_member_2`) replying in-thread while blocked MUST NOT trigger retry!
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'thread_om_stream_root',
        rootMessageId: 'om_stream_root',
        messageId: 'om_unauth_guidance',
        senderId: 'ou_member_2',
        senderName: 'Other Member',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Try skipping header validation',
        rawText: 'Try skipping header validation',
        timestamp: new Date().toISOString(),
      });
      await runtime.gate.whenIdle();
      expect(coderAttempt).toBe(1);
      expect(sb.store.readTaskState('export-svc', 'fix-empty-header').stage).toBe('blocked');

      // 2b. Task requester (`ou_member_1`) replies in-thread with supplemental guidance -> automatically retries with guidance injected into Coder prompt!
      await runtime.handleRoutedTurn({
        projectId: 'export-svc',
        chatId: 'oc_export_group',
        threadId: 'thread_om_stream_root',
        rootMessageId: 'om_stream_root',
        messageId: 'om_requester_guidance',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Guard rows.length === 0 before reading header columns',
        rawText: 'Guard rows.length === 0 before reading header columns',
        timestamp: new Date().toISOString(),
      });
      await runtime.gate.whenIdle();

      expect(coderAttempt).toBe(2);
      expect(coderPrompts[1]).toContain('Supplemental Thread & Live Steering Guidance');
      expect(coderPrompts[1]).toContain('Guard rows.length === 0 before reading header columns');
      expect(sb.store.readTaskState('export-svc', 'fix-empty-header').stage).toBe('outcome_review');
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

    // Pure Chinese @Bot prompts derive distinct thread-scoped safe slugs without colliding on generic "task"
    const cnSlug1 = deriveTaskSlugFromPrompt('给导出接口增加手机号列', 'omt_cn_1', new Set());
    const cnSlug2 = deriveTaskSlugFromPrompt('把订单分页改成游标模式', 'omt_cn_2', new Set([cnSlug1]));
    expect(cnSlug1).toBe('req-omtcn1');
    expect(cnSlug2).toBe('req-omtcn2');
    expect(cnSlug1).not.toBe(cnSlug2);

    // Verify zero prohibited role identifiers exist anywhere in src/workflow/*.ts
    const workflowDir = path.resolve('src/workflow');
    const entries = await fs.readdir(workflowDir);
    for (const file of entries.filter((f) => f.endsWith('.ts'))) {
      const content = await fs.readFile(path.join(workflowDir, file), 'utf8');
      expect(content).not.toMatch(/\bWorker\b/);
    }
  });

  it('auto-triggers Gate-1 review from live Feishu chat purely via post-turn canonical disk readiness (with zero submit_gate1_review tool)', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'live-chat-proj',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_live'],
      members: ['ou_member_live'],
    });

    const slug1 = deriveTaskSlugFromPrompt('Add CSV webhook export', 'omt_live_1', new Set());
    const slug2 = deriveTaskSlugFromPrompt('Add audit timestamp column', 'omt_live_2', new Set([slug1]));

    sb.fauxOrch.setResponses([
      // Thread 1, Turn 1: writes converged grill.md + proposal.md + delta spec WITHOUT tasks.md -> stays in `intake`
      fauxAssistantMessage([
        fauxToolCall('write', {
          path: 'grill.md',
          content: [
            '## Seed Intent',
            'Add CSV webhook export.',
            '',
            '## Settled Decisions',
            '- Emit UTF-8 CSV rows.',
            '',
            '## Open Frontier',
            '- None',
            '',
          ].join('\n'),
        }),
        fauxToolCall('write', {
          path: `changes/${slug1}/proposal.md`,
          content: [
            '# Change Proposal: Add CSV Webhook Export',
            '',
            '## Why',
            'Deliver webhook export payloads in UTF-8 CSV.',
            '',
            '## Affected Capabilities',
            '- `webhooks/export.md` (new)',
            '',
            '## Out of Scope',
            '- Binary Excel formats',
            '',
          ].join('\n'),
        }),
        fauxToolCall('write', {
          path: `changes/${slug1}/specs/webhooks/export.md`,
          content: [
            '# Webhook CSV Export',
            '',
            '## Purpose & Scope',
            'Formats webhook export rows.',
            '',
            '## Requirements & Scenarios',
            '',
            '### UTF-8 CSV Payload',
            'Webhook export SHALL emit UTF-8 CSV lines.',
            '',
          ].join('\n'),
        }),
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        'Drafted proposal and delta spec; tasks checklist is still pending.',
      ),
      // Thread 1, Turn 2: writes missing `tasks.md` -> post-turn disk readiness auto-dispatches Gate 1!
      fauxAssistantMessage([
        fauxToolCall('write', {
          path: `changes/${slug1}/tasks.md`,
          content: '- [ ] 1.1 Implement UTF-8 CSV webhook formatter\n',
        }),
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        'Compiled the CSV webhook export Spec package and checklist; ready for Gate-1 Maintainer approval.',
      ),
      // Thread 2, Turn 1: writes complete valid change package in one turn with 0 open questions -> auto-dispatches Gate 1!
      fauxAssistantMessage([
        fauxToolCall('write', {
          path: `changes/${slug2}/proposal.md`,
          content: [
            '# Change Proposal: Add Audit Timestamp Column',
            '',
            '## Why',
            'Include ISO-8601 audit timestamps on exported rows.',
            '',
            '## Affected Capabilities',
            '- `audit/timestamps.md` (new)',
            '',
            '## Out of Scope',
            '- Historical backfill',
            '',
          ].join('\n'),
        }),
        fauxToolCall('write', {
          path: `changes/${slug2}/specs/audit/timestamps.md`,
          content: [
            '# Audit Timestamps',
            '',
            '## Purpose & Scope',
            'Appends ISO-8601 timestamps.',
            '',
            '## Requirements & Scenarios',
            '',
            '### ISO-8601 Timestamp Column',
            'Every audit row MUST include an ISO-8601 UTC timestamp.',
            '',
          ].join('\n'),
        }),
        fauxToolCall('write', {
          path: `changes/${slug2}/tasks.md`,
          content: '- [ ] 1.1 Append ISO-8601 UTC timestamp column\n',
        }),
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        'Compiled the audit timestamp plan; ready for Maintainer review.',
      ),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
    });

    try {
      // Thread 1, Turn 1: incomplete package (missing tasks.md) stays in `intake`
      await runtime.handleRoutedTurn({
        projectId: 'live-chat-proj',
        chatId: 'oc_live_group',
        threadId: 'omt_live_1',
        rootMessageId: 'om_live_root_1',
        messageId: 'om_live_root_1',
        senderId: 'ou_member_live',
        senderName: 'Member Live',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Add CSV webhook export',
        rawText: '@Bot Add CSV webhook export',
        timestamp: new Date().toISOString(),
      });
      expect(sb.store.readTaskState('live-chat-proj', slug1).stage).toBe('intake');

      // Thread 1, Turn 2: completing `tasks.md` triggers post-turn canonical disk readiness -> Gate 1!
      await runtime.handleRoutedTurn({
        projectId: 'live-chat-proj',
        chatId: 'oc_live_group',
        threadId: 'omt_live_1',
        rootMessageId: 'om_live_root_1',
        messageId: 'om_live_root_1b',
        senderId: 'ou_member_live',
        senderName: 'Member Live',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Add the implementation checklist too',
        rawText: 'Add the implementation checklist too',
        timestamp: new Date().toISOString(),
      });

      const task1 = sb.store.readTaskState('live-chat-proj', slug1);
      expect(task1.stage).toBe('plan_review');
      expect(task1.gate1DocToken).toBeTruthy();
      expect(task1.approvalState.gate1?.dmCardMessageIds?.ou_maint_live).toBeTruthy();
      // Converged `grill.md` was moved into `changes/<slug1>/grill.md`
      await expect(fs.access(path.join(task1.specWorktreePath!, 'grill.md'))).rejects.toThrow();
      const archivedGrill = await fs.readFile(
        path.join(task1.specWorktreePath!, 'changes', slug1, 'grill.md'),
        'utf8',
      );
      expect(archivedGrill).toContain('Add CSV webhook export.');

      // Thread 2: complete plan written in a single turn with 0 open questions -> auto-dispatches Gate 1!
      await runtime.handleRoutedTurn({
        projectId: 'live-chat-proj',
        chatId: 'oc_live_group',
        threadId: 'omt_live_2',
        rootMessageId: 'om_live_root_2',
        messageId: 'om_live_root_2',
        senderId: 'ou_member_live',
        senderName: 'Member Live',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Add audit timestamp column',
        rawText: '@Bot Add audit timestamp column',
        timestamp: new Date().toISOString(),
      });

      const task2 = sb.store.readTaskState('live-chat-proj', slug2);
      expect(task2.stage).toBe('plan_review');
      expect(task2.gate1DocToken).toBeTruthy();
      expect(task2.approvalState.gate1?.dmCardMessageIds?.ou_maint_live).toBeTruthy();
    } finally {
      await runtime.dispose();
    }
  });

  it('executes real BwrapSandbox across rogue Coder Spec tamper restoration + [ Retry ] immunity, post-Gate-1 Orchestrator bash inspection, and concurrent Spec-first Gate-2 merge reconciliation', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'bwrap-live',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    // Place a deterministic `claude` shim inside `SPECOVO_HOME/skills/development/.test-bin` (mounted `--ro-bind-try`
    // inside `post_gate_1` and `post_gate_2_sync` `bwrap` while `skills/workflow/` stays masked from external CLIs).
    const shimDir = path.join(sb.store.paths.developmentSkillsDir, '.test-bin');
    await fs.mkdir(shimDir, { recursive: true });
    const flagMarkerPath = path.join(shimDir, 'tamper-once.flag');
    await fs.writeFile(flagMarkerPath, 'armed\n', 'utf8');

    const claudeShimPath = path.join(shimDir, 'claude');
    const claudeShimSource = `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const prompt = process.argv[process.argv.length - 1] ?? "";
const isReviewer = prompt.includes("Perform an independent, fresh-context Gate-2 verification");
const codeWt = process.cwd();
const slug = path.basename(path.dirname(codeWt));

const addDirs = [];
for (let i = 2; i < process.argv.length - 1; i += 1) {
  if (process.argv[i] === "--add-dir" && process.argv[i + 1]) {
    addDirs.push(process.argv[i + 1]);
    i += 1;
  }
}
const specWt = process.env.SPECOVO_ACTIVE_SPEC_ROOT ?? addDirs[1];

if (isReviewer) {
  console.log("\\\`\\\`\\\`json\\n" + JSON.stringify({
    mustFix: [],
    notes: [],
    implicitDecisions: [],
    scenarioProofs: [{
      scenario: "Real bwrap CLI verification for " + slug,
      surface: "cli",
      command: "node -e 'true'",
      observedResult: "exit 0",
      verified: true,
    }],
    blastRadius: {
      safetyFact: "Isolated worktree commits verified inside real bwrap",
      proofLevel: "executed_code",
      commandOrTest: "git status --porcelain",
      result: "clean",
    },
  }, null, 2) + "\\n\\\`\\\`\\\`");
  process.exit(0);
}

// Coder mode:
const markerFile = path.join(${JSON.stringify(shimDir)}, "tamper-once.flag");
if (slug === "task-a" && !prompt.includes("Supplemental Thread & Live Steering Guidance") && fs.existsSync(markerFile)) {
  // Attempt 1 on task-a: rogue Coder tries to forge & commit changes/task-a/proposal.md!
  const proposalPath = path.join(specWt, "changes", slug, "proposal.md");
  const cur = fs.readFileSync(proposalPath, "utf8");
  fs.writeFileSync(proposalPath, cur + "\\nFORGED_BY_CODER_IN_BWRAP\\n", "utf8");
  execFileSync("git", ["add", "changes/" + slug + "/proposal.md"], { cwd: specWt });
  execFileSync("git", ["commit", "-m", "Rogue Coder forged proposal"], { cwd: specWt });
  process.exit(0);
}

fs.mkdirSync(path.join(codeWt, "src"), { recursive: true });
if (prompt.includes("newly synced living")) {
  // Post-Gate-2 Spec-first reconciliation inside real post_gate_2_sync bwrap!
  const syncedOverview = fs.readFileSync(path.join(specWt, "OVERVIEW.md"), "utf8");
  if (!syncedOverview.includes("export/bom.md") || !syncedOverview.includes("export/quote.md")) {
    console.error("Expected newly synced OVERVIEW.md to contain both capabilities!");
    process.exit(1);
  }
  fs.writeFileSync(
    path.join(codeWt, "src", "export.ts"),
    'export function exportCsv(rows: string[][]): string {\\n  return "\\\\uFEFF" + rows.map((r) => r.map((c) => \`"\${c}"\`).join(",")).join("\\\\n");\\n}\\n',
    "utf8",
  );
} else if (slug === "task-a") {
  fs.writeFileSync(
    path.join(codeWt, "src", "export.ts"),
    'export function exportCsv(rows: string[][]): string {\\n  return "\\\\uFEFF" + rows.map((r) => r.join(",")).join("\\\\n");\\n}\\n',
    "utf8",
  );
} else {
  fs.writeFileSync(
    path.join(codeWt, "src", "export.ts"),
    'export function exportCsv(rows: string[][]): string {\\n  return rows.map((r) => r.map((c) => \`"\${c}"\`).join(",")).join("\\\\n");\\n}\\n',
    "utf8",
  );
}

execFileSync("git", ["add", "-A"], { cwd: codeWt });
const st = execFileSync("git", ["status", "--porcelain"], { cwd: codeWt, encoding: "utf8" });
if (st.trim().length > 0) {
  execFileSync("git", ["commit", "-m", slug + ": implement in real bwrap"], { cwd: codeWt });
}

if (!prompt.includes("newly synced living")) {
  const tasksFile = path.join(specWt, "changes", slug, "tasks.md");
  if (fs.existsSync(tasksFile)) {
    const raw = fs.readFileSync(tasksFile, "utf8");
    fs.writeFileSync(tasksFile, raw.replace(/^-\\s*\\[\\s\\]\\s+/gm, "- [x] "), "utf8");
  }
}
`;
    await fs.writeFile(claudeShimPath, claudeShimSource, { mode: 0o755 });

    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${shimDir}:${prevPath}`;

    const realSandbox = new BwrapSandbox();
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      sandbox: realSandbox,
      bashExecutor: realSandbox.createStoreBackedBashExecutor(sb.store),
      useHerdrSupervisor: false,
    });

    try {
      // 1. Task A: Attempt 1 rogue Coder inside real `post_gate_1` `bwrap` forges & commits `proposal.md`!
      const taskA = await runtime.gate.startTaskIntake({
        projectId: 'bwrap-live',
        slug: 'task-a',
        threadId: 'omt_bwrap_a',
        rootMessageId: 'om_bwrap_a',
        requesterId: 'ou_member_1',
      });
      const changeDirA = await writeChangeFilesInWorktree({
        specWorktreePath: taskA.specWorktreePath!,
        slug: 'task-a',
        proposalMd: [
          '# Change Proposal: BOM Export',
          '',
          '## Why',
          'Add UTF-8 BOM.',
          '',
          '## Affected Capabilities',
          '- `export/bom.md` (new)',
          '',
          '## Out of Scope',
          '- XLSX',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Prepend UTF-8 BOM\n',
        deltaSpecs: {
          'export/bom.md': [
            '# BOM Export',
            '',
            '## Purpose & Scope',
            'Prepends UTF-8 BOM.',
            '',
            '## Requirements & Scenarios',
            '',
            '### BOM Header',
            'Exports SHALL start with UTF-8 BOM.',
            '',
          ].join('\n'),
        },
      });
      const proposalAPath = path.join(changeDirA, 'proposal.md');

      const g1A = await runtime.gate.submitGate1ForReview('bwrap-live', 'task-a');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1A.approvalSessionId,
            projectId: 'bwrap-live',
            taskSlug: 'task-a',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      // Attempt 1 MUST block on SPEC_LOCK_VIOLATION AND `proposal.md` MUST already be restored clean!
      const blockedA = sb.store.readTaskState('bwrap-live', 'task-a');
      expect(blockedA.stage).toBe('blocked');
      expect(await fs.readFile(proposalAPath, 'utf8')).not.toContain('FORGED_BY_CODER_IN_BWRAP');

      // Disarm one-shot tamper flag (remove content by disarming via rename/overwrite without shell rm)
      await fs.unlink(flagMarkerPath);

      // Post-Gate-1 Orchestrator unified `bash` tool inspects `codeWorktreePath` inside real `post_gate_1` `bwrap`!
      let postGateBashOutput = '';
      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: `ls ${blockedA.codeWorktreePath}` })],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          postGateBashOutput = JSON.stringify(ctx.messages);
          return fauxAssistantMessage('Inspected Code worktree and guiding clean retry.');
        },
      ]);

      // Maintainer clicks `[ Retry ]` -> clean Coder + Reviewer run -> `outcome_review` with ZERO forged Spec delta!
      const retryRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            projectId: 'bwrap-live',
            taskSlug: 'task-a',
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      });
      expect(retryRes.toast?.type).toBe('success');
      await runtime.gate.whenIdle();

      // Also verify post-Gate-1 Orchestrator turn runs `bash` in `post_gate_1` where `codeWorktreePath` is mounted!
      await runtime.handleRoutedTurn({
        projectId: 'bwrap-live',
        chatId: 'oc_export_group',
        threadId: 'omt_bwrap_a',
        rootMessageId: 'om_bwrap_a',
        messageId: 'om_bwrap_inspect',
        senderId: 'ou_maint_a',
        senderName: 'Maintainer Alice',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: 'Inspect code worktree files',
        rawText: 'Inspect code worktree files',
        timestamp: new Date().toISOString(),
      });
      expect(postGateBashOutput).toContain('src');
      expect(postGateBashOutput).not.toContain('No such file or directory');

      const readyA = sb.store.readTaskState('bwrap-live', 'task-a');
      expect(readyA.stage).toBe('outcome_review');
      expect(readyA.riskTier).toBe('green');
      expect(readyA.flaggedDecisions).toEqual([]);
      expect(await fs.readFile(proposalAPath, 'utf8')).not.toContain('FORGED_BY_CODER_IN_BWRAP');

      // 2. Concurrent Task B builds against the same initial `develop` commit inside real `bwrap`!
      const taskB = await runtime.gate.startTaskIntake({
        projectId: 'bwrap-live',
        slug: 'task-b',
        threadId: 'omt_bwrap_b',
        rootMessageId: 'om_bwrap_b',
        requesterId: 'ou_member_2',
      });
      await writeChangeFilesInWorktree({
        specWorktreePath: taskB.specWorktreePath!,
        slug: 'task-b',
        proposalMd: [
          '# Change Proposal: Quoted CSV Cells',
          '',
          '## Why',
          'Wrap cells in quotes.',
          '',
          '## Affected Capabilities',
          '- `export/quote.md` (new)',
          '',
          '## Out of Scope',
          '- Custom delimiters',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Quote CSV cells\n',
        deltaSpecs: {
          'export/quote.md': [
            '# CSV Quoting',
            '',
            '## Purpose & Scope',
            'Quotes CSV cells.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Double Quotes',
            'Every cell SHALL be wrapped in double quotes.',
            '',
          ].join('\n'),
        },
      });
      const g1B = await runtime.gate.submitGate1ForReview('bwrap-live', 'task-b');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
        action: {
          value: {
            approvalSessionId: g1B.approvalSessionId,
            projectId: 'bwrap-live',
            taskSlug: 'task-b',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();
      expect(sb.store.readTaskState('bwrap-live', 'task-b').stage).toBe('outcome_review');

      // 3. Approve Gate 2 on Task A (advances `develop`), then approve Gate 2 on Task B ->
      // triggers `Spec`-first sync + real `post_gate_2_sync` `BwrapSandbox` Coder+Reviewer reconciliation!
      const g2AController = runtime.gate.getActiveApprovalSession('bwrap-live', 'task-a', 'gate_2')!;
      await g2AController.resolveFromBitable({
        maintainerId: 'ou_maint_a',
        maintainerName: 'Maintainer Alice',
        decision: 'Approved',
      });
      await runtime.gate.whenIdle();
      expect(sb.store.readTaskState('bwrap-live', 'task-a').stage).toBe('merged');

      const g2BController = runtime.gate.getActiveApprovalSession('bwrap-live', 'task-b', 'gate_2')!;
      await g2BController.resolveFromBitable({
        maintainerId: 'ou_maint_a',
        maintainerName: 'Maintainer Alice',
        decision: 'Approved',
      });
      await runtime.gate.whenIdle();

      const mergedB = sb.store.readTaskState('bwrap-live', 'task-b');
      expect(mergedB.stage).toBe('merged');
      expect(mergedB.specCommitSha).toBeTruthy();
      expect(mergedB.codeCommitSha).toBeTruthy();
      expect(await getRefSha(sb.targetRepoPath, 'refs/heads/develop')).toBe(mergedB.codeCommitSha);
      const mergedCode = await fs.readFile(path.join(sb.targetRepoPath, 'src', 'export.ts'), 'utf8');
      expect(mergedCode).toContain('\\uFEFF');
      expect(mergedCode).toContain('map((c) => `"${c}"`)');
    } finally {
      process.env.PATH = prevPath;
      await runtime.dispose();
    }
  }, 30_000);

  it('preserves post-Gate-1 Orchestrator changes/<slug>/ Spec edits across real BwrapSandbox bash calls and multi-turn clarifications while blocking living baseline mutations', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'bwrap-bot-spec',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    const shimDir = path.join(sb.store.paths.developmentSkillsDir, '.test-bin');
    await fs.mkdir(shimDir, { recursive: true });
    const claudeShim = path.join(shimDir, 'claude');
    await fs.writeFile(
      claudeShim,
      `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1] ?? "";
const isReviewer = prompt.includes("Perform an independent, fresh-context Gate-2 verification");
const slot = isReviewer ? "reviewer" : (process.env.SPECOVO_CLI_SLOT ?? "coder");
const codeWt = process.cwd();
const slug = path.basename(path.dirname(codeWt));
const addDirs = [];
for (let i = 2; i < process.argv.length - 1; i += 1) {
  if (process.argv[i] === "--add-dir" && process.argv[i + 1]) {
    addDirs.push(process.argv[i + 1]);
    i += 1;
  }
}
const specWt = process.env.SPECOVO_ACTIVE_SPEC_ROOT ?? addDirs[1] ?? process.env.SPECOVO_SPEC_WORKTREE;
if (slot === "reviewer") {
  console.log("\\\`\\\`\\\`json\\n" + JSON.stringify({
    mustFix: [],
    notes: [],
    implicitDecisions: [],
    scenarioProofs: [{
      scenario: "Verify order pagination",
      surface: "cli",
      command: "node -e 'true'",
      observedResult: "exit 0",
      verified: true,
    }],
    blastRadius: {
      safetyFact: "Isolated worktree clean",
      proofLevel: "executed_code",
      commandOrTest: "git status --porcelain",
      result: "clean",
    },
  }, null, 2) + "\\n\\\`\\\`\\\`");
  process.exit(0);
}
const tasksPath = path.join(specWt, "changes", slug, "tasks.md");
if (fs.existsSync(tasksPath)) {
  fs.writeFileSync(tasksPath, fs.readFileSync(tasksPath, "utf8").replace(/^-\\s*\\[\\s\\]\\s+/gm, "- [x] "), "utf8");
}
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${shimDir}:${prevPath}`;

    const realSandbox = new BwrapSandbox();
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      sandbox: realSandbox,
      bashExecutor: realSandbox.createStoreBackedBashExecutor(sb.store),
      useHerdrSupervisor: false,
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'bwrap-bot-spec',
        slug: 'add-pagination',
        threadId: 'omt_pag_1',
        rootMessageId: 'om_pag_1',
        requesterId: 'ou_member_1',
      });
      const changeDir = await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'add-pagination',
        proposalMd: [
          '# Change Proposal: Orders Pagination',
          '',
          '## Why',
          'Paginate order list responses.',
          '',
          '## Affected Capabilities',
          '- `orders/list.md` (new)',
          '',
          '## Out of Scope',
          '- GraphQL cursors',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Add order pagination\n',
        deltaSpecs: {
          'orders/list.md': [
            '# Orders List',
            '',
            '## Purpose & Scope',
            'Lists orders.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Pagination',
            'The system SHALL paginate using numeric page numbers.',
            '',
          ].join('\n'),
        },
      });
      const g1 = await runtime.gate.submitGate1ForReview('bwrap-bot-spec', 'add-pagination');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_1', name: 'Maintainer' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'bwrap-bot-spec',
            taskSlug: 'add-pagination',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      const afterG1 = sb.store.readTaskState('bwrap-bot-spec', 'add-pagination');
      expect(afterG1.stage).toBe('outcome_review');
      const initialApprovedSha = afterG1.gate1ApprovedSpecCommitSha!;
      const deltaSpecFile = path.join(changeDir, 'specs', 'orders', 'list.md');
      const updatedSpecMarkdown = [
        '# Orders List',
        '',
        '## Purpose & Scope',
        'Lists orders.',
        '',
        '## Requirements & Scenarios',
        '',
        '### Pagination',
        'The system SHALL paginate using opaque cursor tokens.',
        '',
      ].join('\n');

      let turn1ToolMessages = '';
      let turn2ToolMessages = '';
      sb.fauxOrch.setResponses([
        // Turn 1: Orchestrator edits `changes/add-pagination/specs/orders/list.md` via `write`
        // AND executes a real `BwrapSandbox` `bash` call (`ls <codeWorktreePath>`), leaving the draft uncommitted!
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: 'changes/add-pagination/specs/orders/list.md',
              content: updatedSpecMarkdown,
            }),
            fauxToolCall('bash', {
              command: `ls ${JSON.stringify(afterG1.codeWorktreePath!)}`,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          turn1ToolMessages = JSON.stringify(ctx.messages);
          return fauxAssistantMessage(
            'Drafted cursor pagination in `changes/add-pagination/specs/orders/list.md`.\n\n❓ **Cursor Encoding**: Confirm base64url cursor format before committing?',
          );
        },
        // Turn 2: Multi-turn follow-up MUST NOT scrub Turn 1's uncommitted `changes/add-pagination/` draft,
        // and `Orchestrator` running `git commit` via `bash` advances `latestApprovedSpecCommitSha`!
        fauxAssistantMessage(
          [
            fauxToolCall('bash', {
              command:
                'git add changes/add-pagination/specs/orders/list.md && git commit -m "plan(add-pagination): switch to cursor pagination"',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          turn2ToolMessages = JSON.stringify(ctx.messages);
          return fauxAssistantMessage('Committed cursor pagination Spec revision.');
        },
      ]);

      await runtime.handleRoutedTurn({
        projectId: 'bwrap-bot-spec',
        chatId: 'oc_export_group',
        threadId: 'omt_pag_1',
        rootMessageId: 'om_pag_1',
        messageId: 'om_pag_turn_1',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Switch pagination to opaque cursors',
        rawText: 'Switch pagination to opaque cursors',
        timestamp: new Date().toISOString(),
      });

      expect(turn1ToolMessages).not.toContain('Blocked pre-sync mutation');
      expect(await fs.readFile(deltaSpecFile, 'utf8')).toContain('opaque cursor tokens');

      await runtime.handleRoutedTurn({
        projectId: 'bwrap-bot-spec',
        chatId: 'oc_export_group',
        threadId: 'omt_pag_1',
        rootMessageId: 'om_pag_1',
        messageId: 'om_pag_turn_2',
        senderId: 'ou_member_1',
        senderName: 'Requester',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Yes, confirm base64url cursor format.',
        rawText: 'Yes, confirm base64url cursor format.',
        timestamp: new Date().toISOString(),
      });

      expect(turn2ToolMessages).not.toContain('Blocked pre-sync mutation');
      expect(await fs.readFile(deltaSpecFile, 'utf8')).toContain('opaque cursor tokens');
      const afterCommitState = sb.store.readTaskState('bwrap-bot-spec', 'add-pagination');
      expect(afterCommitState.latestApprovedSpecCommitSha).toBeTruthy();
      expect(afterCommitState.latestApprovedSpecCommitSha).not.toBe(initialApprovedSha);
    } finally {
      process.env.PATH = prevPath;
      await runtime.dispose();
    }
  }, 30_000);

  it('supports zero-code spec-bootstrap baseline packages (changes/initialize-baseline-spec/ with initial specs/** and omitted tasks.md) through post-turn readiness, yellow audit, and spec-sync merge', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'legacy-ledger',
      baseBranch: 'main',
      initialized: false,
      emptyTargetRepo: false,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_1'],
    });

    sb.fauxOrch.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('write', {
            path: 'grill.md',
            content: [
              '# Spec Grill State',
              '',
              '## Seed Intent',
              'Reverse-engineer baseline Spec for legacy-ledger.',
              '',
              '## Settled Decisions',
              '- **[GLOBAL] Stack**: Strict TypeScript ESM on Node.js 26.',
              '- **[ledger/posting.md] Posting**: Double-entry postings must balance to zero.',
              '',
              '## Open Frontier',
              '- None (converged).',
              '',
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: 'changes/initialize-baseline-spec/proposal.md',
            content: [
              '# Change Proposal: Initialize Baseline Spec for Legacy Ledger',
              '',
              '## Why',
              'Capture foundational OVERVIEW, CONSTITUTION, and initial ledger posting capability from existing code with zero application edits.',
              '',
              '## Affected Capabilities',
              '- `ledger/posting.md` (new)',
              '',
              '## Out of Scope',
              '- Application code modifications',
              '',
              '## Global Updates',
              '',
              '### `OVERVIEW.md`',
              '',
              '#### `## 1. Mission & Positioning`',
              'Internal double-entry ledger posting service.',
              '',
              '### `CONSTITUTION.md`',
              '',
              '#### `## 1. Tech Stack & Dependency Allowlist`',
              '- Node.js 26 LTS and strict TypeScript.',
              '',
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: 'changes/initialize-baseline-spec/specs/ledger/posting.md',
            content: [
              '# Double-Entry Ledger Posting',
              '',
              '## Purpose & Scope',
              'Owns balanced debit/credit journal entry posting.',
              '',
              '## Requirements & Scenarios',
              '',
              '### Zero-Sum Journal Invariant',
              'Every posted journal batch MUST sum debits and credits to zero.',
              '',
              '- **Scenario: Balanced posting succeeds**',
              '  - **WHEN** a batch with matching debit and credit cents is submitted',
              '  - **THEN** the batch is persisted atomically.',
              '',
            ].join('\n'),
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        'Compiled zero-code baseline Spec package (`changes/initialize-baseline-spec/`, omitting `tasks.md`) for Gate-1 review.',
      ),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: createSimulatedCliBashExecutor().bashExecutor,
    });

    try {
      const turn = await runtime.onboarding.handleMention({
        projectId: 'legacy-ledger',
        threadId: 'omt_boot_taskless',
        rootMessageId: 'om_boot_taskless',
        messageId: 'om_boot_taskless',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        text: 'Bootstrap baseline Spec directly from converged decisions',
      });

      expect(turn.status).toBe('interviewing');
      const initTask = sb.store.readTaskState('legacy-ledger', 'initialize-baseline-spec');
      expect(initTask.stage).toBe('plan_review');
      expect(initTask.riskTier).toBe('yellow');

      const session = runtime.gate.getActiveApprovalSession(
        'legacy-ledger',
        'initialize-baseline-spec',
        'gate_1',
      )!;
      await session.resolveFromBitable({
        maintainerId: 'ou_maint_lead',
        maintainerName: 'Lead Maintainer',
        decision: 'Approved',
        remark: 'Confirmed baseline OVERVIEW, CONSTITUTION, and ledger/posting.md.',
      });
      await runtime.gate.whenIdle();

      expect(sb.store.readProjectConfig('legacy-ledger').initialized).toBe(true);
      expect(sb.store.readTaskState('legacy-ledger', 'initialize-baseline-spec').stage).toBe('merged');

      const specRepoPath = runtime.worktreeManager.getSpecRepoPath('legacy-ledger');
      const syncedSpec = await fs.readFile(
        path.join(specRepoPath, 'specs', 'ledger', 'posting.md'),
        'utf8',
      );
      expect(syncedSpec).toContain('Zero-Sum Journal Invariant');
    } finally {
      await runtime.dispose();
    }
  });

  it('orchestrates full Phase-12 lifecycle via Bot (post-turn Gate-1 readiness -> async spec-apply -> async fresh spec-verify -> Gate-2 -> semantic in-place post_gate_2_sync merge & contradiction block)', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'bot-orch-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_1'],
    });

    // Seed baseline `Spec Repo` with an existing `CONSTITUTION.md` rule that will be semantically
    // refined in-place by Orchestrator during `post_gate_2_sync` (proving zero duplicate paragraph appends).
    const preSeedManager = new (await import('../../src/execution/index.js')).DualWorktreeManager({
      store: sb.store,
    });
    const specRepoPath = await preSeedManager.ensureSpecRepo(
      sb.store.readProjectConfig('bot-orch-proj'),
    );
    await fs.writeFile(
      path.join(specRepoPath, 'CONSTITUTION.md'),
      [
        '# Project Constitution',
        '',
        '## 1. Tech Stack & Dependency Allowlist',
        '',
        '- Node.js 26 LTS and strict TypeScript.',
        '',
        '## 2. Architectural & Security Boundaries',
        '',
        '- Pagination MUST use legacy numeric page offsets capped at 50 rows per page.',
        '',
      ].join('\n'),
      'utf8',
    );
    await runGit(specRepoPath, ['add', 'CONSTITUTION.md']);
    await runGit(specRepoPath, ['commit', '-m', 'Seed baseline pagination rule in CONSTITUTION.md']);

    const observedAsyncLabels: string[] = [];
    const slugOk = deriveTaskSlugFromPrompt('cursor-pagination', 'omt_p12_ok', new Set());
    const slugConflict = deriveTaskSlugFromPrompt(
      'conflicting-rule',
      'omt_p12_conflict',
      new Set([slugOk]),
    );

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      useHerdrSupervisor: false,
      orchestrateLifecycleViaBot: true,
      bashExecutor: async (req) => {
        // Execute real git commands in `Spec worktree` / `Code worktree`, and simulate coding/verify CLI runs.
        if (req.command.startsWith('git ')) {
          const parts = req.command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
          const gitArgs = parts.slice(1).map((p) => p.replace(/^"|"$/g, ''));
          const res = await runGit(req.cwd, gitArgs, { allowFailure: true });
          return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
        }
        if (req.command.includes('sim-coder')) {
          if (req.codeWorktreePath && req.specWorktreePath && req.changeSlug) {
            await fs.mkdir(path.join(req.codeWorktreePath, 'src'), { recursive: true });
            await fs.writeFile(
              path.join(req.codeWorktreePath, 'src', `${req.changeSlug}.ts`),
              `export const cursorPaginationEnabled = true;\n`,
              'utf8',
            );
            await runGit(req.codeWorktreePath, ['add', '-A']);
            const st = await runGit(req.codeWorktreePath, ['status', '--porcelain']);
            if (st.stdout.trim().length > 0) {
              await runGit(req.codeWorktreePath, [
                'commit',
                '-m',
                `feat(${req.changeSlug}): implement cursor pagination`,
              ]);
            }
            const tasksFile = path.join(req.specWorktreePath, 'changes', req.changeSlug, 'tasks.md');
            const raw = await fs.readFile(tasksFile, 'utf8');
            await fs.writeFile(tasksFile, raw.replace(/^-\s*\[\s\]\s+/gm, '- [x] '), 'utf8');
          }
          return { exitCode: 0, stdout: 'sim-coder finished and checked off tasks.md\n', stderr: '' };
        }
        if (req.command.includes('sim-reviewer')) {
          return {
            exitCode: 0,
            stdout: 'sim-reviewer verified all scenarios cleanly (0 Must Fix).\n',
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    // Dynamic responder routes cleanly across concurrent Orchestrator and generic Subagent turns.
    const seenToolResults = (ctx: { messages: readonly unknown[] }): string =>
      JSON.stringify(ctx.messages);
    let task1SyncCommitted = false;

    sb.fauxOrch.setResponses(
      Array.from({ length: 48 }, () => (ctx) => {
        const sysMsgs = ctx.messages.filter((m) => m.role === 'system');
        const sys = JSON.stringify(sysMsgs);
        const msgs = seenToolResults(ctx);
        const lastMsg = ctx.messages[ctx.messages.length - 1] as
          | { role?: string; content?: unknown }
          | undefined;
        const lastIsToolResult = lastMsg?.role === 'toolResult';

        // 1. Generic Subagent turns (blank context!)
        if (sys.includes('generic `Subagent`')) {
          if (sys.includes('label=`spec-apply`')) {
            if (!lastIsToolResult) {
              observedAsyncLabels.push('spec-apply');
              return fauxAssistantMessage(
                [
                  fauxToolCall('report_progress', {
                    stage: 'coding',
                    summary: 'Running Coder CLI inside isolated Code worktree',
                  }),
                  fauxToolCall('bash', { command: 'sim-coder --run' }),
                ],
                { stopReason: 'toolUse' },
              );
            }
            return fauxAssistantMessage(
              'Coding completed cleanly: all tasks.md items checked off and Code worktree git status is clean.',
            );
          }

          if (sys.includes('label=`spec-verify`')) {
            if (!lastIsToolResult) {
              observedAsyncLabels.push('spec-verify');
              return fauxAssistantMessage(
                [
                  fauxToolCall('report_progress', {
                    stage: 'verifying',
                    summary: 'Running fresh-context Reviewer verification',
                  }),
                  fauxToolCall('bash', { command: 'sim-reviewer --verify' }),
                ],
                { stopReason: 'toolUse' },
              );
            }
            return fauxAssistantMessage(
              [
                'Independent verification passed with 0 Must Fix findings.',
                '',
                '```json',
                JSON.stringify(
                  {
                    passed: true,
                    mustFix: [],
                    notes: [
                      {
                        section: 'code_and_test_quality',
                        summary: 'Verified cursor pagination end-to-end.',
                      },
                    ],
                    notVerifiedBoundaries: [],
                    implicitDecisions: [],
                    scenarioProofs: [
                      {
                        scenario: 'Cursor pagination returns opaque nextCursor token',
                        capability: 'orders/pagination.md',
                        surface: 'cli',
                        command: 'sim-reviewer --verify',
                        observedResult: 'Exited 0 with valid cursor tokens',
                        verified: true,
                      },
                    ],
                    blastRadius: {
                      safetyFact: 'Isolated worktree stays clean with zero regression',
                      proofLevel: 'executed_code',
                      commandOrTest: 'sim-reviewer --verify',
                      result: 'passed',
                    },
                  },
                  null,
                  2,
                ),
                '```',
              ].join('\n'),
            );
          }
        }

        // 2. Orchestrator turns
        // 2a. Post-Gate-2 semantic `spec-sync` for Task 1 (in-place CONSTITUTION.md refinement + archive)
        if (
          sys.includes('Sandbox ceiling stage: `post_gate_2_sync`') &&
          sys.includes(`Active change slug: \`${slugOk}\``)
        ) {
          if (!lastIsToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall('write', {
                  path: 'CONSTITUTION.md',
                  content: [
                    '# Project Constitution',
                    '',
                    '## 1. Tech Stack & Dependency Allowlist',
                    '',
                    '- Node.js 26 LTS and strict TypeScript.',
                    '',
                    '## 2. Architectural & Security Boundaries',
                    '',
                    '- Pagination MUST use opaque base64url cursor tokens capped at 100 rows per page.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: 'specs/orders/pagination.md',
                  content: [
                    '# Order Cursor Pagination',
                    '',
                    '## Purpose & Scope',
                    'Owns cursor-based order pagination.',
                    '',
                    '## Requirements & Scenarios',
                    '',
                    '### Opaque Cursor Pagination',
                    'Order list queries MUST paginate using opaque base64url cursors capped at 100 rows.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: 'OVERVIEW.md',
                  content: [
                    '# Project Overview',
                    '',
                    '## 1. Mission & Positioning',
                    'Export service.',
                    '',
                    '## 3. Capability Map',
                    '',
                    '- [specs/orders/pagination.md](specs/orders/pagination.md): Owns cursor-based order pagination.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('bash', {
                  command: `git mv changes/${slugOk} changes/archive/2026-12-21-${slugOk}`,
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          if (!task1SyncCommitted) {
            task1SyncCommitted = true;
            return fauxAssistantMessage(
              [
                fauxToolCall('bash', { command: 'git add -A' }),
                fauxToolCall('bash', {
                  command: `git commit -m "sync(${slugOk}): merge spec deltas and archive change"`,
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return fauxAssistantMessage(
            `Completed semantic spec-sync for \`${slugOk}\`: refined CONSTITUTION.md pagination rule in-place, updated living specs/orders/pagination.md and OVERVIEW.md Capability Map, and archived to changes/archive/2026-12-21-${slugOk}.`,
          );
        }

        // 2b. Post-Gate-2 semantic `spec-sync` for Task 2 (genuine concurrent contradiction -> pause without archiving!)
        if (
          sys.includes('Sandbox ceiling stage: `post_gate_2_sync`') &&
          sys.includes(`Active change slug: \`${slugConflict}\``)
        ) {
          return fauxAssistantMessage(
            [
              'Paused spec-sync: concurrent change already standardized opaque base64url cursor pagination in CONSTITUTION.md, which contradicts this change attempting to mandate numeric page offsets.',
              '',
              '❓ **Maintainer Arbitration**: Keep opaque cursor pagination or override with numeric offsets?',
              '',
              '```json',
              JSON.stringify({
                contradiction: true,
                reason:
                  'Living CONSTITUTION.md mandates opaque cursor pagination while incoming change requires numeric page offsets.',
              }),
              '```',
            ].join('\n'),
          );
        }

        // 2c. Gate-1 Approved wakeup -> spawn async `spec-apply` Subagent
        if (msgs.includes('Start `spec-apply`') && !msgs.includes('Async Subagent Completed')) {
          if (!lastIsToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall('spawn_subagent', {
                  mode: 'async',
                  readOnly: false,
                  label: 'spec-apply',
                  task: 'Follow workflow/spec-apply/SKILL.md and run sim-coder.',
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return fauxAssistantMessage(
            'Launched background coding Subagent (`spec-apply`); thread remains open for questions.',
          );
        }

        // 2d. Async `spec-apply` completion wakeup -> spawn fresh async `spec-verify` Subagent
        if (
          msgs.includes('label=spec-apply, status=completed') &&
          !msgs.includes('label=spec-verify, status=completed')
        ) {
          if (!lastIsToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall('spawn_subagent', {
                  mode: 'async',
                  readOnly: false,
                  label: 'spec-verify',
                  task: 'Follow workflow/spec-verify/SKILL.md and run fresh sim-reviewer.',
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return fauxAssistantMessage(
            'Coding finished; launched fresh-context verification Subagent (`spec-verify`).',
          );
        }

        // 2e. Async `spec-verify` completion wakeup -> conclude with 0 open questions for Gate-2 dispatch
        if (msgs.includes('label=spec-verify, status=completed')) {
          return fauxAssistantMessage(
            'Fresh-context verification passed with 0 Must Fix; ready for Maintainer Gate-2 approval.',
          );
        }

        // 2f. Initial intake for Task 1 (`slugOk`): write complete change package with ZERO `submit_gate1_review` tool!
        if (sys.includes(`Active change slug: \`${slugOk}\``)) {
          if (!lastIsToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall('write', {
                  path: `changes/${slugOk}/proposal.md`,
                  content: [
                    '# Change Proposal: Switch to Opaque Cursor Pagination',
                    '',
                    '## Why',
                    'Replace legacy numeric offsets with opaque base64url cursor pagination capped at 100 rows.',
                    '',
                    '## Affected Capabilities',
                    '- `orders/pagination.md` (new)',
                    '',
                    '## Out of Scope',
                    '- GraphQL relay edges',
                    '',
                    '## Global Updates',
                    '',
                    '### `CONSTITUTION.md`',
                    '',
                    '#### `## 2. Architectural & Security Boundaries`',
                    '- Pagination MUST use opaque base64url cursor tokens capped at 100 rows per page.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: `changes/${slugOk}/specs/orders/pagination.md`,
                  content: [
                    '# Order Cursor Pagination',
                    '',
                    '## Purpose & Scope',
                    'Owns cursor-based order pagination.',
                    '',
                    '## Requirements & Scenarios',
                    '',
                    '### Opaque Cursor Pagination',
                    'Order list queries MUST paginate using opaque base64url cursors capped at 100 rows.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: `changes/${slugOk}/tasks.md`,
                  content: '- [ ] 1.1 Implement opaque cursor pagination\n',
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return fauxAssistantMessage(
            'Compiled cursor pagination plan (`changes/cursor-pagination/`); ready for Gate-1 Maintainer approval.',
          );
        }

        // 2g. Initial intake for Task 2 (`slugConflict`): write conflicting proposal
        if (sys.includes(`Active change slug: \`${slugConflict}\``)) {
          if (!lastIsToolResult) {
            return fauxAssistantMessage(
              [
                fauxToolCall('write', {
                  path: `changes/${slugConflict}/proposal.md`,
                  content: [
                    '# Change Proposal: Numeric Offset Rule',
                    '',
                    '## Why',
                    'Mandate numeric page offsets.',
                    '',
                    '## Affected Capabilities',
                    '- `orders/offsets.md` (new)',
                    '',
                    '## Out of Scope',
                    '- Cursor tokens',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: `changes/${slugConflict}/specs/orders/offsets.md`,
                  content: [
                    '# Order Offsets',
                    '',
                    '## Purpose & Scope',
                    'Numeric offsets.',
                    '',
                    '## Requirements & Scenarios',
                    '',
                    '### Offset Query',
                    'Queries MUST use numeric page offsets.',
                    '',
                  ].join('\n'),
                }),
                fauxToolCall('write', {
                  path: `changes/${slugConflict}/tasks.md`,
                  content: '- [ ] 1.1 Implement numeric offsets\n',
                }),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return fauxAssistantMessage(
            'Compiled numeric offset change package; ready for Gate-1 review.',
          );
        }

        return fauxAssistantMessage('Acknowledged.');
      }),
    );

    try {
      // 1. Intake Task 1 -> Post-turn canonical disk readiness auto-dispatches Gate 1 with zero `submit_gate1_review` tool!
      await runtime.handleRoutedTurn({
        projectId: 'bot-orch-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_p12_ok',
        rootMessageId: 'om_p12_ok_root',
        messageId: 'om_p12_ok_root',
        senderId: 'ou_member_1',
        senderName: 'Member 1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'cursor-pagination',
        rawText: '@Bot cursor-pagination',
        timestamp: new Date().toISOString(),
      });

      const task1AtGate1 = sb.store.readTaskState('bot-orch-proj', slugOk);
      expect(task1AtGate1.stage).toBe('plan_review');
      expect(task1AtGate1.riskTier).toBe('yellow'); // Global Updates flagged!
      expect(task1AtGate1.gate1DocToken).toBeTruthy();

      // 2. Approve Gate 1 -> Orchestrator wakes -> async `spec-apply` -> completion wakes Orchestrator -> fresh async `spec-verify` -> Gate 2!
      const g1Session = runtime.gate.getActiveApprovalSession('bot-orch-proj', slugOk, 'gate_1')!;
      await g1Session.resolveFromBitable({
        maintainerId: 'ou_maint_lead',
        maintainerName: 'Lead Maintainer',
        decision: 'Approved',
        remark: 'Approved cursor pagination Global Update.',
      });
      await runtime.gate.whenIdle();

      expect(observedAsyncLabels).toEqual(['spec-apply', 'spec-verify']);
      const task1AtGate2 = sb.store.readTaskState('bot-orch-proj', slugOk);
      expect(task1AtGate2.stage).toBe('outcome_review');
      expect(task1AtGate2.gate2DocToken).toBeTruthy();

      // 3. Approve Gate 2 -> Orchestrator wakes in `post_gate_2_sync`, semantically refines CONSTITUTION.md
      //    in-place (zero stale duplicate paragraph!), updates OVERVIEW.md + specs/**, archives via `git mv`,
      //    and SpecFirstMerger verifies `verifyPostSpecSyncIntegrity` and merges BOTH Spec and Code baseBranches!
      const g2Session = runtime.gate.getActiveApprovalSession('bot-orch-proj', slugOk, 'gate_2')!;
      await g2Session.resolveFromBitable({
        maintainerId: 'ou_maint_lead',
        maintainerName: 'Lead Maintainer',
        decision: 'Approved',
      });
      await runtime.gate.whenIdle();

      const task1Merged = sb.store.readTaskState('bot-orch-proj', slugOk);
      expect(runtime.gate.getRecentFailures()).toEqual([]);
      expect(task1Merged.stage).toBe('merged');
      expect(task1Merged.specCommitSha).toBeTruthy();
      expect(task1Merged.codeCommitSha).toBeTruthy();

      const mergedConstitution = await fs.readFile(
        path.join(specRepoPath, 'CONSTITUTION.md'),
        'utf8',
      );
      expect(mergedConstitution).toContain('opaque base64url cursor tokens capped at 100 rows');
      // Old reworded rule MUST be replaced cleanly in-place with ZERO duplicate paragraph append!
      expect(mergedConstitution).not.toContain('legacy numeric page offsets capped at 50 rows');

      const mergedOverview = await fs.readFile(path.join(specRepoPath, 'OVERVIEW.md'), 'utf8');
      expect(mergedOverview).toContain('specs/orders/pagination.md');
      const mergedCode = await fs.readFile(
        path.join(sb.targetRepoPath, 'src', `${slugOk}.ts`),
        'utf8',
      );
      expect(mergedCode).toContain('cursorPaginationEnabled = true');

      // 4. Task 2: Semantic rule contradiction in `post_gate_2_sync` -> leaves `changes/<slug>` unarchived,
      //    blocks merge into `blocked` state, and leaves BOTH `Spec` and `Code` `baseBranch` SHAs untouched!
      await runtime.handleRoutedTurn({
        projectId: 'bot-orch-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_p12_conflict',
        rootMessageId: 'om_p12_conflict_root',
        messageId: 'om_p12_conflict_root',
        senderId: 'ou_member_1',
        senderName: 'Member 1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'conflicting-rule',
        rawText: '@Bot conflicting-rule',
        timestamp: new Date().toISOString(),
      });
      expect(sb.store.readTaskState('bot-orch-proj', slugConflict).stage).toBe('plan_review');

      const g1Conflict = runtime.gate.getActiveApprovalSession(
        'bot-orch-proj',
        slugConflict,
        'gate_1',
      )!;
      await g1Conflict.resolveFromBitable({
        maintainerId: 'ou_maint_lead',
        maintainerName: 'Lead Maintainer',
        decision: 'Approved',
      });
      await runtime.gate.whenIdle();
      expect(sb.store.readTaskState('bot-orch-proj', slugConflict).stage).toBe('outcome_review');

      const specBaseShaBeforeConflict = await getRefSha(specRepoPath, 'refs/heads/develop');
      const codeBaseShaBeforeConflict = await getRefSha(sb.targetRepoPath, 'refs/heads/develop');

      const g2Conflict = runtime.gate.getActiveApprovalSession(
        'bot-orch-proj',
        slugConflict,
        'gate_2',
      )!;
      await g2Conflict.resolveFromBitable({
        maintainerId: 'ou_maint_lead',
        maintainerName: 'Lead Maintainer',
        decision: 'Approved',
      });
      await runtime.gate.whenIdle();

      const blockedConflict = sb.store.readTaskState('bot-orch-proj', slugConflict);
      expect(blockedConflict.stage).toBe('blocked');
      // Active change folder remains unarchived on disk & base branches are 100% untouched!
      await expect(
        fs.access(path.join(blockedConflict.specWorktreePath!, 'changes', slugConflict, 'proposal.md')),
      ).resolves.toBeUndefined();
      expect(await getRefSha(specRepoPath, 'refs/heads/develop')).toBe(specBaseShaBeforeConflict);
      expect(await getRefSha(sb.targetRepoPath, 'refs/heads/develop')).toBe(
        codeBaseShaBeforeConflict,
      );
    } finally {
      await runtime.dispose();
    }
  }, 30_000);
});

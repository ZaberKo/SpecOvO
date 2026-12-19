import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  AgentRuntimeError,
  type LegacySpecBootstrapSkillHook,
} from '../../src/agents/index.js';
import { hasAnyCommits, isGitRepository, runGit } from '../../src/execution/index.js';
import { APPROVAL_CARD_ACTIONS } from '../../src/feishu/cards/index.js';
import {
  INITIALIZATION_TASK_SLUG,
  createSpecovoWorkflowRuntime,
} from '../../src/workflow/index.js';
import {
  createSimulatedCliBashExecutor,
  createWorkflowTestSandbox,
} from './helpers.js';

describe('Task 5.2: Maintainer-Only First-Time @Bot Project Initialization Workflow', () => {
  it('blocks regular Member @Bot mentions politely in-thread before initialization without creating durable sessions or provisioning repositories/Bases/Cloud Docs', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'greenfield-app',
      baseBranch: 'develop',
      initialized: false,
      emptyTargetRepo: true,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_regular'],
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
      const res = await runtime.onboarding.handleMention({
        projectId: 'greenfield-app',
        threadId: 'omt_member_try_1',
        rootMessageId: 'om_member_try_1',
        messageId: 'om_member_try_1',
        senderId: 'ou_member_regular',
        senderName: 'Regular Member',
        text: 'Please add dark mode to the dashboard',
      });

      expect(res.status).toBe('blocked_member');
      expect(res.provisionedWorkspace).toBe(false);
      expect(res.replyText).toContain('Project Maintainer');

      // Polite reply posted in-thread
      expect(sb.feishu.threadReplies).toHaveLength(1);
      expect(sb.feishu.threadReplies[0]?.replyToMessageId).toBe('om_member_try_1');
      expect(sb.feishu.threadReplies[0]?.text).toContain('Project Maintainer');

      // Zero Spec Repo, zero Project Control Base, zero Cloud Docs folders, zero TaskState, zero durable dir
      const specRepoPath = sb.store.paths.specRepoDir('greenfield-app');
      expect(await isGitRepository(specRepoPath)).toBe(false);
      expect(sb.provisioner.getProjectBinding('greenfield-app')).toBeNull();
      expect(sb.feishu.folders.size).toBe(0);
      expect(sb.store.listTaskSlugs('greenfield-app')).toEqual([]);
      await expect(fs.access(sb.store.paths.durableDir('greenfield-app'))).rejects.toThrow();
      expect(sb.store.readProjectConfig('greenfield-app').initialized).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it('provisions Spec Repo, 2-sheet Project Control Base, and Cloud Docs tree on first Maintainer @Bot for an empty Target Code Repo, runs foundational spec-grill, merges baseline spec/, and unlocks daily Member intake', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'greenfield-app',
      baseBranch: 'develop',
      initialized: false,
      emptyTargetRepo: true,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_regular'],
    });

    const initializedNotifications: string[] = [];

    sb.fauxOrch.setResponses([
      fauxAssistantMessage(
        'Starting foundational project interview for `greenfield-app`.\n\n❓ **Core Product Mission**: What internal workflow or user problem will this service own?\n\n➡️ **Recommended**: Define a single focused service boundary so downstream capabilities stay cohesive.',
      ),
      fauxAssistantMessage(
        'Captured mission and Node.js 26 + TypeScript stack constraints; baseline Spec is converged and ready for Gate-1 review.',
      ),
      fauxAssistantMessage(
        'Opened daily feature intake for dark mode preferences.\n\n❓ **Theme Persistence**: Should dark mode preference persist per user profile or browser local storage?\n\n➡️ **Recommended**: Persist in browser local storage first for zero backend schema churn.',
      ),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: createSimulatedCliBashExecutor().bashExecutor,
      onProjectInitialized: (pid) => {
        initializedNotifications.push(pid);
      },
    });

    try {
      // 1. First Maintainer @Bot on empty Target Code Repo -> auto-provisions everything & branches to empty_repo_grill!
      const turn1 = await runtime.onboarding.handleMention({
        projectId: 'greenfield-app',
        threadId: 'omt_init_empty',
        rootMessageId: 'om_init_empty_root',
        messageId: 'om_init_empty_root',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        text: 'Initialize SpecOvO for this new service',
      });

      expect(turn1.status).toBe('interviewing');
      expect(turn1.onboardingMode).toBe('empty_repo_grill');
      expect(turn1.provisionedWorkspace).toBe(true);
      expect(turn1.interviewQuestionCount).toBe(1);

      // Verify Spec Repo, 2-sheet Project Control Base, Cloud Docs folders, and persisted tokens
      const projectAfterProvision = sb.store.readProjectConfig('greenfield-app');
      expect(projectAfterProvision.initialized).toBe(false);
      expect(projectAfterProvision.controlBaseToken).toBeTruthy();
      expect(projectAfterProvision.changesFlowTableId).toBeTruthy();
      expect(projectAfterProvision.projectConfigTableId).toBeTruthy();
      expect(projectAfterProvision.cloudDocsRootToken).toBeTruthy();

      const tables = await sb.bitableApi.listTables(projectAfterProvision.controlBaseToken!);
      expect(tables).toHaveLength(2);

      const mirrorSnap = runtime.gate.getMirror('greenfield-app').getSnapshot();
      expect(mirrorSnap.rootFolderToken).toBe(projectAfterProvision.cloudDocsRootToken);
      expect(mirrorSnap.specsFolderToken).toBeTruthy();
      expect(mirrorSnap.changesFolderToken).toBeTruthy();
      expect(mirrorSnap.archiveFolderToken).toBeTruthy();
      expect(mirrorSnap.documents['OVERVIEW']).toBeTruthy();
      expect(mirrorSnap.documents['CONSTITUTION']).toBeTruthy();

      // Another thread attempted by Maintainer while initialization is active elsewhere is politely redirected
      const concurrentInit = await runtime.onboarding.handleMention({
        projectId: 'greenfield-app',
        threadId: 'omt_other_init_thread',
        rootMessageId: 'om_other_init',
        messageId: 'om_other_init',
        senderId: 'ou_maint_lead',
        text: 'Start second init thread',
      });
      expect(concurrentInit.status).toBe('initialization_in_progress_elsewhere');

      // 2. Maintainer answers the foundational spec-grill question in the initialization thread
      const turn2 = await runtime.onboarding.handleMention({
        projectId: 'greenfield-app',
        threadId: 'omt_init_empty',
        rootMessageId: 'om_init_empty_root',
        messageId: 'om_init_empty_reply_2',
        senderId: 'ou_maint_lead',
        text: 'Internal feature-flag control plane built on Node.js 26 LTS and strict TypeScript.',
      });
      expect(turn2.status).toBe('interviewing');

      // 3. Submit baseline OVERVIEW.md + CONSTITUTION.md for Gate approval
      const sub = await runtime.onboarding.submitBaselineForApproval('greenfield-app', {
        title: 'Foundational Spec for Greenfield App',
        why: 'Establish foundational OVERVIEW.md and CONSTITUTION.md for the feature-flag control plane.',
        overviewSections: {
          missionAndPositioning: 'Internal feature-flag evaluation and rollout control plane.',
          glossary: '- **Flag Rule**: Deterministic percentage or cohort rollout rule.',
        },
        constitutionSections: {
          techStackAndDependencies: '- Node.js 26 LTS, strict TypeScript, pnpm, and vitest.',
          architecturalBoundaries: '- Zero external database daemons in embedded SDK mode.',
        },
      });

      expect(sub.slug).toBe(INITIALIZATION_TASK_SLUG);
      expect(sub.riskTier).toBe('yellow'); // Global Updates require explicit Maintainer confirmation!

      // Tick yellow checker & approve baseline Spec
      const initTask = sb.store.readTaskState('greenfield-app', INITIALIZATION_TASK_SLUG);
      const decisionId = initTask.flaggedDecisions[0]!;

      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_lead', name: 'Lead Maintainer' },
        action: {
          checked: true,
          value: {
            approvalSessionId: sub.approvalSessionId,
            projectId: 'greenfield-app',
            taskSlug: INITIALIZATION_TASK_SLUG,
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
            decisionId,
          },
        },
      });
      const approveRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_lead', name: 'Lead Maintainer' },
        action: {
          value: {
            approvalSessionId: sub.approvalSessionId,
            projectId: 'greenfield-app',
            taskSlug: INITIALIZATION_TASK_SLUG,
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      expect(approveRes.toast?.type).toBe('success');

      await runtime.gate.whenIdle();

      // 4. Verify baseline Spec merged into Spec Repo `develop`, Target Code Repo still 100% empty/unpolluted,
      //    Cloud Docs updated, and `project.initialized` flipped to `true`!
      expect(sb.store.readProjectConfig('greenfield-app').initialized).toBe(true);
      expect(initializedNotifications).toEqual(['greenfield-app']);

      const mergedInitTask = sb.store.readTaskState('greenfield-app', INITIALIZATION_TASK_SLUG);
      expect(mergedInitTask.stage).toBe('merged');
      expect(mergedInitTask.specCommitSha).toBeTruthy();
      expect(mergedInitTask.codeCommitSha).toBeUndefined();

      const specRepoPath = runtime.worktreeManager.getSpecRepoPath('greenfield-app');
      const mergedOverview = await fs.readFile(
        path.join(specRepoPath, 'spec', 'OVERVIEW.md'),
        'utf8',
      );
      const mergedConstitution = await fs.readFile(
        path.join(specRepoPath, 'spec', 'CONSTITUTION.md'),
        'utf8',
      );
      expect(mergedOverview).toContain('feature-flag evaluation and rollout control plane');
      expect(mergedConstitution).toContain('Node.js 26 LTS, strict TypeScript');

      // Empty Target Code Repo remains completely untouched (zero commits, zero files)
      expect(await hasAnyCommits(sb.targetRepoPath)).toBe(false);
      const targetEntries = (await fs.readdir(sb.targetRepoPath)).filter((e) => e !== '.git');
      expect(targetEntries).toEqual([]);

      // 5. Daily regular Member `@Bot` intake is now unlocked!
      await runtime.handleRoutedTurn({
        projectId: 'greenfield-app',
        chatId: 'oc_export_group',
        threadId: 'omt_member_feature_1',
        rootMessageId: 'om_member_feature_1',
        messageId: 'om_member_feature_1',
        senderId: 'ou_member_regular',
        senderName: 'Regular Member',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Add dark mode toggle to settings',
        rawText: '@Bot Add dark mode toggle to settings',
        timestamp: new Date().toISOString(),
      });

      const activeSlugs = sb.store
        .listTaskSlugs('greenfield-app')
        .filter((s) => s !== INITIALIZATION_TASK_SLUG);
      expect(activeSlugs).toHaveLength(1);
      expect(sb.store.readTaskState('greenfield-app', activeSlugs[0]!).stage).toBe('intake');
    } finally {
      await runtime.dispose();
    }
  });

  it('dispatches non-empty Target Code Repo initialization to the pluggable LegacySpecBootstrapSkillHook (probe + 1-question-at-a-time interview), supports inline comment revision on baseline Spec, and merges cleanly', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'legacy-billing',
      baseBranch: 'release',
      initialized: false,
      emptyTargetRepo: false,
      maintainers: ['ou_maint_arch'],
      members: ['ou_member_dev'],
    });

    // Add pre-existing legacy modules in Target Code Repo on `release` branch
    await fs.mkdir(path.join(sb.targetRepoPath, 'src', 'billing'), { recursive: true });
    await fs.writeFile(
      path.join(sb.targetRepoPath, 'src', 'billing', 'invoice.ts'),
      'export function issueInvoice(cents: number): string { return `INV-${cents}`; }\n',
      'utf8',
    );
    await runGit(sb.targetRepoPath, ['add', '.']);
    await runGit(sb.targetRepoPath, ['commit', '-m', 'Pre-existing billing module']);
    const targetFilesBefore = (await runGit(sb.targetRepoPath, ['ls-files'])).stdout;

    const probedRepos: string[] = [];
    let interviewTurn = 0;
    let injectMultiQuestionViolation = false;

    const legacyBootstrapSkill: LegacySpecBootstrapSkillHook = {
      async probeRepository(repoPath) {
        probedRepos.push(repoPath);
        return {
          modules: ['src/export.ts', 'src/billing/invoice.ts'],
          detectedStack: ['TypeScript', 'ESM'],
          entrypoints: ['src/billing/invoice.ts'],
        };
      },
      async handleInterviewTurn(input) {
        if (injectMultiQuestionViolation) {
          return {
            replyText:
              '❓ **Question One**: Should invoices expire?\n\n❓ **Question Two**: Which tax engine runs?',
            converged: false,
          };
        }
        interviewTurn += 1;
        if (interviewTurn === 1) {
          expect(input.probeSummary.modules).toEqual(['src/export.ts', 'src/billing/invoice.ts']);
          return {
            replyText:
              'Probed 2 existing modules (`src/export.ts`, `src/billing/invoice.ts`).\n\n❓ **Invoice Currency Invariant**: Are all invoice amounts strictly denominated in integer minor units (cents)?',
            converged: false,
            updatedGrillMarkdown: '# Legacy Bootstrap Grill\n- Probed billing & export modules.\n',
          };
        }
        return {
          replyText:
            'Confirmed integer minor-unit currency invariant; baseline specification draft is converged.',
          converged: true,
          updatedGrillMarkdown:
            '# Legacy Bootstrap Grill\n- Settled: All invoice amounts use integer cents.\n',
        };
      },
    };

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: createSimulatedCliBashExecutor().bashExecutor,
      legacyBootstrapSkill,
    });

    try {
      // Turn 1: Probes legacy repo & asks strictly 1 question
      const t1 = await runtime.onboarding.handleMention({
        projectId: 'legacy-billing',
        threadId: 'omt_legacy_init',
        rootMessageId: 'om_legacy_root',
        messageId: 'om_legacy_root',
        senderId: 'ou_maint_arch',
        senderName: 'Chief Architect',
        text: 'Bootstrap SpecOvO on our legacy billing repo',
      });

      expect(t1.status).toBe('interviewing');
      expect(t1.onboardingMode).toBe('legacy_bootstrap');
      expect(t1.provisionedWorkspace).toBe(true);
      expect(t1.interviewQuestionCount).toBe(1);
      expect(probedRepos).toEqual([sb.targetRepoPath]);

      // Verify grill.md was written inside the initialization Spec worktree (never Target Code Repo!)
      const initSpecWt = sb.store.readTaskState(
        'legacy-billing',
        INITIALIZATION_TASK_SLUG,
      ).specWorktreePath!;
      const grillOnDisk = await fs.readFile(path.join(initSpecWt, 'spec', 'grill.md'), 'utf8');
      expect(grillOnDisk).toContain('Probed billing & export modules');

      // Verify 1-question-at-a-time invariant rejects multi-question bootstrap turns
      injectMultiQuestionViolation = true;
      await expect(
        runtime.onboarding.handleMention({
          projectId: 'legacy-billing',
          threadId: 'omt_legacy_init',
          rootMessageId: 'om_legacy_root',
          messageId: 'om_legacy_bad_turn',
          senderId: 'ou_maint_arch',
          text: 'Yes, integer cents.',
        }),
      ).rejects.toBeInstanceOf(AgentRuntimeError);
      injectMultiQuestionViolation = false;

      // Turn 2: Converges cleanly
      const t2 = await runtime.onboarding.handleMention({
        projectId: 'legacy-billing',
        threadId: 'omt_legacy_init',
        rootMessageId: 'om_legacy_root',
        messageId: 'om_legacy_turn_2',
        senderId: 'ou_maint_arch',
        text: 'Yes, strictly integer cents.',
      });
      expect(t2.interviewQuestionCount).toBe(0);

      // Submit baseline OVERVIEW.md + CONSTITUTION.md + initial `billing/invoice.md` capability spec
      const round1 = await runtime.onboarding.submitBaselineForApproval('legacy-billing', {
        title: 'Bootstrap Legacy Billing Baseline Spec',
        why: 'Capture authoritative baseline OVERVIEW, CONSTITUTION, and invoice capability spec.',
        overviewSections: {
          missionAndPositioning: 'Legacy billing and CSV reconciliation service.',
        },
        constitutionSections: {
          techStackAndDependencies: '- Strict TypeScript ESM on Node.js 26 LTS.',
        },
        capabilities: {
          'billing/invoice.md': [
            '# Invoice Issuance',
            '',
            '## Purpose & Scope',
            'Owns invoice identifier formatting and minor-unit amounts.',
            '',
            '## Requirements & Scenarios',
            '',
            '### Minor Unit Amounts',
            'Invoice totals MUST be positive integer cents.',
            '',
          ].join('\n'),
        },
      });
      expect(round1.round).toBe(1);

      // Maintainer leaves an inline comment on Round 1 of the baseline Spec before approving Round 2!
      const changeDir = path.join(initSpecWt, 'spec', 'changes', INITIALIZATION_TASK_SLUG);
      sb.feishu.seedDocComments(round1.reviewDocId, [
        {
          commentId: 'cmt_legacy_1',
          userId: 'ou_maint_arch',
          isWhole: false,
          isSolved: false,
          quote: 'Invoice totals MUST be positive integer cents.',
          replies: [
            {
              replyId: 'r_leg_1',
              text: 'Allow zero-cent complimentary invoices (`>= 0` integer cents).',
            },
          ],
        },
      ]);

      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: path.join(changeDir, 'specs', 'billing', 'invoice.md'),
              content: [
                '# Invoice Issuance',
                '',
                '## Purpose & Scope',
                'Owns invoice identifier formatting and minor-unit amounts.',
                '',
                '## Requirements & Scenarios',
                '',
                '### Minor Unit Amounts',
                'Invoice totals MUST be non-negative integer cents (`>= 0`).',
                '',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage(
          'RESOLVED cmt_legacy_1: Updated Minor Unit Amounts to allow non-negative integer cents (`>= 0`).',
        ),
      ]);

      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_arch', name: 'Chief Architect' },
        action: {
          value: {
            approvalSessionId: round1.approvalSessionId,
            projectId: 'legacy-billing',
            taskSlug: INITIALIZATION_TASK_SLUG,
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES,
          },
        },
      });
      await runtime.gate.whenIdle();

      const afterRev = sb.store.readTaskState('legacy-billing', INITIALIZATION_TASK_SLUG);
      expect(afterRev.stage).toBe('plan_review');
      expect(afterRev.revisionRound).toBe(2);
      expect(sb.feishu.solvedCommentIds.some((s) => s.commentId === 'cmt_legacy_1')).toBe(true);

      // Approve Round 2 via Bitable confirmation remark -> merges baseline Spec & flips `initialized: true`!
      await runtime.gate
        .getActiveApprovalSession('legacy-billing', INITIALIZATION_TASK_SLUG, 'gate_1')!
        .resolveFromBitable({
          maintainerId: 'ou_maint_arch',
          maintainerName: 'Chief Architect',
          decision: 'Approved',
          remark: 'Approved baseline OVERVIEW, CONSTITUTION, and non-negative invoice spec.',
        });
      await runtime.gate.whenIdle();

      expect(sb.store.readProjectConfig('legacy-billing').initialized).toBe(true);

      const specRepoPath = runtime.worktreeManager.getSpecRepoPath('legacy-billing');
      const livingInvoiceSpec = await fs.readFile(
        path.join(specRepoPath, 'spec', 'specs', 'billing', 'invoice.md'),
        'utf8',
      );
      expect(livingInvoiceSpec).toContain('non-negative integer cents (`>= 0`)');

      // Target Code Repo remains 100% unpolluted on `release`
      const targetFilesAfter = (await runGit(sb.targetRepoPath, ['ls-files'])).stdout;
      expect(targetFilesAfter).toBe(targetFilesBefore);
      const targetStatus = await runGit(sb.targetRepoPath, ['status', '--porcelain']);
      expect(targetStatus.stdout.trim()).toBe('');

      // Cloud Docs mirrored living OVERVIEW, CONSTITUTION, and `specs/billing/invoice`!
      const mirrorDocs = runtime.gate.getMirror('legacy-billing').getSnapshot().documents;
      expect(mirrorDocs['OVERVIEW']).toBeTruthy();
      expect(mirrorDocs['CONSTITUTION']).toBeTruthy();
      expect(mirrorDocs['specs/billing/invoice']).toBeTruthy();
    } finally {
      await runtime.dispose();
    }
  });
});

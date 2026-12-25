import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  BwrapSandbox,
  SingleWorktreeManager,
  evaluateMountTableAccess,
  runGit,
} from '../../src/execution/index.js';
import { DocxBlockType } from '../../src/feishu/types.js';
import { createSpecovoWorkflowRuntime } from '../../src/workflow/index.js';
import {
  createWorkflowTestSandbox,
  writeChangeFilesInWorktree,
} from './helpers.js';

// Minimal valid 1x1 PNG header/bytes for real screenshot upload verification
const TINY_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Single-Worktree Per-Project Sandbox, Surviving Proof Artifacts & ReviewSubmission Screenshot Upload', () => {
  it('mounts project repo, MEMORY.md, worktrees/<slug>/, and artifacts/<slug>/ writable while mounting project metadata/durable read-only and masking sibling projects', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'sandbox-proof-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    const manager = new SingleWorktreeManager({ store: sb.store });
    const project = sb.store.readProjectConfig('sandbox-proof-proj');
    const prov = await manager.provisionWorktree({
      project,
      slug: 'verify-export',
    });
    expect(prov.worktreePath).toBe(sb.store.paths.worktreeDir('sandbox-proof-proj', 'verify-export'));
    expect(prov.artifactsPath).toBe(
      sb.store.paths.workflowArtifactsDir('sandbox-proof-proj', 'verify-export'),
    );

    const nowIso = new Date().toISOString();
    const task = sb.store.writeWorkflowState({
      slug: 'verify-export',
      project: 'sandbox-proof-proj',
      threadId: 'omt_verify_1',
      requesterId: 'ou_member_1',
      stage: 'coding',
      branch: prov.branch,
      codeBaseRef: prov.baseRef,
      codeBaseSha: prov.baseCommitSha,
      ...(prov.targetBranch ? { codeTargetBranch: prov.targetBranch } : {}),
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const bwrap = new BwrapSandbox();
    const spec = await bwrap.buildCommandSpec({
      specovoHome: sb.store.homeDir,
      project,
      task,
      command: 'true',
    });

    // Writable inside project boundary: worktree, artifacts, MEMORY.md, and repoPath
    const ownArtifactAccess = evaluateMountTableAccess(
      spec,
      path.join(prov.artifactsPath, 'shot.png'),
    );
    expect(ownArtifactAccess.visible).toBe(true);
    expect(ownArtifactAccess.writable).toBe(true);

    const ownWorktreeAccess = evaluateMountTableAccess(
      spec,
      path.join(prov.worktreePath, 'spec', 'OVERVIEW.md'),
    );
    expect(ownWorktreeAccess.visible).toBe(true);
    expect(ownWorktreeAccess.writable).toBe(true);

    // Read-only overlays: project.jsonc, state/, durable/
    const projectJsonAccess = evaluateMountTableAccess(
      spec,
      sb.store.paths.projectConfigPath('sandbox-proof-proj'),
    );
    expect(projectJsonAccess.visible).toBe(true);
    expect(projectJsonAccess.writable).toBe(false);

    const durableAccess = evaluateMountTableAccess(
      spec,
      path.join(sb.store.paths.durableDir('sandbox-proof-proj'), 'session', 'main.jsonl'),
    );
    expect(durableAccess.visible).toBe(true);
    expect(durableAccess.writable).toBe(false);

    // Global secrets & sibling projects are masked
    const dotEnvAccess = evaluateMountTableAccess(spec, sb.store.paths.dotEnvPath);
    expect(dotEnvAccess.visible).toBe(false);
    const siblingProjectAccess = evaluateMountTableAccess(
      spec,
      sb.store.paths.projectConfigPath('other-secret-project'),
    );
    expect(siblingProjectAccess.visible).toBe(false);
  }, 20_000);

  it('publishes acceptance ReviewSubmission JSON with surviving screenshots from artifacts/<slug>/, rejects traversal/symlink escapes, and keeps worktree git status 100% clean', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'verify-gate2-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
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
        projectId: 'verify-gate2-proj',
        slug: 'verify-csv',
        threadId: 'omt_verify_g2',
        rootMessageId: 'om_verify_g2',
        requesterId: 'ou_member_1',
      });

      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'verify-gate2-proj',
        'verify-csv',
      );
      const artifactsDir = runtime.worktreeManager.getArtifactsPath(
        'verify-gate2-proj',
        'verify-csv',
      );

      await writeChangeFilesInWorktree({
        worktreePath,
        slug: 'verify-csv',
        proposalMd: '# Change Proposal: Verify CSV Export\n\n## Why\nAdd deterministic CSV export CLI.\n',
        tasksMd: '- [x] 1.1 Implement formatCsv and behavioral verification\n',
        deltaSpecs: {
          'export/csv.md': '# CSV Export\n\n### UTF-8 Row Formatting\nCLI export SHALL emit comma-delimited UTF-8 rows.\n',
        },
      });
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', 'verify-csv: commit spec and code']);

      // Valid screenshot inside `projects/<project>/artifacts/<slug>/`
      const validShotPath = path.join(artifactsDir, 'csv-preview.png');
      await fs.writeFile(validShotPath, TINY_PNG_BYTES);

      // Submit validated ReviewSubmission JSON (`phase: "acceptance"`)
      const submitted = await runtime.gate.submitApprovalFromJson({
        projectId: 'verify-gate2-proj',
        slug: 'verify-csv',
        phase: 'acceptance',
        replyToMessageId: 'om_verify_g2',
        submission: {
          title: 'Verify CSV Export',
          goal: 'Verified UTF-8 CSV export CLI with live preview screenshot.',
          outOfScope: ['Parquet binary export'],
          items: [
            {
              id: 'csv_cli_proof',
              tier: 'green',
              takeaway: 'CLI CSV export writes UTF-8 rows and preserves quoting',
              key: 'Executed live node CLI against sample JSON and captured preview screenshot.',
              full: 'Command: node export-cli.js --input sample.json\nExited 0 with 2 formatted rows.',
              sourcePath: 'spec/specs/export/csv.md',
              ioSampleCode: '$ node export-cli.js --input sample.json\nid,name\n1,Alice',
              screenshots: [{ filePath: 'csv-preview.png', caption: 'Rendered CSV preview' }],
            },
            {
              id: 'blast_radius_unproven',
              tier: 'yellow',
              takeaway: 'Confirm multi-worker streaming backpressure was not stress-harnessed',
              key: 'Single-process replay passed; multi-worker race remains unverified locally.',
              full: 'Not verified: concurrent multi-worker backpressure under 10k rows/s.',
              sourcePath: 'spec/changes/verify-csv/proposal.md',
            },
          ],
        },
      });

      const state = sb.store.readWorkflowState('verify-gate2-proj', 'verify-csv');
      expect(state.stage).toBe('outcome_review');
      expect(state.riskTier).toBe('yellow');
      expect(state.flaggedDecisions).toEqual(['blast_radius_unproven']);
      expect(state.approvalCardId).toBe(submitted.approvalCardId);
      expect(state.acceptanceDocToken).toBe(submitted.reviewDocToken);

      // Worktree git status stays 100% clean because screenshot lives in sibling artifacts/<slug>/!
      const worktreeStatus = await runGit(worktreePath, ['status', '--porcelain']);
      expect(worktreeStatus.stdout.trim()).toBe('');

      // Review Cloud Doc uploaded the verified PNG screenshot cleanly
      const plainText = sb.feishu.extractDocPlainText(submitted.reviewDocToken);
      expect(plainText).toContain('CLI CSV export writes UTF-8 rows');
      expect(plainText).toContain('node export-cli.js --input sample.json');
      expect(plainText).toContain('Confirm multi-worker streaming backpressure');

      const doc = sb.feishu.docs.get(submitted.reviewDocToken)!;
      const imageBlocks = doc.blocks.filter((b) => b.block_type === DocxBlockType.Image);
      expect(imageBlocks).toHaveLength(1);
      expect(imageBlocks[0]!.image?.token).toBe('img_tok_1');
      expect(sb.feishu.uploadedMedia).toHaveLength(1);
      expect(sb.feishu.uploadedMedia[0]!.fileName).toMatch(/^screenshot-[0-9a-f-]+\.png$/);

      // Reject path-traversal screenshot pointing outside artifacts & /tmp (e.g. `../../../config.jsonc`)
      const outsideSecretPng = path.join(sb.store.homeDir, 'escape-shot.png');
      await fs.writeFile(outsideSecretPng, TINY_PNG_BYTES);
      await expect(
        runtime.gate.submitApprovalFromJson({
          projectId: 'verify-gate2-proj',
          slug: 'verify-csv',
          phase: 'acceptance',
          submission: {
            title: 'Escape Attempt',
            goal: 'Should reject out-of-boundary screenshot.',
            items: [
              {
                id: 'bad_shot',
                tier: 'green',
                takeaway: 'Bad screenshot path',
                key: 'Attempts to escape artifacts directory.',
                full: 'Should fail closed.',
                screenshots: [outsideSecretPng],
              },
            ],
          },
        }),
      ).rejects.toThrow(/escapes allowed sandbox directory/);
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('transitions Apply -> Verify explicitly via setWorkflowStage and delivers fresh Subagent verification Mailbox findings on the same single card without regex stage-guessing', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'verify-mailbox-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    sb.store.writeProjectOverrideConfig('verify-mailbox-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    let releaseAuditorBash!: () => void;
    const auditorBashGate = new Promise<void>((resolve) => {
      releaseAuditorBash = resolve;
    });

    const seenMailboxWakeInputs: string[] = [];
    sb.fauxOrch.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('subagent_spawn', {
            description: 'Independent QA check',
            task: 'Run smoke checks and verify tasks.md.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Launched independent QA subagent.'),
      (ctx) => {
        seenMailboxWakeInputs.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage('Verification passed with 0 Must Fix.');
      },
    ]);

    sb.fauxAuditor.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'echo qa-smoke-ok' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('QA verdict: 0 Must Fix; all acceptance criteria verified.'),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async () => {
        await auditorBashGate;
        return { exitCode: 0, stdout: 'qa-smoke-ok', stderr: '' };
      },
    });

    try {
      await runtime.gate.startWorkflowIntake({
        projectId: 'verify-mailbox-proj',
        slug: 'verify-mailbox-wf',
        threadId: 'omt_verify_mb_1',
        rootMessageId: 'om_verify_mb_1',
        requesterId: 'ou_member_1',
      });

      const worktreePath = runtime.worktreeManager.getWorktreePath(
        'verify-mailbox-proj',
        'verify-mailbox-wf',
      );
      await writeChangeFilesInWorktree({
        worktreePath,
        slug: 'verify-mailbox-wf',
        proposalMd: '# Proposal\n\nVerify mailbox wakeup.\n',
        tasksMd: '- [x] 1.1 Implement feature\n- [x] 1.2 Add unit test\n',
      });

      // Explicit stage transition to `verifying` (no regex guessing!)
      await runtime.gate.setWorkflowStage({
        projectId: 'verify-mailbox-proj',
        senderId: 'ou_member_1',
        threadId: 'omt_verify_mb_1',
        rootMessageId: 'om_verify_mb_1',
        stageVerb: 'verify',
        note: 'Independent verification in progress',
      });
      const verifyingState = sb.store.readWorkflowState('verify-mailbox-proj', 'verify-mailbox-wf');
      expect(verifyingState.stage).toBe('verifying');
      expect(JSON.stringify(sb.feishu.cards.get(verifyingState.progressCardId!))).toContain(
        'Apply (2/2 tasks)',
      );

      const repliesBefore = sb.feishu.threadReplies.filter((r) => Boolean(r.cardId)).length;
      await runtime.handleRoutedTurn({
        projectId: 'verify-mailbox-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_verify_mb_1',
        rootMessageId: 'om_verify_mb_1',
        messageId: 'om_verify_mb_2',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: false,
        isInitialization: false,
        text: 'Run verification now',
        rawText: 'Run verification now',
        timestamp: new Date().toISOString(),
      });
      releaseAuditorBash();
      await runtime.gate.whenIdle();

      const streamingCards = sb.feishu.threadReplies
        .slice(repliesBefore)
        .filter((r) => Boolean(r.cardId));
      expect(streamingCards).toHaveLength(1);
      expect(seenMailboxWakeInputs).toHaveLength(1);
      expect(seenMailboxWakeInputs[0]).toContain('QA verdict: 0 Must Fix');
      // Stage remains explicitly `verifying` (not mutated by brittle regex guesses!)
      expect(sb.store.readWorkflowState('verify-mailbox-proj', 'verify-mailbox-wf').stage).toBe(
        'verifying',
      );
    } finally {
      await runtime.dispose();
    }
  }, 20_000);
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildExternalCliInvocation,
  resolveExecutionSlots,
} from '../../src/agents/index.js';
import {
  BwrapSandbox,
  DualWorktreeManager,
  evaluateMountTableAccess,
  runGit,
} from '../../src/execution/index.js';
import { APPROVAL_CARD_ACTIONS } from '../../src/feishu/cards/index.js';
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

describe('Task 8.3: spec-verify Surviving Proof Artifacts, Blast-Radius Proofs & Gate-2 Cloud Docs', () => {
  it('mounts task-scoped worktrees/<slug>/artifacts writable only in post_gate_1 while keeping sibling artifacts masked and target repos unpolluted', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'sandbox-proof-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    const manager = new DualWorktreeManager({ store: sb.store });
    await manager.ensureSpecRepo(sb.store.readProjectConfig('sandbox-proof-proj'));

    const specProv = await manager.provisionSpecWorktree({
      project: sb.store.readProjectConfig('sandbox-proof-proj'),
      slug: 'verify-export',
    });
    const siblingProv = await manager.provisionSpecWorktree({
      project: sb.store.readProjectConfig('sandbox-proof-proj'),
      slug: 'sibling-task',
    });
    expect(siblingProv.worktreePath).toBeTruthy();

    const nowIso = new Date().toISOString();
    const preGateTask = sb.store.writeTaskState({
      slug: 'verify-export',
      projectId: 'sandbox-proof-proj',
      threadId: 'omt_verify_1',
      requesterId: 'ou_member_1',
      stage: 'intake',
      specBranch: specProv.branch,
      specWorktreePath: specProv.worktreePath,
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const bwrap = new BwrapSandbox();
    const taskArtifactsDir = manager.getTaskArtifactsPath('sandbox-proof-proj', 'verify-export');
    const siblingArtifactsDir = manager.getTaskArtifactsPath('sandbox-proof-proj', 'sibling-task');

    // 1. Pre-Gate-1: artifacts directory is NOT mounted writable
    const preSpec = await bwrap.buildCommandSpec({
      specovoHome: sb.store.homeDir,
      project: sb.store.readProjectConfig('sandbox-proof-proj'),
      task: preGateTask,
      stage: 'pre_gate_1',
      command: 'true',
    });
    const preArtifactsAccess = evaluateMountTableAccess(
      preSpec,
      path.join(taskArtifactsDir, 'shot.png'),
    );
    expect(preArtifactsAccess.visible).toBe(false);

    // 2. Post-Gate-1 (after verified Maintainer approval): task artifacts dir IS writable, sibling remains invisible
    const approvedTask = sb.store.updateTaskState('sandbox-proof-proj', 'verify-export', (cur) => ({
      ...cur,
      stage: 'coding',
      approvalState: {
        gate1: {
          status: 'approved',
          approved: true,
          approvedBy: 'ou_maint_1',
          approvedAt: nowIso,
          decidedAt: nowIso,
        },
      },
    }));
    const codeProv = await manager.provisionCodeWorktree({
      project: sb.store.readProjectConfig('sandbox-proof-proj'),
      task: approvedTask,
      maintainerId: 'ou_maint_1',
    });
    const postGateTask = sb.store.updateTaskState('sandbox-proof-proj', 'verify-export', (cur) => ({
      ...cur,
      codeBranch: codeProv.branch,
      codeWorktreePath: codeProv.worktreePath,
    }));

    const postSpec = await bwrap.buildCommandSpec({
      specovoHome: sb.store.homeDir,
      project: sb.store.readProjectConfig('sandbox-proof-proj'),
      task: postGateTask,
      stage: 'post_gate_1',
      maintainerId: 'ou_maint_1',
      command: 'true',
    });

    const ownArtifactAccess = evaluateMountTableAccess(
      postSpec,
      path.join(taskArtifactsDir, 'shot.png'),
    );
    expect(ownArtifactAccess.visible).toBe(true);
    expect(ownArtifactAccess.writable).toBe(true);

    const siblingArtifactAccess = evaluateMountTableAccess(
      postSpec,
      path.join(siblingArtifactsDir, 'shot.png'),
    );
    expect(siblingArtifactAccess.visible).toBe(false);

    // 3. CLI slot invocations pass `--add-dir <artifactsDir>` and `SPECOVO_PROOF_ARTIFACTS_DIR`
    const slots = resolveExecutionSlots(
      sb.store.readGlobalConfig(),
      sb.store.readProjectConfig('sandbox-proof-proj'),
    );
    const reviewerCli = buildExternalCliInvocation({
      resolvedSlot: slots.reviewer,
      prompt: 'Run spec-verify',
      codeWorktreePath: codeProv.worktreePath,
      specWorktreePath: specProv.worktreePath,
      changeSlug: 'verify-export',
      specovoHome: sb.store.homeDir,
      projectId: 'sandbox-proof-proj',
    });
    expect(reviewerCli.argv).toContain(taskArtifactsDir);
    expect(reviewerCli.env.SPECOVO_PROOF_ARTIFACTS_DIR).toBe(taskArtifactsDir);
  });

  it('renders structured scenarioProofs, surviving screenshots (rejecting out-of-boundary traversal paths), and unproven blastRadius yellow checkboxes in Gate-2 review', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'verify-gate2-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });

    // External secret file outside task artifacts dir that must NEVER be uploaded even if listed in artifactPaths
    const outsidePngPath = path.join(os.tmpdir(), `outside-traversal-${Date.now()}.png`);
    await fs.writeFile(outsidePngPath, TINY_PNG_BYTES);

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
      bashExecutor: async (req) => {
        if (req.command.includes('Execute spec-apply for approved change')) {
          // Coder implements feature & checks off tasks.md
          await fs.writeFile(
            path.join(req.codeWorktreePath!, 'export.js'),
            'export const formatCsv = (rows) => rows.map((r) => r.join(",")).join("\\n");\n',
            'utf8',
          );
          await runGit(req.codeWorktreePath!, ['add', 'export.js']);
          await runGit(req.codeWorktreePath!, ['commit', '-m', 'verify-csv: implement formatCsv']);

          await fs.writeFile(
            path.join(req.specWorktreePath!, 'spec', 'changes', 'verify-csv', 'tasks.md'),
            '- [x] 1.1 Implement formatCsv and behavioral verification\n',
            'utf8',
          );
          return { exitCode: 0, stdout: 'Coder completed tasks.md.\n', stderr: '' };
        }

        if (req.command.includes('Perform an independent, fresh-context Gate-2 verification')) {
          // Reviewer captures a real surviving screenshot inside SPECOVO_PROOF_ARTIFACTS_DIR
          const artifactsDir = req.env?.SPECOVO_PROOF_ARTIFACTS_DIR;
          expect(artifactsDir).toBeTruthy();
          await fs.mkdir(artifactsDir!, { recursive: true });
          const validShotPath = path.join(artifactsDir!, 'csv-preview.png');
          await fs.writeFile(validShotPath, TINY_PNG_BYTES);
          const symlinkEscapePath = path.join(artifactsDir!, 'symlink-escape.png');
          await fs.symlink(outsidePngPath, symlinkEscapePath);

          const reportJson = {
            mustFix: [],
            notes: [{ section: 'code_and_test_quality', summary: 'Clean behavioral assertions; zero mocks.' }],
            scenarioProofs: [
              {
                scenario: 'CLI CSV export writes UTF-8 rows and preserves quoting',
                capability: 'export/csv.md',
                surface: 'cli',
                command: 'node export-cli.js --input sample.json',
                observedResult: 'Exited 0 with 2 formatted CSV rows and surviving preview capture.',
                ioSample: '$ node export-cli.js --input sample.json\nid,name\n1,Alice',
                artifactPaths: [
                  'csv-preview.png',
                  'symlink-escape.png',
                  outsidePngPath,
                  '../../../config.jsonc',
                ],
                verified: true,
              },
            ],
            blastRadius: {
              safetyFact: 'Concurrent streaming readers do not mutate shared row buffers across chunks',
              proofLevel: 'unproven',
              result: 'Single-process replay passed; multi-worker backpressure race not yet stress-harnessed.',
            },
            notVerifiedBoundaries: [],
            implicitDecisions: [],
          };
          return {
            exitCode: 0,
            stdout: `\`\`\`json\n${JSON.stringify(reportJson, null, 2)}\n\`\`\`\n`,
            stderr: '',
          };
        }

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    try {
      const task = await runtime.gate.startTaskIntake({
        projectId: 'verify-gate2-proj',
        slug: 'verify-csv',
        threadId: 'omt_verify_g2',
        rootMessageId: 'om_verify_g2',
        requesterId: 'ou_member_1',
      });

      await writeChangeFilesInWorktree({
        specWorktreePath: task.specWorktreePath!,
        slug: 'verify-csv',
        proposalMd: [
          '# Change Proposal: Verify CSV Export',
          '',
          '## Why',
          'Add deterministic CSV export CLI.',
          '',
          '## Affected Capabilities',
          '- `export/csv.md` (new)',
          '',
          '## Out of Scope',
          '- Parquet binary export',
          '',
        ].join('\n'),
        tasksMd: '- [ ] 1.1 Implement formatCsv and behavioral verification\n',
        deltaSpecs: {
          'export/csv.md': [
            '# CSV Export',
            '',
            '## Purpose & Scope',
            'Formats tabular rows as UTF-8 CSV.',
            '',
            '## Requirements & Scenarios',
            '',
            '### UTF-8 Row Formatting',
            'CLI export SHALL emit comma-delimited UTF-8 rows.',
            '',
          ].join('\n'),
        },
      });

      const g1 = await runtime.gate.submitGate1ForReview('verify-csv' === task.slug ? 'verify-gate2-proj' : '', 'verify-csv');
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_1', name: 'Maintainer One' },
        action: {
          value: {
            approvalSessionId: g1.approvalSessionId,
            projectId: 'verify-gate2-proj',
            taskSlug: 'verify-csv',
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      const afterApply = sb.store.readTaskState('verify-gate2-proj', 'verify-csv');
      expect(afterApply.stage).toBe('outcome_review');
      // Unproven blast-radius safety invariant automatically escalated Gate 2 to `yellow` with a checkbox!
      expect(afterApply.riskTier).toBe('yellow');
      expect(afterApply.flaggedDecisions.length).toBe(1);

      // Code worktree git status stays 100% clean (screenshot stayed in worktrees/<slug>/artifacts/)
      const codeStatus = await runGit(afterApply.codeWorktreePath!, ['status', '--porcelain']);
      expect(codeStatus.stdout.trim()).toBe('');

      // Gate-2 Cloud Doc contains the per-scenario L1 outcome heading, L3 I/O code block, blast-radius item,
      // and uploaded ONLY the in-boundary `csv-preview.png` (rejecting outsidePngPath & ../../../config.jsonc)!
      const gate2DocId = afterApply.gate2DocToken!;
      expect(gate2DocId).toBeTruthy();
      const plainText = sb.feishu.extractDocPlainText(gate2DocId);
      expect(plainText).toContain('Verified [CLI] CLI CSV export writes UTF-8 rows');
      expect(plainText).toContain('node export-cli.js --input sample.json');
      expect(plainText).toContain('Blast-radius safety invariant requires confirmation (unproven)');

      const gate2Doc = sb.feishu.docs.get(gate2DocId)!;
      const imageBlocks = gate2Doc.blocks.filter((b) => b.block_type === DocxBlockType.Image);
      expect(imageBlocks.length).toBe(1);
      expect(imageBlocks[0]!.image?.token).toBe('img_tok_1');
      expect(sb.feishu.uploadedMedia.length).toBe(1);
      expect(sb.feishu.uploadedMedia[0]!.fileName).toMatch(/^screenshot-[0-9a-f-]+\.png$/);
      expect(sb.feishu.uploadedMedia[0]!.size).toBe(TINY_PNG_BYTES.length);
    } finally {
      await runtime.dispose();
    }
  });
});

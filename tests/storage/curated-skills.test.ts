import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCoderCliPrompt,
  buildLegacyBootstrapPromptSection,
  buildOrchestratorSystemPrompt,
  buildReviewerCliPrompt,
} from '../../src/agents/index.js';
import {
  BwrapSandbox,
  DualWorktreeManager,
  isHostNamespaceSeccompBlocked,
  runGit,
} from '../../src/execution/index.js';
import {
  CURATED_SKILLS,
  CURATED_SKILL_NAMES,
  SpecovoStore,
  resolveCuratedSkillFilePath,
} from '../../src/storage/index.js';

describe('Task 9.4: Curated 7-Skill Verification Suite, Sandbox Mounts & Commit-Timing Prompts', () => {
  it('stages all 7 zero-conflict pure-Markdown skills into SPECOVO_HOME/skills/ and keeps .agents/skills/spec-verify/SKILL.md aligned', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    expect(CURATED_SKILL_NAMES).toEqual([
      'spec-verify',
      'create-verification-skill',
      'maintain-verification-skill',
      'blast-radius',
      'benchmark-checklist',
      'tdd',
      'fix-root-causes-and-clean',
    ]);

    for (const skillName of CURATED_SKILL_NAMES) {
      const stagedPath = resolveCuratedSkillFilePath(store.paths, skillName);
      const stagedContent = await fs.readFile(stagedPath, 'utf8');
      expect(stagedContent).toBe(CURATED_SKILLS[skillName]);
      expect(stagedContent).toMatch(/^---\nname:\s+/);

      // Zero philosophical or external workflow conflicts
      expect(stagedContent.toLowerCase()).not.toContain('poteto-mode');
      expect(stagedContent.toLowerCase()).not.toContain('never-block-on-the-human');
      expect(stagedContent.toLowerCase()).not.toContain('gh pr ');
    }

    // Verify key behavioral rules across the 7 curated skills
    expect(CURATED_SKILLS['spec-verify']).toContain('Run-Proven Findings Rule');
    expect(CURATED_SKILLS['spec-verify']).toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(CURATED_SKILLS['spec-verify']).toContain('/tmp/<slug>-verify-$RUN_ID');

    expect(CURATED_SKILLS['create-verification-skill']).toContain('.agents/skills/verify-<app>/');
    expect(CURATED_SKILLS['create-verification-skill']).toContain(
      'committed directly inside the target project repository',
    );
    expect(CURATED_SKILLS['maintain-verification-skill']).toContain('Never Paper Over Regressions');

    expect(CURATED_SKILLS['tdd']).toContain('DO NOT USE `tdd` WHEN');
    expect(CURATED_SKILLS['tdd']).toContain('0-to-1 greenfield');
    expect(CURATED_SKILLS['tdd']).toContain('Localized Target');

    expect(CURATED_SKILLS['blast-radius']).toContain('live_app');
    expect(CURATED_SKILLS['blast-radius']).toContain('executed_code');
    expect(CURATED_SKILLS['benchmark-checklist']).toContain('Explain the Number');
    expect(CURATED_SKILLS['fix-root-causes-and-clean']).toContain('unslop');
    expect(CURATED_SKILLS['fix-root-causes-and-clean']).toContain(
      'Bot-Only Spec Authority & Incremental Steer',
    );
    expect(CURATED_SKILLS['maintain-verification-skill']).toContain(
      'live-steered or Gate-2 rework revisions',
    );
    expect(CURATED_SKILLS['spec-verify']).toContain(
      '`Orchestrator`-committed `specs/**` or `proposal.md`',
    );
  });

  it('mounts SPECOVO_HOME/skills/ read-only inside outer bwrap across post_gate_1 and read_only stages', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-bwrap-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const targetRepo = path.join(tmpRoot, 'target-repo');
    await fs.mkdir(targetRepo, { recursive: true });
    await runGit(targetRepo, ['init', '--initial-branch=main']);
    await runGit(targetRepo, ['config', 'user.name', 'Test']);
    await runGit(targetRepo, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(targetRepo, 'README.md'), '# Target App\n', 'utf8');
    await runGit(targetRepo, ['add', 'README.md']);
    await runGit(targetRepo, ['commit', '-m', 'init']);

    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    store.writeProjectConfig({
      id: 'proj-skills',
      repoPath: targetRepo,
      baseBranch: 'main',
      appId: 'cli_skills',
      appSecretEnvVar: 'FEISHU_SECRET_SKILLS',
      chatId: 'oc_skills',
      maintainers: ['ou_maint_1'],
      members: [],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });
    const project = store.readProjectConfig('proj-skills');
    const wm = new DualWorktreeManager({ store });
    const specWt = await wm.provisionSpecWorktree({ project, slug: 'add-auth' });
    const savedTask = store.writeTaskState({
      slug: 'add-auth',
      projectId: 'proj-skills',
      threadId: 'omt_skills_1',
      requesterId: 'ou_maint_1',
      stage: 'coding',
      specBranch: specWt.branch,
      specWorktreePath: specWt.worktreePath,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const codeWt = await wm.provisionCodeWorktree({ project, task: savedTask });
    const task = store.updateTaskState('proj-skills', 'add-auth', (cur) => ({
      ...cur,
      codeBranch: codeWt.branch,
      codeWorktreePath: codeWt.worktreePath,
    }));

    const sandbox = new BwrapSandbox();
    const readRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      stage: 'post_gate_1',
      command: `ls -1 "${store.paths.skillsDir}" && head -n 3 "${path.join(store.paths.skillsDir, 'tdd', 'SKILL.md')}"`,
    });
    if (isHostNamespaceSeccompBlocked(readRes.stderr, readRes.exitCode)) {
      return;
    }
    expect(readRes.exitCode).toBe(0);
    for (const skillName of CURATED_SKILL_NAMES) {
      expect(readRes.stdout).toContain(skillName);
    }

    // Attempt to overwrite a platform skill inside post_gate_1 sandbox -> rejected by kernel read-only mount
    const writeRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      stage: 'post_gate_1',
      command: `echo "tampered" > "${path.join(store.paths.skillsDir, 'tdd', 'SKILL.md')}"`,
    });
    expect(writeRes.exitCode).not.toBe(0);
  });

  it('aligns Orchestrator, spec-bootstrap, Coder, and Reviewer prompts with phase-end & cohesive multi-commit discipline and curated skills', () => {
    const orchPrompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'omt_1',
      baseBranch: 'main',
      initialized: true,
      activeChangeSlug: 'add-metrics',
      specWorktreePath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/spec',
    });
    expect(orchPrompt).toContain('create 1 clean English phase-end commit when `grill.md` converges');
    expect(orchPrompt).toContain('plan(add-metrics): ...');

    const bootstrapPrompt = buildLegacyBootstrapPromptSection({
      modules: ['src/api'],
      detectedStack: ['TypeScript'],
      entrypoints: ['src/api/server.ts'],
    });
    expect(bootstrapPrompt).toContain('create 1 clean English phase-end commit when `grill.md` converges');
    expect(bootstrapPrompt).toContain('plan(initialize-baseline-spec): ...');

    const coderPrompt = buildCoderCliPrompt({
      changeSlug: 'add-metrics',
      specWorktreePath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/spec',
      codeWorktreePath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/code',
      artifactsDirPath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/artifacts',
      skillsDirPath: '/tmp/spv/skills',
      reworkRound: 1,
    });
    expect(coderPrompt).toContain('/tmp/spv/skills');
    expect(coderPrompt).toContain('.agents/skills/verify-<app>/');
    expect(coderPrompt).toContain('NEVER enforce TDD on 0-to-1 greenfield feature builds');
    expect(coderPrompt).toContain('Cohesive Multi-Commit Checkpoint Discipline');
    expect(coderPrompt).toContain('add-metrics: <checkpoint summary>');
    expect(coderPrompt).toContain('leave `git status` 100% clean');

    const reviewerPrompt = buildReviewerCliPrompt({
      changeSlug: 'add-metrics',
      specWorktreePath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/spec',
      codeWorktreePath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/code',
      artifactsDirPath: '/tmp/spv/projects/proj-alpha/worktrees/add-metrics/artifacts',
      skillsDirPath: '/tmp/spv/skills',
      round: 1,
    });
    expect(reviewerPrompt).toContain('/tmp/spv/skills');
    expect(reviewerPrompt).toContain('Run-Proven Findings');
    expect(reviewerPrompt).toContain('.agents/skills/verify-<app>/');
  });
});

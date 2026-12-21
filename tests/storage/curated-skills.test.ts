import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  ThreadOrchestratorManager,
  buildCoderCliPrompt,
  buildExecutionSubagentSystemPrompt,
  buildLegacyBootstrapPromptSection,
  buildOrchestratorSystemPrompt,
  buildReviewerCliPrompt,
  startSpecApplySubagent,
} from '../../src/agents/index.js';
import {
  BwrapSandbox,
  DualWorktreeManager,
  isHostNamespaceSeccompBlocked,
  runGit,
} from '../../src/execution/index.js';
import {
  ALL_PLATFORM_SKILLS,
  CLI_SKILLS,
  CLI_SKILL_NAMES,
  SpecovoStore,
  WORKFLOW_SKILLS,
  WORKFLOW_SKILL_NAMES,
  createDefaultGlobalConfig,
  resolveCliSkillFilePath,
  resolveWorkflowSkillFilePath,
} from '../../src/storage/index.js';

describe('Task 9.4 & Phase 11: Actor-Split Pure-Markdown Platform Skills (workflow/ vs. cli/) & Progressive Disclosure', () => {
  it('loads all 11 pure-Markdown skills from repository skills/{workflow,cli}/ and stages them cleanly into SPECOVO_HOME/skills/{workflow,cli}/', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    expect(WORKFLOW_SKILL_NAMES).toEqual([
      'spec-bootstrap',
      'spec-grill',
      'spec-plan',
      'spec-apply',
    ]);
    expect(CLI_SKILL_NAMES).toEqual([
      'spec-verify',
      'create-verification-skill',
      'maintain-verification-skill',
      'blast-radius',
      'benchmark-checklist',
      'tdd',
      'fix-root-causes-and-clean',
    ]);
    expect(ALL_PLATFORM_SKILLS).toHaveLength(11);

    const repoSkillsRoot = path.resolve(process.cwd(), 'skills');

    for (const wfName of WORKFLOW_SKILL_NAMES) {
      const stagedPath = resolveWorkflowSkillFilePath(store.paths, wfName);
      const repoPath = path.join(repoSkillsRoot, 'workflow', wfName, 'SKILL.md');
      const [stagedContent, repoContent] = await Promise.all([
        fs.readFile(stagedPath, 'utf8'),
        fs.readFile(repoPath, 'utf8'),
      ]);
      expect(stagedContent).toBe(repoContent);
      expect(stagedContent).toBe(WORKFLOW_SKILLS[wfName]);
      expect(stagedContent).toMatch(/^---\nname:\s+/);
    }

    for (const cliName of CLI_SKILL_NAMES) {
      const stagedPath = resolveCliSkillFilePath(store.paths, cliName);
      const repoPath = path.join(repoSkillsRoot, 'cli', cliName, 'SKILL.md');
      const [stagedContent, repoContent] = await Promise.all([
        fs.readFile(stagedPath, 'utf8'),
        fs.readFile(repoPath, 'utf8'),
      ]);
      expect(stagedContent).toBe(repoContent);
      expect(stagedContent).toBe(CLI_SKILLS[cliName]);
      expect(stagedContent).toMatch(/^---\nname:\s+/);

      // Zero philosophical or workflow-hijacking conflicts in external CLI skills
      expect(stagedContent.toLowerCase()).not.toContain('poteto-mode');
      expect(stagedContent.toLowerCase()).not.toContain('never-block-on-the-human');
      expect(stagedContent.toLowerCase()).not.toContain('gh pr ');
    }

    // Verify deployed runtime rules in pi-durable workflow skills
    expect(WORKFLOW_SKILLS['spec-bootstrap']).toContain('[AI-Assumption]');
    expect(WORKFLOW_SKILLS['spec-bootstrap']).toContain('submit_gate1_review');
    expect(WORKFLOW_SKILLS['spec-grill']).toContain('grill.md');
    expect(WORKFLOW_SKILLS['spec-grill']).toContain('one clean English phase-end Git commit');
    expect(WORKFLOW_SKILLS['spec-plan']).toContain('record_comment_resolutions');
    expect(WORKFLOW_SKILLS['spec-plan']).toContain('steer_subagent');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('herdr_start_session');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('report_progress');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('ask_bot');

    // Verify key engineering & verification rules in external CLI skills
    expect(CLI_SKILLS['spec-verify']).toContain('Run-Proven Findings Rule');
    expect(CLI_SKILLS['spec-verify']).toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(CLI_SKILLS['create-verification-skill']).toContain('.agents/skills/verify-<app>/');
    expect(CLI_SKILLS['create-verification-skill']).toContain(
      'committed directly inside the target project repository',
    );
    expect(CLI_SKILLS['maintain-verification-skill']).toContain('Never Paper Over Regressions');
    expect(CLI_SKILLS['tdd']).toContain('DO NOT USE `tdd` WHEN');
    expect(CLI_SKILLS['tdd']).toContain('0-to-1 greenfield');
    expect(CLI_SKILLS['blast-radius']).toContain('live_app');
    expect(CLI_SKILLS['benchmark-checklist']).toContain('Explain the Number');
    expect(CLI_SKILLS['fix-root-causes-and-clean']).toContain(
      'Bot-Only Spec Authority & Incremental Steer',
    );
  });

  it('mounts ONLY SPECOVO_HOME/skills/cli read-only inside post_gate_1 bwrap (hiding skills/workflow from external CLIs) while mounting full skills/ in read_only', async () => {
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
    const readCliRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      stage: 'post_gate_1',
      command: `ls -1 "${store.paths.cliSkillsDir}" && head -n 3 "${path.join(store.paths.cliSkillsDir, 'tdd', 'SKILL.md')}"`,
    });
    if (isHostNamespaceSeccompBlocked(readCliRes.stderr, readCliRes.exitCode)) {
      return;
    }
    expect(readCliRes.exitCode).toBe(0);
    for (const skillName of CLI_SKILL_NAMES) {
      expect(readCliRes.stdout).toContain(skillName);
    }

    // `skills/workflow/` (`spec-grill`, `spec-plan`, `spec-bootstrap`, `spec-apply`) MUST be hidden in `post_gate_1`!
    const hiddenWorkflowRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      stage: 'post_gate_1',
      command: `ls -1 "${store.paths.workflowSkillsDir}"`,
    });
    expect(hiddenWorkflowRes.exitCode).not.toBe(0);

    // Attempt to overwrite a CLI skill inside `post_gate_1` sandbox -> rejected by kernel read-only mount
    const writeRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      stage: 'post_gate_1',
      command: `echo "tampered" > "${path.join(store.paths.cliSkillsDir, 'tdd', 'SKILL.md')}"`,
    });
    expect(writeRes.exitCode).not.toBe(0);
  });

  it('keeps prompts lean with progressive skill indexes and lets Orchestrator and Execution Subagent read workflow SKILL.md on demand (read-only)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-prog-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const targetRepo = path.join(tmpRoot, 'target-repo');
    const specWorktree = path.join(homeDir, 'projects', 'proj-alpha', 'worktrees', 'add-metrics', 'spec');
    const codeWorktree = path.join(homeDir, 'projects', 'proj-alpha', 'worktrees', 'add-metrics', 'code');
    await fs.mkdir(targetRepo, { recursive: true });
    await fs.mkdir(specWorktree, { recursive: true });
    await fs.mkdir(codeWorktree, { recursive: true });

    const wfSkillsPath = path.join(homeDir, 'skills', 'workflow');
    const cliSkillsPath = path.join(homeDir, 'skills', 'cli');

    const orchPrompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'omt_1',
      baseBranch: 'main',
      initialized: true,
      workflowSkillsDirPath: wfSkillsPath,
      activeChangeSlug: 'add-metrics',
      specWorktreePath: specWorktree,
    });
    expect(orchPrompt).toContain('Available Workflow Skills');
    expect(orchPrompt).toContain(`${wfSkillsPath}/spec-grill/SKILL.md`);
    expect(orchPrompt).toContain(`${wfSkillsPath}/spec-plan/SKILL.md`);
    expect(orchPrompt).toContain(`${wfSkillsPath}/spec-bootstrap/SKILL.md`);
    // System prompt stays lean instead of inlining full workflow manuals
    expect(orchPrompt.split('\n').length).toBeLessThan(40);

    const execPrompt = buildExecutionSubagentSystemPrompt({
      changeSlug: 'add-metrics',
      specWorktreePath: specWorktree,
      codeWorktreePath: codeWorktree,
      workflowSkillsDirPath: wfSkillsPath,
      coderPresetKey: 'cc',
      reviewerPresetKey: 'codex',
      maxReworkRounds: 3,
    });
    expect(execPrompt).toContain(`${wfSkillsPath}/spec-apply/SKILL.md`);
    expect(execPrompt.split('\n').length).toBeLessThan(12);

    const bootstrapSection = buildLegacyBootstrapPromptSection({
      modules: ['src/api'],
      detectedStack: ['TypeScript'],
      entrypoints: ['src/api/server.ts'],
    });
    expect(bootstrapSection).toContain('Read and execute the workflow skill `spec-bootstrap` (`SKILL.md`)');

    const coderPrompt = buildCoderCliPrompt({
      changeSlug: 'add-metrics',
      specWorktreePath: specWorktree,
      codeWorktreePath: codeWorktree,
      artifactsDirPath: path.join(homeDir, 'projects', 'proj-alpha', 'worktrees', 'add-metrics', 'artifacts'),
      skillsDirPath: cliSkillsPath,
      reworkRound: 1,
    });
    expect(coderPrompt).toContain(cliSkillsPath);
    expect(coderPrompt).not.toContain('spec-grill');
    expect(coderPrompt).not.toContain('spec-plan');

    const reviewerPrompt = buildReviewerCliPrompt({
      changeSlug: 'add-metrics',
      specWorktreePath: specWorktree,
      codeWorktreePath: codeWorktree,
      artifactsDirPath: path.join(homeDir, 'projects', 'proj-alpha', 'worktrees', 'add-metrics', 'artifacts'),
      skillsDirPath: cliSkillsPath,
      round: 1,
    });
    expect(reviewerPrompt).toContain(`${cliSkillsPath}/spec-verify/SKILL.md`);

    // Live progressive-disclosure tool execution: Orchestrator reads `workflow/spec-grill/SKILL.md`
    // and is blocked from overwriting `workflow/spec-grill/SKILL.md`!
    const faux = fauxProvider({
      provider: 'faux-prog',
      models: [{ id: 'faux-prog-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    let readSkillExcerpt = '';
    let writeSkillDeniedText = '';
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('read', { path: path.join(wfSkillsPath, 'spec-grill', 'SKILL.md') }),
          fauxToolCall('write', {
            path: path.join(wfSkillsPath, 'spec-grill', 'SKILL.md'),
            content: 'overwritten',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        const raw = JSON.stringify(ctx.messages);
        readSkillExcerpt = raw;
        writeSkillDeniedText = raw;
        return fauxAssistantMessage('Loaded spec-grill skill instructions on demand.');
      },
      // Execution Subagent reads `workflow/spec-apply/SKILL.md` on demand before completing!
      fauxAssistantMessage(
        [fauxToolCall('read', { path: path.join(wfSkillsPath, 'spec-apply', 'SKILL.md') })],
        { stopReason: 'toolUse' },
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain('Spec Apply (SpecOvO `Execution Subagent` Supervisor)');
        return fauxAssistantMessage(
          [
            fauxToolCall('complete_execution', {
              status: 'ready_for_gate_2',
              roundsUsed: 1,
              mustFix: [],
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage('Completed supervision.'),
    ]);

    const baseGlobal = createDefaultGlobalConfig();
    const globalConfig = {
      ...baseGlobal,
      orchestrator: {
        provider: 'faux-prog',
        model: 'faux-prog-v1',
        maxReworkRounds: 3,
      },
    };
    const projectConfig = {
      id: 'proj-alpha',
      repoPath: targetRepo,
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
      defaults: { coder: 'cc', reviewer: 'codex' },
    };

    const manager = new ThreadOrchestratorManager({
      specovoHome: homeDir,
      models,
      globalConfig,
      chatLogPort: { search: () => [] },
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      worktreePort: {},
    });

    const turn = await manager.handleThreadMessage({
      projectConfig,
      threadId: 'omt_prog_1',
      senderId: 'ou_member_1',
      messageText: 'Add metrics endpoint',
      changeSlug: 'add-metrics',
      specWorktreePath: specWorktree,
    });
    expect(turn.status).toBe('answered');
    expect(readSkillExcerpt).toContain('Spec Grill (SpecOvO `Orchestrator`)');
    expect(writeSkillDeniedText).toContain('is blocked by stage ceiling');
    await manager.closeAll();

    // Verify Execution Subagent also reads `workflow/spec-apply/SKILL.md` on demand via `read`!
    const subHandle = await startSpecApplySubagent({
      specovoHome: homeDir,
      globalConfig,
      projectConfig,
      taskState: {
        slug: 'add-metrics',
        projectId: 'proj-alpha',
        threadId: 'omt_prog_1',
        requesterId: 'ou_member_1',
        stage: 'coding',
        approvalState: { gate1: { status: 'approved', approvedBy: 'ou_maint_1' } },
      },
      codeWorktreePath: codeWorktree,
      specWorktreePath: specWorktree,
      useHerdrSupervisor: true,
      useOuterBwrapForHerdr: false,
      models,
      subagentModel: { provider: 'faux-prog', modelId: 'faux-prog-v1' },
    });
    const subRes = await subHandle.result;
    expect(subRes.status).toBe('ready_for_gate_2');
  });
});

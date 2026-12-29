import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildApprovalVerifiedWakePrompt,
  buildGenericSubagentSystemPrompt,
  buildOrchestratorSystemPrompt,
} from '../../src/agents/prompts.js';
import { loadSkillsFromDir } from '../../src/agents/skills-extension.js';
import {
  BwrapSandbox,
  SingleWorktreeManager,
  isHostNamespaceSeccompBlocked,
  runGit,
} from '../../src/execution/index.js';
import {
  ALL_PLATFORM_SKILLS,
  CURATED_SKILL_NAMES,
  DEVELOPMENT_SKILLS,
  DEVELOPMENT_SKILL_NAMES,
  OFFICIAL_HERDR_SKILL_NAME,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
  SUBAGENT_SKILLS,
  SUBAGENT_SKILL_NAMES,
  SUBAGENT_VISIBLE_SKILL_NAMES,
  SpecovoStore,
  WORKFLOW_SKILLS,
  WORKFLOW_SKILL_NAMES,
  emitCuratedSkills,
  resolveDevelopmentSkillFilePath,
  resolveHerdrBinary,
  resolvePackagedLarkCliBinary,
  resolveSubagentSkillFilePath,
  resolveWorkflowSkillFilePath,
  stripLeadingFrontmatterPreamble,
} from '../../src/storage/index.js';

describe('3-Namespace Actor-Scoped Platform Skills (workflow, subagent, development) & Official herdr/lark-cli Skill Extraction', () => {
  it('loads all 15 bundled skills (8 workflow + 1 single-file subagent coding-harnesses + 6 development) and enforces 16 / 11 / 6 visibility without legacy skills/cli/', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    expect(WORKFLOW_SKILL_NAMES).toEqual([
      'spec-bootstrap',
      'spec-grill',
      'spec-plan',
      'spec-apply',
      'spec-verify',
      'spec-sync',
      'feishu-control',
      'doc-reader',
    ]);
    expect(SUBAGENT_SKILL_NAMES).toEqual(['coding-harnesses']);
    expect(DEVELOPMENT_SKILL_NAMES).toEqual([
      'spec-apply',
      'spec-verify',
      'blast-radius',
      'benchmark-checklist',
      'tdd',
      'fix-root-causes-and-clean',
    ]);
    expect(CURATED_SKILL_NAMES).toEqual(DEVELOPMENT_SKILL_NAMES);
    expect(ALL_PLATFORM_SKILLS).toHaveLength(15);
    expect(ORCHESTRATOR_VISIBLE_SKILL_NAMES).toHaveLength(16);
    expect(SUBAGENT_VISIBLE_SKILL_NAMES).toHaveLength(11);
    expect(SUBAGENT_VISIBLE_SKILL_NAMES).toEqual([
      'coding-harnesses',
      'herdr',
      'doc-reader',
      ...OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
    ]);
    expect(DEVELOPMENT_SKILL_NAMES).toHaveLength(6);

    // Legacy `SPECOVO_HOME/skills/cli/` MUST NOT exist!
    await expect(fs.access(path.join(store.paths.skillsDir, 'cli'))).rejects.toThrow();

    // `skills/development/` includes self-contained `spec-apply` and `spec-verify` (never `spec-grill`/`spec-plan`/`spec-sync`/`spec-bootstrap`)
    expect(DEVELOPMENT_SKILL_NAMES).toContain('spec-apply');
    expect(DEVELOPMENT_SKILL_NAMES).toContain('spec-verify');
    expect(DEVELOPMENT_SKILL_NAMES).not.toContain('live-verify');
    expect(DEVELOPMENT_SKILL_NAMES).not.toContain('spec-grill');
    expect(DEVELOPMENT_SKILL_NAMES).not.toContain('spec-plan');
    expect(DEVELOPMENT_SKILL_NAMES).not.toContain('spec-sync');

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

    // Verify `skills/subagent/coding-harnesses/SKILL.md` is self-contained with no `references/` subdirectory
    const codingHarnessesPath = resolveSubagentSkillFilePath(
      store.paths,
      'coding-harnesses',
    );
    const codingHarnessesRepoPath = path.join(
      repoSkillsRoot,
      'subagent',
      'coding-harnesses',
      'SKILL.md',
    );
    const [codingHarnessesContent, codingHarnessesRepoContent] = await Promise.all([
      fs.readFile(codingHarnessesPath, 'utf8'),
      fs.readFile(codingHarnessesRepoPath, 'utf8'),
    ]);
    expect(codingHarnessesContent).toBe(codingHarnessesRepoContent);
    expect(codingHarnessesContent).toBe(SUBAGENT_SKILLS['coding-harnesses']);
    expect(codingHarnessesContent).toMatch(/^---\nname:\s+/);
    expect(codingHarnessesContent).toContain('args` Appended Last with Highest Conflict Precedence');
    for (const harnessFlag of ['--kind claude', '--kind codex', '--kind agy', '--kind pi']) {
      expect(codingHarnessesContent).toContain(harnessFlag);
    }
    await expect(
      fs.access(path.join(store.paths.subagentSkillsDir, 'coding-harnesses', 'references')),
    ).rejects.toThrow();

    for (const devName of DEVELOPMENT_SKILL_NAMES) {
      const stagedPath = resolveDevelopmentSkillFilePath(store.paths, devName);
      const repoPath = path.join(repoSkillsRoot, 'development', devName, 'SKILL.md');
      const [stagedContent, repoContent] = await Promise.all([
        fs.readFile(stagedPath, 'utf8'),
        fs.readFile(repoPath, 'utf8'),
      ]);
      expect(stagedContent).toBe(repoContent);
      expect(stagedContent).toBe(DEVELOPMENT_SKILLS[devName]);
      expect(stagedContent).toMatch(/^---\nname:\s+/);

      expect(stagedContent.toLowerCase()).not.toContain('poteto-mode');
      expect(stagedContent.toLowerCase()).not.toContain('never-block-on-the-human');
      expect(stagedContent.toLowerCase()).not.toContain('gh pr ');
    }

    expect(WORKFLOW_SKILLS['spec-apply']).toContain('coding-harnesses');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('skills/development');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('specovo-bot stage apply');
    expect(WORKFLOW_SKILLS['spec-verify']).toContain('coding-harnesses');
    expect(WORKFLOW_SKILLS['spec-verify']).toContain('Non-Converging Blocker');
    expect(WORKFLOW_SKILLS['spec-verify']).toContain('specovo-bot stage verify');
    expect(WORKFLOW_SKILLS['spec-verify']).toContain('specovo-bot card approval --phase acceptance');
    expect(WORKFLOW_SKILLS['spec-verify']).not.toContain('maxReworkRounds');
  });

  it('extracts official herdr --skill into skills/subagent/herdr/ (NOT skills/workflow/) and 8 curated lark-cli skills into skills/workflow/', async () => {
    expect(
      stripLeadingFrontmatterPreamble(
        '> Tip: read this skill\'s own files...\n---\nname: lark-doc\ndescription: "Docs"\n---\n\n# docs\n',
      ),
    ).toBe('---\nname: lark-doc\ndescription: "Docs"\n---\n\n# docs\n');

    expect(stripLeadingFrontmatterPreamble('> Quote\n\n# Reference\n')).toBe(
      '> Quote\n\n# Reference\n',
    );

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-official-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    const herdrBin = resolveHerdrBinary();
    if (herdrBin) {
      const herdrSubagentPath = resolveSubagentSkillFilePath(
        store.paths,
        OFFICIAL_HERDR_SKILL_NAME,
      );
      const herdrMd = await fs.readFile(herdrSubagentPath, 'utf8');
      expect(herdrMd).toMatch(/^---\nname:\s*herdr/);
      expect(herdrMd).toContain('HERDR_ENV');

      // `herdr` MUST NOT be staged in `skills/workflow/`!
      await expect(
        fs.access(path.join(store.paths.workflowSkillsDir, 'herdr')),
      ).rejects.toThrow();
    }

    const larkBin = resolvePackagedLarkCliBinary();
    if (larkBin) {
      for (const larkSkill of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
        const skillPath = resolveWorkflowSkillFilePath(store.paths, larkSkill);
        const content = await fs.readFile(skillPath, 'utf8');
        expect(content.startsWith('---')).toBe(true);
        expect(content).not.toMatch(/^> Tip:/);
        expect(content).toContain(`name: ${larkSkill}`);
      }

      const docRefDir = path.join(store.paths.workflowSkillsDir, 'lark-doc', 'references');
      const docRefs = await fs.readdir(docRefDir);
      expect(docRefs.some((f) => f.endsWith('.md'))).toBe(true);
      expect(docRefs).toContain('lark-doc-create.md');

      const stagedWorkflowDirs = await fs.readdir(store.paths.workflowSkillsDir);
      expect(stagedWorkflowDirs).not.toContain('herdr');
      expect(stagedWorkflowDirs).not.toContain('lark-apps');
      expect(stagedWorkflowDirs).not.toContain('lark-okr');
      expect(stagedWorkflowDirs).not.toContain('lark-attendance');

      const homeDir2 = path.join(tmpRoot, 'specovo-home-2');
      const store2 = new SpecovoStore({ homeDir: homeDir2 });
      const t0 = Date.now();
      await emitCuratedSkills(store2.paths);
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(1500);
      const secondDoc = await fs.readFile(
        resolveWorkflowSkillFilePath(store2.paths, 'lark-doc'),
        'utf8',
      );
      expect(secondDoc.startsWith('---')).toBe(true);
    }
  });

  it('extracts official skills cleanly from stub binaries and uses binary mtime-keyed caching', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-stub-skills-'));
    const stubDir = path.join(tmpRoot, 'bin');
    await fs.mkdir(stubDir, { recursive: true });

    const herdrCountFile = path.join(tmpRoot, 'herdr-count.txt');
    const larkCountFile = path.join(tmpRoot, 'lark-count.txt');

    const fakeHerdr = path.join(stubDir, 'herdr');
    await fs.writeFile(
      fakeHerdr,
      `#!/bin/sh
echo "1" >> "${herdrCountFile}"
cat <<'EOF'
---
name: herdr
description: "Stub herdr skill."
---
# Stub Herdr
EOF
`,
      { mode: 0o755 },
    );

    const fakeLark = path.join(stubDir, 'lark-cli');
    await fs.writeFile(
      fakeLark,
      `#!/bin/sh
echo "$*" >> "${larkCountFile}"
if [ "$1" = "skills" ] && [ "$2" = "read" ] && [ "$3" = "lark-doc" ]; then
  printf '> Tip: read own files\\n---\\nname: lark-doc\\ndescription: "Stub lark-doc"\\n---\\n# lark-doc\\n'
  exit 0
fi
if [ "$1" = "skills" ] && [ "$2" = "list" ] && [ "$3" = "lark-doc" ]; then
  printf '{"ok":true,"entries":[{"path":"lark-doc/SKILL.md","is_dir":false},{"path":"lark-doc/references","is_dir":true}]}\\n'
  exit 0
fi
if [ "$1" = "skills" ] && [ "$2" = "list" ] && [ "$3" = "lark-doc/references" ]; then
  printf '{"ok":true,"entries":[{"path":"lark-doc/references/guide.md","is_dir":false}]}\\n'
  exit 0
fi
if [ "$1" = "skills" ] && [ "$2" = "read" ] && [ "$3" = "lark-doc/references/guide.md" ]; then
  printf '# Stub Doc Guide\\n'
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );

    const home1 = path.join(tmpRoot, 'home-1');
    const home2 = path.join(tmpRoot, 'home-2');
    const store1 = new SpecovoStore({ homeDir: home1 });
    const store2 = new SpecovoStore({ homeDir: home2 });

    await emitCuratedSkills(store1.paths, {
      herdrBinary: fakeHerdr,
      larkCliBinary: fakeLark,
    });
    const firstHerdrCalls = (await fs.readFile(herdrCountFile, 'utf8')).trim().split('\n').length;
    const firstLarkCalls = (await fs.readFile(larkCountFile, 'utf8')).trim().split('\n').length;
    expect(firstHerdrCalls).toBe(1);
    expect(firstLarkCalls).toBeGreaterThan(0);

    await emitCuratedSkills(store2.paths, {
      herdrBinary: fakeHerdr,
      larkCliBinary: fakeLark,
    });
    const secondHerdrCalls = (await fs.readFile(herdrCountFile, 'utf8')).trim().split('\n').length;
    const secondLarkCalls = (await fs.readFile(larkCountFile, 'utf8')).trim().split('\n').length;
    expect(secondHerdrCalls).toBe(firstHerdrCalls);
    expect(secondLarkCalls).toBe(firstLarkCalls);

    const stagedHerdr = await fs.readFile(
      resolveSubagentSkillFilePath(store2.paths, 'herdr'),
      'utf8',
    );
    expect(stagedHerdr).toContain('# Stub Herdr');

    const stagedDoc = await fs.readFile(
      resolveWorkflowSkillFilePath(store2.paths, 'lark-doc'),
      'utf8',
    );
    expect(stagedDoc).toBe('---\nname: lark-doc\ndescription: "Stub lark-doc"\n---\n# lark-doc\n');
    const stagedRef = await fs.readFile(
      path.join(store2.paths.workflowSkillsDir, 'lark-doc', 'references', 'guide.md'),
      'utf8',
    );
    expect(stagedRef).toBe('# Stub Doc Guide\n');
  });

  it('mounts ONLY SPECOVO_HOME/skills/development read-only inside post_gate_1 subagent_cli bwrap (hiding workflow/, subagent/, .env, and feishu.jsonc)', async () => {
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
    store.upsertDotEnv({ FEISHU_APP_SECRET: 'hidden-secret-val' });

    store.writeProjectConfig({
      name: 'proj-skills',
      repoPath: targetRepo,
      chatId: 'oc_skills',
      maintainers: ['ou_maint_1'],
      members: [],
      initialized: true,
    });
    const project = store.readProjectConfig('proj-skills');
    const wm = new SingleWorktreeManager({ store });
    const wt = await wm.provisionWorktree({ project, slug: 'add-auth' });
    const task = store.writeWorkflowState({
      slug: 'add-auth',
      project: 'proj-skills',
      threadId: 'omt_skills_1',
      requesterId: 'ou_maint_1',
      stage: 'coding',
      branch: wt.branch,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_maint_1' },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const sandbox = new BwrapSandbox();
    const readDevRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      callerRole: 'subagent_cli',
      command: `ls -1 "${store.paths.developmentSkillsDir}" && head -n 3 "${path.join(store.paths.developmentSkillsDir, 'spec-apply', 'SKILL.md')}" && head -n 3 "${path.join(store.paths.developmentSkillsDir, 'spec-verify', 'SKILL.md')}"`,
    });
    if (isHostNamespaceSeccompBlocked(readDevRes.stderr, readDevRes.exitCode)) {
      return;
    }
    expect(readDevRes.exitCode).toBe(0);
    for (const skillName of DEVELOPMENT_SKILL_NAMES) {
      expect(readDevRes.stdout).toContain(skillName);
    }

    // `skills/workflow/`, `skills/subagent/`, `.env`, and `feishu.jsonc` MUST be hidden in `subagent_cli`!
    for (const hiddenPath of [
      store.paths.workflowSkillsDir,
      store.paths.subagentSkillsDir,
      store.paths.dotEnvPath,
      store.paths.feishuConfigPath,
    ]) {
      const hiddenRes = await sandbox.executeBash({
        specovoHome: homeDir,
        project,
        task,
        callerRole: 'subagent_cli',
        command: `cat "${hiddenPath}" || ls -1 "${hiddenPath}"`,
      });
      expect(hiddenRes.exitCode).not.toBe(0);
    }

    const writeRes = await sandbox.executeBash({
      specovoHome: homeDir,
      project,
      task,
      callerRole: 'subagent_cli',
      command: `echo "tampered" > "${path.join(store.paths.developmentSkillsDir, 'tdd', 'SKILL.md')}"`,
    });
    expect(writeRes.exitCode).not.toBe(0);
  });

  it('enforces strict actor-role tool & Cloud Doc guardrails across all bundled workflow, subagent, and development SKILL.md prompts', async () => {
    const internalOnlyTokens = [
      'ask_bot',
      'report_progress',
      'spawn_subagent',
      'reply_subagent',
      'steer_subagent',
      'subagent_spawn',
      'send_message',
      'subagent_status',
      'specovo-bot',
      'lark-cli',
    ];
    for (const devName of DEVELOPMENT_SKILL_NAMES) {
      const md = await fs.readFile(
        path.resolve(process.cwd(), 'skills', 'development', devName, 'SKILL.md'),
        'utf8',
      );
      for (const forbidden of internalOnlyTokens) {
        expect(
          md,
          `skills/development/${devName}/SKILL.md leaked internal token "${forbidden}"`,
        ).not.toContain(forbidden);
      }
    }

    const specApplyMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-apply/SKILL.md'),
      'utf8',
    );
    expect(specApplyMd).toContain('specovo-bot stage apply');
    expect(specApplyMd).toContain('subagent_spawn');
    expect(specApplyMd).toContain('herdr --session specovo');
    expect(specApplyMd).toContain('$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md');
    expect(specApplyMd).toContain('coding-harnesses');

    const specVerifyMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-verify/SKILL.md'),
      'utf8',
    );
    expect(specVerifyMd).toContain('specovo-bot stage verify');
    expect(specVerifyMd).toContain('herdr --session specovo');
    expect(specVerifyMd).toContain('reviewer-r<N>');
    expect(specVerifyMd).toContain('$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md');
    expect(specVerifyMd).toContain('specovo-bot card approval --phase acceptance --file');
    expect(specVerifyMd).toContain('coding-harnesses');

    for (const wfName of WORKFLOW_SKILL_NAMES) {
      const md = await fs.readFile(
        path.resolve(process.cwd(), 'skills', 'workflow', wfName, 'SKILL.md'),
        'utf8',
      );
      expect(md).not.toContain('❓');
      expect(md).not.toContain('➡️');
      expect(md).not.toContain('/tmp/review-');
      expect(md).not.toContain('/tmp/acceptance-');
      expect(md).not.toContain('/tmp/specovo-merge-');
      expect(md).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
      expect(md).not.toContain('SPECOVO_SCRATCH_DIR');
    }

    // Verify `coding-harnesses/SKILL.md` documents host Herdr vs. Subagent bwrap boundary, strict non-bypass guardrail, and single $SPECOVO_ARTIFACTS_DIR without legacy split env vars
    const codingHarnessesMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills', 'subagent', 'coding-harnesses', 'SKILL.md'),
      'utf8',
    );
    expect(codingHarnessesMd).toContain('$SPECOVO_ARTIFACTS_DIR');
    expect(codingHarnessesMd).toContain('--env "SPECOVO_ARTIFACTS_DIR=$SPECOVO_ARTIFACTS_DIR"');
    expect(codingHarnessesMd).toContain('--add-dir "$SPECOVO_ARTIFACTS_DIR"');
    expect(codingHarnessesMd).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(codingHarnessesMd).not.toContain('SPECOVO_SCRATCH_DIR');
    expect(codingHarnessesMd).toContain('NEVER use a `Herdr` pane as a general-purpose host shell');
    expect(codingHarnessesMd).not.toContain('`permission` inside `bwrap`');
    expect(codingHarnessesMd).not.toContain('embedded server mode inside `bwrap`');
    expect(codingHarnessesMd).not.toContain('outer `bwrap` already allows');
    expect(codingHarnessesMd).not.toContain('/tmp/<workflow-slug>-review-r<N>.md');

    for (const devArtifactSkill of [
      'spec-apply',
      'spec-verify',
      'blast-radius',
      'benchmark-checklist',
    ] as const) {
      const devMd = await fs.readFile(
        path.resolve(process.cwd(), 'skills', 'development', devArtifactSkill, 'SKILL.md'),
        'utf8',
      );
      expect(devMd).toContain('SPECOVO_ARTIFACTS_DIR');
      expect(devMd).not.toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
      expect(devMd).not.toContain('SPECOVO_SCRATCH_DIR');
    }

    // Verify lossless verbatim 4-actor relay & upfront `reviewer-report-r<N>.md` persistence
    const subPrompt = buildGenericSubagentSystemPrompt({ projectId: 'proj-alpha' });
    expect(subPrompt).not.toContain('Return a concise, factual English summary');
    expect(subPrompt).toContain('lossless relay');
    expect(subPrompt).toContain('reviewer-report-r<N>.md');
    expect(subPrompt).toContain('verbatim without paraphrasing');

    const orchPrompt = buildOrchestratorSystemPrompt({
      projectId: 'proj-alpha',
      threadId: 'omt_1',
    });
    expect(orchPrompt).toContain('reviewer-report-r<N>.md');
    expect(orchPrompt).toContain('verbatim without lossy paraphrasing');

    expect(codingHarnessesMd).toContain('reviewer-report-r<N>.md');
    expect(codingHarnessesMd).toContain('verbatim');
    expect(specApplyMd).toContain('reviewer-report-r<N>.md');
    expect(specApplyMd).toContain('verbatim');
    expect(specVerifyMd).toContain('reviewer-report-r<N>.md');
    expect(specVerifyMd).toContain('verbatim');

    const devVerifyMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/development/spec-verify/SKILL.md'),
      'utf8',
    );
    expect(devVerifyMd).toContain('$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md');

    // Verify decoupled post-Acceptance `spec-sync` commit -> user closeout confirmation gate (`Merged` vs. `--no-merge` `Finished`)
    const specSyncMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-sync/SKILL.md'),
      'utf8',
    );
    expect(specSyncMd).toContain('Explicit Closeout Confirmation Gate');
    expect(specSyncMd).toContain('ask the user naturally in one direct sentence whether to merge back into `<target-branch>`');
    expect(specSyncMd).not.toContain('push/open a PR/hold');
    expect(specSyncMd).not.toContain('Option A');
    expect(specSyncMd).not.toContain('Option B');
    expect(specSyncMd).toContain('specovo-bot finish --no-merge');

    const feishuControlMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/feishu-control/SKILL.md'),
      'utf8',
    );
    expect(feishuControlMd).toContain('`--project <project>` is `Global Admin` DM ONLY');
    expect(feishuControlMd).toContain('specovo-bot finish --no-merge [--workflow <slug>]');
    expect(feishuControlMd).not.toContain('Out of scope:');
    expect(feishuControlMd).not.toContain('Removed / Breaking:');
    expect(feishuControlMd).not.toContain('Revision:');

    const specPlanMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-plan/SKILL.md'),
      'utf8',
    );
    expect(specPlanMd).not.toContain('Out of scope:');
    expect(specPlanMd).not.toContain('Removed / Breaking:');
    expect(specVerifyMd).not.toContain('Out of scope:');
    expect(specVerifyMd).not.toContain('Revision:');
    expect(orchPrompt).not.toContain('Out of scope:');
    expect(orchPrompt).not.toContain('Removed / Breaking:');

    const acceptanceWake = buildApprovalVerifiedWakePrompt({
      phase: 'acceptance',
      workflowSlug: 'add-search',
      approvedByName: 'Zaber',
      approvedById: 'ou_zaber',
      revisionRound: 1,
    });
    expect(acceptanceWake).toContain('Do NOT automatically merge into `<repoPath>` or run `specovo-bot finish` yet');
    expect(acceptanceWake).toContain(
      'ask naturally in one direct sentence whether to merge back into the source branch',
    );
    expect(acceptanceWake).toContain('without A/B/C multiple-choice menus');
  });

  it('prunes legacy SPECOVO_HOME/skills/cli/, pre-upgrade skills/workflow/herdr/, and retired skills/development/{live-verify,create-verification-skill,maintain-verification-skill}/ during store initialization and postinstall', async () => {
    const { execFileSync } = await import('node:child_process');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-legacy-skills-upgrade-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');

    // Seed pre-upgrade layout containing legacy `skills/cli/`, migrated `skills/workflow/herdr/`,
    // retired `live-verify` / `create-verification-skill` / `maintain-verification-skill`, and obsolete subdirectories.
    const staleDirs = [
      path.join(homeDir, 'skills', 'cli', 'live-verify'),
      path.join(homeDir, 'skills', 'workflow', 'herdr'),
      path.join(homeDir, 'skills', 'subagent', 'obsolete-runner'),
      path.join(homeDir, 'skills', 'subagent', 'coding-harnesses', 'references'),
      path.join(homeDir, 'skills', 'development', 'live-verify'),
      path.join(homeDir, 'skills', 'development', 'obsolete-check'),
      path.join(homeDir, 'skills', 'development', 'create-verification-skill'),
      path.join(homeDir, 'skills', 'development', 'maintain-verification-skill'),
    ];
    for (const dir of staleDirs) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: legacy\n---\n', 'utf8');
    }

    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    await expect(fs.access(path.join(homeDir, 'skills', 'cli'))).rejects.toThrow();
    await expect(fs.access(path.join(homeDir, 'skills', 'workflow', 'herdr'))).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'subagent', 'obsolete-runner')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'subagent', 'coding-harnesses', 'references')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'subagent', 'coding-harnesses', 'SKILL.md')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'development', 'live-verify')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'development', 'obsolete-check')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'development', 'create-verification-skill')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(homeDir, 'skills', 'development', 'maintain-verification-skill')),
    ).rejects.toThrow();
    const stagedDevDirs = (await fs.readdir(path.join(homeDir, 'skills', 'development'))).sort();
    expect(stagedDevDirs).toEqual([...DEVELOPMENT_SKILL_NAMES].sort());

    const topNamespaces = (await fs.readdir(path.join(homeDir, 'skills'))).sort();
    expect(topNamespaces).toEqual(['development', 'subagent', 'workflow']);

    // Re-seed legacy dirs on a second home and exercise `scripts/postinstall.mjs`
    const postinstallHome = path.join(tmpRoot, 'postinstall-upgrade-home');
    await fs.mkdir(path.join(postinstallHome, 'skills', 'cli', 'tdd'), { recursive: true });
    await fs.writeFile(
      path.join(postinstallHome, 'skills', 'cli', 'tdd', 'SKILL.md'),
      '# legacy\n',
      'utf8',
    );
    await fs.mkdir(path.join(postinstallHome, 'skills', 'workflow', 'herdr'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(postinstallHome, 'skills', 'workflow', 'herdr', 'SKILL.md'),
      '# legacy herdr in workflow\n',
      'utf8',
    );
    await fs.mkdir(path.join(postinstallHome, 'skills', 'development', 'live-verify'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(postinstallHome, 'skills', 'development', 'live-verify', 'SKILL.md'),
      '# legacy live-verify in development\n',
      'utf8',
    );

    execFileSync(process.execPath, [path.resolve(process.cwd(), 'scripts', 'postinstall.mjs')], {
      env: { ...process.env, SPECOVO_HOME: postinstallHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await expect(fs.access(path.join(postinstallHome, 'skills', 'cli'))).rejects.toThrow();
    await expect(
      fs.access(path.join(postinstallHome, 'skills', 'workflow', 'herdr')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(postinstallHome, 'skills', 'development', 'live-verify')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(postinstallHome, 'skills', 'development', 'spec-apply', 'SKILL.md')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(postinstallHome, 'skills', 'development', 'spec-verify', 'SKILL.md')),
    ).resolves.toBeUndefined();

    // Verify `loadSkillsFromDir` caches unchanged skill directories and invalidates immediately when a SKILL.md changes
    const cacheTestDir = path.join(tmpRoot, 'cached-skills-root');
    await fs.mkdir(path.join(cacheTestDir, 'alpha-skill'), { recursive: true });
    const alphaMdPath = path.join(cacheTestDir, 'alpha-skill', 'SKILL.md');
    await fs.writeFile(
      alphaMdPath,
      '---\nname: alpha-skill\ndescription: Initial description\n---\n# Alpha\n',
      'utf8',
    );
    const initialLoaded = loadSkillsFromDir(cacheTestDir);
    expect(initialLoaded).toHaveLength(1);
    expect(initialLoaded[0]?.description).toBe('Initial description');
    expect(loadSkillsFromDir(cacheTestDir)[0]?.description).toBe('Initial description');

    await fs.writeFile(
      alphaMdPath,
      '---\nname: alpha-skill\ndescription: Updated description after edit\n---\n# Alpha v2\n',
      'utf8',
    );
    const nextMtime = new Date(Date.now() + 5_000);
    await fs.utimes(alphaMdPath, nextMtime, nextMtime);
    const reloaded = loadSkillsFromDir(cacheTestDir);
    expect(reloaded[0]?.description).toBe('Updated description after edit');
  });
});

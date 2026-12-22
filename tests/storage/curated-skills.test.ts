import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
  CURATED_SKILL_NAMES,
  OFFICIAL_HERDR_WORKFLOW_SKILL_NAME,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  SpecovoStore,
  WORKFLOW_SKILLS,
  WORKFLOW_SKILL_NAMES,
  emitCuratedSkills,
  resolveCliSkillFilePath,
  resolveHerdrBinary,
  resolvePackagedLarkCliBinary,
  resolveWorkflowSkillFilePath,
  stripLeadingFrontmatterPreamble,
} from '../../src/storage/index.js';

describe('Phase 12.1: Actor-Split Pure-Markdown Platform Skills (6 workflow + 7 cli) & Official herdr/lark-cli Skill Extraction', () => {
  it('loads all 13 bundled pure-Markdown skills (6 workflow + 7 cli) and stages them cleanly without spec-* in cli/', async () => {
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
    ]);
    expect(CLI_SKILL_NAMES).toEqual([
      'live-verify',
      'create-verification-skill',
      'maintain-verification-skill',
      'blast-radius',
      'benchmark-checklist',
      'tdd',
      'fix-root-causes-and-clean',
    ]);
    expect(CURATED_SKILL_NAMES).toEqual(CLI_SKILL_NAMES);
    expect(ALL_PLATFORM_SKILLS).toHaveLength(13);

    // Zero `spec-*` workflow skills exist in `skills/cli/`
    for (const cliName of CLI_SKILL_NAMES) {
      expect(cliName.startsWith('spec-')).toBe(false);
    }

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

    // Verify key Phase 12 rules in workflow skills
    expect(WORKFLOW_SKILLS['spec-bootstrap']).toContain('[AI-Assumption]');
    expect(WORKFLOW_SKILLS['spec-bootstrap']).toContain('spawn_subagent');
    expect(WORKFLOW_SKILLS['spec-grill']).toContain('grill.md');
    expect(WORKFLOW_SKILLS['spec-plan']).toContain('changes/<change-slug>/');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('spawn_subagent');
    expect(WORKFLOW_SKILLS['spec-apply']).toContain('steer_subagent');
    expect(WORKFLOW_SKILLS['spec-verify']).toContain('live-verify');
    expect(WORKFLOW_SKILLS['spec-sync']).toContain('git mv');

    // Verify key engineering & verification rules in external CLI skills
    expect(CLI_SKILLS['live-verify']).toContain('Run-Proven Findings Rule');
    expect(CLI_SKILLS['live-verify']).toContain('SPECOVO_PROOF_ARTIFACTS_DIR');
    expect(CLI_SKILLS['create-verification-skill']).toContain('.agents/skills/verify-<app>/');
    expect(CLI_SKILLS['maintain-verification-skill']).toContain('Never Paper Over Regressions');
    expect(CLI_SKILLS['tdd']).toContain('DO NOT USE `tdd` WHEN');
    expect(CLI_SKILLS['blast-radius']).toContain('live_app');
    expect(CLI_SKILLS['benchmark-checklist']).toContain('Explain the Number');
    expect(CLI_SKILLS['fix-root-causes-and-clean']).toContain(
      'Bot-Only Spec Authority & Incremental Steer',
    );
  });

  it('extracts official herdr --skill and 8 curated lark-cli skills (with references/, stripping > Tip: preamble and excluding lark-apps)', async () => {
    expect(
      stripLeadingFrontmatterPreamble(
        '> Tip: read this skill\'s own files...\n---\nname: lark-doc\ndescription: "Docs"\n---\n\n# docs\n',
      ),
    ).toBe('---\nname: lark-doc\ndescription: "Docs"\n---\n\n# docs\n');

    // Does not strip regular markdown files without YAML frontmatter
    expect(stripLeadingFrontmatterPreamble('> Quote\n\n# Reference\n')).toBe(
      '> Quote\n\n# Reference\n',
    );

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-official-skills-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    const herdrBin = resolveHerdrBinary();
    if (herdrBin) {
      const herdrPath = resolveWorkflowSkillFilePath(
        store.paths,
        OFFICIAL_HERDR_WORKFLOW_SKILL_NAME,
      );
      const herdrMd = await fs.readFile(herdrPath, 'utf8');
      expect(herdrMd).toMatch(/^---\nname:\s*herdr/);
      expect(herdrMd).toContain('HERDR_ENV');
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

      // References under lark-doc/references/*.md are extracted alongside SKILL.md
      const docRefDir = path.join(store.paths.workflowSkillsDir, 'lark-doc', 'references');
      const docRefs = await fs.readdir(docRefDir);
      expect(docRefs.some((f) => f.endsWith('.md'))).toBe(true);
      expect(docRefs).toContain('lark-doc-create.md');

      // `lark-apps` (Miaoda) and HR/OKR skills MUST NEVER be staged!
      const stagedWorkflowDirs = await fs.readdir(store.paths.workflowSkillsDir);
      expect(stagedWorkflowDirs).not.toContain('lark-apps');
      expect(stagedWorkflowDirs).not.toContain('lark-okr');
      expect(stagedWorkflowDirs).not.toContain('lark-attendance');

      // Cached second emit to a fresh home should run fast from in-memory cache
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

    // Second emit reuses in-memory cache without re-invoking either stub binary
    await emitCuratedSkills(store2.paths, {
      herdrBinary: fakeHerdr,
      larkCliBinary: fakeLark,
    });
    const secondHerdrCalls = (await fs.readFile(herdrCountFile, 'utf8')).trim().split('\n').length;
    const secondLarkCalls = (await fs.readFile(larkCountFile, 'utf8')).trim().split('\n').length;
    expect(secondHerdrCalls).toBe(firstHerdrCalls);
    expect(secondLarkCalls).toBe(firstLarkCalls);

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

  it('mounts ONLY SPECOVO_HOME/skills/cli read-only inside post_gate_1 bwrap (hiding skills/workflow from external CLIs)', async () => {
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
      command: `ls -1 "${store.paths.cliSkillsDir}" && head -n 3 "${path.join(store.paths.cliSkillsDir, 'live-verify', 'SKILL.md')}"`,
    });
    if (isHostNamespaceSeccompBlocked(readCliRes.stderr, readCliRes.exitCode)) {
      return;
    }
    expect(readCliRes.exitCode).toBe(0);
    for (const skillName of CLI_SKILL_NAMES) {
      expect(readCliRes.stdout).toContain(skillName);
    }

    // `skills/workflow/` (`spec-*`, `herdr`, `lark-*`) MUST be hidden in `post_gate_1`!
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

  it('enforces strict actor-role tool & Cloud Doc guardrails across all 13 bundled workflow and CLI SKILL.md prompts', async () => {
    // 1. External CLI skills (`skills/cli/`) must NEVER reference internal pi-durable custom tools or lark-cli!
    const internalOnlyTokens = [
      'ask_bot',
      'report_progress',
      'spawn_subagent',
      'reply_subagent',
      'steer_subagent',
      'lark-cli',
    ];
    for (const cliName of CLI_SKILL_NAMES) {
      const md = await fs.readFile(
        path.resolve(process.cwd(), 'skills', 'cli', cliName, 'SKILL.md'),
        'utf8',
      );
      for (const forbidden of internalOnlyTokens) {
        expect(md, `skills/cli/${cliName}/SKILL.md leaked internal token "${forbidden}"`).not.toContain(
          forbidden,
        );
      }
    }

    // 2. Workflow skills (`spec-apply`, `spec-verify`) spell out the 3-step Herdr pane -> start -> prompt flow
    //    and `spec-verify` mandates returning the fenced JSON verification report block.
    const specApplyMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-apply/SKILL.md'),
      'utf8',
    );
    expect(specApplyMd).toContain('herdr workspace create');
    expect(specApplyMd).toContain('herdr agent start coder');
    expect(specApplyMd).toContain('herdr agent prompt coder');

    const specVerifyMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-verify/SKILL.md'),
      'utf8',
    );
    expect(specVerifyMd).toContain('herdr workspace create');
    expect(specVerifyMd).toContain('herdr agent start reviewer-r<N>');
    expect(specVerifyMd).toContain('"scenarioProofs"');
    expect(specVerifyMd).toContain('NEVER** run `lark-cli docs +create`');

    const specSyncMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-sync/SKILL.md'),
      'utf8',
    );
    expect(specSyncMd).toContain('"contradiction": true');

    // 3. All 6 Bot `spec-*` workflow skills use the 3-layer adaptive, zero-emoji interview/reply style (zero ❓ / ➡️ boilerplate).
    for (const wfName of WORKFLOW_SKILL_NAMES) {
      const md = await fs.readFile(
        path.resolve(process.cwd(), 'skills', 'workflow', wfName, 'SKILL.md'),
        'utf8',
      );
      expect(md, `skills/workflow/${wfName}/SKILL.md contains ❓ emoji boilerplate`).not.toContain('❓');
      expect(md, `skills/workflow/${wfName}/SKILL.md contains ➡️ emoji boilerplate`).not.toContain('➡️');
    }
    const specGrillMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-grill/SKILL.md'),
      'utf8',
    );
    expect(specGrillMd).toContain('Layer 1 — Top-Level Intent, Roles & User Flow');
    expect(specGrillMd).toContain('Layer 2 — Key Product Branches & Conflict Resolution');
    expect(specGrillMd).toContain('Layer 3 — Technical Architecture & Key Implementation Choices (Opt-In Gate)');
    expect(specGrillMd).toContain('Low-Pressure, Zero-Emoji Turn Ergonomics');

    const specBootstrapMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-bootstrap/SKILL.md'),
      'utf8',
    );
    expect(specBootstrapMd).toContain('Top-Down Low-Pressure Interview');
    expect(specBootstrapMd).toContain('Layer 1 First — Overall Positioning & Capability Scope');
    expect(specBootstrapMd).toContain('Layer 3 — Stack Allowlist & Architectural Boundaries (Adaptive Depth)');
  });
});

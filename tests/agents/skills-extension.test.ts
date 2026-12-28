import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  Harness,
  MemoryStorage,
} from '@earendil-works/pi-durable';
import { describe, expect, it } from 'vitest';
import {
  createPiSkillsExtension,
  formatSkillsForPrompt,
  loadSkillsFromDir,
  parseSkillFrontmatter,
} from '../../src/agents/skills-extension.js';
import {
  DEVELOPMENT_SKILL_NAMES,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  ORCHESTRATOR_VISIBLE_SKILL_NAMES,
  SUBAGENT_VISIBLE_SKILL_NAMES,
  SpecovoStore,
  WORKFLOW_SKILL_NAMES,
  resolveHerdrBinary,
  resolvePackagedLarkCliBinary,
} from '../../src/storage/index.js';

describe('Phase 12.1: Zero-Dependency Pi agentskills.io <available_skills> Extension', () => {
  it('parses YAML frontmatter including folded block scalars (>-), literal blocks (|), quoted strings, booleans, and nested metadata', async () => {
    // 1. Real `skills/workflow/spec-grill/SKILL.md` using multiline `description: >-`
    const specGrillMd = await fs.readFile(
      path.resolve(process.cwd(), 'skills/workflow/spec-grill/SKILL.md'),
      'utf8',
    );
    const parsedGrill = parseSkillFrontmatter(specGrillMd);
    expect(parsedGrill.frontmatter.name).toBe('spec-grill');
    expect(typeof parsedGrill.frontmatter.description).toBe('string');
    expect(parsedGrill.frontmatter.description as string).toContain('Align unplanned feature, bugfix');
    expect(parsedGrill.frontmatter.description as string).toContain('one focused topic at a time');
    expect(parsedGrill.frontmatter.description as string).not.toContain('\n');
    expect(parsedGrill.body).toContain('# Spec Grill');

    // 2. Quoted description + nested metadata map + boolean flag
    const larkLikeMd = `---
name: lark-doc
version: 1.0.0
description: "Feishu Cloud Docs (<docx> & \\"wiki\\") operations."
disable-model-invocation: true
metadata:
  requires:
    bins: ["lark-cli"]
    skills: ["lark-shared"]
  cliHelp: "lark-cli docs --help"
---

# docs
Body content here.
`;
    const parsedLark = parseSkillFrontmatter(larkLikeMd);
    expect(parsedLark.frontmatter).toEqual({
      name: 'lark-doc',
      version: '1.0.0',
      description: 'Feishu Cloud Docs (<docx> & "wiki") operations.',
      'disable-model-invocation': true,
    });
    expect(parsedLark.body).toBe('# docs\nBody content here.\n');

    // 3. Literal block scalar `|`
    const literalMd = `---
name: lit-skill
description: |
  Line one
  Line two
---
Body`;
    expect(parseSkillFrontmatter(literalMd).frontmatter.description).toBe('Line one\nLine two');

    // 4. Markdown without frontmatter
    expect(parseSkillFrontmatter('# Plain Markdown\nHello')).toEqual({
      frontmatter: {},
      body: '# Plain Markdown\nHello',
    });
  });

  it('discovers staged workflow, subagent & development skills cleanly without recursing into references/*.md', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-skills-ext-'));
    const homeDir = path.join(tmpRoot, 'specovo-home');
    const store = new SpecovoStore({ homeDir });
    await store.initialize();

    const workflowSkills = loadSkillsFromDir(store.paths.workflowSkillsDir);
    const workflowNames = workflowSkills.map((s) => s.name);

    // Deterministic sorting
    expect(workflowNames).toEqual([...workflowNames].sort((a, b) => a.localeCompare(b)));

    // All 6 spec-* workflow skills discovered with non-empty descriptions
    for (const wfName of WORKFLOW_SKILL_NAMES) {
      const found = workflowSkills.find((s) => s.name === wfName);
      expect(found, `missing workflow skill ${wfName}`).toBeDefined();
      expect(found!.description.length).toBeGreaterThan(20);
      expect(found!.filePath).toBe(path.join(store.paths.workflowSkillsDir, wfName, 'SKILL.md'));
      expect(found!.baseDir).toBe(path.join(store.paths.workflowSkillsDir, wfName));
    }

    // `herdr` and `coding-harnesses` MUST stage in `skills/subagent/` (never in `skills/workflow/`!)
    expect(workflowNames).not.toContain('herdr');
    expect(workflowNames).not.toContain('coding-harnesses');

    const subagentSkills = loadSkillsFromDir(store.paths.subagentSkillsDir);
    const subagentNames = subagentSkills.map((s) => s.name);
    expect(subagentNames).toContain('coding-harnesses');
    expect(
      subagentSkills.some((s) => s.filePath.includes(`${path.sep}references${path.sep}`)),
    ).toBe(false);
    if (resolveHerdrBinary()) {
      expect(subagentNames).toContain('herdr');
    }

    if (resolvePackagedLarkCliBinary()) {
      for (const larkName of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
        expect(workflowNames).toContain(larkName);
      }
      // `lark-doc/references/*.md` MUST NOT be treated as separate top-level skills!
      expect(workflowSkills.some((s) => s.filePath.includes(`${path.sep}references${path.sep}`))).toBe(
        false,
      );
      expect(workflowNames).not.toContain('lark-apps');
      // Exact 16 Orchestrator skills, 11 tool-only Subagent skills, and 6 Development skills
      expect(ORCHESTRATOR_VISIBLE_SKILL_NAMES).toHaveLength(16);
      expect(SUBAGENT_VISIBLE_SKILL_NAMES).toHaveLength(11);
      expect(SUBAGENT_VISIBLE_SKILL_NAMES).toContain('doc-reader');
      expect(SUBAGENT_VISIBLE_SKILL_NAMES).not.toContain('spec-apply');
      expect(SUBAGENT_VISIBLE_SKILL_NAMES).not.toContain('spec-verify');
    }

    // All 6 self-contained external development skills (including `spec-apply` & `spec-verify`) discovered cleanly
    const devSkills = loadSkillsFromDir(store.paths.developmentSkillsDir);
    expect(devSkills).toHaveLength(6);
    expect(devSkills.map((s) => s.name)).toEqual(
      [...DEVELOPMENT_SKILL_NAMES].sort((a, b) => a.localeCompare(b)),
    );
    expect(devSkills.map((s) => s.name)).toContain('spec-apply');
    expect(devSkills.map((s) => s.name)).toContain('spec-verify');
    expect(devSkills.map((s) => s.name)).not.toContain('live-verify');
  });

  it('formats standard agentskills.io <available_skills> XML, escapes XML entities, and omits disable-model-invocation skills', () => {
    const xml = formatSkillsForPrompt([
      {
        name: 'spec-grill',
        description: 'Align <intent> & "rules" for \'users\'',
        filePath: '/home/specovo/skills/workflow/spec-grill/SKILL.md',
        baseDir: '/home/specovo/skills/workflow/spec-grill',
        disableModelInvocation: false,
      },
      {
        name: 'manual-only',
        description: 'Should be hidden from model prompt',
        filePath: '/home/specovo/skills/workflow/manual-only/SKILL.md',
        baseDir: '/home/specovo/skills/workflow/manual-only',
        disableModelInvocation: true,
      },
    ]);

    expect(xml).toContain('Use the read tool to load a skill\'s file');
    expect(xml).toContain('<available_skills>');
    expect(xml).toContain('</available_skills>');
    expect(xml).toContain('<name>spec-grill</name>');
    expect(xml).toContain(
      '<description>Align &lt;intent&gt; &amp; &quot;rules&quot; for &apos;users&apos;</description>',
    );
    expect(xml).toContain('<location>/home/specovo/skills/workflow/spec-grill/SKILL.md</location>');
    expect(xml).not.toContain('manual-only');

    const bashXml = formatSkillsForPrompt(
      [
        {
          name: 'spec-verify',
          description: 'Run verification.',
          filePath: '/tmp/spec-verify/SKILL.md',
          baseDir: '/tmp/spec-verify',
          disableModelInvocation: false,
        },
      ],
      'bash',
    );
    expect(bashXml).toContain('Use bash (e.g. cat) to load a skill\'s file');

    expect(
      formatSkillsForPrompt([
        {
          name: 'hidden',
          description: 'Hidden',
          filePath: '/tmp/hidden/SKILL.md',
          baseDir: '/tmp/hidden',
          disableModelInvocation: true,
        },
      ]),
    ).toBe('');
  });

  it('injects deduplicated <available_skills> untagged section into live pi-durable Harness system prompts', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-pi-skills-live-'));
    const dirA = path.join(tmpRoot, 'dir-a');
    const dirB = path.join(tmpRoot, 'dir-b');
    await fs.mkdir(path.join(dirA, 'alpha'), { recursive: true });
    await fs.mkdir(path.join(dirA, 'hidden'), { recursive: true });
    await fs.mkdir(path.join(dirB, 'alpha'), { recursive: true });
    await fs.mkdir(path.join(dirB, 'beta'), { recursive: true });

    await fs.writeFile(
      path.join(dirA, 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: "Primary alpha from dirA"\n---\n# Alpha A\n',
    );
    await fs.writeFile(
      path.join(dirA, 'hidden', 'SKILL.md'),
      '---\nname: hidden\ndescription: "Disabled skill"\ndisable-model-invocation: true\n---\n# Hidden\n',
    );
    await fs.writeFile(
      path.join(dirB, 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: "Shadowed alpha from dirB"\n---\n# Alpha B\n',
    );
    await fs.writeFile(
      path.join(dirB, 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: >-\n  Beta skill from dirB\n  spanning two lines.\n---\n# Beta\n',
    );

    const skillsExt = createPiSkillsExtension({
      name: 'specovo-workflow-skills',
      getSkillDirs: () => [dirA, undefined, dirB],
    });

    const faux = fauxProvider({
      provider: 'faux-skills',
      models: [{ id: 'faux-skills-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    let capturedSkillsSection = '';
    faux.setResponses([
      (ctx) => {
        const sysMsg = ctx.messages.find((m) => m.role === 'system') as
          | { content?: string; sections?: Record<string, string> }
          | undefined;
        capturedSkillsSection = sysMsg?.sections?.skills ?? sysMsg?.content ?? '';
        return fauxAssistantMessage('Ready.');
      },
    ]);

    const registry = createRegistry();
    registry.install(skillsExt);

    const ctx = BACKGROUND_CONTEXT;
    const storage = new MemoryStorage();
    const harness = await Harness.open(
      storage,
      {
        models: () => models,
        registry,
      },
      ctx,
    );

    try {
      const conv = await harness.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: 'faux-skills', modelId: 'faux-skills-v1' },
            extensions: [skillsExt],
            instructions: 'You are SpecOvO Orchestrator.',
          },
        },
        ctx,
      );
      const sub = await conv.submit({ type: 'input', content: 'Hello' }, ctx);
      const settled = await sub.wait(ctx);
      expect(settled.status).toBe('done');

      expect(capturedSkillsSection).toContain('<available_skills>');
      expect(capturedSkillsSection).toContain('</available_skills>');
      // Untagged section: must NOT wrap `<available_skills>` inside `<skills>...</skills>`
      expect(capturedSkillsSection).not.toContain('<skills>');
      // Deduplication: dirA wins over dirB for `alpha`
      expect(capturedSkillsSection).toContain('<name>alpha</name>');
      expect(capturedSkillsSection).toContain('Primary alpha from dirA');
      expect(capturedSkillsSection).not.toContain('Shadowed alpha from dirB');
      // Folded description from dirB included
      expect(capturedSkillsSection).toContain('<name>beta</name>');
      expect(capturedSkillsSection).toContain('Beta skill from dirB spanning two lines.');
      // Disabled skill omitted
      expect(capturedSkillsSection).not.toContain('<name>hidden</name>');
    } finally {
      await harness.close(ctx);
    }
  });
});

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  ThreadOrchestratorManager,
  archiveConvergedRootGrillToChange,
  buildLegacyBootstrapPromptSection,
  inspectGate1PackageReadiness,
  probePreExistingRepository,
  runFreshGateReviewSubagent,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
} from '../../src/agents/index.js';
import { runGit } from '../../src/execution/index.js';

const INITIALIZATION_SLUG = 'initialize-baseline-spec';

describe('Task 8.2 / 12.3: Built-In spec-bootstrap Legacy Repository Census & Disk-Readiness Onboarding', () => {
  it('detects stack, domains, candidate capabilities, verification levers, competing dependencies, legacy folders, and debt markers without mutating repoPath', async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-legacy-census-'));
    await fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await fs.writeFile(
      path.join(repoRoot, 'tsconfig.json'),
      '{"compilerOptions":{"strict":true}}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'brownfield-orders',
          bin: { 'orders-cli': './src/cli/main.ts' },
          scripts: {
            build: 'tsc -p tsconfig.json',
            typecheck: 'tsc --noEmit',
            test: 'vitest run',
            dev: 'node dist/cli/main.js',
          },
          dependencies: {
            fastify: '^5.0.0',
            zod: '^3.23.0',
            typebox: '^1.0.0',
          },
          devDependencies: {
            typescript: '^5.8.0',
            vitest: '^3.2.0',
            jest: '^29.7.0',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    await fs.mkdir(path.join(repoRoot, 'src', 'billing'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'src', 'orders'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'src', 'cli'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'src', 'legacy-v1'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'tests'), { recursive: true });

    await fs.writeFile(
      path.join(repoRoot, 'src', 'billing', 'invoice.ts'),
      '// TODO: replace legacy rounding hack\nexport function issueInvoice() { return true; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoRoot, 'src', 'orders', 'checkout.ts'),
      '// FIXME: verify idempotency key TTL\nexport function checkoutOrder() { return true; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoRoot, 'src', 'cli', 'main.ts'),
      'export function runCli() {}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoRoot, 'src', 'legacy-v1', 'soap.ts'),
      'export function legacySoapEndpoint() {}\n',
      'utf8',
    );

    const census = await probePreExistingRepository(repoRoot);

    expect(census.detectedStack).toEqual(
      expect.arrayContaining(['Node.js (pnpm)', 'TypeScript', 'fastify', 'vitest', 'typebox', 'zod']),
    );
    expect(census.modules).toEqual(
      expect.arrayContaining(['src/billing', 'src/cli', 'src/legacy-v1', 'src/orders']),
    );
    expect(census.entrypoints).toContain('src/cli/main.ts');
    expect(census.candidateCapabilities).toEqual(
      expect.arrayContaining(['billing/invoice.md', 'orders/checkout.md']),
    );
    expect(census.candidateCapabilities?.some((c) => c.startsWith('legacy-v1/'))).toBe(false);
    expect(census.verificationCommands).toEqual(
      expect.arrayContaining(['pnpm build', 'pnpm typecheck', 'pnpm test', 'pnpm dev']),
    );
    expect(census.competingDependencies).toEqual(
      expect.arrayContaining([
        'Competing schema validators: zod vs. typebox',
        'Competing test frameworks: vitest vs. jest',
      ]),
    );
    expect(census.ambiguitySignals?.join('\n')).toContain('src/legacy-v1/');
    expect(census.ambiguitySignals?.join('\n')).toContain('2 TODO/FIXME/HACK marker(s)');

    const promptSection = buildLegacyBootstrapPromptSection(census);
    expect(promptSection).toContain('billing/invoice.md');
    expect(promptSection).toContain('Read and execute the workflow skill `spec-bootstrap` (`SKILL.md`)');
    expect(promptSection).not.toContain('delegate_explore_subagent');

    // Also verify empty-signals fallback references `spawn_subagent`
    const minimalPromptSection = buildLegacyBootstrapPromptSection({
      modules: ['src/core'],
      detectedStack: ['TypeScript'],
      entrypoints: ['src/index.ts'],
    });
    expect(minimalPromptSection).toContain('spawn_subagent');

    // Also verify polyglot Python + Makefile census
    const pyRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-py-census-'));
    await fs.writeFile(
      path.join(pyRepo, 'pyproject.toml'),
      '[project]\nname = "analytics"\ndependencies = ["fastapi", "pytest", "ruff"]\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(pyRepo, 'Makefile'),
      'test:\n\tpytest\nverify:\n\truff check .\n',
      'utf8',
    );
    await fs.mkdir(path.join(pyRepo, 'src', 'ingest'), { recursive: true });
    await fs.writeFile(path.join(pyRepo, 'src', 'ingest', 'events.py'), 'def ingest(): pass\n', 'utf8');

    const pyCensus = await probePreExistingRepository(pyRepo);
    expect(pyCensus.detectedStack).toEqual(expect.arrayContaining(['Python', 'FastAPI', 'pytest']));
    expect(pyCensus.verificationCommands).toEqual(
      expect.arrayContaining(['pytest', 'ruff check .', 'make test', 'make verify']),
    );
    expect(pyCensus.candidateCapabilities).toContain('ingest/events.md');
  });

  it('runs built-in DefaultLegacySpecBootstrapSkill via ThreadOrchestratorManager without submit_gate1_review, compiling taskless initialize-baseline-spec and surfacing Global Updates + [AI-Assumption] as yellow Gate-1 checkboxes', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-builtin-legacy-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const targetRepoPath = path.join(tempRoot, 'target-repo');
    const specWorktreePath = path.join(
      specovoHome,
      'projects',
      'builtin-legacy-proj',
      'worktrees',
      INITIALIZATION_SLUG,
      'spec',
    );

    await fs.mkdir(targetRepoPath, { recursive: true });
    await fs.mkdir(specWorktreePath, { recursive: true });

    await runGit(targetRepoPath, ['init', '--initial-branch=release']);
    await runGit(targetRepoPath, ['config', 'user.email', 'test@specovo.local']);
    await runGit(targetRepoPath, ['config', 'user.name', 'SpecOvO Test']);
    await fs.writeFile(
      path.join(targetRepoPath, 'package.json'),
      JSON.stringify({
        name: 'legacy-ledger',
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
        dependencies: { typebox: '^1.0.0', zod: '^3.23.0' },
        devDependencies: { typescript: '^5.8.0', vitest: '^3.2.0' },
      }),
      'utf8',
    );
    await fs.mkdir(path.join(targetRepoPath, 'src', 'ledger'), { recursive: true });
    await fs.mkdir(path.join(targetRepoPath, 'src', 'legacy'), { recursive: true });
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'ledger', 'posting.ts'),
      'export function postEntry(amountCents: number): number { return amountCents; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'legacy', 'csv-v1.ts'),
      'export function oldCsv() { return ""; }\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['add', '.']);
    await runGit(targetRepoPath, ['commit', '-m', 'Pre-existing ledger codebase']);

    const faux = fauxProvider({
      provider: 'faux-bootstrap',
      models: [{ id: 'faux-bootstrap-v1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const globalConfig: GlobalAgentConfig = {
      globalAdmins: ['ou_admin_1'],
      orchestrator: { provider: 'faux-bootstrap', model: 'faux-bootstrap-v1' },
      agents: { cc: { cli: 'claude', args: [] } },
    };
    const projectConfig: ProjectAgentConfig = {
      id: 'builtin-legacy-proj',
      repoPath: targetRepoPath,
      baseBranch: 'release',
      initialized: false,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_dev'],
      defaults: { coder: 'cc', reviewer: 'cc' },
    };

    let capturedSystemPrompt = '';
    const proposalContent = [
      '# Change Proposal: Initialize Baseline Spec for legacy-ledger',
      '',
      '## Why',
      'Establish authoritative OVERVIEW.md, CONSTITUTION.md, and ledger posting capability baseline.',
      '',
      '## Affected Capabilities',
      '- `ledger/posting.md` (new)',
      '',
      '## Out of Scope',
      '- Frozen legacy CSV module (`src/legacy/`)',
      '- Application source edits during baseline capture',
      '',
      '## Global Updates',
      '',
      '### `spec/OVERVIEW.md`',
      '',
      '#### `## 1. Mission & Positioning`',
      'Internal integer-cent double-entry ledger posting service.',
      '',
      '### `spec/CONSTITUTION.md`',
      '',
      '#### `## 1. Tech Stack & Dependency Allowlist`',
      '- TypeScript, `typebox`, and `vitest` (new code MUST NOT add `zod` schemas).',
      '',
    ].join('\n');

    const postingSpecContent = [
      '# Ledger Posting',
      '',
      '## Purpose & Scope',
      'Owns integer-cent ledger entry posting.',
      '',
      '## Requirements & Scenarios',
      '',
      '### Integer-Cent Posting Amounts',
      'Posting entries MUST be integer minor units (`amountCents`). [AI-Assumption]: Zero-cent (`0`) adjustment postings remain valid unless explicitly rejected.',
      '',
      '- **Scenario: Valid positive posting**',
      '  - **WHEN** `postEntry(500)` is invoked',
      '  - **THEN** it records 500 minor units.',
      '',
    ].join('\n');

    const extractPromptText = (ctx: TranscriptContext): string => {
      const parts: string[] = [];
      for (const msg of ctx.messages) {
        if (msg.role === 'system') {
          if (typeof msg.content === 'string') parts.push(msg.content);
          else parts.push(msg.content.map((c) => c.text).join('\n'));
          if (msg.sections) {
            for (const val of Object.values(msg.sections)) {
              if (typeof val === 'string') parts.push(val);
            }
          }
        }
      }
      return parts.join('\n\n');
    };

    faux.setResponses([
      // Turn 1: Writes grill.md and asks strictly 1 question
      (ctx) => {
        capturedSystemPrompt = extractPromptText(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: 'grill.md',
              content: [
                '## Seed Intent',
                'Bootstrap Spec-as-Source baseline for legacy-ledger.',
                '',
                '## Settled Decisions',
                '',
                '## Open Frontier',
                '- Confirm freezing `src/legacy/` Out of Scope and standardizing on `typebox`.',
                '',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage(
        [
          'Completed read-only repository census for `legacy-ledger`.',
          '',
          '❓ **Canonical Validator & Legacy Scope**: Should we freeze `src/legacy/` as `Out of Scope` and allowlist only `typebox` in `CONSTITUTION.md`?',
          '',
          '➡️ **Recommended**: Freeze `src/legacy/` Out of Scope and standardize on `typebox`.',
        ].join('\n'),
      ),
      // Turn 2: Clears Open Frontier and writes taskless initialize-baseline-spec package (zero submit_gate1_review tool!)
      fauxAssistantMessage(
        [
          fauxToolCall('write', {
            path: 'grill.md',
            content: [
              '## Seed Intent',
              'Bootstrap Spec-as-Source baseline for legacy-ledger.',
              '',
              '## Settled Decisions',
              '- [GLOBAL] Freeze `src/legacy/` Out of Scope and standardize on `typebox` + `vitest`.',
              '',
              '## Open Frontier',
              '- None',
              '',
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: `changes/${INITIALIZATION_SLUG}/proposal.md`,
            content: proposalContent,
          }),
          fauxToolCall('write', {
            path: `changes/${INITIALIZATION_SLUG}/specs/ledger/posting.md`,
            content: postingSpecContent,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        'Compiled the baseline Spec package for `legacy-ledger` without `tasks.md`; ready for Maintainer Gate-1 approval.',
      ),
      // Fresh Gate-1 review generic Subagent response
      fauxAssistantMessage(
        '```json\n{"gate":"gate_1","riskTier":"yellow","recommendation":"Recommend Accept","summary":"Confirm baseline Global Updates and AI assumption.","checklistItems":[],"blockingReasons":[]}\n```',
      ),
    ]);

    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
      worktreePort: {
        async provisionInitialWorkspace(projectId) {
          return {
            specRepoPath: path.join(specovoHome, 'projects', projectId, 'spec'),
            specWorktreePath,
          };
        },
        async isTargetRepoEmpty() {
          return false;
        },
      },
    });

    try {
      const turn1 = await manager.handleThreadMessage({
        projectConfig,
        threadId: 'omt_builtin_legacy',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        messageText: 'Initialize SpecOvO on this existing ledger repository',
        changeSlug: INITIALIZATION_SLUG,
      });

      expect(turn1.onboardingMode).toBe('legacy_bootstrap');
      expect(turn1.interviewQuestionCount).toBe(1);
      expect(capturedSystemPrompt).toContain('<available_skills>');
      expect(capturedSystemPrompt).toContain('<name>spec-bootstrap</name>');
      expect(capturedSystemPrompt).toContain('ledger/posting.md');
      expect(capturedSystemPrompt).toContain('Competing schema validators');
      expect(capturedSystemPrompt).toContain('src/legacy/');

      const turn2 = await manager.handleThreadMessage({
        projectConfig,
        threadId: 'omt_builtin_legacy',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        messageText: 'Agreed — freeze src/legacy Out of Scope and standardize on typebox.',
        changeSlug: INITIALIZATION_SLUG,
      });

      expect(turn2.interviewQuestionCount).toBe(0);

      // Post-turn disk readiness succeeds cleanly for taskless initialize-baseline-spec!
      const readiness = await inspectGate1PackageReadiness(specWorktreePath, INITIALIZATION_SLUG);
      expect(readiness.ready).toBe(true);
      expect(readiness.grillAtRoot).toBe(true);

      const archived = await archiveConvergedRootGrillToChange(
        specWorktreePath,
        INITIALIZATION_SLUG,
      );
      expect(archived).toBe(true);

      // Fresh generic Subagent Gate-1 review surfaces both Global Updates AND [AI-Assumption] as yellow checkboxes!
      const gate1Review = await runFreshGateReviewSubagent({
        projectId: projectConfig.id,
        models,
        model: { provider: 'faux-bootstrap', modelId: 'faux-bootstrap-v1' },
        specovoHome,
        artifacts: {
          gate: 'gate_1',
          changeSlug: INITIALIZATION_SLUG,
          proposalMarkdown: proposalContent,
          deltaSpecs: { 'ledger/posting.md': postingSpecContent },
        },
      });
      expect(gate1Review.verdict.riskTier).toBe('yellow');
      expect(gate1Review.verdict.checklistItems.map((i) => i.category)).toEqual(
        expect.arrayContaining(['global_update_or_dependency', 'plan_ai_assumption']),
      );
    } finally {
      await manager.closeAll();
    }
  });
});

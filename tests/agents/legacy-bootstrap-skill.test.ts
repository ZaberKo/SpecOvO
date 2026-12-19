import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  buildLegacyBootstrapPromptSection,
  probePreExistingRepository,
} from '../../src/agents/index.js';
import { runGit } from '../../src/execution/index.js';
import { APPROVAL_CARD_ACTIONS } from '../../src/feishu/cards/index.js';
import {
  INITIALIZATION_TASK_SLUG,
  createSpecovoWorkflowRuntime,
} from '../../src/workflow/index.js';
import { createWorkflowTestSandbox } from '../workflow/helpers.js';

describe('Task 8.2: Built-In spec-bootstrap Legacy Repository Census & Onboarding', () => {
  it('detects stack, domains, candidate capabilities, verification levers, competing dependencies, legacy folders, and debt markers without mutating repoPath', async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-legacy-census-'));
    await fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await fs.writeFile(path.join(repoRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8');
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
    // Legacy directory is excluded from active candidateCapabilities and surfaced as an ambiguity signal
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
    expect(promptSection).toContain('[AI-Assumption]');
    expect(promptSection).toContain('submit_gate1_review');

    // Also verify polyglot Python + Makefile census
    const pyRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-py-census-'));
    await fs.writeFile(
      path.join(pyRepo, 'pyproject.toml'),
      '[project]\nname = "analytics"\ndependencies = ["fastapi", "pytest", "ruff"]\n',
      'utf8',
    );
    await fs.writeFile(path.join(pyRepo, 'Makefile'), 'test:\n\tpytest\nverify:\n\truff check .\n', 'utf8');
    await fs.mkdir(path.join(pyRepo, 'src', 'ingest'), { recursive: true });
    await fs.writeFile(path.join(pyRepo, 'src', 'ingest', 'events.py'), 'def ingest(): pass\n', 'utf8');

    const pyCensus = await probePreExistingRepository(pyRepo);
    expect(pyCensus.detectedStack).toEqual(expect.arrayContaining(['Python', 'FastAPI', 'pytest']));
    expect(pyCensus.verificationCommands).toEqual(
      expect.arrayContaining(['pytest', 'ruff check .', 'make test', 'make verify']),
    );
    expect(pyCensus.candidateCapabilities).toContain('ingest/events.md');
  });

  it('runs built-in DefaultLegacySpecBootstrapSkill end-to-end when no custom hook is passed, surfacing [AI-Assumption] items as yellow Gate-1 checkboxes and unlocking the project on merge', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'builtin-legacy-proj',
      baseBranch: 'release',
      initialized: false,
      maintainers: ['ou_maint_lead'],
      members: ['ou_member_dev'],
    });

    // Populate non-empty pre-existing Target Code Repo on `release` branch
    await fs.writeFile(
      path.join(sb.targetRepoPath, 'package.json'),
      JSON.stringify({
        name: 'legacy-ledger',
        scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
        dependencies: { typebox: '^1.0.0', zod: '^3.23.0' },
        devDependencies: { typescript: '^5.8.0', vitest: '^3.2.0' },
      }),
      'utf8',
    );
    await fs.mkdir(path.join(sb.targetRepoPath, 'src', 'ledger'), { recursive: true });
    await fs.mkdir(path.join(sb.targetRepoPath, 'src', 'legacy'), { recursive: true });
    await fs.writeFile(
      path.join(sb.targetRepoPath, 'src', 'ledger', 'posting.ts'),
      'export function postEntry(amountCents: number): number { return amountCents; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(sb.targetRepoPath, 'src', 'legacy', 'csv-v1.ts'),
      'export function oldCsv() { return ""; }\n',
      'utf8',
    );
    await runGit(sb.targetRepoPath, ['add', '.']);
    await runGit(sb.targetRepoPath, ['commit', '-m', 'Pre-existing ledger codebase']);

    let capturedSystemPrompt = '';
    sb.fauxOrch.setResponses([
      // Turn 1: Inspects injected built-in census and asks strictly 1 governance question while persisting spec/grill.md
      (ctx) => {
        capturedSystemPrompt = JSON.stringify(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: 'spec/grill.md',
              content: [
                '## Seed Intent',
                'Bootstrap Spec-as-Source baseline for legacy-ledger.',
                '',
                '## Repository Census',
                '- Candidate capability: `ledger/posting.md` (freeze `src/legacy/` Out of Scope).',
                '- Competing validators: `typebox` vs. `zod`.',
                '',
                '## Settled Decisions',
                '',
                '## Open Frontier',
                '- Confirm freezing `src/legacy/` Out of Scope and standardizing on `typebox` over `zod` for new code.',
                '',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      fauxAssistantMessage(
        [
          'Completed read-only repository census: detected TypeScript + `vitest` (`pnpm test` / `npm test`), active module `src/ledger` (`ledger/posting.md`), legacy path `src/legacy/`, and competing validators `zod` vs. `typebox`.',
          '',
          '❓ **Canonical Validator & Legacy Scope**: Should we freeze `src/legacy/` as `Out of Scope` and allowlist only `typebox` (banning new `zod` usage) in `CONSTITUTION.md`?',
          '',
          '➡️ **Recommended**: Freeze `src/legacy/` Out of Scope and standardize exclusively on `typebox` for all new validation.',
        ].join('\n'),
      ),
      // Turn 2: Maintainer confirms -> Orchestrator clears Open Frontier, compiles initialize-baseline-spec (with 1 [AI-Assumption]), and calls submit_gate1_review!
      fauxAssistantMessage(
        [
          fauxToolCall('write', {
            path: 'spec/grill.md',
            content: [
              '## Seed Intent',
              'Bootstrap Spec-as-Source baseline for legacy-ledger.',
              '',
              '## Settled Decisions',
              '- [GLOBAL] Freeze `src/legacy/` Out of Scope and standardize on `typebox` + `vitest` in `CONSTITUTION.md`.',
              '',
              '## Open Frontier',
              '- None',
              '',
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: `spec/changes/${INITIALIZATION_TASK_SLUG}/proposal.md`,
            content: [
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
              '#### `## 2. Glossary`',
              '- **Posting Entry**: Immutable integer-cent ledger mutation.',
              '',
              '### `spec/CONSTITUTION.md`',
              '',
              '#### `## 1. Tech Stack & Dependency Allowlist`',
              '- TypeScript, `typebox`, and `vitest` (`new` code MUST NOT add `zod` schemas).',
              '',
              '#### `## 2. Architectural & Security Boundaries`',
              '- `src/legacy/` is frozen read-only legacy debt.',
              '',
              '#### `## 3. Conventions & Taste`',
              '- Verification lever: `npm run typecheck && npm test`.',
              '',
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: `spec/changes/${INITIALIZATION_TASK_SLUG}/specs/ledger/posting.md`,
            content: [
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
            ].join('\n'),
          }),
          fauxToolCall('write', {
            path: `spec/changes/${INITIALIZATION_TASK_SLUG}/tasks.md`,
            content: '- [x] 1.1 Capture baseline capability specification (`ledger/posting.md`)\n',
          }),
          fauxToolCall('submit_gate1_review', {
            summary: 'Submit baseline Spec for legacy-ledger.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        'Compiled the baseline Spec package for `legacy-ledger` and submitted it for Maintainer Gate-1 approval.',
      ),
    ]);

    // Notice: NO custom `legacyBootstrapSkill` passed — exercises built-in DefaultLegacySpecBootstrapSkill!
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      provisioner: sb.provisioner,
      models: sb.models,
      auditorModel: sb.auditorModel,
    });

    try {
      const turn1 = await runtime.onboarding.handleMention({
        projectId: 'builtin-legacy-proj',
        threadId: 'omt_builtin_legacy',
        rootMessageId: 'om_builtin_root',
        messageId: 'om_builtin_root',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        text: 'Initialize SpecOvO on this existing ledger repository',
      });
      expect(turn1.onboardingMode).toBe('legacy_bootstrap');
      expect(turn1.interviewQuestionCount).toBe(1);
      expect(capturedSystemPrompt).toContain('ledger/posting.md');
      expect(capturedSystemPrompt).toContain('Competing schema validators');
      expect(capturedSystemPrompt).toContain('src/legacy/');

      await runtime.onboarding.handleMention({
        projectId: 'builtin-legacy-proj',
        threadId: 'omt_builtin_legacy',
        rootMessageId: 'om_builtin_root',
        messageId: 'om_builtin_confirm',
        senderId: 'ou_maint_lead',
        senderName: 'Lead Maintainer',
        text: 'Agreed — freeze src/legacy Out of Scope, standardize on typebox, and compile the baseline.',
      });

      const initTask = sb.store.readTaskState('builtin-legacy-proj', INITIALIZATION_TASK_SLUG);
      expect(initTask.stage).toBe('plan_review');
      expect(initTask.riskTier).toBe('yellow');
      // Both `Global Updates` AND `[AI-Assumption]` were surfaced as explicit yellow checkboxes!
      expect(initTask.flaggedDecisions.length).toBeGreaterThanOrEqual(2);

      const dmRecord = sb.feishu.dmMessages.find((m) => m.receiveId === 'ou_maint_lead')!;
      expect(dmRecord).toBeTruthy();
      const dmCardJson = JSON.stringify(sb.feishu.cards.get(dmRecord.cardId));
      const sessionMatch = /"approvalSessionId"\s*:\s*"([^"]+)"/.exec(dmCardJson);
      expect(sessionMatch?.[1]).toBeTruthy();
      const approvalSessionId = sessionMatch![1]!;

      for (const decisionId of initTask.flaggedDecisions) {
        await runtime.handleCardAction({
          operator: { open_id: 'ou_maint_lead', name: 'Lead Maintainer' },
          action: {
            checked: true,
            value: {
              approvalSessionId,
              projectId: 'builtin-legacy-proj',
              taskSlug: INITIALIZATION_TASK_SLUG,
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
              decisionId,
            },
          },
        });
      }
      await runtime.handleCardAction({
        operator: { open_id: 'ou_maint_lead', name: 'Lead Maintainer' },
        action: {
          value: {
            approvalSessionId,
            projectId: 'builtin-legacy-proj',
            taskSlug: INITIALIZATION_TASK_SLUG,
            gate: 'gate_1',
            revisionRound: 1,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
        },
      });
      await runtime.gate.whenIdle();

      expect(sb.store.readProjectConfig('builtin-legacy-proj').initialized).toBe(true);
      const specRepoPath = runtime.worktreeManager.getSpecRepoPath('builtin-legacy-proj');
      const livingSpec = await fs.readFile(
        path.join(specRepoPath, 'spec', 'specs', 'ledger', 'posting.md'),
        'utf8',
      );
      expect(livingSpec).toContain('Integer-Cent Posting Amounts');
    } finally {
      await runtime.dispose();
    }
  });
});

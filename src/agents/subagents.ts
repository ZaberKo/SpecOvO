import assert from 'node:assert/strict';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  MemoryStorage,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  SandboxedDurableExecutionEnv,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import { buildAuditorSystemPrompt } from './prompts.js';
import {
  AgentRuntimeError,
  PreApprovalAuditVerdictSchema,
  validatePreApprovalAuditVerdict,
  type AuditChecklistItem,
  type AuditGateKind,
  type CodingImplicitDecision,
  type DurableConversationRef,
  type Gate2RejectionKind,
  type PreApprovalAuditVerdict,
  type PreSyncSpecGuardReport,
  type ReviewerRunReport,
  type SandboxedBashExecutor,
} from './types.js';

export interface ExploreSubagentOptions {
  readonly projectId: string;
  readonly prompt: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly cwd: string;
  readonly readableRoots: readonly string[];
  readonly bashExecutor: SandboxedBashExecutor;
  readonly changeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly authorConversationId?: DurableConversationRef;
  readonly maxTurns?: number;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface ExploreSubagentResult {
  readonly subagentConversationId: string;
  readonly answerText: string;
  readonly transcriptEntryCount: number;
}

export type ResearchSubagentOptions = ExploreSubagentOptions;
export type ResearchSubagentResult = ExploreSubagentResult;

/**
 * Spawns a stateless, blank-context `@earendil-works/pi-durable` `Explore Subagent`
 * strictly scoped to read-only repository and `Spec` exploration during
 * `spec-bootstrap` / `spec-grill` / `spec-plan`, enforced at the Linux kernel mount
 * layer via `BwrapSandbox` `stage: "read_only"` (`--ro-bind`, writable `/tmp` only)
 * rather than brittle shell-command string regexes.
 */
export async function runExploreSubagent(
  options: ExploreSubagentOptions,
): Promise<ExploreSubagentResult> {
  const baseContext = options.context ?? BACKGROUND_CONTEXT;
  const runContext = options.signal
    ? withAbortSignal(options.signal, baseContext)
    : baseContext;

  const readTool = createReadTool();
  const readOnlyBashTool = createUnifiedBwrapBashTool({
    bashExecutor: options.bashExecutor,
    getExecutionTarget: () => ({
      projectId: options.projectId,
      stage: 'read_only',
      cwd: options.cwd,
      changeSlug: options.changeSlug,
      specWorktreePath: options.specWorktreePath,
      codeWorktreePath: options.codeWorktreePath,
    }),
  });

  const ReadOnlyExploreExtension = defineExtension({
    name: 'specovo-explore-subagent',
    tools: [readTool, readOnlyBashTool],
    hooks: [
      hook(ToolTask, {
        beforeTool(call) {
          if (call.name === 'write' || call.name === 'edit') {
            return { block: `Tool "${call.name}" is forbidden in read-only Explore Subagents.` };
          }
          return undefined;
        },
      }),
    ],
  });

  const registry = createRegistry();
  registry.install(ReadOnlyExploreExtension);

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models,
      registry,
      env: ({ cwd }) =>
        new SandboxedDurableExecutionEnv({
          envId: `explore:${options.projectId}`,
          cwd: cwd ?? options.cwd,
          projectId: options.projectId,
          stage: 'read_only',
          changeSlug: options.changeSlug,
          readableRoots: options.readableRoots,
          writableRoots: [],
          readOnlyMode: true,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          bashExecutor: options.bashExecutor,
        }),
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: options.model,
          cwd: options.cwd,
          maxTurns: options.maxTurns ?? 15,
          instructions:
            'You are a stateless, read-only SpecOvO Explore Subagent. Inspect repository and Spec facts accurately (using `/tmp` only if ephemeral scratch output is needed) and answer concisely without modifying any repository files.',
        },
      },
      BACKGROUND_CONTEXT,
    );

    if (
      options.authorConversationId !== undefined &&
      String(conversation.id) === String(options.authorConversationId)
    ) {
      throw new AgentRuntimeError(
        'SELF_AUDIT_FORBIDDEN',
        'Subagent conversation must not reuse Orchestrator conversation ID',
      );
    }

    const initialContext = await conversation.context(BACKGROUND_CONTEXT);
    assert.equal(
      initialContext.entries.length,
      0,
      'Ephemeral Explore Subagent must start with a blank transcript',
    );

    const onAbort = (): void => {
      void conversation.abort(BACKGROUND_CONTEXT);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const submission = await conversation.submit(
        { type: 'input', content: options.prompt },
        runContext,
      );
      const settled = await submission.wait(runContext);

      if (options.signal?.aborted || (settled.status === 'unanswered' && settled.reason === 'aborted')) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Explore Subagent was cancelled');
      }
      if (settled.status !== 'done' || settled.type !== 'input') {
        throw new Error(
          `Explore Subagent did not produce an answer (status=${settled.status})`,
        );
      }

      const entry = await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const answerMessage = entry?.model?.[0];
      const answerText = answerMessage ? contentText(answerMessage.content).trim() : '';
      const finalContext = await conversation.context(BACKGROUND_CONTEXT);

      return {
        subagentConversationId: String(conversation.id),
        answerText,
        transcriptEntryCount: finalContext.entries.length,
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export interface PlanAssumptionNote {
  readonly headline: string;
  readonly rationale: string;
  readonly sourcePath?: string;
}

export interface Gate1AuditInput {
  readonly gate: 'gate_1';
  readonly changeSlug: string;
  readonly proposalMarkdown: string;
  readonly deltaSpecs: Readonly<Record<string, string>>;
  readonly tasksMarkdown?: string;
  readonly baselineOverviewMarkdown?: string;
  readonly baselineConstitutionMarkdown?: string;
  readonly baselineSpecs?: Readonly<Record<string, string>>;
  readonly planAssumptions?: readonly PlanAssumptionNote[];
  readonly siblingOverlaps?: readonly string[];
  readonly preSyncGuard?: PreSyncSpecGuardReport;
  readonly packageJsonContent?: string | Readonly<Record<string, unknown>>;
}

export interface Gate2AuditInput {
  readonly gate: 'gate_2';
  readonly changeSlug: string;
  readonly approvedProposalMarkdown: string;
  readonly approvedDeltaSpecs: Readonly<Record<string, string>>;
  readonly tasksMarkdown?: string;
  readonly baselineConstitutionMarkdown?: string;
  readonly reviewerReport: ReviewerRunReport;
  readonly preSyncGuard?: PreSyncSpecGuardReport;
  readonly specMutatedPostGate1?: readonly string[];
  readonly addedDependencies?: readonly string[];
  readonly packageJsonContent?: string | Readonly<Record<string, unknown>>;
}

export type PreApprovalAuditArtifacts = Gate1AuditInput | Gate2AuditInput;

export interface PreApprovalAuditorSubagentOptions {
  readonly artifacts: PreApprovalAuditArtifacts;
  readonly models: Models;
  readonly model: ModelRef;
  readonly authorConversationId?: DurableConversationRef;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface PreApprovalAuditorSubagentResult {
  readonly auditorConversationId: string;
  readonly blankInitialTranscriptVerified: boolean;
  readonly verdict: PreApprovalAuditVerdict;
}

const PROHIBITED_PACKAGE_NAMES: Readonly<Record<string, string>> = {
  zod: 'Prohibited dependency "zod" declared in package.json (CONSTITUTION.md mandates TypeBox + node:assert only).',
  acpx: 'Prohibited CLI wrapper "acpx" declared in package.json (CONSTITUTION.md requires direct Herdr/bash CLI invocation).',
};

function extractPackageNamesFromManifest(
  packageJsonContent: string | Readonly<Record<string, unknown>> | undefined,
): string[] {
  if (!packageJsonContent) {
    return [];
  }
  let parsed: Record<string, unknown>;
  if (typeof packageJsonContent === 'string') {
    try {
      const candidate = JSON.parse(packageJsonContent) as unknown;
      if (typeof candidate !== 'object' || candidate === null) {
        return [];
      }
      parsed = candidate as Record<string, unknown>;
    } catch {
      return [];
    }
  } else {
    parsed = packageJsonContent as Record<string, unknown>;
  }

  const names = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const) {
    const block = parsed[field];
    if (typeof block === 'object' && block !== null) {
      for (const pkgName of Object.keys(block)) {
        names.add(pkgName.trim());
      }
    }
  }
  return [...names];
}

function extractMarkdownSection(markdown: string, headingName: string): string | undefined {
  const escaped = headingName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRegex = new RegExp(`^##\\s+${escaped}\\b[^\\n]*$`, 'im');
  const match = headingRegex.exec(markdown);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const afterHeading = markdown.slice(match.index + match[0].length);
  const nextH2 = /^##\s+/m.exec(afterHeading);
  const body = nextH2 ? afterHeading.slice(0, nextH2.index) : afterHeading;
  return body.trim();
}

function parseAffectedCapabilities(proposalMarkdown: string): {
  isNone: boolean;
  paths: string[];
} {
  const sectionBody = extractMarkdownSection(proposalMarkdown, 'Affected Capabilities');
  if (!sectionBody) {
    return { isNone: false, paths: [] };
  }
  if (/^\s*none\b/i.test(sectionBody)) {
    return { isNone: true, paths: [] };
  }
  const paths: string[] = [];
  for (const rawLine of sectionBody.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('-') && !line.startsWith('*')) {
      continue;
    }
    const backticked = /`([^`]+\.md)`/.exec(line);
    const extracted = backticked
      ? backticked[1]!
      : line
          .replace(/^[-*]\s+/, '')
          .replace(/\(.*?\)/g, '')
          .trim();
    if (extracted.endsWith('.md')) {
      const normalized = extracted.replace(/^specs\//, '');
      paths.push(normalized);
    }
  }
  return { isNone: false, paths };
}

function extractInlinePlanAssumptions(
  proposalMarkdown: string,
  deltaSpecs: Readonly<Record<string, string>>,
): PlanAssumptionNote[] {
  const detected: PlanAssumptionNote[] = [];
  const assumptionRegex =
    /(?:\[AI[ -]?Assumption\]|AI-assumed default:|Assumed default:)\s*([^\n]+)/gi;

  let match: RegExpExecArray | null = assumptionRegex.exec(proposalMarkdown);
  while (match !== null) {
    const statement = match[1]!.trim();
    if (statement.length > 0) {
      detected.push({
        headline: `Confirm AI-assumed plan default: ${statement}`,
        rationale: `Plan artifact proposal.md includes an unconfirmed AI assumption ("${statement}").`,
        sourcePath: 'proposal.md',
      });
    }
    match = assumptionRegex.exec(proposalMarkdown);
  }

  for (const [specPath, content] of Object.entries(deltaSpecs)) {
    assumptionRegex.lastIndex = 0;
    let specMatch = assumptionRegex.exec(content);
    while (specMatch !== null) {
      const statement = specMatch[1]!.trim();
      if (statement.length > 0) {
        detected.push({
          headline: `Confirm AI-assumed spec rule in ${specPath}: ${statement}`,
          rationale: `Delta spec ${specPath} includes an AI-supplied assumption ("${statement}").`,
          sourcePath: `specs/${specPath}`,
        });
      }
      specMatch = assumptionRegex.exec(content);
    }
  }

  return detected;
}

function inspectDeterministicArtifactFindings(artifacts: PreApprovalAuditArtifacts): {
  blockingReasons: string[];
  checklistItems: AuditChecklistItem[];
} {
  const blockingReasons: string[] = [];
  const checklistItems: AuditChecklistItem[] = [];

  if (artifacts.preSyncGuard && !artifacts.preSyncGuard.clean) {
    blockingReasons.push(
      `Premature mutation of living baseline spec paths detected: ${artifacts.preSyncGuard.violatedPaths.join(', ')}`,
    );
  }

  const manifestPackages = extractPackageNamesFromManifest(artifacts.packageJsonContent);
  for (const pkgName of manifestPackages) {
    const prohibitedReason = PROHIBITED_PACKAGE_NAMES[pkgName.toLowerCase()];
    if (prohibitedReason) {
      blockingReasons.push(prohibitedReason);
    }
  }

  if (artifacts.gate === 'gate_1') {
    const globalUpdatesBody = extractMarkdownSection(
      artifacts.proposalMarkdown,
      'Global Updates',
    );
    const hasGlobalUpdates = Boolean(globalUpdatesBody && globalUpdatesBody.length > 0);

    const affected = parseAffectedCapabilities(artifacts.proposalMarkdown);
    const actualSpecPaths = Object.keys(artifacts.deltaSpecs)
      .map((p) => p.replace(/^specs\//, ''))
      .sort();
    const declaredPaths = [...affected.paths].sort();

    if (affected.isNone) {
      if (actualSpecPaths.length > 0) {
        blockingReasons.push(
          `proposal.md declares "Affected Capabilities: None" but delta specs exist: ${actualSpecPaths.join(', ')}`,
        );
      }
      if (!hasGlobalUpdates) {
        blockingReasons.push(
          'Zero-capability proposal declares neither Affected Capabilities nor Global Updates.',
        );
      }
    } else {
      if (declaredPaths.length === 0) {
        blockingReasons.push('proposal.md is missing valid Affected Capabilities entries.');
      } else if (
        declaredPaths.length !== actualSpecPaths.length ||
        declaredPaths.some((p, i) => p !== actualSpecPaths[i])
      ) {
        blockingReasons.push(
          `1:1 mismatch between proposal.md Affected Capabilities [${declaredPaths.join(', ')}] and delta specs [${actualSpecPaths.join(', ')}].`,
        );
      }
      const checkedOrUncheckedTasks = artifacts.tasksMarkdown?.match(/^-\s*\[[ xX]\]\s+/gm) ?? [];
      if (checkedOrUncheckedTasks.length === 0) {
        blockingReasons.push(
          'Code-bearing change package is missing tasks.md or contains zero checklist items.',
        );
      }
    }

    if (hasGlobalUpdates) {
      checklistItems.push({
        id: 'gate1-global-updates',
        category: 'global_update_or_dependency',
        headline: 'Approve proposed Global Updates to OVERVIEW.md / CONSTITUTION.md',
        rationale:
          'proposal.md includes a ## Global Updates section modifying project-wide architecture, glossary, or dependency allowlists.',
        sourcePath: 'proposal.md',
      });
    }

    const allAssumptions: PlanAssumptionNote[] = [
      ...(artifacts.planAssumptions ?? []),
      ...extractInlinePlanAssumptions(artifacts.proposalMarkdown, artifacts.deltaSpecs),
    ];
    allAssumptions.forEach((assumption, index) => {
      checklistItems.push({
        id: `gate1-plan-assumption-${index + 1}`,
        category: 'plan_ai_assumption',
        headline: assumption.headline,
        rationale: assumption.rationale,
        sourcePath: assumption.sourcePath,
      });
    });
  } else {
    if (artifacts.specMutatedPostGate1 && artifacts.specMutatedPostGate1.length > 0) {
      blockingReasons.push(
        `Post-Gate-1 Spec lock violated; modified spec files during coding: ${artifacts.specMutatedPostGate1.join(', ')}`,
      );
    }

    if (artifacts.tasksMarkdown !== undefined) {
      const remainingUnchecked = artifacts.tasksMarkdown.match(/^-\s*\[\s\]\s+.+$/gm) ?? [];
      if (remainingUnchecked.length > 0) {
        blockingReasons.push(
          `tasks.md still has ${remainingUnchecked.length} unchecked task item(s).`,
        );
      }
    }

    if (artifacts.reviewerReport.mustFix.length > 0 || !artifacts.reviewerReport.passed) {
      for (const defect of artifacts.reviewerReport.mustFix) {
        const loc = defect.file ? ` (${defect.file}${defect.line ? `:${defect.line}` : ''})` : '';
        blockingReasons.push(`Unresolved Reviewer Must Fix${loc}: ${defect.summary}`);
      }
      if (artifacts.reviewerReport.mustFix.length === 0) {
        blockingReasons.push('Independent Reviewer session reported non-passing verification status.');
      }
    }

    if (artifacts.addedDependencies && artifacts.addedDependencies.length > 0) {
      const globalUpdates =
        extractMarkdownSection(artifacts.approvedProposalMarkdown, 'Global Updates') ?? '';
      const constitution = artifacts.baselineConstitutionMarkdown ?? '';

      for (const dep of artifacts.addedDependencies) {
        const prohibitedReason = PROHIBITED_PACKAGE_NAMES[dep.trim().toLowerCase()];
        if (prohibitedReason) {
          blockingReasons.push(prohibitedReason);
          continue;
        }
        const approvedInSpec =
          constitution.includes(dep) || globalUpdates.includes(dep);
        if (!approvedInSpec) {
          blockingReasons.push(
            `Unapproved dependency "${dep}" added outside CONSTITUTION.md and Gate-1 approved Global Updates.`,
          );
        } else {
          checklistItems.push({
            id: `gate2-dependency-${dep.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
            category: 'global_update_or_dependency',
            headline: `Confirm newly introduced dependency "${dep}"`,
            rationale: `Build introduces allowlisted dependency "${dep}" declared under Global Updates.`,
            sourcePath: 'package.json',
          });
        }
      }
    }

    artifacts.reviewerReport.implicitDecisions.forEach(
      (decision: CodingImplicitDecision, idx: number) => {
        checklistItems.push({
          id: `gate2-implicit-decision-${idx + 1}`,
          category: 'coding_implicit_decision',
          headline: decision.headline,
          rationale: decision.rationale,
          sourcePath: decision.file,
        });
      },
    );

    artifacts.reviewerReport.notVerifiedBoundaries.forEach((boundary, idx) => {
      checklistItems.push({
        id: `gate2-not-verified-${idx + 1}`,
        category: 'not_verified_boundary',
        headline: `Confirm unverified external boundary: ${boundary}`,
        rationale: `Reviewer marked external boundary as Not verified: ${boundary}`,
      });
    });

    if (artifacts.reviewerReport.blastRadius?.proofLevel === 'unproven') {
      checklistItems.push({
        id: 'gate2-unproven-blast-radius',
        category: 'not_verified_boundary',
        headline: `Confirm unproven blast-radius safety invariant: ${artifacts.reviewerReport.blastRadius.safetyFact}`,
        rationale: `Reviewer could not prove blast-radius safety invariant by executing code: ${artifacts.reviewerReport.blastRadius.result}`,
      });
    }
  }

  return { blockingReasons, checklistItems };
}

function mergeAuditVerdict(
  gate: AuditGateKind,
  modelCandidate: PreApprovalAuditVerdict | undefined,
  deterministic: {
    blockingReasons: string[];
    checklistItems: AuditChecklistItem[];
  },
): PreApprovalAuditVerdict {
  const mergedBlocking = new Set<string>(deterministic.blockingReasons);
  if (modelCandidate) {
    for (const reason of modelCandidate.blockingReasons) {
      if (reason.trim().length > 0) {
        mergedBlocking.add(reason.trim());
      }
    }
  }

  const checklistByIdOrHeadline = new Map<string, AuditChecklistItem>();
  for (const item of deterministic.checklistItems) {
    checklistByIdOrHeadline.set(item.headline.toLowerCase(), item);
  }
  if (modelCandidate) {
    for (const item of modelCandidate.checklistItems) {
      const key = item.headline.toLowerCase();
      if (!checklistByIdOrHeadline.has(key)) {
        checklistByIdOrHeadline.set(key, item);
      }
    }
  }

  const finalBlocking = [...mergedBlocking];
  const finalChecklist = [...checklistByIdOrHeadline.values()];

  if (finalBlocking.length > 0) {
    return validatePreApprovalAuditVerdict({
      gate,
      riskTier: 'red',
      recommendation: 'Recommend Reject',
      summary:
        modelCandidate?.riskTier === 'red' && modelCandidate.summary.trim().length > 0
          ? modelCandidate.summary
          : `Recommend Reject: ${finalBlocking[0]}`,
      checklistItems: finalChecklist,
      blockingReasons: finalBlocking,
    });
  }

  if (finalChecklist.length > 0) {
    return validatePreApprovalAuditVerdict({
      gate,
      riskTier: 'yellow',
      recommendation: 'Recommend Accept',
      summary:
        modelCandidate?.riskTier === 'yellow' && modelCandidate.summary.trim().length > 0
          ? modelCandidate.summary
          : `Recommend Accept conditional on Maintainer confirmation of ${finalChecklist.length} flagged decision/risk item(s).`,
      checklistItems: finalChecklist,
      blockingReasons: [],
    });
  }

  return validatePreApprovalAuditVerdict({
    gate,
    riskTier: 'green',
    recommendation: 'Recommend Accept',
    summary:
      modelCandidate?.riskTier === 'green' && modelCandidate.summary.trim().length > 0
        ? modelCandidate.summary
        : 'Recommend Accept: routine change with zero Global Updates, zero unapproved assumptions, and 100% verified scenarios.',
    checklistItems: [],
    blockingReasons: [],
  });
}

function formatArtifactsForAuditorPrompt(artifacts: PreApprovalAuditArtifacts): string {
  if (artifacts.gate === 'gate_1') {
    const deltaBlocks = Object.entries(artifacts.deltaSpecs)
      .map(([specPath, body]) => `### specs/${specPath}\n${body}`)
      .join('\n\n');
    return [
      `Audit Gate-1 change package \`${artifacts.changeSlug}\` and call \`submit_audit_verdict\`:`,
      `## proposal.md\n${artifacts.proposalMarkdown}`,
      `## Delta Specs\n${deltaBlocks || '(none)'}`,
      `## tasks.md\n${artifacts.tasksMarkdown ?? '(omitted)'}`,
      artifacts.planAssumptions && artifacts.planAssumptions.length > 0
        ? `## Declared Plan Assumptions\n${JSON.stringify(artifacts.planAssumptions, null, 2)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  return [
    `Audit Gate-2 final verification outcome for \`${artifacts.changeSlug}\` and call \`submit_audit_verdict\`:`,
    `## Approved proposal.md\n${artifacts.approvedProposalMarkdown}`,
    `## tasks.md\n${artifacts.tasksMarkdown ?? '(omitted)'}`,
    `## Independent Reviewer Report (session=${artifacts.reviewerReport.sessionId}, round=${artifacts.reviewerReport.round})\n${JSON.stringify(
      {
        passed: artifacts.reviewerReport.passed,
        mustFix: artifacts.reviewerReport.mustFix,
        notes: artifacts.reviewerReport.notes,
        notVerifiedBoundaries: artifacts.reviewerReport.notVerifiedBoundaries,
        implicitDecisions: artifacts.reviewerReport.implicitDecisions,
      },
      null,
      2,
    )}`,
  ].join('\n\n');
}

function tryParseVerdictFromAssistantText(
  text: string,
  expectedGate: AuditGateKind,
): PreApprovalAuditVerdict | undefined {
  const fenced = /```json\s*([\s\S]*?)```/i.exec(text);
  const rawJson = fenced ? fenced[1]!.trim() : text.trim();
  if (!rawJson.startsWith('{')) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      Value.Check(PreApprovalAuditVerdictSchema, { gate: expectedGate, ...parsed })
    ) {
      return validatePreApprovalAuditVerdict({ gate: expectedGate, ...parsed });
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Spawns an independent, fresh-context `@earendil-works/pi-durable` `Subagent`
 * to audit Gate-1 (`Spec` plan) or Gate-2 (verification outcome) reasonableness,
 * strictly isolated from `Orchestrator` and `Coder` conversation context.
 */
export async function runPreApprovalAuditorSubagent(
  options: PreApprovalAuditorSubagentOptions,
): Promise<PreApprovalAuditorSubagentResult> {
  const baseContext = options.context ?? BACKGROUND_CONTEXT;
  const runContext = options.signal
    ? withAbortSignal(options.signal, baseContext)
    : baseContext;

  let capturedToolVerdict: PreApprovalAuditVerdict | undefined;

  const submitVerdictTool = defineTool({
    name: 'submit_audit_verdict',
    description:
      'Submit the structured Gate-1 or Gate-2 pre-approval risk audit verdict (green, yellow, or red).',
    parameters: PreApprovalAuditVerdictSchema,
    replay: 'safe',
    async execute(rawArgs) {
      const validated = validatePreApprovalAuditVerdict(rawArgs);
      capturedToolVerdict = validated;
      return {
        output: [{ type: 'text', text: `Recorded ${validated.riskTier} verdict.` }],
        control: { terminate: true },
      };
    },
  });

  const AuditorExtension = defineExtension({
    name: 'specovo-pre-approval-auditor',
    tools: [submitVerdictTool],
  });

  const registry = createRegistry();
  registry.install(AuditorExtension);

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models,
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const auditorConversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: options.model,
          maxTurns: 4,
          instructions: buildAuditorSystemPrompt(options.artifacts.gate),
        },
      },
      BACKGROUND_CONTEXT,
    );

    if (
      options.authorConversationId !== undefined &&
      String(auditorConversation.id) === String(options.authorConversationId)
    ) {
      throw new AgentRuntimeError(
        'SELF_AUDIT_FORBIDDEN',
        'Pre-approval auditor Subagent must never share a conversation with the authoring Orchestrator',
      );
    }

    const beforeView = await auditorConversation.context(BACKGROUND_CONTEXT);
    assert.equal(
      beforeView.entries.length,
      0,
      'Pre-approval auditor Subagent must start with zero prior conversation entries',
    );

    const onAbort = (): void => {
      void auditorConversation.abort(BACKGROUND_CONTEXT);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const submission = await auditorConversation.submit(
        {
          type: 'input',
          content: formatArtifactsForAuditorPrompt(options.artifacts),
        },
        runContext,
      );
      const settled = await submission.wait(runContext);

      if (
        options.signal?.aborted ||
        (settled.status === 'unanswered' && settled.reason === 'aborted')
      ) {
        throw new AgentRuntimeError(
          'SUBAGENT_CANCELLED',
          'Pre-approval auditor Subagent was cancelled',
        );
      }

      if (!capturedToolVerdict && settled.status === 'done' && settled.type === 'input') {
        const answerEntry = await auditorConversation.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer),
          BACKGROUND_CONTEXT,
        );
        const message = answerEntry?.model?.[0];
        if (message) {
          capturedToolVerdict = tryParseVerdictFromAssistantText(
            contentText(message.content),
            options.artifacts.gate,
          );
        }
      }

      const deterministicFindings = inspectDeterministicArtifactFindings(options.artifacts);
      const finalVerdict = mergeAuditVerdict(
        options.artifacts.gate,
        capturedToolVerdict,
        deterministicFindings,
      );

      return {
        auditorConversationId: String(auditorConversation.id),
        blankInitialTranscriptVerified: true,
        verdict: finalVerdict,
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export const Gate2RejectionTriageSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('implementation_bug'),
      Type.Literal('requirement_or_constitution_change'),
    ]),
    explicitlyMentionsGlobalRule: Type.Boolean(),
    rationale: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type Gate2RejectionTriage = Static<typeof Gate2RejectionTriageSchema>;

export interface Gate2RejectionTriageSubagentOptions {
  readonly changeSlug: string;
  readonly rejectionFeedback: string;
  readonly approvedProposalMarkdown?: string;
  readonly approvedDeltaSpecs?: Readonly<Record<string, string>>;
  readonly models: Models;
  readonly model: ModelRef;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

/**
 * Classifies a Gate-2 rejection into `implementation_bug` vs.
 * `requirement_or_constitution_change` via a fresh-context `pi-durable` LLM tool call
 * (`classify_gate2_feedback`, validated by `TypeBox`) comparing the Maintainer's feedback
 * (in any language) against the locked Gate-1 approved `Spec` — zero natural-language keyword regexes.
 */
export async function runGate2RejectionTriageSubagent(
  options: Gate2RejectionTriageSubagentOptions,
): Promise<Gate2RejectionTriage> {
  const baseContext = options.context ?? BACKGROUND_CONTEXT;
  const runContext = options.signal ? withAbortSignal(options.signal, baseContext) : baseContext;

  let captured: Gate2RejectionTriage | undefined;

  const classifyTool = defineTool({
    name: 'classify_gate2_feedback',
    description:
      'Classify Gate-2 Maintainer feedback against the approved Spec into implementation_bug (fix code while keeping Spec locked) vs requirement_or_constitution_change (roll back Code worktree and re-enter Gate-1 Spec approval).',
    parameters: Gate2RejectionTriageSchema,
    replay: 'safe',
    async execute(rawArgs) {
      if (!Value.Check(Gate2RejectionTriageSchema, rawArgs)) {
        throw new AgentRuntimeError(
          'INVALID_AUDIT_VERDICT',
          'Invalid Gate-2 rejection triage payload',
        );
      }
      captured = rawArgs;
      return {
        output: [{ type: 'text', text: `Classified Gate-2 feedback as ${rawArgs.kind}.` }],
        control: { terminate: true },
      };
    },
  });

  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: 'specovo-gate2-triage-subagent',
      tools: [classifyTool],
    }),
  );

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models,
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: options.model,
          maxTurns: 3,
          instructions: [
            'You are a stateless SpecOvO Gate-2 Feedback Triage Subagent.',
            'Compare the Maintainer feedback (which may be written in Chinese, English, or mixed language) against the Gate-1 approved Spec and invoke `classify_gate2_feedback`:',
            '- Choose `implementation_bug` when the feedback reports a defect, crash, missing edge-case check, or test failure against the ALREADY approved Spec requirements without changing the Spec rules.',
            '- Choose `requirement_or_constitution_change` when the feedback adds, removes, or alters product behavior, API contracts, schema fields, dependencies, `OVERVIEW.md`, or `CONSTITUTION.md` rules (set `explicitlyMentionsGlobalRule: true` only when the feedback explicitly asks for a project-wide `CONSTITUTION.md` / `OVERVIEW.md` / `Global Updates` rule).',
          ].join('\n'),
        },
      },
      BACKGROUND_CONTEXT,
    );

    const deltaSummary = options.approvedDeltaSpecs
      ? Object.entries(options.approvedDeltaSpecs)
          .map(([relPath, content]) => `### specs/${relPath}\n${content}`)
          .join('\n\n')
      : '(not provided)';

    const submission = await conversation.submit(
      {
        type: 'input',
        content: [
          `Triage Gate-2 feedback for change \`${options.changeSlug}\` and call \`classify_gate2_feedback\`:`,
          `## Maintainer Gate-2 Feedback\n${options.rejectionFeedback}`,
          `## Approved proposal.md\n${options.approvedProposalMarkdown ?? '(not provided)'}`,
          `## Approved Delta Specs\n${deltaSummary}`,
        ].join('\n\n'),
      },
      runContext,
    );
    const settled = await submission.wait(runContext);
    if (!captured && settled.status === 'done' && settled.type === 'input') {
      const entry = await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const text = entry?.model?.[0] ? contentText(entry.model[0].content).trim() : '';
      const fenced = /```json\s*([\s\S]*?)```/i.exec(text);
      const rawJson = fenced ? fenced[1]!.trim() : text;
      if (rawJson.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawJson) as unknown;
          if (Value.Check(Gate2RejectionTriageSchema, parsed)) {
            captured = parsed;
          }
        } catch {
          // Ignore non-JSON fallback text.
        }
      }
    }

    return (
      captured ?? {
        kind: 'implementation_bug',
        explicitlyMentionsGlobalRule: false,
        rationale: 'Defaulted to implementation bugfix against locked Spec (no requirement pivot classified).',
      }
    );
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

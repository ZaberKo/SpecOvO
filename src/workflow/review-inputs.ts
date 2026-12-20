import fs from 'node:fs';
import path from 'node:path';
import {
  assertWithinDirectoryBoundary,
  type AuditChecklistItem,
  type PreApprovalAuditVerdict,
  type ReviewerRunReport,
  type VerifiedScenarioProof,
} from '../agents/index.js';
import type {
  FlaggedDecisionCategory,
  FlaggedDecisionItem,
} from '../feishu/cards/index.js';
import type {
  Gate2ScreenshotInput,
  ReviewDecisionItem,
  RevisionDeltaEntry,
  SinglePageReviewDocInput,
} from '../feishu/docs/index.js';
import { extractBulletItems, extractH2Section } from './change-package.js';

const SCREENSHOT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function resolveVerifiedScreenshots(
  artifactPaths: readonly string[] | undefined,
  artifactsDirPath: string | undefined,
  scenarioLabel: string,
): Gate2ScreenshotInput[] | undefined {
  if (!artifactPaths || artifactPaths.length === 0 || !artifactsDirPath) {
    return undefined;
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(artifactsDirPath));
  } catch {
    return undefined;
  }
  const screenshots: Gate2ScreenshotInput[] = [];
  for (const rawCandidate of artifactPaths) {
    const candidate = path.isAbsolute(rawCandidate)
      ? rawCandidate
      : path.join(realRoot, rawCandidate);
    try {
      const lexicalSafe = assertWithinDirectoryBoundary(realRoot, candidate);
      const lstat = fs.lstatSync(lexicalSafe);
      if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size <= 0) {
        continue;
      }
      const realSafe = assertWithinDirectoryBoundary(realRoot, fs.realpathSync(lexicalSafe));
      const ext = path.extname(realSafe).toLowerCase();
      if (!SCREENSHOT_EXTENSIONS.has(ext)) {
        continue;
      }
      screenshots.push({
        filePath: realSafe,
        caption: `${scenarioLabel} (${path.basename(realSafe)})`,
      });
    } catch {
      // Reject any out-of-boundary, symlinked, or missing artifact path (fail-closed).
    }
  }
  return screenshots.length > 0 ? screenshots : undefined;
}

function buildScenarioProofItem(
  proof: VerifiedScenarioProof,
  index: number,
  slug: string,
  artifactsDirPath: string | undefined,
  touched: { touchedInCurrentRound?: boolean },
): ReviewDecisionItem {
  const surfaceTag = proof.surface.toUpperCase();
  const statusVerb = proof.verified ? 'Verified' : 'Unverified';
  const rawHeadline = `${statusVerb} [${surfaceTag}] ${proof.scenario}: ${proof.observedResult}`;
  const decisionHeadline =
    rawHeadline.length > 160 ? `${rawHeadline.slice(0, 157)}...` : rawHeadline;
  const rationaleLines = [
    `Surface: ${proof.surface}${proof.capability ? ` (${proof.capability})` : ''}`,
    ...(proof.command ? [`Driven via: \`${proof.command}\``] : []),
    `Observed outcome: ${proof.observedResult}`,
  ];
  const screenshots = resolveVerifiedScreenshots(
    proof.artifactPaths,
    artifactsDirPath,
    proof.scenario,
  );
  const verbatimParts = [
    `Scenario: ${proof.scenario}`,
    ...(proof.command ? [`Command: ${proof.command}`] : []),
    `Result: ${proof.observedResult}`,
  ];
  return {
    id: `gate2_scenario_proof_${index + 1}`,
    tier: proof.verified ? 'green' : 'yellow',
    sourcePath: proof.capability ? `specs/${proof.capability.replace(/^specs\//, '')}` : `changes/${slug}/tasks.md`,
    decisionHeadline,
    rationale: rationaleLines.join('\n'),
    verbatimContent: verbatimParts.join('\n'),
    ...(proof.ioSample ? { ioSampleCode: proof.ioSample } : {}),
    ...(screenshots ? { screenshots } : {}),
    ...touched,
  };
}

const CATEGORY_MAP: Record<AuditChecklistItem['category'], FlaggedDecisionCategory> = {
  global_update_or_dependency: 'global_update',
  plan_ai_assumption: 'ai_assumption',
  post_gate_1_spec_delta: 'global_update',
  coding_implicit_decision: 'implicit_coding_decision',
  not_verified_boundary: 'not_verified',
};

/**
 * Normalizes an auditor checklist id into a Card 2.0 `element_id`-safe identifier.
 */
export function toSafeDecisionId(rawId: string, index: number): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 48);
  const prefixed = /^[a-zA-Z]/.test(cleaned) ? cleaned : `d_${cleaned}`;
  return prefixed.length > 0 ? prefixed : `decision_${index + 1}`;
}

export function mapVerdictToFlaggedDecisions(
  verdict: PreApprovalAuditVerdict,
): FlaggedDecisionItem[] {
  const seen = new Set<string>();
  return verdict.checklistItems.map((item, index) => {
    let id = toSafeDecisionId(item.id, index);
    while (seen.has(id)) {
      id = `${id}_${index + 1}`;
    }
    seen.add(id);
    return {
      id,
      label: item.headline,
      category: CATEGORY_MAP[item.category],
    };
  });
}

export function firstSentence(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return fallback;
  }
  const match = /^(.+?[.!?])(?:\s|$)/.exec(collapsed);
  return match?.[1]?.trim() ?? collapsed;
}

/**
 * Applies Round 2+ folding (`touchedInCurrentRound`) and auditor risk escalation to Gate-1 items.
 */
export function applyGate1RoundAnnotations(
  input: SinglePageReviewDocInput,
  options: {
    readonly round: number;
    readonly touchedPaths: ReadonlySet<string>;
    readonly verdict: PreApprovalAuditVerdict;
  },
): SinglePageReviewDocInput {
  const flaggedSources = new Set(
    options.verdict.checklistItems
      .map((item) => item.sourcePath?.replace(/^\.?\//, ''))
      .filter((p): p is string => Boolean(p)),
  );
  const items: ReviewDecisionItem[] = input.items.map((item) => {
    const source = item.sourcePath ?? '';
    const normalizedSource = source.replace(/^specs\//, '');
    const escalate =
      flaggedSources.has(source) ||
      flaggedSources.has(normalizedSource) ||
      flaggedSources.has(`specs/${normalizedSource}`);
    return {
      ...item,
      tier: escalate ? 'yellow' : item.tier,
      ...(options.round >= 2
        ? { touchedInCurrentRound: options.touchedPaths.has(source) }
        : {}),
    };
  });
  return { ...input, items };
}

/**
 * Builds the unified single-page Gate-2 verification report input from the latest
 * fresh-session `Reviewer` report and the independent pre-review verdict.
 */
export function buildGate2ReviewInput(params: {
  readonly slug: string;
  readonly round: number;
  readonly proposalMarkdown: string;
  readonly reviewerReport: ReviewerRunReport;
  readonly verdict: PreApprovalAuditVerdict;
  readonly artifactsDirPath?: string;
  readonly revisionDeltas?: readonly RevisionDeltaEntry[];
  readonly postGate1SpecDeltas?: readonly { readonly filePath: string; readonly summary: string }[];
}): SinglePageReviewDocInput {
  const { reviewerReport, verdict } = params;
  const titleMatch = /^#\s+(?:Change Proposal:\s*)?(.+)$/m.exec(params.proposalMarkdown);
  const title = titleMatch?.[1]?.trim() || params.slug;
  const why = extractH2Section(params.proposalMarkdown, 'Why');
  const outOfScope = extractBulletItems(extractH2Section(params.proposalMarkdown, 'Out of Scope'));
  const touched = params.round >= 2 ? { touchedInCurrentRound: true } : {};

  const notesText = reviewerReport.notes.map((n) => `- ${n.summary}`).join('\n');
  const items: ReviewDecisionItem[] = [
    {
      id: 'gate2_verification_outcome',
      tier: reviewerReport.passed && reviewerReport.mustFix.length === 0 ? 'green' : 'yellow',
      sourcePath: `changes/${params.slug}/tasks.md`,
      decisionHeadline: `Fresh-session Reviewer verified all scenarios with ${reviewerReport.mustFix.length} Must Fix remaining (review round ${reviewerReport.round})`,
      rationale:
        notesText.length > 0
          ? `Independent Reviewer notes:\n${notesText}`
          : 'Independent fresh-session Reviewer re-ran tests and scenario checks against the Gate-1 approved Spec.',
      verbatimContent: reviewerReport.rawOutput.trim() || '(Reviewer produced no textual output.)',
      ...touched,
    },
  ];

  if (reviewerReport.scenarioProofs && reviewerReport.scenarioProofs.length > 0) {
    reviewerReport.scenarioProofs.forEach((proof, idx) => {
      items.push(
        buildScenarioProofItem(proof, idx, params.slug, params.artifactsDirPath, touched),
      );
    });
  }

  if (reviewerReport.blastRadius) {
    const br = reviewerReport.blastRadius;
    const executed = br.proofLevel === 'executed_code' || br.proofLevel === 'live_app';
    items.push({
      id: 'gate2_blast_radius_proof',
      tier: executed ? 'green' : 'yellow',
      sourcePath: `changes/${params.slug}/proposal.md`,
      decisionHeadline: `${executed ? 'Blast-radius safety invariant proven' : 'Blast-radius safety invariant requires confirmation'} (${br.proofLevel}): ${br.safetyFact}`,
      rationale: [
        `Safety invariant: ${br.safetyFact}`,
        `Proof level: ${br.proofLevel}`,
        ...(br.commandOrTest ? [`Executed check: \`${br.commandOrTest}\``] : []),
        `Outcome: ${br.result}`,
      ].join('\n'),
      verbatimContent: [
        `Safety Fact: ${br.safetyFact}`,
        `Proof Level: ${br.proofLevel}`,
        ...(br.commandOrTest ? [`Check: ${br.commandOrTest}`] : []),
        `Result: ${br.result}`,
      ].join('\n'),
      ...(br.commandOrTest ? { ioSampleCode: `$ ${br.commandOrTest}\n${br.result}` } : {}),
      ...touched,
    });
  }

  if (params.postGate1SpecDeltas && params.postGate1SpecDeltas.length > 0) {
    params.postGate1SpecDeltas.forEach((specDelta, index) => {
      items.push({
        id: `gate2_post_gate1_spec_delta_${index + 1}`,
        tier: 'yellow',
        sourcePath: specDelta.filePath,
        decisionHeadline: `Post-Gate-1 Spec revision requires confirmation (${specDelta.filePath}): ${specDelta.summary}`,
        rationale: `Orchestrator updated ${specDelta.filePath} after initial Gate-1 approval (${specDelta.summary}).`,
        verbatimContent: `${specDelta.filePath}: ${specDelta.summary}`,
        ...touched,
      });
    });
  }

  reviewerReport.implicitDecisions.forEach((decision, index) => {
    items.push({
      id: `gate2_implicit_decision_${index + 1}`,
      tier: 'yellow',
      ...(decision.file ? { sourcePath: decision.file } : {}),
      decisionHeadline: `Coding-time decision requires confirmation: ${decision.headline}`,
      rationale: decision.rationale,
      verbatimContent: `${decision.headline}${decision.file ? ` (${decision.file})` : ''}\n\n${decision.rationale}`,
      ...touched,
    });
  });

  reviewerReport.notVerifiedBoundaries.forEach((boundary, index) => {
    items.push({
      id: `gate2_not_verified_${index + 1}`,
      tier: 'yellow',
      decisionHeadline: `Not verified external boundary requires confirmation: ${boundary}`,
      rationale: `The Reviewer could not live-verify this boundary: ${boundary}`,
      verbatimContent: `Not verified: ${boundary}`,
      ...touched,
    });
  });

  for (const reason of verdict.blockingReasons) {
    items.push({
      id: `gate2_blocking_${items.length + 1}`,
      tier: 'yellow',
      decisionHeadline: `Blocking pre-review finding must be resolved or overridden: ${reason}`,
      rationale: reason,
      verbatimContent: reason,
      ...touched,
    });
  }

  return {
    gate: 'gate_2',
    taskSlug: params.slug,
    title,
    revisionRound: params.round,
    goalSummary: firstSentence(why, `Accept verified outcome for change ${params.slug}.`),
    outOfScope,
    removedOrBreaking: [],
    ...(params.revisionDeltas && params.revisionDeltas.length > 0
      ? { revisionDeltas: [...params.revisionDeltas] }
      : {}),
    ...(params.postGate1SpecDeltas && params.postGate1SpecDeltas.length > 0
      ? {
          postGate1SpecDeltas: params.postGate1SpecDeltas.map((d) => ({
            filePath: d.filePath,
            summary: d.summary,
          })),
        }
      : {}),
    items,
  };
}

import type {
  AuditChecklistItem,
  PreApprovalAuditVerdict,
  ReviewerRunReport,
} from '../agents/index.js';
import type {
  FlaggedDecisionCategory,
  FlaggedDecisionItem,
} from '../feishu/cards/index.js';
import type {
  ReviewDecisionItem,
  RevisionDeltaEntry,
  SinglePageReviewDocInput,
} from '../feishu/docs/index.js';
import { extractBulletItems, extractH2Section } from './change-package.js';

const CATEGORY_MAP: Record<AuditChecklistItem['category'], FlaggedDecisionCategory> = {
  global_update_or_dependency: 'global_update',
  plan_ai_assumption: 'ai_assumption',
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
  readonly revisionDeltas?: readonly RevisionDeltaEntry[];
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
    items,
  };
}

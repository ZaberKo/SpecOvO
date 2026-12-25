import assert from "node:assert/strict";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { DocxBlockNode, GateKind } from "../types.js";

export type ApprovalPhase = "plan" | "acceptance";
export type ReviewItemTier = "yellow" | "green";

/**
 * Single structured TextFold Review JSON schema (`specovo-bot card approval --phase <plan|acceptance> --file <json>`).
 * Drives both the 3-layer folded Review Cloud Doc (`docx`) and the in-thread TextFold-zoomable Approval Card.
 */
export const ReviewSubmissionRevisionDeltaSchema = Type.Object(
  {
    priorFeedback: Type.String({ minLength: 1 }),
    resolutionSummary: Type.String({ minLength: 1 }),
    quote: Type.Optional(Type.String()),
    targetFile: Type.Optional(Type.String()),
    relatedItemId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ReviewSubmissionScreenshotSchema = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Object(
    {
      filePath: Type.String({ minLength: 1 }),
      caption: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);

export const ReviewSubmissionItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    tier: Type.Union([Type.Literal("yellow"), Type.Literal("green")]),
    takeaway: Type.String({ minLength: 1 }),
    key: Type.String({ minLength: 1 }),
    full: Type.String({ minLength: 1 }),
    sourcePath: Type.Optional(Type.String()),
    ioSampleCode: Type.Optional(Type.String()),
    screenshots: Type.Optional(Type.Array(ReviewSubmissionScreenshotSchema)),
    touchedInCurrentRound: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ReviewSubmissionSchema = Type.Object(
  {
    title: Type.String({ minLength: 1 }),
    goal: Type.String({ minLength: 1 }),
    outOfScope: Type.Optional(Type.Array(Type.String())),
    removedOrBreaking: Type.Optional(Type.Array(Type.String())),
    revisionDeltas: Type.Optional(Type.Array(ReviewSubmissionRevisionDeltaSchema)),
    blockingFindings: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    items: Type.Array(ReviewSubmissionItemSchema, { minLength: 1 }),
  },
  { additionalProperties: false },
);

export type ReviewSubmissionRevisionDelta = Static<typeof ReviewSubmissionRevisionDeltaSchema>;
export type ReviewSubmissionScreenshot = Static<typeof ReviewSubmissionScreenshotSchema>;
export type ReviewSubmissionItem = Static<typeof ReviewSubmissionItemSchema>;
export type ReviewSubmission = Static<typeof ReviewSubmissionSchema>;

export interface RevisionDeltaEntry {
  /** Prior inline selection quote or overall rejection remark. */
  priorFeedback: string;
  quote?: string;
  /** Exact fix applied in this round. */
  resolutionSummary: string;
  targetFile?: string;
  relatedItemId?: string;
}

export interface Gate2ScreenshotInput {
  /** Local path to a test-generated screenshot inside the allowed worktree/artifact root. */
  filePath: string;
  caption?: string;
}

export interface ReviewDecisionItem {
  id: string;
  /**
   * Concrete decision or verified outcome statement (NEVER vague labels like "Auth Module").
   * Rendered as the L1 heading prefixed with `🟡` or `🟢`.
   */
  decisionHeadline: string;
  tier: ReviewItemTier;
  /** Canonical Git `spec/` file path (e.g. `specs/auth/session.md` or `proposal.md`). */
  sourcePath?: string;
  /** L2 rationale, trade-offs, AI-supplied assumptions, or coding-time implicit decisions. */
  rationale: string;
  tradeOffBullets?: string[];
  /**
   * L3 100% verbatim canonical `SHALL`/`MUST` + `WHEN`/`THEN` clauses (Gate 1)
   * or verbatim `Reviewer` scenario test outputs & I/O samples (Gate 2).
   */
  verbatimContent: string;
  /** Optional verbatim code/output sample block for Gate-2 verification proofs. */
  ioSampleCode?: string;
  /** Optional test-generated screenshots to upload into L3 for Gate-2 visual proof. */
  screenshots?: Gate2ScreenshotInput[];
  /**
   * On Revision Round >= 2, set `false` for previously-reviewed untouched items so
   * they collapse (`folded: true`) beneath the pinned `Revision Delta vs. Last Review`.
   * Defaults to `true` on Round 1.
   */
  touchedInCurrentRound?: boolean;
}

export interface PostGate1SpecDeltaCalloutEntry {
  filePath: string;
  summary: string;
}

export interface SinglePageReviewDocInput {
  gate: GateKind;
  taskSlug: string;
  title: string;
  revisionRound: number;
  /** 1-sentence goal displayed at the top of the pinned unfolded boundary callout. */
  goalSummary: string;
  /** Explicit `Out of Scope` items displayed in the pinned unfolded top callout. */
  outOfScope: string[];
  /** Explicit `Removed / Breaking Behaviors` displayed in the pinned unfolded top callout. */
  removedOrBreaking: string[];
  /** Mandatory on `revisionRound >= 2`: maps prior comments/rejections to exact fixes. */
  revisionDeltas?: RevisionDeltaEntry[];
  /** At Gate 2: Spec files under `changes/<slug>/` revised by `Bot` after initial Gate-1 approval. */
  postGate1SpecDeltas?: PostGate1SpecDeltaCalloutEntry[];
  items: ReviewDecisionItem[];
}

export interface PendingDocxImageUpload {
  placeholderBlockId: string;
  screenshot: Gate2ScreenshotInput;
}

export interface BuiltSinglePageReviewDoc {
  title: string;
  rootBlockIds: string[];
  blocks: DocxBlockNode[];
  pendingUploads: PendingDocxImageUpload[];
}

export function approvalPhaseToGateKind(phase: ApprovalPhase): GateKind {
  return phase === "plan" ? "gate_1" : "gate_2";
}

export function gateKindToApprovalPhase(gate: GateKind): ApprovalPhase {
  return gate === "gate_1" ? "plan" : "acceptance";
}

/**
 * Validates raw parsed JSON against `ReviewSubmissionSchema`, throwing a concise
 * diagnostic error listing failing field paths on invalid input.
 */
export function validateReviewSubmission(raw: unknown): ReviewSubmission {
  const errors = [...Value.Errors(ReviewSubmissionSchema, raw)];
  if (errors.length > 0) {
    const summary = errors
      .slice(0, 6)
      .map((err) => `${err.instancePath || "/"}: ${err.message}`)
      .join("; ");
    throw new Error(`Invalid ReviewSubmission JSON: ${summary}`);
  }
  assert.ok(Value.Check(ReviewSubmissionSchema, raw), "ReviewSubmission schema invariant failed");
  return raw as ReviewSubmission;
}

function normalizeScreenshots(
  raw?: readonly ReviewSubmissionScreenshot[],
): Gate2ScreenshotInput[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  return raw
    .map((entry) =>
      typeof entry === "string"
        ? { filePath: entry.trim() }
        : {
            filePath: entry.filePath.trim(),
            ...(entry.caption?.trim() ? { caption: entry.caption.trim() } : {}),
          },
    )
    .filter((s) => s.filePath.length > 0);
}

/**
 * Maps a validated `ReviewSubmission` JSON payload into the 3-layer folded
 * `SinglePageReviewDocInput` rendered into Feishu Cloud Docs (`docx`).
 */
export function reviewSubmissionToSinglePageDocInput(params: {
  readonly phase: ApprovalPhase;
  readonly taskSlug: string;
  readonly revisionRound: number;
  readonly submission: ReviewSubmission;
}): SinglePageReviewDocInput {
  const gate = approvalPhaseToGateKind(params.phase);
  const { submission } = params;
  return {
    gate,
    taskSlug: params.taskSlug,
    title: submission.title.trim(),
    revisionRound: params.revisionRound,
    goalSummary: submission.goal.trim(),
    outOfScope: submission.outOfScope ?? [],
    removedOrBreaking: submission.removedOrBreaking ?? [],
    ...(submission.revisionDeltas && submission.revisionDeltas.length > 0
      ? { revisionDeltas: submission.revisionDeltas }
      : {}),
    items: submission.items.map((item) => {
      const screenshots = normalizeScreenshots(item.screenshots);
      return {
        id: item.id.trim(),
        tier: item.tier,
        decisionHeadline: item.takeaway.trim(),
        rationale: item.key.trim(),
        verbatimContent: item.full,
        ...(item.sourcePath?.trim() ? { sourcePath: item.sourcePath.trim() } : {}),
        ...(item.ioSampleCode !== undefined && item.ioSampleCode.length > 0
          ? { ioSampleCode: item.ioSampleCode }
          : {}),
        ...(screenshots && screenshots.length > 0 ? { screenshots } : {}),
        ...(item.touchedInCurrentRound !== undefined
          ? { touchedInCurrentRound: item.touchedInCurrentRound }
          : {}),
      };
    }),
  };
}

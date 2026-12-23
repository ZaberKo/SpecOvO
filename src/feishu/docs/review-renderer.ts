import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  DocxBlockType,
  type DocxBlockNode,
  type DocxTextElement,
  type FeishuSdkClient,
  type GateKind,
} from "../types.js";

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

/**
 * Enforce non-empty L1 review heading text (stripping leading tier emoji if present)
 * without brittle English noun-suffix regex heuristics so Chinese and mixed-language
 * conclusion-first decision headings render cleanly.
 */
export function assertConcreteDecisionHeading(headline: string): string {
  const cleaned = headline.replace(/^(?:🟢|🟡|🔴)\s*/u, "").trim();
  if (cleaned.length === 0) {
    throw new Error(
      `L1 review heading "${headline}" must not be empty; state a concrete decision or verified outcome`,
    );
  }
  return cleaned;
}

function textElements(content: string, bold = false): DocxTextElement[] {
  return [
    {
      text_run: {
        content,
        ...(bold ? { text_element_style: { bold: true } } : {}),
      },
    },
  ];
}

function labeledTextElements(label: string, body: string): DocxTextElement[] {
  return [
    {
      text_run: {
        content: `${label}: `,
        text_element_style: { bold: true },
      },
    },
    {
      text_run: {
        content: body,
      },
    },
  ];
}

/**
 * Build the Feishu `docx` block tree for a unified single-page Gate-1 or Gate-2 review Cloud Doc
 * using 3-layer risk-asymmetric `TextStyle.folded` collapsing:
 * - Pinned unfolded top `Revision Delta vs. Last Review` callout on Round >= 2
 * - Pinned unfolded Goal + `Out of Scope` + `Removed / Breaking Behaviors` callout
 * - L1 (`Heading1`) concrete `🟡`/`🟢` decision headlines (untouched Round 2+ sections collapsed `folded: true`)
 * - L2 (`Heading2`) rationale & trade-offs (`🟡` `folded: false` expanded; `🟢` `folded: true` collapsed; untouched Round 2+ `folded: true`)
 * - L3 (`Heading3`) 100% verbatim canonical `Spec` clauses or live test proofs/screenshots (`folded: true` collapsed)
 */
export function buildSinglePageReviewDocBlocks(
  input: SinglePageReviewDocInput,
): BuiltSinglePageReviewDoc {
  if (input.revisionRound < 1 || !Number.isInteger(input.revisionRound)) {
    throw new Error(`revisionRound must be a positive integer (got ${input.revisionRound})`);
  }

  const isFollowUpRound = input.revisionRound >= 2;
  if (isFollowUpRound && (!input.revisionDeltas || input.revisionDeltas.length === 0)) {
    throw new Error(
      `Revision Round ${input.revisionRound} requires at least one RevisionDeltaEntry for the pinned top callout`,
    );
  }

  const blocks: DocxBlockNode[] = [];
  const rootBlockIds: string[] = [];
  const pendingUploads: PendingDocxImageUpload[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;

  const addRootBlock = (block: DocxBlockNode) => {
    rootBlockIds.push(block.block_id);
    blocks.push(block);
  };

  // 1A. On Round >= 2, prepend pinned unfolded `Revision Delta vs. Last Review` callout at very top.
  if (isFollowUpRound && input.revisionDeltas && input.revisionDeltas.length > 0) {
    const deltaCalloutId = nextId("callout_rev_delta");
    const deltaChildIds: string[] = [];

    const headerTextId = nextId("rev_delta_title");
    deltaChildIds.push(headerTextId);
    const childBlocks: DocxBlockNode[] = [
      {
        block_id: headerTextId,
        parent_id: deltaCalloutId,
        block_type: DocxBlockType.Text,
        text: {
          elements: textElements(
            `Revision Delta vs. Last Review (Round ${input.revisionRound})`,
            true,
          ),
          style: { folded: false },
        },
      },
    ];

    for (const delta of input.revisionDeltas) {
      const bulletId = nextId("rev_delta_item");
      deltaChildIds.push(bulletId);
      const quotePart = delta.quote?.trim() ? `Quote "${delta.quote.trim()}" — ` : "";
      const filePart = delta.targetFile?.trim() ? ` [${delta.targetFile.trim()}]` : "";
      childBlocks.push({
        block_id: bulletId,
        parent_id: deltaCalloutId,
        block_type: DocxBlockType.Bullet,
        bullet: {
          elements: [
            {
              text_run: {
                content: `${quotePart}${delta.priorFeedback.trim()}`,
              },
            },
            {
              text_run: {
                content: ` -> ${delta.resolutionSummary.trim()}${filePart}`,
                text_element_style: { bold: true },
              },
            },
          ],
          style: { folded: false },
        },
      });
    }

    addRootBlock({
      block_id: deltaCalloutId,
      block_type: DocxBlockType.Callout,
      children: deltaChildIds,
      callout: {
        background_color: 3, // Light amber highlight
        border_color: 3,
      },
    });
    blocks.push(...childBlocks);
  }

  // 1A-bis. At Gate 2, whenever `Bot` revised `changes/<slug>/` after Gate 1, pin an unfolded `Spec Delta Since Gate 1` callout.
  if (
    input.gate === "gate_2" &&
    input.postGate1SpecDeltas &&
    input.postGate1SpecDeltas.length > 0
  ) {
    const specDeltaCalloutId = nextId("callout_post_gate1_spec_delta");
    const specDeltaChildIds: string[] = [];
    const specDeltaTitleId = nextId("post_gate1_spec_delta_title");
    specDeltaChildIds.push(specDeltaTitleId);
    const specDeltaBlocks: DocxBlockNode[] = [
      {
        block_id: specDeltaTitleId,
        parent_id: specDeltaCalloutId,
        block_type: DocxBlockType.Text,
        text: {
          elements: textElements(
            "Spec Delta Since Gate 1 (Requires 🟡 Maintainer Confirmation)",
            true,
          ),
          style: { folded: false },
        },
      },
    ];
    for (const specDelta of input.postGate1SpecDeltas) {
      const bulletId = nextId("post_gate1_spec_delta_item");
      specDeltaChildIds.push(bulletId);
      specDeltaBlocks.push({
        block_id: bulletId,
        parent_id: specDeltaCalloutId,
        block_type: DocxBlockType.Bullet,
        bullet: {
          elements: [
            {
              text_run: {
                content: `${specDelta.filePath.trim()}: `,
                text_element_style: { bold: true },
              },
            },
            {
              text_run: {
                content: specDelta.summary.trim(),
              },
            },
          ],
          style: { folded: false },
        },
      });
    }
    addRootBlock({
      block_id: specDeltaCalloutId,
      block_type: DocxBlockType.Callout,
      children: specDeltaChildIds,
      callout: {
        background_color: 3,
        border_color: 3,
      },
    });
    blocks.push(...specDeltaBlocks);
  }

  // 1B. Pinned Top Boundary Callout (Unfolded): 1-sentence Goal, Out of Scope, Removed / Breaking Behaviors.
  const boundaryCalloutId = nextId("callout_boundaries");
  const boundaryChildIds: string[] = [];
  const boundaryChildren: DocxBlockNode[] = [];

  const goalTextId = nextId("boundary_goal");
  boundaryChildIds.push(goalTextId);
  boundaryChildren.push({
    block_id: goalTextId,
    parent_id: boundaryCalloutId,
    block_type: DocxBlockType.Text,
    text: {
      elements: labeledTextElements("Goal", input.goalSummary.trim()),
      style: { folded: false },
    },
  });

  const outOfScopeSummary =
    input.outOfScope.length > 0
      ? input.outOfScope.map((s) => s.trim()).filter(Boolean).join("; ")
      : "None";
  const outOfScopeId = nextId("boundary_oos");
  boundaryChildIds.push(outOfScopeId);
  boundaryChildren.push({
    block_id: outOfScopeId,
    parent_id: boundaryCalloutId,
    block_type: DocxBlockType.Text,
    text: {
      elements: labeledTextElements("Out of Scope", outOfScopeSummary),
      style: { folded: false },
    },
  });

  const removedSummary =
    input.removedOrBreaking.length > 0
      ? input.removedOrBreaking.map((s) => s.trim()).filter(Boolean).join("; ")
      : "None";
  const removedId = nextId("boundary_removed");
  boundaryChildIds.push(removedId);
  boundaryChildren.push({
    block_id: removedId,
    parent_id: boundaryCalloutId,
    block_type: DocxBlockType.Text,
    text: {
      elements: labeledTextElements("Removed / Breaking Behaviors", removedSummary),
      style: { folded: false },
    },
  });

  addRootBlock({
    block_id: boundaryCalloutId,
    block_type: DocxBlockType.Callout,
    children: boundaryChildIds,
    callout: {
      background_color: 5, // Soft blue informational callout
      border_color: 5,
    },
  });
  blocks.push(...boundaryChildren);

  // Determine touched items on Round >= 2 (either explicit `touchedInCurrentRound` or referenced by `revisionDeltas`).
  const deltaReferencedIds = new Set(
    (input.revisionDeltas ?? [])
      .map((d) => d.relatedItemId?.trim())
      .filter((id): id is string => Boolean(id)),
  );
  const deltaReferencedFiles = new Set(
    (input.revisionDeltas ?? [])
      .map((d) => d.targetFile?.trim())
      .filter((f): f is string => Boolean(f)),
  );

  // 2-4. Render every decision / verification item in 1 single-page document with 3-layer TextStyle.folded rules.
  for (const item of input.items) {
    const cleanDecisionHeadline = assertConcreteDecisionHeading(item.decisionHeadline);
    const emojiPrefix = item.tier === "yellow" ? "🟡" : "🟢";
    const fullL1Heading = `${emojiPrefix} ${cleanDecisionHeadline}`;

    const isUntouchedOnFollowUp =
      isFollowUpRound &&
      (item.touchedInCurrentRound === false ||
        (item.touchedInCurrentRound === undefined &&
          (deltaReferencedIds.size > 0 || deltaReferencedFiles.size > 0) &&
          !deltaReferencedIds.has(item.id) &&
          !(item.sourcePath && deltaReferencedFiles.has(item.sourcePath))));

    // L1 Decision-Statement Heading (`Heading1`):
    // Round 1 (or touched sections on Round >= 2): `folded: false` so L2 heading is visible.
    // Round >= 2 untouched sections: `folded: true` so untouched sections collapse cleanly.
    const l1Id = nextId(`l1_${item.id}`);
    addRootBlock({
      block_id: l1Id,
      block_type: DocxBlockType.Heading1,
      heading1: {
        elements: textElements(fullL1Heading),
        style: {
          folded: isUntouchedOnFollowUp,
        },
      },
    });

    // L2 Rationale & Trade-Offs (`Heading2`):
    // Risk-asymmetric default: `🟡` -> `folded: false` (expanded), `🟢` -> `folded: true` (collapsed).
    // On Round >= 2 untouched sections -> `folded: true` (collapsed).
    const l2Folded = isUntouchedOnFollowUp ? true : item.tier === "green";
    const l2Title =
      input.gate === "gate_1"
        ? "Rationale, Trade-Offs & Assumptions"
        : "Verification Summary & Implicit Decisions";
    const l2Id = nextId(`l2_${item.id}`);
    addRootBlock({
      block_id: l2Id,
      block_type: DocxBlockType.Heading2,
      heading2: {
        elements: textElements(l2Title),
        style: {
          folded: l2Folded,
        },
      },
    });

    if (item.sourcePath?.trim()) {
      addRootBlock({
        block_id: nextId(`l2_src_${item.id}`),
        block_type: DocxBlockType.Text,
        text: {
          elements: labeledTextElements("Canonical Source", item.sourcePath.trim()),
        },
      });
    }

    addRootBlock({
      block_id: nextId(`l2_body_${item.id}`),
      block_type: DocxBlockType.Text,
      text: {
        elements: textElements(item.rationale.trim()),
      },
    });

    for (const bullet of item.tradeOffBullets ?? []) {
      const cleanBullet = bullet.trim();
      if (!cleanBullet) {
        continue;
      }
      addRootBlock({
        block_id: nextId(`l2_bullet_${item.id}`),
        block_type: DocxBlockType.Bullet,
        bullet: {
          elements: textElements(cleanBullet),
        },
      });
    }

    // L3 Verbatim Canonical `Spec` Clauses (Gate 1) / Live Test Proofs & Screenshots (Gate 2):
    // ALWAYS defaults to `folded: true`, preserving 100% verbatim fidelity without paraphrasing!
    const l3Title =
      input.gate === "gate_1"
        ? `Verbatim Canonical Spec Clauses${item.sourcePath ? ` (${item.sourcePath})` : ""}`
        : "Verbatim Live Test Proofs & Screenshots";
    const l3Id = nextId(`l3_${item.id}`);
    addRootBlock({
      block_id: l3Id,
      block_type: DocxBlockType.Heading3,
      heading3: {
        elements: textElements(l3Title),
        style: {
          folded: true,
        },
      },
    });

    // Preserve 100% verbatim text without altering or truncating any clause or condition.
    addRootBlock({
      block_id: nextId(`l3_verbatim_${item.id}`),
      block_type: DocxBlockType.Code,
      code: {
        elements: textElements(item.verbatimContent),
        style: {
          wrap: true,
        },
      },
    });

    if (item.ioSampleCode !== undefined && item.ioSampleCode.length > 0) {
      addRootBlock({
        block_id: nextId(`l3_io_${item.id}`),
        block_type: DocxBlockType.Code,
        code: {
          elements: textElements(item.ioSampleCode),
          style: {
            wrap: true,
          },
        },
      });
    }

    if (item.screenshots && item.screenshots.length > 0) {
      for (const shot of item.screenshots) {
        if (shot.caption?.trim()) {
          addRootBlock({
            block_id: nextId(`l3_img_cap_${item.id}`),
            block_type: DocxBlockType.Text,
            text: {
              elements: textElements(`Screenshot: ${shot.caption.trim()}`),
            },
          });
        }
        const imgBlockId = nextId(`l3_img_${item.id}`);
        addRootBlock({
          block_id: imgBlockId,
          block_type: DocxBlockType.Image,
          image: {},
        });
        pendingUploads.push({
          placeholderBlockId: imgBlockId,
          screenshot: shot,
        });
      }
    }
  }

  const gatePrefix = input.gate === "gate_1" ? "[Gate 1 Spec Review]" : "[Gate 2 Acceptance]";
  const docTitle = `${gatePrefix} ${input.title.trim()} (Round ${input.revisionRound})`;

  return {
    title: docTitle,
    rootBlockIds,
    blocks,
    pendingUploads,
  };
}

// ============================================================================
// Secure Gate-2 Test Screenshot Validation & Upload
// ============================================================================

const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MiB

function detectImageFormatFromMagicBytes(
  buf: Buffer,
): ".png" | ".jpg" | ".gif" | ".webp" | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return ".gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  return null;
}

function extensionMatchesFormat(
  ext: string,
  detected: ".png" | ".jpg" | ".gif" | ".webp",
): boolean {
  if (detected === ".jpg") {
    return ext === ".jpg" || ext === ".jpeg";
  }
  return ext === detected;
}

/**
 * Validate and load a local test-generated screenshot within `allowedRootDir`.
 * Enforces path-traversal protection (`resolved.startsWith(sandboxRoot + path.sep)`),
 * extension allowlisting, size bounds, magic-byte inspection, and randomized upload filenames.
 */
export async function readValidatedScreenshotUpload(params: {
  filePath: string;
  allowedRootDir?: string;
  allowedRootDirs?: readonly string[];
  maxBytes?: number;
}): Promise<{ uploadFileName: string; buffer: Buffer }> {
  const maxBytes = params.maxBytes ?? MAX_SCREENSHOT_BYTES;
  if (!params.filePath || params.filePath.includes("\0")) {
    throw new Error("Invalid screenshot file path");
  }

  const candidateRoots = [
    ...(params.allowedRootDirs ?? []),
    ...(params.allowedRootDir ? [params.allowedRootDir] : []),
  ].filter((dir) => dir.trim().length > 0);
  if (candidateRoots.length === 0) {
    throw new Error("At least one allowedRootDir is required to validate screenshot uploads");
  }

  let realCandidate: string | null = null;
  for (const root of candidateRoots) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(path.resolve(root));
    } catch {
      continue;
    }
    const candidateResolved = path.isAbsolute(params.filePath)
      ? path.resolve(params.filePath)
      : path.resolve(realRoot, params.filePath);
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (!candidateResolved.startsWith(rootPrefix)) {
      continue;
    }
    let resolvedReal: string;
    try {
      resolvedReal = await fs.realpath(candidateResolved);
    } catch {
      continue;
    }
    if (!resolvedReal.startsWith(rootPrefix)) {
      throw new Error(
        `Screenshot symlink "${params.filePath}" escapes allowed sandbox directory`,
      );
    }
    realCandidate = resolvedReal;
    break;
  }

  if (!realCandidate) {
    throw new Error(
      `Screenshot path "${params.filePath}" escapes allowed sandbox directory`,
    );
  }

  const ext = path.extname(path.basename(realCandidate)).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported screenshot extension "${ext}"; allowed: .png, .jpg, .jpeg, .gif, .webp`,
    );
  }

  const stat = await fs.stat(realCandidate);
  if (!stat.isFile()) {
    throw new Error(`Screenshot path "${params.filePath}" is not a regular file`);
  }
  if (stat.size <= 0 || stat.size > maxBytes) {
    throw new Error(
      `Screenshot "${path.basename(realCandidate)}" size (${stat.size} bytes) is out of bounds (1..${maxBytes})`,
    );
  }

  const buffer = await fs.readFile(realCandidate);
  const detected = detectImageFormatFromMagicBytes(buffer);
  if (!detected || !extensionMatchesFormat(ext, detected)) {
    throw new Error(
      `Screenshot "${path.basename(realCandidate)}" content magic bytes do not match extension "${ext}"`,
    );
  }

  // TODO(security): Integrate host sandbox malware scanning / image CDR stripping if untrusted binary test artifacts are introduced.
  const uploadFileName = `screenshot-${randomUUID()}${detected}`;
  return {
    uploadFileName,
    buffer,
  };
}

/**
 * Render and publish a single-page Gate-1 or Gate-2 review Cloud Doc into Feishu `docx`,
 * uploading any Gate-2 test screenshots into their L3 `Image` blocks.
 */
export async function publishSinglePageReviewDoc(params: {
  client: FeishuSdkClient;
  folderToken?: string;
  existingDocToken?: string;
  reviewInput: SinglePageReviewDocInput;
  screenshotAllowedRootDir?: string;
  screenshotAllowedRootDirs?: readonly string[];
}): Promise<{
  documentId: string;
  title: string;
  built: BuiltSinglePageReviewDoc;
}> {
  const built = buildSinglePageReviewDocBlocks(params.reviewInput);
  let documentId = params.existingDocToken?.trim() ?? "";

  if (!documentId) {
    const createRes = await params.client.docx.document.create({
      data: {
        title: built.title,
        ...(params.folderToken?.trim() ? { folder_token: params.folderToken.trim() } : {}),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create review Cloud Doc: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    documentId = createRes.data?.document?.document_id ?? "";
    if (!documentId) {
      throw new Error("Feishu docx.document.create returned no document_id");
    }
  } else {
    await clearExistingDocumentChildren(params.client, documentId);
  }

  const descendants = built.blocks.map((block) => ({
    ...block,
    parent_id: block.parent_id ?? documentId,
  }));

  const insertRes = await params.client.docx.documentBlockDescendant.create({
    path: {
      document_id: documentId,
      block_id: documentId,
    },
    data: {
      children_id: built.rootBlockIds,
      descendants: descendants as unknown as NonNullable<
        NonNullable<
          Parameters<FeishuSdkClient["docx"]["documentBlockDescendant"]["create"]>[0]
        >["data"]
      >["descendants"],
      index: 0,
    },
  });
  if (insertRes.code !== undefined && insertRes.code !== 0) {
    throw new Error(
      `Failed to populate review Cloud Doc blocks: ${insertRes.msg ?? String(insertRes.code)}`,
    );
  }

  // Map temporary placeholder block IDs to created Feishu server block IDs if `block_id_relations` is returned.
  const idMap = new Map<string, string>();
  const relations = (
    insertRes.data as
      | {
          block_id_relations?: Array<{ temporary_block_id?: string; block_id?: string }>;
        }
      | undefined
  )?.block_id_relations;
  for (const rel of relations ?? []) {
    if (rel.temporary_block_id && rel.block_id) {
      idMap.set(rel.temporary_block_id, rel.block_id);
    }
  }

  if (built.pendingUploads.length > 0) {
    const allowedRoots = [
      ...(params.screenshotAllowedRootDirs ?? []),
      ...(params.screenshotAllowedRootDir ? [params.screenshotAllowedRootDir] : []),
    ];
    if (allowedRoots.length === 0) {
      throw new Error(
        "screenshotAllowedRootDir is required when publishing review docs with screenshots",
      );
    }

    for (const pending of built.pendingUploads) {
      const targetBlockId = idMap.get(pending.placeholderBlockId) ?? pending.placeholderBlockId;
      const validated = await readValidatedScreenshotUpload({
        filePath: pending.screenshot.filePath,
        allowedRootDirs: allowedRoots,
      });

      const uploadRes = await params.client.drive.media.uploadAll({
        data: {
          file_name: validated.uploadFileName,
          parent_type: "docx_image",
          parent_node: targetBlockId,
          size: validated.buffer.length,
          file: validated.buffer,
          extra: JSON.stringify({ drive_route_token: documentId }),
        },
      });
      const fileToken = uploadRes?.file_token;
      if (!fileToken) {
        throw new Error(
          `Failed to upload Gate-2 screenshot "${pending.screenshot.filePath}": no file_token returned`,
        );
      }

      const patchRes = await params.client.docx.documentBlock.patch({
        path: {
          document_id: documentId,
          block_id: targetBlockId,
        },
        data: {
          replace_image: {
            token: fileToken,
          },
        },
      });
      if (patchRes.code !== undefined && patchRes.code !== 0) {
        throw new Error(
          `Failed to attach screenshot to block "${targetBlockId}": ${patchRes.msg ?? String(patchRes.code)}`,
        );
      }
    }
  }

  return {
    documentId,
    title: built.title,
    built,
  };
}

export async function clearExistingDocumentChildren(
  client: FeishuSdkClient,
  documentId: string,
): Promise<void> {
  const getRes = (await client.docx.documentBlock.get({
    path: {
      document_id: documentId,
      block_id: documentId,
    },
  })) as {
    code?: number;
    msg?: string;
    data?: {
      block?: {
        children?: string[];
      };
    };
  };
  if (getRes.code !== undefined && getRes.code !== 0) {
    throw new Error(
      `Failed to inspect existing document blocks for "${documentId}": ${getRes.msg ?? String(getRes.code)}`,
    );
  }
  const childCount = getRes.data?.block?.children?.length ?? 0;
  if (childCount > 0) {
    const delRes = await client.docx.documentBlockChildren.batchDelete({
      path: {
        document_id: documentId,
        block_id: documentId,
      },
      data: {
        start_index: 0,
        end_index: childCount,
      },
    });
    if (delRes.code !== undefined && delRes.code !== 0) {
      throw new Error(
        `Failed to clear document blocks for "${documentId}": ${delRes.msg ?? String(delRes.code)}`,
      );
    }
  }
}

// ============================================================================
// Canonical Git `proposal.md` / `specs/**` Quote-to-Source Mapping Helper
// ============================================================================

export interface CanonicalSpecFileContent {
  /** Canonical path relative to `spec/` or change root, e.g. `proposal.md` or `specs/auth/session.md`. */
  relativePath: string;
  content: string;
}

export interface QuoteSourceMatch {
  relativePath: string;
  startLine: number;
  endLine: number;
  matchedExcerpt: string;
}

function normalizeWhitespaceForMatch(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Map a Maintainer's inline Cloud Doc selection `quote` back to the exact canonical
 * Git `proposal.md` / `specs/<domain>/<capability>.md` file and line range.
 */
export function mapCommentQuoteToCanonicalFiles(
  quote: string,
  files: readonly CanonicalSpecFileContent[],
): QuoteSourceMatch[] {
  const trimmedQuote = quote.trim();
  if (!trimmedQuote) {
    return [];
  }

  const matches: QuoteSourceMatch[] = [];
  const normalizedQuote = normalizeWhitespaceForMatch(trimmedQuote);

  for (const file of files) {
    // 1. Direct exact substring match
    const exactIdx = file.content.indexOf(trimmedQuote);
    if (exactIdx !== -1) {
      const before = file.content.slice(0, exactIdx);
      const startLine = before.split("\n").length;
      const lineSpan = trimmedQuote.split("\n").length;
      matches.push({
        relativePath: file.relativePath,
        startLine,
        endLine: startLine + lineSpan - 1,
        matchedExcerpt: trimmedQuote,
      });
      continue;
    }

    // 2. Whitespace-normalized multi-line match across canonical Markdown lines
    const lines = file.content.split(/\r?\n/);
    for (let start = 0; start < lines.length; start += 1) {
      let windowText = "";
      for (let end = start; end < Math.min(lines.length, start + 30); end += 1) {
        windowText = windowText ? `${windowText} ${lines[end] ?? ""}` : (lines[end] ?? "");
        const normalizedWindow = normalizeWhitespaceForMatch(windowText);
        if (normalizedWindow.includes(normalizedQuote)) {
          matches.push({
            relativePath: file.relativePath,
            startLine: start + 1,
            endLine: end + 1,
            matchedExcerpt: lines.slice(start, end + 1).join("\n").trim(),
          });
          start = end;
          break;
        }
      }
    }
  }

  return matches;
}

// ============================================================================
// Canonical Git `proposal.md` + Delta `specs/**` -> Gate-1 Single-Page Builder
// ============================================================================

export interface Gate1ChangeFilesInput {
  taskSlug: string;
  revisionRound: number;
  proposalMarkdown: string;
  /** Delta spec files relative to `changes/<slug>/`, e.g. `specs/auth/session.md`. */
  deltaSpecFiles: readonly CanonicalSpecFileContent[];
  /** Optional risk-tier and conclusion-first headline overrides produced by the pre-review auditor. */
  itemclassifications?: Record<
    string,
    {
      tier?: ReviewItemTier;
      decisionHeadline?: string;
      rationale?: string;
      tradeOffBullets?: string[];
      touchedInCurrentRound?: boolean;
    }
  >;
  revisionDeltas?: RevisionDeltaEntry[];
}

function extractMarkdownH2Section(markdown: string, headingName: string): string {
  const lines = markdown.split(/\r?\n/);
  const targetLower = headingName.toLowerCase();
  let capturing = false;
  const collected: string[] = [];

  for (const line of lines) {
    const h2 = /^##\s+(.+)$/.exec(line.trim());
    if (h2) {
      if (capturing) {
        break;
      }
      if ((h2[1] ?? "").trim().toLowerCase() === targetLower) {
        capturing = true;
      }
      continue;
    }
    if (capturing) {
      collected.push(line);
    }
  }
  return collected.join("\n").trim();
}

function extractBulletsOrLines(section: string): string[] {
  if (!section) {
    return [];
  }
  return section
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function firstSentenceSummary(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return fallback;
  }
  const match = /^(.+?[.!?])(?:\s|$)/.exec(collapsed);
  return match?.[1]?.trim() ?? collapsed;
}

/**
 * Deterministically inline canonical `proposal.md` (`Why`, `Out of Scope`, `Global Updates`)
 * and all delta `specs/<domain>/<capability>.md` clauses (`ADDED`/`MODIFIED`/`REMOVED`) into
 * a unified `SinglePageReviewDocInput` while preserving 100% verbatim L3 clauses.
 */
export function buildGate1ReviewInputFromChangeFiles(
  input: Gate1ChangeFilesInput,
): SinglePageReviewDocInput {
  const titleMatch = /^#\s+(?:Change Proposal:\s*)?(.+)$/m.exec(input.proposalMarkdown);
  const title = titleMatch?.[1]?.trim() || input.taskSlug;

  const whySection = extractMarkdownH2Section(input.proposalMarkdown, "Why");
  const outOfScopeSection = extractMarkdownH2Section(input.proposalMarkdown, "Out of Scope");
  const globalUpdatesSection = extractMarkdownH2Section(
    input.proposalMarkdown,
    "Global Updates",
  );

  const goalSummary = firstSentenceSummary(whySection, `Deliver change ${input.taskSlug}.`);
  const outOfScope = extractBulletsOrLines(outOfScopeSection);
  const removedOrBreaking: string[] = [];
  const items: ReviewDecisionItem[] = [];

  if (globalUpdatesSection) {
    const itemId = "proposal_global_updates";
    const override = input.itemclassifications?.[itemId];
    items.push({
      id: itemId,
      tier: override?.tier ?? "yellow",
      sourcePath: "proposal.md",
      decisionHeadline:
        override?.decisionHeadline ??
        `Apply globalOVERVIEW/CONSTITUTION updates defined in proposal.md`.replace(
          "globalOVERVIEW",
          "global OVERVIEW",
        ),
      rationale:
        override?.rationale ??
        "Global Updates modify project-wide OVERVIEW.md or CONSTITUTION.md governance rules and require explicit Maintainer confirmation.",
      ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
      verbatimContent: `## Global Updates\n\n${globalUpdatesSection}`,
      ...(override?.touchedInCurrentRound !== undefined
        ? { touchedInCurrentRound: override.touchedInCurrentRound }
        : {}),
    });
  }

  for (const specFile of input.deltaSpecFiles) {
    const lines = specFile.content.split(/\r?\n/);
    let currentDeltaOp = "UPDATED";
    let currentReqTitle: string | null = null;
    let currentReqLines: string[] = [];
    let reqIdx = 0;

    const flushRequirement = () => {
      if (!currentReqTitle) {
        return;
      }
      const verbatimBlock = currentReqLines.join("\n").trim();
      if (currentDeltaOp === "REMOVED") {
        removedOrBreaking.push(`${currentReqTitle} (${specFile.relativePath})`);
      }
      reqIdx += 1;
      const itemId = `${specFile.relativePath}#req_${reqIdx}`;
      const override =
        input.itemclassifications?.[itemId] ?? input.itemclassifications?.[currentReqTitle];

      const requirementBodyLines = currentReqLines
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("-") && !l.startsWith("#"));
      const autoHeadline = firstSentenceSummary(
        requirementBodyLines[0] ?? "",
        `${currentDeltaOp}: ${currentReqTitle} in ${specFile.relativePath}`,
      );
      const concreteHeadline =
        autoHeadline.length >= 12
          ? autoHeadline
          : `${currentDeltaOp} requirement "${currentReqTitle}" in ${specFile.relativePath}`;

      items.push({
        id: itemId,
        tier: override?.tier ?? (currentDeltaOp === "REMOVED" ? "yellow" : "green"),
        sourcePath: specFile.relativePath,
        decisionHeadline: override?.decisionHeadline ?? concreteHeadline,
        rationale:
          override?.rationale ??
          `${currentDeltaOp} requirement "${currentReqTitle}" in ${specFile.relativePath}.`,
        ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
        verbatimContent: verbatimBlock,
        ...(override?.touchedInCurrentRound !== undefined
          ? { touchedInCurrentRound: override.touchedInCurrentRound }
          : {}),
      });

      currentReqTitle = null;
      currentReqLines = [];
    };

    for (const line of lines) {
      const h2Delta = /^##\s+(ADDED|MODIFIED|REMOVED)\s+Requirements/i.exec(line.trim());
      if (h2Delta) {
        flushRequirement();
        currentDeltaOp = (h2Delta[1] ?? "UPDATED").toUpperCase();
        continue;
      }

      const h3Req = /^###\s+(?:Requirement:\s*)?(.+)$/.exec(line.trim());
      if (h3Req) {
        flushRequirement();
        currentReqTitle = (h3Req[1] ?? "").trim();
        currentReqLines = [line];
        continue;
      }

      if (currentReqTitle !== null) {
        currentReqLines.push(line);
      }
    }
    flushRequirement();

    // If a delta capability spec uses direct H2/H3 requirement sections without `### Requirement:`, inline full file verbatim
    if (reqIdx === 0 && specFile.content.trim().length > 0) {
      const itemId = `${specFile.relativePath}#full`;
      const override = input.itemclassifications?.[itemId];
      items.push({
        id: itemId,
        tier: override?.tier ?? "green",
        sourcePath: specFile.relativePath,
        decisionHeadline:
          override?.decisionHeadline ??
          `Define capability requirements in ${specFile.relativePath}`,
        rationale:
          override?.rationale ?? `Inlined specification clauses from ${specFile.relativePath}.`,
        ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
        verbatimContent: specFile.content.trim(),
        ...(override?.touchedInCurrentRound !== undefined
          ? { touchedInCurrentRound: override.touchedInCurrentRound }
          : {}),
      });
    }
  }

  return {
    gate: "gate_1",
    taskSlug: input.taskSlug,
    title,
    revisionRound: input.revisionRound,
    goalSummary,
    outOfScope,
    removedOrBreaking,
    ...(input.revisionDeltas ? { revisionDeltas: input.revisionDeltas } : {}),
    items,
  };
}

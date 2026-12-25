import {
  DocxBlockType,
  type DocxBlockNode,
  type DocxTextElement,
  type FeishuSdkClient,
  type GateKind,
} from "../types.js";
import { replaceDocumentDescendants } from "./docx-client.js";
import type {
  BuiltSinglePageReviewDoc,
  PendingDocxImageUpload,
  PostGate1SpecDeltaCalloutEntry,
  ReviewDecisionItem,
  RevisionDeltaEntry,
  SinglePageReviewDocInput,
} from "./review-schema.js";
import { uploadAndAttachDocxScreenshots } from "./screenshot-upload.js";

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

interface ReviewDocBuildContext {
  readonly blocks: DocxBlockNode[];
  readonly rootBlockIds: string[];
  readonly pendingUploads: PendingDocxImageUpload[];
  nextId(prefix: string): string;
  addRootBlock(block: DocxBlockNode): void;
}

function createReviewDocBuildContext(): ReviewDocBuildContext {
  const blocks: DocxBlockNode[] = [];
  const rootBlockIds: string[] = [];
  const pendingUploads: PendingDocxImageUpload[] = [];
  let seq = 0;

  return {
    blocks,
    rootBlockIds,
    pendingUploads,
    nextId(prefix: string): string {
      return `${prefix}_${++seq}`;
    },
    addRootBlock(block: DocxBlockNode): void {
      rootBlockIds.push(block.block_id);
      blocks.push(block);
    },
  };
}

function appendRevisionDeltaCallout(
  ctx: ReviewDocBuildContext,
  revisionRound: number,
  revisionDeltas: readonly RevisionDeltaEntry[],
): void {
  const deltaCalloutId = ctx.nextId("callout_rev_delta");
  const deltaChildIds: string[] = [];

  const headerTextId = ctx.nextId("rev_delta_title");
  deltaChildIds.push(headerTextId);
  const childBlocks: DocxBlockNode[] = [
    {
      block_id: headerTextId,
      parent_id: deltaCalloutId,
      block_type: DocxBlockType.Text,
      text: {
        elements: textElements(
          `Revision Delta vs. Last Review (Round ${revisionRound})`,
          true,
        ),
        style: { folded: false },
      },
    },
  ];

  for (const delta of revisionDeltas) {
    const bulletId = ctx.nextId("rev_delta_item");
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

  ctx.addRootBlock({
    block_id: deltaCalloutId,
    block_type: DocxBlockType.Callout,
    children: deltaChildIds,
    callout: {
      background_color: 3, // Light amber highlight
      border_color: 3,
    },
  });
  ctx.blocks.push(...childBlocks);
}

function appendPostGate1SpecDeltaCallout(
  ctx: ReviewDocBuildContext,
  postGate1SpecDeltas: readonly PostGate1SpecDeltaCalloutEntry[],
): void {
  const specDeltaCalloutId = ctx.nextId("callout_post_gate1_spec_delta");
  const specDeltaChildIds: string[] = [];
  const specDeltaTitleId = ctx.nextId("post_gate1_spec_delta_title");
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
  for (const specDelta of postGate1SpecDeltas) {
    const bulletId = ctx.nextId("post_gate1_spec_delta_item");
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
  ctx.addRootBlock({
    block_id: specDeltaCalloutId,
    block_type: DocxBlockType.Callout,
    children: specDeltaChildIds,
    callout: {
      background_color: 3,
      border_color: 3,
    },
  });
  ctx.blocks.push(...specDeltaBlocks);
}

function appendTopBoundaryCallout(
  ctx: ReviewDocBuildContext,
  input: Pick<SinglePageReviewDocInput, "goalSummary" | "outOfScope" | "removedOrBreaking">,
): void {
  const boundaryCalloutId = ctx.nextId("callout_boundaries");
  const boundaryChildIds: string[] = [];
  const boundaryChildren: DocxBlockNode[] = [];

  const goalTextId = ctx.nextId("boundary_goal");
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
  const outOfScopeId = ctx.nextId("boundary_oos");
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
  const removedId = ctx.nextId("boundary_removed");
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

  ctx.addRootBlock({
    block_id: boundaryCalloutId,
    block_type: DocxBlockType.Callout,
    children: boundaryChildIds,
    callout: {
      background_color: 5, // Soft blue informational callout
      border_color: 5,
    },
  });
  ctx.blocks.push(...boundaryChildren);
}

function appendReviewDecisionItemBlocks(params: {
  readonly ctx: ReviewDocBuildContext;
  readonly item: ReviewDecisionItem;
  readonly gate: GateKind;
  readonly isFollowUpRound: boolean;
  readonly deltaReferencedIds: ReadonlySet<string>;
  readonly deltaReferencedFiles: ReadonlySet<string>;
}): void {
  const {
    ctx,
    item,
    gate,
    isFollowUpRound,
    deltaReferencedIds,
    deltaReferencedFiles,
  } = params;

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

  ctx.addRootBlock({
    block_id: ctx.nextId(`l1_${item.id}`),
    block_type: DocxBlockType.Heading1,
    heading1: {
      elements: textElements(fullL1Heading),
      style: {
        folded: isUntouchedOnFollowUp,
      },
    },
  });

  const l2Folded = isUntouchedOnFollowUp ? true : item.tier === "green";
  const l2Title =
    gate === "gate_1"
      ? "Rationale, Trade-Offs & Assumptions"
      : "Verification Summary & Implicit Decisions";
  ctx.addRootBlock({
    block_id: ctx.nextId(`l2_${item.id}`),
    block_type: DocxBlockType.Heading2,
    heading2: {
      elements: textElements(l2Title),
      style: {
        folded: l2Folded,
      },
    },
  });

  if (item.sourcePath?.trim()) {
    ctx.addRootBlock({
      block_id: ctx.nextId(`l2_src_${item.id}`),
      block_type: DocxBlockType.Text,
      text: {
        elements: labeledTextElements("Canonical Source", item.sourcePath.trim()),
      },
    });
  }

  ctx.addRootBlock({
    block_id: ctx.nextId(`l2_body_${item.id}`),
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
    ctx.addRootBlock({
      block_id: ctx.nextId(`l2_bullet_${item.id}`),
      block_type: DocxBlockType.Bullet,
      bullet: {
        elements: textElements(cleanBullet),
      },
    });
  }

  const l3Title =
    gate === "gate_1"
      ? `Verbatim Canonical Spec Clauses${item.sourcePath ? ` (${item.sourcePath})` : ""}`
      : "Verbatim Live Test Proofs & Screenshots";
  ctx.addRootBlock({
    block_id: ctx.nextId(`l3_${item.id}`),
    block_type: DocxBlockType.Heading3,
    heading3: {
      elements: textElements(l3Title),
      style: {
        folded: true,
      },
    },
  });

  ctx.addRootBlock({
    block_id: ctx.nextId(`l3_verbatim_${item.id}`),
    block_type: DocxBlockType.Code,
    code: {
      elements: textElements(item.verbatimContent),
      style: {
        wrap: true,
      },
    },
  });

  if (item.ioSampleCode !== undefined && item.ioSampleCode.length > 0) {
    ctx.addRootBlock({
      block_id: ctx.nextId(`l3_io_${item.id}`),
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
        ctx.addRootBlock({
          block_id: ctx.nextId(`l3_img_cap_${item.id}`),
          block_type: DocxBlockType.Text,
          text: {
            elements: textElements(`Screenshot: ${shot.caption.trim()}`),
          },
        });
      }
      const imgBlockId = ctx.nextId(`l3_img_${item.id}`);
      ctx.addRootBlock({
        block_id: imgBlockId,
        block_type: DocxBlockType.Image,
        image: {},
      });
      ctx.pendingUploads.push({
        placeholderBlockId: imgBlockId,
        screenshot: shot,
      });
    }
  }
}

/**
 * Build the Feishu `docx` block tree for a unified single-page Gate-1 or Gate-2 review Cloud Doc
 * using 3-layer risk-asymmetric `TextStyle.folded` collapsing.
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

  const ctx = createReviewDocBuildContext();

  if (isFollowUpRound && input.revisionDeltas && input.revisionDeltas.length > 0) {
    appendRevisionDeltaCallout(ctx, input.revisionRound, input.revisionDeltas);
  }

  if (
    input.gate === "gate_2" &&
    input.postGate1SpecDeltas &&
    input.postGate1SpecDeltas.length > 0
  ) {
    appendPostGate1SpecDeltaCallout(ctx, input.postGate1SpecDeltas);
  }

  appendTopBoundaryCallout(ctx, input);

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

  for (const item of input.items) {
    appendReviewDecisionItemBlocks({
      ctx,
      item,
      gate: input.gate,
      isFollowUpRound,
      deltaReferencedIds,
      deltaReferencedFiles,
    });
  }

  const gatePrefix = input.gate === "gate_1" ? "[Gate 1 Spec Review]" : "[Gate 2 Acceptance]";
  const docTitle = `${gatePrefix} ${input.title.trim()} (Round ${input.revisionRound})`;

  return {
    title: docTitle,
    rootBlockIds: ctx.rootBlockIds,
    blocks: ctx.blocks,
    pendingUploads: ctx.pendingUploads,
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
  const isExisting = Boolean(documentId);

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
  }

  const { blockIdMap } = await replaceDocumentDescendants({
    client: params.client,
    documentId,
    rootBlockIds: built.rootBlockIds,
    blocks: built.blocks,
    clearExisting: isExisting,
    errorContext: "Failed to populate review Cloud Doc blocks",
  });

  await uploadAndAttachDocxScreenshots({
    client: params.client,
    documentId,
    pendingUploads: built.pendingUploads,
    blockIdMap,
    screenshotAllowedRootDir: params.screenshotAllowedRootDir,
    screenshotAllowedRootDirs: params.screenshotAllowedRootDirs,
  });

  return {
    documentId,
    title: built.title,
    built,
  };
}

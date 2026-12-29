import {
  approvalPhaseToGateKind,
  buildReviewFoldItem,
  gateKindToApprovalPhase,
  type ApprovalPhase,
  type ReviewFoldItem,
  type ReviewSubmission,
} from "../../docs/review-schema.js";
import type {
  BatchDocumentComment,
  CardKitV2Card,
  CardKitV2Column,
  CardKitV2Element,
  CardKitV2InteractiveContainer,
  CardKitV2NonFormElement,
  CardKitV2TagColor,
  GateKind,
  RiskTier,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  escapeCardMarkdownOutsideCode,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  MAX_SAFE_CARDKIT_JSON_BYTES,
  neutralizeNonFeishuMarkdownImages,
} from "../schema-guard.js";

export const APPROVAL_CARD_ACTIONS = {
  SET_ZOOM: "approval.zoom",
  TOGGLE_ITEM: "approval.toggle_item",
  TOGGLE_CHECKER: "approval.toggle_checker",
  APPROVE: "approval.approve",
  SUBMIT_CHANGES: "approval.submit_changes",
  /** @deprecated Legacy action alias preserved for self-healing stale cards. */
  REQUEST_CHANGES: "approval.request_changes",
  /** @deprecated Legacy action alias preserved for self-healing stale cards. */
  REJECT_WITH_REASON: "approval.reject_with_reason",
  BEGIN_OVERRIDE: "approval.begin_override",
  CANCEL_OVERRIDE: "approval.cancel_override",
  CONFIRM_OVERRIDE: "approval.confirm_override",
} as const;

export type ApprovalCardZoomLevel = "points" | "brief" | "full";

export const APPROVAL_ZOOM_LEVELS = [
  { level: "points" as const, label: "Points", elementId: "az_pts" },
  { level: "brief" as const, label: "Brief", elementId: "az_brf" },
  { level: "full" as const, label: "Full", elementId: "az_full" },
] as const;

export type FlaggedDecisionCategory =
  | "global_update"
  | "new_dependency"
  | "ai_assumption"
  | "implicit_coding_decision"
  | "not_verified";

export interface FlaggedDecisionItem {
  id: string;
  label: string;
  category?: FlaggedDecisionCategory;
}

export interface GateApprovalResolution {
  gate: GateKind;
  phase?: ApprovalPhase;
  projectId: string;
  taskSlug: string;
  revisionRound: number;
  decision: "Approved" | "Rejected";
  handledById: string;
  handledByName: string;
  remark?: string;
  checkedDecisionIds?: string[];
  cloudDocComments?: BatchDocumentComment[];
  isRedOverride?: boolean;
  source: "thread_card" | "dm_card";
  resolvedAt: string;
}

export interface ApprovalVerifiedWakeEvent {
  readonly kind: "approval_verified";
  readonly phase: ApprovalPhase;
  readonly workflow: string;
  readonly projectId: string;
  readonly revisionRound: number;
  readonly approvedBy: string;
  readonly approvedByName: string;
  readonly checkedItems: string[];
  readonly remark?: string;
  readonly isRedOverride?: boolean;
  readonly resolvedAt: string;
}

export interface MaintainerApprovalCardBuildParams {
  approvalSessionId: string;
  projectId: string;
  taskSlug: string;
  /** Canonical review phase (`"plan"` or `"acceptance"`). Derived from `gate` if omitted. */
  phase?: ApprovalPhase;
  /** Legacy gate kind (`"gate_1"` or `"gate_2"`). Derived from `phase` if omitted. */
  gate?: GateKind;
  revisionRound: number;
  riskTier?: RiskTier;
  /** Point-first TextFold review submission driving the card body directly. */
  reviewSubmission?: ReviewSubmission;
  /** Active global TextFold level (`"points"` | `"brief"` | `"full"`). Default: `"points"`. */
  zoomLevel?: ApprovalCardZoomLevel;
  /** Per-item TextFold level overrides (`idx -> "points" | "brief" | "full"`). */
  itemLevels?:
    | ReadonlyMap<number, ApprovalCardZoomLevel>
    | Readonly<Record<number, ApprovalCardZoomLevel>>;
  /** Legacy fallback: 0-indexed item numbers unfolded directly to `"full"` when `itemLevels` is omitted. */
  openItemIndices?: Iterable<number>;
  verdictSummary?: string;
  l1DecisionHeadlines?: readonly string[];
  flaggedDecisions?: readonly FlaggedDecisionItem[];
  blockingFindings?: readonly string[];
  checkedDecisionIds?: Iterable<string>;
  overrideConfirmStep?: boolean;
  resolution?: GateApprovalResolution;
  /** When set, renders the card locked in-place as `Superseded by Round <N>`. */
  supersededByRound?: number;
  /** When set, renders the card locked in-place as `Closed`. */
  closedReason?: string;
  deliveryMode?: "thread" | "dm";
}

export function resolvePhaseAndGate(params: {
  phase?: ApprovalPhase;
  gate?: GateKind;
}): { phase: ApprovalPhase; gate: GateKind } {
  if (params.phase) {
    return {
      phase: params.phase,
      gate: params.gate ?? approvalPhaseToGateKind(params.phase),
    };
  }
  const gate: GateKind = params.gate ?? "gate_1";
  return {
    phase: gateKindToApprovalPhase(gate),
    gate,
  };
}

export function deriveRiskTier(params: {
  riskTier?: RiskTier;
  reviewSubmission?: ReviewSubmission;
  blockingFindings?: readonly string[];
}): RiskTier {
  if (params.riskTier === "red") {
    return "red";
  }
  const blockers =
    params.blockingFindings ?? params.reviewSubmission?.blockingFindings ?? [];
  if (blockers.length > 0) {
    return "red";
  }
  return params.riskTier ?? "green";
}

export function phaseDisplayTitle(phase: ApprovalPhase): string {
  return phase === "plan" ? "Plan Review" : "Outcome Acceptance";
}

export const ZOOM_LEVEL_RANK: Record<ApprovalCardZoomLevel, number> = {
  points: 0,
  brief: 1,
  full: 2,
};

export function normalizeZoomLevel(raw: unknown): ApprovalCardZoomLevel {
  if (raw === "points" || raw === "brief" || raw === "full") {
    return raw;
  }
  return "points";
}

function isValidZoomLevel(raw: unknown): raw is ApprovalCardZoomLevel {
  return raw === "points" || raw === "brief" || raw === "full";
}

function parseStatelessItemIndex(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return undefined;
}

export function computeNextItemZoomLevel(
  current: ApprovalCardZoomLevel,
  globalZoomLevel: ApprovalCardZoomLevel,
  item?: ReviewFoldItem,
): ApprovalCardZoomLevel {
  if (item && !item.hasMoreFromPoints) {
    return current;
  }
  if (item && !item.hasMoreFromBrief) {
    // 2-sentence item with zero 3rd+ sentences, code blocks, or screenshots (`Brief` === `Full`).
    if (current === "points") {
      return globalZoomLevel === "brief" ? "brief" : "full";
    }
    return "points";
  }
  if (item && !item.secondSentence) {
    // 1-sentence item + code/screenshot (`Points` prose === `Brief` prose, media shown at `Full`).
    if (current === "full") {
      return globalZoomLevel === "brief" ? "brief" : "points";
    }
    return "full";
  }
  if (current === "points") {
    return "brief";
  }
  if (current === "brief") {
    return "full";
  }
  return "points";
}

function deriveLocallyUnfoldedSet(
  zoomLevel: ApprovalCardZoomLevel,
  itemLevels: ReadonlyMap<number, ApprovalCardZoomLevel>,
): Set<number> {
  const out = new Set<number>();
  const globalRank = ZOOM_LEVEL_RANK[zoomLevel];
  for (const [idx, lvl] of itemLevels) {
    if (ZOOM_LEVEL_RANK[lvl] > globalRank) {
      out.add(idx);
    }
  }
  return out;
}

export function computeNextStatelessTextFoldView(params: {
  readonly action: string;
  readonly actionValue: Record<string, unknown>;
  readonly currentZoomLevel: ApprovalCardZoomLevel;
  readonly currentItemLevels?: ReadonlyMap<number, ApprovalCardZoomLevel>;
  readonly currentOpenItems?: ReadonlySet<number>;
  readonly items?: readonly ReviewFoldItem[];
  readonly itemCount: number;
}): {
  readonly handled: boolean;
  readonly zoomLevel: ApprovalCardZoomLevel;
  readonly itemLevels: Map<number, ApprovalCardZoomLevel>;
  readonly openItems: Set<number>;
} {
  if (params.action === APPROVAL_CARD_ACTIONS.SET_ZOOM) {
    return {
      handled: true,
      zoomLevel: normalizeZoomLevel(params.actionValue.zoomLevel),
      itemLevels: new Map<number, ApprovalCardZoomLevel>(),
      openItems: new Set<number>(),
    };
  }
  if (params.action === APPROVAL_CARD_ACTIONS.TOGGLE_ITEM) {
    const nextZoom: ApprovalCardZoomLevel = isValidZoomLevel(params.actionValue.zoomLevel)
      ? params.actionValue.zoomLevel
      : params.currentZoomLevel;
    const nextItemLevels = new Map<number, ApprovalCardZoomLevel>();

    const rawItemLevels = params.actionValue.itemLevels;
    if (
      rawItemLevels !== null &&
      typeof rawItemLevels === "object" &&
      !Array.isArray(rawItemLevels)
    ) {
      for (const [rawKey, rawLvl] of Object.entries(
        rawItemLevels as Record<string, unknown>,
      )) {
        const parsed = parseStatelessItemIndex(rawKey);
        if (
          parsed !== undefined &&
          parsed < params.itemCount &&
          isValidZoomLevel(rawLvl) &&
          rawLvl !== nextZoom
        ) {
          nextItemLevels.set(parsed, rawLvl);
        }
      }
    } else if (Array.isArray(params.actionValue.openItems)) {
      if (nextZoom !== "full") {
        for (const entry of params.actionValue.openItems) {
          const parsed = parseStatelessItemIndex(entry);
          if (parsed !== undefined && parsed < params.itemCount) {
            nextItemLevels.set(parsed, "full");
          }
        }
      }
    } else if (params.currentItemLevels) {
      for (const [idx, lvl] of params.currentItemLevels) {
        if (idx >= 0 && idx < params.itemCount && lvl !== nextZoom) {
          nextItemLevels.set(idx, lvl);
        }
      }
    } else if (params.currentOpenItems && nextZoom !== "full") {
      for (const existing of params.currentOpenItems) {
        if (existing >= 0 && existing < params.itemCount) {
          nextItemLevels.set(existing, "full");
        }
      }
    }

    const targetIdx = parseStatelessItemIndex(params.actionValue.itemIndex);
    const targetItem =
      targetIdx !== undefined ? params.items?.[targetIdx] : undefined;
    if (
      targetIdx !== undefined &&
      targetIdx < params.itemCount &&
      (!targetItem || targetItem.hasMoreFromPoints)
    ) {
      const prevLevel = nextItemLevels.get(targetIdx) ?? nextZoom;
      const cycledLevel = computeNextItemZoomLevel(
        prevLevel,
        nextZoom,
        targetItem,
      );
      if (cycledLevel === nextZoom) {
        nextItemLevels.delete(targetIdx);
      } else {
        nextItemLevels.set(targetIdx, cycledLevel);
      }
    }

    return {
      handled: true,
      zoomLevel: nextZoom,
      itemLevels: nextItemLevels,
      openItems: deriveLocallyUnfoldedSet(nextZoom, nextItemLevels),
    };
  }

  const fallbackLevels = new Map<number, ApprovalCardZoomLevel>();
  if (params.currentItemLevels) {
    for (const [idx, lvl] of params.currentItemLevels) {
      if (idx >= 0 && idx < params.itemCount && lvl !== params.currentZoomLevel) {
        fallbackLevels.set(idx, lvl);
      }
    }
  } else if (params.currentOpenItems && params.currentZoomLevel !== "full") {
    for (const idx of params.currentOpenItems) {
      if (idx >= 0 && idx < params.itemCount) {
        fallbackLevels.set(idx, "full");
      }
    }
  }
  return {
    handled: false,
    zoomLevel: params.currentZoomLevel,
    itemLevels: fallbackLevels,
    openItems: deriveLocallyUnfoldedSet(params.currentZoomLevel, fallbackLevels),
  };
}

function stripOuterBold(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.startsWith("**") &&
    trimmed.endsWith("**") &&
    trimmed.length > 4 &&
    !trimmed.slice(2, -2).includes("**")
  ) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

export function resolveFoldItems(
  params: Pick<
    MaintainerApprovalCardBuildParams,
    "reviewSubmission" | "flaggedDecisions" | "l1DecisionHeadlines"
  >,
): ReviewFoldItem[] {
  if (params.reviewSubmission && params.reviewSubmission.items.length > 0) {
    return [...params.reviewSubmission.items];
  }
  const fallbackLines = [
    ...(params.flaggedDecisions ?? []).map((f) => f.label),
    ...(params.l1DecisionHeadlines ?? []),
  ]
    .map((line) => line.replace(/^[🔴🟡🟢]\s*/u, "").trim())
    .filter((line) => line.length > 0);
  return fallbackLines.map((line, idx) =>
    buildReviewFoldItem({
      index: idx + 1,
      rawLines: [line],
      allowResolvedImageKeys: true,
    }),
  );
}

function buildTopBarPresentation(params: {
  phase: ApprovalPhase;
  title?: string;
  taskSlug: string;
  riskTier: RiskTier;
  resolution?: GateApprovalResolution;
  supersededByRound?: number;
  closedReason?: string;
}): {
  phaseTitle: string;
  summaryTitle: string;
  statusTag?: { label: string; color: CardKitV2TagColor };
} {
  const phaseTitle = phaseDisplayTitle(params.phase);
  const subject = params.title?.trim() || params.taskSlug;
  const summaryTitle = `${phaseTitle} · ${subject}`;

  if (params.supersededByRound !== undefined) {
    return {
      phaseTitle,
      summaryTitle,
      statusTag: { label: "Superseded", color: "neutral" },
    };
  }
  if (params.closedReason !== undefined) {
    return {
      phaseTitle,
      summaryTitle,
      statusTag: { label: "Closed", color: "neutral" },
    };
  }
  if (params.resolution) {
    const approved = params.resolution.decision === "Approved";
    return {
      phaseTitle,
      summaryTitle,
      statusTag: approved
        ? { label: "Approved", color: "green" }
        : { label: "Changes Requested", color: "orange" },
    };
  }
  if (params.riskTier === "red") {
    return {
      phaseTitle,
      summaryTitle,
      statusTag: { label: "Blocking", color: "red" },
    };
  }
  return {
    phaseTitle,
    summaryTitle,
  };
}

function buildApprovalTopBar(params: {
  readonly phaseTitle: string;
  readonly revisionRound: number;
  readonly statusTag?: { readonly label: string; readonly color: CardKitV2TagColor };
  readonly showZoomSwitch: boolean;
  readonly zoomLevel: ApprovalCardZoomLevel;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const leftLabel = params.statusTag
    ? `**${params.phaseTitle}** · R${params.revisionRound} ${formatMarkdownTextTag(params.statusTag.label, params.statusTag.color)}`
    : `**${params.phaseTitle}** · R${params.revisionRound}`;

  const topBarColumns: CardKitV2Column[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [
        {
          tag: "markdown",
          element_id: "appr_title",
          content: leftLabel,
        },
      ],
    },
  ];

  if (params.showZoomSwitch) {
    topBarColumns.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      horizontal_align: "right",
      elements: [
        {
          tag: "column_set",
          element_id: "appr_zoom_bar",
          flex_mode: "none",
          horizontal_spacing: "small",
          horizontal_align: "right",
          columns: APPROVAL_ZOOM_LEVELS.map((z) => ({
            tag: "column" as const,
            width: "auto" as const,
            vertical_align: "center" as const,
            elements: [
              {
                tag: "button" as const,
                element_id: z.elementId,
                type:
                  params.zoomLevel === z.level
                    ? ("primary" as const)
                    : ("default" as const),
                size: "tiny" as const,
                text: { tag: "plain_text" as const, content: z.label },
                behaviors: [
                  {
                    type: "callback" as const,
                    value: {
                      ...params.basePayload,
                      action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
                      zoomLevel: z.level,
                    },
                  },
                ],
              },
            ],
          })),
        },
      ],
    });
  }

  return {
    tag: "column_set",
    element_id: "appr_topbar",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: topBarColumns,
  };
}

function buildApprovalLeadElements(
  params: MaintainerApprovalCardBuildParams,
  phase: ApprovalPhase,
): CardKitV2Element[] {
  const leadText =
    params.reviewSubmission?.goal?.trim() ||
    params.verdictSummary?.trim() ||
    `Round ${params.revisionRound} ${phaseDisplayTitle(phase)} ready for review.`;
  const distinctSubmissionTitle =
    params.reviewSubmission?.title?.trim() &&
    params.reviewSubmission.title.trim() !== params.taskSlug
      ? escapeCardMarkdownOutsideCode(params.reviewSubmission.title.trim())
      : "";

  const safeSlug = escapeCardMarkdownText(params.taskSlug);
  const leadHeading = distinctSubmissionTitle
    ? `**${distinctSubmissionTitle}** \`${safeSlug}\``
    : `**\`${safeSlug}\`**`;

  return [
    {
      tag: "markdown",
      element_id: "approval_lead",
      content: neutralizeNonFeishuMarkdownImages(
        `${leadHeading}\n${escapeCardMarkdownOutsideCode(leadText)}`,
      ),
    },
  ];
}

function buildResolvedApprovalFooterElement(params: {
  readonly resolution: GateApprovalResolution;
  readonly deliveryMode: "thread" | "dm";
}): { readonly lockLabel: string; readonly element: CardKitV2Element } {
  const { resolution, deliveryMode } = params;

  const isLegacyDm =
    resolution.source === "dm_card" ||
    (resolution.source === undefined && deliveryMode === "dm");
  const isApproved = resolution.decision === "Approved";
  const lockLabel = isLegacyDm
    ? `Handled by ${resolution.handledByName}: ${resolution.decision}`
    : isApproved
      ? `Approved by ${resolution.handledByName}`
      : `Changes Requested by ${resolution.handledByName}`;

  const statusIcon = isApproved
    ? "<font color='green'>✓</font>"
    : "<font color='orange'>↺</font>";
  const remarkLine = resolution.remark?.trim()
    ? `\nNote: ${escapeCardMarkdownText(resolution.remark.trim())}`
    : "";

  return {
    lockLabel,
    element: {
      tag: "markdown",
      element_id: "approval_locked_msg",
      content: `${statusIcon} **${escapeCardMarkdownText(lockLabel)}**${remarkLine}`,
    },
  };
}

function buildFullItemChildElements(params: {
  readonly item: ReviewFoldItem;
  readonly idx: number;
}): CardKitV2NonFormElement[] {
  const { item, idx } = params;
  const num = idx + 1;
  const leadBold = `**${escapeCardMarkdownOutsideCode(stripOuterBold(item.point))}**`;

  let proseContent: string;
  if (item.restAfterPoint) {
    const restParagraphs = item.restAfterPoint.split(/\n{2,}/);
    const firstRest = escapeCardMarkdownOutsideCode((restParagraphs[0] ?? "").trim());
    const extraParagraphs = restParagraphs
      .slice(1)
      .map((p) => escapeCardMarkdownOutsideCode(p.trim()))
      .filter((p) => p.length > 0);
    const firstBlock = firstRest ? `${num}. ${leadBold} ${firstRest}` : `${num}. ${leadBold}`;
    proseContent =
      extraParagraphs.length > 0
        ? `${firstBlock}\n\n${extraParagraphs.join("\n\n")}`
        : firstBlock;
  } else {
    proseContent = `${num}. ${leadBold}`;
  }

  if (item.codeBlocks && item.codeBlocks.length > 0) {
    proseContent = `${proseContent}\n\n${item.codeBlocks.join("\n\n")}`;
  }

  const elements: CardKitV2NonFormElement[] = [
    {
      tag: "markdown",
      element_id: `tf_md_${idx}`.slice(0, 20),
      content: neutralizeNonFeishuMarkdownImages(proseContent),
    },
  ];

  for (let sIdx = 0; sIdx < (item.screenshots?.length ?? 0); sIdx += 1) {
    const shot = item.screenshots![sIdx]!;
    if (!shot.imgKey) {
      continue;
    }
    elements.push({
      tag: "img",
      element_id: `tf_img_${idx}_${sIdx}`.slice(0, 20),
      img_key: shot.imgKey,
      scale_type: "fit_horizontal",
      preview: true,
      ...(shot.caption
        ? { alt: { tag: "plain_text", content: shot.caption.slice(0, 120) } }
        : {}),
    });
  }

  return elements;
}

function buildFoldableItemsElements(params: {
  readonly items: readonly ReviewFoldItem[];
  readonly zoomLevel: ApprovalCardZoomLevel;
  readonly itemLevels: ReadonlyMap<number, ApprovalCardZoomLevel>;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element[] {
  const { items, zoomLevel, itemLevels, basePayload } = params;
  const serializedItemLevels: Record<string, ApprovalCardZoomLevel> = {};
  for (const idx of [...itemLevels.keys()].sort((a, b) => a - b)) {
    const lvl = itemLevels.get(idx);
    if (lvl && lvl !== zoomLevel) {
      serializedItemLevels[String(idx)] = lvl;
    }
  }

  // Guard CardKit 2.0 200-tag limit on exceptionally large or screenshot-heavy reviews
  let estimatedItemTagNodes = 0;
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const effectiveLevel = itemLevels.get(idx) ?? zoomLevel;
    estimatedItemTagNodes += 2; // interactive_container + markdown
    if (effectiveLevel === "full" && item.screenshots) {
      for (const shot of item.screenshots) {
        if (shot.imgKey) {
          estimatedItemTagNodes += shot.caption ? 2 : 1;
        }
      }
    }
  }

  if (items.length > 45 || estimatedItemTagNodes > 148) {
    const lines = items.map((item, idx) => {
      const num = idx + 1;
      const effectiveLevel = itemLevels.get(idx) ?? zoomLevel;
      const pointMd = escapeCardMarkdownOutsideCode(stripOuterBold(item.point));
      if (effectiveLevel === "points") {
        return `${num}. ${pointMd}${item.hasMoreFromPoints ? " <font color='grey'>…</font>" : ""}`;
      }
      if (effectiveLevel === "brief") {
        const sec = item.secondSentence
          ? ` ${escapeCardMarkdownOutsideCode(item.secondSentence)}`
          : "";
        return `${num}. **${pointMd}**${sec}${item.hasMoreFromBrief ? " <font color='grey'>…</font>" : ""}`;
      }
      const rest = item.restAfterPoint
        ? ` ${escapeCardMarkdownOutsideCode(item.restAfterPoint.replace(/\n+/g, " "))}`
        : "";
      const code =
        item.codeBlocks && item.codeBlocks.length > 0
          ? `\n\n${item.codeBlocks.join("\n\n")}`
          : "";
      return `${num}. **${pointMd}**${rest}${code}`;
    });
    const coalescedElements: CardKitV2Element[] = [
      {
        tag: "markdown",
        element_id: "tf_coalesced_md",
        content: neutralizeNonFeishuMarkdownImages(lines.join("\n\n")),
      },
    ];
    let remainingImgTagBudget = 140;
    for (let idx = 0; idx < items.length; idx += 1) {
      const effectiveLevel = itemLevels.get(idx) ?? zoomLevel;
      if (effectiveLevel !== "full") {
        continue;
      }
      const shots = items[idx]!.screenshots ?? [];
      for (let sIdx = 0; sIdx < shots.length; sIdx += 1) {
        const shot = shots[sIdx]!;
        if (!shot.imgKey) {
          continue;
        }
        const cost = shot.caption ? 2 : 1;
        if (remainingImgTagBudget < cost) {
          break;
        }
        remainingImgTagBudget -= cost;
        coalescedElements.push({
          tag: "img",
          element_id: `tf_cimg_${idx}_${sIdx}`.slice(0, 20),
          img_key: shot.imgKey,
          scale_type: "fit_horizontal",
          preview: true,
          ...(shot.caption
            ? { alt: { tag: "plain_text", content: shot.caption.slice(0, 120) } }
            : {}),
        });
      }
    }
    return coalescedElements;
  }

  const out: CardKitV2Element[] = [];
  const globalRank = ZOOM_LEVEL_RANK[zoomLevel];

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const num = idx + 1;
    const effectiveLevel = itemLevels.get(idx) ?? zoomLevel;
    const isLocallyUnfolded = ZOOM_LEVEL_RANK[effectiveLevel] > globalRank;
    const canCycle = item.hasMoreFromPoints;

    let itemElements: CardKitV2NonFormElement[];
    if (effectiveLevel === "full") {
      itemElements = buildFullItemChildElements({ item, idx });
    } else {
      const pointClean = escapeCardMarkdownOutsideCode(stripOuterBold(item.point));
      const foldedContent =
        effectiveLevel === "points"
          ? `${num}. ${pointClean}${item.hasMoreFromPoints ? " <font color='grey'>…</font>" : ""}`
          : `${num}. **${pointClean}**${item.secondSentence ? ` ${escapeCardMarkdownOutsideCode(item.secondSentence)}` : ""}${item.hasMoreFromBrief ? " <font color='grey'>…</font>" : ""}`;
      itemElements = [
        {
          tag: "markdown",
          element_id: `tf_md_${idx}`.slice(0, 20),
          content: neutralizeNonFeishuMarkdownImages(foldedContent),
        },
      ];
    }

    const container: CardKitV2InteractiveContainer = {
      tag: "interactive_container",
      element_id: `tf_box_${idx}`.slice(0, 20),
      width: "fill",
      height: "auto",
      background_style: "default",
      has_border: isLocallyUnfolded,
      ...(isLocallyUnfolded
        ? {
            border_color: "grey" as const,
            corner_radius: "8px",
            padding: "8px 12px",
          }
        : {
            corner_radius: "6px",
            padding: "4px 6px",
          }),
      vertical_spacing: "small",
      ...(canCycle
        ? {
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
                  itemIndex: idx,
                  zoomLevel,
                  itemLevels: serializedItemLevels,
                },
              },
            ],
          }
        : {}),
      elements: itemElements,
    };
    out.push(container);
  }

  return out;
}

function buildApprovalActionRow(params: {
  readonly riskTier: RiskTier;
  readonly overrideConfirmStep?: boolean;
  readonly showFoldHint: boolean;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const { riskTier, overrideConfirmStep, showFoldHint, basePayload } = params;

  if (riskTier === "red" && overrideConfirmStep) {
    return {
      tag: "column_set",
      element_id: "red_override_row",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              element_id: "red_override_warning",
              text_size: "notation",
              content: "<font color='red'>Override blocking findings and approve?</font>",
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [
            {
              tag: "button",
              element_id: "btn_confirm_override",
              name: "btn_confirm_override",
              type: "danger",
              size: "tiny",
              text: { tag: "plain_text", content: "Confirm Approve" },
              value: {
                ...basePayload,
                action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE,
              },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [
            {
              tag: "button",
              element_id: "btn_cancel_override",
              name: "btn_cancel_override",
              type: "default",
              size: "tiny",
              text: { tag: "plain_text", content: "Cancel" },
              value: {
                ...basePayload,
                action: APPROVAL_CARD_ACTIONS.CANCEL_OVERRIDE,
              },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.CANCEL_OVERRIDE,
                  },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  const primaryButton: CardKitV2Element =
    riskTier === "red"
      ? {
          tag: "button",
          element_id: "btn_begin_override",
          name: "btn_begin_override",
          type: "danger",
          size: "small",
          text: { tag: "plain_text", content: "Override & Approve..." },
          value: {
            ...basePayload,
            action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE,
          },
          behaviors: [
            {
              type: "callback",
              value: {
                ...basePayload,
                action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE,
              },
            },
          ],
        }
      : {
          tag: "button",
          element_id: "btn_approve",
          name: "btn_approve",
          type: "primary",
          size: "small",
          text: { tag: "plain_text", content: "Approve" },
          value: {
            ...basePayload,
            action: APPROVAL_CARD_ACTIONS.APPROVE,
          },
          behaviors: [
            {
              type: "callback",
              value: {
                ...basePayload,
                action: APPROVAL_CARD_ACTIONS.APPROVE,
              },
            },
          ],
        };

  const hintText = showFoldHint
    ? "<font color='grey'>Click any item to cycle detail · reply with item # to request changes</font>"
    : "<font color='grey'>Reply with item # in thread to request changes</font>";

  return {
    tag: "column_set",
    element_id: "appr_primary_row",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [primaryButton],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        horizontal_align: "right",
        elements: [
          {
            tag: "markdown",
            element_id: "appr_fold_hint",
            text_size: "notation",
            text_align: "right",
            content: hintText,
          },
        ],
      },
    ],
  };
}

function clampUtf8Text(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return raw;
  }
  const suffix = "\n\n… *(truncated to fit Feishu 30 KB card limit; switch to Brief/Points or inspect worktree spec)*";
  const targetBytes = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(raw.slice(0, mid), "utf8") <= targetBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${raw.slice(0, lo).trimEnd()}${suffix}`;
}

function finalizeApprovalCard(params: {
  summary: string;
  elements: CardKitV2Element[];
}): CardKitV2Card {
  const buildCandidate = (elems: CardKitV2Element[]): CardKitV2Card => ({
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: params.summary,
      },
    },
    body: {
      vertical_spacing: "small",
      elements: elems,
    },
  });

  let card = buildCandidate(params.elements);
  let byteLen = Buffer.byteLength(JSON.stringify(card), "utf8");
  if (byteLen > MAX_SAFE_CARDKIT_JSON_BYTES) {
    const itemBoxes: string[] = [];
    const beforeItems: CardKitV2Element[] = [];
    const afterItems: CardKitV2Element[] = [];
    let seenItems = false;
    for (const el of params.elements) {
      const elId = "element_id" in el && typeof el.element_id === "string" ? el.element_id : "";
      if (elId.startsWith("tf_box_") || elId === "tf_coalesced_md" || elId.startsWith("tf_cimg_")) {
        seenItems = true;
        if (el.tag === "markdown") {
          itemBoxes.push(el.content);
        } else if (el.tag === "interactive_container") {
          for (const child of el.elements) {
            if (child.tag === "markdown") {
              itemBoxes.push(child.content);
            }
          }
        }
      } else if (!seenItems) {
        beforeItems.push(el);
      } else {
        afterItems.push(el);
      }
    }
    if (itemBoxes.length > 0) {
      const joined = itemBoxes.join("\n\n");
      const shellCard = buildCandidate([
        ...beforeItems,
        { tag: "markdown", element_id: "tf_coalesced_md", content: "" },
        ...afterItems,
      ]);
      const shellBytes = Buffer.byteLength(JSON.stringify(shellCard), "utf8");
      const budgetForItems = Math.max(512, MAX_SAFE_CARDKIT_JSON_BYTES - shellBytes - 256);
      const clampedContent = neutralizeNonFeishuMarkdownImages(
        clampUtf8Text(joined, budgetForItems),
      );
      card = buildCandidate([
        ...beforeItems,
        { tag: "markdown", element_id: "tf_coalesced_md", content: clampedContent },
        ...afterItems,
      ]);
      byteLen = Buffer.byteLength(JSON.stringify(card), "utf8");
    }
    if (byteLen > MAX_SAFE_CARDKIT_JSON_BYTES) {
      const leadIdx = card.body.elements.findIndex(
        (el) => "element_id" in el && el.element_id === "approval_lead" && el.tag === "markdown",
      );
      if (leadIdx >= 0) {
        const leadEl = card.body.elements[leadIdx] as {
          tag: "markdown";
          element_id: string;
          content: string;
        };
        const excess = byteLen - MAX_SAFE_CARDKIT_JSON_BYTES + 256;
        const currentLeadBytes = Buffer.byteLength(leadEl.content, "utf8");
        const nextElements = [...card.body.elements];
        nextElements[leadIdx] = {
          ...leadEl,
          content: clampUtf8Text(leadEl.content, Math.max(256, currentLeadBytes - excess)),
        };
        card = buildCandidate(nextElements);
      }
    }
  }

  assertValidCardV2Schema(card);
  return card;
}

/**
 * Build a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * **In-Thread Authentic TextFold Approval Card** (`Points` default, borderless folded items,
 * per-item 3-level click cycling `Points -> Brief -> Full -> Points` with `.local-open` cards,
 * and global `[ Points | Brief | Full ]` zoom).
 */
export function buildMaintainerApprovalCard(
  params: MaintainerApprovalCardBuildParams,
): CardKitV2Card {
  const { phase, gate } = resolvePhaseAndGate(params);
  const riskTier = deriveRiskTier(params);
  const zoomLevel: ApprovalCardZoomLevel = params.zoomLevel ?? "points";
  const deliveryMode = params.deliveryMode ?? "thread";
  const blockingFindings =
    params.blockingFindings ?? params.reviewSubmission?.blockingFindings ?? [];
  const items = resolveFoldItems(params);

  const itemLevels = new Map<number, ApprovalCardZoomLevel>();
  if (params.itemLevels instanceof Map) {
    for (const [rawIdx, lvl] of params.itemLevels.entries()) {
      if (
        Number.isInteger(rawIdx) &&
        rawIdx >= 0 &&
        rawIdx < items.length &&
        isValidZoomLevel(lvl) &&
        lvl !== zoomLevel
      ) {
        itemLevels.set(rawIdx, lvl);
      }
    }
  } else if (params.itemLevels && typeof params.itemLevels === "object") {
    for (const [rawKey, lvl] of Object.entries(params.itemLevels)) {
      const parsed = parseStatelessItemIndex(rawKey);
      if (
        parsed !== undefined &&
        parsed < items.length &&
        isValidZoomLevel(lvl) &&
        lvl !== zoomLevel
      ) {
        itemLevels.set(parsed, lvl);
      }
    }
  } else if (params.openItemIndices && zoomLevel !== "full") {
    for (const rawIdx of params.openItemIndices) {
      if (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < items.length) {
        itemLevels.set(rawIdx, "full");
      }
    }
  }

  const basePayload = {
    approvalSessionId: params.approvalSessionId,
    projectId: params.projectId,
    taskSlug: params.taskSlug,
    gate,
    phase,
    revisionRound: params.revisionRound,
  };

  const topMeta = buildTopBarPresentation({
    phase,
    title: params.reviewSubmission?.title,
    taskSlug: params.taskSlug,
    riskTier,
    resolution: params.resolution,
    supersededByRound: params.supersededByRound,
    closedReason: params.closedReason,
  });

  const elements: CardKitV2Element[] = [
    buildApprovalTopBar({
      phaseTitle: topMeta.phaseTitle,
      revisionRound: params.revisionRound,
      ...(topMeta.statusTag ? { statusTag: topMeta.statusTag } : {}),
      showZoomSwitch: items.length > 0,
      zoomLevel,
      basePayload,
    }),
    ...buildApprovalLeadElements(params, phase),
    {
      tag: "hr",
      element_id: "appr_hr",
    },
  ];

  if (blockingFindings.length > 0) {
    const findingBullets = blockingFindings
      .map((f) => `- ${escapeCardMarkdownOutsideCode(f.replace(/^🔴\s*/u, ""))}`)
      .join("\n");
    elements.push(
      buildLinearContainer({
        elementId: "red_block_box",
        borderColor: "red",
        padding: "8px 12px 8px 12px",
        elements: [
          {
            tag: "markdown",
            element_id: "red_block_findings",
            content: neutralizeNonFeishuMarkdownImages(
              `**Blocking Findings**\n${findingBullets}`,
            ),
          },
        ],
      }),
    );
  }

  if (items.length > 0) {
    const sectionHeadingLabel =
      phase === "plan" ? "Plan Points" : "Acceptance Checks";
    elements.push(
      {
        tag: "markdown",
        element_id: "appr_items_hdr",
        text_size: "notation",
        content: `<font color='grey'>**${sectionHeadingLabel}** · ${items.length}</font>`,
      },
      ...buildFoldableItemsElements({
        items,
        zoomLevel,
        itemLevels,
        basePayload,
      }),
    );
  }

  elements.push({
    tag: "hr",
    element_id: "appr_hr_btm",
  });

  if (params.supersededByRound !== undefined) {
    const supersededText = `Superseded by Round ${params.supersededByRound}`;
    elements.push({
      tag: "markdown",
      element_id: "appr_sup_msg",
      text_size: "notation",
      content: `<font color='grey'>${supersededText} — use the latest approval card below</font>`,
    });

    return finalizeApprovalCard({
      summary: `${supersededText} (${params.taskSlug})`,
      elements,
    });
  }

  if (params.closedReason !== undefined) {
    const closedText = params.closedReason.trim() || "Closed — workflow advanced";
    elements.push({
      tag: "markdown",
      element_id: "appr_closed_msg",
      text_size: "notation",
      content: `<font color='grey'>${escapeCardMarkdownText(closedText)}</font>`,
    });

    return finalizeApprovalCard({
      summary: `${closedText} (${params.taskSlug})`,
      elements,
    });
  }

  if (params.resolution) {
    const resolved = buildResolvedApprovalFooterElement({
      resolution: params.resolution,
      deliveryMode,
    });
    elements.push(resolved.element);
    return finalizeApprovalCard({
      summary: `${resolved.lockLabel} (${params.taskSlug})`,
      elements,
    });
  }

  const hasCoalescedItems = elements.some(
    (el) => "element_id" in el && el.element_id === "tf_coalesced_md",
  );
  const anyCyclable = !hasCoalescedItems && items.some((i) => i.hasMoreFromPoints);

  elements.push(
    buildApprovalActionRow({
      riskTier,
      overrideConfirmStep: params.overrideConfirmStep,
      showFoldHint: anyCyclable,
      basePayload,
    }),
  );

  return finalizeApprovalCard({
    summary: `${topMeta.summaryTitle} (${params.taskSlug})`,
    elements,
  });
}

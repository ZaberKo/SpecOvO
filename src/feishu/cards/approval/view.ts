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
  /** 0-indexed item numbers currently unfolded in-place via `.local-open` click-to-unfold. */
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

export function normalizeZoomLevel(raw: unknown): ApprovalCardZoomLevel {
  if (raw === "points" || raw === "brief" || raw === "full") {
    return raw;
  }
  return "points";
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

export function computeNextStatelessTextFoldView(params: {
  readonly action: string;
  readonly actionValue: Record<string, unknown>;
  readonly currentZoomLevel: ApprovalCardZoomLevel;
  readonly currentOpenItems: ReadonlySet<number>;
  readonly itemCount: number;
}): {
  readonly handled: boolean;
  readonly zoomLevel: ApprovalCardZoomLevel;
  readonly openItems: Set<number>;
} {
  if (params.action === APPROVAL_CARD_ACTIONS.SET_ZOOM) {
    return {
      handled: true,
      zoomLevel: normalizeZoomLevel(params.actionValue.zoomLevel),
      openItems: new Set<number>(),
    };
  }
  if (params.action === APPROVAL_CARD_ACTIONS.TOGGLE_ITEM) {
    const nextZoom: ApprovalCardZoomLevel =
      params.actionValue.zoomLevel === "points" ||
      params.actionValue.zoomLevel === "brief" ||
      params.actionValue.zoomLevel === "full"
        ? params.actionValue.zoomLevel
        : params.currentZoomLevel;
    const nextOpen = new Set<number>();
    if (Array.isArray(params.actionValue.openItems)) {
      for (const entry of params.actionValue.openItems) {
        const parsed = parseStatelessItemIndex(entry);
        if (parsed !== undefined && parsed < params.itemCount) {
          nextOpen.add(parsed);
        }
      }
    } else {
      for (const existing of params.currentOpenItems) {
        if (existing >= 0 && existing < params.itemCount) {
          nextOpen.add(existing);
        }
      }
    }
    const targetIdx = parseStatelessItemIndex(params.actionValue.itemIndex);
    if (
      targetIdx !== undefined &&
      targetIdx < params.itemCount &&
      nextZoom !== "full"
    ) {
      if (nextOpen.has(targetIdx)) {
        nextOpen.delete(targetIdx);
      } else {
        nextOpen.add(targetIdx);
      }
    }
    return {
      handled: true,
      zoomLevel: nextZoom,
      openItems: nextOpen,
    };
  }
  return {
    handled: false,
    zoomLevel: params.currentZoomLevel,
    openItems: new Set<number>(params.currentOpenItems),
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

function containsCjk(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(text);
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

  const out: CardKitV2Element[] = [
    {
      tag: "markdown",
      element_id: "approval_lead",
      content: `${leadHeading}\n${escapeCardMarkdownOutsideCode(leadText)}`,
    },
  ];

  const leadMetaParts: string[] = [];
  if (params.reviewSubmission?.outOfScope?.length) {
    leadMetaParts.push(
      `Out of scope: ${escapeCardMarkdownOutsideCode(params.reviewSubmission.outOfScope.join("; "))}`,
    );
  }
  if (params.reviewSubmission?.removedOrBreaking?.length) {
    leadMetaParts.push(
      `Removed / Breaking: ${escapeCardMarkdownOutsideCode(params.reviewSubmission.removedOrBreaking.join("; "))}`,
    );
  }
  if (leadMetaParts.length > 0) {
    out.push({
      tag: "markdown",
      element_id: "approval_lead_meta",
      text_size: "notation",
      content: leadMetaParts.join(" · "),
    });
  }

  if (params.revisionRound >= 2 && params.reviewSubmission?.revisionDeltas?.length) {
    const deltaLines = params.reviewSubmission.revisionDeltas
      .slice(0, 5)
      .map((d) => `- ${escapeCardMarkdownOutsideCode(d)}`)
      .join("\n");
    out.push({
      tag: "markdown",
      element_id: "appr_rev_deltas",
      text_size: "notation",
      content: `**Revision (R${params.revisionRound}):**\n${deltaLines}`,
    });
  }

  return out;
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
      content: proseContent,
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
  readonly openSet: ReadonlySet<number>;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element[] {
  const { items, zoomLevel, openSet, basePayload } = params;
  const openItemsArray = [...openSet].sort((a, b) => a - b);

  // Guard CardKit 2.0 200-tag limit on exceptionally large or screenshot-heavy reviews
  let estimatedItemTagNodes = 0;
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    estimatedItemTagNodes += 2; // interactive_container + markdown
    const itemVisible = zoomLevel === "full" || openSet.has(idx);
    if (itemVisible && item.screenshots) {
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
      const pointMd = escapeCardMarkdownOutsideCode(stripOuterBold(item.point));
      if (zoomLevel === "points" && !openSet.has(idx)) {
        return `${num}. ${pointMd}${item.hasMoreFromPoints ? " <font color='grey'>…</font>" : ""}`;
      }
      if (zoomLevel === "brief" && !openSet.has(idx)) {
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
        content: lines.join("\n\n"),
      },
    ];
    let remainingImgTagBudget = 140;
    for (let idx = 0; idx < items.length; idx += 1) {
      if (zoomLevel !== "full" && !openSet.has(idx)) {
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

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const num = idx + 1;
    const isLocallyOpen = zoomLevel !== "full" && openSet.has(idx);

    if (zoomLevel === "full") {
      const container: CardKitV2InteractiveContainer = {
        tag: "interactive_container",
        element_id: `tf_box_${idx}`.slice(0, 20),
        width: "fill",
        height: "auto",
        background_style: "default",
        has_border: false,
        corner_radius: "6px",
        padding: "4px 6px",
        vertical_spacing: "small",
        elements: buildFullItemChildElements({ item, idx }),
      };
      out.push(container);
      continue;
    }

    if (isLocallyOpen) {
      // `.local-open` framed micro-card (`reader.css:314`): rounded grey border, bold lead sentence + full details,
      // click again to fold back to the active global level.
      const container: CardKitV2InteractiveContainer = {
        tag: "interactive_container",
        element_id: `tf_box_${idx}`.slice(0, 20),
        width: "fill",
        height: "auto",
        background_style: "default",
        has_border: true,
        border_color: "grey",
        corner_radius: "8px",
        padding: "8px 12px",
        vertical_spacing: "small",
        behaviors: [
          {
            type: "callback",
            value: {
              ...basePayload,
              action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
              itemIndex: idx,
              zoomLevel,
              openItems: openItemsArray,
            },
          },
        ],
        elements: buildFullItemChildElements({ item, idx }),
      };
      out.push(container);
      continue;
    }

    // Borderless folded row (`Points` or `Brief`)
    const pointClean = escapeCardMarkdownOutsideCode(stripOuterBold(item.point));
    const canUnfold =
      zoomLevel === "points" ? item.hasMoreFromPoints : item.hasMoreFromBrief;

    const foldedContent =
      zoomLevel === "points"
        ? `${num}. ${pointClean}${item.hasMoreFromPoints ? " <font color='grey'>…</font>" : ""}`
        : `${num}. **${pointClean}**${item.secondSentence ? ` ${escapeCardMarkdownOutsideCode(item.secondSentence)}` : ""}${item.hasMoreFromBrief ? " <font color='grey'>…</font>" : ""}`;

    const container: CardKitV2InteractiveContainer = {
      tag: "interactive_container",
      element_id: `tf_box_${idx}`.slice(0, 20),
      width: "fill",
      height: "auto",
      background_style: "default",
      has_border: false,
      corner_radius: "6px",
      padding: "4px 6px",
      vertical_spacing: "small",
      ...(canUnfold
        ? {
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
                  itemIndex: idx,
                  zoomLevel,
                  openItems: openItemsArray,
                },
              },
            ],
          }
        : {}),
      elements: [
        {
          tag: "markdown",
          element_id: `tf_md_${idx}`.slice(0, 20),
          content: foldedContent,
        },
      ],
    };
    out.push(container);
  }

  return out;
}

function buildApprovalActionRow(params: {
  readonly riskTier: RiskTier;
  readonly overrideConfirmStep?: boolean;
  readonly isCjk: boolean;
  readonly showFoldHint: boolean;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const { riskTier, overrideConfirmStep, isCjk, showFoldHint, basePayload } = params;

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
    ? isCjk
      ? "<font color='grey'>点击任意条目展开全文 · 在话题回复编号即可提修改意见</font>"
      : "<font color='grey'>Click any item to unfold · reply with item # to request changes</font>"
    : isCjk
      ? "<font color='grey'>在话题回复编号即可提修改意见</font>"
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

function finalizeApprovalCard(params: {
  summary: string;
  elements: CardKitV2Element[];
}): CardKitV2Card {
  const card: CardKitV2Card = {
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
      elements: params.elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

/**
 * Build a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * **In-Thread Authentic TextFold Approval Card** (`Points` default, borderless folded items,
 * per-item `.local-open` click-to-unfold, and global `[ Points | Brief | Full ]` zoom).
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

  const openSet = new Set<number>();
  if (params.openItemIndices && zoomLevel !== "full") {
    for (const rawIdx of params.openItemIndices) {
      if (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < items.length) {
        openSet.add(rawIdx);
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
            content: `**Blocking Findings**\n${findingBullets}`,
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
        openSet,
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

  const isCjk = containsCjk(
    `${params.reviewSubmission?.title ?? ""} ${params.reviewSubmission?.goal ?? ""} ${items.map((i) => i.point).join(" ")}`,
  );
  const anyUnfoldable =
    zoomLevel !== "full" &&
    items.some((i) => (zoomLevel === "points" ? i.hasMoreFromPoints : i.hasMoreFromBrief));

  elements.push(
    buildApprovalActionRow({
      riskTier,
      overrideConfirmStep: params.overrideConfirmStep,
      isCjk,
      showFoldHint: anyUnfoldable || openSet.size > 0,
      basePayload,
    }),
  );

  return finalizeApprovalCard({
    summary: `${topMeta.summaryTitle} (${params.taskSlug})`,
    elements,
  });
}

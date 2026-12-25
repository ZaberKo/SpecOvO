import {
  approvalPhaseToGateKind,
  gateKindToApprovalPhase,
  type ApprovalPhase,
  type ReviewSubmission,
  type ReviewSubmissionItem,
} from "../../docs/review-schema.js";
import type {
  BatchDocumentComment,
  CardKitV2Card,
  CardKitV2Column,
  CardKitV2Element,
  CardKitV2NonFormElement,
  CardKitV2TagColor,
  GateKind,
  RiskTier,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStandardIcon,
  buildStyledCollapsiblePanel,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
} from "../schema-guard.js";

export const APPROVAL_CARD_ACTIONS = {
  SET_ZOOM: "approval.zoom",
  TOGGLE_CHECKER: "approval.toggle_checker",
  APPROVE: "approval.approve",
  SUBMIT_CHANGES: "approval.submit_changes",
  /** @deprecated Legacy action alias preserved for backwards compatibility. */
  REQUEST_CHANGES: "approval.request_changes",
  /** @deprecated Legacy action alias preserved for backwards compatibility. */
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
  /** Delivery surface where the resolution occurred (`"thread_card"` or `"dm_card"`). */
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

export interface RevisionRequestedWakeEvent {
  readonly kind: "revision_requested";
  readonly phase: ApprovalPhase;
  readonly workflow: string;
  readonly projectId: string;
  readonly revisionRound: number;
  readonly requestedBy: string;
  readonly requestedByName: string;
  readonly cardFeedback?: string;
  readonly cloudDocComments: BatchDocumentComment[];
  readonly reviewDocToken?: string;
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
  /** Structured TextFold Review JSON driving the card body directly. */
  reviewSubmission?: ReviewSubmission;
  /** Active TextFold zoom level (`"points"` | `"brief"` | `"full"`). Default: `"brief"`. */
  zoomLevel?: ApprovalCardZoomLevel;
  verdictSummary?: string;
  reviewDocUrl?: string;
  l1DecisionHeadlines?: string[];
  flaggedDecisions?: FlaggedDecisionItem[];
  blockingFindings?: string[];
  checkedDecisionIds?: Iterable<string>;
  overrideConfirmStep?: boolean;
  resolution?: GateApprovalResolution;
  /** When set, renders the card locked in-place as `Superseded by Round <N>` with disabled controls. */
  supersededByRound?: number;
  /** When set, renders the card locked in-place as `Closed` (e.g. conversational advance, merge, or abandon). */
  closedReason?: string;
  /** Rendering mode: `"thread"` (default Linear in-thread card) or `"dm"` (legacy compatibility). */
  deliveryMode?: "thread" | "dm";
}

export interface NormalizedYellowDecisionItem {
  readonly id: string;
  readonly label: string;
  readonly key?: string;
  readonly full?: string;
  readonly sourcePath?: string;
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
  flaggedDecisions?: readonly FlaggedDecisionItem[];
  blockingFindings?: readonly string[];
}): RiskTier {
  if (params.riskTier) {
    return params.riskTier;
  }
  const blockers =
    params.blockingFindings ?? params.reviewSubmission?.blockingFindings ?? [];
  if (blockers.length > 0) {
    return "red";
  }
  const hasYellowItems =
    (params.reviewSubmission?.items.some((it) => it.tier === "yellow") ?? false) ||
    ((params.flaggedDecisions?.length ?? 0) > 0);
  return hasYellowItems ? "yellow" : "green";
}

export function phaseDisplayTitle(phase: ApprovalPhase): string {
  return phase === "plan" ? "Plan Review" : "Outcome Acceptance";
}

export function normalizeZoomLevel(raw: unknown): ApprovalCardZoomLevel {
  if (raw === "points" || raw === "brief" || raw === "full") {
    return raw;
  }
  return "brief";
}

function truncateInlineFull(text: string, maxChars = 650): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars - 3).trim()}...`;
}

/**
 * Builds a deterministic CardKit 2.0 `element_id` (`<= 20` chars, `^[a-zA-Z][a-zA-Z0-9_]{0,19}$`)
 * for a numbered yellow decision item block (retained under the legacy helper name for export compatibility).
 */
export function buildCheckerElementId(index: number, decisionId: string): string {
  const safeSuffix = decisionId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 12);
  return `chk_${index}_${safeSuffix || "item"}`.slice(0, 20);
}

export function resolveYellowCheckerItems(params: {
  reviewSubmission?: ReviewSubmission;
  flaggedDecisions?: readonly FlaggedDecisionItem[];
}): NormalizedYellowDecisionItem[] {
  if (params.reviewSubmission) {
    return params.reviewSubmission.items
      .filter((it) => it.tier === "yellow")
      .map((it) => ({
        id: it.id,
        label: it.takeaway,
        key: it.key,
        full: it.full,
        sourcePath: it.sourcePath,
      }));
  }
  return (params.flaggedDecisions ?? []).map((f) => ({
    id: f.id,
    label: f.label,
  }));
}

function resolveGreenItems(params: {
  reviewSubmission?: ReviewSubmission;
  l1DecisionHeadlines?: readonly string[];
}): ReviewSubmissionItem[] {
  if (params.reviewSubmission) {
    return params.reviewSubmission.items.filter((it) => it.tier === "green");
  }
  const headlines = params.l1DecisionHeadlines ?? [];
  return headlines
    .filter((h) => !h.trim().startsWith("🟡") && !h.trim().startsWith("🔴"))
    .map((h, idx) => ({
      id: `green_${idx}`,
      tier: "green" as const,
      takeaway: h.replace(/^🟢\s*/u, "").trim(),
      key: "",
      full: "",
    }));
}

function buildTopBarPresentation(params: {
  phase: ApprovalPhase;
  title?: string;
  taskSlug: string;
  revisionRound: number;
  riskTier: RiskTier;
  resolution?: GateApprovalResolution;
  supersededByRound?: number;
  closedReason?: string;
}): {
  phaseTitle: string;
  summaryTitle: string;
  statusTag: { label: string; color: CardKitV2TagColor };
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
  switch (params.riskTier) {
    case "red":
      return { phaseTitle, summaryTitle, statusTag: { label: "Blocking", color: "red" } };
    case "yellow":
      return {
        phaseTitle,
        summaryTitle,
        statusTag: { label: "Decision Required", color: "yellow" },
      };
    case "green":
      return { phaseTitle, summaryTitle, statusTag: { label: "Routine", color: "green" } };
  }
}

function buildApprovalTopBar(params: {
  readonly phaseTitle: string;
  readonly revisionRound: number;
  readonly statusTag: { readonly label: string; readonly color: CardKitV2TagColor };
  readonly safeDocUrl?: string;
}): CardKitV2Element {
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
          content: `**${params.phaseTitle}** · R${params.revisionRound}`,
        },
      ],
    },
    {
      tag: "column",
      width: "auto",
      vertical_align: "center",
      horizontal_align: "right",
      elements: [
        {
          tag: "markdown",
          element_id: "appr_status_tag",
          text_align: "right",
          content: formatMarkdownTextTag(params.statusTag.label, params.statusTag.color),
        },
      ],
    },
  ];

  if (params.safeDocUrl) {
    topBarColumns.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      horizontal_align: "right",
      elements: [
        {
          tag: "button",
          element_id: "btn_open_rev_doc",
          type: "default",
          size: "tiny",
          icon: buildStandardIcon("share_outlined"),
          text: { tag: "plain_text", content: "Review Doc" },
          behaviors: [{ type: "open_url", default_url: params.safeDocUrl }],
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

function buildApprovalLeadContainer(
  params: MaintainerApprovalCardBuildParams,
  phase: ApprovalPhase,
  riskTier: RiskTier,
): CardKitV2Element {
  const leadText =
    params.reviewSubmission?.goal?.trim() ||
    params.verdictSummary?.trim() ||
    `Round ${params.revisionRound} ${phaseDisplayTitle(phase)} ready for review.`;
  const distinctSubmissionTitle =
    params.reviewSubmission?.title?.trim() &&
    params.reviewSubmission.title.trim() !== params.taskSlug
      ? escapeCardMarkdownText(params.reviewSubmission.title.trim())
      : "";

  const leadMetaParts: string[] = [];
  if (params.reviewSubmission?.outOfScope?.length) {
    leadMetaParts.push(
      `Out of scope: ${escapeCardMarkdownText(params.reviewSubmission.outOfScope.join("; "))}`,
    );
  }
  if (params.reviewSubmission?.removedOrBreaking?.length) {
    leadMetaParts.push(
      `Removed/Breaking: ${escapeCardMarkdownText(params.reviewSubmission.removedOrBreaking.join("; "))}`,
    );
  }

  const safeSlug = escapeCardMarkdownText(params.taskSlug);
  const leadHeading = distinctSubmissionTitle
    ? `**${distinctSubmissionTitle}** \`${safeSlug}\``
    : `**\`${safeSlug}\`**`;

  const leadElements: CardKitV2NonFormElement[] = [
    {
      tag: "markdown",
      element_id: "approval_lead",
      content: `${leadHeading}\n${escapeCardMarkdownText(leadText)}`,
    },
  ];
  if (leadMetaParts.length > 0) {
    leadElements.push({
      tag: "markdown",
      element_id: "approval_lead_meta",
      text_size: "notation",
      content: leadMetaParts.join(" · "),
    });
  }
  if (params.revisionRound >= 2 && params.reviewSubmission?.revisionDeltas?.length) {
    const deltaBullets = params.reviewSubmission.revisionDeltas
      .slice(0, 4)
      .map(
        (d) =>
          `- ${escapeCardMarkdownText(d.priorFeedback)} → **${escapeCardMarkdownText(d.resolutionSummary)}**`,
      )
      .join("\n");
    leadElements.push({
      tag: "markdown",
      element_id: "appr_rev_deltas",
      text_size: "notation",
      content: `**Revision Delta (R${params.revisionRound}):**\n${deltaBullets}`,
    });
  }

  return buildLinearContainer({
    elementId: "appr_lead_box",
    padding: "8px 12px 8px 12px",
    borderColor:
      params.supersededByRound !== undefined || params.closedReason !== undefined
        ? "grey"
        : params.resolution
          ? params.resolution.decision === "Approved"
            ? "green"
            : "orange"
          : riskTier === "red"
            ? "red"
            : riskTier === "yellow"
              ? "orange"
              : "grey",
    elements: leadElements,
  });
}

function buildResolvedApprovalElements(params: {
  readonly resolution: GateApprovalResolution;
  readonly deliveryMode: "thread" | "dm";
  readonly yellowItems: readonly NormalizedYellowDecisionItem[];
  readonly greenItems: readonly ReviewSubmissionItem[];
}): { readonly lockLabel: string; readonly elements: CardKitV2Element[] } {
  const { resolution, deliveryMode, yellowItems, greenItems } = params;
  const out: CardKitV2Element[] = [];

  const reviewedBullets: string[] = [];
  for (let idx = 0; idx < yellowItems.length; idx += 1) {
    const clean = yellowItems[idx]!.label.replace(/^[🔴🟡🟢]\s*/u, "").trim();
    if (clean) {
      reviewedBullets.push(`${idx + 1}. ${escapeCardMarkdownText(clean)}`);
    }
  }
  for (const item of greenItems) {
    const clean = item.takeaway.replace(/^[🔴🟡🟢]\s*/u, "").trim();
    if (clean) {
      reviewedBullets.push(`- ${escapeCardMarkdownText(clean)}`);
    }
  }
  if (reviewedBullets.length > 0) {
    out.push(
      buildStyledCollapsiblePanel({
        elementId: "appr_rev_items",
        title: `Reviewed Items (${reviewedBullets.length})`,
        expanded: false,
        elements: [
          {
            tag: "markdown",
            element_id: "appr_rev_items_md",
            text_size: "notation",
            content: reviewedBullets.join("\n"),
          },
        ],
      }),
    );
  }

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
  const commentsLine =
    resolution.cloudDocComments && resolution.cloudDocComments.length > 0
      ? `\nBundled ${resolution.cloudDocComments.length} unresolved Cloud Doc comment${resolution.cloudDocComments.length === 1 ? "" : "s"}.`
      : "";

  out.push({
    tag: "markdown",
    element_id: "approval_locked_msg",
    content: `${statusIcon} **${escapeCardMarkdownText(lockLabel)}**${remarkLine}${commentsLine}`,
  });

  return { lockLabel, elements: out };
}

function buildApprovalZoomBar(
  zoomLevel: ApprovalCardZoomLevel,
  basePayload: Record<string, unknown>,
): CardKitV2Element {
  const zoomHint =
    zoomLevel === "points"
      ? "Headlines"
      : zoomLevel === "full"
        ? "Full detail"
        : "Risk-asymmetric";

  return {
    tag: "column_set",
    element_id: "appr_zoom_bar",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      ...APPROVAL_ZOOM_LEVELS.map((z) => ({
        tag: "column" as const,
        width: "auto" as const,
        vertical_align: "center" as const,
        elements: [
          {
            tag: "button" as const,
            element_id: z.elementId,
            type: zoomLevel === z.level ? ("primary" as const) : ("default" as const),
            size: "tiny" as const,
            text: { tag: "plain_text" as const, content: z.label },
            behaviors: [
              {
                type: "callback" as const,
                value: {
                  ...basePayload,
                  action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
                  zoomLevel: z.level,
                },
              },
            ],
          },
        ],
      })),
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        horizontal_align: "right",
        elements: [
          {
            tag: "markdown",
            element_id: "appr_zoom_hint",
            text_size: "notation",
            text_align: "right",
            content: zoomHint,
          },
        ],
      },
    ],
  };
}

function buildYellowItemsContainer(
  yellowItems: readonly NormalizedYellowDecisionItem[],
  zoomLevel: ApprovalCardZoomLevel,
): CardKitV2Element {
  const coalesceForTagBudget = yellowItems.length > 30;
  const yellowElements: CardKitV2NonFormElement[] = [];

  if (zoomLevel === "points" || coalesceForTagBudget) {
    const lines = yellowItems.map((item, idx) => {
      const num = idx + 1;
      const cleanLabel = escapeCardMarkdownText(
        item.label.replace(/^[🔴🟡🟢]\s*/u, "").trim(),
      );
      if (zoomLevel === "points") {
        return `${num}. ${cleanLabel}`;
      }
      const detailParts: string[] = [];
      if (item.key?.trim()) {
        detailParts.push(
          `${escapeCardMarkdownText(item.key.trim())}${item.sourcePath ? `  \`${escapeCardMarkdownText(item.sourcePath)}\`` : ""}`,
        );
      }
      if (zoomLevel === "full" && item.full?.trim()) {
        detailParts.push(escapeCardMarkdownText(truncateInlineFull(item.full)));
      }
      return detailParts.length > 0
        ? `${num}. **${cleanLabel}**\n   ${detailParts.join("\n   ")}`
        : `${num}. **${cleanLabel}**`;
    });
    yellowElements.push({
      tag: "markdown",
      element_id: "yellow_items_md",
      text_size: zoomLevel === "points" ? "notation" : "normal",
      content: lines.join("\n"),
    });
  } else {
    for (let idx = 0; idx < yellowItems.length; idx += 1) {
      const item = yellowItems[idx]!;
      const num = idx + 1;
      const cleanLabel = escapeCardMarkdownText(
        item.label.replace(/^[🔴🟡🟢]\s*/u, "").trim(),
      );
      yellowElements.push({
        tag: "markdown",
        element_id: `y_item_${idx}`.slice(0, 20),
        content: `${num}. **${cleanLabel}**`,
      });

      if (zoomLevel === "brief" && (item.key?.trim() || item.sourcePath?.trim())) {
        const rationale = item.key?.trim() ? escapeCardMarkdownText(item.key.trim()) : "";
        const sourceBadge = item.sourcePath?.trim()
          ? `${rationale ? "  " : ""}\`${escapeCardMarkdownText(item.sourcePath.trim())}\``
          : "";
        yellowElements.push({
          tag: "markdown",
          element_id: `y_key_${idx}`.slice(0, 20),
          text_size: "notation",
          content: `${rationale}${sourceBadge}`,
        });
      } else if (zoomLevel === "full") {
        const detailParts: string[] = [];
        if (item.key?.trim() || item.sourcePath?.trim()) {
          const rationale = item.key?.trim() ? escapeCardMarkdownText(item.key.trim()) : "";
          const sourceBadge = item.sourcePath?.trim()
            ? `${rationale ? "  " : ""}\`${escapeCardMarkdownText(item.sourcePath.trim())}\``
            : "";
          detailParts.push(`${rationale}${sourceBadge}`);
        }
        if (item.full?.trim()) {
          detailParts.push(escapeCardMarkdownText(truncateInlineFull(item.full)));
        }
        if (detailParts.length > 0) {
          yellowElements.push({
            tag: "markdown",
            element_id: `y_full_${idx}`.slice(0, 20),
            text_size: "notation",
            content: detailParts.join("\n"),
          });
        }
      }
    }
  }

  return buildLinearContainer({
    elementId: "yellow_items_box",
    borderColor: "orange",
    padding: "8px 12px 8px 12px",
    elements: yellowElements,
  });
}

function buildGreenOrLegacyHeadlinesElement(params: {
  readonly greenItems: readonly ReviewSubmissionItem[];
  readonly zoomLevel: ApprovalCardZoomLevel;
  readonly reviewSubmission?: ReviewSubmission;
  readonly l1DecisionHeadlines?: readonly string[];
}): CardKitV2Element | undefined {
  const { greenItems, zoomLevel, reviewSubmission, l1DecisionHeadlines } = params;
  if (greenItems.length > 0) {
    const greenLines = greenItems.map((item) => {
      const headline = escapeCardMarkdownText(item.takeaway.replace(/^[🔴🟡🟢]\s*/u, ""));
      if (zoomLevel === "full") {
        const extraParts = [
          item.key?.trim() ? escapeCardMarkdownText(item.key.trim()) : "",
          item.full?.trim() ? escapeCardMarkdownText(truncateInlineFull(item.full, 450)) : "",
        ].filter(Boolean);
        return extraParts.length > 0
          ? `- **${headline}**\n  ${extraParts.join("\n  ")}`
          : `- **${headline}**`;
      }
      return `- ${headline}`;
    });

    return buildLinearContainer({
      elementId: "green_items_box",
      padding: "8px 12px 8px 12px",
      elements: [
        {
          tag: "markdown",
          element_id: "green_items_md",
          text_size: zoomLevel === "full" ? "normal" : "notation",
          content: greenLines.join("\n"),
        },
      ],
    });
  }

  if (!reviewSubmission && (l1DecisionHeadlines?.length ?? 0) > 0) {
    const headlinesMd = (l1DecisionHeadlines ?? [])
      .map((headline) => `- ${escapeCardMarkdownText(headline.replace(/^[🔴🟡🟢]\s*/u, ""))}`)
      .join("\n");
    return buildStyledCollapsiblePanel({
      elementId: "l1_headlines_panel",
      title: `Decision Headlines (${l1DecisionHeadlines!.length})`,
      expanded: false,
      elements: [
        {
          tag: "markdown",
          element_id: "l1_headlines_md",
          text_size: "notation",
          content: headlinesMd,
        },
      ],
    });
  }

  return undefined;
}

function buildApprovalActionRow(params: {
  readonly riskTier: RiskTier;
  readonly overrideConfirmStep?: boolean;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const { riskTier, overrideConfirmStep, basePayload } = params;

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

  return {
    tag: "column_set",
    element_id: "appr_primary_row",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "auto",
        elements: [primaryButton],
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
 * **In-Thread TextFold Approval Card**.
 */
export function buildMaintainerApprovalCard(
  params: MaintainerApprovalCardBuildParams,
): CardKitV2Card {
  const { phase, gate } = resolvePhaseAndGate(params);
  const riskTier = deriveRiskTier(params);
  const zoomLevel: ApprovalCardZoomLevel = params.zoomLevel ?? "brief";
  const deliveryMode = params.deliveryMode ?? "thread";
  const safeDocUrl = sanitizeCardUrl(params.reviewDocUrl);
  const blockingFindings =
    params.blockingFindings ?? params.reviewSubmission?.blockingFindings ?? [];

  const topMeta = buildTopBarPresentation({
    phase,
    title: params.reviewSubmission?.title,
    taskSlug: params.taskSlug,
    revisionRound: params.revisionRound,
    riskTier,
    resolution: params.resolution,
    supersededByRound: params.supersededByRound,
    closedReason: params.closedReason,
  });

  const elements: CardKitV2Element[] = [
    buildApprovalTopBar({
      phaseTitle: topMeta.phaseTitle,
      revisionRound: params.revisionRound,
      statusTag: topMeta.statusTag,
      safeDocUrl,
    }),
    {
      tag: "hr",
      element_id: "appr_hr",
    },
    buildApprovalLeadContainer(params, phase, riskTier),
  ];

  const yellowItems = resolveYellowCheckerItems({
    reviewSubmission: params.reviewSubmission,
    flaggedDecisions: params.flaggedDecisions,
  });
  const greenItems = resolveGreenItems({
    reviewSubmission: params.reviewSubmission,
    l1DecisionHeadlines: params.l1DecisionHeadlines,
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
    const resolved = buildResolvedApprovalElements({
      resolution: params.resolution,
      deliveryMode,
      yellowItems,
      greenItems,
    });
    elements.push(...resolved.elements);
    return finalizeApprovalCard({
      summary: `${resolved.lockLabel} (${params.taskSlug})`,
      elements,
    });
  }

  const basePayload = {
    approvalSessionId: params.approvalSessionId,
    projectId: params.projectId,
    taskSlug: params.taskSlug,
    gate,
    phase,
    revisionRound: params.revisionRound,
  };

  if (yellowItems.length > 0 || greenItems.length > 0) {
    elements.push(buildApprovalZoomBar(zoomLevel, basePayload));
  }

  if (blockingFindings.length > 0) {
    const findingBullets = blockingFindings
      .map((f) => `- ${escapeCardMarkdownText(f.replace(/^🔴\s*/u, ""))}`)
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

  if (yellowItems.length > 0) {
    elements.push(buildYellowItemsContainer(yellowItems, zoomLevel));
  }

  const greenBlock = buildGreenOrLegacyHeadlinesElement({
    greenItems,
    zoomLevel,
    reviewSubmission: params.reviewSubmission,
    l1DecisionHeadlines: params.l1DecisionHeadlines,
  });
  if (greenBlock) {
    elements.push(greenBlock);
  }

  elements.push(
    buildApprovalActionRow({
      riskTier,
      overrideConfirmStep: params.overrideConfirmStep,
      basePayload,
    }),
  );

  return finalizeApprovalCard({
    summary: `${topMeta.summaryTitle} (${params.taskSlug})`,
    elements,
  });
}

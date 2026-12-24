import {
  approvalPhaseToGateKind,
  gateKindToApprovalPhase,
  type ApprovalPhase,
  type ReviewSubmission,
  type ReviewSubmissionItem,
} from "../docs/review-renderer.js";
import type {
  BatchDocumentComment,
  CardKitV2Card,
  CardKitV2Checker,
  CardKitV2Column,
  CardKitV2Element,
  CardKitV2Form,
  CardKitV2NonFormElement,
  CardKitV2TagColor,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  GateKind,
  RiskTier,
} from "../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStandardIcon,
  buildStyledCollapsiblePanel,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
  updateCardKitWithSequenceRetry,
} from "./schema-guard.js";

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

function resolvePhaseAndGate(params: {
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

function deriveRiskTier(params: {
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

function phaseDisplayTitle(phase: ApprovalPhase): string {
  return phase === "plan" ? "Plan Review" : "Outcome Acceptance";
}

function normalizeZoomLevel(raw: unknown): ApprovalCardZoomLevel {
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
 * Builds a deterministic CardKit 2.0 `element_id` / `name` for a flagged-decision `checker`
 * strictly conforming to Feishu's `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (max 20 chars) constraint.
 */
export function buildCheckerElementId(index: number, decisionId: string): string {
  const safeSuffix = decisionId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 12);
  return `chk_${index}_${safeSuffix || "item"}`.slice(0, 20);
}

function resolveYellowCheckerItems(params: {
  reviewSubmission?: ReviewSubmission;
  flaggedDecisions?: readonly FlaggedDecisionItem[];
}): Array<{
  id: string;
  label: string;
  key?: string;
  full?: string;
  sourcePath?: string;
}> {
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
      return {
        phaseTitle,
        summaryTitle,
        statusTag: { label: "Blocking", color: "red" },
      };
    case "yellow":
      return {
        phaseTitle,
        summaryTitle,
        statusTag: { label: "Decision Required", color: "yellow" },
      };
    case "green":
      return {
        phaseTitle,
        summaryTitle,
        statusTag: { label: "Routine", color: "green" },
      };
  }
}

/**
 * Build a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * **In-Thread TextFold Approval Card**:
 * - Omits Feishu's pastel top-level `header` banner completely (`config.summary` carries preview)
 * - Top bar (`column_set`): `**${phaseTitle}** · \`${taskSlug}\` · R${revisionRound}` on the left,
 *   right-aligned inline `<text_tag>` risk/status pill + bordered `tiny` `[ Review Doc ↗ ]` button when present
 * - Thin `hr`, crisp `goal` lead, built-in `[ Points ] [ Brief ] [ Full ]` TextFold zoom bar
 *   (defaulting to risk-asymmetric `Brief`: `🟡` shows `takeaway + key`, `🟢` shows 1-line `takeaway`)
 * - Preserves ticked `🟡` `checker` state across zoom toggles
 * - Enforces `Maintainer`-only `[ Approve ]`, clean inline revision `form` with feedback `input`
 *   + `[ Submit Changes ]` directly below `[ Approve ]`, and `Superseded by Round <N>` locking
 * - Strictly validated via `assertValidCardV2Schema` (`element_id <= 20`, `<= 200` tagged nodes,
 *   zero `form` inside `collapsible_panel`).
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
          content: `**${topMeta.phaseTitle}** · R${params.revisionRound}`,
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
          content: formatMarkdownTextTag(
            topMeta.statusTag.label,
            topMeta.statusTag.color,
          ),
        },
      ],
    },
  ];

  if (safeDocUrl) {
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
          behaviors: [{ type: "open_url", default_url: safeDocUrl }],
        },
      ],
    });
  }

  const elements: CardKitV2Element[] = [
    {
      tag: "column_set",
      element_id: "appr_topbar",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: topBarColumns,
    },
    {
      tag: "hr",
      element_id: "appr_hr",
    },
  ];

  // 1. Crisp Goal Lead Container (`interactive_container`, 8px rounded border)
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

  elements.push(
    buildLinearContainer({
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
    }),
  );

  const yellowItems = resolveYellowCheckerItems({
    reviewSubmission: params.reviewSubmission,
    flaggedDecisions: params.flaggedDecisions,
  });
  const greenItems = resolveGreenItems({
    reviewSubmission: params.reviewSubmission,
    l1DecisionHeadlines: params.l1DecisionHeadlines,
  });

  // 2. Superseded State (clean 1-line pointer; zero interactive buttons or redundant disabled button)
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

  // 2b. Closed State (dangling card auto-locked on conversational stage advance, merge, or abandon)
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

  // 3. Resolved / Locked State (collapsed Reviewed Items + crisp status line; zero duplicate disabled button)
  if (params.resolution) {
    const reviewedBullets: string[] = [];
    for (const item of yellowItems) {
      const clean = item.label.replace(/^[🔴🟡🟢]\s*/u, "").trim();
      if (clean) {
        reviewedBullets.push(`- ${escapeCardMarkdownText(clean)}`);
      }
    }
    for (const item of greenItems) {
      const clean = item.takeaway.replace(/^[🔴🟡🟢]\s*/u, "").trim();
      if (clean) {
        reviewedBullets.push(`- ${escapeCardMarkdownText(clean)}`);
      }
    }
    if (reviewedBullets.length > 0) {
      elements.push(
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
      params.resolution.source === "dm_card" ||
      (params.resolution.source === undefined && deliveryMode === "dm");
    const isApproved = params.resolution.decision === "Approved";
    const lockLabel = isLegacyDm
      ? `Handled by ${params.resolution.handledByName}: ${params.resolution.decision}`
      : isApproved
        ? `Approved by ${params.resolution.handledByName}`
        : `Changes Requested by ${params.resolution.handledByName}`;

    const statusIcon = isApproved
      ? "<font color='green'>✓</font>"
      : "<font color='orange'>↺</font>";
    const remarkLine = params.resolution.remark?.trim()
      ? `\nNote: ${escapeCardMarkdownText(params.resolution.remark.trim())}`
      : "";
    const commentsLine =
      params.resolution.cloudDocComments && params.resolution.cloudDocComments.length > 0
        ? `\nBundled ${params.resolution.cloudDocComments.length} unresolved Cloud Doc comment${params.resolution.cloudDocComments.length === 1 ? "" : "s"}.`
        : "";

    elements.push({
      tag: "markdown",
      element_id: "approval_locked_msg",
      content: `${statusIcon} **${escapeCardMarkdownText(lockLabel)}**${remarkLine}${commentsLine}`,
    });

    return finalizeApprovalCard({
      summary: `${lockLabel} (${params.taskSlug})`,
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

  // 4. Built-In TextFold Multi-Level Zoom Bar (`[ Points ] [ Brief ] [ Full ]`)

  if (yellowItems.length > 0 || greenItems.length > 0) {
    const zoomHint =
      zoomLevel === "points"
        ? "Headlines"
        : zoomLevel === "full"
          ? "Full detail"
          : "Risk-asymmetric";

    elements.push({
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
    });
  }

  // 5. Blocking Findings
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

  // 6. Flagged Decision Uncollapsed `checker` Items (state preserved across every zoom level)
  if (yellowItems.length > 0) {
    const checkedSet = new Set(params.checkedDecisionIds ?? []);
    elements.push({
      tag: "markdown",
      element_id: "yellow_instruction",
      text_size: "notation",
      content: `**Confirm all ${yellowItems.length} flagged ${yellowItems.length === 1 ? "decision" : "decisions"} to unlock Approve:**`,
    });

    for (let idx = 0; idx < yellowItems.length; idx += 1) {
      const item = yellowItems[idx]!;
      const checkerElementId = buildCheckerElementId(idx, item.id);
      const cleanLabel = item.label.replace(/^[🔴🟡🟢]\s*/u, "");
      const checker: CardKitV2Checker = {
        tag: "checker",
        element_id: checkerElementId,
        name: checkerElementId,
        checked: checkedSet.has(item.id),
        overall_checkable: true,
        text: {
          tag: "plain_text",
          content: cleanLabel,
        },
        behaviors: [
          {
            type: "callback",
            value: {
              ...basePayload,
              action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
              decisionId: item.id,
            },
          },
        ],
      };
      elements.push(checker);

      // Show `key` at `brief` and `full`, plus `full` details at `full`.
      if (zoomLevel === "brief" && item.key?.trim()) {
        elements.push({
          tag: "markdown",
          element_id: `y_key_${idx}`.slice(0, 20),
          text_size: "notation",
          content: `${escapeCardMarkdownText(item.key.trim())}${item.sourcePath ? `  \`${escapeCardMarkdownText(item.sourcePath)}\`` : ""}`,
        });
      } else if (zoomLevel === "full") {
        const detailParts: string[] = [];
        if (item.key?.trim()) {
          detailParts.push(escapeCardMarkdownText(item.key.trim()));
        }
        if (item.full?.trim()) {
          detailParts.push(escapeCardMarkdownText(truncateInlineFull(item.full)));
        }
        if (detailParts.length > 0) {
          elements.push({
            tag: "markdown",
            element_id: `y_full_${idx}`.slice(0, 20),
            text_size: "notation",
            content: detailParts.join("\n"),
          });
        }
      }
    }
  }

  // 7. Routine Items rendered according to active TextFold zoom level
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
      // `points` and `brief` (risk-asymmetric default): compact 1-line `takeaway` bullets
      return `- ${headline}`;
    });

    elements.push(
      buildLinearContainer({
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
      }),
    );
  } else if (!params.reviewSubmission && (params.l1DecisionHeadlines?.length ?? 0) > 0) {
    const headlinesMd = (params.l1DecisionHeadlines ?? [])
      .map((headline) => `- ${escapeCardMarkdownText(headline.replace(/^[🔴🟡🟢]\s*/u, ""))}`)
      .join("\n");
    elements.push(
      buildStyledCollapsiblePanel({
        elementId: "l1_headlines_panel",
        title: `Decision Headlines (${params.l1DecisionHeadlines!.length})`,
        expanded: false,
        elements: [
          {
            tag: "markdown",
            element_id: "l1_headlines_md",
            text_size: "notation",
            content: headlinesMd,
          },
        ],
      }),
    );
  }

  // 8. Action Controls: `Maintainer`-only `[ Approve ]` + clean inline Revision `form` directly below
  //    (NEVER nested inside any `collapsible_panel`!)
  if (riskTier === "red" && params.overrideConfirmStep) {
    elements.push({
      tag: "markdown",
      element_id: "red_override_warning",
      content:
        "**Secondary Override Confirmation**: Overriding a `Blocking Issue` requires an explicit non-empty reason.",
    });
    const overrideForm: CardKitV2Form = {
      tag: "form",
      element_id: "red_override_form",
      name: "red_override_form",
      elements: [
        {
          tag: "input",
          element_id: "in_override_reason",
          name: "override_reason",
          width: "fill",
          required: true,
          label: { tag: "plain_text", content: "Mandatory Override Reason" },
          placeholder: {
            tag: "plain_text",
            content: "Explain why this blocking finding is safe to override...",
          },
        },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "small",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  element_id: "btn_confirm_override",
                  name: "btn_confirm_override",
                  type: "danger",
                  size: "small",
                  form_action_type: "submit",
                  text: { tag: "plain_text", content: "Confirm Override & Approve" },
                  confirm: {
                    title: { tag: "plain_text", content: "Override Blocking Issue?" },
                    text: {
                      tag: "plain_text",
                      content:
                        "Confirm that you accept responsibility for overriding the flagged blocking issue.",
                    },
                  },
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE,
                  },
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  element_id: "btn_cancel_override",
                  name: "btn_cancel_override",
                  type: "default",
                  size: "small",
                  text: { tag: "plain_text", content: "Cancel Override" },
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
        },
      ],
    };
    elements.push(overrideForm);
  } else {
    // Primary Maintainer approval action bar
    const primaryActionColumns: Array<{
      tag: "column";
      width: "auto";
      elements: CardKitV2Element[];
    }> = [];

    if (riskTier === "red") {
      primaryActionColumns.push({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            element_id: "btn_begin_override",
            name: "btn_begin_override",
            type: "danger",
            size: "small",
            text: { tag: "plain_text", content: "Override Blocking Issue..." },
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
          },
        ],
      });
    } else {
      primaryActionColumns.push({
        tag: "column",
        width: "auto",
        elements: [
          {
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
          },
        ],
      });
    }

    elements.push({
      tag: "column_set",
      element_id: "appr_primary_row",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: primaryActionColumns,
    });

    // Clean compact inline revision `form` directly below `[ Approve ]`
    const feedbackForm: CardKitV2Form = {
      tag: "form",
      element_id: "appr_rev_form",
      name: "appr_rev_form",
      elements: [
        {
          tag: "column_set",
          element_id: "appr_rev_row",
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
                  tag: "input",
                  element_id: "in_rev_feedback",
                  name: "feedback",
                  width: "fill",
                  placeholder: {
                    tag: "plain_text",
                    content:
                      "Request changes (optional if commented in Doc)...",
                  },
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
                  element_id: "btn_submit_chg",
                  name: "btn_submit_chg",
                  type: "default",
                  size: "small",
                  form_action_type: "submit",
                  text: { tag: "plain_text", content: "Submit Changes" },
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES,
                  },
                  behaviors: [
                    {
                      type: "callback",
                      value: {
                        ...basePayload,
                        action: APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES,
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    elements.push(feedbackForm);
  }

  return finalizeApprovalCard({
    summary: `${topMeta.summaryTitle} (${params.taskSlug})`,
    elements,
  });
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

export interface MaintainerRecipient {
  openId: string;
  name: string;
}

export interface DispatchedDmCardRecord {
  maintainerId: string;
  maintainerName: string;
  cardId: string;
  messageId?: string;
  sequence: number;
}

export interface DispatchedThreadCardRecord {
  cardId: string;
  messageId?: string;
  replyToMessageId: string;
  phase: ApprovalPhase;
  revisionRound: number;
  sequence: number;
}

export interface ApprovalCardsSessionOptions {
  client: FeishuSdkClient;
  approvalSessionId: string;
  projectId: string;
  taskSlug: string;
  /** Canonical review phase (`"plan"` or `"acceptance"`). Derived from `gate` if omitted. */
  phase?: ApprovalPhase;
  /** Legacy gate kind (`"gate_1"` or `"gate_2"`). Derived from `phase` if omitted. */
  gate?: GateKind;
  revisionRound: number;
  riskTier?: RiskTier;
  /** Structured TextFold Review JSON driving the in-thread Approval Card. */
  reviewSubmission?: ReviewSubmission;
  verdictSummary?: string;
  reviewDocUrl?: string;
  reviewDocToken?: string;
  l1DecisionHeadlines?: string[];
  flaggedDecisions?: FlaggedDecisionItem[];
  blockingFindings?: string[];
  getMaintainers: () => MaintainerRecipient[] | Promise<MaintainerRecipient[]>;
  /**
   * Optional verifier authorizing project group members (`Maintainer` or `Member`)
   * to submit `[ Submit Changes ]` feedback (and, when `isAuthorizedApprover` is unset,
   * approve/confirm items) while rejecting non-group outsiders.
   */
  isAuthorizedReviewer?: (openId: string) => boolean | Promise<boolean>;
  /**
   * Optional verifier authorizing project group members (`Maintainer` or `Member`)
   * to toggle yellow checkers, click `[ Approve ]`, and confirm red overrides while
   * rejecting non-group outsiders.
   */
  isAuthorizedApprover?: (openId: string) => boolean | Promise<boolean>;
  /**
   * Optional callback reporting whether the workflow thread is currently busy so
   * `[ Approve ]` and `[ Submit Changes ]` return a queued toast immediately without
   * interrupting the active streaming card.
   */
  isThreadBusy?: () => boolean;
  /**
   * Optional fetcher invoked on `[ Submit Changes ]` to bundle unresolved Cloud Doc inline comments.
   */
  fetchCloudDocComments?: (docToken: string) => Promise<BatchDocumentComment[]>;
  /** Structured wake callback invoked when a verified Maintainer clicks `[ Approve ]`. */
  onApproved?: (event: ApprovalVerifiedWakeEvent) => void | Promise<void>;
  /** Structured wake callback invoked when `[ Submit Changes ]` is submitted. */
  onRevisionRequested?: (event: RevisionRequestedWakeEvent) => void | Promise<void>;
  /** Legacy resolution callback retained for backwards compatibility with existing callers. */
  onGateResolved?: (resolution: GateApprovalResolution) => void | Promise<void>;
  onCheckerStateChanged?: (params: {
    maintainerId: string;
    checkedDecisionIds: string[];
  }) => void | Promise<void>;
  nowIso?: () => string;
}

function readStringField(
  formValue: Record<string, unknown> | undefined,
  actionValue: Record<string, unknown> | undefined,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const fromForm = formValue?.[key];
    if (typeof fromForm === "string" && fromForm.trim()) {
      return fromForm.trim();
    }
    const fromAction = actionValue?.[key];
    if (typeof fromAction === "string" && fromAction.trim()) {
      return fromAction.trim();
    }
  }
  return "";
}

/**
 * Stateful controller for **In-Thread Linear-Grade TextFold Approval Cards**
 * (plus backwards-compatible legacy DM fan-out support until Phase 4 completes migration):
 * - Posts separate card instances in-thread (`reply_in_thread: true`) for `phase: "plan" | "acceptance"`
 * - Built-in `[ Points ] [ Brief ] [ Full ]` TextFold zoom preserving ticked `🟡` `checker` state
 * - Deterministic `Maintainer`-only `[ Approve ]` (`operator.open_id`) blocking unticked `🟡` items
 *   and requiring secondary confirmation for `🔴` blocking findings
 * - Clean inline feedback `form` + `[ Submit Changes ]` bundling unresolved Cloud Doc inline comments
 * - `supersedeApprovalCard(nextRound)` locking stale unapproved cards in-place to `Superseded by Round <N>`.
 */
export class ApprovalCardsController {
  private readonly client: FeishuSdkClient;
  private readonly options: ApprovalCardsSessionOptions;
  private readonly phase: ApprovalPhase;
  private readonly gate: GateKind;
  private readonly riskTier: RiskTier;
  private readonly nowIso: () => string;

  private threadCardRecord: DispatchedThreadCardRecord | null = null;
  private readonly dmRecords = new Map<string, DispatchedDmCardRecord>();
  private readonly extraDmRecords = new Map<string, DispatchedDmCardRecord[]>();
  private readonly checkedByMaintainer = new Map<string, Set<string>>();
  private readonly threadCheckedSet = new Set<string>();
  private readonly overrideStepByMaintainer = new Set<string>();
  private threadOverrideStep = false;
  private zoomLevel: ApprovalCardZoomLevel = "brief";
  private supersededByRound?: number;
  private closedReason?: string;
  private resolution: GateApprovalResolution | null = null;

  constructor(options: ApprovalCardsSessionOptions) {
    this.client = options.client;
    this.options = options;
    const resolved = resolvePhaseAndGate(options);
    this.phase = resolved.phase;
    this.gate = resolved.gate;
    this.riskTier = deriveRiskTier(options);
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());

    const yellowItems = resolveYellowCheckerItems(options);
    if (this.riskTier === "yellow" && yellowItems.length === 0) {
      throw new Error(
        "Yellow risk-tier approval sessions must provide at least one flaggedDecisions or yellow ReviewSubmission item",
      );
    }
  }

  getPhase(): ApprovalPhase {
    return this.phase;
  }

  getGate(): GateKind {
    return this.gate;
  }

  getZoomLevel(): ApprovalCardZoomLevel {
    return this.zoomLevel;
  }

  getResolution(): GateApprovalResolution | null {
    return this.resolution;
  }

  getSupersededByRound(): number | undefined {
    return this.supersededByRound;
  }

  getClosedReason(): string | undefined {
    return this.closedReason;
  }

  isLocked(): boolean {
    return (
      this.resolution !== null ||
      this.supersededByRound !== undefined ||
      this.closedReason !== undefined
    );
  }

  getThreadCard(): DispatchedThreadCardRecord | null {
    return this.threadCardRecord;
  }

  getDispatchedCards(): ReadonlyMap<string, DispatchedDmCardRecord> {
    return this.dmRecords;
  }

  getCheckedDecisions(maintainerId?: string): string[] {
    if (this.threadCardRecord) {
      return [...this.threadCheckedSet];
    }
    if (!maintainerId) {
      return [...this.threadCheckedSet];
    }
    return [...(this.checkedByMaintainer.get(maintainerId.trim()) ?? [])];
  }

  /**
   * Post this Approval Card directly inside the active project group Thread (`reply_in_thread: true`),
   * creating a dedicated timeline message instance for `phase: "plan" | "acceptance"`.
   */
  async postToThread(replyToMessageId: string): Promise<DispatchedThreadCardRecord> {
    const anchor = replyToMessageId.trim();
    if (!anchor) {
      throw new Error("ApprovalCardsController.postToThread requires a non-empty replyToMessageId");
    }

    const card = this.buildThreadCard();
    const createRes = await this.client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create in-thread approval card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id?.trim();
    if (!cardId) {
      throw new Error("CardKit did not return card_id for in-thread approval card");
    }

    const replyRes = (await this.client.im.message.reply({
      path: { message_id: anchor },
      data: {
        msg_type: "interactive",
        reply_in_thread: true,
        content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      },
    })) as {
      code?: number;
      msg?: string;
      data?: { message_id?: string };
    };
    if (replyRes.code !== undefined && replyRes.code !== 0) {
      throw new Error(
        `Failed to post in-thread approval card: ${replyRes.msg ?? String(replyRes.code)}`,
      );
    }

    const record: DispatchedThreadCardRecord = {
      cardId,
      ...(replyRes.data?.message_id ? { messageId: replyRes.data.message_id } : {}),
      replyToMessageId: anchor,
      phase: this.phase,
      revisionRound: this.options.revisionRound,
      sequence: 1,
    };
    this.threadCardRecord = record;
    return record;
  }

  /**
   * Lock an unapproved stale Approval Card in-place as `Superseded by Round <nextRound>`
   * with all interactive buttons disabled so stale cards can never be clicked accidentally.
   */
  async supersedeApprovalCard(nextRound: number): Promise<CardKitV2Card | null> {
    if (this.isLocked()) {
      return null;
    }
    this.supersededByRound = nextRound;
    if (this.threadCardRecord) {
      return this.updateThreadCardInPlace();
    }
    let lastCard: CardKitV2Card | null = null;
    for (const maintainerId of this.dmRecords.keys()) {
      lastCard = await this.updateSingleMaintainerCard(maintainerId);
    }
    return lastCard ?? this.buildThreadCard();
  }

  /**
   * Lock a dangling unclicked Approval Card in-place as `Closed` when the workflow
   * advances conversationally (`specovo-bot stage ...`) or reaches a terminal stage
   * (`Merged` / `Abandoned`), removing all active buttons cleanly.
   */
  async markSuperseded(reason = "Closed — workflow advanced"): Promise<CardKitV2Card | null> {
    if (this.isLocked()) {
      return null;
    }
    this.closedReason = reason.trim() || "Closed — workflow advanced";
    if (this.threadCardRecord) {
      return this.updateThreadCardInPlace();
    }
    let lastCard: CardKitV2Card | null = null;
    for (const maintainerId of this.dmRecords.keys()) {
      lastCard = await this.updateSingleMaintainerCard(maintainerId);
    }
    return lastCard ?? this.buildThreadCard();
  }

  /**
   * Legacy helper: Create and send 1 dedicated DM approval card to each Project `Maintainer`.
   * Retained for backwards compatibility until Phase 4 switches all callers to `postToThread`.
   */
  async dispatchToMaintainers(): Promise<DispatchedDmCardRecord[]> {
    const maintainers = await this.options.getMaintainers();
    const dispatched: DispatchedDmCardRecord[] = [];

    for (const maintainer of maintainers) {
      const openId = maintainer.openId.trim();
      if (!openId) {
        continue;
      }
      const checkedSet = new Set<string>();
      this.checkedByMaintainer.set(openId, checkedSet);

      const card = this.buildCardForMaintainer(openId);
      const createRes = await this.client.cardkit.v1.card.create({
        data: {
          type: "card_json",
          data: JSON.stringify(card),
        },
      });
      if (createRes.code !== undefined && createRes.code !== 0) {
        throw new Error(
          `Failed to create Maintainer DM approval card: ${createRes.msg ?? String(createRes.code)}`,
        );
      }
      const cardId = createRes.data?.card_id;
      if (!cardId) {
        throw new Error("CardKit did not return card_id for Maintainer DM approval card");
      }

      const sendRes = (await this.client.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: openId,
          msg_type: "interactive",
          content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
        },
      })) as {
        code?: number;
        msg?: string;
        data?: { message_id?: string };
      };
      if (sendRes.code !== undefined && sendRes.code !== 0) {
        throw new Error(
          `Failed to DM approval card to Maintainer "${openId}": ${sendRes.msg ?? String(sendRes.code)}`,
        );
      }

      const record: DispatchedDmCardRecord = {
        maintainerId: openId,
        maintainerName: maintainer.name.trim() || openId,
        cardId,
        ...(sendRes.data?.message_id ? { messageId: sendRes.data.message_id } : {}),
        sequence: 1,
      };
      this.dmRecords.set(openId, record);
      dispatched.push(record);
    }

    return dispatched;
  }

  /**
   * Handle an incoming CardKit 2.0 callback (`SET_ZOOM`, `TOGGLE_CHECKER`, `APPROVE`,
   * `SUBMIT_CHANGES`, `BEGIN_OVERRIDE`, `CANCEL_OVERRIDE`, `CONFIRM_OVERRIDE`, plus legacy aliases).
   */
  async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const operatorId = event.operator?.open_id?.trim() ?? "";
    if (!operatorId) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Missing operator identity.",
        },
      };
    }

    const actionValue = event.action?.value ?? {};
    const formValue = event.action?.form_value;
    const actionKind = typeof actionValue.action === "string" ? actionValue.action : "";
    const isThreadMode = this.threadCardRecord !== null;

    // Superseded card lock
    if (this.supersededByRound !== undefined) {
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        toast: {
          type: "info",
          content: `Superseded by Round ${this.supersededByRound}. Please use the latest approval card.`,
        },
        card: {
          type: "raw",
          data: isThreadMode
            ? this.buildThreadCard()
            : this.buildCardForMaintainer(operatorId),
        },
      };
    }

    // Closed card lock (conversational advance / merged / abandoned)
    if (this.closedReason !== undefined) {
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        toast: {
          type: "info",
          content: this.closedReason,
        },
        card: {
          type: "raw",
          data: isThreadMode
            ? this.buildThreadCard()
            : this.buildCardForMaintainer(operatorId),
        },
      };
    }

    // Already resolved card lock
    if (this.resolution) {
      const lockedMessage =
        this.resolution.source === "thread_card"
          ? this.resolution.decision === "Approved"
            ? `Already approved by ${this.resolution.handledByName}.`
            : `Changes already requested by ${this.resolution.handledByName}.`
          : `Already handled by ${this.resolution.handledByName}: ${this.resolution.decision}.`;
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        toast: {
          type: "info",
          content: lockedMessage,
        },
        card: {
          type: "raw",
          data: isThreadMode
            ? this.buildThreadCard()
            : this.buildCardForMaintainer(operatorId),
        },
      };
    }

    // 1. Built-in TextFold zoom (`[ Points ] [ Brief ] [ Full ]`): allowed for ANY thread viewer!
    if (actionKind === APPROVAL_CARD_ACTIONS.SET_ZOOM) {
      const nextZoom = normalizeZoomLevel(actionValue.zoomLevel);
      this.zoomLevel = nextZoom;
      const updatedCard = isThreadMode
        ? this.buildThreadCard()
        : this.buildCardForMaintainer(operatorId);
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    const maintainers = await this.options.getMaintainers();
    const matchedMaintainer = maintainers.find((m) => m.openId.trim() === operatorId);
    const operatorDisplayName =
      matchedMaintainer?.name.trim() || event.operator?.name?.trim() || operatorId;

    // 2. Inline `[ Submit Changes ]` (allowed for any authorized project group member)
    if (
      actionKind === APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES ||
      actionKind === APPROVAL_CARD_ACTIONS.REQUEST_CHANGES ||
      actionKind === APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON
    ) {
      if (!matchedMaintainer) {
        const memberChecker =
          this.options.isAuthorizedApprover ?? this.options.isAuthorizedReviewer;
        if (memberChecker) {
          const allowed = await memberChecker(operatorId);
          if (!allowed) {
            return {
              toast: {
                type: "error",
                content:
                  "Permission denied: Only project group members may submit review changes.",
              },
            };
          }
        } else if (!isThreadMode) {
          return {
            toast: {
              type: "error",
              content: "Permission denied: Only project group members may act on approvals.",
            },
          };
        }
      }

      const feedback = readStringField(formValue, actionValue, ["feedback", "remark"]);
      let cloudDocComments: BatchDocumentComment[] = [];
      if (this.options.fetchCloudDocComments && this.options.reviewDocToken?.trim()) {
        try {
          cloudDocComments = await this.options.fetchCloudDocComments(
            this.options.reviewDocToken.trim(),
          );
        } catch {
          // Best-effort comment fetch; still deliver card feedback to Orchestrator.
          cloudDocComments = [];
        }
      }

      const queuedBehindBusyThread = Boolean(this.options.isThreadBusy?.());
      const lockedCard = await this.commitResolution({
        decision: "Rejected",
        handledById: operatorId,
        handledByName: operatorDisplayName,
        ...(feedback ? { remark: feedback } : {}),
        cloudDocComments,
        source: isThreadMode ? "thread_card" : "dm_card",
        skipImmediateThreadPush: isThreadMode,
      });
      this.accountForCallbackCardReturn(isThreadMode, operatorId);

      return {
        toast: {
          type: "info",
          content: queuedBehindBusyThread
            ? "Feedback queued after current run"
            : cloudDocComments.length > 0
              ? `Submitted changes with ${cloudDocComments.length} Cloud Doc comment${cloudDocComments.length === 1 ? "" : "s"}.`
              : "Changes requested. Waking Orchestrator to revise...",
        },
        card: {
          type: "raw",
          data: lockedCard,
        },
      };
    }

    // 3. All remaining actions (`TOGGLE_CHECKER`, `APPROVE`, `BEGIN_OVERRIDE`, `CANCEL_OVERRIDE`, `CONFIRM_OVERRIDE`)
    //    require an authorized project group member (`Maintainer` or `Member`), still rejecting outsiders!
    let isAuthorizedApprover = Boolean(matchedMaintainer);
    if (!isAuthorizedApprover) {
      const approverChecker =
        this.options.isAuthorizedApprover ?? this.options.isAuthorizedReviewer;
      if (approverChecker) {
        isAuthorizedApprover = Boolean(await approverChecker(operatorId));
      }
    }
    if (!isAuthorizedApprover) {
      return {
        toast: {
          type: "error",
          content:
            "Permission denied: Only project group members may approve or confirm items.",
        },
      };
    }

    const yellowItems = resolveYellowCheckerItems(this.options);
    const checkedSet = isThreadMode
      ? this.threadCheckedSet
      : this.getOrCreateCheckedSet(operatorId);

    // Sync any boolean checker states included in `form_value`.
    if (formValue) {
      for (let idx = 0; idx < yellowItems.length; idx += 1) {
        const item = yellowItems[idx]!;
        const elementId = buildCheckerElementId(idx, item.id);
        const formVal = formValue[elementId] ?? formValue[`checker_${item.id}`];
        if (typeof formVal === "boolean") {
          if (formVal) {
            checkedSet.add(item.id);
          } else {
            checkedSet.delete(item.id);
          }
        }
      }
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER) {
      const decisionId =
        typeof actionValue.decisionId === "string" ? actionValue.decisionId.trim() : "";
      const validDecision = yellowItems.some((d) => d.id === decisionId);
      if (!validDecision) {
        return {
          toast: {
            type: "warning",
            content: "Unknown decision checklist item.",
          },
        };
      }

      if (typeof event.action?.checked === "boolean") {
        if (event.action.checked) {
          checkedSet.add(decisionId);
        } else {
          checkedSet.delete(decisionId);
        }
      } else if (checkedSet.has(decisionId)) {
        checkedSet.delete(decisionId);
      } else {
        checkedSet.add(decisionId);
      }

      if (this.options.onCheckerStateChanged) {
        await this.options.onCheckerStateChanged({
          maintainerId: operatorId,
          checkedDecisionIds: [...checkedSet],
        });
      }

      const updatedCard = isThreadMode
        ? this.buildThreadCard()
        : this.buildCardForMaintainer(operatorId);
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.APPROVE) {
      if (this.riskTier === "red") {
        return {
          toast: {
            type: "error",
            content:
              "Direct approval is disabled for Blocking Issues. Use secondary override confirmation with an explicit reason.",
          },
        };
      }

      if (yellowItems.length > 0) {
        const unconfirmed = yellowItems.filter((item) => !checkedSet.has(item.id));
        if (unconfirmed.length > 0) {
          const missingLabels = unconfirmed.map((u) => `"${u.label}"`).join(", ");
          return {
            toast: {
              type: "warning",
              content: `Please confirm all flagged items before approving. Missing (${unconfirmed.length}): ${missingLabels}`,
            },
          };
        }
      }

      const remark = readStringField(formValue, actionValue, ["remark", "feedback"]);
      const queuedBehindBusyThread = Boolean(this.options.isThreadBusy?.());
      const lockedCard = await this.commitResolution({
        decision: "Approved",
        handledById: operatorId,
        handledByName: operatorDisplayName,
        ...(remark ? { remark } : {}),
        ...(yellowItems.length > 0 ? { checkedDecisionIds: [...checkedSet] } : {}),
        source: isThreadMode ? "thread_card" : "dm_card",
        skipImmediateThreadPush: isThreadMode,
      });
      this.accountForCallbackCardReturn(isThreadMode, operatorId);

      return {
        toast: {
          type: "success",
          content: queuedBehindBusyThread
            ? "Approved — queued after current run"
            : `${phaseDisplayTitle(this.phase)} approved.`,
        },
        card: {
          type: "raw",
          data: lockedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE) {
      if (this.riskTier !== "red") {
        return {
          toast: { type: "info", content: "Override applies only to Blocking Issues." },
        };
      }
      if (isThreadMode) {
        this.threadOverrideStep = true;
      } else {
        this.overrideStepByMaintainer.add(operatorId);
      }
      const updatedCard = isThreadMode
        ? this.buildThreadCard()
        : this.buildCardForMaintainer(operatorId);
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        toast: {
          type: "warning",
          content: "Enter a mandatory override reason and confirm to override this blocking issue.",
        },
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.CANCEL_OVERRIDE) {
      if (isThreadMode) {
        this.threadOverrideStep = false;
      } else {
        this.overrideStepByMaintainer.delete(operatorId);
      }
      const updatedCard = isThreadMode
        ? this.buildThreadCard()
        : this.buildCardForMaintainer(operatorId);
      this.accountForCallbackCardReturn(isThreadMode, operatorId);
      return {
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE) {
      const inOverrideStep = isThreadMode
        ? this.threadOverrideStep
        : this.overrideStepByMaintainer.has(operatorId);
      if (this.riskTier !== "red" || !inOverrideStep) {
        return {
          toast: {
            type: "error",
            content: "Secondary override confirmation step is required before overriding.",
          },
        };
      }
      const overrideReason =
        readStringField(formValue, actionValue, ["override_reason"]) ||
        (typeof event.action?.input_value === "string" ? event.action.input_value.trim() : "");
      if (!overrideReason) {
        return {
          toast: {
            type: "warning",
            content:
              "An explicit non-empty override reason is required to override a Blocking Issue.",
          },
        };
      }

      const queuedBehindBusyThread = Boolean(this.options.isThreadBusy?.());
      const lockedCard = await this.commitResolution({
        decision: "Approved",
        handledById: operatorId,
        handledByName: operatorDisplayName,
        remark: overrideReason,
        ...(yellowItems.length > 0 ? { checkedDecisionIds: [...checkedSet] } : {}),
        isRedOverride: true,
        source: isThreadMode ? "thread_card" : "dm_card",
        skipImmediateThreadPush: isThreadMode,
      });
      this.accountForCallbackCardReturn(isThreadMode, operatorId);

      return {
        toast: {
          type: "success",
          content: queuedBehindBusyThread
            ? "Approved — queued after current run"
            : "Blocking issue overridden with recorded rationale.",
        },
        card: {
          type: "raw",
          data: lockedCard,
        },
      };
    }

    return {
      toast: {
        type: "warning",
        content: "Unrecognized approval card action.",
      },
    };
  }

  /**
   * Legacy helper: Dispatch or re-send this approval session's DM card to one verified `Maintainer`.
   */
  async dispatchToMaintainer(maintainer: MaintainerRecipient): Promise<DispatchedDmCardRecord> {
    const cleanId = maintainer.openId.trim();
    if (!cleanId) {
      throw new Error("Cannot dispatch approval card: empty maintainer open_id");
    }
    const card = this.buildCardForMaintainer(cleanId);
    const createRes = await this.client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create Maintainer DM approval card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id?.trim();
    if (!cardId) {
      throw new Error("CardKit create response missing card_id for Maintainer DM approval card");
    }
    const sendRes = await this.client.im.message.create({
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: cleanId,
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    });
    if (sendRes.code !== undefined && sendRes.code !== 0) {
      throw new Error(
        `Failed to send Maintainer DM approval card to "${cleanId}": ${sendRes.msg ?? String(sendRes.code)}`,
      );
    }
    const record: DispatchedDmCardRecord = {
      maintainerId: cleanId,
      maintainerName: maintainer.name?.trim() || cleanId,
      cardId,
      messageId: sendRes.data?.message_id ?? "",
      sequence: 1,
    };
    const previous = this.dmRecords.get(cleanId);
    if (previous && previous.cardId !== record.cardId) {
      const extras = this.extraDmRecords.get(cleanId) ?? [];
      extras.push(previous);
      this.extraDmRecords.set(cleanId, extras);
    }
    this.dmRecords.set(cleanId, record);
    return record;
  }

  private getOrCreateCheckedSet(maintainerId: string): Set<string> {
    let set = this.checkedByMaintainer.get(maintainerId);
    if (!set) {
      set = new Set<string>();
      this.checkedByMaintainer.set(maintainerId, set);
    }
    return set;
  }

  private buildThreadCard(): CardKitV2Card {
    return buildMaintainerApprovalCard({
      approvalSessionId: this.options.approvalSessionId,
      projectId: this.options.projectId,
      taskSlug: this.options.taskSlug,
      phase: this.phase,
      gate: this.gate,
      revisionRound: this.options.revisionRound,
      riskTier: this.riskTier,
      ...(this.options.reviewSubmission ? { reviewSubmission: this.options.reviewSubmission } : {}),
      zoomLevel: this.zoomLevel,
      ...(this.options.verdictSummary ? { verdictSummary: this.options.verdictSummary } : {}),
      ...(this.options.reviewDocUrl ? { reviewDocUrl: this.options.reviewDocUrl } : {}),
      ...(this.options.l1DecisionHeadlines
        ? { l1DecisionHeadlines: this.options.l1DecisionHeadlines }
        : {}),
      ...(this.options.flaggedDecisions ? { flaggedDecisions: this.options.flaggedDecisions } : {}),
      ...(this.options.blockingFindings ? { blockingFindings: this.options.blockingFindings } : {}),
      checkedDecisionIds: this.threadCheckedSet,
      overrideConfirmStep: this.threadOverrideStep,
      ...(this.supersededByRound !== undefined
        ? { supersededByRound: this.supersededByRound }
        : {}),
      ...(this.closedReason !== undefined ? { closedReason: this.closedReason } : {}),
      ...(this.resolution ? { resolution: this.resolution } : {}),
      deliveryMode: "thread",
    });
  }

  private buildCardForMaintainer(maintainerId: string): CardKitV2Card {
    return buildMaintainerApprovalCard({
      approvalSessionId: this.options.approvalSessionId,
      projectId: this.options.projectId,
      taskSlug: this.options.taskSlug,
      phase: this.phase,
      gate: this.gate,
      revisionRound: this.options.revisionRound,
      riskTier: this.riskTier,
      ...(this.options.reviewSubmission ? { reviewSubmission: this.options.reviewSubmission } : {}),
      zoomLevel: this.zoomLevel,
      ...(this.options.verdictSummary ? { verdictSummary: this.options.verdictSummary } : {}),
      ...(this.options.reviewDocUrl ? { reviewDocUrl: this.options.reviewDocUrl } : {}),
      ...(this.options.l1DecisionHeadlines
        ? { l1DecisionHeadlines: this.options.l1DecisionHeadlines }
        : {}),
      ...(this.options.flaggedDecisions ? { flaggedDecisions: this.options.flaggedDecisions } : {}),
      ...(this.options.blockingFindings ? { blockingFindings: this.options.blockingFindings } : {}),
      checkedDecisionIds: this.checkedByMaintainer.get(maintainerId),
      overrideConfirmStep: this.overrideStepByMaintainer.has(maintainerId),
      ...(this.supersededByRound !== undefined
        ? { supersededByRound: this.supersededByRound }
        : {}),
      ...(this.closedReason !== undefined ? { closedReason: this.closedReason } : {}),
      ...(this.resolution ? { resolution: this.resolution } : {}),
      deliveryMode: "dm",
    });
  }

  /**
   * Account for Feishu CardKit 2.0 advancing server-side `sequence` whenever a
   * `card.action.trigger` handler returns `{ card: { type: "raw", data } }`.
   */
  private accountForCallbackCardReturn(isThreadMode: boolean, operatorId: string): void {
    if (isThreadMode) {
      if (this.threadCardRecord) {
        this.threadCardRecord.sequence += 2;
      }
      return;
    }
    const primary = this.dmRecords.get(operatorId);
    if (primary) {
      primary.sequence += 2;
    }
    const extras = this.extraDmRecords.get(operatorId);
    if (extras) {
      for (const extra of extras) {
        extra.sequence += 2;
      }
    }
  }

  private async updateThreadCardInPlace(): Promise<CardKitV2Card> {
    const card = this.buildThreadCard();
    if (!this.threadCardRecord) {
      return card;
    }
    const record = this.threadCardRecord;
    await updateCardKitWithSequenceRetry({
      client: this.client,
      cardId: record.cardId,
      card,
      getSequence: () => record.sequence,
      setSequence: (nextSeq) => {
        record.sequence = nextSeq;
      },
      uuidPrefix: "appr",
      errorContext: `Failed to update in-thread approval card "${record.cardId}"`,
    });
    return card;
  }

  private async updateSingleMaintainerCard(maintainerId: string): Promise<CardKitV2Card> {
    const card = this.buildCardForMaintainer(maintainerId);
    const records: DispatchedDmCardRecord[] = [];
    const primary = this.dmRecords.get(maintainerId);
    if (primary) {
      records.push(primary);
    }
    const extras = this.extraDmRecords.get(maintainerId);
    if (extras) {
      records.push(...extras);
    }
    for (const record of records) {
      await updateCardKitWithSequenceRetry({
        client: this.client,
        cardId: record.cardId,
        card,
        getSequence: () => record.sequence,
        setSequence: (nextSeq) => {
          record.sequence = nextSeq;
        },
        uuidPrefix: "appr",
        errorContext: `Failed to update Maintainer DM card "${record.cardId}"`,
      });
    }
    return card;
  }

  private async commitResolution(params: {
    decision: "Approved" | "Rejected";
    handledById: string;
    handledByName: string;
    remark?: string;
    checkedDecisionIds?: string[];
    cloudDocComments?: BatchDocumentComment[];
    isRedOverride?: boolean;
    source: "thread_card" | "dm_card";
    skipImmediateThreadPush?: boolean;
  }): Promise<CardKitV2Card> {
    const resolvedAt = this.nowIso();
    this.resolution = {
      gate: this.gate,
      phase: this.phase,
      projectId: this.options.projectId,
      taskSlug: this.options.taskSlug,
      revisionRound: this.options.revisionRound,
      decision: params.decision,
      handledById: params.handledById,
      handledByName: params.handledByName,
      ...(params.remark ? { remark: params.remark } : {}),
      ...(params.checkedDecisionIds ? { checkedDecisionIds: params.checkedDecisionIds } : {}),
      ...(params.cloudDocComments ? { cloudDocComments: params.cloudDocComments } : {}),
      ...(params.isRedOverride ? { isRedOverride: true } : {}),
      source: params.source,
      resolvedAt,
    };

    let actingCard: CardKitV2Card | undefined;
    if (this.threadCardRecord) {
      actingCard = params.skipImmediateThreadPush
        ? this.buildThreadCard()
        : await this.updateThreadCardInPlace();
    } else {
      for (const maintainerId of this.dmRecords.keys()) {
        const updated = await this.updateSingleMaintainerCard(maintainerId);
        if (maintainerId === params.handledById) {
          actingCard = updated;
        }
      }
    }

    if (params.decision === "Approved" && this.options.onApproved) {
      await this.options.onApproved({
        kind: "approval_verified",
        phase: this.phase,
        workflow: this.options.taskSlug,
        projectId: this.options.projectId,
        revisionRound: this.options.revisionRound,
        approvedBy: params.handledById,
        approvedByName: params.handledByName,
        checkedItems: params.checkedDecisionIds ?? [],
        ...(params.remark ? { remark: params.remark } : {}),
        ...(params.isRedOverride ? { isRedOverride: true } : {}),
        resolvedAt,
      });
    } else if (params.decision === "Rejected" && this.options.onRevisionRequested) {
      await this.options.onRevisionRequested({
        kind: "revision_requested",
        phase: this.phase,
        workflow: this.options.taskSlug,
        projectId: this.options.projectId,
        revisionRound: this.options.revisionRound,
        requestedBy: params.handledById,
        requestedByName: params.handledByName,
        ...(params.remark ? { cardFeedback: params.remark } : {}),
        cloudDocComments: params.cloudDocComments ?? [],
        ...(this.options.reviewDocToken ? { reviewDocToken: this.options.reviewDocToken } : {}),
        resolvedAt,
      });
    }

    if (this.options.onGateResolved) {
      await this.options.onGateResolved(this.resolution);
    }

    return (
      actingCard ??
      (this.threadCardRecord
        ? this.buildThreadCard()
        : this.buildCardForMaintainer(params.handledById))
    );
  }
}

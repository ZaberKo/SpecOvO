import type {
  CardHeaderTemplate,
  CardKitV2Card,
  CardKitV2Checker,
  CardKitV2Element,
  CardKitV2Form,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  GateKind,
  RiskTier,
} from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
  sanitizeCardUrl,
} from "./schema-guard.js";

export const APPROVAL_CARD_ACTIONS = {
  TOGGLE_CHECKER: "approval.toggle_checker",
  APPROVE: "approval.approve",
  REQUEST_CHANGES: "approval.request_changes",
  REJECT_WITH_REASON: "approval.reject_with_reason",
  BEGIN_OVERRIDE: "approval.begin_override",
  CANCEL_OVERRIDE: "approval.cancel_override",
  CONFIRM_OVERRIDE: "approval.confirm_override",
} as const;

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
  projectId: string;
  taskSlug: string;
  revisionRound: number;
  decision: "Approved" | "Rejected";
  handledById: string;
  handledByName: string;
  remark?: string;
  checkedDecisionIds?: string[];
  isRedOverride?: boolean;
  source: "dm_card";
  resolvedAt: string;
}

export interface MaintainerApprovalCardBuildParams {
  approvalSessionId: string;
  projectId: string;
  taskSlug: string;
  gate: GateKind;
  revisionRound: number;
  riskTier: RiskTier;
  verdictSummary: string;
  reviewDocUrl: string;
  l1DecisionHeadlines: string[];
  flaggedDecisions?: FlaggedDecisionItem[];
  blockingFindings?: string[];
  checkedDecisionIds?: Iterable<string>;
  overrideConfirmStep?: boolean;
  resolution?: GateApprovalResolution;
}

function gateLabel(gate: GateKind): string {
  return gate === "gate_1" ? "Gate-1 Spec Review" : "Gate-2 Outcome Acceptance";
}

function tierHeader(
  gate: GateKind,
  tier: RiskTier,
  resolved?: GateApprovalResolution,
): { title: string; template: CardHeaderTemplate } {
  const base = gateLabel(gate);
  if (resolved) {
    return {
      title: `${base} · ${resolved.decision}`,
      template: resolved.decision === "Approved" ? "green" : "grey",
    };
  }
  switch (tier) {
    case "green":
      return {
        title: `🟢 ${base} · Routine`,
        template: "green",
      };
    case "yellow":
      return {
        title: `🟡 ${base} · Decision / Risk Confirmation Required`,
        template: "yellow",
      };
    case "red":
      return {
        title: `🔴 ${base} · Blocking Issue`,
        template: "red",
      };
  }
}

/**
 * Builds a deterministic CardKit 2.0 `element_id` / `name` for a flagged-decision `checker`
 * strictly conforming to Feishu's `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (max 20 chars) constraint.
 */
export function buildCheckerElementId(index: number, decisionId: string): string {
  const safeSuffix = decisionId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 12);
  return `chk_${index}_${safeSuffix || "item"}`.slice(0, 20);
}

/**
 * Build a 3-tier anti-rubber-stamp Maintainer DM approval card (`"schema": "2.0"`).
 * Strictly preserves the Feishu Card 2.0 rule: `form` is NEVER nested inside `collapsible_panel`.
 */
export function buildMaintainerApprovalCard(
  params: MaintainerApprovalCardBuildParams,
): CardKitV2Card {
  const headerMeta = tierHeader(params.gate, params.riskTier, params.resolution);
  const safeSlug = escapeCardMarkdownText(params.taskSlug);
  const safeVerdict = escapeCardMarkdownText(params.verdictSummary.trim());
  const safeDocUrl = sanitizeCardUrl(params.reviewDocUrl);

  const elements: CardKitV2Element[] = [];

  // Top summary + Cloud Doc link
  const leadLines = [
    `**Task**: \`${safeSlug}\` (Round ${params.revisionRound})`,
    safeVerdict,
    ...(safeDocUrl ? [`[Open Single-Page Review Cloud Doc](${safeDocUrl})`] : []),
  ];
  elements.push({
    tag: "markdown",
    element_id: "approval_lead",
    content: leadLines.join("\n"),
  });

  // Locked state once any Maintainer handles the gate from their DM card.
  if (params.resolution) {
    const safeHandlerName = escapeCardMarkdownText(params.resolution.handledByName);
    const lockLine = `**Handled by ${safeHandlerName}: ${params.resolution.decision}**`;
    const remarkLine = params.resolution.remark?.trim()
      ? `\nRemark: ${escapeCardMarkdownText(params.resolution.remark.trim())}`
      : "";

    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      element_id: "approval_locked_msg",
      content: `${lockLine}${remarkLine}`,
    });
    elements.push({
      tag: "column_set",
      element_id: "approval_locked_row",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "btn_locked_status",
              disabled: true,
              type: "default",
              size: "small",
              text: {
                tag: "plain_text",
                content: `Handled by ${params.resolution.handledByName}: ${params.resolution.decision}`,
              },
            },
          ],
        },
      ],
    });

    const lockedCard: CardKitV2Card = {
      schema: "2.0",
      config: {
        width_mode: "fill",
        summary: {
          content: `Handled by ${params.resolution.handledByName}: ${params.resolution.decision}`,
        },
      },
      header: {
        title: { tag: "plain_text", content: headerMeta.title },
        template: headerMeta.template,
      },
      body: {
        vertical_spacing: "small",
        elements,
      },
    };
    assertValidCardV2Schema(lockedCard);
    return lockedCard;
  }

  const basePayload = {
    approvalSessionId: params.approvalSessionId,
    projectId: params.projectId,
    taskSlug: params.taskSlug,
    gate: params.gate,
    revisionRound: params.revisionRound,
  };

  // Tier-specific middle content
  if (params.riskTier === "red") {
    const findings = params.blockingFindings ?? [];
    if (findings.length > 0) {
      const findingBullets = findings
        .map((f) => `- 🔴 ${escapeCardMarkdownText(f)}`)
        .join("\n");
      elements.push({
        tag: "markdown",
        element_id: "red_block_findings",
        content: `**Blocking Findings:**\n${findingBullets}`,
      });
    }
  }

  if (params.riskTier === "yellow") {
    const flagged = params.flaggedDecisions ?? [];
    const checkedSet = new Set(params.checkedDecisionIds ?? []);
    elements.push({
      tag: "markdown",
      element_id: "yellow_instruction",
      content:
        "**Confirm every flagged decision / unverified boundary below to unlock `[ Approve ]`:**",
    });

    // Uncollapsed Card 2.0 `checker` elements directly in `body.elements` (NOT collapsed!).
    for (let idx = 0; idx < flagged.length; idx += 1) {
      const item = flagged[idx]!;
      const checkerElementId = buildCheckerElementId(idx, item.id);
      const checker: CardKitV2Checker = {
        tag: "checker",
        element_id: checkerElementId,
        name: checkerElementId,
        checked: checkedSet.has(item.id),
        overall_checkable: true,
        text: {
          tag: "plain_text",
          content: item.label,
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
    }
  }

  // Collapsed L1 decision headlines panel (strictly contains ONLY markdown — NEVER `form`).
  if (params.l1DecisionHeadlines.length > 0) {
    const headlinesMd = params.l1DecisionHeadlines
      .map((headline) => `- ${escapeCardMarkdownText(headline)}`)
      .join("\n");
    elements.push({
      tag: "collapsible_panel",
      element_id: "l1_headlines_panel",
      expanded: false,
      header: {
        title: {
          tag: "plain_text",
          content: `All L1 Decision Headlines (${params.l1DecisionHeadlines.length})`,
        },
      },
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

  // Top-level action form (sibling to `collapsible_panel`, NEVER nested inside `collapsible_panel`).
  if (params.riskTier === "red") {
    if (params.overrideConfirmStep) {
      elements.push({
        tag: "markdown",
        element_id: "red_override_warning",
        content:
          "⚠️ **Secondary Override Confirmation**: You are overriding a `🔴 Blocking Issue`. Enter a mandatory non-empty override reason to proceed.",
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
                  },
                ],
              },
            ],
          },
        ],
      };
      elements.push(overrideForm);
    } else {
      const redRejectForm: CardKitV2Form = {
        tag: "form",
        element_id: "red_action_form",
        name: "red_action_form",
        elements: [
          {
            tag: "input",
            element_id: "in_reject_reason",
            name: "remark",
            placeholder: {
              tag: "plain_text",
              content: "Rejection guidance (inline Cloud Doc comments will also be fetched)...",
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
                    element_id: "btn_reject_reason",
                    name: "btn_reject_reason",
                    type: "danger",
                    size: "small",
                    form_action_type: "submit",
                    text: { tag: "plain_text", content: "Reject with Reason" },
                    value: {
                      ...basePayload,
                      action: APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON,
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
                    element_id: "btn_begin_override",
                    name: "btn_begin_override",
                    type: "default",
                    size: "small",
                    text: { tag: "plain_text", content: "Override Blocking Issue..." },
                    value: {
                      ...basePayload,
                      action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE,
                    },
                  },
                ],
              },
            ],
          },
        ],
      };
      elements.push(redRejectForm);
    }
  } else {
    // `🟢 Routine` and `🟡 Decision / Risk Confirmation Required`
    const standardForm: CardKitV2Form = {
      tag: "form",
      element_id: "gate_decision_form",
      name: "gate_decision_form",
      elements: [
        {
          tag: "input",
          element_id: "input_review_remark",
          name: "remark",
          placeholder: {
            tag: "plain_text",
            content: "Optional approval note or change request guidance...",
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
                  element_id: "btn_approve",
                  name: "btn_approve",
                  type: "primary",
                  size: "small",
                  form_action_type: "submit",
                  text: { tag: "plain_text", content: "Approve" },
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.APPROVE,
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
                  element_id: "btn_request_changes",
                  name: "btn_request_changes",
                  type: "default",
                  size: "small",
                  form_action_type: "submit",
                  text: { tag: "plain_text", content: "Request Changes" },
                  value: {
                    ...basePayload,
                    action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES,
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    elements.push(standardForm);
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      summary: {
        content: `${headerMeta.title} (${params.taskSlug})`,
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: headerMeta.title,
      },
      template: headerMeta.template,
    },
    body: {
      vertical_spacing: "small",
      elements,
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

export interface ApprovalCardsSessionOptions {
  client: FeishuSdkClient;
  approvalSessionId: string;
  projectId: string;
  taskSlug: string;
  gate: GateKind;
  revisionRound: number;
  riskTier: RiskTier;
  verdictSummary: string;
  reviewDocUrl: string;
  l1DecisionHeadlines: string[];
  flaggedDecisions?: FlaggedDecisionItem[];
  blockingFindings?: string[];
  getMaintainers: () => MaintainerRecipient[] | Promise<MaintainerRecipient[]>;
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
  key: string,
): string {
  const fromForm = formValue?.[key];
  if (typeof fromForm === "string") {
    return fromForm.trim();
  }
  const fromAction = actionValue?.[key];
  if (typeof fromAction === "string") {
    return fromAction.trim();
  }
  return "";
}

/**
 * Multi-Maintainer DM approval session controller enforcing:
 * - Strict verified `Maintainer` operator ID validation on every callback
 * - `🟡` anti-rubber-stamp gate lock until EVERY flagged `checker` item is ticked
 * - `🔴` primary rejection + two-step override confirmation with mandatory non-empty override reason
 * - Atomic sibling `Maintainer` DM card lock (`"Handled by <Name>: <Approved|Rejected>"`).
 */
export class ApprovalCardsController {
  private readonly client: FeishuSdkClient;
  private readonly options: ApprovalCardsSessionOptions;
  private readonly nowIso: () => string;

  private readonly dmRecords = new Map<string, DispatchedDmCardRecord>();
  private readonly extraDmRecords = new Map<string, DispatchedDmCardRecord[]>();
  private readonly checkedByMaintainer = new Map<string, Set<string>>();
  private readonly overrideStepByMaintainer = new Set<string>();
  private resolution: GateApprovalResolution | null = null;

  constructor(options: ApprovalCardsSessionOptions) {
    this.client = options.client;
    this.options = options;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());

    if (options.riskTier === "yellow" && (!options.flaggedDecisions || options.flaggedDecisions.length === 0)) {
      throw new Error(
        "Yellow risk-tier approval sessions must provide at least one flaggedDecisions item",
      );
    }
  }

  getResolution(): GateApprovalResolution | null {
    return this.resolution;
  }

  isLocked(): boolean {
    return this.resolution !== null;
  }

  getDispatchedCards(): ReadonlyMap<string, DispatchedDmCardRecord> {
    return this.dmRecords;
  }

  getCheckedDecisions(maintainerId: string): string[] {
    return [...(this.checkedByMaintainer.get(maintainerId.trim()) ?? [])];
  }

  /**
   * Create and send 1 dedicated DM approval card to each Project `Maintainer`.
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
   * Handle an incoming CardKit 2.0 callback (`checker` toggle, `Approve`, `Request Changes`, `Reject`, or `Override`).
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

    const maintainers = await this.options.getMaintainers();
    const matchedMaintainer = maintainers.find((m) => m.openId.trim() === operatorId);
    if (!matchedMaintainer) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only verified Project Maintainers may act on Gate approvals.",
        },
      };
    }

    if (this.resolution) {
      return {
        toast: {
          type: "info",
          content: `Already handled by ${this.resolution.handledByName}: ${this.resolution.decision}.`,
        },
        card: {
          type: "raw",
          data: this.buildCardForMaintainer(operatorId),
        },
      };
    }

    const actionValue = event.action?.value ?? {};
    const formValue = event.action?.form_value;
    const actionKind = typeof actionValue.action === "string" ? actionValue.action : "";
    const maintainerName =
      matchedMaintainer.name.trim() || event.operator?.name?.trim() || operatorId;

    // Sync any boolean checker states included in `form_value`.
    const checkedSet = this.getOrCreateCheckedSet(operatorId);
    if (formValue) {
      const flagged = this.options.flaggedDecisions ?? [];
      for (let idx = 0; idx < flagged.length; idx += 1) {
        const item = flagged[idx]!;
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
      const validDecision = (this.options.flaggedDecisions ?? []).some((d) => d.id === decisionId);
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

      const updatedCard = await this.updateSingleMaintainerCard(operatorId);
      return {
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.APPROVE) {
      if (this.options.riskTier === "red") {
        return {
          toast: {
            type: "error",
            content:
              "Direct approval is disabled for Blocking Issues. Use secondary override confirmation with an explicit reason.",
          },
        };
      }

      if (this.options.riskTier === "yellow") {
        const requiredItems = this.options.flaggedDecisions ?? [];
        const unconfirmed = requiredItems.filter((item) => !checkedSet.has(item.id));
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

      const remark = readStringField(formValue, actionValue, "remark");
      const lockedCard = await this.commitResolution({
        decision: "Approved",
        handledById: operatorId,
        handledByName: maintainerName,
        ...(remark ? { remark } : {}),
        ...(this.options.riskTier === "yellow" ? { checkedDecisionIds: [...checkedSet] } : {}),
        source: "dm_card",
      });

      return {
        toast: {
          type: "success",
          content: `${gateLabel(this.options.gate)} approved.`,
        },
        card: {
          type: "raw",
          data: lockedCard,
        },
      };
    }

    if (
      actionKind === APPROVAL_CARD_ACTIONS.REQUEST_CHANGES ||
      actionKind === APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON
    ) {
      const remark = readStringField(formValue, actionValue, "remark");
      const lockedCard = await this.commitResolution({
        decision: "Rejected",
        handledById: operatorId,
        handledByName: maintainerName,
        ...(remark ? { remark } : {}),
        source: "dm_card",
      });

      return {
        toast: {
          type: "info",
          content: "Change request recorded. Processing inline Cloud Doc comments...",
        },
        card: {
          type: "raw",
          data: lockedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE) {
      if (this.options.riskTier !== "red") {
        return {
          toast: { type: "info", content: "Override applies only to Blocking Issues." },
        };
      }
      this.overrideStepByMaintainer.add(operatorId);
      const updatedCard = await this.updateSingleMaintainerCard(operatorId);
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
      this.overrideStepByMaintainer.delete(operatorId);
      const updatedCard = await this.updateSingleMaintainerCard(operatorId);
      return {
        card: {
          type: "raw",
          data: updatedCard,
        },
      };
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE) {
      if (this.options.riskTier !== "red" || !this.overrideStepByMaintainer.has(operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Secondary override confirmation step is required before overriding.",
          },
        };
      }
      const overrideReason =
        readStringField(formValue, actionValue, "override_reason") ||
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

      const lockedCard = await this.commitResolution({
        decision: "Approved",
        handledById: operatorId,
        handledByName: maintainerName,
        remark: overrideReason,
        isRedOverride: true,
        source: "dm_card",
      });

      return {
        toast: {
          type: "success",
          content: "Blocking issue overridden with recorded rationale.",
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
   * Dispatch or re-send this approval session's DM card to one verified `Maintainer`
   * (for example when triggered from the Project Changes Dashboard Card's `[ Send Approval Card ]`).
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

  private buildCardForMaintainer(maintainerId: string): CardKitV2Card {
    return buildMaintainerApprovalCard({
      approvalSessionId: this.options.approvalSessionId,
      projectId: this.options.projectId,
      taskSlug: this.options.taskSlug,
      gate: this.options.gate,
      revisionRound: this.options.revisionRound,
      riskTier: this.options.riskTier,
      verdictSummary: this.options.verdictSummary,
      reviewDocUrl: this.options.reviewDocUrl,
      l1DecisionHeadlines: this.options.l1DecisionHeadlines,
      flaggedDecisions: this.options.flaggedDecisions,
      blockingFindings: this.options.blockingFindings,
      checkedDecisionIds: this.checkedByMaintainer.get(maintainerId),
      overrideConfirmStep: this.overrideStepByMaintainer.has(maintainerId),
      ...(this.resolution ? { resolution: this.resolution } : {}),
    });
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
      record.sequence += 1;
      const res = await this.client.cardkit.v1.card.update({
        path: { card_id: record.cardId },
        data: {
          card: {
            type: "card_json",
            data: JSON.stringify(card),
          },
          sequence: record.sequence,
          uuid: `appr_${record.cardId}_${record.sequence}`,
        },
      });
      if (res.code !== undefined && res.code !== 0) {
        throw new Error(
          `Failed to update Maintainer DM card "${record.cardId}": ${res.msg ?? String(res.code)}`,
        );
      }
    }
    return card;
  }

  private async commitResolution(params: {
    decision: "Approved" | "Rejected";
    handledById: string;
    handledByName: string;
    remark?: string;
    checkedDecisionIds?: string[];
    isRedOverride?: boolean;
    source: "dm_card";
  }): Promise<CardKitV2Card> {
    this.resolution = {
      gate: this.options.gate,
      projectId: this.options.projectId,
      taskSlug: this.options.taskSlug,
      revisionRound: this.options.revisionRound,
      decision: params.decision,
      handledById: params.handledById,
      handledByName: params.handledByName,
      ...(params.remark ? { remark: params.remark } : {}),
      ...(params.checkedDecisionIds ? { checkedDecisionIds: params.checkedDecisionIds } : {}),
      ...(params.isRedOverride ? { isRedOverride: true } : {}),
      source: params.source,
      resolvedAt: this.nowIso(),
    };

    // Update ALL sibling Maintainer DM cards in-place immediately to `"Handled by <Name>: <Approved|Rejected>"`.
    let actingCard: CardKitV2Card | undefined;
    for (const maintainerId of this.dmRecords.keys()) {
      const updated = await this.updateSingleMaintainerCard(maintainerId);
      if (maintainerId === params.handledById) {
        actingCard = updated;
      }
    }

    if (this.options.onGateResolved) {
      await this.options.onGateResolved(this.resolution);
    }

    return actingCard ?? this.buildCardForMaintainer(params.handledById);
  }
}

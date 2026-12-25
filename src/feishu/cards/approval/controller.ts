import type { ApprovalPhase, ReviewSubmission } from "../../docs/review-schema.js";
import { isAuthorizedCallbackMember } from "../../rbac.js";
import type {
  CardKitV2Card,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  GateKind,
  RiskTier,
} from "../../types.js";
import { createAndReplyCard, createAndSendCard } from "../card-transport.js";
import { updateCardKitWithSequenceRetry } from "../schema-guard.js";
import {
  APPROVAL_CARD_ACTIONS,
  buildMaintainerApprovalCard,
  deriveRiskTier,
  normalizeZoomLevel,
  phaseDisplayTitle,
  resolvePhaseAndGate,
  resolveYellowCheckerItems,
  type ApprovalCardZoomLevel,
  type ApprovalVerifiedWakeEvent,
  type FlaggedDecisionItem,
  type GateApprovalResolution,
} from "./view.js";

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
   * Optional fallback verifier authorizing project group members (`Maintainer` or `Member`)
   * when `isAuthorizedApprover` is unset, rejecting non-group outsiders.
   */
  isAuthorizedReviewer?: (openId: string) => boolean | Promise<boolean>;
  /**
   * Optional verifier authorizing project group members (`Maintainer` or `Member`)
   * to click 1-click `[ Approve ]` and confirm 2-step `red` overrides while
   * rejecting non-group outsiders.
   */
  isAuthorizedApprover?: (openId: string) => boolean | Promise<boolean>;
  /**
   * Optional callback reporting whether the workflow thread is currently busy so
   * `[ Approve ]` / `[ Confirm Approve ]` returns a queued toast immediately without
   * interrupting the active streaming card.
   */
  isThreadBusy?: () => boolean;
  /** Structured wake callback invoked when an authorized member clicks `[ Approve ]` / `[ Confirm Approve ]`. */
  onApproved?: (event: ApprovalVerifiedWakeEvent) => void | Promise<void>;
  /** Legacy resolution callback retained for backwards compatibility with existing callers. */
  onGateResolved?: (resolution: GateApprovalResolution) => void | Promise<void>;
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
 * (plus backwards-compatible legacy DM fan-out support).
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

  public hydrateThreadCard(
    record: DispatchedThreadCardRecord,
    checkedDecisionIds?: Iterable<string>,
  ): void {
    this.threadCardRecord = { ...record };
    if (checkedDecisionIds) {
      for (const decisionId of checkedDecisionIds) {
        this.threadCheckedSet.add(decisionId);
      }
    }
  }

  getCheckedDecisions(maintainerId?: string): string[] {
    if (this.threadCardRecord || !maintainerId) {
      return [...this.threadCheckedSet];
    }
    return [...(this.checkedByMaintainer.get(maintainerId.trim()) ?? [])];
  }

  /**
   * Post this Approval Card directly inside the active project group Thread (`reply_in_thread: true`).
   */
  async postToThread(replyToMessageId: string): Promise<DispatchedThreadCardRecord> {
    const anchor = replyToMessageId.trim();
    if (!anchor) {
      throw new Error("ApprovalCardsController.postToThread requires a non-empty replyToMessageId");
    }

    const card = this.buildThreadCard();
    const created = await createAndReplyCard({
      client: this.client,
      replyToMessageId: anchor,
      card,
      cardLabel: "in-thread approval card",
    });

    const record: DispatchedThreadCardRecord = {
      cardId: created.cardId,
      ...(created.messageId ? { messageId: created.messageId } : {}),
      replyToMessageId: anchor,
      phase: this.phase,
      revisionRound: this.options.revisionRound,
      sequence: 1,
    };
    this.threadCardRecord = record;
    return record;
  }

  /**
   * Lock an unapproved stale Approval Card in-place as `Superseded by Round <nextRound>`.
   */
  async supersedeApprovalCard(nextRound: number): Promise<CardKitV2Card | null> {
    if (this.isLocked()) {
      return null;
    }
    this.supersededByRound = nextRound;
    return this.pushAllDispatchedCardsInPlace();
  }

  /**
   * Lock a dangling unclicked Approval Card in-place as `Closed`.
   */
  async markSuperseded(reason = "Closed — workflow advanced"): Promise<CardKitV2Card | null> {
    if (this.isLocked()) {
      return null;
    }
    this.closedReason = reason.trim() || "Closed — workflow advanced";
    return this.pushAllDispatchedCardsInPlace();
  }

  /**
   * Legacy helper: Create and send 1 dedicated DM approval card to each Project `Maintainer`.
   */
  async dispatchToMaintainers(): Promise<DispatchedDmCardRecord[]> {
    const maintainers = await this.options.getMaintainers();
    const dispatched: DispatchedDmCardRecord[] = [];

    for (const maintainer of maintainers) {
      const openId = maintainer.openId.trim();
      if (!openId) {
        continue;
      }
      this.checkedByMaintainer.set(openId, new Set<string>());

      const card = this.buildCardForMaintainer(openId);
      const created = await createAndSendCard({
        client: this.client,
        receiveIdType: "open_id",
        receiveId: openId,
        card,
        cardLabel: "Maintainer DM approval card",
      });

      const record: DispatchedDmCardRecord = {
        maintainerId: openId,
        maintainerName: maintainer.name.trim() || openId,
        cardId: created.cardId,
        ...(created.messageId ? { messageId: created.messageId } : {}),
        sequence: 1,
      };
      this.dmRecords.set(openId, record);
      dispatched.push(record);
    }

    return dispatched;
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
    const created = await createAndSendCard({
      client: this.client,
      receiveIdType: "open_id",
      receiveId: cleanId,
      card,
      cardLabel: "Maintainer DM approval card",
    });

    const record: DispatchedDmCardRecord = {
      maintainerId: cleanId,
      maintainerName: maintainer.name?.trim() || cleanId,
      cardId: created.cardId,
      messageId: created.messageId,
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

    if (this.supersededByRound !== undefined) {
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "info",
        content: `Superseded by Round ${this.supersededByRound}. Please use the latest approval card.`,
      });
    }

    if (this.closedReason !== undefined) {
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "info",
        content: this.closedReason,
      });
    }

    if (this.resolution) {
      const lockedMessage =
        this.resolution.source === "thread_card"
          ? this.resolution.decision === "Approved"
            ? `Already approved by ${this.resolution.handledByName}.`
            : `Changes already requested by ${this.resolution.handledByName}.`
          : `Already handled by ${this.resolution.handledByName}: ${this.resolution.decision}.`;
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "info",
        content: lockedMessage,
      });
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.SET_ZOOM) {
      this.zoomLevel = normalizeZoomLevel(actionValue.zoomLevel);
      return this.respondWithCurrentCard(isThreadMode, operatorId);
    }

    const maintainers = await this.options.getMaintainers();
    const matchedMaintainer = maintainers.find((m) => m.openId.trim() === operatorId);
    const operatorDisplayName =
      matchedMaintainer?.name.trim() || event.operator?.name?.trim() || operatorId;

    const isAuthorizedApprover = await isAuthorizedCallbackMember(operatorId, {
      checkMaintainersFirst: true,
      preloadedMaintainers: maintainers,
      isAuthorizedMember:
        this.options.isAuthorizedApprover ?? this.options.isAuthorizedReviewer,
    });
    if (!isAuthorizedApprover) {
      return {
        toast: {
          type: "error",
          content:
            "Permission denied: Only project group members may approve or act on this card.",
        },
      };
    }

    if (
      actionKind === APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER ||
      actionKind === APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES ||
      actionKind === APPROVAL_CARD_ACTIONS.REQUEST_CHANGES ||
      actionKind === APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON
    ) {
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "info",
        content:
          "Approval card updated — tap Approve directly or send a message in the thread to request changes.",
      });
    }

    const yellowDecisionIds = resolveYellowCheckerItems(this.options).map((item) => item.id);

    if (actionKind === APPROVAL_CARD_ACTIONS.APPROVE) {
      if (this.riskTier === "red") {
        return {
          toast: {
            type: "error",
            content:
              "Direct approval is disabled for Blocking Findings. Use the 2-step override confirmation on the card.",
          },
        };
      }

      const remark = readStringField(formValue, actionValue, ["remark", "feedback"]);
      const queuedBehindBusyThread = Boolean(this.options.isThreadBusy?.());
      const lockedCard = await this.commitApprovalResolution({
        handledById: operatorId,
        handledByName: operatorDisplayName,
        ...(remark ? { remark } : {}),
        ...(yellowDecisionIds.length > 0 ? { checkedDecisionIds: yellowDecisionIds } : {}),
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
          toast: { type: "info", content: "Override applies only to Blocking Findings." },
        };
      }
      if (isThreadMode) {
        this.threadOverrideStep = true;
      } else {
        this.overrideStepByMaintainer.add(operatorId);
      }
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "warning",
        content: "Confirm overriding blocking findings on the card.",
      });
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.CANCEL_OVERRIDE) {
      if (isThreadMode) {
        this.threadOverrideStep = false;
      } else {
        this.overrideStepByMaintainer.delete(operatorId);
      }
      return this.respondWithCurrentCard(isThreadMode, operatorId, {
        type: "info",
        content: "Override cancelled.",
      });
    }

    if (actionKind === APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE) {
      const inOverrideStep = isThreadMode
        ? this.threadOverrideStep
        : this.overrideStepByMaintainer.has(operatorId);
      if (this.riskTier !== "red" || !inOverrideStep) {
        return this.respondWithCurrentCard(isThreadMode, operatorId, {
          type: "error",
          content: "Secondary override confirmation step is required before overriding.",
        });
      }
      const optionalReason =
        readStringField(formValue, actionValue, ["override_reason", "remark"]) ||
        (typeof event.action?.input_value === "string" ? event.action.input_value.trim() : "");

      const queuedBehindBusyThread = Boolean(this.options.isThreadBusy?.());
      const lockedCard = await this.commitApprovalResolution({
        handledById: operatorId,
        handledByName: operatorDisplayName,
        ...(optionalReason ? { remark: optionalReason } : {}),
        ...(yellowDecisionIds.length > 0 ? { checkedDecisionIds: yellowDecisionIds } : {}),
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
            : `${phaseDisplayTitle(this.phase)} approved (blocking findings overridden).`,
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

  private respondWithCurrentCard(
    isThreadMode: boolean,
    operatorId: string,
    toast?: NonNullable<FeishuCardActionResponse["toast"]>,
  ): FeishuCardActionResponse {
    const data = isThreadMode
      ? this.buildThreadCard()
      : this.buildCardForMaintainer(operatorId);
    this.accountForCallbackCardReturn(isThreadMode, operatorId);
    return {
      ...(toast ? { toast } : {}),
      card: { type: "raw", data },
    };
  }

  private async pushAllDispatchedCardsInPlace(): Promise<CardKitV2Card> {
    if (this.threadCardRecord) {
      return this.updateThreadCardInPlace();
    }
    let lastCard: CardKitV2Card | null = null;
    for (const maintainerId of this.dmRecords.keys()) {
      lastCard = await this.updateSingleMaintainerCard(maintainerId);
    }
    return lastCard ?? this.buildThreadCard();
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

  private async commitApprovalResolution(params: {
    handledById: string;
    handledByName: string;
    remark?: string;
    checkedDecisionIds?: string[];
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
      decision: "Approved",
      handledById: params.handledById,
      handledByName: params.handledByName,
      ...(params.remark ? { remark: params.remark } : {}),
      ...(params.checkedDecisionIds ? { checkedDecisionIds: params.checkedDecisionIds } : {}),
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

    if (this.options.onApproved) {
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

import { isAuthorizedCallbackMember } from "../../rbac.js";
import { sanitizeFeishuErrorMessage } from "../../safe-error.js";
import type {
  CardKitV2Card,
  ChangeLifecycleStage,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../../types.js";
import {
  computeRehydratedCardSequence,
  createAndReplyCard,
  tryPinMessage,
  tryUnpinMessage,
} from "../card-transport.js";
import { updateCardKitWithSequenceRetry } from "../schema-guard.js";
import {
  isApprovalWorkflowStage,
  isTerminalWorkflowStage,
} from "../workflow-presentation.js";
import {
  buildThreadProgressCard,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_REMIND_COOLDOWN_MS,
  PROGRESS_CARD_ACTIONS,
  type ThreadProgressCardState,
} from "./view.js";

export interface ProgressCardControllerOptions {
  client: FeishuSdkClient;
  initialState: ThreadProgressCardState;
  replyToMessageId: string;
  initialCardId?: string;
  initialMessageId?: string;
  getMaintainers: () => string[] | Promise<string[]>;
  /** Optional list of all project group members (`maintainers` + `members`). */
  getProjectMembers?: () => string[] | Promise<string[]>;
  /** Optional predicate authorizing any bound-group member (`Maintainer` or `Member`). */
  isAuthorizedMember?: (openId: string) => boolean | Promise<boolean>;
  onAbandonAndClose?: (params: { operatorId: string; taskSlug: string }) => void | Promise<void>;
  onRetry?: (params: {
    operatorId: string;
    taskSlug: string;
    guidanceText?: string;
  }) => void | Promise<void>;
  heartbeatIntervalMs?: number;
  remindCooldownMs?: number;
  now?: () => number;
}

/**
 * Stateful lifecycle controller for a task thread's single in-place **Workflow Card**.
 */
export class ThreadProgressCardController {
  private readonly client: FeishuSdkClient;
  private state: ThreadProgressCardState;
  private readonly replyToMessageId: string;
  private readonly getMaintainers: () => string[] | Promise<string[]>;
  private readonly getProjectMembers?: () => string[] | Promise<string[]>;
  private readonly isAuthorizedMember?: (openId: string) => boolean | Promise<boolean>;
  private readonly onAbandonAndClose?: ProgressCardControllerOptions["onAbandonAndClose"];
  private readonly onRetry?: ProgressCardControllerOptions["onRetry"];
  private readonly heartbeatIntervalMs: number;
  private readonly remindCooldownMs: number;
  private readonly now: () => number;

  private cardId: string | null = null;
  private messageId: string | null = null;
  private sequence = 1;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private activeRunStartedAtMs: number | null = null;
  private lastRemindedAtMs: number | null = null;
  private pinnedMessageId: string | null = null;
  private unpinnedMessageId: string | null = null;

  constructor(options: ProgressCardControllerOptions) {
    this.client = options.client;
    this.state = {
      ...options.initialState,
      ...(options.initialState.errorSummary?.trim()
        ? { errorSummary: sanitizeFeishuErrorMessage(options.initialState.errorSummary.trim()) }
        : {}),
    };
    this.replyToMessageId = options.replyToMessageId;
    this.getMaintainers = options.getMaintainers;
    this.getProjectMembers = options.getProjectMembers;
    this.isAuthorizedMember = options.isAuthorizedMember;
    this.onAbandonAndClose = options.onAbandonAndClose;
    this.onRetry = options.onRetry;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.remindCooldownMs = options.remindCooldownMs ?? DEFAULT_REMIND_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());

    if (options.initialCardId?.trim()) {
      this.cardId = options.initialCardId.trim();
      this.sequence = computeRehydratedCardSequence(this.now());
    }
    if (options.initialMessageId?.trim()) {
      this.messageId = options.initialMessageId.trim();
      this.pinnedMessageId = this.messageId;
    }
  }

  getState(): Readonly<ThreadProgressCardState> {
    return this.state;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getMessageId(): string | null {
    return this.messageId;
  }

  isHeartbeatRunning(): boolean {
    return this.heartbeatTimer !== null;
  }

  /**
   * Create, post, and best-effort `Pin` the single in-place Workflow Card into the sub-thread once.
   */
  async ensureStarted(): Promise<{ cardId: string; messageId?: string }> {
    if (this.cardId) {
      return {
        cardId: this.cardId,
        ...(this.messageId ? { messageId: this.messageId } : {}),
      };
    }

    const card = buildThreadProgressCard(this.state);
    const created = await createAndReplyCard({
      client: this.client,
      replyToMessageId: this.replyToMessageId,
      card,
      cardLabel: "progress card",
    });
    this.cardId = created.cardId;
    this.messageId = created.messageId || null;

    if (this.messageId && !isTerminalWorkflowStage(this.state.stage)) {
      await this.tryPinCurrentMessage(this.messageId);
    }

    this.syncHeartbeatForStage(this.state.stage);
    return {
      cardId: created.cardId,
      ...(this.messageId ? { messageId: this.messageId } : {}),
    };
  }

  /**
   * Update Workflow Card state in-place.
   * Automatically best-effort `Unpin`s on terminal stages (`merged`, `abandoned`, `reverted`).
   */
  async updateProgress(
    patch: Partial<Omit<ThreadProgressCardState, "projectId" | "taskSlug" | "requesterId">>,
  ): Promise<CardKitV2Card> {
    const previousStage = this.state.stage;
    const nextStage = patch.stage ?? previousStage;
    const normalizedPatch =
      patch.errorSummary !== undefined
        ? {
            ...patch,
            errorSummary: patch.errorSummary.trim()
              ? sanitizeFeishuErrorMessage(patch.errorSummary.trim())
              : undefined,
          }
        : patch;
    this.state = {
      ...this.state,
      ...normalizedPatch,
      ...(isTerminalWorkflowStage(nextStage)
        ? { pendingAbandonConfirm: false }
        : {}),
    };

    this.syncHeartbeatForStage(this.state.stage);
    let card: CardKitV2Card;
    try {
      card = await this.pushCardInPlace();
    } finally {
      if (isTerminalWorkflowStage(this.state.stage)) {
        await this.tryUnpinMessage();
      }
    }

    return card;
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) {
      return;
    }
    this.activeRunStartedAtMs =
      this.now() - (this.state.elapsedSeconds ?? 0) * 1000;

    this.heartbeatTimer = setInterval(() => {
      if (this.activeRunStartedAtMs === null) {
        return;
      }
      const elapsedSeconds = Math.max(
        0,
        Math.floor((this.now() - this.activeRunStartedAtMs) / 1000),
      );
      this.state = {
        ...this.state,
        elapsedSeconds,
      };
      void this.pushCardInPlace().catch(() => {
        // Silent heartbeat failures do not crash the active run.
      });
    }, this.heartbeatIntervalMs);

    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.activeRunStartedAtMs = null;
  }

  dispose(): void {
    this.stopHeartbeat();
  }

  async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const operatorId = event.operator?.open_id?.trim() ?? "";
    if (!operatorId) {
      return {
        toast: {
          type: "error",
          content: "Cannot verify operator identity.",
        },
      };
    }

    const actionValue = event.action?.value ?? {};
    const actionKind = typeof actionValue.action === "string" ? actionValue.action : "";
    const maintainers = await this.getMaintainers();
    const isAuthorized = await isAuthorizedCallbackMember(operatorId, {
      isAuthorizedMember: this.isAuthorizedMember,
      getProjectMembers: this.getProjectMembers,
      preloadedMaintainers: maintainers,
      requesterId: this.state.requesterId,
    });

    if (actionKind === PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER) {
      return this.handleLegacyRemindMaintainer(maintainers);
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE) {
      return this.handleBeginAbandon(isAuthorized);
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.CANCEL_ABANDON) {
      return this.handleCancelAbandon(isAuthorized);
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON) {
      return this.handleConfirmAbandon(operatorId, isAuthorized);
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.RETRY) {
      return this.handleRetry(operatorId, isAuthorized);
    }

    return {
      toast: {
        type: "warning",
        content: "Unrecognized progress card action.",
      },
    };
  }

  private async handleLegacyRemindMaintainer(
    maintainers: readonly string[],
  ): Promise<FeishuCardActionResponse> {
    if (!isApprovalWorkflowStage(this.state.stage)) {
      return {
        toast: {
          type: "info",
          content: "This workflow is not currently waiting for Maintainer approval.",
        },
      };
    }
    const currentMs = this.now();
    if (
      this.lastRemindedAtMs !== null &&
      currentMs - this.lastRemindedAtMs < this.remindCooldownMs
    ) {
      const remainingMin = Math.max(
        1,
        Math.ceil((this.remindCooldownMs - (currentMs - this.lastRemindedAtMs)) / 60_000),
      );
      return {
        toast: {
          type: "warning",
          content: `A reminder was sent recently. Please wait ${remainingMin}m before nudging again.`,
        },
      };
    }

    this.lastRemindedAtMs = currentMs;
    const gateName = this.state.stage === "plan_review" ? "Plan Review" : "Outcome Acceptance";
    for (const maintainerId of maintainers) {
      await this.client.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: maintainerId,
          msg_type: "text",
          content: JSON.stringify({
            text: `Reminder: Workflow "${this.state.taskSlug}" in project "${this.state.projectId}" is awaiting ${gateName} in-thread.`,
          }),
        },
      });
    }

    return {
      toast: {
        type: "success",
        content: "Sent a polite review reminder to Project Maintainers.",
      },
    };
  }

  private async handleBeginAbandon(isAuthorized: boolean): Promise<FeishuCardActionResponse> {
    if (!isAuthorized) {
      return {
        toast: {
          type: "error",
          content:
            "Permission denied: Only project group members may abandon and close this task.",
        },
      };
    }
    if (isTerminalWorkflowStage(this.state.stage)) {
      return this.respondAlreadyTerminal();
    }

    this.state = {
      ...this.state,
      pendingAbandonConfirm: true,
    };
    return this.respondWithRawCard({
      type: "warning",
      content: "Confirm abandoning this workflow on the card.",
    });
  }

  private handleCancelAbandon(isAuthorized: boolean): FeishuCardActionResponse {
    if (!isAuthorized) {
      return {
        toast: {
          type: "error",
          content:
            "Permission denied: Only project group members may modify this workflow.",
        },
      };
    }
    this.state = {
      ...this.state,
      pendingAbandonConfirm: false,
    };
    return this.respondWithRawCard({
      type: "info",
      content: "Abandon cancelled.",
    });
  }

  private async handleConfirmAbandon(
    operatorId: string,
    isAuthorized: boolean,
  ): Promise<FeishuCardActionResponse> {
    if (!isAuthorized) {
      return {
        toast: {
          type: "error",
          content:
            "Permission denied: Only project group members may abandon and close this task.",
        },
      };
    }
    if (isTerminalWorkflowStage(this.state.stage)) {
      return this.respondAlreadyTerminal();
    }

    this.stopHeartbeat();

    this.state = {
      ...this.state,
      stage: "abandoned",
      pendingAbandonConfirm: false,
      currentAction: "Worktree deleted",
    };
    const response = this.respondWithRawCard({
      type: "info",
      content: "Workflow abandoned and closed.",
    });

    const abandonWork = (async (): Promise<void> => {
      if (this.onAbandonAndClose) {
        await this.onAbandonAndClose({
          operatorId,
          taskSlug: this.state.taskSlug,
        });
      }
      await this.tryUnpinMessage();
    })();

    await Promise.race([
      abandonWork,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_800);
        timer.unref?.();
      }),
    ]);

    return response;
  }

  private async handleRetry(
    operatorId: string,
    isAuthorized: boolean,
  ): Promise<FeishuCardActionResponse> {
    if (isTerminalWorkflowStage(this.state.stage)) {
      return this.respondAlreadyTerminal();
    }
    if (this.state.stage !== "blocked") {
      return {
        toast: {
          type: "info",
          content: "Workflow is not in a blocked state.",
        },
      };
    }
    if (!isAuthorized) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only project group members can tap Retry.",
        },
      };
    }

    const restoredStage: ChangeLifecycleStage =
      this.state.blockedFromStage &&
      this.state.blockedFromStage !== "blocked" &&
      !isTerminalWorkflowStage(this.state.blockedFromStage)
        ? this.state.blockedFromStage
        : "coding";

    this.state = {
      ...this.state,
      stage: restoredStage,
      blockedFromStage: undefined,
      pendingAbandonConfirm: false,
      errorSummary: undefined,
      currentAction: "Retrying execution...",
    };
    this.syncHeartbeatForStage(restoredStage);
    // Bump `this.sequence += 2` for the raw callback return BEFORE dispatching `onRetry`
    // so any background `card.update` pushed by `onRetry` uses a higher sequence number.
    const response = this.respondWithRawCard({
      type: "success",
      content: "Retry started.",
    });
    if (this.onRetry) {
      await this.onRetry({
        operatorId,
        taskSlug: this.state.taskSlug,
      });
    }
    return response;
  }

  private async respondAlreadyTerminal(): Promise<FeishuCardActionResponse> {
    this.state = { ...this.state, pendingAbandonConfirm: false };
    await this.tryUnpinMessage();
    return this.respondWithRawCard({
      type: "info",
      content: `Workflow "${this.state.taskSlug}" is already ${this.state.stage}.`,
    });
  }

  private respondWithRawCard(
    toast: NonNullable<FeishuCardActionResponse["toast"]>,
  ): FeishuCardActionResponse {
    const updated = buildThreadProgressCard(this.state);
    this.sequence += 2;
    return {
      toast,
      card: { type: "raw", data: updated },
    };
  }

  private syncHeartbeatForStage(stage: ChangeLifecycleStage): void {
    if (stage === "coding" || stage === "verifying") {
      this.startHeartbeat();
    } else {
      this.stopHeartbeat();
    }
  }

  private async tryPinCurrentMessage(messageId: string): Promise<void> {
    const cleanId = messageId.trim();
    if (!cleanId || this.pinnedMessageId === cleanId) {
      return;
    }
    this.pinnedMessageId = cleanId;
    await tryPinMessage(this.client, cleanId);
  }

  public async tryUnpinMessage(): Promise<void> {
    const cleanId = this.messageId?.trim();
    if (!cleanId || this.unpinnedMessageId === cleanId) {
      return;
    }
    this.unpinnedMessageId = cleanId;
    await tryUnpinMessage(this.client, cleanId);
  }

  private async pushCardInPlace(): Promise<CardKitV2Card> {
    const card = buildThreadProgressCard(this.state);
    if (!this.cardId) {
      return card;
    }
    await updateCardKitWithSequenceRetry({
      client: this.client,
      cardId: this.cardId,
      card,
      getSequence: () => this.sequence,
      setSequence: (nextSeq) => {
        this.sequence = nextSeq;
      },
      uuidPrefix: "prog",
      now: this.now,
      errorContext: "Failed to update progress card in-place",
    });
    return card;
  }
}

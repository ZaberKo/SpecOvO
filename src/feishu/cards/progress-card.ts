import type {
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2Column,
  CardKitV2Element,
  CardKitV2NonFormElement,
  CardKitV2TagColor,
  ChangeLifecycleStage,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStandardIcon,
  buildStyledCollapsiblePanel,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
} from "./schema-guard.js";

export const PROGRESS_CARD_ACTIONS = {
  /** @deprecated Retained for legacy card callbacks; Approvals now post directly in-thread. */
  REMIND_MAINTAINER: "progress.remind_maintainer",
  ABANDON_AND_CLOSE: "progress.abandon_and_close",
  RETRY: "progress.retry",
} as const;

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_REMIND_COOLDOWN_MS = 30 * 60_000;

export interface TaskChecklistItem {
  id?: string;
  label: string;
  completed: boolean;
}

export interface ThreadProgressCardState {
  projectId: string;
  taskSlug: string;
  title?: string;
  requesterId: string;
  stage: ChangeLifecycleStage;
  currentAction?: string;
  elapsedSeconds?: number;
  reworkRound?: {
    current: number;
    max?: number;
  };
  reviewDocUrl?: string;
  specDocUrl?: string;
  verificationDocUrl?: string;
  checklist?: TaskChecklistItem[];
  errorSummary?: string;
}

/**
 * Parse `- [x] ...` and `- [ ] ...` checklist items from a canonical `tasks.md` file.
 */
export function parseTasksMarkdownChecklist(tasksMarkdown: string): TaskChecklistItem[] {
  const items: TaskChecklistItem[] = [];
  const lines = tasksMarkdown.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(?:(\d+\.\d+)\s+)?(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const completed = (match[1] ?? "").toLowerCase() === "x";
    const id = match[2]?.trim();
    const label = (match[3] ?? "").trim();
    if (label) {
      items.push({
        ...(id ? { id } : {}),
        label,
        completed,
      });
    }
  }
  return items;
}

export function formatElapsedDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

function stagePresentation(stage: ChangeLifecycleStage): {
  badge: string;
  pillLabel: string;
  pillColor: CardKitV2TagColor;
  defaultStatus: string;
} {
  switch (stage) {
    case "initializing":
      return {
        badge: "Initializing Baseline Spec",
        pillLabel: "Initializing",
        pillColor: "blue",
        defaultStatus: "Preparing project specification workspace",
      };
    case "intake":
      return {
        badge: "Spec Intake & Planning",
        pillLabel: "Spec Intake",
        pillColor: "blue",
        defaultStatus: "Refining requirements inside the workflow worktree",
      };
    case "plan_review":
      return {
        badge: "Plan Review",
        pillLabel: "Plan Review",
        pillColor: "yellow",
        defaultStatus: "Approval Card posted in-thread — awaiting Project Maintainer sign-off",
      };
    case "coding":
      return {
        badge: "Coding in Progress",
        pillLabel: "Coding",
        pillColor: "blue",
        defaultStatus: "Running Coder inside sandboxed workflow worktree",
      };
    case "verifying":
      return {
        badge: "Independent Verification",
        pillLabel: "Verifying",
        pillColor: "indigo",
        defaultStatus: "Running fresh-session Reviewer verification",
      };
    case "outcome_review":
      return {
        badge: "Outcome Acceptance",
        pillLabel: "Acceptance",
        pillColor: "orange",
        defaultStatus: "Acceptance Card posted in-thread — awaiting Project Maintainer sign-off",
      };
    case "merging":
      return {
        badge: "Merging",
        pillLabel: "Merging",
        pillColor: "turquoise",
        defaultStatus: "Merging specification and code changes into target branch",
      };
    case "merged":
      return {
        badge: "Merged",
        pillLabel: "Merged",
        pillColor: "green",
        defaultStatus: "Specification synced and changes merged cleanly into target branch",
      };
    case "abandoned":
      return {
        badge: "Abandoned & Closed",
        pillLabel: "Abandoned",
        pillColor: "neutral",
        defaultStatus: "Workflow closed without modifying target branch",
      };
    case "reverted":
      return {
        badge: "Reverted",
        pillLabel: "Reverted",
        pillColor: "neutral",
        defaultStatus: "Merged commit reverted cleanly via Project Dashboard",
      };
    case "blocked":
      return {
        badge: "Blocked — Action Required",
        pillLabel: "Blocked",
        pillColor: "red",
        defaultStatus: "Execution halted; Maintainer can tap Retry or reply in-thread with guidance",
      };
  }
}

/**
 * Build the headerless pure-white Linear-grade single persistent CardKit JSON 2.0 (`"schema": "2.0"`)
 * progress card:
 * - Omits Feishu's pastel top-level `header` banner completely (`config.summary` carries preview)
 * - Top bar (`column_set`): bold title/slug on the left, right-aligned inline `<text_tag>` stage pill +
 *   `notation` elapsed timer (`1m 24s`)
 * - Clean status line (or red-bordered error container when `blocked`), collapsible `Tasks (done / total)`
 *   panel (`expanded: false`) when `checklist` exists, and compact bordered `tiny` action buttons
 *   (`[ Review Doc ↗ ]`, `[ Retry ]`, `[ Abandon ]`); clean `Merged` archive exposes zero buttons.
 */
export function buildThreadProgressCard(state: ThreadProgressCardState): CardKitV2Card {
  const meta = stagePresentation(state.stage);
  const safeSlug = escapeCardMarkdownText(state.taskSlug);
  const safeTitle =
    state.title?.trim() && state.title.trim() !== state.taskSlug
      ? escapeCardMarkdownText(state.title.trim())
      : "";
  const topBarTitle = safeTitle ? `**${safeTitle}** \`${safeSlug}\`` : `**${safeSlug}**`;

  const statusText =
    state.stage === "blocked" && state.errorSummary?.trim()
      ? escapeCardMarkdownText(state.errorSummary.trim())
      : state.currentAction?.trim()
        ? escapeCardMarkdownText(state.currentAction.trim())
        : meta.defaultStatus;

  const showElapsed =
    state.elapsedSeconds !== undefined &&
    (state.stage === "coding" || state.stage === "verifying" || state.stage === "merging");

  const topBarColumns: CardKitV2Column[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [
        {
          tag: "markdown",
          element_id: "prog_title",
          content: topBarTitle,
        },
      ],
    },
    ...(showElapsed && state.elapsedSeconds !== undefined
      ? [
          {
            tag: "column" as const,
            width: "auto" as const,
            vertical_align: "center" as const,
            horizontal_align: "right" as const,
            elements: [
              {
                tag: "markdown" as const,
                element_id: "prog_elapsed",
                text_size: "notation" as const,
                text_align: "right" as const,
                content: formatElapsedDuration(state.elapsedSeconds),
              },
            ],
          },
        ]
      : []),
    {
      tag: "column",
      width: "auto",
      vertical_align: "center",
      horizontal_align: "right",
      elements: [
        {
          tag: "markdown",
          element_id: "prog_stage_tag",
          text_align: "right",
          content: formatMarkdownTextTag(meta.pillLabel, meta.pillColor),
        },
      ],
    },
  ];

  const metaParts: string[] = [];
  if (state.reworkRound && state.reworkRound.current > 0) {
    metaParts.push(
      state.reworkRound.max !== undefined
        ? `Reviewer auto-rework ${state.reworkRound.current}/${state.reworkRound.max}`
        : `Round ${state.reworkRound.current}`,
    );
  }

  const docLinks: string[] = [];
  const reviewUrl = sanitizeCardUrl(state.reviewDocUrl);
  const specUrl = sanitizeCardUrl(state.specDocUrl);
  const verifyUrl = sanitizeCardUrl(state.verificationDocUrl);

  if (state.stage === "merged") {
    if (specUrl) {
      docLinks.push(`[Synced Spec](${specUrl})`);
    }
    if (verifyUrl) {
      docLinks.push(`[Verification Report](${verifyUrl})`);
    } else if (reviewUrl) {
      docLinks.push(`[Final Review Doc](${reviewUrl})`);
    }
  } else {
    if (specUrl && specUrl !== reviewUrl) {
      docLinks.push(`[Spec Folder](${specUrl})`);
    }
  }

  if (docLinks.length > 0) {
    metaParts.push(docLinks.join(" · "));
  } else if (state.stage === "blocked") {
    metaParts.push("Tap **Retry** (Maintainer) or reply in-thread with guidance");
  }

  const elements: CardKitV2Element[] = [
    {
      tag: "column_set",
      element_id: "prog_topbar",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: topBarColumns,
    },
    {
      tag: "hr",
      element_id: "prog_hr",
    },
  ];

  if (state.stage === "blocked") {
    const errorElements: CardKitV2NonFormElement[] = [
      {
        tag: "markdown",
        element_id: "progress_summary",
        content: statusText,
      },
    ];
    if (metaParts.length > 0) {
      errorElements.push({
        tag: "markdown",
        element_id: "progress_meta",
        text_size: "notation",
        content: metaParts.join(" · "),
      });
    }
    elements.push(
      buildLinearContainer({
        elementId: "prog_error_box",
        borderColor: "red",
        padding: "8px 12px 8px 12px",
        elements: errorElements,
      }),
    );
  } else {
    elements.push({
      tag: "markdown",
      element_id: "progress_summary",
      content: statusText,
    });
    if (metaParts.length > 0) {
      elements.push({
        tag: "markdown",
        element_id: "progress_meta",
        text_size: "notation",
        content: metaParts.join(" · "),
      });
    }
  }

  // Collapsed `tasks.md` checklist in `collapsible_panel` (NEVER containing a `form`).
  const checklist = state.checklist ?? [];
  if (checklist.length > 0) {
    const doneCount = checklist.filter((item) => item.completed).length;
    const panelTitle = `Tasks (${doneCount} / ${checklist.length})`;
    const checklistLines = checklist
      .map((item) => {
        const mark = item.completed ? "[x]" : "[ ]";
        const prefix = item.id ? `${escapeCardMarkdownText(item.id)} ` : "";
        return `- ${mark} ${prefix}${escapeCardMarkdownText(item.label)}`;
      })
      .join("\n");

    elements.push(
      buildStyledCollapsiblePanel({
        elementId: "tasks_check_panel",
        title: panelTitle,
        expanded: false,
        elements: [
          {
            tag: "markdown",
            element_id: "tasks_checklist_md",
            text_size: "notation",
            content: checklistLines,
          },
        ],
      }),
    );
  }

  // Stage-specific bordered `tiny` action buttons (clean `Merged` archive exposes ZERO buttons and ZERO Revert button).
  const buttons = buildStageButtons(state, reviewUrl);
  if (buttons.length > 0) {
    elements.push({
      tag: "column_set",
      element_id: "progress_actions",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: buttons.map((btn) => ({
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [btn],
      })),
    });
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `${meta.badge}: ${state.taskSlug}`,
      },
    },
    body: {
      vertical_spacing: "small",
      elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

function buildStageButtons(
  state: ThreadProgressCardState,
  reviewUrl?: string,
): CardKitV2Button[] {
  // Terminal / archived states expose ZERO chat action buttons (and strictly NO `[ Revert ]` button).
  if (
    state.stage === "merged" ||
    state.stage === "abandoned" ||
    state.stage === "reverted" ||
    state.stage === "merging"
  ) {
    return [];
  }

  const basePayload = {
    projectId: state.projectId,
    taskSlug: state.taskSlug,
  };

  const buttons: CardKitV2Button[] = [];

  if (reviewUrl) {
    buttons.push({
      tag: "button",
      element_id: "btn_prog_doc",
      type: "default",
      size: "tiny",
      icon: buildStandardIcon("share_outlined"),
      text: { tag: "plain_text", content: "Review Doc" },
      behaviors: [{ type: "open_url", default_url: reviewUrl }],
    });
  }

  if (state.stage === "blocked") {
    buttons.push({
      tag: "button",
      element_id: "btn_retry",
      type: "primary",
      size: "tiny",
      text: { tag: "plain_text", content: "Retry" },
      value: {
        ...basePayload,
        action: PROGRESS_CARD_ACTIONS.RETRY,
      },
    });
  }

  buttons.push({
    tag: "button",
    element_id: "btn_abandon_close",
    type: "default",
    size: "tiny",
    text: { tag: "plain_text", content: "Abandon" },
    confirm: {
      title: { tag: "plain_text", content: "Abandon Workflow?" },
      text: {
        tag: "plain_text",
        content:
          "This permanently closes the current workflow and cleans up its worktree without merging.",
      },
    },
    value: {
      ...basePayload,
      action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
    },
  });

  return buttons;
}

export interface ProgressCardControllerOptions {
  client: FeishuSdkClient;
  initialState: ThreadProgressCardState;
  replyToMessageId: string;
  getMaintainers: () => string[] | Promise<string[]>;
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
 * Stateful lifecycle controller for a task thread's single in-place progress card.
 * - Maintains 1 CardKit 2.0 entity updated in-place (zero chat message spam during ~30s heartbeats).
 * - Sends new thread alert messages ONLY on completion (`merged`) or blocking error (`blocked`).
 * - Enforces requester/`Maintainer` permissions on `[ Abandon & Close ]` and `Maintainer`-only `[ Retry ]`.
 */
export class ThreadProgressCardController {
  private readonly client: FeishuSdkClient;
  private state: ThreadProgressCardState;
  private readonly replyToMessageId: string;
  private readonly getMaintainers: () => string[] | Promise<string[]>;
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

  constructor(options: ProgressCardControllerOptions) {
    this.client = options.client;
    this.state = { ...options.initialState };
    this.replyToMessageId = options.replyToMessageId;
    this.getMaintainers = options.getMaintainers;
    this.onAbandonAndClose = options.onAbandonAndClose;
    this.onRetry = options.onRetry;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.remindCooldownMs = options.remindCooldownMs ?? DEFAULT_REMIND_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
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
   * Create and post the single in-place progress card into the sub-thread once.
   */
  async ensureStarted(): Promise<{ cardId: string; messageId?: string }> {
    if (this.cardId) {
      return {
        cardId: this.cardId,
        ...(this.messageId ? { messageId: this.messageId } : {}),
      };
    }

    const card = buildThreadProgressCard(this.state);
    const createRes = await this.client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(`Failed to create progress card: ${createRes.msg ?? String(createRes.code)}`);
    }
    const cardId = createRes.data?.card_id;
    if (!cardId) {
      throw new Error("CardKit did not return card_id for progress card");
    }
    this.cardId = cardId;

    const replyRes = (await this.client.im.message.reply({
      path: { message_id: this.replyToMessageId },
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
      throw new Error(`Failed to send progress card: ${replyRes.msg ?? String(replyRes.code)}`);
    }
    this.messageId = replyRes.data?.message_id ?? null;

    this.syncHeartbeatForStage(this.state.stage);
    return {
      cardId,
      ...(this.messageId ? { messageId: this.messageId } : {}),
    };
  }

  /**
   * Update progress card state in-place.
   * Sends a separate thread alert ONLY when entering `blocked` or `merged` (never on routine updates).
   */
  async updateProgress(
    patch: Partial<Omit<ThreadProgressCardState, "projectId" | "taskSlug" | "requesterId">>,
  ): Promise<CardKitV2Card> {
    const previousStage = this.state.stage;
    this.state = {
      ...this.state,
      ...patch,
    };

    this.syncHeartbeatForStage(this.state.stage);
    const card = await this.pushCardInPlace();

    if (this.state.stage !== previousStage) {
      if (this.state.stage === "blocked") {
        const errDetail =
          this.state.errorSummary?.trim() || "Execution halted with a blocking error.";
        await this.sendSingleThreadAlert(
          `Blocked on \`${this.state.taskSlug}\`: ${errDetail} A Project Maintainer can tap Retry on the progress card or reply in-thread with supplemental guidance.`,
        );
      } else if (this.state.stage === "merged") {
        await this.sendSingleThreadAlert(
          `Completed: \`${this.state.taskSlug}\` has been synced and merged cleanly into the target branch.`,
        );
      }
    }

    return card;
  }

  /**
   * Start silent ~30s in-place elapsed-time heartbeats during long runs (zero chat message spam).
   */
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

  /**
   * Handle CardKit 2.0 button callbacks on this progress card.
   */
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
    const isMaintainer = maintainers.includes(operatorId);
    const isRequester = operatorId === this.state.requesterId;

    // Legacy callback support for any pre-upgrade card still carrying Remind Maintainer
    if (actionKind === PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER) {
      if (this.state.stage !== "plan_review" && this.state.stage !== "outcome_review") {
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
      const docHint = this.state.reviewDocUrl ? `\nReview Doc: ${this.state.reviewDocUrl}` : "";
      for (const maintainerId of maintainers) {
        await this.client.im.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: maintainerId,
            msg_type: "text",
            content: JSON.stringify({
              text: `Reminder: Workflow "${this.state.taskSlug}" in project "${this.state.projectId}" is awaiting ${gateName} in-thread.${docHint}`,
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

    if (actionKind === PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE) {
      if (!isRequester && !isMaintainer) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only the task requester or a Project Maintainer may abandon and close this task.",
          },
        };
      }

      this.stopHeartbeat();

      if (this.onAbandonAndClose) {
        await this.onAbandonAndClose({
          operatorId,
          taskSlug: this.state.taskSlug,
        });
      }
      this.state = {
        ...this.state,
        stage: "abandoned",
        currentAction: "Workflow abandoned and closed",
      };
      const updated = await this.pushCardInPlace();
      return {
        toast: {
          type: "info",
          content: "Workflow abandoned and closed.",
        },
        card: { type: "raw", data: updated },
      };
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.RETRY) {
      if (this.state.stage !== "blocked") {
        return {
          toast: {
            type: "info",
            content: "Workflow is not in a blocked state.",
          },
        };
      }
      if (!isMaintainer) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only a Project Maintainer can tap Retry.",
          },
        };
      }

      this.state = {
        ...this.state,
        stage: "coding",
        errorSummary: undefined,
        currentAction: "Retrying execution...",
      };
      this.syncHeartbeatForStage("coding");
      if (this.onRetry) {
        await this.onRetry({
          operatorId,
          taskSlug: this.state.taskSlug,
        });
      }
      const updated = await this.pushCardInPlace();
      return {
        toast: {
          type: "success",
          content: "Retry started.",
        },
        card: { type: "raw", data: updated },
      };
    }

    return {
      toast: {
        type: "warning",
        content: "Unrecognized progress card action.",
      },
    };
  }

  /**
   * Contextual recovery when a user replies in-thread with supplemental guidance text while `blocked`.
   */
  async handleThreadGuidanceReply(
    senderId: string,
    guidanceText: string,
  ): Promise<boolean> {
    if (this.state.stage !== "blocked") {
      return false;
    }
    const cleanSender = senderId.trim();
    const cleanGuidance = guidanceText.trim();
    if (!cleanSender || !cleanGuidance) {
      return false;
    }
    const maintainers = await this.getMaintainers();
    if (cleanSender !== this.state.requesterId && !maintainers.includes(cleanSender)) {
      return false;
    }

    this.state = {
      ...this.state,
      stage: "coding",
      errorSummary: undefined,
      currentAction: "Retrying with supplemental thread guidance...",
    };
    this.syncHeartbeatForStage("coding");
    await this.pushCardInPlace();
    if (this.onRetry) {
      await this.onRetry({
        operatorId: cleanSender,
        taskSlug: this.state.taskSlug,
        guidanceText: cleanGuidance,
      });
    }
    return true;
  }

  private syncHeartbeatForStage(stage: ChangeLifecycleStage): void {
    if (stage === "coding" || stage === "verifying" || stage === "merging") {
      this.startHeartbeat();
    } else {
      this.stopHeartbeat();
    }
  }

  private async pushCardInPlace(): Promise<CardKitV2Card> {
    const card = buildThreadProgressCard(this.state);
    if (!this.cardId) {
      return card;
    }
    this.sequence += 1;
    const res = await this.client.cardkit.v1.card.update({
      path: { card_id: this.cardId },
      data: {
        card: {
          type: "card_json",
          data: JSON.stringify(card),
        },
        sequence: this.sequence,
        uuid: `prog_${this.cardId}_${this.sequence}`,
      },
    });
    if (res.code !== undefined && res.code !== 0) {
      throw new Error(`Failed to update progress card in-place: ${res.msg ?? String(res.code)}`);
    }
    return card;
  }

  private async sendSingleThreadAlert(text: string): Promise<void> {
    await this.client.im.message.reply({
      path: { message_id: this.replyToMessageId },
      data: {
        msg_type: "text",
        reply_in_thread: true,
        content: JSON.stringify({ text }),
      },
    });
  }
}

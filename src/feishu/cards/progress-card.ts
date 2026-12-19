import type {
  CardHeaderTemplate,
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2Element,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  TaskLifecycleStage,
} from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
  sanitizeCardUrl,
} from "./schema-guard.js";

export const PROGRESS_CARD_ACTIONS = {
  REMIND_MAINTAINER: "progress.remind_maintainer",
  PAUSE_AND_REVISE: "progress.pause_and_revise",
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
  stage: TaskLifecycleStage;
  currentAction?: string;
  elapsedSeconds?: number;
  reworkRound?: {
    current: number;
    max: number;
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

function stagePresentation(stage: TaskLifecycleStage): {
  badge: string;
  template: CardHeaderTemplate;
  defaultStatus: string;
} {
  switch (stage) {
    case "initializing":
      return {
        badge: "Initializing Baseline Spec",
        template: "blue",
        defaultStatus: "Preparing project specification workspace",
      };
    case "intake":
      return {
        badge: "Spec Intake & Planning",
        template: "blue",
        defaultStatus: "Refining requirements in Spec worktree",
      };
    case "plan_review":
      return {
        badge: "Awaiting Gate-1 Spec Approval",
        template: "orange",
        defaultStatus: "Waiting for Project Maintainer specification sign-off",
      };
    case "coding":
      return {
        badge: "Coding in Progress",
        template: "blue",
        defaultStatus: "Running Coder CLI in sandboxed Code worktree",
      };
    case "verifying":
      return {
        badge: "Independent Reviewer Verification",
        template: "blue",
        defaultStatus: "Running fresh-session Reviewer verification",
      };
    case "outcome_review":
      return {
        badge: "Awaiting Gate-2 Outcome Acceptance",
        template: "orange",
        defaultStatus: "Waiting for Project Maintainer final acceptance",
      };
    case "merging":
      return {
        badge: "Merging Spec & Code",
        template: "turquoise",
        defaultStatus: "Running serialized Spec-first merge",
      };
    case "merged":
      return {
        badge: "Merged",
        template: "green",
        defaultStatus: "Specification synced and changes merged cleanly into base branches",
      };
    case "paused":
      return {
        badge: "Paused for Requirement Revision",
        template: "grey",
        defaultStatus: "CLI execution halted and Code worktree rolled back; reply here to revise Spec",
      };
    case "abandoned":
      return {
        badge: "Abandoned & Closed",
        template: "grey",
        defaultStatus: "Task closed without modifying base branches",
      };
    case "reverted":
      return {
        badge: "Reverted",
        template: "grey",
        defaultStatus: "Paired Spec and Code commits reverted via Project Control Base",
      };
    case "blocked":
      return {
        badge: "Blocked — Action Required",
        template: "red",
        defaultStatus: "Execution halted; Maintainer can tap Retry or reply in-thread with guidance",
      };
  }
}

/**
 * Build the single persistent CardKit JSON 2.0 (`"schema": "2.0"`) progress card.
 * Keeps the primary body ~3 lines compact so it fits cleanly within half a mobile phone screen.
 */
export function buildThreadProgressCard(state: ThreadProgressCardState): CardKitV2Card {
  const meta = stagePresentation(state.stage);
  const safeSlug = escapeCardMarkdownText(state.taskSlug);
  const safeTitle = state.title ? ` — ${escapeCardMarkdownText(state.title)}` : "";

  // Line 1: Stage badge + task identifier
  const line1 = `**${meta.badge}** · \`${safeSlug}\`${safeTitle}`;

  // Line 2: Compact status / silent heartbeat / rework counter / error summary
  const statusSegments: string[] = [];
  if (
    state.elapsedSeconds !== undefined &&
    (state.stage === "coding" || state.stage === "verifying" || state.stage === "merging")
  ) {
    statusSegments.push(`Elapsed: ${formatElapsedDuration(state.elapsedSeconds)}`);
  }
  if (state.reworkRound && state.reworkRound.current > 0) {
    statusSegments.push(`Reviewer auto-rework ${state.reworkRound.current}/${state.reworkRound.max}`);
  }
  if (state.stage === "blocked" && state.errorSummary?.trim()) {
    statusSegments.push(escapeCardMarkdownText(state.errorSummary.trim()));
  } else if (state.currentAction?.trim()) {
    statusSegments.push(escapeCardMarkdownText(state.currentAction.trim()));
  } else {
    statusSegments.push(meta.defaultStatus);
  }
  const line2 = statusSegments.join(" · ");

  // Line 3: Cloud Doc link(s)
  const docLinks: string[] = [];
  const reviewUrl = sanitizeCardUrl(state.reviewDocUrl);
  const specUrl = sanitizeCardUrl(state.specDocUrl);
  const verifyUrl = sanitizeCardUrl(state.verificationDocUrl);

  if (state.stage === "merged") {
    if (specUrl) {
      docLinks.push(`[Synced Spec Cloud Doc](${specUrl})`);
    }
    if (verifyUrl) {
      docLinks.push(`[Verification Report](${verifyUrl})`);
    } else if (reviewUrl) {
      docLinks.push(`[Final Review Doc](${reviewUrl})`);
    }
  } else {
    if (reviewUrl) {
      docLinks.push(`[Review Cloud Doc](${reviewUrl})`);
    }
    if (specUrl && specUrl !== reviewUrl) {
      docLinks.push(`[Spec Folder](${specUrl})`);
    }
  }
  const line3 =
    docLinks.length > 0
      ? `Docs: ${docLinks.join(" · ")}`
      : state.stage === "blocked"
        ? "Recovery: Tap **Retry** (Maintainer) or reply in-thread with guidance."
        : "";

  const primaryBodyLines = [line1, line2, ...(line3 ? [line3] : [])];
  const elements: CardKitV2Element[] = [
    {
      tag: "markdown",
      element_id: "progress_summary",
      content: primaryBodyLines.join("\n"),
    },
  ];

  // Collapsed `tasks.md` checklist in `collapsible_panel` (NEVER containing a `form`).
  const checklist = state.checklist ?? [];
  if (checklist.length > 0) {
    const doneCount = checklist.filter((item) => item.completed).length;
    const panelTitle =
      state.stage === "merged"
        ? `Archived Execution Summary (${doneCount}/${checklist.length} tasks completed)`
        : `Tasks Checklist (${doneCount}/${checklist.length} completed)`;
    const checklistLines = checklist
      .map((item) => {
        const mark = item.completed ? "[x]" : "[ ]";
        const prefix = item.id ? `${escapeCardMarkdownText(item.id)} ` : "";
        return `- ${mark} ${prefix}${escapeCardMarkdownText(item.label)}`;
      })
      .join("\n");

    elements.push({
      tag: "collapsible_panel",
      element_id: "tasks_checklist_panel",
      expanded: false,
      header: {
        title: {
          tag: "plain_text",
          content: panelTitle,
        },
      },
      elements: [
        {
          tag: "markdown",
          element_id: "tasks_checklist_md",
          text_size: "notation",
          content: checklistLines,
        },
      ],
    });
  }

  // Stage-specific action buttons (clean `Merged` archive exposes ZERO buttons and ZERO Revert button).
  const buttons = buildStageButtons(state);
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
      summary: {
        content: `${meta.badge}: ${state.taskSlug}`,
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: `${meta.badge} · ${state.taskSlug}`,
      },
      template: meta.template,
    },
    body: {
      vertical_spacing: "small",
      elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

function buildStageButtons(state: ThreadProgressCardState): CardKitV2Button[] {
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

  if (state.stage === "blocked") {
    buttons.push({
      tag: "button",
      element_id: "btn_retry",
      type: "primary",
      size: "small",
      text: { tag: "plain_text", content: "Retry" },
      value: {
        ...basePayload,
        action: PROGRESS_CARD_ACTIONS.RETRY,
      },
    });
  }

  if (state.stage === "plan_review" || state.stage === "outcome_review") {
    buttons.push({
      tag: "button",
      element_id: "btn_remind_maintainer",
      type: "default",
      size: "small",
      text: { tag: "plain_text", content: "Remind Maintainer" },
      value: {
        ...basePayload,
        action: PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER,
      },
    });
  }

  if (state.stage !== "paused") {
    buttons.push({
      tag: "button",
      element_id: "btn_pause_revise",
      type: "default",
      size: "small",
      text: { tag: "plain_text", content: "Pause & Revise Requirement" },
      value: {
        ...basePayload,
        action: PROGRESS_CARD_ACTIONS.PAUSE_AND_REVISE,
      },
    });
  }

  buttons.push({
    tag: "button",
    element_id: "btn_abandon_close",
    type: "danger",
    size: "small",
    text: { tag: "plain_text", content: "Abandon & Close" },
    confirm: {
      title: { tag: "plain_text", content: "Abandon & Close Task?" },
      text: {
        tag: "plain_text",
        content:
          "This permanently closes the current change and cleans up active worktrees without merging. To adjust requirements instead, choose Pause & Revise Requirement.",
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
  onPauseAndRevise?: (params: { operatorId: string; taskSlug: string }) => void | Promise<void>;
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
 * - Sends new thread alert messages ONLY on Gate completion (`merged`) or blocking error (`blocked`).
 * - Enforces requester/`Maintainer` permissions on `[ Pause & Revise Requirement ]` & `[ Abandon & Close ]`,
 *   `Maintainer`-only `[ Retry ]` (plus contextual in-thread text retry), and cooldown-throttled `[ Remind Maintainer ]`.
 */
export class ThreadProgressCardController {
  private readonly client: FeishuSdkClient;
  private state: ThreadProgressCardState;
  private readonly replyToMessageId: string;
  private readonly getMaintainers: () => string[] | Promise<string[]>;
  private readonly onPauseAndRevise?: ProgressCardControllerOptions["onPauseAndRevise"];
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
    this.onPauseAndRevise = options.onPauseAndRevise;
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
        const errDetail = this.state.errorSummary?.trim() || "Execution halted with a blocking error.";
        await this.sendSingleThreadAlert(
          `Blocked on \`${this.state.taskSlug}\`: ${errDetail} A Project Maintainer can tap Retry on the progress card or reply in-thread with supplemental guidance.`,
        );
      } else if (this.state.stage === "merged") {
        await this.sendSingleThreadAlert(
          `Gate-2 completed: \`${this.state.taskSlug}\` has been synced and merged into base branches.`,
        );
      }
    }

    return card;
  }

  /**
   * Start silent ~30s in-place elapsed-time heartbeats during long CLI runs (zero chat message spam).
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
        // Silent heartbeat failures do not crash the active CLI run.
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

    if (actionKind === PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER) {
      if (this.state.stage !== "plan_review" && this.state.stage !== "outcome_review") {
        return {
          toast: {
            type: "info",
            content: "This task is not currently waiting for Maintainer approval.",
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
      const gateName = this.state.stage === "plan_review" ? "Gate 1 (Spec)" : "Gate 2 (Outcome)";
      const docHint = this.state.reviewDocUrl ? `\nReview Doc: ${this.state.reviewDocUrl}` : "";
      for (const maintainerId of maintainers) {
        await this.client.im.message.create({
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: maintainerId,
            msg_type: "text",
            content: JSON.stringify({
              text: `Reminder: Task "${this.state.taskSlug}" in project "${this.state.projectId}" is awaiting ${gateName} review.${docHint}`,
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

    if (
      actionKind === PROGRESS_CARD_ACTIONS.PAUSE_AND_REVISE ||
      actionKind === PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE
    ) {
      // Strict authorization: ONLY the task requester or a Project Maintainer may pause or abandon!
      if (!isRequester && !isMaintainer) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only the task requester or a Project Maintainer may pause or close this task.",
          },
        };
      }

      this.stopHeartbeat();

      if (actionKind === PROGRESS_CARD_ACTIONS.PAUSE_AND_REVISE) {
        if (this.onPauseAndRevise) {
          await this.onPauseAndRevise({
            operatorId,
            taskSlug: this.state.taskSlug,
          });
        }
        this.state = {
          ...this.state,
          stage: "paused",
          currentAction:
            "Execution paused and Code worktree rolled back; reply in-thread to revise requirements",
        };
        const updated = await this.pushCardInPlace();
        return {
          toast: {
            type: "info",
            content: "Execution paused. Reply in-thread with your revised requirements.",
          },
          card: { type: "raw", data: updated },
        };
      }

      if (this.onAbandonAndClose) {
        await this.onAbandonAndClose({
          operatorId,
          taskSlug: this.state.taskSlug,
        });
      }
      this.state = {
        ...this.state,
        stage: "abandoned",
        currentAction: "Task abandoned and closed",
      };
      const updated = await this.pushCardInPlace();
      return {
        toast: {
          type: "info",
          content: "Task abandoned and closed.",
        },
        card: { type: "raw", data: updated },
      };
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.RETRY) {
      if (this.state.stage !== "blocked") {
        return {
          toast: {
            type: "info",
            content: "Task is not in a blocked state.",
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

  private syncHeartbeatForStage(stage: TaskLifecycleStage): void {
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

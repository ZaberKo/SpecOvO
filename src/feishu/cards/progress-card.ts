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
  updateCardKitWithSequenceRetry,
} from "./schema-guard.js";

export const PROGRESS_CARD_ACTIONS = {
  /** @deprecated Retained for legacy card callbacks; Approvals now post directly in-thread. */
  REMIND_MAINTAINER: "progress.remind_maintainer",
  ABANDON_AND_CLOSE: "progress.abandon_and_close",
  CONFIRM_ABANDON: "progress.confirm_abandon",
  CANCEL_ABANDON: "progress.cancel_abandon",
  RETRY: "progress.retry",
} as const;

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_REMIND_COOLDOWN_MS = 30 * 60_000;

const TERMINAL_PROGRESS_STAGES: ReadonlySet<ChangeLifecycleStage> = new Set([
  "merged",
  "abandoned",
  "reverted",
]);

const CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS = 1_700_000_000_000;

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
  requesterLabel?: string;
  stage: ChangeLifecycleStage;
  targetBranch?: string;
  branch?: string;
  coderSummary?: string;
  codeCommitSha?: string;
  pendingAbandonConfirm?: boolean;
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
  isZeroCode?: boolean;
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
        pillLabel: "Init",
        pillColor: "blue",
        defaultStatus: "Preparing project specification workspace",
      };
    case "intake":
      return {
        badge: "Grill",
        pillLabel: "Grill",
        pillColor: "blue",
        defaultStatus: "Aligning requirements inside workflow worktree",
      };
    case "plan_review":
      return {
        badge: "Plan Review",
        pillLabel: "Plan Review",
        pillColor: "yellow",
        defaultStatus: "Approval Card posted in-thread — awaiting Maintainer sign-off",
      };
    case "coding":
      return {
        badge: "Apply",
        pillLabel: "Apply",
        pillColor: "blue",
        defaultStatus: "Running Coder inside sandboxed workflow worktree",
      };
    case "verifying":
      return {
        badge: "Verify",
        pillLabel: "Verify",
        pillColor: "indigo",
        defaultStatus: "Running fresh-session Reviewer verification",
      };
    case "outcome_review":
      return {
        badge: "Acceptance",
        pillLabel: "Acceptance",
        pillColor: "orange",
        defaultStatus: "Acceptance Card posted in-thread — awaiting Maintainer sign-off",
      };
    case "merging":
      return {
        badge: "Sync",
        pillLabel: "Sync",
        pillColor: "turquoise",
        defaultStatus: "Syncing specification and merging into target branch",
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
        defaultStatus: "Workflow closed and worktree deleted",
      };
    case "reverted":
      return {
        badge: "Reverted",
        pillLabel: "Reverted",
        pillColor: "neutral",
        defaultStatus: "Merged commit reverted cleanly via Project Board",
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

function resolveBlockedStepIndex(state: ThreadProgressCardState): number {
  const errLower = (state.errorSummary ?? "").toLowerCase();
  if (errLower.includes("merge") || errLower.includes("sync")) {
    return 4;
  }
  if (errLower.includes("verif") || errLower.includes("review")) {
    return 3;
  }
  if (
    (state.checklist && state.checklist.length > 0) ||
    (state.reworkRound && state.reworkRound.current > 0)
  ) {
    return 2;
  }
  return 2;
}

function buildVerticalStepperMarkdown(
  state: ThreadProgressCardState,
  statusText: string,
): string {
  const checklist = state.checklist ?? [];
  const doneCount = checklist.filter((item) => item.completed).length;
  const applyStepLabel =
    checklist.length > 0 ? `Apply (${doneCount}/${checklist.length} tasks)` : "Apply";

  const stepLabels = [
    "Grill",
    "Plan",
    applyStepLabel,
    "Verify",
    "Sync",
  ] as const;

  if (state.stage === "abandoned") {
    return "<font color='grey'>✕</font> **Abandoned** — Workflow closed and worktree deleted";
  }

  if (state.stage === "merged") {
    if (state.isZeroCode) {
      return [
        `<font color='green'>✓</font> <font color='grey'>${stepLabels[0]}</font>`,
        `<font color='green'>✓</font> <font color='grey'>${stepLabels[1]}</font>`,
        `<font color='grey'>– Apply & Verify (spec-only)</font>`,
        `<font color='green'>✓</font> **Sync** — ${statusText}`,
      ].join("\n");
    }
    return [
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[0]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[1]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[2]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[3]}</font>`,
      `<font color='green'>✓</font> **Sync** — ${statusText}`,
    ].join("\n");
  }

  if (state.stage === "reverted") {
    return [
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[0]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[1]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[2]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[3]}</font>`,
      `<font color='grey'>↺</font> **Reverted** — ${statusText}`,
    ].join("\n");
  }

  if (state.stage === "blocked") {
    const blockedIdx = resolveBlockedStepIndex(state);
    return stepLabels
      .map((label, idx) => {
        if (idx < blockedIdx) {
          return `<font color='green'>✓</font> <font color='grey'>${label}</font>`;
        }
        if (idx === blockedIdx) {
          return `<font color='red'>▲</font> **${label} (Blocked)**`;
        }
        return `<font color='grey'>○ ${label}</font>`;
      })
      .join("\n");
  }

  let activeIdx = 0;
  switch (state.stage) {
    case "initializing":
    case "intake":
      activeIdx = 0;
      break;
    case "plan_review":
      activeIdx = 1;
      break;
    case "coding":
      activeIdx = 2;
      break;
    case "verifying":
    case "outcome_review":
      activeIdx = 3;
      break;
    case "merging":
      activeIdx = 4;
      break;
  }

  return stepLabels
    .map((label, idx) => {
      if (idx < activeIdx) {
        return `<font color='green'>✓</font> <font color='grey'>${label}</font>`;
      }
      if (idx === activeIdx) {
        return `<font color='blue'>●</font> **${label}** — ${statusText}`;
      }
      return `<font color='grey'>○ ${label}</font>`;
    })
    .join("\n");
}

/**
 * Build the headerless pure-white Linear-grade single persistent CardKit JSON 2.0 (`"schema": "2.0"`)
 * **Workflow Card**:
 * - Omits Feishu's pastel top-level `header` banner completely (`config.summary` carries preview)
 * - Top bar (`column_set`): inline `Workflow` `<text_tag>` badge + bold title/slug on the left,
 *   right-aligned `notation` elapsed timer (`1m 24s`, when running) + stage `<text_tag>` pill
 * - Compact `notation` metadata subtitle (`target \`dev\``, requester, coder summary, rework round, doc links)
 * - Vertical Linear 5-step progression container (`Grill`, `Plan`, `Apply`, `Verify`, `Sync`)
 *   designed for narrow ~380-420px Feishu sub-thread sidebars
 * - Red-bordered error container when `blocked`, collapsible `Tasks (done / total)` panel (`expanded: false`)
 *   when `checklist` exists, 2-step inline `[ Abandon ]` -> `[ Confirm Abandon ]` / `[ Cancel ]` confirmation box,
 *   and compact bordered `tiny` buttons; clean `Merged` archive exposes zero buttons.
 */
export function buildThreadProgressCard(state: ThreadProgressCardState): CardKitV2Card {
  const meta = stagePresentation(state.stage);
  const safeSlug = escapeCardMarkdownText(state.taskSlug);
  const safeTitle =
    state.title?.trim() && state.title.trim() !== state.taskSlug
      ? escapeCardMarkdownText(state.title.trim())
      : "";
  const displayTitle = safeTitle || safeSlug;

  // Compact collapsed tombstone for abandoned workflows: hide dead pipeline steps, hr, checklist, and buttons.
  if (state.stage === "abandoned") {
    const abandonedTitle = safeTitle
      ? `${formatMarkdownTextTag("Workflow", "neutral")} ~~${displayTitle}~~ \`${safeSlug}\``
      : `${formatMarkdownTextTag("Workflow", "neutral")} ~~${displayTitle}~~`;
    const abandonedCard: CardKitV2Card = {
      schema: "2.0",
      config: {
        width_mode: "fill",
        update_multi: true,
        summary: {
          content: `Workflow · ${meta.pillLabel}: ${state.taskSlug}`,
        },
      },
      body: {
        vertical_spacing: "small",
        elements: [
          {
            tag: "column_set",
            element_id: "prog_topbar",
            flex_mode: "none",
            horizontal_spacing: "small",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "top",
                elements: [
                  {
                    tag: "markdown",
                    element_id: "prog_title",
                    content: abandonedTitle,
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                vertical_align: "top",
                horizontal_align: "right",
                elements: [
                  {
                    tag: "markdown",
                    element_id: "prog_stage_tag",
                    text_align: "right",
                    content: formatMarkdownTextTag("Abandoned", "neutral"),
                  },
                ],
              },
            ],
          },
          {
            tag: "markdown",
            element_id: "prog_abnd_note",
            text_size: "notation",
            content:
              "<font color='grey'>Worktree deleted · reply in this thread anytime to start a new workflow</font>",
          },
        ],
      },
    };
    assertValidCardV2Schema(abandonedCard);
    return abandonedCard;
  }

  const slugSuffix = safeTitle ? `\n\`${safeSlug}\`` : "";
  const topBarTitle = `${formatMarkdownTextTag("Workflow", "indigo")} **${displayTitle}**${slugSuffix}`;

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
      vertical_align: "top",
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
            vertical_align: "top" as const,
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
      vertical_align: "top",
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

  // Compact ` · `-joined metadata subtitle
  const metaParts: string[] = [];
  const cleanTarget = state.targetBranch?.trim();
  const cleanBranch = state.branch?.trim();
  const cleanSha = state.codeCommitSha?.trim();
  if (state.stage === "merged") {
    if (cleanTarget && cleanSha) {
      metaParts.push(
        `merged \`${escapeCardMarkdownText(cleanTarget)}\` @ \`${escapeCardMarkdownText(cleanSha.slice(0, 7))}\``,
      );
    } else if (cleanTarget) {
      metaParts.push(`merged \`${escapeCardMarkdownText(cleanTarget)}\``);
    } else if (cleanSha) {
      metaParts.push(`merged @ \`${escapeCardMarkdownText(cleanSha.slice(0, 7))}\``);
    }
  } else if (cleanTarget) {
    metaParts.push(`target \`${escapeCardMarkdownText(cleanTarget)}\``);
  } else if (cleanBranch) {
    metaParts.push(`branch \`${escapeCardMarkdownText(cleanBranch)}\``);
  }

  if (state.requesterLabel?.trim()) {
    metaParts.push(escapeCardMarkdownText(state.requesterLabel.trim()));
  }

  if (
    state.coderSummary?.trim() &&
    (state.stage === "coding" || state.stage === "verifying")
  ) {
    metaParts.push(`coder \`${escapeCardMarkdownText(state.coderSummary.trim())}\``);
  }

  if (state.reworkRound && state.reworkRound.current > 1) {
    metaParts.push(
      state.reworkRound.max !== undefined
        ? `rework r${state.reworkRound.current}/${state.reworkRound.max}`
        : `rework r${state.reworkRound.current}`,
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
  } else if (specUrl && specUrl !== reviewUrl) {
    docLinks.push(`[Spec Folder](${specUrl})`);
  }

  if (state.stage !== "merged" && docLinks.length > 0) {
    metaParts.push(docLinks.join(" · "));
  }

  const elements: CardKitV2Element[] = [
    {
      tag: "column_set",
      element_id: "prog_topbar",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: topBarColumns,
    },
    ...(metaParts.length > 0
      ? [
          {
            tag: "markdown" as const,
            element_id: "progress_meta",
            text_size: "notation" as const,
            content: metaParts.join(" · "),
          },
        ]
      : []),
    {
      tag: "hr",
      element_id: "prog_hr",
    },
    buildLinearContainer({
      elementId: "prog_stepper",
      borderColor: state.stage === "merged" ? "green" : "grey",
      cornerRadius: "8px",
      padding: "8px 12px",
      elements: [
        {
          tag: "markdown",
          element_id: "progress_summary",
          content: buildVerticalStepperMarkdown(state, statusText),
        },
      ],
    }),
    ...(state.stage === "merged" && docLinks.length > 0
      ? [
          {
            tag: "markdown" as const,
            element_id: "prog_doc_links",
            text_size: "notation" as const,
            content: docLinks.join(" · "),
          },
        ]
      : []),
  ];

  if (state.stage === "blocked") {
    elements.push(
      buildLinearContainer({
        elementId: "prog_error_box",
        borderColor: "red",
        cornerRadius: "8px",
        padding: "8px 12px",
        elements: [
          {
            tag: "markdown",
            element_id: "prog_error_md",
            content: statusText,
          },
          {
            tag: "markdown",
            element_id: "prog_error_hint",
            text_size: "notation",
            content: "Tap **Retry** (Maintainer) or reply in-thread with guidance",
          },
        ],
      }),
    );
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

  const isActionableStage =
    !TERMINAL_PROGRESS_STAGES.has(state.stage) && state.stage !== "merging";

  if (isActionableStage && state.pendingAbandonConfirm) {
    const basePayload = {
      projectId: state.projectId,
      taskSlug: state.taskSlug,
    };
    elements.push({
      tag: "column_set",
      element_id: "prog_abandon_row",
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
              element_id: "prog_abandon_msg",
              text_size: "notation",
              content: "<font color='red'>Delete worktree and abandon workflow?</font>",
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
              element_id: "btn_cfrm_abandon",
              type: "danger",
              size: "tiny",
              text: { tag: "plain_text", content: "Confirm" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    ...basePayload,
                    action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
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
              element_id: "btn_cncl_abandon",
              type: "default",
              size: "tiny",
              text: { tag: "plain_text", content: "Cancel" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    ...basePayload,
                    action: PROGRESS_CARD_ACTIONS.CANCEL_ABANDON,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  } else {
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
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `Workflow · ${meta.pillLabel}: ${state.taskSlug}`,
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
  if (TERMINAL_PROGRESS_STAGES.has(state.stage) || state.stage === "merging") {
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
      behaviors: [
        {
          type: "callback",
          value: {
            ...basePayload,
            action: PROGRESS_CARD_ACTIONS.RETRY,
          },
        },
      ],
    });
  }

  buttons.push({
    tag: "button",
    element_id: "btn_abandon_close",
    type: "default",
    size: "tiny",
    text: { tag: "plain_text", content: "Abandon" },
    behaviors: [
      {
        type: "callback",
        value: {
          ...basePayload,
          action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
        },
      },
    ],
  });

  return buttons;
}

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

interface OptionalPinSdkApi {
  pin?: {
    create?: (payload: { data: { message_id: string } }) => Promise<unknown>;
    delete?: (payload: { path: { message_id: string } }) => Promise<unknown>;
  };
}

/**
 * Stateful lifecycle controller for a task thread's single in-place **Workflow Card**:
 * - Maintains 1 CardKit 2.0 entity updated in-place (zero chat message spam during ~30s heartbeats).
 * - Best-effort `Pin`s (`POST /open-apis/im/v1/pins`) on creation and `Unpin`s (`DELETE /open-apis/im/v1/pins/:message_id`)
 *   automatically upon transitioning to a terminal stage (`merged`, `abandoned`, `reverted`).
 * - Sends a separate thread alert message ONLY on blocking error (`blocked`) (never on routine updates or `merged`).
 * - Enforces requester/`Maintainer` permissions on 2-step `[ Abandon ]` -> `[ Confirm Abandon ]` / `[ Cancel ]`
 *   and `Maintainer`-only `[ Retry ]`.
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
    this.state = { ...options.initialState };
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
      this.sequence = Math.max(
        10,
        Math.floor((this.now() - CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS) / 1000),
      );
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

    if (this.messageId && !TERMINAL_PROGRESS_STAGES.has(this.state.stage)) {
      await this.tryPinMessage(this.messageId);
    }

    this.syncHeartbeatForStage(this.state.stage);
    return {
      cardId,
      ...(this.messageId ? { messageId: this.messageId } : {}),
    };
  }

  /**
   * Update Workflow Card state in-place.
   * Automatically best-effort `Unpin`s on terminal stages (`merged`, `abandoned`, `reverted`).
   * Sends a separate thread alert ONLY when entering `blocked` (never on routine updates or `merged`).
   */
  async updateProgress(
    patch: Partial<Omit<ThreadProgressCardState, "projectId" | "taskSlug" | "requesterId">>,
  ): Promise<CardKitV2Card> {
    const previousStage = this.state.stage;
    const nextStage = patch.stage ?? previousStage;
    this.state = {
      ...this.state,
      ...patch,
      ...(TERMINAL_PROGRESS_STAGES.has(nextStage) || nextStage === "merging"
        ? { pendingAbandonConfirm: false }
        : {}),
    };

    this.syncHeartbeatForStage(this.state.stage);
    let card: CardKitV2Card;
    try {
      card = await this.pushCardInPlace();
    } finally {
      if (TERMINAL_PROGRESS_STAGES.has(this.state.stage)) {
        await this.tryUnpinMessage();
      }
    }

    if (this.state.stage !== previousStage && this.state.stage === "blocked") {
      const errDetail =
        this.state.errorSummary?.trim() || "Execution halted with a blocking error.";
      await this.sendSingleThreadAlert(
        `Blocked on \`${this.state.taskSlug}\`: ${errDetail} A Project Maintainer can tap Retry on the workflow card or reply in-thread with supplemental guidance.`,
      );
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
   * Handle CardKit 2.0 button callbacks on this Workflow Card.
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
    const isAuthorized = await this.isAuthorizedGroupMember(operatorId, maintainers);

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
      if (!isAuthorized) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only project group members may abandon and close this task.",
          },
        };
      }
      if (TERMINAL_PROGRESS_STAGES.has(this.state.stage)) {
        this.state = { ...this.state, pendingAbandonConfirm: false };
        await this.tryUnpinMessage();
        this.sequence += 2;
        return {
          toast: {
            type: "info",
            content: `Workflow "${this.state.taskSlug}" is already ${this.state.stage}.`,
          },
          card: { type: "raw", data: buildThreadProgressCard(this.state) },
        };
      }
      if (this.state.stage === "merging") {
        return {
          toast: {
            type: "info",
            content: "This workflow can no longer be abandoned.",
          },
        };
      }

      this.state = {
        ...this.state,
        pendingAbandonConfirm: true,
      };
      const updated = buildThreadProgressCard(this.state);
      this.sequence += 2;
      return {
        toast: {
          type: "warning",
          content: "Confirm abandoning this workflow on the card.",
        },
        card: { type: "raw", data: updated },
      };
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.CANCEL_ABANDON) {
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
      const updated = buildThreadProgressCard(this.state);
      this.sequence += 2;
      return {
        toast: {
          type: "info",
          content: "Abandon cancelled.",
        },
        card: { type: "raw", data: updated },
      };
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON) {
      if (!isAuthorized) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only project group members may abandon and close this task.",
          },
        };
      }
      if (TERMINAL_PROGRESS_STAGES.has(this.state.stage)) {
        this.state = { ...this.state, pendingAbandonConfirm: false };
        await this.tryUnpinMessage();
        this.sequence += 2;
        return {
          toast: {
            type: "info",
            content: `Workflow "${this.state.taskSlug}" is already ${this.state.stage}.`,
          },
          card: { type: "raw", data: buildThreadProgressCard(this.state) },
        };
      }
      if (this.state.stage === "merging") {
        return {
          toast: {
            type: "info",
            content: "This workflow can no longer be abandoned.",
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
        pendingAbandonConfirm: false,
        currentAction: "Worktree deleted",
      };
      await this.tryUnpinMessage();
      this.sequence += 2;
      return {
        toast: {
          type: "info",
          content: "Workflow abandoned and closed.",
        },
        card: { type: "raw", data: buildThreadProgressCard(this.state) },
      };
    }

    if (actionKind === PROGRESS_CARD_ACTIONS.RETRY) {
      if (TERMINAL_PROGRESS_STAGES.has(this.state.stage)) {
        this.state = { ...this.state, pendingAbandonConfirm: false };
        await this.tryUnpinMessage();
        this.sequence += 2;
        return {
          toast: {
            type: "info",
            content: `Workflow "${this.state.taskSlug}" is already ${this.state.stage}.`,
          },
          card: { type: "raw", data: buildThreadProgressCard(this.state) },
        };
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

      this.state = {
        ...this.state,
        stage: "coding",
        pendingAbandonConfirm: false,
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
      const updated = buildThreadProgressCard(this.state);
      this.sequence += 2;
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
    if (!(await this.isAuthorizedGroupMember(cleanSender, maintainers))) {
      return false;
    }

    this.state = {
      ...this.state,
      stage: "coding",
      pendingAbandonConfirm: false,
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

  private async isAuthorizedGroupMember(
    operatorId: string,
    maintainers?: readonly string[],
  ): Promise<boolean> {
    const clean = operatorId.trim();
    if (!clean) {
      return false;
    }
    if (this.isAuthorizedMember) {
      return Boolean(await this.isAuthorizedMember(clean));
    }
    if (this.getProjectMembers) {
      const members = await this.getProjectMembers();
      if (members.includes(clean)) {
        return true;
      }
    }
    const maintList = maintainers ?? (await this.getMaintainers());
    if (maintList.includes(clean)) {
      return true;
    }
    return clean === this.state.requesterId;
  }

  private syncHeartbeatForStage(stage: ChangeLifecycleStage): void {
    if (stage === "coding" || stage === "verifying" || stage === "merging") {
      this.startHeartbeat();
    } else {
      this.stopHeartbeat();
    }
  }

  private async tryPinMessage(messageId: string): Promise<void> {
    const cleanId = messageId.trim();
    if (!cleanId || this.pinnedMessageId === cleanId) {
      return;
    }
    this.pinnedMessageId = cleanId;
    try {
      const pinApi = (this.client.im as unknown as OptionalPinSdkApi | undefined)?.pin;
      if (typeof pinApi?.create === "function") {
        await pinApi.create({ data: { message_id: cleanId } });
        return;
      }
      if (typeof this.client.request === "function") {
        await this.client.request({
          method: "POST",
          url: "/open-apis/im/v1/pins",
          data: { message_id: cleanId },
        });
      }
    } catch {
      // Optional best-effort pin: group policy or app scopes may disallow pinning.
    }
  }

  public async tryUnpinMessage(): Promise<void> {
    const cleanId = this.messageId?.trim();
    if (!cleanId || this.unpinnedMessageId === cleanId) {
      return;
    }
    this.unpinnedMessageId = cleanId;
    try {
      const pinApi = (this.client.im as unknown as OptionalPinSdkApi | undefined)?.pin;
      if (typeof pinApi?.delete === "function") {
        await pinApi.delete({ path: { message_id: cleanId } });
        return;
      }
      if (typeof this.client.request === "function") {
        await this.client.request({
          method: "DELETE",
          url: `/open-apis/im/v1/pins/${encodeURIComponent(cleanId)}`,
        });
      }
    } catch {
      // Optional best-effort unpin: swallow missing-scope / already-unpinned errors gracefully.
    }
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

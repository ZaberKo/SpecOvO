import { sanitizeFeishuErrorMessage } from "../../safe-error.js";
import type {
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2Column,
  CardKitV2Element,
  ChangeLifecycleStage,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStyledCollapsiblePanel,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  MAX_SAFE_CARDKIT_JSON_BYTES,
  neutralizeNonFeishuMarkdownImages,
  sanitizeCardUrl,
} from "../schema-guard.js";
import {
  getProgressStagePresentation,
  isTerminalWorkflowStage,
} from "../workflow-presentation.js";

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
  blockedFromStage?: ChangeLifecycleStage;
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
  specDocUrl?: string;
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

function resolveBlockedStepIndex(state: ThreadProgressCardState): number {
  const errLower = (state.errorSummary ?? "").toLowerCase();
  if (errLower.includes("merge") || errLower.includes("sync")) {
    return 4;
  }
  if (errLower.includes("verif") || errLower.includes("review")) {
    return 3;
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

  const stepLabels = ["Grill", "Plan", applyStepLabel, "Verify", "Sync"] as const;

  if (state.stage === "abandoned") {
    return "<font color='grey'>✕</font> **Abandoned** — Workflow closed and worktree deleted";
  }

  if (state.stage === "merged" || state.stage === "finished") {
    const syncTitle = state.stage === "finished" ? "Sync (Branch Preserved)" : "Sync";
    const syncCheckColor = state.stage === "finished" ? "turquoise" : "green";
    if (state.isZeroCode) {
      return [
        `<font color='green'>✓</font> <font color='grey'>${stepLabels[0]}</font>`,
        `<font color='green'>✓</font> <font color='grey'>${stepLabels[1]}</font>`,
        `<font color='grey'>– Apply & Verify (spec-only)</font>`,
        `<font color='${syncCheckColor}'>✓</font> **${syncTitle}** — ${statusText}`,
      ].join("\n");
    }
    return [
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[0]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[1]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[2]}</font>`,
      `<font color='green'>✓</font> <font color='grey'>${stepLabels[3]}</font>`,
      `<font color='${syncCheckColor}'>✓</font> **${syncTitle}** — ${statusText}`,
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

function buildAbandonedTombstoneCard(
  state: ThreadProgressCardState,
  pillLabel: string,
  safeTitle: string,
  displayTitle: string,
  safeSlug: string,
): CardKitV2Card {
  const abandonedTitle = safeTitle
    ? `${formatMarkdownTextTag("Workflow", "neutral")} ~~${displayTitle}~~ \`${safeSlug}\``
    : `${formatMarkdownTextTag("Workflow", "neutral")} ~~${displayTitle}~~`;
  const abandonedCard: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `Workflow · ${pillLabel}: ${state.taskSlug}`,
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

function buildProgressMetaAndDocLinks(state: ThreadProgressCardState): {
  readonly metaParts: string[];
  readonly docLinks: string[];
} {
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
  } else if (state.stage === "finished") {
    const preservedBranch = cleanBranch || `specovo/${state.taskSlug}`;
    if (cleanSha) {
      metaParts.push(
        `branch \`${escapeCardMarkdownText(preservedBranch)}\` @ \`${escapeCardMarkdownText(cleanSha.slice(0, 7))}\``,
      );
    } else {
      metaParts.push(`branch \`${escapeCardMarkdownText(preservedBranch)}\``);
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
  const specUrl = sanitizeCardUrl(state.specDocUrl);

  if (state.stage === "merged") {
    if (specUrl) {
      docLinks.push(`[Synced Spec](${specUrl})`);
    }
  } else if (specUrl) {
    docLinks.push(`[Spec Folder](${specUrl})`);
  }

  if (state.stage !== "merged" && docLinks.length > 0) {
    metaParts.push(docLinks.join(" · "));
  }

  return { metaParts, docLinks };
}

function buildAbandonConfirmationRow(state: ThreadProgressCardState): CardKitV2Element {
  const basePayload = {
    projectId: state.projectId,
    taskSlug: state.taskSlug,
  };
  return {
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
  };
}

function buildStageButtons(
  state: ThreadProgressCardState,
): CardKitV2Button[] {
  if (isTerminalWorkflowStage(state.stage)) {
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

/**
 * Build the headerless pure-white Linear-grade single persistent CardKit JSON 2.0 (`"schema": "2.0"`)
 * **Workflow Card**.
 */
export function buildThreadProgressCard(state: ThreadProgressCardState): CardKitV2Card {
  const meta = getProgressStagePresentation(state.stage);
  const safeSlug = escapeCardMarkdownText(state.taskSlug);
  const safeTitle =
    state.title?.trim() && state.title.trim() !== state.taskSlug
      ? escapeCardMarkdownText(state.title.trim())
      : "";
  const displayTitle = safeTitle || safeSlug;

  if (state.stage === "abandoned") {
    return buildAbandonedTombstoneCard(
      state,
      meta.pillLabel,
      safeTitle,
      displayTitle,
      safeSlug,
    );
  }

  const slugSuffix = safeTitle ? `\n\`${safeSlug}\`` : "";
  const topBarTitle = `${formatMarkdownTextTag("Workflow", "indigo")} **${displayTitle}**${slugSuffix}`;

  const sanitizedErrorSummary =
    state.stage === "blocked" && state.errorSummary?.trim()
      ? sanitizeFeishuErrorMessage(state.errorSummary.trim())
      : undefined;
  const sanitizedCurrentAction = state.currentAction?.trim()
    ? sanitizeFeishuErrorMessage(state.currentAction.trim())
    : undefined;
  const statusText = sanitizedErrorSummary
    ? escapeCardMarkdownText(sanitizedErrorSummary)
    : sanitizedCurrentAction
      ? escapeCardMarkdownText(sanitizedCurrentAction)
      : meta.defaultStatus;

  const showElapsed =
    state.elapsedSeconds !== undefined &&
    (state.stage === "coding" || state.stage === "verifying");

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

  const { metaParts, docLinks } = buildProgressMetaAndDocLinks(state);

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
          content: neutralizeNonFeishuMarkdownImages(
            buildVerticalStepperMarkdown(state, statusText),
          ),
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
            content: neutralizeNonFeishuMarkdownImages(statusText),
          },
          {
            tag: "markdown",
            element_id: "prog_error_hint",
            text_size: "notation",
            content: "Tap **Retry** or reply in-thread with guidance",
          },
        ],
      }),
    );
  }

  const checklist = state.checklist ?? [];
  if (checklist.length > 0) {
    const doneCount = checklist.filter((item) => item.completed).length;
    const panelTitle = `Tasks (${doneCount} / ${checklist.length})`;
    const formattedLines = checklist.map((item) => {
      const mark = item.completed ? "[x]" : "[ ]";
      const prefix = item.id ? `${escapeCardMarkdownText(item.id)} ` : "";
      const safeLabel = item.label.length > 240 ? `${item.label.slice(0, 237)}...` : item.label;
      return neutralizeNonFeishuMarkdownImages(
        `- ${mark} ${prefix}${escapeCardMarkdownText(safeLabel)}`,
      );
    });
    let checklistLines = formattedLines.join("\n");
    if (Buffer.byteLength(checklistLines, "utf8") > MAX_SAFE_CARDKIT_JSON_BYTES - 6_000) {
      const kept: string[] = [];
      let usedBytes = 0;
      const maxChecklistBytes = MAX_SAFE_CARDKIT_JSON_BYTES - 7_000;
      for (const line of formattedLines) {
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (usedBytes + lineBytes > maxChecklistBytes) {
          break;
        }
        kept.push(line);
        usedBytes += lineBytes;
      }
      const omitted = formattedLines.length - kept.length;
      if (omitted > 0) {
        kept.push(`- … *+${omitted} more task(s) in tasks.md*`);
      }
      checklistLines = kept.join("\n");
    }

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

  const isActionableStage = !isTerminalWorkflowStage(state.stage);

  if (isActionableStage && state.pendingAbandonConfirm) {
    elements.push(buildAbandonConfirmationRow(state));
  } else {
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

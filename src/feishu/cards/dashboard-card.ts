import { randomUUID } from "node:crypto";
import { isVerifiedMaintainer } from "../../execution/auth-guard.js";
import { sanitizeFeishuErrorMessage } from "../safe-error.js";
import type {
  DevelopmentRoleConfig,
  ProjectConfig,
  WorkflowStage,
  WorkflowState,
} from "../../storage/schemas.js";
import type { SpecovoStore } from "../../storage/store.js";
import {
  ProjectBoardDocSynchronizer,
  type ProjectConfigWithBoardMeta,
  type WorkflowStateWithBranchMeta,
} from "../docs/project-board-doc.js";
import {
  resolveFeishuWebOrigin,
  type CardKitV2Button,
  type CardKitV2Card,
  type CardKitV2Element,
  type CardKitV2NonFormElement,
  type CardKitV2TagColor,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
} from "../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStandardIcon,
  bumpSequenceAfterCollision as bumpCardKitSequenceAfterCollision,
  escapeCardMarkdownText,
  extractFeishuCardErrorInfo,
  formatMarkdownTextTag,
  isSequenceCollisionError,
  sanitizeCardUrl,
} from "./schema-guard.js";

export const DASHBOARD_CARD_ACTIONS = {
  SET_TAB: "dash.tab",
  SET_PAGE: "dash.page",
  REFRESH: "dash.refresh",
  OPEN_CONFIG: "dash.open_config",
  /** @deprecated Legacy DM approval dispatch action retained for backwards compatibility only. */
  SEND_APPROVAL: "dash.send_approval",
  BEGIN_ABANDON: "dash.begin_abandon",
  CONFIRM_ABANDON: "dash.confirm_abandon",
  BEGIN_REVERT: "dash.begin_revert",
  CONFIRM_REVERT: "dash.confirm_revert",
  CANCEL_CONFIRM: "dash.cancel_confirm",
} as const;

export type DashboardTab = "active" | "approval" | "history";

export interface DashboardPendingConfirm {
  readonly kind: "abandon" | "revert";
  readonly slug: string;
}

export const DASHBOARD_PAGE_SIZE = 5;

const TERMINAL_STAGES: ReadonlySet<WorkflowStage> = new Set([
  "merged",
  "abandoned",
  "reverted",
]);

const APPROVAL_STAGES: ReadonlySet<WorkflowStage> = new Set([
  "plan_review",
  "outcome_review",
]);

function isDashboardTab(value: unknown): value is DashboardTab {
  return value === "active" || value === "approval" || value === "history";
}

function stageBadge(stage: WorkflowStage): { label: string; color: CardKitV2TagColor } {
  switch (stage) {
    case "initializing":
      return { label: "Init", color: "neutral" };
    case "intake":
      return { label: "Grill", color: "blue" };
    case "plan_review":
      return { label: "Plan Review", color: "yellow" };
    case "coding":
      return { label: "Apply", color: "blue" };
    case "verifying":
      return { label: "Verify", color: "indigo" };
    case "outcome_review":
      return { label: "Acceptance", color: "orange" };
    case "merging":
      return { label: "Sync", color: "turquoise" };
    case "merged":
      return { label: "Merged", color: "green" };
    case "abandoned":
      return { label: "Abandoned", color: "neutral" };
    case "reverted":
      return { label: "Reverted", color: "neutral" };
    case "blocked":
      return { label: "Blocked", color: "red" };
  }
}

function riskBadge(
  riskTier: WorkflowState["riskTier"],
): { label: string; color: CardKitV2TagColor } | undefined {
  switch (riskTier) {
    case "green":
      return { label: "Routine", color: "green" };
    case "yellow":
      return { label: "Confirm", color: "yellow" };
    case "red":
      return { label: "Blocking", color: "red" };
    default:
      return undefined;
  }
}

function formatCompactTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 16);
  }
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

function formatRoleOverrideTag(
  roleName: "Coder" | "Reviewer",
  override?: DevelopmentRoleConfig,
): string | undefined {
  if (!override) {
    return undefined;
  }
  const parts: string[] = [];
  if (override.harness) parts.push(override.harness);
  if (override.model) parts.push(override.model);
  if (override.thinkingLevel) parts.push(override.thinkingLevel);
  if (override.permission) parts.push(`perm=${override.permission}`);
  if (override.args && override.args.length > 0) parts.push(`+${override.args.length}args`);
  if (parts.length === 0) {
    return undefined;
  }
  return `${roleName}=${parts.join("/")}`;
}

function resolveReviewDocUrl(task: WorkflowState, webOrigin: string): string | undefined {
  const token =
    (task.stage === "outcome_review"
      ? (task.acceptanceDocToken ?? task.gate2DocToken)
      : undefined) ??
    (task.stage === "plan_review"
      ? (task.planDocToken ?? task.gate1DocToken)
      : undefined) ??
    task.reviewDocToken ??
    task.acceptanceDocToken ??
    task.gate2DocToken ??
    task.planDocToken ??
    task.gate1DocToken;
  if (!token?.trim()) {
    return undefined;
  }
  return sanitizeCardUrl(`${webOrigin}/docx/${token.trim()}`);
}

function resolveBranchSummary(task: WorkflowStateWithBranchMeta): string {
  const branch = task.branch?.trim() || task.codeBranch?.trim() || `specovo/${task.slug}`;
  const base =
    task.baseRef?.trim() ||
    task.codeBaseRef?.trim() ||
    task.targetBranch?.trim() ||
    task.codeTargetBranch?.trim();
  return base ? `\`${escapeCardMarkdownText(branch)}\` ← \`${escapeCardMarkdownText(base)}\`` : `\`${escapeCardMarkdownText(branch)}\``;
}

export function filterChangesByDashboardTab(
  tasks: readonly WorkflowState[],
  tab: DashboardTab,
): WorkflowState[] {
  const sorted = [...tasks].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug),
  );
  if (tab === "approval") {
    return sorted.filter((t) => APPROVAL_STAGES.has(t.stage));
  }
  if (tab === "history") {
    return sorted.filter((t) => TERMINAL_STAGES.has(t.stage));
  }
  return sorted.filter((t) => !TERMINAL_STAGES.has(t.stage));
}

export interface BuildProjectDashboardCardParams {
  readonly project: ProjectConfigWithBoardMeta;
  readonly tasks: readonly WorkflowStateWithBranchMeta[];
  readonly tab: DashboardTab;
  readonly page: number;
  readonly webOrigin: string;
  readonly botName?: string;
  /** Optional direct URL to the project's full-screen Project Board Cloud Doc. */
  readonly boardDocUrl?: string;
  readonly pendingConfirm?: DashboardPendingConfirm;
}

/**
 * Builds a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * **Project Workflows Dashboard Card**:
 * - Omits Feishu's pastel top-level `header` banner completely (`config.summary` carries preview)
 * - Row 1 top bar (`column_set`): bold project name on the left, right-aligned bordered `tiny`
 *   icon buttons (`[ Board ↗ ]`, `[ Config ]`, `[ Refresh ]`) on the right
 * - Row 2 segmented filter bar (`Active · N`, `Review · N`, `History · N`) + Row 3 thin `hr`
 * - Quiet 1-line `notation` empty state (zero redundant outer box or duplicate footer)
 * - Populated workflow rows rendered in rounded bordered `interactive_container` (`8px` radius,
 *   `padding: "8px 12px 8px 12px"`) with Row A title/slug + right-aligned inline `<text_tag>` pills,
 *   Row B `notation` metadata, and compact bordered `tiny` inline buttons
 * - Strictly validated via `assertValidCardV2Schema` (`element_id <= 20`, `<= 200` tagged nodes).
 */
export function buildProjectDashboardCard(
  params: BuildProjectDashboardCardParams,
): CardKitV2Card {
  const { project, tasks, tab, webOrigin, pendingConfirm } = params;
  const projectLabel = project.name;
  const botMention = params.botName?.trim() ? `@${params.botName.trim()}` : "@<bot-name>";

  const resolvedBoardDocUrl = sanitizeCardUrl(
    params.boardDocUrl ??
      (project.boardDocToken?.trim()
        ? `${webOrigin.replace(/\/+$/, "")}/docx/${encodeURIComponent(project.boardDocToken.trim())}`
        : undefined),
  );

  const activeTasks = filterChangesByDashboardTab(tasks, "active");
  const approvalTasks = filterChangesByDashboardTab(tasks, "approval");
  const historyTasks = filterChangesByDashboardTab(tasks, "history");

  const currentList =
    tab === "approval" ? approvalTasks : tab === "history" ? historyTasks : activeTasks;
  const totalPages = Math.max(1, Math.ceil(currentList.length / DASHBOARD_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, Math.floor(params.page)), totalPages);
  const startIdx = (safePage - 1) * DASHBOARD_PAGE_SIZE;
  const pageItems = currentList.slice(
    startIdx,
    startIdx + DASHBOARD_PAGE_SIZE,
  ) as WorkflowStateWithBranchMeta[];

  const basePayload = {
    projectId: project.name,
    tab,
    page: safePage,
  };

  const toolbarColumns: Array<{
    tag: "column";
    width: "auto";
    vertical_align: "center";
    elements: CardKitV2Element[];
  }> = [];

  if (resolvedBoardDocUrl) {
    toolbarColumns.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        {
          tag: "button",
          element_id: "btn_fullscr",
          type: "default",
          size: "tiny",
          icon: buildStandardIcon("share_outlined"),
          text: { tag: "plain_text", content: "Board" },
          behaviors: [{ type: "open_url", default_url: resolvedBoardDocUrl }],
        },
      ],
    });
  }

  toolbarColumns.push(
    {
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        {
          tag: "button",
          element_id: "btn_proj_cfg",
          type: "default",
          size: "tiny",
          icon: buildStandardIcon("setting_outlined"),
          text: { tag: "plain_text", content: "Config" },
          behaviors: [
            {
              type: "callback",
              value: {
                ...basePayload,
                action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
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
          element_id: "btn_dsh_ref",
          type: "default",
          size: "tiny",
          icon: buildStandardIcon("refresh_outlined"),
          text: { tag: "plain_text", content: "Refresh" },
          behaviors: [
            {
              type: "callback",
              value: {
                ...basePayload,
                action: DASHBOARD_CARD_ACTIONS.REFRESH,
              },
            },
          ],
        },
      ],
    },
  );

  const elements: CardKitV2Element[] = [
    // Row 1 — Headerless Linear Top Bar
    {
      tag: "column_set",
      element_id: "dsh_topbar",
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
              element_id: "dsh_title",
              content: `**${escapeCardMarkdownText(projectLabel)}**`,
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
              tag: "column_set",
              element_id: "dsh_tools",
              flex_mode: "none",
              horizontal_spacing: "small",
              horizontal_align: "right",
              columns: toolbarColumns,
            },
          ],
        },
      ],
    },
    // Row 2 — Segmented Filter Bar
    {
      tag: "column_set",
      element_id: "dsh_tabs",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "tab_active",
              type: tab === "active" ? "primary" : "default",
              size: "tiny",
              text: { tag: "plain_text", content: `Active · ${activeTasks.length}` },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.name,
                    action: DASHBOARD_CARD_ACTIONS.SET_TAB,
                    tab: "active",
                    page: 1,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "tab_appr",
              type: tab === "approval" ? "primary" : "default",
              size: "tiny",
              text: {
                tag: "plain_text",
                content: `Review · ${approvalTasks.length}`,
              },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.name,
                    action: DASHBOARD_CARD_ACTIONS.SET_TAB,
                    tab: "approval",
                    page: 1,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "tab_hist",
              type: tab === "history" ? "primary" : "default",
              size: "tiny",
              text: { tag: "plain_text", content: `History · ${historyTasks.length}` },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.name,
                    action: DASHBOARD_CARD_ACTIONS.SET_TAB,
                    tab: "history",
                    page: 1,
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    // Row 3 — Thin Divider
    {
      tag: "hr",
      element_id: "dsh_hr",
    },
  ];

  if (pageItems.length === 0) {
    const emptyCopy =
      tab === "approval"
        ? "No workflows awaiting review."
        : tab === "history"
          ? "No completed workflows yet."
          : `No active workflows — mention \`${escapeCardMarkdownText(botMention)}\` in this group to build a feature or fix a bug.`;
    elements.push({
      tag: "markdown",
      element_id: "dsh_empty",
      text_size: "notation",
      content: emptyCopy,
    });
  } else {
    for (let idx = 0; idx < pageItems.length; idx += 1) {
      const task = pageItems[idx]!;
      const slugText = escapeCardMarkdownText(task.slug);
      const distinctTitle =
        task.title?.trim() && task.title.trim() !== task.slug
          ? escapeCardMarkdownText(task.title.trim())
          : "";
      const stageMeta = stageBadge(task.stage);
      const roundSuffix =
        APPROVAL_STAGES.has(task.stage) && task.revisionRound > 0
          ? ` R${task.revisionRound}`
          : "";
      const riskMeta = riskBadge(task.riskTier);
      const requester = escapeCardMarkdownText(task.requesterName?.trim() || task.requesterId);
      const updated = formatCompactTimestamp(task.updatedAt);

      const overrideTags = [
        formatRoleOverrideTag("Coder", task.coder),
        formatRoleOverrideTag("Reviewer", task.reviewer),
      ].filter((tag): tag is string => Boolean(tag));
      const overrideSuffix =
        overrideTags.length > 0
          ? `\nOverride: \`${escapeCardMarkdownText(overrideTags.join(", "))}\``
          : "";

      const headline = distinctTitle
        ? `**${distinctTitle}**`
        : `**\`${slugText}\`**`;
      const metaLine = `${resolveBranchSummary(task)} · ${requester} · ${updated}${overrideSuffix}`;

      const stageTag = formatMarkdownTextTag(
        `${stageMeta.label}${roundSuffix}`,
        stageMeta.color,
      );
      const riskTag = riskMeta
        ? formatMarkdownTextTag(riskMeta.label, riskMeta.color)
        : undefined;
      const statusPills = riskTag ? `${stageTag} ${riskTag}` : stageTag;

      const headerColumns: Array<{
        tag: "column";
        width: "weighted" | "auto";
        weight?: number;
        vertical_align: "center";
        horizontal_align?: "right";
        elements: CardKitV2NonFormElement[];
      }> = [
        {
          tag: "column",
          width: "weighted",
          weight: 3,
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              element_id: `itm_${idx}_md`,
              content: headline,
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
              text_align: "right",
              content: statusPills,
            },
          ],
        },
      ];

      const rowElements: CardKitV2NonFormElement[] = [
        {
          tag: "column_set",
          element_id: `itm_${idx}_hdr`,
          flex_mode: "none",
          horizontal_spacing: "small",
          columns: headerColumns,
        },
        {
          tag: "markdown",
          element_id: `itm_${idx}_meta`,
          text_size: "notation",
          content: metaLine,
        },
      ];

      const isConfirmingAbandon =
        pendingConfirm?.kind === "abandon" && pendingConfirm.slug === task.slug;
      const isConfirmingRevert =
        pendingConfirm?.kind === "revert" && pendingConfirm.slug === task.slug;

      const rowButtons: CardKitV2Button[] = [];
      const docUrl = resolveReviewDocUrl(task, webOrigin);

      if (isConfirmingAbandon) {
        rowElements.push({
          tag: "markdown",
          element_id: `itm_${idx}_warn`,
          text_size: "notation",
          content: `Confirm abandoning \`${slugText}\`? Active runs stop and its worktree is removed.`,
        });
        rowButtons.push(
          {
            tag: "button",
            element_id: `itm_${idx}_cfrm`,
            type: "danger",
            size: "tiny",
            text: { tag: "plain_text", content: "Confirm Abandon" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON,
                  taskSlug: task.slug,
                },
              },
            ],
          },
          {
            tag: "button",
            element_id: `itm_${idx}_cncl`,
            type: "default",
            size: "tiny",
            text: { tag: "plain_text", content: "Cancel" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.CANCEL_CONFIRM,
                },
              },
            ],
          },
        );
      } else if (isConfirmingRevert) {
        rowElements.push({
          tag: "markdown",
          element_id: `itm_${idx}_warn`,
          text_size: "notation",
          content: `Confirm \`git revert\` for \`${slugText}\`? Reverts the merged commit non-destructively (aborts safely on conflict).`,
        });
        rowButtons.push(
          {
            tag: "button",
            element_id: `itm_${idx}_cfrm`,
            type: "danger",
            size: "tiny",
            text: { tag: "plain_text", content: "Confirm Revert" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT,
                  taskSlug: task.slug,
                },
              },
            ],
          },
          {
            tag: "button",
            element_id: `itm_${idx}_cncl`,
            type: "default",
            size: "tiny",
            text: { tag: "plain_text", content: "Cancel" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.CANCEL_CONFIRM,
                },
              },
            ],
          },
        );
      } else {
        if (docUrl) {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_doc`,
            type: "default",
            size: "tiny",
            icon: buildStandardIcon("share_outlined"),
            text: { tag: "plain_text", content: "Review Doc" },
            behaviors: [{ type: "open_url", default_url: docUrl }],
          });
        }
        if (!TERMINAL_STAGES.has(task.stage) && task.stage !== "merging") {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_abnd`,
            type: "default",
            size: "tiny",
            text: { tag: "plain_text", content: "Abandon" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON,
                  taskSlug: task.slug,
                },
              },
            ],
          });
        }
        if (task.stage === "merged" && task.codeCommitSha) {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_rev`,
            type: "default",
            size: "tiny",
            text: { tag: "plain_text", content: "Revert" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.BEGIN_REVERT,
                  taskSlug: task.slug,
                },
              },
            ],
          });
        }
      }

      if (rowButtons.length > 0) {
        rowElements.push({
          tag: "column_set",
          element_id: `itm_${idx}_btns`,
          flex_mode: "none",
          horizontal_spacing: "small",
          columns: rowButtons.map((btn) => ({
            tag: "column" as const,
            width: "auto" as const,
            elements: [btn],
          })),
        });
      }

      elements.push(
        buildLinearContainer({
          elementId: `itm_${idx}_box`,
          padding: "8px 12px 8px 12px",
          borderColor:
            isConfirmingAbandon || isConfirmingRevert
              ? "red"
              : task.stage === "blocked"
                ? "red"
                : APPROVAL_STAGES.has(task.stage)
                  ? "orange"
                  : "grey",
          elements: rowElements,
        }),
      );
    }
  }

  if (totalPages > 1) {
    elements.push({
      tag: "column_set",
      element_id: "dsh_pager",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "btn_prev",
              type: "default",
              size: "tiny",
              disabled: safePage <= 1,
              text: { tag: "plain_text", content: "← Prev" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.name,
                    action: DASHBOARD_CARD_ACTIONS.SET_PAGE,
                    tab,
                    page: Math.max(1, safePage - 1),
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
              tag: "markdown",
              element_id: "dsh_pg_lbl",
              text_size: "notation",
              content: `Page **${safePage}** / ${totalPages}`,
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "btn_next",
              type: "default",
              size: "tiny",
              disabled: safePage >= totalPages,
              text: { tag: "plain_text", content: "Next →" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.name,
                    action: DASHBOARD_CARD_ACTIONS.SET_PAGE,
                    tab,
                    page: Math.min(totalPages, safePage + 1),
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `Project Dashboard · ${projectLabel} (${activeTasks.length} active, ${approvalTasks.length} review)`,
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

export interface ProjectDashboardControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly now?: () => number;
  /** Optional custom Project Board Cloud Doc synchronizer (auto-created when omitted). */
  readonly boardDocSync?: ProjectBoardDocSynchronizer;
  /** Set `false` to skip automatic Project Board Cloud Doc & `chat_tab` syncing. Default: `true`. */
  readonly enableBoardDocSync?: boolean;
  readonly onOpenProjectConfig?: (
    projectId: string,
    chatId?: string,
    operatorId?: string,
    replyToMessageId?: string,
  ) => void | Promise<void>;
  /** @deprecated Legacy DM approval dispatch hook retained for backwards compile compatibility. */
  readonly onSendApprovalCard?: (
    projectId: string,
    taskSlug: string,
    operatorId: string,
  ) => Promise<{ ok: true; gate: GateKind; round: number } | { ok: false; reason: string }>;
  readonly onAbandonTask?: (
    projectId: string,
    taskSlug: string,
    operatorId: string,
  ) => Promise<void>;
  readonly onPairedRevert?: (request: {
    readonly projectId: string;
    readonly taskSlug: string;
    readonly operatorId: string;
    readonly codeCommitSha: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly reason?: string;
    readonly revertCodeCommitSha?: string;
  }>;
}

const CARDKIT_SEQUENCE_EPOCH_MS = 1_700_000_000_000;

const CARD_GONE_ERROR_CODES = new Set([
  404,
  230001, // invalid message/param
  230002, // message not found / recalled
  230011, // message withdrawn / deleted
  300309, // card_id not found / expired
  300310, // card cannot be updated / invalid card
  300312, // card expired
]);

function isDeletedOrInvalidCardError(info: { code?: number; msg: string }): boolean {
  if (isSequenceCollisionError(info)) {
    return false;
  }
  if (info.code !== undefined && CARD_GONE_ERROR_CODES.has(info.code)) {
    return true;
  }
  return /not[\s_-]*found|deleted|recalled|withdrawn|expired|invalid[\s_-]*card|card[\s_-]*(?:id)?[\s_-]*(?:not|does\s+not|no\s+longer|invalid|missing|gone)|message[\s_-]*(?:not|does\s+not|no\s+longer|deleted|recalled|withdrawn|gone)|does\s+not\s+exist|404/i.test(
    info.msg,
  );
}

/**
 * Controller for the auto-maintained pinned **Project Workflows Dashboard Card**
 * paired with the live-synced full-screen **Project Board Cloud Doc** (`chat_tab`).
 */
export class ProjectDashboardController {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly nowFn: () => number;
  private readonly boardDocSync?: ProjectBoardDocSynchronizer;
  private readonly onOpenProjectConfig?: ProjectDashboardControllerOptions["onOpenProjectConfig"];
  private readonly onSendApprovalCard?: ProjectDashboardControllerOptions["onSendApprovalCard"];
  private readonly onAbandonTask?: ProjectDashboardControllerOptions["onAbandonTask"];
  private readonly onPairedRevert?: ProjectDashboardControllerOptions["onPairedRevert"];

  private readonly cardSequences = new Map<string, number>();
  private readonly pinnedViewState = new Map<string, { tab: DashboardTab; page: number }>();
  private readonly topNoticeSyncedMessages = new Set<string>();

  public constructor(options: ProjectDashboardControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.nowFn = options.now ?? (() => Date.now());
    this.boardDocSync =
      options.enableBoardDocSync === false
        ? undefined
        : (options.boardDocSync ??
          new ProjectBoardDocSynchronizer({
            store: options.store,
            getClient: options.getClient,
            ...(options.getBotName ? { getBotName: options.getBotName } : {}),
            nowIso: () => new Date(this.nowFn()).toISOString(),
          }));
    this.onOpenProjectConfig = options.onOpenProjectConfig;
    this.onSendApprovalCard = options.onSendApprovalCard;
    this.onAbandonTask = options.onAbandonTask;
    this.onPairedRevert = options.onPairedRevert;
  }

  public getBoardDocSynchronizer(): ProjectBoardDocSynchronizer | undefined {
    return this.boardDocSync;
  }

  public buildCard(
    projectId: string,
    options?: {
      tab?: DashboardTab;
      page?: number;
      boardDocUrl?: string;
      pendingConfirm?: DashboardPendingConfirm;
    },
  ): CardKitV2Card {
    const project = this.store.readProjectConfig(projectId) as ProjectConfigWithBoardMeta;
    const tasks = this.store.listWorkflows(projectId) as WorkflowStateWithBranchMeta[];
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    const boardDocUrl =
      options?.boardDocUrl ?? this.boardDocSync?.getBoardDocUrl(projectId);
    return buildProjectDashboardCard({
      project,
      tasks,
      tab: options?.tab ?? "active",
      page: options?.page ?? 1,
      webOrigin,
      ...(botName ? { botName } : {}),
      ...(boardDocUrl ? { boardDocUrl } : {}),
      ...(options?.pendingConfirm ? { pendingConfirm: options.pendingConfirm } : {}),
    });
  }

  /**
   * Idempotently ensures the bound project group has strictly 1 canonical pinned
   * Project Workflows Dashboard Card (updating in-place when healthy, or self-healing
   * by creating & pinning a fresh card if the existing pinned card/message was deleted)
   * paired with an auto-synced full-screen Project Board Cloud Doc on `chat_tab`.
   */
  public async ensureProjectDashboard(
    projectId: string,
  ): Promise<{ cardId: string; messageId: string; boardDocUrl?: string }> {
    const boardUrl = await this.trySyncBoardDoc(projectId);
    const project = this.store.readProjectConfig(projectId);
    if (project.dashboardCardId && project.dashboardMessageId) {
      return this.updateOrHealPinnedDashboard(projectId, boardUrl);
    }
    return this.createAndPinFreshDashboard(projectId, boardUrl);
  }

  /**
   * Updates the project's single canonical pinned Project Workflows Dashboard Card
   * in-place (self-healing by recreating & pinning if the pinned card was deleted)
   * and syncs the full-screen Project Board Cloud Doc + top `chat_tab`.
   */
  public async refreshProjectDashboard(projectId: string): Promise<void> {
    const project = this.store.getProject(projectId);
    if (!project) {
      return;
    }
    const boardUrl = await this.trySyncBoardDoc(projectId);
    await this.updateOrHealPinnedDashboard(projectId, boardUrl);
  }

  /**
   * Ensures and refreshes the single canonical pinned Project Dashboard Card
   * in the bound project group (self-healing/re-pinning if deleted), rather than
   * posting extra duplicate Dashboard Cards into sub-threads.
   */
  public async sendDashboardCardToGroup(
    projectId: string,
    _replyToMessageId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const ensured = await this.ensureProjectDashboard(projectId);
    return {
      cardId: ensured.cardId,
      messageId: ensured.messageId,
    };
  }

  /**
   * Sends a fresh interactive Project Dashboard Card in a DM to `recipientOpenId`.
   */
  public async sendDashboardCardDm(
    projectId: string,
    recipientOpenId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const cleanId = recipientOpenId.trim();
    const boardUrl = await this.trySyncBoardDoc(projectId);
    const card = this.buildCard(projectId, {
      tab: "active",
      page: 1,
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
    });
    const client = this.getClient(projectId);
    return this.createAndSendDmCard(client, cleanId, card);
  }

  /**
   * Handles all `dash.*` `card.action.trigger` callbacks with strict `operator.open_id` RBAC.
   */
  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const response = await this.handleCardActionInternal(event);
    if (response.card) {
      const value = event.action?.value ?? {};
      const projectId =
        typeof value.projectId === "string" ? value.projectId.trim() : "";
      const project = projectId ? this.store.getProject(projectId) : undefined;
      const isPinnedCard =
        Boolean(project?.dashboardMessageId) &&
        event.context?.open_message_id?.trim() === project?.dashboardMessageId;
      if (isPinnedCard && project?.dashboardCardId) {
        const prev = this.cardSequences.get(project.dashboardCardId) ?? 1;
        this.cardSequences.set(project.dashboardCardId, prev + 2);
      }
    }
    return response;
  }

  private async handleCardActionInternal(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    const projectId =
      typeof value.projectId === "string" ? value.projectId.trim() : "";
    const tab: DashboardTab = isDashboardTab(value.tab) ? value.tab : "active";
    const parsedPage = Number(value.page);
    const page =
      Number.isFinite(parsedPage) && parsedPage >= 1
        ? Math.floor(parsedPage)
        : 1;
    const taskSlug =
      typeof value.taskSlug === "string" ? value.taskSlug.trim() : "";
    const operatorId = event.operator?.open_id?.trim() ?? "";

    if (!projectId) {
      return {
        toast: { type: "error", content: "Missing projectId on Dashboard card." },
      };
    }

    const project = this.store.getProject(projectId);
    if (!project) {
      return {
        toast: { type: "error", content: `Project "${projectId}" was not found.` },
      };
    }

    const isPinnedCard =
      Boolean(project.dashboardMessageId) &&
      event.context?.open_message_id?.trim() === project.dashboardMessageId;

    const recordPinnedView = (nextTab: DashboardTab, nextPage: number): void => {
      if (isPinnedCard) {
        this.pinnedViewState.set(projectId, { tab: nextTab, page: nextPage });
      }
    };

    if (action === DASHBOARD_CARD_ACTIONS.SET_TAB || action === DASHBOARD_CARD_ACTIONS.SET_PAGE) {
      recordPinnedView(tab, page);
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.REFRESH) {
      recordPinnedView(tab, page);
      const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(projectId);
      void this.trySyncBoardDoc(projectId);
      if (project.chatId && project.dashboardMessageId) {
        try {
          const client = this.getClient(projectId);
          await this.syncPendingTopNoticeIfNeeded(projectId, project, client);
        } catch {
          // Best-effort Top Notice retry must never block card refresh.
        }
      }
      return {
        toast: { type: "info", content: "Dashboard refreshed." },
        card: {
          type: "raw",
          data: this.buildCard(projectId, {
            tab,
            page,
            ...(cachedBoardUrl ? { boardDocUrl: cachedBoardUrl } : {}),
          }),
        },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.CANCEL_CONFIRM) {
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.OPEN_CONFIG) {
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only members of this project may open Project Config.",
          },
        };
      }
      if (!this.onOpenProjectConfig) {
        return {
          toast: { type: "warning", content: "Project Config panel is not wired." },
        };
      }
      const sourceChatId = event.context?.open_chat_id?.trim() || project.chatId;
      const isDmContext = sourceChatId !== project.chatId;
      // Never pass dashboardMessageId or open_message_id so clicking [ Config ] on the
      // pinned Board posts directly in main group chat without turning the Board into a thread.
      await this.onOpenProjectConfig(projectId, sourceChatId, operatorId, undefined);
      return {
        toast: {
          type: "info",
          content: isDmContext
            ? "Sent Project Config Card to your DM."
            : "Opened Project Config Card in group.",
        },
      };
    }

    // Legacy DM approval callback (kept only for pre-Phase-4 compatibility)
    if (action === DASHBOARD_CARD_ACTIONS.SEND_APPROVAL) {
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only project group members may request approval cards.",
          },
        };
      }
      if (!taskSlug) {
        return { toast: { type: "error", content: "Missing workflow slug." } };
      }
      if (!this.onSendApprovalCard) {
        return {
          toast: { type: "warning", content: "Approval dispatch handler is not wired." },
        };
      }
      try {
        const res = await this.onSendApprovalCard(projectId, taskSlug, operatorId);
        if (!res.ok) {
          return {
            toast: { type: "error", content: sanitizeFeishuErrorMessage(res.reason) },
            card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
          };
        }
        return {
          toast: {
            type: "success",
            content: `Dispatched ${res.gate === "gate_1" ? "Plan" : "Acceptance"} (Round ${res.round}) approval card.`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: `Approval dispatch failed: ${sanitizeFeishuErrorMessage(error)}`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
    }

    // Project group member (`Maintainer` or `Member`) `[ Abandon ]` (2-step in-card confirmation)
    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON) {
      const task = this.store.getWorkflowState(projectId, taskSlug);
      if (!task) {
        return {
          toast: { type: "error", content: `Workflow "${taskSlug}" was not found.` },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only project group members may abandon this workflow.",
          },
        };
      }
      if (TERMINAL_STAGES.has(task.stage) || task.stage === "merging") {
        return {
          toast: {
            type: "warning",
            content: `Workflow "${taskSlug}" is already ${stageBadge(task.stage).label} and cannot be abandoned.`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      return {
        card: {
          type: "raw",
          data: this.buildCard(projectId, {
            tab,
            page,
            pendingConfirm: { kind: "abandon", slug: taskSlug },
          }),
        },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON) {
      const task = this.store.getWorkflowState(projectId, taskSlug);
      if (!task) {
        return {
          toast: { type: "error", content: `Workflow "${taskSlug}" was not found.` },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content:
              "Permission denied: Only project group members may abandon this workflow.",
          },
        };
      }
      if (!this.onAbandonTask) {
        return {
          toast: { type: "warning", content: "Abandon handler is not wired." },
        };
      }
      try {
        await this.onAbandonTask(projectId, taskSlug, operatorId);
        const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(projectId);
        void this.trySyncBoardDoc(projectId);
        return {
          toast: { type: "success", content: `Abandoned workflow "${taskSlug}".` },
          card: {
            type: "raw",
            data: this.buildCard(projectId, {
              tab,
              page,
              ...(cachedBoardUrl ? { boardDocUrl: cachedBoardUrl } : {}),
            }),
          },
        };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: `Abandon failed: ${sanitizeFeishuErrorMessage(error)}`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
    }

    // Project group member (`Maintainer` or `Member`) 2-step confirmed `git revert`
    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_REVERT) {
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only project group members may revert merged changes.",
          },
        };
      }
      const task = this.store.getWorkflowState(projectId, taskSlug);
      const revertCommitSha = task?.codeCommitSha;
      if (!task || task.stage !== "merged" || !revertCommitSha) {
        return {
          toast: {
            type: "warning",
            content: `Change "${taskSlug}" is not eligible for revert.`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      return {
        card: {
          type: "raw",
          data: this.buildCard(projectId, {
            tab,
            page,
            pendingConfirm: { kind: "revert", slug: taskSlug },
          }),
        },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT) {
      if (!this.isAuthorizedProjectMember(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only project group members may revert merged changes.",
          },
        };
      }
      const task = this.store.getWorkflowState(projectId, taskSlug);
      const primarySha = task?.codeCommitSha;
      if (!task || task.stage !== "merged" || !primarySha) {
        return {
          toast: {
            type: "warning",
            content: `Change "${taskSlug}" is not in Merged stage.`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      if (!this.onPairedRevert) {
        return {
          toast: { type: "warning", content: "Revert handler is not wired." },
        };
      }
      try {
        const res = await this.onPairedRevert({
          projectId,
          taskSlug,
          operatorId,
          codeCommitSha: primarySha,
        });
        if (!res.ok) {
          return {
            toast: {
              type: "error",
              content: res.reason
                ? sanitizeFeishuErrorMessage(res.reason)
                : `Revert failed for "${taskSlug}".`,
            },
            card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
          };
        }
        const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(projectId);
        void this.trySyncBoardDoc(projectId);
        return {
          toast: {
            type: "success",
            content: `Revert completed for "${taskSlug}".`,
          },
          card: {
            type: "raw",
            data: this.buildCard(projectId, {
              tab,
              page,
              ...(cachedBoardUrl ? { boardDocUrl: cachedBoardUrl } : {}),
            }),
          },
        };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: `Revert failed: ${sanitizeFeishuErrorMessage(error)}`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
    }

    return {
      toast: { type: "warning", content: "Unrecognized dashboard card action." },
    };
  }

  private async trySyncBoardDoc(projectId: string): Promise<string | undefined> {
    if (!this.boardDocSync) {
      return undefined;
    }
    try {
      const client = this.getClient(projectId);
      if (!client.docx?.document?.create || !client.docx?.documentBlockDescendant?.create) {
        return this.boardDocSync.getBoardDocUrl(projectId);
      }
      const synced = await this.boardDocSync.syncProjectBoard(projectId);
      return synced.boardDocUrl;
    } catch {
      // Never block Dashboard Card rendering if Cloud Doc / chat_tab API is temporarily unavailable.
      return this.boardDocSync.getBoardDocUrl(projectId);
    }
  }

  private isGlobalAdmin(operatorId: string): boolean {
    if (!operatorId) {
      return false;
    }
    try {
      return this.store
        .readFeishuConfig()
        .globalAdmins.some((id) => id.trim() === operatorId);
    } catch {
      return false;
    }
  }

  private isAuthorizedProjectMember(project: ProjectConfig, operatorId: string): boolean {
    if (!operatorId) {
      return false;
    }
    if (isVerifiedMaintainer(project, operatorId)) {
      return true;
    }
    if (Array.isArray(project.members) && project.members.includes(operatorId)) {
      return true;
    }
    return this.isGlobalAdmin(operatorId);
  }

  private allocateNextSequence(cardId: string): number {
    const wallSeq = Math.max(2, Math.floor((this.nowFn() - CARDKIT_SEQUENCE_EPOCH_MS) / 1000));
    const prev = this.cardSequences.get(cardId) ?? 0;
    const next = Math.max(prev + 1, wallSeq);
    this.cardSequences.set(cardId, next);
    return next;
  }

  private bumpSequenceAfterCollision(
    cardId: string,
    failedSeq: number,
    errorMsg: string,
  ): number {
    const bumped = Math.max(
      bumpCardKitSequenceAfterCollision(failedSeq, errorMsg, this.nowFn()),
      this.allocateNextSequence(cardId),
    );
    this.cardSequences.set(cardId, bumped);
    return bumped;
  }

  private async createAndPinFreshDashboard(
    projectId: string,
    boardUrl?: string,
  ): Promise<{ cardId: string; messageId: string; boardDocUrl?: string }> {
    const project = this.store.readProjectConfig(projectId);
    const card = this.buildCard(projectId, {
      tab: "active",
      page: 1,
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
    });
    const client = this.getClient(projectId);
    const created = await this.createAndSendCard(client, project.chatId, card);

    this.cardSequences.set(created.cardId, 1);
    this.pinnedViewState.set(projectId, { tab: "active", page: 1 });

    this.store.updateProjectConfig(projectId, (current) => {
      const {
        dashboardTopNoticeMessageId: _removedTopNoticeId,
        dashboardTopNoticePending: _removedTopNoticePending,
        ...rest
      } = current;
      return {
        ...rest,
        dashboardCardId: created.cardId,
        dashboardMessageId: created.messageId,
      };
    });

    if (created.messageId) {
      await this.tryPinMessage(client, created.messageId, project.chatId);
      if (project.chatId) {
        const synced = await this.tryPutTopNotice(client, project.chatId, created.messageId);
        if (synced) {
          this.persistTopNoticeSynced(projectId, project.chatId, created.messageId);
        } else {
          this.persistTopNoticePending(projectId);
        }
      }
    }

    return {
      ...created,
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
    };
  }

  private async updateOrHealPinnedDashboard(
    projectId: string,
    boardUrl?: string,
  ): Promise<{ cardId: string; messageId: string; boardDocUrl?: string }> {
    const project = this.store.readProjectConfig(projectId);
    if (!project.dashboardCardId) {
      return this.createAndPinFreshDashboard(projectId, boardUrl);
    }

    const view = this.pinnedViewState.get(projectId) ?? { tab: "active", page: 1 };
    const card = this.buildCard(projectId, {
      ...view,
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
    });
    const client = this.getClient(projectId);
    const cardId = project.dashboardCardId;

    const attemptUpdate = async (
      sequence: number,
    ): Promise<{ ok: true } | { ok: false; info: { code?: number; msg: string } }> => {
      try {
        const res = await client.cardkit.v1.card.update({
          path: { card_id: cardId },
          data: {
            card: {
              type: "card_json",
              data: JSON.stringify(card),
            },
            sequence,
            uuid: `dsh_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          },
        });
        if (res.code !== undefined && res.code !== 0) {
          return { ok: false, info: extractFeishuCardErrorInfo(res) };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, info: extractFeishuCardErrorInfo(error) };
      }
    };

    const firstSeq = this.allocateNextSequence(cardId);
    let outcome = await attemptUpdate(firstSeq);

    if (!outcome.ok && isSequenceCollisionError(outcome.info)) {
      const bumpedSeq = this.bumpSequenceAfterCollision(cardId, firstSeq, outcome.info.msg);
      outcome = await attemptUpdate(bumpedSeq);
      if (!outcome.ok && isSequenceCollisionError(outcome.info)) {
        const bumpedSeq2 = this.bumpSequenceAfterCollision(cardId, bumpedSeq, outcome.info.msg);
        outcome = await attemptUpdate(bumpedSeq2);
      }
    }

    if (outcome.ok) {
      await this.syncPendingTopNoticeIfNeeded(projectId, project, client);
      return {
        cardId,
        messageId: project.dashboardMessageId ?? "",
        ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
      };
    }

    if (isDeletedOrInvalidCardError(outcome.info)) {
      return this.createAndPinFreshDashboard(projectId, boardUrl);
    }

    throw new Error(
      `Failed to update pinned Project Dashboard card "${cardId}": ${outcome.info.msg || String(outcome.info.code ?? "unknown error")}`,
    );
  }

  private resolveWebOrigin(): string {
    try {
      return resolveFeishuWebOrigin(this.store.readFeishuConfig());
    } catch {
      return "https://feishu.cn";
    }
  }

  private persistTopNoticeSynced(projectId: string, chatId: string, messageId: string): void {
    this.topNoticeSyncedMessages.add(`${chatId}:${messageId}`);
    this.store.updateProjectConfig(projectId, (current) => {
      const { dashboardTopNoticePending: _removedPending, ...rest } = current;
      return {
        ...rest,
        dashboardTopNoticeMessageId: messageId,
      };
    });
  }

  private persistTopNoticePending(projectId: string): void {
    this.store.updateProjectConfig(projectId, (current) => {
      const { dashboardTopNoticeMessageId: _removedId, ...rest } = current;
      return {
        ...rest,
        dashboardTopNoticePending: true,
      };
    });
  }

  private async syncPendingTopNoticeIfNeeded(
    projectId: string,
    project: ProjectConfig,
    client: FeishuSdkClient,
  ): Promise<void> {
    const chatId = project.chatId?.trim();
    const messageId = project.dashboardMessageId?.trim();
    if (!chatId || !messageId) {
      return;
    }
    const cacheKey = `${chatId}:${messageId}`;
    if (
      project.dashboardTopNoticeMessageId === messageId ||
      this.topNoticeSyncedMessages.has(cacheKey)
    ) {
      this.topNoticeSyncedMessages.add(cacheKey);
      return;
    }
    if (
      project.dashboardTopNoticeMessageId === undefined &&
      project.dashboardTopNoticePending !== true
    ) {
      this.persistTopNoticeSynced(projectId, chatId, messageId);
      return;
    }
    if (project.dashboardTopNoticePending === true) {
      const synced = await this.tryPutTopNotice(client, chatId, messageId);
      if (synced) {
        this.persistTopNoticeSynced(projectId, chatId, messageId);
      }
    }
  }

  private async tryPinMessage(
    client: FeishuSdkClient,
    messageId: string,
    chatId?: string,
  ): Promise<void> {
    const cleanMessageId = messageId.trim();
    if (typeof client.request !== "function" || !cleanMessageId) {
      return;
    }
    const cleanChatId = chatId?.trim();
    if (cleanChatId) {
      try {
        const listRes = await client.request<{
          code?: number;
          data?: { items?: Array<{ message_id?: string }> };
        }>({
          method: "GET",
          url: "/open-apis/im/v1/pins",
          params: { chat_id: cleanChatId },
        });
        if (
          listRes &&
          (listRes.code === undefined || listRes.code === 0) &&
          Array.isArray(listRes.data?.items) &&
          listRes.data.items.some((item) => item?.message_id?.trim() === cleanMessageId)
        ) {
          return;
        }
      } catch {
        // Best-effort pin check: proceed cleanly to POST /open-apis/im/v1/pins if unsupported or lacking scope.
      }
    }
    try {
      await client.request({
        method: "POST",
        url: "/open-apis/im/v1/pins",
        data: { message_id: cleanMessageId },
      });
    } catch {
      // Optional best-effort pin: group policy or app scopes may disallow pinning.
    }
  }

  private async tryPutTopNotice(
    client: FeishuSdkClient,
    chatId: string,
    messageId: string,
  ): Promise<boolean> {
    if (typeof client.request !== "function" || !chatId.trim() || !messageId.trim()) {
      return false;
    }
    try {
      const res = await client.request<{ code?: number }>({
        method: "POST",
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/top_notice/put_top_notice`,
        data: {
          chat_top_notice: [
            {
              action_type: "1",
              message_id: messageId,
            },
          ],
        },
      });
      if (res?.code === undefined || res.code === 0) {
        this.topNoticeSyncedMessages.add(`${chatId}:${messageId}`);
        return true;
      }
      return false;
    } catch {
      // Optional best-effort group Top Notice: missing `im:chat.top_notice:write_only` scope (e.g. 99991672)
      // or group policy may disallow setting the sticky group Top Notice banner.
      return false;
    }
  }

  private async createAndSendDmCard(
    client: FeishuSdkClient,
    openId: string,
    card: CardKitV2Card,
  ): Promise<{ cardId: string; messageId: string }> {
    const createRes = await client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create Project Dashboard card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id;
    if (!cardId) {
      throw new Error("Feishu cardkit.v1.card.create returned no card_id");
    }

    const sendRes = (await client.im.message.create({
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: openId,
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    })) as { code?: number; msg?: string; data?: { message_id?: string } };
    if (sendRes.code !== undefined && sendRes.code !== 0) {
      throw new Error(
        `Failed to send Project Dashboard card in DM: ${sendRes.msg ?? String(sendRes.code)}`,
      );
    }
    return {
      cardId,
      messageId: sendRes.data?.message_id ?? "",
    };
  }

  private async createAndSendCard(
    client: FeishuSdkClient,
    chatId: string,
    card: CardKitV2Card,
  ): Promise<{ cardId: string; messageId: string }> {
    const createRes = await client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create Project Dashboard Card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id?.trim();
    if (!cardId) {
      throw new Error("CardKit create response missing card_id for Project Dashboard Card");
    }
    const sendRes = await client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    });
    if (sendRes.code !== undefined && sendRes.code !== 0) {
      throw new Error(
        `Failed to send Project Dashboard Card to "${chatId}": ${sendRes.msg ?? String(sendRes.code)}`,
      );
    }
    return {
      cardId,
      messageId: sendRes.data?.message_id ?? "",
    };
  }
}

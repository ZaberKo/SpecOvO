import type { ProjectConfig, WorkflowState } from "../../../storage/schemas.js";
import {
  resolveRequesterDisplayName,
  seedMemberNamesFromWorkflows,
} from "../../docs/member-names.js";
import type {
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2NonFormElement,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  buildLinearContainer,
  buildStandardIcon,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
} from "../schema-guard.js";
import {
  formatMarkdownBranchSummary,
  formatRoleOverrideTag,
  formatUtcMinuteTimestamp,
  getRiskTierBadge,
  getWorkflowStageBadge,
  isApprovalWorkflowStage,
  isTerminalWorkflowStage,
  resolveWorkflowReviewDocUrl,
  sortWorkflowsLatestFirst,
} from "../workflow-presentation.js";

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

export function isDashboardTab(value: unknown): value is DashboardTab {
  return value === "active" || value === "approval" || value === "history";
}

export function filterChangesByDashboardTab(
  tasks: readonly WorkflowState[],
  tab: DashboardTab,
): WorkflowState[] {
  const sorted = sortWorkflowsLatestFirst(tasks);
  if (tab === "approval") {
    return sorted.filter((t) => isApprovalWorkflowStage(t.stage));
  }
  if (tab === "history") {
    return sorted.filter((t) => isTerminalWorkflowStage(t.stage));
  }
  return sorted.filter((t) => !isTerminalWorkflowStage(t.stage));
}

export interface BuildProjectDashboardCardParams {
  readonly project: ProjectConfig;
  readonly tasks: readonly WorkflowState[];
  readonly tab: DashboardTab;
  readonly page: number;
  readonly webOrigin: string;
  readonly botName?: string;
  /** Optional direct URL to the project's full-screen Project Board Cloud Doc. */
  readonly boardDocUrl?: string;
  readonly pendingConfirm?: DashboardPendingConfirm;
  /** Optional pre-resolved `open_id -> displayName` map so raw `ou_...` IDs never render on cards. */
  readonly memberNames?: ReadonlyMap<string, string>;
}

function buildDashboardTopBar(params: {
  readonly projectLabel: string;
  readonly resolvedBoardDocUrl?: string;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const toolbarColumns: Array<{
    tag: "column";
    width: "auto";
    vertical_align: "center";
    elements: CardKitV2Element[];
  }> = [];

  if (params.resolvedBoardDocUrl) {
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
          behaviors: [{ type: "open_url", default_url: params.resolvedBoardDocUrl }],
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
                ...params.basePayload,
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
                ...params.basePayload,
                action: DASHBOARD_CARD_ACTIONS.REFRESH,
              },
            },
          ],
        },
      ],
    },
  );

  return {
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
            content: `**${escapeCardMarkdownText(params.projectLabel)}**`,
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
  };
}

function buildDashboardTabBar(params: {
  readonly projectName: string;
  readonly tab: DashboardTab;
  readonly activeCount: number;
  readonly approvalCount: number;
  readonly historyCount: number;
}): CardKitV2Element {
  const specs: ReadonlyArray<{
    readonly id: string;
    readonly tabKey: DashboardTab;
    readonly label: string;
  }> = [
    { id: "tab_active", tabKey: "active", label: `Active · ${params.activeCount}` },
    { id: "tab_appr", tabKey: "approval", label: `Review · ${params.approvalCount}` },
    { id: "tab_hist", tabKey: "history", label: `History · ${params.historyCount}` },
  ];

  return {
    tag: "column_set",
    element_id: "dsh_tabs",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: specs.map((spec) => ({
      tag: "column" as const,
      width: "auto" as const,
      elements: [
        {
          tag: "button" as const,
          element_id: spec.id,
          type: params.tab === spec.tabKey ? ("primary" as const) : ("default" as const),
          size: "tiny" as const,
          text: { tag: "plain_text" as const, content: spec.label },
          behaviors: [
            {
              type: "callback" as const,
              value: {
                projectId: params.projectName,
                action: DASHBOARD_CARD_ACTIONS.SET_TAB,
                tab: spec.tabKey,
                page: 1,
              },
            },
          ],
        },
      ],
    })),
  };
}

function buildDashboardWorkflowRow(params: {
  readonly task: WorkflowState;
  readonly idx: number;
  readonly webOrigin: string;
  readonly basePayload: Record<string, unknown>;
  readonly pendingConfirm?: DashboardPendingConfirm;
  readonly memberNames?: ReadonlyMap<string, string>;
}): CardKitV2Element {
  const { task, idx, webOrigin, basePayload, pendingConfirm, memberNames } = params;
  const slugText = escapeCardMarkdownText(task.slug);
  const distinctTitle =
    task.title?.trim() && task.title.trim() !== task.slug
      ? escapeCardMarkdownText(task.title.trim())
      : "";
  const stageMeta = getWorkflowStageBadge(task.stage);
  const roundSuffix =
    isApprovalWorkflowStage(task.stage) && task.revisionRound > 0
      ? ` R${task.revisionRound}`
      : "";
  const riskMeta = getRiskTierBadge(task.riskTier);
  const requester = escapeCardMarkdownText(
    resolveRequesterDisplayName(task, memberNames),
  );
  const updated = formatUtcMinuteTimestamp(task.updatedAt);

  const overrideTags = [
    formatRoleOverrideTag("Coder", task.coder),
    formatRoleOverrideTag("Reviewer", task.reviewer),
  ].filter((tag): tag is string => Boolean(tag));
  const overrideSuffix =
    overrideTags.length > 0
      ? `\nOverride: \`${escapeCardMarkdownText(overrideTags.join(", "))}\``
      : "";

  const headline = distinctTitle ? `**${distinctTitle}**` : `**\`${slugText}\`**`;
  const metaLine = `${formatMarkdownBranchSummary(task)} · ${requester} · ${updated}${overrideSuffix}`;

  const stageTag = formatMarkdownTextTag(
    `${stageMeta.label}${roundSuffix}`,
    stageMeta.color,
  );
  const riskTag = riskMeta
    ? formatMarkdownTextTag(riskMeta.label, riskMeta.color)
    : undefined;
  const statusPills = riskTag ? `${stageTag} ${riskTag}` : stageTag;

  const rowElements: CardKitV2NonFormElement[] = [
    {
      tag: "column_set",
      element_id: `itm_${idx}_hdr`,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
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
      ],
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
  const docUrl = resolveWorkflowReviewDocUrl(task, webOrigin);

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
    if (!isTerminalWorkflowStage(task.stage) && task.stage !== "merging") {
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

  return buildLinearContainer({
    elementId: `itm_${idx}_box`,
    padding: "8px 12px 8px 12px",
    borderColor:
      isConfirmingAbandon || isConfirmingRevert
        ? "red"
        : task.stage === "blocked"
          ? "red"
          : isApprovalWorkflowStage(task.stage)
            ? "orange"
            : "grey",
    elements: rowElements,
  });
}

function buildDashboardPagerRow(params: {
  readonly projectName: string;
  readonly tab: DashboardTab;
  readonly safePage: number;
  readonly totalPages: number;
}): CardKitV2Element {
  return {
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
            disabled: params.safePage <= 1,
            text: { tag: "plain_text", content: "← Prev" },
            behaviors: [
              {
                type: "callback",
                value: {
                  projectId: params.projectName,
                  action: DASHBOARD_CARD_ACTIONS.SET_PAGE,
                  tab: params.tab,
                  page: Math.max(1, params.safePage - 1),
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
            content: `Page **${params.safePage}** / ${params.totalPages}`,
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
            disabled: params.safePage >= params.totalPages,
            text: { tag: "plain_text", content: "Next →" },
            behaviors: [
              {
                type: "callback",
                value: {
                  projectId: params.projectName,
                  action: DASHBOARD_CARD_ACTIONS.SET_PAGE,
                  tab: params.tab,
                  page: Math.min(params.totalPages, params.safePage + 1),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Builds a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * **Project Workflows Dashboard Card**.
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
  const effectiveMemberNames = seedMemberNamesFromWorkflows(tasks, params.memberNames);

  const currentList =
    tab === "approval" ? approvalTasks : tab === "history" ? historyTasks : activeTasks;
  const totalPages = Math.max(1, Math.ceil(currentList.length / DASHBOARD_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, Math.floor(params.page)), totalPages);
  const startIdx = (safePage - 1) * DASHBOARD_PAGE_SIZE;
  const pageItems = currentList.slice(startIdx, startIdx + DASHBOARD_PAGE_SIZE);

  const basePayload = {
    projectId: project.name,
    tab,
    page: safePage,
  };

  const elements: CardKitV2Element[] = [
    buildDashboardTopBar({
      projectLabel,
      resolvedBoardDocUrl,
      basePayload,
    }),
    buildDashboardTabBar({
      projectName: project.name,
      tab,
      activeCount: activeTasks.length,
      approvalCount: approvalTasks.length,
      historyCount: historyTasks.length,
    }),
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
      elements.push(
        buildDashboardWorkflowRow({
          task: pageItems[idx]!,
          idx,
          webOrigin,
          basePayload,
          pendingConfirm,
          memberNames: effectiveMemberNames,
        }),
      );
    }
  }

  if (totalPages > 1) {
    elements.push(
      buildDashboardPagerRow({
        projectName: project.name,
        tab,
        safePage,
        totalPages,
      }),
    );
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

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
  resolveFeishuWebOrigin,
  type CardKitV2Button,
  type CardKitV2Card,
  type CardKitV2Element,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
} from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
  sanitizeCardUrl,
} from "./schema-guard.js";

export const DASHBOARD_CARD_ACTIONS = {
  SET_TAB: "dash.tab",
  SET_PAGE: "dash.page",
  REFRESH: "dash.refresh",
  OPEN_CONFIG: "dash.open_config",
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

function stageLabel(stage: WorkflowStage): string {
  switch (stage) {
    case "initializing":
      return "Initializing";
    case "intake":
      return "Spec Intake";
    case "plan_review":
      return "Gate-1 Review";
    case "coding":
      return "Coding";
    case "verifying":
      return "Verifying";
    case "outcome_review":
      return "Gate-2 Review";
    case "merging":
      return "Merging";
    case "merged":
      return "Merged";
    case "abandoned":
      return "Abandoned";
    case "reverted":
      return "Reverted";
    case "blocked":
      return "Blocked";
  }
}

function riskIcon(riskTier: WorkflowState["riskTier"]): string {
  switch (riskTier) {
    case "green":
      return "🟢";
    case "yellow":
      return "🟡";
    case "red":
      return "🔴";
    default:
      return "";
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
    (task.stage === "outcome_review" ? task.gate2DocToken : undefined) ??
    (task.stage === "plan_review" ? task.gate1DocToken : undefined) ??
    task.reviewDocToken ??
    task.gate2DocToken ??
    task.gate1DocToken;
  if (!token?.trim()) {
    return undefined;
  }
  return sanitizeCardUrl(`${webOrigin}/docx/${token.trim()}`);
}

export function filterChangesByDashboardTab(
  tasks: readonly WorkflowState[],
  tab: DashboardTab,
): WorkflowState[] {
  const sorted = [...tasks].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug),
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
  readonly project: ProjectConfig;
  readonly tasks: readonly WorkflowState[];
  readonly tab: DashboardTab;
  readonly page: number;
  readonly webOrigin: string;
  readonly botName?: string;
  readonly pendingConfirm?: DashboardPendingConfirm;
}

/**
 * Builds a polished CardKit JSON 2.0 (`"schema": "2.0"`) **Project Changes Dashboard Card**
 * replacing Feishu Bitable `Changes Flow Table`:
 * - Filter tabs (`Active`, `Awaiting Approval`, `History`) with live counts
 * - 5-item pagination
 * - Crisp per-change cards with stage badge, risk tier, requester, active thread overrides,
 *   native Review Cloud Doc link, `Maintainer`-only `[ Send Approval Card ]`, confirmed `[ Abandon ]`,
 *   and `Maintainer`-only 2-step confirmed paired `git revert` (`[ Revert ]` -> `[ Confirm Revert ]`)
 * - `[ Project Config ]` shortcut button
 * - Strictly validated via `assertValidCardV2Schema` (`element_id <= 20` chars).
 */
export function buildProjectDashboardCard(
  params: BuildProjectDashboardCardParams,
): CardKitV2Card {
  const { project, tasks, tab, webOrigin, pendingConfirm } = params;
  const projectLabel = project.name?.trim() || project.id;
  const botMention = params.botName?.trim() ? `@${params.botName.trim()}` : "@<bot-name>";

  const activeTasks = filterChangesByDashboardTab(tasks, "active");
  const approvalTasks = filterChangesByDashboardTab(tasks, "approval");
  const historyTasks = filterChangesByDashboardTab(tasks, "history");

  const currentList =
    tab === "approval" ? approvalTasks : tab === "history" ? historyTasks : activeTasks;
  const totalPages = Math.max(1, Math.ceil(currentList.length / DASHBOARD_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, Math.floor(params.page)), totalPages);
  const startIdx = (safePage - 1) * DASHBOARD_PAGE_SIZE;
  const pageItems = currentList.slice(startIdx, startIdx + DASHBOARD_PAGE_SIZE);

  const basePayload = {
    projectId: project.id,
    tab,
    page: safePage,
  };

  const elements: CardKitV2Element[] = [
    // Filter tabs + Project Config & Refresh controls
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
              size: "small",
              text: { tag: "plain_text", content: `Active (${activeTasks.length})` },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.id,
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
              size: "small",
              text: { tag: "plain_text", content: `Awaiting Approval (${approvalTasks.length})` },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.id,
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
              size: "small",
              text: { tag: "plain_text", content: `History (${historyTasks.length})` },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    projectId: project.id,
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
    {
      tag: "column_set",
      element_id: "dsh_tools",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "btn_proj_cfg",
              type: "default",
              size: "tiny",
              text: { tag: "plain_text", content: "Project Config" },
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
          elements: [
            {
              tag: "button",
              element_id: "btn_dsh_ref",
              type: "text",
              size: "tiny",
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
      ],
    },
    { tag: "hr", element_id: "dsh_hr_top" },
  ];

  if (pageItems.length === 0) {
    const emptyCopy =
      tab === "approval"
        ? "All clear — no workflows are awaiting Gate-1 or Gate-2 approval."
        : tab === "history"
          ? "No merged, abandoned, or reverted workflows yet."
          : project.initialized
            ? `No active workflows right now. Mention \`${escapeCardMarkdownText(botMention)}\` in this group to propose a feature or report a bug.`
            : `Project awaits baseline Spec initialization. A **Project Maintainer** can mention \`${escapeCardMarkdownText(botMention)}\` to start onboarding.`;
    elements.push({
      tag: "markdown",
      element_id: "dsh_empty",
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
      const risk = riskIcon(task.riskTier);
      const stageText = stageLabel(task.stage);
      const requester = escapeCardMarkdownText(task.requesterName?.trim() || task.requesterId);
      const updated = formatCompactTimestamp(task.updatedAt);

      const overrideTags = [
        formatRoleOverrideTag("Coder", task.coder),
        formatRoleOverrideTag("Reviewer", task.reviewer),
      ].filter((tag): tag is string => Boolean(tag));
      const overrideSuffix =
        overrideTags.length > 0
          ? ` · Override: \`${escapeCardMarkdownText(overrideTags.join(", "))}\``
          : "";
      const roundSuffix =
        APPROVAL_STAGES.has(task.stage) && task.revisionRound > 0
          ? ` (R${task.revisionRound})`
          : "";

      const headline = distinctTitle
        ? `${risk ? `${risk} ` : ""}**${distinctTitle}**  \`${slugText}\` · **${stageText}${roundSuffix}**`
        : `${risk ? `${risk} ` : ""}\`${slugText}\` · **${stageText}${roundSuffix}**`;
      const metaLine = `Requester: ${requester} · Updated ${updated}${overrideSuffix}`;

      elements.push({
        tag: "markdown",
        element_id: `itm_${idx}_md`,
        content: headline,
      });
      elements.push({
        tag: "markdown",
        element_id: `itm_${idx}_meta`,
        text_size: "notation",
        content: metaLine,
      });

      const isConfirmingAbandon =
        pendingConfirm?.kind === "abandon" && pendingConfirm.slug === task.slug;
      const isConfirmingRevert =
        pendingConfirm?.kind === "revert" && pendingConfirm.slug === task.slug;

      const rowButtons: CardKitV2Button[] = [];
      const docUrl = resolveReviewDocUrl(task, webOrigin);

      if (isConfirmingAbandon) {
        elements.push({
          tag: "markdown",
          element_id: `itm_${idx}_warn`,
          text_size: "notation",
          content: `⚠️ Confirm abandoning \`${slugText}\`? Active subagents will stop and task worktrees will be removed.`,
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
        elements.push({
          tag: "markdown",
          element_id: `itm_${idx}_warn`,
          text_size: "notation",
          content: `⚠️ Confirm paired \`git revert\` for \`${slugText}\`? Reverts both Spec and Code commits non-destructively (aborts safely on conflict).`,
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
            text: { tag: "plain_text", content: "Review Doc" },
            behaviors: [{ type: "open_url", default_url: docUrl }],
          });
        }
        if (APPROVAL_STAGES.has(task.stage)) {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_appr`,
            type: "primary",
            size: "tiny",
            text: { tag: "plain_text", content: "Send Approval Card" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: DASHBOARD_CARD_ACTIONS.SEND_APPROVAL,
                  taskSlug: task.slug,
                },
              },
            ],
          });
        }
        if (!TERMINAL_STAGES.has(task.stage) && task.stage !== "merging") {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_abnd`,
            type: "danger_text",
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
        if (task.stage === "merged" && task.specCommitSha) {
          rowButtons.push({
            tag: "button",
            element_id: `itm_${idx}_rev`,
            type: "danger_text",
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
        elements.push({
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

      if (idx < pageItems.length - 1) {
        elements.push({ tag: "hr", element_id: `itm_${idx}_hr` });
      }
    }
  }

  // Pagination footer when more than 1 page
  if (totalPages > 1) {
    elements.push(
      { tag: "hr", element_id: "dsh_hr_pg" },
      {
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
                      projectId: project.id,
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
                      projectId: project.id,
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
      },
    );
  }

  elements.push({
    tag: "markdown",
    element_id: "dsh_note",
    text_size: "notation",
    content: `Approvals settle via anti-rubber-stamp **Maintainer DM cards** · Ask ${escapeCardMarkdownText(botMention)} naturally anytime to reopen this dashboard`,
  });

  const subtitle = `Branch: ${project.baseBranch} · ${activeTasks.length} active · ${approvalTasks.length} awaiting approval · ${historyTasks.length} history`;

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `Project Dashboard · ${projectLabel} (${activeTasks.length} active, ${approvalTasks.length} awaiting approval)`,
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: `Project Dashboard · ${projectLabel}`,
      },
      subtitle: {
        tag: "plain_text",
        content: subtitle,
      },
      template: approvalTasks.length > 0 ? "orange" : "blue",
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
  readonly onOpenProjectConfig?: (
    projectId: string,
    chatId?: string,
    operatorId?: string,
  ) => void | Promise<void>;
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
    readonly specCommitSha: string;
    readonly codeCommitSha?: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly reason?: string;
    readonly revertSpecCommitSha?: string;
    readonly revertCodeCommitSha?: string;
  }>;
}

const CARDKIT_SEQUENCE_EPOCH_MS = 1_700_000_000_000;

/**
 * Controller for the auto-maintained pinned **Project Dashboard Card**
 * (`dashboardCardId` / `dashboardMessageId` persisted in `projects/<id>/project.jsonc`)
 * and on-demand group/DM Dashboard cards, with deterministic `operator.open_id` RBAC.
 */
export class ProjectDashboardController {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly nowFn: () => number;
  private readonly onOpenProjectConfig?: ProjectDashboardControllerOptions["onOpenProjectConfig"];
  private readonly onSendApprovalCard?: ProjectDashboardControllerOptions["onSendApprovalCard"];
  private readonly onAbandonTask?: ProjectDashboardControllerOptions["onAbandonTask"];
  private readonly onPairedRevert?: ProjectDashboardControllerOptions["onPairedRevert"];

  private readonly cardSequences = new Map<string, number>();
  private readonly pinnedViewState = new Map<string, { tab: DashboardTab; page: number }>();

  public constructor(options: ProjectDashboardControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.nowFn = options.now ?? (() => Date.now());
    this.onOpenProjectConfig = options.onOpenProjectConfig;
    this.onSendApprovalCard = options.onSendApprovalCard;
    this.onAbandonTask = options.onAbandonTask;
    this.onPairedRevert = options.onPairedRevert;
  }

  public buildCard(
    projectId: string,
    options?: {
      tab?: DashboardTab;
      page?: number;
      pendingConfirm?: DashboardPendingConfirm;
    },
  ): CardKitV2Card {
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    return buildProjectDashboardCard({
      project,
      tasks,
      tab: options?.tab ?? "active",
      page: options?.page ?? 1,
      webOrigin,
      ...(botName ? { botName } : {}),
      ...(options?.pendingConfirm ? { pendingConfirm: options.pendingConfirm } : {}),
    });
  }

  /**
   * Idempotently ensures the bound project group has 1 pinned Project Changes Dashboard Card,
   * persisting `dashboardCardId` and `dashboardMessageId` into `projects/<id>/project.jsonc`.
   */
  public async ensureProjectDashboard(
    projectId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const project = this.store.readProjectConfig(projectId);
    if (project.dashboardCardId && project.dashboardMessageId) {
      await this.refreshProjectDashboard(projectId);
      return {
        cardId: project.dashboardCardId,
        messageId: project.dashboardMessageId,
      };
    }

    const card = this.buildCard(projectId, { tab: "active", page: 1 });
    const client = this.getClient(projectId);
    const created = await this.createAndSendCard(client, project.chatId, card);

    this.cardSequences.set(created.cardId, 1);
    this.pinnedViewState.set(projectId, { tab: "active", page: 1 });

    this.store.updateProjectConfig(projectId, (current) => ({
      ...current,
      dashboardCardId: created.cardId,
      dashboardMessageId: created.messageId,
    }));

    // Best-effort pin in the Feishu group (never fails project bind if pin scope is unavailable).
    if (created.messageId) {
      await this.tryPinMessage(client, created.messageId);
    }

    return created;
  }

  /**
   * Updates the project's pinned Project Changes Dashboard Card in-place via `cardkit.v1.card.update`.
   */
  public async refreshProjectDashboard(projectId: string): Promise<void> {
    const project = this.store.getProject(projectId);
    if (!project) {
      return;
    }
    if (!project.dashboardCardId) {
      await this.ensureProjectDashboard(projectId);
      return;
    }

    const view = this.pinnedViewState.get(projectId) ?? { tab: "active", page: 1 };
    const card = this.buildCard(projectId, view);
    const client = this.getClient(projectId);
    const nextSeq = this.allocateNextSequence(project.dashboardCardId);

    const res = await client.cardkit.v1.card.update({
      path: { card_id: project.dashboardCardId },
      data: {
        card: {
          type: "card_json",
          data: JSON.stringify(card),
        },
        sequence: nextSeq,
        uuid: `dsh_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      },
    });
    if (res.code !== undefined && res.code !== 0) {
      throw new Error(
        `Failed to update pinned Project Dashboard card "${project.dashboardCardId}": ${res.msg ?? String(res.code)}`,
      );
    }
  }

  /**
   * Posts a fresh on-demand interactive Project Dashboard Card to the bound project group.
   */
  public async sendDashboardCardToGroup(
    projectId: string,
    replyToMessageId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const project = this.store.readProjectConfig(projectId);
    const card = this.buildCard(projectId, { tab: "active", page: 1 });
    const client = this.getClient(projectId);
    if (replyToMessageId?.trim()) {
      return this.createAndReplyCard(client, replyToMessageId.trim(), card);
    }
    return this.createAndSendCard(client, project.chatId, card);
  }

  /**
   * Sends a fresh interactive Project Dashboard Card in a DM to `recipientOpenId`.
   */
  public async sendDashboardCardDm(
    projectId: string,
    recipientOpenId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const cleanId = recipientOpenId.trim();
    const card = this.buildCard(projectId, { tab: "active", page: 1 });
    const client = this.getClient(projectId);
    return this.createAndSendDmCard(client, cleanId, card);
  }

  /**
   * Handles all `dash.*` `card.action.trigger` callbacks with strict `operator.open_id` RBAC.
   */
  public async handleCardAction(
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

    // 1. Read-only navigation (available to any group member)
    if (action === DASHBOARD_CARD_ACTIONS.SET_TAB || action === DASHBOARD_CARD_ACTIONS.SET_PAGE) {
      recordPinnedView(tab, page);
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.REFRESH) {
      recordPinnedView(tab, page);
      return {
        toast: { type: "info", content: "Dashboard refreshed." },
        card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.CANCEL_CONFIRM) {
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
      };
    }

    // 2. `[ Project Config ]` shortcut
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
      await this.onOpenProjectConfig(projectId, sourceChatId, operatorId);
      const isDmContext = sourceChatId !== project.chatId;
      return {
        toast: {
          type: "info",
          content: isDmContext
            ? "Sent Project Config Card to your DM."
            : "Posted Project Config Card in chat.",
        },
      };
    }

    // 3. `Maintainer`-only `[ Send Approval Card ]`
    if (action === DASHBOARD_CARD_ACTIONS.SEND_APPROVAL) {
      if (!this.isAuthorizedMaintainer(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only Project Maintainers may request approval cards.",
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
            content: `Sent ${res.gate === "gate_1" ? "Gate-1" : "Gate-2"} (Round ${res.round}) approval card to your DM.`,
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

    // 4. Requester or Maintainer `[ Abandon ]` (2-step in-card confirmation)
    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON) {
      const task = this.store.getWorkflowState(projectId, taskSlug);
      if (!task) {
        return {
          toast: { type: "error", content: `Workflow "${taskSlug}" was not found.` },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
      if (!this.isRequesterOrMaintainer(project, task, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only the requester or a Project Maintainer may abandon this workflow.",
          },
        };
      }
      if (TERMINAL_STAGES.has(task.stage) || task.stage === "merging") {
        return {
          toast: {
            type: "warning",
            content: `Workflow "${taskSlug}" is already ${stageLabel(task.stage)} and cannot be abandoned.`,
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
      if (!this.isRequesterOrMaintainer(project, task, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only the requester or a Project Maintainer may abandon this workflow.",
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
        return {
          toast: { type: "success", content: `Abandoned workflow "${taskSlug}".` },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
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

    // 5. `Maintainer`-only 2-step confirmed paired `git revert`
    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_REVERT) {
      if (!this.isAuthorizedMaintainer(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only Project Maintainers may revert merged changes.",
          },
        };
      }
      const task = this.store.getWorkflowState(projectId, taskSlug);
      if (!task || task.stage !== "merged" || !task.specCommitSha) {
        return {
          toast: {
            type: "warning",
            content: `Change "${taskSlug}" is not eligible for paired revert.`,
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
      if (!this.isAuthorizedMaintainer(project, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only Project Maintainers may revert merged changes.",
          },
        };
      }
      const task = this.store.getWorkflowState(projectId, taskSlug);
      if (!task || task.stage !== "merged" || !task.specCommitSha) {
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
          toast: { type: "warning", content: "Paired revert handler is not wired." },
        };
      }
      try {
        const res = await this.onPairedRevert({
          projectId,
          taskSlug,
          operatorId,
          specCommitSha: task.specCommitSha,
          ...(task.codeCommitSha ? { codeCommitSha: task.codeCommitSha } : {}),
        });
        if (!res.ok) {
          return {
            toast: {
              type: "error",
              content: res.reason
                ? sanitizeFeishuErrorMessage(res.reason)
                : `Paired revert failed for "${taskSlug}".`,
            },
            card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
          };
        }
        return {
          toast: {
            type: "success",
            content: `Paired Spec + Code revert completed for "${taskSlug}".`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      } catch (error) {
        return {
          toast: {
            type: "error",
            content: `Paired revert failed: ${sanitizeFeishuErrorMessage(error)}`,
          },
          card: { type: "raw", data: this.buildCard(projectId, { tab, page }) },
        };
      }
    }

    return {
      toast: { type: "warning", content: "Unrecognized dashboard card action." },
    };
  }

  private isAuthorizedMaintainer(project: ProjectConfig, operatorId: string): boolean {
    if (!operatorId) {
      return false;
    }
    if (isVerifiedMaintainer(project, operatorId)) {
      return true;
    }
    if (!project.initialized) {
      try {
        return this.store
          .readFeishuConfig()
          .globalAdmins.some((id) => id.trim() === operatorId);
      } catch {
        return false;
      }
    }
    return false;
  }

  private isAuthorizedProjectMember(project: ProjectConfig, operatorId: string): boolean {
    if (!operatorId) {
      return false;
    }
    if (this.isAuthorizedMaintainer(project, operatorId)) {
      return true;
    }
    return Array.isArray(project.members) && project.members.includes(operatorId);
  }

  private isRequesterOrMaintainer(
    project: ProjectConfig,
    task: WorkflowState,
    operatorId: string,
  ): boolean {
    if (!operatorId) {
      return false;
    }
    return task.requesterId === operatorId || this.isAuthorizedMaintainer(project, operatorId);
  }

  /**
   * Allocates a restart-safe, strictly increasing positive signed 32-bit integer
   * `sequence` for Feishu `cardkit.v1.card.update` (wall-clock seconds since Nov 2023
   * combined with an in-memory high-water mark for sub-second updates).
   */
  private allocateNextSequence(cardId: string): number {
    const wallSeq = Math.max(2, Math.floor((this.nowFn() - CARDKIT_SEQUENCE_EPOCH_MS) / 1000));
    const prev = this.cardSequences.get(cardId) ?? 0;
    const next = Math.max(prev + 1, wallSeq);
    this.cardSequences.set(cardId, next);
    return next;
  }

  private resolveWebOrigin(): string {
    try {
      return resolveFeishuWebOrigin(this.store.readFeishuConfig());
    } catch {
      return "https://feishu.cn";
    }
  }

  private async tryPinMessage(client: FeishuSdkClient, messageId: string): Promise<void> {
    if (typeof client.request !== "function") {
      return;
    }
    try {
      await client.request({
        method: "POST",
        url: "/open-apis/im/v1/pins",
        data: { message_id: messageId },
      });
    } catch {
      // Optional best-effort pin: group policy or app scopes may disallow pinning.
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

  private async createAndReplyCard(
    client: FeishuSdkClient,
    replyToMessageId: string,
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
    const replyRes = await client.im.message.reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: "interactive",
        reply_in_thread: true,
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    });
    if (replyRes.code !== undefined && replyRes.code !== 0) {
      throw new Error(
        `Failed to reply with Project Dashboard Card: ${replyRes.msg ?? String(replyRes.code)}`,
      );
    }
    return {
      cardId,
      messageId: replyRes.data?.message_id ?? "",
    };
  }
}

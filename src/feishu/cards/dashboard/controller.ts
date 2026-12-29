import type { ProjectConfig } from "../../../storage/schemas.js";
import type { SpecovoStore } from "../../../storage/store.js";
import { FeishuChatMemberNameCache } from "../../docs/member-names.js";
import { ProjectBoardDocSynchronizer } from "../../docs/project-board-doc.js";
import { isAuthorizedProjectMember } from "../../rbac.js";
import { sanitizeFeishuErrorMessage } from "../../safe-error.js";
import {
  resolveFeishuWebOrigin,
  type CardKitV2Card,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
} from "../../types.js";
import {
  computeRehydratedCardSequence,
  createAndSendCard,
  isDeletedOrInvalidCardError,
  tryPinMessage,
  tryPutTopNotice,
} from "../card-transport.js";
import { updateCardKitWithSequenceRetry } from "../schema-guard.js";
import {
  getWorkflowStageLabel,
  isTerminalWorkflowStage,
} from "../workflow-presentation.js";
import {
  buildProjectDashboardCard,
  DASHBOARD_CARD_ACTIONS,
  isDashboardTab,
  type DashboardPendingConfirm,
  type DashboardTab,
} from "./view.js";

export const DEFAULT_OPEN_CONFIG_CALLBACK_BUDGET_MS = 1_500;

export interface ProjectDashboardControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly now?: () => number;
  /** Optional custom Project Board Cloud Doc synchronizer (auto-created when omitted). */
  readonly boardDocSync?: ProjectBoardDocSynchronizer;
  /** Set `false` to skip automatic Project Board Cloud Doc & `chat_tab` syncing. Default: `true`. */
  readonly enableBoardDocSync?: boolean;
  /** Soft callback budget (ms) for `dash.open_config` before returning inside Feishu's 3s deadline. Default: `1500`. */
  readonly openConfigCallbackBudgetMs?: number;
  readonly onBackgroundError?: (projectId: string, error: unknown) => void;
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
  private readonly openConfigCallbackBudgetMs: number;
  private readonly onBackgroundError?: ProjectDashboardControllerOptions["onBackgroundError"];
  private readonly onOpenProjectConfig?: ProjectDashboardControllerOptions["onOpenProjectConfig"];
  private readonly onSendApprovalCard?: ProjectDashboardControllerOptions["onSendApprovalCard"];
  private readonly onAbandonTask?: ProjectDashboardControllerOptions["onAbandonTask"];
  private readonly onPairedRevert?: ProjectDashboardControllerOptions["onPairedRevert"];

  private readonly cardSequences = new Map<string, number>();
  private readonly pinnedViewState = new Map<string, { tab: DashboardTab; page: number }>();
  private readonly topNoticeSyncedMessages = new Set<string>();
  private readonly memberNameCache: FeishuChatMemberNameCache;

  public constructor(options: ProjectDashboardControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.nowFn = options.now ?? (() => Date.now());
    this.memberNameCache =
      typeof options.boardDocSync?.getMemberNameCache === "function"
        ? options.boardDocSync.getMemberNameCache()
        : new FeishuChatMemberNameCache();
    this.boardDocSync =
      options.enableBoardDocSync === false
        ? undefined
        : (options.boardDocSync ??
          new ProjectBoardDocSynchronizer({
            store: options.store,
            getClient: options.getClient,
            ...(options.getBotName ? { getBotName: options.getBotName } : {}),
            nowIso: () => new Date(this.nowFn()).toISOString(),
            memberNameCache: this.memberNameCache,
          }));
    this.openConfigCallbackBudgetMs = Math.max(
      1,
      options.openConfigCallbackBudgetMs ?? DEFAULT_OPEN_CONFIG_CALLBACK_BUDGET_MS,
    );
    this.onBackgroundError = options.onBackgroundError;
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
      memberNames?: ReadonlyMap<string, string>;
    },
  ): CardKitV2Card {
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    const boardDocUrl =
      options?.boardDocUrl ?? this.boardDocSync?.getBoardDocUrl(projectId);
    const memberNames =
      options?.memberNames ?? this.memberNameCache.getCachedNames(project.chatId);
    return buildProjectDashboardCard({
      project,
      tasks,
      tab: options?.tab ?? "active",
      page: options?.page ?? 1,
      webOrigin,
      ...(botName ? { botName } : {}),
      ...(boardDocUrl ? { boardDocUrl } : {}),
      ...(options?.pendingConfirm ? { pendingConfirm: options.pendingConfirm } : {}),
      ...(memberNames ? { memberNames } : {}),
    });
  }

  private async resolveMemberNames(
    projectId: string,
    timeoutMs?: number,
  ): Promise<ReadonlyMap<string, string>> {
    const project = this.store.getProject(projectId);
    if (!project) {
      return new Map();
    }
    const tasks = this.store.listWorkflows(projectId);
    let client: FeishuSdkClient | undefined;
    try {
      client = this.getClient(projectId);
    } catch {
      client = undefined;
    }
    const lookupPromise = this.memberNameCache.resolveForWorkflows({
      chatId: project.chatId,
      tasks,
      ...(client ? { client } : {}),
    });
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return lookupPromise;
    }
    return Promise.race([
      lookupPromise,
      new Promise<ReadonlyMap<string, string>>((resolve) => {
        const timer = setTimeout(() => resolve(new Map()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  public async ensureProjectDashboard(
    projectId: string,
  ): Promise<{ cardId: string; messageId: string; boardDocUrl?: string }> {
    const boardUrl = await this.trySyncBoardDoc(projectId);
    await this.resolveMemberNames(projectId);
    const project = this.store.readProjectConfig(projectId);
    if (project.dashboardCardId && project.dashboardMessageId) {
      return this.updateOrHealPinnedDashboard(projectId, boardUrl);
    }
    return this.createAndPinFreshDashboard(projectId, boardUrl);
  }

  public async refreshProjectDashboard(projectId: string): Promise<void> {
    const project = this.store.getProject(projectId);
    if (!project) {
      return;
    }
    const boardUrl = await this.trySyncBoardDoc(projectId);
    await this.resolveMemberNames(projectId);
    await this.updateOrHealPinnedDashboard(projectId, boardUrl);
  }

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

  public async sendDashboardCardDm(
    projectId: string,
    recipientOpenId: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const cleanId = recipientOpenId.trim();
    const boardUrl = await this.trySyncBoardDoc(projectId);
    const memberNames = await this.resolveMemberNames(projectId);
    const card = this.buildCard(projectId, {
      tab: "active",
      page: 1,
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
      memberNames,
    });
    const client = this.getClient(projectId);
    return createAndSendCard({
      client,
      receiveIdType: "open_id",
      receiveId: cleanId,
      card,
      cardLabel: "Project Dashboard card",
    });
  }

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
      const memberNames = await this.resolveMemberNames(projectId);
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page, memberNames }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.REFRESH) {
      recordPinnedView(tab, page);
      const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(projectId);
      const memberNames = await this.resolveMemberNames(projectId);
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
            memberNames,
          }),
        },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.CANCEL_CONFIRM) {
      const memberNames = await this.resolveMemberNames(projectId);
      return {
        card: { type: "raw", data: this.buildCard(projectId, { tab, page, memberNames }) },
      };
    }

    if (action === DASHBOARD_CARD_ACTIONS.OPEN_CONFIG) {
      return this.handleOpenConfigAction(project, operatorId, event);
    }

    if (action === DASHBOARD_CARD_ACTIONS.SEND_APPROVAL) {
      return this.handleLegacySendApprovalAction(project, operatorId, taskSlug, tab, page);
    }

    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON) {
      return this.handleBeginAbandonAction(project, operatorId, taskSlug, tab, page);
    }

    if (action === DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON) {
      return this.handleConfirmAbandonAction(project, operatorId, taskSlug, tab, page);
    }

    if (action === DASHBOARD_CARD_ACTIONS.BEGIN_REVERT) {
      return this.handleBeginRevertAction(project, operatorId, taskSlug, tab, page);
    }

    if (action === DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT) {
      return this.handleConfirmRevertAction(project, operatorId, taskSlug, tab, page);
    }

    return {
      toast: { type: "warning", content: "Unrecognized dashboard card action." },
    };
  }

  private async handleOpenConfigAction(
    project: ProjectConfig,
    operatorId: string,
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    if (!this.checkProjectMember(project, operatorId)) {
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
    const successToast: FeishuCardActionResponse = {
      toast: {
        type: "info",
        content: isDmContext
          ? "Sent Project Config Card to your DM."
          : "Sent Project Config Card to bottom of chat (only visible to you).",
      },
    };

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const openOutcomePromise = Promise.resolve()
      .then(() =>
        this.onOpenProjectConfig!(project.name, sourceChatId, operatorId, undefined),
      )
      .then(
        () => ({ kind: "ok" as const }),
        (error: unknown) => {
          if (timedOut) {
            this.onBackgroundError?.(project.name, error);
          }
          return { kind: "error" as const, error };
        },
      );

    try {
      const budgetOutcome = await Promise.race([
        openOutcomePromise,
        new Promise<{ readonly kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve({ kind: "timeout" });
          }, this.openConfigCallbackBudgetMs);
          timer.unref?.();
        }),
      ]);

      if (budgetOutcome.kind === "error") {
        return {
          toast: {
            type: "error",
            content: `Failed to open Project Config: ${sanitizeFeishuErrorMessage(budgetOutcome.error)}`,
          },
        };
      }
      return successToast;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async handleLegacySendApprovalAction(
    project: ProjectConfig,
    operatorId: string,
    taskSlug: string,
    tab: DashboardTab,
    page: number,
  ): Promise<FeishuCardActionResponse> {
    if (!this.checkProjectMember(project, operatorId)) {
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
      const res = await this.onSendApprovalCard(project.name, taskSlug, operatorId);
      const memberNames = await this.resolveMemberNames(project.name);
      if (!res.ok) {
        return {
          toast: { type: "error", content: sanitizeFeishuErrorMessage(res.reason) },
          card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
        };
      }
      return {
        toast: {
          type: "success",
          content: `Dispatched ${res.gate === "gate_1" ? "Plan" : "Acceptance"} (Round ${res.round}) approval card.`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    } catch (error) {
      const memberNames = await this.resolveMemberNames(project.name);
      return {
        toast: {
          type: "error",
          content: `Approval dispatch failed: ${sanitizeFeishuErrorMessage(error)}`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
  }

  private async handleBeginAbandonAction(
    project: ProjectConfig,
    operatorId: string,
    taskSlug: string,
    tab: DashboardTab,
    page: number,
  ): Promise<FeishuCardActionResponse> {
    const task = this.store.getWorkflowState(project.name, taskSlug);
    const memberNames = await this.resolveMemberNames(project.name);
    if (!task) {
      return {
        toast: { type: "error", content: `Workflow "${taskSlug}" was not found.` },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
    if (!this.checkProjectMember(project, operatorId)) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only project group members may abandon this workflow.",
        },
      };
    }
    if (isTerminalWorkflowStage(task.stage)) {
      return {
        toast: {
          type: "warning",
          content: `Workflow "${taskSlug}" is already ${getWorkflowStageLabel(task.stage)} and cannot be abandoned.`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
    return {
      card: {
        type: "raw",
        data: this.buildCard(project.name, {
          tab,
          page,
          memberNames,
          pendingConfirm: { kind: "abandon", slug: taskSlug },
        }),
      },
    };
  }

  private async handleConfirmAbandonAction(
    project: ProjectConfig,
    operatorId: string,
    taskSlug: string,
    tab: DashboardTab,
    page: number,
  ): Promise<FeishuCardActionResponse> {
    const task = this.store.getWorkflowState(project.name, taskSlug);
    if (!task) {
      const memberNames = await this.resolveMemberNames(project.name);
      return {
        toast: { type: "error", content: `Workflow "${taskSlug}" was not found.` },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
    if (!this.checkProjectMember(project, operatorId)) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only project group members may abandon this workflow.",
        },
      };
    }
    if (!this.onAbandonTask) {
      return {
        toast: { type: "warning", content: "Abandon handler is not wired." },
      };
    }
    try {
      const abandonPromise = Promise.resolve(
        this.onAbandonTask(project.name, taskSlug, operatorId),
      );
      const outcome = await Promise.race([
        abandonPromise.then(() => "done" as const),
        new Promise<"budget">((resolve) => {
          const timer = setTimeout(() => resolve("budget"), 1_800);
          timer.unref?.();
        }),
      ]);
      if (outcome === "budget") {
        void abandonPromise
          .then(() => this.refreshProjectDashboard(project.name))
          .catch((err) => this.onBackgroundError?.(project.name, err));
        return {
          toast: {
            type: "info",
            content: `Abandoning workflow "${taskSlug}" in background...`,
          },
        };
      }
      const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(project.name);
      const memberNames = await this.resolveMemberNames(project.name, 600);
      void this.trySyncBoardDoc(project.name);
      return {
        toast: { type: "success", content: `Abandoned workflow "${taskSlug}".` },
        card: {
          type: "raw",
          data: this.buildCard(project.name, {
            tab,
            page,
            memberNames,
            ...(cachedBoardUrl ? { boardDocUrl: cachedBoardUrl } : {}),
          }),
        },
      };
    } catch (error) {
      const memberNames = await this.resolveMemberNames(project.name, 600);
      return {
        toast: {
          type: "error",
          content: `Abandon failed: ${sanitizeFeishuErrorMessage(error)}`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
  }

  private async handleBeginRevertAction(
    project: ProjectConfig,
    operatorId: string,
    taskSlug: string,
    tab: DashboardTab,
    page: number,
  ): Promise<FeishuCardActionResponse> {
    if (!this.checkProjectMember(project, operatorId)) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only project group members may revert merged changes.",
        },
      };
    }
    const task = this.store.getWorkflowState(project.name, taskSlug);
    const memberNames = await this.resolveMemberNames(project.name);
    if (!task || task.stage !== "merged" || !task.codeCommitSha) {
      return {
        toast: {
          type: "warning",
          content: `Change "${taskSlug}" is not eligible for revert.`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
    return {
      card: {
        type: "raw",
        data: this.buildCard(project.name, {
          tab,
          page,
          memberNames,
          pendingConfirm: { kind: "revert", slug: taskSlug },
        }),
      },
    };
  }

  private async handleConfirmRevertAction(
    project: ProjectConfig,
    operatorId: string,
    taskSlug: string,
    tab: DashboardTab,
    page: number,
  ): Promise<FeishuCardActionResponse> {
    if (!this.checkProjectMember(project, operatorId)) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only project group members may revert merged changes.",
        },
      };
    }
    const task = this.store.getWorkflowState(project.name, taskSlug);
    const primarySha = task?.codeCommitSha;
    if (!task || task.stage !== "merged" || !primarySha) {
      const memberNames = await this.resolveMemberNames(project.name);
      return {
        toast: {
          type: "warning",
          content: `Change "${taskSlug}" is not in Merged stage.`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
    if (!this.onPairedRevert) {
      return {
        toast: { type: "warning", content: "Revert handler is not wired." },
      };
    }
    try {
      const revertPromise = Promise.resolve(
        this.onPairedRevert({
          projectId: project.name,
          taskSlug,
          operatorId,
          codeCommitSha: primarySha,
        }),
      );
      const outcome = await Promise.race([
        revertPromise.then((res) => ({ kind: "done" as const, res })),
        new Promise<{ kind: "budget" }>((resolve) => {
          const timer = setTimeout(() => resolve({ kind: "budget" }), 1_800);
          timer.unref?.();
        }),
      ]);
      if (outcome.kind === "budget") {
        void revertPromise
          .then(() => this.refreshProjectDashboard(project.name))
          .catch((err) => this.onBackgroundError?.(project.name, err));
        return {
          toast: {
            type: "info",
            content: `Reverting "${taskSlug}" in background...`,
          },
        };
      }
      const res = outcome.res;
      const memberNames = await this.resolveMemberNames(project.name, 600);
      if (!res.ok) {
        return {
          toast: {
            type: "error",
            content: res.reason
              ? sanitizeFeishuErrorMessage(res.reason)
              : `Revert failed for "${taskSlug}".`,
          },
          card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
        };
      }
      const cachedBoardUrl = this.boardDocSync?.getBoardDocUrl(project.name);
      void this.trySyncBoardDoc(project.name);
      return {
        toast: {
          type: "success",
          content: `Revert completed for "${taskSlug}".`,
        },
        card: {
          type: "raw",
          data: this.buildCard(project.name, {
            tab,
            page,
            memberNames,
            ...(cachedBoardUrl ? { boardDocUrl: cachedBoardUrl } : {}),
          }),
        },
      };
    } catch (error) {
      const memberNames = await this.resolveMemberNames(project.name);
      return {
        toast: {
          type: "error",
          content: `Revert failed: ${sanitizeFeishuErrorMessage(error)}`,
        },
        card: { type: "raw", data: this.buildCard(project.name, { tab, page, memberNames }) },
      };
    }
  }

  private checkProjectMember(project: ProjectConfig, operatorId: string): boolean {
    return isAuthorizedProjectMember(project, operatorId, {
      allowGlobalAdmin: true,
      feishuConfig: () => this.store.readFeishuConfig(),
    });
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
      return this.boardDocSync.getBoardDocUrl(projectId);
    }
  }

  private getOrInitCardSequence(cardId: string): number {
    const existing = this.cardSequences.get(cardId);
    if (existing !== undefined) {
      return existing;
    }
    const rehydrated = computeRehydratedCardSequence(this.nowFn());
    this.cardSequences.set(cardId, rehydrated);
    return rehydrated;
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
    const created = await createAndSendCard({
      client,
      receiveIdType: "chat_id",
      receiveId: project.chatId,
      card,
      cardLabel: "Project Dashboard Card",
    });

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
      await tryPinMessage(client, created.messageId, project.chatId);
      if (project.chatId) {
        const synced = await tryPutTopNotice(client, project.chatId, created.messageId);
        if (synced) {
          this.persistTopNoticeSynced(projectId, project.chatId, created.messageId);
        } else {
          this.persistTopNoticePending(projectId);
        }
      }
    }

    return {
      cardId: created.cardId,
      messageId: created.messageId,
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

    try {
      await updateCardKitWithSequenceRetry({
        client,
        cardId,
        card,
        getSequence: () => this.getOrInitCardSequence(cardId),
        setSequence: (nextSeq) => {
          this.cardSequences.set(cardId, nextSeq);
        },
        uuidPrefix: "dsh",
        now: this.nowFn,
        errorContext: `Failed to update pinned Project Dashboard card "${cardId}"`,
      });
    } catch (error) {
      if (isDeletedOrInvalidCardError(error)) {
        return this.createAndPinFreshDashboard(projectId, boardUrl);
      }
      throw error;
    }

    await this.syncPendingTopNoticeIfNeeded(projectId, project, client);
    return {
      cardId,
      messageId: project.dashboardMessageId ?? "",
      ...(boardUrl ? { boardDocUrl: boardUrl } : {}),
    };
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
      const synced = await tryPutTopNotice(client, chatId, messageId);
      if (synced) {
        this.persistTopNoticeSynced(projectId, chatId, messageId);
      }
    }
  }
}

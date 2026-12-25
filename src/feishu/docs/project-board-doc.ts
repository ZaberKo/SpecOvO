import type { ProjectConfig, WorkflowState } from "../../storage/schemas.js";
import type { SpecovoStore } from "../../storage/store.js";
import {
  formatPlainBranchSummary,
  formatRoleOverrideTag,
  formatUtcMinuteTimestamp,
  getWorkflowStageLabel,
  isApprovalWorkflowStage,
  isTerminalWorkflowStage,
  resolveWorkflowReviewDocUrl,
  riskTierEmojiPrefix,
  sortWorkflowsLatestFirst,
} from "../cards/workflow-presentation.js";
import {
  DocxBlockType,
  resolveFeishuWebOrigin,
  type DocxBlockNode,
  type DocxTextElement,
  type FeishuSdkClient,
} from "../types.js";
import { replaceDocumentDescendants } from "./docx-client.js";

/** Backward-compatible alias of `ProjectConfig` (board metadata fields are native in `ProjectConfigSchema`). */
export type ProjectConfigWithBoardMeta = ProjectConfig;

/** Backward-compatible alias of `WorkflowState` (single-worktree branch fields are native in `WorkflowStateSchema`). */
export type WorkflowStateWithBranchMeta = WorkflowState;

export interface BuildProjectBoardDocParams {
  readonly project: ProjectConfig;
  readonly tasks: readonly WorkflowState[];
  readonly webOrigin: string;
  readonly botName?: string;
  readonly syncedAtIso?: string;
}

export interface BuiltProjectBoardDoc {
  readonly title: string;
  readonly rootBlockIds: string[];
  readonly blocks: DocxBlockNode[];
}

export interface EnsureGroupBoardChatTabParams {
  readonly client: FeishuSdkClient;
  readonly chatId: string;
  readonly boardDocUrl: string;
  readonly existingTabId?: string;
  readonly tabName?: string;
}

export interface EnsureGroupBoardChatTabResult {
  readonly mounted: boolean;
  readonly tabId?: string;
  readonly error?: string;
}

export interface SyncProjectBoardResult {
  readonly boardDocToken: string;
  readonly boardDocUrl: string;
  readonly boardChatTabId?: string;
  readonly chatTabMounted: boolean;
  readonly chatTabError?: string;
}

export interface ProjectBoardDocSynchronizerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly nowIso?: () => string;
  readonly tabName?: string;
  /**
   * Optional persistence hook invoked whenever `boardDocToken` or `boardChatTabId`
   * is created or updated (used alongside `store.updateProjectConfig`).
   */
  readonly onPersistBoardMeta?: (meta: {
    readonly projectId: string;
    readonly boardDocToken: string;
    readonly boardChatTabId?: string;
  }) => void | Promise<void>;
}

/**
 * Builds a Linear-style full-screen **Project Board Cloud Doc** (`docx`) block tree
 * summarizing project health, Awaiting Approval workflows, Active workflows, and Recent History,
 * with direct clickable Review Cloud Doc links on every item.
 */
export function buildProjectBoardDocBlocks(
  params: BuildProjectBoardDocParams,
): BuiltProjectBoardDoc {
  const { project, webOrigin } = params;
  const sorted = sortWorkflowsLatestFirst(params.tasks);
  const awaitingApproval = sorted.filter((t) => isApprovalWorkflowStage(t.stage));
  const inFlight = sorted.filter(
    (t) => !isTerminalWorkflowStage(t.stage) && !isApprovalWorkflowStage(t.stage),
  );
  const history = sorted.filter((t) => isTerminalWorkflowStage(t.stage));

  const blocks: DocxBlockNode[] = [];
  const rootBlockIds: string[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;

  const addRoot = (node: DocxBlockNode) => {
    rootBlockIds.push(node.block_id);
    blocks.push(node);
  };

  // Top summary callout (unfolded)
  const calloutId = nextId("brd_summary");
  const summaryLineId = nextId("brd_sum_counts");
  const metaLineId = nextId("brd_sum_meta");
  const botLabel = params.botName?.trim() ? `@${params.botName.trim()}` : "@SpecOvO";
  const syncedText = params.syncedAtIso
    ? formatUtcMinuteTimestamp(params.syncedAtIso)
    : "just now";

  addRoot({
    block_id: calloutId,
    block_type: DocxBlockType.Callout,
    children: [summaryLineId, metaLineId],
    callout: {
      background_color: 5,
      border_color: 5,
    },
  });
  blocks.push(
    {
      block_id: summaryLineId,
      parent_id: calloutId,
      block_type: DocxBlockType.Text,
      text: {
        elements: [
          {
            text_run: {
              content: `${project.name} · `,
              text_element_style: { bold: true },
            },
          },
          {
            text_run: {
              content: `${awaitingApproval.length} awaiting approval · ${inFlight.length} in progress · ${history.length} archived`,
            },
          },
        ],
        style: { folded: false },
      },
    },
    {
      block_id: metaLineId,
      parent_id: calloutId,
      block_type: DocxBlockType.Text,
      text: {
        elements: [
          {
            text_run: {
              content: `Maintainers: ${project.maintainers.length} · Synced ${syncedText} · Mention ${botLabel} in the project group to start or discuss a workflow.`,
            },
          },
        ],
        style: { folded: false },
      },
    },
  );

  const appendWorkflowSection = (
    sectionTitle: string,
    sectionTasks: readonly WorkflowState[],
    emptyLine: string,
    folded: boolean,
  ) => {
    addRoot({
      block_id: nextId("brd_h1"),
      block_type: DocxBlockType.Heading1,
      heading1: {
        elements: [{ text_run: { content: `${sectionTitle} (${sectionTasks.length})` } }],
        style: { folded },
      },
    });

    if (sectionTasks.length === 0) {
      addRoot({
        block_id: nextId("brd_empty"),
        block_type: DocxBlockType.Text,
        text: {
          elements: [{ text_run: { content: emptyLine } }],
        },
      });
      return;
    }

    for (const task of sectionTasks) {
      const displayTitle =
        task.title?.trim() && task.title.trim() !== task.slug
          ? `${task.title.trim()} (${task.slug})`
          : task.slug;
      const roundTag =
        isApprovalWorkflowStage(task.stage) && task.revisionRound > 0
          ? ` · R${task.revisionRound}`
          : "";
      const requester = task.requesterName?.trim() || task.requesterId;
      const branchInfo = formatPlainBranchSummary(task);
      const overrides = [
        formatRoleOverrideTag("Coder", task.coder, { includePermissionAndArgs: false }),
        formatRoleOverrideTag("Reviewer", task.reviewer, { includePermissionAndArgs: false }),
      ]
        .filter((v): v is string => Boolean(v))
        .join(", ");
      const shaSuffix =
        task.stage === "merged" && task.codeCommitSha
          ? ` · Commit ${task.codeCommitSha.slice(0, 8)}`
          : "";
      const reviewUrl = resolveWorkflowReviewDocUrl(task, webOrigin, {
        sanitizeForCard: false,
      });

      const elements: DocxTextElement[] = [
        {
          text_run: {
            content: `${riskTierEmojiPrefix(task.riskTier)}${displayTitle}`,
            text_element_style: { bold: true },
          },
        },
        {
          text_run: {
            content: `  [${getWorkflowStageLabel(task.stage)}${roundTag}]`,
            text_element_style: { inline_code: true },
          },
        },
        {
          text_run: {
            content: ` — ${branchInfo} · ${requester} · ${formatUtcMinuteTimestamp(task.updatedAt)}${overrides ? ` · ${overrides}` : ""}${shaSuffix}`,
          },
        },
      ];

      if (reviewUrl) {
        elements.push(
          { text_run: { content: " · " } },
          {
            text_run: {
              content: "Review Doc ↗",
              text_element_style: {
                bold: true,
                link: { url: reviewUrl },
              },
            },
          },
        );
      }

      addRoot({
        block_id: nextId("brd_row"),
        block_type: DocxBlockType.Bullet,
        bullet: { elements },
      });
    }
  };

  appendWorkflowSection(
    "Awaiting Approval",
    awaitingApproval,
    "All clear — no workflows are currently awaiting approval.",
    false,
  );
  appendWorkflowSection(
    "Active Workflows",
    inFlight,
    "No active in-progress workflows right now.",
    false,
  );
  appendWorkflowSection(
    "Recent History",
    history.slice(0, 30),
    "No merged, abandoned, or reverted workflows yet.",
    history.length > 5,
  );

  return {
    title: `Project Board · ${project.name}`,
    rootBlockIds,
    blocks,
  };
}

interface RawChatTabResponse {
  code?: number;
  msg?: string;
  data?: {
    chat_tabs?: Array<{
      tab_id?: string;
      tab_name?: string;
      tab_type?: string;
      tab_content?: {
        doc?: string;
        url?: string;
      };
    }>;
  };
}

/**
 * Ensures the Feishu group's top **Chat Tab** (`im.v1.chatTab`, `tab_type: "doc"`)
 * points directly to the Project Board Cloud Doc URL.
 * Degrades gracefully without throwing if `im.v1.chatTab` permission or OpenAPI is unavailable.
 */
export async function ensureGroupBoardChatTab(
  params: EnsureGroupBoardChatTabParams,
): Promise<EnsureGroupBoardChatTabResult> {
  const { client, chatId, boardDocUrl } = params;
  const tabName = params.tabName?.trim() || "Project Board";

  if (!chatId.trim() || !boardDocUrl.trim()) {
    return { mounted: false, error: "Missing chatId or boardDocUrl" };
  }
  if (typeof client.request !== "function") {
    return { mounted: false, error: "Feishu client.request is unavailable for chat_tab mount" };
  }

  const encodedChatId = encodeURIComponent(chatId.trim());
  const existingTabId = params.existingTabId?.trim();

  try {
    let listSucceeded = false;
    try {
      const listRes = await client.request<RawChatTabResponse>({
        method: "GET",
        url: `/open-apis/im/v1/chats/${encodedChatId}/chat_tabs/list_tabs`,
      });
      if (listRes && (listRes.code === undefined || listRes.code === 0)) {
        listSucceeded = true;
        const tabs = listRes.data?.chat_tabs ?? [];
        const existing =
          (existingTabId
            ? tabs.find((t) => t.tab_type === "doc" && t.tab_id?.trim() === existingTabId)
            : undefined) ??
          tabs.find(
            (t) =>
              t.tab_type === "doc" &&
              (t.tab_content?.doc === boardDocUrl || t.tab_name === tabName),
          );
        if (existing?.tab_id?.trim()) {
          const resolvedTabId = existing.tab_id.trim();
          if (existing.tab_name === tabName && existing.tab_content?.doc === boardDocUrl) {
            return { mounted: true, tabId: resolvedTabId };
          }
          const updateRes = await client.request<RawChatTabResponse>({
            method: "POST",
            url: `/open-apis/im/v1/chats/${encodedChatId}/chat_tabs/update_tabs`,
            data: {
              chat_tabs: [
                {
                  tab_id: resolvedTabId,
                  tab_name: tabName,
                  tab_type: "doc",
                  tab_content: { doc: boardDocUrl },
                },
              ],
            },
          });
          if (!updateRes || (updateRes.code !== undefined && updateRes.code !== 0)) {
            return {
              mounted: false,
              error: updateRes?.msg ?? `chat_tab API returned code ${String(updateRes?.code)}`,
            };
          }
          const matched = updateRes.data?.chat_tabs?.find(
            (t) => t.tab_id?.trim() === resolvedTabId || t.tab_name === tabName,
          );
          return {
            mounted: true,
            tabId: matched?.tab_id?.trim() || resolvedTabId,
          };
        }
      }
    } catch {
      // Fall through to existingTabId update fallback or create when list_tabs is unavailable.
    }

    if (!listSucceeded && existingTabId) {
      const updateRes = await client.request<RawChatTabResponse>({
        method: "POST",
        url: `/open-apis/im/v1/chats/${encodedChatId}/chat_tabs/update_tabs`,
        data: {
          chat_tabs: [
            {
              tab_id: existingTabId,
              tab_name: tabName,
              tab_type: "doc",
              tab_content: {
                doc: boardDocUrl,
              },
            },
          ],
        },
      });
      if (updateRes && (updateRes.code === undefined || updateRes.code === 0)) {
        const matched = updateRes.data?.chat_tabs?.find(
          (t) => t.tab_id?.trim() === existingTabId || t.tab_name === tabName,
        );
        return {
          mounted: true,
          tabId: matched?.tab_id?.trim() || existingTabId,
        };
      }
    }

    const createRes = await client.request<RawChatTabResponse>({
      method: "POST",
      url: `/open-apis/im/v1/chats/${encodedChatId}/chat_tabs`,
      data: {
        chat_tabs: [
          {
            tab_name: tabName,
            tab_type: "doc",
            tab_content: {
              doc: boardDocUrl,
            },
          },
        ],
      },
    });
    if (!createRes || (createRes.code !== undefined && createRes.code !== 0)) {
      return {
        mounted: false,
        error: createRes?.msg ?? `chat_tab API returned code ${String(createRes?.code)}`,
      };
    }
    const createdTab =
      createRes.data?.chat_tabs?.find(
        (t) =>
          t.tab_type === "doc" &&
          (t.tab_name === tabName || t.tab_content?.doc === boardDocUrl),
      ) ?? createRes.data?.chat_tabs?.[0];

    return {
      mounted: true,
      ...(createdTab?.tab_id?.trim() ? { tabId: createdTab.tab_id.trim() } : {}),
    };
  } catch (error) {
    return {
      mounted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Maintains 1 live-synced Linear-style full-screen **Project Board Cloud Doc** (`docx`)
 * per bound project and mounts it directly on the Feishu group's top **Chat Tab** (`im.v1.chatTab`),
 * persisting `boardDocToken` / `boardChatTabId` into `project.jsonc`.
 */
export class ProjectBoardDocSynchronizer {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly nowIso: () => string;
  private readonly tabName: string;
  private readonly onPersistBoardMeta?: ProjectBoardDocSynchronizerOptions["onPersistBoardMeta"];
  private readonly cachedBoardMeta = new Map<
    string,
    { boardDocToken: string; boardChatTabId?: string }
  >();

  public constructor(options: ProjectBoardDocSynchronizerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.tabName = options.tabName ?? "Project Board";
    this.onPersistBoardMeta = options.onPersistBoardMeta;
  }

  public getCachedBoardDocToken(projectId: string): string | undefined {
    const project = this.store.getProject(projectId);
    return (
      project?.boardDocToken?.trim() ||
      this.cachedBoardMeta.get(projectId)?.boardDocToken
    );
  }

  public getBoardDocUrl(projectId: string): string | undefined {
    const token = this.getCachedBoardDocToken(projectId);
    if (!token) {
      return undefined;
    }
    return `${this.resolveWebOrigin()}/docx/${encodeURIComponent(token)}`;
  }

  /**
   * Creates or updates the project's full-screen **Project Board Cloud Doc** (`docx`)
   * and mounts/updates the group's top `chat_tab` (`tab_type: "doc"`).
   */
  public async syncProjectBoard(projectId: string): Promise<SyncProjectBoardResult> {
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    const built = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin,
      ...(botName ? { botName } : {}),
      syncedAtIso: this.nowIso(),
    });

    const client = this.getClient(projectId);
    let boardDocToken =
      project.boardDocToken?.trim() ||
      this.cachedBoardMeta.get(projectId)?.boardDocToken ||
      "";
    const isExisting = Boolean(boardDocToken);

    if (!boardDocToken) {
      const createRes = await client.docx.document.create({
        data: {
          title: built.title,
          ...(project.cloudDocsRootToken?.trim()
            ? { folder_token: project.cloudDocsRootToken.trim() }
            : {}),
        },
      });
      if (createRes.code !== undefined && createRes.code !== 0) {
        throw new Error(
          `Failed to create Project Board Cloud Doc: ${createRes.msg ?? String(createRes.code)}`,
        );
      }
      boardDocToken = createRes.data?.document?.document_id?.trim() ?? "";
      if (!boardDocToken) {
        throw new Error("Feishu docx.document.create returned no document_id for Project Board");
      }
    }

    await replaceDocumentDescendants({
      client,
      documentId: boardDocToken,
      rootBlockIds: built.rootBlockIds,
      blocks: built.blocks,
      clearExisting: isExisting,
      skipClearIfUnsupported: true,
      errorContext: "Failed to populate Project Board Cloud Doc blocks",
    });

    const boardDocUrl = `${webOrigin}/docx/${encodeURIComponent(boardDocToken)}`;
    const existingTabId =
      project.boardChatTabId?.trim() ||
      this.cachedBoardMeta.get(projectId)?.boardChatTabId;

    const tabResult = await ensureGroupBoardChatTab({
      client,
      chatId: project.chatId,
      boardDocUrl,
      ...(existingTabId ? { existingTabId } : {}),
      tabName: this.tabName,
    });

    const resolvedTabId = tabResult.tabId ?? existingTabId;
    this.cachedBoardMeta.set(projectId, {
      boardDocToken,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
    });

    await this.persistBoardMetadata(projectId, boardDocToken, resolvedTabId);

    return {
      boardDocToken,
      boardDocUrl,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      chatTabMounted: tabResult.mounted,
      ...(tabResult.error ? { chatTabError: tabResult.error } : {}),
    };
  }

  private async persistBoardMetadata(
    projectId: string,
    boardDocToken: string,
    boardChatTabId?: string,
  ): Promise<void> {
    if (this.onPersistBoardMeta) {
      await this.onPersistBoardMeta({
        projectId,
        boardDocToken,
        ...(boardChatTabId ? { boardChatTabId } : {}),
      });
    }

    this.store.updateProjectConfig(projectId, (current) => ({
      ...current,
      boardDocToken,
      ...(boardChatTabId ? { boardChatTabId } : {}),
    }));
  }

  private resolveWebOrigin(): string {
    try {
      return resolveFeishuWebOrigin(this.store.readFeishuConfig());
    } catch {
      return "https://feishu.cn";
    }
  }
}

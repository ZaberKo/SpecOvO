import { collectProjectGitGraphSnapshot } from "../../execution/git-graph-collector.js";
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
import {
  DocxBlockApiError,
  deleteDocumentChildRange,
  listDocumentBlocks,
  listDocumentRootChildIds,
  patchDocumentBlockText,
  replaceDocumentDescendants,
} from "./docx-client.js";
import {
  GIT_GRAPH_DATA_MARKER,
  buildGitGraphAddonRecord,
  serializeGitGraphDataBlockContent,
  type GitGraphSnapshot,
} from "./git-graph-schema.js";

/** Backward-compatible alias of `ProjectConfig` (board metadata fields are native in `ProjectConfigSchema`). */
export type ProjectConfigWithBoardMeta = ProjectConfig;

/** Backward-compatible alias of `WorkflowState` (single-worktree branch fields are native in `WorkflowStateSchema`). */
export type WorkflowStateWithBranchMeta = WorkflowState;

export const PROJECT_BOARD_GIT_ADDON_TEMP_ID = "brd_git_addon";
export const PROJECT_BOARD_GIT_DATA_TEMP_ID = "brd_git_data";

export interface BuildProjectBoardDocParams {
  readonly project: ProjectConfig;
  readonly tasks: readonly WorkflowState[];
  readonly webOrigin: string;
  readonly botName?: string;
  readonly syncedAtIso?: string;
  readonly gitGraphAddonComponentTypeId?: string;
  readonly gitGraphSnapshot?: GitGraphSnapshot;
}

export interface BuiltProjectBoardDoc {
  readonly title: string;
  readonly rootBlockIds: string[];
  readonly blocks: DocxBlockNode[];
  readonly addonTempBlockId?: string;
  readonly dataTempBlockId?: string;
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

export interface SyncProjectBoardOptions {
  readonly snapshot?: GitGraphSnapshot;
}

export interface SyncProjectBoardResult {
  readonly boardDocToken: string;
  readonly boardDocUrl: string;
  readonly boardChatTabId?: string;
  readonly boardAddonBlockId?: string;
  readonly boardDataBlockId?: string;
  readonly boardDataHash?: string;
  readonly chatTabMounted: boolean;
  readonly chatTabError?: string;
}

export interface SyncProjectGitGraphDataOptions {
  readonly force?: boolean;
}

export interface SyncProjectGitGraphDataResult {
  readonly updated: boolean;
  readonly skipped: boolean;
  readonly selfHealed?: boolean;
  readonly reason: "addon_not_configured" | "unchanged_hash" | "patched" | "rebuilt";
  readonly boardDocToken?: string;
  readonly boardAddonBlockId?: string;
  readonly boardDataBlockId?: string;
  readonly contentHash?: string;
}

export interface ProjectBoardDocSynchronizerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly nowIso?: () => string;
  readonly tabName?: string;
  /**
   * Optional persistence hook invoked whenever Project Board metadata
   * (`boardDocToken`, `boardChatTabId`, `boardAddonBlockId`, `boardDataBlockId`, `boardDataHash`)
   * is created or updated (used alongside `store.updateProjectConfig`).
   */
  readonly onPersistBoardMeta?: (meta: {
    readonly projectId: string;
    readonly boardDocToken: string;
    readonly boardChatTabId?: string;
    readonly boardAddonBlockId?: string;
    readonly boardDataBlockId?: string;
    readonly boardDataHash?: string;
  }) => void | Promise<void>;
}

/**
 * Builds a Linear-style full-screen **Project Board Cloud Doc** (`docx`) block tree
 * summarizing project health, optional embedded Workflow-Aware Git Graph Docs Add-on,
 * Awaiting Approval workflows, Active workflows, Recent History, and optional folded
 * `SPECOVO_GIT_GRAPH_DATA_V1` sync data block.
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

  const componentTypeId = params.gitGraphAddonComponentTypeId?.trim();
  const gitSnapshot = params.gitGraphSnapshot;
  let addonTempBlockId: string | undefined;
  let dataTempBlockId: string | undefined;

  if (componentTypeId && gitSnapshot) {
    addonTempBlockId = PROJECT_BOARD_GIT_ADDON_TEMP_ID;
    addRoot({
      block_id: addonTempBlockId,
      block_type: DocxBlockType.AddOns,
      add_ons: {
        component_type_id: componentTypeId,
        record: buildGitGraphAddonRecord(gitSnapshot),
      },
    });
  }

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

  if (componentTypeId && gitSnapshot) {
    addRoot({
      block_id: nextId("brd_git_data_h1"),
      block_type: DocxBlockType.Heading1,
      heading1: {
        elements: [{ text_run: { content: "Git Graph Sync Data (Auto-managed)" } }],
        style: { folded: true },
      },
    });
    dataTempBlockId = PROJECT_BOARD_GIT_DATA_TEMP_ID;
    addRoot({
      block_id: dataTempBlockId,
      block_type: DocxBlockType.Code,
      code: {
        elements: [
          {
            text_run: {
              content: serializeGitGraphDataBlockContent(gitSnapshot),
            },
          },
        ],
        style: { wrap: true },
      },
    });
  }

  return {
    title: `Project Board · ${project.name}`,
    rootBlockIds,
    blocks,
    ...(addonTempBlockId ? { addonTempBlockId } : {}),
    ...(dataTempBlockId ? { dataTempBlockId } : {}),
  };
}

function collectSubtreeBlocks(
  rootIds: readonly string[],
  allBlocks: readonly DocxBlockNode[],
): DocxBlockNode[] {
  const byId = new Map<string, DocxBlockNode>();
  for (const block of allBlocks) {
    byId.set(block.block_id, block);
  }
  const result: DocxBlockNode[] = [];
  const visit = (id: string) => {
    const node = byId.get(id);
    if (!node) return;
    result.push(node);
    for (const childId of node.children ?? []) {
      visit(childId);
    }
  };
  for (const rootId of rootIds) {
    visit(rootId);
  }
  return result;
}

function extractBlockPlainText(block: DocxBlockNode): string {
  const payload =
    block.code ??
    block.text ??
    block.heading1 ??
    block.heading2 ??
    block.heading3 ??
    block.heading4 ??
    block.bullet ??
    block.ordered ??
    block.quote;
  if (!payload?.elements) {
    return "";
  }
  return payload.elements.map((el) => el.text_run?.content ?? "").join("");
}

function isTransientOrPermissionDocxError(error: unknown): boolean {
  if (error instanceof DocxBlockApiError && error.code !== undefined) {
    // Rate limit (99991400 / 429) or permission denied (99991672 / 99991668 / 403)
    return (
      error.code === 99991400 ||
      error.code === 429 ||
      error.code === 99991672 ||
      error.code === 99991668 ||
      error.code === 403
    );
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("permission") ||
    msg.includes("access denied")
  );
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

interface CachedBoardMeta {
  boardDocToken: string;
  boardChatTabId?: string;
  boardAddonBlockId?: string;
  boardDataBlockId?: string;
  boardDataHash?: string;
}

/**
 * Maintains 1 live-synced Linear-style full-screen **Project Board Cloud Doc** (`docx`)
 * per bound project, embeds the optional Workflow-Aware Git Graph `add_ons` block
 * (`block_type: 40`) paired with a folded `SPECOVO_GIT_GRAPH_DATA_V1` `Code` data block
 * updated in-place via zero-flicker `documentBlock.patch`, and mounts the doc on the
 * Feishu group's top **Chat Tab** (`im.v1.chatTab`), persisting metadata into `project.jsonc`.
 */
export class ProjectBoardDocSynchronizer {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly nowIso: () => string;
  private readonly tabName: string;
  private readonly onPersistBoardMeta?: ProjectBoardDocSynchronizerOptions["onPersistBoardMeta"];
  private readonly cachedBoardMeta = new Map<string, CachedBoardMeta>();
  private readonly projectOpChains = new Map<string, Promise<unknown>>();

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
   *
   * When `feishu.jsonc` configures `gitGraphAddonComponentTypeId`, preserves any live
   * `boardAddonBlockId` in-place so open Feishu Docs Add-on iframes never unmount during
   * workflow state transitions.
   */
  public async syncProjectBoard(
    projectId: string,
    options?: SyncProjectBoardOptions,
  ): Promise<SyncProjectBoardResult> {
    return this.runSerialized(projectId, () =>
      this.syncProjectBoardInternal(projectId, options),
    );
  }

  /**
   * Event-driven zero-flicker data sync for the embedded Workflow-Aware Git Graph Add-on.
   *
   * Collects `GitGraphSnapshot`; skips OpenAPI completely (`0` calls) when `contentHash`
   * matches persisted `boardDataHash` (unless `force: true`). Otherwise patches ONLY
   * `boardDataBlockId` in-place via `docx.documentBlock.patch`, falling back to full
   * `syncProjectBoard` self-heal only when the block or document anchor was deleted.
   */
  public async syncProjectGitGraphData(
    projectId: string,
    options?: SyncProjectGitGraphDataOptions,
  ): Promise<SyncProjectGitGraphDataResult> {
    return this.runSerialized(projectId, () =>
      this.syncProjectGitGraphDataInternal(projectId, options),
    );
  }

  private runSerialized<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.projectOpChains.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (this.projectOpChains.get(projectId) === tracked) {
        this.projectOpChains.delete(projectId);
      }
    });
    this.projectOpChains.set(projectId, tracked);
    return next;
  }

  private async syncProjectBoardInternal(
    projectId: string,
    options?: SyncProjectBoardOptions,
  ): Promise<SyncProjectBoardResult> {
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    const componentTypeId = this.resolveGitGraphAddonComponentTypeId();

    const snapshot =
      componentTypeId !== undefined
        ? (options?.snapshot ??
          (await collectProjectGitGraphSnapshot({
            store: this.store,
            projectId,
            webOrigin,
            nowIso: this.nowIso,
          })))
        : undefined;

    const built = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin,
      ...(botName ? { botName } : {}),
      syncedAtIso: this.nowIso(),
      ...(componentTypeId && snapshot
        ? {
            gitGraphAddonComponentTypeId: componentTypeId,
            gitGraphSnapshot: snapshot,
          }
        : {}),
    });

    const client = this.getClient(projectId);
    const cached = this.cachedBoardMeta.get(projectId);
    let boardDocToken =
      project.boardDocToken?.trim() || cached?.boardDocToken || "";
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

    let resolvedAddonBlockId: string | undefined;
    let resolvedDataBlockId: string | undefined;
    const resolvedDataHash = snapshot?.contentHash;

    const existingAddonBlockId =
      project.boardAddonBlockId?.trim() || cached?.boardAddonBlockId;
    const existingDataBlockId =
      project.boardDataBlockId?.trim() || cached?.boardDataBlockId;
    const existingDataHash =
      project.boardDataHash?.trim() || cached?.boardDataHash;

    if (componentTypeId && snapshot && built.addonTempBlockId && built.dataTempBlockId) {
      const preserved = await this.trySyncAroundPreservedAddon({
        client,
        boardDocToken,
        isExisting,
        componentTypeId,
        snapshot,
        built,
        existingAddonBlockId,
        existingDataBlockId,
        existingDataHash,
      });

      if (preserved) {
        resolvedAddonBlockId = preserved.boardAddonBlockId;
        resolvedDataBlockId = preserved.boardDataBlockId;
      } else {
        const { blockIdMap } = await replaceDocumentDescendants({
          client,
          documentId: boardDocToken,
          rootBlockIds: built.rootBlockIds,
          blocks: built.blocks,
          clearExisting: isExisting,
          skipClearIfUnsupported: true,
          errorContext: "Failed to populate Project Board Cloud Doc blocks",
        });

        const discovered = await this.resolveCreatedAddonAndDataBlockIds({
          client,
          boardDocToken,
          componentTypeId,
          addonTempBlockId: built.addonTempBlockId,
          dataTempBlockId: built.dataTempBlockId,
          blockIdMap,
        });
        resolvedAddonBlockId = discovered.boardAddonBlockId;
        resolvedDataBlockId = discovered.boardDataBlockId;
      }
    } else {
      await replaceDocumentDescendants({
        client,
        documentId: boardDocToken,
        rootBlockIds: built.rootBlockIds,
        blocks: built.blocks,
        clearExisting: isExisting,
        skipClearIfUnsupported: true,
        errorContext: "Failed to populate Project Board Cloud Doc blocks",
      });
    }

    const boardDocUrl = `${webOrigin}/docx/${encodeURIComponent(boardDocToken)}`;
    const existingTabId =
      project.boardChatTabId?.trim() || cached?.boardChatTabId;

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
      ...(resolvedAddonBlockId ? { boardAddonBlockId: resolvedAddonBlockId } : {}),
      ...(resolvedDataBlockId ? { boardDataBlockId: resolvedDataBlockId } : {}),
      ...(resolvedDataHash ? { boardDataHash: resolvedDataHash } : {}),
    });

    await this.persistBoardMetadata({
      projectId,
      boardDocToken,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      ...(resolvedAddonBlockId ? { boardAddonBlockId: resolvedAddonBlockId } : {}),
      ...(resolvedDataBlockId ? { boardDataBlockId: resolvedDataBlockId } : {}),
      ...(resolvedDataHash ? { boardDataHash: resolvedDataHash } : {}),
    });

    return {
      boardDocToken,
      boardDocUrl,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      ...(resolvedAddonBlockId ? { boardAddonBlockId: resolvedAddonBlockId } : {}),
      ...(resolvedDataBlockId ? { boardDataBlockId: resolvedDataBlockId } : {}),
      ...(resolvedDataHash ? { boardDataHash: resolvedDataHash } : {}),
      chatTabMounted: tabResult.mounted,
      ...(tabResult.error ? { chatTabError: tabResult.error } : {}),
    };
  }

  private async trySyncAroundPreservedAddon(params: {
    readonly client: FeishuSdkClient;
    readonly boardDocToken: string;
    readonly isExisting: boolean;
    readonly componentTypeId: string;
    readonly snapshot: GitGraphSnapshot;
    readonly built: BuiltProjectBoardDoc;
    readonly existingAddonBlockId?: string;
    readonly existingDataBlockId?: string;
    readonly existingDataHash?: string;
  }): Promise<
    { readonly boardAddonBlockId: string; readonly boardDataBlockId?: string } | undefined
  > {
    if (
      !params.isExisting ||
      !params.existingAddonBlockId ||
      !params.built.addonTempBlockId ||
      !params.built.dataTempBlockId
    ) {
      return undefined;
    }
    if (
      typeof params.client.docx?.documentBlock?.get !== "function" ||
      typeof params.client.docx?.documentBlockChildren?.batchDelete !== "function"
    ) {
      return undefined;
    }

    const rootChildren = await listDocumentRootChildIds(
      params.client,
      params.boardDocToken,
      { skipIfUnsupported: true },
    );
    if (!rootChildren) {
      return undefined;
    }
    const addonIndex = rootChildren.indexOf(params.existingAddonBlockId);
    if (addonIndex < 0) {
      // User deleted the add_ons block manually; caller will do a full self-heal rebuild.
      return undefined;
    }

    // Verify that the live add_ons block still matches the configured `component_type_id`
    // (if the operator migrated `gitGraphAddonComponentTypeId`, rebuild with the new component).
    try {
      const addonBlockRes = await params.client.docx.documentBlock.get({
        path: {
          document_id: params.boardDocToken,
          block_id: params.existingAddonBlockId,
        },
      });
      const liveComponentTypeId =
        addonBlockRes?.data?.block?.add_ons?.component_type_id?.trim();
      if (liveComponentTypeId && liveComponentTypeId !== params.componentTypeId) {
        return undefined;
      }
    } catch {
      // Best-effort check: if block inspection is unsupported, keep existing preservation behavior.
    }

    const builtAddonIdx = params.built.rootBlockIds.indexOf(params.built.addonTempBlockId);
    const builtDataIdx = params.built.rootBlockIds.indexOf(params.built.dataTempBlockId);
    if (builtAddonIdx < 0 || builtDataIdx <= builtAddonIdx) {
      return undefined;
    }

    const beforeRootIds = params.built.rootBlockIds.slice(0, builtAddonIdx);
    const middleRootIds = params.built.rootBlockIds.slice(builtAddonIdx + 1, builtDataIdx);
    const afterAddonWithDataRootIds = params.built.rootBlockIds.slice(builtAddonIdx + 1);

    const beforeBlocks = collectSubtreeBlocks(beforeRootIds, params.built.blocks);
    const middleBlocks = collectSubtreeBlocks(middleRootIds, params.built.blocks);
    const afterAddonWithDataBlocks = collectSubtreeBlocks(
      afterAddonWithDataRootIds,
      params.built.blocks,
    );

    const dataIndex =
      params.existingDataBlockId !== undefined
        ? rootChildren.indexOf(params.existingDataBlockId)
        : -1;
    const canReuseDataBlock =
      dataIndex > addonIndex &&
      typeof params.client.docx?.documentBlock?.patch === "function";

    if (canReuseDataBlock && params.existingDataBlockId) {
      let dataPatchSucceeded = true;
      if (params.existingDataHash !== params.snapshot.contentHash) {
        try {
          await patchDocumentBlockText(
            params.client,
            params.boardDocToken,
            params.existingDataBlockId,
            serializeGitGraphDataBlockContent(params.snapshot),
          );
        } catch (error) {
          if (isTransientOrPermissionDocxError(error)) {
            throw error;
          }
          dataPatchSucceeded = false;
        }
      }

      if (dataPatchSucceeded) {
        // Delete strictly outside `{addonIndex, dataIndex}` from high index to low index.
        await deleteDocumentChildRange(
          params.client,
          params.boardDocToken,
          dataIndex + 1,
          rootChildren.length,
        );
        await deleteDocumentChildRange(
          params.client,
          params.boardDocToken,
          addonIndex + 1,
          dataIndex,
        );
        await deleteDocumentChildRange(
          params.client,
          params.boardDocToken,
          0,
          addonIndex,
        );

        // Live children are now `[existingAddonBlockId, existingDataBlockId]`.
        if (beforeRootIds.length > 0) {
          await replaceDocumentDescendants({
            client: params.client,
            documentId: params.boardDocToken,
            rootBlockIds: beforeRootIds,
            blocks: beforeBlocks,
            clearExisting: false,
            insertIndex: 0,
            errorContext: "Failed to update Project Board summary block",
          });
        }
        if (middleRootIds.length > 0) {
          await replaceDocumentDescendants({
            client: params.client,
            documentId: params.boardDocToken,
            rootBlockIds: middleRootIds,
            blocks: middleBlocks,
            clearExisting: false,
            insertIndex: beforeRootIds.length + 1,
            errorContext: "Failed to update Project Board workflow sections",
          });
        }

        return {
          boardAddonBlockId: params.existingAddonBlockId,
          boardDataBlockId: params.existingDataBlockId,
        };
      }
    }

    // Preserve `existingAddonBlockId` while rebuilding summary + workflow sections + fresh data block.
    await deleteDocumentChildRange(
      params.client,
      params.boardDocToken,
      addonIndex + 1,
      rootChildren.length,
    );
    await deleteDocumentChildRange(
      params.client,
      params.boardDocToken,
      0,
      addonIndex,
    );

    if (beforeRootIds.length > 0) {
      await replaceDocumentDescendants({
        client: params.client,
        documentId: params.boardDocToken,
        rootBlockIds: beforeRootIds,
        blocks: beforeBlocks,
        clearExisting: false,
        insertIndex: 0,
        errorContext: "Failed to update Project Board summary block",
      });
    }

    const { blockIdMap } = await replaceDocumentDescendants({
      client: params.client,
      documentId: params.boardDocToken,
      rootBlockIds: afterAddonWithDataRootIds,
      blocks: afterAddonWithDataBlocks,
      clearExisting: false,
      insertIndex: beforeRootIds.length + 1,
      errorContext: "Failed to update Project Board workflow sections and Git data block",
    });

    const discovered = await this.resolveCreatedAddonAndDataBlockIds({
      client: params.client,
      boardDocToken: params.boardDocToken,
      componentTypeId: params.componentTypeId,
      addonTempBlockId: params.built.addonTempBlockId,
      dataTempBlockId: params.built.dataTempBlockId,
      blockIdMap,
      knownAddonBlockId: params.existingAddonBlockId,
    });

    return {
      boardAddonBlockId: params.existingAddonBlockId,
      ...(discovered.boardDataBlockId
        ? { boardDataBlockId: discovered.boardDataBlockId }
        : {}),
    };
  }

  private async resolveCreatedAddonAndDataBlockIds(params: {
    readonly client: FeishuSdkClient;
    readonly boardDocToken: string;
    readonly componentTypeId: string;
    readonly addonTempBlockId: string;
    readonly dataTempBlockId: string;
    readonly blockIdMap: ReadonlyMap<string, string>;
    readonly knownAddonBlockId?: string;
  }): Promise<{ readonly boardAddonBlockId?: string; readonly boardDataBlockId?: string }> {
    let boardAddonBlockId =
      params.knownAddonBlockId ?? params.blockIdMap.get(params.addonTempBlockId);
    let boardDataBlockId = params.blockIdMap.get(params.dataTempBlockId);

    if (!boardAddonBlockId || !boardDataBlockId) {
      try {
        const listed = await listDocumentBlocks(params.client, params.boardDocToken, {
          skipIfUnsupported: true,
        });
        if (listed) {
          if (!boardAddonBlockId) {
            const addonNode = listed.find(
              (b) =>
                b.block_type === DocxBlockType.AddOns &&
                b.add_ons?.component_type_id === params.componentTypeId,
            );
            if (addonNode?.block_id) {
              boardAddonBlockId = addonNode.block_id;
            }
          }
          if (!boardDataBlockId) {
            const dataNode = listed.find(
              (b) =>
                b.block_type === DocxBlockType.Code &&
                extractBlockPlainText(b).trimStart().startsWith(GIT_GRAPH_DATA_MARKER),
            );
            if (dataNode?.block_id) {
              boardDataBlockId = dataNode.block_id;
            }
          }
        }
      } catch {
        // Fall through to root-children check when documentBlock.list is unsupported.
      }
    }

    if (!boardAddonBlockId || !boardDataBlockId) {
      try {
        const rootChildren = await listDocumentRootChildIds(
          params.client,
          params.boardDocToken,
          { skipIfUnsupported: true },
        );
        if (rootChildren) {
          if (!boardAddonBlockId && rootChildren.includes(params.addonTempBlockId)) {
            boardAddonBlockId = params.addonTempBlockId;
          }
          if (!boardDataBlockId && rootChildren.includes(params.dataTempBlockId)) {
            boardDataBlockId = params.dataTempBlockId;
          }
        }
      } catch {
        // Best-effort fallback only.
      }
    }

    return {
      ...(boardAddonBlockId ? { boardAddonBlockId } : {}),
      ...(boardDataBlockId ? { boardDataBlockId } : {}),
    };
  }

  private async syncProjectGitGraphDataInternal(
    projectId: string,
    options?: SyncProjectGitGraphDataOptions,
  ): Promise<SyncProjectGitGraphDataResult> {
    const componentTypeId = this.resolveGitGraphAddonComponentTypeId();
    if (!componentTypeId) {
      return {
        updated: false,
        skipped: true,
        reason: "addon_not_configured",
      };
    }

    const webOrigin = this.resolveWebOrigin();
    const snapshot = await collectProjectGitGraphSnapshot({
      store: this.store,
      projectId,
      webOrigin,
      nowIso: this.nowIso,
    });

    const project = this.store.readProjectConfig(projectId);
    const cached = this.cachedBoardMeta.get(projectId);
    const boardDocToken =
      project.boardDocToken?.trim() || cached?.boardDocToken;
    const boardAddonBlockId =
      project.boardAddonBlockId?.trim() || cached?.boardAddonBlockId;
    const boardDataBlockId =
      project.boardDataBlockId?.trim() || cached?.boardDataBlockId;
    const boardDataHash =
      project.boardDataHash?.trim() || cached?.boardDataHash;

    if (
      !options?.force &&
      boardDocToken &&
      boardAddonBlockId &&
      boardDataBlockId &&
      boardDataHash === snapshot.contentHash
    ) {
      return {
        updated: false,
        skipped: true,
        reason: "unchanged_hash",
        boardDocToken,
        boardAddonBlockId,
        boardDataBlockId,
        contentHash: snapshot.contentHash,
      };
    }

    if (!boardDocToken || !boardAddonBlockId || !boardDataBlockId) {
      const rebuilt = await this.syncProjectBoardInternal(projectId, { snapshot });
      return {
        updated: true,
        skipped: false,
        selfHealed: true,
        reason: "rebuilt",
        boardDocToken: rebuilt.boardDocToken,
        ...(rebuilt.boardAddonBlockId
          ? { boardAddonBlockId: rebuilt.boardAddonBlockId }
          : {}),
        ...(rebuilt.boardDataBlockId
          ? { boardDataBlockId: rebuilt.boardDataBlockId }
          : {}),
        contentHash: snapshot.contentHash,
      };
    }

    const client = this.getClient(projectId);
    try {
      await patchDocumentBlockText(
        client,
        boardDocToken,
        boardDataBlockId,
        serializeGitGraphDataBlockContent(snapshot),
      );
    } catch (error) {
      if (isTransientOrPermissionDocxError(error)) {
        throw error;
      }
      // Data block was likely deleted manually; self-heal via full board sync (preserving addon if still present).
      const rebuilt = await this.syncProjectBoardInternal(projectId, { snapshot });
      return {
        updated: true,
        skipped: false,
        selfHealed: true,
        reason: "rebuilt",
        boardDocToken: rebuilt.boardDocToken,
        ...(rebuilt.boardAddonBlockId
          ? { boardAddonBlockId: rebuilt.boardAddonBlockId }
          : {}),
        ...(rebuilt.boardDataBlockId
          ? { boardDataBlockId: rebuilt.boardDataBlockId }
          : {}),
        contentHash: snapshot.contentHash,
      };
    }

    const resolvedTabId = project.boardChatTabId?.trim() || cached?.boardChatTabId;
    this.cachedBoardMeta.set(projectId, {
      boardDocToken,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      boardAddonBlockId,
      boardDataBlockId,
      boardDataHash: snapshot.contentHash,
    });

    await this.persistBoardMetadata({
      projectId,
      boardDocToken,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      boardAddonBlockId,
      boardDataBlockId,
      boardDataHash: snapshot.contentHash,
    });

    return {
      updated: true,
      skipped: false,
      reason: "patched",
      boardDocToken,
      boardAddonBlockId,
      boardDataBlockId,
      contentHash: snapshot.contentHash,
    };
  }

  private async persistBoardMetadata(meta: {
    readonly projectId: string;
    readonly boardDocToken: string;
    readonly boardChatTabId?: string;
    readonly boardAddonBlockId?: string;
    readonly boardDataBlockId?: string;
    readonly boardDataHash?: string;
  }): Promise<void> {
    if (this.onPersistBoardMeta) {
      await this.onPersistBoardMeta(meta);
    }

    this.store.updateProjectConfig(meta.projectId, (current) => ({
      ...current,
      boardDocToken: meta.boardDocToken,
      ...(meta.boardChatTabId ? { boardChatTabId: meta.boardChatTabId } : {}),
      ...(meta.boardAddonBlockId ? { boardAddonBlockId: meta.boardAddonBlockId } : {}),
      ...(meta.boardDataBlockId ? { boardDataBlockId: meta.boardDataBlockId } : {}),
      ...(meta.boardDataHash ? { boardDataHash: meta.boardDataHash } : {}),
    }));
  }

  private resolveGitGraphAddonComponentTypeId(): string | undefined {
    try {
      const id = this.store.readFeishuConfig().gitGraphAddonComponentTypeId?.trim();
      return id || undefined;
    } catch {
      return undefined;
    }
  }

  private resolveWebOrigin(): string {
    try {
      return resolveFeishuWebOrigin(this.store.readFeishuConfig());
    } catch {
      return "https://feishu.cn";
    }
  }
}

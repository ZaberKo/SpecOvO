import { collectProjectGitGraphSnapshot } from "../../execution/git-graph-collector.js";
import type { ProjectConfig, WorkflowState } from "../../storage/schemas.js";
import type { SpecovoStore } from "../../storage/store.js";
import {
  formatRoleOverrideTag,
  getWorkflowStageLabel,
  isTerminalWorkflowStage,
  resolveWorkflowReviewDocUrl,
  sortWorkflowsLatestFirst,
} from "../cards/workflow-presentation.js";
import {
  DocxBlockType,
  resolveFeishuWebOrigin,
  type DocxBlockNode,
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
  computeGitGraphSnapshotContentHash,
  serializeGitGraphDataBlockContent,
  type GitGraphSnapshot,
  type GitGraphWorkflowItem,
} from "./git-graph-schema.js";
import {
  FeishuChatMemberNameCache,
  resolveRequesterDisplayName,
  seedMemberNamesFromWorkflows,
} from "./member-names.js";

/** Backward-compatible alias of `ProjectConfig` (board metadata fields are native in `ProjectConfigSchema`). */
export type ProjectConfigWithBoardMeta = ProjectConfig;

/** Backward-compatible alias of `WorkflowState` (single-worktree branch fields are native in `WorkflowStateSchema`). */
export type WorkflowStateWithBranchMeta = WorkflowState;

/**
 * Feishu's universal built-in first-party `<html5-block>` Docs Add-on component type ID
 * (`block_type: 40`, `record: JSON.stringify({ html })`, `<= 500 KB`), available on all
 * tenants including Feishu Free Edition with zero `opdev` configuration.
 */
export const BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID = "blk_6358a421bca0001c190a9805";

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
  /** Optional single-file HTML5 serializer injected by the frontend bundle layer. */
  readonly buildHtml?: (snapshot: GitGraphSnapshot) => string;
  /** Optional pre-resolved `open_id -> displayName` map used when synthesizing a fallback snapshot. */
  readonly memberNames?: ReadonlyMap<string, string>;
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
  readonly force?: boolean;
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
  readonly skippedDocWrite?: boolean;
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
  /** Optional single-file HTML5 builder for the default built-in `<html5-block>` mode. */
  readonly buildHtml?: (snapshot: GitGraphSnapshot) => string;
  /** Optional shared in-memory chat member name cache (shared with `ProjectDashboardController`). */
  readonly memberNameCache?: FeishuChatMemberNameCache;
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

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsonForScriptTag(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isCustomOpdevComponentTypeId(componentTypeId: string | undefined): boolean {
  const trimmed = componentTypeId?.trim();
  return Boolean(trimmed && trimmed !== BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID);
}

/**
 * Minimal self-contained fallback HTML5 document used when a caller invokes
 * `buildProjectBoardDocBlocks` or `ProjectBoardDocSynchronizer` without injecting
 * `buildSelfContainedGitGraphHtml`. Contains zero executable inline scripts and
 * safely embeds the escaped JSON snapshot inside `<script type="application/json">`.
 */
function buildMinimalFallbackBoardHtml(snapshot: GitGraphSnapshot): string {
  const safeProject = escapeHtmlText(snapshot.project);
  const safeDefaultBranch = escapeHtmlText(snapshot.defaultBranch);
  const safeJson = escapeJsonForScriptTag(JSON.stringify(snapshot));
  const activeCount = snapshot.workflows.filter((w) => w.isActive).length;
  const mergedCount = snapshot.workflows.filter((w) => w.stage === "merged").length;

  const rowsHtml = snapshot.workflows
    .slice(0, 50)
    .map((wf) => {
      const title = escapeHtmlText(wf.title || wf.slug);
      const stage = escapeHtmlText(wf.stageLabel);
      const owner = escapeHtmlText(wf.requester);
      const branch = escapeHtmlText(wf.branch || wf.targetBranch || snapshot.defaultBranch);
      return `<li><strong>${title}</strong> [${stage}] — <code>${branch}</code> · ${owner}</li>`;
    })
    .join("");

  return [
    "<!doctype html>",
    '<html lang="en" data-embed-mode="html5-block">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="use-iframe" content="true">',
    '<meta name="html-box-height-mode" content="viewport">',
    `<meta name="description" content="SpecOvO Project Board · ${safeProject}">`,
    `<title>Project Board · ${safeProject}</title>`,
    "</head>",
    "<body>",
    `<main><h1>${safeProject}</h1><p>Default: <code>${safeDefaultBranch}</code> · Active: ${activeCount} · Merged: ${mergedCount}</p><ul>${rowsHtml}</ul></main>`,
    `<script id="specovo-git-graph-data" type="application/json">${safeJson}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function synthesizeFallbackSnapshot(params: BuildProjectBoardDocParams): GitGraphSnapshot {
  const { project, webOrigin } = params;
  const syncedAt = params.syncedAtIso ?? new Date().toISOString();
  const sorted = sortWorkflowsLatestFirst(params.tasks);
  const memberNames = seedMemberNamesFromWorkflows(sorted, params.memberNames);

  const workflows: GitGraphWorkflowItem[] = sorted.map((task) => {
    const isActive = !isTerminalWorkflowStage(task.stage);
    const branchName = task.branch?.trim() || task.codeBranch?.trim();
    const targetBranch =
      task.codeTargetBranch?.trim() || task.codeBaseRef?.trim() || "main";
    const coderLabel = formatRoleOverrideTag("Coder", task.coder, {
      includePermissionAndArgs: false,
    });
    const reviewerLabel = formatRoleOverrideTag("Reviewer", task.reviewer, {
      includePermissionAndArgs: false,
    });
    const reviewDocUrl = resolveWorkflowReviewDocUrl(task, webOrigin, {
      sanitizeForCard: false,
    });

    return {
      slug: task.slug,
      title: task.title?.trim() || task.slug,
      stage: task.stage,
      stageLabel: getWorkflowStageLabel(task.stage),
      isActive,
      ...(task.riskTier ? { riskTier: task.riskTier } : {}),
      requester: resolveRequesterDisplayName(task, memberNames),
      updatedAt: task.updatedAt,
      ...(branchName ? { branch: branchName } : {}),
      ...(task.codeBaseRef?.trim() ? { baseRef: task.codeBaseRef.trim() } : {}),
      ...(task.codeBaseSha?.trim() ? { baseSha: task.codeBaseSha.trim() } : {}),
      targetBranch,
      ...(task.codeCommitSha?.trim() ? { commitSha: task.codeCommitSha.trim() } : {}),
      ...(task.revertCodeCommitSha?.trim()
        ? { revertCommitSha: task.revertCodeCommitSha.trim() }
        : {}),
      spanCommitShas: [],
      ...(coderLabel ? { coderLabel } : {}),
      ...(reviewerLabel ? { reviewerLabel } : {}),
      ...(reviewDocUrl ? { reviewDocUrl } : {}),
      revisionRound: task.revisionRound,
    };
  });

  const base: Omit<GitGraphSnapshot, "contentHash"> = {
    version: 1,
    project: project.name,
    defaultBranch: "main",
    emptyRepo: true,
    truncatedHistory: false,
    syncedAt,
    branches: [],
    tags: [],
    commits: [],
    workflows,
  };

  return {
    ...base,
    contentHash: computeGitGraphSnapshotContentHash(base),
  };
}

/**
 * Builds the **All-in-One HTML5 Project Board Cloud Doc** (`docx`) block tree.
 *
 * - **Default Zero-Config Mode** (`gitGraphAddonComponentTypeId` unset or equal to
 *   `BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID`): emits **strictly 1 root block** — Feishu's
 *   built-in first-party `<html5-block>` (`block_type: 40`, `blk_6358a421bca0001c190a9805`,
 *   `record: JSON.stringify({ html })`) with zero `Callout`, zero native headings/bullets/tables,
 *   and zero trailing `SPECOVO_GIT_GRAPH_DATA_V1` `Code` block.
 * - **Optional Custom `opdev` Override Mode** (`gitGraphAddonComponentTypeId` set to a custom
 *   `blk_... !== BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID`): emits the custom `Docs Add-on` block
 *   paired with the folded `SPECOVO_GIT_GRAPH_DATA_V1` `Code` data block for in-place
 *   `documentBlock.patch` updates.
 */
export function buildProjectBoardDocBlocks(
  params: BuildProjectBoardDocParams,
): BuiltProjectBoardDoc {
  const { project } = params;
  const configuredComponentTypeId = params.gitGraphAddonComponentTypeId?.trim();
  const snapshot = params.gitGraphSnapshot ?? synthesizeFallbackSnapshot(params);
  const title = `Project Board · ${project.name}`;

  if (isCustomOpdevComponentTypeId(configuredComponentTypeId)) {
    const addonTempBlockId = PROJECT_BOARD_GIT_ADDON_TEMP_ID;
    const dataHeadingId = "brd_git_data_h1";
    const dataTempBlockId = PROJECT_BOARD_GIT_DATA_TEMP_ID;

    const blocks: DocxBlockNode[] = [
      {
        block_id: addonTempBlockId,
        block_type: DocxBlockType.AddOns,
        add_ons: {
          component_id: "",
          component_type_id: configuredComponentTypeId!,
          record: buildGitGraphAddonRecord(snapshot),
        },
      },
      {
        block_id: dataHeadingId,
        block_type: DocxBlockType.Heading1,
        heading1: {
          elements: [{ text_run: { content: "Git Graph Sync Data (Auto-managed)" } }],
          style: { folded: true },
        },
      },
      {
        block_id: dataTempBlockId,
        block_type: DocxBlockType.Code,
        code: {
          elements: [
            {
              text_run: {
                content: serializeGitGraphDataBlockContent(snapshot),
              },
            },
          ],
          style: { wrap: true },
        },
      },
    ];

    return {
      title,
      rootBlockIds: [addonTempBlockId, dataHeadingId, dataTempBlockId],
      blocks,
      addonTempBlockId,
      dataTempBlockId,
    };
  }

  // Default zero-config built-in `<html5-block>`: strictly 1 root block.
  const html = (params.buildHtml ?? buildMinimalFallbackBoardHtml)(snapshot);
  const addonTempBlockId = PROJECT_BOARD_GIT_ADDON_TEMP_ID;
  const htmlBlock: DocxBlockNode = {
    block_id: addonTempBlockId,
    block_type: DocxBlockType.AddOns,
    add_ons: {
      component_id: "",
      component_type_id: BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID,
      record: JSON.stringify({ html }),
    },
  };

  return {
    title,
    rootBlockIds: [addonTempBlockId],
    blocks: [htmlBlock],
    addonTempBlockId,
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
  componentTypeId?: string;
}

/**
 * Maintains 1 workflow-state-synced **All-in-One HTML5 Project Board Cloud Doc** (`docx`)
 * per bound project, defaulting out-of-the-box to Feishu's universal built-in `<html5-block>`
 * (`block_type: 40`, `blk_6358a421bca0001c190a9805`) with SHA-256 `boardDataHash`
 * zero-write deduplication (preserving optional custom `opdev` `gitGraphAddonComponentTypeId`
 * + folded `SPECOVO_GIT_GRAPH_DATA_V1` `Code` data block override), and mounts the doc on
 * the Feishu group's top **Chat Tab** (`im.v1.chatTab`), persisting metadata into `project.jsonc`.
 */
export class ProjectBoardDocSynchronizer {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly nowIso: () => string;
  private readonly tabName: string;
  private readonly buildHtml?: (snapshot: GitGraphSnapshot) => string;
  private readonly memberNameCache: FeishuChatMemberNameCache;
  private readonly onPersistBoardMeta?: ProjectBoardDocSynchronizerOptions["onPersistBoardMeta"];
  private readonly cachedBoardMeta = new Map<string, CachedBoardMeta>();
  private readonly projectOpChains = new Map<string, Promise<unknown>>();

  public constructor(options: ProjectBoardDocSynchronizerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.tabName = options.tabName ?? "Project Board";
    this.buildHtml = options.buildHtml;
    this.memberNameCache = options.memberNameCache ?? new FeishuChatMemberNameCache();
    this.onPersistBoardMeta = options.onPersistBoardMeta;
  }

  public getMemberNameCache(): FeishuChatMemberNameCache {
    return this.memberNameCache;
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
   * Creates or updates the project's full-screen **All-in-One HTML5 Project Board Cloud Doc**
   * (`docx`) and mounts/updates the group's top `chat_tab` (`tab_type: "doc"`).
   *
   * Skips all `docx` block-write calls (`0` write calls) when `boardDocToken` and
   * `boardAddonBlockId` already exist and `snapshot.contentHash` matches persisted
   * `boardDataHash` (unless `options?.force === true`, a block was manually deleted, or
   * `gitGraphAddonComponentTypeId` migrated).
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
   * Hash-deduplicated snapshot sync for the Project Board Cloud Doc.
   *
   * Collects `GitGraphSnapshot`; skips OpenAPI completely (`0` calls) when `contentHash`
   * matches persisted `boardDataHash` (unless `force: true`). In custom `opdev` mode,
   * patches ONLY `boardDataBlockId` in-place via `docx.documentBlock.patch`; in default
   * built-in `<html5-block>` mode, updates the single HTML5 block cleanly when the hash
   * changes.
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
    const tracked = next.catch(() => undefined).finally(() => {
      if (this.projectOpChains.get(projectId) === tracked) {
        this.projectOpChains.delete(projectId);
      }
    });
    this.projectOpChains.set(projectId, tracked);
    return next;
  }

  private async resolveProjectMemberNames(
    project: ProjectConfig,
    tasks: readonly WorkflowState[],
    client: FeishuSdkClient,
  ): Promise<ReadonlyMap<string, string>> {
    return this.memberNameCache.resolveForWorkflows({
      chatId: project.chatId,
      tasks,
      client,
    });
  }

  private async verifyLiveBoardAnchorsUnchanged(params: {
    readonly client: FeishuSdkClient;
    readonly boardDocToken: string;
    readonly expectedComponentTypeId: string;
    readonly existingAddonBlockId: string;
    readonly existingDataBlockId?: string;
    readonly isCustomOpdevMode: boolean;
    readonly cachedComponentTypeId?: string;
  }): Promise<boolean> {
    if (
      params.cachedComponentTypeId &&
      params.cachedComponentTypeId !== params.expectedComponentTypeId
    ) {
      return false;
    }
    if (typeof params.client.docx?.documentBlock?.get !== "function") {
      return true;
    }

    const rootChildren = await listDocumentRootChildIds(
      params.client,
      params.boardDocToken,
      { skipIfUnsupported: true },
    );
    if (rootChildren !== undefined) {
      if (!rootChildren.includes(params.existingAddonBlockId)) {
        return false;
      }
      if (params.isCustomOpdevMode) {
        if (!params.existingDataBlockId || !rootChildren.includes(params.existingDataBlockId)) {
          return false;
        }
      } else if (rootChildren.length !== 1) {
        // Legacy multi-block native Docx layout still present -> upgrade cleanly to single HTML5 block.
        return false;
      }
    }

    try {
      const addonBlockRes = await params.client.docx.documentBlock.get({
        path: {
          document_id: params.boardDocToken,
          block_id: params.existingAddonBlockId,
        },
      });
      if (addonBlockRes?.code !== undefined && addonBlockRes.code !== 0) {
        return false;
      }
      const liveComponentTypeId =
        addonBlockRes?.data?.block?.add_ons?.component_type_id?.trim();
      if (liveComponentTypeId && liveComponentTypeId !== params.expectedComponentTypeId) {
        return false;
      }
    } catch {
      // Best-effort verification only when block get throws unexpectedly.
    }

    return true;
  }

  private async syncProjectBoardInternal(
    projectId: string,
    options?: SyncProjectBoardOptions,
  ): Promise<SyncProjectBoardResult> {
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const webOrigin = this.resolveWebOrigin();
    const botName = this.getBotName?.();
    const client = this.getClient(projectId);
    const memberNames = await this.resolveProjectMemberNames(project, tasks, client);

    const configuredComponentTypeId = this.resolveGitGraphAddonComponentTypeId();
    const isCustomOpdevMode = isCustomOpdevComponentTypeId(configuredComponentTypeId);
    const effectiveComponentTypeId = isCustomOpdevMode
      ? configuredComponentTypeId!
      : BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID;

    const snapshot =
      options?.snapshot ??
      (await collectProjectGitGraphSnapshot({
        store: this.store,
        projectId,
        webOrigin,
        nowIso: this.nowIso,
        memberNames,
      }));

    const cached = this.cachedBoardMeta.get(projectId);
    let boardDocToken =
      project.boardDocToken?.trim() || cached?.boardDocToken || "";
    const isExisting = Boolean(boardDocToken);

    const existingAddonBlockId =
      project.boardAddonBlockId?.trim() || cached?.boardAddonBlockId;
    const existingDataBlockId =
      project.boardDataBlockId?.trim() || cached?.boardDataBlockId;
    const existingDataHash =
      project.boardDataHash?.trim() || cached?.boardDataHash;
    const existingTabId =
      project.boardChatTabId?.trim() || cached?.boardChatTabId;

    const modeAnchorsMatch = isCustomOpdevMode
      ? Boolean(existingAddonBlockId && existingDataBlockId)
      : Boolean(existingAddonBlockId && !existingDataBlockId);

    // SHA-256 `boardDataHash` deduplication: skip all `docx` block writes when unchanged!
    if (
      !options?.force &&
      isExisting &&
      modeAnchorsMatch &&
      existingAddonBlockId &&
      existingDataHash === snapshot.contentHash
    ) {
      const anchorsIntact = await this.verifyLiveBoardAnchorsUnchanged({
        client,
        boardDocToken,
        expectedComponentTypeId: effectiveComponentTypeId,
        existingAddonBlockId,
        existingDataBlockId,
        isCustomOpdevMode,
        cachedComponentTypeId: cached?.componentTypeId,
      });

      if (anchorsIntact) {
        const boardDocUrl = `${webOrigin}/docx/${encodeURIComponent(boardDocToken)}`;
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
          boardAddonBlockId: existingAddonBlockId,
          ...(isCustomOpdevMode && existingDataBlockId
            ? { boardDataBlockId: existingDataBlockId }
            : {}),
          boardDataHash: snapshot.contentHash,
          componentTypeId: effectiveComponentTypeId,
        });

        if (resolvedTabId && resolvedTabId !== project.boardChatTabId) {
          await this.persistBoardMetadata({
            projectId,
            boardDocToken,
            boardChatTabId: resolvedTabId,
            boardAddonBlockId: existingAddonBlockId,
            ...(isCustomOpdevMode && existingDataBlockId
              ? { boardDataBlockId: existingDataBlockId }
              : { clearBoardDataBlockId: true }),
            boardDataHash: snapshot.contentHash,
          });
        }

        return {
          boardDocToken,
          boardDocUrl,
          ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
          boardAddonBlockId: existingAddonBlockId,
          ...(isCustomOpdevMode && existingDataBlockId
            ? { boardDataBlockId: existingDataBlockId }
            : {}),
          boardDataHash: snapshot.contentHash,
          chatTabMounted: tabResult.mounted,
          ...(tabResult.error ? { chatTabError: tabResult.error } : {}),
          skippedDocWrite: true,
        };
      }
    }

    const built = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin,
      ...(botName ? { botName } : {}),
      syncedAtIso: this.nowIso(),
      ...(isCustomOpdevMode
        ? { gitGraphAddonComponentTypeId: effectiveComponentTypeId }
        : {}),
      gitGraphSnapshot: snapshot,
      ...(this.buildHtml ? { buildHtml: this.buildHtml } : {}),
      memberNames,
    });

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
    const resolvedDataHash = snapshot.contentHash;

    if (isCustomOpdevMode && built.addonTempBlockId && built.dataTempBlockId) {
      const preserved = await this.trySyncAroundPreservedAddon({
        client,
        boardDocToken,
        isExisting,
        componentTypeId: effectiveComponentTypeId,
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
          componentTypeId: effectiveComponentTypeId,
          addonTempBlockId: built.addonTempBlockId,
          dataTempBlockId: built.dataTempBlockId,
          blockIdMap,
        });
        resolvedAddonBlockId = discovered.boardAddonBlockId;
        resolvedDataBlockId = discovered.boardDataBlockId;
      }
    } else {
      // Default zero-config built-in `<html5-block>` mode: replace doc with strictly 1 root HTML5 block.
      const { blockIdMap } = await replaceDocumentDescendants({
        client,
        documentId: boardDocToken,
        rootBlockIds: built.rootBlockIds,
        blocks: built.blocks,
        clearExisting: isExisting,
        skipClearIfUnsupported: true,
        errorContext: "Failed to populate Project Board Cloud Doc blocks",
      });

      if (built.addonTempBlockId) {
        const discovered = await this.resolveCreatedAddonAndDataBlockIds({
          client,
          boardDocToken,
          componentTypeId: BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID,
          addonTempBlockId: built.addonTempBlockId,
          blockIdMap,
        });
        resolvedAddonBlockId = discovered.boardAddonBlockId;
      }
      resolvedDataBlockId = undefined;
    }

    const boardDocUrl = `${webOrigin}/docx/${encodeURIComponent(boardDocToken)}`;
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
      boardDataHash: resolvedDataHash,
      componentTypeId: effectiveComponentTypeId,
    });

    await this.persistBoardMetadata({
      projectId,
      boardDocToken,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      ...(resolvedAddonBlockId ? { boardAddonBlockId: resolvedAddonBlockId } : {}),
      ...(resolvedDataBlockId
        ? { boardDataBlockId: resolvedDataBlockId }
        : { clearBoardDataBlockId: true }),
      boardDataHash: resolvedDataHash,
    });

    return {
      boardDocToken,
      boardDocUrl,
      ...(resolvedTabId ? { boardChatTabId: resolvedTabId } : {}),
      ...(resolvedAddonBlockId ? { boardAddonBlockId: resolvedAddonBlockId } : {}),
      ...(resolvedDataBlockId ? { boardDataBlockId: resolvedDataBlockId } : {}),
      boardDataHash: resolvedDataHash,
      chatTabMounted: tabResult.mounted,
      ...(tabResult.error ? { chatTabError: tabResult.error } : {}),
      skippedDocWrite: false,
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
            errorContext: "Failed to update Project Board sections",
          });
        }

        return {
          boardAddonBlockId: params.existingAddonBlockId,
          boardDataBlockId: params.existingDataBlockId,
        };
      }
    }

    // Preserve `existingAddonBlockId` while rebuilding surrounding sections + fresh data block.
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
      errorContext: "Failed to update Project Board Git data block",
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
    readonly dataTempBlockId?: string;
    readonly blockIdMap: ReadonlyMap<string, string>;
    readonly knownAddonBlockId?: string;
  }): Promise<{ readonly boardAddonBlockId?: string; readonly boardDataBlockId?: string }> {
    let boardAddonBlockId =
      params.knownAddonBlockId ?? params.blockIdMap.get(params.addonTempBlockId);
    let boardDataBlockId = params.dataTempBlockId
      ? params.blockIdMap.get(params.dataTempBlockId)
      : undefined;

    const needsDataLookup = Boolean(params.dataTempBlockId && !boardDataBlockId);

    if (!boardAddonBlockId || needsDataLookup) {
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
          if (params.dataTempBlockId && !boardDataBlockId) {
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

    if (!boardAddonBlockId || (params.dataTempBlockId && !boardDataBlockId)) {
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
          if (
            params.dataTempBlockId &&
            !boardDataBlockId &&
            rootChildren.includes(params.dataTempBlockId)
          ) {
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
    const project = this.store.readProjectConfig(projectId);
    const tasks = this.store.listWorkflows(projectId);
    const client = this.getClient(projectId);
    const memberNames = await this.resolveProjectMemberNames(project, tasks, client);

    const configuredComponentTypeId = this.resolveGitGraphAddonComponentTypeId();
    const isCustomOpdevMode = isCustomOpdevComponentTypeId(configuredComponentTypeId);
    const effectiveComponentTypeId = isCustomOpdevMode
      ? configuredComponentTypeId!
      : BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID;

    const webOrigin = this.resolveWebOrigin();
    const snapshot = await collectProjectGitGraphSnapshot({
      store: this.store,
      projectId,
      webOrigin,
      nowIso: this.nowIso,
      memberNames,
    });

    const cached = this.cachedBoardMeta.get(projectId);
    const boardDocToken =
      project.boardDocToken?.trim() || cached?.boardDocToken;
    const boardAddonBlockId =
      project.boardAddonBlockId?.trim() || cached?.boardAddonBlockId;
    const boardDataBlockId =
      project.boardDataBlockId?.trim() || cached?.boardDataBlockId;
    const boardDataHash =
      project.boardDataHash?.trim() || cached?.boardDataHash;

    const componentMatches =
      !cached?.componentTypeId || cached.componentTypeId === effectiveComponentTypeId;

    // Default built-in `<html5-block>` mode: single block, hash-deduplicated.
    if (!isCustomOpdevMode) {
      if (
        !options?.force &&
        componentMatches &&
        boardDocToken &&
        boardAddonBlockId &&
        !boardDataBlockId &&
        boardDataHash === snapshot.contentHash
      ) {
        return {
          updated: false,
          skipped: true,
          reason: "unchanged_hash",
          boardDocToken,
          boardAddonBlockId,
          contentHash: snapshot.contentHash,
        };
      }

      const selfHealed = !boardDocToken || !boardAddonBlockId;
      const rebuilt = await this.syncProjectBoardInternal(projectId, {
        snapshot,
        force: true,
      });
      return {
        updated: true,
        skipped: false,
        ...(selfHealed ? { selfHealed: true } : {}),
        reason: "rebuilt",
        boardDocToken: rebuilt.boardDocToken,
        ...(rebuilt.boardAddonBlockId
          ? { boardAddonBlockId: rebuilt.boardAddonBlockId }
          : {}),
        contentHash: snapshot.contentHash,
      };
    }

    // Optional custom `opdev` override mode: in-place `documentBlock.patch` on `boardDataBlockId`.
    if (
      !options?.force &&
      componentMatches &&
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

    if (!componentMatches || !boardDocToken || !boardAddonBlockId || !boardDataBlockId) {
      const rebuilt = await this.syncProjectBoardInternal(projectId, {
        snapshot,
        force: true,
      });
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
      const rebuilt = await this.syncProjectBoardInternal(projectId, {
        snapshot,
        force: true,
      });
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
      componentTypeId: effectiveComponentTypeId,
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
    readonly clearBoardDataBlockId?: boolean;
    readonly boardDataHash?: string;
  }): Promise<void> {
    if (this.onPersistBoardMeta) {
      await this.onPersistBoardMeta({
        projectId: meta.projectId,
        boardDocToken: meta.boardDocToken,
        ...(meta.boardChatTabId ? { boardChatTabId: meta.boardChatTabId } : {}),
        ...(meta.boardAddonBlockId ? { boardAddonBlockId: meta.boardAddonBlockId } : {}),
        ...(meta.boardDataBlockId ? { boardDataBlockId: meta.boardDataBlockId } : {}),
        ...(meta.boardDataHash ? { boardDataHash: meta.boardDataHash } : {}),
      });
    }

    this.store.updateProjectConfig(meta.projectId, (current) => {
      const { boardDataBlockId: _existingDataBlockId, ...withoutDataBlockId } = current;
      const base = meta.clearBoardDataBlockId ? withoutDataBlockId : current;
      return {
        ...base,
        boardDocToken: meta.boardDocToken,
        ...(meta.boardChatTabId ? { boardChatTabId: meta.boardChatTabId } : {}),
        ...(meta.boardAddonBlockId ? { boardAddonBlockId: meta.boardAddonBlockId } : {}),
        ...(meta.boardDataBlockId ? { boardDataBlockId: meta.boardDataBlockId } : {}),
        ...(meta.boardDataHash ? { boardDataHash: meta.boardDataHash } : {}),
      };
    });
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

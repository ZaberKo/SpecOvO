import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID,
  buildProjectBoardDocBlocks,
  buildSinglePageReviewDocBlocks,
  ensureGroupBoardChatTab,
  FeishuChatMemberNameCache,
  ProjectBoardDocSynchronizer,
  reviewSubmissionToSinglePageDocInput,
  validateReviewSubmission,
} from "../../../src/feishu/docs/index.js";
import {
  DocxBlockType,
  type DocxBlockNode,
  type FeishuSdkClient,
} from "../../../src/feishu/types.js";
import {
  createDefaultGlobalConfig,
  SpecovoStore,
  type WorkflowState,
} from "../../../src/storage/index.js";

function createSeededBoardStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "specovo-board-doc-"));
  const homeDir = path.join(root, "specovo-home");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new SpecovoStore({
    homeDir,
    env: { ...process.env, FEISHU_APP_SECRET: "board-secret" },
  });
  store.initializeSync(createDefaultGlobalConfig(), {
    appId: "cli_board_test",
    appSecretEnvVar: "FEISHU_APP_SECRET",
    domain: "feishu",
    globalAdmins: ["ou_admin"],
  });
  store.writeProjectConfig({
    name: "evoclass-viewer",
    repoPath: repoDir,
    chatId: "oc_evoclass",
    maintainers: ["ou_maint_a"],
    members: ["ou_member_1"],
    initialized: true,
    cloudDocsRootToken: "fld_root_evo",
  });
  return { root, store };
}

function makeWorkflow(overrides: Partial<WorkflowState> & { slug: string }): WorkflowState {
  const now = overrides.updatedAt ?? "2026-12-23T12:00:00.000Z";
  return {
    project: "evoclass-viewer",
    threadId: `omt_${overrides.slug}`,
    requesterId: "ou_member_1",
    requesterName: "Dev One",
    stage: "coding",
    revisionRound: 1,
    flaggedDecisions: [],
    checkedDecisions: [],
    approvalState: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createMockBoardClient(options?: {
  failChatTab?: boolean;
  chatMembersPages?: Array<Array<{ member_id: string; name: string }>>;
}) {
  let docSeq = 0;
  let blockSeq = 0;
  const createdDocs: Array<{ docId: string; title: string; folderToken?: string }> = [];
  const writtenBlocks = new Map<string, DocxBlockNode[]>();
  const requestCalls: Array<{ method: string; url: string; data?: unknown }> = [];
  let chatMembersGetCalls = 0;
  let descendantCreateCalls = 0;
  let batchDeleteCalls = 0;
  let chatTabs: Array<{
    tab_id: string;
    tab_name: string;
    tab_type: string;
    tab_content?: { doc?: string };
  }> = [];

  const client = {
    im: {
      chatMembers: {
        get: vi.fn(
          async (payload: { params?: { page_token?: string } }) => {
            chatMembersGetCalls += 1;
            const pages = options?.chatMembersPages ?? [
              [
                { member_id: "ou_fcdd1220f53b91606fc08803973d579d", name: "Zaber" },
                { member_id: "ou_member_1", name: "Dev One" },
              ],
            ];
            const pageIdx = payload.params?.page_token
              ? Number.parseInt(payload.params.page_token, 10)
              : 0;
            const items = pages[pageIdx] ?? [];
            const hasMore = pageIdx + 1 < pages.length;
            return {
              code: 0,
              data: {
                items,
                has_more: hasMore,
                ...(hasMore ? { page_token: String(pageIdx + 1) } : {}),
              },
            };
          },
        ),
      },
    },
    request: vi.fn(async (req: { method: string; url: string; data?: Record<string, unknown> }) => {
      requestCalls.push(req);
      if (req.url.includes("/chat_tabs")) {
        if (options?.failChatTab) {
          return { code: 99991672, msg: "Access denied: missing im:chat.tabs:write scope" };
        }
        if (req.url.endsWith("/list_tabs")) {
          return { code: 0, data: { chat_tabs: chatTabs } };
        }
        if (req.url.endsWith("/update_tabs")) {
          const incoming = (req.data?.chat_tabs ?? []) as typeof chatTabs;
          for (const tab of incoming) {
            const idx = chatTabs.findIndex((t) => t.tab_id === tab.tab_id);
            if (idx >= 0) {
              chatTabs[idx] = tab;
            }
          }
          return { code: 0, data: { chat_tabs: chatTabs } };
        }
        const incoming = (req.data?.chat_tabs ?? []) as Array<{
          tab_name: string;
          tab_type: string;
          tab_content?: { doc?: string };
        }>;
        const created = incoming.map((t, i) => ({
          tab_id: `tab_${chatTabs.length + i + 1}`,
          ...t,
        }));
        chatTabs = [...chatTabs, ...created];
        return { code: 0, data: { chat_tabs: created } };
      }
      return { code: 0, data: {} };
    }),
    docx: {
      document: {
        create: vi.fn(async (payload: { data: { title: string; folder_token?: string } }) => {
          const docId = `doc_board_${++docSeq}`;
          createdDocs.push({
            docId,
            title: payload.data.title,
            folderToken: payload.data.folder_token,
          });
          writtenBlocks.set(docId, []);
          return { code: 0, data: { document: { document_id: docId } } };
        }),
      },
      documentBlock: {
        get: vi.fn(async (payload: { path: { document_id: string; block_id: string } }) => {
          const current = writtenBlocks.get(payload.path.document_id) ?? [];
          if (payload.path.block_id === payload.path.document_id) {
            return {
              code: 0,
              data: {
                block: {
                  block_id: payload.path.document_id,
                  children: current
                    .filter((b) => b.parent_id === payload.path.document_id)
                    .map((b) => b.block_id),
                },
              },
            };
          }
          const found = current.find((b) => b.block_id === payload.path.block_id);
          if (!found) {
            return { code: 1770002, msg: "not found" };
          }
          return { code: 0, data: { block: found } };
        }),
      },
      documentBlockChildren: {
        batchDelete: vi.fn(async (payload: { path: { document_id: string } }) => {
          batchDeleteCalls += 1;
          writtenBlocks.set(payload.path.document_id, []);
          return { code: 0, data: {} };
        }),
      },
      documentBlockDescendant: {
        create: vi.fn(
          async (payload: {
            path: { document_id: string };
            data: { children_id: string[]; descendants: DocxBlockNode[] };
          }) => {
            descendantCreateCalls += 1;
            const relations: Array<{ temporary_block_id: string; block_id: string }> = [];
            const materialized = payload.data.descendants.map((node) => {
              const srvId = `blk_srv_${++blockSeq}`;
              relations.push({ temporary_block_id: node.block_id, block_id: srvId });
              const isRoot = payload.data.children_id.includes(node.block_id);
              return {
                ...node,
                block_id: srvId,
                ...(isRoot ? { parent_id: payload.path.document_id } : {}),
              };
            });
            writtenBlocks.set(payload.path.document_id, materialized);
            return { code: 0, data: { block_id_relations: relations } };
          },
        ),
      },
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    createdDocs,
    writtenBlocks,
    requestCalls,
    getChatTabs: () => chatTabs,
    getChatMembersGetCalls: () => chatMembersGetCalls,
    getDescendantCreateCalls: () => descendantCreateCalls,
    getBatchDeleteCalls: () => batchDeleteCalls,
  };
}

describe("ProjectBoardDocSynchronizer, chat_tab Fallback, Member Names & ReviewSubmissionSchema", () => {
  it("builds a zero-config single <html5-block> Project Board Cloud Doc (zero Callout/prose/code clutter) with resolved requester names", () => {
    const { store } = createSeededBoardStore();
    const project = store.readProjectConfig("evoclass-viewer");
    const tasks = [
      makeWorkflow({
        slug: "oauth-login",
        title: "Add OAuth Login",
        stage: "plan_review",
        riskTier: "yellow",
        requesterId: "ou_fcdd1220f53b91606fc08803973d579d",
        requesterName: undefined,
        gate1DocToken: "doxcn_oauth_plan",
        codeBranch: "specovo/oauth-login",
        codeBaseRef: "main",
      }),
      makeWorkflow({
        slug: "linear-ui",
        title: "Linear Dashboard Polish",
        stage: "coding",
        requesterId: "ou_deadbeef000000000000000000009999",
        requesterName: undefined,
        codeBranch: "specovo/linear-ui",
        coder: { harness: "claude", model: "claude-sonnet-4-6" },
      }),
      makeWorkflow({
        slug: "csv-export",
        title: "Streaming CSV Export",
        stage: "merged",
        codeCommitSha: "abcdef1234567890",
        gate2DocToken: "doxcn_csv_gate2",
      }),
    ];

    const memberNames = new Map<string, string>([
      ["ou_fcdd1220f53b91606fc08803973d579d", "Zaber"],
    ]);

    const built = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin: "https://feishu.cn",
      botName: "SpecOvO",
      syncedAtIso: "2026-12-23T15:30:00.000Z",
      memberNames,
    });

    expect(built.title).toBe("Project Board · evoclass-viewer");
    expect(built.rootBlockIds).toHaveLength(1);
    expect(built.blocks).toHaveLength(1);
    expect(built.addonTempBlockId).toBe(built.rootBlockIds[0]);
    expect(built.dataTempBlockId).toBeUndefined();

    // Zero Callout (🎁), zero Heading/Bullet prose, zero trailing Code block!
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.Callout)).toBe(false);
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.Heading1)).toBe(false);
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.Bullet)).toBe(false);
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.Code)).toBe(false);

    const htmlBlock = built.blocks[0]!;
    expect(htmlBlock.block_type).toBe(DocxBlockType.AddOns);
    expect(htmlBlock.add_ons?.component_id).toBe("");
    expect(htmlBlock.add_ons?.component_type_id).toBe(
      BUILTIN_HTML5_ADDON_COMPONENT_TYPE_ID,
    );
    const parsedRecord = JSON.parse(htmlBlock.add_ons?.record ?? "{}") as { html?: string };
    expect(parsedRecord.html).toContain("<!doctype html>");
    expect(parsedRecord.html).toContain('<meta name="use-iframe" content="true">');
    expect(parsedRecord.html).toContain("Zaber");
    expect(parsedRecord.html).toContain("Member · …9999");
    expect(parsedRecord.html).not.toContain("ou_fcdd1220f53b91606fc08803973d579d");
    expect(parsedRecord.html).not.toContain("ou_deadbeef000000000000000000009999");

    // Injecting custom `buildHtml` serializer is respected directly
    const customHtmlBuilt = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin: "https://feishu.cn",
      buildHtml: (snap) => `<!doctype html><html><body>custom:${snap.project}:${snap.workflows.length}</body></html>`,
    });
    const customRecord = JSON.parse(customHtmlBuilt.blocks[0]?.add_ons?.record ?? "{}") as {
      html?: string;
    };
    expect(customRecord.html).toBe(
      "<!doctype html><html><body>custom:evoclass-viewer:3</body></html>",
    );
  });

  it("creates, deduplicates unchanged hashes with 0 docx writes, updates on workflow transitions, and mounts chat_tab without duplicating tabs", async () => {
    const { store } = createSeededBoardStore();
    store.writeWorkflowState(
      makeWorkflow({
        slug: "add-dark-mode",
        title: "Dark Mode Theme",
        stage: "plan_review",
        riskTier: "green",
        gate1DocToken: "doxcn_dark_plan",
      }),
    );

    const mock = createMockBoardClient();
    const persisted: Array<{
      projectId: string;
      boardDocToken: string;
      boardChatTabId?: string;
      boardAddonBlockId?: string;
      boardDataHash?: string;
    }> = [];

    const sync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      onPersistBoardMeta: (meta) => {
        persisted.push(meta);
      },
    });

    const first = await sync.syncProjectBoard("evoclass-viewer");
    expect(first.boardDocToken).toBe("doc_board_1");
    expect(first.boardDocUrl).toBe("https://feishu.cn/docx/doc_board_1");
    expect(first.boardAddonBlockId).toMatch(/^blk_srv_/);
    expect(first.boardDataBlockId).toBeUndefined();
    expect(first.boardDataHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.chatTabMounted).toBe(true);
    expect(first.boardChatTabId).toBe("tab_1");
    expect(first.skippedDocWrite).toBe(false);
    expect(mock.createdDocs).toHaveLength(1);
    expect(mock.createdDocs[0]?.folderToken).toBe("fld_root_evo");
    expect(mock.getChatTabs()).toHaveLength(1);
    expect(mock.getChatTabs()[0]).toMatchObject({
      tab_name: "Project Board",
      tab_type: "doc",
      tab_content: { doc: "https://feishu.cn/docx/doc_board_1" },
    });
    expect(persisted).toHaveLength(1);
    expect(mock.writtenBlocks.get("doc_board_1")).toHaveLength(1);

    // Repeat sync with zero state/Git change issues ZERO docx write calls & ZERO update_tabs calls!
    const createsBeforeDedup = mock.getDescendantCreateCalls();
    const deletesBeforeDedup = mock.getBatchDeleteCalls();
    const dedup = await sync.syncProjectBoard("evoclass-viewer");
    expect(dedup.boardDocToken).toBe("doc_board_1");
    expect(dedup.skippedDocWrite).toBe(true);
    expect(dedup.boardAddonBlockId).toBe(first.boardAddonBlockId);
    expect(dedup.boardDataHash).toBe(first.boardDataHash);
    expect(mock.getDescendantCreateCalls()).toBe(createsBeforeDedup);
    expect(mock.getBatchDeleteCalls()).toBe(deletesBeforeDedup);
    expect(mock.requestCalls.filter((r) => r.url.endsWith("/update_tabs"))).toHaveLength(0);

    // Workflow state transition updates the single HTML5 block with new hash and keeps chat_tab intact
    store.updateWorkflowState("evoclass-viewer", "add-dark-mode", (c) => ({
      ...c,
      stage: "merged",
      codeCommitSha: "deadbeef1234",
    }));
    const second = await sync.syncProjectBoard("evoclass-viewer");
    expect(second.boardDocToken).toBe("doc_board_1");
    expect(second.skippedDocWrite).toBe(false);
    expect(second.boardDataHash).not.toBe(first.boardDataHash);
    expect(second.chatTabMounted).toBe(true);
    expect(second.boardChatTabId).toBe("tab_1");
    expect(mock.createdDocs).toHaveLength(1);
    expect(mock.getChatTabs()).toHaveLength(1);
    expect(mock.requestCalls.filter((r) => r.url.endsWith("/update_tabs"))).toHaveLength(0);
    const updatedBlock = mock.writtenBlocks.get("doc_board_1")?.[0];
    expect(updatedBlock?.block_type).toBe(DocxBlockType.AddOns);
    expect(updatedBlock?.add_ons?.record).toContain("Merged");

    // Updating when tab_name or boardDocUrl differs triggers update_tabs once
    const updatedTab = await ensureGroupBoardChatTab({
      client: mock.client,
      chatId: "oc_evoclass",
      boardDocUrl: "https://feishu.cn/docx/doc_board_2",
      existingTabId: "tab_1",
      tabName: "Project Board",
    });
    expect(updatedTab).toEqual({ mounted: true, tabId: "tab_1" });
    expect(mock.requestCalls.filter((r) => r.url.endsWith("/update_tabs"))).toHaveLength(1);
    expect(mock.getChatTabs()[0]?.tab_content?.doc).toBe("https://feishu.cn/docx/doc_board_2");
  });

  it("resolves raw ou_... requesterIds via cached paginated im.chatMembers.get and formats unresolved IDs cleanly", async () => {
    const { store } = createSeededBoardStore();
    store.writeWorkflowState(
      makeWorkflow({
        slug: "resolved-via-api",
        title: "Resolved via Chat Members",
        requesterId: "ou_fcdd1220f53b91606fc08803973d579d",
        requesterName: undefined,
      }),
    );
    store.writeWorkflowState(
      makeWorkflow({
        slug: "resolved-page-2",
        title: "Resolved on Page 2",
        requesterId: "ou_page2user00000000000000000002",
        requesterName: undefined,
      }),
    );
    store.writeWorkflowState(
      makeWorkflow({
        slug: "departed-user",
        title: "Departed User Workflow",
        requesterId: "ou_departed000000000000000000cafe",
        requesterName: undefined,
      }),
    );

    const mock = createMockBoardClient({
      chatMembersPages: [
        [{ member_id: "ou_fcdd1220f53b91606fc08803973d579d", name: "Zaber" }],
        [{ member_id: "ou_page2user00000000000000000002", name: "Alice" }],
      ],
    });
    const cache = new FeishuChatMemberNameCache();
    const sync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
      memberNameCache: cache,
    });

    await sync.syncProjectBoard("evoclass-viewer");
    // Paginated once across 2 pages (2 calls total)
    expect(mock.getChatMembersGetCalls()).toBe(2);

    const htmlRecord = mock.writtenBlocks.get("doc_board_1")?.[0]?.add_ons?.record ?? "";
    expect(htmlRecord).toContain("Zaber");
    expect(htmlRecord).toContain("Alice");
    expect(htmlRecord).toContain("Member · …cafe");
    expect(htmlRecord).not.toContain("ou_fcdd1220f53b91606fc08803973d579d");
    expect(htmlRecord).not.toContain("ou_page2user00000000000000000002");
    expect(htmlRecord).not.toContain("ou_departed000000000000000000cafe");

    // Subsequent syncs hit in-memory cache (0 additional chatMembers.get calls even for departed user!)
    await sync.syncProjectBoard("evoclass-viewer", { force: true });
    expect(mock.getChatMembersGetCalls()).toBe(2);
  });

  it("degrades gracefully without throwing when im.v1.chatTab permission or API is unavailable", async () => {
    const { store } = createSeededBoardStore();
    const mock = createMockBoardClient({ failChatTab: true });

    const sync = new ProjectBoardDocSynchronizer({
      store,
      getClient: () => mock.client,
    });

    const result = await sync.syncProjectBoard("evoclass-viewer");
    expect(result.boardDocToken).toBe("doc_board_1");
    expect(result.boardDocUrl).toBe("https://feishu.cn/docx/doc_board_1");
    expect(result.chatTabMounted).toBe(false);
    expect(result.chatTabError).toContain("im:chat.tabs:write");

    // Also handles missing `client.request` cleanly
    const noRequestResult = await ensureGroupBoardChatTab({
      client: {} as FeishuSdkClient,
      chatId: "oc_evoclass",
      boardDocUrl: "https://feishu.cn/docx/doc_board_1",
    });
    expect(noRequestResult.mounted).toBe(false);
    expect(noRequestResult.error).toContain("unavailable");
  });

  it("validates ReviewSubmissionSchema via TypeBox and maps cleanly into 3-layer folded Review Cloud Doc blocks", () => {
    // Rejects invalid payload (missing required goal / empty items)
    expect(() =>
      validateReviewSubmission({
        title: "Missing Goal",
        items: [],
      }),
    ).toThrow(/Invalid ReviewSubmission JSON/);

    const validated = validateReviewSubmission({
      title: "Add Rate Limiter Middleware",
      goal: "Throttle abusive API bursts with a 100 req/min sliding window per tenant.",
      outOfScope: ["Distributed Redis clustering"],
      removedOrBreaking: ["Legacy X-RateLimit-Old header removed"],
      items: [
        {
          id: "limit_window",
          tier: "yellow",
          takeaway: "Default to 100 requests per 60s window when tenant override is unset",
          key: "AI-assumed default aligned with current p99 peak traffic (62 req/min).",
          full: "### Requirement: Default Limit\nThe gateway SHALL enforce 100 req/min per tenant.",
          sourcePath: "specs/api/rate-limit.md",
        },
        {
          id: "retry_after",
          tier: "green",
          takeaway: "Return HTTP 429 with standard Retry-After header in seconds",
          key: "Standard RFC-9110 retry semantics.",
          full: "### Requirement: Retry-After\nHTTP 429 responses MUST include integer Retry-After.",
          ioSampleCode: "HTTP/1.1 429 Too Many Requests\nRetry-After: 12",
          screenshots: ["rate-limit-toast.png"],
        },
      ],
    });

    const docInput = reviewSubmissionToSinglePageDocInput({
      phase: "acceptance",
      taskSlug: "add-rate-limiter",
      revisionRound: 1,
      submission: validated,
    });
    expect(docInput.gate).toBe("gate_2");
    expect(docInput.items).toHaveLength(2);
    expect(docInput.items[1]?.screenshots).toEqual([{ filePath: "rate-limit-toast.png" }]);

    const built = buildSinglePageReviewDocBlocks(docInput);
    const l2Headings = built.blocks.filter((b) => b.block_type === DocxBlockType.Heading2);
    // Risk-asymmetric default: yellow expanded (`false`), green collapsed (`true`)
    expect(l2Headings.map((h) => h.heading2?.style?.folded)).toEqual([false, true]);
    expect(built.pendingUploads).toHaveLength(1);
    expect(built.pendingUploads[0]?.screenshot.filePath).toBe("rate-limit-toast.png");
  });
});

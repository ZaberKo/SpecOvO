import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildProjectBoardDocBlocks,
  buildSinglePageReviewDocBlocks,
  ensureGroupBoardChatTab,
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

function createMockBoardClient(options?: { failChatTab?: boolean }) {
  let docSeq = 0;
  const createdDocs: Array<{ docId: string; title: string; folderToken?: string }> = [];
  const writtenBlocks = new Map<string, DocxBlockNode[]>();
  const requestCalls: Array<{ method: string; url: string; data?: unknown }> = [];
  let chatTabs: Array<{
    tab_id: string;
    tab_name: string;
    tab_type: string;
    tab_content?: { doc?: string };
  }> = [];

  const client = {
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
        get: vi.fn(async (payload: { path: { document_id: string } }) => {
          const current = writtenBlocks.get(payload.path.document_id) ?? [];
          return {
            code: 0,
            data: {
              block: {
                children: current
                  .filter((b) => b.parent_id === payload.path.document_id)
                  .map((b) => b.block_id),
              },
            },
          };
        }),
      },
      documentBlockChildren: {
        batchDelete: vi.fn(async (payload: { path: { document_id: string } }) => {
          writtenBlocks.set(payload.path.document_id, []);
          return { code: 0, data: {} };
        }),
      },
      documentBlockDescendant: {
        create: vi.fn(
          async (payload: { path: { document_id: string }; data: { descendants: DocxBlockNode[] } }) => {
            writtenBlocks.set(payload.path.document_id, payload.data.descendants);
            return { code: 0, data: {} };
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
  };
}

describe("ProjectBoardDocSynchronizer, chat_tab Fallback & ReviewSubmissionSchema", () => {
  it("builds a Linear-style full-screen Project Board Cloud Doc grouped by Awaiting Approval, Active, and History with Review Doc links", () => {
    const { store } = createSeededBoardStore();
    const project = store.readProjectConfig("evoclass-viewer");
    const tasks = [
      makeWorkflow({
        slug: "oauth-login",
        title: "Add OAuth Login",
        stage: "plan_review",
        riskTier: "yellow",
        gate1DocToken: "doxcn_oauth_plan",
        codeBranch: "specovo/oauth-login",
        codeBaseRef: "main",
      }),
      makeWorkflow({
        slug: "linear-ui",
        title: "Linear Dashboard Polish",
        stage: "coding",
        codeBranch: "specovo/linear-ui",
        coder: { harness: "claude", model: "claude-sonnet-4-6" },
      }),
      makeWorkflow({
        slug: "grill-intake",
        title: "Voice Notes Grill",
        stage: "intake",
        codeBranch: "specovo/grill-intake",
      }),
      makeWorkflow({
        slug: "csv-export",
        title: "Streaming CSV Export",
        stage: "merged",
        codeCommitSha: "abcdef1234567890",
        gate2DocToken: "doxcn_csv_gate2",
      }),
    ];

    const built = buildProjectBoardDocBlocks({
      project,
      tasks,
      webOrigin: "https://feishu.cn",
      botName: "SpecOvO",
      syncedAtIso: "2026-12-23T15:30:00.000Z",
    });

    expect(built.title).toBe("Project Board · evoclass-viewer");
    const serialized = JSON.stringify(built.blocks);
    expect(serialized).toContain("Awaiting Approval (1)");
    expect(serialized).toContain("Active Workflows (2)");
    expect(serialized).toContain("Recent History (1)");
    expect(serialized).toContain("[Grill]");
    expect(serialized).toContain("[Apply]");
    expect(serialized).toContain("[Plan Review");
    expect(serialized).toContain("[Merged]");
    expect(serialized).not.toContain("Spec Intake");
    expect(serialized).not.toContain("[Coding]");
    expect(serialized).not.toContain("[Verifying]");
    expect(serialized).not.toContain("[Merging]");
    expect(serialized).toContain("https://feishu.cn/docx/doxcn_oauth_plan");
    expect(serialized).toContain("https://feishu.cn/docx/doxcn_csv_gate2");
    expect(serialized).toContain("specovo/oauth-login (base: main)");
    expect(serialized).toContain("Coder=claude/claude-sonnet-4-6");
    expect(built.blocks.some((b) => b.block_type === DocxBlockType.Callout)).toBe(true);
  });

  it("creates and updates the Project Board Cloud Doc and mounts/updates the group top chat_tab without duplicating tabs", async () => {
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
    const persisted: Array<{ projectId: string; boardDocToken: string; boardChatTabId?: string }> =
      [];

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
    expect(first.chatTabMounted).toBe(true);
    expect(first.boardChatTabId).toBe("tab_1");
    expect(mock.createdDocs).toHaveLength(1);
    expect(mock.createdDocs[0]?.folderToken).toBe("fld_root_evo");
    expect(mock.getChatTabs()).toHaveLength(1);
    expect(mock.getChatTabs()[0]).toMatchObject({
      tab_name: "Project Board",
      tab_type: "doc",
      tab_content: { doc: "https://feishu.cn/docx/doc_board_1" },
    });
    expect(persisted).toHaveLength(1);

    // Second sync reuses existing doc token and skips redundant chat_tabs/update_tabs when tab_name & doc URL already match!
    store.updateWorkflowState("evoclass-viewer", "add-dark-mode", (c) => ({
      ...c,
      stage: "merged",
      codeCommitSha: "deadbeef1234",
    }));
    const second = await sync.syncProjectBoard("evoclass-viewer");
    expect(second.boardDocToken).toBe("doc_board_1");
    expect(second.chatTabMounted).toBe(true);
    expect(second.boardChatTabId).toBe("tab_1");
    expect(mock.createdDocs).toHaveLength(1);
    expect(mock.getChatTabs()).toHaveLength(1);
    expect(mock.requestCalls.filter((r) => r.url.endsWith("/update_tabs"))).toHaveLength(0);
    expect(JSON.stringify(mock.writtenBlocks.get("doc_board_1"))).toContain("Recent History (1)");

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

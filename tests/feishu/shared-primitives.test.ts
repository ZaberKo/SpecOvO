import { describe, expect, it } from "vitest";
import * as feishu from "../../src/feishu/index.js";
import {
  computeRehydratedCardSequence,
  createAndReplyCard,
  createAndSendCard,
  isDeletedOrInvalidCardError,
  sendEphemeralCard,
  tryDeleteEphemeralCard,
  tryDeleteMessage,
  tryPinMessage,
  tryPutTopNotice,
  tryUnpinMessage,
} from "../../src/feishu/cards/card-transport.js";
import {
  formatMarkdownBranchSummary,
  formatPlainBranchSummary,
  formatRoleOverrideTag,
  formatUtcMinuteTimestamp,
  getProgressStagePresentation,
  getRiskTierBadge,
  getWorkflowStageBadge,
  getWorkflowStageLabel,
  isApprovalWorkflowStage,
  isTerminalWorkflowStage,
  riskTierEmojiPrefix,
  sortWorkflowsLatestFirst,
} from "../../src/feishu/cards/workflow-presentation.js";
import {
  clearExistingDocumentChildren,
  replaceDocumentDescendants,
} from "../../src/feishu/docs/docx-client.js";
import {
  FeishuThreadRouter,
  GroupRoleSynchronizer,
  parseFeishuCreateTimeMs,
  parseFeishuMessageContent,
} from "../../src/feishu/gateway/index.js";
import {
  isAuthorizedCallbackMember,
  isAuthorizedProjectMaintainer,
  isAuthorizedProjectMember,
  isGlobalAdmin,
  isGlobalAdminAsync,
} from "../../src/feishu/rbac.js";
import {
  DocxBlockType,
  type CardKitV2Card,
  type FeishuProjectStoreAdapter,
  type FeishuSdkClient,
} from "../../src/feishu/types.js";

describe("Extracted Feishu shared primitives and barrel seams", () => {
  it("exposes card-transport, workflow-presentation, docx-client, rbac, and gateway parser exports from barrels", () => {
    expect(typeof feishu.isGlobalAdmin).toBe("function");
    expect(typeof feishu.isAuthorizedProjectMember).toBe("function");
    expect(typeof feishu.cards.createAndSendCard).toBe("function");
    expect(typeof feishu.cards.computeRehydratedCardSequence).toBe("function");
    expect(typeof feishu.cards.getWorkflowStageBadge).toBe("function");
    expect(typeof feishu.docs.replaceDocumentDescendants).toBe("function");
    expect(typeof feishu.gateway.parseFeishuMessageContent).toBe("function");
    expect(typeof feishu.gateway.parseFeishuCreateTimeMs).toBe("function");
  });

  it("centralizes RBAC checks across globalAdmins, project maintainers, members, and callback resolvers", async () => {
    const project = {
      name: "demo",
      repoPath: "/tmp/demo",
      maintainers: ["ou_maint"],
      members: ["ou_member"],
    };
    const cfg = { globalAdmins: ["ou_admin"] };

    expect(isGlobalAdmin(cfg, "ou_admin")).toBe(true);
    expect(isGlobalAdmin(cfg, "ou_other")).toBe(false);
    expect(isGlobalAdmin(() => { throw new Error("boom"); }, "ou_admin")).toBe(false);
    expect(await isGlobalAdminAsync(async () => cfg, "ou_admin")).toBe(true);
    expect(await isGlobalAdminAsync(async () => { throw new Error("boom"); }, "ou_admin")).toBe(false);

    expect(isAuthorizedProjectMaintainer(project, "ou_maint")).toBe(true);
    expect(isAuthorizedProjectMaintainer(project, "ou_member")).toBe(false);
    expect(
      isAuthorizedProjectMaintainer(project, "ou_admin", {
        allowGlobalAdminWhenUninitialized: true,
        initialized: false,
        feishuConfig: cfg,
      }),
    ).toBe(true);
    expect(
      isAuthorizedProjectMaintainer(project, "ou_admin", {
        allowGlobalAdminWhenUninitialized: true,
        initialized: true,
        feishuConfig: cfg,
      }),
    ).toBe(false);

    expect(isAuthorizedProjectMember(project, "ou_maint")).toBe(true);
    expect(isAuthorizedProjectMember(project, "ou_member")).toBe(true);
    expect(isAuthorizedProjectMember(project, "ou_outsider")).toBe(false);
    expect(
      isAuthorizedProjectMember(project, "ou_admin", {
        allowGlobalAdmin: true,
        feishuConfig: cfg,
      }),
    ).toBe(true);

    expect(
      await isAuthorizedCallbackMember("ou_removed_req", {
        isAuthorizedMember: () => false,
        requesterId: "ou_removed_req",
      }),
    ).toBe(false);
    expect(
      await isAuthorizedCallbackMember("ou_maint", {
        checkMaintainersFirst: true,
        preloadedMaintainers: [{ openId: "ou_maint" }],
        isAuthorizedMember: () => false,
      }),
    ).toBe(true);
  });

  it("handles CardKit create/send/reply, pin/unpin, top_notice, delete, and sequence/gone error helpers", async () => {
    expect(computeRehydratedCardSequence(1_734_600_000_000)).toBe(34_600_000);
    expect(
      isDeletedOrInvalidCardError({
        code: 300309,
        msg: "ErrMsg: sequence number compare failed;",
      }),
    ).toBe(false);
    expect(
      isDeletedOrInvalidCardError({
        code: 300309,
        msg: 'card "card_1" not found (deleted)',
      }),
    ).toBe(true);
    expect(
      isDeletedOrInvalidCardError(Object.assign(new Error("card unavailable"), { code: 300310 })),
    ).toBe(true);

    const calls: string[] = [];
    const sampleCard: CardKitV2Card = {
      schema: "2.0",
      body: {
        elements: [{ tag: "markdown", content: "ok" }],
      },
    };
    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => {
              calls.push("card.create");
              return { code: 0, data: { card_id: "card_abc" } };
            },
          },
        },
      },
      im: {
        message: {
          create: async () => {
            calls.push("im.create");
            return { code: 0, data: { message_id: "om_sent" } };
          },
          reply: async () => {
            calls.push("im.reply");
            return { code: 0, data: { message_id: "om_reply", thread_id: "omt_1" } };
          },
        },
      },
      request: async (req: { method: string; url: string }) => {
        calls.push(`${req.method} ${req.url}`);
        if (req.method === "GET" && req.url === "/open-apis/im/v1/pins") {
          return { code: 0, data: { items: [{ message_id: "om_already_pinned" }] } };
        }
        return { code: 0, data: {} };
      },
    } as unknown as FeishuSdkClient;

    const sent = await createAndSendCard({
      client: mockClient,
      receiveIdType: "chat_id",
      receiveId: "oc_1",
      card: sampleCard,
    });
    expect(sent).toEqual({ cardId: "card_abc", messageId: "om_sent" });

    const replied = await createAndReplyCard({
      client: mockClient,
      replyToMessageId: "om_root",
      card: sampleCard,
    });
    expect(replied).toEqual({
      cardId: "card_abc",
      messageId: "om_reply",
      threadId: "omt_1",
    });

    expect(await tryPinMessage(mockClient, "om_already_pinned", "oc_1")).toBe(true);
    expect(calls).not.toContain("POST /open-apis/im/v1/pins");
    expect(await tryPinMessage(mockClient, "om_new_pin", "oc_1")).toBe(true);
    expect(calls).toContain("POST /open-apis/im/v1/pins");
    expect(await tryUnpinMessage(mockClient, "om_new_pin")).toBe(true);
    expect(calls).toContain("DELETE /open-apis/im/v1/pins/om_new_pin");
    expect(await tryPutTopNotice(mockClient, "oc_1", "om_sent")).toBe(true);
    expect(await tryDeleteMessage(mockClient, "om_sent")).toBe(true);
    expect(calls).toContain("DELETE /open-apis/im/v1/messages/om_sent");

    await sendEphemeralCard({
      client: mockClient,
      chatId: "oc_1",
      openId: "ou_1",
      card: sampleCard,
    });
    expect(calls).toContain("POST /open-apis/ephemeral/v1/send");
    expect(await tryDeleteEphemeralCard(mockClient, "om_ephem_1")).toBe(true);
    expect(calls).toContain("POST /open-apis/ephemeral/v1/delete");
  });

  it("formats workflow stage, risk, timestamp, branch, and override summaries consistently", () => {
    expect(isTerminalWorkflowStage("merged")).toBe(true);
    expect(isTerminalWorkflowStage("reverted")).toBe(true);
    expect(isTerminalWorkflowStage("coding")).toBe(false);
    expect(isApprovalWorkflowStage("plan_review")).toBe(true);
    expect(isApprovalWorkflowStage("outcome_review")).toBe(true);
    expect(isApprovalWorkflowStage("verifying")).toBe(false);

    expect(getWorkflowStageLabel("initializing")).toBe("Init");
    expect(getWorkflowStageBadge("initializing")).toEqual({ label: "Init", color: "neutral" });
    expect(getProgressStagePresentation("initializing").pillColor).toBe("blue");
    expect(getRiskTierBadge("yellow")).toMatchObject({ label: "Confirm", color: "yellow" });
    expect(riskTierEmojiPrefix("red")).toBe("🔴 ");
    expect(formatUtcMinuteTimestamp("2026-12-25T20:15:42.000Z")).toBe("2026-12-25 20:15 UTC");

    expect(
      formatRoleOverrideTag("Coder", {
        harness: "codex",
        model: "gpt-5",
        permission: "auto",
        args: ["--fast"],
      }),
    ).toBe("Coder=codex/gpt-5/perm=auto/+1args");
    expect(
      formatRoleOverrideTag(
        "Coder",
        { harness: "codex", model: "gpt-5", permission: "auto", args: ["--fast"] },
        { includePermissionAndArgs: false },
      ),
    ).toBe("Coder=codex/gpt-5");

    const sampleTask = {
      slug: "feat-1",
      stage: "plan_review" as const,
      branch: "specovo/feat-1",
      codeBaseRef: "main",
      updatedAt: "2026-12-25T20:00:00.000Z",
    };
    expect(formatPlainBranchSummary(sampleTask)).toBe("specovo/feat-1 (base: main)");
    expect(formatMarkdownBranchSummary(sampleTask)).toBe("`specovo/feat-1` ← `main`");

    const sorted = sortWorkflowsLatestFirst([
      { slug: "b", updatedAt: "2026-12-25T10:00:00.000Z" },
      { slug: "a", updatedAt: "2026-12-25T12:00:00.000Z" },
    ]);
    expect(sorted.map((s) => s.slug)).toEqual(["a", "b"]);
  });

  it("clears and populates docx descendants while mapping temporary block_id_relations", async () => {
    const ops: string[] = [];
    const client = {
      docx: {
        documentBlock: {
          get: async () => {
            ops.push("get");
            return { code: 0, data: { block: { children: ["old_1", "old_2"] } } };
          },
        },
        documentBlockChildren: {
          batchDelete: async (payload: { data: { start_index: number; end_index: number } }) => {
            ops.push(`delete:${payload.data.start_index}..${payload.data.end_index}`);
            return { code: 0 };
          },
        },
        documentBlockDescendant: {
          create: async () => {
            ops.push("insert");
            return {
              code: 0,
              data: {
                block_id_relations: [{ temporary_block_id: "tmp_1", block_id: "srv_1" }],
              },
            };
          },
        },
      },
    } as unknown as FeishuSdkClient;

    await clearExistingDocumentChildren({ docx: {} } as unknown as FeishuSdkClient, "doc_1", {
      skipIfUnsupported: true,
    });

    const { blockIdMap } = await replaceDocumentDescendants({
      client,
      documentId: "doc_1",
      rootBlockIds: ["tmp_1"],
      blocks: [
        {
          block_id: "tmp_1",
          block_type: DocxBlockType.Text,
          text: { elements: [{ text_run: { content: "hello" } }] },
        },
      ],
      clearExisting: true,
    });

    expect(ops).toEqual(["get", "delete:0..2", "insert"]);
    expect(blockIdMap.get("tmp_1")).toBe("srv_1");
  });

  it("supports store.hasPersistedThread adapter hook on FeishuThreadRouter and message parser helpers", async () => {
    expect(
      parseFeishuMessageContent(
        {
          messageType: "text",
          content: JSON.stringify({ text: "@_user_1 ship feature" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "SpecOvO" }],
        },
        "ou_bot",
      ),
    ).toEqual({
      rawText: "@_user_1 ship feature",
      cleanText: "ship feature",
      isBotMention: true,
      segments: [{ kind: "text", text: "ship feature" }],
      attachments: [],
    });
    expect(parseFeishuCreateTimeMs("1700000000")).toBe(1_700_000_000_000);

    const queries: Array<{ scope: string; threadId: string }> = [];
    const store: FeishuProjectStoreAdapter = {
      readFeishuConfig: () => ({
        appId: "cli_1",
        botOpenId: "ou_bot",
        globalAdmins: ["ou_admin"],
      }),
      getProject: (id) =>
        id === "alpha"
          ? {
              name: "alpha",
              repoPath: "/tmp/alpha",
              chatId: "oc_alpha",
              maintainers: ["ou_maint"],
              members: [],
              initialized: true,
            }
          : undefined,
      listProjects: () => [
        {
          name: "alpha",
          repoPath: "/tmp/alpha",
          chatId: "oc_alpha",
          maintainers: ["ou_maint"],
          members: [],
          initialized: true,
        },
      ],
      hasPersistedThread: (query) => {
        queries.push({ scope: query.scope, threadId: query.threadId });
        return query.scope === "project" && query.threadId === "omt_persisted";
      },
      updateProjectRoles: () => undefined,
    };

    const roleSync = new GroupRoleSynchronizer({
      store,
      getClient: () => undefined,
    });
    const routed: string[] = [];
    const router = new FeishuThreadRouter({
      store,
      roleSync,
      getClient: () => undefined,
      onOrchestratorTurn: (turn) => {
        routed.push(`${turn.projectId}:${turn.threadId}:${turn.text}`);
      },
    });

    const outcome = await router.handleIncomingEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_maint" } },
      message: {
        message_id: "om_followup",
        thread_id: "omt_persisted",
        root_id: "om_root",
        chat_id: "oc_alpha",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "resume without mention" }),
      },
    });

    expect(outcome.kind).toBe("routed_to_orchestrator");
    expect(queries).toContainEqual({ scope: "project", threadId: "omt_persisted" });
    expect(routed).toEqual(["alpha:omt_persisted:resume without mention"]);
  });
});

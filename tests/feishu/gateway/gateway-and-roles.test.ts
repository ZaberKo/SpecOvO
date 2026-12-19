import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalCardsController, APPROVAL_CARD_ACTIONS } from "../../../src/feishu/cards/index.js";
import {
  DEFAULT_PRE_INIT_BLOCK_REPLY,
  MultiProjectFeishuGateway,
  type FeishuWsClientLike,
} from "../../../src/feishu/gateway/index.js";
import type {
  FeishuIncomingMessageEvent,
  FeishuSdkClient,
  ProjectRoleRoster,
  RoutedOrchestratorTurn,
} from "../../../src/feishu/types.js";
import { MissingSecretEnvError, SpecovoStore } from "../../../src/storage/index.js";

interface MockFeishuEnvironment {
  client: FeishuSdkClient;
  wsClient: FeishuWsClientLike & { started: boolean; closed: boolean };
  chatOwnerId: string;
  chatManagers: string[];
  chatMembers: Array<{ member_id: string; name: string }>;
  repliesSent: Array<{
    replyToMessageId: string;
    msgType: string;
    replyInThread: boolean;
    content: string;
  }>;
  dmsSent: Array<{
    receiveId: string;
    msgType: string;
    content: string;
  }>;
  cardsUpdated: Array<{ cardId: string; cardJson: string }>;
}

function createMockFeishuEnv(init: {
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
  botOpenId?: string;
}): MockFeishuEnvironment {
  let cardCounter = 0;
  let replyCounter = 0;

  const envObj: MockFeishuEnvironment = {
    chatOwnerId: init.ownerId,
    chatManagers: [...init.managers],
    chatMembers: [...init.members],
    repliesSent: [],
    dmsSent: [],
    cardsUpdated: [],
    wsClient: {
      started: false,
      closed: false,
      async start() {
        this.started = true;
      },
      close() {
        this.closed = true;
      },
    },
    client: {} as FeishuSdkClient,
  };

  envObj.client = {
    request: vi.fn(async (opts: { url?: string }) => {
      if (opts.url === "/open-apis/bot/v3/info") {
        return {
          code: 0,
          bot: { open_id: init.botOpenId ?? "ou_bot_default" },
        };
      }
      return { code: 0, data: {} };
    }) as unknown as FeishuSdkClient["request"],
    im: {
      chat: {
        get: vi.fn(async () => ({
          code: 0,
          data: {
            owner_id: envObj.chatOwnerId,
            user_manager_id_list: [...envObj.chatManagers],
          },
        })),
      },
      chatMembers: {
        get: vi.fn(async (payload?: { params?: { page_token?: string } }) => {
          const pageToken = payload?.params?.page_token;
          if (!pageToken) {
            const firstHalf = envObj.chatMembers.slice(0, 2);
            const hasMore = envObj.chatMembers.length > 2;
            return {
              code: 0,
              data: {
                items: firstHalf,
                has_more: hasMore,
                ...(hasMore ? { page_token: "page_2" } : {}),
              },
            };
          }
          return {
            code: 0,
            data: {
              items: envObj.chatMembers.slice(2),
              has_more: false,
            },
          };
        }),
      },
      message: {
        reply: vi.fn(
          async (payload: {
            path: { message_id: string };
            data: { msg_type: string; reply_in_thread?: boolean; content: string };
          }) => {
            replyCounter += 1;
            envObj.repliesSent.push({
              replyToMessageId: payload.path.message_id,
              msgType: payload.data.msg_type,
              replyInThread: Boolean(payload.data.reply_in_thread),
              content: payload.data.content,
            });
            return {
              code: 0,
              data: {
                message_id: `om_reply_${replyCounter}`,
                thread_id: `omt_for_${payload.path.message_id}`,
              },
            };
          },
        ),
        create: vi.fn(
          async (payload: {
            data: { receive_id: string; msg_type: string; content: string };
          }) => {
            replyCounter += 1;
            envObj.dmsSent.push({
              receiveId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              content: payload.data.content,
            });
            return {
              code: 0,
              data: {
                message_id: `om_dm_${replyCounter}`,
              },
            };
          },
        ),
      },
    } as unknown as FeishuSdkClient["im"],
    cardkit: {
      v1: {
        card: {
          create: vi.fn(async () => ({
            code: 0,
            data: { card_id: `card_${++cardCounter}` },
          })),
          update: vi.fn(
            async (payload: { path: { card_id: string }; data: { card: { data: string } } }) => {
              envObj.cardsUpdated.push({
                cardId: payload.path.card_id,
                cardJson: payload.data.card.data,
              });
              return { code: 0, data: {} };
            },
          ),
          settings: vi.fn(async () => ({ code: 0, data: {} })),
        },
        cardElement: {
          content: vi.fn(async () => ({ code: 0, data: {} })),
          update: vi.fn(async () => ({ code: 0, data: {} })),
        },
      },
    } as unknown as FeishuSdkClient["cardkit"],
    docx: {} as FeishuSdkClient["docx"],
    drive: {} as FeishuSdkClient["drive"],
  };

  return envObj;
}

describe("Task 3.1: Multi-Project Feishu Gateway, Live Group Role Sync & Sub-Thread Router", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoA: string;
  let repoB: string;
  let store: SpecovoStore;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-feishu-gw-"));
    specovoHome = path.join(tempRoot, "home");
    repoA = path.join(tempRoot, "repo-order");
    repoB = path.join(tempRoot, "repo-billing");
    await fs.mkdir(repoA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });

    store = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        FEISHU_ORDER_SECRET: "order-test-secret-val",
        FEISHU_BILLING_SECRET: "billing-test-secret-val",
      },
    });
    store.initializeSync();
  });

  afterEach(async () => {
    // Leave zero dangling connections; temp dirs reside in /tmp and clean up via fs without `rm` shell commands.
  });

  it("syncs group roles on startup and immediately promotes chat_managers to Maintainer on chat events", async () => {
    store.writeProjectConfig({
      id: "order-svc",
      repoPath: repoA,
      baseBranch: "develop",
      appId: "cli_order_app",
      appSecretEnvVar: "FEISHU_ORDER_SECRET",
      botOpenId: "ou_order_bot",
      chatId: "oc_order_group",
      maintainers: [],
      members: [],
      initialized: true,
      defaults: { coder: "cc", reviewer: "codex" },
    });

    const mockEnv = createMockFeishuEnv({
      ownerId: "ou_owner",
      managers: ["ou_admin_initial"],
      members: [
        { member_id: "ou_owner", name: "Alice Owner" },
        { member_id: "ou_admin_initial", name: "Bob Admin" },
        { member_id: "ou_123", name: "Charlie Dev" },
        { member_id: "ou_456", name: "Dana Member" },
        { member_id: "ou_order_bot", name: "Order Bot" },
      ],
      botOpenId: "ou_order_bot",
    });

    const roleRefreshCallbacks: Array<{ projectId: string; roster: ProjectRoleRoster }> = [];
    const gateway = new MultiProjectFeishuGateway({
      store,
      env: { FEISHU_ORDER_SECRET: "order-test-secret-val" },
      onOrchestratorTurn: () => {},
      onRolesUpdated: (projectId, roster) => {
        roleRefreshCallbacks.push({ projectId, roster });
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    const conn = await gateway.startProject("order-svc");
    expect(mockEnv.wsClient.started).toBe(true);

    // Startup paginated role sync persisted directly to `projects/order-svc/project.jsonc`
    const afterStart = store.readProjectConfig("order-svc");
    expect(afterStart.maintainers).toEqual(["ou_admin_initial", "ou_owner"]);
    expect(afterStart.members).toEqual(["ou_123", "ou_456"]);
    expect(roleRefreshCallbacks).toHaveLength(1);

    // Before promotion, `ou_123` is rejected when trying to approve Gate 1
    const approvalController = new ApprovalCardsController({
      client: mockEnv.client,
      approvalSessionId: "sess_1",
      projectId: "order-svc",
      taskSlug: "add-export",
      gate: "gate_1",
      revisionRound: 1,
      riskTier: "green",
      verdictSummary: "Routine CSV export addition.",
      reviewDocUrl: "https://feishu.cn/docx/doc_123",
      l1DecisionHeadlines: ["🟢 Add UTF-8 CSV export endpoint"],
      getMaintainers: () =>
        store.readProjectConfig("order-svc").maintainers.map((id) => ({
          openId: id,
          name: gateway.roleSync.getKnownMemberName("order-svc", id) ?? id,
        })),
    });

    const deniedAttempt = await approvalController.handleCardAction({
      operator: { open_id: "ou_123" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(deniedAttempt.toast?.type).toBe("error");
    expect(approvalController.isLocked()).toBe(false);

    // WHEN Feishu Group Owner promotes `ou_123` to Group Admin (`chat_managers`)
    await conn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: {
          event_id: "evt_promote_123",
          event_type: "im.chat.updated_v1",
        },
        event: {
          chat_id: "oc_order_group",
          moderator_list: {
            added_member_list: [{ user_id: { open_id: "ou_123" } }],
          },
        },
      },
      { needCheck: false },
    );

    // THEN SpecOvO updates `project.jsonc` `maintainers`, refreshes `Project Control Base` permissions,
    // and accepts `ou_123` on Gate-1/Gate-2 approvals!
    const afterPromotion = store.readProjectConfig("order-svc");
    expect(afterPromotion.maintainers).toEqual(["ou_123", "ou_admin_initial", "ou_owner"]);
    expect(afterPromotion.members).toEqual(["ou_456"]);
    expect(roleRefreshCallbacks).toHaveLength(2);
    expect(roleRefreshCallbacks[1]?.roster.maintainers).toContain("ou_123");

    const acceptedAttempt = await approvalController.handleCardAction({
      operator: { open_id: "ou_123" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(acceptedAttempt.toast?.type).toBe("success");
    expect(approvalController.getResolution()?.decision).toBe("Approved");
    expect(approvalController.getResolution()?.handledById).toBe("ou_123");
    expect(approvalController.getResolution()?.handledByName).toBe("Charlie Dev");

    // Also verify member withdrawal removes them from project roster
    await conn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: {
          event_id: "evt_leave_456",
          event_type: "im.chat.member.user.withdrawn_v1",
        },
        event: {
          chat_id: "oc_order_group",
          users: [{ user_id: { open_id: "ou_456" } }],
        },
      },
      { needCheck: false },
    );
    expect(store.readProjectConfig("order-svc").members).toEqual([]);

    gateway.stopAll();
    expect(mockEnv.wsClient.closed).toBe(true);
  });

  it("routes main-group @Bot and in-thread follow-ups (without @Bot) to the same threadId while logging casual main-group chatter silently", async () => {
    store.writeProjectConfig({
      id: "order-svc",
      repoPath: repoA,
      baseBranch: "main",
      appId: "cli_order_app",
      appSecretEnvVar: "FEISHU_ORDER_SECRET",
      botOpenId: "ou_order_bot",
      chatId: "oc_order_group",
      maintainers: ["ou_owner"],
      members: ["ou_user_a", "ou_user_b"],
      initialized: true,
      defaults: { coder: "cc", reviewer: "codex" },
    });

    const mockEnv = createMockFeishuEnv({
      ownerId: "ou_owner",
      managers: [],
      members: [
        { member_id: "ou_owner", name: "Owner" },
        { member_id: "ou_user_a", name: "User A" },
        { member_id: "ou_user_b", name: "User B" },
      ],
      botOpenId: "ou_order_bot",
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const gateway = new MultiProjectFeishuGateway({
      store,
      env: { FEISHU_ORDER_SECRET: "order-test-secret-val" },
      onOrchestratorTurn: (turn) => {
        turns.push(turn);
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    await gateway.startProject("order-svc");

    // 1. User A posts `@Bot add CSV export` in the main group
    const msg1: FeishuIncomingMessageEvent = {
      event_id: "evt_1",
      sender: {
        sender_type: "user",
        sender_id: { open_id: "ou_user_a" },
      },
      message: {
        message_id: "om_msg_100",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600000000",
        content: JSON.stringify({ text: "@_user_1 add CSV export" }),
        mentions: [
          {
            key: "@_user_1",
            id: { open_id: "ou_order_bot" },
            name: "SpecOvO",
          },
        ],
      },
    };
    const outcome1 = await gateway.router.handleIncomingMessage("order-svc", msg1);
    expect(outcome1.kind).toBe("routed_to_orchestrator");

    // 2. User A replies `include header timestamps` inside the created thread WITHOUT `@Bot`
    const msg2: FeishuIncomingMessageEvent = {
      event_id: "evt_2",
      sender: {
        sender_type: "user",
        sender_id: { open_id: "ou_user_a" },
      },
      message: {
        message_id: "om_msg_101",
        root_id: "om_msg_100",
        parent_id: "om_msg_100",
        thread_id: "omt_feishu_thread_1",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600010000",
        content: JSON.stringify({ text: "include header timestamps" }),
      },
    };
    const outcome2 = await gateway.router.handleIncomingMessage("order-svc", msg2);
    expect(outcome2.kind).toBe("routed_to_orchestrator");

    // 3. Another in-thread follow-up carrying only `thread_id: "omt_feishu_thread_1"` also routes to the same threadId!
    const msg2b: FeishuIncomingMessageEvent = {
      event_id: "evt_2b",
      sender: {
        sender_type: "user",
        sender_id: { open_id: "ou_user_b" },
      },
      message: {
        message_id: "om_msg_102",
        thread_id: "omt_feishu_thread_1",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600015000",
        content: JSON.stringify({ text: "make timestamps UTC ISO-8601" }),
      },
    };
    const outcome2b = await gateway.router.handleIncomingMessage("order-svc", msg2b);
    expect(outcome2b.kind).toBe("routed_to_orchestrator");

    // 4. User B chats casually in the main group WITHOUT `@Bot`
    const msg3: FeishuIncomingMessageEvent = {
      event_id: "evt_3",
      sender: {
        sender_type: "user",
        sender_id: { open_id: "ou_user_b" },
      },
      message: {
        message_id: "om_msg_103",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600020000",
        content: JSON.stringify({ text: "anyone up for lunch at noon?" }),
      },
    };
    const outcome3 = await gateway.router.handleIncomingMessage("order-svc", msg3);
    expect(outcome3.kind).toBe("logged_main_group_chatter");

    // 5. Duplicate delivery of msg1 is ignored
    const dupOutcome = await gateway.router.handleIncomingMessage("order-svc", msg1);
    expect(dupOutcome.kind).toBe("ignored_duplicate");

    // Verify Orchestrator received strictly the 3 thread messages under the exact same `threadId`
    expect(turns).toHaveLength(3);
    expect(turns[0]?.text).toBe("add CSV export");
    expect(turns[1]?.text).toBe("include header timestamps");
    expect(turns[2]?.text).toBe("make timestamps UTC ISO-8601");
    expect(turns[0]?.threadId).toBe(turns[1]?.threadId);
    expect(turns[1]?.threadId).toBe(turns[2]?.threadId);

    // Verify ALL 4 messages (including User B's casual main-group message) were logged to `chat-log/*.jsonl`
    const allLogs = store.queryChatLogSync("order-svc");
    expect(allLogs.entries).toHaveLength(4);
    expect(allLogs.entries.map((e) => e.messageId)).toEqual([
      "om_msg_100",
      "om_msg_101",
      "om_msg_102",
      "om_msg_103",
    ]);

    const lunchMatches = store.search("order-svc", { keyword: "lunch" });
    expect(lunchMatches).toHaveLength(1);
    expect(lunchMatches[0]?.isBotMention).toBe(false);

    gateway.stopAll();
  });

  it("politely blocks regular Member @Bot before project initialization while allowing Maintainer @Bot onboarding", async () => {
    store.writeProjectConfig({
      id: "billing-svc",
      repoPath: repoB,
      baseBranch: "main",
      appId: "cli_billing_app",
      appSecretEnvVar: "FEISHU_BILLING_SECRET",
      botOpenId: "ou_billing_bot",
      chatId: "oc_billing_group",
      maintainers: ["ou_maintainer"],
      members: ["ou_regular_member"],
      initialized: false,
      defaults: { coder: "cc", reviewer: "codex" },
    });

    const mockEnv = createMockFeishuEnv({
      ownerId: "ou_maintainer",
      managers: [],
      members: [
        { member_id: "ou_maintainer", name: "Maintainer" },
        { member_id: "ou_regular_member", name: "Regular Member" },
      ],
      botOpenId: "ou_billing_bot",
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const gateway = new MultiProjectFeishuGateway({
      store,
      env: { FEISHU_BILLING_SECRET: "billing-test-secret-val" },
      onOrchestratorTurn: (t) => {
        turns.push(t);
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    await gateway.startProject("billing-svc");

    // Regular Member mentions `@Bot` while `initialized === false`
    const memberOutcome = await gateway.router.handleIncomingMessage("billing-svc", {
      event_id: "evt_preinit_member",
      sender: { sender_type: "user", sender_id: { open_id: "ou_regular_member" } },
      message: {
        message_id: "om_preinit_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 build invoice export" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_billing_bot" } }],
      },
    });

    expect(memberOutcome.kind).toBe("blocked_pre_init_member");
    expect(turns).toHaveLength(0);
    expect(mockEnv.repliesSent).toHaveLength(1);
    expect(mockEnv.repliesSent[0]?.replyInThread).toBe(true);
    expect(JSON.parse(mockEnv.repliesSent[0]!.content).text).toBe(DEFAULT_PRE_INIT_BLOCK_REPLY);

    // Follow-up in that blocked thread must NOT route to Orchestrator
    const memberFollowUp = await gateway.router.handleIncomingMessage("billing-svc", {
      event_id: "evt_preinit_followup",
      sender: { sender_type: "user", sender_id: { open_id: "ou_regular_member" } },
      message: {
        message_id: "om_preinit_2",
        root_id: "om_preinit_1",
        thread_id: "omt_for_om_preinit_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hello?" }),
      },
    });
    expect(memberFollowUp.kind).toBe("logged_main_group_chatter");
    expect(turns).toHaveLength(0);

    // Maintainer mentions `@Bot` while `initialized === false` -> opens initialization thread!
    const maintainerOutcome = await gateway.router.handleIncomingMessage("billing-svc", {
      event_id: "evt_preinit_maint",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maintainer" } },
      message: {
        message_id: "om_init_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 let's initialize this project" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_billing_bot" } }],
      },
    });

    expect(maintainerOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.isInitialization).toBe(true);
    expect(turns[0]?.senderRole).toBe("Maintainer");

    gateway.stopAll();
  });

  it("enforces Mode B 1:1 bot/chat isolation and fails closed when appSecret env var is missing", async () => {
    store.writeProjectConfig({
      id: "order-svc",
      repoPath: repoA,
      baseBranch: "main",
      appId: "cli_shared_app",
      appSecretEnvVar: "FEISHU_ORDER_SECRET",
      chatId: "oc_order_group",
      maintainers: ["ou_owner"],
      members: [],
      initialized: true,
      defaults: { coder: "cc", reviewer: "codex" },
    });
    store.writeProjectConfig({
      id: "billing-svc",
      repoPath: repoB,
      baseBranch: "main",
      appId: "cli_shared_app", // Duplicate appId violates Mode B 1:1
      appSecretEnvVar: "FEISHU_BILLING_SECRET",
      chatId: "oc_billing_group",
      maintainers: ["ou_owner"],
      members: [],
      initialized: true,
      defaults: { coder: "cc", reviewer: "codex" },
    });

    const mockA = createMockFeishuEnv({ ownerId: "ou_owner", managers: [], members: [] });
    const mockB = createMockFeishuEnv({ ownerId: "ou_owner", managers: [], members: [] });

    // Missing secret env fails closed
    const missingEnvGateway = new MultiProjectFeishuGateway({
      store,
      env: {},
      onOrchestratorTurn: () => {},
      createSdkClient: () => mockA.client,
      createWsClient: () => mockA.wsClient,
    });
    await expect(missingEnvGateway.startProject("order-svc")).rejects.toBeInstanceOf(
      MissingSecretEnvError,
    );

    // Duplicate appId across projects fails closed
    const gateway = new MultiProjectFeishuGateway({
      store,
      env: {
        FEISHU_ORDER_SECRET: "order-secret",
        FEISHU_BILLING_SECRET: "billing-secret",
      },
      onOrchestratorTurn: () => {},
      createSdkClient: ({ projectId }) => (projectId === "order-svc" ? mockA.client : mockB.client),
      createWsClient: ({ projectId }) =>
        projectId === "order-svc" ? mockA.wsClient : mockB.wsClient,
    });

    await gateway.startProject("order-svc");
    await expect(gateway.startProject("billing-svc")).rejects.toThrow(/Mode B violation/);
    gateway.stopAll();
  });
});

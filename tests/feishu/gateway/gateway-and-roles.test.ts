import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as Lark from "@larksuiteoapi/node-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalCardsController, APPROVAL_CARD_ACTIONS } from "../../../src/feishu/cards/index.js";
import {
  DEFAULT_PRE_INIT_BLOCK_REPLY,
  GlobalFeishuGateway,
  MultiProjectFeishuGateway,
  parseUnboundBindArguments,
  type DirectMessageEvent,
  type FeishuWsClientLike,
} from "../../../src/feishu/gateway/index.js";
import type {
  FeishuBitableRecordChangedEvent,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuSdkClient,
  ProjectRoleRoster,
  RoutedOrchestratorTurn,
} from "../../../src/feishu/types.js";
import { MissingSecretEnvError, SpecovoStore, StorageError } from "../../../src/storage/index.js";

const execFileAsync = promisify(execFile);

interface MockChatGroupState {
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
}

interface MockGlobalFeishuEnvironment {
  client: FeishuSdkClient;
  wsClient: FeishuWsClientLike & { startedCount: number; started: boolean; closed: boolean };
  sdkClientCreateCount: number;
  wsClientCreateCount: number;
  botOpenId: string;
  chats: Map<string, MockChatGroupState>;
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

function createMockGlobalFeishuEnv(init: {
  botOpenId?: string;
  chats?: Record<string, MockChatGroupState>;
}): MockGlobalFeishuEnvironment {
  let cardCounter = 0;
  let replyCounter = 0;

  const chats = new Map<string, MockChatGroupState>();
  for (const [chatId, state] of Object.entries(init.chats ?? {})) {
    chats.set(chatId, {
      ownerId: state.ownerId,
      managers: [...state.managers],
      members: state.members.map((m) => ({ ...m })),
    });
  }

  const envObj: MockGlobalFeishuEnvironment = {
    botOpenId: init.botOpenId ?? "ou_global_bot",
    chats,
    sdkClientCreateCount: 0,
    wsClientCreateCount: 0,
    repliesSent: [],
    dmsSent: [],
    cardsUpdated: [],
    wsClient: {
      startedCount: 0,
      started: false,
      closed: false,
      async start() {
        this.startedCount += 1;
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
          bot: { open_id: envObj.botOpenId },
        };
      }
      return { code: 0, data: {} };
    }) as unknown as FeishuSdkClient["request"],
    im: {
      chat: {
        get: vi.fn(async (payload: { path: { chat_id: string } }) => {
          const group = envObj.chats.get(payload.path.chat_id);
          return {
            code: 0,
            data: {
              owner_id: group?.ownerId ?? "",
              user_manager_id_list: [...(group?.managers ?? [])],
            },
          };
        }),
      },
      chatMembers: {
        get: vi.fn(
          async (payload: {
            path: { chat_id: string };
            params?: { page_token?: string };
          }) => {
            const group = envObj.chats.get(payload.path.chat_id);
            const allItems = group?.members ?? [];
            const pageToken = payload?.params?.page_token;
            if (!pageToken) {
              const firstHalf = allItems.slice(0, 2);
              const hasMore = allItems.length > 2;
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
                items: allItems.slice(2),
                has_more: false,
              },
            };
          },
        ),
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

async function initTempGitRepo(repoDir: string, branch = "main"): Promise<void> {
  await fs.mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", branch, repoDir]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@specovo.local"]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.name", "SpecOvO Test"]);
  await fs.writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
  await execFileAsync("git", ["-C", repoDir, "commit", "-m", "chore: initial commit"]);
}

describe("Task 2.2: Single Global Feishu Bot Gateway, Multi-Group Role Sync & Unbound Repo Registration", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoAlpha: string;
  let repoBeta: string;
  let store: SpecovoStore;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-feishu-gw-"));
    specovoHome = path.join(tempRoot, "home");
    repoAlpha = path.join(tempRoot, "repo-alpha");
    repoBeta = path.join(tempRoot, "repo-beta");
    await fs.mkdir(repoAlpha, { recursive: true });
    await fs.mkdir(repoBeta, { recursive: true });

    store = new SpecovoStore({
      homeDir: specovoHome,
      env: {},
    });
    store.initializeSync({
      initialFeishuConfig: {
        appId: "cli_global_specovo_bot",
        appSecretEnvVar: "FEISHU_APP_SECRET",
        domain: "feishu",
        globalAdmins: ["ou_global_admin"],
        globalConfigBaseToken: "bascn_global_cfg",
      },
    });
    store.upsertDotEnv({
      FEISHU_APP_SECRET: "dot-env-global-bot-secret",
    });
  });

  afterEach(async () => {
    // Ephemeral directories reside under os.tmpdir(); zero `rm` commands executed.
  });

  it("connects ONE global Bot from feishu.jsonc + .env, routes concurrent @Bot turns across isolated project groups (oc_alpha, oc_beta), and never touches projects/<id>/config.jsonc comments", async () => {
    expect(MultiProjectFeishuGateway).toBe(GlobalFeishuGateway);

    store.writeProjectConfig({
      id: "alpha",
      repoPath: repoAlpha,
      baseBranch: "main",
      chatId: "oc_alpha",
      maintainers: [],
      members: [],
      initialized: true,
      controlBaseToken: "bascn_alpha_ctrl",
    });
    store.writeProjectConfig({
      id: "beta",
      repoPath: repoBeta,
      baseBranch: "develop",
      chatId: "oc_beta",
      maintainers: [],
      members: [],
      initialized: true,
      controlBaseToken: "bascn_beta_ctrl",
    });

    // Write custom JSONC with comments into `projects/alpha/config.jsonc` and `projects/beta/config.jsonc`
    const alphaOverridePath = store.paths.projectOverrideConfigPath("alpha");
    const alphaRawWithComments = [
      "// Custom hand-authored comment in projects/alpha/config.jsonc",
      "{",
      '  "$schema": "../../schemas/config.schema.json",',
      "  // Alpha prefers opus for orchestrator",
      '  "workflow": {',
      '    "orchestrator": {',
      '      "model": "claude-opus-4-6"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(alphaOverridePath, alphaRawWithComments, "utf8");

    // Notice `ou_shared_person` is Group Owner (`Maintainer`) in `oc_alpha`,
    // but only a regular `Member` in `oc_beta`! Also omit `botOpenId` in `feishu.jsonc`
    // so `/open-apis/bot/v3/info` probe discovers `ou_global_bot` and excludes it from human rosters.
    const mockEnv = createMockGlobalFeishuEnv({
      botOpenId: "ou_global_bot",
      chats: {
        oc_alpha: {
          ownerId: "ou_shared_person",
          managers: ["ou_alpha_mgr"],
          members: [
            { member_id: "ou_shared_person", name: "Shared Lead" },
            { member_id: "ou_alpha_mgr", name: "Alpha Manager" },
            { member_id: "ou_alpha_dev", name: "Alpha Dev" },
            { member_id: "ou_global_bot", name: "SpecOvO Bot" },
          ],
        },
        oc_beta: {
          ownerId: "ou_beta_owner",
          managers: [],
          members: [
            { member_id: "ou_beta_owner", name: "Beta Owner" },
            { member_id: "ou_shared_person", name: "Shared Lead" },
            { member_id: "ou_global_bot", name: "SpecOvO Bot" },
          ],
        },
      },
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const bitableEvents: Array<{ projectId: string; token?: string }> = [];
    const cardEvents: Array<{ projectId: string; actionName?: string }> = [];
    const dmEvents: DirectMessageEvent[] = [];

    const gateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: async (turn) => {
        turns.push(turn);
      },
      onBitableRecordChanged: (projectId, evt: FeishuBitableRecordChangedEvent) => {
        bitableEvents.push({ projectId, token: evt.file_token });
      },
      onCardAction: (projectId, evt) => {
        cardEvents.push({
          projectId,
          actionName: String(evt.action?.value?.action ?? ""),
        });
        return { toast: { type: "info", content: `handled:${projectId}` } };
      },
      onDirectMessage: (dm) => {
        dmEvents.push(dm);
      },
      createSdkClient: () => {
        mockEnv.sdkClientCreateCount += 1;
        return mockEnv.client;
      },
      createWsClient: () => {
        mockEnv.wsClientCreateCount += 1;
        return mockEnv.wsClient;
      },
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    const globalConn = await gateway.startAll();

    // Strictly ONE global SDK client and ONE global WSClient started across both projects
    expect(mockEnv.sdkClientCreateCount).toBe(1);
    expect(mockEnv.wsClientCreateCount).toBe(1);
    expect(mockEnv.wsClient.startedCount).toBe(1);
    expect(globalConn.botOpenId).toBe("ou_global_bot");
    expect(gateway.getGlobalConnection()).toBe(globalConn);
    expect(gateway.getClient()).toBe(mockEnv.client);
    expect(gateway.getClient("alpha")).toBe(mockEnv.client);
    expect(gateway.getClient("beta")).toBe(mockEnv.client);
    expect(gateway.listActiveProjectIds().sort()).toEqual(["alpha", "beta"]);

    // Bot is excluded from both projects' maintainers & members
    const alphaCfg = store.readProjectConfig("alpha");
    const betaCfg = store.readProjectConfig("beta");
    expect(alphaCfg.maintainers).toEqual(["ou_alpha_mgr", "ou_shared_person"]);
    expect(alphaCfg.members).toEqual(["ou_alpha_dev"]);
    expect(betaCfg.maintainers).toEqual(["ou_beta_owner"]);
    expect(betaCfg.members).toEqual(["ou_shared_person"]);

    // Dispatch concurrent `@Bot` turns from `ou_shared_person` in `oc_alpha` and `oc_beta` simultaneously
    await Promise.all([
      globalConn.eventDispatcher.invoke(
        {
          schema: "2.0",
          header: { event_id: "evt_alpha_1", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_shared_person" } },
            message: {
              message_id: "om_alpha_1",
              chat_id: "oc_alpha",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: "@_user_1 implement alpha rate limit" }),
              mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
            },
          },
        },
        { needCheck: false },
      ),
      globalConn.eventDispatcher.invoke(
        {
          schema: "2.0",
          header: { event_id: "evt_beta_1", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_shared_person" } },
            message: {
              message_id: "om_beta_1",
              chat_id: "oc_beta",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: "@_user_1 implement beta invoice hook" }),
              mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
            },
          },
        },
        { needCheck: false },
      ),
    ]);

    expect(turns).toHaveLength(2);
    const alphaTurn = turns.find((t) => t.projectId === "alpha");
    const betaTurn = turns.find((t) => t.projectId === "beta");
    expect(alphaTurn?.chatId).toBe("oc_alpha");
    expect(alphaTurn?.senderRole).toBe("Maintainer");
    expect(alphaTurn?.text).toBe("implement alpha rate limit");
    expect(betaTurn?.chatId).toBe("oc_beta");
    expect(betaTurn?.senderRole).toBe("Member");
    expect(betaTurn?.text).toBe("implement beta invoice hook");

    // Verify Bitable record events route by `controlBaseToken` vs `globalConfigBaseToken`
    await globalConn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: { event_id: "evt_bitable_1", event_type: "drive.file.bitable_record_changed_v1" },
        event: { file_token: "bascn_beta_ctrl", table_id: "tbl_1", action_list: [] },
      },
      { needCheck: false },
    );
    await globalConn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: { event_id: "evt_bitable_2", event_type: "drive.file.bitable_record_changed_v1" },
        event: { file_token: "bascn_global_cfg", table_id: "tbl_g", action_list: [] },
      },
      { needCheck: false },
    );
    expect(bitableEvents).toEqual([
      { projectId: "beta", token: "bascn_beta_ctrl" },
      { projectId: "global", token: "bascn_global_cfg" },
    ]);

    // Verify Card action trigger routing by `action.value.projectId` and fallback `context.open_chat_id`
    await globalConn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: { event_id: "evt_card_1", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_shared_person" },
          action: { value: { projectId: "alpha", action: "approve" } },
        },
      },
      { needCheck: false },
    );
    await globalConn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: { event_id: "evt_card_2", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_beta_owner" },
          action: { value: { action: "remind" } },
          context: { open_chat_id: "oc_beta" },
        },
      },
      { needCheck: false },
    );
    expect(cardEvents).toEqual([
      { projectId: "alpha", actionName: "approve" },
      { projectId: "beta", actionName: "remind" },
    ]);

    // Verify P2P DM routing on `handleIncomingEvent` passes `projectId: ""`
    const p2pOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_dm_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_dm_msg_1",
        chat_id: "oc_p2p_admin",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "/config" }),
      },
    });
    expect(p2pOutcome).toEqual({
      kind: "ignored_unbound_chat",
      messageId: "om_dm_msg_1",
      chatId: "oc_p2p_admin",
    });
    expect(dmEvents).toHaveLength(1);
    expect(dmEvents[0]?.projectId).toBe("");
    expect(dmEvents[0]?.text).toBe("/config");

    // Verify `projects/alpha/config.jsonc` comments remained 100% untouched!
    const alphaRawAfter = await fs.readFile(alphaOverridePath, "utf8");
    expect(alphaRawAfter).toBe(alphaRawWithComments);

    gateway.stop();
    expect(mockEnv.wsClient.closed).toBe(true);
  });

  it("syncs group roles on startup and immediately promotes chat_managers to Maintainer on chat events for approval cards", async () => {
    store.writeProjectConfig({
      id: "order-svc",
      repoPath: repoAlpha,
      baseBranch: "develop",
      chatId: "oc_order_group",
      maintainers: [],
      members: [],
      initialized: true,
    });

    const mockEnv = createMockGlobalFeishuEnv({
      botOpenId: "ou_global_bot",
      chats: {
        oc_order_group: {
          ownerId: "ou_owner",
          managers: ["ou_admin_initial"],
          members: [
            { member_id: "ou_owner", name: "Alice Owner" },
            { member_id: "ou_admin_initial", name: "Bob Admin" },
            { member_id: "ou_123", name: "Charlie Dev" },
            { member_id: "ou_456", name: "Dana Member" },
            { member_id: "ou_global_bot", name: "SpecOvO Bot" },
          ],
        },
      },
    });

    const roleRefreshCallbacks: Array<{ projectId: string; roster: ProjectRoleRoster }> = [];
    const gateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: () => {},
      onRolesUpdated: (projectId, roster) => {
        roleRefreshCallbacks.push({ projectId, roster });
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    const conn = await gateway.registerProject("order-svc");
    expect(mockEnv.wsClient.started).toBe(true);

    const afterStart = store.readProjectConfig("order-svc");
    expect(afterStart.maintainers).toEqual(["ou_admin_initial", "ou_owner"]);
    expect(afterStart.members).toEqual(["ou_123", "ou_456"]);
    expect(roleRefreshCallbacks).toHaveLength(1);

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
      l1DecisionHeadlines: ["Add UTF-8 CSV export endpoint"],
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

    // Promote `ou_123` to Group Admin (`chat_managers`) via the single global EventDispatcher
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

    const afterPromotion = store.readProjectConfig("order-svc");
    expect(afterPromotion.maintainers).toEqual(["ou_123", "ou_admin_initial", "ou_owner"]);
    expect(afterPromotion.members).toEqual(["ou_456"]);
    expect(roleRefreshCallbacks).toHaveLength(2);

    const acceptedAttempt = await approvalController.handleCardAction({
      operator: { open_id: "ou_123" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(acceptedAttempt.toast?.type).toBe("success");
    expect(approvalController.getResolution()?.decision).toBe("Approved");
    expect(approvalController.getResolution()?.handledById).toBe("ou_123");
    expect(approvalController.getResolution()?.handledByName).toBe("Charlie Dev");

    // Member withdrawal removes `ou_456` from `project.jsonc`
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
    expect(store.hasProjectOverrideConfig("order-svc")).toBe(false);

    gateway.stopAll();
  });

  it("routes main-group @Bot and in-thread follow-ups (without @Bot) to the same threadId while ignoring unmentioned main-group chatter", async () => {
    store.updateFeishuConfig((curr) => ({ ...curr, botOpenId: "ou_global_bot" }));
    store.writeProjectConfig({
      id: "order-svc",
      repoPath: repoAlpha,
      baseBranch: "main",
      chatId: "oc_order_group",
      maintainers: ["ou_owner"],
      members: ["ou_user_a", "ou_user_b"],
      initialized: true,
    });

    const mockEnv = createMockGlobalFeishuEnv({
      botOpenId: "ou_global_bot",
      chats: {
        oc_order_group: {
          ownerId: "ou_owner",
          managers: [],
          members: [
            { member_id: "ou_owner", name: "Owner" },
            { member_id: "ou_user_a", name: "User A" },
            { member_id: "ou_user_b", name: "User B" },
          ],
        },
      },
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const gateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: (turn) => {
        turns.push(turn);
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    await gateway.startAll();

    const msg1: FeishuIncomingMessageEvent = {
      event_id: "evt_1",
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_a" } },
      message: {
        message_id: "om_msg_100",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600000000",
        content: JSON.stringify({ text: "@_user_1 add CSV export" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" }, name: "SpecOvO" }],
      },
    };
    const outcome1 = await gateway.router.handleIncomingEvent(msg1);
    expect(outcome1.kind).toBe("routed_to_orchestrator");

    const msg2: FeishuIncomingMessageEvent = {
      event_id: "evt_2",
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_a" } },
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
    const outcome2 = await gateway.router.handleIncomingEvent(msg2);
    expect(outcome2.kind).toBe("routed_to_orchestrator");

    const msg2b: FeishuIncomingMessageEvent = {
      event_id: "evt_2b",
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_b" } },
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
    const outcome2b = await gateway.router.handleIncomingEvent(msg2b);
    expect(outcome2b.kind).toBe("routed_to_orchestrator");

    const msg3: FeishuIncomingMessageEvent = {
      event_id: "evt_3",
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_b" } },
      message: {
        message_id: "om_msg_103",
        chat_id: "oc_order_group",
        chat_type: "group",
        message_type: "text",
        create_time: "1734600020000",
        content: JSON.stringify({ text: "anyone up for lunch at noon?" }),
      },
    };
    const outcome3 = await gateway.router.handleIncomingEvent(msg3);
    expect(outcome3.kind).toBe("logged_main_group_chatter");

    const dupOutcome = await gateway.router.handleIncomingEvent(msg1);
    expect(dupOutcome.kind).toBe("ignored_duplicate");

    expect(turns).toHaveLength(3);
    expect(turns[0]?.text).toBe("add CSV export");
    expect(turns[1]?.text).toBe("include header timestamps");
    expect(turns[2]?.text).toBe("make timestamps UTC ISO-8601");
    expect(turns[0]?.threadId).toBe(turns[1]?.threadId);
    expect(turns[1]?.threadId).toBe(turns[2]?.threadId);

    const chatLogDir = path.join(store.paths.projectDir("order-svc"), "chat-log");
    await expect(fs.stat(chatLogDir)).rejects.toThrow();

    gateway.stopAll();
  });

  it("politely blocks regular Member @Bot before project initialization while allowing both group Maintainer and globalAdmin onboarding", async () => {
    store.updateFeishuConfig((curr) => ({
      ...curr,
      botOpenId: "ou_global_bot",
      globalAdmins: ["ou_global_admin"],
    }));
    store.writeProjectConfig({
      id: "billing-svc",
      repoPath: repoBeta,
      baseBranch: "main",
      chatId: "oc_billing_group",
      maintainers: ["ou_maintainer"],
      members: ["ou_regular_member", "ou_global_admin"],
      initialized: false,
    });

    const mockEnv = createMockGlobalFeishuEnv({
      botOpenId: "ou_global_bot",
      chats: {
        oc_billing_group: {
          ownerId: "ou_maintainer",
          managers: [],
          members: [
            { member_id: "ou_maintainer", name: "Maintainer" },
            { member_id: "ou_regular_member", name: "Regular Member" },
            { member_id: "ou_global_admin", name: "Machine Admin" },
          ],
        },
      },
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const gateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: (t) => {
        turns.push(t);
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    await gateway.startAll();

    // Regular Member is politely blocked while `initialized === false`
    const memberOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_preinit_member",
      sender: { sender_type: "user", sender_id: { open_id: "ou_regular_member" } },
      message: {
        message_id: "om_preinit_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 build invoice export" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
      },
    });
    expect(memberOutcome.kind).toBe("blocked_pre_init_member");
    expect(turns).toHaveLength(0);
    expect(mockEnv.repliesSent).toHaveLength(1);
    expect(mockEnv.repliesSent[0]?.replyInThread).toBe(true);
    expect(JSON.parse(mockEnv.repliesSent[0]!.content).text).toBe(DEFAULT_PRE_INIT_BLOCK_REPLY);

    // Follow-up in blocked thread is ignored
    const memberFollowUp = await gateway.router.handleIncomingEvent({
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

    // Group Maintainer can drive onboarding
    const maintainerOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_preinit_maint",
      sender: { sender_type: "user", sender_id: { open_id: "ou_maintainer" } },
      message: {
        message_id: "om_init_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 let's initialize this project" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
      },
    });
    expect(maintainerOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.isInitialization).toBe(true);
    expect(turns[0]?.senderRole).toBe("Maintainer");

    // `globalAdmin` (even when listed only as regular group member) is treated as `Maintainer` during onboarding
    const globalAdminOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_preinit_gadmin",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_init_2",
        root_id: "om_init_1",
        thread_id: "thread_om_init_1",
        chat_id: "oc_billing_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "confirm baseline architecture" }),
      },
    });
    expect(globalAdminOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(2);
    expect(turns[1]?.isInitialization).toBe(true);
    expect(turns[1]?.senderRole).toBe("Maintainer");

    gateway.stopAll();
  });

  it("rejects non-globalAdmin @Bot in unbound groups without touching disk, and lets globalAdmin register local or cloned Git repos directly into initialization", async () => {
    store.updateFeishuConfig((curr) => ({
      ...curr,
      botOpenId: "ou_global_bot",
      globalAdmins: ["ou_global_admin"],
    }));

    const managedReposDir = path.join(tempRoot, "managed-repos");
    store.updateFeishuConfig((cur) => ({ ...cur, reposDir: managedReposDir }));
    const billingRepoPath = path.join(managedReposDir, "billing");
    await initTempGitRepo(billingRepoPath, "develop");

    const mockEnv = createMockGlobalFeishuEnv({
      botOpenId: "ou_global_bot",
      chats: {
        oc_new_billing: {
          ownerId: "ou_billing_lead",
          managers: [],
          members: [
            { member_id: "ou_billing_lead", name: "Billing Lead" },
            { member_id: "ou_global_admin", name: "Global Admin" },
            { member_id: "ou_dev_member", name: "Billing Dev" },
            { member_id: "ou_global_bot", name: "SpecOvO Bot" },
          ],
        },
        oc_cloned_group: {
          ownerId: "",
          managers: [],
          members: [{ member_id: "ou_global_admin", name: "Global Admin" }],
        },
        oc_greenfield_group: {
          ownerId: "ou_global_admin",
          managers: [],
          members: [{ member_id: "ou_global_admin", name: "Global Admin" }],
        },
      },
    });

    const turns: RoutedOrchestratorTurn[] = [];
    const registeredProjects: FeishuProjectBinding[] = [];

    const gateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: (turn) => {
        turns.push(turn);
      },
      onProjectRegistered: (project) => {
        registeredProjects.push(project);
      },
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
      createEventDispatcher: () =>
        new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
    });

    // Global connection starts cleanly even with zero pre-existing projects!
    const globalConn = await gateway.startAll();
    expect(mockEnv.wsClient.started).toBe(true);
    expect(store.listProjects()).toHaveLength(0);

    // 1. Unmentioned chatter in unbound group is ignored silently
    const unboundChatter = await gateway.router.handleIncomingEvent({
      event_id: "evt_unbound_chatter",
      sender: { sender_type: "user", sender_id: { open_id: "ou_dev_member" } },
      message: {
        message_id: "om_unbound_0",
        chat_id: "oc_new_billing",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "welcome everyone" }),
      },
    });
    expect(unboundChatter).toEqual({
      kind: "ignored_unbound_chat",
      messageId: "om_unbound_0",
      chatId: "oc_new_billing",
    });
    expect(mockEnv.repliesSent).toHaveLength(0);

    // 2. Non-`globalAdmin` attempts `@Bot bind secret-app` -> rejected immediately WITHOUT touching disk!
    const secretProbePath = path.join(managedReposDir, "secret-app");
    const statSpy = vi.spyOn(fs, "stat");
    const writeCfgSpy = vi.spyOn(store, "writeProjectConfig");
    try {
      const deniedOutcome = await gateway.router.handleIncomingEvent({
        event_id: "evt_unbound_denied",
        sender: { sender_type: "user", sender_id: { open_id: "ou_dev_member" } },
        message: {
          message_id: "om_unbound_denied_1",
          chat_id: "oc_rogue_group",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({
            text: `@_user_1 bind secret-app`,
          }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
        },
      });

      expect(deniedOutcome.kind).toBe("denied_unbound_non_admin");
      if (deniedOutcome.kind === "denied_unbound_non_admin") {
        expect(deniedOutcome.senderId).toBe("ou_dev_member");
        expect(deniedOutcome.chatId).toBe("oc_rogue_group");
        expect(deniedOutcome.replyMessageId).toBe("om_reply_1");
      }
      expect(statSpy).not.toHaveBeenCalled();
      expect(writeCfgSpy).not.toHaveBeenCalled();
      expect(store.listProjects()).toHaveLength(0);
      expect(turns).toHaveLength(0);
      expect(mockEnv.repliesSent).toHaveLength(1);
      expect(mockEnv.repliesSent[0]?.replyInThread).toBe(true);
      expect(JSON.parse(mockEnv.repliesSent[0]!.content).text).toContain("Global Admin");
    } finally {
      statSpy.mockRestore();
      writeCfgSpy.mockRestore();
    }
    await expect(fs.stat(secretProbePath)).rejects.toThrow();

    // 3. `globalAdmin` supplies a host filesystem path (`/etc/secret` or `~/other/repo`) -> rejected without probing!
    const hostPathOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_unbound_host_path",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_unbound_prompt_1",
        chat_id: "oc_new_billing",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: `@_user_1 bind /etc/secret` }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
      },
    });
    expect(hostPathOutcome.kind).toBe("prompted_unbound_repo_path");
    expect(store.listProjects()).toHaveLength(0);
    expect(mockEnv.repliesSent).toHaveLength(2);
    expect(JSON.parse(mockEnv.repliesSent[1]!.content).text).toContain("pnpm specovo init");

    // 4. `globalAdmin` registers pre-existing `<reposDir>/billing` via zero-path `@Bot bind billing`!
    await globalConn.eventDispatcher.invoke(
      {
        schema: "2.0",
        header: { event_id: "evt_unbound_register_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
          message: {
            message_id: "om_reg_billing_1",
            chat_id: "oc_new_billing",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: `@_user_1 bind billing` }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
          },
        },
      },
      { needCheck: false },
    );

    // Verify `projects/billing/project.jsonc` was created, roles synced, and onboarding turn fired!
    const createdBilling = store.readProjectConfig("billing");
    expect(createdBilling).toMatchObject({
      id: "billing",
      repoPath: billingRepoPath,
      baseBranch: "develop",
      chatId: "oc_new_billing",
      maintainers: ["ou_billing_lead"],
      members: ["ou_dev_member", "ou_global_admin"],
      initialized: false,
    });
    expect(registeredProjects).toHaveLength(1);
    expect(registeredProjects[0]?.id).toBe("billing");
    expect(gateway.listActiveProjectIds()).toContain("billing");

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      projectId: "billing",
      chatId: "oc_new_billing",
      senderId: "ou_global_admin",
      senderRole: "Maintainer",
      isInitialization: true,
    });

    // Follow-up reply in the registration thread without `@Bot` continues onboarding under the exact same `threadId`!
    const followUpOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_reg_followup",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_reg_billing_2",
        root_id: "om_reg_billing_1",
        thread_id: "omt_reg_thread_1",
        chat_id: "oc_new_billing",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "let's capture the baseline spec" }),
      },
    });
    expect(followUpOutcome.kind).toBe("routed_to_orchestrator");
    expect(turns).toHaveLength(2);
    expect(turns[1]?.threadId).toBe(turns[0]?.threadId);
    expect(turns[1]?.isInitialization).toBe(true);

    // 5. `globalAdmin` creates a brand-new greenfield repo via zero-path `@Bot bind new-payments`!
    const greenfieldOutcome = await gateway.router.handleIncomingEvent({
      event_id: "evt_greenfield_register",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_greenfield_1",
        chat_id: "oc_greenfield_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: `@_user_1 bind new-payments` }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
      },
    });
    expect(greenfieldOutcome.kind).toBe("registered_new_project");
    const greenfieldProject = store.readProjectConfig("new-payments");
    expect(greenfieldProject.repoPath).toBe(path.join(managedReposDir, "new-payments"));
    expect(greenfieldProject.baseBranch).toBe("main");
    await expect(fs.stat(path.join(managedReposDir, "new-payments", ".git"))).resolves.toBeTruthy();

    // 6. `globalAdmin` clones a remote repository via `http://127.0.0.1` without specifying a server path (`file://` is rejected)!
    const bareBillingPath = path.join(tempRoot, "billing-remote.git");
    await execFileAsync("git", ["clone", "--bare", billingRepoPath, bareBillingPath]);
    await execFileAsync("git", ["-C", bareBillingPath, "update-server-info"]);
    const gitHttpServer = http.createServer(async (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      const rel = reqPath.replace(/^\/billing\.git\/?/, "");
      const filePath = path.resolve(bareBillingPath, rel);
      if (!filePath.startsWith(path.resolve(bareBillingPath) + path.sep)) {
        res.statusCode = 403;
        res.end();
        return;
      }
      try {
        const data = await fs.readFile(filePath);
        res.statusCode = 200;
        res.end(data);
      } catch {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gitHttpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = gitHttpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const cloneOutcome = await gateway.router.handleIncomingEvent({
        event_id: "evt_clone_register",
        sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
        message: {
          message_id: "om_clone_reg_1",
          chat_id: "oc_cloned_group",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({
            text: `@_user_1 init http://127.0.0.1:${port}/billing.git --id billing-clone`,
          }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
        },
      });

      expect(cloneOutcome.kind).toBe("registered_new_project");
      if (cloneOutcome.kind === "registered_new_project") {
        expect(cloneOutcome.projectId).toBe("billing-clone");
      }
      const clonedProject = store.readProjectConfig("billing-clone");
      expect(clonedProject.repoPath).toBe(path.join(managedReposDir, "billing-clone"));
      expect(clonedProject.baseBranch).toBe("develop");
      expect(clonedProject.maintainers).toEqual(["ou_global_admin"]);
    } finally {
      await new Promise<void>((resolve) => gitHttpServer.close(() => resolve()));
    }

    gateway.stopAll();
  });

  it("parses zero-path bind arguments deterministically and fails closed on host paths, missing FEISHU_APP_SECRET, unconfigured appId, duplicate chatId, or overlapping repoPath", async () => {
    expect(parseUnboundBindArguments("bind --branch main core")).toEqual({
      ok: true,
      projectId: "core",
      explicitBranch: "main",
    });
    expect(
      parseUnboundBindArguments("https://github.com/acme/svc.git --branch=develop"),
    ).toEqual({
      ok: true,
      projectId: "svc",
      gitUrl: "https://github.com/acme/svc.git",
      explicitBranch: "develop",
    });
    expect(
      parseUnboundBindArguments("bind git@github.com:acme/api-server.git --id custom-api"),
    ).toEqual({
      ok: true,
      projectId: "custom-api",
      gitUrl: "git@github.com:acme/api-server.git",
      explicitId: "custom-api",
    });
    expect(parseUnboundBindArguments("bind /srv/repos/core").ok).toBe(false);
    expect(parseUnboundBindArguments("bind ~/repos/core").ok).toBe(false);
    expect(parseUnboundBindArguments("bind ../escape").ok).toBe(false);
    expect(parseUnboundBindArguments("bind file:///etc/passwd").ok).toBe(false);
    expect(parseUnboundBindArguments("bind file:///srv/repos/core").ok).toBe(false);
    expect(parseUnboundBindArguments("--upload-pack=evil core").ok).toBe(false);
    expect(parseUnboundBindArguments("relative/path").ok).toBe(false);

    // Dynamic bot display name (`app_name` from `/open-apis/bot/v3/info`) renders `@SpecOvO` instead of hardcoded `@Bot`
    const namedEnv = createMockGlobalFeishuEnv({ botOpenId: "ou_global_bot" });
    (namedEnv.client as unknown as { request: (opts: { url: string }) => Promise<unknown> }).request = async (opts) => {
      if (opts.url === "/open-apis/bot/v3/info") {
        return { code: 0, bot: { open_id: "ou_global_bot", app_name: "SpecOvO" } };
      }
      return { code: 0, data: {} };
    };
    const namedGateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: () => {},
      createSdkClient: () => namedEnv.client,
      createWsClient: () => namedEnv.wsClient,
    });
    await namedGateway.startAll();
    expect(namedGateway.getBotName()).toBe("SpecOvO");
    const invalidBindOutcome = await namedGateway.router.handleIncomingEvent({
      event_id: "evt_named_bot_prompt",
      sender: { sender_type: "user", sender_id: { open_id: "ou_global_admin" } },
      message: {
        message_id: "om_named_bot_1",
        chat_id: "oc_named_unbound",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 bind /etc/secret" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_global_bot" } }],
      },
    });
    expect(invalidBindOutcome.kind).toBe("prompted_unbound_repo_path");
    expect(namedEnv.repliesSent.at(-1)?.content).toContain("@SpecOvO bind my-app");
    expect(namedEnv.repliesSent.at(-1)?.content).not.toContain("@Bot");
    namedGateway.stopAll();

    const mockEnv = createMockGlobalFeishuEnv({ botOpenId: "ou_global_bot" });

    // 1. Missing `FEISHU_APP_SECRET` fails closed without starting WSClient
    const missingSecretGateway = new GlobalFeishuGateway({
      store,
      env: {}, // Explicit empty env overrides store's `.env`
      onOrchestratorTurn: () => {},
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
    });
    await expect(missingSecretGateway.startAll()).rejects.toBeInstanceOf(MissingSecretEnvError);
    expect(mockEnv.wsClient.started).toBe(false);

    // 2. Empty `appId` in `feishu.jsonc` fails closed
    const unconfiguredHome = path.join(tempRoot, "unconfigured-home");
    const unconfiguredStore = new SpecovoStore({
      homeDir: unconfiguredHome,
      env: { FEISHU_APP_SECRET: "secret-val" },
    });
    unconfiguredStore.initializeSync();
    const unconfiguredGateway = new GlobalFeishuGateway({
      store: unconfiguredStore,
      onOrchestratorTurn: () => {},
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
    });
    await expect(unconfiguredGateway.startAll()).rejects.toBeInstanceOf(StorageError);
    expect(mockEnv.wsClient.started).toBe(false);

    // 3. Duplicate `chatId` across projects fails closed
    store.writeProjectConfig({
      id: "alpha",
      repoPath: repoAlpha,
      baseBranch: "main",
      chatId: "oc_duplicate_group",
      maintainers: ["ou_owner"],
      members: [],
      initialized: true,
    });
    store.writeProjectConfig({
      id: "beta",
      repoPath: repoBeta,
      baseBranch: "main",
      chatId: "oc_duplicate_group",
      maintainers: ["ou_owner"],
      members: [],
      initialized: true,
    });

    const dupChatGateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: () => {},
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
    });
    await expect(dupChatGateway.startAll()).rejects.toThrow(/Duplicate Feishu chatId/);
    expect(mockEnv.wsClient.started).toBe(false);

    // 4. Overlapping `repoPath` (nested subdirectory) across projects fails closed
    const nestedRepo = path.join(repoAlpha, "packages", "sub-app");
    await fs.mkdir(nestedRepo, { recursive: true });
    store.writeProjectConfig({
      id: "beta",
      repoPath: nestedRepo,
      baseBranch: "main",
      chatId: "oc_unique_beta",
      maintainers: ["ou_owner"],
      members: [],
      initialized: true,
    });

    const overlapGateway = new GlobalFeishuGateway({
      store,
      onOrchestratorTurn: () => {},
      createSdkClient: () => mockEnv.client,
      createWsClient: () => mockEnv.wsClient,
    });
    await expect(overlapGateway.startAll()).rejects.toThrow(/Overlapping repoPath/);
    expect(mockEnv.wsClient.started).toBe(false);
  });
});

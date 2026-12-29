import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as Lark from "@larksuiteoapi/node-sdk";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vitest";
import {
  SpecovoDaemon,
  type SignalTarget,
} from "../../../src/cli/daemon.js";
import {
  assertValidCardV2Schema,
  buildConfigCard,
  buildMergedDeliveryCard,
  buildProjectDashboardCard,
  buildThreadProgressCard,
  CONFIG_CARD_ACTIONS,
  ConfigPanelController,
  countCardKitTagNodes,
  DASHBOARD_CARD_ACTIONS,
  MAX_CARDKIT_V2_TAG_NODES,
  parseCliArgsInput,
  ProjectDashboardController,
} from "../../../src/feishu/cards/index.js";
import {
  type FeishuWsClientLike,
  type MultiProjectFeishuGateway,
} from "../../../src/feishu/gateway/index.js";
import { sanitizeFeishuErrorMessage } from "../../../src/feishu/safe-error.js";
import type {
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2Form,
  CardKitV2SelectStatic,
  FeishuSdkClient,
} from "../../../src/feishu/types.js";
import {
  createDefaultGlobalConfig,
  SpecovoStore,
  type WorkflowState,
} from "../../../src/storage/index.js";
import {
  BotControlServer,
  resolveInternalSpecovoBotBinDir,
  WORKFLOW_STAGE_VERB_TO_LIFECYCLE,
  type WorkflowStageRequest,
} from "../../../src/workflow/bot-control.js";

function createPanelMockClient() {
  let cardSeq = 0;
  let msgSeq = 0;
  const createdCards = new Map<string, CardKitV2Card>();
  const updatedCards = new Map<
    string,
    Array<{ sequence: number; uuid: string; card: CardKitV2Card }>
  >();
  const lastSequenceByCard = new Map<string, number>();
  const seenUuids = new Set<string>();
  const sentMessages: Array<{
    messageId: string;
    receiveIdType: string;
    receiveId: string;
    msgType: string;
    cardId?: string;
    text?: string;
  }> = [];
  const repliedMessages: Array<{
    messageId: string;
    replyToMessageId: string;
    msgType: string;
    cardId?: string;
    text?: string;
  }> = [];
  const pinnedMessageIds: string[] = [];
  const topNoticeCalls: Array<{
    chatId: string;
    chatTopNotice: Array<{ action_type?: string; message_id?: string }>;
  }> = [];
  const deletedMessageIds: string[] = [];
  const ephemeralMessages: Array<{
    messageId: string;
    chatId: string;
    openId: string;
    msgType: string;
    card: CardKitV2Card;
  }> = [];
  const deletedEphemeralIds: string[] = [];
  const deletedCardIds = new Set<string>();

  const client = {
    request: async (req: { method?: string; url?: string; data?: Record<string, unknown> }) => {
      if (req.url === "/open-apis/bot/v3/info") {
        return { code: 0, bot: { open_id: "ou_bot_specovo", app_name: "SpecOvO" } };
      }
      if (req.method === "POST" && req.url === "/open-apis/ephemeral/v1/send") {
        const card = req.data?.card as CardKitV2Card;
        assertValidCardV2Schema(card);
        const messageId = `om_ephem_${++msgSeq}`;
        ephemeralMessages.push({
          messageId,
          chatId: String(req.data?.chat_id ?? ""),
          openId: String(req.data?.open_id ?? ""),
          msgType: String(req.data?.msg_type ?? ""),
          card,
        });
        return { code: 0, data: { message_id: messageId } };
      }
      if (req.method === "POST" && req.url === "/open-apis/ephemeral/v1/delete") {
        const msgId = String(req.data?.message_id ?? "");
        if (msgId) {
          deletedEphemeralIds.push(msgId);
        }
        return { code: 0, data: {} };
      }
      if (req.url === "/open-apis/im/v1/pins" && req.method === "POST") {
        const msgId = String(req.data?.message_id ?? "");
        if (msgId) {
          pinnedMessageIds.push(msgId);
        }
        return { code: 0, data: {} };
      }
      const topNoticeMatch =
        req.method === "POST" && req.url
          ? /^\/open-apis\/im\/v1\/chats\/([^/]+)\/top_notice\/put_top_notice$/.exec(req.url)
          : null;
      if (topNoticeMatch) {
        topNoticeCalls.push({
          chatId: decodeURIComponent(topNoticeMatch[1]!),
          chatTopNotice: Array.isArray(req.data?.chat_top_notice)
            ? (req.data.chat_top_notice as Array<{ action_type?: string; message_id?: string }>)
            : [],
        });
        return { code: 0, data: {} };
      }
      if (req.method === "DELETE" && req.url?.startsWith("/open-apis/im/v1/messages/")) {
        const msgId = decodeURIComponent(req.url.slice("/open-apis/im/v1/messages/".length));
        if (msgId) {
          deletedMessageIds.push(msgId);
        }
        return { code: 0, data: {} };
      }
      return { code: 0, data: {} };
    },
    cardkit: {
      v1: {
        card: {
          create: async (payload: { data: { data: string } }) => {
            const parsed = JSON.parse(payload.data.data) as CardKitV2Card;
            assertValidCardV2Schema(parsed);
            const cardId = `card_${++cardSeq}`;
            createdCards.set(cardId, parsed);
            lastSequenceByCard.set(cardId, 1);
            return { code: 0, data: { card_id: cardId } };
          },
          update: async (payload: {
            path: { card_id: string };
            data: { card: { data: string }; sequence: number; uuid: string };
          }) => {
            const parsed = JSON.parse(payload.data.card.data) as CardKitV2Card;
            assertValidCardV2Schema(parsed);
            if (deletedCardIds.has(payload.path.card_id)) {
              return {
                code: 300309,
                msg: `card "${payload.path.card_id}" not found (deleted)`,
              };
            }
            const prevSeq = lastSequenceByCard.get(payload.path.card_id) ?? 0;
            if (
              !Number.isInteger(payload.data.sequence) ||
              payload.data.sequence <= prevSeq ||
              payload.data.sequence > 2_147_483_647
            ) {
              return {
                code: 300301,
                msg: `sequence (${payload.data.sequence}) must be strictly greater than previous (${prevSeq}) and valid int32`,
              };
            }
            if (!payload.data.uuid || seenUuids.has(payload.data.uuid)) {
              return {
                code: 300302,
                msg: `duplicate or empty uuid "${payload.data.uuid}"`,
              };
            }
            seenUuids.add(payload.data.uuid);
            lastSequenceByCard.set(payload.path.card_id, payload.data.sequence);
            const list = updatedCards.get(payload.path.card_id) ?? [];
            list.push({
              sequence: payload.data.sequence,
              uuid: payload.data.uuid,
              card: parsed,
            });
            updatedCards.set(payload.path.card_id, list);
            createdCards.set(payload.path.card_id, parsed);
            return { code: 0, data: {} };
          },
          settings: async (payload: {
            path: { card_id: string };
            data: { settings: string; sequence: number; uuid?: string };
          }) => {
            lastSequenceByCard.set(payload.path.card_id, payload.data.sequence);
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async (payload: {
            path: { card_id: string; element_id: string };
            data: { content: string; sequence: number; uuid?: string };
          }) => {
            lastSequenceByCard.set(payload.path.card_id, payload.data.sequence);
            return { code: 0, data: {} };
          },
        },
      },
    },
    drive: {
      file: {
        createFolder: async () => ({ code: 0, data: { token: "fld_mock" } }),
        list: async () => ({ code: 0, data: { files: [] } }),
      },
      permissionMember: {
        create: async () => ({ code: 0, data: {} }),
        update: async () => ({ code: 0, data: {} }),
        delete: async () => ({ code: 0, data: {} }),
        list: async () => ({ code: 0, data: { items: [] } }),
      },
    },
    docx: {
      document: {
        create: async () => ({ code: 0, data: { document: { document_id: "doc_mock" } } }),
        convert: async () => ({ code: 0, data: { first_level_block_ids: [], blocks: [] } }),
      },
      documentBlockDescendant: {
        create: async () => ({ code: 0, data: {} }),
      },
      documentBlockChildren: {
        get: async () => ({ code: 0, data: { items: [] } }),
        batchDelete: async () => ({ code: 0, data: {} }),
      },
    },
    im: {
      message: {
        create: async (payload: {
          params?: { receive_id_type?: string };
          data: { receive_id: string; msg_type: string; content: string };
        }) => {
          const messageId = `om_${++msgSeq}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          sentMessages.push({
            messageId,
            receiveIdType: payload.params?.receive_id_type ?? "open_id",
            receiveId: payload.data.receive_id,
            msgType: payload.data.msg_type,
            ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
            ...(parsed.text ? { text: parsed.text } : {}),
          });
          return { code: 0, data: { message_id: messageId } };
        },
        reply: async (payload: {
          path: { message_id: string };
          data: { msg_type: string; content: string };
        }) => {
          const messageId = `om_reply_${++msgSeq}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          repliedMessages.push({
            messageId,
            replyToMessageId: payload.path.message_id,
            msgType: payload.data.msg_type,
            ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
            ...(parsed.text ? { text: parsed.text } : {}),
          });
          return { code: 0, data: { message_id: messageId } };
        },
        delete: async (payload: { path: { message_id: string } }) => {
          deletedMessageIds.push(payload.path.message_id);
          return { code: 0, data: {} };
        },
      },
      chat: {
        get: async () => ({
          code: 0,
          data: { owner_id: "ou_maint_a", user_manager_id_list: ["ou_maint_b"] },
        }),
      },
      chatMembers: {
        get: async () => ({
          code: 0,
          data: {
            items: [
              { member_id: "ou_maint_a", name: "Maintainer Alice" },
              { member_id: "ou_maint_b", name: "Maintainer Bob" },
              { member_id: "ou_member_1", name: "Member One" },
              { member_id: "ou_member_2", name: "Member Two" },
            ],
            has_more: false,
          },
        }),
      },
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    createdCards,
    updatedCards,
    sentMessages,
    repliedMessages,
    pinnedMessageIds,
    topNoticeCalls,
    deletedMessageIds,
    ephemeralMessages,
    deletedEphemeralIds,
    deletedCardIds,
    lastSequenceByCard,
  };
}

function extractRenderedFormDefaults(card: CardKitV2Card): Record<string, string> {
  const defaults: Record<string, string> = {};
  function walk(elements: readonly CardKitV2Element[]): void {
    for (const el of elements) {
      if (el.tag === "select_static" && el.name) {
        defaults[el.name] = el.initial_option ?? "";
      } else if (el.tag === "input" && el.name) {
        defaults[el.name] = el.default_value ?? "";
      } else if (el.tag === "form") {
        walk((el as CardKitV2Form).elements);
      } else if (el.tag === "column_set") {
        for (const col of el.columns) {
          walk(col.elements);
        }
      } else if (el.tag === "collapsible_panel") {
        walk(el.elements);
      }
    }
  }
  walk(card.body.elements);
  return defaults;
}

function findElementById(
  elements: readonly CardKitV2Element[],
  id: string,
): CardKitV2Element | undefined {
  for (const el of elements) {
    if ("element_id" in el && el.element_id === id) {
      return el;
    }
    if (el.tag === "form") {
      const nested = findElementById((el as CardKitV2Form).elements, id);
      if (nested) return nested;
    } else if (el.tag === "column_set") {
      for (const col of el.columns) {
        const nested = findElementById(col.elements, id);
        if (nested) return nested;
      }
    } else if (el.tag === "collapsible_panel") {
      const nested = findElementById(el.elements, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

function makeSeededStore(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `specovo-${prefix}-`));
  const homeDir = path.join(root, "specovo-home");
  const repoDir = path.join(root, "demo-repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const store = new SpecovoStore({
    homeDir,
    env: { ...process.env, FEISHU_APP_SECRET: "panel-test-secret" },
  });
  store.initializeSync(
    {
      ...createDefaultGlobalConfig(),
      workflow: {
        orchestrator: {
          provider: "deepseek",
          model: "deepseek-chat",
          thinkingLevel: "medium",
        },
      },
      development: {
        coder: {
          harness: "claude",
          permission: "auto",
        },
      },
    },
    {
      appId: "cli_panel_test",
      appSecretEnvVar: "FEISHU_APP_SECRET",
      domain: "feishu",
      globalAdmins: ["ou_global_admin"],
    },
  );
  store.upsertDotEnv({ FEISHU_APP_SECRET: "panel-test-secret" });
  store.writeProjectConfig({
    name: "demo-app",
    repoPath: repoDir,
    chatId: "oc_demo_chat",
    maintainers: ["ou_maint_a", "ou_maint_b"],
    members: ["ou_member_1", "ou_member_2"],
    initialized: true,
  });

  return { root, homeDir, repoDir, store };
}

function makeTask(overrides: Partial<WorkflowState> & { slug: string }): WorkflowState {
  const now = overrides.updatedAt ?? "2026-12-23T03:00:00.000Z";
  return {
    project: "demo-app",
    threadId: `omt_${overrides.slug}`,
    requesterId: "ou_member_1",
    requesterName: "Member One",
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

describe("Native CardKit 2.0 Control Panels (Config Cards & Project Changes Dashboard)", () => {
  it("parses extra CLI args deterministically with quote support", () => {
    expect(parseCliArgsInput('--max-turns 20 --label "hello world"')).toEqual({
      ok: true,
      args: ["--max-turns", "20", "--label", "hello world"],
    });
    expect(parseCliArgsInput("--bad 'unclosed")).toMatchObject({ ok: false });
  });

  it("loads all 4 roles together in one single form with one Save button, auth.json-filtered searchable provider/model dropdowns, bordered utility buttons, diffed inheritance persistence, 1-click resets, and strict RBAC", async () => {
    const { root, store } = makeSeededStore("config-panel");
    const piAuthPath = path.join(root, "pi-auth.json");
    fs.writeFileSync(
      piAuthPath,
      JSON.stringify({
        deepseek: { type: "api_key", key: "test-ds" },
        anthropic: { type: "api_key", key: "test-ant" },
        zai: { type: "api_key", key: "test-zai" },
      }),
      "utf8",
    );

    const mock = createPanelMockClient();
    const updatedEvents: Array<{ scope: string; projectId?: string; role?: string }> = [];

    const controller = new ConfigPanelController({
      store,
      getClient: () => mock.client,
      piAuthPath,
      onConfigUpdated: (info) => {
        updatedEvents.push(info);
      },
    });

    // 1. DM `/config` access control + verify all 4 roles are loaded together in ONE form,
    //    only auth.json providers are enumerated, and Refresh/+Advanced/Reset are bordered default buttons outside form!
    const deniedDm = await controller.sendGlobalConfigCardDm("ou_member_1");
    expect(deniedDm.ok).toBe(false);
    const allowedDm = await controller.sendGlobalConfigCardDm("ou_global_admin");
    expect(allowedDm.ok).toBe(true);
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.sentMessages[0]?.receiveId).toBe("ou_global_admin");

    const initialCard = mock.createdCards.get(allowedDm.ok ? allowedDm.cardId : "")!;
    const orchModelSelect = findElementById(
      initialCard.body.elements,
      "o_mdl",
    ) as CardKitV2SelectStatic | undefined;
    expect(orchModelSelect?.tag).toBe("select_static");
    expect(orchModelSelect?.initial_option).toBe("deepseek/deepseek-chat");
    expect(orchModelSelect?.options.some((o) => o.value.startsWith("anthropic/"))).toBe(true);
    expect(orchModelSelect?.options.some((o) => o.value.startsWith("zai/"))).toBe(true);
    expect(orchModelSelect?.options.some((o) => o.value.startsWith("openai/"))).toBe(false);
    expect(orchModelSelect?.options.some((o) => o.value.startsWith("google/"))).toBe(false);

    expect(findElementById(initialCard.body.elements, "s_mdl")?.tag).toBe("select_static");
    expect(findElementById(initialCard.body.elements, "c_mdl")?.tag).toBe("input");
    expect(findElementById(initialCard.body.elements, "r_mdl")?.tag).toBe("input");
    expect(findElementById(initialCard.body.elements, "btn_cfg_save")).toMatchObject({
      tag: "button",
      type: "primary",
      form_action_type: "submit",
    });

    // Headerless pure-white Linear structure: `card.header` omitted, top bar sits OUTSIDE `form`,
    // thin `hr` separates top bar from `form`, and every utility button uses bordered `type: "default"`, `size: "tiny"`
    expect(initialCard.header).toBeUndefined();
    expect(initialCard.config?.summary?.content).toBe("SpecOvO Global Config");
    expect(initialCard.body.elements[0]).toMatchObject({
      tag: "column_set",
      element_id: "cfg_topbar",
    });
    expect(initialCard.body.elements[1]).toMatchObject({
      tag: "hr",
      element_id: "cfg_hr_top",
    });
    expect(initialCard.body.elements[2]?.tag).toBe("form");
    expect(findElementById(initialCard.body.elements, "cfg_title")).toMatchObject({
      tag: "markdown",
      content: "**Global Config** <text_tag color='indigo'>Global Defaults</text_tag>",
    });
    expect(findElementById(initialCard.body.elements, "btn_cfg_ref")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      icon: { tag: "standard_icon", token: "refresh_outlined" },
    });
    expect(findElementById(initialCard.body.elements, "btn_cfg_adv")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "+ Advanced" },
    });
    expect(findElementById(initialCard.body.elements, "btn_cfg_rst")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Reset" },
    });
    // Coder & Reviewer have 2-row breathing room (`row_c1` + `row_c2`, `row_r1` + `row_r2`),
    // zero redundant `[global]` role pills, and zero bottom `cfg_note` clutter when providers are authenticated
    expect(findElementById(initialCard.body.elements, "row_c1")).toBeDefined();
    expect(findElementById(initialCard.body.elements, "row_c2")).toBeDefined();
    expect(findElementById(initialCard.body.elements, "row_r1")).toBeDefined();
    expect(findElementById(initialCard.body.elements, "row_r2")).toBeDefined();
    expect(findElementById(initialCard.body.elements, "cfg_note")).toBeUndefined();
    expect(JSON.stringify(initialCard)).not.toContain('"type":"text"');
    expect(JSON.stringify(initialCard)).not.toContain(">global</text_tag>");

    // 2. Adding a new provider to auth.json and clicking `[ Refresh ]` immediately surfaces it!
    fs.writeFileSync(
      piAuthPath,
      JSON.stringify({
        deepseek: { type: "api_key", key: "test-ds" },
        anthropic: { type: "api_key", key: "test-ant" },
        zai: { type: "api_key", key: "test-zai" },
        openai: { type: "api_key", key: "test-oa" },
      }),
      "utf8",
    );
    const refreshRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.REFRESH,
          showAdvanced: false,
        },
      },
    });
    const refreshedModelSelect = findElementById(
      refreshRes.card!.data.body.elements,
      "o_mdl",
    ) as CardKitV2SelectStatic | undefined;
    expect(refreshedModelSelect?.options.some((o) => o.value.startsWith("openai/"))).toBe(true);

    // 3. Toggle `+ Advanced` with stringified Feishu callback value (`"true"`) reveals o_adv / s_adv
    const advRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.TOGGLE_ADVANCED,
          showAdvanced: "true" as unknown as boolean,
        },
      },
    });
    expect(findElementById(advRes.card!.data.body.elements, "o_adv")?.tag).toBe("input");
    expect(findElementById(advRes.card!.data.body.elements, "btn_cfg_adv")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "− Advanced" },
    });

    // 4. Global Admin edits ONLY Orchestrator (Anthropic) + Coder (codex/gpt-5-codex), leaving
    //    Subagent & Reviewer untouched at their rendered pre-edit defaults (`deepseek/deepseek-chat` / `claude`),
    //    and clicks ONE Save (also exercising stringified `showAdvanced: "true"`):
    //    Untouched inherited roles MUST remain omitted (inheriting the newly saved Orchestrator / Coder)!
    const chosenAnthropicOption = orchModelSelect!.options.find((o) =>
      o.value.startsWith("anthropic/"),
    )!;
    const chosenAnthropicModel = chosenAnthropicOption.value.slice("anthropic/".length);
    const globalAdvDefaults = extractRenderedFormDefaults(advRes.card!.data);
    expect(globalAdvDefaults.s_mdl).toBe("deepseek/deepseek-chat");
    expect(globalAdvDefaults.r_hrn).toBe("claude");
    const saveGlobalRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: "true" as unknown as boolean,
        },
        form_value: {
          ...globalAdvDefaults,
          o_mdl: chosenAnthropicOption.value,
          o_thk: "high",
          o_adv: '{"maxTurns":25}',
          c_hrn: "codex",
          c_mdl: "gpt-5-codex",
          c_thk: "medium",
          c_perm: "auto",
          c_args: "--full-auto",
        },
      },
    });
    expect(saveGlobalRes.toast?.type).toBe("success");
    const savedGlobal = store.readGlobalConfig();
    expect(savedGlobal.workflow?.orchestrator).toMatchObject({
      provider: "anthropic",
      model: chosenAnthropicModel,
      thinkingLevel: "high",
      maxTurns: 25,
    });
    expect(savedGlobal.workflow?.subagent).toBeUndefined();
    expect(savedGlobal.development?.coder).toEqual({
      harness: "codex",
      model: "gpt-5-codex",
      thinkingLevel: "medium",
      permission: "auto",
      args: ["--full-auto"],
    });
    expect(savedGlobal.development?.reviewer).toBeUndefined();
    expect(updatedEvents).toHaveLength(1);

    // 5. Non-admin attempting Global Config mutation is rejected with zero disk changes
    const unauthorizedGlobal = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: false,
        },
        form_value: {
          o_mdl: "deepseek/deepseek-chat",
          o_thk: "low",
        },
      },
    });
    expect(unauthorizedGlobal.toast?.type).toBe("error");
    expect(store.readGlobalConfig().workflow?.orchestrator?.provider).toBe("anthropic");

    // 6. Embedded secret inside advanced JSON is rejected cleanly
    const secretReject = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          o_mdl: chosenAnthropicOption.value,
          o_adv: '{"apiKeyEnvVar":"sk-ant-secret1234567890"}',
          s_mdl: chosenAnthropicOption.value,
          c_hrn: "codex",
          c_perm: "auto",
          r_hrn: "codex",
          r_perm: "auto",
        },
      },
    });
    expect(secretReject.toast?.type).toBe("error");

    // 7. Regular group Member clicking Save on Project Config Card is rejected without mutating disk
    const memberSaveProj = await controller.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
        },
        form_value: {
          c_hrn: "pi",
          c_mdl: "openai-codex/gpt-5",
          c_perm: "bypass",
        },
      },
    });
    expect(memberSaveProj.toast?.type).toBe("error");
    expect(store.readProjectOverrideConfig("demo-app")).toBeUndefined();

    // 8. Project Maintainer opens Project Config Card, edits ONLY Coder (leaving Orchestrator,
    //    Subagent, and Reviewer untouched at their rendered global defaults!) and clicks ONE Save:
    //    Only `development.coder` is written to `projects/demo-app/config.jsonc` — untouched
    //    `Reviewer` stays omitted so it inherits the project's new `Coder`!
    const renderedProjectCard = controller.buildProjectConfigCard("demo-app", {
      showAdvanced: true,
    });
    const projFormDefaults = extractRenderedFormDefaults(renderedProjectCard);
    expect(projFormDefaults.r_hrn).toBe("codex");
    const saveProjAll = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: "true" as unknown as boolean,
        },
        form_value: {
          ...projFormDefaults,
          c_hrn: "pi",
          c_mdl: "openai-codex/gpt-5",
          c_thk: "high",
          c_perm: "auto",
          c_args: "--thinking high",
        },
      },
    });
    expect(saveProjAll.toast?.type).toBe("success");
    const projOverrides = store.readProjectOverrideConfig("demo-app");
    expect(projOverrides?.workflow).toBeUndefined();
    expect(projOverrides?.development?.coder).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-5",
      thinkingLevel: "high",
      permission: "auto",
      args: ["--thinking", "high"],
    });
    expect(projOverrides?.development?.reviewer).toBeUndefined();
    // Only the actually overridden Coder role gets the inline `override` tag (no redundant `global` pills!)
    expect(JSON.stringify(saveProjAll.card?.data)).toContain(
      "<text_tag color='turquoise'>override</text_tag>",
    );
    expect(JSON.stringify(saveProjAll.card?.data)).not.toContain(">global</text_tag>");

    // 9. `[ Reset to Global ]` clears all project overrides cleanly
    const resetProjAll = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.RESET_ALL,
        },
      },
    });
    expect(resetProjAll.toast?.type).toBe("success");
    expect(store.readProjectOverrideConfig("demo-app")?.development).toBeUndefined();
    expect(JSON.stringify(resetProjAll.card?.data)).not.toContain(
      "<text_tag color='turquoise'>override</text_tag>",
    );
    expect(JSON.stringify(resetProjAll.card?.data)).not.toContain(">global</text_tag>");

    // 9b. Advanced Config Card exposes idleTimeoutMinutes (default 30) and herdrIdleTimeoutMinutes (default 15),
    //     accepts 0 to disable idle eviction (and re-saves cleanly with 0 on disk), validates invalid values,
    //     and sendProjectConfigCardToGroup replies in-thread!
    const advProjCard = controller.buildProjectConfigCard("demo-app", { showAdvanced: true });
    expect(findElementById(advProjCard.body.elements, "w_idle")).toMatchObject({
      tag: "input",
      default_value: "30",
    });
    expect(findElementById(advProjCard.body.elements, "d_idle")).toMatchObject({
      tag: "input",
      default_value: "15",
    });

    const saveZeroIdleRes = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advProjCard),
          w_idle: "0",
          d_idle: "0",
        },
      },
    });
    expect(saveZeroIdleRes.toast?.type).toBe("success");
    expect(store.readProjectOverrideConfig("demo-app")?.workflow?.idleTimeoutMinutes).toBe(0);
    expect(store.readProjectOverrideConfig("demo-app")?.development?.herdrIdleTimeoutMinutes).toBe(0);
    expect(store.resolveEffectiveConfig("demo-app").workflow.idleTimeoutMinutes).toBe(0);
    expect(store.resolveEffectiveConfig("demo-app").development.herdrIdleTimeoutMinutes).toBe(0);

    // Re-render Advanced mode with `0` persisted on disk and save again without editing inputs.
    const advProjCardWithZero = controller.buildProjectConfigCard("demo-app", { showAdvanced: true });
    expect(findElementById(advProjCardWithZero.body.elements, "w_idle")).toMatchObject({
      tag: "input",
      default_value: "0",
    });
    expect(findElementById(advProjCardWithZero.body.elements, "d_idle")).toMatchObject({
      tag: "input",
      default_value: "0",
    });
    const reSaveZeroIdleRes = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: extractRenderedFormDefaults(advProjCardWithZero),
      },
    });
    expect(reSaveZeroIdleRes.toast?.type).toBe("success");
    expect(store.readProjectOverrideConfig("demo-app")?.workflow?.idleTimeoutMinutes).toBe(0);
    expect(store.readProjectOverrideConfig("demo-app")?.development?.herdrIdleTimeoutMinutes).toBe(0);

    // Also verify saving `w_idle: "0"` and `d_idle: "0"` on Global Config succeeds and re-saves cleanly.
    const advGlobalCard = controller.buildGlobalConfigCard({ showAdvanced: true });
    const saveGlobalZeroRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advGlobalCard),
          w_idle: "0",
          d_idle: "0",
        },
      },
    });
    expect(saveGlobalZeroRes.toast?.type).toBe("success");
    expect(store.readGlobalConfig().workflow?.idleTimeoutMinutes).toBe(0);
    expect(store.readGlobalConfig().development?.herdrIdleTimeoutMinutes).toBe(0);
    const advGlobalCardWithZero = controller.buildGlobalConfigCard({ showAdvanced: true });
    expect(findElementById(advGlobalCardWithZero.body.elements, "w_idle")).toMatchObject({
      tag: "input",
      default_value: "0",
    });
    expect(findElementById(advGlobalCardWithZero.body.elements, "d_idle")).toMatchObject({
      tag: "input",
      default_value: "0",
    });
    const reSaveGlobalZeroRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: extractRenderedFormDefaults(advGlobalCardWithZero),
      },
    });
    expect(reSaveGlobalZeroRes.toast?.type).toBe("success");

    // Restore global defaults (30 / 15) and reset project override so downstream checks start cleanly.
    await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advGlobalCardWithZero),
          w_idle: "30",
          d_idle: "15",
        },
      },
    });
    await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.RESET_ALL,
        },
      },
    });

    const invalidIdleRes = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advProjCard),
          w_idle: "-1",
        },
      },
    });
    expect(invalidIdleRes.toast?.type).toBe("error");
    expect(invalidIdleRes.toast?.content).toContain("Workflow Idle Timeout");

    const outOfRangeIdleRes = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advProjCard),
          w_idle: "1441",
        },
      },
    });
    expect(outOfRangeIdleRes.toast?.type).toBe("error");
    expect(outOfRangeIdleRes.toast?.content).toContain("Workflow Idle Timeout");

    const invalidHerdrRes = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(advProjCard),
          d_idle: "not-a-number",
        },
      },
    });
    expect(invalidHerdrRes.toast?.type).toBe("error");
    expect(invalidHerdrRes.toast?.content).toContain("Herdr Idle Timeout");

    // Direct main-chat delivery with an opener sends a per-user Ephemeral Card via
    // `POST /open-apis/ephemeral/v1/send` (ZERO `im.message.create` spam in main group chat
    // and NEVER replying onto dashboardMessageId); explicit sub-thread anchor replies in-thread without `[ Close ]`.
    store.updateProjectConfig("demo-app", (c) => ({
      ...c,
      dashboardMessageId: "om_pinned_dash_1",
    }));
    const repliesBefore = mock.repliedMessages.length;
    const sentBeforeDirect = mock.sentMessages.length;
    const ephemBeforeDirect = mock.ephemeralMessages.length;
    const directSent = await controller.sendProjectConfigCardDirectToGroup("demo-app", "ou_maint_a");
    expect(mock.repliedMessages.length).toBe(repliesBefore);
    expect(mock.sentMessages.length).toBe(sentBeforeDirect);
    expect(mock.ephemeralMessages.length).toBe(ephemBeforeDirect + 1);
    const ephemDirect = mock.ephemeralMessages.at(-1)!;
    expect(ephemDirect.chatId).toBe("oc_demo_chat");
    expect(ephemDirect.openId).toBe("ou_maint_a");
    expect(directSent.messageId).toBe(ephemDirect.messageId);
    expect(
      findElementById(ephemDirect.card.body.elements, "btn_cfg_cls"),
    ).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Close" },
    });

    const threadSent = await controller.sendProjectConfigCardToGroup(
      "demo-app",
      "om_active_thread_1",
      "ou_member_1",
    );
    expect(mock.repliedMessages.length).toBe(repliesBefore + 1);
    expect(mock.repliedMessages.at(-1)?.replyToMessageId).toBe("om_active_thread_1");
    const threadMemberCard = mock.createdCards.get(threadSent.cardId)!;
    expect(findElementById(threadMemberCard.body.elements, "btn_cfg_cls")).toBeUndefined();
    expect(findElementById(threadMemberCard.body.elements, "btn_cfg_save")).toBeUndefined();
    expect(findElementById(threadMemberCard.body.elements, "btn_cfg_rst")).toBeUndefined();
    expect(findElementById(threadMemberCard.body.elements, "o_mdl")).toMatchObject({
      tag: "select_static",
      disabled: true,
    });
    expect(findElementById(threadMemberCard.body.elements, "c_mdl")).toMatchObject({
      tag: "input",
      disabled: true,
    });

    // 10. Worst-case dense auth.json (openrouter + amazon-bedrock + openai + deepseek + zai) + `+ Advanced`
    //     + `dismissible: true` with ALL 4 roles overridden stays strictly <= 195 (and <= 200) Feishu CardKit
    //     tag nodes AND preserves compact providers (deepseek & zai) fairly!
    fs.writeFileSync(
      piAuthPath,
      JSON.stringify({
        openrouter: { type: "api_key", key: "k1" },
        "amazon-bedrock": { type: "api_key", key: "k2" },
        openai: { type: "api_key", key: "k3" },
        deepseek: { type: "api_key", key: "k4" },
        zai: { type: "api_key", key: "k5" },
      }),
      "utf8",
    );
    const denseGlobal = controller.buildGlobalConfigCard({ showAdvanced: true });
    expect(denseGlobal.header).toBeUndefined();
    expect(countCardKitTagNodes(denseGlobal)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const denseSelect = findElementById(
      denseGlobal.body.elements,
      "o_mdl",
    ) as CardKitV2SelectStatic | undefined;
    expect(denseSelect?.options.some((o) => o.value.startsWith("deepseek/"))).toBe(true);
    expect(denseSelect?.options.some((o) => o.value.startsWith("zai/"))).toBe(true);
    expect(denseSelect?.options.some((o) => o.value.startsWith("openrouter/"))).toBe(true);

    // Override ALL 4 roles on demo-app to exercise the absolute worst-case tag node count
    store.writeProjectOverrideConfig("demo-app", {
      workflow: {
        orchestrator: {
          provider: "deepseek",
          model: "deepseek-reasoner",
          thinkingLevel: "high",
          maxTurns: 25,
        },
        subagent: {
          provider: "zai",
          model: "glm-4.5",
          thinkingLevel: "medium",
          maxTurns: 15,
        },
        idleTimeoutMinutes: 45,
      },
      development: {
        coder: {
          harness: "codex",
          model: "gpt-5-codex",
          thinkingLevel: "high",
          permission: "auto",
          args: ["--full-auto"],
        },
        reviewer: {
          harness: "claude",
          model: "claude-sonnet-4-5",
          thinkingLevel: "medium",
          permission: "ask",
          args: ["--max-turns", "10"],
        },
        herdrIdleTimeoutMinutes: 20,
      },
    });
    const denseProject = controller.buildProjectConfigCard("demo-app", {
      showAdvanced: true,
      dismissible: true,
      openedByOpenId: "ou_maint_a",
    });
    expect(denseProject.header).toBeUndefined();
    expect(findElementById(denseProject.body.elements, "cfg_title")).toMatchObject({
      tag: "markdown",
      content: expect.stringContaining("<text_tag color='turquoise'>Project Overrides</text_tag>"),
    });
    expect(findElementById(denseProject.body.elements, "btn_cfg_cls")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Close" },
    });
    expect(countCardKitTagNodes(denseProject)).toBeLessThanOrEqual(195);
    expect(countCardKitTagNodes(denseProject)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    // Clean up overrides for downstream checks
    store.writeProjectOverrideConfig("demo-app", {});

    // 11. Custom provider/model override via `+ Advanced` saves cleanly and keeps the value selected (tagged not in auth.json)
    const saveNicheRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(denseGlobal),
          o_adv: "cerebras/llama-4-scout",
        },
      },
    });
    expect(saveNicheRes.toast?.type).toBe("success");
    expect(store.readGlobalConfig().workflow?.orchestrator).toMatchObject({
      provider: "cerebras",
      model: "llama-4-scout",
    });
    const orchAfter = findElementById(
      saveNicheRes.card!.data.body.elements,
      "o_mdl",
    ) as CardKitV2SelectStatic | undefined;
    expect(orchAfter?.initial_option).toBe("cerebras/llama-4-scout");
    expect(orchAfter?.options[0]?.text.content).toContain("not logged in");

    // 12. Zero host filesystem paths or internal config filenames leak into rendered Config Cards or validation error toasts
    const invalidSchemaRes = await controller.handleCardAction({
      operator: { open_id: "ou_global_admin" },
      action: {
        value: {
          scope: "global",
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          showAdvanced: true,
        },
        form_value: {
          ...extractRenderedFormDefaults(denseGlobal),
          o_adv: '{"maxTurns":0}',
        },
      },
    });
    expect(invalidSchemaRes.toast?.type).toBe("error");
    expect(invalidSchemaRes.toast?.content).toContain("maxTurns");
    expect(invalidSchemaRes.toast?.content).not.toContain("config.jsonc");
    expect(invalidSchemaRes.toast?.content).not.toContain(store.homeDir);
    expect(invalidSchemaRes.toast?.content).not.toContain("/tmp/");

    const renderedGlobalJson = JSON.stringify(controller.buildGlobalConfigCard({ showAdvanced: true }));
    const renderedProjectJson = JSON.stringify(
      controller.buildProjectConfigCard("demo-app", { showAdvanced: true }),
    );
    for (const cardJson of [renderedGlobalJson, renderedProjectJson]) {
      expect(cardJson).not.toContain("~/.specovo");
      expect(cardJson).not.toContain("config.jsonc");
      expect(cardJson).not.toContain("feishu.jsonc");
      expect(cardJson).not.toContain("auth.json");
      expect(cardJson).not.toContain(".env");
    }
  });

  it("maintains pinned Project Changes Dashboard Card with tabs, 5-item pagination, Maintainer DM approval dispatch, confirmed Abandon, and 2-step Maintainer-only Revert", async () => {
    const { store } = makeSeededStore("dashboard-panel");
    const mock = createPanelMockClient();

    // Seed 6 active tasks (2 awaiting approval) + 1 merged task in history
    store.writeWorkflowState(
      makeTask({
        slug: "oauth-login",
        title: "Add OAuth Login",
        stage: "plan_review",
        riskTier: "yellow",
        reviewDocToken: "doxcn_oauth",
        coder: { harness: "pi", model: "openai-codex/gpt-5" },
        updatedAt: "2026-12-23T06:00:00.000Z",
      }),
    );
    store.writeWorkflowState(
      makeTask({
        slug: "rate-limit",
        title: "Rate Limiting",
        stage: "outcome_review",
        riskTier: "green",
        gate2DocToken: "doxcn_rl",
        updatedAt: "2026-12-23T05:00:00.000Z",
      }),
    );
    for (let i = 1; i <= 4; i += 1) {
      store.writeWorkflowState(
        makeTask({
          slug: `active-task-${i}`,
          title: `Active Task ${i}`,
          stage: "coding",
          requesterId: i === 1 ? "ou_member_1" : "ou_member_2",
          updatedAt: `2026-12-23T0${i}:00:00.000Z`,
        }),
      );
    }
    store.writeWorkflowState(
      makeTask({
        slug: "merged-export",
        title: "Merged CSV Export",
        stage: "merged",
        codeCommitSha: "sha_code_1",
        updatedAt: "2026-12-22T23:00:00.000Z",
      }),
    );

    const openedConfigFor: string[] = [];
    const sentApprovalCalls: Array<{ projectId: string; slug: string; operatorId: string }> = [];
    const abandonedCalls: Array<{ projectId: string; slug: string; operatorId: string }> = [];
    const revertCalls: Array<{ projectId: string; slug: string; operatorId: string }> = [];

    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      onOpenProjectConfig: (pid) => {
        openedConfigFor.push(pid);
      },
      onSendApprovalCard: async (projectId, slug, operatorId) => {
        sentApprovalCalls.push({ projectId, slug, operatorId });
        return { ok: true, gate: "gate_1", round: 1 };
      },
      onAbandonTask: async (projectId, slug, operatorId) => {
        abandonedCalls.push({ projectId, slug, operatorId });
        store.updateWorkflowState(projectId, slug, (c) => ({ ...c, stage: "abandoned" }));
      },
      onPairedRevert: async (req) => {
        revertCalls.push({
          projectId: req.projectId,
          slug: req.taskSlug,
          operatorId: req.operatorId,
        });
        store.updateWorkflowState(req.projectId, req.taskSlug, (c) => ({
          ...c,
          stage: "reverted",
          revertCodeCommitSha: "rev_code_1",
        }));
        return { ok: true, revertCodeCommitSha: "rev_code_1" };
      },
    });

    // 1. Auto-create & pin dashboard card, persisting dashboardCardId / dashboardMessageId
    const pinned = await dashboard.ensureProjectDashboard("demo-app");
    expect(pinned.cardId).toBe("card_1");
    expect(mock.pinnedMessageIds).toEqual([pinned.messageId]);
    expect(store.readProjectConfig("demo-app")).toMatchObject({
      dashboardCardId: pinned.cardId,
      dashboardMessageId: pinned.messageId,
    });

    // 2. Active page 1 is headerless pure-white Linear: Row 1 top bar with bold project name & bordered icon buttons
    //    (Board ↗, Config, Refresh — NEVER type:"text"), Row 2 segmented tabs (`Active · 6`, `Review · 2`, `History · 1`),
    //    Row 3 thin `hr`, 5 Linear-grade `interactive_container` rows, pagination, Review Doc open_url, override badge,
    //    NO legacy DM "Send Approval Card" button, and NO duplicate bottom footer!
    const page1Card = mock.createdCards.get(pinned.cardId)!;
    expect(page1Card.header).toBeUndefined();
    expect(page1Card.config?.summary?.content).toContain("Project Dashboard · demo-app");
    expect(page1Card.body.elements[0]).toMatchObject({
      tag: "column_set",
      element_id: "dsh_topbar",
    });
    expect(page1Card.body.elements[1]).toMatchObject({
      tag: "column_set",
      element_id: "dsh_tabs",
    });
    expect(page1Card.body.elements[2]).toMatchObject({
      tag: "hr",
      element_id: "dsh_hr",
    });
    expect(findElementById(page1Card.body.elements, "btn_fullscr")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Board" },
      icon: { tag: "standard_icon", token: "share_outlined" },
    });
    expect(findElementById(page1Card.body.elements, "btn_proj_cfg")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Config" },
      icon: { tag: "standard_icon", token: "setting_outlined" },
    });
    expect(findElementById(page1Card.body.elements, "btn_dsh_ref")).toMatchObject({
      tag: "button",
      type: "default",
      size: "tiny",
      text: { tag: "plain_text", content: "Refresh" },
      icon: { tag: "standard_icon", token: "refresh_outlined" },
    });
    const page1Json = JSON.stringify(page1Card);
    expect(page1Json).not.toContain('"type":"text"');
    expect(page1Json).not.toContain('"type":"danger_text"');
    expect(page1Json).not.toContain("dsh_note");
    expect(page1Json).toContain("Active · 6");
    expect(page1Json).toContain("Review · 2");
    expect(page1Json).toContain("History · 1");
    expect(page1Json).toContain("Page **1** / 2");
    expect(page1Json).not.toContain("doxcn_oauth");
    expect(page1Json).not.toContain("Review Doc");
    expect(page1Json).not.toContain('"border_color":"orange"');
    expect(page1Json).not.toContain(">Confirm</text_tag>");
    expect(page1Json).not.toContain(">Routine</text_tag>");
    expect(page1Json).toContain("Coder=pi/openai-codex/gpt-5");
    expect(page1Json).toContain('"content":"Board"');
    expect(page1Json).toContain("<text_tag color=");
    expect(page1Json).not.toContain('"tag":"text_tag"');
    expect(page1Json).not.toContain("Send Approval Card");
    expect(
      page1Card.body.elements.filter((el) => el.tag === "interactive_container"),
    ).toHaveLength(5);
    expect(countCardKitTagNodes(page1Card)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);

    // 2b. Empty dashboard renders ONE quiet notation line (zero empty outer box, zero duplicate footer)
    const emptyDashCard = buildProjectDashboardCard({
      project: store.readProjectConfig("demo-app"),
      tasks: [],
      tab: "active",
      page: 1,
      webOrigin: "https://feishu.cn",
      botName: "SpecOvO",
    });
    expect(emptyDashCard.header).toBeUndefined();
    expect(emptyDashCard.body.elements.some((el) => el.tag === "interactive_container")).toBe(false);
    expect(findElementById(emptyDashCard.body.elements, "dsh_empty")).toMatchObject({
      tag: "markdown",
      text_size: "notation",
    });
    expect(JSON.stringify(emptyDashCard)).not.toContain("dsh_note");
    expect(JSON.stringify(emptyDashCard)).not.toContain("dsh_empty_box");

    // 3. Regular Member switches to page 2 cleanly (including stringified Feishu callback values like `"2"`)
    const page2Res = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_message_id: pinned.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.SET_PAGE,
          tab: "active",
          page: "2" as unknown as number,
        },
      },
    });
    expect(JSON.stringify(page2Res.card?.data)).toContain("Page **2** / 2");
    expect(JSON.stringify(page2Res.card?.data)).toContain("active-task-1");

    // Verify 5-verb stage badges on the Project Board Card (Grill, Apply, Verify, Sync — never Spec Intake/Coding/Verifying/Merging)
    const fiveVerbDash = buildProjectDashboardCard({
      project: store.readProjectConfig("demo-app"),
      tasks: [
        makeTask({ slug: "grill-req", stage: "intake" }),
        makeTask({ slug: "apply-code", stage: "coding" }),
        makeTask({ slug: "verify-run", stage: "verifying" }),
        makeTask({ slug: "sync-merge", stage: "merging" }),
      ],
      tab: "active",
      page: 1,
      webOrigin: "https://feishu.cn",
    });
    const fiveVerbDashJson = JSON.stringify(fiveVerbDash);
    expect(fiveVerbDashJson).toContain("<text_tag color='blue'>Grill</text_tag>");
    expect(fiveVerbDashJson).toContain("<text_tag color='blue'>Apply</text_tag>");
    expect(fiveVerbDashJson).toContain("<text_tag color='indigo'>Verify</text_tag>");
    expect(fiveVerbDashJson).toContain("<text_tag color='turquoise'>Sync</text_tag>");
    expect(fiveVerbDashJson).not.toContain("Spec Intake");

    // Verify red border strictly on `blocked` and `<text_tag color='red'>Blocking</text_tag>` strictly on red approval stage
    const borderPaletteDash = buildProjectDashboardCard({
      project: store.readProjectConfig("demo-app"),
      tasks: [
        makeTask({
          slug: "red-plan",
          stage: "plan_review",
          riskTier: "red",
          updatedAt: "2026-12-23T09:00:00.000Z",
        }),
        makeTask({
          slug: "yellow-plan",
          stage: "plan_review",
          riskTier: "yellow",
          updatedAt: "2026-12-23T08:00:00.000Z",
        }),
        makeTask({
          slug: "blocked-run",
          stage: "blocked",
          riskTier: "red",
          updatedAt: "2026-12-23T07:00:00.000Z",
        }),
      ],
      tab: "active",
      page: 1,
      webOrigin: "https://feishu.cn",
    });
    const borderContainers = borderPaletteDash.body.elements.filter(
      (el) => el.tag === "interactive_container",
    );
    expect(borderContainers).toHaveLength(3);
    expect(borderContainers[0]).toMatchObject({ border_color: "grey" });
    expect(JSON.stringify(borderContainers[0])).toContain("<text_tag color='red'>Blocking</text_tag>");
    expect(borderContainers[1]).toMatchObject({ border_color: "grey" });
    expect(JSON.stringify(borderContainers[1])).not.toContain("Confirm");
    expect(borderContainers[2]).toMatchObject({ border_color: "red" });
    expect(JSON.stringify(borderContainers[2])).not.toContain("<text_tag color='red'>Blocking</text_tag>");
    expect(fiveVerbDashJson).not.toContain(">Coding<");
    expect(fiveVerbDashJson).not.toContain(">Verifying<");
    expect(fiveVerbDashJson).not.toContain(">Merging<");

    // 4. `[ Project Config ]` shortcut triggers callback
    const openCfgRes = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: { projectId: "demo-app", action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG },
      },
    });
    expect(openCfgRes.toast?.type).toBe("info");
    expect(openedConfigFor).toEqual(["demo-app"]);

    // 5. `[ Send Approval Card ]` blocks non-group outsider, succeeds for both Member and Maintainer
    const outsiderSendAppr = await dashboard.handleCardAction({
      operator: { open_id: "ou_outsider" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.SEND_APPROVAL,
          taskSlug: "oauth-login",
          tab: "approval",
          page: 1,
        },
      },
    });
    expect(outsiderSendAppr.toast?.type).toBe("error");
    expect(sentApprovalCalls).toHaveLength(0);

    const memberSendAppr = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.SEND_APPROVAL,
          taskSlug: "oauth-login",
          tab: "approval",
          page: 1,
        },
      },
    });
    expect(memberSendAppr.toast?.type).toBe("success");

    const maintSendAppr = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.SEND_APPROVAL,
          taskSlug: "oauth-login",
          tab: "approval",
          page: 1,
        },
      },
    });
    expect(maintSendAppr.toast?.type).toBe("success");
    expect(sentApprovalCalls).toEqual([
      { projectId: "demo-app", slug: "oauth-login", operatorId: "ou_member_1" },
      { projectId: "demo-app", slug: "oauth-login", operatorId: "ou_maint_a" },
    ]);

    // 6. `[ Abandon ]`: non-group outsider blocked; any bound-group Member (even non-requester Member_2) succeeds via 2-step confirm!
    const outsiderAbandon = await dashboard.handleCardAction({
      operator: { open_id: "ou_outsider" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON,
          taskSlug: "active-task-1",
          tab: "active",
          page: 2,
        },
      },
    });
    expect(outsiderAbandon.toast?.type).toBe("error");

    const otherMemberAbandon = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_2" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON,
          taskSlug: "active-task-1",
          tab: "active",
          page: 2,
        },
      },
    });
    expect(JSON.stringify(otherMemberAbandon.card?.data)).toContain("Confirm Abandon");

    const beginAbandon = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_ABANDON,
          taskSlug: "active-task-1",
          tab: "active",
          page: 2,
        },
      },
    });
    expect(JSON.stringify(beginAbandon.card?.data)).toContain("Confirm Abandon");

    const confirmAbandon = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON,
          taskSlug: "active-task-1",
          tab: "active",
          page: 1,
        },
      },
    });
    expect(confirmAbandon.toast?.type).toBe("success");
    expect(abandonedCalls).toHaveLength(1);
    expect(store.readWorkflowState("demo-app", "active-task-1").stage).toBe("abandoned");

    // 7. `History` `[ Revert ]`: non-group outsider blocked; both Member and Maintainer can execute 2-step `[ Revert ]` -> `[ Confirm Revert ]`!
    const outsiderRevert = await dashboard.handleCardAction({
      operator: { open_id: "ou_outsider" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_REVERT,
          taskSlug: "merged-export",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(outsiderRevert.toast?.type).toBe("error");

    const memberBeginRevert = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_REVERT,
          taskSlug: "merged-export",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(JSON.stringify(memberBeginRevert.card?.data)).toContain("Confirm Revert");
    expect(revertCalls).toHaveLength(0);

    const beginRevert = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.BEGIN_REVERT,
          taskSlug: "merged-export",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(JSON.stringify(beginRevert.card?.data)).toContain("Confirm Revert");
    expect(revertCalls).toHaveLength(0);

    const confirmRevert = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT,
          taskSlug: "merged-export",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(confirmRevert.toast?.type).toBe("success");
    expect(revertCalls).toEqual([
      { projectId: "demo-app", slug: "merged-export", operatorId: "ou_maint_a" },
    ]);
    expect(store.readWorkflowState("demo-app", "merged-export").stage).toBe("reverted");

    // 8. Live in-place refresh updates pinned card via cardkit.v1.card.update with strictly increasing int32 sequence & unique uuid,
    //    including across a simulated daemon restart (brand-new ProjectDashboardController instance)!
    await dashboard.refreshProjectDashboard("demo-app");
    await dashboard.refreshProjectDashboard("demo-app");
    const updatesBeforeRestart = mock.updatedCards.get(pinned.cardId) ?? [];
    expect(updatesBeforeRestart).toHaveLength(2);
    expect(updatesBeforeRestart[1]!.sequence).toBeGreaterThan(updatesBeforeRestart[0]!.sequence);

    const restartedDashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      now: () => Date.now() + 5_000,
      onAbandonTask: async () => {
        throw new Error(
          `ENOENT: no such file or directory, open '${store.paths.configPath}'`,
        );
      },
      onPairedRevert: async () => ({
        ok: false,
        reason: `git revert failed in ${store.homeDir}/projects/demo-app/config.jsonc`,
      }),
    });
    await restartedDashboard.refreshProjectDashboard("demo-app");
    const updatesAfterRestart = mock.updatedCards.get(pinned.cardId) ?? [];
    expect(updatesAfterRestart).toHaveLength(3);
    expect(updatesAfterRestart[2]!.sequence).toBeGreaterThan(updatesAfterRestart[1]!.sequence);
    expect(new Set(updatesAfterRestart.map((u) => u.uuid)).size).toBe(3);

    // 9. Dashboard error toasts NEVER leak host filesystem paths or internal config filenames
    const failAbandon = await restartedDashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON,
          taskSlug: "active-task-2",
          tab: "active",
          page: 1,
        },
      },
    });
    expect(failAbandon.toast?.type).toBe("error");
    expect(failAbandon.toast?.content).not.toContain(store.homeDir);
    expect(failAbandon.toast?.content).not.toContain("config.jsonc");

    store.writeWorkflowState(
      makeTask({
        slug: "merged-fail-revert",
        title: "Merged Fail Revert",
        stage: "merged",
        codeCommitSha: "sha_code_2",
      }),
    );
    const failRevert = await restartedDashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT,
          taskSlug: "merged-fail-revert",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(failRevert.toast?.type).toBe("error");
    expect(failRevert.toast?.content).not.toContain(store.homeDir);
    expect(failRevert.toast?.content).not.toContain("config.jsonc");
  });

  it("wires /claim -> Global Config Card DM and natural-language DM, unbound-group binding, and bound-group panel/Q&A routing through SpecovoDaemon without rigid commands or stray worktrees", async () => {
    const { root, homeDir, repoDir, store } = makeSeededStore("daemon-panels");
    const managedReposDir = path.join(root, "managed-repos");
    // Reset globalAdmins to empty so we test live /claim -> Global Config Card delivery too!
    store.updateFeishuConfig((curr) => ({
      ...curr,
      reposDir: managedReposDir,
      globalAdmins: [],
    }));

    const mock = createPanelMockClient();
    const wsClient: FeishuWsClientLike = {
      start: async () => {},
      close: () => {},
    };
    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    const logs: string[] = [];
    const execFileAsync = promisify(execFile);
    // Initialize demo-app as a real minimal git repo so lazy `specovo-bot start <workflow-slug>` can create a real Spec worktree!
    await execFileAsync("git", ["init", "-b", "main", repoDir]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@specovo.local"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "SpecOvO Test"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo App\n", "utf8");
    await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "initial"]);

    const faux = fauxProvider({ provider: "faux-orch", models: [{ id: "m1" }] });
    const models = createModels();
    models.setProvider(faux.provider);

    // Ensure Global Config points at faux-orch/m1 so Orchestrator turns in bound groups use faux directly.
    store.updateGlobalConfig((curr) => ({
      ...curr,
      workflow: {
        orchestrator: { provider: "faux-orch", model: "m1" },
      },
    }));

    const eventDispatcher = new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error });
    const daemon = new SpecovoDaemon({
      homeDir,
      env: { ...process.env, HOME: root, FEISHU_APP_SECRET: "panel-test-secret" },
      store,
      signals,
      allowNode24: true,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
      },
      gatewayOverrides: {
        syncRolesOnStart: true,
        createSdkClient: () => mock.client,
        createWsClient: () => wsClient,
        createEventDispatcher: () => eventDispatcher,
      },
      workflow: {
        models,
        // Use the REAL BwrapSandbox (do NOT override bashExecutor) so this test proves
        // `specovo-bot` works inside live Linux `bwrap` while `.env` & `config.jsonc` stay kernel-isolated!
      },
    });

    await daemon.start();
    try {
      const gateway = daemon.getGateway() as unknown as MultiProjectFeishuGateway;

      // 1. `/claim <token>` persists globalAdmins, replies with natural-language guidance (no `/config` or `bind` commands),
      //    AND immediately sends the interactive Global Config Card in DM!
      const claimLog = logs.find((line) => line.includes("/claim "));
      const token = /\/claim ([0-9a-f]{32})/.exec(claimLog ?? "")?.[1];
      expect(token).toBeTruthy();

      await gateway.router.handleIncomingEvent({
        event_id: "evt_claim_1",
        sender: { sender_type: "user", sender_id: { open_id: "ou_claimed_admin" } },
        message: {
          message_id: "om_claim_1",
          chat_id: "oc_p2p_admin",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: `/claim ${token}` }),
        },
      });
      expect(store.readFeishuConfig().globalAdmins).toEqual(["ou_claimed_admin"]);
      const claimTextMsg = mock.sentMessages.find(
        (m) => m.receiveId === "ou_claimed_admin" && m.msgType === "text",
      );
      expect(claimTextMsg?.text).not.toContain("/config");
      expect(claimTextMsg?.text).not.toContain("bind <");
      const postClaimCardMsg = mock.sentMessages.find(
        (m) => m.receiveId === "ou_claimed_admin" && m.msgType === "interactive",
      );
      expect(postClaimCardMsg?.cardId).toBeTruthy();
      expect(JSON.stringify(mock.createdCards.get(postClaimCardMsg!.cardId!))).toContain(
        "SpecOvO Global Config",
      );

      // 2. Natural-language DM greeting ("hi") creates a persistent per-user pi-durable JSONL session on disk
      //    and delivers its reply as a unified CardKit 2.0 Markdown streaming card!
      faux.setResponses([
        fauxAssistantMessage("你好！你可以直接告诉我打开全局配置、查项目状态，或在群里 @SpecOvO 初始化仓库或提需求。"),
      ]);
      const dmHiOutcome = await gateway.router.handleIncomingEvent({
        event_id: "evt_dm_hi",
        sender: { sender_type: "user", sender_id: { open_id: "ou_claimed_admin" } },
        message: {
          message_id: "om_dm_hi",
          chat_id: "oc_p2p_admin",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "hi" }),
        },
      });
      expect(dmHiOutcome.kind).toBe("routed_dm");
      const dmHiMsg = mock.sentMessages.at(-1);
      expect(dmHiMsg?.msgType).toBe("interactive");
      expect(dmHiMsg?.cardId).toBeTruthy();
      expect(JSON.stringify(mock.createdCards.get(dmHiMsg!.cardId!))).toContain("全局配置");
      const dmSessionDir = path.join(
        homeDir,
        "durable",
        "dm",
        Buffer.from("ou_claimed_admin", "utf8").toString("base64url"),
      );
      expect(fs.existsSync(dmSessionDir)).toBe(true);

      // 3. Non-Global-Admin DM receives immediate concise non-LLM redirect pointing to `@SpecOvO`
      //    and creates ZERO `durable/dm/` session files!
      const countGlobalConfigCardsSent = (): number =>
        mock.sentMessages.filter(
          (m) =>
            m.cardId &&
            JSON.stringify(mock.createdCards.get(m.cardId)).includes("SpecOvO Global Config"),
        ).length;
      const globalConfigCardsBeforeMember = countGlobalConfigCardsSent();
      await gateway.router.handleIncomingEvent({
        event_id: "evt_dm_cfg_member",
        sender: { sender_type: "user", sender_id: { open_id: "ou_member_1" } },
        message: {
          message_id: "om_dm_cfg_member",
          chat_id: "oc_p2p_member",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "帮我看看全局配置和 demo-app 的项目配置与看板" }),
        },
      });
      expect(countGlobalConfigCardsSent()).toBe(globalConfigCardsBeforeMember);
      const memberRedirectMsg = mock.sentMessages.at(-1);
      expect(memberRedirectMsg?.receiveId).toBe("ou_member_1");
      expect(memberRedirectMsg?.text).toContain("@SpecOvO");
      const memberDmDir = path.join(
        homeDir,
        "durable",
        "dm",
        Buffer.from("ou_member_1", "utf8").toString("base64url"),
      );
      expect(fs.existsSync(memberDmDir)).toBe(false);

      // 3a. Clicking `[ Project Config ]` on a DM Dashboard Card routes Project Config Card back to the user's DM (not the group!)
      //     and rejects non-members cleanly!
      const sentBeforeOpenCfg = mock.sentMessages.length;
      const invokeCardAction = async (event: Record<string, unknown>) =>
        (await eventDispatcher.invoke({
          schema: "2.0",
          header: { event_type: "card.action.trigger" },
          event,
        })) as { toast?: { type?: string; content?: string } } | undefined;
      const outsiderOpenCfg = await invokeCardAction({
        operator: { open_id: "ou_random_outsider" },
        context: { open_chat_id: "oc_p2p_outsider" },
        action: {
          value: {
            projectId: "demo-app",
            action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
            tab: "active",
            page: 1,
          },
        },
      });
      expect(outsiderOpenCfg?.toast?.type).toBe("error");
      expect(mock.sentMessages.length).toBe(sentBeforeOpenCfg);

      const memberDmOpenCfg = await invokeCardAction({
        operator: { open_id: "ou_member_1" },
        context: { open_chat_id: "oc_p2p_member" },
        action: {
          value: {
            projectId: "demo-app",
            action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
            tab: "active",
            page: 1,
          },
        },
      });
      expect(memberDmOpenCfg?.toast?.type).toBe("info");
      expect(memberDmOpenCfg?.toast?.content).toContain("DM");
      const dmOpenCfgSent = mock.sentMessages.at(-1);
      expect(dmOpenCfgSent?.receiveIdType).toBe("open_id");
      expect(dmOpenCfgSent?.receiveId).toBe("ou_member_1");
      expect(JSON.stringify(mock.createdCards.get(dmOpenCfgSent?.cardId ?? ""))).toContain(
        "Project Config · demo-app",
      );

      // 3b. Live `bwrap` isolation proof in Global Admin DM: attempting to read `.env`
      //     or mutate `config.jsonc` via `bash` is kernel-blocked (`tmpfs` + read-only mount)
      //     while `feishu-control/SKILL.md` remains readable!
      const configRawBefore = fs.readFileSync(store.paths.configPath, "utf8");
      const skillMdPath = path.join(
        store.homeDir,
        "skills",
        "workflow",
        "feishu-control",
        "SKILL.md",
      );
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command: `test -r "${skillMdPath}" && grep -q "specovo-bot" "${skillMdPath}" && echo "SKILL_READ_OK"; cat "${store.paths.dotEnvPath}" 2>&1 || true; echo "// pwned" >> "${store.paths.configPath}" 2>&1 || true`,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("无法访问宿主机配置文件。"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_dm_bwrap_escape",
        sender: { sender_type: "user", sender_id: { open_id: "ou_claimed_admin" } },
        message: {
          message_id: "om_dm_bwrap_escape",
          chat_id: "oc_p2p_admin",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "read skill and test bwrap isolation" }),
        },
      });
      expect(fs.readFileSync(store.paths.configPath, "utf8")).toBe(configRawBefore);
      const bwrapDmCardJson = JSON.stringify(
        mock.createdCards.get(mock.sentMessages.at(-1)?.cardId ?? ""),
      );
      expect(bwrapDmCardJson).not.toContain("panel-test-secret");
      // Verify inside the persisted DM JSONL under `durable/dm/` that `feishu-control/SKILL.md` was readable while `.env` was blocked!
      const dmJsonlContent = fs
        .readdirSync(dmSessionDir)
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => fs.readFileSync(path.join(dmSessionDir, f), "utf8"))
        .join("\n");
      expect(dmJsonlContent).toContain("SKILL_READ_OK");
      expect(dmJsonlContent).not.toContain("panel-test-secret");

      // Provider error (`stopReason: 'error'`) in Global Admin DM surfaces a sanitized Feishu streaming error card rather than silently dropping the turn!
      const sentBeforeError = mock.sentMessages.length;
      faux.setResponses([
        fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: `401 Unauthorized: invalid key while reading ${store.paths.configPath}`,
        }),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_dm_llm_error",
        sender: { sender_type: "user", sender_id: { open_id: "ou_claimed_admin" } },
        message: {
          message_id: "om_dm_llm_error",
          chat_id: "oc_p2p_admin",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "hello again" }),
        },
      });
      expect(mock.sentMessages.length).toBe(sentBeforeError + 1);
      const errDmCardId = mock.sentMessages.at(-1)?.cardId ?? "";
      const errDmCardJson = JSON.stringify(mock.createdCards.get(errDmCardId));
      expect(errDmCardJson).toContain("401 Unauthorized");
      expect(errDmCardJson).not.toContain(store.homeDir);
      expect(errDmCardJson).not.toContain("config.jsonc");

      // `ou_claimed_admin` gets Global Config Card and project status/dashboard in DM!
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "specovo-bot status --project demo-app" }),
            fauxToolCall("bash", { command: "specovo-bot card config" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("已为你发送全局配置卡片。"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_dm_cfg_admin",
        sender: { sender_type: "user", sender_id: { open_id: "ou_claimed_admin" } },
        message: {
          message_id: "om_dm_cfg_admin",
          chat_id: "oc_p2p_admin",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "帮我改一下默认模型" }),
        },
      });
      expect(countGlobalConfigCardsSent()).toBe(globalConfigCardsBeforeMember + 1);

      // 4. Natural-language unbound-group project initialization via real `specovo-bot init demo-nl`:
      //    Authorized by live Feishu Group Owner/Admin (`ou_maint_a`) — NOT Global Admin.
      //    Passing obsolete `--branch dev` fails cleanly; pure `specovo-bot init demo-nl` binds without
      //    silently switching branches, provisions shared `MEMORY.md`, and completes cleanly!
      const preSeededRepoDir = path.join(managedReposDir, "demo-nl");
      fs.mkdirSync(preSeededRepoDir, { recursive: true });
      await execFileAsync("git", ["-C", preSeededRepoDir, "init", "-b", "main"]);
      await execFileAsync("git", ["-C", preSeededRepoDir, "config", "user.email", "test@specovo.local"]);
      await execFileAsync("git", ["-C", preSeededRepoDir, "config", "user.name", "SpecOvO Test"]);
      fs.writeFileSync(path.join(preSeededRepoDir, "README.md"), "# Demo NL\n", "utf8");
      await execFileAsync("git", ["-C", preSeededRepoDir, "add", "README.md"]);
      await execFileAsync("git", ["-C", preSeededRepoDir, "commit", "-m", "init main"]);

      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "specovo-bot init demo-nl --branch dev" }),
            fauxToolCall("bash", { command: "specovo-bot init demo-nl" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("项目 demo-nl 已初始化并置顶看板。"),
      ]);
      const unboundOutcome = await gateway.router.handleIncomingEvent({
        event_id: "evt_unbound_nl_bind",
        sender: { sender_type: "user", sender_id: { open_id: "ou_maint_a" } },
        message: {
          message_id: "om_unbound_nl_1",
          chat_id: "oc_unbound_nl_group",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 帮我初始化 demo-nl" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_specovo" }, name: "SpecOvO" }],
        },
      });
      const sanitizedStep = sanitizeFeishuErrorMessage(
        "Running: specovo-bot init evoclass-viewer --repo https://github.com/ZaberKo/evoclass_viewer (/home/zaber/.specovo/config.jsonc)",
      );
      expect(sanitizedStep).toContain("https://github.com/ZaberKo/evoclass_viewer");
      expect(sanitizedStep).not.toContain("/home/zaber");
      expect(sanitizedStep).not.toContain("config.jsonc");

      expect(unboundOutcome.kind).toBe("routed_unbound_group");
      expect(store.readProjectConfig("demo-nl")).toMatchObject({
        name: "demo-nl",
        chatId: "oc_unbound_nl_group",
        repoPath: preSeededRepoDir,
      });
      expect(fs.existsSync(store.paths.projectMemoryPath("demo-nl"))).toBe(true);
      const { stdout: actualHeadBranch } = await execFileAsync("git", [
        "-C",
        preSeededRepoDir,
        "symbolic-ref",
        "--short",
        "HEAD",
      ]);
      // Pure init never silently mutates the repository's branch!
      expect(actualHeadBranch.trim()).toBe("main");
      const unboundStreamingReplies = mock.repliedMessages.filter(
        (m) => m.replyToMessageId === "om_unbound_nl_1" && m.msgType === "interactive" && m.cardId,
      );
      expect(unboundStreamingReplies.length).toBeGreaterThanOrEqual(1);
      for (const reply of unboundStreamingReplies) {
        const finalCard = mock.createdCards.get(reply.cardId!);
        expect(finalCard?.config?.streaming_mode).not.toBe(true);
        expect(JSON.stringify(finalCard)).not.toContain("Turn failed");
      }

      // 5. Bound-group natural-language entry via single unified Orchestrator (ZERO double-LLM call!):
      //    Greeting, `specovo-bot card config`, and `specovo-bot card dashboard` create ZERO workflow states or worktrees!
      faux.setResponses([
        fauxAssistantMessage("你好！在群里 @SpecOvO 就可以问项目进展、开配置/看板，或直接提需求。"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_grp_hi",
        sender: { sender_type: "user", sender_id: { open_id: "ou_member_1" } },
        message: {
          message_id: "om_grp_hi",
          chat_id: "oc_demo_chat",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 你好，你能做什么？" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_specovo" }, name: "SpecOvO" }],
        },
      });
      expect(store.listWorkflowSlugs("demo-app")).toEqual([]);

      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "specovo-bot card config" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("已为你打开项目配置卡片。"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_grp_cfg",
        sender: { sender_type: "user", sender_id: { open_id: "ou_maint_a" } },
        message: {
          message_id: "om_grp_cfg",
          chat_id: "oc_demo_chat",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 帮我看看这个项目的模型配置" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_specovo" }, name: "SpecOvO" }],
        },
      });
      const cfgReply = mock.repliedMessages.find(
        (m) =>
          m.cardId &&
          JSON.stringify(mock.createdCards.get(m.cardId)).includes("Project Config · demo-app"),
      );
      expect(cfgReply).toBeTruthy();

      const boardRepliesBefore = mock.repliedMessages.filter(
        (m) =>
          m.cardId &&
          JSON.stringify(mock.createdCards.get(m.cardId)).includes("Project Dashboard · demo-app"),
      ).length;
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "specovo-bot card dashboard" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("已为你刷新群内置顶的项目进度看板。"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_grp_board",
        sender: { sender_type: "user", sender_id: { open_id: "ou_member_1" } },
        message: {
          message_id: "om_grp_board",
          chat_id: "oc_demo_chat",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 看看现在的变更进度看板" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_specovo" }, name: "SpecOvO" }],
        },
      });
      // Bound-group `specovo-bot card dashboard` ensures/updates the single canonical pinned board
      // in main group chat (`project.chatId`) rather than creating duplicate Dashboard Cards in sub-threads!
      const pinnedDemoAfterBoard = store.readProjectConfig("demo-app");
      expect(pinnedDemoAfterBoard.dashboardCardId).toBeTruthy();
      expect(pinnedDemoAfterBoard.dashboardMessageId).toBeTruthy();
      expect(mock.pinnedMessageIds).toContain(pinnedDemoAfterBoard.dashboardMessageId);
      expect(
        mock.sentMessages.some(
          (m) =>
            m.messageId === pinnedDemoAfterBoard.dashboardMessageId &&
            m.receiveIdType === "chat_id" &&
            m.receiveId === "oc_demo_chat",
        ),
      ).toBe(true);
      const boardRepliesAfter = mock.repliedMessages.filter(
        (m) =>
          m.cardId &&
          JSON.stringify(mock.createdCards.get(m.cardId)).includes("Project Dashboard · demo-app"),
      ).length;
      expect(boardRepliesAfter).toBe(boardRepliesBefore);

      // Still ZERO workflow states created for greetings, config, or dashboard!
      expect(store.listWorkflowSlugs("demo-app")).toEqual([]);

      // 6. Lazy workflow startup requires a semantic `<workflow-slug>` and supports optional `--base <ref>`:
      //    `specovo-bot start` without slug fails;
      //    `specovo-bot start add-calculator --base dev` succeeds on a non-default branch `dev` and records `codeBaseRef`/`codeTargetBranch`;
      //    a second `specovo-bot start second-workflow` in the SAME thread fails closed without creating a duplicate workflow/worktree;
      //    and `specovo-bot status --workflow add-calculator` returns enriched workflow details!
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["-C", repoDir, "branch", "dev"]);
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "specovo-bot start" }),
            fauxToolCall("bash", { command: "specovo-bot start add-calculator --base dev" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "specovo-bot start second-workflow" }),
            fauxToolCall("bash", { command: "specovo-bot status --workflow add-calculator" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("好的，已开启工作流 `add-calculator`，请问需要支持哪些运算符？"),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: "evt_grp_start_change",
        sender: { sender_type: "user", sender_id: { open_id: "ou_member_1" } },
        message: {
          message_id: "om_grp_start_change",
          chat_id: "oc_demo_chat",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 帮我基于 dev 分支新增一个计算器模块" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_specovo" }, name: "SpecOvO" }],
        },
      });
      expect(store.listWorkflowSlugs("demo-app")).toEqual(["add-calculator"]);
      const startedWorkflow = store.readWorkflowState("demo-app", "add-calculator");
      expect(startedWorkflow.slug).toBe("add-calculator");
      expect(startedWorkflow.codeBaseRef).toBe("dev");
      expect(startedWorkflow.codeTargetBranch).toBe("dev");
      expect("specWorktreePath" in startedWorkflow).toBe(false);
      expect("codeWorktreePath" in startedWorkflow).toBe(false);
      const expectedWorktree = store.paths.worktreeDir("demo-app", "add-calculator");
      expect(fs.existsSync(expectedWorktree)).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("sends per-user Ephemeral Project Config Cards on pinned Board [ Config ] (disabled read-only for Members, editable for Maintainers, replacing prior open ephemeral card, and deleting on [ Close ])", async () => {
    const { store } = makeSeededStore("main-chat-config-close");
    const mock = createPanelMockClient();

    const configPanel = new ConfigPanelController({
      store,
      getClient: () => mock.client,
    });

    const openConfigCalls: Array<{
      projectId: string;
      chatId?: string;
      operatorId?: string;
      replyToMessageId?: string;
    }> = [];

    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      onOpenProjectConfig: async (projectId, chatId, operatorId, replyToMessageId) => {
        openConfigCalls.push({ projectId, chatId, operatorId, replyToMessageId });
        const proj = store.getProject(projectId);
        if (operatorId && chatId && proj && chatId !== proj.chatId) {
          await configPanel.sendProjectConfigCardDm(projectId, operatorId);
          return;
        }
        await configPanel.sendProjectConfigCardToGroup(projectId, replyToMessageId, operatorId);
      },
    });

    const pinned = await dashboard.ensureProjectDashboard("demo-app");
    const repliesBefore = mock.repliedMessages.length;
    const sentBefore = mock.sentMessages.length;

    // 1. Ordinary Member (`ou_member_1`) clicks `[ Config ]` on pinned Dashboard Card:
    //    ZERO `im.message.create` or `im.message.reply` group messages! Sends private ephemeral card with
    //    `Read-only` pill, `disabled: true` on every select_static & input, and NO Save / Reset buttons.
    const memberOpenRes = await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: pinned.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(memberOpenRes.toast).toEqual({
      type: "info",
      content: "Sent Project Config Card to bottom of chat (only visible to you).",
    });
    expect(openConfigCalls).toEqual([
      {
        projectId: "demo-app",
        chatId: "oc_demo_chat",
        operatorId: "ou_member_1",
        replyToMessageId: undefined,
      },
    ]);
    expect(mock.repliedMessages.length).toBe(repliesBefore);
    expect(mock.sentMessages.length).toBe(sentBefore);
    expect(mock.ephemeralMessages).toHaveLength(1);
    const memberEphem = mock.ephemeralMessages[0]!;
    expect(memberEphem.chatId).toBe("oc_demo_chat");
    expect(memberEphem.openId).toBe("ou_member_1");
    expect(findElementById(memberEphem.card.body.elements, "cfg_title")).toMatchObject({
      tag: "markdown",
      content: expect.stringContaining("<text_tag color='neutral'>Read-only</text_tag>"),
    });
    expect(findElementById(memberEphem.card.body.elements, "cfg_form")).toBeUndefined();
    expect(findElementById(memberEphem.card.body.elements, "btn_cfg_save")).toBeUndefined();
    expect(findElementById(memberEphem.card.body.elements, "btn_cfg_rst")).toBeUndefined();
    expect(findElementById(memberEphem.card.body.elements, "btn_cfg_cls")).toBeDefined();
    for (const id of ["o_mdl", "o_thk", "s_mdl", "s_thk", "c_hrn", "c_thk", "c_perm", "r_hrn", "r_thk", "r_perm"]) {
      expect(findElementById(memberEphem.card.body.elements, id)).toMatchObject({ disabled: true });
    }
    for (const id of ["c_mdl", "r_mdl"]) {
      expect(findElementById(memberEphem.card.body.elements, id)).toMatchObject({ disabled: true });
    }

    // Member toggling `+ Advanced` stays `Read-only` with `disabled: true` on advanced inputs too!
    const memberAdvBtn = findElementById(memberEphem.card.body.elements, "btn_cfg_adv");
    const memberAdvVal =
      memberAdvBtn?.tag === "button" && memberAdvBtn.behaviors?.[0]?.type === "callback"
        ? memberAdvBtn.behaviors[0].value
        : {};
    const memberToggledAdv = await configPanel.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_message_id: memberEphem.messageId },
      action: { value: memberAdvVal },
    });
    const memberAdvCard = memberToggledAdv.card!.data;
    expect(findElementById(memberAdvCard.body.elements, "btn_cfg_save")).toBeUndefined();
    for (const id of ["o_adv", "s_adv", "c_args", "r_args", "w_idle", "d_idle"]) {
      expect(findElementById(memberAdvCard.body.elements, id)).toMatchObject({ disabled: true });
    }

    // Clicking `[ Config ]` a second time as `ou_member_1` best-effort deletes their prior ephemeral card first!
    await dashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: pinned.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(mock.deletedEphemeralIds).toEqual([memberEphem.messageId]);
    expect(mock.ephemeralMessages).toHaveLength(2);
    const memberSecondEphem = mock.ephemeralMessages[1]!;

    // 2. Maintainer (`ou_maint_a`) clicks `[ Config ]`: receives editable Ephemeral Card with `form`, `Save`, `Reset`, `Close`!
    await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: pinned.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(mock.ephemeralMessages).toHaveLength(3);
    const maintEphem = mock.ephemeralMessages[2]!;
    expect(maintEphem.openId).toBe("ou_maint_a");
    expect(findElementById(maintEphem.card.body.elements, "cfg_form")).toBeDefined();
    expect(findElementById(maintEphem.card.body.elements, "btn_cfg_save")).toBeDefined();
    expect(findElementById(maintEphem.card.body.elements, "btn_cfg_rst")).toBeDefined();

    // Toggling `+ Advanced` and clicking `Save` as `ou_maint_a` preserves `[ Close ]` and `ephemeral: true`!
    const advBtn = findElementById(maintEphem.card.body.elements, "btn_cfg_adv");
    const advCallbackVal =
      advBtn?.tag === "button" && advBtn.behaviors?.[0]?.type === "callback"
        ? advBtn.behaviors[0].value
        : {};
    expect(advCallbackVal).toMatchObject({
      dismissible: true,
      ephemeral: true,
      openedByOpenId: "ou_maint_a",
    });

    const toggledAdv = await configPanel.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_message_id: maintEphem.messageId },
      action: { value: advCallbackVal },
    });
    const advCard = toggledAdv.card!.data;
    expect(findElementById(advCard.body.elements, "btn_cfg_cls")).toBeDefined();
    expect(findElementById(advCard.body.elements, "w_idle")).toBeDefined();

    const saveBtn = findElementById(advCard.body.elements, "btn_cfg_save");
    const saveCallbackVal =
      saveBtn?.tag === "button" && saveBtn.behaviors?.[0]?.type === "callback"
        ? saveBtn.behaviors[0].value
        : {};
    const savedRes = await configPanel.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_message_id: maintEphem.messageId },
      action: {
        value: saveCallbackVal,
        form_value: {
          ...extractRenderedFormDefaults(advCard),
          c_hrn: "codex",
          c_mdl: "gpt-5-codex",
        },
      },
    });
    expect(savedRes.toast?.type).toBe("success");
    const savedCard = savedRes.card!.data;
    const closeAfterSaveBtn = findElementById(savedCard.body.elements, "btn_cfg_cls");
    const closeAfterSaveVal =
      closeAfterSaveBtn?.tag === "button" &&
      closeAfterSaveBtn.behaviors?.[0]?.type === "callback"
        ? closeAfterSaveBtn.behaviors[0].value
        : {};
    expect(closeAfterSaveVal).toMatchObject({
      action: CONFIG_CARD_ACTIONS.CLOSE,
      dismissible: true,
      ephemeral: true,
      openedByOpenId: "ou_maint_a",
    });

    // 3. Unrelated member (`ou_member_2`) is blocked from closing `ou_member_1`'s ephemeral Config Card
    const memberCloseBtn = findElementById(memberSecondEphem.card.body.elements, "btn_cfg_cls");
    const memberCloseVal =
      memberCloseBtn?.tag === "button" && memberCloseBtn.behaviors?.[0]?.type === "callback"
        ? memberCloseBtn.behaviors[0].value
        : {};
    const unauthorizedClose = await configPanel.handleCardAction({
      operator: { open_id: "ou_member_2" },
      context: { open_message_id: memberSecondEphem.messageId },
      action: { value: memberCloseVal },
    });
    expect(unauthorizedClose.toast?.type).toBe("error");
    expect(mock.deletedEphemeralIds).toEqual([memberEphem.messageId]);

    // 4. Opener (`ou_member_1`) closes their ephemeral Config Card -> ACKs callback FIRST, then asynchronously deletes via `POST /open-apis/ephemeral/v1/delete`
    const openerClose = await configPanel.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_message_id: memberSecondEphem.messageId },
      action: { value: memberCloseVal },
    });
    expect(openerClose.toast).toEqual({
      type: "info",
      content: "Closed Project Config Card.",
    });
    // Synchronous callback ACK MUST return BEFORE `ephemeral/v1/delete` fires so Feishu never errors on a pre-deleted message!
    expect(mock.deletedEphemeralIds).toEqual([memberEphem.messageId]);
    await configPanel.flushPendingCloseDeletes();
    expect(mock.deletedEphemeralIds).toEqual([memberEphem.messageId, memberSecondEphem.messageId]);
    expect(mock.deletedMessageIds).toEqual([]);

    // 5. Non-ephemeral card close fallback (`client.request(DELETE /open-apis/im/v1/messages/...)`) also deletes post-ACK cleanly
    const requestFallbackDeleted: string[] = [];
    const fallbackClient = {
      request: async (req: { method: string; url: string }) => {
        if (req.method === "DELETE") {
          requestFallbackDeleted.push(req.url);
        }
        return { code: 0, data: {} };
      },
      im: { message: {} },
    } as unknown as FeishuSdkClient;
    const fallbackController = new ConfigPanelController({
      store,
      getClient: () => fallbackClient,
      closeDeleteDelayMs: 5,
    });
    const maintClose = await fallbackController.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_message_id: "om_temp_cfg_2" },
      action: {
        value: {
          scope: "project",
          projectId: "demo-app",
          action: CONFIG_CARD_ACTIONS.CLOSE,
          dismissible: true,
        },
      },
    });
    expect(maintClose.toast).toEqual({
      type: "info",
      content: "Closed Project Config Card.",
    });
    expect(requestFallbackDeleted).toEqual([]);
    await fallbackController.flushPendingCloseDeletes();
    expect(requestFallbackDeleted).toEqual(["/open-apis/im/v1/messages/om_temp_cfg_2"]);
  });

  it("enforces strictly 1 canonical pinned Project Board per project and self-heals when the pinned card is deleted", async () => {
    const { store } = makeSeededStore("single-canonical-board");
    const mock = createPanelMockClient();

    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
    });

    // 1. First `ensureProjectDashboard` creates & pins 1 board directly in `project.chatId`
    const first = await dashboard.ensureProjectDashboard("demo-app");
    expect(first.cardId).toBe("card_1");
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.repliedMessages).toHaveLength(0);
    expect(mock.pinnedMessageIds).toEqual([first.messageId]);

    // 2. Repeated `ensureProjectDashboard` and `sendDashboardCardToGroup` (even with a sub-thread reply anchor)
    //    update the SAME pinned board in-place — zero extra messages and zero thread duplicates!
    const second = await dashboard.ensureProjectDashboard("demo-app");
    expect(second.cardId).toBe(first.cardId);
    expect(second.messageId).toBe(first.messageId);
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.repliedMessages).toHaveLength(0);
    expect(mock.updatedCards.get(first.cardId)?.length).toBe(1);

    const viaGroupSend = await dashboard.sendDashboardCardToGroup("demo-app", "om_some_thread");
    expect(viaGroupSend.cardId).toBe(first.cardId);
    expect(viaGroupSend.messageId).toBe(first.messageId);
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.repliedMessages).toHaveLength(0);
    expect(mock.updatedCards.get(first.cardId)?.length).toBe(2);

    // 3. Transient sequence collision (`code: 300301`) bumps sequence once and recovers in-place WITHOUT duplicating!
    const currentLastSeq = mock.lastSequenceByCard.get(first.cardId) ?? 2;
    mock.lastSequenceByCard.set(first.cardId, currentLastSeq + 500);
    await dashboard.refreshProjectDashboard("demo-app");
    expect(mock.sentMessages).toHaveLength(1);
    expect(store.readProjectConfig("demo-app").dashboardCardId).toBe(first.cardId);
    expect(mock.updatedCards.get(first.cardId)?.length).toBe(3);

    // 4. Simulate the pinned board being deleted in Feishu (`cardkit.v1.card.update` returns `code: 300309`) ->
    //    `refreshProjectDashboard` automatically self-heals: creates & sends fresh board to `project.chatId`,
    //    pins it, and persists the new `dashboardCardId` + `dashboardMessageId` into `project.jsonc`!
    mock.deletedCardIds.add(first.cardId);
    await dashboard.refreshProjectDashboard("demo-app");
    const healedAfterRefresh = store.readProjectConfig("demo-app");
    expect(healedAfterRefresh.dashboardCardId).toBe("card_2");
    expect(healedAfterRefresh.dashboardMessageId).not.toBe(first.messageId);
    expect(mock.sentMessages).toHaveLength(2);
    expect(mock.sentMessages.at(-1)?.receiveIdType).toBe("chat_id");
    expect(mock.sentMessages.at(-1)?.receiveId).toBe("oc_demo_chat");
    expect(mock.repliedMessages).toHaveLength(0);
    expect(mock.pinnedMessageIds).toEqual([first.messageId, healedAfterRefresh.dashboardMessageId]);

    // 5. Simulate `ensureProjectDashboard` / `sendDashboardCardToGroup` hitting a thrown "card deleted" error ->
    //    also self-heals cleanly and returns the fresh `{ cardId, messageId }`!
    const origUpdate = mock.client.cardkit.v1.card.update;
    mock.client.cardkit.v1.card.update = async (payload) => {
      if (payload?.path?.card_id === healedAfterRefresh.dashboardCardId) {
        throw new Error("Feishu API error: card has been deleted");
      }
      return origUpdate(payload);
    };
    const healedEnsure = await dashboard.sendDashboardCardToGroup("demo-app", "om_another_thread");
    mock.client.cardkit.v1.card.update = origUpdate;
    expect(healedEnsure.cardId).toBe("card_3");
    expect(healedEnsure.messageId).not.toBe(healedAfterRefresh.dashboardMessageId);
    expect(store.readProjectConfig("demo-app")).toMatchObject({
      dashboardCardId: healedEnsure.cardId,
      dashboardMessageId: healedEnsure.messageId,
    });
    expect(mock.pinnedMessageIds).toContain(healedEnsure.messageId);
    expect(mock.repliedMessages).toHaveLength(0);
  });

  it("persists dashboardTopNoticeMessageId to prevent repeated put_top_notice spam across refreshes, [ Refresh ], restarts, pre-upgrade configs, and 99991672 pending retries", async () => {
    const { store } = makeSeededStore("dashboard-top-notice");
    const mock = createPanelMockClient();

    // (a) Initial ensureProjectDashboard calls im/v1/pins and put_top_notice once,
    //     and persists dashboardTopNoticeMessageId (with no dashboardTopNoticePending) to project.jsonc.
    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
    });

    const created = await dashboard.ensureProjectDashboard("demo-app");
    expect(mock.pinnedMessageIds).toEqual([created.messageId]);
    expect(mock.topNoticeCalls).toEqual([
      {
        chatId: "oc_demo_chat",
        chatTopNotice: [{ action_type: "1", message_id: created.messageId }],
      },
    ]);
    const persistedAfterCreate = store.readProjectConfig("demo-app");
    expect(persistedAfterCreate.dashboardTopNoticeMessageId).toBe(created.messageId);
    expect(persistedAfterCreate.dashboardTopNoticePending).toBeUndefined();

    // (b) Subsequent refreshProjectDashboard, [ Refresh ] button clicks, AND a restarted
    //     ProjectDashboardController instance make ZERO additional put_top_notice calls!
    await dashboard.refreshProjectDashboard("demo-app");
    expect(mock.topNoticeCalls).toHaveLength(1);

    const refreshActionRes = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: created.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.REFRESH,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(refreshActionRes.toast?.type).toBe("info");
    expect(mock.topNoticeCalls).toHaveLength(1);

    const restartedDashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      now: () => Date.now() + 5_000,
    });
    await restartedDashboard.ensureProjectDashboard("demo-app");
    await restartedDashboard.refreshProjectDashboard("demo-app");
    const restartedRefreshClick = await restartedDashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: created.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.REFRESH,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(restartedRefreshClick.toast?.type).toBe("info");
    expect(mock.topNoticeCalls).toHaveLength(1);

    // (c) Pre-upgrade project.jsonc that already has dashboardCardId + dashboardMessageId
    //     (without dashboardTopNoticeMessageId or dashboardTopNoticePending) backfills
    //     dashboardTopNoticeMessageId on ensureProjectDashboard / refreshProjectDashboard
    //     with ZERO put_top_notice calls!
    const { store: legacyStore } = makeSeededStore("dashboard-top-notice-legacy");
    const legacyMock = createPanelMockClient();
    const seededCard = await legacyMock.client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(
          buildProjectDashboardCard({
            project: legacyStore.readProjectConfig("demo-app"),
            tasks: [],
            tab: "active",
            page: 1,
            webOrigin: "https://feishu.cn",
            botName: "SpecOvO",
          }),
        ),
      },
    });
    legacyStore.updateProjectConfig("demo-app", (current) => ({
      ...current,
      dashboardCardId: seededCard.data!.card_id!,
      dashboardMessageId: "om_legacy_board_1",
    }));

    const legacyDashboard = new ProjectDashboardController({
      store: legacyStore,
      getClient: () => legacyMock.client,
      getBotName: () => "SpecOvO",
    });
    await legacyDashboard.ensureProjectDashboard("demo-app");
    await legacyDashboard.refreshProjectDashboard("demo-app");
    expect(legacyMock.topNoticeCalls).toHaveLength(0);
    const migratedProject = legacyStore.readProjectConfig("demo-app");
    expect(migratedProject.dashboardTopNoticeMessageId).toBe("om_legacy_board_1");
    expect(migratedProject.dashboardTopNoticePending).toBeUndefined();

    // (d) Missing-scope graceful degradation (99991672): persists dashboardTopNoticePending: true,
    //     retries put_top_notice ONCE once scope is granted, persists dashboardTopNoticeMessageId,
    //     clears dashboardTopNoticePending, and subsequent [ Refresh ] / restarts make ZERO extra calls.
    const { store: retryStore } = makeSeededStore("dashboard-top-notice-retry");
    const retryMock = createPanelMockClient();
    const origRequest = retryMock.client.request;
    let topNoticeScopeGranted = false;
    let topNoticeAttempts = 0;
    retryMock.client.request = (async (req: {
      method?: string;
      url?: string;
      data?: Record<string, unknown>;
    }) => {
      if (
        req.method === "POST" &&
        req.url === "/open-apis/im/v1/chats/oc_demo_chat/top_notice/put_top_notice"
      ) {
        topNoticeAttempts += 1;
        if (!topNoticeScopeGranted) {
          return {
            code: 99991672,
            msg: "Access denied. One of the following scopes is required: [im:chat.top_notice:write_only].",
          };
        }
      }
      return origRequest(req as never);
    }) as FeishuSdkClient["request"];

    const retryDashboard = new ProjectDashboardController({
      store: retryStore,
      getClient: () => retryMock.client,
      getBotName: () => "SpecOvO",
    });

    // Initial ensureProjectDashboard succeeds without throwing even though put_top_notice returned 99991672
    const initial = await retryDashboard.ensureProjectDashboard("demo-app");
    expect(initial.cardId).toBe("card_1");
    expect(initial.messageId).toBeTruthy();
    expect(retryMock.pinnedMessageIds).toEqual([initial.messageId]);
    expect(topNoticeAttempts).toBe(1);
    expect(retryMock.topNoticeCalls).toEqual([]);
    expect(retryStore.readProjectConfig("demo-app").dashboardTopNoticePending).toBe(true);
    expect(retryStore.readProjectConfig("demo-app").dashboardTopNoticeMessageId).toBeUndefined();

    // Admin enables `im:chat.top_notice:write_only`; a restarted controller retries put_top_notice
    // ONCE on refreshProjectDashboard without recreating the message, persists dashboardTopNoticeMessageId,
    // and clears dashboardTopNoticePending.
    topNoticeScopeGranted = true;
    const restartedRetryDashboard = new ProjectDashboardController({
      store: retryStore,
      getClient: () => retryMock.client,
      getBotName: () => "SpecOvO",
      now: () => Date.now() + 5_000,
    });
    await restartedRetryDashboard.refreshProjectDashboard("demo-app");
    expect(retryMock.sentMessages).toHaveLength(1);
    const syncedAfterRetry = retryStore.readProjectConfig("demo-app");
    expect(syncedAfterRetry.dashboardMessageId).toBe(initial.messageId);
    expect(syncedAfterRetry.dashboardTopNoticeMessageId).toBe(initial.messageId);
    expect(syncedAfterRetry.dashboardTopNoticePending).toBeUndefined();
    expect(topNoticeAttempts).toBe(2);
    expect(retryMock.topNoticeCalls).toEqual([
      {
        chatId: "oc_demo_chat",
        chatTopNotice: [{ action_type: "1", message_id: initial.messageId }],
      },
    ]);

    // Once synced, subsequent refreshProjectDashboard, [ Refresh ], and restarts make ZERO additional calls
    await restartedRetryDashboard.refreshProjectDashboard("demo-app");
    const manualRefresh = await restartedRetryDashboard.handleCardAction({
      operator: { open_id: "ou_member_1" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: initial.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.REFRESH,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(manualRefresh.toast?.type).toBe("info");
    const thirdController = new ProjectDashboardController({
      store: retryStore,
      getClient: () => retryMock.client,
      getBotName: () => "SpecOvO",
      now: () => Date.now() + 10_000,
    });
    await thirdController.ensureProjectDashboard("demo-app");
    expect(topNoticeAttempts).toBe(2);
    expect(retryMock.topNoticeCalls).toHaveLength(1);

    // (e) [ Refresh ] also retries put_top_notice once when dashboardTopNoticePending is true
    const { store: clickRetryStore } = makeSeededStore("dashboard-top-notice-click-retry");
    const clickRetryMock = createPanelMockClient();
    const clickOrigRequest = clickRetryMock.client.request;
    let clickScopeGranted = false;
    let clickAttempts = 0;
    clickRetryMock.client.request = (async (req: {
      method?: string;
      url?: string;
      data?: Record<string, unknown>;
    }) => {
      if (
        req.method === "POST" &&
        req.url === "/open-apis/im/v1/chats/oc_demo_chat/top_notice/put_top_notice"
      ) {
        clickAttempts += 1;
        if (!clickScopeGranted) {
          return { code: 99991672, msg: "missing scope" };
        }
      }
      return clickOrigRequest(req as never);
    }) as FeishuSdkClient["request"];

    const clickDashboard = new ProjectDashboardController({
      store: clickRetryStore,
      getClient: () => clickRetryMock.client,
      getBotName: () => "SpecOvO",
    });
    const clickInitial = await clickDashboard.ensureProjectDashboard("demo-app");
    expect(clickAttempts).toBe(1);
    expect(clickRetryStore.readProjectConfig("demo-app").dashboardTopNoticePending).toBe(true);

    clickScopeGranted = true;
    const clickRefreshRes = await clickDashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: clickInitial.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.REFRESH,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(clickRefreshRes.toast?.type).toBe("info");
    expect(clickAttempts).toBe(2);
    expect(clickRetryStore.readProjectConfig("demo-app").dashboardTopNoticeMessageId).toBe(
      clickInitial.messageId,
    );
    expect(clickRetryStore.readProjectConfig("demo-app").dashboardTopNoticePending).toBeUndefined();

    // A second [ Refresh ] click makes ZERO additional put_top_notice calls
    await clickDashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: clickInitial.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.REFRESH,
          tab: "active",
          page: 1,
        },
      },
    });
    expect(clickAttempts).toBe(2);

    // (f) GET /open-apis/im/v1/pins pre-check skips POST /open-apis/im/v1/pins when already pinned
    const { store: pinCheckStore } = makeSeededStore("dashboard-pin-precheck");
    const pinCheckMock = createPanelMockClient();
    const pinOrigRequest = pinCheckMock.client.request;
    let getPinsCalls = 0;
    pinCheckMock.client.request = (async (req: {
      method?: string;
      url?: string;
      params?: Record<string, unknown>;
      data?: Record<string, unknown>;
    }) => {
      if (req.method === "GET" && req.url === "/open-apis/im/v1/pins") {
        getPinsCalls += 1;
        expect(req.params).toEqual({ chat_id: "oc_demo_chat" });
        return {
          code: 0,
          data: { items: [{ message_id: "om_1" }] },
        };
      }
      return pinOrigRequest(req as never);
    }) as FeishuSdkClient["request"];

    const pinCheckDashboard = new ProjectDashboardController({
      store: pinCheckStore,
      getClient: () => pinCheckMock.client,
      getBotName: () => "SpecOvO",
    });
    const pinChecked = await pinCheckDashboard.ensureProjectDashboard("demo-app");
    expect(pinChecked.messageId).toBe("om_1");
    expect(getPinsCalls).toBe(1);
    expect(pinCheckMock.pinnedMessageIds).toEqual([]);
  });

  it("handles strict Feishu CardKit 2.0 server sequence increments from callback raw card returns and 300309 sequence collisions on ProjectDashboardController", async () => {
    const { store } = makeSeededStore("dashboard-strict-seq");
    const mock = createPanelMockClient();
    const origUpdate = mock.client.cardkit.v1.card.update;
    mock.client.cardkit.v1.card.update = async (payload) => {
      const cardId = payload?.path.card_id ?? "";
      const prevSeq = mock.lastSequenceByCard.get(cardId) ?? 1;
      if ((payload?.data.sequence ?? 0) <= prevSeq) {
        return {
          code: 300309,
          msg: "ErrMsg: sequence number compare failed;",
        };
      }
      return origUpdate(payload);
    };

    const advanceOnCallback = (cardId: string, res: { card?: { type: string } }) => {
      if (res.card?.type === "raw") {
        mock.lastSequenceByCard.set(cardId, (mock.lastSequenceByCard.get(cardId) ?? 1) + 1);
      }
    };

    store.writeWorkflowState(makeTask({ slug: "seq-wf", stage: "intake" }));
    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
    });

    const ensured = await dashboard.ensureProjectDashboard("demo-app");

    // Simulate user clicking tabs & Refresh on the pinned card, each advancing serverSeq by +1!
    for (const tab of ["approval", "history", "active"] as const) {
      const tabRes = await dashboard.handleCardAction({
        operator: { open_id: "ou_member_1" },
        context: { open_chat_id: "oc_demo_chat", open_message_id: ensured.messageId },
        action: {
          value: {
            projectId: "demo-app",
            action: DASHBOARD_CARD_ACTIONS.SET_TAB,
            tab,
            page: 1,
          },
        },
      });
      advanceOnCallback(ensured.cardId, tabRes);
    }

    // Force an additional server-side sequence jump returning 300309 (`sequence number compare failed`)
    mock.lastSequenceByCard.set(
      ensured.cardId,
      (mock.lastSequenceByCard.get(ensured.cardId) ?? 1) + 15,
    );

    // Refresh updates in-place cleanly without recreating the pinned card!
    await dashboard.refreshProjectDashboard("demo-app");
    expect(mock.sentMessages).toHaveLength(1);
    expect(store.readProjectConfig("demo-app").dashboardCardId).toBe(ensured.cardId);
    expect(mock.updatedCards.get(ensured.cardId)?.length).toBe(1);
  });

  it("never blocks CONFIRM_ABANDON or CONFIRM_REVERT card callbacks on slow Board Cloud Doc syncs and bumps pinned sequence", async () => {
    const { store } = makeSeededStore("dashboard-nonblocking-sync");
    const mock = createPanelMockClient();

    let releaseSlowSync!: () => void;
    let slowSyncStarted = 0;
    let blockDocSync = false;

    const fakeBoardDocSync = {
      getBoardDocUrl: () => "https://feishu.cn/docx/cached_board_doc",
      syncProjectBoard: vi.fn(async () => {
        slowSyncStarted += 1;
        if (blockDocSync) {
          await new Promise<void>((resolve) => {
            releaseSlowSync = resolve;
          });
        }
        return {
          boardDocToken: "cached_board_doc",
          boardDocUrl: "https://feishu.cn/docx/cached_board_doc",
        };
      }),
    };

    store.writeWorkflowState(makeTask({ slug: "fast-abandon", stage: "intake" }));
    store.writeWorkflowState(
      makeTask({ slug: "fast-revert", stage: "merged", codeCommitSha: "abcdef123456" }),
    );

    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
      boardDocSync: fakeBoardDocSync as never,
      onAbandonTask: async (projectId, slug) => {
        store.updateWorkflowState(projectId, slug, (cur) => ({ ...cur, stage: "abandoned" }));
      },
      onPairedRevert: async ({ projectId, taskSlug }) => {
        store.updateWorkflowState(projectId, taskSlug, (cur) => ({ ...cur, stage: "reverted" }));
        return { ok: true, revertCodeCommitSha: "rev987654" };
      },
    });

    const ensured = await dashboard.ensureProjectDashboard("demo-app");
    blockDocSync = true;

    // CONFIRM_ABANDON must resolve immediately without waiting for slow Board Cloud Doc sync!
    const abandonRes = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: ensured.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_ABANDON,
          taskSlug: "fast-abandon",
          tab: "active",
          page: 1,
        },
      },
    });
    expect(abandonRes.toast?.type).toBe("success");
    expect(JSON.stringify(abandonRes.card?.data)).toContain("https://feishu.cn/docx/cached_board_doc");
    expect(slowSyncStarted).toBe(2);
    releaseSlowSync();

    // CONFIRM_REVERT must also resolve immediately without waiting for slow Board Cloud Doc sync!
    const revertRes = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat", open_message_id: ensured.messageId },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT,
          taskSlug: "fast-revert",
          tab: "history",
          page: 1,
        },
      },
    });
    expect(revertRes.toast?.type).toBe("success");
    expect(JSON.stringify(revertRes.card?.data)).toContain("https://feishu.cn/docx/cached_board_doc");
    expect(slowSyncStarted).toBe(3);
    releaseSlowSync();
  });

  it("supports `specovo-bot stage <grill|plan|apply|verify|sync> [--note]` CLI parsing, Unix socket protocol, stage verb mapping, and bound-group active-workflow authorization", async () => {
    const execFileAsync = promisify(execFile);
    const { store } = makeSeededStore("bot-stage-cli");
    const mock = createPanelMockClient();

    store.writeWorkflowState(
      makeTask({
        slug: "nested-stream",
        threadId: "omt_stage_thread",
        stage: "intake",
      }),
    );
    store.writeWorkflowState(
      makeTask({
        slug: "already-merged",
        threadId: "omt_merged_thread",
        stage: "merged",
      }),
    );

    const configPanel = new ConfigPanelController({
      store,
      getClient: () => mock.client,
    });
    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      getBotName: () => "SpecOvO",
    });

    const stageCalls: WorkflowStageRequest[] = [];
    const botControl = new BotControlServer({
      store,
      configPanel,
      dashboard,
      setWorkflowStage: async (req) => {
        stageCalls.push(req);
        store.updateWorkflowState(req.projectId, req.slug ?? "nested-stream", (cur) => ({
          ...cur,
          stage: req.workflowStage,
        }));
        return {
          ok: true,
          slug: req.slug,
          stageVerb: req.stageVerb,
          workflowStage: req.workflowStage,
          message: `Stage transitioned to ${req.stageVerb} (${req.workflowStage})${req.note ? ` — ${req.note}` : ""}`,
        };
      },
    });

    await botControl.start();
    try {
      const binPath = path.join(resolveInternalSpecovoBotBinDir(), "specovo-bot");

      // 1. `--help` outside a turn lists all 6 flat commands; inside `bound_group` hides `--project` and `init`
      const helpRes = await execFileAsync(binPath, ["--help"]);
      expect(helpRes.stdout).toContain("stage <grill|plan|apply|verify|sync> [--note \"<short-status>\"] [--workflow <slug>]");
      expect(helpRes.stdout).toContain("finish [--branch <target-branch> | --no-merge | --abandon] [--workflow <slug>] [--project <project>]");
      expect(helpRes.stdout).not.toContain("--commit");

      // 2. All 5 stage verbs map accurately over the real Unix control socket with optional `--note` & `--workflow`
      const boundEnv = {
        ...process.env,
        ...botControl.buildOrchestratorTurnEnv({
          scope: "bound_group",
          projectId: "demo-app",
          senderId: "ou_member_1",
          chatId: "oc_demo_chat",
          threadId: "omt_stage_thread",
          rootMessageId: "om_root_stage",
          messageId: "om_msg_stage",
        }),
      };

      const boundHelpRes = await execFileAsync(binPath, ["--help"], { env: boundEnv });
      expect(boundHelpRes.stdout).toContain("finish --no-merge [--workflow <slug>]");
      expect(boundHelpRes.stdout).not.toContain("--project <project>");
      expect(boundHelpRes.stdout).not.toContain("init <project>");

      const expectedPairs = [
        ["grill", "intake", "Clarifying scope"],
        ["plan", "plan_review", "Drafting delta specs"],
        ["apply", "coding", "Running Coder in Herdr"],
        ["verify", "verifying", "Running fresh Reviewer verification"],
        ["sync", "merging", "Archiving spec changes"],
      ] as const;

      for (const [verb, expectedLifecycle, note] of expectedPairs) {
        expect(WORKFLOW_STAGE_VERB_TO_LIFECYCLE[verb]).toBe(expectedLifecycle);
        const { stdout } = await execFileAsync(
          binPath,
          ["stage", verb, "--note", note],
          { env: boundEnv },
        );
        const parsed = JSON.parse(stdout) as {
          ok: boolean;
          workflow: string;
          stageVerb: string;
          workflowStage: string;
          note?: string;
          message: string;
        };
        expect(parsed).toMatchObject({
          ok: true,
          workflow: "nested-stream",
          stageVerb: verb,
          workflowStage: expectedLifecycle,
          note,
        });
        expect(parsed.message).toContain(verb);
        expect(store.readWorkflowState("demo-app", "nested-stream").stage).toBe(expectedLifecycle);
      }

      expect(stageCalls).toHaveLength(5);
      expect(stageCalls[2]).toMatchObject({
        projectId: "demo-app",
        senderId: "ou_member_1",
        threadId: "omt_stage_thread",
        rootMessageId: "om_root_stage",
        stageVerb: "apply",
        workflowStage: "coding",
        note: "Running Coder in Herdr",
      });

      const explicitWfStageRes = await execFileAsync(
        binPath,
        ["stage", "apply", "--workflow", "nested-stream", "--note", "Explicit slug"],
        { env: boundEnv },
      );
      expect(JSON.parse(explicitWfStageRes.stdout)).toMatchObject({
        ok: true,
        workflow: "nested-stream",
        stageVerb: "apply",
        workflowStage: "coding",
      });

      // 3. Invalid / missing stage verbs fail cleanly
      await expect(
        execFileAsync(binPath, ["stage", "invalid_stage"], { env: boundEnv }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Invalid stage"),
      });
      await expect(
        execFileAsync(binPath, ["stage"], { env: boundEnv }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Missing <stage>"),
      });

      // 4. Scope enforcement: DM scope and unbound_group scope are strictly rejected
      const dmEnv = {
        ...process.env,
        ...botControl.buildOrchestratorTurnEnv({
          scope: "dm",
          senderId: "ou_global_admin",
          chatId: "oc_p2p",
          threadId: "dm_1",
          rootMessageId: "om_dm_1",
          messageId: "om_dm_1",
        }),
      };
      await expect(
        execFileAsync(binPath, ["stage", "apply"], { env: dmEnv }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("bound project group workflow thread"),
      });

      const unboundEnv = {
        ...process.env,
        ...botControl.buildOrchestratorTurnEnv({
          scope: "unbound_group",
          senderId: "ou_maint_a",
          chatId: "oc_unbound",
          threadId: "omt_unbound",
          rootMessageId: "om_unbound",
          messageId: "om_unbound",
        }),
      };
      await expect(
        execFileAsync(binPath, ["stage", "apply"], { env: unboundEnv }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("bound project group workflow thread"),
      });

      // 5. Active-workflow enforcement: bound group thread with only terminal merged workflow is rejected
      const mergedThreadEnv = {
        ...process.env,
        ...botControl.buildOrchestratorTurnEnv({
          scope: "bound_group",
          projectId: "demo-app",
          senderId: "ou_member_1",
          chatId: "oc_demo_chat",
          threadId: "omt_merged_thread",
          rootMessageId: "om_root_merged",
          messageId: "om_msg_merged",
        }),
      };
      await expect(
        execFileAsync(binPath, ["stage", "apply"], { env: mergedThreadEnv }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("No active workflow"),
      });

      // 6. Optional `setWorkflowStage` handler omitted: server still compiles, validates, updates store, and confirms
      const fallbackControl = new BotControlServer({
        store,
        configPanel,
        dashboard,
      });
      const fallbackRes = await fallbackControl.executeArgs(
        {
          scope: "bound_group",
          projectId: "demo-app",
          senderId: "ou_member_1",
          chatId: "oc_demo_chat",
          threadId: "omt_stage_thread",
          rootMessageId: "om_root_stage",
          messageId: "om_msg_stage",
          exp: Date.now() + 60_000,
        },
        ["stage", "verify", "--note=Fallback check"],
      );
      expect(fallbackRes.ok).toBe(true);
      expect(JSON.parse(fallbackRes.stdout)).toMatchObject({
        ok: true,
        workflow: "nested-stream",
        stageVerb: "verify",
        workflowStage: "verifying",
        note: "Fallback check",
      });
      expect(store.readWorkflowState("demo-app", "nested-stream").stage).toBe("verifying");
    } finally {
      await botControl.close();
    }
  });

  it("omits legacy Review Doc buttons and orange borders on ProjectDashboardCard approval rows even when legacy doc tokens exist on disk", () => {
    const nowIso = "2026-12-26T00:00:00.000Z";
    const card = buildProjectDashboardCard({
      project: {
        name: "demo-app",
        repoPath: "/tmp/demo-app",
        chatId: "oc_demo",
        initialized: true,
        maintainers: ["ou_1"],
        members: [],
      },
      tab: "approval",
      page: 1,
      webOrigin: "https://feishu.cn",
      tasks: [
        {
          project: "demo-app",
          slug: "plan-canonical-doc",
          threadId: "omt_p1",
          requesterId: "ou_1",
          stage: "plan_review",
          revisionRound: 2,
          planDocToken: "doxcn_plan_r2",
          gate1DocToken: "doxcn_legacy_gate1",
          reviewDocToken: "doxcn_generic",
          flaggedDecisions: [],
          checkedDecisions: [],
          approvalState: {},
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          project: "demo-app",
          slug: "acc-canonical-doc",
          threadId: "omt_a1",
          requesterId: "ou_1",
          stage: "outcome_review",
          revisionRound: 1,
          acceptanceDocToken: "doxcn_accept_r1",
          gate2DocToken: "doxcn_legacy_gate2",
          flaggedDecisions: [],
          checkedDecisions: [],
          approvalState: {},
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });

    assertValidCardV2Schema(card);
    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain("doxcn_plan_r2");
    expect(serialized).not.toContain("doxcn_accept_r1");
    expect(serialized).not.toContain("doxcn_legacy_gate1");
    expect(serialized).not.toContain("doxcn_legacy_gate2");
    expect(serialized).not.toContain("Review Doc");
    expect(serialized).not.toContain('"border_color":"orange"');
    expect(serialized).toContain("Member · …1");
    expect(serialized).not.toContain("ou_1");
  });

  it("resolves raw ou_... requesterIds via cached im.chatMembers.get on ProjectDashboardController and formats unresolvable IDs cleanly", async () => {
    const { store } = makeSeededStore("dash-members");
    const mock = createPanelMockClient();
    const rawZaberId = "ou_fcdd1220f53b91606fc08803973d579d";
    const rawMissingId = "ou_departed000000000000000000beef";
    let chatMembersCalls = 0;

    mock.client.im.chatMembers.get = vi.fn(async () => {
      chatMembersCalls += 1;
      return {
        code: 0,
        data: {
          items: [{ member_id: rawZaberId, name: "Zaber" }],
          has_more: false,
        },
      };
    }) as unknown as typeof mock.client.im.chatMembers.get;

    store.writeWorkflowState(
      makeTask({
        slug: "zaber-feature",
        title: "Zaber Feature",
        requesterId: rawZaberId,
        requesterName: undefined,
      }),
    );
    store.writeWorkflowState(
      makeTask({
        slug: "ghost-feature",
        title: "Ghost Feature",
        requesterId: rawMissingId,
        requesterName: undefined,
      }),
    );

    const controller = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      enableBoardDocSync: false,
    });

    const ensured = await controller.ensureProjectDashboard("demo-app");
    expect(chatMembersCalls).toBe(1);
    const firstCardJson = JSON.stringify(mock.createdCards.get(ensured.cardId));
    expect(firstCardJson).toContain("Zaber");
    expect(firstCardJson).toContain("Member · …beef");
    expect(firstCardJson).not.toContain(rawZaberId);
    expect(firstCardJson).not.toContain(rawMissingId);

    // Refresh reuses cached member lookup (0 additional chatMembers.get calls)
    await controller.refreshProjectDashboard("demo-app");
    expect(chatMembersCalls).toBe(1);
    const updates = mock.updatedCards.get(ensured.cardId) ?? [];
    const refreshedCardJson = JSON.stringify(updates[updates.length - 1]?.card);
    expect(refreshedCardJson).toContain("Zaber");
    expect(refreshedCardJson).toContain("Member · …beef");
    expect(refreshedCardJson).not.toContain(rawZaberId);
    expect(refreshedCardJson).not.toContain(rawMissingId);
  });

  it("exposes Agent Activity (workflow.showActivity) on ConfigCard with Maintainer save/reset override diffing and Member disabled: true read-only rendering", async () => {
    const { store } = makeSeededStore("cfg-activity");
    const mock = createPanelMockClient();
    const controller = new ConfigPanelController({
      store,
      getClient: () => mock.client,
    });

    // Default project card shows w_act = "true" without override tag
    const initialMaintCard = controller.buildProjectConfigCard("demo-app");
    assertValidCardV2Schema(initialMaintCard);
    expect(countCardKitTagNodes(initialMaintCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const initialDefaults = extractRenderedFormDefaults(initialMaintCard);
    expect(initialDefaults.w_act).toBe("true");
    expect(JSON.stringify(findElementById(initialMaintCard.body.elements, "hdr_w_act"))).not.toContain(
      "override",
    );

    // Member read-only card renders w_act disabled: true and omits Save/Reset
    await controller.sendProjectConfigCardEphemeralToGroup("demo-app", "ou_member_1");
    const memberCard = mock.ephemeralMessages[mock.ephemeralMessages.length - 1]!.card;
    const memberActivitySelect = findElementById(
      memberCard.body.elements,
      "w_act",
    ) as CardKitV2SelectStatic;
    expect(memberActivitySelect?.disabled).toBe(true);
    expect(JSON.stringify(memberActivitySelect)).toContain("Compact live progress");
    expect(findElementById(memberCard.body.elements, "btn_cfg_save")).toBeUndefined();

    // Maintainer switches Agent Activity to "false" ("Compact live progress")
    const saveFalseResp = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        tag: "button",
        value: {
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          scope: "project",
          projectId: "demo-app",
          showAdvanced: false,
        },
        form_value: {
          w_act: "false",
        },
      },
    });
    expect(saveFalseResp.toast?.type).toBe("success");
    expect(store.readProjectOverrideConfig("demo-app")?.workflow?.showActivity).toBe(false);
    expect(store.resolveEffectiveConfig("demo-app").workflow.showActivity).toBe(false);
    const updatedCard = saveFalseResp.card?.data;
    expect(updatedCard).toBeDefined();
    expect(extractRenderedFormDefaults(updatedCard!).w_act).toBe("false");
    expect(JSON.stringify(findElementById(updatedCard!.body.elements, "hdr_w_act"))).toContain(
      "override",
    );

    // Switching back to "true" (matching global default) prunes redundant override
    const saveTrueResp = await controller.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      action: {
        tag: "button",
        value: {
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          scope: "project",
          projectId: "demo-app",
          showAdvanced: false,
        },
        form_value: {
          w_act: "true",
        },
      },
    });
    expect(saveTrueResp.toast?.type).toBe("success");
    expect(store.readProjectOverrideConfig("demo-app")?.workflow?.showActivity).toBeUndefined();
    expect(store.resolveEffectiveConfig("demo-app").workflow.showActivity).toBe(true);
  });

  it("bounds dash.open_config callback within Feishu's 3s deadline and surfaces fast failures cleanly", async () => {
    const { store } = makeSeededStore("cfg-open-budget");
    const mock = createPanelMockClient();
    const backgroundErrors: Array<{ projectId: string; message: string }> = [];

    let releaseSlowOpen: (() => void) | undefined;
    let rejectSlowOpen: ((reason: unknown) => void) | undefined;
    let mode: "slow-ok" | "slow-fail" | "fast-fail" = "slow-ok";

    const dashboard = new ProjectDashboardController({
      store,
      getClient: () => mock.client,
      enableBoardDocSync: false,
      openConfigCallbackBudgetMs: 40,
      onBackgroundError: (projectId, error) => {
        backgroundErrors.push({
          projectId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
      onOpenProjectConfig: async () => {
        if (mode === "fast-fail") {
          throw new Error("ephemeral/v1/send failed at /home/secret/path");
        }
        await new Promise<void>((resolve, reject) => {
          releaseSlowOpen = resolve;
          rejectSlowOpen = reject;
        });
      },
    });

    // 1. Slow delivery (> 40ms budget) acks promptly with bottom-of-chat toast before promise settles
    const t0 = Date.now();
    const slowResp = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
        },
      },
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(slowResp.toast?.type).toBe("info");
    expect(slowResp.toast?.content).toContain("bottom of chat (only visible to you)");
    releaseSlowOpen?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(backgroundErrors).toHaveLength(0);

    // 2. Slow background failure after budget logs via onBackgroundError without unhandled rejection
    mode = "slow-fail";
    const slowFailResp = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
        },
      },
    });
    expect(slowFailResp.toast?.type).toBe("info");
    rejectSlowOpen?.(new Error("late network timeout"));
    await new Promise((r) => setTimeout(r, 10));
    expect(backgroundErrors).toEqual([
      { projectId: "demo-app", message: "late network timeout" },
    ]);

    // 3. Fast failure (< 40ms budget) returns sanitized error toast without leaking host paths
    mode = "fast-fail";
    const fastFailResp = await dashboard.handleCardAction({
      operator: { open_id: "ou_maint_a" },
      context: { open_chat_id: "oc_demo_chat" },
      action: {
        value: {
          projectId: "demo-app",
          action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
        },
      },
    });
    expect(fastFailResp.toast?.type).toBe("error");
    expect(fastFailResp.toast?.content).toContain("Failed to open Project Config");
    expect(fastFailResp.toast?.content).not.toContain("/home/secret/path");
  });

  it("renders Finished (--no-merge, branch preserved) across ProjectDashboardCard, ThreadProgressCard, and MergedDeliveryCard without exposing [ Revert ]", () => {
    const finishedTask = makeTask({
      slug: "feat-kept-branch",
      title: "Keep Branch Feature",
      stage: "finished",
      branch: "specovo/feat-kept-branch",
      codeBaseRef: "dev",
      codeTargetBranch: "dev",
      codeCommitSha: "abc1234567890def",
    });
    const mergedTask = makeTask({
      slug: "feat-merged-branch",
      title: "Merged Feature",
      stage: "merged",
      branch: "specovo/feat-merged-branch",
      codeBaseRef: "dev",
      codeTargetBranch: "dev",
      codeCommitSha: "def9876543210abc",
    });

    const demoProject = {
      name: "demo-app",
      repoPath: "/tmp/demo-app",
      chatId: "oc_demo",
      initialized: true,
      maintainers: ["ou_maint_a"],
      members: ["ou_member_1"],
    };

    const dashFinishedOnly = buildProjectDashboardCard({
      project: demoProject,
      tasks: [finishedTask],
      tab: "history",
      page: 1,
      webOrigin: "https://feishu.cn",
    });
    const dashFinishedJson = JSON.stringify(dashFinishedOnly);
    expect(dashFinishedJson).toContain("<text_tag color='turquoise'>Finished</text_tag>");
    expect(dashFinishedJson).not.toContain(DASHBOARD_CARD_ACTIONS.BEGIN_REVERT);

    const dashWithMerged = buildProjectDashboardCard({
      project: demoProject,
      tasks: [finishedTask, mergedTask],
      tab: "history",
      page: 1,
      webOrigin: "https://feishu.cn",
    });
    expect(JSON.stringify(dashWithMerged)).toContain(DASHBOARD_CARD_ACTIONS.BEGIN_REVERT);

    const progressFinished = buildThreadProgressCard({
      projectId: "demo-app",
      taskSlug: "feat-kept-branch",
      title: "Keep Branch Feature",
      requesterId: "ou_member_1",
      requesterLabel: "Zaber",
      stage: "finished",
      branch: "specovo/feat-kept-branch",
      codeCommitSha: "abc1234567890def",
      checklist: [{ id: "1.1", label: "Implement feature", completed: true }],
    });
    const progressFinishedJson = JSON.stringify(progressFinished);
    expect(progressFinishedJson).toContain("<text_tag color='turquoise'>Finished</text_tag>");
    expect(progressFinishedJson).toContain("branch `specovo/feat-kept-branch` @ `abc1234`");
    expect(progressFinishedJson).toContain("Sync (Branch Preserved)");
    expect(progressFinishedJson).not.toContain("progress.abandon_and_close");

    const broadcastFinished = buildMergedDeliveryCard({
      slug: "feat-kept-branch",
      mode: "finished",
      title: "Keep Branch Feature",
      branch: "specovo/feat-kept-branch",
      codeCommitSha: "abc1234567890def",
      requesterLabel: "Zaber",
    });
    const broadcastFinishedJson = JSON.stringify(broadcastFinished);
    expect(broadcastFinished.config?.summary?.content).toBe("Finished: Keep Branch Feature");
    expect(broadcastFinishedJson).toContain("<text_tag color='turquoise'>Finished</text_tag>");
    expect(broadcastFinishedJson).toContain("`specovo/feat-kept-branch` · `abc1234` · Zaber");
  });
});

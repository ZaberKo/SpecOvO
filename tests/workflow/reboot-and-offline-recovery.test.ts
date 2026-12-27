import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import {
  ThreadOrchestratorManager,
  resolveThreadDurableDirectory,
  saveSubagentRegistry,
} from '../../src/agents/index.js';
import {
  SpecovoDaemon,
  type DaemonLogger,
  type SignalTarget,
} from '../../src/cli/daemon.js';
import { SingleWorktreeManager, runGit } from '../../src/execution/index.js';
import type { FeishuWsClientLike } from '../../src/feishu/gateway/index.js';
import type {
  CardKitV2Card,
  FeishuIncomingMessageEvent,
  FeishuSdkClient,
} from '../../src/feishu/types.js';
import {
  SpecovoStore,
  createDefaultGlobalConfig,
} from '../../src/storage/index.js';

interface MockListedMessage {
  readonly message_id: string;
  readonly root_id?: string;
  readonly thread_id?: string;
  readonly chat_id?: string;
  readonly msg_type: string;
  readonly create_time: string;
  readonly deleted?: boolean;
  readonly sender: {
    readonly id: string;
    readonly id_type: string;
    readonly sender_type: 'user' | 'app';
    readonly sender_name?: string;
  };
  readonly body: {
    readonly content: string;
  };
}

function extractTextFromPromptContext(ctx: {
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly content: unknown;
  }>;
}): string {
  const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) {
    return '';
  }
  if (typeof lastUser.content === 'string') {
    return lastUser.content;
  }
  if (Array.isArray(lastUser.content)) {
    return lastUser.content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
          ? part.text
          : '',
      )
      .join('\n');
  }
  return '';
}

function createRecoveryFeishuHub() {
  let cardSeq = 0;
  let msgSeq = 0;
  let currentDispatcher: Lark.EventDispatcher | undefined;

  const cards = new Map<string, CardKitV2Card>();
  const cardSettingsCalls: Array<{ cardId: string; settings: Record<string, unknown> }> = [];
  const cardElementUpdates: Array<{ cardId: string; elementId: string; element: unknown }> = [];
  const threadContainers = new Map<string, MockListedMessage[]>();
  const chatContainers = new Map<string, MockListedMessage[]>();
  const messageById = new Map<string, MockListedMessage>();
  const listCalls: Array<{ containerIdType: string; containerId: string; pageSize?: number }> = [];
  const threadReplies: Array<{
    replyToMessageId: string;
    msgType: string;
    cardId?: string;
    text?: string;
    messageId: string;
    threadId: string;
  }> = [];
  const dmsSent: Array<{
    receiveId: string;
    msgType: string;
    cardId?: string;
    text?: string;
    messageId: string;
  }> = [];

  const wsClient: FeishuWsClientLike & { started: boolean; closed: boolean } = {
    started: false,
    closed: false,
    async start(params) {
      currentDispatcher = params.eventDispatcher;
      this.started = true;
    },
    close() {
      this.closed = true;
    },
  };

  const addHistoryMessage = (
    containerType: 'thread' | 'chat',
    containerId: string,
    item: MockListedMessage,
  ): void => {
    const storeMap = containerType === 'thread' ? threadContainers : chatContainers;
    const list = storeMap.get(containerId) ?? [];
    list.push(item);
    storeMap.set(containerId, list);
    messageById.set(item.message_id, item);
  };

  const client = {
    im: {
      chat: {
        get: async () => ({
          code: 0,
          data: {
            owner_id: 'ou_maint_alpha',
            user_manager_id_list: [],
          },
        }),
      },
      chatMembers: {
        get: async () => ({
          code: 0,
          data: {
            items: [
              { member_id: 'ou_maint_alpha', name: 'Maintainer Alpha' },
              { member_id: 'ou_dev_alice', name: 'Alice' },
              { member_id: 'ou_dev_bob', name: 'Bob' },
            ],
            has_more: false,
          },
        }),
      },
      message: {
        create: async (payload: {
          params?: { receive_id_type?: string };
          data: { receive_id: string; msg_type: string; content: string };
        }) => {
          const messageId = `om_out_${++msgSeq}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          if (payload.params?.receive_id_type === 'open_id') {
            dmsSent.push({
              receiveId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
              ...(parsed.text ? { text: parsed.text } : {}),
              messageId,
            });
          }
          return { code: 0, data: { message_id: messageId } };
        },
        reply: async (payload: {
          path: { message_id: string };
          data: { msg_type: string; reply_in_thread?: boolean; content: string };
        }) => {
          const messageId = `om_rep_${++msgSeq}`;
          const targetMsg = messageById.get(payload.path.message_id);
          const threadId = targetMsg?.thread_id ?? `omt_for_${payload.path.message_id}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          threadReplies.push({
            replyToMessageId: payload.path.message_id,
            msgType: payload.data.msg_type,
            ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
            ...(parsed.text ? { text: parsed.text } : {}),
            messageId,
            threadId,
          });
          return {
            code: 0,
            data: {
              message_id: messageId,
              thread_id: threadId,
            },
          };
        },
        get: async (payload: { path: { message_id: string } }) => {
          const found = messageById.get(payload.path.message_id);
          return {
            code: 0,
            data: {
              items: found ? [found] : [],
            },
          };
        },
        list: async (payload: {
          params: {
            container_id_type: 'thread' | 'chat';
            container_id: string;
            sort_type?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc';
            page_size?: number;
            page_token?: string;
          };
        }) => {
          const { container_id_type, container_id, sort_type, page_size = 50, page_token } =
            payload.params;
          listCalls.push({
            containerIdType: container_id_type,
            containerId: container_id,
            pageSize: page_size,
          });
          const source =
            (container_id_type === 'thread'
              ? threadContainers.get(container_id)
              : chatContainers.get(container_id)) ?? [];
          const sorted = [...source].sort((a, b) => {
            const diff = Number(a.create_time) - Number(b.create_time);
            return sort_type === 'ByCreateTimeDesc' ? -diff : diff;
          });
          const startIdx = page_token ? Number(page_token) : 0;
          const slice = sorted.slice(startIdx, startIdx + page_size);
          const nextIdx = startIdx + slice.length;
          const hasMore = nextIdx < sorted.length;
          return {
            code: 0,
            data: {
              items: slice,
              has_more: hasMore,
              ...(hasMore ? { page_token: String(nextIdx) } : {}),
            },
          };
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          create: async (payload: { data: { data: string } }) => {
            const cardId = `card_${++cardSeq}`;
            cards.set(cardId, JSON.parse(payload.data.data) as CardKitV2Card);
            return { code: 0, data: { card_id: cardId } };
          },
          update: async (payload: {
            path: { card_id: string };
            data: { card: { data: string } };
          }) => {
            cards.set(payload.path.card_id, JSON.parse(payload.data.card.data) as CardKitV2Card);
            return { code: 0, data: {} };
          },
          settings: async (payload: {
            path: { card_id: string };
            data: { settings: string };
          }) => {
            cardSettingsCalls.push({
              cardId: payload.path.card_id,
              settings: JSON.parse(payload.data.settings) as Record<string, unknown>,
            });
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async () => ({ code: 0, data: {} }),
          update: async (payload: {
            path: { card_id: string; element_id: string };
            data: { element: string };
          }) => {
            cardElementUpdates.push({
              cardId: payload.path.card_id,
              elementId: payload.path.element_id,
              element: JSON.parse(payload.data.element) as unknown,
            });
            return { code: 0, data: {} };
          },
        },
      },
    },
    docx: {
      document: {
        create: async (payload: { data: { title: string } }) => ({
          code: 0,
          data: { document: { document_id: 'doc_1', title: payload.data.title } },
        }),
      },
      documentBlock: {
        get: async () => ({ code: 0, data: { block: { children: [] } } }),
        patch: async () => ({ code: 0, data: {} }),
      },
      documentBlockChildren: {
        batchDelete: async () => ({ code: 0, data: {} }),
      },
      documentBlockDescendant: {
        create: async () => ({ code: 0, data: { children: [], block_id_relations: [] } }),
      },
    },
    drive: {
      file: {
        createFolder: async () => ({ code: 0, data: { token: 'fld_1' } }),
        move: async () => ({ code: 0, data: { task_id: 'moved' } }),
      },
      fileComment: {
        patch: async () => ({ code: 0, data: {} }),
        create: async () => ({ code: 0, data: { reply_list: { replies: [] } } }),
      },
      media: {
        uploadAll: async () => ({ file_token: 'img_1' }),
      },
    },
    request: async (req: { method: string; url: string }) => {
      if (req.url === '/open-apis/bot/v3/info') {
        return { code: 0, bot: { open_id: 'ou_global_bot', app_name: 'SpecOvO' } };
      }
      return { code: 0, data: { chat_tabs: [] } };
    },
  } as unknown as FeishuSdkClient;

  const pushIncomingMessage = async (event: FeishuIncomingMessageEvent): Promise<void> => {
    if (!currentDispatcher) {
      throw new Error('WSClient EventDispatcher not initialized yet');
    }
    await currentDispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: event.event_id ?? `evt_${event.message.message_id}`,
        event_type: 'im.message.receive_v1',
      },
      event,
    });
  };

  return {
    client,
    wsClient,
    cards,
    cardSettingsCalls,
    cardElementUpdates,
    listCalls,
    threadReplies,
    dmsSent,
    addHistoryMessage,
    pushIncomingMessage,
  };
}

const silentLogger: DaemonLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function createInitializedGitRepo(repoPath: string): Promise<void> {
  await fs.mkdir(path.join(repoPath, 'spec', 'specs'), { recursive: true });
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@specovo.dev']);
  await runGit(repoPath, ['config', 'user.name', 'SpecOvO Test']);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# Alpha App\n', 'utf8');
  await fs.writeFile(path.join(repoPath, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
  await fs.writeFile(path.join(repoPath, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'chore: initial commit']);
}

describe('Host-Reboot, Zombie-Card Sealing & Session-Scoped Offline Feishu Catch-Up', () => {
  it('maintains 0600 co-located cursors, seals pre-crash zombie cards, skips deleted offline messages, coalesces unread thread & Admin DM replies, ignores main-group new threads, and keeps idle workflows silent', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-reboot-e2e-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const repoPath = path.join(tempRoot, 'repos', 'alpha');
    await createInitializedGitRepo(repoPath);

    const baseNowMs = 1_766_650_000_000;
    let clockMs = baseNowMs;

    const faux = fauxProvider({
      provider: 'faux-reboot',
      models: [{ id: 'faux-reboot-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const env = {
      PATH: process.env.PATH,
      HOME: tempRoot,
      FEISHU_APP_SECRET: 'reboot-secret',
      FAUX_API_KEY: 'reboot-key',
    };
    const store = new SpecovoStore({ homeDir: specovoHome, env });
    const baseCfg = createDefaultGlobalConfig();
    await store.initialize({
      initialConfig: {
        ...baseCfg,
        workflow: {
          ...baseCfg.workflow,
          orchestrator: {
            provider: 'faux-reboot',
            model: 'faux-reboot-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
          subagent: {
            provider: 'faux-reboot',
            model: 'faux-reboot-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
        },
      },
      initialFeishuConfig: {
        appId: 'cli_reboot_app',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        botOpenId: 'ou_global_bot',
        domain: 'feishu',
        reposDir: path.join(tempRoot, 'repos'),
        globalAdmins: ['ou_admin_1'],
      },
    });
    const project = store.writeProjectConfig({
      name: 'alpha',
      repoPath,
      chatId: 'oc_group_alpha',
      maintainers: ['ou_maint_alpha'],
      members: ['ou_dev_alice', 'ou_dev_bob'],
      initialized: true,
    });

    const hub = createRecoveryFeishuHub();
    const observedUserPrompts: string[] = [];

    // Seed initial live turn responses (1 for active thread `omt_feat_1`, 1 for idle thread `omt_idle_1`, 1 for Admin DM).
    faux.setResponses([
      (ctx) => {
        observedUserPrompts.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Started active thread intake.');
      },
      (ctx) => {
        observedUserPrompts.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Idle workflow waiting for plan approval.');
      },
      (ctx) => {
        observedUserPrompts.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Admin DM acknowledged.');
      },
    ]);

    const signals1 = new EventEmitter() as EventEmitter & SignalTarget;
    const daemon1 = new SpecovoDaemon({
      homeDir: specovoHome,
      env,
      logger: silentLogger,
      signals: signals1,
      allowNode24: true,
      now: () => new Date(clockMs),
      workflow: {
        models,
        useHerdrSupervisor: false,
        now: () => new Date(clockMs),
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon1.start();

    // 1. Live turn in thread `omt_feat_1` (`om_10`) -> writes `0600` cursor.json with zero message body, and cleans active-streams.json on completion.
    hub.addHistoryMessage('thread', 'omt_feat_1', {
      message_id: 'om_10',
      root_id: 'om_10',
      thread_id: 'omt_feat_1',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs),
      sender: {
        id: 'ou_dev_alice',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Alice',
      },
      body: { content: JSON.stringify({ text: '@SpecOvO build theme switcher' }) },
    });
    await hub.pushIncomingMessage({
      event_id: 'evt_om_10',
      sender: {
        sender_id: { open_id: 'ou_dev_alice' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_10',
        root_id: 'om_10',
        thread_id: 'omt_feat_1',
        create_time: String(baseNowMs),
        chat_id: 'oc_group_alpha',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 build theme switcher' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' }, name: 'SpecOvO' }],
      },
    });

    const activeCursorPath = store.paths.threadCursorPath('alpha', 'omt_feat_1');
    const activeCursorRaw = await fs.readFile(activeCursorPath, 'utf8');
    expect(activeCursorRaw).not.toContain('build theme switcher');
    const cursorStat = await fs.stat(activeCursorPath);
    expect(cursorStat.mode & 0o777).toBe(0o600);
    expect(store.readThreadCursor('alpha', 'omt_feat_1')).toMatchObject({
      lastMessageId: 'om_10',
      lastCreateTimeMs: baseNowMs,
      chatId: 'oc_group_alpha',
      feishuThreadId: 'omt_feat_1',
    });
    expect(store.readActiveStreams()).toEqual([]);

    // 2. Live turn in second thread `omt_idle_1` (`om_20`) which will remain idle across reboot.
    hub.addHistoryMessage('thread', 'omt_idle_1', {
      message_id: 'om_20',
      root_id: 'om_20',
      thread_id: 'omt_idle_1',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs + 1_000),
      sender: {
        id: 'ou_maint_alpha',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Maintainer Alpha',
      },
      body: { content: JSON.stringify({ text: '@SpecOvO draft export plan' }) },
    });
    await hub.pushIncomingMessage({
      event_id: 'evt_om_20',
      sender: {
        sender_id: { open_id: 'ou_maint_alpha' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_20',
        root_id: 'om_20',
        thread_id: 'omt_idle_1',
        create_time: String(baseNowMs + 1_000),
        chat_id: 'oc_group_alpha',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 draft export plan' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' }, name: 'SpecOvO' }],
      },
    });

    // 3. Live turn in Global Admin DM (`om_dm_1` in `oc_dm_admin`) -> writes `0600` DM cursor.json.
    hub.addHistoryMessage('chat', 'oc_dm_admin', {
      message_id: 'om_dm_1',
      chat_id: 'oc_dm_admin',
      msg_type: 'text',
      create_time: String(baseNowMs + 2_000),
      sender: {
        id: 'ou_admin_1',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Admin One',
      },
      body: { content: JSON.stringify({ text: 'status check' }) },
    });
    await hub.pushIncomingMessage({
      event_id: 'evt_dm_1',
      sender: {
        sender_id: { open_id: 'ou_admin_1' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_dm_1',
        create_time: String(baseNowMs + 2_000),
        chat_id: 'oc_dm_admin',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'status check' }),
      },
    });
    expect(store.readDmCursor('ou_admin_1')).toMatchObject({
      lastMessageId: 'om_dm_1',
      lastCreateTimeMs: baseNowMs + 2_000,
      chatId: 'oc_dm_admin',
    });

    await daemon1.stop('prepare reboot simulation');

    // 4. Provision active workflows for `omt_feat_1` (mid-`coding` with worktree + tasks.md 1/3)
    //    and `omt_idle_1` (waiting in `plan_review` with zero in-flight markers).
    const wtMgr = new SingleWorktreeManager({ store });
    const wfActiveWt = await wtMgr.provisionWorktree({ project, slug: 'add-theme' });
    const changeDir = path.join(wfActiveWt.worktreePath, 'spec', 'changes', 'add-theme');
    await fs.mkdir(changeDir, { recursive: true });
    await fs.writeFile(
      path.join(changeDir, 'tasks.md'),
      '# Tasks\n- [x] 1.1 Add theme context\n- [ ] 1.2 Add indigo palette\n- [ ] 1.3 Add unit tests\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(wfActiveWt.worktreePath, 'src-dirty.ts'),
      'export const theme = "draft";\n',
      'utf8',
    );
    const nowIso = new Date(baseNowMs + 5_000).toISOString();
    store.writeWorkflowState('alpha', 'add-theme', {
      slug: 'add-theme',
      project: 'alpha',
      title: 'Add theme switcher',
      threadId: 'omt_feat_1',
      requesterId: 'ou_dev_alice',
      requesterName: 'Alice',
      stage: 'coding',
      branch: wfActiveWt.branch,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: { gate1: { status: 'approved', approved: true } },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const wfIdleWt = await wtMgr.provisionWorktree({ project, slug: 'wf-idle' });
    store.writeWorkflowState('alpha', 'wf-idle', {
      slug: 'wf-idle',
      project: 'alpha',
      title: 'Idle workflow',
      threadId: 'omt_idle_1',
      requesterId: 'ou_maint_alpha',
      stage: 'plan_review',
      branch: wfIdleWt.branch,
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: { gate1: { status: 'pending' } },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Simulate pre-reboot crash state on `omt_feat_1`:
    // (a) unsealed zombie streaming card `card_zombie_old` in `run/active-streams.json`,
    // (b) running Subagent `sub123` persisted in `subagents/registry.json` before power loss.
    store.upsertActiveStream({
      key: 'bound_group:alpha:omt_feat_1',
      scope: 'bound_group',
      projectId: 'alpha',
      threadId: 'omt_feat_1',
      chatId: 'oc_group_alpha',
      cardId: 'card_zombie_old',
      messageId: 'om_rep_zombie',
      lastSequence: 12,
      startedAt: nowIso,
      updatedAt: nowIso,
    });
    const activeThreadDurableDir = resolveThreadDurableDirectory(
      specovoHome,
      'alpha',
      'omt_feat_1',
    );
    saveSubagentRegistry(activeThreadDurableDir, {
      version: 1,
      rootId: 'root11',
      lastCreated: 1,
      agents: [
        {
          id: 'sub123',
          parentId: 'root11',
          description: 'Supervise Coder for add-theme',
          status: 'running',
          cwd: wfActiveWt.worktreePath,
          changeSlug: 'add-theme',
          startedAt: baseNowMs + 4_000,
          creationOrder: 1,
        },
      ],
      pending: [],
    });

    // 5. While offline during host reboot:
    // - In `omt_feat_1`: Alice sends `om_11`, recalls `om_12` (`deleted: true`), Bob sends `om_13`.
    hub.addHistoryMessage('thread', 'omt_feat_1', {
      message_id: 'om_11',
      root_id: 'om_10',
      thread_id: 'omt_feat_1',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs + 10_000),
      sender: {
        id: 'ou_dev_alice',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Alice',
      },
      body: { content: JSON.stringify({ text: 'use indigo' }) },
    });
    hub.addHistoryMessage('thread', 'omt_feat_1', {
      message_id: 'om_12',
      root_id: 'om_10',
      thread_id: 'omt_feat_1',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs + 12_000),
      deleted: true,
      sender: {
        id: 'ou_dev_alice',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Alice',
      },
      body: { content: JSON.stringify({ text: 'recalled mistake do not execute' }) },
    });
    hub.addHistoryMessage('thread', 'omt_feat_1', {
      message_id: 'om_13',
      root_id: 'om_10',
      thread_id: 'omt_feat_1',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs + 15_000),
      sender: {
        id: 'ou_dev_bob',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Bob',
      },
      body: { content: JSON.stringify({ text: 'and add a unit test' }) },
    });

    // - In main group `oc_group_alpha`: brand-new `@SpecOvO` message `om_99` (MUST NOT be scanned!).
    hub.addHistoryMessage('chat', 'oc_group_alpha', {
      message_id: 'om_99',
      chat_id: 'oc_group_alpha',
      msg_type: 'text',
      create_time: String(baseNowMs + 16_000),
      sender: {
        id: 'ou_dev_alice',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Alice',
      },
      body: { content: JSON.stringify({ text: '@SpecOvO start brand new offline thread' }) },
    });

    // - In Admin DM `oc_dm_admin` (idle before downtime): admin sends `om_dm_2`.
    hub.addHistoryMessage('chat', 'oc_dm_admin', {
      message_id: 'om_dm_2',
      chat_id: 'oc_dm_admin',
      msg_type: 'text',
      create_time: String(baseNowMs + 18_000),
      sender: {
        id: 'ou_admin_1',
        id_type: 'open_id',
        sender_type: 'user',
        sender_name: 'Admin One',
      },
      body: { content: JSON.stringify({ text: 'show all active workflows' }) },
    });

    // Prepare post-reboot recovery LLM responses (strictly 2 wakes expected: 1 for `omt_feat_1`, 1 for `ou_admin_1`; 0 for `wf-idle` and 0 for `om_99`!).
    const recoveryPrompts: string[] = [];
    const repliesBeforeBoot = hub.threadReplies.length;
    const dmsBeforeBoot = hub.dmsSent.length;
    clockMs = baseNowMs + 30_000;

    faux.setResponses([
      (ctx) => {
        recoveryPrompts.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Resuming add-theme with indigo and unit tests.');
      },
      (ctx) => {
        recoveryPrompts.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Here are the active workflows.');
      },
    ]);

    const signals2 = new EventEmitter() as EventEmitter & SignalTarget;
    const daemon2 = new SpecovoDaemon({
      homeDir: specovoHome,
      env,
      logger: silentLogger,
      signals: signals2,
      allowNode24: true,
      now: () => new Date(clockMs),
      workflow: {
        models,
        useHerdrSupervisor: false,
        now: () => new Date(clockMs),
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon2.start();

    // Verify zombie streaming card was sealed (`streaming_mode: false`, `[ Stop ]` row replaced) and ledger cleared!
    expect(
      hub.cardSettingsCalls.some(
        (c) =>
          c.cardId === 'card_zombie_old' &&
          (c.settings.config as { streaming_mode?: boolean } | undefined)?.streaming_mode === false,
      ),
    ).toBe(true);
    expect(
      hub.cardElementUpdates.some(
        (u) => u.cardId === 'card_zombie_old' && u.elementId === 'str_stop_row',
      ),
    ).toBe(true);
    expect(store.readActiveStreams()).toEqual([]);

    // Verify main-group `oc_group_alpha` was NEVER queried via `container_id_type: "chat"`!
    expect(
      hub.listCalls.some(
        (c) => c.containerIdType === 'chat' && c.containerId === 'oc_group_alpha',
      ),
    ).toBe(false);

    // Verify strictly 2 recovery LLM wakes fired (`omt_feat_1` + Admin DM); `wf-idle` stayed 100% silent and preserved!
    expect(recoveryPrompts).toHaveLength(2);
    expect(store.readWorkflowState('alpha', 'wf-idle').stage).toBe('plan_review');

    const threadWake = recoveryPrompts.find((p) => p.includes('<interrupted_state'))!;
    expect(threadWake).toBeDefined();
    expect(threadWake).toContain('[System Recovery Notice]');
    expect(threadWake).toContain('<interrupted_state workflow="add-theme" stage="coding">');
    expect(threadWake).toContain('tasks=1/3 done');
    expect(threadWake).toContain('src-dirty.ts');
    expect(threadWake).toContain('<subagent id="sub123"');
    expect(threadWake).toContain('herdr: Coder re-opens idle');
    expect(threadWake).toContain('send_message({ id, message })');
    expect(threadWake).not.toContain('reason:');
    expect(threadWake).not.toContain('scope:');
    expect(threadWake).not.toContain('om_11');
    expect(threadWake).not.toContain('om_13');
    // Recalled `om_12` MUST be absent; `use indigo` then `and add a unit test` MUST appear in chronological order!
    expect(threadWake).not.toContain('om_12');
    expect(threadWake).not.toContain('recalled mistake');
    const idx11 = threadWake.indexOf('use indigo');
    const idx13 = threadWake.indexOf('and add a unit test');
    expect(idx11).toBeGreaterThan(-1);
    expect(idx13).toBeGreaterThan(idx11);

    // Verify ONE new thread reply card was posted for `omt_feat_1`, anchored under `om_13`, and cursor advanced to `om_13`!
    const newThreadReplies = hub.threadReplies.slice(repliesBeforeBoot);
    expect(newThreadReplies).toHaveLength(1);
    expect(newThreadReplies[0]?.replyToMessageId).toBe('om_13');
    expect(store.readThreadCursor('alpha', 'omt_feat_1')?.lastMessageId).toBe('om_13');

    // Verify router deduplication ignores a delayed duplicate WSClient push of `om_13` (0 extra turns)!
    await hub.pushIncomingMessage({
      event_id: 'evt_delayed_dup_13',
      sender: {
        sender_id: { open_id: 'ou_dev_bob' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_13',
        root_id: 'om_10',
        thread_id: 'omt_feat_1',
        create_time: String(baseNowMs + 15_000),
        chat_id: 'oc_group_alpha',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'and add a unit test' }),
      },
    });
    expect(hub.threadReplies.slice(repliesBeforeBoot)).toHaveLength(1);

    // Verify Admin DM woke with compact Variant A `<missed_messages>` mode and advanced DM cursor to `om_dm_2`!
    const dmWake = recoveryPrompts.find((p) => !p.includes('<interrupted_state'))!;
    expect(dmWake).toBeDefined();
    expect(dmWake).toContain('[System Recovery Notice]');
    expect(dmWake).toContain('<missed_messages>');
    expect(dmWake).toContain('show all active workflows');
    expect(dmWake).not.toContain('om_dm_2');
    expect(dmWake).not.toContain('worktree:');
    expect(hub.dmsSent.slice(dmsBeforeBoot)).toHaveLength(1);
    expect(store.readDmCursor('ou_admin_1')?.lastMessageId).toBe('om_dm_2');

    await daemon2.stop('test complete');
  }, 30_000);

  it('initializes head baseline without replaying old history when cursor.json is absent and skips >24h stale offline messages', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-cursor-window-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const repoPath = path.join(tempRoot, 'repos', 'beta');
    await createInitializedGitRepo(repoPath);

    const baseNowMs = 1_766_700_000_000;
    const faux = fauxProvider({
      provider: 'faux-window',
      models: [{ id: 'faux-window-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const env = {
      PATH: process.env.PATH,
      HOME: tempRoot,
      FEISHU_APP_SECRET: 'win-secret',
      FAUX_API_KEY: 'win-key',
    };
    const store = new SpecovoStore({ homeDir: specovoHome, env });
    const baseCfg = createDefaultGlobalConfig();
    await store.initialize({
      initialConfig: {
        ...baseCfg,
        workflow: {
          ...baseCfg.workflow,
          orchestrator: {
            provider: 'faux-window',
            model: 'faux-window-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
        },
      },
      initialFeishuConfig: {
        appId: 'cli_win_app',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        botOpenId: 'ou_global_bot',
        domain: 'feishu',
        reposDir: path.join(tempRoot, 'repos'),
        globalAdmins: ['ou_admin_1'],
      },
    });
    const project = store.writeProjectConfig({
      name: 'beta',
      repoPath,
      chatId: 'oc_group_beta',
      maintainers: ['ou_maint_alpha'],
      members: ['ou_dev_alice'],
      initialized: true,
    });

    // Seed two real idle durable thread directories via ThreadOrchestratorManager:
    // 1) `thread_om_legacy_root` (no cursor.json -> pre-upgrade session)
    // 2) `omt_stale_thread` (cursor.json from 26 hours ago -> exceeds 24h cap)
    faux.setResponses([
      fauxAssistantMessage('Legacy thread initial answer.'),
      fauxAssistantMessage('Stale thread initial answer.'),
    ]);
    const seedOrch = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: () => store.readGlobalConfig(),
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    await seedOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'thread_om_legacy_root',
      senderId: 'ou_dev_alice',
      messageText: 'hello legacy',
    });
    await seedOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_stale_thread',
      senderId: 'ou_dev_alice',
      messageText: 'hello stale',
    });
    await seedOrch.closeAll();

    // Ensure `thread_om_legacy_root` has NO `cursor.json`, while `omt_stale_thread` has a 26h-old `cursor.json`.
    expect(store.readThreadCursor('beta', 'thread_om_legacy_root')).toBeUndefined();
    const twentySixHoursAgo = baseNowMs - 26 * 60 * 60 * 1000;
    store.writeThreadCursor('beta', 'omt_stale_thread', {
      lastMessageId: 'om_stale_0',
      lastCreateTimeMs: twentySixHoursAgo,
      chatId: 'oc_group_beta',
      feishuThreadId: 'omt_stale_thread',
    });

    const hub = createRecoveryFeishuHub();
    // Root `om_legacy_root` resolves to `omt_legacy_1` via `im.message.get` and has historical message `om_legacy_head`.
    hub.addHistoryMessage('thread', 'omt_legacy_1', {
      message_id: 'om_legacy_root',
      root_id: 'om_legacy_root',
      thread_id: 'omt_legacy_1',
      chat_id: 'oc_group_beta',
      msg_type: 'text',
      create_time: String(baseNowMs - 10_000),
      sender: { id: 'ou_dev_alice', id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'old history 1' }) },
    });
    hub.addHistoryMessage('thread', 'omt_legacy_1', {
      message_id: 'om_legacy_head',
      root_id: 'om_legacy_root',
      thread_id: 'omt_legacy_1',
      chat_id: 'oc_group_beta',
      msg_type: 'text',
      create_time: String(baseNowMs - 5_000),
      sender: { id: 'ou_dev_alice', id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'old history 2' }) },
    });

    // `omt_stale_thread` has an unread message from 25h ago (`om_stale_unread`), outside the 24h cap.
    hub.addHistoryMessage('thread', 'omt_stale_thread', {
      message_id: 'om_stale_unread',
      thread_id: 'omt_stale_thread',
      chat_id: 'oc_group_beta',
      msg_type: 'text',
      create_time: String(baseNowMs - 25 * 60 * 60 * 1000),
      sender: { id: 'ou_dev_alice', id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'too old to replay automatically' }) },
    });

    let unexpectedLlmCalls = 0;
    faux.setResponses([
      () => {
        unexpectedLlmCalls += 1;
        return fauxAssistantMessage('SHOULD NOT BE CALLED');
      },
    ]);

    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    const daemon = new SpecovoDaemon({
      homeDir: specovoHome,
      env,
      logger: silentLogger,
      signals,
      allowNode24: true,
      now: () => new Date(baseNowMs),
      workflow: {
        models,
        useHerdrSupervisor: false,
        now: () => new Date(baseNowMs),
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon.start();

    expect(unexpectedLlmCalls).toBe(0);
    expect(hub.threadReplies).toHaveLength(0);
    expect(store.readThreadCursor('beta', 'thread_om_legacy_root')).toMatchObject({
      lastMessageId: 'om_legacy_head',
      feishuThreadId: 'omt_legacy_1',
    });
    expect(store.readThreadCursor('beta', 'omt_stale_thread')).toMatchObject({
      lastMessageId: 'om_stale_unread',
      feishuThreadId: 'omt_stale_thread',
    });

    await daemon.stop('done');
  }, 20_000);

  it('aborts half-open pre-crash pi.live.run on startup recovery without cardless ghost tool/model replay', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-halfopen-abort-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const repoPath = path.join(tempRoot, 'repos', 'gamma');
    await createInitializedGitRepo(repoPath);

    const faux = fauxProvider({
      provider: 'faux-crash',
      models: [{ id: 'faux-crash-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const store = new SpecovoStore({ homeDir: specovoHome });
    const baseCfg = createDefaultGlobalConfig();
    await store.initialize({
      initialConfig: {
        ...baseCfg,
        workflow: {
          ...baseCfg.workflow,
          orchestrator: {
            provider: 'faux-crash',
            model: 'faux-crash-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
        },
      },
    });
    const project = store.writeProjectConfig({
      name: 'gamma',
      repoPath,
      chatId: 'oc_group_gamma',
      maintainers: ['ou_maint_alpha'],
      members: [],
      initialized: true,
    });

    // Crash simulation: start a turn that enters a tool call, and close the Harness mid-tool
    // before the tool settles — leaving a genuine unfinished `pi.live.run` on disk in `main.jsonl`!
    let releaseBlockedBash!: () => void;
    let enteredToolResolve!: () => void;
    const enteredToolPromise = new Promise<void>((resolve) => {
      enteredToolResolve = resolve;
    });
    let bashInvocations = 0;

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 999' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage('GHOST_PRE_CRASH_CONTINUATION_THAT_MUST_NEVER_RUN'),
    ]);

    const crashingOrch = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: () => store.readGlobalConfig(),
      bashExecutor: async () => {
        bashInvocations += 1;
        enteredToolResolve();
        await new Promise<void>((resolve) => {
          releaseBlockedBash = resolve;
        });
        return { exitCode: 0, stdout: 'late\n', stderr: '' };
      },
    });

    const inFlightTurn = crashingOrch
      .handleThreadMessage({
        projectConfig: project,
        threadId: 'omt_crash_1',
        senderId: 'ou_maint_alpha',
        messageText: 'Run long build before power loss',
      })
      .catch(() => undefined);

    await enteredToolPromise;
    expect(bashInvocations).toBe(1);

    // Abruptly close `crashingOrch` while the tool task is in-flight (simulating daemon/host death before the next generation settles)!
    const closePromise = crashingOrch.closeAll();
    releaseBlockedBash();
    await closePromise;
    await inFlightTurn;

    const durableDir = resolveThreadDurableDirectory(specovoHome, 'gamma', 'omt_crash_1');
    expect(fsSync.existsSync(path.join(durableDir, 'main.jsonl'))).toBe(true);

    // Post-reboot: open a brand-new `ThreadOrchestratorManager`.
    // If `pi.live.run` were NOT aborted before `harness.resume()`, opening the session would trigger
    // a background LLM continuation call consuming our faux queue!
    let postBootModelCalls = 0;
    let postBootBashCalls = 0;
    faux.setResponses([
      () => {
        postBootModelCalls += 1;
        return fauxAssistantMessage('Clean post-reboot recovery turn answer.');
      },
    ]);

    const postBootOrch = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: () => store.readGlobalConfig(),
      bashExecutor: async () => {
        postBootBashCalls += 1;
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    const recoveryState = await postBootOrch.consumeThreadStartupRecoveryState({
      projectConfig: project,
      threadId: 'omt_crash_1',
    });
    // Wait briefly to confirm zero background ghost model/tool replay happens after `harness.resume()`.
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(recoveryState.hadUnfinishedRun).toBe(true);
    expect(postBootModelCalls).toBe(0);
    expect(postBootBashCalls).toBe(0);

    // Now dispatch the explicit `[System Recovery Notice]` turn and verify the conversation answers cleanly!
    const resumedTurn = await postBootOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_crash_1',
      senderId: 'ou_maint_alpha',
      messageText: '[System Recovery Notice]\nreason: interrupted_execution\nscope: bound_group',
    });
    expect(resumedTurn.status).toBe('answered');
    expect(resumedTurn.replyText).toBe('Clean post-reboot recovery turn answer.');
    expect(postBootModelCalls).toBe(1);

    await postBootOrch.closeAll();
  }, 20_000);

  it('keeps user_stop subagents silent while waking daemon_shutdown subagents and >24h stale crashed streams without replaying stale messages', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-sub-stop-vs-shutdown-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const repoPath = path.join(tempRoot, 'repos', 'delta');
    await createInitializedGitRepo(repoPath);

    const baseNowMs = 1_766_800_000_000;
    const faux = fauxProvider({
      provider: 'faux-delta',
      models: [{ id: 'faux-delta-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const env = {
      PATH: process.env.PATH,
      HOME: tempRoot,
      FEISHU_APP_SECRET: 'delta-secret',
      FAUX_API_KEY: 'delta-key',
    };
    const store = new SpecovoStore({ homeDir: specovoHome, env });
    const baseCfg = createDefaultGlobalConfig();
    await store.initialize({
      initialConfig: {
        ...baseCfg,
        workflow: {
          ...baseCfg.workflow,
          orchestrator: {
            provider: 'faux-delta',
            model: 'faux-delta-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
        },
      },
      initialFeishuConfig: {
        appId: 'cli_delta_app',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        botOpenId: 'ou_global_bot',
        domain: 'feishu',
        reposDir: path.join(tempRoot, 'repos'),
        globalAdmins: ['ou_admin_1'],
      },
    });
    const project = store.writeProjectConfig({
      name: 'delta',
      repoPath,
      chatId: 'oc_group_delta',
      maintainers: ['ou_maint_alpha'],
      members: ['ou_dev_alice'],
      initialized: true,
    });

    faux.setResponses([
      fauxAssistantMessage('Thread 1 init.'),
      fauxAssistantMessage('Thread 2 init.'),
      fauxAssistantMessage('Thread 3 init.'),
    ]);
    const seedOrch = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: () => store.readGlobalConfig(),
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    await seedOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_user_stopped',
      senderId: 'ou_dev_alice',
      messageText: 'init 1',
    });
    await seedOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_daemon_shutdown',
      senderId: 'ou_dev_alice',
      messageText: 'init 2',
    });
    await seedOrch.handleThreadMessage({
      projectConfig: project,
      threadId: 'omt_stale_crashed',
      senderId: 'ou_dev_alice',
      messageText: 'init 3',
    });
    await seedOrch.closeAll();

    // 1) `omt_user_stopped`: subagent stopped intentionally by user (`interruptedBy: 'user_stop'`) -> MUST stay silent.
    saveSubagentRegistry(
      resolveThreadDurableDirectory(specovoHome, 'delta', 'omt_user_stopped'),
      {
        version: 1,
        rootId: 'rtusr1',
        lastCreated: 1,
        agents: [
          {
            id: 'subusr',
            parentId: 'rtusr1',
            description: 'User-stopped subagent',
            status: 'interrupted',
            interruptedBy: 'user_stop',
            cwd: repoPath,
            startedAt: baseNowMs - 5_000,
            endedAt: baseNowMs - 4_000,
            creationOrder: 1,
          },
        ],
        pending: [],
      },
    );
    store.writeThreadCursor('delta', 'omt_user_stopped', {
      lastMessageId: 'om_u0',
      lastCreateTimeMs: baseNowMs - 5_000,
      chatId: 'oc_group_delta',
      feishuThreadId: 'omt_user_stopped',
    });

    // 2) `omt_daemon_shutdown`: subagent interrupted by graceful daemon shutdown (`interruptedBy: 'daemon_shutdown'`) -> MUST wake once.
    saveSubagentRegistry(
      resolveThreadDurableDirectory(specovoHome, 'delta', 'omt_daemon_shutdown'),
      {
        version: 1,
        rootId: 'rtsht1',
        lastCreated: 1,
        agents: [
          {
            id: 'subsht',
            parentId: 'rtsht1',
            description: 'Daemon-shutdown subagent',
            status: 'interrupted',
            interruptedBy: 'daemon_shutdown',
            cwd: repoPath,
            startedAt: baseNowMs - 5_000,
            endedAt: baseNowMs - 4_000,
            creationOrder: 1,
          },
        ],
        pending: [],
      },
    );
    store.writeThreadCursor('delta', 'omt_daemon_shutdown', {
      lastMessageId: 'om_d0',
      lastCreateTimeMs: baseNowMs - 5_000,
      chatId: 'oc_group_delta',
      feishuThreadId: 'omt_daemon_shutdown',
    });

    // 3) `omt_stale_crashed`: cursor > 24h old + unsealed active stream -> MUST wake for `interrupted_execution` WITHOUT replaying >24h message!
    const thirtyHoursAgo = baseNowMs - 30 * 60 * 60 * 1000;
    store.writeThreadCursor('delta', 'omt_stale_crashed', {
      lastMessageId: 'om_sc0',
      lastCreateTimeMs: thirtyHoursAgo,
      chatId: 'oc_group_delta',
      feishuThreadId: 'omt_stale_crashed',
    });
    const nowIso = new Date(thirtyHoursAgo + 1_000).toISOString();
    store.upsertActiveStream({
      key: 'bound_group:delta:omt_stale_crashed',
      scope: 'bound_group',
      projectId: 'delta',
      threadId: 'omt_stale_crashed',
      chatId: 'oc_group_delta',
      cardId: 'card_stale_crash',
      messageId: 'om_rep_sc',
      lastSequence: 5,
      startedAt: nowIso,
      updatedAt: nowIso,
    });

    const hub = createRecoveryFeishuHub();
    hub.addHistoryMessage('thread', 'omt_stale_crashed', {
      message_id: 'om_sc_too_old',
      thread_id: 'omt_stale_crashed',
      chat_id: 'oc_group_delta',
      msg_type: 'text',
      create_time: String(baseNowMs - 25 * 60 * 60 * 1000),
      sender: { id: 'ou_dev_alice', id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'stale 25h message must not replay' }) },
    });

    const wakes: string[] = [];
    faux.setResponses([
      (ctx) => {
        wakes.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Recovered daemon_shutdown thread.');
      },
      (ctx) => {
        wakes.push(extractTextFromPromptContext(ctx));
        return fauxAssistantMessage('Recovered stale crashed stream thread.');
      },
    ]);

    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    const daemon = new SpecovoDaemon({
      homeDir: specovoHome,
      env,
      logger: silentLogger,
      signals,
      allowNode24: true,
      now: () => new Date(baseNowMs),
      workflow: {
        models,
        useHerdrSupervisor: false,
        now: () => new Date(baseNowMs),
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon.start();

    expect(wakes).toHaveLength(2);
    expect(wakes.some((w) => w.includes('<subagent id="subusr"'))).toBe(false);
    expect(wakes.some((w) => w.includes('<subagent id="subsht"'))).toBe(true);
    const staleCrashWake = wakes.find((w) => !w.includes('<subagent id="subsht"'))!;
    expect(staleCrashWake).toContain('<interrupted_state');
    expect(staleCrashWake).not.toContain('<missed_messages>');
    expect(staleCrashWake).not.toContain('stale 25h message');
    expect(store.readThreadCursor('delta', 'omt_stale_crashed')?.lastMessageId).toBe(
      'om_sc_too_old',
    );

    await daemon.stop('done');
  }, 20_000);
});

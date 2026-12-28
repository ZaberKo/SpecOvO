import { EventEmitter } from 'node:events';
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
  SpecovoDaemon,
  type DaemonLogger,
  type SignalTarget,
} from '../../src/cli/daemon.js';
import { SingleWorktreeManager, runGit } from '../../src/execution/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  DASHBOARD_CARD_ACTIONS,
  STREAMING_CARD_ACTIONS,
  StreamingReplyFoldRegistry,
} from '../../src/feishu/cards/index.js';
import type {
  FeishuWsClientLike,
  GlobalFeishuGateway,
} from '../../src/feishu/gateway/index.js';
import type {
  CardKitV2Card,
  DocxBlockNode,
  FeishuCardActionResponse,
  FeishuSdkClient,
} from '../../src/feishu/types.js';
import {
  SpecovoStore,
  createDefaultGlobalConfig,
} from '../../src/storage/index.js';
import type { SpecovoWorkflowRuntime } from '../../src/workflow/index.js';

const TINY_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

interface E2EChatState {
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
}

function createE2EFeishuHub(chatsInit: Record<string, E2EChatState>) {
  let cardSeq = 0;
  let msgSeq = 0;
  let folderSeq = 0;
  let docSeq = 0;
  let tabSeq = 0;
  let mediaSeq = 0;
  let imageSeq = 0;
  let ephemSeq = 0;

  const chats = new Map<string, E2EChatState>(Object.entries(chatsInit));
  const cards = new Map<string, CardKitV2Card>();
  const dmsSent: Array<{ receiveId: string; msgType: string; text?: string; cardId?: string; messageId: string }> = [];
  const groupMessages: Array<{ chatId: string; msgType: string; cardId?: string; messageId: string }> = [];
  const ephemeralMessages: Array<{ messageId: string; chatId: string; openId: string; card: CardKitV2Card }> = [];
  const deletedEphemeralIds: string[] = [];
  const threadReplies: Array<{ replyToMessageId: string; msgType: string; text?: string; cardId?: string; messageId: string }> = [];
  const folders = new Map<string, { name: string; parentToken: string }>();
  const movedFolders: Array<{ fileToken: string; targetFolderToken: string }> = [];
  const docs = new Map<string, { title: string; folderToken?: string; blocks: DocxBlockNode[] }>();
  const chatTabs = new Map<string, Array<{ tab_id: string; tab_name: string; tab_type: string; doc?: string }>>();
  const pinnedMessageIds: string[] = [];
  const unpinnedMessageIds: string[] = [];
  const uploadedMedia: Array<{ fileToken: string; fileName: string; size: number }> = [];
  const uploadedImages: Array<{ imgKey: string; imageType: string }> = [];

  const wsClient: FeishuWsClientLike & { started: boolean; closed: boolean } = {
    started: false,
    closed: false,
    async start() {
      this.started = true;
    },
    close() {
      this.closed = true;
    },
  };

  const client = {
    im: {
      image: {
        create: async (payload: { data: { image_type: string } }) => {
          const imgKey = `img_v3_${++imageSeq}`;
          uploadedImages.push({ imgKey, imageType: payload.data.image_type });
          return { code: 0, data: { image_key: imgKey } };
        },
      },
      chat: {
        get: async (payload: { path: { chat_id: string } }) => {
          const chat = chats.get(payload.path.chat_id);
          return {
            code: 0,
            data: {
              owner_id: chat?.ownerId ?? '',
              user_manager_id_list: [...(chat?.managers ?? [])],
            },
          };
        },
      },
      chatMembers: {
        get: async (payload: { path: { chat_id: string } }) => {
          const chat = chats.get(payload.path.chat_id);
          return {
            code: 0,
            data: {
              items: chat?.members ?? [],
              has_more: false,
            },
          };
        },
      },
      message: {
        create: async (payload: {
          params?: { receive_id_type?: string };
          data: { receive_id: string; msg_type: string; content: string };
        }) => {
          const messageId = `om_msg_${++msgSeq}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          if (payload.params?.receive_id_type === 'open_id') {
            dmsSent.push({
              receiveId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              ...(parsed.text !== undefined ? { text: parsed.text } : {}),
              ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
              messageId,
            });
          } else {
            groupMessages.push({
              chatId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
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
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          threadReplies.push({
            replyToMessageId: payload.path.message_id,
            msgType: payload.data.msg_type,
            ...(parsed.text !== undefined ? { text: parsed.text } : {}),
            ...(parsed.data?.card_id ? { cardId: parsed.data.card_id } : {}),
            messageId,
          });
          return {
            code: 0,
            data: {
              message_id: messageId,
              thread_id: `omt_for_${payload.path.message_id}`,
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
          update: async (payload: { path: { card_id: string }; data: { card: { data: string } } }) => {
            cards.set(payload.path.card_id, JSON.parse(payload.data.card.data) as CardKitV2Card);
            return { code: 0, data: {} };
          },
          settings: async () => ({ code: 0, data: {} }),
        },
        cardElement: {
          content: async () => ({ code: 0, data: {} }),
          update: async () => ({ code: 0, data: {} }),
        },
      },
    },
    drive: {
      file: {
        createFolder: async (payload: { data: { name: string; folder_token: string } }) => {
          const token = `fld_${++folderSeq}`;
          folders.set(token, { name: payload.data.name, parentToken: payload.data.folder_token });
          return { code: 0, data: { token } };
        },
        move: async (payload: { path: { file_token: string }; data: { folder_token: string } }) => {
          movedFolders.push({
            fileToken: payload.path.file_token,
            targetFolderToken: payload.data.folder_token,
          });
          return { code: 0, data: { task_id: 'moved' } };
        },
      },
      fileComment: {
        patch: async () => ({ code: 0, data: {} }),
        create: async () => ({ code: 0, data: { reply_list: { replies: [] } } }),
      },
      media: {
        uploadAll: async (payload: { data: { file_name: string; size: number } }) => {
          const fileToken = `img_${++mediaSeq}`;
          uploadedMedia.push({
            fileToken,
            fileName: payload.data.file_name,
            size: payload.data.size,
          });
          return { file_token: fileToken };
        },
      },
    },
    docx: {
      document: {
        create: async (payload: { data: { title: string; folder_token?: string } }) => {
          const docId = `doc_${++docSeq}`;
          docs.set(docId, {
            title: payload.data.title,
            ...(payload.data.folder_token ? { folderToken: payload.data.folder_token } : {}),
            blocks: [],
          });
          return { code: 0, data: { document: { document_id: docId, title: payload.data.title } } };
        },
      },
      documentBlock: {
        get: async (payload: { path: { document_id: string } }) => {
          const doc = docs.get(payload.path.document_id);
          const children = (doc?.blocks ?? [])
            .filter((b) => b.parent_id === payload.path.document_id)
            .map((b) => b.block_id);
          return { code: 0, data: { block: { children } } };
        },
        patch: async () => ({ code: 0, data: {} }),
      },
      documentBlockChildren: {
        batchDelete: async (payload: { path: { document_id: string } }) => {
          const doc = docs.get(payload.path.document_id);
          if (doc) doc.blocks = [];
          return { code: 0, data: {} };
        },
      },
      documentBlockDescendant: {
        create: async (payload: {
          path: { document_id: string };
          data: { descendants: DocxBlockNode[] };
        }) => {
          const doc = docs.get(payload.path.document_id);
          if (doc) doc.blocks = payload.data.descendants;
          return {
            code: 0,
            data: {
              children: payload.data.descendants,
              block_id_relations: payload.data.descendants.map((b) => ({
                temporary_block_id: b.block_id,
                block_id: b.block_id,
              })),
            },
          };
        },
      },
    },
    request: async (req: { method: string; url: string; data?: Record<string, unknown> }) => {
      if (req.url === '/open-apis/bot/v3/info') {
        return { code: 0, bot: { open_id: 'ou_global_bot', app_name: 'SpecOvO' } };
      }
      if (req.method === 'POST' && req.url === '/open-apis/ephemeral/v1/send') {
        const messageId = `om_ephem_${++ephemSeq}`;
        ephemeralMessages.push({
          messageId,
          chatId: String(req.data?.chat_id ?? ''),
          openId: String(req.data?.open_id ?? ''),
          card: req.data?.card as CardKitV2Card,
        });
        return { code: 0, data: { message_id: messageId } };
      }
      if (req.method === 'POST' && req.url === '/open-apis/ephemeral/v1/delete') {
        const messageId = String(req.data?.message_id ?? '');
        if (messageId) deletedEphemeralIds.push(messageId);
        return { code: 0, data: {} };
      }
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/pins') {
        const msgId = String(req.data?.message_id ?? '');
        if (msgId) pinnedMessageIds.push(msgId);
        return { code: 0, data: {} };
      }
      const unpinMatch = /^\/open-apis\/im\/v1\/pins\/([^/]+)$/.exec(req.url);
      if (req.method === 'DELETE' && unpinMatch?.[1]) {
        unpinnedMessageIds.push(decodeURIComponent(unpinMatch[1]));
        return { code: 0, data: {} };
      }
      const listTabs = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs\/list_tabs$/.exec(req.url);
      if (req.method === 'GET' && listTabs?.[1]) {
        const list = chatTabs.get(decodeURIComponent(listTabs[1])) ?? [];
        return {
          code: 0,
          data: {
            chat_tabs: list.map((t) => ({
              tab_id: t.tab_id,
              tab_name: t.tab_name,
              tab_type: t.tab_type,
              tab_content: { doc: t.doc },
            })),
          },
        };
      }
      const createTabs = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs$/.exec(req.url);
      if (req.method === 'POST' && createTabs?.[1]) {
        const chatId = decodeURIComponent(createTabs[1]);
        const incoming = (req.data?.chat_tabs ?? []) as Array<{
          tab_name?: string;
          tab_type?: string;
          tab_content?: { doc?: string };
        }>;
        const list = chatTabs.get(chatId) ?? [];
        const created = incoming.map((t) => {
          const entry = {
            tab_id: `tab_${++tabSeq}`,
            tab_name: t.tab_name ?? 'Project Board',
            tab_type: t.tab_type ?? 'doc',
            ...(t.tab_content?.doc ? { doc: t.tab_content.doc } : {}),
          };
          list.push(entry);
          return entry;
        });
        chatTabs.set(chatId, list);
        return {
          code: 0,
          data: {
            chat_tabs: created.map((t) => ({
              tab_id: t.tab_id,
              tab_name: t.tab_name,
              tab_type: t.tab_type,
              tab_content: { doc: t.doc },
            })),
          },
        };
      }
      const updateTabs = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs\/update_tabs$/.exec(req.url);
      if (req.method === 'POST' && updateTabs?.[1]) {
        const chatId = decodeURIComponent(updateTabs[1]);
        const incoming = (req.data?.chat_tabs ?? []) as Array<{
          tab_id?: string;
          tab_name?: string;
          tab_content?: { doc?: string };
        }>;
        const list = chatTabs.get(chatId) ?? [];
        for (const t of incoming) {
          const found = list.find((item) => item.tab_id === t.tab_id);
          if (found) {
            if (t.tab_name) found.tab_name = t.tab_name;
            if (t.tab_content?.doc) found.doc = t.tab_content.doc;
          }
        }
        return {
          code: 0,
          data: {
            chat_tabs: list.map((t) => ({
              tab_id: t.tab_id,
              tab_name: t.tab_name,
              tab_type: t.tab_type,
              tab_content: { doc: t.doc },
            })),
          },
        };
      }
      const listComments = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments$/.exec(req.url);
      if (req.method === 'GET' && listComments?.[1]) {
        return { code: 0, data: { has_more: false, items: [] } };
      }
      return { code: 0, data: {} };
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    wsClient,
    cards,
    dmsSent,
    groupMessages,
    ephemeralMessages,
    deletedEphemeralIds,
    threadReplies,
    folders,
    movedFolders,
    docs,
    chatTabs,
    pinnedMessageIds,
    unpinnedMessageIds,
    uploadedMedia,
    uploadedImages,
  };
}

describe('End-to-End Single-Repo In-Thread Approval, 3-Role Routing, TextFold Zoom & Daemon Lifecycle', () => {
  it('executes /claim -> non-admin DM redirect -> Group Owner init -> chat_tab Board Doc -> Member thread start -> Plan & Acceptance in-thread approvals -> spec-sync + single-repo merge -> Dashboard sub-thread config + revert -> daemon restart worktree repair', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-e2e-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const reposDir = path.join(tempRoot, 'repos');
    await fs.mkdir(reposDir, { recursive: true });

    const faux = fauxProvider({
      provider: 'faux-e2e',
      models: [{ id: 'faux-e2e-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const store = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
    });
    store.initializeSync(
      {
        ...createDefaultGlobalConfig(),
        workflow: {
          orchestrator: {
            provider: 'faux-e2e',
            model: 'faux-e2e-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
          idleTimeoutMinutes: 30,
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
          herdrIdleTimeoutMinutes: 15,
        },
      },
      {
        appId: 'cli_e2e_bot',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        domain: 'feishu',
        reposDir,
        globalAdmins: [],
      },
    );

    const hub = createE2EFeishuHub({
      oc_export_group: {
        ownerId: 'ou_group_owner', // NOT a Global Admin!
        managers: [],
        members: [
          { member_id: 'ou_group_owner', name: 'Grace Owner' },
          { member_id: 'ou_dev_member', name: 'Devon Member' },
          { member_id: 'ou_global_bot', name: 'SpecOvO' },
        ],
      },
    });

    const loggerLines: string[] = [];
    const logger: DaemonLogger = {
      info: (m) => loggerLines.push(`INFO ${m}`),
      warn: (m) => loggerLines.push(`WARN ${m}`),
      error: (m) => loggerLines.push(`ERROR ${m}`),
    };

    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    const foldRegistry = new StreamingReplyFoldRegistry();
    let runtimeRef!: SpecovoWorkflowRuntime;

    const daemon = new SpecovoDaemon({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
      logger,
      signals,
      allowNode24: true,
      workflow: {
        models,
        foldRegistry,
        useHerdrSupervisor: false,
        lazyChangeIntake: true,
        bashExecutor: async (req) => {
          // Execute `specovo-bot ...` directly against the live BotControlServer Unix socket!
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execFileAsync = promisify(execFile);
          try {
            const { stdout, stderr } = await execFileAsync('/bin/bash', ['-c', req.command], {
              cwd: req.cwd,
              env: { ...process.env, ...req.env },
            });
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof e.code === 'number' ? e.code : 1,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? String(err),
            };
          }
        },
        onRuntimeCreated: (rt) => {
          runtimeRef = rt;
        },
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon.start();
    const gateway = daemon.getGateway() as unknown as GlobalFeishuGateway;
    const dispatcher = gateway.getGlobalConnection()!.eventDispatcher;

    try {
      // 1. `/claim <token>` Global Admin DM pairing
      const claimLog = loggerLines.find((l) => l.includes('/claim '))!;
      const claimToken = /\/claim ([0-9a-f]{32})/.exec(claimLog)![1]!;
      await gateway.router.handleIncomingEvent({
        event_id: 'evt_e2e_claim',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_global_admin' } },
        message: {
          message_id: 'om_e2e_claim',
          chat_id: 'oc_p2p_admin',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: `/claim ${claimToken}` }),
        },
      });
      expect(store.readFeishuConfig().globalAdmins).toEqual(['ou_global_admin']);
      expect(hub.dmsSent.some((d) => d.receiveId === 'ou_global_admin' && d.cardId)).toBe(true);

      // 2. Non-Global-Admin DM receives immediate non-LLM redirect pointing to `@SpecOvO`, creating ZERO `durable/dm/` files!
      await gateway.router.handleIncomingEvent({
        event_id: 'evt_e2e_nonadmin_dm',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_e2e_nonadmin_dm',
          chat_id: 'oc_p2p_dev',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello bot' }),
        },
      });
      expect(
        hub.dmsSent.some(
          (d) =>
            d.receiveId === 'ou_dev_member' &&
            d.text?.includes('@SpecOvO') &&
            d.text?.includes('Global Admin'),
        ),
      ).toBe(true);
      await expect(
        fs.access(path.join(store.paths.globalDurableDir, 'dm')),
      ).rejects.toThrow();

      // 3. Unbound Group: non-Maintainer rejected without touching disk!
      const deniedUnbound = await gateway.router.handleIncomingEvent({
        event_id: 'evt_e2e_unbound_denied',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_e2e_unbound_denied',
          chat_id: 'oc_export_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 init export-svc' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' } }],
        },
      });
      expect(deniedUnbound.kind).toBe('denied_unbound_non_admin');
      expect(store.listProjects()).toHaveLength(0);

      // 4. Unbound Group: Group Owner (`ou_group_owner`, NOT in `globalAdmins`!) runs `specovo-bot init export-svc`
      //    -> creates project.jsonc (`initialized: true`), MEMORY.md, pins Dashboard Card, mounts top `chat_tab` Board Doc,
      //       and deletes temporary `durable/unbound/`!
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot init export-svc' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Initialized project `export-svc` and mounted the Project Board tab.'),
      ]);
      await gateway.router.handleIncomingEvent({
        event_id: 'evt_e2e_init',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_group_owner' } },
        message: {
          message_id: 'om_e2e_init_1',
          chat_id: 'oc_export_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 initialize export-svc' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' } }],
        },
      });

      const boundProject = store.readProjectConfig('export-svc');
      expect(boundProject.initialized).toBe(true);
      expect(boundProject.maintainers).toEqual(['ou_group_owner']);
      expect(boundProject.members).toEqual(['ou_dev_member']);
      expect(boundProject.dashboardCardId).toBeTruthy();
      expect(boundProject.dashboardMessageId).toBeTruthy();
      expect(boundProject.boardDocToken).toBeTruthy();
      expect(boundProject.boardChatTabId).toBeTruthy();
      expect(hub.pinnedMessageIds).toContain(boundProject.dashboardMessageId);
      expect(hub.chatTabs.get('oc_export_group')?.length).toBe(1);
      await expect(fs.access(store.paths.projectMemoryPath('export-svc'))).resolves.toBeUndefined();

      // Temporary `durable/unbound/` for `oc_export_group` was cleaned up!
      const unboundEntries = await fs
        .readdir(path.join(store.paths.globalDurableDir, 'unbound'))
        .catch(() => []);
      expect(unboundEntries).toHaveLength(0);

      // 5. Bound Group: regular `Member` (`ou_dev_member`) mentions `@SpecOvO` (no pre-init lockout!)
      //    -> `Orchestrator` starts workflow `add-csv-export`, authors spec, and submits Plan Approval Card via `specovo-bot card approval`!
      const planReviewFile = path.join(os.tmpdir(), `e2e-plan-${Date.now()}.md`);
      await fs.writeFile(
        planReviewFile,
        [
          '# Add CSV Export',
          '',
          'Provide UTF-8 BOM CSV export for spreadsheet users.',
          '',
          'Out of scope: Binary XLSX',
          '',
          '1. Include UTF-8 BOM prefix on exported CSV files. Ensures Excel opens non-ASCII headers cleanly without encoding prompts. Exported CSV files begin with `\\uFEFF`.',
          '2. Escape embedded commas and quotes per RFC 4180. Standard CSV escaping keeps multi-line cells intact across spreadsheet readers. Fields containing commas or quotes are wrapped in double quotes.',
        ].join('\n'),
        'utf8',
      );

      const worktreePath = store.paths.worktreeDir('export-svc', 'add-csv-export');
      const artifactsPath = store.paths.workflowArtifactsDir('export-svc', 'add-csv-export');

      const longFoldablePlanReply = [
        '### Plan Summary',
        'I created the isolated workflow worktree and submitted the Plan Review card directly in this thread. The specification defines UTF-8 BOM output for Excel compatibility alongside standard RFC 4180 escaping so downstream CSV parsers behave predictably across platforms.',
        '',
        '### Review Focus',
        'Click any numbered item on the card to unfold its rationale and details in place, or switch between Points, Brief, and Full before clicking Approve.',
        '',
        '### Next Steps',
        'Once approved, I will implement the exporter, capture verification proof artifacts outside the repository tree, and post the Outcome Acceptance card in this same thread for final sign-off.',
      ].join('\n');

      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot start add-csv-export' })],
          { stopReason: 'toolUse' },
        ),
        async () => {
          await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'add-csv-export', 'specs', 'export'), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'changes', 'add-csv-export', 'proposal.md'),
            '# Change Proposal: Add CSV Export\n\n## Why\nProvide UTF-8 BOM CSV export.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'changes', 'add-csv-export', 'tasks.md'),
            '- [ ] 1.1 Implement UTF-8 BOM CSV export\n',
            'utf8',
          );
          await runGit(worktreePath, ['add', '-A']);
          await runGit(worktreePath, ['commit', '-m', 'plan(add-csv-export): author plan']);
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', {
                command: `specovo-bot card approval --phase plan --file ${planReviewFile}`,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage(longFoldablePlanReply),
      ]);

      await gateway.router.handleIncomingEvent({
        event_id: 'evt_e2e_member_req',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_e2e_wf_root',
          chat_id: 'oc_export_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 add UTF-8 CSV export' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' } }],
        },
      });

      const planState = store.readWorkflowState('export-svc', 'add-csv-export');
      expect(planState.stage).toBe('plan_review');
      expect(planState.approvalCardId).toBeTruthy();
      expect(planState.planDocToken).toBeUndefined();
      expect('specWorktreePath' in planState).toBe(false);

      // 6. Verify completed StreamingReplyCard renders full prose cleanly (without tf_zoom_bar)
      //    while the in-thread Plan Approval Card retains its TextFold `[ Points | Brief | Full ]` zoom bar!
      const replyCardMsg = [...hub.threadReplies]
        .reverse()
        .find((r) => r.cardId && JSON.stringify(hub.cards.get(r.cardId)).includes('downstream CSV parsers'))!;
      expect(replyCardMsg).toBeDefined();
      const replyCardJson = JSON.stringify(hub.cards.get(replyCardMsg.cardId!));
      expect(replyCardJson).not.toContain('tf_zoom_bar');

      const legacyStreamZoomRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_stream_zoom', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_dev_member' },
            context: {
              open_chat_id: 'oc_export_group',
              open_message_id: replyCardMsg.messageId,
            },
            action: {
              value: {
                action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL,
                level: 1,
              },
            },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(legacyStreamZoomRes.toast?.type).toBe('info');

      // Verify MaintainerApprovalCard still exposes and handles `[ Points | Brief | Full ]` zoom!
      const planSessionIdForZoom = runtimeRef.gate
        .getActiveApprovalSession('export-svc', 'add-csv-export', 'plan')!
        .getThreadCard()!.messageId!;
      const approvalZoomRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_appr_zoom', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_dev_member', name: 'Devon Member' },
            context: { open_chat_id: 'oc_export_group', open_message_id: planSessionIdForZoom },
            action: { value: { action: APPROVAL_CARD_ACTIONS.SET_ZOOM, zoomLevel: 'full' } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(JSON.stringify(approvalZoomRes.card?.data)).toContain('appr_zoom_bar');

      // 7. Non-group outsider clicking `[ Approve ]` -> rejected; bound-group Member approves in 1 click
      //    -> wakes Orchestrator -> implements + captures screenshot -> posts Acceptance Approval Card!
      const acceptReviewFile = path.join(os.tmpdir(), `e2e-accept-${Date.now()}.md`);
      const planSessionId = runtimeRef.gate
        .getActiveApprovalSession('export-svc', 'add-csv-export', 'plan')!
        .getThreadCard()!.messageId!;

      const outsiderDeny = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_outsider_appr', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_outsider', name: 'Outsider' },
            context: { open_chat_id: 'oc_export_group', open_message_id: planSessionId },
            action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(outsiderDeny.toast?.type).toBe('error');
      expect(outsiderDeny.toast?.content).toContain('Permission denied');

      faux.setResponses([
        async () => {
          // Implement code + screenshot inside sibling `artifacts/add-csv-export/`
          await fs.mkdir(path.join(worktreePath, 'src'), { recursive: true });
          await fs.writeFile(
            path.join(worktreePath, 'src', 'csv.ts'),
            'export const exportCsv = (rows: string[][]) => "\\uFEFF" + rows.map((r) => r.join(",")).join("\\n");\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'changes', 'add-csv-export', 'tasks.md'),
            '- [x] 1.1 Implement UTF-8 BOM CSV export\n',
            'utf8',
          );
          await runGit(worktreePath, ['add', '-A']);
          await runGit(worktreePath, ['commit', '-m', 'add-csv-export: implement UTF-8 BOM']);

          await fs.mkdir(artifactsPath, { recursive: true });
          await fs.writeFile(path.join(artifactsPath, 'ui-proof.png'), TINY_PNG_BYTES);
          await fs.writeFile(
            acceptReviewFile,
            [
              '# Add CSV Export',
              '',
              'Implemented and live-verified UTF-8 BOM CSV exporter.',
              '',
              '1. Verified UTF-8 BOM CSV output and captured screenshot proof. All live checks passed with 0 Must Fix. Ran node smoke check and captured ui-proof.png.',
              '   ![CSV preview](ui-proof.png)',
            ].join('\n'),
            'utf8',
          );
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', {
                command: `specovo-bot card approval --phase acceptance --file ${acceptReviewFile}`,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('Implementation verified and Acceptance Card posted in-thread.'),
      ]);

      // Bound-group Member (`ou_dev_member`) approves the yellow Plan Review card directly in 1 click!
      const planApproveRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_plan_appr', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_dev_member', name: 'Devon Member' },
            context: { open_chat_id: 'oc_export_group', open_message_id: planSessionId },
            action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(planApproveRes.toast?.type).toBe('success');

      // Subsequent click on the already-approved card returns locked info toast without double-firing
      const duplicatePlanApprove = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_plan_dup', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner', name: 'Grace Owner' },
            context: { open_chat_id: 'oc_export_group', open_message_id: planSessionId },
            action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(duplicatePlanApprove.toast?.type).toBe('info');
      expect(duplicatePlanApprove.toast?.content).toContain('Already approved by Devon Member');
      await runtimeRef.gate.whenIdle();

      const acceptState = store.readWorkflowState('export-svc', 'add-csv-export');
      expect(acceptState.stage).toBe('outcome_review');
      expect(acceptState.acceptanceDocToken).toBeUndefined();
      expect(hub.uploadedImages).toHaveLength(1);

      // 8. Group Owner clicks `[ Approve ]` on Acceptance Card -> Orchestrator runs `spec-sync`,
      //    merges onto `main`, and runs `specovo-bot finish` to tear down worktree, Unpin Workflow Card,
      //    update Dashboard + Board Doc, and broadcast Merged Delivery Card!
      faux.setResponses([
        async () => {
          await fs.mkdir(path.join(worktreePath, 'spec', 'specs', 'export'), { recursive: true });
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'OVERVIEW.md'),
            '# System Overview\n\n- `export/csv.md`: UTF-8 BOM CSV export.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(worktreePath, 'spec', 'specs', 'export', 'csv.md'),
            '# CSV Export\n\n### UTF-8 BOM\nExported CSV files SHALL include UTF-8 BOM.\n',
            'utf8',
          );
          await fs.mkdir(path.join(worktreePath, 'spec', 'changes', 'archive'), { recursive: true });
          await runGit(worktreePath, [
            'mv',
            'spec/changes/add-csv-export',
            'spec/changes/archive/2026-12-23-add-csv-export',
          ]);
          await runGit(worktreePath, ['add', '-A']);
          await runGit(worktreePath, [
            'commit',
            '-m',
            'sync(add-csv-export): merge spec and archive change',
          ]);
          await runGit(boundProject.repoPath, ['checkout', 'main']);
          await runGit(boundProject.repoPath, [
            'merge',
            '--no-ff',
            'specovo/add-csv-export',
            '-m',
            'merge(add-csv-export): merge approved change into main',
          ]);
          return fauxAssistantMessage(
            [fauxToolCall('bash', { command: 'specovo-bot finish --branch main' })],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('Spec synced, merged cleanly into main, and finished.'),
      ]);

      const acceptMsgId = runtimeRef.gate
        .getActiveApprovalSession('export-svc', 'add-csv-export', 'acceptance')!
        .getThreadCard()!.messageId!;
      const acceptApproveRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_accept_appr', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner', name: 'Grace Owner' },
            context: { open_chat_id: 'oc_export_group', open_message_id: acceptMsgId },
            action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(acceptApproveRes.toast?.type).toBe('success');
      await runtimeRef.gate.whenIdle();

      const mergedState = store.readWorkflowState('export-svc', 'add-csv-export');
      expect(mergedState.stage).toBe('merged');
      expect(mergedState.mergedAt).toBeTruthy();
      expect(mergedState.codeCommitSha).toBeTruthy();
      expect(hub.pinnedMessageIds).toContain(mergedState.progressMessageId);
      expect(hub.unpinnedMessageIds).toContain(mergedState.progressMessageId);

      const repoCsv = await fs.readFile(path.join(boundProject.repoPath, 'src', 'csv.ts'), 'utf8');
      expect(repoCsv).toContain('\\uFEFF');
      const repoSpec = await fs.readFile(
        path.join(boundProject.repoPath, 'spec', 'OVERVIEW.md'),
        'utf8',
      );
      expect(repoSpec).toContain('export/csv.md');
      await expect(fs.access(worktreePath)).rejects.toThrow();

      // 9. Clicking `[ Config ]` on the pinned Dashboard Card sends a per-user Ephemeral Config Card (only visible to clicking user, zero main-group spam)!
      const groupMsgCountBeforeCfg = hub.groupMessages.length;
      const openCfgRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_dash_cfg', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner' },
            context: {
              open_chat_id: 'oc_export_group',
              open_message_id: boundProject.dashboardMessageId,
            },
            action: {
              value: {
                projectId: 'export-svc',
                action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
              },
            },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(openCfgRes.toast?.content).toContain('only visible to you');
      expect(hub.groupMessages.length).toBe(groupMsgCountBeforeCfg);
      expect(
        hub.ephemeralMessages.some(
          (m) =>
            m.chatId === 'oc_export_group' &&
            m.openId === 'ou_group_owner' &&
            JSON.stringify(m.card).includes('cfg.close'),
        ),
      ).toBe(true);
      expect(
        hub.threadReplies.some((r) => r.replyToMessageId === boundProject.dashboardMessageId),
      ).toBe(false);

      // 10. 2-step Dashboard `[ Revert ]` reverts the merged commit atomically!
      await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_rev_1', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner' },
            context: { open_chat_id: 'oc_export_group' },
            action: {
              value: {
                projectId: 'export-svc',
                taskSlug: 'add-csv-export',
                tab: 'history',
                page: 1,
                action: DASHBOARD_CARD_ACTIONS.BEGIN_REVERT,
              },
            },
          },
        },
        { needCheck: false },
      );
      const revConfirm = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_e2e_rev_2', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner' },
            context: { open_chat_id: 'oc_export_group' },
            action: {
              value: {
                projectId: 'export-svc',
                taskSlug: 'add-csv-export',
                tab: 'history',
                page: 1,
                action: DASHBOARD_CARD_ACTIONS.CONFIRM_REVERT,
              },
            },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(revConfirm.toast?.type).toBe('success');
      expect(store.readWorkflowState('export-svc', 'add-csv-export').stage).toBe('reverted');
      await expect(fs.access(path.join(boundProject.repoPath, 'src', 'csv.ts'))).rejects.toThrow();

      // 11. Graceful SIGTERM shutdown + fresh restart with `git worktree repair` migration self-healing!
      signals.emit('SIGTERM', 'SIGTERM');
      await daemon.waitUntilStopped();

      const mgr = new SingleWorktreeManager({ store });
      const prov2 = await mgr.provisionWorktree({ project: boundProject, slug: 'migrated-task' });
      await fs.writeFile(
        path.join(prov2.worktreePath, '.git'),
        'gitdir: /old-server/repos/export-svc/.git/worktrees/migrated-task\n',
        'utf8',
      );

      const signals2 = new EventEmitter() as EventEmitter & SignalTarget;
      const daemon2 = new SpecovoDaemon({
        homeDir: specovoHome,
        env: {
          PATH: process.env.PATH,
          HOME: tempRoot,
          FEISHU_APP_SECRET: 'e2e-feishu-secret',
          FAUX_API_KEY: 'e2e-api-key',
        },
        logger,
        signals: signals2,
        allowNode24: true,
        workflow: { models, useHerdrSupervisor: false },
        gatewayOverrides: {
          createSdkClient: () => hub.client,
          createWsClient: () => hub.wsClient,
          createEventDispatcher: () =>
            new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
        },
      });
      await daemon2.start();
      const repairedPointer = await fs.readFile(path.join(prov2.worktreePath, '.git'), 'utf8');
      expect(repairedPointer).not.toContain('/old-server/');
      const statusRes = await runGit(prov2.worktreePath, ['status', '--porcelain']);
      expect(statusRes.exitCode).toBe(0);

      signals2.emit('SIGINT', 'SIGINT');
      await daemon2.waitUntilStopped();
    } finally {
      if (daemon.state !== 'stopped') {
        await daemon.stop('cleanup');
      }
    }
  }, 45_000);

  it('supports 1 Thread -> 0..N sequential workflows: feat-v1 with temporary coder override merges with main-group Merged Delivery Card broadcast, cleanly detaches thread back to repoPath with overrides cleared, and runs follow-up fix-v1-bug in the exact same thread with preserved history and zero override leak', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-e2e-multi-wf-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const reposDir = path.join(tempRoot, 'repos');
    const repoPath = path.join(reposDir, 'multi-wf-app');
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@specovo.dev']);
    await runGit(repoPath, ['config', 'user.name', 'SpecOvO Test']);
    await fs.writeFile(path.join(repoPath, 'README.md'), '# Multi-Workflow App\n', 'utf8');
    await fs.mkdir(path.join(repoPath, 'spec', 'specs'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'chore: initial commit']);

    const faux = fauxProvider({
      provider: 'faux-multi',
      models: [{ id: 'faux-multi-model' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const store = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
    });
    store.initializeSync(
      {
        ...createDefaultGlobalConfig(),
        workflow: {
          orchestrator: {
            provider: 'faux-multi',
            model: 'faux-multi-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
          idleTimeoutMinutes: 30,
        },
        development: {
          coder: { harness: 'claude', model: 'claude-sonnet-4-6', permission: 'auto' },
          reviewer: { harness: 'codex', permission: 'auto' },
          herdrIdleTimeoutMinutes: 15,
        },
      },
      {
        appId: 'cli_multi_wf_bot',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        domain: 'feishu',
        reposDir,
        globalAdmins: ['ou_global_admin'],
      },
    );
    store.writeProjectConfig({
      name: 'multi-wf-app',
      repoPath,
      chatId: 'oc_multi_group',
      maintainers: ['ou_group_owner'],
      members: ['ou_dev_member'],
      initialized: true,
    });
    store.ensureProjectMemoryFile('multi-wf-app');

    const hub = createE2EFeishuHub({
      oc_multi_group: {
        ownerId: 'ou_group_owner',
        managers: [],
        members: [
          { member_id: 'ou_group_owner', name: 'Grace Owner' },
          { member_id: 'ou_dev_member', name: 'Devon Member' },
          { member_id: 'ou_global_bot', name: 'SpecOvO' },
        ],
      },
    });

    const logger: DaemonLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    let runtimeRef!: SpecovoWorkflowRuntime;
    const observedBashCwds: Array<{ command: string; cwd: string }> = [];

    const daemon = new SpecovoDaemon({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
      logger,
      signals,
      allowNode24: true,
      workflow: {
        models,
        useHerdrSupervisor: false,
        lazyChangeIntake: true,
        bashExecutor: async (req) => {
          observedBashCwds.push({ command: req.command, cwd: req.cwd });
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execFileAsync = promisify(execFile);
          try {
            const { stdout, stderr } = await execFileAsync('/bin/bash', ['-c', req.command], {
              cwd: req.cwd,
              env: { ...process.env, ...req.env },
            });
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof e.code === 'number' ? e.code : 1,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? String(err),
            };
          }
        },
        onRuntimeCreated: (rt) => {
          runtimeRef = rt;
        },
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon.start();
    const gateway = daemon.getGateway() as unknown as GlobalFeishuGateway;
    const dispatcher = gateway.getGlobalConnection()!.eventDispatcher;

    try {
      const wt1 = store.paths.worktreeDir('multi-wf-app', 'feat-v1');
      const wt2 = store.paths.worktreeDir('multi-wf-app', 'fix-v1-bug');
      const plan1File = path.join(os.tmpdir(), `multi-wf-plan1-${Date.now()}.md`);
      await fs.writeFile(
        plan1File,
        [
          '# Feature V1',
          '',
          'Deliver Feature V1 with temporary codex coder override.',
          '',
          '1. Add feature v1 module. Clean additive feature. Adds src/v1.ts and spec/specs/core/v1.md.',
        ].join('\n'),
        'utf8',
      );

      // 1. Thread T1 (`om_t1_root`): Start Workflow #1 (`feat-v1`), record temporary coder override
      //    on `feat-v1`, run a `subagent_spawn` check, and submit zero-code plan for fast merge.
      faux.setResponses([
        // Orchestrator starts `feat-v1`
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot start feat-v1' })],
          { stopReason: 'toolUse' },
        ),
        // Orchestrator authors change files and persists temporary coder override on `feat-v1` before publishing Plan Approval Card
        async () => {
          store.updateWorkflowState('multi-wf-app', 'feat-v1', (cur) => ({
            ...cur,
            coder: { harness: 'codex', model: 'o3-mini' },
          }));
          await fs.mkdir(path.join(wt1, 'spec', 'changes', 'feat-v1', 'specs', 'core'), {
            recursive: true,
          });
          await fs.writeFile(
            path.join(wt1, 'spec', 'changes', 'feat-v1', 'proposal.md'),
            '# Proposal: Feature V1\n\nBuild feature V1.\n',
            'utf8',
          );
          await fs.writeFile(
            path.join(wt1, 'spec', 'changes', 'feat-v1', 'specs', 'core', 'v1.md'),
            '# Feature V1\n\nSupports V1 behavior.\n',
            'utf8',
          );
          await runGit(wt1, ['add', '-A']);
          await runGit(wt1, ['commit', '-m', 'plan(feat-v1): author v1 change']);
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', {
                command: `specovo-bot card approval --phase plan --file ${plan1File}`,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('Started `feat-v1` with codex/o3-mini override and posted Plan Review.'),
      ]);

      await gateway.router.handleIncomingEvent({
        event_id: 'evt_multi_1',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_t1_root',
          chat_id: 'oc_multi_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({
            text: '@_user_1 build feat-v1 and use codex o3-mini as coder for this one',
          }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' } }],
        },
      });

      const wf1BeforeMerge = store.readWorkflowState('multi-wf-app', 'feat-v1');
      expect(wf1BeforeMerge.stage).toBe('plan_review');
      expect(wf1BeforeMerge.coder).toEqual({ harness: 'codex', model: 'o3-mini' });
      const canonicalThreadT1 = wf1BeforeMerge.threadId;

      // 2. Maintainer approves `feat-v1` (zero-code -> Orchestrator runs spec-sync, merges into `main`, and runs `specovo-bot finish`!)
      faux.setResponses([
        async () => {
          await fs.mkdir(path.join(wt1, 'spec', 'specs', 'core'), { recursive: true });
          await fs.writeFile(
            path.join(wt1, 'spec', 'specs', 'core', 'v1.md'),
            '# Feature V1\n\nSupports V1 behavior.\n',
            'utf8',
          );
          await fs.mkdir(path.join(wt1, 'spec', 'changes', 'archive'), { recursive: true });
          await runGit(wt1, [
            'mv',
            'spec/changes/feat-v1',
            'spec/changes/archive/2026-12-24-feat-v1',
          ]);
          await runGit(wt1, ['add', '-A']);
          await runGit(wt1, ['commit', '-m', 'sync(feat-v1): merge v1 spec and archive']);
          await runGit(repoPath, ['checkout', 'main']);
          await runGit(repoPath, [
            'merge',
            '--no-ff',
            'specovo/feat-v1',
            '-m',
            'merge(feat-v1): merge zero-code v1 spec into main',
          ]);
          return fauxAssistantMessage(
            [fauxToolCall('bash', { command: 'specovo-bot finish --branch main' })],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('Synced, merged, and finished `feat-v1`.'),
      ]);

      const plan1MsgId = runtimeRef.gate
        .getActiveApprovalSession('multi-wf-app', 'feat-v1', 'plan')!
        .getThreadCard()!.messageId!;
      const approve1 = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_multi_appr_1', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_group_owner', name: 'Grace Owner' },
            context: { open_chat_id: 'oc_multi_group', open_message_id: plan1MsgId },
            action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(approve1.toast?.type).toBe('success');
      await runtimeRef.gate.whenIdle();

      const wf1Merged = store.readWorkflowState('multi-wf-app', 'feat-v1');
      expect(wf1Merged.stage).toBe('merged');
      expect(wf1Merged.codeCommitSha).toBeTruthy();
      expect(hub.pinnedMessageIds).toContain(wf1Merged.progressMessageId);
      expect(hub.unpinnedMessageIds).toContain(wf1Merged.progressMessageId);

      // Assert #1: Old worktree was removed cleanly!
      await expect(fs.access(wt1)).rejects.toThrow();

      // Assert #2: Main-group headerless Merged Delivery Card broadcast was posted directly to `oc_multi_group`!
      const mergedBroadcast = hub.groupMessages.find(
        (m) =>
          m.chatId === 'oc_multi_group' &&
          m.cardId &&
          JSON.stringify(hub.cards.get(m.cardId)).includes("<text_tag color='green'>Merged</text_tag>"),
      );
      expect(mergedBroadcast).toBeDefined();
      const broadcastCard = hub.cards.get(mergedBroadcast!.cardId!)!;
      expect(broadcastCard.schema).toBe('2.0');
      expect(broadcastCard.header).toBeUndefined();
      const broadcastJson = JSON.stringify(broadcastCard);
      expect(broadcastJson).toContain('Feature V1');
      expect(broadcastJson).toContain('`feat-v1`');
      expect(broadcastJson).toContain('`main`');
      expect(broadcastJson).toContain(wf1Merged.codeCommitSha!.slice(0, 7));

      // Assert #3: Thread T1's Orchestrator detached cleanly back to `repoPath` and cleared temporary overrides!
      const effAfterDetach = runtimeRef.orchestrator.resolveEffectiveConfigForThread(
        'multi-wf-app',
        canonicalThreadT1,
      );
      expect(effAfterDetach.development.coder.harness).toBe('claude');
      expect(effAfterDetach.development.coder.model).toBe('claude-sonnet-4-6');

      // 3. Immediately reply in the EXACT SAME Thread T1 reporting a follow-up bug!
      //    Orchestrator runs `pwd` (must be `repoPath`, NOT deleted `wt1`!), then `specovo-bot start fix-v1-bug`,
      //    then `pwd` again (now inside `wt2`!), while preserving 100% of Thread T1's `feat-v1` conversation history!
      let capturedFollowUpHistory = '';
      let capturedFollowUpSystemPrompt = '';
      observedBashCwds.length = 0;

      faux.setResponses([
        (ctx) => {
          capturedFollowUpHistory = JSON.stringify(ctx.messages.filter((m) => m.role !== 'system'));
          capturedFollowUpSystemPrompt = JSON.stringify(
            ctx.messages.filter((m) => m.role === 'system').at(-1),
          );
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', { command: 'pwd' }),
              fauxToolCall('bash', { command: 'specovo-bot start fix-v1-bug' }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'pwd' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Opened follow-up workflow `fix-v1-bug` in this same thread.'),
      ]);

      await gateway.router.handleIncomingEvent({
        event_id: 'evt_multi_2',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_t1_followup_bug',
          root_id: 'om_t1_root',
          thread_id: canonicalThreadT1,
          chat_id: 'oc_multi_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({
            text: 'Found a follow-up bug in feat-v1, please start a bugfix workflow here',
          }),
        },
      });

      // Thread T1's prior conversation history from `feat-v1` is preserved!
      expect(capturedFollowUpHistory).toContain('build feat-v1 and use codex o3-mini as coder');
      expect(capturedFollowUpHistory).toContain('Found a follow-up bug in feat-v1');
      // Pre-start prompt shows default coder (claude), NOT leaked codex/o3-mini!
      expect(capturedFollowUpSystemPrompt).not.toContain('o3-mini');

      // First `pwd` before `specovo-bot start fix-v1-bug` ran in primary `repoPath` (NOT deleted `wt1`)!
      expect(observedBashCwds[0]?.cwd).toBe(path.resolve(repoPath));
      // `pwd` after `specovo-bot start fix-v1-bug` ran in new Workflow #2 worktree `wt2`!
      expect(observedBashCwds.at(-1)?.cwd).toBe(path.resolve(wt2));

      // Workflow #2 (`fix-v1-bug`) exists in the same Thread T1 with ZERO leaked coder override!
      const wf2 = store.readWorkflowState('multi-wf-app', 'fix-v1-bug');
      expect(wf2.threadId).toBe(canonicalThreadT1);
      expect(wf2.stage).toBe('intake');
      expect(wf2.coder).toBeUndefined();
      const effWf2 = runtimeRef.orchestrator.resolveEffectiveConfigForThread(
        'multi-wf-app',
        canonicalThreadT1,
        'fix-v1-bug',
      );
      expect(effWf2.development.coder.harness).toBe('claude');
      expect(effWf2.development.coder.model).toBe('claude-sonnet-4-6');
      await expect(fs.access(wt2)).resolves.toBeUndefined();
    } finally {
      if (daemon.state !== 'stopped') {
        await daemon.stop('cleanup');
      }
    }
  }, 45_000);

  it('exercises SpecovoDaemon end-to-end quiescent single-card streaming, specovo-bot stage apply/verify + automatic tasks.md progress, and [ Stop ] interrupt + send_message resume', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-e2e-quiescent-'));
    const specovoHome = path.join(tempRoot, 'specovo-home');
    const reposDir = path.join(tempRoot, 'repos');
    const repoPath = path.join(reposDir, 'quiescent-app');
    await fs.mkdir(repoPath, { recursive: true });
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@specovo.dev']);
    await runGit(repoPath, ['config', 'user.name', 'SpecOvO Test']);
    await fs.writeFile(path.join(repoPath, 'README.md'), '# Quiescent App\n', 'utf8');
    await fs.mkdir(path.join(repoPath, 'spec', 'specs'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
    await fs.writeFile(path.join(repoPath, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'chore: initial commit']);

    const fauxOrch = fauxProvider({
      provider: 'faux-q-orch',
      models: [{ id: 'faux-q-orch-model' }],
    });
    const fauxSub = fauxProvider({
      provider: 'faux-q-sub',
      models: [{ id: 'faux-q-sub-model' }],
    });
    const models = createModels();
    models.setProvider(fauxOrch.provider);
    models.setProvider(fauxSub.provider);

    const store = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
    });
    store.initializeSync(
      {
        ...createDefaultGlobalConfig(),
        workflow: {
          orchestrator: {
            provider: 'faux-q-orch',
            model: 'faux-q-orch-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
          subagent: {
            provider: 'faux-q-sub',
            model: 'faux-q-sub-model',
            apiKeyEnvVar: 'FAUX_API_KEY',
          },
          idleTimeoutMinutes: 30,
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
          herdrIdleTimeoutMinutes: 15,
        },
      },
      {
        appId: 'cli_q_bot',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        domain: 'feishu',
        reposDir,
        globalAdmins: ['ou_global_admin'],
      },
    );
    store.writeProjectConfig({
      name: 'quiescent-app',
      repoPath,
      chatId: 'oc_q_group',
      maintainers: ['ou_group_owner'],
      members: ['ou_dev_member'],
      initialized: true,
    });
    store.ensureProjectMemoryFile('quiescent-app');

    const hub = createE2EFeishuHub({
      oc_q_group: {
        ownerId: 'ou_group_owner',
        managers: [],
        members: [
          { member_id: 'ou_group_owner', name: 'Grace Owner' },
          { member_id: 'ou_dev_member', name: 'Devon Member' },
          { member_id: 'ou_global_bot', name: 'SpecOvO' },
        ],
      },
    });

    const signals = new EventEmitter() as EventEmitter & SignalTarget;
    let runtimeRef!: SpecovoWorkflowRuntime;

    let subagentBlocked!: () => void;
    const subagentBlockedPromise = new Promise<void>((resolve) => {
      subagentBlocked = resolve;
    });
    let releaseResumedSubagent!: () => void;
    const resumedSubagentGate = new Promise<void>((resolve) => {
      releaseResumedSubagent = resolve;
    });

    const daemon = new SpecovoDaemon({
      homeDir: specovoHome,
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        FEISHU_APP_SECRET: 'e2e-feishu-secret',
        FAUX_API_KEY: 'e2e-api-key',
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      signals,
      allowNode24: true,
      workflow: {
        models,
        useHerdrSupervisor: false,
        lazyChangeIntake: true,
        progressHeartbeatIntervalMs: 40,
        bashExecutor: async (req) => {
          if (req.command === 'pause-for-stop') {
            subagentBlocked();
            return new Promise((resolve) => {
              const abortNow = () =>
                resolve({ exitCode: 130, stdout: '', stderr: 'aborted', cancelled: true });
              if (req.signal?.aborted) {
                abortNow();
                return;
              }
              req.signal?.addEventListener('abort', abortNow, { once: true });
            });
          }
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execFileAsync = promisify(execFile);
          try {
            const { stdout, stderr } = await execFileAsync('/bin/bash', ['-c', req.command], {
              cwd: req.cwd,
              env: { ...process.env, ...req.env },
            });
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof e.code === 'number' ? e.code : 1,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? String(err),
            };
          }
        },
        onRuntimeCreated: (rt) => {
          runtimeRef = rt;
        },
      },
      gatewayOverrides: {
        createSdkClient: () => hub.client,
        createWsClient: () => hub.wsClient,
        createEventDispatcher: () =>
          new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
      },
    });

    await daemon.start();
    const gateway = daemon.getGateway() as unknown as GlobalFeishuGateway;
    const dispatcher = gateway.getGlobalConnection()!.eventDispatcher;

    try {
      const worktreePath = store.paths.worktreeDir('quiescent-app', 'stream-stage-e2e');
      let spawnedId = '';

      // 1. User mentions @Bot -> Orchestrator runs `specovo-bot start`, writes `tasks.md`,
      //    runs `specovo-bot stage apply --note "Building module"`, and spawns a Subagent that pauses!
      fauxOrch.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot start stream-stage-e2e' })],
          { stopReason: 'toolUse' },
        ),
        async () => {
          const changeDir = path.join(worktreePath, 'spec', 'changes', 'stream-stage-e2e');
          await fs.mkdir(changeDir, { recursive: true });
          await fs.writeFile(
            path.join(changeDir, 'tasks.md'),
            '- [ ] 1.1 Implement core\n- [ ] 1.2 Add verification\n',
            'utf8',
          );
          return fauxAssistantMessage(
            [
              fauxToolCall('bash', {
                command: 'specovo-bot stage apply --note "Building module"',
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Run coder task',
              task: 'Implement core module.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          const match = /"id":"([a-z0-9]{6})"/.exec(JSON.stringify(ctx.messages.at(-1)));
          if (match?.[1]) {
            spawnedId = match[1];
          }
          return fauxAssistantMessage('Started coder subagent.');
        },
      ]);

      fauxSub.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'pause-for-stop' })],
          { stopReason: 'toolUse' },
        ),
        async () => {
          await resumedSubagentGate;
          const tasksFile = path.join(
            worktreePath,
            'spec',
            'changes',
            'stream-stage-e2e',
            'tasks.md',
          );
          await fs.writeFile(
            tasksFile,
            '- [x] 1.1 Implement core\n- [x] 1.2 Add verification\n',
            'utf8',
          );
          return fauxAssistantMessage('Implemented core and checked all tasks.');
        },
      ]);

      await gateway.router.handleIncomingEvent({
        event_id: 'evt_q_1',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_q_root',
          chat_id: 'oc_q_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 build stream-stage-e2e' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' } }],
        },
      });

      await subagentBlockedPromise;
      expect(spawnedId).toMatch(/^[a-z0-9]{6}$/);

      const wfAfterApply = store.readWorkflowState('quiescent-app', 'stream-stage-e2e');
      expect(wfAfterApply.stage).toBe('coding');
      expect(JSON.stringify(hub.cards.get(wfAfterApply.progressCardId!))).toContain(
        'Apply (0/2 tasks)',
      );
      expect(JSON.stringify(hub.cards.get(wfAfterApply.progressCardId!))).toContain(
        'Building module',
      );

      // 2. Member clicks `[ Stop ]` via Feishu `card.action.trigger` -> interrupts Subagent non-destructively!
      const stopRes = (await dispatcher.invoke(
        {
          schema: '2.0',
          header: { event_id: 'evt_q_stop', event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_dev_member' },
            context: { open_chat_id: 'oc_q_group' },
            action: {
              value: {
                action: STREAMING_CARD_ACTIONS.STOP,
                scope: 'bound_group',
                projectId: 'quiescent-app',
                threadId: wfAfterApply.threadId,
              },
            },
          },
        },
        { needCheck: false },
      )) as FeishuCardActionResponse;
      expect(stopRes.toast).toEqual({ type: 'info', content: 'Stopped current execution' });
      expect(
        runtimeRef.orchestrator
          .getThreadSubagentStatuses('quiescent-app', wfAfterApply.threadId)
          .find((s) => s.id === spawnedId)?.status,
      ).toBe('interrupted');
      await expect(fs.access(worktreePath)).resolves.toBeUndefined();

      // 3. Follow-up user message resumes Subagent via `send_message`, ticks tasks.md, and
      //    Orchestrator transitions via `specovo-bot stage verify --note "All tasks verified"` on ONE single card!
      const replyCardsBeforeResume = hub.threadReplies.filter((r) => Boolean(r.cardId)).length;
      fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('send_message', {
              id: spawnedId,
              message: 'Continue and finish all tasks.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Resumed coder subagent.'),
        fauxAssistantMessage(
          [
            fauxToolCall('bash', {
              command: 'specovo-bot stage verify --note "All tasks verified"',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('All tasks complete and stage moved to Verify.'),
      ]);

      await gateway.router.handleIncomingEvent({
        event_id: 'evt_q_2',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_dev_member' } },
        message: {
          message_id: 'om_q_resume',
          root_id: 'om_q_root',
          thread_id: wfAfterApply.threadId,
          chat_id: 'oc_q_group',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'Resume and finish the tasks' }),
        },
      });
      releaseResumedSubagent();
      await runtimeRef.gate.whenIdle();

      // Strictly 1 card created for the entire resume -> subagent completion -> stage verify -> final reply flow!
      const resumeCards = hub.threadReplies
        .slice(replyCardsBeforeResume)
        .filter((r) => Boolean(r.cardId));
      expect(resumeCards).toHaveLength(1);
      const resumeCardFinal = hub.cards.get(resumeCards[0]!.cardId!)!;
      expect(resumeCardFinal.config?.streaming_mode).toBe(false);
      const resumeCardJson = JSON.stringify(resumeCardFinal);
      expect(resumeCardJson).not.toContain('str_stop_btn');
      expect(resumeCardJson).toContain('✓ Subagent ');
      expect(resumeCardJson).toContain(
        'All tasks complete and stage moved to Verify.',
      );

      // Workflow Card reflects `verifying`, `Apply (2/2 tasks)`, `Tasks (2 / 2)`, and stage note!
      const wfAfterVerify = store.readWorkflowState('quiescent-app', 'stream-stage-e2e');
      expect(wfAfterVerify.stage).toBe('verifying');
      const wfCardJson = JSON.stringify(hub.cards.get(wfAfterVerify.progressCardId!));
      expect(wfCardJson).toContain('Apply (2/2 tasks)');
      expect(wfCardJson).toContain('Tasks (2 / 2)');
      expect(wfCardJson).toContain('All tasks verified');
    } finally {
      if (daemon.state !== 'stopped') {
        await daemon.stop('cleanup');
      }
    }
  }, 45_000);
});

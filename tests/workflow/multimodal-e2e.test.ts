import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type ImageContent,
  type TextContent,
  type UserMessage,
} from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildGenericSubagentSystemPrompt,
  buildOrchestratorSystemPrompt,
  type SandboxedBashExecutor,
} from '../../src/agents/index.js';
import {
  FEISHU_CARD_UPGRADE_PLACEHOLDER,
  FeishuThreadRouter,
} from '../../src/feishu/gateway/index.js';
import type { FeishuSdkClient } from '../../src/feishu/types.js';
import { parseReviewMarkdown } from '../../src/feishu/docs/index.js';
import { SpecovoStore } from '../../src/storage/index.js';
import {
  BotControlServer,
  FeishuBotSessionManager,
  createSpecovoWorkflowRuntime,
  runStartupCrashAndOfflineRecovery,
} from '../../src/workflow/index.js';

const execFileAsync = promisify(execFile);

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Real PNG generator (CRC32 + IHDR + IDAT + IEND) — supports >2000x2000 images
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number] = [24, 144, 255, 255],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = 1 + width * 4;
  const row = Buffer.alloc(rowLen);
  row[0] = 0; // filter: none
  for (let x = 0; x < width; x += 1) {
    const offset = 1 + x * 4;
    row[offset] = rgba[0];
    row[offset + 1] = rgba[1];
    row[offset + 2] = rgba[2];
    row[offset + 3] = rgba[3];
  }
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    row.copy(raw, y * rowLen);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function createInitializedGitRepo(repoPath: string): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoPath });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoPath });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });
  await fs.writeFile(path.join(repoPath, 'README.md'), '# Demo Project\n', 'utf8');
  await fs.mkdir(path.join(repoPath, 'spec'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'spec', 'OVERVIEW.md'), '# Overview\n', 'utf8');
  await fs.writeFile(path.join(repoPath, 'spec', 'CONSTITUTION.md'), '# Constitution\n', 'utf8');
  await execFileAsync('git', ['add', '-A'], { cwd: repoPath });
  await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoPath });
}

interface MockFeishuEnv {
  readonly client: FeishuSdkClient;
  readonly resourceCalls: Array<{
    readonly message_id: string;
    readonly file_key: string;
    readonly type: string;
  }>;
  readonly repliedCards: Array<{
    readonly replyToMessageId: string;
    readonly messageId: string;
    readonly cardId: string;
  }>;
  readonly repliedTextMessages: Array<{
    readonly replyToMessageId: string;
    readonly messageId: string;
    readonly text: string;
  }>;
  readonly updatedTextMessages: Array<{
    readonly messageId: string;
    readonly text: string;
  }>;
  readonly createdCards: Array<{
    readonly cardId: string;
    readonly rawCardJson: string;
  }>;
  readonly updatedCards: Array<{
    readonly cardId: string;
    readonly sequence: number;
    readonly rawCardJson: string;
  }>;
  readonly createdMainMessages: Array<{
    readonly receiveId: string;
    readonly messageId: string;
    readonly content: string;
  }>;
  readonly resources: Map<string, { readonly buffer: Buffer; readonly contentType?: string }>;
  readonly getMessages: Map<string, Record<string, unknown>>;
  readonly threadListItems: Map<string, Array<Record<string, unknown>>>;
  setDefaultReplyThreadId(tid: string): void;
}

function createMockFeishuClient(): MockFeishuEnv {
  let cardSeq = 0;
  let msgSeq = 0;
  let docSeq = 0;
  const resourceCalls: MockFeishuEnv['resourceCalls'] = [];
  const repliedCards: MockFeishuEnv['repliedCards'] = [];
  const repliedTextMessages: MockFeishuEnv['repliedTextMessages'] = [];
  const updatedTextMessages: MockFeishuEnv['updatedTextMessages'] = [];
  const createdCards: MockFeishuEnv['createdCards'] = [];
  const updatedCards: MockFeishuEnv['updatedCards'] = [];
  const createdMainMessages: MockFeishuEnv['createdMainMessages'] = [];
  const resources = new Map<string, { readonly buffer: Buffer; readonly contentType?: string }>();
  const getMessages = new Map<string, Record<string, unknown>>();
  const threadListItems = new Map<string, Array<Record<string, unknown>>>();
  let defaultReplyThreadId = 'omt_thread_1';

  const messageResourceApi = {
    get: async (req: {
      path: { message_id: string; file_key: string };
      params: { type: string };
    }) => {
      resourceCalls.push({
        message_id: req.path.message_id,
        file_key: req.path.file_key,
        type: req.params.type,
      });
      const hit =
        resources.get(`${req.path.message_id}:${req.path.file_key}`) ??
        resources.get(req.path.file_key);
      if (!hit) {
        throw new Error(`Resource not found: ${req.path.file_key}`);
      }
      return {
        getReadableStream: () => Readable.from([hit.buffer]),
        headers: hit.contentType ? { 'content-type': hit.contentType } : {},
      };
    },
  };

  const messageApi = {
    reply: async (req: {
      path: { message_id: string };
      data: { msg_type: string; content: string; reply_in_thread?: boolean };
    }) => {
      const messageId = `om_bot_${++msgSeq}`;
      let cardId = '';
      let plainText = '';
      try {
        const parsed = JSON.parse(req.data.content) as {
          data?: { card_id?: string };
          text?: string;
        };
        cardId = parsed.data?.card_id ?? '';
        plainText = typeof parsed.text === 'string' ? parsed.text : '';
      } catch {
        // non-card reply
      }
      if (cardId) {
        repliedCards.push({
          replyToMessageId: req.path.message_id,
          messageId,
          cardId,
        });
      }
      if (req.data.msg_type === 'text' && plainText) {
        repliedTextMessages.push({
          replyToMessageId: req.path.message_id,
          messageId,
          text: plainText,
        });
      }
      return {
        code: 0,
        data: {
          message_id: messageId,
          thread_id: defaultReplyThreadId,
        },
      };
    },
    update: async (req: {
      path: { message_id: string };
      data: { msg_type: string; content: string };
    }) => {
      if (req.data.msg_type === 'text') {
        const parsed = JSON.parse(req.data.content) as { text?: string };
        updatedTextMessages.push({
          messageId: req.path.message_id,
          text: parsed.text ?? '',
        });
      }
      return { code: 0 };
    },
    create: async (req: {
      params: { receive_id_type: string };
      data: { receive_id: string; msg_type: string; content: string };
    }) => {
      const messageId = `om_main_${++msgSeq}`;
      createdMainMessages.push({
        receiveId: req.data.receive_id,
        messageId,
        content: req.data.content,
      });
      return {
        code: 0,
        data: { message_id: messageId },
      };
    },
    get: async (req: { path: { message_id: string } }) => {
      const item = getMessages.get(req.path.message_id);
      return {
        code: 0,
        data: { items: item ? [item] : [] },
      };
    },
    list: async (req: {
      params: { container_id_type: string; container_id: string };
    }) => {
      const items = threadListItems.get(req.params.container_id) ?? [];
      return {
        code: 0,
        data: { has_more: false, items },
      };
    },
  };

  const client = {
    im: {
      v1: {
        message: messageApi,
        messageResource: messageResourceApi,
        pin: {
          create: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          list: async () => ({ code: 0, data: { items: [] } }),
        },
      },
      message: messageApi,
      messageResource: messageResourceApi,
      pin: {
        create: async () => ({ code: 0 }),
        delete: async () => ({ code: 0 }),
        list: async () => ({ code: 0, data: { items: [] } }),
      },
    },
    cardkit: {
      v1: {
        card: {
          create: async (req?: { data?: { data?: string } }) => {
            const cardId = `card_${++cardSeq}`;
            createdCards.push({
              cardId,
              rawCardJson: req?.data?.data ?? '',
            });
            return { code: 0, data: { card_id: cardId } };
          },
          update: async (req?: {
            path?: { card_id?: string };
            data?: { sequence?: number; card?: { data?: string } };
          }) => {
            updatedCards.push({
              cardId: req?.path?.card_id ?? '',
              sequence: req?.data?.sequence ?? 0,
              rawCardJson: req?.data?.card?.data ?? '',
            });
            return { code: 0 };
          },
          settings: async () => ({ code: 0 }),
        },
        cardElement: {
          content: async () => ({ code: 0 }),
          update: async () => ({ code: 0 }),
        },
      },
    },
    docx: {
      v1: {
        document: {
          create: async () => ({
            code: 0,
            data: { document: { document_id: `doc_${++docSeq}` } },
          }),
          get: async () => ({ code: 0, data: { document: { revision_id: 1 } } }),
        },
        documentBlock: {
          list: async () => ({ code: 0, data: { items: [] } }),
          get: async () => ({ code: 0, data: { block: { children: [] } } }),
          patch: async () => ({ code: 0 }),
        },
        documentBlockChildren: {
          create: async () => ({
            code: 0,
            data: { children: [{ block_id: `blk_${++docSeq}` }] },
          }),
          batchDelete: async () => ({ code: 0 }),
        },
        documentBlockDescendant: {
          create: async () => ({
            code: 0,
            data: { children: [{ block_id: `blk_${++docSeq}` }] },
          }),
        },
      },
      document: {
        create: async () => ({
          code: 0,
          data: { document: { document_id: `doc_${++docSeq}` } },
        }),
        get: async () => ({ code: 0, data: { document: { revision_id: 1 } } }),
      },
      documentBlock: {
        list: async () => ({ code: 0, data: { items: [] } }),
        get: async () => ({ code: 0, data: { block: { children: [] } } }),
        patch: async () => ({ code: 0 }),
      },
      documentBlockChildren: {
        create: async () => ({
          code: 0,
          data: { children: [{ block_id: `blk_${++docSeq}` }] },
        }),
        batchDelete: async () => ({ code: 0 }),
      },
      documentBlockDescendant: {
        create: async () => ({
          code: 0,
          data: { children: [{ block_id: `blk_${++docSeq}` }] },
        }),
      },
    },
    drive: {
      v1: {
        file: {
          list: async () => ({ code: 0, data: { files: [] } }),
          createFolder: async () => ({
            code: 0,
            data: { token: `fld_${++docSeq}` },
          }),
        },
        permissionPublic: {
          patch: async () => ({ code: 0 }),
        },
      },
      file: {
        list: async () => ({ code: 0, data: { files: [] } }),
        createFolder: async () => ({
          code: 0,
          data: { token: `fld_${++docSeq}` },
        }),
      },
      permissionPublic: {
        patch: async () => ({ code: 0 }),
      },
    },
    request: async () => ({ code: 0, data: {} }),
  } as unknown as FeishuSdkClient;

  return {
    client,
    resourceCalls,
    repliedCards,
    repliedTextMessages,
    updatedTextMessages,
    createdCards,
    updatedCards,
    createdMainMessages,
    resources,
    getMessages,
    threadListItems,
    setDefaultReplyThreadId: (tid: string) => {
      defaultReplyThreadId = tid;
    },
  };
}

function getLastUserMessage(ctx: AiContext): UserMessage | undefined {
  for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
    const msg = ctx.messages[i];
    if (msg && msg.role === 'user') {
      return msg;
    }
  }
  return undefined;
}

function userMessageToText(msg: UserMessage | undefined): string {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  return msg.content
    .filter((b): b is TextContent => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function userMessageImages(msg: UserMessage | undefined): ImageContent[] {
  if (!msg || typeof msg.content === 'string') return [];
  return msg.content.filter((b): b is ImageContent => b.type === 'image');
}

async function setupProjectWorkspace(
  projectId: string,
  fauxProviderId: string,
  fauxModelId: string,
): Promise<{
  tempRoot: string;
  specovoHome: string;
  repoPath: string;
  store: SpecovoStore;
}> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `specovo-mm-e2e-${projectId}-`));
  tempRoots.push(tempRoot);
  const specovoHome = path.join(tempRoot, 'specovo-home');
  const repoPath = path.join(tempRoot, 'repos', projectId);
  await createInitializedGitRepo(repoPath);

  const store = new SpecovoStore({ homeDir: specovoHome });
  await store.initialize();
  store.writeFeishuConfig({
    appId: 'cli_test_mm',
    appSecretEnvVar: 'FEISHU_APP_SECRET',
    botOpenId: 'ou_bot_specovo',
    domain: 'feishu',
    reposDir: path.join(tempRoot, 'repos'),
    globalAdmins: ['ou_admin_1'],
  });
  store.writeGlobalConfig({
    workflow: {
      orchestrator: {
        provider: fauxProviderId,
        model: fauxModelId,
        thinkingLevel: 'off',
      },
      subagent: {
        provider: fauxProviderId,
        model: fauxModelId,
        thinkingLevel: 'off',
      },
      idleTimeoutMinutes: 30,
      web: { enabled: false },
    },
    development: {
      coder: { harness: 'codex' },
      reviewer: { harness: 'claude' },
      herdrIdleTimeoutMinutes: 30,
    },
  });
  store.writeProjectConfig({
    name: projectId,
    repoPath,
    chatId: `oc_group_${projectId}`,
    initialized: true,
    maintainers: ['ou_zaber'],
    members: ['ou_dev_2'],
  });
  return { tempRoot, specovoHome, repoPath, store };
}

const noopBashExecutor: SandboxedBashExecutor = async () => ({
  exitCode: 0,
  stdout: 'ok\n',
  stderr: '',
  durationMs: 1,
});

describe('Multimodal End-to-End Integration (Tasks 1.3–1.6)', () => {
  it('1) routes bound-group post (text + inline img + oversized PNG-as-file + .sql) into multimodal Orchestrator turn and lets Subagent read >2000x2000 PNG via createReadTool({ images }) with unchanged subagent_spawn schema', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-1',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('alpha', 'faux-mm-1', 'faux-mm-vision');
    const feishu = createMockFeishuClient();

    const smallPng = createSolidPng(32, 24, [10, 200, 120, 255]);
    const oversizedPng = createSolidPng(2200, 2100, [255, 80, 40, 255]);
    const sqlBytes = Buffer.from('CREATE TABLE items (id INT PRIMARY KEY);\n', 'utf8');

    feishu.resources.set('om_post_1:img_v3_inline', {
      buffer: smallPng,
      contentType: 'image/png',
    });
    feishu.resources.set('om_post_1:file_v3_oversized', {
      buffer: oversizedPng,
      contentType: 'application/octet-stream',
    });
    feishu.resources.set('om_post_1:file_v3_schema', {
      buffer: sqlBytes,
      contentType: 'application/sql',
    });

    const capturedOrchestratorContexts: AiContext[] = [];
    let capturedSubagentReadResultImages = 0;
    let capturedSubagentReadError = '';
    let capturedStagedOversizedPath = '';

    faux.setResponses([
      // Turn 1 (Orchestrator): inspect multimodal user message + tool schemas, then spawn Subagent
      (ctx) => {
        capturedOrchestratorContexts.push(ctx);
        const userMsg = getLastUserMessage(ctx);
        const text = userMessageToText(userMsg);
        const match = /original_name="mockup &quot;v2&quot;\.png"[^>]*path="([^"]+)"/.exec(text);
        capturedStagedOversizedPath = match?.[1] ?? '';
        return fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Inspect oversized mockup screenshot',
              task: `Read ${capturedStagedOversizedPath} using the read tool and confirm dimensions.`,
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // Turn 2 (Orchestrator after subagent_spawn returns): yield to idle while subagent runs
      () => fauxAssistantMessage('Delegated oversized screenshot inspection to subagent.'),
      // Turn 3 (Subagent): call read({ path }) on the >2000x2000 PNG
      () =>
        fauxAssistantMessage(
          [fauxToolCall('read', { path: capturedStagedOversizedPath })],
          { stopReason: 'toolUse' },
        ),
      // Turn 4 (Subagent after read tool): inspect toolResult image blocks and answer
      (ctx) => {
        const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
        const lastToolRes = toolResults.at(-1);
        if (lastToolRes && lastToolRes.role === 'toolResult') {
          capturedSubagentReadResultImages = lastToolRes.content.filter(
            (b) => b.type === 'image',
          ).length;
          if (lastToolRes.isError) {
            capturedSubagentReadError = lastToolRes.content
              .filter((b): b is TextContent => b.type === 'text')
              .map((b) => b.text)
              .join('\n');
          }
        }
        return fauxAssistantMessage('Oversized screenshot loaded cleanly via read tool.');
      },
      // Turn 5 (Orchestrator Mailbox wakeup after Subagent completion)
      () => fauxAssistantMessage('Both inline images and subagent read verified.'),
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
    });

    const router = new FeishuThreadRouter({
      store: {
        readFeishuConfig: () => store.readFeishuConfig(),
        getProject: (id) => store.getProject(id),
        findProjectByChatId: (chatId) => store.findProjectByChatId(chatId),
        listProjects: () => store.listProjects(),
        updateProjectRoles: (id, roles) => store.updateProjectRoles(id, roles),
      },
      roleSync: {
        resolveUserRole: async () => 'Maintainer',
        getKnownMemberName: () => 'Zaber',
      } as never,
      getClient: () => feishu.client,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      onOrchestratorTurn: (turn) => runtime.handleRoutedTurn(turn),
    });

    try {
      const outcome = await router.handleIncomingMessage('alpha', {
        event_id: 'evt_post_1',
        sender: {
          sender_id: { open_id: 'ou_zaber' },
          sender_type: 'user',
        },
        message: {
          message_id: 'om_post_1',
          chat_id: 'oc_group_alpha',
          chat_type: 'group',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              title: '',
              content: [
                [
                  { tag: 'at', user_id: 'ou_bot_specovo', user_name: 'SpecOvO' },
                  { tag: 'text', text: ' Compare screenshot with UI mockup' },
                ],
                [{ tag: 'img', image_key: 'img_v3_inline' }],
              ],
              files: [
                { file_key: 'file_v3_oversized', file_name: 'mockup "v2".png' },
                { file_key: 'file_v3_schema', file_name: 'schema.sql' },
                { file_key: 'file_v3_folder', file_name: 'ignored-dir', is_folder: true },
              ],
            },
          }),
          mentions: [
            {
              key: '@_user_1',
              id: { open_id: 'ou_bot_specovo' },
              name: 'SpecOvO',
            },
          ],
        },
      });

      expect(outcome.kind).toBe('routed_to_orchestrator');
      await runtime.gate.whenIdle();

      expect(capturedOrchestratorContexts.length).toBeGreaterThanOrEqual(1);
      const firstCtx = capturedOrchestratorContexts[0]!;
      const userMsg = getLastUserMessage(firstCtx);
      const text = userMessageToText(userMsg);
      const images = userMessageImages(userMsg);

      // Verify multimodal UserMessage contents & magic-byte promotion of PNG-as-file
      expect(text).toContain('Compare screenshot with UI mockup');
      expect(text).toContain('<attachment n="1" kind="image" mime="image/png"');
      expect(text).not.toMatch(/<attachment n="1"[^>]*original_name=/);
      expect(text).toContain(
        '<attachment n="2" kind="image" original_name="mockup &quot;v2&quot;.png" mime="image/png"',
      );
      expect(text).toContain(
        '<attachment n="3" kind="file" original_name="schema.sql" mime="application/sql"',
      );
      expect(text).not.toContain('ignored-dir');
      expect(images).toHaveLength(2);
      expect(capturedStagedOversizedPath).toContain(
        path.join('projects', 'alpha', 'artifacts', 'attachments', 'img-'),
      );

      // Verify subagent_spawn and send_message parameter schemas have ZERO `images` bloat
      const offeredTools = firstCtx.messages.flatMap((m) =>
        m.role === 'system' ? (m.toolsAdded ?? []) : [],
      );
      const spawnTool = offeredTools.find((t) => t.name === 'subagent_spawn');
      const sendTool = offeredTools.find((t) => t.name === 'send_message');
      expect(
        Object.keys(
          (spawnTool?.parameters as { properties?: Record<string, unknown> })?.properties ?? {},
        ).sort(),
      ).toEqual(['description', 'task']);
      expect(
        Object.keys(
          (sendTool?.parameters as { properties?: Record<string, unknown> })?.properties ?? {},
        ).sort(),
      ).toEqual(['id', 'message']);

      // Verify Subagent's createReadTool({ images }) loaded & shrank the >2000x2000 PNG cleanly!
      expect(capturedSubagentReadError).toBe('');
      expect(capturedSubagentReadResultImages).toBe(1);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it('2) preserves ImageContent blocks when mid-run steer arrives with an image attachment', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-2',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('beta', 'faux-mm-2', 'faux-mm-vision');
    const feishu = createMockFeishuClient();

    const steerPng = createSolidPng(40, 30, [200, 40, 220, 255]);
    feishu.resources.set('om_steer_img:img_v3_steer', {
      buffer: steerPng,
      contentType: 'image/png',
    });

    let signalToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      signalToolStarted = resolve;
    });
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    const blockingBash: SandboxedBashExecutor = async () => {
      signalToolStarted();
      await toolGate;
      return { exitCode: 0, stdout: 'done\n', stderr: '', durationMs: 1 };
    };

    const capturedAfterSteer: UserMessage[] = [];
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'echo working' })],
          { stopReason: 'toolUse' },
        ),
      (ctx) => {
        for (const msg of ctx.messages) {
          if (msg.role === 'user') {
            capturedAfterSteer.push(msg);
          }
        }
        return fauxAssistantMessage('Saw your steered screenshot and updated.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: blockingBash,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
    });

    try {
      const turn1Promise = runtime.handleRoutedTurn({
        projectId: 'beta',
        chatId: 'oc_group_beta',
        threadId: 'thread_om_root_steer',
        rootMessageId: 'om_root_steer',
        messageId: 'om_root_steer',
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: true,
        isNewThread: true,
        text: 'Start working on the header',
        rawText: '@SpecOvO Start working on the header',
        timestamp: new Date().toISOString(),
      });

      await toolStarted;

      // Deliver a mid-run image attachment in the same thread while Orchestrator is actively running!
      await runtime.handleRoutedTurn({
        projectId: 'beta',
        chatId: 'oc_group_beta',
        threadId: 'thread_om_root_steer',
        rootMessageId: 'om_root_steer',
        parentMessageId: 'om_root_steer',
        messageId: 'om_steer_img',
        messageType: 'image',
        rawContent: JSON.stringify({ image_key: 'img_v3_steer' }),
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: false,
        isNewThread: false,
        text: '',
        rawText: '',
        segments: [{ kind: 'attachment', sourceType: 'image', resourceKey: 'img_v3_steer' }],
        hasAttachments: true,
        timestamp: new Date().toISOString(),
      });

      releaseTool();
      await turn1Promise;

      const steeredUserMsg = capturedAfterSteer.find((m) =>
        userMessageToText(m).includes('<attachment n="1" kind="image"'),
      );
      expect(steeredUserMsg).toBeDefined();
      expect(userMessageImages(steeredUserMsg)).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('3) short-circuits duplicate messageId via pi-durable submissionByRequest before calling im.v1.messageResource (including after thread hibernation)', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-3',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('gamma', 'faux-mm-3', 'faux-mm-vision');
    const feishu = createMockFeishuClient();

    feishu.resources.set('om_dup_1:img_v3_dup', {
      buffer: createSolidPng(16, 16),
      contentType: 'image/png',
    });

    faux.setResponses([() => fauxAssistantMessage('First delivery handled.')]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
    });

    const dupTurn = {
      projectId: 'gamma',
      chatId: 'oc_group_gamma',
      threadId: 'thread_om_dup_1',
      rootMessageId: 'om_dup_1',
      messageId: 'om_dup_1',
      messageType: 'image',
      rawContent: JSON.stringify({ image_key: 'img_v3_dup' }),
      senderId: 'ou_zaber',
      senderName: 'Zaber',
      senderRole: 'Maintainer' as const,
      isBotMention: true,
      isNewThread: true,
      text: '',
      rawText: '',
      segments: [
        { kind: 'attachment' as const, sourceType: 'image' as const, resourceKey: 'img_v3_dup' },
      ],
      hasAttachments: true,
      timestamp: new Date().toISOString(),
    };

    try {
      await runtime.handleRoutedTurn(dupTurn);
      expect(feishu.resourceCalls).toHaveLength(1);
      expect(feishu.repliedCards).toHaveLength(1);

      // Replay while session is hot in memory -> short-circuits immediately!
      await runtime.handleRoutedTurn(dupTurn);
      expect(feishu.resourceCalls).toHaveLength(1);
      expect(feishu.repliedCards).toHaveLength(1);

      // Hibernate thread so session leaves memory -> replay still short-circuits via persisted storage!
      await runtime.orchestrator.hibernateThread('gamma', 'thread_om_dup_1');
      await runtime.handleRoutedTurn(dupTurn);
      expect(feishu.resourceCalls).toHaveLength(1);
      expect(feishu.repliedCards).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('4) records StreamingReplyCard, ApprovalCard, ThreadProgressCard, and Merged Delivery Card summaries in state/bot-cards.json and resolves quotes losslessly (beating Feishu upgrade placeholder)', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-4',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('delta', 'faux-mm-4', 'faux-mm-vision');
    const feishu = createMockFeishuClient();

    const capturedPrompts: string[] = [];
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          '1. Use token bucket rate limiting.\n2. Persist metrics under `metrics.json`.',
        ),
      (ctx) => {
        capturedPrompts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Updated point 2 as requested.');
      },
      (ctx) => {
        capturedPrompts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Addressed your Approval Card question.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
    });

    try {
      // A. First turn creates and seals a StreamingReplyCard -> recorded in state/bot-cards.json
      await runtime.handleRoutedTurn({
        projectId: 'delta',
        chatId: 'oc_group_delta',
        threadId: 'thread_om_qroot',
        rootMessageId: 'om_qroot',
        messageId: 'om_qroot',
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: true,
        isNewThread: true,
        text: 'Propose rate limiting design',
        rawText: '@SpecOvO Propose rate limiting design',
        timestamp: new Date().toISOString(),
      });

      const streamingCardMsgId = feishu.repliedCards[0]!.messageId;
      const recordedReply = store.getProjectBotCardSummary('delta', streamingCardMsgId);
      expect(recordedReply?.markdown).toContain('Use token bucket rate limiting.');
      expect(recordedReply?.kind).toBe('streaming_reply');

      // Simulate Feishu returning the CardKit 2.0 upgrade placeholder on im.v1.message.get!
      feishu.getMessages.set(streamingCardMsgId, {
        message_id: streamingCardMsgId,
        msg_type: 'interactive',
        body: { content: JSON.stringify({ title: FEISHU_CARD_UPGRADE_PLACEHOLDER }) },
      });

      // Quote the sealed StreamingReplyCard in-thread (`parent_id !== root_id`)
      await runtime.handleRoutedTurn({
        projectId: 'delta',
        chatId: 'oc_group_delta',
        threadId: 'thread_om_qroot',
        rootMessageId: 'om_qroot',
        parentMessageId: streamingCardMsgId,
        messageId: 'om_quote_stream',
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: false,
        isNewThread: false,
        text: 'Revise point 2 to use SQLite instead',
        rawText: 'Revise point 2 to use SQLite instead',
        timestamp: new Date().toISOString(),
      });

      expect(capturedPrompts[0]).toContain('<quote sender="SpecOvO">');
      expect(capturedPrompts[0]).toContain('Persist metrics under `metrics.json`.');
      expect(capturedPrompts[0]).toContain('Revise point 2 to use SQLite instead');
      expect(capturedPrompts[0]).not.toContain(FEISHU_CARD_UPGRADE_PLACEHOLDER);

      // B. Start workflow + publish ApprovalCard -> records ThreadProgressCard & ApprovalCard summaries
      await runtime.gate.startWorkflowIntake({
        projectId: 'delta',
        slug: 'rate-limit',
        threadId: 'thread_om_qroot',
        rootMessageId: 'om_qroot',
        requesterId: 'ou_zaber',
        requesterName: 'Zaber',
        title: 'Add Rate Limiter',
      });

      const submitted = await runtime.gate.submitApprovalCard({
        projectId: 'delta',
        slug: 'rate-limit',
        phase: 'plan',
        replyToMessageId: 'om_qroot',
        submission: parseReviewMarkdown(
          [
            '# Rate Limiter Plan',
            '',
            'Protect public endpoints with per-tenant token buckets.',
            '',
            'Out of scope: Distributed Redis sync',
            '',
            '1. Default limit is 120 req/min per tenant. Configurable with a burst allowance of 30. Full token-bucket replenishment details follow.',
          ].join('\n'),
        ),
      });

      const approvalMsgId = submitted.approvalCardMessageId!;
      expect(approvalMsgId).toBeTruthy();
      const recordedApproval = store.getProjectBotCardSummary('delta', approvalMsgId);
      expect(recordedApproval?.markdown).toContain('Plan Review');
      expect(recordedApproval?.markdown).toContain('Rate Limiter Plan');
      expect(recordedApproval?.markdown).toContain('Default limit is 120 req/min per tenant');
      expect(recordedApproval?.kind).toBe('approval_card');

      const wfAfterApproval = store.readWorkflowState('delta', 'rate-limit');
      const progressMsgId =
        wfAfterApproval.progressCardMessageId ?? wfAfterApproval.progressMessageId;
      expect(progressMsgId).toBeTruthy();
      const recordedProgress = store.getProjectBotCardSummary('delta', progressMsgId!);
      expect(recordedProgress?.markdown).toContain('rate-limit');
      expect(recordedProgress?.kind).toBe('progress_card');

      feishu.getMessages.set(approvalMsgId, {
        message_id: approvalMsgId,
        msg_type: 'interactive',
        body: { content: JSON.stringify({ title: FEISHU_CARD_UPGRADE_PLACEHOLDER }) },
      });

      // Quote the ApprovalCard in-thread -> resolves ApprovalCard summary instead of placeholder!
      await runtime.handleRoutedTurn({
        projectId: 'delta',
        chatId: 'oc_group_delta',
        threadId: 'thread_om_qroot',
        rootMessageId: 'om_qroot',
        parentMessageId: approvalMsgId,
        messageId: 'om_quote_approval',
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: false,
        isNewThread: false,
        text: 'Bump the default limit to 300 req/min',
        rawText: 'Bump the default limit to 300 req/min',
        timestamp: new Date().toISOString(),
      });

      expect(capturedPrompts[1]).toContain('<quote sender="SpecOvO">');
      expect(capturedPrompts[1]).toContain('Default limit is 120 req/min per tenant');
      expect(capturedPrompts[1]).toContain('Bump the default limit to 300 req/min');
      expect(capturedPrompts[1]).not.toContain(FEISHU_CARD_UPGRADE_PLACEHOLDER);

      // C. Finish workflow -> Merged Delivery Card broadcast recorded in state/bot-cards.json
      await runtime.gate.finishWorkflow({
        projectId: 'delta',
        slug: 'rate-limit',
        operatorId: 'ou_zaber',
        targetBranch: 'main',
      });

      const mergedBroadcast = feishu.createdMainMessages.at(-1);
      expect(mergedBroadcast?.messageId).toBeTruthy();
      const recordedMerged = store.getProjectBotCardSummary(
        'delta',
        mergedBroadcast!.messageId,
      );
      expect(recordedMerged?.markdown).toContain('Merged');
      expect(recordedMerged?.markdown).toContain('rate-limit');
      expect(recordedMerged?.kind).toBe('merged_delivery');
    } finally {
      await runtime.dispose();
    }
  }, 25_000);

  it('5) catches up missed offline screenshot + text follow-up in a bound thread into multimodal XML <missed_messages> with inline ImageContent', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-5',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('epsilon', 'faux-mm-5', 'faux-mm-vision');
    const feishu = createMockFeishuClient();
    feishu.setDefaultReplyThreadId('omt_offline_1');

    const baseNowMs = 1_766_800_000_000;
    const offlinePng = createSolidPng(48, 36, [0, 180, 255, 255]);
    feishu.resources.set('om_off_img:img_v3_offline', {
      buffer: offlinePng,
      contentType: 'image/png',
    });

    const capturedRecoveryMessages: UserMessage[] = [];
    faux.setResponses([
      () => fauxAssistantMessage('Initial baseline turn complete.'),
      (ctx) => {
        const lastUser = getLastUserMessage(ctx);
        if (lastUser) {
          capturedRecoveryMessages.push(lastUser);
        }
        return fauxAssistantMessage('Got your offline screenshot and aligned the header.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      now: () => new Date(baseNowMs),
    });

    const botControl = new BotControlServer({
      store,
      configPanel: {} as never,
      dashboard: {} as never,
    });
    const botSessions = new FeishuBotSessionManager({
      store,
      models,
      botControl,
      getClient: () => feishu.client,
      getBotName: () => 'SpecOvO',
    });

    try {
      // Seed an active durable thread session & cursor at `om_base`
      await runtime.handleRoutedTurn({
        projectId: 'epsilon',
        chatId: 'oc_group_epsilon',
        threadId: 'omt_offline_1',
        feishuThreadId: 'omt_offline_1',
        rootMessageId: 'om_base',
        messageId: 'om_base',
        createTimeMs: baseNowMs,
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: true,
        isNewThread: true,
        text: 'Let us redesign the header',
        rawText: '@SpecOvO Let us redesign the header',
        timestamp: new Date(baseNowMs).toISOString(),
      });

      // Simulate daemon offline downtime where user sends standalone image + text follow-up
      feishu.threadListItems.set('omt_offline_1', [
        // ByCreateTimeDesc: newest first
        {
          message_id: 'om_off_txt',
          root_id: 'om_base',
          parent_id: 'om_base',
          thread_id: 'omt_offline_1',
          msg_type: 'text',
          create_time: String(baseNowMs + 20_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'make the header match this screenshot' }) },
        },
        {
          message_id: 'om_off_img',
          root_id: 'om_base',
          parent_id: 'om_base',
          thread_id: 'omt_offline_1',
          msg_type: 'image',
          create_time: String(baseNowMs + 10_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ image_key: 'img_v3_offline' }) },
        },
        {
          message_id: 'om_base',
          root_id: 'om_base',
          thread_id: 'omt_offline_1',
          msg_type: 'text',
          create_time: String(baseNowMs),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'Let us redesign the header' }) },
        },
      ]);

      const summary = await runStartupCrashAndOfflineRecovery({
        store,
        runtime,
        botSessions,
        getClient: () => feishu.client,
        activeProjectIds: ['epsilon'],
        getBotOpenId: () => 'ou_bot_specovo',
        getBotName: () => 'SpecOvO',
        now: () => new Date(baseNowMs + 60_000),
      });

      expect(summary.wokenBoundThreads).toBe(1);
      expect(feishu.resourceCalls).toHaveLength(1);
      expect(feishu.resourceCalls[0]).toMatchObject({
        message_id: 'om_off_img',
        file_key: 'img_v3_offline',
        type: 'image',
      });

      expect(capturedRecoveryMessages).toHaveLength(1);
      const wakeMsg = capturedRecoveryMessages[0]!;
      const wakeText = userMessageToText(wakeMsg);
      const wakeImages = userMessageImages(wakeMsg);

      expect(wakeImages).toHaveLength(1);
      expect(wakeText).toContain('[System Recovery Notice]');
      expect(wakeText).toContain('<missed_messages>');
      expect(wakeText).toContain('<message sender="Zaber">');
      expect(wakeText).toContain('<attachment n="1" kind="image" mime="image/png"');
      expect(wakeText).toContain('make the header match this screenshot');
      expect(wakeText).toContain('</missed_messages>');
      // Chronological order: screenshot message precedes text follow-up
      expect(wakeText.indexOf('<attachment n="1"')).toBeLessThan(
        wakeText.indexOf('make the header match this screenshot'),
      );
      // Zero raw Feishu IDs or legacy boilerplate
      expect(wakeText).not.toContain('ou_zaber');
      expect(wakeText).not.toContain('om_off_img');
      expect(wakeText).not.toContain('om_off_txt');
      expect(wakeText).not.toContain('reason:');
      expect(wakeText).not.toContain('scope:');

      // Cursor advanced to newest missed message
      expect(store.readThreadCursor('epsilon', 'omt_offline_1')?.lastMessageId).toBe(
        'om_off_txt',
      );
    } finally {
      await botSessions.dispose();
      await botControl.close();
      await runtime.dispose();
    }
  }, 25_000);

  it('6) Variant B crash recovery with 0 missed offline messages does not collide with pre-crash pi-durable requestId and invokes the LLM with [System Recovery Notice]', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-6',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('zeta', 'faux-mm-6', 'faux-mm-vision');
    const feishu = createMockFeishuClient();
    feishu.setDefaultReplyThreadId('omt_varb_1');

    const baseNowMs = 1_766_900_000_000;
    let llmCallCount = 0;
    const seenPrompts: string[] = [];

    faux.setResponses([
      (ctx) => {
        llmCallCount += 1;
        seenPrompts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Committed initial turn om_10.');
      },
      (ctx) => {
        llmCallCount += 1;
        seenPrompts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Resumed cleanly after Variant B crash.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      now: () => new Date(baseNowMs),
    });

    const botControl = new BotControlServer({
      store,
      configPanel: {} as never,
      dashboard: {} as never,
    });
    const botSessions = new FeishuBotSessionManager({
      store,
      models,
      botControl,
      getClient: () => feishu.client,
      getBotName: () => 'SpecOvO',
    });

    try {
      // 1. Live user turn `om_10` commits with `requestId: "om_10"` in `pi-durable` and cursor at `om_10`.
      await runtime.handleRoutedTurn({
        projectId: 'zeta',
        chatId: 'oc_group_zeta',
        threadId: 'omt_varb_1',
        feishuThreadId: 'omt_varb_1',
        rootMessageId: 'om_10',
        messageId: 'om_10',
        createTimeMs: baseNowMs,
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: true,
        isNewThread: true,
        text: 'Start implementing feature X',
        rawText: '@SpecOvO Start implementing feature X',
        timestamp: new Date(baseNowMs).toISOString(),
      });
      expect(llmCallCount).toBe(1);
      expect(store.readThreadCursor('zeta', 'omt_varb_1')?.lastMessageId).toBe('om_10');

      // 2. Simulate daemon crash leaving a zombie stream in `run/active-streams.json` with 0 new offline messages.
      store.upsertActiveStream({
        key: 'bound_group:zeta:omt_varb_1',
        scope: 'bound_group',
        projectId: 'zeta',
        threadId: 'omt_varb_1',
        chatId: 'oc_group_zeta',
        cardId: 'card_zombie_varb',
        messageId: 'om_bot_zombie_1',
        lastSequence: 3,
        startedAt: new Date(baseNowMs).toISOString(),
        updatedAt: new Date(baseNowMs + 1000).toISOString(),
      });
      feishu.threadListItems.set('omt_varb_1', [
        {
          message_id: 'om_10',
          root_id: 'om_10',
          thread_id: 'omt_varb_1',
          msg_type: 'text',
          create_time: String(baseNowMs),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'Start implementing feature X' }) },
        },
      ]);

      const summary = await runStartupCrashAndOfflineRecovery({
        store,
        runtime,
        botSessions,
        getClient: () => feishu.client,
        activeProjectIds: ['zeta'],
        getBotOpenId: () => 'ou_bot_specovo',
        getBotName: () => 'SpecOvO',
        now: () => new Date(baseNowMs + 30_000),
      });

      expect(summary.sealedZombieCards).toBe(1);
      expect(summary.wokenBoundThreads).toBe(1);
      // Must genuinely invoke the LLM a 2nd time with `[System Recovery Notice]` (not deduplicate against `om_10`)!
      expect(llmCallCount).toBe(2);
      expect(seenPrompts[1]).toContain('[System Recovery Notice]');
      expect(seenPrompts[1]).toContain('<interrupted_state');
      expect(seenPrompts[1]).not.toContain('<missed_messages>');
    } finally {
      await botSessions.dispose();
      await botControl.close();
      await runtime.dispose();
    }
  }, 25_000);

  it('7) offline bound-thread catch-up recovers human-shared Feishu Cloud Doc interactive cards while skipping bot cards, and Orchestrator/Subagent prompts include --as bot Cloud Doc ACL guidance', async () => {
    const faux = fauxProvider({
      provider: 'faux-mm-7',
      models: [{ id: 'faux-mm-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('eta', 'faux-mm-7', 'faux-mm-vision');
    const feishu = createMockFeishuClient();
    feishu.setDefaultReplyThreadId('omt_eta_1');
    const baseNowMs = 1_798_500_000_000;

    const orchPrompt = buildOrchestratorSystemPrompt({
      projectId: 'eta',
      threadId: 'omt_eta_1',
      chatId: 'oc_group_eta',
    });
    const subPrompt = buildGenericSubagentSystemPrompt({
      projectId: 'eta',
      chatId: 'oc_group_eta',
    });
    expect(orchPrompt).toContain('--as bot');
    expect(orchPrompt).toContain('tenant link-reading');
    expect(orchPrompt).toContain('NEVER run `lark-cli auth login`');
    expect(subPrompt).toContain('--as bot');
    expect(subPrompt).toContain('tenant link-reading');
    expect(subPrompt).toContain('never run `lark-cli auth login`');

    const seenUserTexts: string[] = [];
    faux.setResponses([
      (ctx) => {
        seenUserTexts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Thread opened.');
      },
      (ctx) => {
        seenUserTexts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Read shared Cloud Doc link from offline catch-up.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      now: () => new Date(baseNowMs),
    });

    const botControl = new BotControlServer({
      store,
      configPanel: {} as never,
      dashboard: {} as never,
    });
    const botSessions = new FeishuBotSessionManager({
      store,
      models,
      botControl,
      getClient: () => feishu.client,
      getBotName: () => 'SpecOvO',
    });

    try {
      await runtime.handleRoutedTurn({
        projectId: 'eta',
        chatId: 'oc_group_eta',
        threadId: 'omt_eta_1',
        feishuThreadId: 'omt_eta_1',
        rootMessageId: 'om_eta_root',
        messageId: 'om_eta_root',
        createTimeMs: baseNowMs,
        senderId: 'ou_zaber',
        senderName: 'Zaber',
        senderRole: 'Maintainer',
        isBotMention: true,
        isNewThread: true,
        text: 'Open thread',
        rawText: '@SpecOvO Open thread',
        timestamp: new Date(baseNowMs).toISOString(),
      });

      // Simulate offline messages in `omt_eta_1` (reverse chronological):
      // 1) human-shared interactive Cloud Doc card (`om_eta_doc_card`),
      // 2) bot-sent interactive card (`om_eta_bot_card` — must be skipped),
      // 3) upgrade-placeholder-only interactive card (`om_eta_placeholder` — must be skipped),
      // 4) watermark `om_eta_root`.
      feishu.threadListItems.set('omt_eta_1', [
        {
          message_id: 'om_eta_doc_card',
          root_id: 'om_eta_root',
          thread_id: 'omt_eta_1',
          msg_type: 'interactive',
          create_time: String(baseNowMs + 5_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: {
            content: JSON.stringify({
              header: { title: { tag: 'plain_text', content: '后端技术方案' } },
              card_link: { url: 'https://acme.feishu.cn/docx/doxcnOffline999' },
            }),
          },
        },
        {
          message_id: 'om_eta_bot_card',
          root_id: 'om_eta_root',
          thread_id: 'omt_eta_1',
          msg_type: 'interactive',
          create_time: String(baseNowMs + 3_000),
          sender: { id: 'ou_other_bot', sender_type: 'bot', sender_name: 'HelperBot' },
          body: {
            content: JSON.stringify({
              header: { title: { tag: 'plain_text', content: 'Bot Card Should Not Replay' } },
              card_link: { url: 'https://acme.feishu.cn/docx/doxcnBotNoise' },
            }),
          },
        },
        {
          message_id: 'om_eta_placeholder',
          root_id: 'om_eta_root',
          thread_id: 'omt_eta_1',
          msg_type: 'interactive',
          create_time: String(baseNowMs + 2_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: {
            content: JSON.stringify({
              elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
            }),
          },
        },
        {
          message_id: 'om_eta_root',
          root_id: 'om_eta_root',
          thread_id: 'omt_eta_1',
          msg_type: 'text',
          create_time: String(baseNowMs),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'Open thread' }) },
        },
      ]);

      const summary = await runStartupCrashAndOfflineRecovery({
        store,
        runtime,
        botSessions,
        getClient: () => feishu.client,
        activeProjectIds: ['eta'],
        getBotOpenId: () => 'ou_bot_specovo',
        getBotName: () => 'SpecOvO',
        now: () => new Date(baseNowMs + 20_000),
      });

      expect(summary.wokenBoundThreads).toBe(1);
      expect(seenUserTexts).toHaveLength(2);
      expect(seenUserTexts[1]).toContain('后端技术方案');
      expect(seenUserTexts[1]).toContain('https://acme.feishu.cn/docx/doxcnOffline999');
      expect(seenUserTexts[1]).not.toContain('doxcnBotNoise');
      expect(seenUserTexts[1]).not.toContain('请升级至最新版本客户端，以查看内容');
    } finally {
      await botSessions.dispose();
      await botControl.close();
      await runtime.dispose();
    }
  }, 25_000);

  it('8) queues standalone active-thread file uploads with an in-place plain-text list receipt, merges them into the next user message, and preserves trailing offline bare files across restarts', async () => {
    const baseNowMs = Date.UTC(2026, 11, 28, 17, 0, 0);
    const faux = fauxProvider({
      provider: 'faux-mm-8',
      models: [{ id: 'faux-theta-vision', input: ['text', 'image'] }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const { store } = await setupProjectWorkspace('theta', 'faux-mm-8', 'faux-theta-vision');
    const feishu = createMockFeishuClient();
    feishu.setDefaultReplyThreadId('omt_theta_1');

    // 174797 bytes -> 170.7 KB
    const comp6708Bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(174788, 0x41)]);
    feishu.resources.set('om_theta_pdf_1:file_v3_comp6708', {
      buffer: comp6708Bytes,
      contentType: 'application/pdf',
    });
    // Exact duplicate upload (new message_id + new file_key, same filename + same bytes -> MUST deduplicate!)
    feishu.resources.set('om_theta_pdf_dup:file_v3_comp6708_dup', {
      buffer: comp6708Bytes,
      contentType: 'application/pdf',
    });
    // Same bytes, DIFFERENT filename -> MUST keep!
    feishu.resources.set('om_theta_pdf_renamed:file_v3_comp6708_copy', {
      buffer: comp6708Bytes,
      contentType: 'application/pdf',
    });
    // SAME filename (`COMP6708.pdf`), DIFFERENT bytes (2048 bytes -> 2 KB) -> MUST keep!
    feishu.resources.set('om_theta_pdf_v2:file_v3_comp6708_v2', {
      buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2039, 0x43)]),
      contentType: 'application/pdf',
    });
    // 4096 bytes -> 4 KB (offline trailing bare file)
    feishu.resources.set('om_theta_offline_pdf:file_v3_notes', {
      buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4087, 0x42)]),
      contentType: 'application/pdf',
    });

    const seenUserTexts: string[] = [];
    faux.setResponses([
      (ctx) => {
        seenUserTexts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Thread opened — drop your files.');
      },
      (ctx) => {
        seenUserTexts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Analyzed COMP6708.pdf and data.xlsx together.');
      },
      (ctx) => {
        seenUserTexts.push(userMessageToText(getLastUserMessage(ctx)));
        return fauxAssistantMessage('Recovered offline notes.pdf with follow-up prompt.');
      },
    ]);

    const runtime = createSpecovoWorkflowRuntime({
      store,
      getClient: () => feishu.client,
      models,
      bashExecutor: noopBashExecutor,
      useHerdrSupervisor: false,
      lazyChangeIntake: true,
      resolveMemberName: (_pid, uid) => (uid === 'ou_zaber' ? 'Zaber' : uid),
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      now: () => new Date(baseNowMs),
    });

    const botControl = new BotControlServer({
      store,
      configPanel: {} as never,
      dashboard: {} as never,
    });
    const botSessions = new FeishuBotSessionManager({
      store,
      models,
      botControl,
      getClient: () => feishu.client,
      getBotName: () => 'SpecOvO',
    });

    const router = new FeishuThreadRouter({
      store,
      roleSync: {
        resolveUserRole: async () => 'Maintainer',
        getKnownMemberName: (_pid: string, uid: string) =>
          uid === 'ou_zaber' ? 'Zaber' : undefined,
      } as never,
      getClient: () => feishu.client,
      getBotOpenId: () => 'ou_bot_specovo',
      getBotName: () => 'SpecOvO',
      onOrchestratorTurn: (turn) => runtime.handleRoutedTurn(turn),
    });

    try {
      // Step 1: Open thread in main group chat
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_open',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_root',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'text',
          create_time: String(baseNowMs),
          content: JSON.stringify({ text: '@_user_1 Let us review course materials' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_specovo' }, name: 'SpecOvO' }],
        },
      });
      expect(seenUserTexts).toHaveLength(1);

      // Step 2: Upload standalone `file` #1 (`COMP6708.pdf`) in the active thread -> queued, 0 new LLM calls, 1 CardKit 2.0 receipt (zero plain-text message.update)!
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_pdf_1',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_pdf_1',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'file',
          create_time: String(baseNowMs + 2_000),
          content: JSON.stringify({
            file_key: 'file_v3_comp6708',
            file_name: 'COMP6708.pdf',
          }),
        },
      });
      expect(seenUserTexts).toHaveLength(1);
      expect(feishu.repliedTextMessages).toHaveLength(0);
      expect(feishu.updatedTextMessages).toHaveLength(0);
      const firstLedger = store.readThreadPendingFiles('theta', 'thread_om_theta_root');
      expect(firstLedger?.items).toHaveLength(1);
      const receiptCardId = firstLedger?.receiptCardId;
      const receiptMsgId = firstLedger?.receiptMessageId;
      expect(receiptCardId).toBeTruthy();
      expect(receiptMsgId).toBeTruthy();
      const createdReceiptCard = feishu.createdCards.find((c) => c.cardId === receiptCardId);
      expect(createdReceiptCard?.rawCardJson).toContain('**Files Received**');
      expect(createdReceiptCard?.rawCardJson).toContain("<text_tag color='wathet'>Waiting</text_tag>");
      expect(createdReceiptCard?.rawCardJson).toContain("<text_tag color='carmine'>PDF</text_tag> COMP6708.pdf");
      expect(createdReceiptCard?.rawCardJson).toContain('170.7 KB');
      expect(createdReceiptCard?.rawCardJson).toContain(
        'You can keep sending files. Waiting for your text message before processing.',
      );

      // Step 2b: Re-upload the EXACT SAME `COMP6708.pdf` (same filename + same SHA-256) -> deduplicated & duplicate disk file unlinked!
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_pdf_dup',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_pdf_dup',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'file',
          create_time: String(baseNowMs + 2_500),
          content: JSON.stringify({
            file_key: 'file_v3_comp6708_dup',
            file_name: 'COMP6708.pdf',
          }),
        },
      });
      expect(store.readThreadPendingFiles('theta', 'thread_om_theta_root')?.items).toHaveLength(1);
      const stagedFilesAfterDup = await fs.readdir(store.paths.projectAttachmentsDir('theta'));
      expect(stagedFilesAfterDup).toHaveLength(1);

      // Step 3a: Upload SAME bytes under a DIFFERENT filename (`COMP6708_copy.pdf`) -> kept (2 items)!
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_pdf_renamed',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_pdf_renamed',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'file',
          create_time: String(baseNowMs + 3_000),
          content: JSON.stringify({
            file_key: 'file_v3_comp6708_copy',
            file_name: 'COMP6708_copy.pdf',
          }),
        },
      });

      // Step 3b: Upload DIFFERENT bytes under the SAME filename (`COMP6708.pdf`, 2 KB) -> kept (3 items), updates SAME CardKit 2.0 cardId in place!
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_pdf_v2',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_pdf_v2',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'file',
          create_time: String(baseNowMs + 4_000),
          content: JSON.stringify({
            file_key: 'file_v3_comp6708_v2',
            file_name: 'COMP6708.pdf',
          }),
        },
      });
      expect(seenUserTexts).toHaveLength(1);
      expect(feishu.updatedTextMessages).toHaveLength(0);
      const receiptCardUpdates = feishu.updatedCards.filter((u) => u.cardId === receiptCardId);
      expect(receiptCardUpdates.length).toBeGreaterThanOrEqual(2);
      const latestWaitingJson = receiptCardUpdates.at(-1)?.rawCardJson ?? '';
      expect(latestWaitingJson).toContain("<text_tag color='wathet'>Waiting</text_tag>");
      expect(latestWaitingJson).toContain('COMP6708\\\\_copy.pdf');
      expect(latestWaitingJson).toContain('2 KB');
      expect(latestWaitingJson).toContain(
        'You can keep sending files. Waiting for your text message before processing.',
      );
      const pendingOnDisk = store.readThreadPendingFiles(
        'theta',
        'thread_om_theta_root',
      );
      expect(pendingOnDisk?.items).toHaveLength(3);
      expect(pendingOnDisk?.receiptMessageId).toBe(receiptMsgId);
      expect(pendingOnDisk?.receiptCardId).toBe(receiptCardId);

      // Step 4: User sends follow-up text 15s later -> 1 merged Orchestrator turn with all 3 unique attachments + text, queue cleared!
      await router.handleIncomingMessage('theta', {
        event_id: 'evt_theta_followup_3',
        sender: { sender_id: { open_id: 'ou_zaber' }, sender_type: 'user' },
        message: {
          message_id: 'om_theta_followup_3',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          chat_id: 'oc_group_theta',
          chat_type: 'group',
          message_type: 'text',
          create_time: String(baseNowMs + 18_000),
          content: JSON.stringify({
            text: 'Summarize section 3 and compare versions',
          }),
        },
      });
      expect(seenUserTexts).toHaveLength(2);
      expect(seenUserTexts[1]).toContain(
        '<attachment n="1" kind="file" original_name="COMP6708.pdf" mime="application/pdf" bytes="174797"',
      );
      expect(seenUserTexts[1]).toContain(
        '<attachment n="2" kind="file" original_name="COMP6708_copy.pdf" mime="application/pdf" bytes="174797"',
      );
      expect(seenUserTexts[1]).toContain(
        '<attachment n="3" kind="file" original_name="COMP6708.pdf" mime="application/pdf" bytes="2048"',
      );
      expect(seenUserTexts[1]).toContain(
        'Summarize section 3 and compare versions',
      );
      expect(store.readThreadPendingFiles('theta', 'thread_om_theta_root')).toBeUndefined();
      // Receipt card automatically seals from `Waiting` -> `Attached` and removes the waiting footer!
      const sealedUpdate = feishu.updatedCards.filter((u) => u.cardId === receiptCardId).at(-1);
      expect(sealedUpdate?.rawCardJson).toContain("<text_tag color='neutral'>Attached</text_tag>");
      expect(sealedUpdate?.rawCardJson).not.toContain(
        'Waiting for your text message before processing.',
      );

      // Step 5: Offline recovery when ONLY a trailing bare `file` (`notes.pdf`) was uploaded while offline -> queues without waking LLM!
      feishu.threadListItems.set('omt_theta_1', [
        {
          message_id: 'om_theta_offline_pdf',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          msg_type: 'file',
          create_time: String(baseNowMs + 25_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: {
            content: JSON.stringify({
              file_key: 'file_v3_notes',
              file_name: 'notes.pdf',
            }),
          },
        },
        {
          message_id: 'om_theta_followup_3',
          root_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          msg_type: 'text',
          create_time: String(baseNowMs + 18_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'Summarize section 3 and compare versions' }) },
        },
      ]);

      const silentRecovery = await runStartupCrashAndOfflineRecovery({
        store,
        runtime,
        botSessions,
        getClient: () => feishu.client,
        activeProjectIds: ['theta'],
        getBotOpenId: () => 'ou_bot_specovo',
        getBotName: () => 'SpecOvO',
        now: () => new Date(baseNowMs + 30_000),
      });
      expect(silentRecovery.wokenBoundThreads).toBe(0);
      expect(seenUserTexts).toHaveLength(2);
      const offlineLedger = store.readThreadPendingFiles('theta', 'thread_om_theta_root');
      expect(offlineLedger?.items).toHaveLength(1);
      expect(offlineLedger?.receiptCardId).toBeTruthy();
      const offlineReceiptCard = feishu.createdCards.find(
        (c) => c.cardId === offlineLedger?.receiptCardId,
      );
      expect(offlineReceiptCard?.rawCardJson).toContain("<text_tag color='wathet'>Waiting</text_tag>");
      expect(offlineReceiptCard?.rawCardJson).toContain("<text_tag color='carmine'>PDF</text_tag> notes.pdf");
      expect(offlineReceiptCard?.rawCardJson).toContain('4 KB');

      // Step 6: Subsequent offline text message arrives -> wakes Orchestrator with pre-queued `notes.pdf` + text!
      feishu.threadListItems.set('omt_theta_1', [
        {
          message_id: 'om_theta_offline_text',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          msg_type: 'text',
          create_time: String(baseNowMs + 35_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: { content: JSON.stringify({ text: 'Extract action items from notes.pdf' }) },
        },
        {
          message_id: 'om_theta_offline_pdf',
          root_id: 'om_theta_root',
          parent_id: 'om_theta_root',
          thread_id: 'omt_theta_1',
          msg_type: 'file',
          create_time: String(baseNowMs + 25_000),
          sender: { id: 'ou_zaber', sender_type: 'user', sender_name: 'Zaber' },
          body: {
            content: JSON.stringify({
              file_key: 'file_v3_notes',
              file_name: 'notes.pdf',
            }),
          },
        },
      ]);

      const wakeRecovery = await runStartupCrashAndOfflineRecovery({
        store,
        runtime,
        botSessions,
        getClient: () => feishu.client,
        activeProjectIds: ['theta'],
        getBotOpenId: () => 'ou_bot_specovo',
        getBotName: () => 'SpecOvO',
        now: () => new Date(baseNowMs + 40_000),
      });
      expect(wakeRecovery.wokenBoundThreads).toBe(1);
      expect(seenUserTexts).toHaveLength(3);
      expect(seenUserTexts[2]).toContain(
        '<attachment n="1" kind="file" original_name="notes.pdf" mime="application/pdf" bytes="4096"',
      );
      expect(seenUserTexts[2]).toContain('Extract action items from notes.pdf');
      expect(store.readThreadPendingFiles('theta', 'thread_om_theta_root')).toBeUndefined();
    } finally {
      await botSessions.dispose();
      await botControl.close();
      await runtime.dispose();
    }
  }, 25_000);
});

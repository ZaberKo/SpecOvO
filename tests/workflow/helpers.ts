import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
} from '@earendil-works/pi-ai/providers/faux';
import type { ModelRef } from '@earendil-works/pi-durable';
import type { SandboxedBashExecutor, SandboxedBashRequest } from '../../src/agents/index.js';
import { runGit } from '../../src/execution/index.js';
import { APPROVAL_CARD_ACTIONS } from '../../src/feishu/cards/index.js';
import type {
  CardKitV2Card,
  DocxBlockNode,
  FeishuSdkClient,
  GateKind,
} from '../../src/feishu/types.js';
import type { GateWorkflowEngine } from '../../src/workflow/index.js';
import { SpecovoStore, createDefaultGlobalConfig } from '../../src/storage/index.js';

export interface StoredFakeComment {
  commentId: string;
  userId: string;
  isWhole: boolean;
  isSolved: boolean;
  quote?: string;
  replies: Array<{ replyId: string; userId?: string; text: string }>;
}

export interface DispatchedDmMessage {
  readonly messageId: string;
  readonly receiveId: string;
  readonly msgType?: string;
  readonly cardId: string;
  readonly text?: string;
}

export interface ThreadReplyMessage {
  readonly messageId: string;
  readonly replyToMessageId: string;
  readonly msgType: string;
  readonly text?: string;
  readonly cardId?: string;
}

export interface FakeFeishuEnvironment {
  readonly client: FeishuSdkClient;
  readonly cards: Map<string, CardKitV2Card>;
  readonly cardUpdateCounts: Map<string, number>;
  readonly cardSettingsHistory: Array<{ cardId: string; settings: Record<string, unknown> }>;
  readonly streamedElements: Array<{ cardId: string; elementId: string; content: string }>;
  readonly dmMessages: DispatchedDmMessage[];
  readonly threadReplies: ThreadReplyMessage[];
  readonly folders: Map<string, { name: string; parentToken: string }>;
  readonly movedFolders: Array<{ fileToken: string; targetFolderToken: string }>;
  readonly docs: Map<string, { title: string; folderToken?: string; blocks: DocxBlockNode[] }>;
  readonly commentsByDoc: Map<string, StoredFakeComment[]>;
  readonly postedCommentReplies: Array<{
    fileToken: string;
    commentId: string;
    text: string;
    isWhole: boolean;
  }>;
  readonly solvedCommentIds: Array<{ fileToken: string; commentId: string }>;
  readonly uploadedMedia: Array<{
    fileToken: string;
    fileName: string;
    parentNode: string;
    size: number;
  }>;
  readonly uploadedImages: Array<{
    imgKey: string;
    imageType: string;
    bytes: number;
  }>;
  readonly ephemeralMessages: Array<{
    messageId: string;
    chatId: string;
    openId: string;
    card: CardKitV2Card;
  }>;
  readonly deletedEphemeralMessageIds: string[];
  readonly chatTabs: Map<string, Array<{ tab_id: string; tab_name: string; tab_type: string; doc?: string }>>;
  readonly pinnedMessageIds: string[];
  readonly unpinnedMessageIds: string[];
  seedDocComments(fileToken: string, comments: StoredFakeComment[]): void;
  extractDocPlainText(docId: string): string;
}

export function createFakeFeishuEnvironment(): FakeFeishuEnvironment {
  let cardSeq = 0;
  let msgSeq = 0;
  let folderSeq = 0;
  let docSeq = 0;
  let replySeq = 0;

  const cards = new Map<string, CardKitV2Card>();
  const cardUpdateCounts = new Map<string, number>();
  const cardSettingsHistory: Array<{ cardId: string; settings: Record<string, unknown> }> = [];
  const streamedElements: Array<{ cardId: string; elementId: string; content: string }> = [];
  const dmMessages: DispatchedDmMessage[] = [];
  const threadReplies: ThreadReplyMessage[] = [];
  const folders = new Map<string, { name: string; parentToken: string }>();
  const movedFolders: Array<{ fileToken: string; targetFolderToken: string }> = [];
  const docs = new Map<string, { title: string; folderToken?: string; blocks: DocxBlockNode[] }>();
  const commentsByDoc = new Map<string, StoredFakeComment[]>();
  const postedCommentReplies: Array<{
    fileToken: string;
    commentId: string;
    text: string;
    isWhole: boolean;
  }> = [];
  const solvedCommentIds: Array<{ fileToken: string; commentId: string }> = [];
  const uploadedMedia: Array<{
    fileToken: string;
    fileName: string;
    parentNode: string;
    size: number;
  }> = [];
  const uploadedImages: Array<{
    imgKey: string;
    imageType: string;
    bytes: number;
  }> = [];
  const ephemeralMessages: Array<{
    messageId: string;
    chatId: string;
    openId: string;
    card: CardKitV2Card;
  }> = [];
  const deletedEphemeralMessageIds: string[] = [];
  let mediaSeq = 0;
  let imageSeq = 0;
  let ephemSeq = 0;
  let tabSeq = 0;
  const chatTabs = new Map<
    string,
    Array<{ tab_id: string; tab_name: string; tab_type: string; doc?: string }>
  >();
  const pinnedMessageIds: string[] = [];
  const unpinnedMessageIds: string[] = [];

  const client = {
    cardkit: {
      v1: {
        card: {
          create: async (payload: { data: { data: string } }) => {
            const cardId = `card_${++cardSeq}`;
            cards.set(cardId, JSON.parse(payload.data.data) as CardKitV2Card);
            cardUpdateCounts.set(cardId, 0);
            return { code: 0, data: { card_id: cardId } };
          },
          update: async (payload: {
            path: { card_id: string };
            data: { card: { data: string } };
          }) => {
            const cardId = payload.path.card_id;
            cards.set(cardId, JSON.parse(payload.data.card.data) as CardKitV2Card);
            cardUpdateCounts.set(cardId, (cardUpdateCounts.get(cardId) ?? 0) + 1);
            return { code: 0, data: {} };
          },
          settings: async (payload: {
            path: { card_id: string };
            data: { settings: string };
          }) => {
            cardSettingsHistory.push({
              cardId: payload.path.card_id,
              settings: JSON.parse(payload.data.settings) as Record<string, unknown>,
            });
            return { code: 0, data: {} };
          },
        },
        cardElement: {
          content: async (payload: {
            path: { card_id: string; element_id: string };
            data: { content: string };
          }) => {
            streamedElements.push({
              cardId: payload.path.card_id,
              elementId: payload.path.element_id,
              content: payload.data.content,
            });
            return { code: 0, data: {} };
          },
          update: async () => ({ code: 0, data: {} }),
        },
      },
    },
    im: {
      image: {
        create: async (payload: {
          data: { image_type: string; image: Buffer | NodeJS.ReadableStream };
        }) => {
          const imgKey = `img_v3_${++imageSeq}`;
          const bytes = Buffer.isBuffer(payload.data.image) ? payload.data.image.byteLength : 68;
          uploadedImages.push({
            imgKey,
            imageType: payload.data.image_type,
            bytes,
          });
          return { code: 0, data: { image_key: imgKey } };
        },
      },
      message: {
        create: async (payload: {
          data: { receive_id: string; msg_type: string; content: string };
        }) => {
          const messageId = `om_dm_${++msgSeq}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          dmMessages.push({
            messageId,
            receiveId: payload.data.receive_id,
            msgType: payload.data.msg_type,
            cardId: parsed.data?.card_id ?? '',
            ...(parsed.text !== undefined ? { text: parsed.text } : {}),
          });
          return { code: 0, data: { message_id: messageId } };
        },
        reply: async (payload: {
          path: { message_id: string };
          data: { msg_type: string; content: string };
        }) => {
          const messageId = `om_reply_${++msgSeq}`;
          const threadId = `omt_for_${payload.path.message_id}`;
          const parsed = JSON.parse(payload.data.content) as {
            text?: string;
            data?: { card_id?: string };
          };
          threadReplies.push({
            messageId,
            replyToMessageId: payload.path.message_id,
            msgType: payload.data.msg_type,
            ...(parsed.text !== undefined ? { text: parsed.text } : {}),
            ...(parsed.data?.card_id !== undefined ? { cardId: parsed.data.card_id } : {}),
          });
          return { code: 0, data: { message_id: messageId, thread_id: threadId } };
        },
      },
    },
    drive: {
      file: {
        createFolder: async (payload: { data: { name: string; folder_token: string } }) => {
          const token = `fld_${++folderSeq}`;
          folders.set(token, {
            name: payload.data.name,
            parentToken: payload.data.folder_token,
          });
          return { code: 0, data: { token } };
        },
        move: async (payload: {
          path: { file_token: string };
          data: { folder_token: string };
        }) => {
          movedFolders.push({
            fileToken: payload.path.file_token,
            targetFolderToken: payload.data.folder_token,
          });
          const existing = folders.get(payload.path.file_token);
          if (existing) {
            folders.set(payload.path.file_token, {
              ...existing,
              parentToken: payload.data.folder_token,
            });
          }
          return { code: 0, data: { task_id: 'move_ok' } };
        },
      },
      fileComment: {
        patch: async (payload: {
          path: { file_token: string; comment_id: string };
          data: { is_solved: boolean };
        }) => {
          const list = commentsByDoc.get(payload.path.file_token) ?? [];
          for (const item of list) {
            if (item.commentId === payload.path.comment_id) {
              item.isSolved = payload.data.is_solved;
            }
          }
          if (payload.data.is_solved) {
            solvedCommentIds.push({
              fileToken: payload.path.file_token,
              commentId: payload.path.comment_id,
            });
          }
          return { code: 0, data: {} };
        },
        create: async (payload: {
          path: { file_token: string };
          data: {
            reply_list?: {
              replies?: Array<{ content?: { elements?: Array<{ text_run?: { text?: string } }> } }>;
            };
          };
        }) => {
          const text =
            payload.data.reply_list?.replies?.[0]?.content?.elements?.[0]?.text_run?.text ?? '';
          const replyId = `rep_whole_${++replySeq}`;
          postedCommentReplies.push({
            fileToken: payload.path.file_token,
            commentId: 'whole_doc',
            text,
            isWhole: true,
          });
          return {
            code: 0,
            data: { reply_list: { replies: [{ reply_id: replyId }] } },
          };
        },
      },
      media: {
        uploadAll: async (payload: {
          data: {
            file_name: string;
            parent_type: string;
            parent_node: string;
            size: number;
            file: Buffer;
          };
        }) => {
          const fileToken = `img_tok_${++mediaSeq}`;
          uploadedMedia.push({
            fileToken,
            fileName: payload.data.file_name,
            parentNode: payload.data.parent_node,
            size: payload.data.size,
          });
          return { file_token: fileToken };
        },
      },
    },
    docx: {
      document: {
        create: async (payload: { data: { title: string; folder_token?: string } }) => {
          const documentId = `doc_${++docSeq}`;
          docs.set(documentId, {
            title: payload.data.title,
            ...(payload.data.folder_token ? { folderToken: payload.data.folder_token } : {}),
            blocks: [],
          });
          return {
            code: 0,
            data: { document: { document_id: documentId, title: payload.data.title } },
          };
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
        patch: async (payload: {
          path: { document_id: string; block_id: string };
          data?: { replace_image?: { token?: string } };
        }) => {
          const doc = docs.get(payload.path.document_id);
          const token = payload.data?.replace_image?.token;
          if (doc && token) {
            const target = doc.blocks.find((b) => b.block_id === payload.path.block_id);
            if (target?.image) {
              target.image.token = token;
            }
          }
          return { code: 0, data: {} };
        },
      },
      documentBlockChildren: {
        batchDelete: async (payload: { path: { document_id: string } }) => {
          const doc = docs.get(payload.path.document_id);
          if (doc) {
            doc.blocks = [];
          }
          return { code: 0, data: {} };
        },
      },
      documentBlockDescendant: {
        create: async (payload: {
          path: { document_id: string };
          data: { descendants: DocxBlockNode[] };
        }) => {
          const doc = docs.get(payload.path.document_id);
          if (doc) {
            doc.blocks = payload.data.descendants;
          }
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
    request: async (req: {
      method: string;
      url: string;
      params?: Record<string, unknown>;
      data?: Record<string, unknown>;
    }) => {
      const listMatch = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments$/.exec(req.url);
      if (req.method === 'GET' && listMatch?.[1]) {
        const fileToken = decodeURIComponent(listMatch[1]);
        const list = (commentsByDoc.get(fileToken) ?? []).filter((c) => !c.isSolved);
        return {
          code: 0,
          data: {
            has_more: false,
            items: list.map((c) => ({
              comment_id: c.commentId,
              user_id: c.userId,
              is_solved: c.isSolved,
              is_whole: c.isWhole,
              ...(c.quote ? { quote: c.quote } : {}),
              reply_list: {
                replies: c.replies.map((r) => ({
                  reply_id: r.replyId,
                  user_id: r.userId,
                  content: {
                    elements: [{ type: 'text_run', text_run: { text: r.text } }],
                  },
                })),
              },
            })),
          },
        };
      }

      const replyMatch =
        /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments\/([^/]+)\/replies$/.exec(req.url);
      if (req.method === 'POST' && replyMatch?.[1] && replyMatch[2]) {
        const fileToken = decodeURIComponent(replyMatch[1]);
        const commentId = decodeURIComponent(replyMatch[2]);
        const elements =
          (req.data?.content as { elements?: Array<{ text_run?: { text?: string } }> } | undefined)
            ?.elements ?? [];
        const text = elements[0]?.text_run?.text ?? '';
        const replyId = `rep_${++replySeq}`;
        postedCommentReplies.push({ fileToken, commentId, text, isWhole: false });
        const list = commentsByDoc.get(fileToken) ?? [];
        const found = list.find((c) => c.commentId === commentId);
        found?.replies.push({ replyId, text });
        return { code: 0, data: { reply_id: replyId } };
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
        if (messageId) {
          deletedEphemeralMessageIds.push(messageId);
        }
        return { code: 0, data: {} };
      }

      if (req.method === 'POST' && req.url === '/open-apis/im/v1/pins') {
        const msgId = String(req.data?.message_id ?? '');
        if (msgId) pinnedMessageIds.push(msgId);
        return { code: 0, data: {} };
      }

      const deletePinMatch = /^\/open-apis\/im\/v1\/pins\/([^/]+)$/.exec(req.url);
      if (req.method === 'DELETE' && deletePinMatch?.[1]) {
        unpinnedMessageIds.push(decodeURIComponent(deletePinMatch[1]));
        return { code: 0, data: {} };
      }

      const listTabsMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs\/list_tabs$/.exec(req.url);
      if (req.method === 'GET' && listTabsMatch?.[1]) {
        const chatId = decodeURIComponent(listTabsMatch[1]);
        const list = chatTabs.get(chatId) ?? [];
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

      const createTabsMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs$/.exec(req.url);
      if (req.method === 'POST' && createTabsMatch?.[1]) {
        const chatId = decodeURIComponent(createTabsMatch[1]);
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

      const updateTabsMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/chat_tabs\/update_tabs$/.exec(req.url);
      if (req.method === 'POST' && updateTabsMatch?.[1]) {
        const chatId = decodeURIComponent(updateTabsMatch[1]);
        const incoming = (req.data?.chat_tabs ?? []) as Array<{
          tab_id?: string;
          tab_name?: string;
          tab_type?: string;
          tab_content?: { doc?: string };
        }>;
        const list = chatTabs.get(chatId) ?? [];
        for (const t of incoming) {
          const existing = list.find((item) => item.tab_id === t.tab_id);
          if (existing) {
            if (t.tab_name) existing.tab_name = t.tab_name;
            if (t.tab_content?.doc) existing.doc = t.tab_content.doc;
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

      throw new Error(`Unexpected Feishu request in test harness: ${req.method} ${req.url}`);
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    cards,
    cardUpdateCounts,
    cardSettingsHistory,
    streamedElements,
    dmMessages,
    threadReplies,
    folders,
    movedFolders,
    docs,
    commentsByDoc,
    postedCommentReplies,
    solvedCommentIds,
    uploadedMedia,
    uploadedImages,
    ephemeralMessages,
    deletedEphemeralMessageIds,
    chatTabs,
    pinnedMessageIds,
    unpinnedMessageIds,
    seedDocComments(fileToken, comments) {
      commentsByDoc.set(
        fileToken,
        comments.map((c) => ({ ...c, replies: [...c.replies] })),
      );
    },
    extractDocPlainText(docId) {
      const doc = docs.get(docId);
      if (!doc) {
        return '';
      }
      const chunks: string[] = [];
      for (const block of doc.blocks) {
        for (const payload of [
          block.text,
          block.heading1,
          block.heading2,
          block.heading3,
          block.heading4,
          block.bullet,
          block.ordered,
          block.code,
          block.quote,
        ]) {
          if (payload?.elements) {
            chunks.push(payload.elements.map((e) => e.text_run?.content ?? '').join(''));
          }
        }
      }
      return chunks.join('\n');
    },
  };
}

export async function createWorkflowTestSandbox(options?: {
  projectId?: string;
  baseBranch?: string;
  initialized?: boolean;
  emptyTargetRepo?: boolean;
  maintainers?: string[];
  members?: string[];
}) {
  const projectId = options?.projectId ?? 'export-svc';
  const baseBranch = options?.baseBranch ?? 'develop';
  const initialized = options?.initialized ?? true;
  const maintainers = options?.maintainers ?? ['ou_maint_a', 'ou_maint_b'];
  const members = options?.members ?? ['ou_member_1', 'ou_member_2'];

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-workflow-test-'));
  const specovoHome = path.join(tempRoot, 'specovo-home');
  const targetRepoPath = path.join(tempRoot, 'target-repo');

  await fs.mkdir(targetRepoPath, { recursive: true });
  await runGit(targetRepoPath, ['init', `--initial-branch=${baseBranch}`]);
  if (!options?.emptyTargetRepo) {
    await fs.mkdir(path.join(targetRepoPath, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(targetRepoPath, 'src', 'export.ts'),
      'export function exportCsv(rows: string[][]): string {\n  return rows.map((r) => r.join(",")).join("\\n");\n}\n',
      'utf8',
    );
    await runGit(targetRepoPath, ['add', '.']);
    await runGit(targetRepoPath, ['commit', '-m', `Initial codebase on ${baseBranch}`]);
  }

  const fauxOrch = fauxProvider({
    provider: 'faux-orch',
    models: [{ id: 'faux-orch-model' }],
  });
  const fauxAuditor = fauxProvider({
    provider: 'faux-auditor',
    models: [{ id: 'faux-auditor-model' }],
  });
  const models = createModels();
  models.setProvider(fauxOrch.provider);
  models.setProvider(fauxAuditor.provider);

  const auditorModel: ModelRef = {
    provider: 'faux-auditor',
    modelId: 'faux-auditor-model',
  };

  // Default auditor fallback: emits plain text so deterministic findings drive green/yellow/red cleanly
  // without ever failing on "No more faux responses queued".
  fauxAuditor.setResponses(
    Array.from({ length: 64 }, () => fauxAssistantMessage('Deterministic pre-review complete.')),
  );

  const store = new SpecovoStore({
    homeDir: specovoHome,
    env: {
      ...process.env,
      FEISHU_EXPORT_SECRET: 'test-secret-not-stored',
      FAUX_API_KEY: 'test-api-key',
    },
  });
  const defaultGlobal = createDefaultGlobalConfig();
  store.initializeSync(
    {
      ...defaultGlobal,
      workflow: {
        orchestrator: {
          provider: 'faux-orch',
          model: 'faux-orch-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
      development: {
        coder: {
          harness: 'claude',
          permission: 'auto',
        },
      },
    },
    {
      appId: 'cli_export_bot',
      appSecretEnvVar: 'FEISHU_EXPORT_SECRET',
      globalAdmins: ['ou_admin_root'],
    },
  );

  store.writeProjectConfig({
    name: projectId,
    repoPath: targetRepoPath,
    chatId: 'oc_export_group',
    maintainers,
    members,
    initialized,
  });

  const feishu = createFakeFeishuEnvironment();

  return {
    tempRoot,
    specovoHome,
    targetRepoPath,
    projectId,
    baseBranch,
    store,
    feishu,
    models,
    fauxOrch,
    fauxAuditor,
    auditorModel,
  };
}

/**
 * Helper approving or requesting changes on an active Gate-1 or Gate-2 session
 * via its real Maintainer DM Approval Card (`card.action.trigger`), automatically
 * ticking any `🟡` anti-rubber-stamp checkboxes when `decision === 'approve'`.
 */
export async function resolveGateViaDmCard(params: {
  gateEngine: GateWorkflowEngine;
  store: SpecovoStore;
  projectId: string;
  slug: string;
  gate: GateKind;
  maintainerId: string;
  maintainerName?: string;
  decision: 'approve' | 'request_changes' | 'reject';
  remark?: string;
}): Promise<void> {
  const session = params.gateEngine.getActiveApprovalSession(
    params.projectId,
    params.slug,
    params.gate,
  );
  if (!session) {
    throw new Error(`No active ${params.gate} approval session for ${params.projectId}/${params.slug}`);
  }
  const operator = {
    open_id: params.maintainerId,
    name: params.maintainerName ?? params.maintainerId,
  };
  const action =
    params.decision === 'approve'
      ? APPROVAL_CARD_ACTIONS.APPROVE
      : params.decision === 'reject'
        ? APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON
        : APPROVAL_CARD_ACTIONS.REQUEST_CHANGES;
  const res = await session.handleCardAction({
    operator,
    action: {
      value: { action },
      ...(params.remark ? { form_value: { remark: params.remark } } : {}),
    },
  });
  if (res.toast?.type === 'error') {
    throw new Error(`DM approval card rejected action "${action}": ${res.toast.content}`);
  }
}

export async function writeChangeFilesInWorktree(params: {
  worktreePath: string;
  slug: string;
  proposalMd: string;
  tasksMd?: string;
  deltaSpecs?: Readonly<Record<string, string>>;
}): Promise<string> {
  const root = params.worktreePath;
  const changeDir = path.join(root, 'spec', 'changes', params.slug);
  await fs.mkdir(changeDir, { recursive: true });
  await fs.writeFile(path.join(changeDir, 'proposal.md'), params.proposalMd, 'utf8');
  if (params.tasksMd !== undefined) {
    await fs.writeFile(path.join(changeDir, 'tasks.md'), params.tasksMd, 'utf8');
  }
  for (const [relSpec, content] of Object.entries(params.deltaSpecs ?? {})) {
    const cleanRel = relSpec.replace(/^specs\//, '');
    const full = path.join(changeDir, 'specs', ...cleanRel.split('/'));
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return changeDir;
}

export function createSimulatedCliBashExecutor(options?: {
  onCoderRun?: (ctx: {
    req: SandboxedBashRequest;
    round: number;
    worktreePath: string;
    slug: string;
  }) => Promise<void> | void;
  onReviewerRun?: (ctx: {
    req: SandboxedBashRequest;
    round: number;
    worktreePath: string;
    slug: string;
  }) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
}): {
  bashExecutor: SandboxedBashExecutor;
  recordedRequests: SandboxedBashRequest[];
} {
  const recordedRequests: SandboxedBashRequest[] = [];
  const roundBySlug = new Map<string, number>();

  const bashExecutor: SandboxedBashExecutor = async (req) => {
    recordedRequests.push(req);
    const slug = req.changeSlug ?? 'unknown';
    const isReviewer = req.command.includes('Perform an independent, fresh-context Gate-2 verification');
    const isCoder = req.command.includes('Execute spec-apply for approved change');

    if (isCoder && req.worktreePath) {
      const round = (roundBySlug.get(slug) ?? 0) + 1;
      roundBySlug.set(slug, round);

      if (options?.onCoderRun) {
        await options.onCoderRun({
          req,
          round,
          worktreePath: req.worktreePath,
          slug,
        });
      } else {
        const implPath = path.join(req.worktreePath, 'src', `${slug}.ts`);
        await fs.mkdir(path.dirname(implPath), { recursive: true });
        await fs.writeFile(
          implPath,
          `export const implemented_${slug.replace(/[^a-zA-Z0-9_]/g, '_')} = ${round};\n`,
          'utf8',
        );
        await runGit(req.worktreePath, ['add', '-A']);
        const status = await runGit(req.worktreePath, ['status', '--porcelain']);
        if (status.stdout.trim().length > 0) {
          await runGit(req.worktreePath, ['commit', '-m', `Implement ${slug} (round ${round})`]);
        }

        const tasksPath = path.join(req.worktreePath, 'spec', 'changes', slug, 'tasks.md');
        try {
          const tasksRaw = await fs.readFile(tasksPath, 'utf8');
          const checked = tasksRaw.replace(/^-\s*\[\s\]\s+/gm, '- [x] ');
          if (checked !== tasksRaw) {
            await fs.writeFile(tasksPath, checked, 'utf8');
          }
        } catch {
          // Zero-code changes may omit tasks.md.
        }
      }
      return { exitCode: 0, stdout: 'Coder completed tasks.\n', stderr: '' };
    }

    if (isReviewer && req.worktreePath) {
      const round = roundBySlug.get(slug) ?? 1;
      const customReport =
        (await options?.onReviewerRun?.({
          req,
          round,
          worktreePath: req.worktreePath,
          slug,
        })) ?? undefined;
      const payload = customReport ?? {
        mustFix: [],
        notes: [{ section: 'code_and_test_quality', summary: 'All scenarios verified green.' }],
        notVerifiedBoundaries: [],
        implicitDecisions: [],
      };
      return {
        exitCode: 0,
        stdout: `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`,
        stderr: '',
      };
    }

    return { exitCode: 0, stdout: 'ok\n', stderr: '' };
  };

  return { bashExecutor, recordedRequests };
}

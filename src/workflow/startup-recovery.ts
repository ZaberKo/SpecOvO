import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import {
  buildRecoveryWakePrompt,
  getSharedNodeImageProcessor,
  type MissedOfflineFeishuMessage,
  type WorktreeRecoverySnapshot,
} from '../agents/index.js';
import {
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import {
  parseTasksMarkdownChecklist,
  sealZombieStreamingCard,
} from '../feishu/cards/index.js';
import {
  assembleSingleFeishuMessageBlocks,
  materializeQueuedThreadFileBlocks,
  mergePendingThreadFileItems,
  sealQueuedFilesReceipt,
  sendOrUpdateQueuedFilesReceipt,
  stageStandaloneThreadFileItems,
  type AttachmentSequenceCounter,
} from '../feishu/gateway/index.js';
import {
  parseFeishuCreateTimeMs,
  parseFeishuMessageContent,
  type ParsedFeishuMessageContent,
} from '../feishu/gateway/router.js';
import type { FeishuSdkClient, ProjectRole } from '../feishu/types.js';
import {
  assertPathWithinBoundary,
  decodeDurableSessionKey,
  isActiveChangeStage,
  type ProjectConfig,
  type SessionFeishuCursor,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import { resolveChangeDir } from './change-package.js';
import type { FeishuBotSessionManager } from './feishu-assistant.js';
import type { SpecovoWorkflowRuntime } from './runtime.js';
import {
  extractThreadPrefixedRootMessageId,
  normalizeFeishuThreadContainerId,
} from './thread-messaging.js';
import type { WorkflowLogger } from './types.js';

export const MAX_OFFLINE_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CATCHUP_PAGES = 10;
const CATCHUP_PAGE_SIZE = 50;

interface FeishuListedMessageItem {
  readonly message_id?: string;
  readonly root_id?: string;
  readonly parent_id?: string;
  readonly thread_id?: string;
  readonly msg_type?: string;
  readonly message_type?: string;
  readonly create_time?: string;
  readonly deleted?: boolean;
  readonly chat_id?: string;
  readonly sender?: {
    readonly id?: string;
    readonly id_type?: string;
    readonly sender_type?: string;
    readonly sender_name?: string;
    readonly sender_id?: {
      readonly open_id?: string;
    };
  };
  readonly body?: {
    readonly content?: string;
  };
  readonly content?: string;
  readonly mentions?: ReadonlyArray<{
    readonly key?: string;
    readonly id?: string | { readonly open_id?: string };
    readonly name?: string;
  }>;
}

interface FeishuMessageListResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly has_more?: boolean;
    readonly page_token?: string;
    readonly items?: readonly FeishuListedMessageItem[];
  };
}

interface FeishuMessageGetResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly items?: readonly FeishuListedMessageItem[];
  };
}

type FeishuListFn = (payload: {
  readonly params: {
    readonly container_id_type: 'thread' | 'chat';
    readonly container_id: string;
    readonly sort_type?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc';
    readonly page_size?: number;
    readonly page_token?: string;
    readonly with_sender_name?: boolean;
  };
}) => Promise<FeishuMessageListResponse>;

type FeishuGetFn = (payload: {
  readonly path: { readonly message_id: string };
  readonly params?: {
    readonly user_id_type?: 'open_id' | 'user_id' | 'union_id';
    readonly with_sender_name?: boolean;
  };
}) => Promise<FeishuMessageGetResponse>;

export interface StartupRecoveryRouterPort {
  seedActiveThread?(projectId: string, threadId: string, rootMessageId?: string): void;
  registerThreadAlias?(projectId: string, aliasId: string, canonicalThreadId: string): void;
  hasProcessedMessage?(scopeKey: string, messageId: string): boolean;
  recordProcessedMessage?(scopeKey: string, messageId: string): void;
}

export interface StartupRecoveryRoleSyncPort {
  resolveUserRole(projectId: string, openId: string): Promise<ProjectRole | null>;
  getKnownMemberName?(projectId: string, openId: string): string | undefined;
}

export interface RunStartupCrashAndOfflineRecoveryOptions {
  readonly store: SpecovoStore;
  readonly runtime: SpecovoWorkflowRuntime;
  readonly botSessions: FeishuBotSessionManager;
  readonly getClient: (projectId?: string) => FeishuSdkClient | undefined;
  readonly activeProjectIds?: readonly string[];
  readonly router?: StartupRecoveryRouterPort;
  readonly roleSync?: StartupRecoveryRoleSyncPort;
  readonly getBotOpenId?: () => string | undefined;
  readonly getBotName?: () => string | undefined;
  readonly imageProcessor?: ImageProcessor;
  readonly now?: () => Date;
  readonly logger?: WorkflowLogger;
}

export interface StartupRecoverySummary {
  readonly sealedZombieCards: number;
  readonly wokenBoundThreads: number;
  readonly wokenAdminDms: number;
  readonly silentBoundThreads: number;
  readonly silentAdminDms: number;
}

function resolveMessageListFn(client: FeishuSdkClient | undefined): FeishuListFn | undefined {
  if (!client) {
    return undefined;
  }
  const imAny = (client as unknown as {
    im?: {
      v1?: { message?: { list?: FeishuListFn } };
      message?: { list?: FeishuListFn };
    };
  }).im;
  if (typeof imAny?.v1?.message?.list === 'function') {
    return imAny.v1.message.list.bind(imAny.v1.message);
  }
  if (typeof imAny?.message?.list === 'function') {
    return imAny.message.list.bind(imAny.message);
  }
  return undefined;
}

function resolveMessageGetFn(client: FeishuSdkClient | undefined): FeishuGetFn | undefined {
  if (!client) {
    return undefined;
  }
  const imAny = (client as unknown as {
    im?: {
      v1?: { message?: { get?: FeishuGetFn } };
      message?: { get?: FeishuGetFn };
    };
  }).im;
  if (typeof imAny?.v1?.message?.get === 'function') {
    return imAny.v1.message.get.bind(imAny.v1.message);
  }
  if (typeof imAny?.message?.get === 'function') {
    return imAny.message.get.bind(imAny.message);
  }
  return undefined;
}

function extractSenderOpenId(item: FeishuListedMessageItem): string {
  const direct = item.sender?.id?.trim();
  if (direct) {
    return direct;
  }
  return item.sender?.sender_id?.open_id?.trim() ?? '';
}

function extractParsedOfflineItem(
  item: FeishuListedMessageItem,
  botOpenId: string | undefined,
  allowAttachmentsAndQuotes: boolean,
  fallbackRootMessageId?: string,
):
  | {
      readonly msgType: string;
      readonly text: string;
      readonly parsed: ParsedFeishuMessageContent;
      readonly rootId?: string;
      readonly parentId?: string;
      readonly hasExplicitQuote: boolean;
    }
  | undefined {
  const msgType = (item.msg_type ?? item.message_type ?? '').trim().toLowerCase();
  if (msgType === 'audio' || (!allowAttachmentsAndQuotes && msgType === 'interactive')) {
    return undefined;
  }
  const rawContent = item.body?.content ?? item.content ?? '';
  const parsed = parseFeishuMessageContent(
    {
      messageType: msgType || undefined,
      content: rawContent,
      mentions: item.mentions,
    },
    botOpenId,
  );
  const clean = (parsed.cleanText || parsed.rawText).trim();
  const msgId = item.message_id?.trim() ?? '';
  const rootId = item.root_id?.trim() || fallbackRootMessageId?.trim() || undefined;
  const parentId = item.parent_id?.trim() || undefined;
  const hasExplicitQuote = Boolean(
    allowAttachmentsAndQuotes &&
      parentId &&
      parentId !== msgId &&
      parentId !== rootId,
  );

  if (allowAttachmentsAndQuotes) {
    if (!clean && parsed.attachments.length === 0 && !hasExplicitQuote) {
      return undefined;
    }
    return {
      msgType,
      text: clean,
      parsed,
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
      hasExplicitQuote,
    };
  }

  if (clean) {
    return {
      msgType,
      text: clean,
      parsed,
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
      hasExplicitQuote: false,
    };
  }
  if (msgType && msgType !== 'text' && msgType !== 'post') {
    return {
      msgType,
      text: `[${msgType} attachment]`,
      parsed,
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
      hasExplicitQuote: false,
    };
  }
  return undefined;
}

function isStaticProjectMember(project: ProjectConfig, openId: string): boolean {
  return (
    project.maintainers.some((id) => id.trim() === openId) ||
    (project.members ?? []).some((id) => id.trim() === openId)
  );
}

function countMarkdownTaskCheckboxes(
  markdown: string,
): { readonly done: number; readonly total: number } | undefined {
  const items = parseTasksMarkdownChecklist(markdown);
  if (items.length === 0) {
    return undefined;
  }
  const done = items.filter((item) => item.completed).length;
  return { done, total: items.length };
}

const DURABLE_TAIL_SCAN_MAX_BYTES = 256 * 1024;

/**
 * Fast read-only tail check on `<durableDir>/main.jsonl` to determine whether a session
 * may have an unfinished `pi-durable` run without instantiating `Harness.open`.
 * Returns `false` ONLY when `main.jsonl` ends cleanly after a settled assistant `"entry"`
 * commit with zero subsequent `"submission.*"` or `"task.*"` writes; fails safe (`true`)
 * on any parse uncertainty or in-flight submission/task tail.
 */
function mayHaveUnfinishedMainJsonlRun(durableDir: string): boolean {
  const mainPath = path.join(durableDir, 'main.jsonl');
  let fd: number | undefined;
  try {
    const stat = fsSync.statSync(mainPath);
    if (!stat.isFile() || stat.size === 0) {
      return false;
    }
    const readBytes = Math.min(stat.size, DURABLE_TAIL_SCAN_MAX_BYTES);
    const offset = stat.size - readBytes;
    const buf = Buffer.alloc(readBytes);
    fd = fsSync.openSync(mainPath, 'r');
    const actual = fsSync.readSync(fd, buf, 0, readBytes, offset);
    let text = buf.subarray(0, actual).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl === -1) {
        return true;
      }
      text = text.slice(firstNl + 1);
    }
    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) {
      return false;
    }

    let sawAssistantEntry = false;
    let sawOpenWorkAfter = false;
    for (const rawLine of lines) {
      const parsed = JSON.parse(rawLine) as {
        readonly writes?: ReadonlyArray<{
          readonly type?: string;
          readonly value?: {
            readonly model?: ReadonlyArray<{ readonly role?: string }>;
          };
        }>;
      };
      for (const write of parsed.writes ?? []) {
        const writeType = typeof write.type === 'string' ? write.type : '';
        if (
          writeType === 'entry' &&
          Array.isArray(write.value?.model) &&
          write.value.model.some((m) => m?.role === 'assistant')
        ) {
          sawAssistantEntry = true;
          sawOpenWorkAfter = false;
        } else if (
          writeType.startsWith('submission.') ||
          writeType.startsWith('task.')
        ) {
          sawOpenWorkAfter = true;
        }
      }
    }
    return !sawAssistantEntry || sawOpenWorkAfter;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Fast read-only check on `<threadDurableDir>/subagents/registry.json` (never creating files)
 * to see whether any subagent was `running`/`interrupted` or left pending Mailbox deliveries.
 */
function hasPendingSubagentOrMailboxOnDisk(threadDurableDir: string): boolean {
  const registryPath = path.join(threadDurableDir, 'subagents', 'registry.json');
  if (!fsSync.existsSync(registryPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fsSync.readFileSync(registryPath, 'utf8')) as {
      readonly agents?: ReadonlyArray<{
        readonly status?: string;
        readonly interruptedBy?: string;
      }>;
      readonly pending?: readonly unknown[];
    };
    if (Array.isArray(parsed.pending) && parsed.pending.length > 0) {
      return true;
    }
    if (Array.isArray(parsed.agents)) {
      return parsed.agents.some(
        (entry) =>
          entry?.status === 'running' ||
          (entry?.status === 'interrupted' && entry?.interruptedBy !== 'user_stop'),
      );
    }
    return false;
  } catch {
    return true;
  }
}

async function collectWorktreeRecoverySnapshot(
  worktreePath: string | undefined,
  changeSlug: string | undefined,
): Promise<WorktreeRecoverySnapshot | undefined> {
  if (!worktreePath || !fsSync.existsSync(worktreePath)) {
    return undefined;
  }
  if (!(await isGitRepository(worktreePath))) {
    return undefined;
  }

  const branch = (await getSymbolicHeadBranch(worktreePath)) ?? undefined;
  const fullSha = (await getRefSha(worktreePath, 'HEAD')) ?? undefined;
  const headSha = fullSha ? fullSha.slice(0, 7) : undefined;
  const statusRes = await runGit(worktreePath, ['status', '--short'], {
    allowFailure: true,
  });
  let dirtySummary = 'clean';
  if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
    const lines = statusRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    dirtySummary =
      lines.length <= 6
        ? lines.join('; ')
        : `${lines.slice(0, 6).join('; ')}; +${lines.length - 6} more`;
  }

  let tasksProgress: { readonly done: number; readonly total: number } | undefined;
  if (changeSlug) {
    try {
      const changeDir = resolveChangeDir(worktreePath, changeSlug);
      const tasksMd = await fs.readFile(path.join(changeDir, 'tasks.md'), 'utf8');
      tasksProgress = countMarkdownTaskCheckboxes(tasksMd);
    } catch {
      // tasks.md is optional (e.g. during Grill or zero-code changes).
    }
  }

  return {
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
    dirtySummary,
    ...(tasksProgress ? { tasksProgress } : {}),
  };
}

async function resolveBoundThreadContainerId(params: {
  readonly client: FeishuSdkClient | undefined;
  readonly projectId: string;
  readonly threadId: string;
  readonly cursorFeishuThreadId?: string;
  readonly fallbackRootMessageId?: string;
  readonly router?: StartupRecoveryRouterPort;
}): Promise<string | undefined> {
  const fromCursor = params.cursorFeishuThreadId?.trim();
  if (fromCursor?.startsWith('omt_')) {
    return fromCursor;
  }

  const strippedThreadId = normalizeFeishuThreadContainerId(params.threadId);
  if (strippedThreadId.startsWith('omt_')) {
    return strippedThreadId;
  }

  const candidateMessageId =
    fromCursor ||
    (strippedThreadId.startsWith('om_') ? strippedThreadId : undefined) ||
    params.fallbackRootMessageId?.trim();
  if (!candidateMessageId) {
    return strippedThreadId || undefined;
  }

  const getFn = resolveMessageGetFn(params.client);
  if (getFn && candidateMessageId.startsWith('om_')) {
    try {
      const getRes = await getFn({
        path: { message_id: candidateMessageId },
        params: { user_id_type: 'open_id' },
      });
      const discovered = getRes.data?.items?.[0]?.thread_id?.trim();
      if (discovered) {
        params.router?.registerThreadAlias?.(
          params.projectId,
          discovered,
          params.threadId,
        );
        return discovered;
      }
    } catch {
      // Fall back to candidateMessageId if message.get fails or root has no replies yet.
    }
  }

  return candidateMessageId;
}

interface AcceptedOfflineMessageEntry {
  readonly message: MissedOfflineFeishuMessage;
  readonly createTimeMs: number;
  readonly msgType?: string;
  readonly threadId?: string;
  readonly parsed?: ParsedFeishuMessageContent;
  readonly rootId?: string;
  readonly parentId?: string;
  readonly hasExplicitQuote?: boolean;
}

interface SeenWatermarkHeadItem {
  readonly messageId: string;
  readonly createTimeMs: number;
  readonly threadId?: string;
}

/**
 * Generic reverse-chronological (`ByCreateTimeDesc`) Feishu offline message paginator shared
 * across bound-group threads (`container_id_type: 'thread'`) and `Global Admin` DMs (`container_id_type: 'chat'`):
 * - Fast-forwards missing or `>24h` stale cursors to the current container head without replay.
 * - Paginates up to `MAX_CATCHUP_PAGES` pages until reaching the persisted watermark (`lastMessageId` or `lastCreateTimeMs`),
 *   skipping recalled (`deleted: true`), bot/app, empty/interactive, or router-deduped messages.
 */
async function paginateOfflineWatermarkMessages(params: {
  readonly listFn: FeishuListFn;
  readonly containerIdType: 'thread' | 'chat';
  readonly containerId: string;
  readonly cursor: SessionFeishuCursor | undefined;
  readonly nowMs: number;
  readonly botOpenId?: string;
  readonly allowAttachmentsAndQuotes?: boolean;
  readonly fallbackRootMessageId?: string;
  readonly dedupScopeKey: string;
  readonly router?: StartupRecoveryRouterPort;
  readonly onFastForwardHead: (head: SeenWatermarkHeadItem) => void;
  readonly onFastForwardError: (error: unknown) => void;
  readonly onPollError: (error: unknown) => void;
  readonly acceptItem: (
    item: FeishuListedMessageItem,
    meta: { readonly senderId: string; readonly text: string },
  ) =>
    | Promise<{ readonly accepted: boolean; readonly senderName?: string }>
    | { readonly accepted: boolean; readonly senderName?: string };
}): Promise<{
  readonly fastForwarded: boolean;
  readonly pollFailed: boolean;
  readonly orderedEntries: readonly AcceptedOfflineMessageEntry[];
  readonly newestSeenItem?: SeenWatermarkHeadItem;
}> {
  if (
    !params.cursor ||
    params.nowMs - params.cursor.lastCreateTimeMs > MAX_OFFLINE_CATCHUP_WINDOW_MS
  ) {
    try {
      const headRes = await params.listFn({
        params: {
          container_id_type: params.containerIdType,
          container_id: params.containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 1,
          with_sender_name: true,
        },
      });
      const head = headRes.data?.items?.[0];
      const headMsgId =
        head?.message_id?.trim() || params.cursor?.lastMessageId || params.containerId;
      const headTimeMs = head?.create_time
        ? parseFeishuCreateTimeMs(head.create_time, undefined, params.nowMs)
        : params.nowMs;
      const headThreadId = head?.thread_id?.trim() || undefined;
      params.onFastForwardHead({
        messageId: headMsgId,
        createTimeMs: headTimeMs,
        ...(headThreadId ? { threadId: headThreadId } : {}),
      });
    } catch (error) {
      params.onFastForwardError(error);
    }
    return { fastForwarded: true, pollFailed: false, orderedEntries: [] };
  }

  const cursor = params.cursor;
  const collectedNewestFirst: AcceptedOfflineMessageEntry[] = [];
  let newestSeenItem: SeenWatermarkHeadItem | undefined;
  let pageToken: string | undefined;
  let reachedWatermark = false;
  let pollFailed = false;

  for (let page = 0; page < MAX_CATCHUP_PAGES && !reachedWatermark; page += 1) {
    let listRes: FeishuMessageListResponse;
    try {
      listRes = await params.listFn({
        params: {
          container_id_type: params.containerIdType,
          container_id: params.containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: CATCHUP_PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
          with_sender_name: true,
        },
      });
    } catch (error) {
      pollFailed = true;
      params.onPollError(error);
      break;
    }

    const items = listRes.data?.items ?? [];
    if (items.length === 0) {
      break;
    }

    for (const item of items) {
      const msgId = item.message_id?.trim() ?? '';
      if (!msgId) {
        continue;
      }
      const itemTimeMs = parseFeishuCreateTimeMs(
        item.create_time,
        undefined,
        params.nowMs,
      );
      if (msgId === cursor.lastMessageId || itemTimeMs + 2_000 < cursor.lastCreateTimeMs) {
        reachedWatermark = true;
        break;
      }

      const itemThreadId = item.thread_id?.trim() || undefined;
      if (!newestSeenItem) {
        newestSeenItem = {
          messageId: msgId,
          createTimeMs: itemTimeMs,
          ...(itemThreadId ? { threadId: itemThreadId } : {}),
        };
      }

      if (item.deleted === true) {
        continue;
      }
      const senderId = extractSenderOpenId(item);
      const senderType = item.sender?.sender_type?.trim().toLowerCase() ?? '';
      if (
        !senderId ||
        senderType === 'app' ||
        senderType === 'bot' ||
        (params.botOpenId && senderId === params.botOpenId)
      ) {
        continue;
      }
      if (params.router?.hasProcessedMessage?.(params.dedupScopeKey, msgId)) {
        continue;
      }

      const extracted = extractParsedOfflineItem(
        item,
        params.botOpenId,
        Boolean(params.allowAttachmentsAndQuotes),
        params.fallbackRootMessageId,
      );
      if (!extracted) {
        continue;
      }

      const decision = await params.acceptItem(item, {
        senderId,
        text: extracted.text,
      });
      if (!decision.accepted) {
        continue;
      }

      collectedNewestFirst.push({
        message: {
          messageId: msgId,
          senderId,
          ...(decision.senderName ? { senderName: decision.senderName } : {}),
          timestamp: new Date(itemTimeMs).toISOString(),
          text: extracted.text,
        },
        createTimeMs: itemTimeMs,
        msgType: extracted.msgType,
        ...(itemThreadId ? { threadId: itemThreadId } : {}),
        parsed: extracted.parsed,
        ...(extracted.rootId ? { rootId: extracted.rootId } : {}),
        ...(extracted.parentId ? { parentId: extracted.parentId } : {}),
        hasExplicitQuote: extracted.hasExplicitQuote,
      });
    }

    if (!listRes.data?.has_more || !listRes.data.page_token) {
      break;
    }
    pageToken = listRes.data.page_token;
  }

  const orderedEntries = collectedNewestFirst.reverse();
  for (const entry of orderedEntries) {
    params.router?.recordProcessedMessage?.(
      params.dedupScopeKey,
      entry.message.messageId,
    );
  }

  return {
    fastForwarded: false,
    pollFailed,
    orderedEntries,
    ...(newestSeenItem ? { newestSeenItem } : {}),
  };
}

async function pollBoundThreadOfflineMessages(params: {
  readonly store: SpecovoStore;
  readonly client: FeishuSdkClient | undefined;
  readonly project: ProjectConfig;
  readonly threadId: string;
  readonly fallbackRootMessageId?: string;
  readonly botOpenId?: string;
  readonly botName?: string;
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
  readonly router?: StartupRecoveryRouterPort;
  readonly roleSync?: StartupRecoveryRoleSyncPort;
  readonly nowMs: number;
  readonly logger?: WorkflowLogger;
}): Promise<{
  readonly missedMessages: readonly MissedOfflineFeishuMessage[];
  readonly resolvedContainerId?: string;
}> {
  const listFn = resolveMessageListFn(params.client);
  if (!listFn) {
    return { missedMessages: [] };
  }

  const cursor = params.store.readThreadCursor(params.project.name, params.threadId, (msg) =>
    params.logger?.warn(msg),
  );
  const containerId = await resolveBoundThreadContainerId({
    client: params.client,
    projectId: params.project.name,
    threadId: params.threadId,
    cursorFeishuThreadId: cursor?.feishuThreadId,
    fallbackRootMessageId: params.fallbackRootMessageId,
    router: params.router,
  });
  if (!containerId) {
    return { missedMessages: [] };
  }

  const pageResult = await paginateOfflineWatermarkMessages({
    listFn,
    containerIdType: 'thread',
    containerId,
    cursor,
    nowMs: params.nowMs,
    botOpenId: params.botOpenId,
    allowAttachmentsAndQuotes: true,
    ...(params.fallbackRootMessageId
      ? { fallbackRootMessageId: params.fallbackRootMessageId }
      : {}),
    dedupScopeKey: params.project.name,
    router: params.router,
    onFastForwardHead: (head) => {
      const headThreadId = head.threadId || containerId;
      if (headThreadId.startsWith('omt_')) {
        params.router?.registerThreadAlias?.(
          params.project.name,
          headThreadId,
          params.threadId,
        );
      }
      params.store.writeThreadCursor(params.project.name, params.threadId, {
        lastMessageId: head.messageId,
        lastCreateTimeMs: head.createTimeMs,
        chatId: params.project.chatId,
        feishuThreadId: headThreadId,
      });
    },
    onFastForwardError: (error) => {
      params.logger?.warn('Failed to initialize/advance baseline thread Feishu cursor', {
        projectId: params.project.name,
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    onPollError: (error) => {
      params.logger?.warn('Offline thread message catch-up poll failed', {
        projectId: params.project.name,
        threadId: params.threadId,
        containerId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    acceptItem: async (item, { senderId }) => {
      let authorized = false;
      if (params.roleSync) {
        try {
          authorized =
            (await params.roleSync.resolveUserRole(params.project.name, senderId)) !==
            null;
        } catch {
          authorized = isStaticProjectMember(params.project, senderId);
        }
      } else {
        authorized = isStaticProjectMember(params.project, senderId);
      }
      if (!authorized) {
        return { accepted: false };
      }
      const senderName =
        item.sender?.sender_name?.trim() ||
        params.roleSync?.getKnownMemberName?.(params.project.name, senderId);
      return {
        accepted: true,
        ...(senderName ? { senderName } : {}),
      };
    },
  });

  if (pageResult.fastForwarded || !cursor) {
    return { missedMessages: [], resolvedContainerId: containerId };
  }

  const latestUser = pageResult.orderedEntries.at(-1);
  const discoveredOmt =
    latestUser?.threadId ??
    pageResult.newestSeenItem?.threadId ??
    (containerId.startsWith('omt_') ? containerId : undefined);
  if (discoveredOmt?.startsWith('omt_')) {
    params.router?.registerThreadAlias?.(
      params.project.name,
      discoveredOmt,
      params.threadId,
    );
  }

  if (!pageResult.pollFailed) {
    if (latestUser) {
      params.store.advanceThreadCursor(params.project.name, params.threadId, {
        lastMessageId: latestUser.message.messageId,
        lastCreateTimeMs: latestUser.createTimeMs,
        chatId: params.project.chatId,
        ...(discoveredOmt ? { feishuThreadId: discoveredOmt } : {}),
      });
    } else if (pageResult.newestSeenItem) {
      params.store.advanceThreadCursor(params.project.name, params.threadId, {
        lastMessageId: pageResult.newestSeenItem.messageId,
        lastCreateTimeMs: pageResult.newestSeenItem.createTimeMs,
        chatId: params.project.chatId,
        ...(discoveredOmt ? { feishuThreadId: discoveredOmt } : {}),
      });
    } else if (discoveredOmt && discoveredOmt !== cursor.feishuThreadId) {
      params.store.advanceThreadCursor(params.project.name, params.threadId, {
        lastMessageId: cursor.lastMessageId,
        lastCreateTimeMs: cursor.lastCreateTimeMs,
        chatId: params.project.chatId,
        feishuThreadId: discoveredOmt,
      });
    }
  }

  const isStandaloneOfflineBareFileEntry = (
    entry: AcceptedOfflineMessageEntry,
  ): boolean =>
    entry.msgType === 'file' &&
    entry.message.text.trim().length === 0 &&
    !entry.hasExplicitQuote &&
    Boolean(entry.parsed && entry.parsed.attachments.length > 0);

  let splitIdx = pageResult.orderedEntries.length;
  while (
    splitIdx > 0 &&
    isStandaloneOfflineBareFileEntry(pageResult.orderedEntries[splitIdx - 1]!)
  ) {
    splitIdx -= 1;
  }
  const deliverableEntries = pageResult.orderedEntries.slice(0, splitIdx);
  const trailingBareFileEntries = pageResult.orderedEntries.slice(splitIdx);

  const preExistingPending =
    deliverableEntries.length > 0
      ? params.store.readThreadPendingFiles(
          params.project.name,
          params.threadId,
          (msg) => params.logger?.warn(msg),
        )
      : undefined;
  if (deliverableEntries.length > 0 && preExistingPending) {
    params.store.clearThreadPendingFiles(params.project.name, params.threadId);
    if (preExistingPending.receiptCardId) {
      const sealedRes = await sealQueuedFilesReceipt({
        client: params.client,
        receiptCardId: preExistingPending.receiptCardId,
        ...(preExistingPending.receiptSequence !== undefined
          ? { receiptSequence: preExistingPending.receiptSequence }
          : {}),
        items: preExistingPending.items,
      });
      if (sealedRes.sealed && preExistingPending.receiptMessageId) {
        params.store.recordProjectBotCardSummary(
          params.project.name,
          preExistingPending.receiptMessageId,
          {
            markdown: sealedRes.markdown,
            senderName: params.botName?.trim() || 'SpecOvO',
            kind: 'queued-files-receipt',
          },
        );
      }
    }
  }

  let missedMessages: MissedOfflineFeishuMessage[] = [];
  if (deliverableEntries.length > 0) {
    const hasPreExistingQueued = Boolean(
      preExistingPending && preExistingPending.items.length > 0,
    );
    const needsAttachmentOrQuoteStaging =
      hasPreExistingQueued ||
      deliverableEntries.some(
        (entry) =>
          Boolean(entry.parsed && entry.parsed.attachments.length > 0) ||
          Boolean(entry.hasExplicitQuote),
      );

    if (!needsAttachmentOrQuoteStaging) {
      missedMessages = deliverableEntries.map((entry) => entry.message);
    } else {
      const { attachmentsDir } = params.store.ensureProjectArtifactsDirs(
        params.project.name,
      );
      const imageProcessor =
        params.imageProcessor ?? (await getSharedNodeImageProcessor());
      const counter: AttachmentSequenceCounter = { next: 1 };
      const preExistingMaterialized =
        preExistingPending && preExistingPending.items.length > 0
          ? await materializeQueuedThreadFileBlocks({
              items: preExistingPending.items,
              counter,
              ...(params.model ? { model: params.model } : {}),
              imageProcessor,
            })
          : undefined;
      const botName = params.botName?.trim() || 'SpecOvO';
      missedMessages = [];
      for (const entry of deliverableEntries) {
        if (
          entry.parsed &&
          (entry.parsed.attachments.length > 0 || entry.hasExplicitQuote)
        ) {
          const assembled = await assembleSingleFeishuMessageBlocks({
            client: params.client,
            attachmentsDir,
            messageId: entry.message.messageId,
            rootMessageId: entry.rootId ?? params.fallbackRootMessageId,
            ...(entry.parentId ? { parentMessageId: entry.parentId } : {}),
            isExistingThread: true,
            parsed: entry.parsed,
            ...(params.model ? { model: params.model } : {}),
            imageProcessor,
            lookupBotCardSummary: (msgId) =>
              params.store.getProjectBotCardSummary(params.project.name, msgId),
            resolveMemberName: (openId) =>
              params.roleSync?.getKnownMemberName?.(params.project.name, openId),
            ...(params.botOpenId ? { botOpenId: params.botOpenId } : {}),
            botName,
            counter,
          });
          missedMessages.push({
            ...entry.message,
            text: assembled.plainTextSummary || entry.message.text,
            ...(assembled.blocks.length > 0
              ? { contentBlocks: assembled.blocks }
              : {}),
          });
        } else {
          missedMessages.push(entry.message);
        }
      }

      if (preExistingMaterialized && missedMessages.length > 0) {
        const first = missedMessages[0]!;
        const existingFirstBlocks = first.contentBlocks
          ? [...first.contentBlocks]
          : first.text.trim().length > 0
            ? [{ type: 'text' as const, text: first.text }]
            : [];
        missedMessages[0] = {
          ...first,
          text: [preExistingMaterialized.plainTextSummary, first.text]
            .filter((part) => part.trim().length > 0)
            .join('\n\n'),
          contentBlocks: [...preExistingMaterialized.blocks, ...existingFirstBlocks],
        };
      }
    }
  }

  if (trailingBareFileEntries.length > 0) {
    const { attachmentsDir } = params.store.ensureProjectArtifactsDirs(
      params.project.name,
    );
    let currentLedger = params.store.readThreadPendingFiles(
      params.project.name,
      params.threadId,
      (msg) => params.logger?.warn(msg),
    );
    let mergedItems = currentLedger?.items ?? [];
    for (const bareEntry of trailingBareFileEntries) {
      const staged = await stageStandaloneThreadFileItems({
        client: params.client,
        attachmentsDir,
        sourceMessageId: bareEntry.message.messageId,
        attachments: bareEntry.parsed?.attachments ?? [],
      });
      mergedItems = await mergePendingThreadFileItems(mergedItems, staged);
    }
    const lastBareMessageId =
      trailingBareFileEntries.at(-1)!.message.messageId;
    const receipt = await sendOrUpdateQueuedFilesReceipt({
      client: params.client,
      replyAnchorMessageId: lastBareMessageId,
      ...(currentLedger?.receiptMessageId
        ? { existingReceiptMessageId: currentLedger.receiptMessageId }
        : {}),
      ...(currentLedger?.receiptCardId
        ? { existingReceiptCardId: currentLedger.receiptCardId }
        : {}),
      ...(currentLedger?.receiptSequence !== undefined
        ? { existingReceiptSequence: currentLedger.receiptSequence }
        : {}),
      items: mergedItems,
    });
    if (receipt.receiptMessageId && receipt.receiptCardId) {
      params.store.recordProjectBotCardSummary(
        params.project.name,
        receipt.receiptMessageId,
        {
          markdown: receipt.markdown,
          senderName: params.botName?.trim() || 'SpecOvO',
          kind: 'queued-files-receipt',
        },
      );
    }
    currentLedger = params.store.writeThreadPendingFiles(
      params.project.name,
      params.threadId,
      {
        ...(receipt.receiptMessageId
          ? { receiptMessageId: receipt.receiptMessageId }
          : {}),
        ...(receipt.receiptCardId
          ? { receiptCardId: receipt.receiptCardId }
          : {}),
        ...(receipt.receiptSequence !== undefined
          ? { receiptSequence: receipt.receiptSequence }
          : {}),
        items: mergedItems,
      },
    );
  }

  return {
    missedMessages,
    resolvedContainerId: discoveredOmt ?? containerId,
  };
}

async function pollAdminDmOfflineMessages(params: {
  readonly store: SpecovoStore;
  readonly client: FeishuSdkClient | undefined;
  readonly openId: string;
  readonly botOpenId?: string;
  readonly router?: StartupRecoveryRouterPort;
  readonly nowMs: number;
  readonly logger?: WorkflowLogger;
}): Promise<{
  readonly missedMessages: readonly MissedOfflineFeishuMessage[];
  readonly chatId?: string;
  readonly fallbackAnchorId?: string;
}> {
  const cursor = params.store.readDmCursor(params.openId, (msg) =>
    params.logger?.warn(msg),
  );
  const chatId = cursor?.chatId?.trim();
  const listFn = resolveMessageListFn(params.client);
  if (!listFn || !cursor || !chatId) {
    return {
      missedMessages: [],
      ...(chatId ? { chatId } : {}),
      ...(cursor?.lastMessageId ? { fallbackAnchorId: cursor.lastMessageId } : {}),
    };
  }

  const pageResult = await paginateOfflineWatermarkMessages({
    listFn,
    containerIdType: 'chat',
    containerId: chatId,
    cursor,
    nowMs: params.nowMs,
    botOpenId: params.botOpenId,
    dedupScopeKey: 'p2p',
    router: params.router,
    onFastForwardHead: (head) => {
      params.store.writeDmCursor(params.openId, {
        lastMessageId: head.messageId || cursor.lastMessageId,
        lastCreateTimeMs: head.createTimeMs,
        chatId,
      });
    },
    onFastForwardError: (error) => {
      params.logger?.warn('Failed to advance stale Admin DM Feishu cursor', {
        openId: params.openId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    onPollError: (error) => {
      params.logger?.warn('Offline Admin DM message catch-up poll failed', {
        openId: params.openId,
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    acceptItem: (item, { senderId, text }) => {
      if (senderId !== params.openId || /^\/claim(?:\s|$)/i.test(text)) {
        return { accepted: false };
      }
      const senderName = item.sender?.sender_name?.trim();
      return {
        accepted: true,
        ...(senderName ? { senderName } : {}),
      };
    },
  });

  if (pageResult.fastForwarded) {
    return {
      missedMessages: [],
      chatId,
      fallbackAnchorId: cursor.lastMessageId,
    };
  }

  const latestUser = pageResult.orderedEntries.at(-1);
  if (!pageResult.pollFailed) {
    if (latestUser) {
      params.store.advanceDmCursor(params.openId, {
        lastMessageId: latestUser.message.messageId,
        lastCreateTimeMs: latestUser.createTimeMs,
        chatId,
      });
    } else if (pageResult.newestSeenItem) {
      params.store.advanceDmCursor(params.openId, {
        lastMessageId: pageResult.newestSeenItem.messageId,
        lastCreateTimeMs: pageResult.newestSeenItem.createTimeMs,
        chatId,
      });
    }
  }

  return {
    missedMessages: pageResult.orderedEntries.map((entry) => entry.message),
    chatId,
    fallbackAnchorId: latestUser?.message.messageId ?? cursor.lastMessageId,
  };
}

/**
 * Unified `SpecovoDaemon` startup crash/reboot recovery & session-scoped offline Feishu catch-up.
 */
export async function runStartupCrashAndOfflineRecovery(
  options: RunStartupCrashAndOfflineRecoveryOptions,
): Promise<StartupRecoverySummary> {
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const botOpenId =
    options.getBotOpenId?.()?.trim() ||
    (options.store.hasFeishuConfig()
      ? options.store.readFeishuConfig().botOpenId?.trim()
      : undefined);
  const botName = options.getBotName?.()?.trim() || 'SpecOvO';

  const leftoverStreams = options.store.readActiveStreams((msg) =>
    options.logger?.warn(msg),
  );
  const interruptedBoundThreads = new Set<string>();
  const interruptedAdminDms = new Set<string>();
  let sealedZombieCards = 0;

  for (const stream of leftoverStreams) {
    if (stream.scope === 'bound_group' && stream.projectId && stream.threadId) {
      interruptedBoundThreads.add(`${stream.projectId}::${stream.threadId}`);
    } else if (stream.scope === 'dm' && stream.dmSenderId) {
      interruptedAdminDms.add(stream.dmSenderId);
    }

    const client = options.getClient(stream.projectId) ?? options.getClient();
    const cardkit = (client as Partial<FeishuSdkClient> | undefined)?.cardkit?.v1;
    if (
      client &&
      typeof cardkit?.card?.settings === 'function' &&
      (typeof cardkit?.card?.update === 'function' ||
        typeof cardkit?.cardElement?.update === 'function')
    ) {
      try {
        const sealed = await sealZombieStreamingCard({
          client,
          cardId: stream.cardId,
          lastSequence: stream.lastSequence,
        });
        if (sealed) {
          sealedZombieCards += 1;
        }
      } catch (error) {
        options.logger?.warn('Best-effort zombie streaming card seal failed on startup', {
          cardId: stream.cardId,
          scope: stream.scope,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  options.store.clearActiveStreams();

  let wokenBoundThreads = 0;
  let silentBoundThreads = 0;
  let wokenAdminDms = 0;
  let silentAdminDms = 0;

  const projectIds = options.activeProjectIds
    ? [...options.activeProjectIds]
    : options.store.listProjectIds();

  for (const projectId of projectIds) {
    const project = options.store.getProject(projectId);
    if (!project) {
      continue;
    }
    const durableRoot = options.store.paths.durableDir(projectId);
    if (!fsSync.existsSync(durableRoot)) {
      continue;
    }

    const activeTasksByThread = new Map<string, WorkflowState>();
    for (const wf of options.store.listWorkflows(projectId)) {
      if (isActiveChangeStage(wf.stage)) {
        activeTasksByThread.set(wf.threadId, wf);
      }
    }

    const dirEntries = fsSync
      .readdirSync(durableRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      const threadId = decodeDurableSessionKey(entry.name);
      if (!threadId) {
        continue;
      }
      const threadDurableDir = assertPathWithinBoundary(
        durableRoot,
        path.join(durableRoot, entry.name),
      );
      if (!fsSync.existsSync(path.join(threadDurableDir, 'main.jsonl'))) {
        continue;
      }

      const activeTask = activeTasksByThread.get(threadId);
      const worktreePath = activeTask
        ? options.runtime.worktreeManager.getWorktreePath(projectId, activeTask.slug)
        : undefined;
      const inferredRootId =
        extractThreadPrefixedRootMessageId(threadId) ??
        activeTask?.progressCardMessageId;
      options.router?.seedActiveThread?.(projectId, threadId, inferredRootId);

      try {
        const streamInterrupted = interruptedBoundThreads.has(
          `${projectId}::${threadId}`,
        );
        const client = options.getClient(projectId) ?? options.getClient();
        const activeModel = options.runtime.orchestrator.resolveActiveOrchestratorModel(
          project,
          threadId,
          activeTask?.slug,
        );
        const polled = await pollBoundThreadOfflineMessages({
          store: options.store,
          client,
          project,
          threadId,
          fallbackRootMessageId: inferredRootId,
          botOpenId,
          botName,
          ...(activeModel ? { model: activeModel } : {}),
          ...(options.imageProcessor ? { imageProcessor: options.imageProcessor } : {}),
          router: options.router,
          roleSync: options.roleSync,
          nowMs,
          logger: options.logger,
        });

        const needsHarnessInspection =
          Boolean(activeTask) ||
          streamInterrupted ||
          polled.missedMessages.length > 0 ||
          hasPendingSubagentOrMailboxOnDisk(threadDurableDir) ||
          mayHaveUnfinishedMainJsonlRun(threadDurableDir);

        if (!needsHarnessInspection) {
          silentBoundThreads += 1;
          continue;
        }

        const startupState =
          await options.runtime.orchestrator.consumeThreadStartupRecoveryState({
            projectConfig: project,
            threadId,
            ...(activeTask ? { changeSlug: activeTask.slug, worktreePath } : {}),
          });
        const orchestratorTurnInterrupted =
          streamInterrupted || startupState.hadUnfinishedRun;
        const wasInterruptedMidTurn =
          orchestratorTurnInterrupted ||
          startupState.interruptedSubagents.length > 0 ||
          startupState.pendingMailboxCount > 0;

        if (!wasInterruptedMidTurn && polled.missedMessages.length === 0) {
          silentBoundThreads += 1;
          if (!activeTask) {
            await options.runtime.orchestrator.hibernateThread(projectId, threadId);
          }
          continue;
        }

        const worktreeSnapshot = wasInterruptedMidTurn
          ? await collectWorktreeRecoverySnapshot(worktreePath, activeTask?.slug)
          : undefined;

        const wakePrompt = buildRecoveryWakePrompt({
          scope: 'bound_group',
          wasInterruptedMidTurn,
          orchestratorTurnInterrupted,
          ...(activeTask
            ? {
                workflowSlug: activeTask.slug,
                workflowStage: activeTask.stage,
              }
            : {}),
          ...(worktreeSnapshot ? { worktreeSnapshot } : {}),
          ...(startupState.interruptedSubagents.length > 0
            ? { interruptedSubagents: startupState.interruptedSubagents }
            : {}),
          ...(startupState.pendingMailboxCount > 0
            ? { pendingMailboxCount: startupState.pendingMailboxCount }
            : {}),
          missedMessages: polled.missedMessages,
        });

        const newestMissed = polled.missedMessages.at(-1);
        const existingCursor = options.store.readThreadCursor(projectId, threadId);
        const replyAnchor =
          newestMissed?.messageId ||
          existingCursor?.lastMessageId ||
          inferredRootId ||
          threadId;
        const effectiveSenderId =
          newestMissed?.senderId ||
          activeTask?.requesterId ||
          startupState.workflowState?.requesterId ||
          project.maintainers[0] ||
          'system';
        const effectiveSenderName = newestMissed?.senderName ?? activeTask?.requesterName;

        await options.runtime.recoverBoundThreadSessionTurn({
          projectId,
          threadId,
          replyToMessageId: replyAnchor,
          senderId: effectiveSenderId,
          ...(effectiveSenderName ? { senderName: effectiveSenderName } : {}),
          wakePrompt,
          initialStatus: wasInterruptedMidTurn
            ? 'Recovering interrupted session...'
            : 'Catching up on missed messages...',
        });
        wokenBoundThreads += 1;
      } catch (error) {
        options.logger?.warn('Startup recovery skipped/failed for bound-group thread', {
          projectId,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const globalAdmins = new Set<string>(
    options.store.hasFeishuConfig()
      ? options.store
          .readFeishuConfig()
          .globalAdmins.map((id) => id.trim())
          .filter(Boolean)
      : [],
  );
  const dmDurableRoot = path.join(options.store.paths.globalDurableDir, 'dm');
  if (globalAdmins.size > 0 && fsSync.existsSync(dmDurableRoot)) {
    const dmEntries = fsSync
      .readdirSync(dmDurableRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dmEntries) {
      const openId = decodeDurableSessionKey(entry.name);
      if (!openId || !globalAdmins.has(openId)) {
        continue;
      }
      const dmDir = assertPathWithinBoundary(
        dmDurableRoot,
        path.join(dmDurableRoot, entry.name),
      );
      if (!fsSync.existsSync(path.join(dmDir, 'main.jsonl'))) {
        continue;
      }

      try {
        const streamInterrupted = interruptedAdminDms.has(openId);
        const polledDm = await pollAdminDmOfflineMessages({
          store: options.store,
          client: options.getClient(),
          openId,
          botOpenId,
          router: options.router,
          nowMs,
          logger: options.logger,
        });

        const needsDmHarnessInspection =
          streamInterrupted ||
          polledDm.missedMessages.length > 0 ||
          mayHaveUnfinishedMainJsonlRun(dmDir);

        if (!needsDmHarnessInspection) {
          silentAdminDms += 1;
          continue;
        }

        const dmStartup = await options.botSessions.inspectAndAbortDmStartupState(openId);
        const wasInterruptedMidTurn = streamInterrupted || dmStartup.hadUnfinishedRun;

        if (!wasInterruptedMidTurn && polledDm.missedMessages.length === 0) {
          silentAdminDms += 1;
          continue;
        }

        await options.botSessions.recoverAdminDmSession({
          openId,
          ...(polledDm.chatId ? { chatId: polledDm.chatId } : {}),
          ...(polledDm.fallbackAnchorId
            ? { anchorMessageId: polledDm.fallbackAnchorId }
            : {}),
          wasInterruptedMidTurn,
          orchestratorTurnInterrupted: wasInterruptedMidTurn,
          missedMessages: polledDm.missedMessages,
        });
        wokenAdminDms += 1;
      } catch (error) {
        options.logger?.warn(
          'Startup recovery skipped/failed for Global Admin DM session',
          {
            openId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
  }

  return {
    sealedZombieCards,
    wokenBoundThreads,
    wokenAdminDms,
    silentBoundThreads,
    silentAdminDms,
  };
}

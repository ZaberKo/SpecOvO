import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildRecoveryWakePrompt,
  type MissedOfflineFeishuMessage,
  type WorktreeRecoverySnapshot,
} from '../agents/index.js';
import {
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import { sealZombieStreamingCard } from '../feishu/cards/index.js';
import {
  parseFeishuCreateTimeMs,
  parseFeishuMessageContent,
} from '../feishu/gateway/router.js';
import type { FeishuSdkClient, ProjectRole } from '../feishu/types.js';
import {
  assertPathWithinBoundary,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import { resolveChangeDir } from './change-package.js';
import type { FeishuBotSessionManager } from './feishu-assistant.js';
import type { SpecovoWorkflowRuntime } from './runtime.js';
import type { WorkflowLogger } from './types.js';

export const MAX_OFFLINE_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CATCHUP_PAGES = 10;
const CATCHUP_PAGE_SIZE = 50;

const TERMINAL_WORKFLOW_STAGES = new Set<string>(['merged', 'abandoned', 'reverted']);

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

function decodeBase64UrlKey(encoded: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return undefined;
  }
  try {
    const raw = Buffer.from(encoded, 'base64url').toString('utf8');
    if (!raw || Buffer.from(raw, 'utf8').toString('base64url') !== encoded) {
      return undefined;
    }
    return raw;
  } catch {
    return undefined;
  }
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

function extractItemText(item: FeishuListedMessageItem, botOpenId?: string): string {
  const msgType = item.msg_type ?? item.message_type;
  if (msgType === 'interactive') {
    return '';
  }
  const rawContent = item.body?.content ?? item.content ?? '';
  const parsed = parseFeishuMessageContent(
    {
      messageType: msgType,
      content: rawContent,
      mentions: item.mentions,
    },
    botOpenId,
  );
  const clean = parsed.cleanText || parsed.rawText;
  if (clean.trim()) {
    return clean.trim();
  }
  if (msgType && msgType !== 'text' && msgType !== 'post') {
    return `[${msgType} attachment]`;
  }
  return '';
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
  let done = 0;
  let total = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\s*[-*+]\s+\[([ xX])\]\s+/.exec(line);
    if (!match) {
      continue;
    }
    total += 1;
    if (match[1]?.toLowerCase() === 'x') {
      done += 1;
    }
  }
  return total > 0 ? { done, total } : undefined;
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
  const statusRes = await runGit(worktreePath, ['status', '--short'], { allowFailure: true });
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

  const strippedThreadId = params.threadId.startsWith('thread_')
    ? params.threadId.slice('thread_'.length).trim()
    : params.threadId.trim();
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
        params.router?.registerThreadAlias?.(params.projectId, discovered, params.threadId);
        return discovered;
      }
    } catch {
      // Fall back to candidateMessageId if message.get fails or root has no replies yet.
    }
  }

  return candidateMessageId;
}

async function pollBoundThreadOfflineMessages(params: {
  readonly store: SpecovoStore;
  readonly client: FeishuSdkClient | undefined;
  readonly project: ProjectConfig;
  readonly threadId: string;
  readonly fallbackRootMessageId?: string;
  readonly botOpenId?: string;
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

  // Case 1 (no baseline cursor yet) or Case 2 (>24h stale cursor): fast-forward cursor to current head without replay.
  if (!cursor || params.nowMs - cursor.lastCreateTimeMs > MAX_OFFLINE_CATCHUP_WINDOW_MS) {
    try {
      const headRes = await listFn({
        params: {
          container_id_type: 'thread',
          container_id: containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 1,
          with_sender_name: true,
        },
      });
      const head = headRes.data?.items?.[0];
      const headMsgId = head?.message_id?.trim() || cursor?.lastMessageId || containerId;
      const headTimeMs = head?.create_time
        ? parseFeishuCreateTimeMs(head.create_time, undefined, params.nowMs)
        : params.nowMs;
      const headThreadId = head?.thread_id?.trim() || containerId;
      if (headThreadId.startsWith('omt_')) {
        params.router?.registerThreadAlias?.(params.project.name, headThreadId, params.threadId);
      }
      params.store.writeThreadCursor(params.project.name, params.threadId, {
        lastMessageId: headMsgId,
        lastCreateTimeMs: headTimeMs,
        chatId: params.project.chatId,
        feishuThreadId: headThreadId,
      });
    } catch (error) {
      params.logger?.warn('Failed to initialize/advance baseline thread Feishu cursor', {
        projectId: params.project.name,
        threadId: params.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { missedMessages: [], resolvedContainerId: containerId };
  }

  // Case 3: Within 24h window — paginate reverse-chronologically until hitting watermark.
  const collectedNewestFirst: Array<{
    readonly message: MissedOfflineFeishuMessage;
    readonly createTimeMs: number;
    readonly threadId?: string;
  }> = [];
  let newestSeenItem:
    | { readonly messageId: string; readonly createTimeMs: number; readonly threadId?: string }
    | undefined;
  let pageToken: string | undefined;
  let reachedWatermark = false;

  for (let page = 0; page < MAX_CATCHUP_PAGES && !reachedWatermark; page += 1) {
    let listRes: FeishuMessageListResponse;
    try {
      listRes = await listFn({
        params: {
          container_id_type: 'thread',
          container_id: containerId,
          sort_type: 'ByCreateTimeDesc',
          page_size: CATCHUP_PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
          with_sender_name: true,
        },
      });
    } catch (error) {
      params.logger?.warn('Offline thread message catch-up poll failed', {
        projectId: params.project.name,
        threadId: params.threadId,
        containerId,
        error: error instanceof Error ? error.message : String(error),
      });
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
      const itemTimeMs = parseFeishuCreateTimeMs(item.create_time, undefined, params.nowMs);
      if (msgId === cursor.lastMessageId || itemTimeMs < cursor.lastCreateTimeMs) {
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

      // Skip recalled offline unread messages (`deleted: true`).
      if (item.deleted === true) {
        continue;
      }
      const senderId = extractSenderOpenId(item);
      if (
        !senderId ||
        item.sender?.sender_type === 'app' ||
        (params.botOpenId && senderId === params.botOpenId)
      ) {
        continue;
      }
      if (params.router?.hasProcessedMessage?.(params.project.name, msgId)) {
        continue;
      }

      // Verify live or persisted bound-group membership.
      let authorized = false;
      if (params.roleSync) {
        try {
          authorized = (await params.roleSync.resolveUserRole(params.project.name, senderId)) !== null;
        } catch {
          authorized = isStaticProjectMember(params.project, senderId);
        }
      } else {
        authorized = isStaticProjectMember(params.project, senderId);
      }
      if (!authorized) {
        continue;
      }

      const text = extractItemText(item, params.botOpenId);
      if (!text) {
        continue;
      }

      const senderName =
        item.sender?.sender_name?.trim() ||
        params.roleSync?.getKnownMemberName?.(params.project.name, senderId);

      collectedNewestFirst.push({
        message: {
          messageId: msgId,
          senderId,
          ...(senderName ? { senderName } : {}),
          timestamp: new Date(itemTimeMs).toISOString(),
          text,
        },
        createTimeMs: itemTimeMs,
        ...(itemThreadId ? { threadId: itemThreadId } : {}),
      });
    }

    if (!listRes.data?.has_more || !listRes.data.page_token) {
      break;
    }
    pageToken = listRes.data.page_token;
  }

  const ordered = collectedNewestFirst.reverse();
  for (const entry of ordered) {
    params.router?.recordProcessedMessage?.(params.project.name, entry.message.messageId);
  }

  const latestUser = ordered.at(-1);
  const discoveredOmt =
    latestUser?.threadId ??
    newestSeenItem?.threadId ??
    (containerId.startsWith('omt_') ? containerId : undefined);
  if (discoveredOmt?.startsWith('omt_')) {
    params.router?.registerThreadAlias?.(params.project.name, discoveredOmt, params.threadId);
  }

  if (latestUser) {
    params.store.advanceThreadCursor(params.project.name, params.threadId, {
      lastMessageId: latestUser.message.messageId,
      lastCreateTimeMs: latestUser.createTimeMs,
      chatId: params.project.chatId,
      ...(discoveredOmt ? { feishuThreadId: discoveredOmt } : {}),
    });
  } else if (newestSeenItem) {
    params.store.advanceThreadCursor(params.project.name, params.threadId, {
      lastMessageId: newestSeenItem.messageId,
      lastCreateTimeMs: newestSeenItem.createTimeMs,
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

  return {
    missedMessages: ordered.map((entry) => entry.message),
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
  const cursor = params.store.readDmCursor(params.openId, (msg) => params.logger?.warn(msg));
  const chatId = cursor?.chatId?.trim();
  const listFn = resolveMessageListFn(params.client);
  // Bot identity (`tenant_access_token`) requires the P2P `chat_id` (`oc_xxx`) for
  // `im.v1.message.list` (`container_id_type: "chat"`), whereas DM durable directories
  // key by `open_id` (`ou_xxx`). Pre-upgrade DM directories without `cursor.json.chatId`
  // skip historical polling on first boot until the next live DM records `chatId`.
  if (!listFn || !cursor || !chatId) {
    return {
      missedMessages: [],
      ...(chatId ? { chatId } : {}),
      ...(cursor?.lastMessageId ? { fallbackAnchorId: cursor.lastMessageId } : {}),
    };
  }

  if (params.nowMs - cursor.lastCreateTimeMs > MAX_OFFLINE_CATCHUP_WINDOW_MS) {
    try {
      const headRes = await listFn({
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 1,
          with_sender_name: true,
        },
      });
      const head = headRes.data?.items?.[0];
      params.store.writeDmCursor(params.openId, {
        lastMessageId: head?.message_id?.trim() || cursor.lastMessageId,
        lastCreateTimeMs: head?.create_time
          ? parseFeishuCreateTimeMs(head.create_time, undefined, params.nowMs)
          : params.nowMs,
        chatId,
      });
    } catch (error) {
      params.logger?.warn('Failed to advance stale Admin DM Feishu cursor', {
        openId: params.openId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { missedMessages: [], chatId, fallbackAnchorId: cursor.lastMessageId };
  }

  const collectedNewestFirst: Array<{
    readonly message: MissedOfflineFeishuMessage;
    readonly createTimeMs: number;
  }> = [];
  let newestSeenItem: { readonly messageId: string; readonly createTimeMs: number } | undefined;
  let pageToken: string | undefined;
  let reachedWatermark = false;

  for (let page = 0; page < MAX_CATCHUP_PAGES && !reachedWatermark; page += 1) {
    let listRes: FeishuMessageListResponse;
    try {
      listRes = await listFn({
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: CATCHUP_PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
          with_sender_name: true,
        },
      });
    } catch (error) {
      params.logger?.warn('Offline Admin DM message catch-up poll failed', {
        openId: params.openId,
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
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
      const itemTimeMs = parseFeishuCreateTimeMs(item.create_time, undefined, params.nowMs);
      if (msgId === cursor.lastMessageId || itemTimeMs < cursor.lastCreateTimeMs) {
        reachedWatermark = true;
        break;
      }

      if (!newestSeenItem) {
        newestSeenItem = { messageId: msgId, createTimeMs: itemTimeMs };
      }

      if (item.deleted === true) {
        continue;
      }
      const senderId = extractSenderOpenId(item);
      if (
        !senderId ||
        item.sender?.sender_type === 'app' ||
        (params.botOpenId && senderId === params.botOpenId) ||
        senderId !== params.openId
      ) {
        continue;
      }
      if (params.router?.hasProcessedMessage?.('p2p', msgId)) {
        continue;
      }

      const text = extractItemText(item, params.botOpenId);
      if (!text || /^\/claim(?:\s|$)/i.test(text)) {
        continue;
      }

      const senderName = item.sender?.sender_name?.trim();
      collectedNewestFirst.push({
        message: {
          messageId: msgId,
          senderId,
          ...(senderName ? { senderName } : {}),
          timestamp: new Date(itemTimeMs).toISOString(),
          text,
        },
        createTimeMs: itemTimeMs,
      });
    }

    if (!listRes.data?.has_more || !listRes.data.page_token) {
      break;
    }
    pageToken = listRes.data.page_token;
  }

  const ordered = collectedNewestFirst.reverse();
  for (const entry of ordered) {
    params.router?.recordProcessedMessage?.('p2p', entry.message.messageId);
  }

  const latestUser = ordered.at(-1);
  if (latestUser) {
    params.store.advanceDmCursor(params.openId, {
      lastMessageId: latestUser.message.messageId,
      lastCreateTimeMs: latestUser.createTimeMs,
      chatId,
    });
  } else if (newestSeenItem) {
    params.store.advanceDmCursor(params.openId, {
      lastMessageId: newestSeenItem.messageId,
      lastCreateTimeMs: newestSeenItem.createTimeMs,
      chatId,
    });
  }

  return {
    missedMessages: ordered.map((entry) => entry.message),
    chatId,
    fallbackAnchorId: latestUser?.message.messageId ?? cursor.lastMessageId,
  };
}

/**
 * Unified `SpecovoDaemon` startup crash/reboot recovery & session-scoped offline Feishu catch-up:
 * 1. Seals any pre-crash zombie streaming cards recorded in `SPECOVO_HOME/run/active-streams.json`
 *    (`streaming_mode: false`, dead `[ Stop ]` button removed) and clears `active-streams.json`.
 * 2. Inspects existing durable bound-group threads and existing `Global Admin` DM sessions ONLY
 *    (zero main-group new-thread history scanning), aborts any half-open `pi.live.run` before waking,
 *    polls missed offline Feishu messages (`ByCreateTimeDesc`, `24h` cap, `deleted: true` skip,
 *    router `messageId` deduplication), and wakes `Orchestrator` / Admin DM with a single
 *    `[System Recovery Notice]` streaming turn ONLY when `wasInterruptedMidTurn` or missed messages exist.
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

  // 1. Seal pre-crash zombie streaming cards from `run/active-streams.json`.
  const leftoverStreams = options.store.readActiveStreams((msg) => options.logger?.warn(msg));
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

  // 2. Recover existing bound-group durable thread sessions.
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
      if (!TERMINAL_WORKFLOW_STAGES.has(wf.stage)) {
        activeTasksByThread.set(wf.threadId, wf);
      }
    }

    const dirEntries = fsSync
      .readdirSync(durableRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      const threadId = decodeBase64UrlKey(entry.name);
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
      const inferredRootId = threadId.startsWith('thread_')
        ? threadId.slice('thread_'.length)
        : activeTask?.progressCardMessageId;
      options.router?.seedActiveThread?.(projectId, threadId, inferredRootId);

      try {
        const startupState = await options.runtime.orchestrator.consumeThreadStartupRecoveryState({
          projectConfig: project,
          threadId,
          ...(activeTask ? { changeSlug: activeTask.slug, worktreePath } : {}),
        });
        const streamInterrupted = interruptedBoundThreads.has(`${projectId}::${threadId}`);
        const orchestratorTurnInterrupted = streamInterrupted || startupState.hadUnfinishedRun;
        const wasInterruptedMidTurn =
          orchestratorTurnInterrupted ||
          startupState.interruptedSubagents.length > 0 ||
          startupState.pendingMailboxCount > 0;

        const client = options.getClient(projectId) ?? options.getClient();
        const polled = await pollBoundThreadOfflineMessages({
          store: options.store,
          client,
          project,
          threadId,
          fallbackRootMessageId: inferredRootId,
          botOpenId,
          router: options.router,
          roleSync: options.roleSync,
          nowMs,
          logger: options.logger,
        });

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

  // 3. Recover existing `Global Admin` DM durable sessions.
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
      const openId = decodeBase64UrlKey(entry.name);
      if (!openId || !globalAdmins.has(openId)) {
        continue;
      }
      const dmDir = assertPathWithinBoundary(dmDurableRoot, path.join(dmDurableRoot, entry.name));
      if (!fsSync.existsSync(path.join(dmDir, 'main.jsonl'))) {
        continue;
      }

      try {
        const dmStartup = await options.botSessions.inspectAndAbortDmStartupState(openId);
        const streamInterrupted = interruptedAdminDms.has(openId);
        const wasInterruptedMidTurn = streamInterrupted || dmStartup.hadUnfinishedRun;
        const polledDm = await pollAdminDmOfflineMessages({
          store: options.store,
          client: options.getClient(),
          openId,
          botOpenId,
          router: options.router,
          nowMs,
          logger: options.logger,
        });

        if (!wasInterruptedMidTurn && polledDm.missedMessages.length === 0) {
          silentAdminDms += 1;
          continue;
        }

        await options.botSessions.recoverAdminDmSession({
          openId,
          ...(polledDm.chatId ? { chatId: polledDm.chatId } : {}),
          ...(polledDm.fallbackAnchorId ? { anchorMessageId: polledDm.fallbackAnchorId } : {}),
          wasInterruptedMidTurn,
          orchestratorTurnInterrupted: wasInterruptedMidTurn,
          missedMessages: polledDm.missedMessages,
        });
        wokenAdminDms += 1;
      } catch (error) {
        options.logger?.warn('Startup recovery skipped/failed for Global Admin DM session', {
          openId,
          error: error instanceof Error ? error.message : String(error),
        });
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

import fs from 'node:fs';
import path from 'node:path';
import {
  StreamingReplyCardSession,
  defaultStreamingReplyFoldRegistry,
  type StreamingReplyFoldRegistry,
} from '../feishu/cards/index.js';
import {
  attachTurnEventObserver,
  type DisplayPathRoots,
  type StreamingCardLifecycleCallbacks,
  type StreamingTurnEvent,
  type StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from '../feishu/types.js';
import {
  advanceSessionCursorAtPath,
  createSpecovoPaths,
  readSessionCursorAtPath,
  recordBotCardSummaryAtPath,
  removeActiveStreamAtPath,
  upsertActiveStreamAtPath,
} from '../storage/index.js';

const MAX_THREAD_TEXT_LENGTH = 4000;

export type StreamingTurnOrigin = 'user' | 'system' | 'mailbox';

export interface QuiescenceOrchestratorPort {
  isThreadQuiescent(projectId: string, threadId: string): boolean;
  setThreadTurnEventObserver(
    projectId: string,
    threadId: string,
    observer: StreamingTurnEventHandler | undefined,
  ): void;
}

export type AuxStreamingStopHandler = (
  event: FeishuCardActionTriggerEvent,
) => Promise<FeishuCardActionResponse | undefined>;

/**
 * Strips the synthetic `thread_` router prefix from a canonical SpecOvO `threadId`
 * (e.g. `thread_om_root` -> `om_root`, `omt_123` -> `omt_123`).
 */
export function normalizeFeishuThreadContainerId(threadId: string): string {
  const trimmed = threadId.trim();
  return trimmed.startsWith('thread_')
    ? trimmed.slice('thread_'.length).trim()
    : trimmed;
}

/**
 * Extracts the `om_*` root message ID encoded in a `thread_<rootMessageId>` canonical ID,
 * returning `undefined` when `threadId` is already an `omt_*` thread container ID.
 */
export function extractThreadPrefixedRootMessageId(threadId: string): string | undefined {
  const trimmed = threadId.trim();
  if (!trimmed.startsWith('thread_')) {
    return undefined;
  }
  const stripped = trimmed.slice('thread_'.length).trim();
  return stripped || undefined;
}

/**
 * Builds crash-ledger (`SPECOVO_HOME/run/active-streams.json`) lifecycle callbacks for
 * a `StreamingReplyCardSession` across bound-group, DM, and unbound-group scopes.
 */
export function createActiveStreamLifecycleCallbacks(params: {
  readonly activeStreamsPath?: string;
  readonly botCardsPath?: string;
  readonly botName?: string;
  readonly key: string;
  readonly scope: 'bound_group' | 'dm' | 'unbound_group';
  readonly projectId?: string;
  readonly threadId?: string;
  readonly chatId?: string;
  readonly dmSenderId?: string;
}): StreamingCardLifecycleCallbacks | undefined {
  const { activeStreamsPath, botCardsPath } = params;
  if (!activeStreamsPath && !botCardsPath) {
    return undefined;
  }
  let startedAtIso: string | undefined;
  let recordedMessageId: string | undefined;
  const persistEntry = (info: {
    readonly cardId: string;
    readonly messageId?: string;
    readonly sequence: number;
  }): void => {
    const nowIso = new Date().toISOString();
    startedAtIso = startedAtIso ?? nowIso;
    if (info.messageId) {
      recordedMessageId = info.messageId;
    }
    if (activeStreamsPath) {
      upsertActiveStreamAtPath(activeStreamsPath, {
        key: params.key,
        scope: params.scope,
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(params.threadId ? { threadId: params.threadId } : {}),
        ...(params.chatId ? { chatId: params.chatId } : {}),
        ...(params.dmSenderId ? { dmSenderId: params.dmSenderId } : {}),
        cardId: info.cardId,
        ...(recordedMessageId ? { messageId: recordedMessageId } : {}),
        lastSequence: Math.max(1, info.sequence),
        startedAt: startedAtIso,
        updatedAt: nowIso,
      });
    }
  };
  return {
    onStreamOpened: persistEntry,
    onStreamSequenceUpdated: persistEntry,
    onStreamClosed: (info) => {
      if (activeStreamsPath) {
        removeActiveStreamAtPath(activeStreamsPath, { cardId: info.cardId });
      }
      const msgId = info.messageId?.trim() || recordedMessageId?.trim();
      const finalMarkdown = info.finalMarkdown?.trim();
      if (params.scope === 'bound_group' && botCardsPath && msgId && finalMarkdown) {
        try {
          recordBotCardSummaryAtPath(botCardsPath, msgId, {
            markdown: finalMarkdown,
            senderName: params.botName?.trim() || 'SpecOvO',
            kind: 'streaming_reply',
          });
        } catch {
          // Best-effort quote index write must never break card finalization.
        }
      }
    },
  };
}

interface ThreadCardState {
  readonly projectId: string;
  readonly threadId: string;
  session?: StreamingReplyCardSession;
  lastText?: string;
  observer?: StreamingTurnEventHandler;
  handoffBuffer?: StreamingTurnEvent[];
  activeRuns: number;
  pendingMailboxWakes: number;
  transitionQueue: Promise<void>;
}

/**
 * Normalizes `Subagent` turn events emitted by `src/agents/subagents.ts` into the exact
 * `StreamingTurnEvent` schema consumed by `StreamingReplyCardSession`:
 * - Suppresses child `text_*` events carrying `subagentId` so a Subagent's internal final
 *   message does not leak onto `Orchestrator`'s root canvas (it renders cleanly inside the
 *   collapsible `Subagent` panel via `subagent_end.summary`).
 * - Bridges `subagentDescription` -> `description`, `parentToolCallId` -> `toolCallId`,
 *   `resultPreview` -> `summary`, and `SubagentStatus` (`idle` -> `done`, `failed` -> `error`,
 *   `stopped` -> `interrupted`).
 */
function normalizeTurnEventForCard(event: StreamingTurnEvent): StreamingTurnEvent | undefined {
  const raw = event as unknown as Record<string, unknown>;
  if (
    (event.type === 'text_start' || event.type === 'text_delta' || event.type === 'text_end') &&
    typeof raw.subagentId === 'string' &&
    raw.subagentId.trim().length > 0
  ) {
    return undefined;
  }

  if (event.type === 'subagent_start') {
    const description =
      (typeof raw.description === 'string' && raw.description.trim()) ||
      (typeof raw.subagentDescription === 'string' && raw.subagentDescription.trim()) ||
      event.subagentId;
    const toolCallId =
      (typeof raw.toolCallId === 'string' && raw.toolCallId.trim()) ||
      (typeof raw.parentToolCallId === 'string' && raw.parentToolCallId.trim()) ||
      undefined;
    return {
      ...event,
      description,
      ...(toolCallId ? { toolCallId } : {}),
    };
  }

  if (event.type === 'subagent_end') {
    const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'done';
    const mappedStatus: 'done' | 'error' | 'interrupted' =
      rawStatus === 'done' || rawStatus === 'idle' || rawStatus === 'completed'
        ? 'done'
        : rawStatus === 'interrupted' || rawStatus === 'stopped'
          ? 'interrupted'
          : 'error';
    const summary =
      (typeof raw.summary === 'string' && raw.summary.trim()) ||
      (typeof raw.resultPreview === 'string' && raw.resultPreview.trim()) ||
      undefined;
    const toolCallId =
      (typeof raw.toolCallId === 'string' && raw.toolCallId.trim()) ||
      (typeof raw.parentToolCallId === 'string' && raw.parentToolCallId.trim()) ||
      undefined;
    return {
      ...event,
      status: mappedStatus,
      ...(summary ? { summary } : {}),
      ...(toolCallId ? { toolCallId } : {}),
    };
  }

  return event;
}

/**
 * Per-runtime registry of active `StreamingReplyCardSession`s keyed by `(projectId, canonicalThreadId)`.
 * Keeps a single card open across `Orchestrator -> Subagent -> Mailbox wakeup -> Orchestrator`
 * rounds until thread quiescence, seals the prior card cleanly on mid-run human user messages
 * while buffering live nested events across the brief handoff, and supports instant `[ Stop ]`
 * interruption without deadlocking in-flight turns.
 */
export class ThreadStreamingCardRegistry {
  private readonly entries = new Map<string, ThreadCardState>();
  private readonly settledListeners = new Map<string, Set<() => void>>();
  private readonly specovoHome?: string;

  public constructor(options?: { readonly specovoHome?: string }) {
    this.specovoHome = options?.specovoHome;
  }

  public getSpecovoHome(): string | undefined {
    return this.specovoHome;
  }

  private key(projectId: string, threadId: string): string {
    return `${projectId}::${threadId}`;
  }

  public onThreadActivitySettled(
    projectId: string,
    threadId: string,
    listener: () => void,
  ): () => void {
    const k = this.key(projectId, threadId);
    let listeners = this.settledListeners.get(k);
    if (!listeners) {
      listeners = new Set();
      this.settledListeners.set(k, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.settledListeners.get(k);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.settledListeners.delete(k);
      }
    };
  }

  public notifyThreadSettled(projectId: string, threadId: string): void {
    const listeners = this.settledListeners.get(this.key(projectId, threadId));
    if (!listeners || listeners.size === 0) {
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Listener errors must never break card lifecycle cleanup.
      }
    }
  }

  private getOrCreateEntry(projectId: string, threadId: string): ThreadCardState {
    const k = this.key(projectId, threadId);
    let entry = this.entries.get(k);
    if (!entry) {
      entry = {
        projectId,
        threadId,
        activeRuns: 0,
        pendingMailboxWakes: 0,
        transitionQueue: Promise.resolve(),
      };
      this.entries.set(k, entry);
    }
    return entry;
  }

  private maybePruneEntry(projectId: string, threadId: string): void {
    const k = this.key(projectId, threadId);
    const entry = this.entries.get(k);
    if (
      entry &&
      !entry.session &&
      !entry.handoffBuffer &&
      entry.activeRuns <= 0 &&
      entry.pendingMailboxWakes <= 0
    ) {
      this.entries.delete(k);
    }
  }

  public get(projectId: string, threadId: string): StreamingReplyCardSession | undefined {
    const session = this.entries.get(this.key(projectId, threadId))?.session;
    if (!session || session.isClosed()) {
      return undefined;
    }
    return session;
  }

  public getLastText(projectId: string, threadId: string): string | undefined {
    return this.entries.get(this.key(projectId, threadId))?.lastText;
  }

  public noteTextSnapshot(projectId: string, threadId: string, text: string): void {
    const entry = this.entries.get(this.key(projectId, threadId));
    if (entry && text.trim().length > 0) {
      entry.lastText = text;
    }
  }

  public set(
    projectId: string,
    threadId: string,
    session: StreamingReplyCardSession,
  ): void {
    const entry = this.getOrCreateEntry(projectId, threadId);
    entry.session = session;
    entry.lastText = undefined;
  }

  public take(
    projectId: string,
    threadId: string,
  ): { session: StreamingReplyCardSession; lastText?: string } | undefined {
    const entry = this.entries.get(this.key(projectId, threadId));
    if (!entry?.session) {
      return undefined;
    }
    const session = entry.session;
    const lastText = entry.lastText;
    entry.session = undefined;
    entry.lastText = undefined;
    this.maybePruneEntry(projectId, threadId);
    return { session, ...(lastText !== undefined ? { lastText } : {}) };
  }

  public findByMessageId(messageId: string):
    | {
        readonly projectId: string;
        readonly threadId: string;
        readonly session: StreamingReplyCardSession;
      }
    | undefined {
    const clean = messageId.trim();
    if (!clean) {
      return undefined;
    }
    for (const entry of this.entries.values()) {
      if (entry.session && !entry.session.isClosed() && entry.session.getMessageId() === clean) {
        return {
          projectId: entry.projectId,
          threadId: entry.threadId,
          session: entry.session,
        };
      }
    }
    return undefined;
  }

  /**
   * Returns a single stable `StreamingTurnEventHandler` per `(projectId, threadId)` so
   * `Orchestrator`'s `currentOnTurnEvent` and `threadTurnEventObservers` hold the exact
   * same function reference (preventing duplicate event dispatch) while always forwarding
   * live events to whichever `StreamingReplyCardSession` is currently active.
   */
  public getOrCreateObserver(
    projectId: string,
    threadId: string,
  ): StreamingTurnEventHandler {
    const entry = this.getOrCreateEntry(projectId, threadId);
    if (!entry.observer) {
      entry.observer = async (rawEvent: StreamingTurnEvent) => {
        const event = normalizeTurnEventForCard(rawEvent);
        if (!event) {
          return;
        }
        if (event.type === 'text_delta' && event.fullText !== undefined) {
          entry.lastText = event.fullText;
        } else if (event.type === 'text_end' && event.content.trim().length > 0) {
          entry.lastText = event.content;
        }
        if (entry.handoffBuffer) {
          entry.handoffBuffer.push(event);
          return;
        }
        const active = entry.session;
        if (active && !active.isClosed()) {
          await active.handleTurnEvent(event);
        }
      };
    }
    return entry.observer;
  }

  public beginHandoff(projectId: string, threadId: string): void {
    const entry = this.getOrCreateEntry(projectId, threadId);
    entry.handoffBuffer = [];
  }

  public async finishHandoff(
    projectId: string,
    threadId: string,
    nextSession?: StreamingReplyCardSession,
  ): Promise<void> {
    const entry = this.entries.get(this.key(projectId, threadId));
    if (!entry) {
      return;
    }
    const buffered = entry.handoffBuffer ?? [];
    entry.handoffBuffer = undefined;
    if (nextSession) {
      entry.session = nextSession;
      entry.lastText = undefined;
      for (const ev of buffered) {
        if (nextSession.isClosed()) {
          break;
        }
        await nextSession.handleTurnEvent(ev);
      }
    }
    this.maybePruneEntry(projectId, threadId);
  }

  public beginRun(projectId: string, threadId: string): () => void {
    const entry = this.getOrCreateEntry(projectId, threadId);
    entry.activeRuns += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      entry.activeRuns = Math.max(0, entry.activeRuns - 1);
      this.maybePruneEntry(projectId, threadId);
    };
  }

  public beginMailboxWake(projectId: string, threadId: string): () => void {
    const entry = this.getOrCreateEntry(projectId, threadId);
    entry.pendingMailboxWakes += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      entry.pendingMailboxWakes = Math.max(0, entry.pendingMailboxWakes - 1);
      this.maybePruneEntry(projectId, threadId);
    };
  }

  public hasPendingWork(projectId: string, threadId: string): boolean {
    const entry = this.entries.get(this.key(projectId, threadId));
    if (!entry) {
      return false;
    }
    return entry.activeRuns > 0 || entry.pendingMailboxWakes > 0;
  }

  public runTransition<T>(
    projectId: string,
    threadId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const entry = this.getOrCreateEntry(projectId, threadId);
    const prev = entry.transitionQueue;
    const run = prev.catch(() => undefined).then(fn);
    entry.transitionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public async interruptThread(
    projectId: string,
    threadId: string,
    note?: string,
  ): Promise<boolean> {
    const interrupted = await this.runTransition(projectId, threadId, async () => {
      const entry = this.entries.get(this.key(projectId, threadId));
      if (entry) {
        entry.handoffBuffer = undefined;
      }
      const taken = this.take(projectId, threadId);
      if (!taken || taken.session.isClosed()) {
        return false;
      }
      await taken.session.interrupt(note);
      return true;
    });
    this.notifyThreadSettled(projectId, threadId);
    return interrupted;
  }

  public async sealThread(
    projectId: string,
    threadId: string,
    finalText?: string,
  ): Promise<boolean> {
    const sealed = await this.runTransition(projectId, threadId, async () => {
      const entry = this.entries.get(this.key(projectId, threadId));
      if (entry) {
        entry.handoffBuffer = undefined;
      }
      const taken = this.take(projectId, threadId);
      if (!taken || taken.session.isClosed()) {
        return false;
      }
      const resolvedText =
        finalText !== undefined
          ? finalText
          : !taken.session.hasBlocks()
            ? taken.lastText
            : undefined;
      await taken.session.complete(resolvedText);
      return true;
    });
    this.notifyThreadSettled(projectId, threadId);
    return sealed;
  }

  public async closeAll(): Promise<void> {
    const keys = [...this.entries.values()].map((e) => ({
      projectId: e.projectId,
      threadId: e.threadId,
    }));
    await Promise.allSettled(
      keys.map(({ projectId, threadId }) => this.sealThread(projectId, threadId)),
    );
    this.entries.clear();
  }
}

function sanitizeThreadText(text: string): string {
  const cleaned = text.replace(/\0/g, '').trim();
  return cleaned.length > MAX_THREAD_TEXT_LENGTH
    ? `${cleaned.slice(0, MAX_THREAD_TEXT_LENGTH - 1)}…`
    : cleaned;
}

/**
 * Posts a plain-text system notice inside the Feishu sub-thread anchored at `messageId`.
 * Text is JSON-encoded as a Feishu `text` payload (never interpreted as card markup).
 */
export async function replyInThread(
  client: FeishuSdkClient,
  messageId: string,
  text: string,
): Promise<string | undefined> {
  const safeText = sanitizeThreadText(text);
  if (!safeText || !messageId.trim()) {
    return undefined;
  }
  const res = (await client.im.message.reply({
    path: { message_id: messageId.trim() },
    data: {
      msg_type: 'text',
      reply_in_thread: true,
      content: JSON.stringify({ text: safeText }),
    },
  })) as { code?: number; msg?: string; data?: { message_id?: string } };
  if (res.code !== undefined && res.code !== 0) {
    throw new Error(`Failed to reply in Feishu thread: ${res.msg ?? String(res.code)}`);
  }
  return res.data?.message_id;
}

export type ThreadAliasRegistrar = (
  projectId: string,
  aliasId: string,
  canonicalThreadId: string,
) => void;

export interface StreamOrchestratorTurnOptions<
  T extends { readonly replyText: string; readonly status?: string },
> {
  readonly client: FeishuSdkClient;
  readonly replyToMessageId: string;
  readonly projectId: string;
  readonly canonicalThreadId: string;
  readonly initialStatus?: string;
  readonly showActivity?: boolean;
  readonly origin?: StreamingTurnOrigin;
  readonly orchestrator?: QuiescenceOrchestratorPort;
  readonly registry?: ThreadStreamingCardRegistry;
  readonly stopActionPayload?: Record<string, unknown>;
  readonly pathRoots?: DisplayPathRoots;
  /** Optional release callback for a Mailbox wake counter held by the caller. */
  readonly releaseMailboxWake?: () => void;
  /** Optional Mailbox acknowledgment invoked once the wake turn completes cleanly before quiescence check. */
  readonly acknowledgeMailboxDelivery?: () => void;
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly onThreadAlias?: ThreadAliasRegistrar;
  readonly specovoHome?: string;
  readonly chatId?: string;
  readonly botName?: string;
  readonly onOutboundCardMessage?: (info: {
    readonly cardId: string;
    readonly messageId?: string;
    readonly threadId?: string;
  }) => void;
  readonly runTurn: (
    onToolStep: (stepDescription: string) => Promise<void>,
    onTextSnapshot: (fullTextSoFar: string) => void,
    onTurnEvent: StreamingTurnEventHandler,
  ) => Promise<T>;
}

export function supportsStreamingCards(client: FeishuSdkClient): boolean {
  const cardkit = (client as Partial<FeishuSdkClient>).cardkit?.v1;
  return (
    typeof cardkit?.card?.create === 'function' &&
    typeof cardkit?.card?.update === 'function' &&
    typeof cardkit?.card?.settings === 'function' &&
    typeof cardkit?.cardElement?.content === 'function'
  );
}

/**
 * Delivers an interactive `Orchestrator` turn via Feishu CardKit JSON 2.0
 * `StreamingReplyCardSession` (`"schema": "2.0"`, `streaming_mode: true`).
 *
 * When wired with `registry` + `orchestrator`, enforces the Quiescent Single-Card lifecycle:
 * - `origin: 'user'` / `'system'`: seals any earlier open card (Card A) cleanly in-place
 *   (removing its `[ Stop ]` button) before opening a fresh card (Card B) anchored under the
 *   new trigger and binding `orchestrator.setThreadTurnEventObserver` so both `Orchestrator`
 *   and every running `Subagent` stream into that single card.
 * - `origin: 'mailbox'`: reuses the existing open card (creating one only if none is open)
 *   so `Orchestrator`'s post-subagent continuation appends directly below the `Subagent` panel.
 * - Seals the active card and detaches the observer ONLY when the thread reaches quiescence
 *   (`orchestrator.isThreadQuiescent` is true and no other turn/mailbox wake is pending).
 */
export async function streamOrchestratorTurnInThread<
  T extends { readonly replyText: string; readonly status?: string },
>(options: StreamOrchestratorTurnOptions<T>): Promise<T> {
  const anchorId = options.replyToMessageId.trim();
  if (!anchorId || !supportsStreamingCards(options.client)) {
    try {
      const result = await options.runTurn(
        async () => undefined,
        () => undefined,
        async () => undefined,
      );
      if (
        anchorId &&
        result.status !== 'steered' &&
        result.status !== 'interrupted' &&
        result.replyText.trim().length > 0
      ) {
        await replyInThread(options.client, anchorId, result.replyText);
      }
      options.acknowledgeMailboxDelivery?.();
      return result;
    } finally {
      options.releaseMailboxWake?.();
      options.registry?.notifyThreadSettled(options.projectId, options.canonicalThreadId);
    }
  }

  const foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
  const { registry, orchestrator } = options;
  const effectiveSpecovoHome = options.specovoHome ?? registry?.getSpecovoHome();
  const resolvedPaths = effectiveSpecovoHome
    ? createSpecovoPaths(effectiveSpecovoHome)
    : undefined;
  const activeStreamsPath = resolvedPaths?.activeStreamsPath;
  const botCardsPath = resolvedPaths
    ? (() => {
        try {
          return resolvedPaths.botCardsStatePath(options.projectId);
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const threadCursorPath = resolvedPaths
    ? (() => {
        try {
          return resolvedPaths.threadCursorPath(options.projectId, options.canonicalThreadId);
        } catch {
          return undefined;
        }
      })()
    : undefined;
  let latestOutboundStarted:
    | { readonly cardId: string; readonly messageId?: string; readonly threadId?: string }
    | undefined;
  const syncOutboundCursorMetadata = (info?: {
    readonly cardId: string;
    readonly messageId?: string;
    readonly threadId?: string;
  }): void => {
    if (!threadCursorPath || !info) {
      return;
    }
    const existing = readSessionCursorAtPath(threadCursorPath);
    if (existing) {
      const wantThreadId = info.threadId?.trim();
      const wantChatId = options.chatId?.trim();
      if (
        (wantThreadId && wantThreadId !== existing.feishuThreadId) ||
        (wantChatId && wantChatId !== existing.chatId)
      ) {
        advanceSessionCursorAtPath(threadCursorPath, {
          lastMessageId: existing.lastMessageId,
          lastCreateTimeMs: existing.lastCreateTimeMs,
          ...(wantChatId ? { chatId: wantChatId } : {}),
          ...(wantThreadId ? { feishuThreadId: wantThreadId } : {}),
        });
      }
      return;
    }
    const durableDir = path.dirname(threadCursorPath);
    if (!fs.existsSync(path.join(durableDir, 'main.jsonl'))) {
      return;
    }
    if (info.messageId?.trim()) {
      advanceSessionCursorAtPath(threadCursorPath, {
        lastMessageId: info.messageId.trim(),
        lastCreateTimeMs: Math.max(0, Date.now() - 2_000),
        ...(options.chatId?.trim() ? { chatId: options.chatId.trim() } : {}),
        ...(info.threadId?.trim() ? { feishuThreadId: info.threadId.trim() } : {}),
      });
    }
  };
  const buildLifecycleCallbacks = (): StreamingCardLifecycleCallbacks | undefined =>
    createActiveStreamLifecycleCallbacks({
      activeStreamsPath,
      botCardsPath,
      ...(options.botName ? { botName: options.botName } : {}),
      key: `bound_group:${options.projectId}:${options.canonicalThreadId}`,
      scope: 'bound_group',
      projectId: options.projectId,
      threadId: options.canonicalThreadId,
      ...(options.chatId ? { chatId: options.chatId } : {}),
    });

  // Legacy single-turn mode when no quiescent registry/orchestrator is supplied.
  if (!registry || !orchestrator) {
    const lifecycleCallbacks = buildLifecycleCallbacks();
    const session = new StreamingReplyCardSession(options.client, {
      foldRegistry,
      ...(options.showActivity !== undefined ? { showActivity: options.showActivity } : {}),
      ...(options.stopActionPayload ? { stopActionPayload: options.stopActionPayload } : {}),
      ...(options.pathRoots ? { pathRoots: options.pathRoots } : {}),
      ...(lifecycleCallbacks ? { lifecycleCallbacks } : {}),
    });
    const started = await session.start({
      replyToMessageId: anchorId,
      initialStatus: options.initialStatus ?? 'Thinking...',
      ...(options.showActivity !== undefined ? { showActivity: options.showActivity } : {}),
      foldRegistry,
      ...(options.stopActionPayload ? { stopActionPayload: options.stopActionPayload } : {}),
      ...(options.pathRoots ? { pathRoots: options.pathRoots } : {}),
    });
    latestOutboundStarted = started;
    syncOutboundCursorMetadata(started);
    options.onOutboundCardMessage?.(started);

    if (started.threadId && started.threadId !== options.canonicalThreadId) {
      options.onThreadAlias?.(
        options.projectId,
        started.threadId,
        options.canonicalThreadId,
      );
    }
    if (started.messageId) {
      options.onThreadAlias?.(
        options.projectId,
        started.messageId,
        options.canonicalThreadId,
      );
    }

    const onTurnEvent: StreamingTurnEventHandler = async (event) => {
      await session.handleTurnEvent(event);
    };
    const onToolStep = attachTurnEventObserver(
      async (stepDescription: string) => {
        await session.reportToolStep(stepDescription);
      },
      onTurnEvent,
    );
    const onTextSnapshot = (fullTextSoFar: string) => {
      session.streamTextThrottled(fullTextSoFar);
    };

    let result: T;
    try {
      result = await options.runTurn(onToolStep, onTextSnapshot, onTurnEvent);
      syncOutboundCursorMetadata(latestOutboundStarted);
      options.acknowledgeMailboxDelivery?.();
    } catch (error) {
      const safeReason = sanitizeFeishuErrorMessage(error);
      await session
        .complete(
          safeReason
            ? `Turn failed: ${safeReason}`
            : 'Turn aborted due to a validation or runtime error.',
        )
        .catch(() => undefined);
      throw error;
    } finally {
      options.releaseMailboxWake?.();
    }

    if (result.status === 'interrupted') {
      if (!session.isClosed()) {
        await session.interrupt().catch(() => undefined);
      }
      return result;
    }

    const finalText = result.replyText.trim() || 'Completed.';
    if (!session.hasBlocks()) {
      await session.streamText(finalText);
    }
    await session.complete(finalText);
    return result;
  }

  // Quiescent Single-Card mode.
  const origin: StreamingTurnOrigin = options.origin ?? 'user';
  const stopActionPayload = options.stopActionPayload ?? {
    scope: 'bound_group',
    projectId: options.projectId,
    threadId: options.canonicalThreadId,
  };
  const releaseRun = registry.beginRun(options.projectId, options.canonicalThreadId);
  const observer = registry.getOrCreateObserver(options.projectId, options.canonicalThreadId);

  const openFreshSession = async (): Promise<StreamingReplyCardSession> => {
    const lifecycleCallbacks = buildLifecycleCallbacks();
    const fresh = new StreamingReplyCardSession(options.client, {
      foldRegistry,
      ...(options.showActivity !== undefined ? { showActivity: options.showActivity } : {}),
      stopActionPayload,
      ...(options.pathRoots ? { pathRoots: options.pathRoots } : {}),
      ...(lifecycleCallbacks ? { lifecycleCallbacks } : {}),
    });
    const started = await fresh.start({
      replyToMessageId: anchorId,
      initialStatus: options.initialStatus ?? 'Thinking...',
      ...(options.showActivity !== undefined ? { showActivity: options.showActivity } : {}),
      foldRegistry,
      stopActionPayload,
      ...(options.pathRoots ? { pathRoots: options.pathRoots } : {}),
    });
    latestOutboundStarted = started;
    syncOutboundCursorMetadata(started);
    options.onOutboundCardMessage?.(started);
    if (started.threadId && started.threadId !== options.canonicalThreadId) {
      options.onThreadAlias?.(
        options.projectId,
        started.threadId,
        options.canonicalThreadId,
      );
    }
    if (started.messageId) {
      options.onThreadAlias?.(
        options.projectId,
        started.messageId,
        options.canonicalThreadId,
      );
    }
    return fresh;
  };

  try {
    await registry.runTransition(options.projectId, options.canonicalThreadId, async () => {
      const existing = registry.get(options.projectId, options.canonicalThreadId);
      if (origin === 'mailbox' && existing && !existing.isClosed()) {
        if (options.pathRoots) {
          existing.setPathRoots(options.pathRoots);
        }
        if (options.showActivity !== undefined) {
          existing.setShowActivity(options.showActivity);
        }
        orchestrator.setThreadTurnEventObserver(
          options.projectId,
          options.canonicalThreadId,
          observer,
        );
        return;
      }

      const prior = registry.take(options.projectId, options.canonicalThreadId);
      if (prior && !prior.session.isClosed()) {
        registry.beginHandoff(options.projectId, options.canonicalThreadId);
        try {
          const priorText = !prior.session.hasBlocks() ? prior.lastText : undefined;
          await prior.session.complete(priorText).catch(() => undefined);
          const next = await openFreshSession();
          await registry.finishHandoff(options.projectId, options.canonicalThreadId, next);
        } catch (err) {
          await registry.finishHandoff(options.projectId, options.canonicalThreadId);
          throw err;
        }
      } else {
        const next = await openFreshSession();
        registry.set(options.projectId, options.canonicalThreadId, next);
      }

      orchestrator.setThreadTurnEventObserver(
        options.projectId,
        options.canonicalThreadId,
        observer,
      );
    });
  } catch (error) {
    releaseRun();
    options.releaseMailboxWake?.();
    registry.notifyThreadSettled(options.projectId, options.canonicalThreadId);
    throw error;
  }

  const onToolStep = attachTurnEventObserver(
    async (stepDescription: string) => {
      const active = registry.get(options.projectId, options.canonicalThreadId);
      if (active && !active.isClosed()) {
        await active.reportToolStep(stepDescription);
      }
    },
    observer,
  );
  const onTextSnapshot = (fullTextSoFar: string) => {
    registry.noteTextSnapshot(options.projectId, options.canonicalThreadId, fullTextSoFar);
    const active = registry.get(options.projectId, options.canonicalThreadId);
    if (active && !active.isClosed()) {
      active.streamTextThrottled(fullTextSoFar);
    }
  };

  let result: T;
  try {
    result = await options.runTurn(onToolStep, onTextSnapshot, observer);
    syncOutboundCursorMetadata(latestOutboundStarted);
  } catch (error) {
    releaseRun();
    options.releaseMailboxWake?.();
    const safeReason = sanitizeFeishuErrorMessage(error);
    await registry.runTransition(options.projectId, options.canonicalThreadId, async () => {
      const isQuiescent =
        orchestrator.isThreadQuiescent(options.projectId, options.canonicalThreadId) &&
        !registry.hasPendingWork(options.projectId, options.canonicalThreadId);
      if (!isQuiescent) {
        return;
      }
      orchestrator.setThreadTurnEventObserver(
        options.projectId,
        options.canonicalThreadId,
        undefined,
      );
      const taken = registry.take(options.projectId, options.canonicalThreadId);
      if (taken && !taken.session.isClosed()) {
        await taken.session
          .complete(
            safeReason
              ? `Turn failed: ${safeReason}`
              : 'Turn aborted due to a validation or runtime error.',
          )
          .catch(() => undefined);
      }
    });
    registry.notifyThreadSettled(options.projectId, options.canonicalThreadId);
    throw error;
  }

  releaseRun();
  options.acknowledgeMailboxDelivery?.();
  options.releaseMailboxWake?.();

  await registry.runTransition(options.projectId, options.canonicalThreadId, async () => {
    const isQuiescent =
      orchestrator.isThreadQuiescent(options.projectId, options.canonicalThreadId) &&
      !registry.hasPendingWork(options.projectId, options.canonicalThreadId);

    if (result.status === 'interrupted') {
      if (isQuiescent) {
        orchestrator.setThreadTurnEventObserver(
          options.projectId,
          options.canonicalThreadId,
          undefined,
        );
      }
      const taken = registry.take(options.projectId, options.canonicalThreadId);
      if (taken && !taken.session.isClosed()) {
        await taken.session.interrupt().catch(() => undefined);
      }
      return;
    }

    if (result.status === 'steered') {
      // Mid-run user message steered the active Orchestrator turn; keep Card B open
      // so the steered turn's remaining events & final reply complete Card B on quiescence.
      return;
    }

    const active = registry.get(options.projectId, options.canonicalThreadId);
    if (!active || active.isClosed()) {
      if (isQuiescent) {
        orchestrator.setThreadTurnEventObserver(
          options.projectId,
          options.canonicalThreadId,
          undefined,
        );
      }
      return;
    }

    if (!isQuiescent) {
      // Running Subagents or pending Mailbox deliveries remain: keep card open with [ Stop ] visible!
      if (!active.hasBlocks() && result.replyText.trim().length > 0) {
        await active.streamText(result.replyText.trim()).catch(() => undefined);
      }
      return;
    }

    // Quiescent: detach observer, remove from registry, and seal the single card cleanly.
    orchestrator.setThreadTurnEventObserver(
      options.projectId,
      options.canonicalThreadId,
      undefined,
    );
    const taken = registry.take(options.projectId, options.canonicalThreadId);
    if (!taken || taken.session.isClosed()) {
      return;
    }
    const finalText = result.replyText.trim() || 'Completed.';
    if (!taken.session.hasBlocks()) {
      await taken.session.streamText(finalText);
    }
    await taken.session.complete(finalText);
  });
  registry.notifyThreadSettled(options.projectId, options.canonicalThreadId);

  return result;
}

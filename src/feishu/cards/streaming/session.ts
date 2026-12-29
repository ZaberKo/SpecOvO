import { randomUUID } from "node:crypto";
import {
  clipSingleLine,
  formatToolBlock,
  normalizeDisplayPaths,
  stripRawDiffWalls,
  type DisplayPathRoots,
  type StreamingTurnBlock,
  type StreamingTurnEvent,
} from "../../../storage/turn-events.js";
import type {
  CardKitV2Card,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../../types.js";
import {
  createCardKitEntity,
  replyCardKitMessage,
  sendCardKitMessage,
} from "../card-transport.js";
import {
  bumpSequenceAfterCollision,
  CARDKIT_MAX_INT32_SEQUENCE,
  escapeCardMarkdownText,
  extractFeishuCardErrorInfo,
  isSequenceCollisionError,
  neutralizeNonFeishuMarkdownImages,
  updateCardKitWithSequenceRetry,
} from "../schema-guard.js";
import type { TextFoldLevelNumber } from "../textfold.js";
import { ensureSpinnerImageKey } from "./spinner.js";
import {
  buildStreamingReplyCard,
  resolveChildThinkingMarkdownId,
  STREAMING_CARD_ACTIONS,
  type StreamingReplyFoldRegistry,
} from "./view.js";

const MAX_DIRECT_ELEMENT_STREAM_BYTES = 24_000;

export interface StreamingReplySessionStartParams {
  replyToMessageId?: string;
  chatId?: string;
  receiveOpenId?: string;
  initialStatus?: string;
  /** Controls whether `Thinking` and `Tool` panels render (`true`, default) or use the animated waiting bar (`false`). */
  showActivity?: boolean;
  /** Optional pre-uploaded Feishu `img_key` for the animated spinner GIF. */
  spinnerImgKey?: string;
  /** Optional host path roots used to normalize displayed tool paths cleanly. */
  pathRoots?: DisplayPathRoots;
  /** Optional callback payload enabling the running `[ Stop ]` interrupt button. */
  stopActionPayload?: Record<string, unknown>;
  /** @deprecated Compatibility option retained for existing callers. */
  foldRegistry?: StreamingReplyFoldRegistry;
  /** @deprecated Compatibility option retained for existing callers. */
  defaultFoldLevel?: TextFoldLevelNumber;
}

export type StreamingReplyCardStartOptions = StreamingReplySessionStartParams;

export interface StreamingCardLifecycleCallbacks {
  readonly onStreamOpened?: (info: {
    readonly cardId: string;
    readonly messageId?: string;
    readonly threadId?: string;
    readonly sequence: number;
  }) => void;
  readonly onStreamSequenceUpdated?: (info: {
    readonly cardId: string;
    readonly sequence: number;
  }) => void;
  readonly onStreamClosed?: (info: {
    readonly cardId: string;
    readonly messageId?: string;
    readonly finalMarkdown?: string;
  }) => void;
}

type MutableThinkingBlock = {
  id: string;
  kind: "thinking";
  status: "streaming" | "done";
  content: string;
  durationMs?: number;
};

type MutableToolBlock = {
  id: string;
  kind: "tool";
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
  title: string;
  detailMarkdown: string;
  compactToolLabel?: string;
  compactArg?: string;
  durationMs?: number;
};

type MutableSubagentBlock = {
  id: string;
  kind: "subagent";
  subagentId: string;
  toolCallId?: string;
  description: string;
  prompt?: string;
  status: "running" | "done" | "error" | "interrupted";
  children: (MutableThinkingBlock | MutableToolBlock)[];
  summary?: string;
  durationMs?: number;
};

type MutableTextBlock = {
  id: string;
  kind: "text";
  status: "streaming" | "done";
  content: string;
};

type MutableTurnBlock =
  | MutableThinkingBlock
  | MutableToolBlock
  | MutableSubagentBlock
  | MutableTextBlock;

function readFirstNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function parseSubagentToolOutputJson(
  raw: string,
): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON tool output
  }
  return undefined;
}

function isDownwardSubagentToolCall(
  toolName: string,
  subagentId: string | undefined,
): boolean {
  if (subagentId) {
    return false;
  }
  return toolName === "subagent_spawn" || toolName === "send_message";
}

interface ThinkingScopeTarget {
  readonly scopeKeyPrefix?: string;
  readonly allocateId: () => string;
  readonly resolveMarkdownElementId: (blockId: string) => string;
  readonly closeSiblings: (exceptId?: string) => void;
  readonly findActiveThinking: () => MutableThinkingBlock | undefined;
  readonly appendBlock: (block: MutableThinkingBlock) => void;
  readonly removeBlock: (block: MutableThinkingBlock) => void;
}

/**
 * Stateful CardKit 2.0 `pi`-style multi-block streaming reply controller over `@larksuiteoapi/node-sdk`,
 * supporting 1-level nested `Subagent` panels, 200-tag coalescing, running `[ Stop ]` interrupt,
 * and transparent `> 10 min` streaming channel fallback to `cardkit.v1.card.update`.
 */
export class StreamingReplyCardSession {
  private readonly client: FeishuSdkClient;
  private readonly replyId: string;
  private cardId: string | null = null;
  private messageId: string | null = null;
  private threadId: string | null = null;
  private sequence = 1;
  private closed = false;
  private interrupted = false;
  private streamingModeActive = true;
  private showActivity = true;
  private spinnerImgKey?: string;
  private lastPushedCardJson: string | null = null;
  private currentStatus?: string;
  private pathRoots?: DisplayPathRoots;
  private stopActionPayload?: Record<string, unknown>;
  private lifecycleCallbacks?: StreamingCardLifecycleCallbacks;
  private streamClosedNotified = false;
  private readonly toolSteps: string[] = [];
  private readonly blocks: MutableTurnBlock[] = [];
  private readonly blocksByContentKey = new Map<
    string,
    MutableThinkingBlock | MutableTextBlock
  >();
  private currentImplicitRound = 0;
  private nextBlockSeq = 0;
  private nextSubagentSeq = 0;
  private nextChildSeq = 0;
  private readonly thinkingStartMs = new Map<string, number>();
  private readonly subagentStartMs = new Map<string, number>();
  private currentText = "";
  private eventQueue: Promise<void> = Promise.resolve();
  private writeQueue: Promise<void> = Promise.resolve();
  private lastElementPushAtMs = 0;
  private pendingElementTimer: NodeJS.Timeout | null = null;
  private readonly pendingElementPushes = new Map<string, string>();

  constructor(
    client: FeishuSdkClient,
    options?: {
      replyId?: string;
      foldRegistry?: StreamingReplyFoldRegistry;
      showActivity?: boolean;
      spinnerImgKey?: string;
      pathRoots?: DisplayPathRoots;
      stopActionPayload?: Record<string, unknown>;
      lifecycleCallbacks?: StreamingCardLifecycleCallbacks;
    },
  ) {
    this.client = client;
    this.replyId = options?.replyId ?? `sr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    if (options?.showActivity !== undefined) {
      this.showActivity = options.showActivity;
    }
    this.spinnerImgKey = options?.spinnerImgKey;
    this.pathRoots = options?.pathRoots;
    this.stopActionPayload = options?.stopActionPayload;
    this.lifecycleCallbacks = options?.lifecycleCallbacks;
  }

  public getAnswerMarkdown(): string {
    if (this.blocks.length > 0) {
      const textParts = this.blocks
        .filter((b): b is MutableTextBlock => b.kind === "text")
        .map((b) => b.content.trim())
        .filter((part) => part.length > 0);
      if (textParts.length > 0) {
        return textParts.join("\n\n");
      }
    }
    return this.currentText.trim();
  }

  private notifyStreamClosedOnce(): void {
    if (this.streamClosedNotified || !this.cardId) {
      return;
    }
    this.streamClosedNotified = true;
    const finalMarkdown = this.getAnswerMarkdown();
    try {
      this.lifecycleCallbacks?.onStreamClosed?.({
        cardId: this.cardId,
        ...(this.messageId ? { messageId: this.messageId } : {}),
        ...(finalMarkdown ? { finalMarkdown } : {}),
      });
    } catch {
      // Never fail card finalization due to local ledger callback errors.
    }
  }

  private enqueueWrite(work: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.catch(() => undefined).then(work);
    this.writeQueue = next;
    return next;
  }

  private clearPendingElementTimer(): void {
    if (this.pendingElementTimer) {
      clearTimeout(this.pendingElementTimer);
      this.pendingElementTimer = null;
    }
    this.pendingElementPushes.clear();
  }

  private snapshotBlocks(): StreamingTurnBlock[] {
    return this.blocks.map((block) => {
      if (block.kind === "subagent") {
        return {
          ...block,
          children: block.children.map((child) => ({ ...child })),
        };
      }
      return { ...block };
    });
  }

  getReplyId(): string {
    return this.replyId;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getMessageId(): string | null {
    return this.messageId;
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  hasBlocks(): boolean {
    return this.blocks.length > 0;
  }

  isClosed(): boolean {
    return this.closed;
  }

  isInterrupted(): boolean {
    return this.interrupted;
  }

  isStreamingModeActive(): boolean {
    return this.streamingModeActive;
  }

  getShowActivity(): boolean {
    return this.showActivity;
  }

  setShowActivity(showActivity: boolean): void {
    this.showActivity = showActivity;
  }

  setPathRoots(roots: DisplayPathRoots | undefined): void {
    this.pathRoots = roots;
  }

  async start(params: StreamingReplySessionStartParams): Promise<{
    cardId: string;
    messageId?: string;
    threadId?: string;
  }> {
    if (this.cardId) {
      return {
        cardId: this.cardId,
        ...(this.messageId ? { messageId: this.messageId } : {}),
        ...(this.threadId ? { threadId: this.threadId } : {}),
      };
    }

    if (params.showActivity !== undefined) {
      this.showActivity = params.showActivity;
    }
    if (params.spinnerImgKey !== undefined) {
      this.spinnerImgKey = params.spinnerImgKey;
    }
    if (!this.showActivity && !this.spinnerImgKey) {
      this.spinnerImgKey = await ensureSpinnerImageKey(this.client);
    }
    if (params.pathRoots) {
      this.pathRoots = params.pathRoots;
    }
    if (params.stopActionPayload) {
      this.stopActionPayload = params.stopActionPayload;
    }
    if (params.initialStatus?.trim()) {
      this.currentStatus = params.initialStatus.trim();
    }

    const initialCard = buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
      toolSteps: this.toolSteps,
      text: this.currentText,
      showActivity: this.showActivity,
      spinnerImgKey: this.spinnerImgKey,
      stopActionPayload: this.stopActionPayload,
      streamingMode: this.streamingModeActive,
      replyId: this.replyId,
    });
    this.lastPushedCardJson = JSON.stringify(initialCard);

    const cardId = await createCardKitEntity(this.client, initialCard, "streaming reply card");
    this.cardId = cardId;
    try {
      this.lifecycleCallbacks?.onStreamOpened?.({
        cardId,
        sequence: this.sequence,
      });
    } catch {
      // Never fail card creation due to local ledger callback errors.
    }

    let dispatched: { messageId: string; threadId?: string };
    if (params.replyToMessageId) {
      dispatched = await replyCardKitMessage({
        client: this.client,
        replyToMessageId: params.replyToMessageId,
        cardId,
        cardLabel: "streaming reply card",
      });
    } else if (params.receiveOpenId) {
      dispatched = await sendCardKitMessage({
        client: this.client,
        receiveIdType: "open_id",
        receiveId: params.receiveOpenId,
        cardId,
        cardLabel: "streaming DM card",
      });
    } else if (params.chatId) {
      dispatched = await sendCardKitMessage({
        client: this.client,
        receiveIdType: "chat_id",
        receiveId: params.chatId,
        cardId,
        cardLabel: "streaming card",
      });
    } else {
      throw new Error("StreamingReplyCardSession.start requires replyToMessageId or chatId");
    }

    this.messageId = dispatched.messageId || null;
    this.threadId = dispatched.threadId ?? null;

    try {
      this.lifecycleCallbacks?.onStreamOpened?.({
        cardId,
        ...(this.messageId ? { messageId: this.messageId } : {}),
        ...(this.threadId ? { threadId: this.threadId } : {}),
        sequence: this.sequence,
      });
    } catch {
      // Never fail card start due to local ledger callback errors.
    }

    return {
      cardId,
      ...(this.messageId ? { messageId: this.messageId } : {}),
      ...(this.threadId ? { threadId: this.threadId } : {}),
    };
  }

  private resolveBlockKey(
    kind: "thinking" | "text",
    streamId: string | undefined,
    contentIndex: number | undefined,
    subagentScope?: string,
  ): string | undefined {
    if (contentIndex === undefined) {
      return undefined;
    }
    const prefix = subagentScope ? `sa:${subagentScope}:` : "";
    return `${prefix}${streamId ?? `round_${this.currentImplicitRound}`}:${kind}:${contentIndex}`;
  }

  private closeThinkingDuration(block: MutableThinkingBlock): void {
    block.status = "done";
    const started = this.thinkingStartMs.get(block.id);
    if (started !== undefined && block.durationMs === undefined) {
      block.durationMs = Math.max(0, Date.now() - started);
    }
  }

  private closeOpenStreamingBlocks(exceptId?: string): void {
    for (const block of this.blocks) {
      if (exceptId && block.id === exceptId) {
        continue;
      }
      if (block.kind === "thinking" && block.status === "streaming") {
        this.closeThinkingDuration(block);
      } else if (block.kind === "text" && block.status === "streaming") {
        block.status = "done";
      }
    }
  }

  private closeOpenSubagentThinking(
    subagent: MutableSubagentBlock,
    exceptId?: string,
  ): void {
    for (const child of subagent.children) {
      if (exceptId && child.id === exceptId) {
        continue;
      }
      if (child.kind === "thinking" && child.status === "streaming") {
        this.closeThinkingDuration(child);
      }
    }
  }

  private findActiveStreamingBlock<K extends "thinking" | "text">(
    kind: K,
  ): Extract<MutableTurnBlock, { kind: K }> | undefined {
    for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
      const b = this.blocks[i]!;
      if (b.kind === kind && b.status === "streaming") {
        return b as Extract<MutableTurnBlock, { kind: K }>;
      }
    }
    return undefined;
  }

  private findActiveSubagentThinking(
    subagent: MutableSubagentBlock,
  ): MutableThinkingBlock | undefined {
    for (let i = subagent.children.length - 1; i >= 0; i -= 1) {
      const child = subagent.children[i]!;
      if (child.kind === "thinking" && child.status === "streaming") {
        return child;
      }
    }
    return undefined;
  }

  private findSubagentBlock(params: {
    readonly subagentId?: string;
    readonly toolCallId?: string;
    readonly preferRunning?: boolean;
  }): MutableSubagentBlock | undefined {
    const { subagentId, toolCallId, preferRunning = true } = params;

    if (toolCallId) {
      for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
        const b = this.blocks[i]!;
        if (b.kind === "subagent" && b.toolCallId === toolCallId) {
          return b;
        }
      }
    }

    if (subagentId) {
      if (preferRunning) {
        for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
          const b = this.blocks[i]!;
          if (
            b.kind === "subagent" &&
            b.subagentId === subagentId &&
            b.status === "running"
          ) {
            return b;
          }
        }
      }
      for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
        const b = this.blocks[i]!;
        if (b.kind === "subagent" && b.subagentId === subagentId) {
          return b;
        }
      }
    }

    return undefined;
  }

  private findOrCreateSubagentForChildEvent(params: {
    readonly subagentId: string;
    readonly subagentDescription?: string;
    readonly parentToolCallId?: string;
  }): MutableSubagentBlock {
    const matched = this.findSubagentBlock({
      subagentId: params.subagentId,
      toolCallId: params.parentToolCallId,
      preferRunning: true,
    });
    if (matched) {
      if (!matched.subagentId) {
        matched.subagentId = params.subagentId;
      }
      if (
        params.subagentDescription?.trim() &&
        (!matched.description || matched.description === "Subagent")
      ) {
        matched.description = params.subagentDescription.trim();
      }
      return matched;
    }

    for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
      const b = this.blocks[i]!;
      if (b.kind === "subagent" && b.status === "running" && !b.subagentId) {
        b.subagentId = params.subagentId;
        if (
          params.subagentDescription?.trim() &&
          (!b.description || b.description === "Subagent")
        ) {
          b.description = params.subagentDescription.trim();
        }
        return b;
      }
    }

    this.closeOpenStreamingBlocks();
    const id = `sa_${this.nextSubagentSeq++}`;
    this.subagentStartMs.set(id, Date.now());
    const created: MutableSubagentBlock = {
      id,
      kind: "subagent",
      subagentId: params.subagentId,
      ...(params.parentToolCallId ? { toolCallId: params.parentToolCallId } : {}),
      description: params.subagentDescription?.trim() || params.subagentId,
      status: "running",
      children: [],
    };
    this.blocks.push(created);
    return created;
  }

  private resolveThinkingScopeTarget(event: {
    readonly subagentId?: string;
    readonly subagentDescription?: string;
    readonly parentToolCallId?: string;
  }): ThinkingScopeTarget {
    if (event.subagentId) {
      const subagent = this.findOrCreateSubagentForChildEvent({
        subagentId: event.subagentId,
        subagentDescription: event.subagentDescription,
        parentToolCallId: event.parentToolCallId,
      });
      return {
        scopeKeyPrefix: subagent.id,
        allocateId: () => `sa_thk_${this.nextChildSeq++}`,
        resolveMarkdownElementId: resolveChildThinkingMarkdownId,
        closeSiblings: (exceptId) => this.closeOpenSubagentThinking(subagent, exceptId),
        findActiveThinking: () => this.findActiveSubagentThinking(subagent),
        appendBlock: (block) => {
          subagent.children.push(block);
        },
        removeBlock: (block) => {
          const idx = subagent.children.indexOf(block);
          if (idx !== -1) {
            subagent.children.splice(idx, 1);
          }
        },
      };
    }

    return {
      allocateId: () => `thk_${this.nextBlockSeq++}`,
      resolveMarkdownElementId: (blockId) => blockId,
      closeSiblings: (exceptId) => this.closeOpenStreamingBlocks(exceptId),
      findActiveThinking: () => this.findActiveStreamingBlock("thinking"),
      appendBlock: (block) => {
        this.blocks.push(block);
      },
      removeBlock: (block) => {
        const idx = this.blocks.indexOf(block);
        if (idx !== -1) {
          this.blocks.splice(idx, 1);
        }
      },
    };
  }

  private scheduleElementContentPush(
    elementId: string,
    content: string,
    minIntervalMs = 140,
  ): void {
    if (!this.cardId || this.closed) {
      return;
    }
    const effectiveInterval = this.streamingModeActive
      ? minIntervalMs
      : Math.max(minIntervalMs, 400);
    const safeContent = content || " ";
    this.pendingElementPushes.set(elementId, safeContent);

    const flushAll = (): void => {
      if (this.closed || this.pendingElementPushes.size === 0) {
        this.pendingElementPushes.clear();
        return;
      }
      const entries = [...this.pendingElementPushes.entries()];
      this.pendingElementPushes.clear();
      this.lastElementPushAtMs = Date.now();
      if (!this.streamingModeActive) {
        void this.enqueueStructuralCardUpdate().catch(() => undefined);
        return;
      }
      for (const [elId, elContent] of entries) {
        void this.pushElementContent(elId, elContent).catch(() => undefined);
      }
    };

    const elapsed = Date.now() - this.lastElementPushAtMs;
    if (elapsed >= effectiveInterval && !this.pendingElementTimer) {
      flushAll();
      return;
    }
    if (!this.pendingElementTimer) {
      const delay = Math.max(20, effectiveInterval - elapsed);
      this.pendingElementTimer = setTimeout(() => {
        this.pendingElementTimer = null;
        flushAll();
      }, delay);
      this.pendingElementTimer.unref?.();
    }
  }

  private buildLiveStreamingCard(snapshot?: readonly StreamingTurnBlock[]): CardKitV2Card {
    const blocks = snapshot ?? (this.blocks.length > 0 ? this.snapshotBlocks() : undefined);
    return buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      blocks,
      toolSteps: this.toolSteps,
      text: this.currentText,
      showActivity: this.showActivity,
      spinnerImgKey: this.spinnerImgKey,
      stopActionPayload: this.stopActionPayload,
      streamingMode: this.streamingModeActive,
      replyId: this.replyId,
    });
  }

  private enqueueStructuralCardUpdate(): Promise<void> {
    if (!this.cardId || this.closed) {
      return Promise.resolve();
    }
    const snapshot = this.blocks.length > 0 ? this.snapshotBlocks() : undefined;
    return this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }
      const updatedCard = this.buildLiveStreamingCard(snapshot);
      await this.pushFullCardUpdate(updatedCard);
    });
  }

  async handleTurnEvent(event: StreamingTurnEvent): Promise<void> {
    const next = this.eventQueue
      .catch(() => undefined)
      .then(() => this.processTurnEvent(event));
    this.eventQueue = next;
    return next;
  }

  private async processTurnEvent(event: StreamingTurnEvent): Promise<void> {
    if (!this.cardId || this.closed) {
      return;
    }

    switch (event.type) {
      case "subagent_start":
        await this.handleSubagentStartEvent(event);
        return;
      case "subagent_end":
        await this.handleSubagentEndEvent(event);
        return;
      case "thinking_start":
      case "thinking_delta":
      case "thinking_end":
        await this.handleThinkingEvent(event);
        return;
      case "tool_start":
        await this.handleToolStartEvent(event);
        return;
      case "tool_end":
        await this.handleToolEndEvent(event);
        return;
      case "text_start":
      case "text_delta":
      case "text_end":
        await this.handleTextEvent(event);
        return;
    }
  }

  private async handleSubagentStartEvent(
    event: Extract<StreamingTurnEvent, { type: "subagent_start" }>,
  ): Promise<void> {
    this.clearPendingElementTimer();
    const effectiveRoots = event.pathRoots ?? this.pathRoots;
    const normalizedPrompt = event.prompt?.trim()
      ? normalizeDisplayPaths(event.prompt.trim(), effectiveRoots)
      : undefined;

    let existing = this.findSubagentBlock({
      toolCallId: event.toolCallId,
      subagentId: event.subagentId,
      preferRunning: true,
    });
    if (existing && existing.status !== "running" && !event.toolCallId) {
      existing = undefined;
    }
    if (!existing) {
      for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
        const b = this.blocks[i]!;
        if (b.kind === "subagent" && b.status === "running" && !b.subagentId) {
          existing = b;
          break;
        }
      }
    }

    if (existing) {
      existing.subagentId = event.subagentId;
      if (event.description.trim()) {
        const cleanIncoming = event.description.trim().replace(/^↳\s*/, "");
        existing.description = existing.description.startsWith("↳ ")
          ? cleanIncoming
            ? `↳ ${cleanIncoming}`
            : existing.description
          : event.description.trim();
      }
      if (normalizedPrompt && !existing.prompt) {
        existing.prompt = normalizedPrompt;
      }
      if (event.toolCallId && !existing.toolCallId) {
        existing.toolCallId = event.toolCallId;
      }
      existing.status = "running";
      if (!this.subagentStartMs.has(existing.id)) {
        this.subagentStartMs.set(existing.id, Date.now());
      }
    } else {
      this.closeOpenStreamingBlocks();
      this.currentImplicitRound += 1;
      const id = `sa_${this.nextSubagentSeq++}`;
      this.subagentStartMs.set(id, Date.now());
      this.blocks.push({
        id,
        kind: "subagent",
        subagentId: event.subagentId,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        description: event.description.trim() || event.subagentId,
        ...(normalizedPrompt ? { prompt: normalizedPrompt } : {}),
        status: "running",
        children: [],
      });
    }
    await this.enqueueStructuralCardUpdate();
  }

  private async handleSubagentEndEvent(
    event: Extract<StreamingTurnEvent, { type: "subagent_end" }>,
  ): Promise<void> {
    this.clearPendingElementTimer();
    const effectiveRoots = event.pathRoots ?? this.pathRoots;
    const normalizedSummary = event.summary?.trim()
      ? normalizeDisplayPaths(event.summary.trim(), effectiveRoots)
      : undefined;

    const existing = this.findSubagentBlock({
      toolCallId: event.toolCallId,
      subagentId: event.subagentId,
      preferRunning: true,
    });

    if (existing) {
      for (const child of existing.children) {
        if (child.kind === "thinking" && child.status === "streaming") {
          this.closeThinkingDuration(child);
        } else if (child.kind === "tool" && child.status === "running") {
          child.status = event.status === "error" ? "error" : "done";
        }
      }
      for (let i = existing.children.length - 1; i >= 0; i -= 1) {
        const child = existing.children[i]!;
        if (child.kind === "thinking" && !child.content.trim()) {
          existing.children.splice(i, 1);
        }
      }
      existing.status = event.status;
      if (normalizedSummary !== undefined) {
        existing.summary = normalizedSummary;
      }
      const started = this.subagentStartMs.get(existing.id);
      existing.durationMs =
        event.durationMs ??
        (started !== undefined ? Math.max(0, Date.now() - started) : existing.durationMs);
      await this.enqueueStructuralCardUpdate();
    } else if (normalizedSummary) {
      const id = `sa_${this.nextSubagentSeq++}`;
      this.blocks.push({
        id,
        kind: "subagent",
        subagentId: event.subagentId,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        description: event.subagentId,
        status: event.status,
        children: [],
        summary: normalizedSummary,
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      });
      await this.enqueueStructuralCardUpdate();
    }
  }

  private async handleThinkingEvent(
    event: Extract<
      StreamingTurnEvent,
      { type: "thinking_start" | "thinking_delta" | "thinking_end" }
    >,
  ): Promise<void> {
    if (this.showActivity && event.type !== "thinking_delta") {
      this.clearPendingElementTimer();
    }
    const blocksBefore = this.blocks.length;
    const target = this.resolveThinkingScopeTarget(event);
    const createdImplicitSubagent = !this.showActivity && this.blocks.length !== blocksBefore;
    const key = this.resolveBlockKey(
      "thinking",
      event.streamId,
      event.contentIndex,
      target.scopeKeyPrefix,
    );
    const keyed = key ? this.blocksByContentKey.get(key) : undefined;

    if (event.type === "thinking_start") {
      if (keyed && keyed.kind === "thinking") {
        target.closeSiblings(keyed.id);
        keyed.status = "streaming";
        if (!this.thinkingStartMs.has(keyed.id)) {
          this.thinkingStartMs.set(keyed.id, Date.now());
        }
        await this.enqueueStructuralCardUpdate();
        return;
      }
      target.closeSiblings();
      const id = target.allocateId();
      this.thinkingStartMs.set(id, Date.now());
      const block: MutableThinkingBlock = {
        id,
        kind: "thinking",
        status: "streaming",
        content: "",
      };
      if (key) {
        this.blocksByContentKey.set(key, block);
      }
      target.appendBlock(block);
      await this.enqueueStructuralCardUpdate();
      return;
    }

    let active: MutableThinkingBlock | undefined =
      keyed && keyed.kind === "thinking"
        ? keyed
        : event.contentIndex === undefined
          ? target.findActiveThinking()
          : undefined;

    if (event.type === "thinking_delta") {
      let needsStructuralPush = false;
      if (!active) {
        if (this.showActivity) {
          this.clearPendingElementTimer();
        }
        target.closeSiblings();
        const id = target.allocateId();
        this.thinkingStartMs.set(id, Date.now());
        active = {
          id,
          kind: "thinking",
          status: "streaming",
          content: "",
        };
        if (key) {
          this.blocksByContentKey.set(key, active);
        }
        target.appendBlock(active);
        needsStructuralPush = true;
      }
      active.content =
        event.fullThinking !== undefined
          ? event.fullThinking
          : active.content + event.delta;
      if (!this.showActivity) {
        if (needsStructuralPush || createdImplicitSubagent) {
          await this.enqueueStructuralCardUpdate();
        }
        return;
      }
      if (needsStructuralPush) {
        await this.enqueueStructuralCardUpdate();
      } else {
        this.scheduleElementContentPush(
          target.resolveMarkdownElementId(active.id),
          escapeCardMarkdownText(active.content) || " ",
        );
      }
      return;
    }

    // `thinking_end`
    if (!active) {
      if (!event.content.trim()) {
        return;
      }
      const id = target.allocateId();
      active = {
        id,
        kind: "thinking",
        status: "done",
        content: event.content,
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      };
      if (key) {
        this.blocksByContentKey.set(key, active);
      }
      target.appendBlock(active);
    } else {
      if (event.content) {
        active.content = event.content;
      }
      active.status = "done";
      if (active.durationMs === undefined) {
        const started = this.thinkingStartMs.get(active.id);
        active.durationMs =
          event.durationMs ??
          (started !== undefined ? Math.max(0, Date.now() - started) : undefined);
      }
      if (!active.content.trim()) {
        target.removeBlock(active);
        if (key) {
          this.blocksByContentKey.delete(key);
        }
      }
    }
    await this.enqueueStructuralCardUpdate();
  }

  private async handleToolStartEvent(
    event: Extract<StreamingTurnEvent, { type: "tool_start" }>,
  ): Promise<void> {
    this.clearPendingElementTimer();
    const effectiveRoots = event.pathRoots ?? this.pathRoots;

    if (event.subagentId) {
      const subagent = this.findOrCreateSubagentForChildEvent({
        subagentId: event.subagentId,
        subagentDescription: event.subagentDescription,
        parentToolCallId: event.parentToolCallId,
      });
      this.closeOpenSubagentThinking(subagent);
      const formatted = formatToolBlock({
        toolName: event.toolName,
        arguments: event.arguments,
        status: "running",
        pathRoots: effectiveRoots,
        isSubagentCaller: true,
      });
      subagent.children.push({
        id: `sa_tl_${this.nextChildSeq++}`,
        kind: "tool",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: "running",
        title: formatted.title,
        detailMarkdown: formatted.detailMarkdown,
        compactToolLabel: formatted.compactToolLabel,
        ...(formatted.compactArg ? { compactArg: formatted.compactArg } : {}),
      });
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (isDownwardSubagentToolCall(event.toolName, event.subagentId)) {
      await this.handleDownwardSubagentToolStart(event, effectiveRoots);
      return;
    }

    this.closeOpenStreamingBlocks();
    this.currentImplicitRound += 1;
    const formatted = formatToolBlock({
      toolName: event.toolName,
      arguments: event.arguments,
      status: "running",
      pathRoots: effectiveRoots,
    });
    this.blocks.push({
      id: `tl_${this.nextBlockSeq++}`,
      kind: "tool",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      status: "running",
      title: formatted.title,
      detailMarkdown: formatted.detailMarkdown,
      compactToolLabel: formatted.compactToolLabel,
      ...(formatted.compactArg ? { compactArg: formatted.compactArg } : {}),
    });
    await this.enqueueStructuralCardUpdate();
  }

  private findLatestSubagentBlockById(
    subagentId: string,
    onlyRunning = false,
  ): MutableSubagentBlock | undefined {
    const clean = subagentId.trim();
    if (!clean) {
      return undefined;
    }
    for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
      const b = this.blocks[i]!;
      if (b.kind === "subagent" && b.subagentId === clean) {
        if (!onlyRunning || b.status === "running") {
          return b;
        }
      }
    }
    return undefined;
  }

  private async handleDownwardSubagentToolStart(
    event: Extract<StreamingTurnEvent, { type: "tool_start" }>,
    effectiveRoots: DisplayPathRoots | undefined,
  ): Promise<void> {
    this.closeOpenStreamingBlocks();
    this.currentImplicitRound += 1;
    const args = event.arguments ?? {};
    const extractedId =
      readFirstNonEmptyString(args, ["id", "subagentId", "to", "target", "recipient"]) ??
      "";
    const rawPrompt = readFirstNonEmptyString(args, [
      "task",
      "message",
      "prompt",
      "text",
      "content",
    ]);
    const normalizedPrompt = rawPrompt
      ? normalizeDisplayPaths(rawPrompt, effectiveRoots)
      : undefined;

    const existingByCall = this.findSubagentBlock({ toolCallId: event.toolCallId });
    if (existingByCall) {
      if (extractedId && !existingByCall.subagentId) {
        existingByCall.subagentId = extractedId;
      }
      const explicitDesc = readFirstNonEmptyString(args, ["description", "label"]);
      if (explicitDesc) {
        existingByCall.description = explicitDesc;
      }
      if (normalizedPrompt && !existingByCall.prompt) {
        existingByCall.prompt = normalizedPrompt;
      }
      await this.enqueueStructuralCardUpdate();
      return;
    }

    // Steering an already-running Subagent via `send_message`: reuse its active panel
    // instead of creating a duplicate `running` panel for the same subagentId.
    if (event.toolName === "send_message" && extractedId) {
      const activeTarget = this.findLatestSubagentBlockById(extractedId, true);
      if (activeTarget) {
        activeTarget.toolCallId = event.toolCallId;
        if (normalizedPrompt) {
          activeTarget.prompt = activeTarget.prompt
            ? `${activeTarget.prompt}\n\n↳ Follow-up:\n${normalizedPrompt}`
            : normalizedPrompt;
        }
        await this.enqueueStructuralCardUpdate();
        return;
      }
    }

    const explicitDesc = readFirstNonEmptyString(args, ["description", "label"]);
    let resolvedDesc: string;
    if (explicitDesc) {
      resolvedDesc = explicitDesc;
    } else if (event.toolName === "send_message") {
      const priorBlock = extractedId
        ? this.findLatestSubagentBlockById(extractedId, false)
        : undefined;
      const basePriorDesc = priorBlock?.description
        ?.replace(/^↳\s*/, "")
        .trim();
      resolvedDesc =
        basePriorDesc && basePriorDesc !== extractedId && basePriorDesc !== "Follow-up"
          ? `↳ ${basePriorDesc}`
          : "↳ Follow-up";
    } else {
      resolvedDesc =
        (normalizedPrompt ? clipSingleLine(normalizedPrompt, 52) : undefined) ??
        "Subagent";
    }

    const id = `sa_${this.nextSubagentSeq++}`;
    this.subagentStartMs.set(id, Date.now());
    this.blocks.push({
      id,
      kind: "subagent",
      subagentId: extractedId,
      toolCallId: event.toolCallId,
      description: resolvedDesc,
      ...(normalizedPrompt ? { prompt: normalizedPrompt } : {}),
      status: "running",
      children: [],
    });
    await this.enqueueStructuralCardUpdate();
  }

  private async handleToolEndEvent(
    event: Extract<StreamingTurnEvent, { type: "tool_end" }>,
  ): Promise<void> {
    this.clearPendingElementTimer();
    const effectiveRoots = event.pathRoots ?? this.pathRoots;

    if (event.subagentId) {
      const subagent = this.findOrCreateSubagentForChildEvent({
        subagentId: event.subagentId,
        subagentDescription: event.subagentDescription,
        parentToolCallId: event.parentToolCallId,
      });
      const status: "done" | "error" = event.isError ? "error" : "done";
      const formatted = formatToolBlock({
        toolName: event.toolName,
        arguments: event.arguments,
        status,
        outputText: event.outputText,
        durationMs: event.durationMs,
        pathRoots: effectiveRoots,
        isSubagentCaller: true,
      });
      let existing: MutableToolBlock | undefined;
      for (let i = subagent.children.length - 1; i >= 0; i -= 1) {
        const candidate = subagent.children[i]!;
        if (candidate.kind === "tool" && candidate.toolCallId === event.toolCallId) {
          existing = candidate;
          break;
        }
      }
      if (existing) {
        existing.status = status;
        existing.title = formatted.title;
        existing.detailMarkdown = formatted.detailMarkdown;
        existing.compactToolLabel = formatted.compactToolLabel;
        existing.compactArg = formatted.compactArg;
        existing.durationMs = event.durationMs;
      } else {
        this.closeOpenSubagentThinking(subagent);
        subagent.children.push({
          id: `sa_tl_${this.nextChildSeq++}`,
          kind: "tool",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          status,
          title: formatted.title,
          detailMarkdown: formatted.detailMarkdown,
          compactToolLabel: formatted.compactToolLabel,
          ...(formatted.compactArg ? { compactArg: formatted.compactArg } : {}),
          durationMs: event.durationMs,
        });
      }
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (isDownwardSubagentToolCall(event.toolName, event.subagentId)) {
      await this.handleDownwardSubagentToolEnd(event, effectiveRoots);
      return;
    }

    const status: "done" | "error" = event.isError ? "error" : "done";
    const formatted = formatToolBlock({
      toolName: event.toolName,
      arguments: event.arguments,
      status,
      outputText: event.outputText,
      durationMs: event.durationMs,
      pathRoots: effectiveRoots,
    });
    let existing: MutableToolBlock | undefined;
    for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
      const candidate = this.blocks[i]!;
      if (candidate.kind === "tool" && candidate.toolCallId === event.toolCallId) {
        existing = candidate;
        break;
      }
    }
    if (existing) {
      existing.status = status;
      existing.title = formatted.title;
      existing.detailMarkdown = formatted.detailMarkdown;
      existing.compactToolLabel = formatted.compactToolLabel;
      existing.compactArg = formatted.compactArg;
      existing.durationMs = event.durationMs;
    } else {
      this.closeOpenStreamingBlocks();
      this.blocks.push({
        id: `tl_${this.nextBlockSeq++}`,
        kind: "tool",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status,
        title: formatted.title,
        detailMarkdown: formatted.detailMarkdown,
        compactToolLabel: formatted.compactToolLabel,
        ...(formatted.compactArg ? { compactArg: formatted.compactArg } : {}),
        durationMs: event.durationMs,
      });
    }
    await this.enqueueStructuralCardUpdate();
  }

  private async handleDownwardSubagentToolEnd(
    event: Extract<StreamingTurnEvent, { type: "tool_end" }>,
    effectiveRoots: DisplayPathRoots | undefined,
  ): Promise<void> {
    const args = event.arguments ?? {};
    const parsedJson = parseSubagentToolOutputJson(event.outputText);
    const extractedId =
      (parsedJson
        ? readFirstNonEmptyString(parsedJson, ["id", "subagentId", "agentId"])
        : undefined) ??
      readFirstNonEmptyString(args, ["id", "subagentId", "to", "target", "recipient"]) ??
      "";
    const rawPrompt = readFirstNonEmptyString(args, [
      "task",
      "message",
      "prompt",
      "text",
      "content",
    ]);
    const normalizedPrompt = rawPrompt
      ? normalizeDisplayPaths(rawPrompt, effectiveRoots)
      : undefined;
    const normalizedOutput = normalizeDisplayPaths(event.outputText, effectiveRoots).trim();

    let existing = this.findSubagentBlock({
      toolCallId: event.toolCallId,
      subagentId: extractedId || undefined,
      preferRunning: true,
    });

    if (!existing) {
      this.closeOpenStreamingBlocks();
      const rawDesc =
        readFirstNonEmptyString(args, ["description", "label"]) ??
        (parsedJson ? readFirstNonEmptyString(parsedJson, ["description"]) : undefined) ??
        (normalizedPrompt ? clipSingleLine(normalizedPrompt, 52) : undefined) ??
        (event.toolName === "send_message" ? "Follow-up message" : "Subagent");
      const id = `sa_${this.nextSubagentSeq++}`;
      this.subagentStartMs.set(id, Date.now());
      existing = {
        id,
        kind: "subagent",
        subagentId: extractedId,
        toolCallId: event.toolCallId,
        description: rawDesc,
        ...(normalizedPrompt ? { prompt: normalizedPrompt } : {}),
        status: "running",
        children: [],
      };
      this.blocks.push(existing);
    } else if (extractedId) {
      existing.subagentId = extractedId;
    }

    if (event.isError) {
      existing.status = "error";
      if (normalizedOutput) {
        existing.summary = normalizedOutput;
      }
      existing.durationMs = event.durationMs;
    } else if (parsedJson) {
      const outStatus =
        typeof parsedJson.status === "string"
          ? parsedJson.status.trim().toLowerCase()
          : undefined;
      const outSummary = readFirstNonEmptyString(parsedJson, [
        "summary",
        "result",
        "error",
      ]);
      if (outStatus === "error" || outStatus === "failed") {
        existing.status = "error";
        if (outSummary) {
          existing.summary = normalizeDisplayPaths(outSummary, effectiveRoots);
        }
        existing.durationMs =
          typeof parsedJson.durationMs === "number"
            ? parsedJson.durationMs
            : event.durationMs;
      } else if (outStatus === "done" || outStatus === "completed") {
        existing.status = "done";
        if (outSummary) {
          existing.summary = normalizeDisplayPaths(outSummary, effectiveRoots);
        }
        existing.durationMs =
          typeof parsedJson.durationMs === "number"
            ? parsedJson.durationMs
            : event.durationMs;
      } else if (outStatus === "interrupted" || outStatus === "stopped") {
        existing.status = "interrupted";
        existing.durationMs =
          typeof parsedJson.durationMs === "number"
            ? parsedJson.durationMs
            : event.durationMs;
      }
    }

    await this.enqueueStructuralCardUpdate();
  }

  private async handleTextEvent(
    event: Extract<
      StreamingTurnEvent,
      { type: "text_start" | "text_delta" | "text_end" }
    >,
  ): Promise<void> {
    if (event.type !== "text_delta") {
      this.clearPendingElementTimer();
    }
    const key = this.resolveBlockKey("text", event.streamId, event.contentIndex);
    const keyed = key ? this.blocksByContentKey.get(key) : undefined;

    if (event.type === "text_start") {
      if (keyed && keyed.kind === "text") {
        this.closeOpenStreamingBlocks(keyed.id);
        keyed.status = "streaming";
        await this.enqueueStructuralCardUpdate();
        return;
      }
      this.closeOpenStreamingBlocks();
      const id = `txt_${this.nextBlockSeq++}`;
      const block: MutableTextBlock = {
        id,
        kind: "text",
        status: "streaming",
        content: "",
      };
      if (key) {
        this.blocksByContentKey.set(key, block);
      }
      this.blocks.push(block);
      await this.enqueueStructuralCardUpdate();
      return;
    }

    let active: MutableTextBlock | undefined =
      keyed && keyed.kind === "text"
        ? keyed
        : event.contentIndex === undefined
          ? this.findActiveStreamingBlock("text")
          : undefined;

    if (event.type === "text_delta") {
      let needsStructuralPush = false;
      if (!active) {
        this.clearPendingElementTimer();
        this.closeOpenStreamingBlocks();
        const id = `txt_${this.nextBlockSeq++}`;
        active = {
          id,
          kind: "text",
          status: "streaming",
          content: "",
        };
        if (key) {
          this.blocksByContentKey.set(key, active);
        }
        this.blocks.push(active);
        needsStructuralPush = true;
      }
      active.content =
        event.fullText !== undefined
          ? event.fullText
          : active.content + event.delta;
      this.currentText = active.content;
      const sanitized = stripRawDiffWalls(active.content);
      if (needsStructuralPush) {
        await this.enqueueStructuralCardUpdate();
      } else {
        this.scheduleElementContentPush(active.id, sanitized || " ");
      }
      return;
    }

    // `text_end`
    if (!active) {
      if (!event.content.trim()) {
        return;
      }
      const id = `txt_${this.nextBlockSeq++}`;
      active = {
        id,
        kind: "text",
        status: "done",
        content: event.content,
      };
      if (key) {
        this.blocksByContentKey.set(key, active);
      }
      this.blocks.push(active);
      this.currentText = event.content;
      await this.enqueueStructuralCardUpdate();
      return;
    }
    if (event.content) {
      active.content = event.content;
    }
    active.status = "done";
    this.currentText = active.content;
    const sanitized = stripRawDiffWalls(active.content);
    if (sanitized) {
      await this.pushElementContent(active.id, sanitized).catch(() => undefined);
    }
  }

  /**
   * Shared block finalizer closing any open root/subagent `Thinking`, `Tool`, `Text`,
   * and `Subagent` blocks and stripping empty `Thinking` blocks upon `interrupt()` or `complete()`.
   */
  private finalizeOpenBlocks(subagentTerminalStatus: "done" | "interrupted"): void {
    for (const block of this.blocks) {
      if (block.kind === "thinking" && block.status === "streaming") {
        this.closeThinkingDuration(block);
      } else if (block.kind === "tool" && block.status === "running") {
        block.status = "done";
      } else if (block.kind === "text" && block.status === "streaming") {
        block.status = "done";
      } else if (block.kind === "subagent" && block.status === "running") {
        for (const child of block.children) {
          if (child.kind === "thinking" && child.status === "streaming") {
            this.closeThinkingDuration(child);
          } else if (child.kind === "tool" && child.status === "running") {
            child.status = "done";
          }
        }
        for (let i = block.children.length - 1; i >= 0; i -= 1) {
          const child = block.children[i]!;
          if (child.kind === "thinking" && !child.content.trim()) {
            block.children.splice(i, 1);
          }
        }
        block.status = subagentTerminalStatus;
        const started = this.subagentStartMs.get(block.id);
        if (started !== undefined && block.durationMs === undefined) {
          block.durationMs = Math.max(0, Date.now() - started);
        }
      }
    }

    for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
      const b = this.blocks[i]!;
      if (b.kind === "thinking" && !b.content.trim()) {
        this.blocks.splice(i, 1);
      }
    }
  }

  async reportToolStep(stepDescription: string): Promise<void> {
    if (!this.cardId || this.closed) {
      return;
    }
    const clean = stepDescription.trim();
    if (!clean) {
      return;
    }
    this.currentStatus = clean;
    this.toolSteps.push(clean);
    if (!this.showActivity) {
      return;
    }

    await this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }
      const updatedCard = this.buildLiveStreamingCard();
      await this.pushFullCardUpdate(updatedCard);
    });
  }

  streamTextThrottled(fullTextSoFar: string, minIntervalMs = 180): void {
    if (!this.cardId || this.closed) {
      return;
    }
    if (this.blocks.length > 0) {
      const activeText = this.findActiveStreamingBlock("text");
      if (activeText) {
        activeText.content = fullTextSoFar;
        this.currentText = fullTextSoFar;
        this.scheduleElementContentPush(
          activeText.id,
          stripRawDiffWalls(fullTextSoFar) || " ",
          minIntervalMs,
        );
      }
      return;
    }
    const sanitized = stripRawDiffWalls(fullTextSoFar);
    if (!sanitized || sanitized === this.currentText) {
      return;
    }
    this.currentText = sanitized;
    if (!this.showActivity) {
      void this.enqueueStructuralCardUpdate().catch(() => undefined);
      return;
    }
    this.scheduleElementContentPush("reply_content", sanitized, minIntervalMs);
  }

  async streamText(fullTextSoFar: string): Promise<void> {
    if (!this.cardId || this.closed) {
      return;
    }
    const nextText = stripRawDiffWalls(fullTextSoFar);
    if (this.blocks.length > 0) {
      const lastBlock = this.blocks[this.blocks.length - 1];
      if (lastBlock && lastBlock.kind === "text") {
        lastBlock.content = fullTextSoFar;
        this.currentText = nextText;
        await this.pushElementContent(lastBlock.id, nextText || " ");
      }
      return;
    }
    this.currentText = nextText;
    if (!this.showActivity) {
      await this.enqueueStructuralCardUpdate();
      return;
    }
    await this.pushElementContent("reply_content", nextText || " ");
  }

  private async pushElementContent(
    elementId: string,
    content: string,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }

      const safeContent = neutralizeNonFeishuMarkdownImages(content) || " ";
      if (
        !this.streamingModeActive ||
        Buffer.byteLength(safeContent, "utf8") > MAX_DIRECT_ELEMENT_STREAM_BYTES
      ) {
        const fallbackCard = this.buildLiveStreamingCard();
        await this.pushFullCardUpdate(fallbackCard);
        return;
      }

      this.lastPushedCardJson = null;
      let failedStreamingPush = false;
      this.sequence += 1;
      try {
        const res = await this.client.cardkit.v1.cardElement.content({
          path: {
            card_id: this.cardId,
            element_id: elementId,
          },
          data: {
            content: safeContent,
            sequence: this.sequence,
            uuid: `stream_${this.cardId}_${this.sequence}`,
          },
        });
        if (res.code !== undefined && res.code !== 0) {
          failedStreamingPush = true;
        }
      } catch {
        failedStreamingPush = true;
      }

      if (failedStreamingPush) {
        this.streamingModeActive = false;
        const fallbackCard = this.buildLiveStreamingCard();
        await this.pushFullCardUpdate(fallbackCard);
      }
    });
  }

  private async drainEventQueue(): Promise<void> {
    while (true) {
      const pending = this.eventQueue;
      await pending.catch(() => undefined);
      if (this.eventQueue === pending) {
        break;
      }
    }
  }

  private async closeStreamingModeAndPushFinalCard(
    finalCard: CardKitV2Card,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      if (!this.cardId) {
        return;
      }
      if (this.streamingModeActive) {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          this.sequence = Math.min(
            CARDKIT_MAX_INT32_SEQUENCE,
            this.sequence + 1,
          );
          try {
            const settingsRes = await this.client.cardkit.v1.card.settings({
              path: { card_id: this.cardId },
              data: {
                settings: JSON.stringify({
                  config: {
                    streaming_mode: false,
                    summary: finalCard.config?.summary ?? { content: "SpecOvO reply" },
                  },
                }),
                sequence: this.sequence,
                uuid: `close_${this.cardId}_${this.sequence}`,
              },
            });
            if (settingsRes.code === undefined || settingsRes.code === 0) {
              break;
            }
            const info = extractFeishuCardErrorInfo(settingsRes);
            if (attempt < 2 && isSequenceCollisionError(info)) {
              this.sequence = bumpSequenceAfterCollision(this.sequence, info.msg);
              continue;
            }
            this.streamingModeActive = false;
            break;
          } catch (err) {
            const info = extractFeishuCardErrorInfo(err);
            if (attempt < 2 && isSequenceCollisionError(info)) {
              this.sequence = bumpSequenceAfterCollision(this.sequence, info.msg);
              continue;
            }
            this.streamingModeActive = false;
            break;
          }
        }
      }

      await this.pushFullCardUpdate(finalCard, { force: true });
    });
  }

  async interrupt(note?: string): Promise<void> {
    await this.drainEventQueue();
    this.clearPendingElementTimer();
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.interrupted = true;

    if (this.blocks.length > 0) {
      this.finalizeOpenBlocks("interrupted");
      const trimmedNote = note?.trim();
      if (trimmedNote) {
        this.blocks.push({
          id: `txt_${this.nextBlockSeq++}`,
          kind: "text",
          status: "done",
          content: trimmedNote,
        });
        this.currentText = trimmedNote;
      }
    } else if (note?.trim()) {
      const trimmedNote = note.trim();
      this.currentText = this.currentText.trim()
        ? `${this.currentText.trim()}\n\n${trimmedNote}`
        : trimmedNote;
    }

    const finalCard = buildStreamingReplyCard({
      phase: "completed",
      interrupted: true,
      streamingMode: false,
      blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
      toolSteps: this.toolSteps,
      text: this.currentText,
      showActivity: this.showActivity,
      spinnerImgKey: this.spinnerImgKey,
      replyId: this.replyId,
    });

    try {
      await this.closeStreamingModeAndPushFinalCard(finalCard);
    } finally {
      this.notifyStreamClosedOnce();
    }
  }

  async complete(finalText?: string): Promise<CardKitV2Card> {
    await this.drainEventQueue();
    this.clearPendingElementTimer();
    if (finalText !== undefined) {
      this.currentText = finalText;
    }
    this.closed = true;

    if (this.blocks.length > 0) {
      this.finalizeOpenBlocks("done");

      if (finalText !== undefined && finalText.trim().length > 0) {
        let lastActionIdx = -1;
        for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
          const k = this.blocks[i]!.kind;
          if (k === "tool" || k === "subagent") {
            lastActionIdx = i;
            break;
          }
        }
        let finalTextBlock: MutableTextBlock | undefined;
        for (let i = this.blocks.length - 1; i > lastActionIdx; i -= 1) {
          const candidate = this.blocks[i]!;
          if (candidate.kind === "text") {
            finalTextBlock = candidate;
            break;
          }
        }
        if (finalTextBlock) {
          finalTextBlock.content = finalText;
          finalTextBlock.status = "done";
        } else {
          this.blocks.push({
            id: `txt_${this.nextBlockSeq++}`,
            kind: "text",
            status: "done",
            content: finalText,
          });
        }
      }
    }

    const finalCard = buildStreamingReplyCard({
      phase: "completed",
      interrupted: this.interrupted || undefined,
      streamingMode: false,
      blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
      toolSteps: this.toolSteps,
      text: this.currentText,
      showActivity: this.showActivity,
      spinnerImgKey: this.spinnerImgKey,
      replyId: this.replyId,
    });

    try {
      await this.closeStreamingModeAndPushFinalCard(finalCard);
    } finally {
      this.notifyStreamClosedOnce();
    }
    return finalCard;
  }

  /** Alias for `complete(finalText)`. */
  async finish(finalText?: string): Promise<CardKitV2Card> {
    return this.complete(finalText);
  }

  async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    if (action !== STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL) {
      return {
        toast: { type: "warning", content: "Unrecognized streaming reply card action." },
      };
    }
    return {
      toast: {
        type: "info",
        content: "Chat replies render in full without zoom controls.",
      },
    };
  }

  private async pushFullCardUpdate(
    card: CardKitV2Card,
    options?: { readonly force?: boolean },
  ): Promise<void> {
    if (!this.cardId) {
      return;
    }
    const serialized = JSON.stringify(card);
    if (!options?.force && this.lastPushedCardJson === serialized) {
      return;
    }
    const cardId = this.cardId;
    await updateCardKitWithSequenceRetry({
      client: this.client,
      cardId,
      card,
      getSequence: () => this.sequence,
      setSequence: (nextSeq) => {
        this.sequence = nextSeq;
      },
      uuidPrefix: `upd_${cardId.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}`,
      errorContext: `CardKit update failed for "${cardId}"`,
    });
    this.lastPushedCardJson = serialized;
    try {
      this.lifecycleCallbacks?.onStreamSequenceUpdated?.({
        cardId,
        sequence: this.sequence,
      });
    } catch {
      // Ignore local ledger update errors.
    }
  }
}

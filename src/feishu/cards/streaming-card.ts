import { randomUUID } from "node:crypto";
import type {
  CardKitV2Card,
  CardKitV2Column,
  CardKitV2Element,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../types.js";
import {
  assertValidCardV2Schema,
  buildStyledCollapsiblePanel,
  escapeCardMarkdownText,
} from "./schema-guard.js";
import {
  fold,
  isMarkdownFoldable,
  normalizeTextFoldLevel,
  worthFolding,
  type TextFoldLevelNumber,
} from "./textfold.js";

export const STREAMING_CARD_ACTIONS = {
  SET_FOLD_LEVEL: "stream.fold",
} as const;

export const STREAMING_ZOOM_LEVELS = [
  { level: 5 as TextFoldLevelNumber, label: "Gist", elementId: "tf_lv_gist" },
  { level: 3 as TextFoldLevelNumber, label: "Points", elementId: "tf_lv_pts" },
  { level: 2 as TextFoldLevelNumber, label: "Brief", elementId: "tf_lv_brf" },
  { level: 1 as TextFoldLevelNumber, label: "Full", elementId: "tf_lv_full" },
] as const;

/**
 * @deprecated Retained temporarily for backwards compile compatibility with legacy callers;
 * authentic TextFold uses deterministic `MIN_WORDS = 80` and `MIN_HIDDEN = 0.25`.
 */
export interface ConclusionFoldOptions {
  maxVisibleWords?: number;
  maxVisibleChars?: number;
  maxVisibleLines?: number;
}

/**
 * @deprecated Retained temporarily for backwards compile compatibility; prefer `fold()` and `worthFolding()` from `./textfold.js`.
 */
export interface FoldedReplyResult {
  isFolded: boolean;
  visibleConclusion: string;
  foldedDetails?: string;
}

export interface StreamingReplyCardState {
  phase: "streaming" | "completed";
  currentStatus?: string;
  toolSteps?: string[];
  text: string;
  /** Active TextFold zoom level (`1=Full`, `2=Brief`, `3=Points`, `4=Outline`, `5=Gist`). */
  foldLevel?: TextFoldLevelNumber;
  /** Stable identifier carried in zoom button callbacks to re-fold in-place. */
  replyId?: string;
  /** @deprecated Legacy option retained for backwards compile compatibility. */
  foldOptions?: ConclusionFoldOptions;
}

const RAW_GIT_DIFF_FENCE_RE =
  /```(?:diff|patch)?\n(?:diff --git |--- a\/|\+\+\+ b\/|@@ -)[\s\S]*?```/g;
const RAW_UNFENCED_DIFF_LINE_RE =
  /^(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|--- a\/|\+\+\+ b\/|@@ -\d+)/m;

/**
 * Strip accidental raw Git diff walls so Feishu threads never expose raw source-code diffs.
 */
export function stripRawDiffWalls(text: string): string {
  let sanitized = text.replace(
    RAW_GIT_DIFF_FENCE_RE,
    "_(Source-code diff omitted — govern via Spec & verification Cloud Docs.)_",
  );
  if (RAW_UNFENCED_DIFF_LINE_RE.test(sanitized)) {
    const lines = sanitized.split("\n");
    const kept: string[] = [];
    let omittedDiffLines = false;
    for (const line of lines) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("--- a/") ||
        line.startsWith("+++ b/") ||
        line.startsWith("@@ -") ||
        /^index [0-9a-f]{7,}\.\.[0-9a-f]{7,}/.test(line)
      ) {
        omittedDiffLines = true;
        continue;
      }
      kept.push(line);
    }
    if (omittedDiffLines) {
      kept.push("_(Source-code diff omitted.)_");
    }
    sanitized = kept.join("\n");
  }
  return sanitized.trim();
}

/**
 * @deprecated Replaced by authentic TextFold AST folding in `./textfold.js` (`fold`, `worthFolding`).
 * Kept as a thin compatibility wrapper until Phase 4 cleans up any remaining external references.
 */
export function foldConclusionFirstReply(
  rawText: string,
  _options: ConclusionFoldOptions = {},
): FoldedReplyResult {
  const cleaned = stripRawDiffWalls(rawText);
  if (!cleaned) {
    return { isFolded: false, visibleConclusion: "" };
  }
  const points = fold(cleaned, 3);
  if (!worthFolding(cleaned, points.text)) {
    return {
      isFolded: false,
      visibleConclusion: cleaned,
    };
  }
  const brief = fold(cleaned, 2);
  return {
    isFolded: true,
    visibleConclusion: worthFolding(cleaned, brief.text) ? brief.text : points.text,
    foldedDetails: cleaned,
  };
}

function resolveDefaultCompletedFoldLevel(cleanedMarkdown: string): TextFoldLevelNumber {
  const brief = fold(cleanedMarkdown, 2);
  if (worthFolding(cleanedMarkdown, brief.text)) {
    return 2;
  }
  return 3;
}

function summarizeCardPreview(text: string, fallback: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return fallback;
  }
  return singleLine.length <= 60 ? singleLine : `${singleLine.slice(0, 57)}...`;
}

/**
 * Build a Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`) streaming reply card:
 * - While `phase === "streaming"`: `streaming_mode: true` with a compact subtle tool-step
 *   header (auto-collapsed on completion; omitted completely when zero tools ran).
 * - On `phase === "completed"`:
 *   - Short or non-foldable replies (`!worthFolding(text, fold(text, 3).text)`) render at `Full`
 *     as unadorned Markdown with zero fold buttons or extra panels.
 *   - Long foldable replies render via authentic TextFold AST folding with a clean Linear-style
 *     bottom zoom bar (`[ Gist ] [ Points ] [ Brief ] [ Full ]`) that updates the card in-place.
 */
export function buildStreamingReplyCard(state: StreamingReplyCardState): CardKitV2Card {
  const isStreaming = state.phase === "streaming";
  const toolSteps = state.toolSteps ?? [];
  const elements: CardKitV2Element[] = [];

  if (toolSteps.length > 0) {
    const headerTitle = isStreaming
      ? state.currentStatus?.trim() || toolSteps[toolSteps.length - 1] || "Working..."
      : `Completed ${toolSteps.length} ${toolSteps.length === 1 ? "step" : "steps"}`;

    const stepLines = toolSteps
      .map((step, idx) => `${idx + 1}. ${escapeCardMarkdownText(step)}`)
      .join("\n");

    elements.push(
      buildStyledCollapsiblePanel({
        elementId: "thinking_panel",
        title: headerTitle,
        expanded: isStreaming,
        elements: [
          {
            tag: "markdown",
            element_id: "thinking_steps",
            text_size: "notation",
            content: stepLines,
          },
        ],
      }),
    );
  } else if (isStreaming && state.currentStatus?.trim()) {
    // Quiet single-line status while thinking before any tool runs; disappears cleanly when done.
    elements.push({
      tag: "markdown",
      element_id: "thinking_status",
      text_size: "notation",
      content: `*${escapeCardMarkdownText(state.currentStatus.trim())}*`,
    });
  }

  const cleaned = stripRawDiffWalls(state.text);
  let previewSource = state.currentStatus || cleaned;

  if (isStreaming) {
    elements.push({
      tag: "markdown",
      element_id: "reply_content",
      content: cleaned || " ",
    });
  } else {
    const foldable = cleaned.length > 0 && isMarkdownFoldable(cleaned);

    if (!foldable) {
      elements.push({
        tag: "markdown",
        element_id: "reply_content",
        content: cleaned || "_(No content)_",
      });
      previewSource = cleaned;
    } else {
      const activeLevel: TextFoldLevelNumber =
        state.foldLevel ?? resolveDefaultCompletedFoldLevel(cleaned);
      const folded = fold(cleaned, activeLevel);

      elements.push({
        tag: "markdown",
        element_id: "reply_content",
        content: folded.text || cleaned,
      });

      const zoomColumns: CardKitV2Column[] = STREAMING_ZOOM_LEVELS.map((entry) => ({
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [
          {
            tag: "button",
            element_id: entry.elementId,
            type: activeLevel === entry.level ? "primary" : "default",
            size: "tiny",
            text: {
              tag: "plain_text",
              content: entry.label,
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL,
                  level: entry.level,
                  ...(state.replyId ? { replyId: state.replyId } : {}),
                },
              },
            ],
          },
        ],
      }));

      const ratioLabel =
        activeLevel === 1
          ? `Full · ${folded.total}w`
          : `${folded.shown} / ${folded.total}w`;

      zoomColumns.push({
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        horizontal_align: "right",
        elements: [
          {
            tag: "markdown",
            element_id: "tf_ratio_note",
            text_size: "notation",
            text_align: "right",
            content: ratioLabel,
          },
        ],
      });

      elements.push({
        tag: "hr",
        element_id: "tf_zoom_hr",
      });
      elements.push({
        tag: "column_set",
        element_id: "tf_zoom_bar",
        flex_mode: "none",
        horizontal_spacing: "small",
        columns: zoomColumns,
      });

      previewSource = fold(cleaned, 5).text || folded.text;
    }
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      streaming_mode: isStreaming,
      summary: {
        content: summarizeCardPreview(
          previewSource ?? "",
          isStreaming ? "[Generating...]" : "SpecOvO reply",
        ),
      },
      ...(isStreaming
        ? {
            streaming_config: {
              print_frequency_ms: { default: 50 },
              print_step: { default: 1 },
            },
          }
        : {}),
    },
    body: {
      vertical_spacing: "small",
      elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

export interface StoredFoldableReply {
  readonly replyId: string;
  readonly cardId?: string;
  readonly messageId?: string;
  readonly fullText: string;
  readonly toolSteps: readonly string[];
  activeLevel: TextFoldLevelNumber;
}

/**
 * Bounded in-memory registry storing completed foldable streaming replies so
 * `STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL` callbacks can re-fold any recent card
 * in-place deterministically via `fold(fullText, level)` without calling an LLM.
 */
export class StreamingReplyFoldRegistry {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredFoldableReply>();
  private readonly byMessageId = new Map<string, string>();

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(10, maxEntries);
  }

  register(entry: StoredFoldableReply): void {
    if (this.entries.has(entry.replyId)) {
      this.entries.delete(entry.replyId);
    }
    this.entries.set(entry.replyId, entry);
    if (entry.messageId) {
      this.byMessageId.set(entry.messageId, entry.replyId);
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) {
        break;
      }
      const evicted = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (evicted?.messageId && this.byMessageId.get(evicted.messageId) === oldestKey) {
        this.byMessageId.delete(evicted.messageId);
      }
    }
  }

  get(replyId: string): StoredFoldableReply | undefined {
    return this.entries.get(replyId);
  }

  getByMessageId(messageId: string): StoredFoldableReply | undefined {
    const replyId = this.byMessageId.get(messageId);
    return replyId ? this.entries.get(replyId) : undefined;
  }

  clear(): void {
    this.entries.clear();
    this.byMessageId.clear();
  }

  handleCardAction(event: FeishuCardActionTriggerEvent): FeishuCardActionResponse {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    if (action !== STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL) {
      return {
        toast: { type: "warning", content: "Unrecognized streaming reply card action." },
      };
    }

    const replyId = typeof value.replyId === "string" ? value.replyId.trim() : "";
    const messageId = event.context?.open_message_id?.trim() ?? "";
    const record =
      (replyId ? this.entries.get(replyId) : undefined) ??
      (messageId ? this.getByMessageId(messageId) : undefined);

    if (!record) {
      return {
        toast: {
          type: "info",
          content: "This reply is no longer cached for zoom changes.",
        },
      };
    }

    const nextLevel = normalizeTextFoldLevel(value.level, record.activeLevel);
    record.activeLevel = nextLevel;

    const updatedCard = buildStreamingReplyCard({
      phase: "completed",
      toolSteps: [...record.toolSteps],
      text: record.fullText,
      foldLevel: nextLevel,
      replyId: record.replyId,
    });

    return {
      card: {
        type: "raw",
        data: updatedCard,
      },
    };
  }
}

export const defaultStreamingReplyFoldRegistry = new StreamingReplyFoldRegistry();

/**
 * Convenience handler for gateway `card.action.trigger` routing of `stream.fold` callbacks.
 */
export function handleStreamingReplyFoldAction(
  event: FeishuCardActionTriggerEvent,
  registry: StreamingReplyFoldRegistry = defaultStreamingReplyFoldRegistry,
): FeishuCardActionResponse {
  return registry.handleCardAction(event);
}

export interface StreamingReplySessionStartParams {
  replyToMessageId?: string;
  chatId?: string;
  receiveOpenId?: string;
  initialStatus?: string;
  /** Optional custom fold registry (defaults to `defaultStreamingReplyFoldRegistry`). */
  foldRegistry?: StreamingReplyFoldRegistry;
  /** Optional explicit initial completed zoom level override. */
  defaultFoldLevel?: TextFoldLevelNumber;
  /** @deprecated Legacy option retained for backwards compile compatibility. */
  foldOptions?: ConclusionFoldOptions;
}

/**
 * Stateful CardKit 2.0 streaming reply controller over `@larksuiteoapi/node-sdk`.
 */
export class StreamingReplyCardSession {
  private readonly client: FeishuSdkClient;
  private readonly replyId: string;
  private foldRegistry: StreamingReplyFoldRegistry;
  private cardId: string | null = null;
  private messageId: string | null = null;
  private threadId: string | null = null;
  private sequence = 1;
  private closed = false;
  private currentStatus?: string;
  private readonly toolSteps: string[] = [];
  private currentText = "";
  private activeFoldLevel?: TextFoldLevelNumber;
  private foldOptions?: ConclusionFoldOptions;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastStreamPushAtMs = 0;
  private pendingStreamTimer: NodeJS.Timeout | null = null;
  private pendingStreamText: string | null = null;

  constructor(
    client: FeishuSdkClient,
    options?: { replyId?: string; foldRegistry?: StreamingReplyFoldRegistry },
  ) {
    this.client = client;
    this.replyId = options?.replyId ?? `sr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.foldRegistry = options?.foldRegistry ?? defaultStreamingReplyFoldRegistry;
  }

  private enqueueWrite(work: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.catch(() => undefined).then(work);
    this.writeQueue = next;
    return next;
  }

  private clearPendingStreamTimer(): void {
    if (this.pendingStreamTimer) {
      clearTimeout(this.pendingStreamTimer);
      this.pendingStreamTimer = null;
    }
    this.pendingStreamText = null;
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

    if (params.foldRegistry) {
      this.foldRegistry = params.foldRegistry;
    }
    this.activeFoldLevel = params.defaultFoldLevel;
    this.foldOptions = params.foldOptions;
    if (params.initialStatus?.trim()) {
      this.currentStatus = params.initialStatus.trim();
    }

    const initialCard = buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      toolSteps: this.toolSteps,
      text: this.currentText,
      replyId: this.replyId,
      foldOptions: this.foldOptions,
    });

    const createRes = await this.client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(initialCard),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(`CardKit create failed: ${createRes.msg ?? String(createRes.code)}`);
    }
    const cardId = createRes.data?.card_id;
    if (!cardId) {
      throw new Error("CardKit create did not return card_id");
    }
    this.cardId = cardId;

    const cardMsgContent = JSON.stringify({
      type: "card",
      data: { card_id: cardId },
    });

    if (params.replyToMessageId) {
      const replyRes = (await this.client.im.message.reply({
        path: { message_id: params.replyToMessageId },
        data: {
          msg_type: "interactive",
          reply_in_thread: true,
          content: cardMsgContent,
        },
      })) as {
        code?: number;
        msg?: string;
        data?: { message_id?: string; thread_id?: string };
      };
      if (replyRes.code !== undefined && replyRes.code !== 0) {
        throw new Error(
          `Send streaming reply card failed: ${replyRes.msg ?? String(replyRes.code)}`,
        );
      }
      this.messageId = replyRes.data?.message_id ?? null;
      this.threadId = replyRes.data?.thread_id ?? null;
    } else if (params.receiveOpenId) {
      const sendRes = (await this.client.im.message.create({
        params: { receive_id_type: "open_id" },
        data: {
          receive_id: params.receiveOpenId,
          msg_type: "interactive",
          content: cardMsgContent,
        },
      })) as {
        code?: number;
        msg?: string;
        data?: { message_id?: string; thread_id?: string };
      };
      if (sendRes.code !== undefined && sendRes.code !== 0) {
        throw new Error(`Send streaming DM card failed: ${sendRes.msg ?? String(sendRes.code)}`);
      }
      this.messageId = sendRes.data?.message_id ?? null;
      this.threadId = sendRes.data?.thread_id ?? null;
    } else if (params.chatId) {
      const sendRes = (await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: params.chatId,
          msg_type: "interactive",
          content: cardMsgContent,
        },
      })) as {
        code?: number;
        msg?: string;
        data?: { message_id?: string; thread_id?: string };
      };
      if (sendRes.code !== undefined && sendRes.code !== 0) {
        throw new Error(`Send streaming card failed: ${sendRes.msg ?? String(sendRes.code)}`);
      }
      this.messageId = sendRes.data?.message_id ?? null;
      this.threadId = sendRes.data?.thread_id ?? null;
    } else {
      throw new Error("StreamingReplyCardSession.start requires replyToMessageId or chatId");
    }

    return {
      cardId,
      ...(this.messageId ? { messageId: this.messageId } : {}),
      ...(this.threadId ? { threadId: this.threadId } : {}),
    };
  }

  /**
   * Push a live tool/search status step to the card header while streaming.
   */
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

    await this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }
      const updatedCard = buildStreamingReplyCard({
        phase: "streaming",
        currentStatus: this.currentStatus,
        toolSteps: this.toolSteps,
        text: this.currentText,
        replyId: this.replyId,
        foldOptions: this.foldOptions,
      });
      await this.pushFullCardUpdate(updatedCard);
    });
  }

  /**
   * Coalesced live text streaming for high-frequency LLM `text_delta` callbacks:
   * pushes incremental text snapshots at most once every `minIntervalMs` (default 180ms)
   * over the strictly serialized write queue so CardKit sequences stay strictly ordered.
   */
  streamTextThrottled(fullTextSoFar: string, minIntervalMs = 180): void {
    if (!this.cardId || this.closed) {
      return;
    }
    const sanitized = stripRawDiffWalls(fullTextSoFar);
    if (!sanitized || sanitized === this.currentText) {
      return;
    }
    this.pendingStreamText = sanitized;
    const elapsed = Date.now() - this.lastStreamPushAtMs;
    if (elapsed >= minIntervalMs && !this.pendingStreamTimer) {
      const textToPush = this.pendingStreamText;
      this.pendingStreamText = null;
      this.lastStreamPushAtMs = Date.now();
      void this.streamText(textToPush).catch(() => undefined);
      return;
    }
    if (!this.pendingStreamTimer) {
      const delay = Math.max(20, minIntervalMs - elapsed);
      this.pendingStreamTimer = setTimeout(() => {
        this.pendingStreamTimer = null;
        if (this.closed || !this.pendingStreamText) {
          this.pendingStreamText = null;
          return;
        }
        const textToPush = this.pendingStreamText;
        this.pendingStreamText = null;
        this.lastStreamPushAtMs = Date.now();
        void this.streamText(textToPush).catch(() => undefined);
      }, delay);
      this.pendingStreamTimer.unref?.();
    }
  }

  /**
   * Stream incremental reply text via CardKit typewriter element update.
   */
  async streamText(fullTextSoFar: string): Promise<void> {
    if (!this.cardId || this.closed) {
      return;
    }
    const nextText = stripRawDiffWalls(fullTextSoFar);
    await this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }
      this.currentText = nextText;
      this.sequence += 1;
      const res = await this.client.cardkit.v1.cardElement.content({
        path: {
          card_id: this.cardId,
          element_id: "reply_content",
        },
        data: {
          content: this.currentText || " ",
          sequence: this.sequence,
          uuid: `stream_${this.cardId}_${this.sequence}`,
        },
      });
      if (res.code !== undefined && res.code !== 0) {
        throw new Error(`CardKit element stream failed: ${res.msg ?? String(res.code)}`);
      }
    });
  }

  /**
   * Finalize the turn: flush pending live updates, auto-collapse tool steps,
   * apply authentic TextFold progressive disclosure when `worthFolding === true`
   * (registering the reply for in-place zoom callbacks), and disable `streaming_mode`.
   */
  async complete(finalText?: string): Promise<CardKitV2Card> {
    this.clearPendingStreamTimer();
    if (finalText !== undefined) {
      this.currentText = finalText;
    }
    this.closed = true;

    const cleaned = stripRawDiffWalls(this.currentText);
    const foldable = cleaned.length > 0 && isMarkdownFoldable(cleaned);
    const resolvedLevel: TextFoldLevelNumber = foldable
      ? (this.activeFoldLevel ?? resolveDefaultCompletedFoldLevel(cleaned))
      : 1;
    this.activeFoldLevel = resolvedLevel;

    if (foldable) {
      this.foldRegistry.register({
        replyId: this.replyId,
        ...(this.cardId ? { cardId: this.cardId } : {}),
        ...(this.messageId ? { messageId: this.messageId } : {}),
        fullText: cleaned,
        toolSteps: [...this.toolSteps],
        activeLevel: resolvedLevel,
      });
    }

    const finalCard = buildStreamingReplyCard({
      phase: "completed",
      toolSteps: this.toolSteps,
      text: this.currentText,
      foldLevel: resolvedLevel,
      replyId: this.replyId,
      foldOptions: this.foldOptions,
    });

    await this.enqueueWrite(async () => {
      if (!this.cardId) {
        return;
      }
      // Turn off streaming_mode first so CardKit accepts the final structural card update cleanly.
      this.sequence += 1;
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
      if (settingsRes.code !== undefined && settingsRes.code !== 0) {
        throw new Error(
          `CardKit close streaming_mode failed: ${settingsRes.msg ?? String(settingsRes.code)}`,
        );
      }

      await this.pushFullCardUpdate(finalCard);
    });

    return finalCard;
  }

  /**
   * Handle a `STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL` callback directly on this session,
   * updating the card in-place both via callback response and (if active) CardKit update.
   */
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

    const nextLevel = normalizeTextFoldLevel(value.level, this.activeFoldLevel ?? 1);
    this.activeFoldLevel = nextLevel;

    const stored = this.foldRegistry.get(this.replyId);
    if (stored) {
      stored.activeLevel = nextLevel;
    }

    const updatedCard = buildStreamingReplyCard({
      phase: "completed",
      toolSteps: this.toolSteps,
      text: this.currentText,
      foldLevel: nextLevel,
      replyId: this.replyId,
      foldOptions: this.foldOptions,
    });

    if (this.cardId) {
      await this.enqueueWrite(async () => {
        await this.pushFullCardUpdate(updatedCard);
      });
    }

    return {
      card: {
        type: "raw",
        data: updatedCard,
      },
    };
  }

  private async pushFullCardUpdate(card: CardKitV2Card): Promise<void> {
    if (!this.cardId) {
      return;
    }
    this.sequence += 1;
    const res = await this.client.cardkit.v1.card.update({
      path: { card_id: this.cardId },
      data: {
        card: {
          type: "card_json",
          data: JSON.stringify(card),
        },
        sequence: this.sequence,
        uuid: `upd_${this.cardId}_${this.sequence}`,
      },
    });
    if (res.code !== undefined && res.code !== 0) {
      throw new Error(`CardKit full update failed: ${res.msg ?? String(res.code)}`);
    }
  }
}

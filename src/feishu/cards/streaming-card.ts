import type {
  CardKitV2Card,
  CardKitV2Element,
  FeishuSdkClient,
} from "../types.js";
import { assertValidCardV2Schema, escapeCardMarkdownText } from "./schema-guard.js";

export interface ConclusionFoldOptions {
  /** Maximum visible word count before folding detail into a `collapsible_panel`. Default: 55. */
  maxVisibleWords?: number;
  /** Maximum visible character count before folding detail into a `collapsible_panel`. Default: 300. */
  maxVisibleChars?: number;
  /** Maximum visible lines before folding detail. Default: 4. */
  maxVisibleLines?: number;
}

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
  foldOptions?: ConclusionFoldOptions;
}

const RAW_GIT_DIFF_FENCE_RE = /```(?:diff|patch)?\n(?:diff --git |--- a\/|\+\+\+ b\/|@@ -)[\s\S]*?```/g;
const RAW_UNFENCED_DIFF_LINE_RE = /^(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|--- a\/|\+\+\+ b\/|@@ -\d+)/m;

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

function countWords(text: string): number {
  const cjkChars = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const latinWords = text
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return latinWords + cjkChars;
}

function splitFirstConclusionSentence(paragraph: string, maxChars: number): {
  lead: string;
  rest: string;
} {
  // Match first sentence terminator followed by whitespace or end of string (handles `. `, `! `, `? `, `。`, `！`, `？`).
  const sentenceRegex = /^([\s\S]*?(?:[.!?](?=\s|$)|[。！？]))\s*([\s\S]*)$/;
  const match = sentenceRegex.exec(paragraph);
  if (match && match[1] && match[1].trim().length <= maxChars) {
    return {
      lead: match[1].trim(),
      rest: (match[2] ?? "").trim(),
    };
  }

  // Fallback deterministic prefix split at word boundary within `maxChars`.
  if (paragraph.length <= maxChars) {
    return { lead: paragraph.trim(), rest: "" };
  }
  const slice = paragraph.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cutIndex = lastSpace > Math.floor(maxChars * 0.5) ? lastSpace : maxChars;
  return {
    lead: `${paragraph.slice(0, cutIndex).trim()}...`,
    rest: paragraph.slice(cutIndex).trim(),
  };
}

/**
 * Deterministic conclusion-first reply folder (zero secondary LLM).
 * Keeps the leading conclusion visible on one mobile screen and folds extended
 * reasoning, multi-paragraph context, or long listings inside a `collapsible_panel`.
 */
export function foldConclusionFirstReply(
  rawText: string,
  options: ConclusionFoldOptions = {},
): FoldedReplyResult {
  const maxVisibleWords = options.maxVisibleWords ?? 55;
  const maxVisibleChars = options.maxVisibleChars ?? 300;
  const maxVisibleLines = options.maxVisibleLines ?? 4;

  const cleaned = stripRawDiffWalls(rawText);
  if (!cleaned) {
    return { isFolded: false, visibleConclusion: "" };
  }

  const lines = cleaned.split("\n");
  const totalWords = countWords(cleaned);

  if (
    totalWords <= maxVisibleWords &&
    cleaned.length <= maxVisibleChars &&
    lines.length <= maxVisibleLines
  ) {
    return {
      isFolded: false,
      visibleConclusion: cleaned,
    };
  }

  const blocks = cleaned
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const firstBlock = blocks[0] ?? cleaned;
  const remainingBlocks = blocks.slice(1);

  const firstBlockWords = countWords(firstBlock);
  const firstBlockLines = firstBlock.split("\n").length;

  if (
    firstBlockWords <= maxVisibleWords &&
    firstBlock.length <= maxVisibleChars &&
    firstBlockLines <= maxVisibleLines &&
    remainingBlocks.length > 0
  ) {
    return {
      isFolded: true,
      visibleConclusion: firstBlock,
      foldedDetails: remainingBlocks.join("\n\n"),
    };
  }

  const { lead, rest } = splitFirstConclusionSentence(firstBlock, maxVisibleChars);
  const detailParts = [rest, ...remainingBlocks].filter((part) => part.length > 0);

  if (detailParts.length === 0) {
    return {
      isFolded: false,
      visibleConclusion: lead,
    };
  }

  return {
    isFolded: true,
    visibleConclusion: lead,
    foldedDetails: detailParts.join("\n\n"),
  };
}

function summarizeCardPreview(text: string, fallback: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return fallback;
  }
  return singleLine.length <= 60 ? singleLine : `${singleLine.slice(0, 57)}...`;
}

/**
 * Build a CardKit JSON 2.0 (`"schema": "2.0"`) streaming reply card.
 * - During `phase === "streaming"`: `streaming_mode: true`, live tool/thinking header expanded.
 * - On `phase === "completed"`: `streaming_mode: false`, thinking header auto-collapsed (`expanded: false`),
 *   leading conclusion visible, and verbose detail tucked inside an expandable `collapsible_panel`.
 */
export function buildStreamingReplyCard(state: StreamingReplyCardState): CardKitV2Card {
  const isStreaming = state.phase === "streaming";
  const toolSteps = state.toolSteps ?? [];
  const hasThinkingHeader = toolSteps.length > 0 || Boolean(state.currentStatus?.trim());

  const elements: CardKitV2Element[] = [];

  if (hasThinkingHeader) {
    const headerTitle = isStreaming
      ? state.currentStatus?.trim() || toolSteps[toolSteps.length - 1] || "Working..."
      : `Completed ${toolSteps.length} ${toolSteps.length === 1 ? "step" : "steps"}`;

    const stepLines =
      toolSteps.length > 0
        ? toolSteps.map((step, idx) => `${idx + 1}. ${escapeCardMarkdownText(step)}`).join("\n")
        : escapeCardMarkdownText(state.currentStatus?.trim() ?? "Processing...");

    elements.push({
      tag: "collapsible_panel",
      element_id: "thinking_panel",
      expanded: isStreaming,
      header: {
        title: {
          tag: "plain_text",
          content: headerTitle,
        },
      },
      elements: [
        {
          tag: "markdown",
          element_id: "thinking_steps",
          text_size: "notation",
          content: stepLines,
        },
      ],
    });
  }

  if (isStreaming) {
    const liveBody = stripRawDiffWalls(state.text);
    elements.push({
      tag: "markdown",
      element_id: "reply_content",
      content: liveBody || " ",
    });
  } else {
    const folded = foldConclusionFirstReply(state.text, state.foldOptions);
    elements.push({
      tag: "markdown",
      element_id: "reply_content",
      content: folded.visibleConclusion || "_(No content)_",
    });

    if (folded.isFolded && folded.foldedDetails) {
      elements.push({
        tag: "collapsible_panel",
        element_id: "details_panel",
        expanded: false,
        header: {
          title: {
            tag: "plain_text",
            content: "Supporting Details & Context",
          },
        },
        elements: [
          {
            tag: "markdown",
            element_id: "details_markdown",
            content: folded.foldedDetails,
          },
        ],
      });
    }
  }

  const summarySource = isStreaming
    ? state.currentStatus || state.text
    : foldConclusionFirstReply(state.text, state.foldOptions).visibleConclusion;

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      streaming_mode: isStreaming,
      summary: {
        content: summarizeCardPreview(
          summarySource ?? "",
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

export interface StreamingReplySessionStartParams {
  replyToMessageId?: string;
  chatId?: string;
  receiveOpenId?: string;
  initialStatus?: string;
  foldOptions?: ConclusionFoldOptions;
}

/**
 * Stateful CardKit 2.0 streaming reply controller over `@larksuiteoapi/node-sdk`.
 */
export class StreamingReplyCardSession {
  private readonly client: FeishuSdkClient;
  private cardId: string | null = null;
  private messageId: string | null = null;
  private threadId: string | null = null;
  private sequence = 1;
  private closed = false;
  private currentStatus?: string;
  private readonly toolSteps: string[] = [];
  private currentText = "";
  private foldOptions?: ConclusionFoldOptions;

  constructor(client: FeishuSdkClient) {
    this.client = client;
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

    this.foldOptions = params.foldOptions;
    if (params.initialStatus?.trim()) {
      this.currentStatus = params.initialStatus.trim();
      this.toolSteps.push(this.currentStatus);
    }

    const initialCard = buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      toolSteps: this.toolSteps,
      text: this.currentText,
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
        throw new Error(`Send streaming reply card failed: ${replyRes.msg ?? String(replyRes.code)}`);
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
   * Push a live tool/search/thinking status step to the card header while streaming.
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

    const updatedCard = buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      toolSteps: this.toolSteps,
      text: this.currentText,
      foldOptions: this.foldOptions,
    });
    await this.pushFullCardUpdate(updatedCard);
  }

  /**
   * Stream incremental reply text via CardKit typewriter element update.
   */
  async streamText(fullTextSoFar: string): Promise<void> {
    if (!this.cardId || this.closed) {
      return;
    }
    this.currentText = stripRawDiffWalls(fullTextSoFar);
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
  }

  /**
   * Finalize the turn: collapse the tool/thinking header, fold extended details into
   * a `collapsible_panel`, and turn off `streaming_mode`.
   */
  async complete(finalText?: string): Promise<CardKitV2Card> {
    if (finalText !== undefined) {
      this.currentText = finalText;
    }
    this.closed = true;

    const finalCard = buildStreamingReplyCard({
      phase: "completed",
      toolSteps: this.toolSteps,
      text: this.currentText,
      foldOptions: this.foldOptions,
    });

    if (this.cardId) {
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
    }

    return finalCard;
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

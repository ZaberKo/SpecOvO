import {
  StreamingReplyCardSession,
  defaultStreamingReplyFoldRegistry,
  type StreamingReplyFoldRegistry,
} from '../feishu/cards/index.js';
import {
  attachTurnEventObserver,
  type StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import type { FeishuSdkClient } from '../feishu/types.js';

const MAX_THREAD_TEXT_LENGTH = 4000;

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

export interface StreamOrchestratorTurnOptions<T extends { readonly replyText: string }> {
  readonly client: FeishuSdkClient;
  readonly replyToMessageId: string;
  readonly projectId: string;
  readonly canonicalThreadId: string;
  readonly initialStatus?: string;
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly onThreadAlias?: ThreadAliasRegistrar;
  readonly runTurn: (
    onToolStep: (stepDescription: string) => Promise<void>,
    onTextSnapshot: (fullTextSoFar: string) => void,
    onTurnEvent: StreamingTurnEventHandler,
  ) => Promise<T>;
}

function supportsStreamingCards(client: FeishuSdkClient): boolean {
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
 * `StreamingReplyCardSession` (`"schema": "2.0"`, `streaming_mode: true`), streaming
 * live tool/thinking steps in the header, binding any Feishu-assigned `thread_id`
 * back to `canonicalThreadId`, stripping raw diff walls, auto-collapsing the
 * thinking panel, and folding verbose detail into a conclusion-first `collapsible_panel`.
 */
export async function streamOrchestratorTurnInThread<
  T extends { readonly replyText: string },
>(options: StreamOrchestratorTurnOptions<T>): Promise<T> {
  const anchorId = options.replyToMessageId.trim();
  if (!anchorId || !supportsStreamingCards(options.client)) {
    const result = await options.runTurn(
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    if (anchorId && result.replyText.trim().length > 0) {
      await replyInThread(options.client, anchorId, result.replyText);
    }
    return result;
  }

  const foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
  const session = new StreamingReplyCardSession(options.client, { foldRegistry });
  const started = await session.start({
    replyToMessageId: anchorId,
    initialStatus: options.initialStatus ?? 'Thinking...',
    foldRegistry,
  });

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
  }

  const finalText = result.replyText.trim() || 'Completed.';
  if (!session.hasBlocks()) {
    await session.streamText(finalText);
  }
  await session.complete(finalText);
  return result;
}

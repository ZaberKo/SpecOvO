import type { FeishuSdkClient } from '../feishu/types.js';

const MAX_THREAD_TEXT_LENGTH = 4000;

function sanitizeThreadText(text: string): string {
  const cleaned = text.replace(/\0/g, '').trim();
  return cleaned.length > MAX_THREAD_TEXT_LENGTH
    ? `${cleaned.slice(0, MAX_THREAD_TEXT_LENGTH - 1)}…`
    : cleaned;
}

/**
 * Posts a plain-text reply inside the Feishu sub-thread anchored at `messageId`.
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

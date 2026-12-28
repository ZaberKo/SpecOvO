import type { CardKitV2Card, FeishuSdkClient } from "../types.js";
import {
  assertValidCardV2Schema,
  extractFeishuCardErrorInfo,
  isSequenceCollisionError,
} from "./schema-guard.js";

export const CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS = 1_700_000_000_000;
const CARDKIT_MAX_SAFE_REHYDRATE_SEQUENCE = 2_147_483_646;

const CARD_GONE_ERROR_CODES = new Set([
  404,
  230001, // invalid message/param
  230002, // message not found / recalled
  230011, // message withdrawn / deleted
  300309, // card_id not found / expired
  300310, // card cannot be updated / invalid card
  300312, // card expired
]);

const CARD_GONE_MSG_RE =
  /not[\s_-]*found|deleted|recalled|withdrawn|expired|invalid[\s_-]*card|card[\s_-]*(?:id)?[\s_-]*(?:not|does\s+not|no\s+longer|invalid|missing|gone)|message[\s_-]*(?:not|does\s+not|no\s+longer|deleted|recalled|withdrawn|gone)|does\s+not\s+exist|404/i;

interface OptionalPinSdkApi {
  pin?: {
    create?: (payload: { data: { message_id: string } }) => Promise<unknown>;
    delete?: (payload: { path: { message_id: string } }) => Promise<unknown>;
  };
}

interface OptionalMessageDeleteSdkApi {
  delete?: (payload: { path: { message_id: string } }) => Promise<unknown>;
}

/**
 * Computes a monotonically increasing CardKit 2.0 int32 baseline `sequence` when
 * rehydrating a pre-existing card across daemon restarts.
 */
export function computeRehydratedCardSequence(nowMs = Date.now()): number {
  return Math.min(
    CARDKIT_MAX_SAFE_REHYDRATE_SEQUENCE,
    Math.max(10, Math.floor((nowMs - CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS) / 1000)),
  );
}

/**
 * Classifies Feishu OpenAPI errors indicating a CardKit 2.0 entity or its host
 * IM message was deleted, recalled, withdrawn, or expired (never matching sequence collisions).
 */
export function isDeletedOrInvalidCardError(errorOrInfo: unknown): boolean {
  const info = extractFeishuCardErrorInfo(errorOrInfo);
  if (isSequenceCollisionError(info)) {
    return false;
  }
  if (info.code !== undefined && CARD_GONE_ERROR_CODES.has(info.code)) {
    return true;
  }
  return CARD_GONE_MSG_RE.test(info.msg);
}

/**
 * Creates a Feishu CardKit JSON 2.0 card entity via `cardkit.v1.card.create`
 * and returns its `cardId`.
 */
export async function createCardKitEntity(
  client: FeishuSdkClient,
  card: CardKitV2Card,
  cardLabel = "card",
): Promise<string> {
  const createRes = await client.cardkit.v1.card.create({
    data: {
      type: "card_json",
      data: JSON.stringify(card),
    },
  });
  if (createRes.code !== undefined && createRes.code !== 0) {
    throw new Error(
      `Failed to create ${cardLabel}: ${createRes.msg ?? String(createRes.code)}`,
    );
  }
  const cardId = createRes.data?.card_id?.trim();
  if (!cardId) {
    throw new Error(`CardKit create response missing card_id for ${cardLabel}`);
  }
  return cardId;
}

/**
 * Sends an already-created CardKit 2.0 `cardId` to a `chat_id` or `open_id` via `im.message.create`.
 */
export async function sendCardKitMessage(params: {
  readonly client: FeishuSdkClient;
  readonly receiveIdType: "open_id" | "chat_id";
  readonly receiveId: string;
  readonly cardId: string;
  readonly cardLabel?: string;
}): Promise<{ messageId: string; threadId?: string }> {
  const label = params.cardLabel ?? "card";
  const sendRes = (await params.client.im.message.create({
    params: { receive_id_type: params.receiveIdType },
    data: {
      receive_id: params.receiveId,
      msg_type: "interactive",
      content: JSON.stringify({
        type: "card",
        data: { card_id: params.cardId },
      }),
    },
  })) as {
    code?: number;
    msg?: string;
    data?: { message_id?: string; thread_id?: string };
  };
  if (sendRes.code !== undefined && sendRes.code !== 0) {
    throw new Error(
      `Failed to send ${label}: ${sendRes.msg ?? String(sendRes.code)}`,
    );
  }
  return {
    messageId: sendRes.data?.message_id ?? "",
    ...(sendRes.data?.thread_id ? { threadId: sendRes.data.thread_id } : {}),
  };
}

/**
 * Replies with an already-created CardKit 2.0 `cardId` via `im.message.reply`.
 */
export async function replyCardKitMessage(params: {
  readonly client: FeishuSdkClient;
  readonly replyToMessageId: string;
  readonly cardId: string;
  readonly replyInThread?: boolean;
  readonly cardLabel?: string;
}): Promise<{ messageId: string; threadId?: string }> {
  const label = params.cardLabel ?? "card";
  const replyRes = (await params.client.im.message.reply({
    path: { message_id: params.replyToMessageId },
    data: {
      msg_type: "interactive",
      reply_in_thread: params.replyInThread ?? true,
      content: JSON.stringify({
        type: "card",
        data: { card_id: params.cardId },
      }),
    },
  })) as {
    code?: number;
    msg?: string;
    data?: { message_id?: string; thread_id?: string };
  };
  if (replyRes.code !== undefined && replyRes.code !== 0) {
    throw new Error(
      `Failed to reply with ${label}: ${replyRes.msg ?? String(replyRes.code)}`,
    );
  }
  return {
    messageId: replyRes.data?.message_id ?? "",
    ...(replyRes.data?.thread_id ? { threadId: replyRes.data.thread_id } : {}),
  };
}

/**
 * Creates a CardKit 2.0 entity and sends it to `receiveId` (`open_id` or `chat_id`).
 */
export async function createAndSendCard(params: {
  readonly client: FeishuSdkClient;
  readonly receiveIdType: "open_id" | "chat_id";
  readonly receiveId: string;
  readonly card: CardKitV2Card;
  readonly cardLabel?: string;
}): Promise<{ cardId: string; messageId: string; threadId?: string }> {
  const cardId = await createCardKitEntity(params.client, params.card, params.cardLabel);
  const sent = await sendCardKitMessage({
    client: params.client,
    receiveIdType: params.receiveIdType,
    receiveId: params.receiveId,
    cardId,
    cardLabel: params.cardLabel,
  });
  return {
    cardId,
    ...sent,
  };
}

/**
 * Creates a CardKit 2.0 entity and replies to `replyToMessageId` (in-thread by default).
 */
export async function createAndReplyCard(params: {
  readonly client: FeishuSdkClient;
  readonly replyToMessageId: string;
  readonly card: CardKitV2Card;
  readonly replyInThread?: boolean;
  readonly cardLabel?: string;
}): Promise<{ cardId: string; messageId: string; threadId?: string }> {
  const cardId = await createCardKitEntity(params.client, params.card, params.cardLabel);
  const replied = await replyCardKitMessage({
    client: params.client,
    replyToMessageId: params.replyToMessageId,
    cardId,
    replyInThread: params.replyInThread,
    cardLabel: params.cardLabel,
  });
  return {
    cardId,
    ...replied,
  };
}

/**
 * Sends a per-user Feishu Ephemeral Card (`POST /open-apis/ephemeral/v1/send`)
 * inside a group chat so only `openId` sees it ("Only visible to you") without
 * posting a shared group message.
 */
export async function sendEphemeralCard(params: {
  readonly client: FeishuSdkClient;
  readonly chatId: string;
  readonly openId: string;
  readonly card: CardKitV2Card;
  readonly cardLabel?: string;
}): Promise<{ messageId: string }> {
  assertValidCardV2Schema(params.card);
  const label = params.cardLabel ?? "ephemeral card";
  if (typeof params.client.request !== "function") {
    throw new Error(`Feishu SDK client.request is required to send ${label}`);
  }
  const res = await params.client.request<{
    code?: number;
    msg?: string;
    data?: { message_id?: string };
  }>({
    method: "POST",
    url: "/open-apis/ephemeral/v1/send",
    data: {
      chat_id: params.chatId,
      open_id: params.openId,
      msg_type: "interactive",
      card: params.card,
    },
  });
  if (res && res.code !== undefined && res.code !== 0) {
    throw new Error(
      `Failed to send ${label}: ${res.msg ?? String(res.code)}`,
    );
  }
  return {
    messageId: res?.data?.message_id?.trim() ?? "",
  };
}

/**
 * Best-effort deletes a per-user Feishu Ephemeral Card via `POST /open-apis/ephemeral/v1/delete`.
 */
export async function tryDeleteEphemeralCard(
  client: FeishuSdkClient | undefined,
  messageId: string,
): Promise<boolean> {
  const cleanId = messageId.trim();
  if (!client || !cleanId || typeof client.request !== "function") {
    return false;
  }
  try {
    const res = await client.request<{ code?: number }>({
      method: "POST",
      url: "/open-apis/ephemeral/v1/delete",
      data: { message_id: cleanId },
    });
    return res?.code === undefined || res.code === 0;
  } catch {
    return false;
  }
}

/**
 * Best-effort deletes a Feishu message via `im.message.delete` (falling back to
 * `DELETE /open-apis/im/v1/messages/:id` when `im.message.delete` is absent).
 */
export async function tryDeleteMessage(
  client: FeishuSdkClient | undefined,
  messageId: string,
): Promise<boolean> {
  const cleanId = messageId.trim();
  if (!client || !cleanId) {
    return false;
  }
  try {
    const msgApi = client.im?.message as OptionalMessageDeleteSdkApi | undefined;
    if (typeof msgApi?.delete === "function") {
      await msgApi.delete({ path: { message_id: cleanId } });
      return true;
    }
    if (typeof client.request === "function") {
      await client.request({
        method: "DELETE",
        url: `/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}`,
      });
      return true;
    }
  } catch {
    // Degrade gracefully when delete is unsupported or message is already gone.
  }
  return false;
}

/**
 * Best-effort pins a Feishu message (`im.pin.create` or `POST /open-apis/im/v1/pins`),
 * performing an optional `GET /open-apis/im/v1/pins?chat_id=...` pre-check when `chatId` is supplied.
 */
export async function tryPinMessage(
  client: FeishuSdkClient | undefined,
  messageId: string,
  chatId?: string,
): Promise<boolean> {
  const cleanMessageId = messageId.trim();
  if (!client || !cleanMessageId) {
    return false;
  }

  const cleanChatId = chatId?.trim();
  if (cleanChatId && typeof client.request === "function") {
    try {
      const listRes = await client.request<{
        code?: number;
        data?: { items?: Array<{ message_id?: string }> };
      }>({
        method: "GET",
        url: "/open-apis/im/v1/pins",
        params: { chat_id: cleanChatId },
      });
      if (
        listRes &&
        (listRes.code === undefined || listRes.code === 0) &&
        Array.isArray(listRes.data?.items) &&
        listRes.data.items.some((item) => item?.message_id?.trim() === cleanMessageId)
      ) {
        return true;
      }
    } catch {
      // Proceed to pin creation if GET /pins is unsupported or lacks scope.
    }
  }

  try {
    const pinApi = (client.im as unknown as OptionalPinSdkApi | undefined)?.pin;
    if (typeof pinApi?.create === "function") {
      await pinApi.create({ data: { message_id: cleanMessageId } });
      return true;
    }
    if (typeof client.request === "function") {
      await client.request({
        method: "POST",
        url: "/open-apis/im/v1/pins",
        data: { message_id: cleanMessageId },
      });
      return true;
    }
  } catch {
    // Optional best-effort pin: group policy or app scopes may disallow pinning.
  }
  return false;
}

/**
 * Best-effort unpins a Feishu message (`im.pin.delete` or `DELETE /open-apis/im/v1/pins/:id`).
 */
export async function tryUnpinMessage(
  client: FeishuSdkClient | undefined,
  messageId: string,
): Promise<boolean> {
  const cleanId = messageId.trim();
  if (!client || !cleanId) {
    return false;
  }
  try {
    const pinApi = (client.im as unknown as OptionalPinSdkApi | undefined)?.pin;
    if (typeof pinApi?.delete === "function") {
      await pinApi.delete({ path: { message_id: cleanId } });
      return true;
    }
    if (typeof client.request === "function") {
      await client.request({
        method: "DELETE",
        url: `/open-apis/im/v1/pins/${encodeURIComponent(cleanId)}`,
      });
      return true;
    }
  } catch {
    // Optional best-effort unpin: swallow missing-scope / already-unpinned errors gracefully.
  }
  return false;
}

/**
 * Best-effort sets a group's sticky Top Notice banner (`put_top_notice`).
 * Returns `true` when accepted (`code === 0` or `undefined`), `false` otherwise.
 */
export async function tryPutTopNotice(
  client: FeishuSdkClient | undefined,
  chatId: string,
  messageId: string,
): Promise<boolean> {
  const cleanChatId = chatId.trim();
  const cleanMessageId = messageId.trim();
  if (!client || typeof client.request !== "function" || !cleanChatId || !cleanMessageId) {
    return false;
  }
  try {
    const res = await client.request<{ code?: number }>({
      method: "POST",
      url: `/open-apis/im/v1/chats/${encodeURIComponent(cleanChatId)}/top_notice/put_top_notice`,
      data: {
        chat_top_notice: [
          {
            action_type: "1",
            message_id: cleanMessageId,
          },
        ],
      },
    });
    return res?.code === undefined || res.code === 0;
  } catch {
    return false;
  }
}

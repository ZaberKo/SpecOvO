import type { FeishuSdkClient } from "../../types.js";
import {
  bumpSequenceAfterCollision,
  CARDKIT_MAX_INT32_SEQUENCE,
  escapeCardMarkdownText,
  extractFeishuCardErrorInfo,
  isSequenceCollisionError,
  updateCardKitWithSequenceRetry,
} from "../schema-guard.js";
import { buildStreamingReplyCard } from "./view.js";

/**
 * Seals a pre-crash zombie Feishu CardKit 2.0 streaming reply card found in
 * `run/active-streams.json` upon daemon startup:
 * 1. Best-effort disables `streaming_mode` via `cardkit.v1.card.settings` (with sequence-collision retry).
 * 2. Replaces `str_stop_row` (`[ Stop ]` button) in-place via `cardkit.v1.cardElement.update`
 *    when supported so all previously streamed blocks remain intact.
 * 3. Falls back to `updateCardKitWithSequenceRetry` pushing a clean sealed card if
 *    `cardElement.update` is unavailable or fails.
 */
export async function sealZombieStreamingCard(params: {
  readonly client: FeishuSdkClient;
  readonly cardId: string;
  readonly lastSequence?: number;
  readonly note?: string;
}): Promise<boolean> {
  const cardId = params.cardId.trim();
  if (!cardId) {
    return false;
  }
  const note = params.note?.trim() || "Interrupted by service restart";
  let seq = Math.min(
    CARDKIT_MAX_INT32_SEQUENCE - 8,
    Math.max(2, Math.floor(params.lastSequence ?? 1) + 50),
  );

  const settingsFn = params.client.cardkit?.v1?.card?.settings;
  if (typeof settingsFn === "function") {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const res = await settingsFn({
          path: { card_id: cardId },
          data: {
            settings: JSON.stringify({
              config: {
                streaming_mode: false,
                summary: { content: note },
              },
            }),
            sequence: seq,
            uuid: `zset_${cardId.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}_${seq}`,
          },
        });
        if (res.code === undefined || res.code === 0) {
          break;
        }
        const info = extractFeishuCardErrorInfo(res);
        if (attempt < 2 && isSequenceCollisionError(info)) {
          seq = bumpSequenceAfterCollision(seq, info.msg);
          continue;
        }
        break;
      } catch (err) {
        const info = extractFeishuCardErrorInfo(err);
        if (attempt < 2 && isSequenceCollisionError(info)) {
          seq = bumpSequenceAfterCollision(seq, info.msg);
          continue;
        }
        break;
      }
    }
  }

  const updateElementFn = (
    params.client.cardkit?.v1?.cardElement as
      | {
          update?: (payload: {
            path: { card_id: string; element_id: string };
            data: { element: string; sequence: number; uuid?: string };
          }) => Promise<{ code?: number; msg?: string }>;
        }
      | undefined
  )?.update;

  if (typeof updateElementFn === "function") {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (seq >= CARDKIT_MAX_INT32_SEQUENCE) {
        break;
      }
      seq = Math.min(CARDKIT_MAX_INT32_SEQUENCE, seq + 1);
      try {
        const res = await updateElementFn({
          path: { card_id: cardId, element_id: "str_stop_row" },
          data: {
            element: JSON.stringify({
              tag: "markdown",
              element_id: "str_stop_row",
              text_size: "notation",
              content: `*${escapeCardMarkdownText(note)}*`,
            }),
            sequence: seq,
            uuid: `zelm_${cardId.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}_${seq}`,
          },
        });
        if (res.code === undefined || res.code === 0) {
          return true;
        }
        const info = extractFeishuCardErrorInfo(res);
        if (attempt < 2 && isSequenceCollisionError(info)) {
          seq = bumpSequenceAfterCollision(seq, info.msg);
          continue;
        }
        break;
      } catch (err) {
        const info = extractFeishuCardErrorInfo(err);
        if (attempt < 2 && isSequenceCollisionError(info)) {
          seq = bumpSequenceAfterCollision(seq, info.msg);
          continue;
        }
        break;
      }
    }
  }

  const updateCardFn = params.client.cardkit?.v1?.card?.update;
  if (typeof updateCardFn !== "function") {
    return false;
  }

  try {
    const fallbackCard = buildStreamingReplyCard({
      phase: "completed",
      interrupted: true,
      streamingMode: false,
      text: `_${note}_`,
    });
    await updateCardKitWithSequenceRetry({
      client: params.client,
      cardId,
      card: fallbackCard,
      getSequence: () => seq,
      setSequence: (nextSeq) => {
        seq = nextSeq;
      },
      uuidPrefix: `zupd_${cardId.replace(/[^a-zA-Z0-9]/g, "").slice(-12)}`,
      errorContext: `Zombie streaming card seal failed for "${cardId}"`,
    });
    return true;
  } catch {
    return false;
  }
}

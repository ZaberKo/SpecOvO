import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  CardKitV2Behavior,
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  CardKitV2InteractiveContainer,
  CardKitV2NonFormElement,
  CardKitV2StandardIcon,
  CardKitV2TagColor,
  CardKitV2TextTag,
  FeishuSdkClient,
} from "../types.js";

export class CardSchemaViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardSchemaViolationError";
  }
}

const VALID_FEISHU_IMG_KEY_RE = /^img_v\d+_[A-Za-z0-9_-]+$/;

/**
 * Neutralizes Markdown image syntax `![alt](target)` inside CardKit 2.0 `{ tag: "markdown" }`
 * content whenever `target` is NOT a valid Feishu `img_v*` key (including inside fenced code
 * previews such as `write review-acceptance.md`), preventing Feishu CardKit server rejections
 * (`ErrMsg: card contains invalid image keys;`).
 */
export function neutralizeNonFeishuMarkdownImages(raw: string): string {
  if (!raw.includes("![")) {
    return raw;
  }
  return raw.replace(
    /!\[([^\]\r\n]*)\]\(([^)\r\n]*)\)/g,
    (full, _alt: string, rawTarget: string) => {
      const targetToken = rawTarget.trim().split(/\s+/)[0] ?? "";
      if (VALID_FEISHU_IMG_KEY_RE.test(targetToken)) {
        return full;
      }
      return `!\u200B${full.slice(1)}`;
    },
  );
}

/**
 * Escape untrusted plain text before interpolating into Feishu CardKit `markdown` blocks
 * so external input cannot inject HTML/CardKit tags (`<at>`, `<font>`, `<script>`, etc.).
 */
export function escapeCardMarkdownText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Finds the matching closing `tickCount`-backtick delimiter per CommonMark inline code rules
 * (ignoring runs of different backtick lengths). Returns `-1` when unclosed.
 */
export function findMatchingBacktickClose(
  raw: string,
  openIndex: number,
  tickCount: number,
): number {
  const delimiter = "`".repeat(tickCount);
  let searchFrom = openIndex + tickCount;
  while (searchFrom < raw.length) {
    const idx = raw.indexOf(delimiter, searchFrom);
    if (idx === -1) {
      return -1;
    }
    if (raw[idx - 1] !== "`" && raw[idx + tickCount] !== "`") {
      return idx;
    }
    searchFrom = idx + 1;
  }
  return -1;
}

/**
 * Escapes `<`, `>`, and `&` in prose outside inline backtick spans (`` `...` ``) and
 * fenced code blocks (` ```...``` `) so CardKit 2.0 never renders literal `&lt;` inside
 * code spans while untrusted prose still cannot inject `<at>`, `<font>`, or `<script>` tags.
 */
export function escapeCardMarkdownOutsideCode(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "`") {
      let ticks = 1;
      while (i + ticks < raw.length && raw[i + ticks] === "`") {
        ticks += 1;
      }
      const closeIdx = findMatchingBacktickClose(raw, i, ticks);
      if (closeIdx !== -1) {
        out += raw.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += "`".repeat(ticks);
      i += ticks;
      continue;
    }
    const ch = raw[i]!;
    if (ch === "&") {
      out += "&amp;";
    } else if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

/**
 * Validate external/Cloud-Doc URLs before embedding in CardKit markdown links or buttons.
 * Allows HTTPS URLs (and localhost/127.0.0.1 HTTP in local tests), rejecting `javascript:`, `data:`, etc.
 */
export function sanitizeCardUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const CARDKIT_ELEMENT_ID_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,19}$/;

/**
 * Feishu CardKit JSON 2.0 rejects cards exceeding 200 tagged nodes across the
 * serialized card tree (`code: 300305, ErrMsg: element exceeds the limit`),
 * including nested `plain_text` nodes inside `select_static.options`, labels,
 * placeholders, button text, `text_tag` pills, and header title/subtitle.
 */
export const MAX_CARDKIT_V2_TAG_NODES = 200;

export function countCardKitTagNodes(node: unknown): number {
  let count = 0;
  function walk(value: unknown): void {
    if (!value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
      }
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.tag === "string") {
      count += 1;
    }
    for (const child of Object.values(record)) {
      walk(child);
    }
  }
  walk(node);
  return count;
}

function validateElementId(value: unknown, path: string): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "string" || !CARDKIT_ELEMENT_ID_RE.test(value)) {
    throw new CardSchemaViolationError(
      `Invalid CardKit 2.0 element_id ${JSON.stringify(value)} at ${path}: must match ^[a-zA-Z][a-zA-Z0-9_]{0,19}$ (max 20 chars)`,
    );
  }
}

function hasSubmitButtonInElements(elements: unknown[]): boolean {
  for (const el of elements) {
    if (!el || typeof el !== "object") {
      continue;
    }
    const record = el as Record<string, unknown>;
    if (record.tag === "button" && record.form_action_type === "submit") {
      return true;
    }
    if (Array.isArray(record.elements) && hasSubmitButtonInElements(record.elements)) {
      return true;
    }
    if (Array.isArray(record.columns)) {
      for (const col of record.columns) {
        if (
          col &&
          typeof col === "object" &&
          Array.isArray((col as Record<string, unknown>).elements) &&
          hasSubmitButtonInElements((col as Record<string, unknown>).elements as unknown[])
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function inspectElementTree(
  elements: unknown[],
  ancestors: { insideCollapsiblePanel: boolean; insideForm: boolean },
  pathPrefix: string,
): void {
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    const currentPath = `${pathPrefix}[${i}]`;
    if (!el || typeof el !== "object") {
      throw new CardSchemaViolationError(`Invalid Card 2.0 element at ${currentPath}`);
    }
    const record = el as Record<string, unknown>;
    const tag = record.tag;
    if (typeof tag !== "string" || !tag.trim()) {
      throw new CardSchemaViolationError(`Missing element tag at ${currentPath}`);
    }
    validateElementId(record.element_id, currentPath);

    if (tag === "text_tag") {
      throw new CardSchemaViolationError(
        'Card 2.0 violation: standalone { tag: "text_tag" } is not supported inside body; use <text_tag color="...">...</text_tag> inside a markdown element.',
      );
    }

    if (tag === "form") {
      if (ancestors.insideCollapsiblePanel) {
        throw new CardSchemaViolationError(
          `Card 2.0 violation at ${currentPath}: "form" MUST NEVER be nested inside "collapsible_panel"`,
        );
      }
      if (ancestors.insideForm) {
        throw new CardSchemaViolationError(
          `Card 2.0 violation at ${currentPath}: "form" MUST NOT be nested inside another "form"`,
        );
      }
      if (!Array.isArray(record.elements)) {
        throw new CardSchemaViolationError(`Card 2.0 "form" at ${currentPath} requires elements[]`);
      }
      inspectElementTree(
        record.elements,
        { insideCollapsiblePanel: ancestors.insideCollapsiblePanel, insideForm: true },
        `${currentPath}.elements`,
      );
      if (!hasSubmitButtonInElements(record.elements)) {
        throw new CardSchemaViolationError(
          `Card 2.0 violation at ${currentPath}: "form" MUST contain at least one button with form_action_type="submit"`,
        );
      }
      continue;
    }

    if (tag === "collapsible_panel") {
      if (typeof record.expanded !== "boolean") {
        throw new CardSchemaViolationError(
          `Card 2.0 "collapsible_panel" at ${currentPath} requires boolean "expanded"`,
        );
      }
      if (!Array.isArray(record.elements)) {
        throw new CardSchemaViolationError(
          `Card 2.0 "collapsible_panel" at ${currentPath} requires elements[]`,
        );
      }
      inspectElementTree(
        record.elements,
        { insideCollapsiblePanel: true, insideForm: ancestors.insideForm },
        `${currentPath}.elements`,
      );
      continue;
    }

    if (tag === "interactive_container") {
      if (!Array.isArray(record.elements)) {
        throw new CardSchemaViolationError(
          `Card 2.0 "interactive_container" at ${currentPath} requires elements[]`,
        );
      }
      inspectElementTree(
        record.elements,
        ancestors,
        `${currentPath}.elements`,
      );
      continue;
    }

    if (tag === "column_set") {
      if (!Array.isArray(record.columns)) {
        throw new CardSchemaViolationError(
          `Card 2.0 "column_set" at ${currentPath} requires columns[]`,
        );
      }
      for (let c = 0; c < record.columns.length; c += 1) {
        const col = record.columns[c] as Record<string, unknown> | undefined;
        if (!col || col.tag !== "column" || !Array.isArray(col.elements)) {
          throw new CardSchemaViolationError(
            `Card 2.0 "column" at ${currentPath}.columns[${c}] requires tag="column" and elements[]`,
          );
        }
        inspectElementTree(col.elements, ancestors, `${currentPath}.columns[${c}].elements`);
      }
    }
  }
}

/**
 * Runtime structural assertion guaranteeing Feishu CardKit JSON 2.0 validity:
 * 1. `"schema": "2.0"`
 * 2. `config.update_multi` is never `false` (prohibited by CardKit v1 OpenAPI)
 * 3. `form` is NEVER nested inside `collapsible_panel` at any depth
 * 4. Every `element_id` strictly conforms to `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (<= 20 chars)
 * 5. Standalone `{ tag: "text_tag" }` is NEVER placed inside `body` (only valid in `header.text_tag_list`;
 *    body pills MUST use inline `<text_tag color='...'>...</text_tag>` inside a `markdown` element)
 * 6. Total tagged nodes across the card tree strictly `<= 200` (`MAX_CARDKIT_V2_TAG_NODES`).
 */
export function assertValidCardV2Schema(card: unknown): asserts card is CardKitV2Card {
  if (!card || typeof card !== "object") {
    throw new CardSchemaViolationError("Card payload must be an object");
  }
  const record = card as Record<string, unknown>;
  if (record.schema !== "2.0") {
    throw new CardSchemaViolationError(
      `CardKit payload must set schema="2.0" (got ${JSON.stringify(record.schema)})`,
    );
  }
  if (record.config && typeof record.config === "object") {
    const cfg = record.config as Record<string, unknown>;
    if (cfg.update_multi === false) {
      throw new CardSchemaViolationError(
        "CardKit JSON 2.0 entities do not permit config.update_multi=false",
      );
    }
  }
  if (record.header && typeof record.header === "object") {
    const header = record.header as Record<string, unknown>;
    if (header.text_tag_list !== undefined) {
      if (!Array.isArray(header.text_tag_list)) {
        throw new CardSchemaViolationError("Card 2.0 header.text_tag_list must be an array");
      }
      for (let i = 0; i < header.text_tag_list.length; i += 1) {
        const tagItem = header.text_tag_list[i] as Record<string, unknown> | undefined;
        if (!tagItem || tagItem.tag !== "text_tag") {
          throw new CardSchemaViolationError(
            `Card 2.0 header.text_tag_list[${i}] must have tag="text_tag"`,
          );
        }
        validateElementId(tagItem.element_id, `header.text_tag_list[${i}]`);
      }
    }
  }
  const body = record.body as Record<string, unknown> | undefined;
  assert.ok(body && Array.isArray(body.elements), "Card 2.0 payload requires body.elements[]");
  inspectElementTree(
    body.elements,
    { insideCollapsiblePanel: false, insideForm: false },
    "body.elements",
  );
  const totalTagNodes = countCardKitTagNodes(card);
  if (totalTagNodes > MAX_CARDKIT_V2_TAG_NODES) {
    throw new CardSchemaViolationError(
      `CardKit JSON 2.0 exceeds Feishu's ${MAX_CARDKIT_V2_TAG_NODES}-node limit (got ${totalTagNodes})`,
    );
  }
}

/**
 * Linear-grade CardKit JSON 2.0 rounded bordered `interactive_container` builder
 * adapting automatically to Feishu light/dark themes.
 */
export function buildLinearContainer(params: {
  readonly elementId?: string;
  readonly backgroundStyle?: string;
  readonly borderColor?: string;
  readonly cornerRadius?: string;
  readonly padding?: string;
  readonly verticalSpacing?: "small" | "medium" | "large" | string;
  readonly behaviors?: CardKitV2Behavior[];
  readonly elements: CardKitV2NonFormElement[];
}): CardKitV2InteractiveContainer {
  return {
    tag: "interactive_container",
    ...(params.elementId ? { element_id: params.elementId } : {}),
    width: "fill",
    height: "auto",
    background_style: params.backgroundStyle ?? "default",
    has_border: true,
    border_color: params.borderColor ?? "grey",
    corner_radius: params.cornerRadius ?? "8px",
    padding: params.padding ?? "10px 12px",
    vertical_spacing: params.verticalSpacing ?? "small",
    ...(params.behaviors ? { behaviors: params.behaviors } : {}),
    elements: params.elements,
  };
}

/**
 * Formats a Feishu CardKit JSON 2.0 inline `<text_tag>` pill for use inside a `markdown` element.
 * Feishu's production CardKit 2.0 server rejects standalone `{ tag: "text_tag" }` inside `body`
 * (`code=10002`), while natively rendering inline `<text_tag color='...'>...</text_tag>` in markdown.
 */
export function formatMarkdownTextTag(
  label: string,
  color: CardKitV2TagColor = "neutral",
): string {
  return `<text_tag color='${color}'>${escapeCardMarkdownText(label)}</text_tag>`;
}

/**
 * Low-saturation Linear-style CardKit JSON 2.0 `text_tag` pill.
 * @deprecated Valid ONLY inside `card.header.text_tag_list`. For body pills, use `formatMarkdownTextTag` inside a `markdown` element.
 */
export function buildTextTag(
  content: string,
  color: CardKitV2TagColor = "neutral",
  elementId?: string,
): CardKitV2TextTag {
  return {
    tag: "text_tag",
    ...(elementId ? { element_id: elementId } : {}),
    text: {
      tag: "plain_text",
      content,
    },
    color,
  };
}

/**
 * Crisp Feishu CardKit JSON 2.0 `standard_icon` (`ud_icon` token) helper.
 */
export function buildStandardIcon(
  token: string,
  options?: { color?: string; size?: string; elementId?: string },
): CardKitV2StandardIcon {
  return {
    tag: "standard_icon",
    ...(options?.elementId ? { element_id: options.elementId } : {}),
    token,
    ...(options?.size ? { size: options.size } : {}),
    ...(options?.color ? { color: options.color } : {}),
  };
}

/**
 * Shared styled CardKit JSON 2.0 `collapsible_panel` builder so every expandable
 * disclosure across SpecOvO cards renders with a clean border, subtle header fill,
 * and right-aligned rotating chevron (`down-small-ccm_outlined`) rather than bare text.
 */
export function buildStyledCollapsiblePanel(params: {
  readonly elementId: string;
  readonly title: string;
  readonly expanded: boolean;
  readonly elements: CardKitV2NonFormElement[];
}): CardKitV2CollapsiblePanel {
  return {
    tag: "collapsible_panel",
    element_id: params.elementId,
    expanded: params.expanded,
    padding: "8px 12px",
    vertical_spacing: "small",
    border: {
      color: "grey-300",
      corner_radius: "8px",
    },
    header: {
      title: {
        tag: "plain_text",
        content: params.title,
      },
      background_color: "grey-100",
      vertical_align: "center",
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        size: "14px 14px",
      },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: params.elements,
  };
}

export interface FeishuCardErrorInfo {
  readonly code?: number;
  readonly msg: string;
}

const CARDKIT_SEQUENCE_COLLISION_EPOCH_MS = 1_770_000_000_000;
export const CARDKIT_MAX_INT32_SEQUENCE = 2_147_483_647;
export const MAX_SAFE_CARDKIT_JSON_BYTES = 27_500;

/**
 * Normalizes either a returned Feishu OpenAPI response (`{ code, msg }`) or a
 * thrown SDK/Axios error into `{ code?, msg }` for consistent error classification.
 */
export function extractFeishuCardErrorInfo(errorOrRes: unknown): FeishuCardErrorInfo {
  if (errorOrRes && typeof errorOrRes === "object") {
    const obj = errorOrRes as {
      code?: unknown;
      msg?: unknown;
      message?: unknown;
      response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
    };
    const code =
      typeof obj.code === "number"
        ? obj.code
        : typeof obj.response?.data?.code === "number"
          ? obj.response.data.code
          : typeof obj.response?.status === "number"
            ? obj.response.status
            : undefined;
    const msg =
      typeof obj.msg === "string" && obj.msg.trim().length > 0
        ? obj.msg
        : typeof obj.response?.data?.msg === "string" && obj.response.data.msg.trim().length > 0
          ? obj.response.data.msg
          : typeof obj.message === "string"
            ? obj.message
            : "";
    return { ...(code !== undefined ? { code } : {}), msg };
  }
  return { msg: String(errorOrRes ?? "") };
}

/**
 * Detects Feishu CardKit 2.0 `sequence` comparison / ordering collisions from
 * either returned `{ code, msg }` payloads or thrown SDK/Axios errors.
 */
export function isSequenceCollisionError(errorOrInfo: unknown): boolean {
  const info = extractFeishuCardErrorInfo(errorOrInfo);
  if (info.code === 300301 || info.code === 300317 || info.code === 200810) {
    return true;
  }
  if (/\bsequence\b/i.test(info.msg)) {
    return true;
  }
  if (info.code === 300309) {
    // Some legacy/mock deleted-card fixtures reuse code 300309 with "not found"/"deleted"/"expired".
    return !/not[\s_-]*found|deleted|recalled|withdrawn|expired/i.test(info.msg);
  }
  return false;
}

/**
 * Computes a safely bumped CardKit 2.0 int32 `sequence` after a sequence-collision
 * rejection, parsing any server-reported expected sequence if present and advancing
 * ahead of both `failedSeq + 50` and a wall-clock-derived sequence floor.
 */
export function bumpSequenceAfterCollision(
  failedSeq: number,
  errorMsg: string,
  nowMs?: number,
): number {
  const match = /(?:previous|current|expected|last|server)[^0-9]*(\d+)/i.exec(errorMsg);
  const parsed = match ? Number.parseInt(match[1]!, 10) : 0;
  const wallSeq = Math.floor(
    ((nowMs ?? Date.now()) - CARDKIT_SEQUENCE_COLLISION_EPOCH_MS) / 100,
  );
  const candidate = Math.max(
    Number.isFinite(parsed) && parsed > 0 ? parsed + 1 : 0,
    failedSeq + 50,
    wallSeq,
  );
  return Math.min(CARDKIT_MAX_INT32_SEQUENCE, Math.max(failedSeq + 1, candidate));
}

export interface UpdateCardKitWithSequenceRetryParams {
  readonly client: FeishuSdkClient;
  readonly cardId: string;
  readonly card: CardKitV2Card;
  readonly getSequence: () => number;
  readonly setSequence: (nextSeq: number) => void;
  readonly uuidPrefix: string;
  readonly maxAttempts?: number;
  readonly now?: () => number;
  readonly errorContext?: string;
}

/**
 * Updates a Feishu CardKit 2.0 entity in-place with automatic retry (up to 3 attempts
 * by default) when Feishu rejects `sequence` due to server-side sequence advancement
 * (e.g., from `card.action.trigger` callback `{ card: { type: "raw" } }` responses).
 */
export async function updateCardKitWithSequenceRetry(
  params: UpdateCardKitWithSequenceRetryParams,
): Promise<{ sequence: number }> {
  const maxAttempts = Math.max(1, params.maxAttempts ?? 3);
  let seq = Math.min(
    CARDKIT_MAX_INT32_SEQUENCE,
    Math.max(1, Math.floor(params.getSequence())) + 1,
  );
  params.setSequence(seq);

  let lastInfo: FeishuCardErrorInfo = { msg: "unknown error" };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const uuid = `${params.uuidPrefix}_${seq}_${randomUUID().replace(/-/g, "").slice(0, 12)}`.slice(
      0,
      50,
    );
    try {
      const res = await params.client.cardkit.v1.card.update({
        path: { card_id: params.cardId },
        data: {
          card: {
            type: "card_json",
            data: JSON.stringify(params.card),
          },
          sequence: seq,
          uuid,
        },
      });
      if (res.code === undefined || res.code === 0) {
        return { sequence: seq };
      }
      lastInfo = extractFeishuCardErrorInfo(res);
    } catch (error) {
      lastInfo = extractFeishuCardErrorInfo(error);
    }

    if (attempt < maxAttempts && isSequenceCollisionError(lastInfo)) {
      seq = bumpSequenceAfterCollision(seq, lastInfo.msg, params.now?.());
      params.setSequence(seq);
      continue;
    }

    const prefix = params.errorContext ?? `Failed to update card "${params.cardId}"`;
    const err = new Error(`${prefix}: ${lastInfo.msg || String(lastInfo.code ?? "unknown error")}`);
    if (lastInfo.code !== undefined) {
      Object.assign(err, { code: lastInfo.code });
    }
    throw err;
  }

  const prefix = params.errorContext ?? `Failed to update card "${params.cardId}"`;
  const err = new Error(`${prefix}: ${lastInfo.msg || String(lastInfo.code ?? "unknown error")}`);
  if (lastInfo.code !== undefined) {
    Object.assign(err, { code: lastInfo.code });
  }
  throw err;
}

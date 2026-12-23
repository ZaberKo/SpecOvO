import assert from "node:assert/strict";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  CardKitV2NonFormElement,
} from "../types.js";

export class CardSchemaViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardSchemaViolationError";
  }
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
 * placeholders, button text, and header title/subtitle.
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
    if (record.element_id !== undefined) {
      if (
        typeof record.element_id !== "string" ||
        !CARDKIT_ELEMENT_ID_RE.test(record.element_id)
      ) {
        throw new CardSchemaViolationError(
          `Invalid CardKit 2.0 element_id ${JSON.stringify(record.element_id)} at ${currentPath}: must match ^[a-zA-Z][a-zA-Z0-9_]{0,19}$ (max 20 chars)`,
        );
      }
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
 * 3. `form` is NEVER nested inside `collapsible_panel` at any depth.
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
        'CardKit JSON 2.0 entities do not permit config.update_multi=false',
      );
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
    padding: "6px 10px",
    vertical_spacing: "small",
    border: {
      color: "grey-300",
      corner_radius: "6px",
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

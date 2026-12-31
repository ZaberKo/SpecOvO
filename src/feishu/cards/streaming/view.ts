import {
  boundSectionText,
  clipSingleLine,
  formatDuration,
  stripRawDiffWalls,
  stripShellHeredocsAndContinuations,
  type StreamingSubagentBlock,
  type StreamingTextBlock,
  type StreamingThinkingBlock,
  type StreamingToolBlock,
  type StreamingTurnBlock,
} from "../../../storage/turn-events.js";
import type {
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  CardKitV2Column,
  CardKitV2Element,
  CardKitV2NonFormElement,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  countCardKitTagNodes,
  escapeCardMarkdownOutsideCode,
  escapeCardMarkdownText,
  neutralizeNonFeishuMarkdownImages,
} from "../schema-guard.js";
import type { TextFoldLevelNumber } from "../textfold.js";

export const STREAMING_CARD_ACTIONS = {
  SET_FOLD_LEVEL: "stream.fold",
  STOP: "stream.stop",
} as const;

export const STREAMING_ZOOM_LEVELS = [
  { level: 5 as TextFoldLevelNumber, label: "Gist", elementId: "tf_lv_gist" },
  { level: 3 as TextFoldLevelNumber, label: "Points", elementId: "tf_lv_pts" },
  { level: 2 as TextFoldLevelNumber, label: "Brief", elementId: "tf_lv_brf" },
  { level: 1 as TextFoldLevelNumber, label: "Full", elementId: "tf_lv_full" },
] as const;

export interface StreamingReplyCardState {
  phase: "streaming" | "completed";
  currentStatus?: string;
  /** Ordered chronological `pi`-style execution timeline blocks (`Thinking` / `Tool` / `Subagent` / `Text`). */
  blocks?: readonly StreamingTurnBlock[];
  /** Legacy step descriptions kept for backward compatibility when `blocks` is omitted. */
  toolSteps?: string[];
  text: string;
  /**
   * Controls whether `Thinking` and `Tool` execution panels are rendered (`true`, default)
   * or hidden behind an animated spinning waiting bar (`false`) while preserving
   * conversational text and `Subagent` `prompt`/`summary` dialogue.
   */
  showActivity?: boolean;
  /** Optional uploaded Feishu `img_key` for the animated transparent circular spinner GIF. */
  spinnerImgKey?: string;
  /** Optional callback payload enabling the running `[ Stop ]` interrupt button while `phase === "streaming"`. */
  stopActionPayload?: Record<string, unknown>;
  /** Marks a card finalized via user `[ Stop ]` interruption. */
  interrupted?: boolean;
  /**
   * Override for `card.config.streaming_mode` (defaults to `phase === "streaming"`).
   * Used when falling back to `card.update` after Feishu's ~10-minute streaming channel timeout.
   */
  streamingMode?: boolean;
  /** @deprecated Zoom bar removed from conversational chat replies; kept optional for compatibility. */
  foldLevel?: TextFoldLevelNumber;
  /** Stable identifier carried for compatibility with existing callers. */
  replyId?: string;
}

const DEFAULT_EARLIER_STEPS_LOG_CHARS = 3200;
export const CARD_COALESCE_TAG_THRESHOLD = 185;
/**
 * Feishu CardKit JSON 2.0 rejects serialized card payloads exceeding `30 KB`
 * (`30,720` bytes, error `200860: card over max size;`). Keeping total serialized
 * card bytes `<= 27,000` leaves > 3.7 KB safety headroom for outer config & metadata.
 */
export const CARD_COALESCE_BYTE_THRESHOLD = 27_000;
const VALID_STREAM_ELEMENT_ID_RE = /^(?:thk|tl|txt)_[0-9]+$/;
const VALID_SUBAGENT_PANEL_ID_RE = /^sa_[0-9]+$/;
const VALID_SUBAGENT_CHILD_THK_ID_RE = /^sa_thk_([0-9]+)$/;
const VALID_SUBAGENT_CHILD_TL_ID_RE = /^sa_tl_([0-9]+)$/;

function summarizeCardPreview(text: string, fallback: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return fallback;
  }
  return singleLine.length <= 60 ? singleLine : `${singleLine.slice(0, 57)}...`;
}

function boundSectionTextByUtf8JsonBytes(
  raw: string,
  maxJsonBytes: number,
  transform: (text: string) => string = (text) => text,
): string {
  const full = transform(raw);
  if (Buffer.byteLength(JSON.stringify(full), "utf8") <= maxJsonBytes) {
    return full;
  }
  if (maxJsonBytes <= 16) {
    return "…";
  }
  let lo = 1;
  let hi = raw.length;
  let best = "…";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = transform(boundSectionText(raw, mid));
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function formatBoundedCardField(
  raw: string,
  maxFieldUtf8Bytes: number | undefined,
  transform: (text: string) => string,
): string {
  if (maxFieldUtf8Bytes === undefined) {
    return transform(raw);
  }
  return boundSectionTextByUtf8JsonBytes(raw, maxFieldUtf8Bytes, transform);
}

function buildTraceCollapsiblePanel(params: {
  readonly panelElementId: string;
  readonly title: string;
  readonly expanded: boolean;
  readonly borderColor?: string;
  readonly cornerRadius?: string;
  readonly headerBackgroundColor?: string;
  readonly padding?: string;
  readonly elements: CardKitV2NonFormElement[];
}): CardKitV2CollapsiblePanel {
  return {
    tag: "collapsible_panel",
    element_id: params.panelElementId,
    expanded: params.expanded,
    padding: params.padding ?? "8px 12px",
    vertical_spacing: "small",
    border: {
      color: params.borderColor ?? "grey",
      corner_radius: params.cornerRadius ?? "6px",
    },
    header: {
      title: {
        tag: "plain_text",
        content: params.title,
      },
      background_color: params.headerBackgroundColor ?? "grey",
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

function formatThinkingHeader(block: StreamingThinkingBlock): string {
  if (block.status === "streaming") {
    return "Thinking…";
  }
  const dur = formatDuration(block.durationMs);
  return dur ? `Thought · ${dur}` : "Thought";
}

function formatSubagentHeader(block: StreamingSubagentBlock): {
  readonly title: string;
  readonly borderColor: string;
  readonly headerBackgroundColor: string;
} {
  const subLabel = block.subagentId.trim()
    ? `Subagent ${block.subagentId.trim()}`
    : "Subagent";
  const titleDesc = clipSingleLine(block.description.trim() || "Subagent", 48);
  const dur = formatDuration(block.durationMs);
  const durSuffix = dur ? ` · ${dur}` : "";

  if (block.status === "running") {
    return {
      title: `● ${subLabel} · ${titleDesc} · Running…`,
      borderColor: "indigo",
      headerBackgroundColor: "indigo-50",
    };
  }
  if (block.status === "done") {
    return {
      title: `✓ ${subLabel} · ${titleDesc}${durSuffix}`,
      borderColor: "grey",
      headerBackgroundColor: "grey",
    };
  }
  if (block.status === "interrupted") {
    return {
      title: `■ ${subLabel} · ${titleDesc} · Stopped`,
      borderColor: "grey-300",
      headerBackgroundColor: "grey-100",
    };
  }
  return {
    title: `✕ ${subLabel} · ${titleDesc}${durSuffix}`,
    borderColor: "red",
    headerBackgroundColor: "red-50",
  };
}

export function resolveChildThinkingMarkdownId(panelId: string): string {
  const match = VALID_SUBAGENT_CHILD_THK_ID_RE.exec(panelId);
  if (match?.[1]) {
    return `sa_tm_${match[1]}`;
  }
  return `sa_tm_${panelId.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "0"}`;
}

export function resolveChildToolMarkdownId(panelId: string): string {
  const match = VALID_SUBAGENT_CHILD_TL_ID_RE.exec(panelId);
  if (match?.[1]) {
    return `sa_lm_${match[1]}`;
  }
  return `sa_lm_${panelId.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "0"}`;
}

interface RenderIdAllocator {
  readonly usedIds: Set<string>;
  rootCounter: number;
  subagentCounter: number;
  childCounter: number;
}

function claimUniqueId(
  alloc: RenderIdAllocator,
  preferred: string | undefined,
  prefix: string,
  nextSeq: () => number,
): string {
  if (preferred && !alloc.usedIds.has(preferred)) {
    alloc.usedIds.add(preferred);
    return preferred;
  }
  while (true) {
    const candidate = `${prefix}_${nextSeq()}`;
    if (!alloc.usedIds.has(candidate)) {
      alloc.usedIds.add(candidate);
      return candidate;
    }
  }
}

type CoalesceableStepBlock =
  | StreamingThinkingBlock
  | StreamingToolBlock
  | StreamingSubagentBlock
  | StreamingTextBlock;

/**
 * Reusable collapsed-by-default (`expanded: false`) 1-line `collapsible_panel`
 * (`Earlier steps (N)`) shared across both root `Orchestrator` and child `Subagent`
 * levels so folded progress takes a single row identical to `Thought` and `Tool` bars.
 */
function buildEarlierStepsPanel(params: {
  readonly panelElementId: string;
  readonly markdownElementId: string;
  readonly steps: readonly CoalesceableStepBlock[];
  readonly maxLogChars: number;
}): CardKitV2CollapsiblePanel {
  let content: string;
  if (params.maxLogChars <= 0) {
    content = "_(Earlier steps omitted to fit Feishu card size limit.)_";
  } else {
    const lines: string[] = [];
    for (const step of params.steps) {
      if (step.kind === "thinking") {
        const header = formatThinkingHeader(step);
        const preview = clipSingleLine(step.content, 90);
        lines.push(
          preview
            ? `- ${escapeCardMarkdownText(header)} — ${escapeCardMarkdownText(preview)}`
            : `- ${escapeCardMarkdownText(header)}`,
        );
      } else if (step.kind === "tool") {
        lines.push(`- ${escapeCardMarkdownText(step.title)}`);
      } else if (step.kind === "subagent") {
        const { title } = formatSubagentHeader(step);
        const summaryPreview = step.summary
          ? clipSingleLine(stripRawDiffWalls(step.summary), 90)
          : "";
        lines.push(
          summaryPreview
            ? `- ${escapeCardMarkdownText(title)} — ${escapeCardMarkdownText(summaryPreview)}`
            : `- ${escapeCardMarkdownText(title)}`,
        );
      } else {
        const textPreview = clipSingleLine(stripRawDiffWalls(step.content), 90);
        if (textPreview) {
          lines.push(`- ${escapeCardMarkdownText(textPreview)}`);
        }
      }
    }
    const joined = lines.join("\n");
    content = neutralizeNonFeishuMarkdownImages(
      boundSectionText(joined, params.maxLogChars),
    );
  }

  return buildTraceCollapsiblePanel({
    panelElementId: params.panelElementId,
    title: `Earlier steps (${params.steps.length})`,
    expanded: false,
    padding: "4px 10px",
    elements: [
      {
        tag: "markdown",
        element_id: params.markdownElementId,
        text_size: "notation",
        content: content || " ",
      },
    ],
  });
}

function buildSpinnerVisualElement(params: {
  readonly elementId: string;
  readonly spinnerImgKey?: string;
}): CardKitV2NonFormElement {
  const cleanKey = params.spinnerImgKey?.trim();
  if (cleanKey) {
    return {
      tag: "img",
      element_id: params.elementId,
      img_key: cleanKey,
      transparent: true,
      scale_type: "crop_center",
      size: "16px 16px",
      preview: false,
    };
  }
  return {
    tag: "markdown",
    element_id: params.elementId,
    text_size: "notation",
    text_align: "center",
    content: "<font color='blue'>⋯</font>",
  };
}

function buildStopButtonElement(
  stopActionPayload: Record<string, unknown>,
): CardKitV2Button {
  return {
    tag: "button",
    element_id: "str_stop_btn",
    type: "default",
    size: "tiny",
    text: {
      tag: "plain_text",
      content: "Stop",
    },
    behaviors: [
      {
        type: "callback",
        value: {
          ...stopActionPayload,
          action: STREAMING_CARD_ACTIONS.STOP,
        },
      },
    ],
  };
}

export const MAX_COMPACT_RECENT_STEPS = 4;

const COMPACT_PROSE_FLAG_RE =
  /\s+(?:--(?:note|message|summary|title|reason|prompt|body|description)(?:=|\s+)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|\S+)|-m\s+(?:"[^"]*(?:"|$)|'[^']*(?:'|$)))/g;

function splitUnquotedShellChain(cmd: string): string[] {
  const segments: string[] = [];
  let buf = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      buf += ch;
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        buf += cmd[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "&" && cmd[i + 1] === "&") {
      if (buf.trim()) {
        segments.push(buf.trim());
      }
      buf = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (buf.trim()) {
        segments.push(buf.trim());
      }
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) {
    segments.push(buf.trim());
  }
  return segments;
}

function isTrivialSetupShellSegment(seg: string): boolean {
  return (
    /^cd(?:\s+\S+)?$/.test(seg) ||
    seg === "pwd" ||
    seg === "true" ||
    seg === ":" ||
    /^set\s+-[A-Za-z-]+/.test(seg) ||
    /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)$/.test(seg) ||
    /^[A-Za-z_][A-Za-z0-9_]*=\$\(cat\b/.test(seg)
  );
}

function collapseLongShellQuotes(
  seg: string,
  maxQuotedInnerChars = 22,
): string {
  let out = "";
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let inner = "";
      let j = i + 1;
      let closed = false;
      while (j < seg.length) {
        const c = seg[j]!;
        if (c === "\\" && quote === '"' && j + 1 < seg.length) {
          inner += c + seg[j + 1]!;
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          j += 1;
          break;
        }
        inner += c;
        j += 1;
      }
      if (!closed) {
        out += inner.length >= 12 ? `${quote}…${quote}` : `${quote}${inner}`;
      } else if (inner.length > maxQuotedInnerChars) {
        out += `${quote}…${quote}`;
      } else {
        out += `${quote}${inner}${quote}`;
      }
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractSubstantiveShellSegments(raw: string): string[] {
  const heredocStripped = stripShellHeredocsAndContinuations(raw)
    .replace(/\s+/g, " ")
    .trim();
  if (!heredocStripped) {
    return [];
  }
  const allSegments = splitUnquotedShellChain(heredocStripped);
  const nonTrivial = allSegments.filter((seg) => !isTrivialSetupShellSegment(seg));
  const chosen = nonTrivial.length > 0 ? nonTrivial : allSegments;

  return chosen
    .map((seg) =>
      seg
        .replace(/\s+(?:2>&1|[12]?>\/dev\/null)\b/g, "")
        .replace(COMPACT_PROSE_FLAG_RE, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
}

function formatFallbackShellSegment(seg: string): string {
  return collapseLongShellQuotes(
    seg.replace(
      /^(herdr\s+send\s+\S+)\s+(?:"[^"]*(?:"|$)|'[^']*(?:'|$)).*$/,
      "$1",
    ),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function withActiveEllipsis(text: string): string {
  return `${text.replace(/(?:…|\.{3})+$/u, "")}…`;
}

function escapeCompactPlainText(raw: string): string {
  return escapeCardMarkdownText(raw.replace(/`/g, "'"));
}

function compactActionFilePath(raw: string, maxChars = 32): string {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (trimmed.length <= maxChars || !trimmed.includes("/")) {
    return trimmed;
  }
  const rangeMatch = /^(.*?)(:\d+(?:-\d+|\+)?)$/.exec(trimmed);
  const pathPart = rangeMatch ? rangeMatch[1]! : trimmed;
  const rangeSuffix = rangeMatch ? rangeMatch[2]! : "";
  const parts = pathPart.split("/").filter(Boolean);
  if (parts.length <= 2) {
    return trimmed;
  }
  const budget = Math.max(16, maxChars - rangeSuffix.length);
  const first = parts[0]!;
  const lastTwo = `${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`;
  const candidateTwo = `${first}/…/${lastTwo}`;
  if (candidateTwo.length <= budget) {
    return `${candidateTwo}${rangeSuffix}`;
  }
  const lastOne = parts[parts.length - 1]!;
  const candidateOne = `${first}/…/${lastOne}`;
  if (candidateOne.length <= budget) {
    return `${candidateOne}${rangeSuffix}`;
  }
  return `…/${lastOne}${rangeSuffix}`;
}
function sanitizeCompactPlainArg(raw: string, maxChars = 52): string {
  const singleLine = raw.replace(/\s+/g, " ").replace(/`/g, "'").trim();
  return escapeCompactPlainText(clipSingleLine(singleLine, maxChars));
}

function capitalizeWord(word: string): string {
  return word ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word;
}

const SPECOVO_BOT_START_VALUE_FLAGS = new Set([
  "--base",
  "-b",
  "--workflow",
  "--project",
]);

function extractFirstPositionalFromTokens(
  tokens: readonly string[],
  flagsWithValue: ReadonlySet<string>,
): string {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.startsWith("-")) {
      if (!tok.includes("=") && flagsWithValue.has(tok)) {
        i += 1;
      }
      continue;
    }
    return tok;
  }
  return "";
}

function tokenizeShellWords(seg: string): string[] {
  const tokens: string[] = [];
  let buf = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        buf += seg[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      continue;
    }
    buf += ch;
  }
  if (buf) {
    tokens.push(buf);
  }
  return tokens;
}

const HERDR_GLOBAL_VALUE_FLAGS = new Set(["--session", "-s", "--config", "-c"]);

function parseSemanticShellSegment(
  seg: string,
  rawFullCmd: string,
  mode: "history" | "active",
): { readonly priority: number; readonly phrase: string } | undefined {
  const tokens = tokenizeShellWords(seg);
  const binBase = tokens[0]?.split("/").at(-1) ?? "";

  if (binBase === "specovo-bot") {
    const sub = tokens[1] ?? "";
    const restTokens = tokens.slice(2);
    if (sub === "stage") {
      const stageToken = extractFirstPositionalFromTokens(
        restTokens,
        new Set(["--workflow", "--project", "--note"]),
      );
      const stageLabel = stageToken ? capitalizeWord(stageToken) : "Next";
      return {
        priority: 100,
        phrase:
          mode === "active"
            ? withActiveEllipsis(
                `Switching stage → ${sanitizeCompactPlainArg(stageLabel, 20)}`,
              )
            : `Switch stage → ${sanitizeCompactPlainArg(stageLabel, 20)}`,
      };
    }
    if (sub === "start") {
      const slugToken = extractFirstPositionalFromTokens(
        restTokens,
        SPECOVO_BOT_START_VALUE_FLAGS,
      );
      const suffix = slugToken ? ` ${sanitizeCompactPlainArg(slugToken, 40)}` : "";
      return {
        priority: 100,
        phrase:
          mode === "active"
            ? withActiveEllipsis(`Starting workflow${suffix}`)
            : `Start workflow${suffix}`,
      };
    }
    if (sub === "card") {
      const cardKind = extractFirstPositionalFromTokens(
        restTokens,
        new Set(["--workflow", "--project", "--phase", "--file"]),
      );
      if (cardKind === "approval") {
        return {
          priority: 100,
          phrase:
            mode === "active" ? "Sending approval card…" : "Send approval card",
        };
      }
      const kindLabel = cardKind ? `${sanitizeCompactPlainArg(cardKind, 16)} ` : "";
      return {
        priority: 100,
        phrase:
          mode === "active"
            ? withActiveEllipsis(`Updating ${kindLabel}card`)
            : `Update ${kindLabel}card`,
      };
    }
    if (sub === "finish") {
      if (restTokens.includes("--abandon")) {
        return {
          priority: 100,
          phrase: mode === "active" ? "Abandoning workflow…" : "Abandon workflow",
        };
      }
      if (restTokens.includes("--no-merge")) {
        return {
          priority: 100,
          phrase:
            mode === "active"
              ? "Finishing workflow…"
              : "Finish workflow (keep branch)",
        };
      }
      return {
        priority: 100,
        phrase: mode === "active" ? "Finishing workflow…" : "Finish workflow",
      };
    }
    if (sub === "status") {
      return {
        priority: 55,
        phrase:
          mode === "active"
            ? "Checking workflow status…"
            : "Check workflow status",
      };
    }
  }

  if (binBase === "herdr" || binBase === "hc") {
    let idx = 1;
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      const flag = tokens[idx]!;
      if (!flag.includes("=") && HERDR_GLOBAL_VALUE_FLAGS.has(flag)) {
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const domain = tokens[idx] ?? "";
    const sub = tokens[idx + 1] ?? "";
    const actor =
      /reviewer/i.test(seg) ||
      (!/coder/i.test(seg) &&
        /reviewer|spec-verify|__specovo_reviewer__/i.test(rawFullCmd))
        ? "Reviewer"
        : "Coder";

    if (
      (domain === "agent" && sub === "prompt") ||
      (domain === "pane" && sub === "send-text") ||
      domain === "send"
    ) {
      return {
        priority: 90,
        phrase:
          mode === "active"
            ? `Dispatching to ${actor}…`
            : `Dispatch to ${actor}`,
      };
    }
    if ((domain === "agent" && sub === "wait") || domain === "wait") {
      return {
        priority: 85,
        phrase:
          mode === "active"
            ? `Waiting for ${actor}…`
            : `${actor} turn completed`,
      };
    }
    if (domain === "agent" && sub === "start") {
      return {
        priority: 80,
        phrase: mode === "active" ? `Starting ${actor}…` : `Start ${actor}`,
      };
    }
    if (domain === "tab" && sub === "create") {
      return {
        priority: 75,
        phrase:
          mode === "active" ? "Opening Reviewer tab…" : "Open Reviewer tab",
      };
    }
    if (domain === "tab" && sub === "close") {
      return {
        priority: 75,
        phrase:
          mode === "active" ? "Closing Reviewer tab…" : "Close Reviewer tab",
      };
    }
    if (
      ((domain === "agent" || domain === "pane") && sub === "read") ||
      domain === "read"
    ) {
      return {
        priority: 70,
        phrase:
          mode === "active"
            ? `Reading ${actor} output…`
            : `Read ${actor} output`,
      };
    }
    if ((domain === "agent" || domain === "pane") && sub === "send-keys") {
      return {
        priority: 68,
        phrase:
          mode === "active"
            ? `Sending input to ${actor}…`
            : `Send input to ${actor}`,
      };
    }
    if (
      domain === "status" ||
      sub === "list" ||
      sub === "get" ||
      sub === "status"
    ) {
      return {
        priority: 50,
        phrase:
          mode === "active"
            ? "Checking Herdr workspace…"
            : "Check Herdr workspace",
      };
    }
  }

  if (binBase === "lark-cli") {
    const domain = tokens[1] ?? "";
    if (domain === "docs" || domain === "doc") {
      return {
        priority: 65,
        phrase: mode === "active" ? "Reading Feishu doc…" : "Read Feishu doc",
      };
    }
    if (domain === "wiki") {
      return {
        priority: 65,
        phrase:
          mode === "active" ? "Reading Feishu wiki…" : "Read Feishu wiki",
      };
    }
    if (domain === "im") {
      return {
        priority: 65,
        phrase:
          mode === "active"
            ? "Reading Feishu messages…"
            : "Read Feishu messages",
      };
    }
    return {
      priority: 65,
      phrase: mode === "active" ? "Querying Feishu…" : "Query Feishu",
    };
  }

  return undefined;
}

function formatSemanticBashAction(
  rawCmd: string,
  mode: "history" | "active",
): string {
  const rawSegments = extractSubstantiveShellSegments(rawCmd);
  let bestMatch: { readonly priority: number; readonly phrase: string } | undefined;
  for (const seg of rawSegments) {
    const parsed = parseSemanticShellSegment(seg, rawCmd, mode);
    if (parsed && (!bestMatch || parsed.priority >= bestMatch.priority)) {
      bestMatch = parsed;
    }
  }
  if (bestMatch) {
    return bestMatch.phrase;
  }

  const fallbackSegments = rawSegments
    .map(formatFallbackShellSegment)
    .filter(Boolean);
  const summary = clipSingleLine(fallbackSegments.join(", "), 52);
  if (!summary) {
    return mode === "active" ? "Running command…" : "Run command";
  }
  const safeSummary = escapeCompactPlainText(summary);
  return mode === "active"
    ? withActiveEllipsis(`Running ${safeSummary}`)
    : `Run ${safeSummary}`;
}

function isStepOmittedFromCompactHistory(
  step: StreamingThinkingBlock | StreamingToolBlock,
): boolean {
  if (step.kind === "thinking") {
    return true;
  }
  return step.toolName.trim() === "subagent_spawn";
}

function formatCompactToolPhrase(
  step: StreamingToolBlock,
  mode: "history" | "active",
): string {
  const cleanToolName = step.toolName.trim();
  const strippedTitle = step.title
    .replace(/^[⋯✓✗●■✕]\s*/, "")
    .replace(/\s*·\s*\d+(?:\.\d+)?(?:ms|s|m(?:\s*\d+s)?)$/, "")
    .trim();

  const rawArg =
    step.compactArg?.trim() ||
    (strippedTitle.startsWith("$ ")
      ? strippedTitle.slice(2).trim()
      : cleanToolName && strippedTitle.startsWith(cleanToolName)
        ? strippedTitle.slice(cleanToolName.length).trim()
        : "");

  if (cleanToolName === "subagent_spawn") {
    return mode === "active" ? "Spawning Subagent…" : "Spawn Subagent";
  }

  if (
    cleanToolName === "send_message" ||
    step.compactToolLabel?.trim().startsWith("send_message") ||
    strippedTitle.startsWith("send_message")
  ) {
    const labelSource = step.compactToolLabel?.trim() || strippedTitle;
    const arrowMatch = /^send_message\s*→\s*(.+)$/.exec(labelSource);
    const rawTarget = arrowMatch?.[1]?.trim() ?? "";
    const isOrch =
      !rawTarget ||
      rawTarget.toLowerCase() === "main" ||
      rawTarget.toLowerCase() === "orchestrator";
    if (isOrch) {
      return mode === "active"
        ? "Reporting → Orchestrator…"
        : "Report → Orchestrator";
    }
    const safeTarget = sanitizeCompactPlainArg(rawTarget, 24);
    return mode === "active"
      ? `Messaging → Subagent ${safeTarget}…`
      : `Message → Subagent ${safeTarget}`;
  }

  if (cleanToolName === "subagent_status") {
    const target =
      rawArg && rawArg !== "(all)" ? sanitizeCompactPlainArg(rawArg, 24) : "";
    if (target) {
      return mode === "active"
        ? `Checking Subagent ${target}…`
        : `Check Subagent ${target}`;
    }
    return mode === "active" ? "Checking Subagents…" : "Check Subagents";
  }

  if (cleanToolName === "bash" || strippedTitle.startsWith("$ ")) {
    return formatSemanticBashAction(rawArg, mode);
  }

  if (cleanToolName === "read") {
    const compactPath = rawArg ? compactActionFilePath(rawArg, 32) : "";
    const target = compactPath ? ` ${sanitizeCompactPlainArg(compactPath, 44)}` : "";
    return mode === "active"
      ? withActiveEllipsis(`Reading${target}`)
      : `Read${target}`;
  }

  if (cleanToolName === "edit") {
    const compactPath = rawArg ? compactActionFilePath(rawArg, 32) : "";
    const target = compactPath ? ` ${sanitizeCompactPlainArg(compactPath, 44)}` : "";
    return mode === "active"
      ? withActiveEllipsis(`Editing${target}`)
      : `Edit${target}`;
  }

  if (cleanToolName === "write") {
    const compactPath = rawArg ? compactActionFilePath(rawArg, 32) : "";
    const target = compactPath ? ` ${sanitizeCompactPlainArg(compactPath, 44)}` : "";
    return mode === "active"
      ? withActiveEllipsis(`Writing${target}`)
      : `Write${target}`;
  }

  if (cleanToolName === "web_search") {
    const target = rawArg ? ` ${sanitizeCompactPlainArg(rawArg, 48)}` : "";
    return mode === "active"
      ? withActiveEllipsis(`Searching${target}`)
      : `Search${target}`;
  }

  if (cleanToolName === "fetch_content") {
    const cleanUrl = rawArg.replace(/^https?:\/\//i, "");
    const target = cleanUrl ? ` ${sanitizeCompactPlainArg(cleanUrl, 48)}` : "";
    return mode === "active"
      ? withActiveEllipsis(`Fetching${target}`)
      : `Fetch${target}`;
  }

  if (cleanToolName === "get_search_content") {
    const queryMatch = /query=("[^"]+"|\S+)/.exec(rawArg);
    if (queryMatch?.[1]) {
      const q = sanitizeCompactPlainArg(queryMatch[1], 44);
      return mode === "active"
        ? withActiveEllipsis(`Reading search ${q}`)
        : `Read search ${q}`;
    }
    return mode === "active" ? "Reading search result…" : "Read search result";
  }

  if (cleanToolName === "source_check") {
    return mode === "active" ? "Checking web sources…" : "Check web sources";
  }

  const fallbackName = sanitizeCompactPlainArg(
    cleanToolName || strippedTitle || "tool",
    28,
  );
  const fallbackArg = rawArg ? ` ${sanitizeCompactPlainArg(rawArg, 40)}` : "";
  return mode === "active"
    ? withActiveEllipsis(`${fallbackName}${fallbackArg}`)
    : `${fallbackName}${fallbackArg}`;
}

function formatCompactActiveMarkdown(
  step: StreamingThinkingBlock | StreamingToolBlock,
): string {
  if (step.kind === "thinking") {
    return "<font color='grey'>Thinking…</font>";
  }
  const phrase = formatCompactToolPhrase(step, "active");
  return `<font color='grey'>${phrase}</font>`;
}

/**
 * Shared 2-column compact timeline row (`16px` centered icon gutter + `weighted` `notation` text column)
 * so `⋮`, `✓`, `✗`, and the `16px 16px` rotating spinner align pixel-for-pixel across Desktop and Mobile.
 */
function buildCompactTimelineRow(params: {
  readonly rowElementId?: string;
  readonly iconElement: CardKitV2NonFormElement;
  readonly textElementId?: string;
  readonly textMarkdown: string;
}): CardKitV2NonFormElement {
  return {
    tag: "column_set",
    ...(params.rowElementId ? { element_id: params.rowElementId } : {}),
    flex_mode: "none",
    horizontal_spacing: "small",
    margin: "0px",
    columns: [
      {
        tag: "column",
        width: "16px",
        horizontal_align: "center",
        vertical_align: "center",
        elements: [params.iconElement],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [
          {
            tag: "markdown",
            ...(params.textElementId ? { element_id: params.textElementId } : {}),
            text_size: "notation",
            content: params.textMarkdown,
          },
        ],
      },
    ],
  };
}

/**
 * Builds the borderless `16px`-aligned 3+1 live action feed for `showActivity === false`:
 * - optional top-left vertical timeline spine row (`⋮` + `+<N> earlier`) when older concrete tool actions rolled off,
 * - up to `MAX_COMPACT_RECENT_STEPS - 1` (`3`) recent completed concrete tool actions
 *   (omitting completed `Thinking` / `subagent_spawn` rows),
 * - bottom horizontal spinning active row (`⟳` + `<active action>`),
 * - optional stationary top-right `[ Stop ]` button (`vertical_align: "top"`) inside `containerElementId`
 *   (`str_stop_row` at root so startup zombie-card `cardElement.update` atomically replaces the entire top block).
 */
function buildCompactRollingActivityElements(params: {
  readonly steps: readonly (StreamingThinkingBlock | StreamingToolBlock)[];
  readonly containerElementId: string;
  readonly activeRowElementId?: string;
  readonly iconElementId: string;
  readonly textElementId: string;
  readonly earlierElementId?: string;
  readonly minimalOnly?: boolean;
  readonly spinnerImgKey?: string;
  readonly stopActionPayload?: Record<string, unknown>;
  readonly fallbackActiveMarkdown?: string;
}): CardKitV2NonFormElement[] {
  const { steps } = params;
  const isStepActive = (
    step: StreamingThinkingBlock | StreamingToolBlock,
  ): boolean =>
    step.kind === "thinking"
      ? step.status === "streaming"
      : step.status === "running";

  let activeIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (isStepActive(steps[i]!)) {
      activeIdx = i;
      break;
    }
  }

  const activeMarkdown =
    activeIdx >= 0
      ? formatCompactActiveMarkdown(steps[activeIdx]!)
      : params.fallbackActiveMarkdown ?? "<font color='grey'>Working…</font>";

  const timelineRows: CardKitV2NonFormElement[] = [];

  if (!params.minimalOnly) {
    const priorActionSteps = steps.filter(
      (step, idx): step is StreamingToolBlock =>
        idx !== activeIdx &&
        step.kind === "tool" &&
        !isStepOmittedFromCompactHistory(step),
    );
    const maxHistoryRows = Math.max(1, MAX_COMPACT_RECENT_STEPS - 1);
    const visiblePrior = priorActionSteps.slice(-maxHistoryRows);
    const hiddenEarlierCount = priorActionSteps.length - visiblePrior.length;

    if (hiddenEarlierCount > 0) {
      timelineRows.push(
        buildCompactTimelineRow({
          iconElement: {
            tag: "markdown",
            text_size: "notation",
            text_align: "center",
            content: "<font color='grey'>⋮</font>",
          },
          ...(params.earlierElementId
            ? { textElementId: params.earlierElementId }
            : {}),
          textMarkdown: `<font color='grey'>+${hiddenEarlierCount} earlier</font>`,
        }),
      );
    }

    for (const step of visiblePrior) {
      const phrase = neutralizeNonFeishuMarkdownImages(
        formatCompactToolPhrase(step, "history"),
      );
      const isErr = step.status === "error";
      timelineRows.push(
        buildCompactTimelineRow({
          iconElement: {
            tag: "markdown",
            text_size: "notation",
            text_align: "center",
            content: isErr
              ? "<font color='red'>✗</font>"
              : "<font color='grey'>✓</font>",
          },
          textMarkdown: `<font color='${isErr ? "red" : "grey"}'>${phrase}</font>`,
        }),
      );
    }
  }

  timelineRows.push(
    buildCompactTimelineRow({
      ...(params.activeRowElementId
        ? { rowElementId: params.activeRowElementId }
        : {}),
      iconElement: buildSpinnerVisualElement({
        elementId: params.iconElementId,
        spinnerImgKey: params.spinnerImgKey,
      }),
      textElementId: params.textElementId,
      textMarkdown: neutralizeNonFeishuMarkdownImages(activeMarkdown),
    }),
  );

  const outerColumns: CardKitV2Column[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "top",
      vertical_spacing: "4px",
      elements: timelineRows,
    },
  ];

  if (params.stopActionPayload) {
    outerColumns.push({
      tag: "column",
      width: "auto",
      vertical_align: "top",
      horizontal_align: "right",
      elements: [buildStopButtonElement(params.stopActionPayload)],
    });
  }

  return [
    {
      tag: "column_set",
      element_id: params.containerElementId,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: outerColumns,
    },
  ];
}

interface BlockRenderTuning {
  readonly showActivity: boolean;
  readonly compactMinimalActivity?: boolean;
  readonly spinnerImgKey?: string;
  readonly earlierStepsLogMaxChars: number;
  readonly maxFieldUtf8Bytes?: number;
}

function renderSubagentBlock(
  block: StreamingSubagentBlock,
  isStreamingPhase: boolean,
  foldedChildIndices: ReadonlySet<number> | undefined,
  alloc: RenderIdAllocator,
  tuning: BlockRenderTuning,
): CardKitV2CollapsiblePanel {
  const preferredPanelId = VALID_SUBAGENT_PANEL_ID_RE.test(block.id)
    ? block.id
    : undefined;
  const panelId = claimUniqueId(
    alloc,
    preferredPanelId,
    "sa",
    () => alloc.subagentCounter++,
  );
  const saSuffix = panelId.startsWith("sa_")
    ? panelId.slice(3)
    : String(alloc.subagentCounter++);
  const style = formatSubagentHeader(block);

  const innerElements: CardKitV2NonFormElement[] = [];

  if (block.prompt?.trim()) {
    const rawPrompt = block.prompt.trim();
    const followUpMatches = rawPrompt.match(/↳ Follow-up:/g);
    const followUpCount = followUpMatches ? followUpMatches.length : 0;
    const taskTitle =
      followUpCount > 0
        ? `Task prompt · +${followUpCount} ${followUpCount === 1 ? "follow-up" : "follow-ups"}`
        : "Task prompt";
    const promptContent = formatBoundedCardField(
      rawPrompt,
      tuning.maxFieldUtf8Bytes,
      (text) =>
        neutralizeNonFeishuMarkdownImages(escapeCardMarkdownOutsideCode(text)),
    );
    const taskPanelId = claimUniqueId(
      alloc,
      `sa_tsk_${saSuffix}`,
      "sa_tsk",
      () => alloc.subagentCounter++,
    );
    const taskMdId = claimUniqueId(
      alloc,
      `sa_p_${saSuffix}`,
      "sa_p",
      () => alloc.subagentCounter++,
    );
    innerElements.push(
      buildTraceCollapsiblePanel({
        panelElementId: taskPanelId,
        title: taskTitle,
        expanded: false,
        borderColor: "grey",
        cornerRadius: "6px",
        headerBackgroundColor: "grey",
        padding: "4px 10px",
        elements: [
          {
            tag: "markdown",
            element_id: taskMdId,
            text_size: "notation",
            content: promptContent || " ",
          },
        ],
      }),
    );
  }

  let hasMiddleActivityElements = false;

  if (tuning.showActivity) {
    const foldedChildren: (StreamingThinkingBlock | StreamingToolBlock)[] = [];
    const visibleChildren: (StreamingThinkingBlock | StreamingToolBlock)[] = [];
    for (let i = 0; i < block.children.length; i += 1) {
      const child = block.children[i]!;
      if (foldedChildIndices?.has(i)) {
        foldedChildren.push(child);
      } else {
        visibleChildren.push(child);
      }
    }

    if (foldedChildren.length > 0) {
      const colPanelId = claimUniqueId(
        alloc,
        `sa_col_${saSuffix}`,
        "sa_col",
        () => alloc.subagentCounter++,
      );
      const colMdId = claimUniqueId(
        alloc,
        `sa_cm_${saSuffix}`,
        "sa_cm",
        () => alloc.subagentCounter++,
      );
      innerElements.push(
        buildEarlierStepsPanel({
          panelElementId: colPanelId,
          markdownElementId: colMdId,
          steps: foldedChildren,
          maxLogChars: tuning.earlierStepsLogMaxChars,
        }),
      );
      hasMiddleActivityElements = true;
    }

    for (const child of visibleChildren) {
      if (child.kind === "thinking") {
        const safeContent = formatBoundedCardField(
          child.content,
          tuning.maxFieldUtf8Bytes,
          (text) => neutralizeNonFeishuMarkdownImages(escapeCardMarkdownText(text)),
        );
        if (!isStreamingPhase && !safeContent.trim()) {
          continue;
        }
        const preferredChildPanel = VALID_SUBAGENT_CHILD_THK_ID_RE.test(child.id)
          ? child.id
          : undefined;
        const childPanelId = claimUniqueId(
          alloc,
          preferredChildPanel,
          "sa_thk",
          () => alloc.childCounter++,
        );
        const childBodyId = claimUniqueId(
          alloc,
          resolveChildThinkingMarkdownId(childPanelId),
          "sa_tm",
          () => alloc.childCounter++,
        );
        innerElements.push(
          buildTraceCollapsiblePanel({
            panelElementId: childPanelId,
            title: formatThinkingHeader(child),
            expanded: isStreamingPhase && child.status === "streaming",
            borderColor: "grey",
            cornerRadius: "6px",
            headerBackgroundColor: "grey",
            padding: "4px 10px",
            elements: [
              {
                tag: "markdown",
                element_id: childBodyId,
                text_size: "notation",
                content: safeContent || " ",
              },
            ],
          }),
        );
        hasMiddleActivityElements = true;
        continue;
      }

      const preferredToolPanel = VALID_SUBAGENT_CHILD_TL_ID_RE.test(child.id)
        ? child.id
        : undefined;
      const childPanelId = claimUniqueId(
        alloc,
        preferredToolPanel,
        "sa_tl",
        () => alloc.childCounter++,
      );
      const childBodyId = claimUniqueId(
        alloc,
        resolveChildToolMarkdownId(childPanelId),
        "sa_lm",
        () => alloc.childCounter++,
      );
      const toolBody = formatBoundedCardField(
        child.detailMarkdown,
        tuning.maxFieldUtf8Bytes,
        neutralizeNonFeishuMarkdownImages,
      );
      innerElements.push(
        buildTraceCollapsiblePanel({
          panelElementId: childPanelId,
          title: child.title,
          expanded: isStreamingPhase && child.status === "running",
          borderColor: child.status === "error" ? "red" : "grey",
          cornerRadius: "6px",
          headerBackgroundColor: "grey",
          padding: "4px 10px",
          elements: [
            {
              tag: "markdown",
              element_id: childBodyId,
              text_size: "notation",
              content: toolBody || " ",
            },
          ],
        }),
      );
      hasMiddleActivityElements = true;
    }
  } else if (isStreamingPhase && block.status === "running") {
    const containerId = claimUniqueId(
      alloc,
      `sa_wt_${saSuffix}`,
      "sa_wt",
      () => alloc.subagentCounter++,
    );
    const actId = claimUniqueId(
      alloc,
      `sa_wa_${saSuffix}`,
      "sa_wa",
      () => alloc.subagentCounter++,
    );
    const iconId = claimUniqueId(
      alloc,
      `sa_wi_${saSuffix}`,
      "sa_wi",
      () => alloc.subagentCounter++,
    );
    const txtId = claimUniqueId(
      alloc,
      `sa_wm_${saSuffix}`,
      "sa_wm",
      () => alloc.subagentCounter++,
    );
    const earId = claimUniqueId(
      alloc,
      `sa_we_${saSuffix}`,
      "sa_we",
      () => alloc.subagentCounter++,
    );
    innerElements.push(
      ...buildCompactRollingActivityElements({
        steps: block.children,
        containerElementId: containerId,
        activeRowElementId: actId,
        iconElementId: iconId,
        textElementId: txtId,
        earlierElementId: earId,
        minimalOnly: tuning.compactMinimalActivity,
        spinnerImgKey: tuning.spinnerImgKey,
      }),
    );
    hasMiddleActivityElements = true;
  }

  if (block.summary?.trim()) {
    const cleanedSummary = stripRawDiffWalls(block.summary.trim());
    if (cleanedSummary) {
      if (hasMiddleActivityElements) {
        innerElements.push({
          tag: "hr",
          element_id: claimUniqueId(
            alloc,
            `sa_hr_${saSuffix}`,
            "sa_hr",
            () => alloc.subagentCounter++,
          ),
        });
      }
      const summaryHeading = "<font color='grey'>Result</font>\n";
      const summaryBudget =
        tuning.maxFieldUtf8Bytes !== undefined
          ? Math.max(128, tuning.maxFieldUtf8Bytes - Buffer.byteLength(summaryHeading, "utf8"))
          : undefined;
      const summaryBody = formatBoundedCardField(
        cleanedSummary,
        summaryBudget,
        neutralizeNonFeishuMarkdownImages,
      );
      innerElements.push({
        tag: "markdown",
        element_id: claimUniqueId(
          alloc,
          `sa_s_${saSuffix}`,
          "sa_s",
          () => alloc.subagentCounter++,
        ),
        text_size: "notation",
        content: `${summaryHeading}${summaryBody}`,
      });
    }
  }

  if (innerElements.length === 0) {
    innerElements.push({
      tag: "markdown",
      element_id: claimUniqueId(
        alloc,
        `sa_w_${saSuffix}`,
        "sa_w",
        () => alloc.subagentCounter++,
      ),
      text_size: "notation",
      content:
        block.status === "running"
          ? "_Working…_"
          : block.status === "interrupted"
            ? "_Stopped._"
            : "_(No details)_",
    });
  }

  return buildTraceCollapsiblePanel({
    panelElementId: panelId,
    title: style.title,
    expanded: isStreamingPhase && block.status === "running",
    borderColor: style.borderColor,
    cornerRadius: "8px",
    headerBackgroundColor: style.headerBackgroundColor,
    elements: innerElements,
  });
}

function renderTurnBlock(
  block: StreamingTurnBlock,
  isStreamingPhase: boolean,
  foldedChildIndices: ReadonlySet<number> | undefined,
  alloc: RenderIdAllocator,
  tuning: BlockRenderTuning,
): CardKitV2Element | null {
  if (block.kind === "subagent") {
    return renderSubagentBlock(
      block,
      isStreamingPhase,
      foldedChildIndices,
      alloc,
      tuning,
    );
  }

  if (!tuning.showActivity && (block.kind === "thinking" || block.kind === "tool")) {
    return null;
  }

  const prefix =
    block.kind === "thinking" ? "thk" : block.kind === "tool" ? "tl" : "txt";
  const preferredBodyId = VALID_STREAM_ELEMENT_ID_RE.test(block.id)
    ? block.id
    : undefined;
  const bodyId = claimUniqueId(
    alloc,
    preferredBodyId,
    prefix,
    () => alloc.rootCounter++,
  );

  if (block.kind === "thinking") {
    const safeContent = formatBoundedCardField(
      block.content,
      tuning.maxFieldUtf8Bytes,
      (text) => neutralizeNonFeishuMarkdownImages(escapeCardMarkdownText(text)),
    );
    if (!isStreamingPhase && !safeContent.trim()) {
      return null;
    }
    const panelId = claimUniqueId(
      alloc,
      `p_${bodyId}`,
      "p_thk",
      () => alloc.rootCounter++,
    );
    return buildTraceCollapsiblePanel({
      panelElementId: panelId,
      title: formatThinkingHeader(block),
      expanded: isStreamingPhase && block.status === "streaming",
      elements: [
        {
          tag: "markdown",
          element_id: bodyId,
          text_size: "notation",
          content: safeContent || " ",
        },
      ],
    });
  }

  if (block.kind === "tool") {
    const panelId = claimUniqueId(
      alloc,
      `p_${bodyId}`,
      "p_tl",
      () => alloc.rootCounter++,
    );
    const toolBody = formatBoundedCardField(
      block.detailMarkdown,
      tuning.maxFieldUtf8Bytes,
      neutralizeNonFeishuMarkdownImages,
    );
    return buildTraceCollapsiblePanel({
      panelElementId: panelId,
      title: block.title,
      expanded: false,
      borderColor: block.status === "error" ? "red" : "grey",
      elements: [
        {
          tag: "markdown",
          element_id: bodyId,
          text_size: "notation",
          content: toolBody || " ",
        },
      ],
    });
  }

  const cleaned = stripRawDiffWalls(block.content);
  if (!isStreamingPhase && !cleaned) {
    return null;
  }
  const textBody = formatBoundedCardField(
    cleaned,
    tuning.maxFieldUtf8Bytes,
    neutralizeNonFeishuMarkdownImages,
  );
  return {
    tag: "markdown",
    element_id: bodyId,
    content: textBody || " ",
  };
}

function buildElementsFromBlocks(params: {
  readonly rawBlocks: readonly StreamingTurnBlock[];
  readonly isStreaming: boolean;
  readonly showActivity: boolean;
  readonly spinnerImgKey?: string;
  readonly reservedFooterTagNodes: number;
  readonly reservedFooterBytes: number;
}): CardKitV2Element[] {
  const {
    rawBlocks,
    isStreaming,
    showActivity,
    spinnerImgKey,
    reservedFooterTagNodes,
    reservedFooterBytes,
  } = params;

  const tagCeiling = Math.max(20, CARD_COALESCE_TAG_THRESHOLD - reservedFooterTagNodes);
  const byteCeiling = Math.max(
    4_000,
    CARD_COALESCE_BYTE_THRESHOLD - reservedFooterBytes - 600,
  );
  const foldedChildrenByBlock = new Map<number, Set<number>>();
  const coalescedRoot: CoalesceableStepBlock[] = [];
  const keptRootIndices = new Set<number>(
    rawBlocks.flatMap((block, idx) =>
      !showActivity && (block.kind === "thinking" || block.kind === "tool")
        ? []
        : [idx],
    ),
  );
  let earlierStepsLogMaxChars = DEFAULT_EARLIER_STEPS_LOG_CHARS;
  let maxFieldUtf8Bytes: number | undefined;
  let compactMinimalActivity = false;

  const renderCurrent = (): CardKitV2Element[] => {
    const alloc: RenderIdAllocator = {
      usedIds: new Set<string>(),
      rootCounter: 0,
      subagentCounter: 0,
      childCounter: 0,
    };
    const tuning: BlockRenderTuning = {
      showActivity,
      compactMinimalActivity,
      spinnerImgKey,
      earlierStepsLogMaxChars,
      maxFieldUtf8Bytes,
    };
    const out: CardKitV2Element[] = [];
    if (coalescedRoot.length > 0) {
      alloc.usedIds.add("trace_col");
      alloc.usedIds.add("trace_col_md");
      out.push(
        buildEarlierStepsPanel({
          panelElementId: "trace_col",
          markdownElementId: "trace_col_md",
          steps: coalescedRoot,
          maxLogChars: earlierStepsLogMaxChars,
        }),
      );
    }
    for (let i = 0; i < rawBlocks.length; i += 1) {
      if (!keptRootIndices.has(i)) {
        continue;
      }
      const rendered = renderTurnBlock(
        rawBlocks[i]!,
        isStreaming,
        foldedChildrenByBlock.get(i),
        alloc,
        tuning,
      );
      if (rendered) {
        out.push(rendered);
      }
    }
    return out;
  };

  let elements = renderCurrent();
  const fitsTagBudget = (): boolean =>
    countCardKitTagNodes({ body: { elements } }) <= tagCeiling;
  const fitsByteBudget = (): boolean =>
    Buffer.byteLength(JSON.stringify(elements), "utf8") <= byteCeiling;
  const fitsBudget = (): boolean => fitsTagBudget() && fitsByteBudget();

  if (fitsBudget()) {
    return elements;
  }

  const foldChild = (blockIdx: number, childIdx: number): void => {
    let set = foldedChildrenByBlock.get(blockIdx);
    if (!set) {
      set = new Set<number>();
      foldedChildrenByBlock.set(blockIdx, set);
    }
    set.add(childIdx);
  };

  // Level 1: Completed child steps inside completed (`status !== "running"`) Subagent panels.
  if (showActivity) {
    for (let i = 0; i < rawBlocks.length; i += 1) {
      const block = rawBlocks[i]!;
      if (block.kind !== "subagent" || block.status === "running") {
        continue;
      }
      for (let c = 0; c < block.children.length; c += 1) {
        if (block.children[c]!.status !== "done") {
          continue;
        }
        foldChild(i, c);
        elements = renderCurrent();
        if (fitsBudget()) {
          return elements;
        }
      }
    }

    // Level 2 (Swapped ahead of running Subagent): Completed top-level Orchestrator Thinking & Tool blocks.
    for (let i = 0; i < rawBlocks.length; i += 1) {
      if (!keptRootIndices.has(i)) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (
        (block.kind === "thinking" && block.status === "done") ||
        (block.kind === "tool" && block.status === "done")
      ) {
        coalescedRoot.push(block);
        keptRootIndices.delete(i);
        elements = renderCurrent();
        if (fitsBudget()) {
          return elements;
        }
      }
    }

    // Level 3 (Swapped after completed root blocks): Completed child steps inside currently `running` Subagent panels.
    for (let i = 0; i < rawBlocks.length; i += 1) {
      const block = rawBlocks[i]!;
      if (block.kind !== "subagent" || block.status !== "running") {
        continue;
      }
      for (let c = 0; c < block.children.length; c += 1) {
        if (block.children[c]!.status !== "done") {
          continue;
        }
        foldChild(i, c);
        elements = renderCurrent();
        if (fitsBudget()) {
          return elements;
        }
      }
    }
  }

  // Level 4: Completed (`status !== "running"`) Subagent outer panels into root `Earlier steps (N)`.
  for (let i = 0; i < rawBlocks.length; i += 1) {
    if (!keptRootIndices.has(i)) {
      continue;
    }
    const block = rawBlocks[i]!;
    if (block.kind === "subagent" && block.status !== "running") {
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
      if (fitsBudget()) {
        return elements;
      }
    }
  }

  // Level 5a: Remaining non-active errored child steps and earlier root trace/subagent blocks.
  if (showActivity) {
    for (let i = 0; i < rawBlocks.length; i += 1) {
      if (!keptRootIndices.has(i)) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (block.kind !== "subagent") {
        continue;
      }
      for (let c = 0; c < block.children.length; c += 1) {
        const child = block.children[c]!;
        if (child.status === "streaming" || child.status === "running") {
          continue;
        }
        if (foldedChildrenByBlock.get(i)?.has(c)) {
          continue;
        }
        foldChild(i, c);
        elements = renderCurrent();
        if (fitsBudget()) {
          return elements;
        }
      }
    }
  }

  const isActiveRootBlock = (block: StreamingTurnBlock): boolean =>
    block.status === "streaming" || block.status === "running";

  const hasAnyActiveKeptRootBlock = (): boolean => {
    for (const idx of keptRootIndices) {
      if (isActiveRootBlock(rawBlocks[idx]!)) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < rawBlocks.length; i += 1) {
    if (!keptRootIndices.has(i) || keptRootIndices.size <= 1) {
      continue;
    }
    const block = rawBlocks[i]!;
    if (!showActivity && (block.kind === "thinking" || block.kind === "tool")) {
      continue;
    }
    if (isActiveRootBlock(block)) {
      continue;
    }
    if (
      (showActivity && (block.kind === "thinking" || block.kind === "tool")) ||
      block.kind === "subagent"
    ) {
      if (i === rawBlocks.length - 1 && !hasAnyActiveKeptRootBlock()) {
        continue;
      }
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
      if (fitsBudget()) {
        return elements;
      }
    }
  }

  // Extreme tag-count guard (e.g. > 180 separate root blocks or many concurrent Subagents):
  // under `showActivity === false`, collapse inner running Subagent activity feeds to 1 active spinner row first
  // before folding outer Subagent panels.
  if (!fitsTagBudget() && !showActivity && !compactMinimalActivity) {
    compactMinimalActivity = true;
    elements = renderCurrent();
    if (fitsBudget()) {
      return elements;
    }
  }
  if (!fitsTagBudget()) {
    for (let i = 0; i < rawBlocks.length; i += 1) {
      if (!keptRootIndices.has(i) || keptRootIndices.size <= 1) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (!showActivity && (block.kind === "thinking" || block.kind === "tool")) {
        continue;
      }
      if (isActiveRootBlock(block)) {
        continue;
      }
      if (i === rawBlocks.length - 1 && !hasAnyActiveKeptRootBlock()) {
        continue;
      }
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
      if (fitsTagBudget()) {
        break;
      }
    }
  }
  if (!fitsTagBudget()) {
    // If parallel active child steps inside running Subagents alone breach the 200-node CardKit ceiling
    // (e.g. >= 46 parallel tool calls in one turn), fold oldest excess child steps while keeping the newest active steps expanded.
    if (showActivity) {
      for (let i = 0; i < rawBlocks.length && !fitsTagBudget(); i += 1) {
        if (!keptRootIndices.has(i)) {
          continue;
        }
        const block = rawBlocks[i]!;
        if (block.kind !== "subagent") {
          continue;
        }
        for (let c = 0; c < block.children.length - 1; c += 1) {
          if (foldedChildrenByBlock.get(i)?.has(c)) {
            continue;
          }
          foldChild(i, c);
          elements = renderCurrent();
          if (fitsTagBudget()) {
            break;
          }
        }
      }
    }
  }
  if (!fitsTagBudget()) {
    for (let i = 0; i < rawBlocks.length - 1; i += 1) {
      if (!keptRootIndices.has(i) || keptRootIndices.size <= 1) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (!showActivity && (block.kind === "thinking" || block.kind === "tool")) {
        continue;
      }
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
      if (fitsTagBudget()) {
        break;
      }
    }
  }

  if (fitsBudget()) {
    return elements;
  }

  // Level 5b (Byte-size safety fallback): Trim folded `Earlier steps (N)` inner logs first
  // before touching any active Subagent dialogue or reply prose.
  for (const logCap of [1200, 360, 0]) {
    earlierStepsLogMaxChars = logCap;
    elements = renderCurrent();
    if (fitsBudget()) {
      return elements;
    }
  }

  // Final UTF-8 byte-size fallback when remaining blocks alone exceed Feishu's 30 KB limit:
  // bound individual oversized fields while keeping all active `running`/`streaming` panels unfolded.
  const primaryByteCaps = [18_000, 12_000, 8_000, 4_000, 2_000, 1_200, 700, 400];
  for (const cap of primaryByteCaps) {
    maxFieldUtf8Bytes = cap;
    elements = renderCurrent();
    if (fitsBudget()) {
      return elements;
    }
  }

  // If many separate non-active root `text` blocks still exceed the byte budget even at 400 UTF-8 bytes each,
  // fold oldest non-active root blocks (never folding active `running`/`streaming` panels, and never raising maxFieldUtf8Bytes above 400).
  for (let i = 0; i < rawBlocks.length; i += 1) {
    if (!keptRootIndices.has(i) || keptRootIndices.size <= 1) {
      continue;
    }
    const block = rawBlocks[i]!;
    if (!showActivity && (block.kind === "thinking" || block.kind === "tool")) {
      continue;
    }
    if (isActiveRootBlock(block)) {
      continue;
    }
    if (i === rawBlocks.length - 1 && !hasAnyActiveKeptRootBlock()) {
      continue;
    }
    coalescedRoot.push(block);
    keptRootIndices.delete(i);
    maxFieldUtf8Bytes = Math.min(
      400,
      Math.max(
        120,
        Math.floor((byteCeiling - 500) / Math.max(1, keptRootIndices.size * 2)),
      ),
    );
    elements = renderCurrent();
    if (fitsBudget()) {
      return elements;
    }
  }

  // Tighter monotonic field caps when many concurrent active panels/child tools alone exceed 27 KB at 400 bytes/field.
  for (const cap of [260, 160, 96, 60, 36]) {
    maxFieldUtf8Bytes = cap;
    elements = renderCurrent();
    if (fitsBudget()) {
      return elements;
    }
  }

  // Emergency structural byte guard if dozens of empty panel wrappers still exceed byteCeiling even at 36 bytes/field.
  if (!fitsBudget() && showActivity) {
    for (let i = 0; i < rawBlocks.length && !fitsBudget(); i += 1) {
      if (!keptRootIndices.has(i)) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (block.kind !== "subagent") {
        continue;
      }
      for (let c = 0; c < block.children.length - 1; c += 1) {
        if (foldedChildrenByBlock.get(i)?.has(c)) {
          continue;
        }
        foldChild(i, c);
        elements = renderCurrent();
        if (fitsBudget()) {
          return elements;
        }
      }
    }
  }
  if (!fitsBudget()) {
    for (let i = 0; i < rawBlocks.length - 1 && !fitsBudget(); i += 1) {
      if (!keptRootIndices.has(i) || keptRootIndices.size <= 1) {
        continue;
      }
      const block = rawBlocks[i]!;
      if (!showActivity && (block.kind === "thinking" || block.kind === "tool")) {
        continue;
      }
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
    }
  }

  return elements;
}

function buildStopActionRow(
  stopActionPayload: Record<string, unknown>,
): CardKitV2Element {
  return {
    tag: "column_set",
    element_id: "str_stop_row",
    flex_mode: "none",
    horizontal_spacing: "small",
    horizontal_align: "right",
    columns: [
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [buildStopButtonElement(stopActionPayload)],
      },
    ],
  };
}

function resolvePreviewSummary(state: StreamingReplyCardState): string {
  const isStreaming = state.phase === "streaming";
  const showActivity = state.showActivity !== false;
  const fallback = isStreaming
    ? "[Generating...]"
    : state.interrupted
      ? "Stopped"
      : "SpecOvO reply";

  if (state.blocks && state.blocks.length > 0) {
    for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
      const b = state.blocks[i]!;
      if (b.kind === "text") {
        const cleaned = stripRawDiffWalls(b.content);
        if (cleaned) {
          return summarizeCardPreview(cleaned, fallback);
        }
      }
    }
    for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
      const b = state.blocks[i]!;
      if (b.kind === "subagent") {
        return summarizeCardPreview(formatSubagentHeader(b).title, fallback);
      }
      if (showActivity && isStreaming) {
        if (b.kind === "tool") {
          return summarizeCardPreview(b.title, fallback);
        }
        if (b.kind === "thinking") {
          return summarizeCardPreview(formatThinkingHeader(b), fallback);
        }
      }
    }
  }

  const cleaned = stripRawDiffWalls(state.text);
  const source = cleaned || (showActivity ? state.currentStatus || "" : "");
  return summarizeCardPreview(source, fallback);
}

/**
 * Build a headerless pure-white CardKit JSON 2.0 (`"schema": "2.0"`) `pi`-style
 * multi-block streaming reply card.
 */
export function buildStreamingReplyCard(
  state: StreamingReplyCardState,
): CardKitV2Card {
  const isStreaming = state.phase === "streaming";
  const showActivity = state.showActivity !== false;
  const effectiveStreamingMode = state.streamingMode ?? isStreaming;
  const includeStopButton = isStreaming && state.stopActionPayload !== undefined;

  let topElements: CardKitV2Element[] = [];
  let footerElements: CardKitV2Element[] = [];
  if (!showActivity && isStreaming) {
    const rootActivitySteps: (StreamingThinkingBlock | StreamingToolBlock)[] = [];
    const runningSubagents: StreamingSubagentBlock[] = [];
    let hasStreamingRootText = false;
    if (state.blocks) {
      for (const b of state.blocks) {
        if (b.kind === "thinking" || b.kind === "tool") {
          rootActivitySteps.push(b);
        } else if (b.kind === "subagent" && b.status === "running") {
          runningSubagents.push(b);
        } else if (b.kind === "text" && b.status === "streaming") {
          hasStreamingRootText = true;
        }
      }
    }
    let fallbackActiveMarkdown = hasStreamingRootText
      ? "<font color='grey'>Generating reply…</font>"
      : "<font color='grey'>Working…</font>";
    if (runningSubagents.length === 1) {
      const sid = runningSubagents[0]!.subagentId.trim();
      fallbackActiveMarkdown = sid
        ? `<font color='grey'>Waiting for Subagent ${sanitizeCompactPlainArg(sid, 24)}…</font>`
        : "<font color='grey'>Waiting for Subagent…</font>";
    } else if (runningSubagents.length > 1) {
      const ids = runningSubagents
        .map((s) => s.subagentId.trim())
        .filter(Boolean);
      fallbackActiveMarkdown =
        ids.length > 0
          ? `<font color='grey'>Waiting for ${runningSubagents.length} Subagents (${sanitizeCompactPlainArg(ids.join(", "), 40)})…</font>`
          : `<font color='grey'>Waiting for ${runningSubagents.length} Subagents…</font>`;
    }

    topElements = buildCompactRollingActivityElements({
      steps: rootActivitySteps,
      containerElementId: "str_stop_row",
      activeRowElementId: "str_wait_act",
      iconElementId: "str_wait_ico",
      textElementId: "str_wait_txt",
      earlierElementId: "str_wait_ear",
      spinnerImgKey: state.spinnerImgKey,
      ...(includeStopButton && state.stopActionPayload
        ? { stopActionPayload: state.stopActionPayload }
        : {}),
      fallbackActiveMarkdown,
    });
  } else if (includeStopButton && state.stopActionPayload) {
    footerElements = [buildStopActionRow(state.stopActionPayload)];
  }

  const topDividerPlaceholder: CardKitV2Element[] =
    topElements.length > 0 ? [{ tag: "hr", element_id: "str_act_hr" }] : [];
  const reservedChromeElements = [
    ...topElements,
    ...topDividerPlaceholder,
    ...footerElements,
  ];
  const reservedFooterTagNodes = reservedChromeElements.reduce(
    (sum, el) => sum + countCardKitTagNodes(el),
    0,
  );
  const reservedFooterBytes =
    reservedChromeElements.length > 0
      ? Buffer.byteLength(JSON.stringify(reservedChromeElements), "utf8")
      : 0;

  let elements: CardKitV2Element[] = [];

  const computeRemainingReplyJsonByteBudget = (): number => {
    const existingElementsBytes =
      elements.length > 0 ? Buffer.byteLength(JSON.stringify(elements), "utf8") : 0;
    return Math.max(
      512,
      CARD_COALESCE_BYTE_THRESHOLD - reservedFooterBytes - existingElementsBytes - 600,
    );
  };

  if (state.blocks && state.blocks.length > 0) {
    elements = buildElementsFromBlocks({
      rawBlocks: state.blocks,
      isStreaming,
      showActivity,
      spinnerImgKey: state.spinnerImgKey,
      reservedFooterTagNodes,
      reservedFooterBytes,
    });
    if (elements.length === 0 && (!isStreaming || showActivity)) {
      const cleanedRaw = stripRawDiffWalls(state.text);
      const fallbackText = cleanedRaw
        ? boundSectionTextByUtf8JsonBytes(
            cleanedRaw,
            computeRemainingReplyJsonByteBudget(),
            neutralizeNonFeishuMarkdownImages,
          )
        : "";
      elements.push({
        tag: "markdown",
        element_id: "txt_0",
        content:
          fallbackText ||
          (isStreaming ? " " : state.interrupted ? "_(Stopped)_" : "_(No content)_"),
      });
    }
  } else if (!showActivity) {
    const cleanedRaw = stripRawDiffWalls(state.text);
    const cleaned = cleanedRaw
      ? boundSectionTextByUtf8JsonBytes(
          cleanedRaw,
          computeRemainingReplyJsonByteBudget(),
          neutralizeNonFeishuMarkdownImages,
        )
      : "";
    if (cleaned) {
      elements.push({
        tag: "markdown",
        element_id: "reply_content",
        content: cleaned,
      });
    } else if (!isStreaming) {
      elements.push({
        tag: "markdown",
        element_id: "reply_content",
        content: state.interrupted ? "_(Stopped)_" : "_(No content)_",
      });
    }
  } else {
    const toolSteps = state.toolSteps ?? [];
    if (toolSteps.length > 0) {
      const headerTitle = isStreaming
        ? state.currentStatus?.trim() || toolSteps[toolSteps.length - 1] || "Working..."
        : `Completed ${toolSteps.length} ${toolSteps.length === 1 ? "step" : "steps"}`;
      const stepLines = boundSectionTextByUtf8JsonBytes(
        toolSteps
          .map((step, idx) => `${idx + 1}. ${escapeCardMarkdownText(step)}`)
          .join("\n"),
        6_000,
        neutralizeNonFeishuMarkdownImages,
      );
      elements.push(
        buildTraceCollapsiblePanel({
          panelElementId: "thinking_panel",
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
      elements.push({
        tag: "markdown",
        element_id: "thinking_status",
        text_size: "notation",
        content: neutralizeNonFeishuMarkdownImages(
          `*${escapeCardMarkdownText(state.currentStatus.trim())}*`,
        ),
      });
    }

    const cleanedRaw = stripRawDiffWalls(state.text);
    const cleaned = cleanedRaw
      ? boundSectionTextByUtf8JsonBytes(
          cleanedRaw,
          computeRemainingReplyJsonByteBudget(),
          neutralizeNonFeishuMarkdownImages,
        )
      : "";
    elements.push({
      tag: "markdown",
      element_id: "reply_content",
      content:
        cleaned ||
        (isStreaming ? " " : state.interrupted ? "_(Stopped)_" : "_(No content)_"),
    });
  }

  if (topElements.length > 0) {
    elements =
      elements.length > 0
        ? [...topElements, { tag: "hr", element_id: "str_act_hr" }, ...elements]
        : [...topElements];
  }
  if (footerElements.length > 0) {
    elements.push(...footerElements);
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      streaming_mode: effectiveStreamingMode,
      summary: {
        content: resolvePreviewSummary(state),
      },
      ...(effectiveStreamingMode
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
 * Compatibility shim retained for public API exports (`specovo.StreamingReplyFoldRegistry`)
 * and legacy `stream.fold` callbacks.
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

    return {
      toast: {
        type: "info",
        content: "Chat replies render in full without zoom controls.",
      },
    };
  }
}

export const defaultStreamingReplyFoldRegistry = new StreamingReplyFoldRegistry();

export function handleStreamingReplyFoldAction(
  event: FeishuCardActionTriggerEvent,
  registry: StreamingReplyFoldRegistry = defaultStreamingReplyFoldRegistry,
): FeishuCardActionResponse {
  return registry.handleCardAction(event);
}

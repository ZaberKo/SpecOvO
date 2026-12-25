import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  CardKitV2Element,
  CardKitV2NonFormElement,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../types.js";
import {
  assertValidCardV2Schema,
  bumpSequenceAfterCollision,
  countCardKitTagNodes,
  escapeCardMarkdownText,
  extractFeishuCardErrorInfo,
  isSequenceCollisionError,
  updateCardKitWithSequenceRetry,
} from "./schema-guard.js";
import type { TextFoldLevelNumber } from "./textfold.js";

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

export interface DisplayPathRoots {
  readonly worktreePath?: string;
  readonly repoPath?: string;
  readonly projectDir?: string;
  readonly skillsDir?: string;
  readonly specovoHome?: string;
}

export interface StreamingThinkingBlock {
  readonly id: string;
  readonly kind: "thinking";
  readonly status: "streaming" | "done";
  readonly content: string;
  readonly durationMs?: number;
}

export interface StreamingToolBlock {
  readonly id: string;
  readonly kind: "tool";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly title: string;
  readonly detailMarkdown: string;
  readonly durationMs?: number;
}

export interface StreamingSubagentBlock {
  readonly id: string;
  readonly kind: "subagent";
  readonly subagentId: string;
  readonly toolCallId?: string;
  readonly description: string;
  readonly prompt?: string;
  readonly status: "running" | "done" | "error" | "interrupted";
  readonly children: readonly (StreamingThinkingBlock | StreamingToolBlock)[];
  readonly summary?: string;
  readonly durationMs?: number;
}

export interface StreamingTextBlock {
  readonly id: string;
  readonly kind: "text";
  readonly status: "streaming" | "done";
  readonly content: string;
}

export type StreamingTurnBlock =
  | StreamingThinkingBlock
  | StreamingToolBlock
  | StreamingSubagentBlock
  | StreamingTextBlock;

export type StreamingTurnEvent =
  | {
      readonly type: "thinking_start";
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: "thinking_delta";
      readonly delta: string;
      readonly fullThinking?: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: "thinking_end";
      readonly content: string;
      readonly durationMs?: number;
      readonly streamId?: string;
      readonly contentIndex?: number;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: "text_start";
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: "text_delta";
      readonly delta: string;
      readonly fullText?: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: "text_end";
      readonly content: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: "tool_start";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
      readonly pathRoots?: DisplayPathRoots;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: "tool_end";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
      readonly outputText: string;
      readonly isError: boolean;
      readonly durationMs?: number;
      readonly pathRoots?: DisplayPathRoots;
      readonly subagentId?: string;
      readonly subagentDescription?: string;
      readonly parentToolCallId?: string;
    }
  | {
      readonly type: "subagent_start";
      readonly subagentId: string;
      readonly description: string;
      readonly prompt?: string;
      readonly toolCallId?: string;
      readonly pathRoots?: DisplayPathRoots;
    }
  | {
      readonly type: "subagent_end";
      readonly subagentId: string;
      readonly toolCallId?: string;
      readonly status: "done" | "error" | "interrupted";
      readonly summary?: string;
      readonly durationMs?: number;
      readonly pathRoots?: DisplayPathRoots;
    };

export type StreamingTurnEventHandler = (
  event: StreamingTurnEvent,
) => void | Promise<void>;

export const TURN_EVENT_OBSERVER_SYMBOL = Symbol.for(
  "specovo.streaming.turnEventObserver",
);

export function attachTurnEventObserver<T extends object>(
  target: T,
  handler: StreamingTurnEventHandler,
): T {
  (target as Record<symbol, unknown>)[TURN_EVENT_OBSERVER_SYMBOL] = handler;
  return target;
}

export function extractTurnEventObserver(
  candidate: unknown,
): StreamingTurnEventHandler | undefined {
  if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function")) {
    return undefined;
  }
  const fn = (candidate as Record<symbol, unknown>)[TURN_EVENT_OBSERVER_SYMBOL];
  return typeof fn === "function" ? (fn as StreamingTurnEventHandler) : undefined;
}

export interface StreamingReplyCardState {
  phase: "streaming" | "completed";
  currentStatus?: string;
  /** Ordered chronological `pi`-style execution timeline blocks (`Thinking` / `Tool` / `Subagent` / `Text`). */
  blocks?: readonly StreamingTurnBlock[];
  /** Legacy step descriptions kept for backward compatibility when `blocks` is omitted. */
  toolSteps?: string[];
  text: string;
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

const RAW_GIT_DIFF_FENCE_RE =
  /```(?:diff|patch)?\n(?:diff --git |--- a\/|\+\+\+ b\/|@@ -)[\s\S]*?```/g;
const RAW_UNFENCED_DIFF_LINE_RE =
  /^(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|--- a\/|\+\+\+ b\/|@@ -\d+)/m;

const MAX_TOOL_DETAIL_CHARS = 3500;
const MAX_SUBAGENT_PROMPT_CHARS = 360;
const MAX_COALESCED_LOG_CHARS = 3200;
const CARD_COALESCE_TAG_THRESHOLD = 185;
const STOP_BUTTON_TAG_NODES = 4;
const VALID_STREAM_ELEMENT_ID_RE = /^(?:thk|tl|txt)_[0-9]+$/;
const VALID_SUBAGENT_PANEL_ID_RE = /^sa_[0-9]+$/;
const VALID_SUBAGENT_CHILD_THK_ID_RE = /^sa_thk_([0-9]+)$/;
const VALID_SUBAGENT_CHILD_TL_ID_RE = /^sa_tl_([0-9]+)$/;

/**
 * Strip accidental raw Git diff walls so Feishu threads never expose raw source-code diffs
 * in conversational assistant prose.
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

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanPosixRoot(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
  return resolved.length > 1 ? resolved : undefined;
}

/**
 * Normalizes known host workspace/project/skill directory prefixes into clean
 * workspace-relative or symbolic display paths (`./`, ``, `$SKILLS`, `$SPECOVO`)
 * without ever emitting `<path>` placeholders or corrupting `/tmp/...`, `2>/dev/null`,
 * `https://...`, `ssh://...`, or `git@...`.
 */
export function normalizeDisplayPaths(
  text: string,
  roots?: DisplayPathRoots,
): string {
  if (!text || !roots) {
    return text;
  }

  const mappings: Array<{
    readonly prefix: string;
    readonly withSlash: string;
    readonly exact: string;
  }> = [];

  const pushMapping = (
    rawRoot: string | undefined,
    withSlash: string,
    exact: string,
  ): void => {
    const clean = cleanPosixRoot(rawRoot);
    if (!clean) {
      return;
    }
    if (!mappings.some((entry) => entry.prefix === clean)) {
      mappings.push({ prefix: clean, withSlash, exact });
    }
  };

  pushMapping(roots.worktreePath, "./", ".");
  pushMapping(roots.repoPath, "./", ".");
  pushMapping(roots.projectDir, "", "$PROJECT");
  pushMapping(roots.skillsDir, "$SKILLS/", "$SKILLS");
  pushMapping(roots.specovoHome, "$SPECOVO/", "$SPECOVO");

  if (mappings.length === 0) {
    return text;
  }

  // Longest prefix first so worktree/project/skills win over parent specovoHome.
  mappings.sort((a, b) => b.prefix.length - a.prefix.length);

  let normalized = text;
  for (const mapping of mappings) {
    const escaped = escapeRegExp(mapping.prefix);
    const withSlashRe = new RegExp(`${escaped}/`, "g");
    normalized = normalized.replace(withSlashRe, mapping.withSlash);

    // Replace exact root only when followed by non-path-word boundary so sibling dirs
    // like `/home/zaber/.specovo-other` are untouched.
    const exactRe = new RegExp(`${escaped}(?=$|[\\s"'\\)\\],;:?&#])`, "g");
    normalized = normalized.replace(exactRe, mapping.exact);
  }

  return normalized;
}

function formatToolDisplayPath(
  rawPath: unknown,
  roots?: DisplayPathRoots,
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return "(file)";
  }
  const trimmed = rawPath.trim();
  const normalized = normalizeDisplayPaths(trimmed, roots);
  return normalized.startsWith("./") && normalized.length > 2
    ? normalized.slice(2)
    : normalized;
}

export function formatDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  if (durationMs < 60_000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  const mins = Math.floor(durationMs / 60_000);
  const secs = Math.round((durationMs % 60_000) / 1000);
  if (secs === 60) {
    return `${mins + 1}m`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function clipSingleLine(raw: string, maxLen = 88): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

function boundSectionText(raw: string, maxChars = MAX_TOOL_DETAIL_CHARS): string {
  const cleaned = raw.replace(/\r\n/g, "\n").replace(/\0/g, "");
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  let cutIndex = maxChars;
  const lastNewline = cleaned.lastIndexOf("\n", maxChars);
  if (lastNewline > maxChars - 240 && lastNewline > 0) {
    cutIndex = lastNewline;
  }
  const head = cleaned.slice(0, cutIndex);
  const remainder = cleaned.slice(cutIndex);
  const extraLines = Math.max(
    1,
    remainder.split("\n").length - (remainder.startsWith("\n") ? 1 : 0),
  );
  return `${head}\n… (${extraLines} more ${extraLines === 1 ? "line" : "lines"})`;
}

function buildCodeFence(
  lang: string,
  content: string,
  maxChars = MAX_TOOL_DETAIL_CHARS,
): string {
  const bounded = boundSectionText(content, maxChars);
  const fence = bounded.includes("```") ? "~~~~" : "```";
  return `${fence}${lang}\n${bounded}\n${fence}`;
}

function inferFenceLangFromPath(displayPath: string): string {
  const ext = path.extname(displayPath).toLowerCase();
  switch (ext) {
    case ".md":
    case ".mdx":
      return "markdown";
    case ".ts":
    case ".mts":
    case ".cts":
      return "ts";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "js";
    case ".json":
    case ".jsonc":
      return "json";
    case ".sh":
    case ".bash":
      return "bash";
    case ".yaml":
    case ".yml":
      return "yaml";
    default:
      return "text";
  }
}

function formatEditDiff(
  args: Record<string, unknown>,
  roots?: DisplayPathRoots,
): string | undefined {
  const pairs: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.oldText === "string" && typeof rec.newText === "string") {
          pairs.push({ oldText: rec.oldText, newText: rec.newText });
        }
      }
    }
  } else if (typeof args.oldText === "string" && typeof args.newText === "string") {
    pairs.push({ oldText: args.oldText, newText: args.newText });
  }
  if (pairs.length === 0) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const pair of pairs) {
    const oldNorm = normalizeDisplayPaths(pair.oldText, roots).replace(/\r\n/g, "\n");
    const newNorm = normalizeDisplayPaths(pair.newText, roots).replace(/\r\n/g, "\n");
    const oldLines = oldNorm.split("\n").map((line) => `- ${line}`);
    const newLines = newNorm.split("\n").map((line) => `+ ${line}`);
    chunks.push([...oldLines, ...newLines].join("\n"));
  }
  return chunks.join("\n...\n");
}

export function formatToolBlock(params: {
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly status: "running" | "done" | "error";
  readonly outputText?: string;
  readonly durationMs?: number;
  readonly pathRoots?: DisplayPathRoots;
}): { readonly title: string; readonly detailMarkdown: string } {
  const { toolName, status, durationMs, pathRoots } = params;
  const args = params.arguments ?? {};
  const statusIcon = status === "running" ? "⋯" : status === "error" ? "✗" : "✓";
  const dur = status === "running" ? "" : formatDuration(durationMs);
  const durSuffix = dur ? ` · ${dur}` : "";
  const rawOutput = params.outputText ?? "";
  const normalizedOutput = normalizeDisplayPaths(rawOutput, pathRoots);

  if (toolName === "bash") {
    const rawCmd = typeof args.command === "string" ? args.command : "";
    const normalizedCmd = normalizeDisplayPaths(rawCmd, pathRoots).trim();
    const firstNonEmpty =
      normalizedCmd
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "(bash)";
    const isMultiline = normalizedCmd.includes("\n");
    const cmdHeader = clipSingleLine(
      isMultiline ? `${firstNonEmpty} …` : firstNonEmpty,
      78,
    );
    const title = `${statusIcon} $ ${cmdHeader}${durSuffix}`;

    const parts: string[] = [];
    if (normalizedCmd) {
      parts.push(buildCodeFence("bash", normalizedCmd, 1800));
    }
    if (status !== "running") {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        parts.push(buildCodeFence("text", trimmedOut, MAX_TOOL_DETAIL_CHARS));
      } else {
        parts.push("_(no output)_");
      }
    }
    return { title, detailMarkdown: parts.join("\n\n") || " " };
  }

  if (toolName === "read") {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const rangeTag =
      offset !== undefined && limit !== undefined
        ? `:${offset}-${offset + limit - 1}`
        : offset !== undefined
          ? `:${offset}+`
          : "";
    const title = `${statusIcon} read  ${clipSingleLine(`${displayPath}${rangeTag}`, 74)}${durSuffix}`;

    const parts: string[] = [
      rangeTag
        ? `\`${displayPath}\` _(lines ${rangeTag.slice(1)})_`
        : `\`${displayPath}\``,
    ];
    if (status !== "running") {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        parts.push(buildCodeFence("text", trimmedOut, MAX_TOOL_DETAIL_CHARS));
      } else {
        parts.push("_(empty file)_");
      }
    }
    return { title, detailMarkdown: parts.join("\n\n") };
  }

  if (toolName === "edit") {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const title = `${statusIcon} edit  ${clipSingleLine(displayPath, 74)}${durSuffix}`;
    const parts: string[] = displayPath.length > 74 ? [`\`${displayPath}\``] : [];
    const diffText = formatEditDiff(args, pathRoots);
    if (diffText) {
      parts.push(buildCodeFence("diff", diffText, 2400));
    }
    if (status !== "running") {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        if (status === "error" || trimmedOut.includes("\n")) {
          parts.push(buildCodeFence("text", trimmedOut, 1500));
        } else {
          parts.push(escapeCardMarkdownText(trimmedOut));
        }
      }
    }
    return { title, detailMarkdown: parts.join("\n\n") || `\`${displayPath}\`` };
  }

  if (toolName === "write") {
    const displayPath = formatToolDisplayPath(args.path, pathRoots);
    const title = `${statusIcon} write  ${clipSingleLine(displayPath, 73)}${durSuffix}`;
    const parts: string[] = displayPath.length > 73 ? [`\`${displayPath}\``] : [];
    if (typeof args.content === "string") {
      const normalizedContent = normalizeDisplayPaths(args.content, pathRoots);
      parts.push(
        buildCodeFence(
          inferFenceLangFromPath(displayPath),
          normalizedContent,
          2400,
        ),
      );
    }
    if (status !== "running") {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        if (status === "error" || trimmedOut.includes("\n")) {
          parts.push(buildCodeFence("text", trimmedOut, 1200));
        } else {
          parts.push(escapeCardMarkdownText(trimmedOut));
        }
      }
    }
    return { title, detailMarkdown: parts.join("\n\n") || `\`${displayPath}\`` };
  }

  if (toolName === "send_message") {
    const to =
      typeof args.to === "string" && args.to.trim()
        ? args.to.trim()
        : typeof args.id === "string" && args.id.trim()
          ? args.id.trim()
          : "orchestrator";
    const title = `${statusIcon} send_message → ${clipSingleLine(to, 48)}${durSuffix}`;
    const msgBody =
      typeof args.message === "string"
        ? args.message
        : typeof args.text === "string"
          ? args.text
          : typeof args.content === "string"
            ? args.content
            : "";
    const parts: string[] = [];
    if (msgBody.trim()) {
      parts.push(
        buildCodeFence(
          "text",
          normalizeDisplayPaths(msgBody.trim(), pathRoots),
          1800,
        ),
      );
    }
    if (status !== "running" && normalizedOutput.trim()) {
      parts.push(buildCodeFence("text", normalizedOutput.trim(), 1200));
    }
    return { title, detailMarkdown: parts.join("\n\n") || " " };
  }

  if (toolName === "subagent_status") {
    const target =
      typeof args.id === "string" && args.id.trim()
        ? args.id.trim()
        : typeof args.subagentId === "string" && args.subagentId.trim()
          ? args.subagentId.trim()
          : "";
    const targetSuffix = target ? ` ${clipSingleLine(target, 48)}` : "";
    const title = `${statusIcon} subagent_status${targetSuffix}${durSuffix}`;
    const parts: string[] = [];
    if (Object.keys(args).length > 0) {
      parts.push(
        buildCodeFence(
          "json",
          normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots),
          1200,
        ),
      );
    }
    if (status !== "running" && normalizedOutput.trim()) {
      parts.push(buildCodeFence("text", normalizedOutput.trim(), 1800));
    }
    return { title, detailMarkdown: parts.join("\n\n") || " " };
  }

  const title = `${statusIcon} ${clipSingleLine(toolName, 76)}${durSuffix}`;
  const parts: string[] = [];
  if (Object.keys(args).length > 0) {
    const argsJson = normalizeDisplayPaths(JSON.stringify(args, null, 2), pathRoots);
    parts.push(buildCodeFence("json", argsJson, 1500));
  }
  if (status !== "running" && normalizedOutput.trim()) {
    parts.push(buildCodeFence("text", normalizedOutput.trim(), 2400));
  }
  return { title, detailMarkdown: parts.join("\n\n") || " " };
}

function summarizeCardPreview(text: string, fallback: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return fallback;
  }
  return singleLine.length <= 60 ? singleLine : `${singleLine.slice(0, 57)}...`;
}

function buildTraceCollapsiblePanel(params: {
  readonly panelElementId: string;
  readonly title: string;
  readonly expanded: boolean;
  readonly borderColor?: string;
  readonly cornerRadius?: string;
  readonly headerBackgroundColor?: string;
  readonly elements: CardKitV2NonFormElement[];
}): CardKitV2CollapsiblePanel {
  return {
    tag: "collapsible_panel",
    element_id: params.panelElementId,
    expanded: params.expanded,
    padding: "8px 12px",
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
      borderColor: "indigo",
      headerBackgroundColor: "indigo-50",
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

function resolveChildThinkingMarkdownId(panelId: string): string {
  const match = VALID_SUBAGENT_CHILD_THK_ID_RE.exec(panelId);
  if (match?.[1]) {
    return `sa_tm_${match[1]}`;
  }
  return `sa_tm_${panelId.replace(/[^a-zA-Z0-9]/g, "").slice(-10) || "0"}`;
}

function resolveChildToolMarkdownId(panelId: string): string {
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

function buildCompactChildLogMarkdown(
  foldedChildren: readonly (StreamingThinkingBlock | StreamingToolBlock)[],
): string {
  const lines: string[] = [
    `**Earlier steps (${foldedChildren.length})**`,
  ];
  for (const child of foldedChildren) {
    if (child.kind === "thinking") {
      const header = formatThinkingHeader(child);
      const preview = clipSingleLine(child.content, 90);
      lines.push(
        preview
          ? `- ${escapeCardMarkdownText(header)} — ${escapeCardMarkdownText(preview)}`
          : `- ${escapeCardMarkdownText(header)}`,
      );
    } else {
      lines.push(`- ${escapeCardMarkdownText(child.title)}`);
    }
  }
  return boundSectionText(lines.join("\n"), MAX_COALESCED_LOG_CHARS);
}

function renderSubagentBlock(
  block: StreamingSubagentBlock,
  isStreamingPhase: boolean,
  foldedChildIndices: ReadonlySet<number> | undefined,
  alloc: RenderIdAllocator,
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
  const saSuffix = panelId.startsWith("sa_") ? panelId.slice(3) : String(alloc.subagentCounter++);
  const style = formatSubagentHeader(block);

  const innerElements: CardKitV2NonFormElement[] = [];

  if (block.prompt?.trim()) {
    const compactPrompt = boundSectionText(block.prompt.trim(), MAX_SUBAGENT_PROMPT_CHARS);
    innerElements.push({
      tag: "markdown",
      element_id: claimUniqueId(alloc, `sa_p_${saSuffix}`, "sa_p", () => alloc.subagentCounter++),
      text_size: "notation",
      content: escapeCardMarkdownText(compactPrompt),
    });
  }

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
    innerElements.push({
      tag: "markdown",
      element_id: claimUniqueId(
        alloc,
        `sa_col_${saSuffix}`,
        "sa_col",
        () => alloc.subagentCounter++,
      ),
      text_size: "notation",
      content: buildCompactChildLogMarkdown(foldedChildren),
    });
  }

  for (const child of visibleChildren) {
    if (child.kind === "thinking") {
      const safeContent = escapeCardMarkdownText(child.content);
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
      continue;
    }

    // child.kind === "tool"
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
    innerElements.push(
      buildTraceCollapsiblePanel({
        panelElementId: childPanelId,
        title: child.title,
        expanded: isStreamingPhase && child.status === "running",
        borderColor: child.status === "error" ? "red" : "grey",
        cornerRadius: "6px",
        headerBackgroundColor: "grey",
        elements: [
          {
            tag: "markdown",
            element_id: childBodyId,
            text_size: "notation",
            content: child.detailMarkdown || " ",
          },
        ],
      }),
    );
  }

  if (block.summary?.trim()) {
    const cleanedSummary = stripRawDiffWalls(block.summary.trim());
    if (cleanedSummary) {
      innerElements.push({
        tag: "markdown",
        element_id: claimUniqueId(
          alloc,
          `sa_s_${saSuffix}`,
          "sa_s",
          () => alloc.subagentCounter++,
        ),
        text_size: "notation",
        content: cleanedSummary,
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
): CardKitV2Element | null {
  if (block.kind === "subagent") {
    return renderSubagentBlock(block, isStreamingPhase, foldedChildIndices, alloc);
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
    const safeContent = escapeCardMarkdownText(block.content);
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
          content: block.detailMarkdown || " ",
        },
      ],
    });
  }

  // kind === "text": render directly on the pure white main card canvas
  const cleaned = stripRawDiffWalls(block.content);
  if (!isStreamingPhase && !cleaned) {
    return null;
  }
  return {
    tag: "markdown",
    element_id: bodyId,
    content: cleaned || " ",
  };
}

type CoalesceableRootBlock =
  | StreamingThinkingBlock
  | StreamingToolBlock
  | StreamingSubagentBlock;

function buildCoalescedTracePanel(
  blocks: readonly CoalesceableRootBlock[],
): CardKitV2CollapsiblePanel {
  const sections: string[] = [];
  for (const block of blocks) {
    if (block.kind === "thinking") {
      const header = formatThinkingHeader(block);
      const body = escapeCardMarkdownText(block.content).trim();
      sections.push(
        body
          ? `**${escapeCardMarkdownText(header)}**\n\n${body}`
          : `**${escapeCardMarkdownText(header)}**`,
      );
    } else if (block.kind === "tool") {
      const body = block.detailMarkdown.trim();
      sections.push(
        body
          ? `**${escapeCardMarkdownText(block.title)}**\n\n${body}`
          : `**${escapeCardMarkdownText(block.title)}**`,
      );
    } else {
      const { title } = formatSubagentHeader(block);
      const subParts: string[] = [`**${escapeCardMarkdownText(title)}**`];
      if (block.children.length > 0) {
        subParts.push(buildCompactChildLogMarkdown(block.children));
      }
      if (block.summary?.trim()) {
        const cleaned = stripRawDiffWalls(block.summary.trim());
        if (cleaned) {
          subParts.push(cleaned);
        }
      }
      sections.push(subParts.join("\n\n"));
    }
  }
  const combined = boundSectionText(sections.join("\n\n---\n\n"), MAX_COALESCED_LOG_CHARS * 2);
  return buildTraceCollapsiblePanel({
    panelElementId: "trace_col",
    title: `Earlier trace (${blocks.length} ${blocks.length === 1 ? "step" : "steps"})`,
    expanded: false,
    elements: [
      {
        tag: "markdown",
        element_id: "trace_col_md",
        text_size: "notation",
        content: combined || " ",
      },
    ],
  });
}

function buildElementsFromBlocks(
  rawBlocks: readonly StreamingTurnBlock[],
  isStreaming: boolean,
  reservedFooterTagNodes = 0,
): CardKitV2Element[] {
  const tagCeiling = Math.max(20, CARD_COALESCE_TAG_THRESHOLD - reservedFooterTagNodes);
  const foldedChildrenByBlock = new Map<number, Set<number>>();
  const coalescedRoot: CoalesceableRootBlock[] = [];
  const keptRootIndices = new Set<number>(rawBlocks.map((_, idx) => idx));

  const renderCurrent = (): CardKitV2Element[] => {
    const alloc: RenderIdAllocator = {
      usedIds: new Set<string>(),
      rootCounter: 0,
      subagentCounter: 0,
      childCounter: 0,
    };
    const out: CardKitV2Element[] = [];
    if (coalescedRoot.length > 0) {
      alloc.usedIds.add("trace_col");
      alloc.usedIds.add("trace_col_md");
      out.push(buildCoalescedTracePanel(coalescedRoot));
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
      );
      if (rendered) {
        out.push(rendered);
      }
    }
    return out;
  };

  let elements = renderCurrent();
  const fitsBudget = (): boolean =>
    countCardKitTagNodes({ body: { elements } }) <= tagCeiling;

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

  // Stage 1: Coalesce older completed children inside completed (`status !== "running"`)
  // StreamingSubagentBlocks into a single compact markdown log block first.
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const block = rawBlocks[i]!;
    if (block.kind !== "subagent" || block.status === "running") {
      continue;
    }
    for (let c = 0; c < block.children.length; c += 1) {
      const child = block.children[c]!;
      if (child.status !== "done") {
        continue;
      }
      foldChild(i, c);
      elements = renderCurrent();
      if (fitsBudget()) {
        return elements;
      }
    }
  }

  // Stage 2: Coalesce older completed children inside active (`status === "running"`)
  // StreamingSubagentBlocks (never folding currently streaming/running children).
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const block = rawBlocks[i]!;
    if (block.kind !== "subagent" || block.status !== "running") {
      continue;
    }
    for (let c = 0; c < block.children.length; c += 1) {
      const child = block.children[c]!;
      if (child.status !== "done") {
        continue;
      }
      foldChild(i, c);
      elements = renderCurrent();
      if (fitsBudget()) {
        return elements;
      }
    }
  }

  // Stage 3: Coalesce older completed root thinking/tool blocks.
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

  // Stage 4: Coalesce older completed root subagent blocks into trace_col.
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

  // Stage 5: Last-resort safety — fold non-running errored children inside subagents,
  // then earlier non-running root blocks (except the final block).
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

  for (let i = 0; i < rawBlocks.length - 1; i += 1) {
    if (!keptRootIndices.has(i)) {
      continue;
    }
    const block = rawBlocks[i]!;
    if (
      block.kind === "thinking" ||
      block.kind === "tool" ||
      block.kind === "subagent"
    ) {
      coalescedRoot.push(block);
      keptRootIndices.delete(i);
      elements = renderCurrent();
      if (fitsBudget()) {
        return elements;
      }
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
        elements: [
          {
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
          },
        ],
      },
    ],
  };
}

function resolvePreviewSummary(state: StreamingReplyCardState): string {
  const isStreaming = state.phase === "streaming";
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
      if (isStreaming) {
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
  const source = cleaned || state.currentStatus || "";
  return summarizeCardPreview(source, fallback);
}

/**
 * Build a headerless pure-white CardKit JSON 2.0 (`"schema": "2.0"`) `pi`-style
 * multi-block streaming reply card:
 * - Omits top-level `card.header` completely (setting `card.config.summary.content`).
 * - Renders chronological `Thinking` (grey collapsible panel, expanded while streaming,
 *   auto-collapsed when done with full verbatim chain-of-thought), typed `Tool` (collapsible
 *   panel per tool call with full input + output, auto-collapsed by default with a red border
 *   and `✗` prefix on error), 1-level nested indigo `Subagent` panels (expanded while running
 *   with live inner `Thinking` / `Tool` panels, auto-collapsing on `done` / `error` / `interrupted`),
 *   conversational `Text` blocks directly on the pure white main card canvas, and an optional
 *   compact bordered `[ Stop ]` button while `phase === "streaming"`.
 * - Automatically coalesces older completed subagent children first and older completed root
 *   blocks second before hitting 185 tagged nodes so `countCardKitTagNodes(card)` is strictly `<= 200`.
 */
export function buildStreamingReplyCard(
  state: StreamingReplyCardState,
): CardKitV2Card {
  const isStreaming = state.phase === "streaming";
  const effectiveStreamingMode = state.streamingMode ?? isStreaming;
  const includeStopButton = isStreaming && state.stopActionPayload !== undefined;
  let elements: CardKitV2Element[] = [];

  if (state.blocks && state.blocks.length > 0) {
    elements = buildElementsFromBlocks(
      state.blocks,
      isStreaming,
      includeStopButton ? STOP_BUTTON_TAG_NODES : 0,
    );
    if (elements.length === 0) {
      const fallbackText = stripRawDiffWalls(state.text);
      elements.push({
        tag: "markdown",
        element_id: "txt_0",
        content:
          fallbackText ||
          (isStreaming ? " " : state.interrupted ? "_(Stopped)_" : "_(No content)_"),
      });
    }
  } else {
    // Legacy compatibility mode for callers passing only `toolSteps` + `text`.
    const toolSteps = state.toolSteps ?? [];
    if (toolSteps.length > 0) {
      const headerTitle = isStreaming
        ? state.currentStatus?.trim() || toolSteps[toolSteps.length - 1] || "Working..."
        : `Completed ${toolSteps.length} ${toolSteps.length === 1 ? "step" : "steps"}`;
      const stepLines = toolSteps
        .map((step, idx) => `${idx + 1}. ${escapeCardMarkdownText(step)}`)
        .join("\n");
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
        content: `*${escapeCardMarkdownText(state.currentStatus.trim())}*`,
      });
    }

    const cleaned = stripRawDiffWalls(state.text);
    elements.push({
      tag: "markdown",
      element_id: "reply_content",
      content:
        cleaned ||
        (isStreaming ? " " : state.interrupted ? "_(Stopped)_" : "_(No content)_"),
    });
  }

  if (includeStopButton && state.stopActionPayload) {
    elements.push(buildStopActionRow(state.stopActionPayload));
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
 * Compatibility shim retained for imports from `src/index.ts`, `workflow-bridge.ts`,
 * `gate-workflow.ts`, and `runtime.ts`. Conversational chat replies now render in full
 * without a bottom zoom bar; legacy `stream.fold` callbacks return an informative toast.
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

/**
 * Compatibility handler for legacy `stream.fold` callbacks.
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
  }) => void;
}

/**
 * Seals a pre-crash zombie Feishu CardKit 2.0 streaming reply card found in
 * `run/active-streams.json` upon daemon startup:
 * 1. Best-effort disables `streaming_mode` via `cardkit.v1.card.settings` (with sequence-collision retry).
 * 2. Replaces `str_stop_row` (`[ Stop ]` button) in-place via `cardkit.v1.cardElement.update`
 *    when supported so all previously streamed `Thinking` / `Tool` / `Subagent` / `Answer`
 *    blocks on the card remain 100% intact.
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
  let seq = Math.max(2, Math.floor(params.lastSequence ?? 1) + 50);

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
      seq += 1;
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
      pathRoots?: DisplayPathRoots;
      stopActionPayload?: Record<string, unknown>;
      lifecycleCallbacks?: StreamingCardLifecycleCallbacks;
    },
  ) {
    this.client = client;
    this.replyId = options?.replyId ?? `sr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.pathRoots = options?.pathRoots;
    this.stopActionPayload = options?.stopActionPayload;
    this.lifecycleCallbacks = options?.lifecycleCallbacks;
  }

  private notifyStreamClosedOnce(): void {
    if (this.streamClosedNotified || !this.cardId) {
      return;
    }
    this.streamClosedNotified = true;
    try {
      this.lifecycleCallbacks?.onStreamClosed?.({ cardId: this.cardId });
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
      stopActionPayload: this.stopActionPayload,
      streamingMode: this.streamingModeActive,
      replyId: this.replyId,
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
    try {
      this.lifecycleCallbacks?.onStreamOpened?.({
        cardId,
        sequence: this.sequence,
      });
    } catch {
      // Never fail card creation due to local ledger callback errors.
    }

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

  private closeOpenStreamingBlocks(exceptId?: string): void {
    for (const block of this.blocks) {
      if (exceptId && block.id === exceptId) {
        continue;
      }
      if (block.kind === "thinking" && block.status === "streaming") {
        block.status = "done";
        const started = this.thinkingStartMs.get(block.id);
        if (started !== undefined && block.durationMs === undefined) {
          block.durationMs = Math.max(0, Date.now() - started);
        }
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
        child.status = "done";
        const started = this.thinkingStartMs.get(child.id);
        if (started !== undefined && child.durationMs === undefined) {
          child.durationMs = Math.max(0, Date.now() - started);
        }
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

    // Bind an unbound running subagent_spawn panel if one exists.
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

  /**
   * Process a chronological `pi`-style turn event (`thinking_*`, `tool_*`, `subagent_*`, `text_*`),
   * issuing structural `card.update` calls on block transitions and throttled
   * `cardElement.content` calls on live thinking/text deltas.
   */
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

    if (event.type === "subagent_start") {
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
          existing.description = event.description.trim();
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
      return;
    }

    if (event.type === "subagent_end") {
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
            child.status = "done";
            const started = this.thinkingStartMs.get(child.id);
            if (started !== undefined && child.durationMs === undefined) {
              child.durationMs = Math.max(0, Date.now() - started);
            }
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
      return;
    }

    if (event.type === "thinking_start") {
      if (event.subagentId) {
        this.clearPendingElementTimer();
        const subagent = this.findOrCreateSubagentForChildEvent({
          subagentId: event.subagentId,
          subagentDescription: event.subagentDescription,
          parentToolCallId: event.parentToolCallId,
        });
        const key = this.resolveBlockKey(
          "thinking",
          event.streamId,
          event.contentIndex,
          subagent.id,
        );
        const existing = key ? this.blocksByContentKey.get(key) : undefined;
        if (existing && existing.kind === "thinking") {
          this.closeOpenSubagentThinking(subagent, existing.id);
          existing.status = "streaming";
          if (!this.thinkingStartMs.has(existing.id)) {
            this.thinkingStartMs.set(existing.id, Date.now());
          }
          await this.enqueueStructuralCardUpdate();
          return;
        }
        this.closeOpenSubagentThinking(subagent);
        const id = `sa_thk_${this.nextChildSeq++}`;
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
        subagent.children.push(block);
        await this.enqueueStructuralCardUpdate();
        return;
      }

      this.clearPendingElementTimer();
      const key = this.resolveBlockKey(
        "thinking",
        event.streamId,
        event.contentIndex,
      );
      const existing = key ? this.blocksByContentKey.get(key) : undefined;
      if (existing && existing.kind === "thinking") {
        this.closeOpenStreamingBlocks(existing.id);
        existing.status = "streaming";
        if (!this.thinkingStartMs.has(existing.id)) {
          this.thinkingStartMs.set(existing.id, Date.now());
        }
        await this.enqueueStructuralCardUpdate();
        return;
      }
      this.closeOpenStreamingBlocks();
      const id = `thk_${this.nextBlockSeq++}`;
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
      this.blocks.push(block);
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (event.type === "thinking_delta") {
      if (event.subagentId) {
        const subagent = this.findOrCreateSubagentForChildEvent({
          subagentId: event.subagentId,
          subagentDescription: event.subagentDescription,
          parentToolCallId: event.parentToolCallId,
        });
        const key = this.resolveBlockKey(
          "thinking",
          event.streamId,
          event.contentIndex,
          subagent.id,
        );
        const keyed = key ? this.blocksByContentKey.get(key) : undefined;
        let active: MutableThinkingBlock | undefined =
          keyed && keyed.kind === "thinking"
            ? keyed
            : event.contentIndex === undefined
              ? this.findActiveSubagentThinking(subagent)
              : undefined;
        let needsStructuralPush = false;
        if (!active) {
          this.clearPendingElementTimer();
          this.closeOpenSubagentThinking(subagent);
          const id = `sa_thk_${this.nextChildSeq++}`;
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
          subagent.children.push(active);
          needsStructuralPush = true;
        }
        active.content =
          event.fullThinking !== undefined
            ? event.fullThinking
            : active.content + event.delta;
        if (needsStructuralPush) {
          await this.enqueueStructuralCardUpdate();
        } else {
          this.scheduleElementContentPush(
            resolveChildThinkingMarkdownId(active.id),
            escapeCardMarkdownText(active.content) || " ",
          );
        }
        return;
      }

      const key = this.resolveBlockKey(
        "thinking",
        event.streamId,
        event.contentIndex,
      );
      const keyed = key ? this.blocksByContentKey.get(key) : undefined;
      let active: MutableThinkingBlock | undefined =
        keyed && keyed.kind === "thinking"
          ? keyed
          : event.contentIndex === undefined
            ? this.findActiveStreamingBlock("thinking")
            : undefined;
      let needsStructuralPush = false;
      if (!active) {
        this.clearPendingElementTimer();
        this.closeOpenStreamingBlocks();
        const id = `thk_${this.nextBlockSeq++}`;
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
        this.blocks.push(active);
        needsStructuralPush = true;
      }
      active.content =
        event.fullThinking !== undefined
          ? event.fullThinking
          : active.content + event.delta;
      if (needsStructuralPush) {
        await this.enqueueStructuralCardUpdate();
      } else {
        this.scheduleElementContentPush(
          active.id,
          escapeCardMarkdownText(active.content) || " ",
        );
      }
      return;
    }

    if (event.type === "thinking_end") {
      if (event.subagentId) {
        this.clearPendingElementTimer();
        const subagent = this.findOrCreateSubagentForChildEvent({
          subagentId: event.subagentId,
          subagentDescription: event.subagentDescription,
          parentToolCallId: event.parentToolCallId,
        });
        const key = this.resolveBlockKey(
          "thinking",
          event.streamId,
          event.contentIndex,
          subagent.id,
        );
        const keyed = key ? this.blocksByContentKey.get(key) : undefined;
        let active: MutableThinkingBlock | undefined =
          keyed && keyed.kind === "thinking"
            ? keyed
            : event.contentIndex === undefined
              ? this.findActiveSubagentThinking(subagent)
              : undefined;
        if (!active) {
          if (!event.content.trim()) {
            return;
          }
          const id = `sa_thk_${this.nextChildSeq++}`;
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
          subagent.children.push(active);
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
            const idx = subagent.children.indexOf(active);
            if (idx !== -1) {
              subagent.children.splice(idx, 1);
            }
            if (key) {
              this.blocksByContentKey.delete(key);
            }
          }
        }
        await this.enqueueStructuralCardUpdate();
        return;
      }

      this.clearPendingElementTimer();
      const key = this.resolveBlockKey(
        "thinking",
        event.streamId,
        event.contentIndex,
      );
      const keyed = key ? this.blocksByContentKey.get(key) : undefined;
      let active: MutableThinkingBlock | undefined =
        keyed && keyed.kind === "thinking"
          ? keyed
          : event.contentIndex === undefined
            ? this.findActiveStreamingBlock("thinking")
            : undefined;
      if (!active) {
        if (!event.content.trim()) {
          return;
        }
        const id = `thk_${this.nextBlockSeq++}`;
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
        this.blocks.push(active);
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
          const idx = this.blocks.indexOf(active);
          if (idx !== -1) {
            this.blocks.splice(idx, 1);
          }
          if (key) {
            this.blocksByContentKey.delete(key);
          }
        }
      }
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (event.type === "tool_start") {
      this.clearPendingElementTimer();
      const effectiveRoots = event.pathRoots ?? this.pathRoots;

      // Child subagent tool call (including upward `send_message` from a subagent).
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
        });
        subagent.children.push({
          id: `sa_tl_${this.nextChildSeq++}`,
          kind: "tool",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          status: "running",
          title: formatted.title,
          detailMarkdown: formatted.detailMarkdown,
        });
        await this.enqueueStructuralCardUpdate();
        return;
      }

      // Orchestrator downward `subagent_spawn` or `send_message`: bind directly into
      // a `StreamingSubagentBlock` at this exact chronological call site (never a duplicate grey tool block).
      if (isDownwardSubagentToolCall(event.toolName, event.subagentId)) {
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
        const rawDesc =
          readFirstNonEmptyString(args, ["description", "label"]) ??
          (normalizedPrompt ? clipSingleLine(normalizedPrompt, 52) : undefined) ??
          (event.toolName === "send_message" ? "Follow-up message" : "Subagent");

        const existingByCall = this.findSubagentBlock({ toolCallId: event.toolCallId });
        if (existingByCall) {
          if (extractedId && !existingByCall.subagentId) {
            existingByCall.subagentId = extractedId;
          }
          if (rawDesc) {
            existingByCall.description = rawDesc;
          }
          if (normalizedPrompt && !existingByCall.prompt) {
            existingByCall.prompt = normalizedPrompt;
          }
        } else {
          const id = `sa_${this.nextSubagentSeq++}`;
          this.subagentStartMs.set(id, Date.now());
          this.blocks.push({
            id,
            kind: "subagent",
            subagentId: extractedId,
            toolCallId: event.toolCallId,
            description: rawDesc,
            ...(normalizedPrompt ? { prompt: normalizedPrompt } : {}),
            status: "running",
            children: [],
          });
        }
        await this.enqueueStructuralCardUpdate();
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
      });
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (event.type === "tool_end") {
      this.clearPendingElementTimer();
      const effectiveRoots = event.pathRoots ?? this.pathRoots;

      // Child subagent tool completion.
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
            durationMs: event.durationMs,
          });
        }
        await this.enqueueStructuralCardUpdate();
        return;
      }

      // Orchestrator downward `subagent_spawn` or `send_message` completion:
      // Bind returned JSON `{"id":"abc123","status":"running"}` to the existing Subagent block!
      if (isDownwardSubagentToolCall(event.toolName, event.subagentId)) {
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
          // For `"running"` or omitted status, keep `existing.status === "running"` so child events stream inside!
        }

        await this.enqueueStructuralCardUpdate();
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
          durationMs: event.durationMs,
        });
      }
      await this.enqueueStructuralCardUpdate();
      return;
    }

    if (event.type === "text_start") {
      this.clearPendingElementTimer();
      const key = this.resolveBlockKey(
        "text",
        event.streamId,
        event.contentIndex,
      );
      const existing = key ? this.blocksByContentKey.get(key) : undefined;
      if (existing && existing.kind === "text") {
        this.closeOpenStreamingBlocks(existing.id);
        existing.status = "streaming";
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

    if (event.type === "text_delta") {
      const key = this.resolveBlockKey(
        "text",
        event.streamId,
        event.contentIndex,
      );
      const keyed = key ? this.blocksByContentKey.get(key) : undefined;
      let active: MutableTextBlock | undefined =
        keyed && keyed.kind === "text"
          ? keyed
          : event.contentIndex === undefined
            ? this.findActiveStreamingBlock("text")
            : undefined;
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

    if (event.type === "text_end") {
      this.clearPendingElementTimer();
      const key = this.resolveBlockKey(
        "text",
        event.streamId,
        event.contentIndex,
      );
      const keyed = key ? this.blocksByContentKey.get(key) : undefined;
      let active: MutableTextBlock | undefined =
        keyed && keyed.kind === "text"
          ? keyed
          : event.contentIndex === undefined
            ? this.findActiveStreamingBlock("text")
            : undefined;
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
  }

  /**
   * Legacy step reporting retained for older callers/tests that do not emit `StreamingTurnEvent`s.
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
      const updatedCard = this.buildLiveStreamingCard();
      await this.pushFullCardUpdate(updatedCard);
    });
  }

  /**
   * Coalesced live text streaming for legacy `onTextSnapshot` callbacks.
   */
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
    this.scheduleElementContentPush("reply_content", sanitized, minIntervalMs);
  }

  /**
   * Stream incremental reply text via CardKit typewriter element update
   * (transparently falling back to `card.update` if Feishu's streaming channel expired).
   */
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

      if (!this.streamingModeActive) {
        const fallbackCard = this.buildLiveStreamingCard();
        await this.pushFullCardUpdate(fallbackCard);
        return;
      }

      let failedStreamingPush = false;
      this.sequence += 1;
      try {
        const res = await this.client.cardkit.v1.cardElement.content({
          path: {
            card_id: this.cardId,
            element_id: elementId,
          },
          data: {
            content: content || " ",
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
        // Feishu's ~10-minute `streaming_mode` window expired or rejected streaming push:
        // transparently switch to `cardkit.v1.card.update` without failing the turn.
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
        this.sequence += 1;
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
          if (settingsRes.code !== undefined && settingsRes.code !== 0) {
            // Streaming channel likely timed out after >10 min; fall through to card.update.
            this.streamingModeActive = false;
          }
        } catch {
          this.streamingModeActive = false;
        }
      }

      await this.pushFullCardUpdate(finalCard);
    });
  }

  /**
   * Interrupt an in-flight turn cleanly: marks any running `Thinking` / `Tool` blocks completed
   * and any running `Subagent` blocks `interrupted`, removes `[ Stop ]`, closes streaming mode
   * if open (falling back seamlessly if expired), and pushes the final card.
   */
  async interrupt(note?: string): Promise<void> {
    await this.drainEventQueue();
    this.clearPendingElementTimer();
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.interrupted = true;

    if (this.blocks.length > 0) {
      for (const block of this.blocks) {
        if (block.kind === "thinking" && block.status === "streaming") {
          block.status = "done";
          const started = this.thinkingStartMs.get(block.id);
          if (started !== undefined && block.durationMs === undefined) {
            block.durationMs = Math.max(0, Date.now() - started);
          }
        } else if (block.kind === "tool" && block.status === "running") {
          block.status = "done";
        } else if (block.kind === "text" && block.status === "streaming") {
          block.status = "done";
        } else if (block.kind === "subagent" && block.status === "running") {
          for (const child of block.children) {
            if (child.kind === "thinking" && child.status === "streaming") {
              child.status = "done";
              const started = this.thinkingStartMs.get(child.id);
              if (started !== undefined && child.durationMs === undefined) {
                child.durationMs = Math.max(0, Date.now() - started);
              }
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
          block.status = "interrupted";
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
      replyId: this.replyId,
    });

    try {
      await this.closeStreamingModeAndPushFinalCard(finalCard);
    } finally {
      this.notifyStreamClosedOnce();
    }
  }

  /**
   * Finalize the turn: flush pending live updates, ensure the final answer block reflects
   * `finalText`, mark all blocks `done` (auto-collapsing thinking, tool, and subagent blocks
   * while keeping red borders on failed tools), remove `[ Stop ]`, disable `streaming_mode`
   * (with transparent `>10 min` fallback), and push the final card.
   */
  async complete(finalText?: string): Promise<CardKitV2Card> {
    await this.drainEventQueue();
    this.clearPendingElementTimer();
    if (finalText !== undefined) {
      this.currentText = finalText;
    }
    this.closed = true;

    if (this.blocks.length > 0) {
      for (const block of this.blocks) {
        if (block.kind === "thinking" && block.status === "streaming") {
          block.status = "done";
          const started = this.thinkingStartMs.get(block.id);
          if (started !== undefined && block.durationMs === undefined) {
            block.durationMs = Math.max(0, Date.now() - started);
          }
        } else if (block.kind === "tool" && block.status === "running") {
          block.status = "done";
        } else if (block.kind === "text" && block.status === "streaming") {
          block.status = "done";
        } else if (block.kind === "subagent" && block.status === "running") {
          for (const child of block.children) {
            if (child.kind === "thinking" && child.status === "streaming") {
              child.status = "done";
              const started = this.thinkingStartMs.get(child.id);
              if (started !== undefined && child.durationMs === undefined) {
                child.durationMs = Math.max(0, Date.now() - started);
              }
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
          block.status = "done";
          const started = this.subagentStartMs.get(block.id);
          if (started !== undefined && block.durationMs === undefined) {
            block.durationMs = Math.max(0, Date.now() - started);
          }
        }
      }

      // Drop empty thinking blocks before rendering final card.
      for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
        const b = this.blocks[i]!;
        if (b.kind === "thinking" && !b.content.trim()) {
          this.blocks.splice(i, 1);
        }
      }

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

  /**
   * Compatibility shim for legacy `stream.fold` card actions.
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
    return {
      toast: {
        type: "info",
        content: "Chat replies render in full without zoom controls.",
      },
    };
  }

  private async pushFullCardUpdate(card: CardKitV2Card): Promise<void> {
    if (!this.cardId) {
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

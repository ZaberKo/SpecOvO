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
  countCardKitTagNodes,
  escapeCardMarkdownText,
} from "./schema-guard.js";
import type { TextFoldLevelNumber } from "./textfold.js";

export const STREAMING_CARD_ACTIONS = {
  SET_FOLD_LEVEL: "stream.fold",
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

export interface StreamingTextBlock {
  readonly id: string;
  readonly kind: "text";
  readonly status: "streaming" | "done";
  readonly content: string;
}

export type StreamingTurnBlock =
  | StreamingThinkingBlock
  | StreamingToolBlock
  | StreamingTextBlock;

export type StreamingTurnEvent =
  | {
      readonly type: "thinking_start";
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: "thinking_delta";
      readonly delta: string;
      readonly fullThinking?: string;
      readonly streamId?: string;
      readonly contentIndex?: number;
    }
  | {
      readonly type: "thinking_end";
      readonly content: string;
      readonly durationMs?: number;
      readonly streamId?: string;
      readonly contentIndex?: number;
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
  /** Ordered chronological `pi`-style execution timeline blocks (`Thinking` / `Tool` / `Text`). */
  blocks?: readonly StreamingTurnBlock[];
  /** Legacy step descriptions kept for backward compatibility when `blocks` is omitted. */
  toolSteps?: string[];
  text: string;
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
const CARD_COALESCE_TAG_THRESHOLD = 185;
const VALID_STREAM_ELEMENT_ID_RE = /^(?:thk|tl|txt)_[0-9]+$/;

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
  const extraLines = Math.max(1, remainder.split("\n").length - (remainder.startsWith("\n") ? 1 : 0));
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

  if (toolName === "spawn_subagent") {
    const label =
      typeof args.label === "string" && args.label.trim()
        ? args.label.trim()
        : args.readOnly
          ? "recon"
          : "subagent";
    const mode = args.mode === "async" ? "async" : "sync";
    const title = `${statusIcon} subagent · ${clipSingleLine(label, 52)} (${mode})${durSuffix}`;
    const parts: string[] = [];
    if (typeof args.task === "string" && args.task.trim()) {
      const normTask = normalizeDisplayPaths(args.task.trim(), pathRoots);
      parts.push(`**Brief**\n${buildCodeFence("text", normTask, 1800)}`);
    }
    if (status !== "running") {
      const trimmedOut = normalizedOutput.trim();
      if (trimmedOut) {
        parts.push(`**Output**\n${buildCodeFence("text", trimmedOut, 2400)}`);
      }
    }
    return { title, detailMarkdown: parts.join("\n\n") || " " };
  }

  if (toolName === "reply_subagent" || toolName === "steer_subagent") {
    const title = `${statusIcon} ${toolName}${durSuffix}`;
    const primaryInput =
      toolName === "reply_subagent"
        ? typeof args.replyText === "string"
          ? args.replyText
          : ""
        : typeof args.guidance === "string"
          ? args.guidance
          : "";
    const parts: string[] = [];
    if (primaryInput.trim()) {
      parts.push(
        buildCodeFence(
          "text",
          normalizeDisplayPaths(primaryInput.trim(), pathRoots),
          1500,
        ),
      );
    }
    if (status !== "running" && normalizedOutput.trim()) {
      parts.push(buildCodeFence("text", normalizedOutput.trim(), 1500));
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
      corner_radius: "6px",
    },
    header: {
      title: {
        tag: "plain_text",
        content: params.title,
      },
      background_color: "grey",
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

function resolveBlockElementId(
  block: StreamingTurnBlock,
  index: number,
): string {
  if (VALID_STREAM_ELEMENT_ID_RE.test(block.id)) {
    return block.id;
  }
  const prefix =
    block.kind === "thinking" ? "thk" : block.kind === "tool" ? "tl" : "txt";
  return `${prefix}_${index}`;
}

function formatThinkingHeader(block: StreamingThinkingBlock): string {
  if (block.status === "streaming") {
    return "Thinking…";
  }
  const dur = formatDuration(block.durationMs);
  return dur ? `Thought · ${dur}` : "Thought";
}

function renderTurnBlock(
  block: StreamingTurnBlock,
  index: number,
  isStreamingPhase: boolean,
): CardKitV2Element | null {
  const bodyId = resolveBlockElementId(block, index);

  if (block.kind === "thinking") {
    const safeContent = escapeCardMarkdownText(block.content);
    if (!isStreamingPhase && !safeContent.trim()) {
      return null;
    }
    return buildTraceCollapsiblePanel({
      panelElementId: `p_${bodyId}`,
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
    return buildTraceCollapsiblePanel({
      panelElementId: `p_${bodyId}`,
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

function buildCoalescedTracePanel(
  blocks: readonly (StreamingThinkingBlock | StreamingToolBlock)[],
): CardKitV2CollapsiblePanel {
  const sections: string[] = [];
  for (const block of blocks) {
    if (block.kind === "thinking") {
      const header = formatThinkingHeader(block);
      const body = escapeCardMarkdownText(block.content).trim();
      sections.push(body ? `**${escapeCardMarkdownText(header)}**\n\n${body}` : `**${escapeCardMarkdownText(header)}**`);
    } else {
      const body = block.detailMarkdown.trim();
      sections.push(
        body
          ? `**${escapeCardMarkdownText(block.title)}**\n\n${body}`
          : `**${escapeCardMarkdownText(block.title)}**`,
      );
    }
  }
  const combined = sections.join("\n\n---\n\n");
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
): CardKitV2Element[] {
  const renderAll = (
    list: readonly StreamingTurnBlock[],
    coalescedPrefix?: readonly (StreamingThinkingBlock | StreamingToolBlock)[],
  ): CardKitV2Element[] => {
    const out: CardKitV2Element[] = [];
    if (coalescedPrefix && coalescedPrefix.length > 0) {
      out.push(buildCoalescedTracePanel(coalescedPrefix));
    }
    for (let i = 0; i < list.length; i += 1) {
      const rendered = renderTurnBlock(list[i]!, i, isStreaming);
      if (rendered) {
        out.push(rendered);
      }
    }
    return out;
  };

  let elements = renderAll(rawBlocks);
  const tagCount = countCardKitTagNodes({ body: { elements } });
  if (tagCount <= CARD_COALESCE_TAG_THRESHOLD) {
    return elements;
  }

  // Coalesce earliest completed thinking/tool blocks (preserving active streaming/running/error blocks
  // and preserving recent blocks) until the card comfortably fits under the 200-tag Feishu ceiling.
  const coalesced: (StreamingThinkingBlock | StreamingToolBlock)[] = [];
  const keptIndices = new Set<number>(rawBlocks.map((_, idx) => idx));

  const tryCoalesceCandidate = (idx: number): boolean => {
    const block = rawBlocks[idx]!;
    if (block.kind === "thinking" && block.status === "done") {
      coalesced.push(block);
      keptIndices.delete(idx);
      return true;
    }
    if (block.kind === "tool" && block.status === "done") {
      coalesced.push(block);
      keptIndices.delete(idx);
      return true;
    }
    return false;
  };

  for (let i = 0; i < rawBlocks.length; i += 1) {
    if (!tryCoalesceCandidate(i)) {
      continue;
    }
    const remaining = rawBlocks.filter((_, idx) => keptIndices.has(idx));
    elements = renderAll(remaining, coalesced);
    if (countCardKitTagNodes({ body: { elements } }) <= CARD_COALESCE_TAG_THRESHOLD) {
      return elements;
    }
  }

  // Last-resort safety if there are still >185 tags (e.g. >40 errored tools or >185 text blocks):
  // also fold earlier non-streaming tool/thinking blocks (except the final active block).
  for (let i = 0; i < rawBlocks.length - 1; i += 1) {
    if (!keptIndices.has(i)) {
      continue;
    }
    const block = rawBlocks[i]!;
    if (block.kind === "thinking" || block.kind === "tool") {
      coalesced.push(block);
      keptIndices.delete(i);
      const remaining = rawBlocks.filter((_, idx) => keptIndices.has(idx));
      elements = renderAll(remaining, coalesced);
      if (countCardKitTagNodes({ body: { elements } }) <= CARD_COALESCE_TAG_THRESHOLD) {
        return elements;
      }
    }
  }

  return elements;
}

function resolvePreviewSummary(state: StreamingReplyCardState): string {
  const isStreaming = state.phase === "streaming";
  const fallback = isStreaming ? "[Generating...]" : "SpecOvO reply";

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
    if (isStreaming) {
      for (let i = state.blocks.length - 1; i >= 0; i -= 1) {
        const b = state.blocks[i]!;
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
 *   and `✗` prefix on error),
 *   and conversational `Text` blocks directly on the pure white main card canvas.
 * - Zero bottom TextFold zoom bar on conversational chat replies.
 * - Automatically coalesces earlier completed trace blocks if total tagged nodes > 185
 *   so `countCardKitTagNodes(card)` is strictly `<= 200`.
 */
export function buildStreamingReplyCard(
  state: StreamingReplyCardState,
): CardKitV2Card {
  const isStreaming = state.phase === "streaming";
  let elements: CardKitV2Element[] = [];

  if (state.blocks && state.blocks.length > 0) {
    elements = buildElementsFromBlocks(state.blocks, isStreaming);
    if (elements.length === 0) {
      const fallbackText = stripRawDiffWalls(state.text);
      elements.push({
        tag: "markdown",
        element_id: "txt_0",
        content: fallbackText || (isStreaming ? " " : "_(No content)_"),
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
      content: cleaned || (isStreaming ? " " : "_(No content)_"),
    });
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      streaming_mode: isStreaming,
      summary: {
        content: resolvePreviewSummary(state),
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
  /** @deprecated Compatibility option retained for existing callers. */
  foldRegistry?: StreamingReplyFoldRegistry;
  /** @deprecated Compatibility option retained for existing callers. */
  defaultFoldLevel?: TextFoldLevelNumber;
}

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

type MutableTextBlock = {
  id: string;
  kind: "text";
  status: "streaming" | "done";
  content: string;
};

type MutableTurnBlock = MutableThinkingBlock | MutableToolBlock | MutableTextBlock;

/**
 * Stateful CardKit 2.0 `pi`-style multi-block streaming reply controller over `@larksuiteoapi/node-sdk`.
 */
export class StreamingReplyCardSession {
  private readonly client: FeishuSdkClient;
  private readonly replyId: string;
  private cardId: string | null = null;
  private messageId: string | null = null;
  private threadId: string | null = null;
  private sequence = 1;
  private closed = false;
  private currentStatus?: string;
  private pathRoots?: DisplayPathRoots;
  private readonly toolSteps: string[] = [];
  private readonly blocks: MutableTurnBlock[] = [];
  private readonly blocksByContentKey = new Map<
    string,
    MutableThinkingBlock | MutableTextBlock
  >();
  private currentImplicitRound = 0;
  private nextBlockSeq = 0;
  private readonly thinkingStartMs = new Map<string, number>();
  private currentText = "";
  private eventQueue: Promise<void> = Promise.resolve();
  private writeQueue: Promise<void> = Promise.resolve();
  private lastElementPushAtMs = 0;
  private pendingElementTimer: NodeJS.Timeout | null = null;
  private pendingElementPush: { elementId: string; content: string } | null = null;

  constructor(
    client: FeishuSdkClient,
    options?: {
      replyId?: string;
      foldRegistry?: StreamingReplyFoldRegistry;
      pathRoots?: DisplayPathRoots;
    },
  ) {
    this.client = client;
    this.replyId = options?.replyId ?? `sr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.pathRoots = options?.pathRoots;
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
    this.pendingElementPush = null;
  }

  private snapshotBlocks(): StreamingTurnBlock[] {
    return this.blocks.map((block) => ({ ...block }));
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
    if (params.initialStatus?.trim()) {
      this.currentStatus = params.initialStatus.trim();
    }

    const initialCard = buildStreamingReplyCard({
      phase: "streaming",
      currentStatus: this.currentStatus,
      blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
      toolSteps: this.toolSteps,
      text: this.currentText,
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

  private resolveBlockKey(
    kind: "thinking" | "text",
    streamId: string | undefined,
    contentIndex: number | undefined,
  ): string | undefined {
    if (contentIndex === undefined) {
      return undefined;
    }
    return `${streamId ?? `round_${this.currentImplicitRound}`}:${kind}:${contentIndex}`;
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

  private scheduleElementContentPush(
    elementId: string,
    content: string,
    minIntervalMs = 140,
  ): void {
    if (!this.cardId || this.closed) {
      return;
    }
    const safeContent = content || " ";
    this.pendingElementPush = { elementId, content: safeContent };
    const elapsed = Date.now() - this.lastElementPushAtMs;
    if (elapsed >= minIntervalMs && !this.pendingElementTimer) {
      const payload = this.pendingElementPush;
      this.pendingElementPush = null;
      this.lastElementPushAtMs = Date.now();
      void this.pushElementContent(payload.elementId, payload.content).catch(
        () => undefined,
      );
      return;
    }
    if (!this.pendingElementTimer) {
      const delay = Math.max(20, minIntervalMs - elapsed);
      this.pendingElementTimer = setTimeout(() => {
        this.pendingElementTimer = null;
        if (this.closed || !this.pendingElementPush) {
          this.pendingElementPush = null;
          return;
        }
        const payload = this.pendingElementPush;
        this.pendingElementPush = null;
        this.lastElementPushAtMs = Date.now();
        void this.pushElementContent(payload.elementId, payload.content).catch(
          () => undefined,
        );
      }, delay);
      this.pendingElementTimer.unref?.();
    }
  }

  private enqueueStructuralCardUpdate(): Promise<void> {
    if (!this.cardId || this.closed) {
      return Promise.resolve();
    }
    const snapshot = this.snapshotBlocks();
    return this.enqueueWrite(async () => {
      if (!this.cardId || this.closed) {
        return;
      }
      const updatedCard = buildStreamingReplyCard({
        phase: "streaming",
        currentStatus: this.currentStatus,
        blocks: snapshot,
        toolSteps: this.toolSteps,
        text: this.currentText,
        replyId: this.replyId,
      });
      await this.pushFullCardUpdate(updatedCard);
    });
  }

  /**
   * Process a chronological `pi`-style turn event (`thinking_*`, `tool_*`, `text_*`),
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

    if (event.type === "thinking_start") {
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
      this.closeOpenStreamingBlocks();
      this.currentImplicitRound += 1;
      const effectiveRoots = event.pathRoots ?? this.pathRoots;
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
      const updatedCard = buildStreamingReplyCard({
        phase: "streaming",
        currentStatus: this.currentStatus,
        blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
        toolSteps: this.toolSteps,
        text: this.currentText,
        replyId: this.replyId,
      });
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
   * Stream incremental reply text via CardKit typewriter element update.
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
      this.sequence += 1;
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
        throw new Error(`CardKit element stream failed: ${res.msg ?? String(res.code)}`);
      }
    });
  }

  /**
   * Finalize the turn: flush pending live updates, ensure the final answer block reflects
   * `finalText`, mark all blocks `done` (auto-collapsing thinking & all tool blocks while
   * keeping red borders on failed tools), disable `streaming_mode`, and push the final card.
   */
  async complete(finalText?: string): Promise<CardKitV2Card> {
    while (true) {
      const pending = this.eventQueue;
      await pending.catch(() => undefined);
      if (this.eventQueue === pending) {
        break;
      }
    }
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
        let lastToolIdx = -1;
        for (let i = this.blocks.length - 1; i >= 0; i -= 1) {
          if (this.blocks[i]!.kind === "tool") {
            lastToolIdx = i;
            break;
          }
        }
        let finalTextBlock: MutableTextBlock | undefined;
        for (let i = this.blocks.length - 1; i > lastToolIdx; i -= 1) {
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
      blocks: this.blocks.length > 0 ? this.snapshotBlocks() : undefined,
      toolSteps: this.toolSteps,
      text: this.currentText,
      replyId: this.replyId,
    });

    await this.enqueueWrite(async () => {
      if (!this.cardId) {
        return;
      }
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
      throw new Error(`CardKit update failed: ${res.msg ?? String(res.code)}`);
    }
  }
}

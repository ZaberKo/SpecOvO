import {
  boundSectionText,
  clipSingleLine,
  formatDuration,
  stripRawDiffWalls,
  type StreamingSubagentBlock,
  type StreamingThinkingBlock,
  type StreamingToolBlock,
  type StreamingTurnBlock,
} from "../../../storage/turn-events.js";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  CardKitV2Element,
  CardKitV2NonFormElement,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  countCardKitTagNodes,
  escapeCardMarkdownText,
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

const MAX_SUBAGENT_PROMPT_CHARS = 360;
const MAX_COALESCED_LOG_CHARS = 3200;
const CARD_COALESCE_TAG_THRESHOLD = 185;
const STOP_BUTTON_TAG_NODES = 4;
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

function buildCompactChildLogMarkdown(
  foldedChildren: readonly (StreamingThinkingBlock | StreamingToolBlock)[],
): string {
  const lines: string[] = [`**Earlier steps (${foldedChildren.length})**`];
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
 * multi-block streaming reply card.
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

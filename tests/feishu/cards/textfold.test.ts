import { describe, expect, it, vi } from "vitest";
import {
  assertValidCardV2Schema,
  blocks,
  buildStreamingReplyCard,
  countCardKitTagNodes,
  firstSentence,
  fold,
  handleStreamingReplyFoldAction,
  isMarkdownFoldable,
  MAX_CARDKIT_V2_TAG_NODES,
  MIN_HIDDEN,
  MIN_WORDS,
  readingWords,
  STREAMING_CARD_ACTIONS,
  StreamingReplyCardSession,
  StreamingReplyFoldRegistry,
  TEXTFOLD_LEVELS,
  words,
  worthFolding,
} from "../../../src/feishu/cards/index.js";
import {
  formatDuration,
  formatToolBlock,
  normalizeDisplayPaths,
  type StreamingTurnBlock,
} from "../../../src/feishu/cards/streaming-card.js";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  FeishuSdkClient,
} from "../../../src/feishu/types.js";

function createMockStreamingClient() {
  let cardSeq = 0;
  let msgSeq = 0;
  const createdCards = new Map<string, CardKitV2Card>();
  const updatedCards = new Map<string, CardKitV2Card[]>();
  const streamedElements: Array<{
    cardId: string;
    elementId: string;
    content: string;
    sequence: number;
  }> = [];
  const settingsPatches: Array<{
    cardId: string;
    settings: Record<string, unknown>;
    sequence: number;
  }> = [];

  const client = {
    cardkit: {
      v1: {
        card: {
          create: vi.fn(async (payload: { data: { data: string } }) => {
            const parsed = JSON.parse(payload.data.data) as CardKitV2Card;
            assertValidCardV2Schema(parsed);
            const cardId = `card_${++cardSeq}`;
            createdCards.set(cardId, parsed);
            return { code: 0, data: { card_id: cardId } };
          }),
          update: vi.fn(
            async (payload: { path: { card_id: string }; data: { card: { data: string } } }) => {
              const parsed = JSON.parse(payload.data.card.data) as CardKitV2Card;
              assertValidCardV2Schema(parsed);
              const list = updatedCards.get(payload.path.card_id) ?? [];
              list.push(parsed);
              updatedCards.set(payload.path.card_id, list);
              return { code: 0, data: {} };
            },
          ),
          settings: vi.fn(
            async (payload: {
              path: { card_id: string };
              data: { settings: string; sequence: number };
            }) => {
              settingsPatches.push({
                cardId: payload.path.card_id,
                settings: JSON.parse(payload.data.settings) as Record<string, unknown>,
                sequence: payload.data.sequence,
              });
              return { code: 0, data: {} };
            },
          ),
        },
        cardElement: {
          content: vi.fn(
            async (payload: {
              path: { card_id: string; element_id: string };
              data: { content: string; sequence: number };
            }) => {
              streamedElements.push({
                cardId: payload.path.card_id,
                elementId: payload.path.element_id,
                content: payload.data.content,
                sequence: payload.data.sequence,
              });
              return { code: 0, data: {} };
            },
          ),
        },
      },
    },
    im: {
      message: {
        reply: vi.fn(async () => ({
          code: 0,
          data: { message_id: `om_rep_${++msgSeq}`, thread_id: "omt_tf_1" },
        })),
        create: vi.fn(async () => ({
          code: 0,
          data: { message_id: `om_msg_${++msgSeq}`, thread_id: "omt_tf_2" },
        })),
      },
    },
  } as unknown as FeishuSdkClient;

  return { client, createdCards, updatedCards, streamedElements, settingsPatches };
}

const LONG_MULTISECTION_MARKDOWN = [
  "# Architecture Decision",
  "",
  "We should flatten per-workflow worktrees into a single repository tree containing both code and specs. Keeping two separate Git repositories forced complex paired merge commits, fragile rollback ordering, and duplicated branch bookkeeping across every change. Putting spec files directly alongside source code lets standard Git commits and reverts remain atomic. It also simplifies sandbox mounts because each project only needs one repository directory and one worktree directory.",
  "",
  "## Rollout Plan",
  "",
  "- Migrate existing projects by running `git worktree repair` on daemon startup. Any moved paths across servers are re-linked automatically without manual intervention. Administrators receive a clear diagnostic if Git is older than version 2.30.",
  "- Update all five Feishu cards to Linear-grade CardKit 2.0 containers. Each workflow renders inside a crisp rounded container with low-saturation status pills and right-aligned badges. Secondary metadata stays quiet using notation typography.",
  "  - Keep nested checklist items visible at Brief level while hiding them at Points level. This avoids overwhelming mobile readers with sub-bullets.",
  "",
  "## Verification Table",
  "",
  "| Surface | Strategy | Target |",
  "| --- | --- | --- |",
  "| Storage | Unit + schema validation | <= 200ms |",
  "| Cards | CardKit 2.0 schema guard | <= 200 nodes |",
  "",
  "```ts",
  "const a = 1;",
  "const b = 2;",
  "const c = 3;",
  "const d = 4;",
  "const e = 5;",
  "const f = 6;",
  "const g = 7;",
  "const h = 8;",
  "```",
].join("\n");

describe("Authentic TextFold AST Engine & pi-Style Multi-Block StreamingReplyCard", () => {
  it("exports canonical TextFold levels and thresholds", () => {
    expect(TEXTFOLD_LEVELS).toEqual(["Full", "Brief", "Points", "Outline", "Gist"]);
    expect(MIN_WORDS).toBe(80);
    expect(MIN_HIDDEN).toBe(0.25);
  });

  it("parses Markdown blocks accurately (heading, code, list, table, quote, para, rule, art)", () => {
    const md = [
      "# Title",
      "",
      "Intro paragraph.",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "> Quoted note.",
      "",
      "---",
      "",
      "- Item one.",
      "",
      "```sh",
      "echo ok",
      "```",
      "",
      "`+---+`  ",
      "`| A |`  ",
      "`+---+`",
    ].join("\n");

    expect(blocks(md).map((b) => b.kind)).toEqual([
      "heading",
      "para",
      "table",
      "quote",
      "rule",
      "list",
      "code",
      "art",
    ]);
  });

  it("splits firstSentence preserving inline code, abbreviations, decimals, CJK stops, and balanced formatting", () => {
    const codeSent = firstSentence(
      "Call `config.v1.save()` e.g. with version 3.5 enabled. Second sentence follows.",
    );
    expect(codeSent.head).toBe("Call `config.v1.save()` e.g. with version 3.5 enabled.");
    expect(codeSent.more).toBe(true);
    expect(codeSent.rest).toBe("Second sentence follows.");

    const cjk = firstSentence("我们统一采用单仓工作树方案。这样可以显著减少合并冲突。");
    expect(cjk.head).toBe("我们统一采用单仓工作树方案。");
    expect(cjk.more).toBe(true);
    expect(cjk.rest).toBe("这样可以显著减少合并冲突。");

    const boldCut = firstSentence("**First point is critical. Second detail** stays hidden.");
    expect(boldCut.head).toBe("**First point is critical.**");
    expect(boldCut.more).toBe(true);
  });

  it("folds deterministically across all 5 levels (Full, Brief, Points, Outline, Gist) and enforces worthFolding", () => {
    const shortReply = "Done, all unit tests pass with zero warnings.";
    expect(words(shortReply)).toBeLessThan(MIN_WORDS);
    expect(isMarkdownFoldable(shortReply)).toBe(false);

    expect(readingWords(LONG_MULTISECTION_MARKDOWN)).toBeGreaterThanOrEqual(MIN_WORDS);
    const full = fold(LONG_MULTISECTION_MARKDOWN, 1);
    const brief = fold(LONG_MULTISECTION_MARKDOWN, 2);
    const points = fold(LONG_MULTISECTION_MARKDOWN, 3);
    const outline = fold(LONG_MULTISECTION_MARKDOWN, 4);
    const gist = fold(LONG_MULTISECTION_MARKDOWN, 5);

    expect(full.text).toBe(LONG_MULTISECTION_MARKDOWN);
    expect(worthFolding(LONG_MULTISECTION_MARKDOWN, points.text)).toBe(true);
    expect(isMarkdownFoldable(LONG_MULTISECTION_MARKDOWN)).toBe(true);

    expect(brief.text).toContain("Keeping two separate Git repositories");
    expect(brief.text).not.toContain("It also simplifies sandbox mounts");
    expect(brief.text).toContain("Keep nested checklist items visible");
    expect(brief.text).toContain("| Surface | Strategy | Target |");
    expect(brief.text).toContain("`⋯ 8 lines of code`");

    expect(points.text).toContain("We should flatten per-workflow worktrees");
    expect(points.text).not.toContain("Keeping two separate Git repositories");
    expect(points.text).not.toContain("Keep nested checklist items visible");

    expect(outline.text).toContain("# Architecture Decision");
    expect(outline.text).toContain("## Rollout Plan");
    expect(outline.text).not.toContain("| Surface | Strategy | Target |");

    expect(gist.text).toContain("We should flatten per-workflow worktrees");
    expect(gist.text).not.toContain("## Rollout Plan");
    expect(gist.shown).toBeLessThan(outline.shown);

    const noHeadingLong = [
      "First paragraph opens with its point. Second sentence elaborates further. Third sentence adds detail.",
      "Second paragraph makes another point. Extra detail follows here. More background context.",
    ].join("\n\n");
    expect(fold(noHeadingLong, 4).text).toBe(fold(noHeadingLong, 3).text);
  });

  it("normalizes host workspace/project/skills prefixes cleanly without ever producing <path> artifacts", () => {
    const roots = {
      specovoHome: "/home/zaber/.specovo",
      skillsDir: "/home/zaber/.specovo/skills",
      projectDir: "/home/zaber/.specovo/projects/evoclass_viewer",
      repoPath: "/home/zaber/repos/evoclass_viewer",
      worktreePath: "/home/zaber/.specovo/projects/evoclass_viewer/worktrees/add-csv",
    };

    expect(
      normalizeDisplayPaths(
        "/home/zaber/.specovo/projects/evoclass_viewer/MEMORY.md",
        roots,
      ),
    ).toBe("MEMORY.md");
    expect(
      normalizeDisplayPaths(
        "/home/zaber/.specovo/skills/workflow/feishu-control/SKILL.md",
        roots,
      ),
    ).toBe("$SKILLS/workflow/feishu-control/SKILL.md");
    expect(
      normalizeDisplayPaths(
        "/home/zaber/.specovo/projects/evoclass_viewer/worktrees/add-csv/spec/grill.md",
        roots,
      ),
    ).toBe("./spec/grill.md");
    expect(
      normalizeDisplayPaths("/home/zaber/.specovo/config.jsonc", roots),
    ).toBe("$SPECOVO/config.jsonc");

    const cmd =
      "specovo-bot init evoclass_viewer --repo https://github.com/org/repo.git && cat /tmp/out.log 2>/dev/null && git clone ssh://git@host/repo.git && git remote add origin git@github.com:org/repo.git";
    const normalizedCmd = normalizeDisplayPaths(cmd, roots);
    expect(normalizedCmd).toBe(cmd);
    expect(normalizedCmd).not.toContain("<path>");

    expect(formatDuration(12)).toBe("12ms");
    expect(formatDuration(640)).toBe("640ms");
    expect(formatDuration(4200)).toBe("4.2s");
    expect(formatDuration(72_000)).toBe("1m 12s");
  });

  it("renders headerless pure-white chat replies in full conversational Markdown with ZERO TextFold zoom bar", () => {
    const card = buildStreamingReplyCard({
      phase: "completed",
      text: LONG_MULTISECTION_MARKDOWN,
    });
    assertValidCardV2Schema(card);
    expect(card.header).toBeUndefined();
    expect(card.config?.summary?.content).toContain("Architecture Decision");
    expect(countCardKitTagNodes(card)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);

    const json = JSON.stringify(card);
    expect(json).not.toContain("tf_zoom_bar");
    expect(json).not.toContain("tf_lv_gist");
    expect(json).not.toContain("More details");
    expect(card.body.elements).toHaveLength(1);
    expect(card.body.elements[0]?.tag).toBe("markdown");
    if (card.body.elements[0]?.tag === "markdown") {
      expect(card.body.elements[0].content).toBe(LONG_MULTISECTION_MARKDOWN);
    }

    // Legacy stream.fold compatibility shim returns clean info toast
    const registry = new StreamingReplyFoldRegistry();
    const toastResp = handleStreamingReplyFoldAction(
      {
        action: {
          value: { action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL, level: 5 },
        },
      },
      registry,
    );
    expect(toastResp.toast?.type).toBe("info");
    expect(toastResp.card).toBeUndefined();
  });

  it("streams chronological pi-style Thinking -> typed Tools (bash/read/edit/write/subagent) -> Answer blocks, auto-collapses completed thinking and tools (including failed tools with red border)", async () => {
    const mock = createMockStreamingClient();
    const roots = {
      specovoHome: "/home/zaber/.specovo",
      skillsDir: "/home/zaber/.specovo/skills",
      projectDir: "/home/zaber/.specovo/projects/evoclass_viewer",
      repoPath: "/home/zaber/repos/evoclass_viewer",
      worktreePath: "/home/zaber/.specovo/projects/evoclass_viewer/worktrees/add-csv",
    };

    const session = new StreamingReplyCardSession(mock.client, { pathRoots: roots });
    await session.start({ replyToMessageId: "om_root_pi", initialStatus: "Thinking..." });

    // 1. Thinking segment opens expanded and streams verbatim deltas to thk_0
    await session.handleTurnEvent({ type: "thinking_start", contentIndex: 0 });
    const afterThinkStart = mock.updatedCards.get("card_1")!.at(-1)!;
    expect(afterThinkStart.header).toBeUndefined();
    const openThinkPanel = afterThinkStart.body.elements[0] as CardKitV2CollapsiblePanel;
    expect(openThinkPanel.tag).toBe("collapsible_panel");
    expect(openThinkPanel.expanded).toBe(true);
    expect(openThinkPanel.header.title.content).toBe("Thinking…");

    const fullThought =
      "Step 1: check git status and inspect MEMORY.md.\nStep 2: verify skills and update branch rules verbatim.";
    await session.handleTurnEvent({
      type: "thinking_delta",
      delta: fullThought,
      fullThinking: fullThought,
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "thinking_end",
      content: fullThought,
      durationMs: 1400,
      contentIndex: 0,
    });
    const afterThinkEnd = mock.updatedCards.get("card_1")!.at(-1)!;
    const closedThinkPanel = afterThinkEnd.body.elements[0] as CardKitV2CollapsiblePanel;
    expect(closedThinkPanel.expanded).toBe(false);
    expect(closedThinkPanel.header.title.content).toBe("Thought · 1.4s");
    expect(JSON.stringify(closedThinkPanel)).toContain(
      "Step 2: verify skills and update branch rules verbatim.",
    );

    // 2. Successful bash tool call (auto-collapsed, full command + stdout, ZERO <path>)
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_bash_1",
      toolName: "bash",
      arguments: {
        command: "specovo-bot init evoclass_viewer --repo https://github.com/org/evoclass.git 2>/dev/null",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_bash_1",
      toolName: "bash",
      arguments: {
        command: "specovo-bot init evoclass_viewer --repo https://github.com/org/evoclass.git 2>/dev/null",
      },
      outputText: "Initialized project evoclass_viewer in /home/zaber/repos/evoclass_viewer",
      isError: false,
      durationMs: 620,
    });

    // 3. Read skill & Edit MEMORY.md & Write spec/grill.md & Subagent
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_read_1",
      toolName: "read",
      arguments: {
        path: "/home/zaber/.specovo/skills/workflow/feishu-control/SKILL.md",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_read_1",
      toolName: "read",
      arguments: {
        path: "/home/zaber/.specovo/skills/workflow/feishu-control/SKILL.md",
      },
      outputText: "# Feishu Control Skill\nRun specovo-bot status.",
      isError: false,
      durationMs: 12,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_edit_1",
      toolName: "edit",
      arguments: {
        path: "/home/zaber/.specovo/projects/evoclass_viewer/MEMORY.md",
        edits: [{ oldText: "- Branch: main", newText: "- Branch: dev" }],
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_edit_1",
      toolName: "edit",
      arguments: {
        path: "/home/zaber/.specovo/projects/evoclass_viewer/MEMORY.md",
        edits: [{ oldText: "- Branch: main", newText: "- Branch: dev" }],
      },
      outputText: "Edited MEMORY.md.",
      isError: false,
      durationMs: 8,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_write_1",
      toolName: "write",
      arguments: {
        path: "/home/zaber/.specovo/projects/evoclass_viewer/worktrees/add-csv/spec/grill.md",
        content: "# Grill\n- Question 1: CSV delimiter?",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_write_1",
      toolName: "write",
      arguments: {
        path: "/home/zaber/.specovo/projects/evoclass_viewer/worktrees/add-csv/spec/grill.md",
        content: "# Grill\n- Question 1: CSV delimiter?",
      },
      outputText: "Wrote spec/grill.md.",
      isError: false,
      durationMs: 9,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_sub_1",
      toolName: "spawn_subagent",
      arguments: {
        label: "repo-census",
        mode: "sync",
        task: "Inspect /home/zaber/repos/evoclass_viewer/src structure",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_sub_1",
      toolName: "spawn_subagent",
      arguments: {
        label: "repo-census",
        mode: "sync",
        task: "Inspect /home/zaber/repos/evoclass_viewer/src structure",
      },
      outputText: "Detected TypeScript + Vite stack.",
      isError: false,
      durationMs: 4200,
    });

    // 4. Failed bash tool call auto-collapses while keeping red border & ✗ prefix (during streaming and after completion)
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_bash_err",
      toolName: "bash",
      arguments: { command: "pnpm test" },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_bash_err",
      toolName: "bash",
      arguments: { command: "pnpm test" },
      outputText: "FAIL tests/csv.test.ts: expected BOM header",
      isError: true,
      durationMs: 210,
    });
    const afterErrToolEnd = mock.updatedCards.get("card_1")!.at(-1)!;
    const streamingErrPanel = afterErrToolEnd.body.elements.at(-1) as CardKitV2CollapsiblePanel;
    expect(streamingErrPanel.tag).toBe("collapsible_panel");
    expect(streamingErrPanel.expanded).toBe(false);
    expect(streamingErrPanel.border?.color).toBe("red");
    expect(streamingErrPanel.header.title.content).toBe("✗ $ pnpm test · 210ms");

    // 5. Post-tool conversational Answer streams live to txt_* on pure white canvas
    await session.handleTurnEvent({ type: "text_start", contentIndex: 0 });
    await session.handleTurnEvent({
      type: "text_delta",
      delta: "Initialized `evoclass_viewer` and updated `MEMORY.md`.",
      fullText: "Initialized `evoclass_viewer` and updated `MEMORY.md`.",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "text_end",
      content: "Initialized `evoclass_viewer` and updated `MEMORY.md`.",
      contentIndex: 0,
    });

    const finalCard = await session.complete(
      "Initialized `evoclass_viewer` and updated `MEMORY.md`.",
    );
    assertValidCardV2Schema(finalCard);
    expect(finalCard.header).toBeUndefined();
    expect(finalCard.config?.streaming_mode).toBe(false);
    expect(finalCard.config?.summary?.content).toContain("Initialized");

    const finalJson = JSON.stringify(finalCard);
    expect(finalJson).not.toContain("<path>");
    expect(finalJson).not.toContain("tf_zoom_bar");
    expect(finalJson).not.toContain("/home/zaber/");

    // Chronological order: Thinking -> bash -> read -> edit -> write -> subagent -> error bash -> Answer
    expect(finalCard.body.elements).toHaveLength(8);
    const [elThink, elBash, elRead, elEdit, elWrite, elSub, elErr, elAnswer] =
      finalCard.body.elements;

    expect((elThink as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elThink as CardKitV2CollapsiblePanel).header.title.content).toBe("Thought · 1.4s");

    expect((elBash as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elBash as CardKitV2CollapsiblePanel).border?.color).toBe("grey");
    expect((elBash as CardKitV2CollapsiblePanel).header.title.content).toContain(
      "✓ $ specovo-bot init evoclass_viewer --repo https://github.com/org/evoclass.git",
    );
    expect(JSON.stringify(elBash)).toContain("2>/dev/null");

    expect((elRead as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elRead as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✓ read  $SKILLS/workflow/feishu-control/SKILL.md · 12ms",
    );

    expect((elEdit as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elEdit as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✓ edit  MEMORY.md · 8ms",
    );
    expect(JSON.stringify(elEdit)).toContain("- - Branch: main");
    expect(JSON.stringify(elEdit)).toContain("+ - Branch: dev");

    expect((elWrite as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elWrite as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✓ write  spec/grill.md · 9ms",
    );

    expect((elSub as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elSub as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✓ subagent · repo-census (sync) · 4.2s",
    );

    expect((elErr as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((elErr as CardKitV2CollapsiblePanel).border?.color).toBe("red");
    expect((elErr as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✗ $ pnpm test · 210ms",
    );
    expect(JSON.stringify(elErr)).toContain("FAIL tests/csv.test.ts");

    expect(elAnswer?.tag).toBe("markdown");
    if (elAnswer?.tag === "markdown") {
      expect(elAnswer.content).toBe(
        "Initialized `evoclass_viewer` and updated `MEMORY.md`.",
      );
    }

    // Verify element-level delta streaming hit the thinking and text element_ids
    expect(mock.streamedElements.some((s) => s.elementId === "thk_0")).toBe(true);
    expect(mock.streamedElements.some((s) => s.elementId.startsWith("txt_"))).toBe(true);
  });

  it("coalesces earlier completed trace blocks when >50 blocks would exceed Feishu's 200-tag ceiling without losing trace content", () => {
    const manyBlocks: StreamingTurnBlock[] = [];
    for (let i = 0; i < 55; i += 1) {
      manyBlocks.push({
        id: `thk_${i * 2}`,
        kind: "thinking",
        status: "done",
        content: `Reasoning trace step #${i + 1}`,
        durationMs: 120,
      });
      const formatted = formatToolBlock({
        toolName: "bash",
        arguments: { command: `echo step-${i + 1}` },
        outputText: `step-${i + 1}`,
        status: "done",
        durationMs: 25,
      });
      manyBlocks.push({
        id: `tl_${i * 2 + 1}`,
        kind: "tool",
        toolCallId: `tc_${i}`,
        toolName: "bash",
        status: "done",
        title: formatted.title,
        detailMarkdown: formatted.detailMarkdown,
        durationMs: 25,
      });
    }
    manyBlocks.push({
      id: "txt_999",
      kind: "text",
      status: "done",
      content: "All 55 diagnostic commands succeeded.",
    });

    const card = buildStreamingReplyCard({
      phase: "completed",
      blocks: manyBlocks,
      text: "All 55 diagnostic commands succeeded.",
    });

    assertValidCardV2Schema(card);
    expect(countCardKitTagNodes(card)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);

    const firstPanel = card.body.elements[0] as CardKitV2CollapsiblePanel;
    expect(firstPanel.tag).toBe("collapsible_panel");
    expect(firstPanel.element_id).toBe("trace_col");
    expect(firstPanel.expanded).toBe(false);
    expect(firstPanel.header.title.content).toMatch(/^Earlier trace \(\d+ steps\)$/);

    // Earlier content is preserved inside the coalesced trace panel, not discarded!
    const serialized = JSON.stringify(card);
    expect(serialized).toContain("Reasoning trace step #1");
    expect(serialized).toContain("echo step-1");
    expect(serialized).toContain("echo step-55");
    expect(serialized).toContain("All 55 diagnostic commands succeeded.");
  });
});

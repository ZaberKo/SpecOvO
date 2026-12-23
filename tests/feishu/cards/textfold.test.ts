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
import type { CardKitV2Card, FeishuSdkClient } from "../../../src/feishu/types.js";

function createMockStreamingClient() {
  let cardSeq = 0;
  let msgSeq = 0;
  const createdCards = new Map<string, CardKitV2Card>();
  const updatedCards = new Map<string, CardKitV2Card[]>();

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
          settings: vi.fn(async () => ({ code: 0, data: {} })),
        },
        cardElement: {
          content: vi.fn(async () => ({ code: 0, data: {} })),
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

  return { client, createdCards, updatedCards };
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

describe("Authentic TextFold AST Engine & StreamingReplyCard Zoom", () => {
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
    // Inline code containing periods is never cut
    const codeSent = firstSentence(
      "Call `config.v1.save()` e.g. with version 3.5 enabled. Second sentence follows.",
    );
    expect(codeSent.head).toBe("Call `config.v1.save()` e.g. with version 3.5 enabled.");
    expect(codeSent.more).toBe(true);
    expect(codeSent.rest).toBe("Second sentence follows.");

    // CJK stop ends a sentence without requiring a trailing space
    const cjk = firstSentence("我们统一采用单仓工作树方案。这样可以显著减少合并冲突。");
    expect(cjk.head).toBe("我们统一采用单仓工作树方案。");
    expect(cjk.more).toBe(true);
    expect(cjk.rest).toBe("这样可以显著减少合并冲突。");

    // Unclosed bold span gets balanced automatically
    const boldCut = firstSentence("**First point is critical. Second detail** stays hidden.");
    expect(boldCut.head).toBe("**First point is critical.**");
    expect(boldCut.more).toBe(true);
  });

  it("folds deterministically across all 5 levels (Full, Brief, Points, Outline, Gist) and enforces worthFolding", () => {
    const shortReply = "Done, all unit tests pass with zero warnings.";
    expect(words(shortReply)).toBeLessThan(MIN_WORDS);
    expect(isMarkdownFoldable(shortReply)).toBe(false);

    // Long reply is foldable
    expect(readingWords(LONG_MULTISECTION_MARKDOWN)).toBeGreaterThanOrEqual(MIN_WORDS);
    const full = fold(LONG_MULTISECTION_MARKDOWN, 1);
    const brief = fold(LONG_MULTISECTION_MARKDOWN, 2);
    const points = fold(LONG_MULTISECTION_MARKDOWN, 3);
    const outline = fold(LONG_MULTISECTION_MARKDOWN, 4);
    const gist = fold(LONG_MULTISECTION_MARKDOWN, 5);

    expect(full.text).toBe(LONG_MULTISECTION_MARKDOWN);
    expect(worthFolding(LONG_MULTISECTION_MARKDOWN, points.text)).toBe(true);
    expect(isMarkdownFoldable(LONG_MULTISECTION_MARKDOWN)).toBe(true);

    // Brief keeps 2 sentences, nested list items, table, and collapses >6-line code block
    expect(brief.text).toContain("Keeping two separate Git repositories");
    expect(brief.text).not.toContain("It also simplifies sandbox mounts");
    expect(brief.text).toContain("Keep nested checklist items visible");
    expect(brief.text).toContain("| Surface | Strategy | Target |");
    expect(brief.text).toContain("`⋯ 8 lines of code`");

    // Points keeps 1 sentence per paragraph/top-level item, drops nested list items
    expect(points.text).toContain("We should flatten per-workflow worktrees");
    expect(points.text).not.toContain("Keeping two separate Git repositories");
    expect(points.text).not.toContain("Keep nested checklist items visible");

    // Outline keeps headings + first sentence under each heading
    expect(outline.text).toContain("# Architecture Decision");
    expect(outline.text).toContain("## Rollout Plan");
    expect(outline.text).not.toContain("| Surface | Strategy | Target |");

    // Gist keeps ONLY the reply's single leading sentence
    expect(gist.text).toContain("We should flatten per-workflow worktrees");
    expect(gist.text).not.toContain("## Rollout Plan");
    expect(gist.shown).toBeLessThan(outline.shown);

    // Outline falls back to Points when the reply has no headings
    const noHeadingLong = [
      "First paragraph opens with its point. Second sentence elaborates further. Third sentence adds detail.",
      "Second paragraph makes another point. Extra detail follows here. More background context.",
    ].join("\n\n");
    expect(fold(noHeadingLong, 4).text).toBe(fold(noHeadingLong, 3).text);
  });

  it("renders short completed replies cleanly with zero fold buttons and zero 'More details' panels", () => {
    const shortCard = buildStreamingReplyCard({
      phase: "completed",
      text: "Updated the schema and ran `pnpm test` — all 42 tests passed.",
    });
    assertValidCardV2Schema(shortCard);
    expect(countCardKitTagNodes(shortCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const json = JSON.stringify(shortCard);
    expect(json).not.toContain("More details");
    expect(json).not.toContain("tf_zoom_bar");
    expect(shortCard.body.elements).toHaveLength(1);
    expect(shortCard.body.elements[0]?.tag).toBe("markdown");
  });

  it("renders long foldable replies with Linear-style [ Gist | Points | Brief | Full ] zoom bar and switches zoom in-place via callback", async () => {
    const mock = createMockStreamingClient();
    const registry = new StreamingReplyFoldRegistry();
    const session = new StreamingReplyCardSession(mock.client, { foldRegistry: registry });

    await session.start({
      replyToMessageId: "om_root_tf",
      initialStatus: "Inspecting architecture...",
    });
    await session.reportToolStep("Read src/feishu/cards/streaming-card.ts");

    const completedCard = await session.complete(LONG_MULTISECTION_MARKDOWN);
    assertValidCardV2Schema(completedCard);
    expect(countCardKitTagNodes(completedCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);

    const completedJson = JSON.stringify(completedCard);
    expect(completedJson).not.toContain("More details");
    expect(completedJson).toContain("tf_zoom_bar");
    expect(completedJson).toContain("Gist");
    expect(completedJson).toContain("Points");
    expect(completedJson).toContain("Brief");
    expect(completedJson).toContain("Full");
    expect(completedJson).toContain("Completed 1 step");

    // Click `[ Gist ]` via registry callback handler -> switches in-place to single leading sentence
    const gistResp = handleStreamingReplyFoldAction(
      {
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL,
            replyId: session.getReplyId(),
            level: "5" as unknown as number,
          },
        },
      },
      registry,
    );
    expect(gistResp.card?.data).toBeDefined();
    assertValidCardV2Schema(gistResp.card!.data);
    const gistContent = gistResp.card!.data.body.elements.find(
      (el) => el.tag === "markdown" && el.element_id === "reply_content",
    );
    expect(gistContent?.tag).toBe("markdown");
    if (gistContent?.tag === "markdown") {
      expect(gistContent.content).toContain("We should flatten per-workflow worktrees");
      expect(gistContent.content).not.toContain("## Rollout Plan");
    }

    // Click `[ Full ]` via session.handleCardAction -> restores complete verbatim Markdown
    const fullResp = await session.handleCardAction({
      action: {
        value: {
          action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL,
          replyId: session.getReplyId(),
          level: 1,
        },
      },
    });
    expect(fullResp.card?.data).toBeDefined();
    const fullContent = fullResp.card!.data.body.elements.find(
      (el) => el.tag === "markdown" && el.element_id === "reply_content",
    );
    if (fullContent?.tag === "markdown") {
      expect(fullContent.content).toBe(LONG_MULTISECTION_MARKDOWN);
    }
  });
});

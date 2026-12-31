import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadImage } from "@napi-rs/canvas";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  ThreadOrchestratorManager,
  withStreamingTurnObserver,
  type SandboxedBashExecutor,
} from "../../../src/agents/index.js";
import {
  streamOrchestratorTurnInThread,
  ThreadStreamingCardRegistry,
} from "../../../src/workflow/thread-messaging.js";
import {
  assertValidCardV2Schema,
  buildStreamingReplyCard,
  CARD_COALESCE_BYTE_THRESHOLD,
  countCardKitTagNodes,
  ensureSpinnerImageKey,
  formatToolBlock,
  getSpinnerGifBuffer,
  MAX_CARDKIT_V2_TAG_NODES,
  sealZombieStreamingCard,
  StreamingReplyCardSession,
} from "../../../src/feishu/cards/index.js";
import type {
  StreamingSubagentBlock,
  StreamingToolBlock,
  StreamingTurnBlock,
  StreamingTurnEvent,
} from "../../../src/feishu/cards/streaming-card.js";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  FeishuSdkClient,
} from "../../../src/feishu/types.js";

function createMockStreamingClient(options?: { readonly updateDelayMs?: number }) {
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

  const maybeDelay = async () => {
    if (options?.updateDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.updateDelayMs));
    }
  };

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
            async (payload: {
              path: { card_id: string };
              data: { card: { data: string } };
            }) => {
              await maybeDelay();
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
          data: { message_id: `om_rep_${++msgSeq}`, thread_id: "omt_stream_1" },
        })),
        create: vi.fn(async () => ({
          code: 0,
          data: { message_id: `om_msg_${++msgSeq}`, thread_id: "omt_stream_2" },
        })),
      },
    },
  } as unknown as FeishuSdkClient;

  return { client, createdCards, updatedCards, streamedElements, settingsPatches };
}

function makePartialAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

describe("StreamingReplyCardSession & teeStreamForTurnEvents deduplication", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("prevents duplicate Thought and Answer blocks on OpenAI-completions / DeepSeek deferred thinking_end across a 2-round tool + answer turn", async () => {
    const mock = createMockStreamingClient();
    const session = new StreamingReplyCardSession(mock.client);
    await session.start({
      replyToMessageId: "om_root_deepseek",
      initialStatus: "Thinking...",
    });

    // Round 1 (stream_1): thinking -> tool execution
    await session.handleTurnEvent({
      type: "thinking_start",
      streamId: "stream_1",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "thinking_delta",
      streamId: "stream_1",
      contentIndex: 0,
      delta: "Need to inspect project status first.",
      fullThinking: "Need to inspect project status first.",
    });
    await session.handleTurnEvent({
      type: "thinking_end",
      streamId: "stream_1",
      contentIndex: 0,
      content: "Need to inspect project status first.",
      durationMs: 320,
    });
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_status_1",
      toolName: "bash",
      arguments: { command: "specovo-bot status" },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_status_1",
      toolName: "bash",
      arguments: { command: "specovo-bot status" },
      outputText: "All systems healthy.",
      isError: false,
      durationMs: 85,
    });

    // Round 2 (stream_2): OpenAI-completions / DeepSeek deferred thinking_end AFTER text_start/text_delta
    await session.handleTurnEvent({
      type: "thinking_start",
      streamId: "stream_2",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "thinking_delta",
      streamId: "stream_2",
      contentIndex: 0,
      delta: "Status is healthy; drafting final answer.",
      fullThinking: "Status is healthy; drafting final answer.",
    });
    await session.handleTurnEvent({
      type: "text_start",
      streamId: "stream_2",
      contentIndex: 1,
    });
    await session.handleTurnEvent({
      type: "text_delta",
      streamId: "stream_2",
      contentIndex: 1,
      delta: "Everything is healthy and ready to proceed.",
      fullText: "Everything is healthy and ready to proceed.",
    });
    // Deferred thinking_end emitted at HTTP stream close after text_start already closed the thinking block
    await session.handleTurnEvent({
      type: "thinking_end",
      streamId: "stream_2",
      contentIndex: 0,
      content: "Status is healthy; drafting final answer. (finalized)",
      durationMs: 781,
    });
    await session.handleTurnEvent({
      type: "text_end",
      streamId: "stream_2",
      contentIndex: 1,
      content: "Everything is healthy and ready to proceed.",
    });

    const finalCard = await session.complete(
      "Everything is healthy and ready to proceed.",
    );
    assertValidCardV2Schema(finalCard);
    expect(finalCard.config?.streaming_mode).toBe(false);

    // Strictly 4 blocks in exact chronological order: Thinking -> Tool -> Thinking -> Answer
    expect(finalCard.body.elements).toHaveLength(4);
    const [round1Think, round1Tool, round2Think, finalAnswer] =
      finalCard.body.elements;

    expect(round1Think?.tag).toBe("collapsible_panel");
    expect((round1Think as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((round1Think as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "Thought · 320ms",
    );
    expect(JSON.stringify(round1Think)).toContain(
      "Need to inspect project status first.",
    );

    expect(round1Tool?.tag).toBe("collapsible_panel");
    expect((round1Tool as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((round1Tool as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "✓ $ specovo-bot status · 85ms",
    );

    expect(round2Think?.tag).toBe("collapsible_panel");
    expect((round2Think as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((round2Think as CardKitV2CollapsiblePanel).header.title.content).toMatch(
      /^Thought · \d+ms$/,
    );
    // Updated in place with the verbatim content from deferred thinking_end (zero duplicate thinking block)
    expect(JSON.stringify(round2Think)).toContain(
      "Status is healthy; drafting final answer. (finalized)",
    );

    expect(finalAnswer?.tag).toBe("markdown");
    if (finalAnswer?.tag === "markdown") {
      expect(finalAnswer.content).toBe(
        "Everything is healthy and ready to proceed.",
      );
    }
  });

  it("serializes unawaited turn events and drains eventQueue before complete() finalizes blocks", async () => {
    const mock = createMockStreamingClient({ updateDelayMs: 10 });
    const session = new StreamingReplyCardSession(mock.client);
    await session.start({ replyToMessageId: "om_root_queue" });

    // Fire events without awaiting (matching teeStreamForTurnEvents fire-and-forget dispatch)
    void session.handleTurnEvent({
      type: "thinking_start",
      streamId: "stream_q",
      contentIndex: 0,
    });
    void session.handleTurnEvent({
      type: "thinking_delta",
      streamId: "stream_q",
      contentIndex: 0,
      delta: "Reasoning step",
      fullThinking: "Reasoning step",
    });
    void session.handleTurnEvent({
      type: "text_start",
      streamId: "stream_q",
      contentIndex: 1,
    });
    void session.handleTurnEvent({
      type: "text_delta",
      streamId: "stream_q",
      contentIndex: 1,
      delta: "Final reply.",
      fullText: "Final reply.",
    });
    void session.handleTurnEvent({
      type: "thinking_end",
      streamId: "stream_q",
      contentIndex: 0,
      content: "Reasoning step complete.",
    });
    void session.handleTurnEvent({
      type: "text_end",
      streamId: "stream_q",
      contentIndex: 1,
      content: "Final reply.",
    });

    const finalCard = await session.complete("Final reply.");
    expect(finalCard.body.elements).toHaveLength(2);
    expect(finalCard.body.elements[0]?.tag).toBe("collapsible_panel");
    expect(JSON.stringify(finalCard.body.elements[0])).toContain(
      "Reasoning step complete.",
    );
    expect(finalCard.body.elements[1]?.tag).toBe("markdown");
    if (finalCard.body.elements[1]?.tag === "markdown") {
      expect(finalCard.body.elements[1].content).toBe("Final reply.");
    }
  });

  it("updates an existing post-tool text block in complete() even when followed by a trailing thinking block", async () => {
    const mock = createMockStreamingClient();
    const session = new StreamingReplyCardSession(mock.client);
    await session.start({ replyToMessageId: "om_root_trailing" });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_1",
      toolName: "read",
      arguments: { path: "README.md" },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_1",
      toolName: "read",
      arguments: { path: "README.md" },
      outputText: "# SpecOvO",
      isError: false,
      durationMs: 10,
    });
    await session.handleTurnEvent({
      type: "text_start",
      streamId: "stream_tail",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "text_delta",
      streamId: "stream_tail",
      contentIndex: 0,
      delta: "Draft answer",
      fullText: "Draft answer",
    });
    // Late thinking block with distinct contentIndex arriving after text in the post-tool segment
    await session.handleTurnEvent({
      type: "thinking_end",
      streamId: "stream_tail",
      contentIndex: 2,
      content: "Late verification note.",
      durationMs: 50,
    });

    const finalCard = await session.complete("Final canonical answer.");
    // Must update the existing post-tool text block instead of appending a duplicate Answer block
    const markdownBlocks = finalCard.body.elements.filter(
      (el) => el.tag === "markdown",
    );
    expect(markdownBlocks).toHaveLength(1);
    if (markdownBlocks[0]?.tag === "markdown") {
      expect(markdownBlocks[0].content).toBe("Final canonical answer.");
    }
  });

  it("attaches unique streamId per stream and freezes thinking duration on text_start and toolcall_start in withStreamingTurnObserver", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);

    const emitted: StreamingTurnEvent[] = [];
    const mock = createMockStreamingClient();
    const session = new StreamingReplyCardSession(mock.client);
    await session.start({ replyToMessageId: "om_root_tee" });

    let streamCallCount = 0;
    const baseModels = {
      stream: vi.fn(() => {
        streamCallCount += 1;
        const source = createAssistantMessageEventStream();
        if (streamCallCount === 1) {
          // Round 1: thinking(0) -> toolcall_start(1) -> deferred thinking_end(0)
          const thinkingBlock = { type: "thinking" as const, thinking: "" };
          const toolBlock = {
            type: "toolCall" as const,
            id: "tc_1",
            name: "bash",
            arguments: { command: "echo hi" },
          };
          source.push({
            type: "thinking_start",
            contentIndex: 0,
            partial: makePartialAssistantMessage([thinkingBlock], "toolUse"),
          });
          setTimeout(() => {
            thinkingBlock.thinking = "Plan tool call";
            source.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "Plan tool call",
              partial: makePartialAssistantMessage([thinkingBlock], "toolUse"),
            });
          }, 250);
          setTimeout(() => {
            // Transition to tool call at t+400ms freezes thinking duration at 400ms
            source.push({
              type: "toolcall_start",
              contentIndex: 1,
              partial: makePartialAssistantMessage(
                [thinkingBlock, toolBlock],
                "toolUse",
              ),
            });
          }, 400);
          setTimeout(() => {
            // Deferred thinking_end at t+1000ms must report frozen 400ms, NOT 1000ms
            source.push({
              type: "thinking_end",
              contentIndex: 0,
              content: "Plan tool call",
              partial: makePartialAssistantMessage(
                [thinkingBlock, toolBlock],
                "toolUse",
              ),
            });
            source.end(
              makePartialAssistantMessage([thinkingBlock, toolBlock], "toolUse"),
            );
          }, 1000);
        } else {
          // Round 2: thinking(0) -> text_start(1) -> text_delta(1) -> deferred thinking_end(0) -> text_end(1)
          const thinkingBlock = { type: "thinking" as const, thinking: "" };
          const textBlock = { type: "text" as const, text: "" };
          source.push({
            type: "thinking_start",
            contentIndex: 0,
            partial: makePartialAssistantMessage([thinkingBlock]),
          });
          setTimeout(() => {
            thinkingBlock.thinking = "Review tool output";
            source.push({
              type: "thinking_delta",
              contentIndex: 0,
              delta: "Review tool output",
              partial: makePartialAssistantMessage([thinkingBlock]),
            });
          }, 300);
          setTimeout(() => {
            // Transition to text at t+405ms freezes thinking duration at 405ms
            source.push({
              type: "text_start",
              contentIndex: 1,
              partial: makePartialAssistantMessage([thinkingBlock, textBlock]),
            });
          }, 405);
          setTimeout(() => {
            textBlock.text = "Done!";
            source.push({
              type: "text_delta",
              contentIndex: 1,
              delta: "Done!",
              partial: makePartialAssistantMessage([thinkingBlock, textBlock]),
            });
          }, 605);
          setTimeout(() => {
            // Deferred thinking_end at t+781ms must report frozen 405ms
            source.push({
              type: "thinking_end",
              contentIndex: 0,
              content: "Review tool output",
              partial: makePartialAssistantMessage([thinkingBlock, textBlock]),
            });
            source.push({
              type: "text_end",
              contentIndex: 1,
              content: "Done!",
              partial: makePartialAssistantMessage([thinkingBlock, textBlock]),
            });
            source.end(makePartialAssistantMessage([thinkingBlock, textBlock]));
          }, 781);
        }
        return source;
      }),
      streamSimple: vi.fn(),
    } as unknown as Models;

    const observedModels = withStreamingTurnObserver(baseModels, () => (ev) => {
      emitted.push(ev);
      return session.handleTurnEvent(ev);
    });

    const dummyModel = {
      id: "deepseek-flash",
      name: "deepseek-flash",
      api: "openai-completions",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 64000,
      maxTokens: 8192,
      type: "chat",
    } as Model<"openai-completions">;

    // Drain Round 1 stream while advancing fake timers
    const s1 = observedModels.stream(dummyModel, { messages: [] });
    const drain1 = (async () => {
      for await (const _ of s1) {
        // consume stream
      }
    })();
    await vi.advanceTimersByTimeAsync(1100);
    await drain1;

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_1",
      toolName: "bash",
      arguments: { command: "echo hi" },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_1",
      toolName: "bash",
      arguments: { command: "echo hi" },
      outputText: "hi",
      isError: false,
      durationMs: 15,
    });

    // Drain Round 2 stream while advancing fake timers
    const s2 = observedModels.stream(dummyModel, { messages: [] });
    const drain2 = (async () => {
      for await (const _ of s2) {
        // consume stream
      }
    })();
    await vi.advanceTimersByTimeAsync(900);
    await drain2;

    const finalCard = await session.complete("Done!");

    const thinkingEnds = emitted.filter((e) => e.type === "thinking_end");
    expect(thinkingEnds).toHaveLength(2);
    expect(thinkingEnds[0]?.streamId).toBeTruthy();
    expect(thinkingEnds[1]?.streamId).toBeTruthy();
    expect(thinkingEnds[0]?.streamId).not.toBe(thinkingEnds[1]?.streamId);
    expect(thinkingEnds[0]?.durationMs).toBe(400);
    expect(thinkingEnds[1]?.durationMs).toBe(405);

    expect(finalCard.body.elements).toHaveLength(4);
    expect(
      (finalCard.body.elements[0] as CardKitV2CollapsiblePanel).header.title
        .content,
    ).toBe("Thought · 400ms");
    expect(
      (finalCard.body.elements[1] as CardKitV2CollapsiblePanel).header.title
        .content,
    ).toBe("✓ $ echo hi · 15ms");
    expect(
      (finalCard.body.elements[2] as CardKitV2CollapsiblePanel).header.title
        .content,
    ).toBe("Thought · 405ms");
    expect(finalCard.body.elements[3]?.tag).toBe("markdown");
    if (finalCard.body.elements[3]?.tag === "markdown") {
      expect(finalCard.body.elements[3].content).toBe("Done!");
    }
  });

  it("auto-collapses errored tool blocks in both streaming and completed phases while preserving red border and ✗ prefix", () => {
    const errorToolBlock = {
      id: "tl_0",
      kind: "tool" as const,
      toolCallId: "tc_err_1",
      toolName: "bash",
      status: "error" as const,
      title: "✗ $ pnpm test · 150ms",
      detailMarkdown: "```text\nAssertionError: expected false to be true\n```",
      durationMs: 150,
    };

    for (const phase of ["streaming", "completed"] as const) {
      const card = buildStreamingReplyCard({
        phase,
        blocks: [errorToolBlock],
        text: "Investigating failure.",
      });
      assertValidCardV2Schema(card);
      const panel = card.body.elements[0] as CardKitV2CollapsiblePanel;
      expect(panel.tag).toBe("collapsible_panel");
      expect(panel.expanded).toBe(false);
      expect(panel.border?.color).toBe("red");
      expect(panel.header.title.content).toBe("✗ $ pnpm test · 150ms");
    }
  });

  it("invokes lifecycleCallbacks across start/update/complete and seals pre-crash zombie streaming cards cleanly", async () => {
    const mock = createMockStreamingClient();
    const opened: Array<{ cardId: string; messageId?: string; sequence: number }> = [];
    const seqUpdates: number[] = [];
    const closed: string[] = [];

    const session = new StreamingReplyCardSession(mock.client, {
      stopActionPayload: { scope: "bound_group", projectId: "alpha", threadId: "omt_1" },
      lifecycleCallbacks: {
        onStreamOpened: (info) => opened.push(info),
        onStreamSequenceUpdated: (info) => seqUpdates.push(info.sequence),
        onStreamClosed: (info) => closed.push(info.cardId),
      },
    });

    const started = await session.start({ replyToMessageId: "om_root_1" });
    expect(opened.length).toBeGreaterThanOrEqual(1);
    expect(opened.at(-1)?.cardId).toBe(started.cardId);
    expect(opened.at(-1)?.messageId).toBeTruthy();

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_1",
      toolName: "bash",
      arguments: { command: "echo ok" },
    });
    expect(seqUpdates.length).toBeGreaterThanOrEqual(1);

    await session.complete("Finished cleanly.");
    expect(closed).toEqual([started.cardId]);

    // Simulate a second card that crashed mid-stream before complete() ran:
    // 1) Fallback path (without cardElement.update) seals card with streaming_mode=false and zero [ Stop ] button
    const zombieMockFallback = createMockStreamingClient();
    const zombie1 = new StreamingReplyCardSession(zombieMockFallback.client, {
      stopActionPayload: { scope: "bound_group", projectId: "alpha", threadId: "omt_z1" },
    });
    const z1Started = await zombie1.start({ replyToMessageId: "om_root_z1" });
    const sealed1 = await sealZombieStreamingCard({
      client: zombieMockFallback.client,
      cardId: z1Started.cardId,
      lastSequence: 5,
    });
    expect(sealed1).toBe(true);
    expect(zombieMockFallback.settingsPatches.at(-1)?.settings).toMatchObject({
      config: { streaming_mode: false },
    });
    const lastPushedCard = zombieMockFallback.updatedCards.get(z1Started.cardId)?.at(-1);
    expect(lastPushedCard?.config?.streaming_mode).toBe(false);
    expect(JSON.stringify(lastPushedCard)).not.toContain("str_stop_btn");

    // 2) In-place cardElement.update path replaces str_stop_row without wiping streamed blocks
    const elementUpdates: Array<{ cardId: string; elementId: string; element: string }> = [];
    const zombieMockInPlace = createMockStreamingClient();
    (
      zombieMockInPlace.client.cardkit.v1.cardElement as unknown as {
        update: (p: {
          path: { card_id: string; element_id: string };
          data: { element: string; sequence: number };
        }) => Promise<{ code: number }>;
      }
    ).update = vi.fn(async (p) => {
      elementUpdates.push({
        cardId: p.path.card_id,
        elementId: p.path.element_id,
        element: p.data.element,
      });
      return { code: 0 };
    });

    const sealed2 = await sealZombieStreamingCard({
      client: zombieMockInPlace.client,
      cardId: "card_zombie_inplace",
      lastSequence: 12,
    });
    expect(sealed2).toBe(true);
    expect(elementUpdates).toHaveLength(1);
    expect(elementUpdates[0]?.elementId).toBe("str_stop_row");
    expect(elementUpdates[0]?.element).toContain("Interrupted by service restart");
    expect(zombieMockInPlace.updatedCards.has("card_zombie_inplace")).toBe(false);
  });

  it("renders Subagent prompts untruncated, unifies Earlier steps (N) as a collapsed 1-line panel, folds completed root blocks before running Subagent steps, neutralizes non-Feishu Markdown images, and enforces <= 27 KB UTF-8 payload budget", () => {
    const longSubagentPrompt = Array.from(
      { length: 30 },
      (_, idx) => `Requirement #${idx + 1}: verify fulltext search indexing, keyboard navigation, and accessibility markers without clipping.`,
    ).join("\n");
    expect(longSubagentPrompt.length).toBeGreaterThan(2000);

    // 1. Under budget: 2000+ char Subagent prompt renders 100% untruncated & non-img_v* ![alt](path) is neutralized
    const writeTool = formatToolBlock({
      toolName: "write",
      arguments: {
        path: "review-acceptance.md",
        content: "# Acceptance\n\n1. Verified search.\n![Search results](./slide-fulltext-search-r6-results.png)\n![Valid key](img_v3_0238_valid_key_1)",
      },
      status: "done",
      outputText: "Wrote file.",
      durationMs: 12,
    });

    const underBudgetCard = buildStreamingReplyCard({
      phase: "streaming",
      blocks: [
        {
          id: "tl_0",
          kind: "tool",
          toolCallId: "tc_write_md",
          toolName: "write",
          status: "done",
          title: writeTool.title,
          detailMarkdown: writeTool.detailMarkdown,
          durationMs: 12,
        },
        {
          id: "sa_0",
          kind: "subagent",
          subagentId: "k9m2xp",
          description: "Implement course search",
          prompt: longSubagentPrompt,
          status: "running",
          children: [],
        },
      ],
      text: "",
      stopActionPayload: { projectId: "evoclass_viewer", threadId: "omt_1" },
    });
    assertValidCardV2Schema(underBudgetCard);
    const underBudgetJson = JSON.stringify(underBudgetCard);
    expect(underBudgetJson).toContain("Requirement #30: verify fulltext search indexing");
    expect(underBudgetJson).not.toContain("more lines)");
    // Non-img_v* Markdown image syntax is neutralized with \u200B so Feishu CardKit never throws "card contains invalid image keys"
    expect(underBudgetJson).not.toContain("![Search results](./slide-fulltext-search-r6-results.png)");
    expect(underBudgetJson).toContain("!\\u200b[Search results](./slide-fulltext-search-r6-results.png)".replace("\\u200b", JSON.stringify("\u200B").slice(1, -1)));
    // Valid Feishu img_v3_* key remains untouched
    expect(underBudgetJson).toContain("![Valid key](img_v3_0238_valid_key_1)");

    // 2. Swapped Level 2 before Level 3: 24 completed root blocks + running Subagent with 20 completed + 1 active child
    // Raw tags: 24 * 4 (96) + 4 (sa) + 1 (prompt) + 21 * 4 (84) + 4 (stop) = 189 > 185 threshold.
    // Level 2 MUST fold completed root blocks into `trace_col` ("Earlier steps (N)") BEFORE touching running Subagent children!
    const makeTool = (idPrefix: string, idx: number, status: "done" | "running"): StreamingToolBlock => ({
      id: `${idPrefix}_${idx}`,
      kind: "tool",
      toolCallId: `call_${idPrefix}_${idx}`,
      toolName: "bash",
      status,
      title: `${status === "running" ? "⋯" : "✓"} $ echo ${idPrefix}-${idx}`,
      detailMarkdown: `\`\`\`text\n${idPrefix}-${idx}\n\`\`\``,
      durationMs: 10,
    });

    const rootSetupBlocks: StreamingTurnBlock[] = Array.from({ length: 24 }, (_, idx) =>
      makeTool("root", idx, "done"),
    );
    const runningSubagentModerate: StreamingSubagentBlock = {
      id: "sa_0",
      kind: "subagent",
      subagentId: "r7n4q1",
      description: "Verify search in Chromium",
      prompt: "Run live browser suite",
      status: "running",
      children: [
        ...Array.from({ length: 20 }, (_, idx) => makeTool("sa_tl", idx, "done")),
        makeTool("sa_tl", 99, "running"),
      ],
    };

    const level2Card = buildStreamingReplyCard({
      phase: "streaming",
      blocks: [...rootSetupBlocks, runningSubagentModerate],
      text: "",
      stopActionPayload: { projectId: "evoclass_viewer", threadId: "omt_2" },
    });
    assertValidCardV2Schema(level2Card);
    const rootEarlierPanel = level2Card.body.elements[0] as CardKitV2CollapsiblePanel;
    expect(rootEarlierPanel.tag).toBe("collapsible_panel");
    expect(rootEarlierPanel.element_id).toBe("trace_col");
    expect(rootEarlierPanel.expanded).toBe(false);
    expect(rootEarlierPanel.header.title.content).toMatch(/^Earlier steps \(\d+\)$/);

    const saPanelLevel2 = level2Card.body.elements.find(
      (el) => el.tag === "collapsible_panel" && el.element_id === "sa_0",
    ) as CardKitV2CollapsiblePanel;
    expect(saPanelLevel2.expanded).toBe(true);
    // Zero child steps inside the running Subagent were folded yet!
    expect(
      saPanelLevel2.elements.some(
        (el) =>
          el.tag === "collapsible_panel" &&
          el.header.title.content.startsWith("Earlier steps"),
      ),
    ).toBe(false);
    // 1 collapsed `Task prompt` panel + 21 un-folded child step panels = 22 panels
    expect(
      saPanelLevel2.elements.filter((el) => el.tag === "collapsible_panel"),
    ).toHaveLength(22);

    // 3. Level 3: When the running Subagent itself has 48 child steps, its older children fold into
    // the exact same reusable 1-line collapsed `collapsible_panel` (`Earlier steps (N)`, `expanded: false`)!
    const runningSubagentLarge: StreamingSubagentBlock = {
      ...runningSubagentModerate,
      children: [
        ...Array.from({ length: 47 }, (_, idx) => makeTool("sa_tl", idx, "done")),
        makeTool("sa_tl", 99, "running"),
      ],
    };
    const level3Card = buildStreamingReplyCard({
      phase: "streaming",
      blocks: [...rootSetupBlocks, runningSubagentLarge],
      text: "",
      stopActionPayload: { projectId: "evoclass_viewer", threadId: "omt_3" },
    });
    assertValidCardV2Schema(level3Card);
    const saPanelLevel3 = level3Card.body.elements.find(
      (el) => el.tag === "collapsible_panel" && el.element_id === "sa_0",
    ) as CardKitV2CollapsiblePanel;
    const childEarlierPanel = saPanelLevel3.elements.find(
      (el) =>
        el.tag === "collapsible_panel" &&
        el.header.title.content.startsWith("Earlier steps ("),
    ) as CardKitV2CollapsiblePanel | undefined;
    expect(childEarlierPanel).toBeDefined();
    expect(childEarlierPanel?.tag).toBe("collapsible_panel");
    expect(childEarlierPanel?.expanded).toBe(false);

    // 4. 30 KB UTF-8 Byte-Ceiling Protection (even with multi-byte CJK blocks > 60 KB raw UTF-8)
    const hugeCjkChunk = "这是一段非常详细的中文架构推理与验证输出日志，用于测试飞书卡片三十千字节体积上限保护。\n".repeat(
      450,
    );
    expect(Buffer.byteLength(hugeCjkChunk, "utf8")).toBeGreaterThan(45_000);
    const oversizedCard = buildStreamingReplyCard({
      phase: "completed",
      blocks: [
        {
          id: "thk_0",
          kind: "thinking",
          status: "done",
          content: hugeCjkChunk,
          durationMs: 1200,
        },
        {
          id: "sa_0",
          kind: "subagent",
          subagentId: "z9y8x7",
          description: "深度分析与回归验证",
          prompt: hugeCjkChunk,
          status: "done",
          children: [],
          summary: hugeCjkChunk,
          durationMs: 5400,
        },
        {
          id: "txt_0",
          kind: "text",
          status: "done",
          content: "已完成所有模块分析与修复，详见上方汇报。",
        },
      ],
      text: "已完成所有模块分析与修复，详见上方汇报。",
    });
    assertValidCardV2Schema(oversizedCard);
    expect(countCardKitTagNodes(oversizedCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const serializedBytes = Buffer.byteLength(JSON.stringify(oversizedCard), "utf8");
    expect(serializedBytes).toBeLessThanOrEqual(CARD_COALESCE_BYTE_THRESHOLD);
    expect(serializedBytes).toBeLessThan(30_720);
    expect(JSON.stringify(oversizedCard)).toContain("已完成所有模块分析与修复");
  });

  it("encodes a valid 48x48 animated transparent GIF89a spinner and supports showActivity: false waiting-bar mode with cached img_key upload and zero hidden-event API churn", async () => {
    // 1. Real Skia decoder verification of getSpinnerGifBuffer()
    const gifBuf = getSpinnerGifBuffer();
    expect(gifBuf.subarray(0, 6).toString("ascii")).toBe("GIF89a");
    expect(gifBuf[gifBuf.length - 1]).toBe(0x3b);
    expect(gifBuf.includes(Buffer.from("NETSCAPE2.0", "ascii"))).toBe(true);
    expect(gifBuf.length).toBeLessThan(4096);
    const decoded = await loadImage(gifBuf);
    expect(decoded.width).toBe(48);
    expect(decoded.height).toBe(48);

    // 2. StreamingReplyCardSession with showActivity: false + im.v1.image.create caching
    const mock = createMockStreamingClient();
    const imageCreateSpy = vi.fn(async (payload: { data: { image_type: string; image: Buffer } }) => {
      expect(payload.data.image_type).toBe("message");
      expect(payload.data.image.subarray(0, 6).toString("ascii")).toBe("GIF89a");
      return { code: 0, data: { image_key: "img_v3_0238_spinner_cached" } };
    });
    (mock.client.im as unknown as { v1: { image: { create: typeof imageCreateSpy } } }).v1 = {
      image: { create: imageCreateSpy },
    };

    const key1 = await ensureSpinnerImageKey(mock.client);
    const key2 = await ensureSpinnerImageKey(mock.client);
    expect(key1).toBe("img_v3_0238_spinner_cached");
    expect(key2).toBe("img_v3_0238_spinner_cached");
    expect(imageCreateSpy).toHaveBeenCalledTimes(1);

    const session = new StreamingReplyCardSession(mock.client, {
      showActivity: false,
      stopActionPayload: { scope: "bound_group", projectId: "evoclass_viewer", threadId: "omt_v1" },
    });
    const started = await session.start({
      replyToMessageId: "om_viewer_1",
      initialStatus: "Thinking...",
    });
    expect(imageCreateSpy).toHaveBeenCalledTimes(1);

    // Initial card has strictly 1 top-level element: borderless `str_stop_row` (no outer box, no dangling `<hr>` before content)
    const initialCard = mock.createdCards.get(started.cardId)!;
    assertValidCardV2Schema(initialCard);
    expect(initialCard.body.elements).toHaveLength(1);
    expect(initialCard.body.elements[0]).toMatchObject({
      tag: "column_set",
      element_id: "str_stop_row",
    });
    const initialJson = JSON.stringify(initialCard);
    expect(initialJson).not.toContain("interactive_container");
    expect(initialJson).not.toContain("str_act_hr");
    expect(initialJson).toContain('"transparent":true');
    expect(initialJson).toContain("img_v3_0238_spinner_cached");
    expect(initialJson).toContain("Working…");
    expect(initialJson).toContain("str_stop_btn");

    const streamsBeforeHiddenActivity = mock.streamedElements.length;

    // Orchestrator runs root steps (Thinking + 4 tools): intermediate thinking_delta tokens emit 0 element pushes,
    // while the borderless top 3+1 live action feed shows up to 3 concrete actions + active spinner (omitting `… N earlier steps` and completed `Thought`)!
    await session.handleTurnEvent({
      type: "thinking_start",
      streamId: "s_hide_1",
      contentIndex: 0,
    });
    for (let d = 0; d < 6; d += 1) {
      await session.handleTurnEvent({
        type: "thinking_delta",
        streamId: "s_hide_1",
        contentIndex: 0,
        delta: ` chunk-${d}`,
        fullThinking: `Internal reasoning hidden in viewer group chunk-${d}`,
      });
    }
    expect(mock.streamedElements.length).toBe(streamsBeforeHiddenActivity);
    const duringThinkingJson = JSON.stringify(mock.updatedCards.get(started.cardId)?.at(-1));
    expect(duringThinkingJson).toContain("Thinking…");
    expect(duringThinkingJson).not.toContain("Internal reasoning hidden");

    await session.handleTurnEvent({
      type: "thinking_end",
      streamId: "s_hide_1",
      contentIndex: 0,
      content: "Internal reasoning hidden in viewer group",
      durationMs: 220,
    });
    // Back-to-back completed thinking blocks leave zero `✓ Thought` history rows in the compact 3+1 action feed
    await session.handleTurnEvent({
      type: "thinking_start",
      streamId: "s_hide_1b",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "thinking_end",
      streamId: "s_hide_1b",
      contentIndex: 0,
      content: "Second adjacent reasoning block",
      durationMs: 90,
    });
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_hide_1",
      toolName: "bash",
      arguments: {
        command:
          'cd . && git status --short && specovo-bot stage apply --note "开始按变更包实现滑动翻页与手机端适配"',
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_hide_1",
      toolName: "bash",
      arguments: {
        command:
          'cd . && git status --short && specovo-bot stage apply --note "开始按变更包实现滑动翻页与手机端适配"',
      },
      outputText: "M src/app.ts",
      isError: false,
      durationMs: 35,
    });
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_hide_2",
      toolName: "read",
      arguments: { path: "spec/OVERVIEW.md", offset: 1, limit: 40 },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_hide_2",
      toolName: "read",
      arguments: { path: "spec/OVERVIEW.md", offset: 1, limit: 40 },
      outputText: "# Overview",
      isError: false,
      durationMs: 12,
    });
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_hide_3",
      toolName: "subagent_status",
      arguments: {},
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_hide_3",
      toolName: "subagent_status",
      arguments: {},
      outputText: "[]",
      isError: false,
      durationMs: 5,
    });
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_hide_4",
      toolName: "web_search",
      arguments: { queries: '["feishu cardkit 2.0", "ephemeral card"]' },
    });
    const duringFifthStep = mock.updatedCards.get(started.cardId)?.at(-1)!;
    assertValidCardV2Schema(duringFifthStep);
    const duringFifthJson = JSON.stringify(duringFifthStep);
    // Zero collapsible_panel elements for Thinking or Tool!
    expect(
      duringFifthStep.body.elements.filter((el) => el.tag === "collapsible_panel"),
    ).toHaveLength(0);
    // 3 concrete completed tool actions (`Switch stage → Apply`, `Read spec/OVERVIEW.md:1-40`, `Check Subagents`) + 1 active (`Searching "feishu cardkit 2.0" (+1)…`), with 0 rolled-off concrete actions yet (`str_wait_ear` omitted)!
    expect(duringFifthJson).not.toContain("earlier step");
    expect(duringFifthJson).not.toContain("str_wait_ear");
    expect(duringFifthJson).not.toContain("✓ Thought");
    expect(duringFifthJson).toContain('"width":"16px"');
    expect(duringFifthJson).toContain("<font color='grey'>✓</font>");
    expect(duringFifthJson).toContain("<font color='grey'>Switch stage → Apply</font>");
    expect(duringFifthJson).not.toContain("--note");
    expect(duringFifthJson).not.toContain("cd .");
    expect(duringFifthJson).toContain("<font color='grey'>Read spec/OVERVIEW.md:1-40</font>");
    expect(duringFifthJson).toContain("<font color='grey'>Check Subagents</font>");
    expect(duringFifthJson).toContain("Searching");
    expect(duringFifthJson).toContain("feishu cardkit 2.0");
    // Stationary top-right `[ Stop ]` column (`vertical_align: "top"`) inside `str_stop_row`
    const topStopRow = duringFifthStep.body.elements[0] as {
      tag: string;
      element_id?: string;
      columns?: Array<{ vertical_align?: string; elements?: Array<{ element_id?: string }> }>;
    };
    expect(topStopRow.tag).toBe("column_set");
    expect(topStopRow.element_id).toBe("str_stop_row");
    expect(topStopRow.columns?.[1]?.vertical_align).toBe("top");
    expect(topStopRow.columns?.[1]?.elements?.[0]?.element_id).toBe("str_stop_btn");
    // Zero inline-code backticks anywhere in compact progress rows
    expect(duringFifthJson).not.toContain("`");
    // Tool outputs never appear in compact mode
    expect(duringFifthJson).not.toContain("M src/app.ts");

    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_hide_4",
      toolName: "web_search",
      arguments: { queries: '["feishu cardkit 2.0", "ephemeral card"]' },
      outputText: "Search results...",
      isError: false,
      durationMs: 310,
    });

    // Orchestrator speaks, then spawns Subagent `k9m2xp`
    await session.handleTurnEvent({
      type: "text_start",
      streamId: "s_hide_2",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "text_delta",
      streamId: "s_hide_2",
      contentIndex: 0,
      delta: "先派 Subagent ",
    });
    const liveDuringText = mock.updatedCards.get(started.cardId)?.at(-1)!;
    expect(JSON.stringify(liveDuringText)).toContain("Generating reply…");
    expect(liveDuringText.body.elements[0]?.element_id).toBe("str_stop_row");
    expect(liveDuringText.body.elements[1]).toMatchObject({
      tag: "hr",
      element_id: "str_act_hr",
    });
    expect(liveDuringText.body.elements[2]?.tag).toBe("markdown");
    await session.handleTurnEvent({
      type: "text_end",
      streamId: "s_hide_2",
      contentIndex: 0,
      content: "先派 Subagent 检查全文检索实现。",
    });

    const fullTaskPrompt =
      "请完整检查全文检索模块的快捷键、无障碍焦点恢复以及移动端抽屉互斥行为，不要遗漏边界条件。".repeat(10);
    await session.handleTurnEvent({
      type: "subagent_start",
      subagentId: "k9m2xp",
      description: "检查全文检索实现",
      prompt: fullTaskPrompt,
    });

    // Child Thinking + 4 child tools (including upward `send_message` to `"main"`) roll inside `k9m2xp`'s compact ticker!
    await session.handleTurnEvent({
      type: "thinking_start",
      subagentId: "k9m2xp",
      streamId: "sa_s1",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "thinking_end",
      subagentId: "k9m2xp",
      streamId: "sa_s1",
      contentIndex: 0,
      content: "Subagent internal thought",
      durationMs: 110,
    });
    for (let idx = 1; idx <= 3; idx += 1) {
      await session.handleTurnEvent({
        type: "tool_start",
        subagentId: "k9m2xp",
        toolCallId: `sa_tc_${idx}`,
        toolName: "read",
        arguments: { path: `src/search-${idx}.ts` },
      });
      await session.handleTurnEvent({
        type: "tool_end",
        subagentId: "k9m2xp",
        toolCallId: `sa_tc_${idx}`,
        toolName: "read",
        arguments: { path: `src/search-${idx}.ts` },
        outputText: "export function search() {}",
        isError: false,
        durationMs: 18,
      });
    }
    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_up",
      toolName: "send_message",
      arguments: { id: "main", message: "正在核查焦点恢复与抽屉互斥" },
    });

    const liveDuringSubagent = mock.updatedCards.get(started.cardId)?.at(-1)!;
    assertValidCardV2Schema(liveDuringSubagent);
    const liveDuringSubagentJson = JSON.stringify(liveDuringSubagent);
    // Top-level ordering: borderless `[str_stop_row, str_act_hr]` sits at the VERY TOP, strictly ABOVE conversational text and `Subagent k9m2xp`!
    expect(liveDuringSubagent.body.elements[0]?.element_id).toBe("str_stop_row");
    expect(liveDuringSubagent.body.elements[1]).toMatchObject({
      tag: "hr",
      element_id: "str_act_hr",
    });
    expect(liveDuringSubagent.body.elements[2]?.tag).toBe("markdown");
    expect(liveDuringSubagent.body.elements[3]?.tag).toBe("collapsible_panel");
    // Both the running Subagent's borderless inner ticker (`sa_wi_0`) AND the root top ticker (`str_wait_ico`) are rendered without extra boxes or backticks!
    expect(liveDuringSubagentJson).not.toContain("interactive_container");
    expect(liveDuringSubagentJson).not.toContain("`");
    expect(liveDuringSubagentJson).toContain('"transparent":true');
    expect(liveDuringSubagentJson).toContain('"element_id":"sa_wi_0"');
    expect(liveDuringSubagentJson).toContain('"element_id":"str_wait_ico"');
    expect(liveDuringSubagentJson).toContain("Waiting for Subagent k9m2xp…");
    // Root has 4 completed concrete actions (`Switch stage → Apply` rolled off) -> top-left `⋮` + `+1 earlier` (`str_wait_ear`) appears above the 3 visible `✓` rows!
    expect(liveDuringSubagentJson).toContain("<font color='grey'>⋮</font>");
    expect(liveDuringSubagentJson).toContain('"element_id":"str_wait_ear"');
    expect(liveDuringSubagentJson).toContain("+1 earlier");
    expect(liveDuringSubagentJson).toContain("Reporting → Orchestrator…");
    expect(liveDuringSubagentJson).not.toContain("正在核查焦点恢复与抽屉互斥");
    expect(liveDuringSubagentJson).not.toContain("earlier step");
    expect(liveDuringSubagentJson).not.toContain("✓ Thought");
    expect(liveDuringSubagentJson).toContain("<font color='grey'>Read src/search-3.ts</font>");
    expect(liveDuringSubagentJson).toContain('"element_id":"sa_tsk_0"');
    expect(liveDuringSubagentJson).toContain("Task prompt");
    expect(liveDuringSubagentJson).toContain(fullTaskPrompt);

    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_up",
      toolName: "send_message",
      arguments: { id: "main", message: "正在核查焦点恢复与抽屉互斥" },
      outputText: "Message sent to main.",
      isError: false,
      durationMs: 8,
    });

    // Canonical multiline heredoc `herdr --session "$HERDR_SESSION" agent prompt ... --wait` + `agent wait` + `tab create` + errored command + long clipped command (no `……`)
    const canonicalHerdrHeredocCmd = [
      "PROMPT=$(cat <<'EOF'",
      "Implement reader swipe page turn and run pnpm test",
      "EOF",
      ")",
      'herdr --session "$HERDR_SESSION" agent prompt "$SPECOVO_HERDR_CODER_PANE_ID" "$PROMPT" --wait --timeout 300000',
      'herdr --session "$HERDR_SESSION" agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 250',
    ].join("\n");
    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_prompt",
      toolName: "bash",
      arguments: { command: canonicalHerdrHeredocCmd },
    });
    const duringHerdrPromptJson = JSON.stringify(
      mock.updatedCards.get(started.cardId)?.at(-1),
    );
    expect(duringHerdrPromptJson).toContain("Dispatching to Coder…");
    expect(duringHerdrPromptJson).not.toContain("PROMPT=");
    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_prompt",
      toolName: "bash",
      arguments: { command: canonicalHerdrHeredocCmd },
      outputText: "ok",
      isError: false,
      durationMs: 1200,
    });

    const reviewerTabCmd = [
      'herdr --session "$HERDR_SESSION" tab create \\',
      '  --workspace "$SPECOVO_HERDR_WORKSPACE_ID" \\',
      '  --label "reviewer-r1" \\',
      '  --no-focus',
    ].join("\n");
    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_rev",
      toolName: "bash",
      arguments: { command: reviewerTabCmd },
    });
    expect(
      JSON.stringify(mock.updatedCards.get(started.cardId)?.at(-1)),
    ).toContain("Opening Reviewer tab…");
    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_rev",
      toolName: "bash",
      arguments: { command: reviewerTabCmd },
      outputText: "{}",
      isError: false,
      durationMs: 40,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_wait",
      toolName: "bash",
      arguments: {
        command:
          'herdr --session "$HERDR_SESSION" agent wait "$SPECOVO_HERDR_REVIEWER_PREFIX" --timeout 300000',
      },
    });
    expect(
      JSON.stringify(mock.updatedCards.get(started.cardId)?.at(-1)),
    ).toContain("Waiting for Reviewer…");
    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_herdr_wait",
      toolName: "bash",
      arguments: {
        command:
          'herdr --session "$HERDR_SESSION" agent wait "$SPECOVO_HERDR_REVIEWER_PREFIX" --timeout 300000',
      },
      outputText: "done",
      isError: false,
      durationMs: 900,
    });

    const afterHerdrWaitJson = JSON.stringify(
      mock.updatedCards.get(started.cardId)?.at(-1),
    );
    expect(afterHerdrWaitJson).toContain("<font color='grey'>Dispatch to Coder</font>");
    expect(afterHerdrWaitJson).toContain("<font color='grey'>Open Reviewer tab</font>");
    expect(afterHerdrWaitJson).toContain("<font color='grey'>Reviewer turn completed</font>");

    const longShellCmd =
      "pnpm exec vitest run tests/feishu/cards/streaming-card.test.ts tests/feishu/cards/cards.test.ts --reporter=verbose";
    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_err",
      toolName: "bash",
      arguments: { command: longShellCmd },
    });
    const duringLongCmdJson = JSON.stringify(
      mock.updatedCards.get(started.cardId)?.at(-1),
    );
    expect(duringLongCmdJson).not.toContain("……");
    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "k9m2xp",
      toolCallId: "sa_tc_err",
      toolName: "bash",
      arguments: { command: longShellCmd },
      outputText: "1 test failed",
      isError: true,
      durationMs: 420,
    });
    const afterSubagentToolsJson = JSON.stringify(
      mock.updatedCards.get(started.cardId)?.at(-1),
    );
    // Rolling 3-history window: `Dispatch to Coder` rolled off once 4th step (`✗ Run ...`) finished, leaving `Open Reviewer tab`, `Reviewer turn completed`, and red `✗` + `Run ...`!
    expect(afterSubagentToolsJson).not.toContain("<font color='grey'>Dispatch to Coder</font>");
    expect(afterSubagentToolsJson).toContain("<font color='grey'>Open Reviewer tab</font>");
    expect(afterSubagentToolsJson).toContain("<font color='grey'>Reviewer turn completed</font>");
    expect(afterSubagentToolsJson).toContain("<font color='red'>✗</font>");
    expect(afterSubagentToolsJson).toContain("<font color='red'>Run pnpm exec vitest run");
    // Inside `k9m2xp`, 8 child concrete actions completed (3 visible + 5 rolled off) -> top-left `⋮` + `+5 earlier` (`sa_we_0`) appears!
    expect(afterSubagentToolsJson).toContain("<font color='grey'>⋮</font>");
    expect(afterSubagentToolsJson).toContain('"element_id":"sa_we_0"');
    expect(afterSubagentToolsJson).toContain("+5 earlier");

    // Verify flag-first `specovo-bot start --base main <slug>`, `card approval`, `finish --no-merge`, and `lark-cli` semantic phrases directly
    const vocabCheckCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: false,
      blocks: [
        {
          id: "tl_v1",
          kind: "tool",
          toolCallId: "v1",
          toolName: "bash",
          status: "done",
          title: "✓ $ specovo-bot start --base main refine-layout",
          detailMarkdown: " ",
        },
        {
          id: "tl_v2",
          kind: "tool",
          toolCallId: "v2",
          toolName: "bash",
          status: "done",
          title: "✓ $ lark-cli docs +fetch --doc-token dcn123 --as bot",
          detailMarkdown: " ",
        },
        {
          id: "tl_v3",
          kind: "tool",
          toolCallId: "v3",
          toolName: "bash",
          status: "done",
          title: "✓ $ specovo-bot finish --no-merge",
          detailMarkdown: " ",
        },
        {
          id: "tl_v4",
          kind: "tool",
          toolCallId: "v4",
          toolName: "bash",
          status: "running",
          title: "⋯ $ specovo-bot card --phase acceptance approval --file out.md",
          detailMarkdown: " ",
        },
      ],
      text: "",
    });
    const vocabJson = JSON.stringify(vocabCheckCard);
    expect(vocabJson).toContain("<font color='grey'>Start workflow refine-layout</font>");
    expect(vocabJson).toContain("<font color='grey'>Read Feishu doc</font>");
    expect(vocabJson).toContain("<font color='grey'>Finish workflow (keep branch)</font>");
    expect(vocabJson).toContain("Sending approval card…");
    // Verify quoted flag arguments, quoted >=22-char slugs, `herdr tab close` / `workspace list`, chained `tab close reviewer-r1` + `agent prompt CODER`, and clean fallback `Run <cmd>` quote preservation!
    const quoteEdgeCases: ReadonlyArray<readonly [string, string]> = [
      ['herdr --session "$HERDR_SESSION" tab close reviewer-r1', "✓ Close Reviewer tab"],
      ['herdr --session "$HERDR_SESSION" workspace list --json', "✓ Check Herdr workspace"],
      [
        'specovo-bot start --base "main" refine-compact-activity-layout',
        "✓ Start workflow refine-compact-activity-layout",
      ],
      [
        'specovo-bot start "refine-compact-activity-layout"',
        "✓ Start workflow refine-compact-activity-layout",
      ],
      [
        'specovo-bot card --workflow "feat-a" approval --phase plan --file out.md',
        "✓ Send approval card",
      ],
      [
        'git -C "worktrees/feat-a" status --short --branch',
        '✓ Run git -C "worktrees/feat-a" status --short --branch',
      ],
      ["node -e 'ok' --input-type=module", "✓ Run node -e 'ok' --input-type=module"],
      [
        [
          'herdr --session "$HERDR_SESSION" tab close reviewer-r1',
          "PROMPT=$(cat <<'EOF'",
          "Fix issue",
          "EOF",
          ")",
          'herdr --session "$HERDR_SESSION" agent prompt "$SPECOVO_HERDR_CODER_PANE_ID" "$PROMPT" --wait',
        ].join("\n"),
        "✓ Dispatch to Coder",
      ],
      // Opaque Herdr `<reviewerTabId>` (`"w1:t2"`) on `tab close` -> `Close Reviewer tab`
      ['herdr --session "$HERDR_SESSION" tab close "w1:t2"', "✓ Close Reviewer tab"],
      // Opaque Herdr `<reviewerPaneId>` (`"w1:p2"`) with `spec-verify` / `reviewer-report-r1.md` inside heredoc + >320-char `agent start` chain -> `Dispatch to Reviewer`
      [
        [
          'herdr --session "$HERDR_SESSION" agent start "${SPECOVO_HERDR_REVIEWER_PREFIX}1" --kind codex --pane "w1:p2" -- --no-alt-screen -C "." --add-dir "$SPECOVO_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR" --sandbox workspace-write --ask-for-approval never --config \'model_reasoning_effort="high"\'',
          "PROMPT=$(cat <<'EOF'",
          "Execute $SPECOVO_SKILLS_DIR/spec-verify/SKILL.md and save $SPECOVO_ARTIFACTS_DIR/swipe/reviewer-report-r1.md",
          "EOF",
          ")",
          'herdr --session "$HERDR_SESSION" agent prompt "w1:p2" "$PROMPT" --wait --timeout 300000',
        ].join("\n"),
        "✓ Dispatch to Reviewer",
      ],
      // Long `--note` preceding positional stage (`> 320` chars) -> `Switch stage → Apply`
      [
        `specovo-bot stage --note "${"实现并验证滑动翻页与手机文件夹打开适配细节说明".repeat(16)}" apply`,
        "✓ Switch stage → Apply",
      ],
      // Numeric `-m 1` on `git revert` is NOT stripped while backticks in `rg` are sanitized to single quotes
      ["git revert -m 1 abc1234", "✓ Run git revert -m 1 abc1234"],
      ["rg '`str_act_hr` divider' src/", "✓ Run rg ''str_act_hr' divider' src/"],
    ];
    for (const [cmd, expectedLabel] of quoteEdgeCases) {
      const formatted = formatToolBlock({
        toolName: "bash",
        arguments: { command: cmd },
        status: "done",
      });
      const probeCard = buildStreamingReplyCard({
        phase: "streaming",
        showActivity: false,
        blocks: [
          {
            id: "tl_q0",
            kind: "tool",
            toolCallId: "tq0",
            toolName: "bash",
            status: "done",
            ...formatted,
          },
        ],
        text: "",
      });
      const outerRow = probeCard.body.elements[0] as {
        columns?: Array<{
          elements?: Array<{
            columns?: Array<{ elements?: Array<{ content?: string }> }>;
          }>;
        }>;
      };
      const firstTimelineRow = outerRow.columns?.[0]?.elements?.[0];
      const iconContent = firstTimelineRow?.columns?.[0]?.elements?.[0]?.content ?? "";
      const histContent = firstTimelineRow?.columns?.[1]?.elements?.[0]?.content ?? "";
      expect(iconContent).toBe("<font color='grey'>✓</font>");
      expect(histContent).toBe(`<font color='grey'>${expectedLabel.replace(/^✓ /, "")}</font>`);
      expect(histContent).not.toContain("`");
      expect(histContent).not.toContain('…"');
      expect(histContent).not.toContain("…'");
    }

    // Two consecutive backtick-bearing `web_search` queries clipped at 48 chars MUST sanitize backticks so `<font>` tags never break
    const oddBacktickCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: false,
      blocks: [
        {
          id: "tl_bt1",
          kind: "tool",
          toolCallId: "bt1",
          toolName: "web_search",
          status: "done",
          ...formatToolBlock({
            toolName: "web_search",
            arguments: { query: "feishu cardkit 2.0element `streaming_mode_timeout_error` retry" },
            status: "done",
          }),
        },
        {
          id: "tl_bt2",
          kind: "tool",
          toolCallId: "bt2",
          toolName: "web_search",
          status: "done",
          ...formatToolBlock({
            toolName: "web_search",
            arguments: { query: "feishu cardkit 2.0element `card_update_sequence` retry" },
            status: "done",
          }),
        },
      ],
      text: "",
    });
    expect(JSON.stringify(oddBacktickCard)).not.toContain("`");

    // Subagent finishes and Orchestrator completes final reply -> ALL rolling tickers vanish cleanly!
    await session.handleTurnEvent({
      type: "subagent_end",
      subagentId: "k9m2xp",
      status: "done",
      summary: "检查完毕：快捷键、焦点恢复和抽屉互斥均符合预期。",
      durationMs: 4200,
    });
    await session.handleTurnEvent({
      type: "text_start",
      streamId: "s_hide_3",
      contentIndex: 0,
    });
    await session.handleTurnEvent({
      type: "text_end",
      streamId: "s_hide_3",
      contentIndex: 0,
      content: "Subagent 已核实完毕，可以进入验收。",
    });

    const completedCard = await session.complete("Subagent 已核实完毕，可以进入验收。");
    assertValidCardV2Schema(completedCard);
    const completedJson = JSON.stringify(completedCard);
    // All spinners, Stop button, and rolling Thinking/Tool inset boxes are gone; conversational text + collapsed Subagent dialogue remain!
    expect(completedJson).not.toContain("str_act_hr");
    expect(completedJson).not.toContain("str_wait_hst");
    expect(completedJson).not.toContain("str_wait_ear");
    expect(completedJson).not.toContain("sa_we_0");
    expect(completedJson).not.toContain("str_stop_row");
    expect(completedJson).not.toContain("img_v3_0238_spinner_cached");
    expect(completedJson).not.toContain("Working…");
    expect(completedJson).not.toContain("Waiting for Subagent");
    expect(completedJson).not.toContain("earlier step");
    expect(completedJson).not.toContain("git status --short");
    expect(completedJson).not.toContain("str_stop_btn");
    expect(completedJson).not.toContain("src/search-1.ts");
    expect(completedCard.body.elements).toHaveLength(3);
    expect(completedCard.body.elements[0]?.tag).toBe("markdown");
    const completedSa = completedCard.body.elements[1] as CardKitV2CollapsiblePanel;
    expect(completedSa.tag).toBe("collapsible_panel");
    expect(completedSa.expanded).toBe(false);
    expect(completedSa.border?.color).toBe("grey");
    expect(completedSa.header.title.content).toContain("✓ Subagent k9m2xp · 检查全文检索实现");
    // Collapsed `Task prompt` panel + `<font color='grey'>Result</font>` markdown inside completed Subagent
    expect(completedSa.elements.map((el) => el.tag)).toEqual(["collapsible_panel", "markdown"]);
    expect((completedSa.elements[0] as CardKitV2CollapsiblePanel).expanded).toBe(false);
    expect((completedSa.elements[0] as CardKitV2CollapsiblePanel).header.title.content).toBe(
      "Task prompt",
    );
    expect(JSON.stringify(completedSa.elements[1])).toContain("<font color='grey'>Result</font>");
    expect(completedCard.body.elements[2]?.tag).toBe("markdown");

    // Pure Q&A turn without Subagents under showActivity: false finishes with strictly 1 clean markdown element
    const qaCard = buildStreamingReplyCard({
      phase: "completed",
      showActivity: false,
      blocks: [
        { id: "thk_0", kind: "thinking", status: "done", content: "Hidden", durationMs: 100 },
        {
          id: "tl_0",
          kind: "tool",
          toolCallId: "tc_1",
          toolName: "read",
          status: "done",
          title: "✓ read README.md",
          detailMarkdown: "`README.md`",
          durationMs: 10,
        },
        { id: "txt_0", kind: "text", status: "done", content: "直接返回干净的最终回答。" },
      ],
      text: "直接返回干净的最终回答。",
    });
    assertValidCardV2Schema(qaCard);
    expect(qaCard.body.elements).toHaveLength(1);
    expect(qaCard.body.elements[0]).toMatchObject({
      tag: "markdown",
      content: "直接返回干净的最终回答。",
    });
  });

  it("enforces <= 27,000 UTF-8 bytes on blockless 15,600-char CJK completions, 50..160 multi-round CJK text blocks, and thinking_status image neutralization", async () => {
    const cjk15600 = "中文全文检索与多字节长度边界验证".repeat(975);
    expect(cjk15600.length).toBe(15_600);

    for (const showActivity of [true, false]) {
      const mock = createMockStreamingClient();
      const session = new StreamingReplyCardSession(mock.client, {
        showActivity,
        spinnerImgKey: "img_v3_0238_spinner",
      });
      await session.start({ replyToMessageId: "om_cjk_no_blocks" });
      const finalCard = await session.complete(cjk15600);
      assertValidCardV2Schema(finalCard);
      const utf8Bytes = Buffer.byteLength(JSON.stringify(finalCard), "utf8");
      expect(utf8Bytes).toBeLessThanOrEqual(CARD_COALESCE_BYTE_THRESHOLD);
    }

    for (const blockCount of [50, 160]) {
      const textBlocks: StreamingTurnBlock[] = Array.from({ length: blockCount }, (_, idx) => ({
        id: `txt_${idx}`,
        kind: "text" as const,
        status: "done" as const,
        content: `第 ${idx + 1} 轮复核输出：${"多字节中文段落与卡片序列化预算回归检查。".repeat(12)}`,
      }));
      const multiTextCard = buildStreamingReplyCard({
        phase: "completed",
        showActivity: true,
        blocks: textBlocks,
        text: "最终汇总",
      });
      assertValidCardV2Schema(multiTextCard);
      expect(countCardKitTagNodes(multiTextCard)).toBeLessThanOrEqual(185);
      expect(Buffer.byteLength(JSON.stringify(multiTextCard), "utf8")).toBeLessThanOrEqual(
        CARD_COALESCE_BYTE_THRESHOLD,
      );
    }

    const legacyStatusCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: true,
      currentStatus: "Inspecting ![shot](./status-shot.png) and ![ok](img_v3_0238_valid)",
      text: "",
    });
    assertValidCardV2Schema(legacyStatusCard);
    const statusBodyJson = JSON.stringify(legacyStatusCard.body);
    expect(statusBodyJson).not.toContain("![shot](./status-shot.png)");
    expect(statusBodyJson).toContain("![ok](img_v3_0238_valid)");

    // Active `running` Subagent followed by Orchestrator post-spawn ack (`[sa_0, txt_0]`)
    // MUST NEVER be folded into `Earlier steps (N)` even when >30 KB bytes trigger Level 5b bounding!
    const hugePrompt = `ACTIVE_SUBAGENT_PROMPT ${"深入检查多字节全文搜索与跨窗口焦点同步逻辑。".repeat(600)}`;
    for (const showActivity of [true, false]) {
      const activeSubagentCard = buildStreamingReplyCard({
        phase: "streaming",
        showActivity,
        spinnerImgKey: "img_v3_0238_spinner",
        stopActionPayload: { action: "stream.stop" },
        blocks: [
          {
            id: "sa_0",
            kind: "subagent",
            subagentId: "r9k2mp",
            description: "全文检索深查",
            status: "running",
            prompt: hugePrompt,
            children: [
              {
                id: "sa_thk_0",
                kind: "thinking",
                status: "streaming",
                content: "正在检查焦点状态机…".repeat(300),
              },
            ],
          },
          {
            id: "txt_0",
            kind: "text",
            status: "done",
            content: "已派 Subagent 执行核查，等待返回。",
          },
        ],
        text: "已派 Subagent 执行核查，等待返回。",
      });
      assertValidCardV2Schema(activeSubagentCard);
      expect(Buffer.byteLength(JSON.stringify(activeSubagentCard), "utf8")).toBeLessThanOrEqual(
        CARD_COALESCE_BYTE_THRESHOLD,
      );
      if (showActivity) {
        const firstEl = activeSubagentCard.body.elements[0] as CardKitV2CollapsiblePanel;
        expect(firstEl.tag).toBe("collapsible_panel");
        expect(firstEl.element_id).toBe("sa_0");
        expect(firstEl.expanded).toBe(true);
        expect(firstEl.header.title.content).toContain("● Subagent r9k2mp · 全文检索深查 · Running…");
      } else {
        expect(activeSubagentCard.body.elements[0]?.element_id).toBe("str_stop_row");
        expect(activeSubagentCard.body.elements[1]).toMatchObject({
          tag: "hr",
          element_id: "str_act_hr",
        });
        const subagentEl = activeSubagentCard.body.elements[2] as CardKitV2CollapsiblePanel;
        expect(subagentEl.tag).toBe("collapsible_panel");
        expect(subagentEl.element_id).toBe("sa_0");
        expect(subagentEl.expanded).toBe(true);
        expect(subagentEl.header.title.content).toContain("● Subagent r9k2mp · 全文检索深查 · Running…");
        expect(activeSubagentCard.body.elements[3]?.element_id).toBe("txt_0");
        expect(JSON.stringify(subagentEl)).not.toContain("interactive_container");
        expect(JSON.stringify(subagentEl)).toContain('"element_id":"sa_wi_0"');
      }
    }
  });

  it("preserves untruncated >700-char Subagent prompt and returned summary end-to-end through ThreadOrchestratorManager + streamOrchestratorTurnInThread", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-e2e-subagent-card-"));
    const specovoHome = path.join(tempRoot, "home");
    const repoDir = path.join(tempRoot, "repo");
    await fs.mkdir(repoDir, { recursive: true });

    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const longTaskPrompt = `TASK_PROMPT_START ${"请全面核查全文检索快捷键、跨 iframe 焦点恢复与移动端抽屉关闭逻辑。".repeat(22)} TASK_PROMPT_END_MARKER`;
    const longSubagentReport = `SUBAGENT_REPORT_START ${"已完成全链路验证：快捷键、焦点恢复、隐藏元素过滤与单文件离线构建均通过测试。".repeat(18)} SUBAGENT_REPORT_END_MARKER`;
    expect(longTaskPrompt.length).toBeGreaterThan(750);
    expect(longSubagentReport.length).toBeGreaterThan(700);

    let releaseSubagent!: () => void;
    const subagentGate = new Promise<void>((resolve) => {
      releaseSubagent = resolve;
    });

    let orchCalls = 0;
    let subCalls = 0;
    const router = (ctx: TranscriptContext) => {
      const isSubagent = JSON.stringify(ctx.messages).includes("<subagent_context>");
      if (!isSubagent) {
        orchCalls += 1;
        if (orchCalls === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("subagent_spawn", {
                description: "全文检索验证",
                task: longTaskPrompt,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (orchCalls === 2) {
          return fauxAssistantMessage("已启动 Subagent 执行核查。");
        }
        return fauxAssistantMessage("收到 Subagent 完整报告，全部通过。");
      }
      subCalls += 1;
      if (subCalls === 1) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "wait-for-orch-idle" })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage(longSubagentReport);
    };
    faux.setResponses(Array.from({ length: 10 }, () => router));

    const gatedBash: SandboxedBashExecutor = async (req) => {
      if (req.command === "wait-for-orch-idle") {
        await subagentGate;
      }
      return {
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
      };
    };

    const projectConfig = {
      name: "viewer",
      repoPath: repoDir,
      chatId: "oc_viewer_e2e",
      initialized: true,
      maintainers: ["ou_maint"],
      members: [],
    };

    const cardRegistry = new ThreadStreamingCardRegistry();
    let resolveQuiescent!: () => void;
    const quiescentDone = new Promise<void>((resolve) => {
      resolveQuiescent = resolve;
    });

    const mock = createMockStreamingClient();
    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: {
        workflow: {
          orchestrator: { provider: "faux", model: "faux-1" },
        },
        development: {
          coder: { harness: "claude", permission: "auto" },
        },
      },
      bashExecutor: gatedBash,
      onMailboxDelivery: async (ev) => {
        const releaseWake = cardRegistry.beginMailboxWake(ev.projectId, ev.threadId);
        await streamOrchestratorTurnInThread({
          client: mock.client,
          orchestrator: manager,
          registry: cardRegistry,
          projectId: ev.projectId,
          canonicalThreadId: ev.threadId,
          replyToMessageId: "om_root_sub_e2e",
          origin: "mailbox",
          showActivity: false,
          releaseMailboxWake: releaseWake,
          runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
            manager.handleThreadMessage({
              projectConfig,
              threadId: ev.threadId,
              senderId: `subagent:${ev.delivery.from}`,
              messageText: ev.delivery.content,
              onToolStep,
              onTextSnapshot,
              onTurnEvent,
            }),
        });
        resolveQuiescent();
      },
    });

    try {
      await streamOrchestratorTurnInThread({
        client: mock.client,
        orchestrator: manager,
        registry: cardRegistry,
        projectId: "viewer",
        canonicalThreadId: "omt_sub_e2e",
        replyToMessageId: "om_root_sub_e2e",
        origin: "user",
        showActivity: false,
        runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
          manager.handleThreadMessage({
            projectConfig,
            threadId: "omt_sub_e2e",
            senderId: "ou_maint",
            messageText: "帮我派 Subagent 检查全文检索",
            onToolStep,
            onTextSnapshot,
            onTurnEvent,
          }),
      });

      // Release Subagent strictly after Turn 1 yielded to idle so quiescent Mailbox continuation runs deterministically.
      releaseSubagent();
      await quiescentDone;

      const [cardId] = [...mock.createdCards.keys()];
      expect(cardId).toBeDefined();
      const finalCard = mock.updatedCards.get(cardId!)?.at(-1)!;
      assertValidCardV2Schema(finalCard);
      const finalJson = JSON.stringify(finalCard);
      expect(finalJson).toContain("TASK_PROMPT_START");
      expect(finalJson).toContain("TASK_PROMPT_END_MARKER");
      expect(finalJson).toContain("SUBAGENT_REPORT_START");
      expect(finalJson).toContain("SUBAGENT_REPORT_END_MARKER");
    } finally {
      await manager.closeAll();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps multi-subagent and parallel running child-tool bursts strictly under 200 tags and 27,000 UTF-8 bytes", () => {
    const heavyText = "Analyzing TypeScript module contracts and test coverage.\n".repeat(40);

    // 1. 8 concurrent running Subagents, each with 1 streaming Thinking + 2 running bash tools
    const eightSubagentsCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: true,
      stopActionPayload: {
        scope: "bound_group",
        projectId: "demo-app",
        threadId: "omt_burst_8",
      },
      blocks: Array.from({ length: 8 }, (_, i) => ({
        id: `sa_${i}`,
        kind: "subagent" as const,
        subagentId: `ag000${i}`,
        description: `Check pkg ${i}`,
        prompt: heavyText,
        status: "running" as const,
        children: [
          {
            id: `sa_thk_${i}`,
            kind: "thinking" as const,
            status: "streaming" as const,
            content: heavyText,
          },
          {
            id: `sa_tl_${i}_a`,
            kind: "tool" as const,
            toolCallId: `tc_${i}_a`,
            toolName: "bash",
            status: "running" as const,
            title: "⋯ $ grep -rn foo src/",
            detailMarkdown: "```bash\n" + heavyText + "\n```",
          },
          {
            id: `sa_tl_${i}_b`,
            kind: "tool" as const,
            toolCallId: `tc_${i}_b`,
            toolName: "bash",
            status: "running" as const,
            title: "⋯ $ grep -rn bar src/",
            detailMarkdown: "```bash\n" + heavyText + "\n```",
          },
        ],
      })),
      text: "",
    });
    assertValidCardV2Schema(eightSubagentsCard);
    expect(countCardKitTagNodes(eightSubagentsCard)).toBeLessThanOrEqual(185);
    expect(Buffer.byteLength(JSON.stringify(eightSubagentsCard), "utf8")).toBeLessThanOrEqual(
      27_000,
    );
    // All 8 active Subagent panels remain unfolded (no root Earlier steps folding of active panels)
    const eightJson = JSON.stringify(eightSubagentsCard);
    for (let i = 0; i < 8; i += 1) {
      expect(eightJson).toContain(`ag000${i}`);
    }

    // 2. 1 running Subagent with 32 parallel running bash tools (byte burst)
    const thirtyTwoToolsCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: true,
      stopActionPayload: {
        scope: "bound_group",
        projectId: "demo-app",
        threadId: "omt_burst_32",
      },
      blocks: [
        {
          id: "sa_0",
          kind: "subagent",
          subagentId: "ag_wide",
          description: "Parallel grep burst",
          prompt: heavyText,
          status: "running",
          children: Array.from({ length: 32 }, (_, c) => ({
            id: `tl_${c}`,
            kind: "tool" as const,
            toolCallId: `tc_${c}`,
            toolName: "bash",
            status: "running" as const,
            title: `⋯ $ grep -rn sym_${c} src/`,
            detailMarkdown: "```bash\n" + heavyText + "\n```",
          })),
        },
      ],
      text: "",
    });
    assertValidCardV2Schema(thirtyTwoToolsCard);
    expect(countCardKitTagNodes(thirtyTwoToolsCard)).toBeLessThanOrEqual(185);
    expect(Buffer.byteLength(JSON.stringify(thirtyTwoToolsCard), "utf8")).toBeLessThanOrEqual(
      27_000,
    );

    // 3. 1 running Subagent with 55 parallel running bash tools (tag burst > 200 without overflow guard)
    const fiftyFiveToolsCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: true,
      stopActionPayload: {
        scope: "bound_group",
        projectId: "demo-app",
        threadId: "omt_burst_55",
      },
      blocks: [
        {
          id: "sa_0",
          kind: "subagent",
          subagentId: "ag_mega",
          description: "Mega parallel tool burst",
          prompt: heavyText,
          status: "running",
          children: Array.from({ length: 55 }, (_, c) => ({
            id: `tl55_${c}`,
            kind: "tool" as const,
            toolCallId: `tc55_${c}`,
            toolName: "bash",
            status: "running" as const,
            title: `⋯ $ grep -rn mega_${c} src/`,
            detailMarkdown: "```bash\n" + heavyText + "\n```",
          })),
        },
      ],
      text: "",
    });
    assertValidCardV2Schema(fiftyFiveToolsCard);
    expect(countCardKitTagNodes(fiftyFiveToolsCard)).toBeLessThanOrEqual(185);
    expect(Buffer.byteLength(JSON.stringify(fiftyFiveToolsCard), "utf8")).toBeLessThanOrEqual(
      27_000,
    );
    expect(JSON.stringify(fiftyFiveToolsCard)).toContain("Earlier steps (");
    expect(JSON.stringify(fiftyFiveToolsCard)).toContain("mega_54");
  });

  it("renders custom Subagent/Mailbox/Web tools cleanly across verbose and compact modes (downward send_message steer vs wake, upward send_message -> Orchestrator, subagent_status (all), and web-access args)", async () => {
    const mock = createMockStreamingClient();
    const session = new StreamingReplyCardSession(mock.client, {
      showActivity: true,
    });
    const started = await session.start({ replyToMessageId: "om_custom_tools" });

    // 1. Spawn Subagent `a1b2c3`, then steer it via downward `send_message` while STILL running -> reuses single panel!
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_spawn_1",
      toolName: "subagent_spawn",
      arguments: {
        description: "Audit search index",
        task: "Inspect DOMParser indexer implementation.",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_spawn_1",
      toolName: "subagent_spawn",
      arguments: {
        description: "Audit search index",
        task: "Inspect DOMParser indexer implementation.",
      },
      outputText: JSON.stringify({ id: "a1b2c3", status: "running" }),
      isError: false,
      durationMs: 14,
    });
    await session.handleTurnEvent({
      type: "subagent_start",
      subagentId: "a1b2c3",
      toolCallId: "tc_spawn_1",
      description: "Audit search index",
      prompt: "Inspect DOMParser indexer implementation.",
    });

    // Steer while running: must NOT create a duplicate second `Subagent a1b2c3` panel!
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_steer_1",
      toolName: "send_message",
      arguments: {
        id: "a1b2c3",
        message: "Also verify display:none handling.",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_steer_1",
      toolName: "send_message",
      arguments: {
        id: "a1b2c3",
        message: "Also verify display:none handling.",
      },
      outputText: "Message sent to a1b2c3.",
      isError: false,
      durationMs: 6,
    });

    // Upward `send_message` from Subagent to `"main"` renders `send_message → Orchestrator`
    await session.handleTurnEvent({
      type: "tool_start",
      subagentId: "a1b2c3",
      toolCallId: "sa_up_1",
      toolName: "send_message",
      arguments: { id: "main", message: "Confirmed DOMParser & display:none behavior." },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      subagentId: "a1b2c3",
      toolCallId: "sa_up_1",
      toolName: "send_message",
      arguments: { id: "main", message: "Confirmed DOMParser & display:none behavior." },
      outputText: "Message sent to main.",
      isError: false,
      durationMs: 5,
    });

    await session.handleTurnEvent({
      type: "subagent_end",
      subagentId: "a1b2c3",
      status: "done",
      summary: "Round 1 audit complete.",
      durationMs: 1200,
    });

    // 2. `subagent_status({})` (no id) + `get_search_content` with urlIndex & query + `fetch_content` stringified urls
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_stat_all",
      toolName: "subagent_status",
      arguments: {},
    });
    const statRunningJson = JSON.stringify(mock.updatedCards.get(started.cardId)?.at(-1));
    expect(statRunningJson).toContain("⋯ subagent_status (all)");
    expect(statRunningJson).toContain("Inspecting direct subagents");

    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_stat_all",
      toolName: "subagent_status",
      arguments: {},
      outputText: JSON.stringify([{ id: "a1b2c3", status: "idle", description: "Audit search index" }]),
      isError: false,
      durationMs: 3,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_fetch_str",
      toolName: "fetch_content",
      arguments: { urls: '["https://open.feishu.cn/doc/cardkit"]' },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_fetch_str",
      toolName: "fetch_content",
      arguments: { urls: '["https://open.feishu.cn/doc/cardkit"]' },
      outputText: "Fetched 1 page (responseId: resp_99)",
      isError: false,
      durationMs: 95,
    });

    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_get_srch",
      toolName: "get_search_content",
      arguments: { responseId: "resp_99", urlIndex: 0, query: "ephemeral delete" },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_get_srch",
      toolName: "get_search_content",
      arguments: { responseId: "resp_99", urlIndex: 0, query: "ephemeral delete" },
      outputText: "Matched passage.",
      isError: false,
      durationMs: 11,
    });

    // 3. Waking completed `a1b2c3` via `send_message` creates Round 2 panel preserving `↳ Audit search index`!
    await session.handleTurnEvent({
      type: "tool_start",
      toolCallId: "tc_wake_2",
      toolName: "send_message",
      arguments: {
        id: "a1b2c3",
        message: "Run one final regression check.",
      },
    });
    await session.handleTurnEvent({
      type: "tool_end",
      toolCallId: "tc_wake_2",
      toolName: "send_message",
      arguments: {
        id: "a1b2c3",
        message: "Run one final regression check.",
      },
      outputText: "Message sent to a1b2c3.",
      isError: false,
      durationMs: 7,
    });
    await session.handleTurnEvent({
      type: "subagent_end",
      subagentId: "a1b2c3",
      status: "done",
      summary: "Round 2 regression check passed.",
      durationMs: 600,
    });

    const finalCard = await session.complete("All custom tools verified.");
    assertValidCardV2Schema(finalCard);
    const saPanels = finalCard.body.elements.filter(
      (el): el is CardKitV2CollapsiblePanel =>
        el.tag === "collapsible_panel" && Boolean(el.element_id?.startsWith("sa_")),
    );
    // Strictly 2 Subagent panels (Round 1 steered in-place + Round 2 woken with `↳ Audit search index`), zero stuck `Running…`!
    expect(saPanels).toHaveLength(2);
    expect(saPanels[0]!.header.title.content).toContain("✓ Subagent a1b2c3 · Audit search index");
    expect(JSON.stringify(saPanels[0]!)).toContain("Task prompt · +1 follow-up");
    expect(JSON.stringify(saPanels[0]!)).toContain("↳ Follow-up:");
    expect(JSON.stringify(saPanels[0]!)).toContain("Also verify display:none handling.");
    expect(JSON.stringify(saPanels[0]!)).toContain("send_message → Orchestrator");
    expect(JSON.stringify(saPanels[0]!)).not.toContain("send_message → main");
    expect(saPanels[1]!.header.title.content).toContain(
      "✓ Subagent a1b2c3 · ↳ Audit search index",
    );

    const finalJson = JSON.stringify(finalCard);
    expect(finalJson).toContain("✓ subagent_status (all)");
    expect(finalJson).toContain("```json\\n[\\n  {\\n    \\\"id\\\": \\\"a1b2c3\\\"");
    expect(finalJson).toContain("https://open.feishu.cn/doc/cardkit");
    expect(finalJson).toContain('resp_99 query=\\"ephemeral delete\\" url#0');

    // 4. `showActivity: false` tag-overflow stress check (55 running Subagents + 40 hidden root steps):
    // hidden root Thinking & Tool steps MUST NEVER leak into a root `Earlier steps (N)` collapsible_panel!
    const stressBlocks: StreamingTurnBlock[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `thk_h_${i}`,
        kind: "thinking" as const,
        status: "done" as const,
        content: `SECRET_HIDDEN_THOUGHT_${i}`,
        durationMs: 50,
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `tl_h_${i}`,
        kind: "tool" as const,
        toolCallId: `tc_h_${i}`,
        toolName: "bash",
        status: "done" as const,
        title: `✓ $ SECRET_HIDDEN_TOOL_${i} · 10ms`,
        detailMarkdown: `\`\`\`bash\nSECRET_HIDDEN_TOOL_${i}\n\`\`\``,
        durationMs: 10,
      })),
      ...Array.from({ length: 55 }, (_, i) => ({
        id: `sa_stress_${i}`,
        kind: "subagent" as const,
        subagentId: `sg${String(i).padStart(4, "0")}`,
        description: `Parallel task ${i}`,
        prompt: `Run task ${i}`,
        status: "running" as const,
        children: [],
      })),
    ];
    const stressCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: false,
      spinnerImgKey: "img_v3_0238_spinner",
      stopActionPayload: { scope: "bound_group", projectId: "demo-app", threadId: "omt_stress" },
      blocks: stressBlocks,
      text: "",
    });
    assertValidCardV2Schema(stressCard);
    expect(countCardKitTagNodes(stressCard)).toBeLessThanOrEqual(185);
    expect(Buffer.byteLength(JSON.stringify(stressCard), "utf8")).toBeLessThanOrEqual(
      CARD_COALESCE_BYTE_THRESHOLD,
    );
    expect(stressCard.body.elements[0]?.element_id).toBe("str_stop_row");
    expect(stressCard.body.elements[1]?.element_id).toBe("str_act_hr");
    const stressBodyBelowActivity = JSON.stringify(stressCard.body.elements.slice(2));
    expect(stressBodyBelowActivity).not.toContain("SECRET_HIDDEN_THOUGHT_");
    expect(stressBodyBelowActivity).not.toContain("SECRET_HIDDEN_TOOL_");
    expect(JSON.stringify(stressCard)).not.toContain("SECRET_HIDDEN_THOUGHT_");

    // 5. Concurrent running Subagents each with 5+ inner child actions under `showActivity: false` stay strictly `<= 185` tags!
    const multiSubBlocks: StreamingTurnBlock[] = Array.from({ length: 7 }, (_, i) => ({
      id: `sa_conc_${i}`,
      kind: "subagent" as const,
      subagentId: `sc${String(i).padStart(4, "0")}`,
      description: `Concurrent task ${i}`,
      prompt: `Run concurrent task ${i}`,
      status: "running" as const,
      children: Array.from({ length: 6 }, (__, c) => ({
        id: `sa_tl_${i}_${c}`,
        kind: "tool" as const,
        toolCallId: `tc_${i}_${c}`,
        toolName: "read",
        status: c === 5 ? ("running" as const) : ("done" as const),
        title: `✓ read src/mod-${c}.ts`,
        detailMarkdown: "`src/mod.ts`",
      })),
    }));
    const multiSubCard = buildStreamingReplyCard({
      phase: "streaming",
      showActivity: false,
      spinnerImgKey: "img_v3_0238_spinner",
      stopActionPayload: { scope: "bound_group", projectId: "demo-app", threadId: "omt_multi" },
      blocks: multiSubBlocks,
      text: "",
    });
    assertValidCardV2Schema(multiSubCard);
    expect(countCardKitTagNodes(multiSubCard)).toBeLessThanOrEqual(185);
  });

  it("renders upward 6-char Parent ID send_message as 'send_message → Orchestrator' and preserves '↳ <description>' across real isResume subagent_start end-to-end", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "specovo-e2e-custom-tools-"));
    const specovoHome = path.join(tempRoot, "home");
    const repoDir = path.join(tempRoot, "repo");
    await fs.mkdir(repoDir, { recursive: true });

    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    const models = createModels();
    models.setProvider(faux.provider);

    let releaseRound1!: () => void;
    const round1Gate = new Promise<void>((resolve) => {
      releaseRound1 = resolve;
    });
    let releaseAfterUpwardMsg!: () => void;
    const afterUpwardMsgGate = new Promise<void>((resolve) => {
      releaseAfterUpwardMsg = resolve;
    });
    let releaseRound2!: () => void;
    const round2Gate = new Promise<void>((resolve) => {
      releaseRound2 = resolve;
    });

    let capturedParentId = "";
    let capturedSubagentId = "";
    let orchTurnCalls = 0;
    let subTurnCalls = 0;

    const router = (ctx: TranscriptContext) => {
      const serialized = JSON.stringify(ctx.messages);
      const isSubagent = serialized.includes("<subagent_context>");
      if (!isSubagent) {
        orchTurnCalls += 1;
        if (orchTurnCalls === 1) {
          return fauxAssistantMessage(
            [
              fauxToolCall("subagent_spawn", {
                description: "Audit search index",
                task: "Inspect DOMParser indexer.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (orchTurnCalls === 2) {
          const spawnOut = JSON.stringify(ctx.messages.at(-1) ?? "");
          const idMatch = /"id\\":\\"([a-z0-9]{6})\\"/.exec(spawnOut);
          if (idMatch?.[1]) {
            capturedSubagentId = idMatch[1];
          }
          return fauxAssistantMessage("Spawned Subagent for Round 1.");
        }
        if (orchTurnCalls === 3) {
          return fauxAssistantMessage("Noted interim upward Subagent message.");
        }
        if (orchTurnCalls === 4) {
          return fauxAssistantMessage(
            [
              fauxToolCall("send_message", {
                id: capturedSubagentId,
                message: "Run Round 2 focus check.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (orchTurnCalls === 5) {
          return fauxAssistantMessage("Woke Subagent for Round 2.");
        }
        return fauxAssistantMessage("Both Subagent rounds verified.");
      }

      subTurnCalls += 1;
      const parentMatch = /Parent ID:\s*([a-z0-9]{6})/.exec(serialized);
      if (parentMatch?.[1]) {
        capturedParentId = parentMatch[1];
      }
      if (subTurnCalls === 1) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "wait-round-1" })],
          { stopReason: "toolUse" },
        );
      }
      if (subTurnCalls === 2) {
        return fauxAssistantMessage(
          [
            fauxToolCall("send_message", {
              id: capturedParentId,
              message: "Interim upward status update from Subagent.",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (subTurnCalls === 3) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "wait-after-upward" })],
          { stopReason: "toolUse" },
        );
      }
      if (subTurnCalls === 4) {
        return fauxAssistantMessage("Round 1 Subagent report.");
      }
      if (subTurnCalls === 5) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: "wait-round-2" })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Round 2 Subagent report.");
    };
    faux.setResponses(Array.from({ length: 16 }, () => router));

    const gatedBash: SandboxedBashExecutor = async (req) => {
      if (req.command === "wait-round-1") {
        await round1Gate;
      } else if (req.command === "wait-after-upward") {
        await afterUpwardMsgGate;
      } else if (req.command === "wait-round-2") {
        await round2Gate;
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };

    const projectConfig = {
      name: "viewer",
      repoPath: repoDir,
      chatId: "oc_viewer_e2e_tools",
      initialized: true,
      maintainers: ["ou_maint"],
      members: [],
    };

    const cardRegistry = new ThreadStreamingCardRegistry();
    let completedDeliveries = 0;
    let resolveAllDone!: () => void;
    const allDone = new Promise<void>((resolve) => {
      resolveAllDone = resolve;
    });

    const mock = createMockStreamingClient();
    const manager = new ThreadOrchestratorManager({
      specovoHome,
      models,
      globalConfig: {
        workflow: {
          orchestrator: { provider: "faux", model: "faux-1" },
        },
        development: {
          coder: { harness: "claude", permission: "auto" },
        },
      },
      bashExecutor: gatedBash,
      onMailboxDelivery: async (ev) => {
        const isTerminalSubagentDelivery = ev.delivery.kind !== "message";
        if (isTerminalSubagentDelivery) {
          completedDeliveries += 1;
        }
        const releaseWake = cardRegistry.beginMailboxWake(ev.projectId, ev.threadId);
        await streamOrchestratorTurnInThread({
          client: mock.client,
          orchestrator: manager,
          registry: cardRegistry,
          projectId: ev.projectId,
          canonicalThreadId: ev.threadId,
          replyToMessageId: "om_root_tools_e2e",
          origin: "mailbox",
          showActivity: true,
          releaseMailboxWake: releaseWake,
          runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
            manager.handleThreadMessage({
              projectConfig,
              threadId: ev.threadId,
              senderId: `subagent:${ev.delivery.from}`,
              messageText: ev.delivery.content,
              onToolStep,
              onTextSnapshot,
              onTurnEvent,
            }),
        });
        if (!isTerminalSubagentDelivery) {
          releaseAfterUpwardMsg();
        } else if (completedDeliveries === 1) {
          releaseRound2();
        } else if (completedDeliveries >= 2) {
          resolveAllDone();
        }
      },
    });

    try {
      await streamOrchestratorTurnInThread({
        client: mock.client,
        orchestrator: manager,
        registry: cardRegistry,
        projectId: "viewer",
        canonicalThreadId: "omt_tools_e2e",
        replyToMessageId: "om_root_tools_e2e",
        origin: "user",
        showActivity: true,
        runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
          manager.handleThreadMessage({
            projectConfig,
            threadId: "omt_tools_e2e",
            senderId: "ou_maint",
            messageText: "Run two-round Subagent audit",
            onToolStep,
            onTextSnapshot,
            onTurnEvent,
          }),
      });

      releaseRound1();
      await allDone;

      expect(capturedParentId).toMatch(/^[a-z0-9]{6}$/);
      expect(capturedSubagentId).toMatch(/^[a-z0-9]{6}$/);

      const [cardId] = [...mock.createdCards.keys()];
      expect(cardId).toBeDefined();
      const finalCard = mock.updatedCards.get(cardId!)?.at(-1)!;
      assertValidCardV2Schema(finalCard);
      const finalJson = JSON.stringify(finalCard);

      // 1. Real 6-char Parent ID upward `send_message` renders `send_message → Orchestrator` (never raw 6-char rootId!)
      expect(finalJson).toContain("send_message → Orchestrator");
      expect(finalJson).not.toContain(`send_message → ${capturedParentId}`);

      // 2. Round 2 woken Subagent panel preserves `↳ Audit search index` across real `isResume: true` `subagent_start`!
      const saPanels = finalCard.body.elements.filter(
        (el): el is CardKitV2CollapsiblePanel =>
          el.tag === "collapsible_panel" && Boolean(el.element_id?.startsWith("sa_")),
      );
      expect(saPanels).toHaveLength(2);
      expect(saPanels[0]!.header.title.content).toContain(
        `✓ Subagent ${capturedSubagentId} · Audit search index`,
      );
      expect(saPanels[1]!.header.title.content).toContain(
        `✓ Subagent ${capturedSubagentId} · ↳ Audit search index`,
      );
    } finally {
      await manager.closeAll();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });
});

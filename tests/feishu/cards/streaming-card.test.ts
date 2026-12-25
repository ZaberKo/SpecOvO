import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { withStreamingTurnObserver } from "../../../src/agents/orchestrator.js";
import {
  assertValidCardV2Schema,
  buildStreamingReplyCard,
  sealZombieStreamingCard,
  StreamingReplyCardSession,
} from "../../../src/feishu/cards/index.js";
import type { StreamingTurnEvent } from "../../../src/feishu/cards/streaming-card.js";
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
});

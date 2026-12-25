import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_CARD_ACTIONS,
  ApprovalCardsController,
  assertValidCardV2Schema,
  buildMaintainerApprovalCard,
  buildStreamingReplyCard,
  buildThreadProgressCard,
  bumpSequenceAfterCollision,
  CardSchemaViolationError,
  countCardKitTagNodes,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  isMarkdownFoldable,
  isSequenceCollisionError,
  MAX_CARDKIT_V2_TAG_NODES,
  parseTasksMarkdownChecklist,
  PROGRESS_CARD_ACTIONS,
  sanitizeCardUrl,
  STREAMING_CARD_ACTIONS,
  StreamingReplyCardSession,
  ThreadProgressCardController,
} from "../../../src/feishu/cards/index.js";
import type { StreamingSubagentBlock } from "../../../src/feishu/cards/streaming-card.js";
import type {
  CardKitV2Card,
  CardKitV2CollapsiblePanel,
  FeishuSdkClient,
} from "../../../src/feishu/types.js";

function createMockCardKitClient() {
  let cardSeq = 0;
  let msgSeq = 0;
  const createdCards = new Map<string, CardKitV2Card>();
  const updatedCards = new Map<string, CardKitV2Card[]>();
  const settingsPatches: Array<{ cardId: string; settings: Record<string, unknown> }> = [];
  const streamedContents: Array<{ cardId: string; elementId: string; content: string }> = [];
  const threadReplies: Array<{ messageId: string; msgType: string; content: string }> = [];
  const dmsCreated: Array<{ receiveId: string; msgType: string; content: string }> = [];
  const pinnedMessageIds: string[] = [];
  const unpinnedMessageIds: string[] = [];

  const client = {
    request: vi.fn(async (req: { method?: string; url?: string; data?: Record<string, unknown> }) => {
      if (req.method === "POST" && req.url === "/open-apis/im/v1/pins") {
        const msgId = String(req.data?.message_id ?? "");
        if (msgId) pinnedMessageIds.push(msgId);
        return { code: 0, data: {} };
      }
      const unpinMatch = req.url ? /^\/open-apis\/im\/v1\/pins\/([^/]+)$/.exec(req.url) : null;
      if (req.method === "DELETE" && unpinMatch?.[1]) {
        unpinnedMessageIds.push(decodeURIComponent(unpinMatch[1]));
        return { code: 0, data: {} };
      }
      return { code: 0, data: {} };
    }),
    cardkit: {
      v1: {
        card: {
          create: vi.fn(async (payload: { data: { data: string } }) => {
            const cardId = `card_${++cardSeq}`;
            createdCards.set(cardId, JSON.parse(payload.data.data) as CardKitV2Card);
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
            async (payload: { path: { card_id: string }; data: { settings: string } }) => {
              settingsPatches.push({
                cardId: payload.path.card_id,
                settings: JSON.parse(payload.data.settings) as Record<string, unknown>,
              });
              return { code: 0, data: {} };
            },
          ),
        },
        cardElement: {
          content: vi.fn(
            async (payload: {
              path: { card_id: string; element_id: string };
              data: { content: string };
            }) => {
              streamedContents.push({
                cardId: payload.path.card_id,
                elementId: payload.path.element_id,
                content: payload.data.content,
              });
              return { code: 0, data: {} };
            },
          ),
        },
      },
    },
    im: {
      message: {
        reply: vi.fn(
          async (payload: {
            path: { message_id: string };
            data: { msg_type: string; content: string };
          }) => {
            threadReplies.push({
              messageId: payload.path.message_id,
              msgType: payload.data.msg_type,
              content: payload.data.content,
            });
            return {
              code: 0,
              data: {
                message_id: `om_reply_${++msgSeq}`,
                thread_id: "omt_thread_1",
              },
            };
          },
        ),
        create: vi.fn(
          async (payload: {
            data: { receive_id: string; msg_type: string; content: string };
          }) => {
            dmsCreated.push({
              receiveId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              content: payload.data.content,
            });
            return {
              code: 0,
              data: {
                message_id: `om_dm_${++msgSeq}`,
              },
            };
          },
        ),
      },
    },
  } as unknown as FeishuSdkClient;

  return {
    client,
    createdCards,
    updatedCards,
    settingsPatches,
    streamedContents,
    threadReplies,
    dmsCreated,
    pinnedMessageIds,
    unpinnedMessageIds,
  };
}

describe("Task 3.2: Feishu CardKit JSON 2.0 Builders, Schema Guards & State Controllers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("CardKit JSON 2.0 Structural Guard & Sanitization", () => {
    it("rejects non-2.0 schemas, update_multi=false, and any form nested inside collapsible_panel", () => {
      expect(() =>
        assertValidCardV2Schema({
          schema: "1.0",
          body: { elements: [] },
        }),
      ).toThrow(CardSchemaViolationError);

      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          config: { update_multi: false },
          body: { elements: [] },
        }),
      ).toThrow(/update_multi=false/);

      // CardKit 2.0 rejects element_id exceeding 20 chars or invalid characters
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "markdown",
                element_id: "this_element_id_is_21",
                content: "hi",
              },
            ],
          },
        }),
      ).toThrow(/element_id/);

      // Direct form inside collapsible_panel -> strictly rejected
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "collapsible_panel",
                expanded: false,
                header: { title: { tag: "plain_text", content: "Details" } },
                elements: [
                  {
                    tag: "form",
                    name: "illegal_form",
                    elements: [],
                  },
                ],
              },
            ],
          },
        }),
      ).toThrow(/"form" MUST NEVER be nested inside "collapsible_panel"/);

      // Deeply nested form inside collapsible_panel -> column_set -> column -> form -> rejected
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "collapsible_panel",
                expanded: false,
                header: { title: { tag: "plain_text", content: "Details" } },
                elements: [
                  {
                    tag: "column_set",
                    columns: [
                      {
                        tag: "column",
                        elements: [{ tag: "form", name: "deep_illegal", elements: [] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        }),
      ).toThrow(/"form" MUST NEVER be nested inside "collapsible_panel"/);

      expect(escapeCardMarkdownText("<script>alert(1)</script>")).toBe(
        "&lt;script&gt;alert(1)&lt;/script&gt;",
      );
      expect(formatMarkdownTextTag("Plan <Review>", "yellow")).toBe(
        "<text_tag color='yellow'>Plan &lt;Review&gt;</text_tag>",
      );
      expect(sanitizeCardUrl("javascript:alert(1)")).toBeUndefined();
      expect(sanitizeCardUrl("https://feishu.cn/docx/abc123")).toBe(
        "https://feishu.cn/docx/abc123",
      );
    });

    it("rejects standalone { tag: 'text_tag' } anywhere inside body while permitting header.text_tag_list and inline markdown <text_tag>", () => {
      const expectedErr =
        'Card 2.0 violation: standalone { tag: "text_tag" } is not supported inside body; use <text_tag color="...">...</text_tag> inside a markdown element.';

      // Direct body.elements
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "text_tag",
                text: { tag: "plain_text", content: "Illegal" },
                color: "blue",
              },
            ],
          },
        }),
      ).toThrowError(new CardSchemaViolationError(expectedErr));

      // Nested inside column_set -> column -> interactive_container
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "interactive_container",
                elements: [
                  {
                    tag: "column_set",
                    columns: [
                      {
                        tag: "column",
                        elements: [
                          {
                            tag: "text_tag",
                            text: { tag: "plain_text", content: "Nested Illegal" },
                            color: "red",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        }),
      ).toThrowError(new CardSchemaViolationError(expectedErr));

      // Nested inside form and collapsible_panel
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "form",
                name: "f1",
                elements: [
                  {
                    tag: "text_tag",
                    text: { tag: "plain_text", content: "Form Illegal" },
                  },
                ],
              },
            ],
          },
        }),
      ).toThrowError(new CardSchemaViolationError(expectedErr));

      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          body: {
            elements: [
              {
                tag: "collapsible_panel",
                expanded: false,
                header: { title: { tag: "plain_text", content: "Panel" } },
                elements: [
                  {
                    tag: "text_tag",
                    text: { tag: "plain_text", content: "Panel Illegal" },
                  },
                ],
              },
            ],
          },
        }),
      ).toThrowError(new CardSchemaViolationError(expectedErr));

      // Valid: header.text_tag_list + inline <text_tag> inside body markdown
      expect(() =>
        assertValidCardV2Schema({
          schema: "2.0",
          header: {
            title: { tag: "plain_text", content: "Header" },
            text_tag_list: [
              {
                tag: "text_tag",
                text: { tag: "plain_text", content: "Allowed in Header" },
                color: "blue",
              },
            ],
          },
          body: {
            elements: [
              {
                tag: "markdown",
                content: `**Status** ${formatMarkdownTextTag("Allowed in Body", "green")}`,
              },
            ],
          },
        }),
      ).not.toThrow();
    });
  });

  describe("Streaming Reply Cards with Auto-Collapsing Status & Conclusion-First Folding", () => {
    it("streams live tool status, collapses thinking header on completion, keeps conclusion visible, and folds verbose details into collapsible_panel", async () => {
      const mock = createMockCardKitClient();
      const session = new StreamingReplyCardSession(mock.client);

      const started = await session.start({
        replyToMessageId: "om_root_1",
        initialStatus: "Searching codebase files...",
      });
      expect(started.cardId).toBe("card_1");
      expect(started.threadId).toBe("omt_thread_1");

      const initialCard = mock.createdCards.get("card_1")!;
      expect(initialCard.schema).toBe("2.0");
      expect(initialCard.config?.streaming_mode).toBe(true);
      // Before any tool runs, initial status renders as a quiet notation line (no fake collapsible panel!)
      expect(initialCard.body.elements[0]?.tag).toBe("markdown");
      expect(initialCard.body.elements[0]?.element_id).toBe("thinking_status");

      await session.reportToolStep("Inspecting src/export/csv-writer.ts...");
      await session.streamText("Yes, we should use RFC-4180 UTF-8 CSV streaming.");
      expect(mock.streamedContents).toHaveLength(1);

      const verboseAnswer = [
        "We should stream UTF-8 CSV rows directly with ISO-8601 header timestamps. Should failed rows abort the export or collect into a summary footer? Streaming directly keeps peak heap flat even under heavy tenant traffic while letting downstream clients start parsing immediately.",
        "I inspected `src/export/csv-writer.ts` and `src/orders/repository.ts`. The existing batch query yields up to 250,000 rows per tenant, so buffering the entire payload in memory would spike RSS above 512 MiB. Switching to a keyset cursor eliminates offset scans and keeps database latency predictable across large date ranges.",
        "- Streaming chunk size is 1,000 rows per cursor batch. Larger batches showed diminishing throughput gains while increasing garbage-collection pause duration in local benchmarks.\n- Timestamp header format uses `# Generated-At: 2026-12-19T14:25:32Z`. Including an explicit UTC suffix avoids timezone ambiguity when spreadsheets open the file.",
      ].join("\n\n");

      const finalCard = await session.complete(verboseAnswer);
      expect(finalCard.schema).toBe("2.0");
      expect(finalCard.config?.streaming_mode).toBe(false);
      expect(mock.settingsPatches[0]?.settings).toMatchObject({
        config: { streaming_mode: false },
      });

      // 1. Thinking panel automatically collapsed once done with bordered chevron style and exact tool count (1 real tool step)
      const completedThinking = finalCard.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id === "thinking_panel",
      ) as CardKitV2CollapsiblePanel;
      expect(completedThinking).toBeDefined();
      expect(completedThinking.expanded).toBe(false);
      expect(completedThinking.header.title.content).toBe("Completed 1 step");
      expect(completedThinking.header.icon?.token).toBe("down-small-ccm_outlined");
      expect(completedThinking.border?.color).toBe("grey");

      // 2. Conversational StreamingReplyCard renders full prose cleanly on the pure white canvas (no bottom zoom bar)
      const visibleReply = finalCard.body.elements.find(
        (el) => el.tag === "markdown" && el.element_id === "reply_content",
      );
      expect(visibleReply?.tag).toBe("markdown");
      if (visibleReply?.tag === "markdown") {
        expect(visibleReply.content).toContain(
          "We should stream UTF-8 CSV rows directly with ISO-8601 header timestamps.",
        );
        expect(visibleReply.content).toContain("offset scans");
      }

      // 3. No old "More details" collapsible panel and no TextFold zoom bar on conversational chat replies
      const finalJson = JSON.stringify(finalCard);
      expect(finalJson).not.toContain("More details");
      expect(finalJson).not.toContain("tf_zoom_bar");
      expect(finalCard.header).toBeUndefined();
    });

    it("omits thinking panel completely when zero tools ran and keeps normal multi-sentence replies unfolded", async () => {
      const mock = createMockCardKitClient();
      const session = new StreamingReplyCardSession(mock.client);
      await session.start({ receiveOpenId: "ou_user_1", initialStatus: "Thinking..." });
      const normalReply = [
        "I'm SpecOvO — a Spec-as-Source AI engineering assistant that works inside Feishu/Lark.",
        "My job is to help you keep specs, projects, and workflows in sync: checking status here in DM, opening config and dashboard cards, and starting new workflows in bound project groups.",
        "Want me to pull up the status of your projects?",
      ].join("\n\n");
      const finalCard = await session.complete(normalReply);
      expect(finalCard.body.elements.some((el) => el.element_id === "thinking_panel")).toBe(false);
      expect(finalCard.body.elements.some((el) => el.element_id === "details_panel")).toBe(false);
      expect(finalCard.body.elements).toHaveLength(1);
      expect(finalCard.body.elements[0]?.tag).toBe("markdown");
    });

    it("keeps short answers unfolded and strips accidental raw Git diffs", () => {
      expect(isMarkdownFoldable("Confirmed: default timeout is 30 seconds.")).toBe(false);
      const shortCard = buildStreamingReplyCard({
        phase: "completed",
        text: "Confirmed: default timeout is 30 seconds.",
      });
      expect(shortCard.body.elements).toHaveLength(1);
      expect(shortCard.body.elements[0]?.tag).toBe("markdown");

      const cardWithDiff = buildStreamingReplyCard({
        phase: "completed",
        text: "Updated validation rule.\n```diff\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n```",
      });
      const serialized = JSON.stringify(cardWithDiff);
      expect(serialized).not.toContain("diff --git");
      expect(serialized).toContain("Source-code diff omitted");
    });
  });

  describe("Single In-Place Progress Card, Silent ~30s Heartbeat & Action Permissions", () => {
    it("updates elapsed heartbeat silently every ~30s for 4 minutes without chat spam and blocks unauthorized Member pause attempts", async () => {
      vi.useFakeTimers();
      let currentTimeMs = 1_734_600_000_000;
      const mock = createMockCardKitClient();

      const checklist = parseTasksMarkdownChecklist(
        "- [x] 1.1 Define CSV schema\n- [ ] 1.2 Stream cursor batches\n- [ ] 1.3 Verify UTF-8 BOM",
      );
      expect(checklist).toHaveLength(3);
      expect(checklist[0]?.completed).toBe(true);
      expect(checklist[1]?.completed).toBe(false);

      const onAbandonSpy = vi.fn();

      const controller = new ThreadProgressCardController({
        client: mock.client,
        replyToMessageId: "om_thread_root",
        getMaintainers: () => ["ou_maintainer_1"],
        onAbandonAndClose: onAbandonSpy,
        now: () => currentTimeMs,
        initialState: {
          projectId: "order-svc",
          taskSlug: "add-export",
          title: "Add CSV Export",
          requesterId: "ou_requester",
          requesterLabel: "Alice Dev",
          targetBranch: "dev",
          coderSummary: "claude/sonnet-4-6",
          stage: "coding",
          currentAction: "Running Coder (cc)",
          reworkRound: { current: 2, max: 3 },
          reviewDocUrl: "https://feishu.cn/docx/gate1_doc",
          checklist,
        },
      });

      const { cardId, messageId } = await controller.ensureStarted();
      // Strictly 1 thread message sent (the single persistent Workflow Card) and auto-Pinned!
      expect(mock.threadReplies).toHaveLength(1);
      expect(messageId).toBeTruthy();
      expect(mock.pinnedMessageIds).toEqual([messageId]);
      expect(controller.isHeartbeatRunning()).toBe(true);

      // Verify headerless pure-white vertical Linear Workflow Card: omitted header, topbar with
      // Workflow + Apply pills, compact metadata subtitle, vertical 5-step stepper container,
      // collapsed `tasks.md` checklist (`Tasks (1 / 3)`), and bordered tiny buttons
      const initialCard = mock.createdCards.get(cardId)!;
      expect(initialCard.header).toBeUndefined();
      expect(initialCard.config?.summary?.content).toContain("add-export");
      expect(JSON.stringify(initialCard)).not.toContain("Pause & Revise Requirement");
      expect(JSON.stringify(initialCard)).not.toContain("Remind Maintainer");
      expect(JSON.stringify(initialCard)).not.toContain("Spec Intake");
      expect(initialCard.body.elements[0]?.element_id).toBe("prog_topbar");
      expect(initialCard.body.elements.some((el) => el.tag === "hr" && el.element_id === "prog_hr")).toBe(true);
      expect(JSON.stringify(initialCard.body.elements[0])).toContain(
        "<text_tag color='indigo'>Workflow</text_tag>",
      );
      expect(JSON.stringify(initialCard.body.elements[0])).toContain(
        "<text_tag color='blue'>Apply</text_tag>",
      );
      expect(JSON.stringify(initialCard)).toContain("target `dev`");
      expect(JSON.stringify(initialCard)).toContain("coder `claude/sonnet-4-6`");
      expect(JSON.stringify(initialCard)).toContain("rework r2/3");
      expect(JSON.stringify(initialCard)).toContain("Apply (1/3 tasks)");
      expect(JSON.stringify(initialCard)).toContain("Grill");
      expect(JSON.stringify(initialCard)).toContain("Plan");
      expect(JSON.stringify(initialCard)).toContain("Verify");
      expect(JSON.stringify(initialCard)).toContain("Sync");
      expect(JSON.stringify(initialCard)).not.toContain("Acceptance & Merge");
      const actionsRow = initialCard.body.elements.find(
        (el) => el.element_id === "progress_actions",
      );
      expect(JSON.stringify(actionsRow)).toContain("Review Doc");
      expect(JSON.stringify(actionsRow)).toContain('"type":"default"');
      expect(JSON.stringify(actionsRow)).not.toContain('"type":"danger_text"');
      expect(JSON.stringify(actionsRow)).not.toContain('"type":"text"');
      const checklistPanel = initialCard.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id === "tasks_check_panel",
      ) as CardKitV2CollapsiblePanel;
      expect(checklistPanel.expanded).toBe(false);
      expect(checklistPanel.header.title.content).toBe("Tasks (1 / 3)");

      // Simulate Coder running for 4 minutes (8 x 30s silent heartbeats)
      for (let tick = 1; tick <= 8; tick += 1) {
        currentTimeMs += 30_000;
        await vi.advanceTimersByTimeAsync(30_000);
      }

      // Updated silently in-place 8 times; ZERO new chat messages posted!
      expect(mock.updatedCards.get(cardId)?.length).toBe(8);
      expect(mock.threadReplies).toHaveLength(1);
      const fourMinCard = mock.updatedCards.get(cardId)!.at(-1)!;
      expect(fourMinCard.header).toBeUndefined();
      expect(JSON.stringify(fourMinCard)).toContain("4m 00s");

      // WHEN an unrelated group member (neither requester nor Maintainer) clicks `[ Abandon ]`
      const unauthorizedRes = await controller.handleCardAction({
        operator: { open_id: "ou_unrelated_member" },
        action: {
          value: {
            projectId: "order-svc",
            taskSlug: "add-export",
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });

      // THEN click is rejected with permission notice and Coder keeps running!
      expect(unauthorizedRes.toast?.type).toBe("error");
      expect(unauthorizedRes.toast?.content).toMatch(/Permission denied/);
      expect(onAbandonSpy).not.toHaveBeenCalled();
      expect(controller.getState().stage).toBe("coding");
      expect(controller.isHeartbeatRunning()).toBe(true);

      // WHEN the authorized requester clicks `[ Abandon ]` (Step 1 of 2-step confirmation)
      const step1Abandon = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "order-svc",
            taskSlug: "add-export",
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      expect(step1Abandon.toast?.type).toBe("warning");
      expect(onAbandonSpy).not.toHaveBeenCalled();
      expect(controller.getState().pendingAbandonConfirm).toBe(true);
      expect(controller.isHeartbeatRunning()).toBe(true);
      const step1Json = JSON.stringify(step1Abandon.card?.data);
      expect(step1Json).toContain("prog_abandon_row");
      expect(step1Json).not.toContain("prog_abandon_box");
      expect(step1Json).toContain("Delete worktree and abandon workflow?");
      expect(step1Json).toContain('"content":"Confirm"');
      expect(step1Json).toContain('"content":"Cancel"');

      // Clicking `[ Cancel ]` clears confirmation without abandoning!
      const cancelAbandon = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "order-svc",
            taskSlug: "add-export",
            action: PROGRESS_CARD_ACTIONS.CANCEL_ABANDON,
          },
        },
      });
      expect(cancelAbandon.toast?.type).toBe("info");
      expect(controller.getState().pendingAbandonConfirm).toBe(false);
      expect(onAbandonSpy).not.toHaveBeenCalled();

      // Re-click `[ Abandon ]` -> `[ Confirm ]` executes abandon, Unpins card, and collapses to 2-line tombstone!
      await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "order-svc",
            taskSlug: "add-export",
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      const confirmedAbandon = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "order-svc",
            taskSlug: "add-export",
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      expect(confirmedAbandon.toast?.type).toBe("info");
      expect(onAbandonSpy).toHaveBeenCalledOnce();
      expect(controller.getState().stage).toBe("abandoned");
      expect(controller.isHeartbeatRunning()).toBe(false);
      expect(mock.unpinnedMessageIds).toEqual([messageId]);

      const collapsedCard = confirmedAbandon.card!.data;
      expect(collapsedCard.body.elements).toHaveLength(2);
      const collapsedJson = JSON.stringify(collapsedCard);
      expect(collapsedJson).toContain("<text_tag color='neutral'>Workflow</text_tag>");
      expect(collapsedJson).toContain("~~Add CSV Export~~");
      expect(collapsedJson).toContain("<text_tag color='neutral'>Abandoned</text_tag>");
      expect(collapsedJson).toContain(
        "Worktree deleted · reply in this thread anytime to start a new workflow",
      );
      expect(collapsedJson).not.toContain("prog_stepper");
      expect(collapsedJson).not.toContain("prog_hr");
      expect(collapsedJson).not.toContain("tasks_check_panel");
      expect(collapsedJson).not.toContain('"tag":"button"');

      controller.dispose();
    });

    it("throttles [ Remind Maintainer ] cooldown, supports contextual retry on blocked tasks, and renders clean Merged archive with zero Revert button", async () => {
      let nowMs = 1_734_600_000_000;
      const mock = createMockCardKitClient();
      const onRetrySpy = vi.fn();

      const controller = new ThreadProgressCardController({
        client: mock.client,
        replyToMessageId: "om_thread_root",
        getMaintainers: () => ["ou_maint_a", "ou_maint_b"],
        onRetry: onRetrySpy,
        now: () => nowMs,
        initialState: {
          projectId: "order-svc",
          taskSlug: "add-export",
          requesterId: "ou_req",
          stage: "plan_review",
          reviewDocUrl: "https://feishu.cn/docx/gate1_doc",
        },
      });

      await controller.ensureStarted();

      // 1. First `[ Remind Maintainer ]` sends polite DMs to both Maintainers
      const remind1 = await controller.handleCardAction({
        operator: { open_id: "ou_req" },
        action: { value: { action: PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER } },
      });
      expect(remind1.toast?.type).toBe("success");
      expect(mock.dmsCreated).toHaveLength(2);

      // 2. Second click 5 minutes later is throttled by 30m cooldown (zero extra DMs)
      nowMs += 5 * 60_000;
      const remind2 = await controller.handleCardAction({
        operator: { open_id: "ou_req" },
        action: { value: { action: PROGRESS_CARD_ACTIONS.REMIND_MAINTAINER } },
      });
      expect(remind2.toast?.type).toBe("warning");
      expect(remind2.toast?.content).toContain("25m");
      expect(mock.dmsCreated).toHaveLength(2);

      // 3. Transition to `blocked`: headerless card renders red error container + Blocked pill and sends 1 single alert message
      const blockedCard = await controller.updateProgress({
        stage: "blocked",
        errorSummary: "Auto-rework exhausted (3/3 rounds): CSV header timezone mismatch",
      });
      expect(blockedCard.header).toBeUndefined();
      const errorBox = blockedCard.body.elements.find((el) => el.element_id === "prog_error_box");
      expect(errorBox?.tag).toBe("interactive_container");
      if (errorBox?.tag === "interactive_container") {
        expect(errorBox.border_color).toBe("red");
      }
      expect(JSON.stringify(blockedCard.body.elements[0])).toContain(
        "<text_tag color='red'>Blocked</text_tag>",
      );
      expect(JSON.stringify(blockedCard)).toContain("Tap **Retry** or reply in-thread with guidance");
      expect(JSON.stringify(blockedCard)).not.toContain("Maintainer");
      // 1 initial card reply + 1 blocked alert message = 2 thread replies total
      expect(mock.threadReplies).toHaveLength(2);
      expect(mock.threadReplies[1]?.content).toContain("Tap Retry on the workflow card");
      expect(mock.threadReplies[1]?.content).not.toContain("Maintainer");

      // Non-group outsider cannot tap `[ Retry ]` button
      const outsiderRetry = await controller.handleCardAction({
        operator: { open_id: "ou_outsider" },
        action: { value: { action: PROGRESS_CARD_ACTIONS.RETRY } },
      });
      expect(outsiderRetry.toast?.type).toBe("error");
      expect(outsiderRetry.toast?.content).toMatch(/Permission denied/);
      expect(onRetrySpy).not.toHaveBeenCalled();

      // Project group member (`ou_req`) CAN tap `[ Retry ]` button directly
      const memberRetry = await controller.handleCardAction({
        operator: { open_id: "ou_req" },
        action: { value: { action: PROGRESS_CARD_ACTIONS.RETRY } },
      });
      expect(memberRetry.toast?.type).toBe("success");
      expect(onRetrySpy).toHaveBeenCalledWith({
        operatorId: "ou_req",
        taskSlug: "add-export",
      });
      expect(controller.getState().stage).toBe("coding");

      // Re-block to verify contextual in-thread guidance recovery also works for group members
      await controller.updateProgress({
        stage: "blocked",
        errorSummary: "Timezone mismatch persists",
      });
      const recovered = await controller.handleThreadGuidanceReply(
        "ou_req",
        "Use UTC offset +00:00 via Date.toISOString()",
      );
      expect(recovered).toBe(true);
      expect(onRetrySpy).toHaveBeenCalledWith({
        operatorId: "ou_req",
        taskSlug: "add-export",
        guidanceText: "Use UTC offset +00:00 via Date.toISOString()",
      });
      expect(controller.getState().stage).toBe("coding");

      // 4. Gate-2 Merge archives card cleanly with final Cloud Doc links, preserved checklist, Unpins,
      //    ZERO duplicate English text reply spam, and ZERO buttons / ZERO `[ Revert ]` button!
      const mergedCard = await controller.updateProgress({
        stage: "merged",
        targetBranch: "dev",
        codeCommitSha: "a1b2c3d4e5f6",
        specDocUrl: "https://feishu.cn/docx/spec_export",
        verificationDocUrl: "https://feishu.cn/docx/gate2_report",
        checklist: [
          { id: "1.1", label: "Implement CSV streaming serializer", completed: true },
          { id: "1.2", label: "Add UTF-8 BOM & timezone unit tests", completed: true },
        ],
      });
      expect(mergedCard.header).toBeUndefined();
      expect(JSON.stringify(mergedCard.body.elements[0])).toContain(
        "<text_tag color='green'>Merged</text_tag>",
      );
      const mergedStepper = mergedCard.body.elements.find((el) => el.element_id === "prog_stepper");
      expect(mergedStepper?.tag).toBe("interactive_container");
      if (mergedStepper?.tag === "interactive_container") {
        expect(mergedStepper.border_color).toBe("green");
      }
      const mergedSerialized = JSON.stringify(mergedCard);
      expect(mergedSerialized).toContain("merged `dev` @ `a1b2c3d`");
      expect(mergedSerialized).toContain("Apply (2/2 tasks)");
      expect(mergedSerialized).toContain("<font color='green'>✓</font> **Sync** —");
      expect(mergedSerialized).toContain("Tasks (2 / 2)");
      expect(mergedSerialized).toContain("https://feishu.cn/docx/spec_export");
      expect(mergedSerialized).toContain("https://feishu.cn/docx/gate2_report");
      expect(mergedSerialized).not.toMatch(/revert/i);
      expect(mergedSerialized).not.toContain('"tag":"button"');
      expect(mergedCard.body.elements.some((el) => el.element_id === "progress_actions")).toBe(false);
      expect(mock.unpinnedMessageIds).toEqual([controller.getMessageId()]);
      // Still strictly 3 thread replies (initial card + 2 blocked alerts) — zero hardcoded English merged reply spam!
      expect(mock.threadReplies).toHaveLength(3);

      // Verify zero-code spec-only Merged card accurately marks Apply & Verify as spec-only
      const zeroCodeMerged = buildThreadProgressCard({
        projectId: "order-svc",
        taskSlug: "baseline-spec-sync",
        title: "Update Rate Limit Spec",
        requesterId: "ou_req",
        stage: "merged",
        targetBranch: "main",
        codeCommitSha: "f0e1d2c3b4a5",
        isZeroCode: true,
        specDocUrl: "https://feishu.cn/docx/spec_baseline",
      });
      const zeroCodeJson = JSON.stringify(zeroCodeMerged);
      expect(zeroCodeJson).toContain("<font color='grey'>– Apply & Verify (spec-only)</font>");
      expect(zeroCodeJson).toContain("<font color='green'>✓</font> <font color='grey'>Grill</font>");
      expect(zeroCodeJson).toContain("<font color='green'>✓</font> <font color='grey'>Plan</font>");
      expect(zeroCodeJson).toContain("<font color='green'>✓</font> **Sync**");
      expect(zeroCodeJson).toContain("<text_tag color='green'>Merged</text_tag>");
      expect(zeroCodeJson).not.toContain("tasks_check_panel");
      expect(zeroCodeJson).not.toContain('"tag":"button"');

      // Verify Grill, Acceptance (Verify active, Sync pending), and Sync stages align with the 5 canonical verbs
      const grillCard = buildThreadProgressCard({
        projectId: "order-svc",
        taskSlug: "add-export",
        requesterId: "ou_req",
        stage: "intake",
      });
      expect(JSON.stringify(grillCard)).toContain("<text_tag color='blue'>Grill</text_tag>");
      expect(JSON.stringify(grillCard)).not.toContain("Spec Intake");

      const planReviewCard = buildThreadProgressCard({
        projectId: "order-svc",
        taskSlug: "add-export",
        requesterId: "ou_req",
        stage: "plan_review",
      });
      const planReviewJson = JSON.stringify(planReviewCard);
      expect(planReviewJson).toContain("awaiting team sign-off");
      expect(planReviewJson).not.toContain("Maintainer");

      const acceptanceCard = buildThreadProgressCard({
        projectId: "order-svc",
        taskSlug: "add-export",
        requesterId: "ou_req",
        stage: "outcome_review",
      });
      const acceptanceJson = JSON.stringify(acceptanceCard);
      expect(acceptanceJson).toContain("<text_tag color='orange'>Acceptance</text_tag>");
      expect(acceptanceJson).toContain("<font color='blue'>●</font> **Verify** —");
      expect(acceptanceJson).toContain("<font color='grey'>○ Sync</font>");
      expect(acceptanceJson).toContain("awaiting team sign-off");
      expect(acceptanceJson).not.toContain("Maintainer");

      const syncCard = buildThreadProgressCard({
        projectId: "order-svc",
        taskSlug: "add-export",
        requesterId: "ou_req",
        stage: "merging",
      });
      const syncJson = JSON.stringify(syncCard);
      expect(syncJson).toContain("<text_tag color='turquoise'>Sync</text_tag>");
      expect(syncJson).toContain("<font color='green'>✓</font> <font color='grey'>Verify</font>");
      expect(syncJson).toContain("<font color='blue'>●</font> **Sync** —");

      controller.dispose();
    });

    it("ensures buildThreadProgressCard never exposes a revert button across all stages", () => {
      const merged = buildThreadProgressCard({
        projectId: "p1",
        taskSlug: "t1",
        requesterId: "ou_1",
        stage: "merged",
      });
      expect(JSON.stringify(merged)).not.toMatch(/revert/i);
    });
  });

  describe("3-Tier Anti-Rubber-Stamp Maintainer DM Approval Cards & Sibling Card Lock", () => {
    it("blocks yellow Gate-2 approval until ALL uncollapsed checker checkboxes are ticked", async () => {
      const mock = createMockCardKitClient();
      const resolvedSpy = vi.fn();

      const controller = new ApprovalCardsController({
        client: mock.client,
        approvalSessionId: "appr_yellow_1",
        projectId: "order-svc",
        taskSlug: "add-export",
        gate: "gate_2",
        revisionRound: 1,
        riskTier: "yellow",
        verdictSummary: "Conditional accept: 2 items require explicit Maintainer confirmation.",
        reviewDocUrl: "https://feishu.cn/docx/gate2_doc",
        l1DecisionHeadlines: [
          "🟡 Retry failed S3 upload chunks with 30s timeout",
          "🟡 External partner webhook callback Not verified in sandbox",
          "🟢 Stream UTF-8 CSV rows in 1,000-row batches",
        ],
        flaggedDecisions: [
          {
            id: "dec_retry_30s",
            label: "Confirm coding-time 30s S3 chunk retry timeout assumption",
            category: "implicit_coding_decision",
          },
          {
            id: "dec_webhook_unverified",
            label: "Acknowledge external partner webhook delivery is Not verified",
            category: "not_verified",
          },
        ],
        getMaintainers: () => [{ openId: "ou_maint_a", name: "Maintainer A" }],
        onGateResolved: resolvedSpy,
      });

      const dispatched = await controller.dispatchToMaintainers();
      expect(dispatched).toHaveLength(1);

      // Verify `checker` elements are UNCOLLAPSED top-level elements (not hidden inside collapsible_panel)
      const initialCard = mock.createdCards.get(dispatched[0]!.cardId)!;
      assertValidCardV2Schema(initialCard);
      const topLevelCheckers = initialCard.body.elements.filter((el) => el.tag === "checker");
      expect(topLevelCheckers).toHaveLength(2);

      // Maintainer ticks ONLY 1 checker
      await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          checked: true,
          value: {
            action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
            decisionId: "dec_retry_30s",
          },
        },
      });

      // Tapping `[ Approve ]` with 1 unticked checker MUST be blocked!
      const blockedApprove = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.APPROVE },
        },
      });
      expect(blockedApprove.toast?.type).toBe("warning");
      expect(blockedApprove.toast?.content).toContain("Not verified");
      expect(controller.isLocked()).toBe(false);
      expect(resolvedSpy).not.toHaveBeenCalled();

      // Maintainer ticks the 2nd checker and taps `[ Approve ]` -> succeeds!
      await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          checked: true,
          value: {
            action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
            decisionId: "dec_webhook_unverified",
          },
        },
      });

      const unlockedApprove = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.APPROVE },
          form_value: { remark: "Confirmed both items." },
        },
      });
      expect(unlockedApprove.toast?.type).toBe("success");
      expect(controller.isLocked()).toBe(true);
      expect(resolvedSpy).toHaveBeenCalledOnce();
      expect(controller.getResolution()).toMatchObject({
        decision: "Approved",
        handledById: "ou_maint_a",
        checkedDecisionIds: ["dec_retry_30s", "dec_webhook_unverified"],
      });

      // Also verify yellow Gate-2 approval when checkers are submitted directly via `form_value`
      // using the rendered CardKit <=20-char `chk_*` element_id / name keys.
      const mock2 = createMockCardKitClient();
      const formResolved = vi.fn();
      const formController = new ApprovalCardsController({
        client: mock2.client,
        approvalSessionId: "appr_yellow_form",
        projectId: "order-svc",
        taskSlug: "retry-webhook-form",
        gate: "gate_2",
        revisionRound: 1,
        riskTier: "yellow",
        verdictSummary: "2 flagged items",
        reviewDocUrl: "https://feishu.cn/docx/doxcnReviewForm",
        l1DecisionHeadlines: ["Add retry"],
        flaggedDecisions: [
          { id: "dec_retry_30s", label: "Retry 30s" },
          { id: "dec_webhook_unverified", label: "Webhook unverified" },
        ],
        getMaintainers: () => [{ openId: "ou_maint_a", name: "Alice" }],
        onGateResolved: formResolved,
      });
      await formController.dispatchToMaintainers();
      const renderedCard = [...mock2.createdCards.values()][0]!;
      const checkerNames = renderedCard.body.elements
        .filter((el) => el.tag === "checker")
        .map((el) => (el as { name?: string }).name!);
      expect(checkerNames).toHaveLength(2);
      for (const name of checkerNames) {
        expect(name.length).toBeLessThanOrEqual(20);
      }

      const formApprove = await formController.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.APPROVE },
          form_value: {
            [checkerNames[0]!]: true,
            [checkerNames[1]!]: true,
            remark: "Confirmed via form_value",
          },
        },
      });
      expect(formApprove.toast?.type).toBe("success");
      expect(formController.isLocked()).toBe(true);
      expect(formResolved).toHaveBeenCalledOnce();
    });

    it("enforces red-tier primary rejection and blocks override without secondary confirmation + non-empty reason", async () => {
      const mock = createMockCardKitClient();
      const controller = new ApprovalCardsController({
        client: mock.client,
        approvalSessionId: "appr_red_1",
        projectId: "order-svc",
        taskSlug: "bad-dep",
        gate: "gate_1",
        revisionRound: 1,
        riskTier: "red",
        verdictSummary: "Recommend Reject: Proposal introduces unallowlisted dependency `zod`.",
        reviewDocUrl: "https://feishu.cn/docx/gate1_red",
        l1DecisionHeadlines: ["🟡 Validate payload schema"],
        blockingFindings: ["CONSTITUTION §1 violation: `zod` is strictly prohibited; use `typebox`."],
        getMaintainers: () => [{ openId: "ou_maint_a", name: "Maintainer A" }],
      });

      const [record] = await controller.dispatchToMaintainers();
      const redCard = mock.createdCards.get(record!.cardId)!;
      assertValidCardV2Schema(redCard);
      expect(redCard.header).toBeUndefined();
      expect(JSON.stringify(redCard.body.elements[0])).toContain(
        "<text_tag color='red'>Blocking</text_tag>",
      );
      expect(JSON.stringify(redCard)).toContain("Submit Changes");
      expect(JSON.stringify(redCard)).toContain("Override Blocking Issue...");

      // Direct APPROVE action is rejected
      const directApprove = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
      });
      expect(directApprove.toast?.type).toBe("error");
      expect(controller.isLocked()).toBe(false);

      // Confirming override BEFORE entering secondary override step is rejected
      const prematureConfirm = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE },
          form_value: { override_reason: "skip" },
        },
      });
      expect(prematureConfirm.toast?.type).toBe("error");
      expect(controller.isLocked()).toBe(false);

      // Step 1: Enter secondary override confirmation
      const step1 = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE } },
      });
      expect(step1.card?.data).toBeDefined();
      assertValidCardV2Schema(step1.card!.data);

      // Step 2 with empty/whitespace reason -> rejected!
      const emptyReason = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE },
          form_value: { override_reason: "   " },
        },
      });
      expect(emptyReason.toast?.type).toBe("warning");
      expect(controller.isLocked()).toBe(false);

      // Step 2 with explicit non-empty override reason -> approved with `isRedOverride: true`
      const validOverride = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          value: { action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE },
          form_value: {
            override_reason: "False positive: `zod` was only mentioned in Out of Scope text.",
          },
        },
      });
      expect(validOverride.toast?.type).toBe("success");
      expect(controller.isLocked()).toBe(true);
      expect(controller.getResolution()).toMatchObject({
        decision: "Approved",
        isRedOverride: true,
        remark: "False positive: `zod` was only mentioned in Out of Scope text.",
      });
    });

    it("locks sibling Maintainer DM cards in-place immediately to 'Handled by <Name>: Approved' and invokes resolution callback", async () => {
      const mock = createMockCardKitClient();
      const onGateResolvedSpy = vi.fn();

      const controller = new ApprovalCardsController({
        client: mock.client,
        approvalSessionId: "appr_multi_1",
        projectId: "order-svc",
        taskSlug: "add-export",
        gate: "gate_1",
        revisionRound: 1,
        riskTier: "green",
        verdictSummary: "Routine specification update.",
        reviewDocUrl: "https://feishu.cn/docx/gate1_green",
        l1DecisionHeadlines: ["🟢 Export CSV with ISO-8601 header"],
        getMaintainers: () => [
          { openId: "ou_maint_a", name: "Maintainer A" },
          { openId: "ou_maint_b", name: "Maintainer B" },
        ],
        onGateResolved: onGateResolvedSpy,
      });

      const dispatched = await controller.dispatchToMaintainers();
      expect(dispatched).toHaveLength(2);
      const cardIdA = dispatched[0]!.cardId;
      const cardIdB = dispatched[1]!.cardId;

      // Maintainer A approves Gate 1 from their DM card
      const approveRes = await controller.handleCardAction({
        operator: { open_id: "ou_maint_a", name: "Maintainer A" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
      });
      expect(approveRes.toast?.type).toBe("success");

      // Maintainer B's DM card updates in-place immediately to "Handled by Maintainer A: Approved" with zero duplicate disabled button
      const siblingBUpdates = mock.updatedCards.get(cardIdB) ?? [];
      expect(siblingBUpdates).toHaveLength(1);
      const siblingBJson = JSON.stringify(siblingBUpdates[0]);
      expect(siblingBJson).toContain("<font color='green'>✓</font> **Handled by Maintainer A: Approved**");
      expect(siblingBJson).toContain("Reviewed Items (1)");
      expect(siblingBJson).not.toContain("btn_locked_status");
      expect(siblingBJson).not.toContain("btn_approve");
      expect(siblingBJson).not.toContain("appr_rev_form");

      // Maintainer A's card also updated to locked state
      expect(JSON.stringify(mock.updatedCards.get(cardIdA)?.[0])).toContain(
        "Handled by Maintainer A: Approved",
      );

      // Gate resolution callback notified
      expect(onGateResolvedSpy).toHaveBeenCalledOnce();
      expect(onGateResolvedSpy.mock.calls[0]?.[0]).toMatchObject({
        decision: "Approved",
        handledByName: "Maintainer A",
      });

      // Subsequent tap by Maintainer B is blocked cleanly
      const duplicateTap = await controller.handleCardAction({
        operator: { open_id: "ou_maint_b" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES } },
      });
      expect(duplicateTap.toast?.content).toContain("Already handled by Maintainer A: Approved");

      // Also verify dispatchToMaintainer sends a fresh DM approval card on demand
      const singleDispatched = await controller.dispatchToMaintainer({
        openId: "ou_maint_b",
        name: "Maintainer B",
      });
      expect(singleDispatched.maintainerId).toBe("ou_maint_b");
      expect(singleDispatched.cardId).toBeTruthy();

      // Ensure static card builders for all 3 tiers omit card.header and pass Card 2.0 schema check
      for (const tier of ["green", "yellow", "red"] as const) {
        const card = buildMaintainerApprovalCard({
          approvalSessionId: "s",
          projectId: "p",
          taskSlug: "slug",
          gate: "gate_1",
          revisionRound: 1,
          riskTier: tier,
          verdictSummary: "Summary",
          reviewDocUrl: "https://feishu.cn/docx/1",
          l1DecisionHeadlines: ["🟢 Concrete decision statement here"],
          flaggedDecisions: [{ id: "f1", label: "Flagged item" }],
          blockingFindings: ["Blocking defect"],
        });
        expect(card.header).toBeUndefined();
        expect(card.config?.summary?.content).toBeTruthy();
        assertValidCardV2Schema(card);
      }
    });
  });

  describe("CardKit 2.0 Strict Server-Side Sequence Monotonicity & Retry Recovery", () => {
    function createStrictSequenceCardKitMock() {
      let cardSeq = 0;
      let msgSeq = 0;
      const serverSeqByCard = new Map<string, number>();
      const createdCards = new Map<string, CardKitV2Card>();
      const updatedCards = new Map<string, Array<{ sequence: number; card: CardKitV2Card }>>();
      const pinnedMessageIds: string[] = [];
      const unpinnedMessageIds: string[] = [];
      let collisionCount = 0;

      const advanceServerOnCallbackRawCard = (cardId: string, response: { card?: { type: string; data: CardKitV2Card } }) => {
        if (response.card?.type === "raw") {
          const prev = serverSeqByCard.get(cardId) ?? 1;
          serverSeqByCard.set(cardId, prev + 1);
          createdCards.set(cardId, response.card.data);
        }
      };

      const client = {
        request: vi.fn(async (req: { method?: string; url?: string; data?: Record<string, unknown> }) => {
          if (req.method === "POST" && req.url === "/open-apis/im/v1/pins") {
            const msgId = String(req.data?.message_id ?? "");
            if (msgId) pinnedMessageIds.push(msgId);
            return { code: 0, data: {} };
          }
          const unpinMatch = req.url ? /^\/open-apis\/im\/v1\/pins\/([^/]+)$/.exec(req.url) : null;
          if (req.method === "DELETE" && unpinMatch?.[1]) {
            unpinnedMessageIds.push(decodeURIComponent(unpinMatch[1]));
            return { code: 0, data: {} };
          }
          return { code: 0, data: {} };
        }),
        cardkit: {
          v1: {
            card: {
              create: vi.fn(async (payload: { data: { data: string } }) => {
                const parsed = JSON.parse(payload.data.data) as CardKitV2Card;
                assertValidCardV2Schema(parsed);
                const cardId = `strict_card_${++cardSeq}`;
                serverSeqByCard.set(cardId, 1);
                createdCards.set(cardId, parsed);
                return { code: 0, data: { card_id: cardId } };
              }),
              update: vi.fn(
                async (payload: {
                  path: { card_id: string };
                  data: { card: { data: string }; sequence: number; uuid: string };
                }) => {
                  const parsed = JSON.parse(payload.data.card.data) as CardKitV2Card;
                  assertValidCardV2Schema(parsed);
                  const currentSeq = serverSeqByCard.get(payload.path.card_id) ?? 1;
                  if (payload.data.sequence <= currentSeq) {
                    collisionCount += 1;
                    return {
                      code: 300309,
                      msg: "ErrMsg: sequence number compare failed;",
                    };
                  }
                  serverSeqByCard.set(payload.path.card_id, payload.data.sequence);
                  const list = updatedCards.get(payload.path.card_id) ?? [];
                  list.push({ sequence: payload.data.sequence, card: parsed });
                  updatedCards.set(payload.path.card_id, list);
                  createdCards.set(payload.path.card_id, parsed);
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
              data: { message_id: `om_strict_${++msgSeq}`, thread_id: "omt_strict_1" },
            })),
            create: vi.fn(async () => ({
              code: 0,
              data: { message_id: `om_strict_dm_${++msgSeq}` },
            })),
          },
        },
      } as unknown as FeishuSdkClient;

      return {
        client,
        serverSeqByCard,
        createdCards,
        updatedCards,
        pinnedMessageIds,
        unpinnedMessageIds,
        getCollisionCount: () => collisionCount,
        advanceServerOnCallbackRawCard,
      };
    }

    it("classifies Feishu sequence collision errors across returned responses and thrown SDK/Axios errors without masking deleted-card 300309", () => {
      expect(
        isSequenceCollisionError({ code: 300309, msg: "ErrMsg: sequence number compare failed;" }),
      ).toBe(true);
      expect(isSequenceCollisionError({ code: 200810, msg: "invalid seq" })).toBe(true);
      expect(
        isSequenceCollisionError({
          response: { data: { code: 300309, msg: "ErrMsg: sequence number compare failed;" } },
        }),
      ).toBe(true);
      expect(isSequenceCollisionError(new Error("ErrMsg: sequence number compare failed;"))).toBe(
        true,
      );
      expect(
        isSequenceCollisionError({ code: 300309, msg: 'card "card_1" not found (deleted)' }),
      ).toBe(false);

      const bumped = bumpSequenceAfterCollision(3, "ErrMsg: sequence number compare failed;", 1_798_108_443_000);
      expect(bumped).toBeGreaterThanOrEqual(53);
      const parsedHint = bumpSequenceAfterCollision(3, "expected sequence 999999999", 1_798_108_443_000);
      expect(parsedHint).toBe(1_000_000_000);
    });

    it("handles Workflow Card [ Abandon ] -> [ Cancel ] -> [ Abandon ] -> [ Confirm ] -> updateProgress under strict server sequence monotonicity and external sequence drift", async () => {
      const mock = createStrictSequenceCardKitMock();
      let abandonHookRan = false;
      let controller!: ThreadProgressCardController;

      controller = new ThreadProgressCardController({
        client: mock.client,
        replyToMessageId: "om_root_strict",
        getMaintainers: () => ["ou_maint_a"],
        onAbandonAndClose: async () => {
          abandonHookRan = true;
        },
        initialState: {
          projectId: "evoclass_viewer",
          taskSlug: "fix-card-seq",
          title: "Fix CardKit Sequence",
          requesterId: "ou_requester",
          stage: "intake",
          targetBranch: "main",
          checklist: [{ id: "1.1", label: "Fix sequence retry", completed: false }],
        },
      });

      const { cardId, messageId } = await controller.ensureStarted();
      expect(mock.pinnedMessageIds).toEqual([messageId]);

      // Step 1: [ Abandon ] -> inline single-row confirmation (no redundant card.update, serverSeq increments via callback)
      const step1 = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "evoclass_viewer",
            taskSlug: "fix-card-seq",
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      mock.advanceServerOnCallbackRawCard(cardId, step1);
      expect(JSON.stringify(step1.card?.data)).toContain("Delete worktree and abandon workflow?");
      expect(mock.updatedCards.get(cardId) ?? []).toHaveLength(0);

      // Step 2: [ Cancel ] -> returns to active Grill card cleanly
      const cancelRes = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "evoclass_viewer",
            taskSlug: "fix-card-seq",
            action: PROGRESS_CARD_ACTIONS.CANCEL_ABANDON,
          },
        },
      });
      mock.advanceServerOnCallbackRawCard(cardId, cancelRes);
      expect(controller.getState().pendingAbandonConfirm).toBe(false);

      // Step 3: [ Abandon ] again -> [ Confirm ]
      const step3 = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "evoclass_viewer",
            taskSlug: "fix-card-seq",
            action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
          },
        },
      });
      mock.advanceServerOnCallbackRawCard(cardId, step3);

      const confirmRes = await controller.handleCardAction({
        operator: { open_id: "ou_requester" },
        action: {
          value: {
            projectId: "evoclass_viewer",
            taskSlug: "fix-card-seq",
            action: PROGRESS_CARD_ACTIONS.CONFIRM_ABANDON,
          },
        },
      });
      mock.advanceServerOnCallbackRawCard(cardId, confirmRes);
      expect(abandonHookRan).toBe(true);
      expect(confirmRes.toast?.type).toBe("info");
      expect(mock.unpinnedMessageIds).toEqual([messageId]);
      expect(confirmRes.card?.data.body.elements).toHaveLength(2);

      // Step 4: Async background `abandonTaskInternal` calls `updateProgress` AFTER callback incremented serverSeq!
      await controller.updateProgress({
        stage: "abandoned",
        currentAction: "Worktree deleted",
      });
      expect(mock.getCollisionCount()).toBe(0);
      expect(mock.updatedCards.get(cardId)).toHaveLength(1);

      // Step 5: Simulate unexpected external serverSeq drift (+25) -> retry helper catches 300309 and recovers cleanly!
      mock.serverSeqByCard.set(cardId, (mock.serverSeqByCard.get(cardId) ?? 1) + 25);
      await controller.updateProgress({
        stage: "abandoned",
        currentAction: "Worktree deleted",
      });
      expect(mock.getCollisionCount()).toBe(1);
      expect(mock.updatedCards.get(cardId)).toHaveLength(2);
    });

    it("handles MaintainerApprovalCard [ Points ] -> [ Full ] -> tick yellow checker -> supersedeApprovalCard and multi-DM sibling lock under strict server sequence monotonicity", async () => {
      const mock = createStrictSequenceCardKitMock();

      // (a) In-thread approval card: zoom + checker + supersedeApprovalCard
      const threadController = new ApprovalCardsController({
        client: mock.client,
        approvalSessionId: "strict_thread_appr",
        projectId: "evoclass_viewer",
        taskSlug: "fix-card-seq",
        phase: "plan",
        revisionRound: 1,
        riskTier: "yellow",
        flaggedDecisions: [{ id: "dec_1", label: "Confirm CardKit retry policy" }],
        getMaintainers: () => [{ openId: "ou_maint_a", name: "Alice" }],
      });

      const threadCard = await threadController.postToThread("om_root_strict");
      const ptsRes = await threadController.handleCardAction({
        operator: { open_id: "ou_member_1" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.SET_ZOOM, zoomLevel: "points" } },
      });
      mock.advanceServerOnCallbackRawCard(threadCard.cardId, ptsRes);

      const fullRes = await threadController.handleCardAction({
        operator: { open_id: "ou_member_1" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.SET_ZOOM, zoomLevel: "full" } },
      });
      mock.advanceServerOnCallbackRawCard(threadCard.cardId, fullRes);

      const tickRes = await threadController.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          checked: true,
          value: { action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER, decisionId: "dec_1" },
        },
      });
      mock.advanceServerOnCallbackRawCard(threadCard.cardId, tickRes);

      // Supersede after zoom + checker callbacks succeeds cleanly with zero collision errors!
      const superseded = await threadController.supersedeApprovalCard(2);
      expect(superseded).not.toBeNull();
      expect(JSON.stringify(superseded)).toContain("Superseded by Round 2");
      expect(mock.getCollisionCount()).toBe(0);

      // (b) Multi-maintainer DM cards: zoom + tick checker + forced serverSeq jump + [ Approve ] locking both cards!
      const dmController = new ApprovalCardsController({
        client: mock.client,
        approvalSessionId: "strict_dm_appr",
        projectId: "evoclass_viewer",
        taskSlug: "fix-card-seq",
        gate: "gate_2",
        revisionRound: 1,
        riskTier: "yellow",
        flaggedDecisions: [{ id: "dec_2", label: "Confirm verification report" }],
        getMaintainers: () => [
          { openId: "ou_maint_a", name: "Alice" },
          { openId: "ou_maint_b", name: "Bob" },
        ],
      });

      const dispatched = await dmController.dispatchToMaintainers();
      const cardA = dispatched[0]!.cardId;
      const cardB = dispatched[1]!.cardId;

      const dmZoom = await dmController.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.SET_ZOOM, zoomLevel: "full" } },
      });
      mock.advanceServerOnCallbackRawCard(cardA, dmZoom);

      const dmTick = await dmController.handleCardAction({
        operator: { open_id: "ou_maint_a" },
        action: {
          checked: true,
          value: { action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER, decisionId: "dec_2" },
        },
      });
      mock.advanceServerOnCallbackRawCard(cardA, dmTick);

      // Force an external server sequence jump on cardB to prove retry recovery works across sibling lock too!
      mock.serverSeqByCard.set(cardB, (mock.serverSeqByCard.get(cardB) ?? 1) + 12);

      const dmApprove = await dmController.handleCardAction({
        operator: { open_id: "ou_maint_a", name: "Alice" },
        action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
      });
      mock.advanceServerOnCallbackRawCard(cardA, dmApprove);

      expect(dmApprove.toast?.type).toBe("success");
      expect(dmController.isLocked()).toBe(true);
      expect(JSON.stringify(mock.updatedCards.get(cardA)?.at(-1)?.card)).toContain(
        "Handled by Alice: Approved",
      );
      expect(JSON.stringify(mock.updatedCards.get(cardB)?.at(-1)?.card)).toContain(
        "Handled by Alice: Approved",
      );
      expect(mock.getCollisionCount()).toBe(1);
    });
  });

  describe("Task 5.3: 1-Level Nested Subagent Streaming Cards, 200-Tag Coalescing, [ Stop ] Interrupt & >10m Fallback", () => {
    it("renders subagent_spawn and downward send_message directly as 1-level nested indigo Subagent panels without duplicate grey tool blocks, while keeping upward child send_message inside children", async () => {
      const mock = createMockCardKitClient();
      const session = new StreamingReplyCardSession(mock.client);
      await session.start({
        replyToMessageId: "om_nested_1",
        stopActionPayload: { projectId: "demo-app", threadId: "omt_1" },
      });

      // Root thought -> collapsed when subagent_spawn starts
      await session.handleTurnEvent({
        type: "thinking_start",
        streamId: "orch_1",
        contentIndex: 0,
      });
      await session.handleTurnEvent({
        type: "thinking_end",
        streamId: "orch_1",
        contentIndex: 0,
        content: "Delegate coding to a subagent running Herdr.",
        durationMs: 420,
      });

      // Orchestrator calls `subagent_spawn` (without subagentId) -> creates running indigo Subagent panel
      await session.handleTurnEvent({
        type: "tool_start",
        toolCallId: "tc_spawn_1",
        toolName: "subagent_spawn",
        arguments: {
          description: "Run Coder in Herdr",
          task: "Implement nested subagent streaming card and run unit tests.",
        },
      });
      // Immediately after tool_start, 0 children -> outer panel shows `_Working…_` or prompt without empty elements
      const afterSpawnStart = mock.updatedCards.get("card_1")!.at(-1)!;
      assertValidCardV2Schema(afterSpawnStart);
      const spawnPanelsBeforeId = afterSpawnStart.body.elements.filter(
        (el) => el.tag === "collapsible_panel",
      ) as CardKitV2CollapsiblePanel[];
      // Only 2 collapsible panels: root Thought + Subagent (NO duplicate grey subagent_spawn tool panel!)
      expect(spawnPanelsBeforeId).toHaveLength(2);
      expect(spawnPanelsBeforeId[1]!.expanded).toBe(true);
      expect(spawnPanelsBeforeId[1]!.border?.color).toBe("indigo");
      expect(spawnPanelsBeforeId[1]!.header.background_color).toBe("indigo-50");
      expect(spawnPanelsBeforeId[1]!.header.title.content).toContain("Running…");

      // `tool_end` returns JSON {"id":"a3f9k2","status":"running"} -> binds subagentId in place!
      await session.handleTurnEvent({
        type: "tool_end",
        toolCallId: "tc_spawn_1",
        toolName: "subagent_spawn",
        arguments: {
          description: "Run Coder in Herdr",
          task: "Implement nested subagent streaming card and run unit tests.",
        },
        outputText: JSON.stringify({ id: "a3f9k2", status: "running" }),
        isError: false,
        durationMs: 35,
      });

      // Child subagent `a3f9k2` streams inner thinking + running bash + upward send_message
      await session.handleTurnEvent({
        type: "thinking_start",
        subagentId: "a3f9k2",
        streamId: "sub_1",
        contentIndex: 0,
      });
      await session.handleTurnEvent({
        type: "thinking_delta",
        subagentId: "a3f9k2",
        streamId: "sub_1",
        contentIndex: 0,
        delta: "Checking Herdr session pane w1:p1.",
        fullThinking: "Checking Herdr session pane w1:p1.",
      });
      await session.handleTurnEvent({
        type: "thinking_end",
        subagentId: "a3f9k2",
        streamId: "sub_1",
        contentIndex: 0,
        content: "Checking Herdr session pane w1:p1.",
        durationMs: 310,
      });
      await session.handleTurnEvent({
        type: "tool_start",
        subagentId: "a3f9k2",
        toolCallId: "sub_tc_1",
        toolName: "bash",
        arguments: { command: "herdr --session specovo agent prompt w1:p1 'Run coder'" },
      });

      const runningCard = mock.updatedCards.get("card_1")!.at(-1)!;
      assertValidCardV2Schema(runningCard);
      const runningSubPanel = runningCard.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id?.startsWith("sa_"),
      ) as CardKitV2CollapsiblePanel;
      expect(runningSubPanel).toBeDefined();
      expect(runningSubPanel.expanded).toBe(true);
      expect(runningSubPanel.header.title.content).toBe(
        "● Subagent a3f9k2 · Run Coder in Herdr · Running…",
      );
      const childPanels = runningSubPanel.elements.filter(
        (el) => el.tag === "collapsible_panel",
      ) as CardKitV2CollapsiblePanel[];
      expect(childPanels).toHaveLength(2);
      expect(childPanels[0]!.element_id).toMatch(/^sa_thk_/);
      expect(childPanels[0]!.expanded).toBe(false);
      expect(childPanels[0]!.header.title.content).toBe("Thought · 310ms");
      expect(childPanels[1]!.element_id).toMatch(/^sa_tl_/);
      expect(childPanels[1]!.expanded).toBe(true);
      expect(childPanels[1]!.header.title.content).toContain("herdr --session specovo");

      // Running card includes `[ Stop ]` button (`str_stop_btn`) with STREAMING_CARD_ACTIONS.STOP
      const runningJson = JSON.stringify(runningCard);
      expect(runningJson).toContain('"element_id":"str_stop_btn"');
      expect(runningJson).toContain(`"action":"${STREAMING_CARD_ACTIONS.STOP}"`);
      expect(runningJson).toContain('"projectId":"demo-app"');

      // Child finishes bash + sends upward `send_message` (has `subagentId: "a3f9k2"`) -> stays inside children!
      await session.handleTurnEvent({
        type: "tool_end",
        subagentId: "a3f9k2",
        toolCallId: "sub_tc_1",
        toolName: "bash",
        arguments: { command: "herdr --session specovo agent prompt w1:p1 'Run coder'" },
        outputText: "Coder finished all tasks.",
        isError: false,
        durationMs: 1200,
      });
      await session.handleTurnEvent({
        type: "tool_start",
        subagentId: "a3f9k2",
        toolCallId: "sub_tc_2",
        toolName: "send_message",
        arguments: { to: "orchestrator", message: "Coder done, tests green." },
      });
      await session.handleTurnEvent({
        type: "tool_end",
        subagentId: "a3f9k2",
        toolCallId: "sub_tc_2",
        toolName: "send_message",
        arguments: { to: "orchestrator", message: "Coder done, tests green." },
        outputText: "delivered",
        isError: false,
        durationMs: 12,
      });
      await session.handleTurnEvent({
        type: "subagent_end",
        subagentId: "a3f9k2",
        status: "done",
        summary: "Implemented nested panels and verified tests.",
        durationMs: 78_000,
      });

      // Downward `send_message` from Orchestrator (NO `subagentId`) creates a new Subagent panel at that call site
      await session.handleTurnEvent({
        type: "tool_start",
        toolCallId: "tc_down_msg",
        toolName: "send_message",
        arguments: { to: "a3f9k2", message: "Please also check dark-mode borders." },
      });
      await session.handleTurnEvent({
        type: "tool_end",
        toolCallId: "tc_down_msg",
        toolName: "send_message",
        arguments: { to: "a3f9k2", message: "Please also check dark-mode borders." },
        outputText: JSON.stringify({ id: "a3f9k2", status: "running" }),
        isError: false,
        durationMs: 10,
      });
      await session.handleTurnEvent({
        type: "subagent_end",
        subagentId: "a3f9k2",
        status: "done",
        summary: "Verified borders.",
        durationMs: 4000,
      });

      const finalCard = await session.complete("已完成编码与自检，全部测试通过。");
      assertValidCardV2Schema(finalCard);
      expect(finalCard.config?.streaming_mode).toBe(false);
      // Zero `[ Stop ]` button on completed card
      expect(JSON.stringify(finalCard)).not.toContain("str_stop_btn");

      const finalSubPanels = finalCard.body.elements.filter(
        (el) => el.tag === "collapsible_panel" && el.element_id?.startsWith("sa_"),
      ) as CardKitV2CollapsiblePanel[];
      expect(finalSubPanels).toHaveLength(2);
      expect(finalSubPanels[0]!.expanded).toBe(false);
      expect(finalSubPanels[0]!.header.title.content).toBe(
        "✓ Subagent a3f9k2 · Run Coder in Herdr · 1m 18s",
      );
      // Upward `send_message` is inside first subagent's children (3 child panels: Thought + bash + send_message)
      expect(
        finalSubPanels[0]!.elements.filter((el) => el.tag === "collapsible_panel"),
      ).toHaveLength(3);
      expect(JSON.stringify(finalSubPanels[0]!)).toContain("send_message → orchestrator");
      expect(finalSubPanels[1]!.expanded).toBe(false);
      expect(finalSubPanels[1]!.header.title.content).toContain("✓ Subagent a3f9k2 ·");
      // Final Chinese answer is rendered on the white canvas
      const lastEl = finalCard.body.elements.at(-1);
      expect(lastEl?.tag).toBe("markdown");
      if (lastEl?.tag === "markdown") {
        expect(lastEl.content).toBe("已完成编码与自检，全部测试通过。");
      }
    });

    it("coalesces older completed nested subagent children first before hitting the 200-tag Feishu CardKit ceiling (55+ nested calls)", () => {
      const makeChildTool = (idx: number, status: "done" | "running" | "error" = "done") => ({
        id: `sa_tl_${idx}`,
        kind: "tool" as const,
        toolCallId: `tc_${idx}`,
        toolName: "bash",
        status,
        title: `${status === "error" ? "✗" : status === "running" ? "⋯" : "✓"} $ step-${idx} · 50ms`,
        detailMarkdown: `\`\`\`text\noutput-${idx}\n\`\`\``,
        durationMs: 50,
      });

      const completedSubagent: StreamingSubagentBlock = {
        id: "sa_0",
        kind: "subagent",
        subagentId: "a3f9k2",
        description: "Run Coder in Herdr",
        prompt: "Implement all tasks",
        status: "done",
        children: Array.from({ length: 35 }, (_, idx) => makeChildTool(idx, "done")),
        summary: "All 35 steps finished.",
        durationMs: 65_000,
      };

      const activeSubagent: StreamingSubagentBlock = {
        id: "sa_1",
        kind: "subagent",
        subagentId: "d8k1m4",
        description: "Verify in Reviewer tab",
        prompt: "Run full verification suite",
        status: "running",
        children: [
          ...Array.from({ length: 20 }, (_, idx) => makeChildTool(100 + idx, "done")),
          makeChildTool(999, "running"),
        ],
      };

      const card = buildStreamingReplyCard({
        phase: "streaming",
        blocks: [
          {
            id: "thk_0",
            kind: "thinking",
            status: "done",
            content: "Orchestrating Coder and Reviewer.",
            durationMs: 250,
          },
          completedSubagent,
          activeSubagent,
        ],
        text: "",
        stopActionPayload: { projectId: "demo-app", threadId: "omt_coalesce" },
      });

      assertValidCardV2Schema(card);
      const totalTags = countCardKitTagNodes(card);
      expect(totalTags).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
      expect(totalTags).toBeLessThanOrEqual(189);

      // Completed subagent's children were coalesced into a compact markdown log (`sa_col_*`) first
      const sa0 = card.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id === "sa_0",
      ) as CardKitV2CollapsiblePanel;
      expect(sa0).toBeDefined();
      expect(JSON.stringify(sa0)).toContain("Earlier steps");

      // Active subagent's currently running child tool (`step-999`) is preserved expanded!
      const sa1 = card.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id === "sa_1",
      ) as CardKitV2CollapsiblePanel;
      expect(sa1).toBeDefined();
      expect(sa1.expanded).toBe(true);
      const activeRunningChild = sa1.elements.find(
        (el) =>
          el.tag === "collapsible_panel" &&
          el.header.title.content.includes("step-999"),
      ) as CardKitV2CollapsiblePanel | undefined;
      expect(activeRunningChild).toBeDefined();
      expect(activeRunningChild?.expanded).toBe(true);

      // Stop button still present
      expect(JSON.stringify(card)).toContain('"element_id":"str_stop_btn"');
    });

    it("supports session.interrupt(note) marking running subagents interrupted (■ Stopped), closing streaming mode, and removing [ Stop ]", async () => {
      const mock = createMockCardKitClient();
      const session = new StreamingReplyCardSession(mock.client);
      await session.start({
        replyToMessageId: "om_stop_1",
        stopActionPayload: { projectId: "demo-app", threadId: "omt_stop" },
      });

      await session.handleTurnEvent({
        type: "subagent_start",
        subagentId: "a3f9k2",
        description: "Run Coder in Herdr",
        prompt: "Implement feature",
      });
      await session.handleTurnEvent({
        type: "tool_start",
        subagentId: "a3f9k2",
        toolCallId: "tc_run",
        toolName: "bash",
        arguments: { command: "herdr --session specovo agent prompt w1:p1 'Code'" },
      });

      // Before interrupt, Stop button is rendered and subagent is expanded
      const beforeStop = mock.updatedCards.get("card_1")!.at(-1)!;
      expect(JSON.stringify(beforeStop)).toContain("str_stop_btn");

      await session.interrupt("已按你的要求暂停当前执行；worktree 与 Herdr 会话已保留，可随时继续。");
      expect(session.isClosed()).toBe(true);
      expect(session.isInterrupted()).toBe(true);

      const stoppedCard = mock.updatedCards.get("card_1")!.at(-1)!;
      assertValidCardV2Schema(stoppedCard);
      expect(stoppedCard.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(stoppedCard)).not.toContain("str_stop_btn");

      const subPanel = stoppedCard.body.elements.find(
        (el) => el.tag === "collapsible_panel" && el.element_id?.startsWith("sa_"),
      ) as CardKitV2CollapsiblePanel;
      expect(subPanel).toBeDefined();
      expect(subPanel.expanded).toBe(false);
      expect(subPanel.border?.color).toBe("grey-300");
      expect(subPanel.header.background_color).toBe("grey-100");
      expect(subPanel.header.title.content).toBe(
        "■ Subagent a3f9k2 · Run Coder in Herdr · Stopped",
      );
      expect(JSON.stringify(stoppedCard)).toContain("已按你的要求暂停当前执行");

      // Idempotent second interrupt call does not throw or emit extra updates
      const updatesAfterFirstInterrupt = mock.updatedCards.get("card_1")!.length;
      await session.interrupt("ignored second call");
      expect(mock.updatedCards.get("card_1")!.length).toBe(updatesAfterFirstInterrupt);
    });

    it("falls back transparently from cardElement.content and card.settings to updateCardKitWithSequenceRetry when Feishu >10 min streaming_mode expires", async () => {
      const mock = createMockCardKitClient();
      let serverSeq = 1;
      let forceCollisionOnce = true;

      // Simulate Feishu's ~10-min streaming timeout on cardElement.content and card.settings
      (mock.client.cardkit.v1.cardElement.content as ReturnType<typeof vi.fn>).mockImplementation(
        async () => ({
          code: 300315,
          msg: "streaming mode expired after 10 minutes",
        }),
      );
      (mock.client.cardkit.v1.card.settings as ReturnType<typeof vi.fn>).mockImplementation(
        async () => {
          throw new Error("streaming_mode already closed");
        },
      );
      (mock.client.cardkit.v1.card.update as ReturnType<typeof vi.fn>).mockImplementation(
        async (payload: {
          path: { card_id: string };
          data: { card: { data: string }; sequence: number };
        }) => {
          if (forceCollisionOnce) {
            forceCollisionOnce = false;
            serverSeq = payload.data.sequence + 10;
            return {
              code: 300309,
              msg: `ErrMsg: sequence number compare failed; server=${serverSeq}`,
            };
          }
          if (payload.data.sequence <= serverSeq) {
            return {
              code: 300309,
              msg: `ErrMsg: sequence number compare failed; server=${serverSeq}`,
            };
          }
          serverSeq = payload.data.sequence;
          const parsed = JSON.parse(payload.data.card.data) as CardKitV2Card;
          assertValidCardV2Schema(parsed);
          const list = mock.updatedCards.get(payload.path.card_id) ?? [];
          list.push(parsed);
          mock.updatedCards.set(payload.path.card_id, list);
          return { code: 0, data: {} };
        },
      );

      const session = new StreamingReplyCardSession(mock.client);
      await session.start({
        replyToMessageId: "om_timeout_1",
        stopActionPayload: { projectId: "demo-app", threadId: "omt_long" },
      });
      expect(session.isStreamingModeActive()).toBe(true);

      // First text stream hits expired cardElement.content -> catches without throwing,
      // flips streamingModeActive=false, and pushes via updateCardKitWithSequenceRetry (recovering from 300309!)
      await session.streamText("Working through long task (minute 11)...");
      expect(session.isStreamingModeActive()).toBe(false);
      expect(mock.client.cardkit.v1.cardElement.content).toHaveBeenCalledTimes(1);
      const updatesAfterFallback = mock.updatedCards.get("card_1") ?? [];
      expect(updatesAfterFallback.length).toBeGreaterThanOrEqual(1);
      expect(updatesAfterFallback.at(-1)!.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(updatesAfterFallback.at(-1)!)).toContain("minute 11");
      expect(JSON.stringify(updatesAfterFallback.at(-1)!)).toContain("str_stop_btn");

      // Subsequent streamText calls skip cardElement.content entirely and route straight to card.update
      await session.streamText("Minute 12 update...");
      expect(mock.client.cardkit.v1.cardElement.content).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mock.updatedCards.get("card_1")!.at(-1)!)).toContain("Minute 12");

      // complete() skips failing card.settings when already fallen back and seals via card.update
      const finalCard = await session.complete("Completed cleanly after 14 minutes.");
      expect(mock.client.cardkit.v1.card.settings).not.toHaveBeenCalled();
      expect(finalCard.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(finalCard)).toContain("Completed cleanly after 14 minutes.");
      expect(JSON.stringify(finalCard)).not.toContain("str_stop_btn");

      // Also verify direct card.settings failure during complete() without prior cardElement failure
      const mock2 = createMockCardKitClient();
      (mock2.client.cardkit.v1.card.settings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("streaming channel expired"),
      );
      const session2 = new StreamingReplyCardSession(mock2.client);
      await session2.start({ replyToMessageId: "om_timeout_2" });
      const finalCard2 = await session2.complete("Done despite expired settings.");
      expect(session2.isStreamingModeActive()).toBe(false);
      expect(JSON.stringify(finalCard2)).toContain("Done despite expired settings.");
      expect(mock2.updatedCards.get("card_1")!.length).toBeGreaterThanOrEqual(1);
    });
  });
});

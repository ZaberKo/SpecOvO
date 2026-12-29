import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_CARD_ACTIONS,
  ApprovalCardsController,
  assertValidCardV2Schema,
  buildMaintainerApprovalCard,
  countCardKitTagNodes,
  MAX_CARDKIT_V2_TAG_NODES,
  type ApprovalVerifiedWakeEvent,
} from "../../../src/feishu/cards/index.js";
import {
  parseReviewMarkdown,
  serializeReviewMarkdown,
  validateReviewMarkdown,
  type ReviewSubmission,
} from "../../../src/feishu/docs/index.js";
import type {
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2InteractiveContainer,
  FeishuSdkClient,
} from "../../../src/feishu/types.js";

function createMockThreadApprovalClient() {
  let cardSeq = 0;
  let msgSeq = 0;
  const createdCards = new Map<string, CardKitV2Card>();
  const updatedCards = new Map<string, CardKitV2Card[]>();
  const threadReplies: Array<{
    replyToMessageId: string;
    replyInThread?: boolean;
    cardId?: string;
    messageId: string;
  }> = [];

  const client = {
    cardkit: {
      v1: {
        card: {
          create: vi.fn(async (payload: { data: { data: string } }) => {
            const parsed = JSON.parse(payload.data.data) as CardKitV2Card;
            assertValidCardV2Schema(parsed);
            const cardId = `card_th_${++cardSeq}`;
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
              createdCards.set(payload.path.card_id, parsed);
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
            data: { reply_in_thread?: boolean; content: string };
          }) => {
            const messageId = `om_appr_${++msgSeq}`;
            const parsed = JSON.parse(payload.data.content) as {
              data?: { card_id?: string };
            };
            threadReplies.push({
              replyToMessageId: payload.path.message_id,
              replyInThread: payload.data.reply_in_thread,
              cardId: parsed.data?.card_id,
              messageId,
            });
            return { code: 0, data: { message_id: messageId } };
          },
        ),
        create: vi.fn(async () => ({
          code: 0,
          data: { message_id: `om_dm_${++msgSeq}` },
        })),
      },
    },
  } as unknown as FeishuSdkClient;

  return { client, createdCards, updatedCards, threadReplies };
}

function findElementById(
  elements: readonly CardKitV2Element[],
  id: string,
): CardKitV2Element | undefined {
  for (const el of elements) {
    if ("element_id" in el && el.element_id === id) {
      return el;
    }
    if (el.tag === "column_set") {
      for (const col of el.columns) {
        const nested = findElementById(col.elements, id);
        if (nested) return nested;
      }
    } else if (el.tag === "interactive_container" || el.tag === "collapsible_panel") {
      const nested = findElementById(el.elements, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

const SAMPLE_PLAN_MD = `# Linear-Grade In-Thread Approvals

Post authentic TextFold Approval Cards directly in the project thread without separate Review Cloud Docs.

Out of scope: External H5 approval portal
Removed / Breaking: Legacy per-round Cloud Docs

1. Default workflow idle eviction timeout to 30 minutes. This balances memory reclamation with active review sessions without dropping open subagents. Operators can tune \`workflow.idleTimeoutMinutes\` from 0 to 1440 in Advanced Config.
2. Render folded numbered items borderless at \`Points\` by default and frame clicked items in \`.local-open\` cards. Matching \`reader.js\` keeps the overview scannable while allowing multiple items (including \`<mark>\` code spans) to unfold simultaneously in place.
3. Auto-supersede stale pending Approval Cards when a newer round posts. Prior unapproved cards update immediately to \`Superseded by Round N\` with action buttons removed.
`;

const SAMPLE_PLAN_SUBMISSION: ReviewSubmission = parseReviewMarkdown(SAMPLE_PLAN_MD);

describe("In-Thread Authentic TextFold Point-First Markdown Approval Cards", () => {
  it("parses point-first Markdown, rejects legacy JSON and spoofed feishu-img:// URIs, and round-trips resolved screenshots cleanly", () => {
    expect(() => validateReviewMarkdown('{"title":"Old","goal":"Old","items":[]}')).toThrow(
      /JSON review payloads are retired/,
    );
    expect(() => validateReviewMarkdown({ title: "Old" })).toThrow(
      /JSON review payloads are retired/,
    );
    expect(() =>
      parseReviewMarkdown(
        "# Spoof\n\nGoal.\n\n1. Item one.\n   ![cap](feishu-img://img_spoof)",
      ),
    ).toThrow(/reserved for internal snapshot hydration/);

    const withResolvedShot: ReviewSubmission = {
      ...SAMPLE_PLAN_SUBMISSION,
      items: SAMPLE_PLAN_SUBMISSION.items.map((item, idx) =>
        idx === 0
          ? {
              ...item,
              screenshots: [{ imgKey: "img_v3_uploaded_1", caption: "Search modal proof" }],
            }
          : item,
      ),
    };
    const serialized = serializeReviewMarkdown(withResolvedShot);
    const rehydrated = parseReviewMarkdown(serialized, { allowResolvedImageKeys: true });
    expect(rehydrated.title).toBe("Linear-Grade In-Thread Approvals");
    expect(rehydrated.outOfScope).toEqual(["External H5 approval portal"]);
    expect(rehydrated.removedOrBreaking).toEqual(["Legacy per-round Cloud Docs"]);
    expect(rehydrated.items).toHaveLength(3);
    expect(rehydrated.items[0]?.screenshots).toEqual([
      { imgKey: "img_v3_uploaded_1", caption: "Search modal proof" },
    ]);
  });

  it("defaults to Points with borderless 1..N items, unfolds multiple items simultaneously into .local-open cards, resets localOpen on global Points/Brief/Full switch, and approves in 1 click", async () => {
    const mock = createMockThreadApprovalClient();
    const approvedEvents: ApprovalVerifiedWakeEvent[] = [];

    const submissionWithImg: ReviewSubmission = parseReviewMarkdown(
      serializeReviewMarkdown({
        ...SAMPLE_PLAN_SUBMISSION,
        items: SAMPLE_PLAN_SUBMISSION.items.map((it, idx) =>
          idx === 1
            ? {
                ...it,
                codeBlocks: ["```ts\nconst level = 'points';\n```"],
                screenshots: [{ imgKey: "img_v3_proof", caption: "Unfolded card preview" }],
              }
            : it,
        ),
      }),
      { allowResolvedImageKeys: true },
    );

    const controller = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_plan_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "plan",
      revisionRound: 1,
      reviewSubmission: submissionWithImg,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
      onApproved: (ev) => {
        approvedEvents.push(ev);
      },
    });

    const posted = await controller.postToThread("om_thread_root_1");
    expect(posted.phase).toBe("plan");
    expect(controller.getZoomLevel()).toBe("points");
    expect(mock.threadReplies).toHaveLength(1);
    expect(mock.threadReplies[0]?.replyInThread).toBe(true);

    // 1. Default view is `Points` (`az_pts` primary): all 3 items render borderless (`has_border: false`)
    //    showing ONLY their 1st sentence + grey `…`, with zero Review Doc buttons and zero yellow pills!
    const pointsCard = mock.createdCards.get(posted.cardId)!;
    assertValidCardV2Schema(pointsCard);
    expect(pointsCard.header).toBeUndefined();
    expect(countCardKitTagNodes(pointsCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    expect(findElementById(pointsCard.body.elements, "az_pts")).toMatchObject({
      tag: "button",
      type: "primary",
    });
    const pointsJson = JSON.stringify(pointsCard);
    expect(pointsJson).not.toContain("Review Doc");
    expect(pointsJson).not.toContain("Decision Required");
    expect(pointsJson).toContain("1. Default workflow idle eviction timeout to 30 minutes.");
    expect(pointsJson).not.toContain("This balances memory reclamation");
    expect(pointsJson).not.toContain("img_v3_proof");

    const box0Points = findElementById(
      pointsCard.body.elements,
      "tf_box_0",
    ) as CardKitV2InteractiveContainer;
    const box1Points = findElementById(
      pointsCard.body.elements,
      "tf_box_1",
    ) as CardKitV2InteractiveContainer;
    expect(box0Points.has_border).toBe(false);
    expect(box1Points.has_border).toBe(false);

    // 2. Click item 1 (`itemIndex: 0`) AND item 2 (`itemIndex: 1`) -> BOTH stay open simultaneously
    //    as `.local-open` grey-bordered rounded cards (`has_border: true, border_color: "grey"`)
    //    while item 3 (`tf_box_2`) stays borderless folded!
    const open0 = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "points",
          openItems: [],
        },
      },
    });
    expect(controller.getLocalOpenItems()).toEqual([0]);
    const open0And1 = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          openItems: [0],
        },
      },
    });
    expect(controller.getLocalOpenItems()).toEqual([0, 1]);
    const multiOpenCard = open0And1.card!.data;
    assertValidCardV2Schema(multiOpenCard);

    const openBox0 = findElementById(
      multiOpenCard.body.elements,
      "tf_box_0",
    ) as CardKitV2InteractiveContainer;
    const openBox1 = findElementById(
      multiOpenCard.body.elements,
      "tf_box_1",
    ) as CardKitV2InteractiveContainer;
    const closedBox2 = findElementById(
      multiOpenCard.body.elements,
      "tf_box_2",
    ) as CardKitV2InteractiveContainer;
    expect(openBox0).toMatchObject({ has_border: true, border_color: "grey" });
    expect(openBox1).toMatchObject({ has_border: true, border_color: "grey" });
    expect(closedBox2).toMatchObject({ has_border: false });

    const multiOpenJson = JSON.stringify(multiOpenCard);
    expect(multiOpenJson).toContain(
      "1. **Default workflow idle eviction timeout to 30 minutes.** This balances memory reclamation",
    );
    // `<mark>` inside inline backticks is NOT mangled into `&lt;mark&gt;`!
    expect(multiOpenJson).toContain("`<mark>`");
    expect(multiOpenJson).not.toContain("&lt;mark&gt;");
    // Inline uploaded screenshot & code block render inside unfolded item 2!
    expect(multiOpenJson).toContain("img_v3_proof");
    expect(multiOpenJson).toContain("const level = 'points';");
    // Item 3 remains folded at Points
    expect(multiOpenJson).not.toContain("Prior unapproved cards update immediately");

    // Clicking item 1 (`itemIndex: 0`) again folds item 1 back while keeping item 2 open!
    const fold0Back = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "points",
          openItems: [0, 1],
        },
      },
    });
    expect(controller.getLocalOpenItems()).toEqual([1]);
    expect(
      findElementById(fold0Back.card!.data.body.elements, "tf_box_0"),
    ).toMatchObject({ has_border: false });
    expect(
      findElementById(fold0Back.card!.data.body.elements, "tf_box_1"),
    ).toMatchObject({ has_border: true });

    // 3. Clicking global `[ Brief ]` clears `localOpenItems` (`reader.js:1071`) and shows 1st + 2nd sentences borderless
    const briefZoom = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
          zoomLevel: "brief",
        },
      },
    });
    expect(controller.getZoomLevel()).toBe("brief");
    expect(controller.getLocalOpenItems()).toEqual([]);
    const briefJson = JSON.stringify(briefZoom.card!.data);
    expect(briefJson).toContain(
      "1. **Default workflow idle eviction timeout to 30 minutes.** This balances memory reclamation",
    );
    expect(briefJson).not.toContain("0 to 1440 in Advanced Config");
    expect(
      findElementById(briefZoom.card!.data.body.elements, "tf_box_1"),
    ).toMatchObject({ has_border: false });

    // 4. Global `[ Full ]` reveals all sentences, code blocks, and screenshots without item click callbacks
    const fullZoom = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
          zoomLevel: "full",
        },
      },
    });
    const fullJson = JSON.stringify(fullZoom.card!.data);
    expect(fullJson).toContain("0 to 1440 in Advanced Config");
    expect(fullJson).toContain("img_v3_proof");
    const fullBox1 = findElementById(
      fullZoom.card!.data.body.elements,
      "tf_box_1",
    ) as CardKitV2InteractiveContainer;
    expect(fullBox1.behaviors).toBeUndefined();

    // 5. Unauthorized outsider clicking `[ Approve ]` is rejected
    const outsiderApprove = await controller.handleCardAction({
      operator: { open_id: "ou_outsider", name: "Bob" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(outsiderApprove.toast?.type).toBe("error");
    expect(controller.isLocked()).toBe(false);

    // 6. Authorized group member clicks `[ Approve ]` -> folds items back to `Points` while preserving
    // interactive TextFold zoom/unfold + inline screenshots, and locks bottom row to `Approved by Alice`
    const maintApprove = await controller.handleCardAction({
      operator: { open_id: "ou_maint_alice", name: "Alice" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(maintApprove.toast?.type).toBe("success");
    expect(controller.isLocked()).toBe(true);
    const approvedJson = JSON.stringify(maintApprove.card?.data);
    expect(approvedJson).toContain("<text_tag color='green'>Approved</text_tag>");
    expect(approvedJson).toContain("<font color='grey'>**Plan Points** · 3</font>");
    expect(approvedJson).toContain("<font color='green'>✓</font> **Approved by Alice**");
    expect(approvedJson).not.toContain("Reviewed Items");
    expect(approvedJson).not.toContain("btn_approve");
    // TextFold zoom controls (`az_pts`, `az_brf`, `az_ful`) and folded `tf_box_0..2` rows remain active!
    expect(approvedJson).toContain("az_pts");
    expect(approvedJson).toContain("tf_box_1");
    expect(approvedJson).not.toContain("img_v3_proof"); // Folded at `Points` right after approve

    // 7. Clicking item 2 (`itemIndex: 1`) AFTER `[ Approve ]` unfolds `.local-open` and renders inline screenshot `img_v3_proof`!
    const postApproveUnfold = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          openItems: [],
        },
      },
    });
    expect(postApproveUnfold.toast).toBeUndefined();
    const postApproveUnfoldJson = JSON.stringify(postApproveUnfold.card?.data);
    expect(postApproveUnfoldJson).toContain("img_v3_proof");
    expect(postApproveUnfoldJson).toContain("<font color='green'>✓</font> **Approved by Alice**");

    expect(approvedEvents).toEqual([
      expect.objectContaining({
        kind: "approval_verified",
        phase: "plan",
        workflow: "in-thread-approvals",
        projectId: "demo-app",
        revisionRound: 1,
        approvedBy: "ou_maint_alice",
        approvedByName: "Alice",
      }),
    ]);
  });

  it("supports 2-step inline button override for red Blocking findings (zero input form) and self-heals legacy callbacks", async () => {
    const mock = createMockThreadApprovalClient();
    const approvedEvents: ApprovalVerifiedWakeEvent[] = [];

    const redSubmission = parseReviewMarkdown(
      `${SAMPLE_PLAN_MD}\nBlocking: External staging OAuth endpoint unreachable from sandbox\n`,
    );

    const controller = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_acc_red_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: redSubmission,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
      isAuthorizedApprover: (openId) => openId === "ou_maint_alice" || openId === "ou_member_dev",
      onApproved: (ev) => {
        approvedEvents.push(ev);
      },
    });

    const posted = await controller.postToThread("om_thread_root_1");
    const initialRed = mock.createdCards.get(posted.cardId)!;
    assertValidCardV2Schema(initialRed);
    const initialRedJson = JSON.stringify(initialRed);
    expect(initialRedJson).toContain("<text_tag color='red'>Blocking</text_tag>");
    expect(initialRedJson).toContain("Override & Approve...");

    const legacySubmit = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: {
        value: { action: APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES },
      },
    });
    expect(legacySubmit.toast?.type).toBe("info");
    expect(controller.isLocked()).toBe(false);

    const directApprove = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(directApprove.toast?.type).toBe("error");

    const step1 = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE } },
    });
    expect(step1.toast?.type).toBe("warning");
    expect(JSON.stringify(step1.card?.data)).toContain("Override blocking findings and approve?");

    const cancelled = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.CANCEL_OVERRIDE } },
    });
    expect(cancelled.toast?.type).toBe("info");
    expect(JSON.stringify(cancelled.card?.data)).toContain("Override & Approve...");

    await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.BEGIN_OVERRIDE } },
    });
    const confirmed = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE } },
    });
    expect(confirmed.toast?.type).toBe("success");
    expect(controller.isLocked()).toBe(true);
    expect(approvedEvents[0]).toMatchObject({
      approvedBy: "ou_member_dev",
      approvedByName: "Dev Charlie",
      isRedOverride: true,
    });
  });

  it("auto-supersedes stale pending Approval Cards, locks dangling cards as Closed, and enforces <= 200 nodes with zero host paths", async () => {
    const mock = createMockThreadApprovalClient();

    const round1 = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_plan_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "plan",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
    });

    await round1.postToThread("om_thread_root_1");
    const supersededCard = await round1.supersedeApprovalCard(2);
    expect(supersededCard).not.toBeNull();
    assertValidCardV2Schema(supersededCard!);
    expect(JSON.stringify(supersededCard)).toContain(
      "<text_tag color='neutral'>Superseded</text_tag>",
    );
    expect(JSON.stringify(supersededCard)).toContain("tf_box_0");
    expect(JSON.stringify(supersededCard)).toContain("az_pts");

    const dangling = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_dangling",
      projectId: "demo-app",
      taskSlug: "dangling-slug",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
    });
    await dangling.postToThread("om_thread_root_2");
    const closed = await dangling.markSuperseded("Closed — workflow merged");
    expect(JSON.stringify(closed)).toContain("<text_tag color='neutral'>Closed</text_tag>");
    expect(JSON.stringify(closed)).toContain("<font color='grey'>**Acceptance Checks** · 3</font>");
    expect(JSON.stringify(closed)).toContain("tf_box_0");

    // Verify resolveOperatorName resolves ordinary bound-group Member display names when event.operator.name is omitted
    const memberCtrl = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_member_name",
      projectId: "demo-app",
      taskSlug: "member-name-slug",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "ou_maint_alice" }],
      resolveOperatorName: (openId) => (openId === "ou_member_zaber" ? "Zaber" : openId),
      isAuthorizedApprover: (openId) => openId === "ou_member_zaber",
    });
    await memberCtrl.postToThread("om_thread_root_3");
    const memberApproved = await memberCtrl.handleCardAction({
      operator: { open_id: "ou_member_zaber" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(memberApproved.toast?.type).toBe("success");
    expect(JSON.stringify(memberApproved.card?.data)).toContain(
      "<font color='green'>✓</font> **Approved by Zaber**",
    );
    expect(JSON.stringify(memberApproved.card?.data)).not.toContain("ou_member_zaber");

    const card = buildMaintainerApprovalCard({
      approvalSessionId: "sess_clean",
      projectId: "demo-app",
      taskSlug: "clean-slug",
      phase: "plan",
      revisionRound: 2,
      reviewSubmission: {
        ...SAMPLE_PLAN_SUBMISSION,
        revisionDeltas: ["Tightened idle timeout lead sentence per thread feedback"],
      },
      zoomLevel: "full",
    });
    assertValidCardV2Schema(card);
    expect(countCardKitTagNodes(card)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const json = JSON.stringify(card);
    expect(json).not.toContain("/home/");
    expect(json).not.toContain("~/.specovo");
    expect(json).not.toContain("config.jsonc");

    // Verify screenshot-heavy reviews (e.g. 35 items x 2 screenshots = 70 screenshots) stay <= 200 tags at Full zoom!
    const heavyLines = [
      "# Screenshot-Heavy Acceptance",
      "",
      "Verify 200-tag CardKit budget holds even on 35 items with 2 screenshots each.",
      "",
      ...Array.from({ length: 35 }, (_, idx) =>
        [
          `${idx + 1}. Verified scenario ${idx + 1} end to end. Checked live response. Captured dual screenshots.`,
          `   ![Shot A ${idx + 1}](feishu-img://img_a_${idx + 1})`,
          `   ![Shot B ${idx + 1}](feishu-img://img_b_${idx + 1})`,
        ].join("\n"),
      ),
    ].join("\n");
    const heavySubmission = parseReviewMarkdown(heavyLines, { allowResolvedImageKeys: true });
    const heavyFullCard = buildMaintainerApprovalCard({
      approvalSessionId: "sess_heavy",
      projectId: "demo-app",
      taskSlug: "heavy-slug",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: heavySubmission,
      zoomLevel: "full",
    });
    assertValidCardV2Schema(heavyFullCard);
    expect(JSON.stringify(heavyFullCard)).toContain(
      "<font color='grey'>**Acceptance Checks** · 35</font>",
    );
    expect(countCardKitTagNodes(heavyFullCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
  });
});

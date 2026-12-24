import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_CARD_ACTIONS,
  ApprovalCardsController,
  assertValidCardV2Schema,
  buildMaintainerApprovalCard,
  countCardKitTagNodes,
  MAX_CARDKIT_V2_TAG_NODES,
  type ApprovalVerifiedWakeEvent,
  type RevisionRequestedWakeEvent,
} from "../../../src/feishu/cards/index.js";
import {
  validateReviewSubmission,
  type ReviewSubmission,
} from "../../../src/feishu/docs/index.js";
import type {
  BatchDocumentComment,
  CardKitV2Card,
  CardKitV2Checker,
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

const SAMPLE_PLAN_SUBMISSION: ReviewSubmission = validateReviewSubmission({
  title: "Linear-Grade In-Thread Approvals",
  goal: "Post TextFold-zoomable Approval Cards directly in the project thread.",
  outOfScope: ["External H5 approval portal"],
  removedOrBreaking: ["DM fan-out approval cards"],
  items: [
    {
      id: "timeout_policy",
      tier: "yellow",
      takeaway: "Default workflow idle eviction timeout to 30 minutes",
      key: "Balances memory reclamation with active review sessions; configurable in Advanced Config.",
      full: "### Requirement: Idle Eviction\nWorkflow sessions SHALL evict after 30 minutes of true idle time.",
      sourcePath: "specs/agents/orchestrator.md",
    },
    {
      id: "zoom_controls",
      tier: "green",
      takeaway: "Expose Points / Brief / Full zoom buttons directly on Approval Cards",
      key: "Allows reviewers to expand or collapse details inline inside Feishu chat.",
      full: "### Requirement: TextFold Zoom\nApproval Cards MUST support Points, Brief, and Full zoom levels.",
      sourcePath: "specs/feishu/review-docs.md",
    },
    {
      id: "auto_supersede",
      tier: "green",
      takeaway: "Auto-supersede stale pending Approval Cards when a newer round posts",
      key: "Prevents accidental approval of outdated review rounds.",
      full: "### Requirement: Supersede\nPrior unapproved cards MUST update to Superseded by Round N.",
    },
  ],
});

describe("In-Thread Linear-Grade TextFold Approval Cards", () => {
  it("posts in-thread with risk-asymmetric Brief default, supports Points/Brief/Full zoom preserving ticked yellow checker state, enforces Maintainer-only Approve, and wakes Orchestrator", async () => {
    const mock = createMockThreadApprovalClient();
    const approvedEvents: ApprovalVerifiedWakeEvent[] = [];

    const controller = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_plan_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "plan",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      reviewDocUrl: "https://feishu.cn/docx/doxcn_plan_r1",
      reviewDocToken: "doxcn_plan_r1",
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
      onApproved: (ev) => {
        approvedEvents.push(ev);
      },
    });

    const posted = await controller.postToThread("om_thread_root_1");
    expect(posted.phase).toBe("plan");
    expect(mock.threadReplies).toHaveLength(1);
    expect(mock.threadReplies[0]?.replyInThread).toBe(true);
    expect(mock.threadReplies[0]?.replyToMessageId).toBe("om_thread_root_1");

    // Headerless pure-white Linear Approval Card with risk-asymmetric `Brief` default:
    // - `card.header` omitted (`config.summary.content` set)
    // - Row 0 top bar (`appr_topbar`) with phase/slug/round, `Decision Required` pill, and bordered `Review Doc ↗` button
    // - Row 1 thin `hr`
    // - Yellow item shows takeaway + key rationale; Green items show compact 1-line takeaways
    const briefCard = mock.createdCards.get(posted.cardId)!;
    assertValidCardV2Schema(briefCard);
    expect(briefCard.header).toBeUndefined();
    expect(briefCard.config?.summary?.content).toContain("in-thread-approvals");
    expect(briefCard.body.elements[0]?.element_id).toBe("appr_topbar");
    expect(briefCard.body.elements[1]).toMatchObject({ tag: "hr", element_id: "appr_hr" });
    expect(countCardKitTagNodes(briefCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const briefJson = JSON.stringify(briefCard);
    expect(briefJson).toContain("Default workflow idle eviction timeout to 30 minutes");
    expect(briefJson).toContain("Balances memory reclamation");
    expect(briefJson).toContain("Expose Points / Brief / Full zoom buttons");
    expect(briefJson).not.toContain("Workflow sessions SHALL evict");
    expect(briefJson).not.toContain("Approval Cards MUST support Points");
    expect(JSON.stringify(briefCard.body.elements[0])).toContain("**Plan Review** · R1");
    expect(JSON.stringify(briefCard.body.elements[0])).toContain(
      "<text_tag color='yellow'>Decision Required</text_tag>",
    );
    expect(JSON.stringify(briefCard.body.elements[0])).toContain('"content":"Review Doc"');
    expect(JSON.stringify(briefCard.body.elements[0])).toContain('"type":"default"');
    expect(briefJson).toContain("`in-thread-approvals`");
    // Zero traffic-light emoji spam and Review Doc appears strictly ONCE (in top bar)
    expect(briefJson).not.toMatch(/[🔴🟡🟢]/u);
    expect(briefJson.split('"content":"Review Doc"')).toHaveLength(2);

    // 1. Maintainer ticks the yellow `checker`
    await controller.handleCardAction({
      operator: { open_id: "ou_maint_alice" },
      action: {
        checked: true,
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
          decisionId: "timeout_policy",
        },
      },
    });
    expect(controller.getCheckedDecisions()).toEqual(["timeout_policy"]);

    // 2. Any regular Member can switch TextFold zoom to `[ Full ]` and `[ Points ]` without losing ticked checker state!
    const fullZoom = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
          zoomLevel: "full",
        },
      },
    });
    expect(fullZoom.card?.data).toBeDefined();
    assertValidCardV2Schema(fullZoom.card!.data);
    const fullJson = JSON.stringify(fullZoom.card!.data);
    expect(fullJson).toContain("Workflow sessions SHALL evict");
    expect(fullJson).toContain("Approval Cards MUST support Points");
    const checkerAfterFull = fullZoom.card!.data.body.elements.find(
      (el) => el.tag === "checker",
    ) as CardKitV2Checker | undefined;
    expect(checkerAfterFull?.checked).toBe(true);

    const pointsZoom = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.SET_ZOOM,
          zoomLevel: "points",
        },
      },
    });
    const pointsJson = JSON.stringify(pointsZoom.card!.data);
    expect(pointsJson).not.toContain("Balances memory reclamation");
    expect(pointsJson).not.toContain("Workflow sessions SHALL evict");
    const checkerAfterPoints = pointsZoom.card!.data.body.elements.find(
      (el) => el.tag === "checker",
    ) as CardKitV2Checker | undefined;
    expect(checkerAfterPoints?.checked).toBe(true);

    // 3. Regular Member clicking `[ Approve ]` is deterministically rejected!
    const memberApprove = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member", name: "Bob" },
      action: {
        value: { action: APPROVAL_CARD_ACTIONS.APPROVE },
      },
    });
    expect(memberApprove.toast?.type).toBe("error");
    expect(memberApprove.toast?.content).toMatch(/Permission denied/);
    expect(controller.isLocked()).toBe(false);
    expect(approvedEvents).toHaveLength(0);

    // 4. Verified Maintainer clicks `[ Approve ]` -> locks card in-place to `Approved by Alice`,
    //    returns raw card directly without redundant cardkit.v1.card.update, keeps collapsed Reviewed Items,
    //    omits duplicate disabled button, and emits structured wake event
    const maintApprove = await controller.handleCardAction({
      operator: { open_id: "ou_maint_alice", name: "Alice" },
      action: {
        value: { action: APPROVAL_CARD_ACTIONS.APPROVE },
      },
    });
    expect(maintApprove.toast?.type).toBe("success");
    expect(controller.isLocked()).toBe(true);
    // Thread-mode callback returns `{ card: { type: "raw", data } }` directly — zero redundant card.update HTTP call!
    expect(mock.updatedCards.get(posted.cardId) ?? []).toHaveLength(0);
    expect(maintApprove.card?.data.header).toBeUndefined();
    expect(JSON.stringify(maintApprove.card?.data.body.elements[0])).toContain(
      "<text_tag color='green'>Approved</text_tag>",
    );
    const approvedJson = JSON.stringify(maintApprove.card?.data);
    expect(approvedJson).toContain("<font color='green'>✓</font> **Approved by Alice**");
    expect(approvedJson).toContain("Reviewed Items (3)");
    expect(approvedJson).toContain('"expanded":false');
    expect(approvedJson).not.toContain("btn_locked_status");
    expect(approvedJson).not.toContain("btn_approve");
    expect(approvedJson).not.toContain("appr_rev_form");
    expect(approvedEvents).toEqual([
      expect.objectContaining({
        kind: "approval_verified",
        phase: "plan",
        workflow: "in-thread-approvals",
        projectId: "demo-app",
        revisionRound: 1,
        approvedBy: "ou_maint_alice",
        approvedByName: "Alice",
        checkedItems: ["timeout_policy"],
      }),
    ]);
  });

  it("bundles inline feedback form + unresolved Cloud Doc comments on [ Submit Changes ] and locks card to Changes Requested", async () => {
    const mock = createMockThreadApprovalClient();
    const revisionEvents: RevisionRequestedWakeEvent[] = [];
    const mockComments: BatchDocumentComment[] = [
      {
        commentId: "cmt_1",
        isWhole: false,
        isSolved: false,
        quote: "30 minutes of true idle time",
        replies: [{ text: "Make default 45 minutes for long builds." }],
        combinedFeedback: "Make default 45 minutes for long builds.",
      },
    ];

    const controller = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_acc_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      reviewDocUrl: "https://feishu.cn/docx/doxcn_acc_r1",
      reviewDocToken: "doxcn_acc_r1",
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
      fetchCloudDocComments: vi.fn(async () => mockComments),
      onRevisionRequested: (ev) => {
        revisionEvents.push(ev);
      },
    });

    const posted = await controller.postToThread("om_thread_root_1");
    expect(posted.phase).toBe("acceptance");

    const submitRes = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev", name: "Dev Charlie" },
      action: {
        value: { action: APPROVAL_CARD_ACTIONS.SUBMIT_CHANGES },
        form_value: { feedback: "Fix empty-state button alignment too." },
      },
    });

    expect(submitRes.toast?.type).toBe("info");
    expect(submitRes.toast?.content).toContain("1 Cloud Doc comment");
    expect(controller.isLocked()).toBe(true);
    expect(mock.updatedCards.get(posted.cardId) ?? []).toHaveLength(0);
    expect(submitRes.card?.data.header).toBeUndefined();
    expect(JSON.stringify(submitRes.card?.data.body.elements[0])).toContain(
      "<text_tag color='orange'>Changes Requested</text_tag>",
    );
    const submitJson = JSON.stringify(submitRes.card?.data);
    expect(submitJson).toContain("<font color='orange'>↺</font> **Changes Requested by Dev Charlie**");
    expect(submitJson).toContain("Reviewed Items (3)");
    expect(submitJson).not.toContain("btn_locked_status");
    expect(submitJson).not.toContain("appr_rev_form");
    expect(revisionEvents).toHaveLength(1);
    expect(revisionEvents[0]).toMatchObject({
      kind: "revision_requested",
      phase: "acceptance",
      workflow: "in-thread-approvals",
      requestedBy: "ou_member_dev",
      requestedByName: "Dev Charlie",
      cardFeedback: "Fix empty-state button alignment too.",
      cloudDocComments: mockComments,
      reviewDocToken: "doxcn_acc_r1",
    });
  });

  it("auto-supersedes stale pending Approval Cards in-place to 'Superseded by Round <N>' with neutral pill and clean 1-line pointer", async () => {
    const mock = createMockThreadApprovalClient();

    const round1 = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_plan_r1",
      projectId: "demo-app",
      taskSlug: "in-thread-approvals",
      phase: "plan",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      reviewDocUrl: "https://feishu.cn/docx/doxcn_plan_r1",
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
    });

    const posted1 = await round1.postToThread("om_thread_root_1");
    expect(round1.isLocked()).toBe(false);

    // Round 2 arrives after natural thread discussion -> supersede Round 1 in-place!
    const supersededCard = await round1.supersedeApprovalCard(2);
    expect(supersededCard).not.toBeNull();
    assertValidCardV2Schema(supersededCard!);
    expect(supersededCard!.header).toBeUndefined();
    expect(JSON.stringify(supersededCard!.body.elements[0])).toContain(
      "<text_tag color='neutral'>Superseded</text_tag>",
    );
    expect(round1.isLocked()).toBe(true);
    expect(round1.getSupersededByRound()).toBe(2);
    const supersededJson = JSON.stringify(supersededCard);
    expect(supersededJson).toContain(
      "<font color='grey'>Superseded by Round 2 — use the latest approval card below</font>",
    );
    expect(supersededJson).not.toContain("btn_superseded");
    expect(supersededJson).not.toContain("btn_approve");
    expect(supersededJson).not.toContain("appr_rev_form");

    // Subsequent click on stale Round 1 card is safely ignored
    const staleClick = await round1.handleCardAction({
      operator: { open_id: "ou_maint_alice", name: "Alice" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(staleClick.toast?.type).toBe("info");
    expect(staleClick.toast?.content).toContain("Superseded by Round 2");
    expect(mock.updatedCards.get(posted1.cardId)?.length).toBe(1);
  });

  it("never leaks host filesystem paths in buildMaintainerApprovalCard and enforces <= 200 nodes", () => {
    const card = buildMaintainerApprovalCard({
      approvalSessionId: "sess_clean",
      projectId: "demo-app",
      taskSlug: "clean-slug",
      phase: "plan",
      revisionRound: 2,
      reviewSubmission: {
        ...SAMPLE_PLAN_SUBMISSION,
        revisionDeltas: [
          {
            priorFeedback: "Shorten timeout copy",
            resolutionSummary: "Tightened idle timeout takeaway",
          },
        ],
      },
      zoomLevel: "full",
      reviewDocUrl: "https://feishu.cn/docx/doxcn_clean",
    });

    assertValidCardV2Schema(card);
    expect(card.header).toBeUndefined();
    expect(card.config?.summary?.content).toContain("clean-slug");
    expect(countCardKitTagNodes(card)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    const json = JSON.stringify(card);
    expect(json).not.toContain("/home/");
    expect(json).not.toContain("~/.specovo");
    expect(json).not.toContain("config.jsonc");
  });

  it("allows authorized bound-group Members via isAuthorizedApprover while rejecting outsiders, supports queued busy-thread toasts, and locks dangling cards via markSuperseded", async () => {
    const mock = createMockThreadApprovalClient();
    const approvedEvents: ApprovalVerifiedWakeEvent[] = [];
    let threadBusy = true;

    const controller = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_member_busy",
      projectId: "demo-app",
      taskSlug: "busy-approve",
      phase: "plan",
      revisionRound: 1,
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
      isAuthorizedApprover: (openId) => openId === "ou_maint_alice" || openId === "ou_member_bob",
      isThreadBusy: () => threadBusy,
      onApproved: (ev) => {
        approvedEvents.push(ev);
      },
    });

    await controller.postToThread("om_thread_root_2");

    // 1. Non-group outsider is rejected on both checker toggle and Approve
    const outsiderToggle = await controller.handleCardAction({
      operator: { open_id: "ou_outsider", name: "Stranger" },
      action: {
        checked: true,
        value: { action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER, decisionId: "timeout_policy" },
      },
    });
    expect(outsiderToggle.toast?.type).toBe("error");
    expect(outsiderToggle.toast?.content).toContain("Only project group members");

    const outsiderApprove = await controller.handleCardAction({
      operator: { open_id: "ou_outsider", name: "Stranger" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(outsiderApprove.toast?.type).toBe("error");
    expect(outsiderApprove.toast?.content).toContain("Only project group members");

    // 2. Authorized bound-group Member ticks yellow checker and approves while thread is busy -> queued toast!
    await controller.handleCardAction({
      operator: { open_id: "ou_member_bob", name: "Bob Dev" },
      action: {
        checked: true,
        value: { action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER, decisionId: "timeout_policy" },
      },
    });
    const memberApprove = await controller.handleCardAction({
      operator: { open_id: "ou_member_bob", name: "Bob Dev" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(memberApprove.toast?.type).toBe("success");
    expect(memberApprove.toast?.content).toBe("Approved — queued after current run");
    expect(JSON.stringify(memberApprove.card?.data)).toContain("Approved by Bob Dev");
    expect(approvedEvents).toHaveLength(1);
    expect(approvedEvents[0]?.approvedBy).toBe("ou_member_bob");

    // 3. Separate dangling card auto-locked via markSuperseded strips all buttons and renders Closed pill
    threadBusy = false;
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
    const postedDangling = await dangling.postToThread("om_thread_root_3");
    const locked = await dangling.markSuperseded("Closed — workflow merged");
    expect(locked).not.toBeNull();
    expect(dangling.isLocked()).toBe(true);
    expect(dangling.getClosedReason()).toBe("Closed — workflow merged");
    const lockedJson = JSON.stringify(locked);
    expect(lockedJson).toContain("<text_tag color='neutral'>Closed</text_tag>");
    expect(lockedJson).toContain("Closed — workflow merged");
    expect(lockedJson).not.toContain("btn_approve");
    expect(lockedJson).not.toContain("appr_rev_form");
    expect(mock.updatedCards.get(postedDangling.cardId)?.length).toBe(1);
  });
});

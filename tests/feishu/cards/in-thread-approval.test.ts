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
  it("parses point-first Markdown, silently ignores legacy Out of scope / Removed / Revision metadata without polluting goal or snapshots, rejects legacy JSON and spoofed feishu-img:// URIs, and round-trips resolved screenshots cleanly", () => {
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

    expect(SAMPLE_PLAN_SUBMISSION.goal).toBe(
      "Post authentic TextFold Approval Cards directly in the project thread without separate Review Cloud Docs.",
    );
    expect("outOfScope" in SAMPLE_PLAN_SUBMISSION).toBe(false);
    expect("removedOrBreaking" in SAMPLE_PLAN_SUBMISSION).toBe(false);
    expect("revisionDeltas" in SAMPLE_PLAN_SUBMISSION).toBe(false);

    const legacyFrontmatterSnapshot = `---
title: "Legacy Snapshot"
outOfScope:
  - "Mouse drag paging"
removedOrBreaking:
  - "Old Doc endpoint"
revisionDeltas:
  - "Round 2 tweak"
blocking:
  - "Staging VPN down"
---

Clean single-font opening summary without non-goal clutter.

1. Verified touch swipe paging. Passive listener preserves native vertical scroll. Tested 60px threshold.
`;
    const parsedLegacy = parseReviewMarkdown(legacyFrontmatterSnapshot);
    expect(parsedLegacy.title).toBe("Legacy Snapshot");
    expect(parsedLegacy.goal).toBe("Clean single-font opening summary without non-goal clutter.");
    expect(parsedLegacy.blockingFindings).toEqual(["Staging VPN down"]);
    expect("outOfScope" in parsedLegacy).toBe(false);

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
    expect(serialized).not.toContain("outOfScope:");
    expect(serialized).not.toContain("removedOrBreaking:");
    expect(serialized).not.toContain("revisionDeltas:");
    const rehydrated = parseReviewMarkdown(serialized, { allowResolvedImageKeys: true });
    expect(rehydrated.title).toBe("Linear-Grade In-Thread Approvals");
    expect(rehydrated.items).toHaveLength(3);
    expect(rehydrated.items[0]?.screenshots).toEqual([
      { imgKey: "img_v3_uploaded_1", caption: "Search modal proof" },
    ]);

    // Regression: Chinese review items where the LLM chained clauses with full-width semicolons `；`
    // and only 2 periods `。` still fold cleanly into 3 distinct tiers (`Points -> Brief -> Full`)!
    const cjkSemicolonMd = `---
title: "滑动翻页"
---

在 slide 阅读区域增加触屏单指左右滑与桌面触控板横向双指滑动翻页。

1. 在 slide 沙箱 \`iframe\` 内注入触屏单指左右滑翻页：水平位移 \`>= 60px\` 且横向位移大于纵向 \`1.5\` 倍时，左滑翻下一页、右滑翻上一页。监听采用 \`passive: true\` 被动模式且不调用 \`preventDefault()\`，不拦截页面原生纵向滚动；直接复用既有导航桥消息 \`{ type: 'evoclass:navigate', token, delta }\`，多指与 \`touchcancel\` 自动放弃。
2. 手机打开课程文件夹：手机上 \`showDirectoryPicker()\` 不可用，会走 \`<input type="file" webkitdirectory multiple>\` 回退；把现在 \`display: none\` 的隐藏输入改成“视觉隐藏但仍渲染”的离屏输入（去掉 \`hidden\` 属性，不使用 \`pointer-events: none\`），否则 iOS Safari 点击按钮后打不开文件选择器。iOS Safari 18.4+ 与 Chrome Android 132+ 支持选择文件夹；更旧的系统或应用内浏览器不支持时明确提示换用桌面浏览器。
`;
    const cjkParsed = parseReviewMarkdown(cjkSemicolonMd);
    // Item 1: 1st sentence ends at `。`, 2nd sentence splits at top-level `；` so `hasMoreFromBrief` is true!
    expect(cjkParsed.items[0]?.hasMoreFromPoints).toBe(true);
    expect(cjkParsed.items[0]?.hasMoreFromBrief).toBe(true);
    expect(cjkParsed.items[0]?.secondSentence).toContain("不拦截页面原生纵向滚动；");
    expect(cjkParsed.items[0]?.secondSentence).not.toContain("touchcancel");
    // Item 2: overly long compound 1st sentence splits at top-level `；` (ignoring `;` inside quotes/parens/code)
    expect(cjkParsed.items[1]?.point).toBe(
      "手机打开课程文件夹：手机上 `showDirectoryPicker()` 不可用，会走 `<input type=\"file\" webkitdirectory multiple>` 回退；",
    );
    expect(cjkParsed.items[1]?.secondSentence).toContain("否则 iOS Safari 点击按钮后打不开文件选择器。");
    expect(cjkParsed.items[1]?.hasMoreFromBrief).toBe(true);

    // Regression: multi-backtick inline code spans (including spans wrapping literal backticks or periods)
    // and HTML character entities (`&amp; `, `&lt; `, `&#39; `) MUST NOT be cleaved or corrupted!
    const multiTickAndEntityMd = `# Safe Semicolon Boundaries

Ensure inline code and HTML entities stay intact.

1. Escape nested backticks in inline code spans such as \`\`const a = 1; const b = 2;\`\` and \`\`const msg = "Hi. Bye";\`\` before emitting CardKit markdown. Keep Markdown bold balanced. Verify schema passes.
2. Escape stray backtick tokens such as \`\`foo \` bar\`\` before building CardKit elements；随后校验 \`schema: "2.0"\` 字段。最后确认卡片渲染通过。
3. Enforce strict tenant &amp; user RBAC checks across every approval callback endpoint. Reject outsiders cleanly.
4. Guard CardKit tag counts &lt; 200 elements &amp; &#39;schema&#39; === &#x27;2.0&#x27; when rendering inline screenshots. Coalesce overflow items gracefully.
`;
    const safeParsed = parseReviewMarkdown(multiTickAndEntityMd);
    expect(safeParsed.items[0]?.point).toBe(
      "Escape nested backticks in inline code spans such as ``const a = 1; const b = 2;`` and ``const msg = \"Hi. Bye\";`` before emitting CardKit markdown.",
    );
    expect(safeParsed.items[0]?.secondSentence).toBe("Keep Markdown bold balanced.");
    expect(safeParsed.items[0]?.hasMoreFromBrief).toBe(true);
    expect(safeParsed.items[1]?.point).toBe(
      "Escape stray backtick tokens such as ``foo ` bar`` before building CardKit elements；",
    );
    expect(safeParsed.items[1]?.secondSentence).toBe("随后校验 `schema: \"2.0\"` 字段。");
    expect(safeParsed.items[1]?.hasMoreFromBrief).toBe(true);
    expect(safeParsed.items[2]?.point).toBe(
      "Enforce strict tenant &amp; user RBAC checks across every approval callback endpoint.",
    );
    expect(safeParsed.items[3]?.point).toBe(
      "Guard CardKit tag counts &lt; 200 elements &amp; &#39;schema&#39; === &#x27;2.0&#x27; when rendering inline screenshots.",
    );
  });

  it("cycles per-item clicks across all 3 TextFold levels (Points -> Brief -> Full -> Points), skips duplicate levels on 2-sentence items, omits click callbacks on 1-sentence items, renders zero Out of scope sub-blocks, and preserves 3-level cycling across global modes and post-Approve", async () => {
    const mock = createMockThreadApprovalClient();
    const approvedEvents: ApprovalVerifiedWakeEvent[] = [];

    // Item 1 (idx 0): 3 sentences (Points != Brief != Full)
    // Item 2 (idx 1): 2 sentences + code block + screenshot (Points != Brief != Full)
    // Item 3 (idx 2): 2 sentences only, zero code/screenshot (Brief === Full -> 2 distinct visual states)
    // Item 4 (idx 3): 1 sentence only, zero code/screenshot (Points === Brief === Full -> non-clickable)
    const multiShapeMd = `# Linear-Grade In-Thread Approvals

Post authentic TextFold Approval Cards directly in the project thread without separate Review Cloud Docs.

Out of scope: External H5 approval portal
Removed / Breaking: Legacy per-round Cloud Docs
Revision: Tightened sentence folding

1. Default workflow idle eviction timeout to 30 minutes. This balances memory reclamation with active review sessions without dropping open subagents. Operators can tune \`workflow.idleTimeoutMinutes\` from 0 to 1440 in Advanced Config.
2. Render folded numbered items borderless at \`Points\` by default and frame unfolded items in \`.local-open\` cards. Matching \`reader.js\` keeps the overview scannable while allowing multiple items (including \`<mark>\` code spans) to hold independent levels simultaneously.
   \`\`\`ts
   const level = 'points';
   \`\`\`
   ![Unfolded card preview](feishu-img://img_v3_proof)
3. Auto-supersede stale pending Approval Cards when a newer round posts. Prior unapproved cards update immediately to \`Superseded by Round N\` with action buttons removed.
4. Keep single-sentence items clean without redundant unfold ellipses.
`;
    const submissionWithImg: ReviewSubmission = parseReviewMarkdown(multiShapeMd, {
      allowResolvedImageKeys: true,
    });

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

    // 1. Default view is `Points` (`az_pts` primary): all 4 items render borderless (`has_border: false`),
    //    zero `Out of scope:` / `Removed / Breaking:` / `Revision:` notation sub-blocks exist,
    //    and 1-sentence item 4 (`tf_box_3`) has zero click callback!
    const pointsCard = mock.createdCards.get(posted.cardId)!;
    assertValidCardV2Schema(pointsCard);
    expect(pointsCard.header).toBeUndefined();
    expect(countCardKitTagNodes(pointsCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);
    expect(findElementById(pointsCard.body.elements, "az_pts")).toMatchObject({
      tag: "button",
      type: "primary",
    });
    expect(findElementById(pointsCard.body.elements, "approval_lead_meta")).toBeUndefined();
    expect(findElementById(pointsCard.body.elements, "appr_rev_deltas")).toBeUndefined();
    const pointsJson = JSON.stringify(pointsCard);
    expect(pointsJson).not.toContain("Out of scope");
    expect(pointsJson).not.toContain("Removed / Breaking");
    expect(pointsJson).not.toContain("Tightened sentence folding");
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
    const box3Points = findElementById(
      pointsCard.body.elements,
      "tf_box_3",
    ) as CardKitV2InteractiveContainer;
    expect(box0Points.has_border).toBe(false);
    expect(box1Points.has_border).toBe(false);
    expect(box3Points.has_border).toBe(false);
    expect(box3Points.behaviors).toBeUndefined();

    // 2. Click 3-state item 2 (`itemIndex: 1`) three times at default `Points`:
    //    Click 1: `Points -> Brief` (`.local-open` grey border, bold 1st + 2nd sentence + `…`, NO screenshot/code yet!)
    const item1Click1 = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          itemLevels: {},
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 1: "brief" });
    expect(controller.getLocalOpenItems()).toEqual([1]);
    const item1BriefCard = item1Click1.card!.data;
    assertValidCardV2Schema(item1BriefCard);
    expect(findElementById(item1BriefCard.body.elements, "tf_box_1")).toMatchObject({
      has_border: true,
      border_color: "grey",
    });
    const item1BriefJson = JSON.stringify(item1BriefCard);
    expect(item1BriefJson).toContain("`<mark>`");
    expect(item1BriefJson).not.toContain("&lt;mark&gt;");
    expect(item1BriefJson).toContain("Matching `reader.js` keeps the overview scannable");
    expect(item1BriefJson).not.toContain("img_v3_proof");
    expect(item1BriefJson).not.toContain("const level = 'points';");

    //    Click 2 on item 2 (`itemIndex: 1`) + Click 1 on item 1 (`itemIndex: 0`):
    //    item 2 advances `Brief -> Full` (revealing code + screenshot) while item 1 advances `Points -> Brief` simultaneously!
    await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "points",
          itemLevels: { "1": "brief" },
        },
      },
    });
    const item1Click2 = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          itemLevels: { "0": "brief", "1": "brief" },
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 0: "brief", 1: "full" });
    expect(controller.getLocalOpenItems()).toEqual([0, 1]);
    const multiOpenCard = item1Click2.card!.data;
    assertValidCardV2Schema(multiOpenCard);
    expect(findElementById(multiOpenCard.body.elements, "tf_box_0")).toMatchObject({
      has_border: true,
      border_color: "grey",
    });
    expect(findElementById(multiOpenCard.body.elements, "tf_box_1")).toMatchObject({
      has_border: true,
      border_color: "grey",
    });
    expect(findElementById(multiOpenCard.body.elements, "tf_box_2")).toMatchObject({
      has_border: false,
    });
    const multiOpenJson = JSON.stringify(multiOpenCard);
    // Item 1 is at `Brief` (1st + 2nd sentence, NOT 3rd sentence yet!)
    expect(multiOpenJson).toContain(
      "1. **Default workflow idle eviction timeout to 30 minutes.** This balances memory reclamation",
    );
    expect(multiOpenJson).not.toContain("0 to 1440 in Advanced Config");
    // Item 2 is at `Full` (code block + inline screenshot visible!)
    expect(multiOpenJson).toContain("img_v3_proof");
    expect(multiOpenJson).toContain("const level = 'points';");

    //    Click 3 on item 2 (`itemIndex: 1`): `Full -> Points` (borderless folded, while item 1 stays at `Brief`!)
    const item1Click3 = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          itemLevels: { "0": "brief", "1": "full" },
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 0: "brief" });
    expect(
      findElementById(item1Click3.card!.data.body.elements, "tf_box_1"),
    ).toMatchObject({ has_border: false });
    expect(JSON.stringify(item1Click3.card!.data)).not.toContain("img_v3_proof");

    // 2b. 2-sentence item 3 (`itemIndex: 2`, `Brief === Full`) skips duplicate state: `Points -> Full -> Points` in 2 clicks!
    const twoSentOpen = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 2,
          zoomLevel: "points",
          itemLevels: { "0": "brief" },
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 0: "brief", 2: "full" });
    expect(JSON.stringify(twoSentOpen.card!.data)).toContain(
      "Prior unapproved cards update immediately",
    );
    const twoSentClose = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 2,
          zoomLevel: "points",
          itemLevels: { "0": "brief", "2": "full" },
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 0: "brief" });
    expect(JSON.stringify(twoSentClose.card!.data)).not.toContain(
      "Prior unapproved cards update immediately",
    );

    // 2c. 1-sentence item with screenshot (`secondSentence === ""`) skips empty Brief and jumps `Points -> Full -> Points`!
    const oneSentWithShot = parseReviewMarkdown(
      "# One Sentence Shot\n\nGoal.\n\n1. Verified login screen visually.\n   ![shot](feishu-img://img_1sent)\n",
      { allowResolvedImageKeys: true },
    );
    const oneSentCtrl = new ApprovalCardsController({
      client: mock.client,
      approvalSessionId: "sess_1sent_shot",
      projectId: "demo-app",
      taskSlug: "one-sent-shot",
      phase: "acceptance",
      revisionRound: 1,
      reviewSubmission: oneSentWithShot,
      getMaintainers: () => [{ openId: "ou_maint_alice", name: "Alice" }],
    });
    await oneSentCtrl.postToThread("om_thread_1sent");
    const oneSentClick1 = await oneSentCtrl.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "points",
          itemLevels: {},
        },
      },
    });
    expect(oneSentCtrl.getItemLevels()).toEqual({ 0: "full" });
    expect(JSON.stringify(oneSentClick1.card?.data)).toContain("img_1sent");

    // At global `Brief`, clicking a 1-sentence + screenshot item unfolds `Brief -> Full` (revealing `img_1sent`)
    // and clicking again folds back `Full -> Brief` (clearing `itemLevels` with zero dead click)!
    await oneSentCtrl.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.SET_ZOOM, zoomLevel: "brief" } },
    });
    expect(oneSentCtrl.getZoomLevel()).toBe("brief");
    expect(oneSentCtrl.getItemLevels()).toEqual({});
    const oneSentBriefClick1 = await oneSentCtrl.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "brief",
          itemLevels: {},
        },
      },
    });
    expect(oneSentCtrl.getItemLevels()).toEqual({ 0: "full" });
    expect(JSON.stringify(oneSentBriefClick1.card?.data)).toContain("img_1sent");
    const oneSentBriefClick2 = await oneSentCtrl.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 0,
          zoomLevel: "brief",
          itemLevels: { "0": "full" },
        },
      },
    });
    expect(oneSentCtrl.getItemLevels()).toEqual({});
    expect(JSON.stringify(oneSentBriefClick2.card?.data)).not.toContain("img_1sent");

    // 2d. Legacy `openItems: [1]` callback from a pre-upgrade card folds cleanly back to `Points`!
    const legacyFoldBack = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          openItems: [1],
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({});
    expect(
      findElementById(legacyFoldBack.card!.data.body.elements, "tf_box_1"),
    ).toMatchObject({ has_border: false });

    // 3. Clicking global `[ Brief ]` clears `itemLevels` (`reader.js:1071`) and shows 1st + 2nd sentences borderless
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
    expect(controller.getItemLevels()).toEqual({});
    expect(controller.getLocalOpenItems()).toEqual([]);
    const briefJson = JSON.stringify(briefZoom.card!.data);
    expect(briefJson).toContain(
      "1. **Default workflow idle eviction timeout to 30 minutes.** This balances memory reclamation",
    );
    expect(briefJson).not.toContain("0 to 1440 in Advanced Config");
    expect(
      findElementById(briefZoom.card!.data.body.elements, "tf_box_1"),
    ).toMatchObject({ has_border: false });

    // 4. Global `[ Full ]` reveals all sentences, code blocks, and screenshots AND keeps multi-sentence items clickable (`Full -> Points -> Brief -> Full`)!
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
    expect(fullBox1.behaviors).toHaveLength(1);
    const foldFromFullToPoints = await controller.handleCardAction({
      operator: { open_id: "ou_regular_member" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "full",
          itemLevels: {},
        },
      },
    });
    expect(controller.getItemLevels()).toEqual({ 1: "points" });
    expect(JSON.stringify(foldFromFullToPoints.card!.data)).not.toContain("img_v3_proof");

    // 5. Unauthorized outsider clicking `[ Approve ]` is rejected
    const outsiderApprove = await controller.handleCardAction({
      operator: { open_id: "ou_outsider", name: "Bob" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(outsiderApprove.toast?.type).toBe("error");
    expect(controller.isLocked()).toBe(false);

    // 6. Authorized group member clicks `[ Approve ]` -> folds items back to `Points` while preserving
    // interactive 3-level TextFold cycling + inline screenshots, and locks bottom row to `Approved by Alice`
    const maintApprove = await controller.handleCardAction({
      operator: { open_id: "ou_maint_alice", name: "Alice" },
      action: { value: { action: APPROVAL_CARD_ACTIONS.APPROVE } },
    });
    expect(maintApprove.toast?.type).toBe("success");
    expect(controller.isLocked()).toBe(true);
    const approvedJson = JSON.stringify(maintApprove.card?.data);
    expect(approvedJson).toContain("<text_tag color='green'>Approved</text_tag>");
    expect(approvedJson).toContain("<font color='grey'>**Plan Points** · 4</font>");
    expect(approvedJson).toContain("<font color='green'>✓</font> **Approved by Alice**");
    expect(approvedJson).not.toContain("Reviewed Items");
    expect(approvedJson).not.toContain("btn_approve");
    expect(approvedJson).toContain("az_pts");
    expect(approvedJson).toContain("tf_box_1");
    expect(approvedJson).not.toContain("img_v3_proof"); // Folded at `Points` right after approve

    // 7. Clicking item 2 (`itemIndex: 1`) AFTER `[ Approve ]` cycles `Points -> Brief -> Full` (revealing `img_v3_proof` on 2nd click)!
    const postApproveBrief = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          itemLevels: {},
        },
      },
    });
    expect(postApproveBrief.toast).toBeUndefined();
    expect(JSON.stringify(postApproveBrief.card?.data)).not.toContain("img_v3_proof");

    const postApproveFull = await controller.handleCardAction({
      operator: { open_id: "ou_member_dev" },
      action: {
        value: {
          action: APPROVAL_CARD_ACTIONS.TOGGLE_ITEM,
          itemIndex: 1,
          zoomLevel: "points",
          itemLevels: { "1": "brief" },
        },
      },
    });
    const postApproveFullJson = JSON.stringify(postApproveFull.card?.data);
    expect(postApproveFullJson).toContain("img_v3_proof");
    expect(postApproveFullJson).toContain("<font color='green'>✓</font> **Approved by Alice**");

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
      reviewSubmission: SAMPLE_PLAN_SUBMISSION,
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
    const heavyFullJson = JSON.stringify(heavyFullCard);
    expect(heavyFullJson).toContain(
      "<font color='grey'>**Acceptance Checks** · 35</font>",
    );
    expect(heavyFullJson).toContain(
      "Reply with item # in thread to request changes",
    );
    expect(heavyFullJson).not.toContain("Click any item to cycle detail");
    expect(countCardKitTagNodes(heavyFullCard)).toBeLessThanOrEqual(MAX_CARDKIT_V2_TAG_NODES);

    // Verify Chinese review Markdown keeps framework UI chrome 100% English (zero Chinese footer hint)!
    const cjkReviewCard = buildMaintainerApprovalCard({
      approvalSessionId: "sess_cjk_chrome",
      projectId: "demo-app",
      taskSlug: "reader-swipe-page-turn",
      phase: "plan",
      revisionRound: 2,
      reviewSubmission: parseReviewMarkdown(
        "# 滑动翻页\n\n增加触屏与触控板横向翻页。\n\n1. 注入触屏左右滑监听。使用被动监听避免阻塞纵向滚动。实测 60px 阈值稳定触发。\n",
      ),
    });
    const cjkChromeJson = JSON.stringify(cjkReviewCard);
    expect(cjkChromeJson).toContain(
      "Click any item to cycle detail · reply with item # to request changes",
    );
    expect(cjkChromeJson).not.toContain("点击任意条目");
    expect(cjkChromeJson).not.toContain("在话题回复编号");
  });
});

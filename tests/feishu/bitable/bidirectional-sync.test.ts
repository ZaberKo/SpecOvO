import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SpecovoStore,
  type GlobalConfig,
  type ProjectConfig,
  type TaskState,
} from "../../../src/storage/index.js";
import {
  BitableProvisioner,
  BitableSyncEngine,
  CHANGES_FLOW_FIELDS,
  GLOBAL_AGENT_FIELDS,
  INHERIT_PROJECT_DEFAULT_OPTION,
  InMemoryBitableApiClient,
  ModeBBitableApiClient,
  PROJECT_CONFIG_FIELDS,
  type ApprovalDecisionCallbackPayload,
  type BitableNotification,
  type InboundEventResult,
  type PairedRevertRequest,
} from "../../../src/feishu/bitable/index.js";

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2500,
  pollIntervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Phase 6.2: Deterministic Bidirectional .jsonc <-> Feishu Base Sync Engine", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoOrderPath: string;
  let repoBillingPath: string;
  let store: SpecovoStore;
  let api: InMemoryBitableApiClient;
  let notifications: BitableNotification[];
  let approvalCallbacks: ApprovalDecisionCallbackPayload[];
  let revertRequests: PairedRevertRequest[];
  let nextRevertOutcome: {
    ok: true;
    revertSpecCommitSha?: string;
    revertCodeCommitSha?: string;
  } | {
    ok: false;
    reason: string;
  };
  let echoResults: InboundEventResult[];
  let engine: BitableSyncEngine;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "specovo-bitable-p62-"));
    specovoHome = path.join(tempRoot, "specovo-home");
    repoOrderPath = path.join(tempRoot, "repos", "order-svc");
    repoBillingPath = path.join(tempRoot, "repos", "billing-svc");
    fs.mkdirSync(repoOrderPath, { recursive: true });
    fs.mkdirSync(repoBillingPath, { recursive: true });

    store = new SpecovoStore({ homeDir: specovoHome });
    const seedGlobal: GlobalConfig = {
      globalAdmins: ["ou_global_admin"],
      orchestrator: {
        provider: "anthropic",
        model: "claude-opus-4-6",
        apiKeyEnvVar: "ANTHROPIC_API_KEY",
      },
      agents: {
        cc: { cli: "claude", model: "claude-sonnet-4-6", args: [] },
        "cc-opus": { cli: "claude", model: "claude-opus-4-6", args: ["--effort", "high"] },
        codex: { cli: "codex", model: "gpt-5-codex", args: [] },
        agy: { cli: "agy", model: "gemini-2.5-pro", args: [] },
      },
    };
    store.initializeSync(seedGlobal);

    const orderProject: ProjectConfig = {
      id: "order-svc",
      repoPath: repoOrderPath,
      baseBranch: "develop",
      appId: "cli_order_bot",
      appSecretEnvVar: "FEISHU_ORDER_SECRET",
      chatId: "oc_order_group",
      maintainers: ["ou_maint_lead", "ou_maint_2"],
      members: ["ou_maint_lead", "ou_maint_2", "ou_member_dev"],
      initialized: true,
      defaults: {
        coder: "cc",
        reviewer: "codex",
      },
    };
    store.writeProjectConfig(orderProject);

    const billingProject: ProjectConfig = {
      id: "billing-svc",
      repoPath: repoBillingPath,
      baseBranch: "release",
      appId: "cli_billing_bot",
      appSecretEnvVar: "FEISHU_BILLING_SECRET",
      chatId: "oc_billing_group",
      maintainers: ["ou_maint_lead"],
      members: ["ou_maint_lead", "ou_member_dev"],
      initialized: true,
      defaults: {
        coder: "cc-opus",
        reviewer: "agy",
      },
    };
    store.writeProjectConfig(billingProject);

    const yellowTask: TaskState = {
      slug: "retry-webhook",
      projectId: "order-svc",
      title: "Webhook Retry Policy",
      threadId: "omt_retry_1",
      requesterId: "ou_member_dev",
      stage: "outcome_review",
      revisionRound: 1,
      riskTier: "yellow",
      flaggedDecisions: [
        "Coding-time implicit 30s retry timeout assumed",
        "External staging webhook endpoint Not verified live",
      ],
      checkedDecisions: [],
      approvalState: {
        gate1: {
          status: "approved",
          approvedBy: "ou_maint_lead",
          decidedAt: "2026-12-19T09:00:00.000Z",
        },
        gate2: {
          status: "pending",
        },
      },
      createdAt: "2026-12-19T08:00:00.000Z",
      updatedAt: "2026-12-19T09:30:00.000Z",
    };
    store.writeTaskState(yellowTask);

    const redTask: TaskState = {
      slug: "unsafe-dep-bump",
      projectId: "order-svc",
      title: "Add Unallowlisted ORM",
      threadId: "omt_red_1",
      requesterId: "ou_member_dev",
      stage: "plan_review",
      revisionRound: 1,
      riskTier: "red",
      flaggedDecisions: ["Violates CONSTITUTION.md dependency allowlist"],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: "pending" },
      },
      createdAt: "2026-12-19T08:10:00.000Z",
      updatedAt: "2026-12-19T08:15:00.000Z",
    };
    store.writeTaskState(redTask);

    const mergedTask: TaskState = {
      slug: "ship-audit-log",
      projectId: "order-svc",
      title: "Ship Audit Log",
      threadId: "omt_merged_1",
      requesterId: "ou_member_dev",
      stage: "merged",
      revisionRound: 1,
      riskTier: "green",
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: "approved", approvedBy: "ou_maint_lead" },
        gate2: { status: "approved", approvedBy: "ou_maint_lead" },
      },
      specCommitSha: "1111111111111111111111111111111111111111",
      codeCommitSha: "2222222222222222222222222222222222222222",
      createdAt: "2026-12-19T07:00:00.000Z",
      updatedAt: "2026-12-19T07:45:00.000Z",
    };
    store.writeTaskState(mergedTask);

    api = new InMemoryBitableApiClient();
    notifications = [];
    approvalCallbacks = [];
    revertRequests = [];
    echoResults = [];
    nextRevertOutcome = {
      ok: true,
      revertSpecCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      revertCodeCommitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    };

    engine = new BitableSyncEngine({
      store,
      api,
      debounceMs: 25,
      notifier: (note) => {
        notifications.push(note);
      },
      callbacks: {
        onApprovalDecision: (payload) => {
          approvalCallbacks.push(payload);
        },
        onPairedRevertRequested: (req) => {
          revertRequests.push(req);
          return nextRevertOutcome;
        },
      },
    });
  });

  afterEach(async () => {
    api.setOutboundWebhookEchoSimulator(undefined);
    await engine.stop();
  });

  it("adds a new preset row in SpecOvO Global Config Base, persists to config.jsonc, and propagates dropdown options across all project tables", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    const billingBinding = engine.provisioner.getProjectBinding("billing-svc")!;

    // Scenario: Global Machine Admin adds `cc-sonnet | claude | claude-sonnet-4-6 | --effort high`
    const createdRec = api.simulateUserUiCreateRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      fields: {
        [GLOBAL_AGENT_FIELDS.presetId]: "cc-sonnet",
        [GLOBAL_AGENT_FIELDS.engineOrProvider]: "claude",
        [GLOBAL_AGENT_FIELDS.model]: "claude-sonnet-4-6",
        [GLOBAL_AGENT_FIELDS.parametersOrArgs]: "--effort high",
      },
    });

    const res = await engine.handleInboundEvent({
      action: "record_created",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: createdRec.recordId,
      operatorId: "ou_global_admin",
      fields: createdRec.fields,
    });

    expect(res.status).toBe("applied");

    // 1. Written atomically to config.jsonc
    const updatedGlobal = store.readGlobalConfig();
    expect(updatedGlobal.agents["cc-sonnet"]).toEqual({
      cli: "claude",
      model: "claude-sonnet-4-6",
      args: ["--effort", "high"],
    });

    // 2. Propagated to Default Coder / Default Reviewer in Project Config Table AND Coder / Reviewer in Changes Flow Table across BOTH projects
    for (const binding of [orderBinding, billingBinding]) {
      const projFields = await api.listFields(
        binding.appToken,
        binding.projectConfigTableId,
      );
      const defaultCoderOptions = projFields
        .find((f) => f.fieldName === PROJECT_CONFIG_FIELDS.defaultCoder)!
        .options!.map((o) => o.name);
      const defaultReviewerOptions = projFields
        .find((f) => f.fieldName === PROJECT_CONFIG_FIELDS.defaultReviewer)!
        .options!.map((o) => o.name);

      expect(defaultCoderOptions).toContain("cc-sonnet");
      expect(defaultReviewerOptions).toContain("cc-sonnet");

      const flowFields = await api.listFields(
        binding.appToken,
        binding.changesFlowTableId,
      );
      const taskCoderOptions = flowFields
        .find((f) => f.fieldName === CHANGES_FLOW_FIELDS.coder)!
        .options!.map((o) => o.name);
      const taskReviewerOptions = flowFields
        .find((f) => f.fieldName === CHANGES_FLOW_FIELDS.reviewer)!
        .options!.map((o) => o.name);

      expect(taskCoderOptions).toEqual([
        INHERIT_PROJECT_DEFAULT_OPTION,
        "cc",
        "cc-opus",
        "codex",
        "agy",
        "cc-sonnet",
      ]);
      expect(taskReviewerOptions).toContain("cc-sonnet");
    }
  });

  it("syncs direct local fs.watch edits on project.jsonc, config.jsonc, and tasks/*.jsonc to Feishu Base once and suppresses webhook echo loops", async () => {
    await engine.start();

    // Wire Feishu webhook echo simulator: every outbound createRecord/updateRecord immediately fires an inbound webhook event
    api.setOutboundWebhookEchoSimulator(async (echo) => {
      const echoRes = await engine.handleInboundEvent({
        action: "record_edited",
        appToken: echo.appToken,
        tableId: echo.tableId,
        recordId: echo.recordId,
        operatorId: "ou_maint_lead",
        fields: echo.fields,
        revision: echo.revision,
      });
      echoResults.push(echoRes);
    });

    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    const mutationsBeforeEdit = api.mutationLog.filter(
      (m) =>
        m.operation === "updateRecord" &&
        m.tableId === orderBinding.projectConfigTableId,
    ).length;

    // Scenario: Direct local edit to `projects/order-svc/project.jsonc` on disk (`defaults.reviewer` -> `"agy"`)
    const orderConfigPath = store.paths.projectConfigPath("order-svc");
    const rawWithComments = `// Direct operator edit on disk with URL comment https://open.feishu.cn
{
  "$schema": "../../schemas/project.schema.json",
  "id": "order-svc",
  "repoPath": ${JSON.stringify(repoOrderPath)},
  "baseBranch": "develop",
  "appId": "cli_order_bot",
  "appSecretEnvVar": "FEISHU_ORDER_SECRET",
  "chatId": "oc_order_group",
  "maintainers": ["ou_maint_lead", "ou_maint_2"],
  "members": ["ou_maint_lead", "ou_maint_2", "ou_member_dev"],
  "initialized": true,
  "controlBaseToken": ${JSON.stringify(orderBinding.appToken)},
  "changesFlowTableId": ${JSON.stringify(orderBinding.changesFlowTableId)},
  "projectConfigTableId": ${JSON.stringify(orderBinding.projectConfigTableId)},
  "defaults": {
    "coder": "cc",
    "reviewer": "agy" /* updated locally */
  }
}
`;
    fs.writeFileSync(orderConfigPath, rawWithComments, "utf8");

    await waitForCondition(async () => {
      const rows = await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      );
      return rows[0]?.fields[PROJECT_CONFIG_FIELDS.defaultReviewer] === "agy";
    });

    // Wait briefly to confirm zero secondary echo writes occur
    await new Promise((resolve) => setTimeout(resolve, 100));

    const mutationsAfterEdit = api.mutationLog.filter(
      (m) =>
        m.operation === "updateRecord" &&
        m.tableId === orderBinding.projectConfigTableId,
    ).length;

    // Updated Project Config Table in Feishu strictly ONCE
    expect(mutationsAfterEdit - mutationsBeforeEdit).toBe(1);
    // Resulting Feishu webhook echo was deterministically suppressed via hash fingerprinting
    expect(echoResults.length).toBeGreaterThanOrEqual(1);
    expect(echoResults.every((r) => r.status === "suppressed_echo")).toBe(true);

    // Also verify new task `.jsonc` created on disk auto-syncs via `fs.watch` without echo loops
    echoResults.length = 0;
    store.writeTaskState({
      slug: "new-watched-task",
      projectId: "order-svc",
      title: "Watched Task",
      threadId: "omt_watch_99",
      requesterId: "ou_member_dev",
      stage: "intake",
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: "2026-12-19T11:00:00.000Z",
      updatedAt: "2026-12-19T11:00:00.000Z",
    });

    await waitForCondition(async () => {
      const rows = await api.listRecords(
        orderBinding.appToken,
        orderBinding.changesFlowTableId,
      );
      return rows.some(
        (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "new-watched-task",
      );
    });

    expect(echoResults.every((r) => r.status === "suppressed_echo")).toBe(true);
  });

  it("enforces anti-rubber-stamp guard on 🟡 and 🔴 Bitable approvals when remark is empty, reverting to Pending and DM-nudging Maintainer", async () => {
    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    const flowRecords = await api.listRecords(
      orderBinding.appToken,
      orderBinding.changesFlowTableId,
    );
    const yellowRec = flowRecords.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "retry-webhook",
    )!;
    const redRec = flowRecords.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "unsafe-dep-bump",
    )!;

    // 1. Maintainer attempts bulk-approving `🟡` row with empty confirmation remark
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: "   ",
      },
    });

    const blockedYellowRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: "   ",
      },
    });

    expect(blockedYellowRes.status).toBe("rejected_anti_rubber_stamp");
    expect(approvalCallbacks).toHaveLength(0);
    expect(
      store.readTaskState("order-svc", "retry-webhook").approvalState.gate2?.status,
    ).toBe("pending");

    // Reverted back to `Pending` in Changes Flow Table
    const revertedYellowRec = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === yellowRec.recordId)!;
    expect(revertedYellowRec.fields[CHANGES_FLOW_FIELDS.approvalAction]).toBe(
      "Pending",
    );

    // Nudged Maintainer with the exact unconfirmed `🟡` checklist items
    const dmPrompt = notifications.at(-1)!;
    expect(dmPrompt.kind).toBe("anti_rubber_stamp_prompt");
    expect(dmPrompt.recipientId).toBe("ou_maint_lead");
    expect(dmPrompt.unconfirmedChecklistItems).toEqual([
      "Coding-time implicit 30s retry timeout assumed",
      "External staging webhook endpoint Not verified live",
    ]);

    // 2. Maintainer attempts approving `🔴` row with empty remark -> also blocked & reverted
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: redRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: "",
      },
    });
    const blockedRedRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: redRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: "",
      },
    });
    expect(blockedRedRes.status).toBe("rejected_anti_rubber_stamp");
    expect(
      store.readTaskState("order-svc", "unsafe-dep-bump").approvalState.gate1?.status,
    ).toBe("pending");

    // 3. Maintainer provides explicit confirmation remark on `🟡` row -> gate unlocks & sibling DM hook fires!
    const validRemark = "Confirmed 30s retry timeout and verified staging webhook manually";
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: validRemark,
      },
    });
    const approvedYellowRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
        [CHANGES_FLOW_FIELDS.approvalRemark]: validRemark,
      },
    });

    expect(approvedYellowRes.status).toBe("applied");
    const savedYellow = store.readTaskState("order-svc", "retry-webhook");
    expect(savedYellow.approvalState.gate2?.status).toBe("approved");
    expect(savedYellow.approvalState.gate2?.approvedBy).toBe("ou_maint_lead");
    expect(savedYellow.approvalState.gate2?.remark).toBe(validRemark);
    expect(savedYellow.checkedDecisions).toEqual(savedYellow.flaggedDecisions);

    expect(approvalCallbacks).toHaveLength(1);
    expect(approvalCallbacks[0]).toMatchObject({
      source: "bitable",
      projectId: "order-svc",
      taskSlug: "retry-webhook",
      gate: "gate2",
      operatorId: "ou_maint_lead",
      decision: "approved",
      remark: validRemark,
      riskTier: "yellow",
    });
  });

  it("validates inbound Base edits with typebox, leaves .jsonc untouched on invalid values, and reverts cells immediately", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // 1. Unknown CLI engine (`"cursor-cli"`) in Global Agent Config
    const badGlobalRec = api.simulateUserUiCreateRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      fields: {
        [GLOBAL_AGENT_FIELDS.presetId]: "bad-engine",
        [GLOBAL_AGENT_FIELDS.engineOrProvider]: "cursor-cli",
        [GLOBAL_AGENT_FIELDS.model]: "gpt-5",
        [GLOBAL_AGENT_FIELDS.parametersOrArgs]: "",
      },
    });
    const badGlobalRes = await engine.handleInboundEvent({
      action: "record_created",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: badGlobalRec.recordId,
      operatorId: "ou_global_admin",
      fields: badGlobalRec.fields,
    });
    expect(badGlobalRes.status).toBe("rejected_validation");
    expect(store.readGlobalConfig().agents["bad-engine"]).toBeUndefined();
    expect(
      await api.listRecords(
        globalBinding.appToken,
        globalBinding.globalAgentConfigTableId,
      ),
    ).toHaveLength(5);

    // 2. Unknown preset key & unsafe Git branch in Project Config Table
    const projRec = (
      await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      )
    )[0]!;
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projRec.recordId,
      fields: {
        [PROJECT_CONFIG_FIELDS.defaultCoder]: "unknown-agent",
      },
    });
    const badPresetRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [PROJECT_CONFIG_FIELDS.defaultCoder]: "unknown-agent",
      },
    });
    expect(badPresetRes.status).toBe("rejected_validation");
    expect(store.readProjectConfig("order-svc").defaults.coder).toBe("cc");
    expect(
      (
        await api.listRecords(
          orderBinding.appToken,
          orderBinding.projectConfigTableId,
        )
      )[0]!.fields[PROJECT_CONFIG_FIELDS.defaultCoder],
    ).toBe("cc");

    // 3. Prevents deleting a preset from Global Agent Config while referenced by a project
    const globalRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    const ccRecord = globalRecords.find(
      (r) => r.fields[GLOBAL_AGENT_FIELDS.presetId] === "cc",
    )!;
    api.simulateUserUiDeleteRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: ccRecord.recordId,
    });
    const deleteReferencedRes = await engine.handleInboundEvent({
      action: "record_deleted",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: ccRecord.recordId,
      operatorId: "ou_global_admin",
    });
    expect(deleteReferencedRes.status).toBe("rejected_validation");
    expect(deleteReferencedRes.reason).toContain("projects/order-svc/project.jsonc");
    expect(store.readGlobalConfig().agents.cc).toBeDefined();

    // 4. Prevents deleting a preset referenced by a Tier-3 task override and cites `projects/<id>/state/<slug>.jsonc`
    store.updateGlobalConfig((cur) => ({
      ...cur,
      agents: {
        ...cur.agents,
        "cc-task-override": {
          cli: "claude",
          model: "claude-sonnet-4-6",
          args: [],
        },
      },
    }));
    store.updateTaskState("order-svc", "retry-webhook", (cur) => ({
      ...cur,
      coder: "cc-task-override",
    }));
    await engine.reconcileAll();

    const refreshedGlobalRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    const taskPresetRecord = refreshedGlobalRecords.find(
      (r) => r.fields[GLOBAL_AGENT_FIELDS.presetId] === "cc-task-override",
    )!;
    api.simulateUserUiDeleteRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: taskPresetRecord.recordId,
    });
    const deleteTaskReferencedRes = await engine.handleInboundEvent({
      action: "record_deleted",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: taskPresetRecord.recordId,
      operatorId: "ou_global_admin",
    });
    expect(deleteTaskReferencedRes.status).toBe("rejected_validation");
    expect(deleteTaskReferencedRes.reason).toContain(
      "projects/order-svc/state/retry-webhook.jsonc coder",
    );
    expect(deleteTaskReferencedRes.reason).not.toContain("/tasks/");
    expect(store.readGlobalConfig().agents["cc-task-override"]).toBeDefined();
  });

  it("supports bidirectional DM-card -> Changes Flow Table approval sync and Maintainer-only one-click paired git revert (clean & conflict abort)", async () => {
    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // 1. DM Card -> Changes Flow Table approval sync (blocking unticked 🟡 items first)
    await expect(
      engine.syncApprovalFromDmCard({
        projectId: "order-svc",
        taskSlug: "retry-webhook",
        maintainerId: "ou_maint_2",
        decision: "approved",
        checkedDecisions: ["Coding-time implicit 30s retry timeout assumed"],
      }),
    ).rejects.toThrow(/all flagged checker items/);

    // Now tick all 🟡 items on DM card -> updates local .jsonc AND Changes Flow Table
    await engine.syncApprovalFromDmCard({
      projectId: "order-svc",
      taskSlug: "retry-webhook",
      maintainerId: "ou_maint_2",
      maintainerName: "Maintainer Two",
      decision: "approved",
      checkedDecisions: [
        "Coding-time implicit 30s retry timeout assumed",
        "External staging webhook endpoint Not verified live",
      ],
      remark: "Approved via DM card",
    });

    const syncedYellowRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "retry-webhook")!;
    expect(syncedYellowRow.fields[CHANGES_FLOW_FIELDS.approvalAction]).toBe(
      "Approve",
    );
    expect(syncedYellowRow.fields[CHANGES_FLOW_FIELDS.approvalRemark]).toBe(
      "Approved via DM card",
    );

    // 2. Maintainer-only One-Click Revert: first test conflict abort leaving task untouched
    const mergedRec = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "ship-audit-log")!;

    nextRevertOutcome = {
      ok: false,
      reason: "Subsequent commit conflicts on src/audit.ts; aborted both Spec and Code reverts untouched",
    };

    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert",
      },
    });
    const conflictRevertRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert",
      },
    });

    expect(conflictRevertRes.status).toBe("rejected_revert_failed");
    expect(store.readTaskState("order-svc", "ship-audit-log").stage).toBe("merged");
    const afterConflictRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === mergedRec.recordId)!;
    expect(afterConflictRow.fields[CHANGES_FLOW_FIELDS.oneClickRevert]).toBe("");
    expect(notifications.at(-1)?.kind).toBe("revert_conflict");

    // 3. Now simulate clean paired git revert
    nextRevertOutcome = {
      ok: true,
      revertSpecCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      revertCodeCommitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    };
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert",
      },
    });
    const cleanRevertRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert",
      },
    });

    expect(cleanRevertRes.status).toBe("applied");
    expect(revertRequests).toHaveLength(2);
    const revertedTask = store.readTaskState("order-svc", "ship-audit-log");
    expect(revertedTask.stage).toBe("reverted");
    expect(revertedTask.revertSpecCommitSha).toBe(
      "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    );
    expect(revertedTask.revertCodeCommitSha).toBe(
      "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    );

    const afterCleanRevertRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === mergedRec.recordId)!;
    expect(afterCleanRevertRow.fields[CHANGES_FLOW_FIELDS.currentStage]).toBe(
      "reverted",
    );
    expect(afterCleanRevertRow.fields[CHANGES_FLOW_FIELDS.oneClickRevert]).toBe(
      "Reverted",
    );
    expect(notifications.at(-1)?.kind).toBe("revert_completed");
  });

  it("supports One-Click Revert on zero-code merged tasks (specCommitSha set, codeCommitSha undefined), Mode B per-project Bitable client isolation, and drive.file.bitable_record_changed_v1 translation", async () => {
    // 1. Seed a zero-code merged task (`specCommitSha` only, `codeCommitSha` omitted)
    store.writeTaskState({
      slug: "initialize-baseline-spec",
      projectId: "order-svc",
      title: "Initialize Baseline Spec",
      threadId: "omt_init_zero_code",
      requesterId: "ou_maint_lead",
      stage: "merged",
      revisionRound: 1,
      riskTier: "yellow",
      flaggedDecisions: ["Global Updates"],
      checkedDecisions: ["Global Updates"],
      approvalState: {
        gate1: { status: "approved", approvedBy: "ou_maint_lead" },
        gate2: { status: "approved", approvedBy: "ou_maint_lead" },
      },
      specCommitSha: "9999000099990000999900009999000099990000",
      createdAt: "2026-12-19T06:00:00.000Z",
      updatedAt: "2026-12-19T06:10:00.000Z",
    });

    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    expect(api.subscribedAppTokens.has(orderBinding.appToken)).toBe(true);

    const flowRows = await api.listRecords(
      orderBinding.appToken,
      orderBinding.changesFlowTableId,
    );
    const zeroCodeRow = flowRows.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "initialize-baseline-spec",
    )!;
    const flowFields = await api.listFields(
      orderBinding.appToken,
      orderBinding.changesFlowTableId,
    );
    const revertFieldId = flowFields.find(
      (f) => f.fieldName === CHANGES_FLOW_FIELDS.oneClickRevert,
    )!.fieldId!;

    nextRevertOutcome = {
      ok: true,
      revertSpecCommitSha: "eeee5555eeee5555eeee5555eeee5555eeee5555",
    };

    // Trigger via raw `drive.file.bitable_record_changed_v1` event (omitting `table_id`, using `after_value` field_id)!
    const driveResults = await engine.handleDriveBitableRecordChanged({
      event_id: "evt_drive_zero_code_revert_1",
      file_type: "bitable",
      file_token: orderBinding.appToken,
      operator_id: { open_id: "ou_maint_lead" },
      action_list: [
        {
          record_id: zeroCodeRow.recordId,
          action: "record_edited",
          after_value: [
            {
              field_id: revertFieldId,
              field_value: JSON.stringify("Revert"),
            },
          ],
        },
      ],
    });

    expect(driveResults).toEqual([{ status: "applied" }]);
    expect(revertRequests.at(-1)).toEqual({
      projectId: "order-svc",
      taskSlug: "initialize-baseline-spec",
      operatorId: "ou_maint_lead",
      specCommitSha: "9999000099990000999900009999000099990000",
    });
    const revertedZeroCode = store.readTaskState("order-svc", "initialize-baseline-spec");
    expect(revertedZeroCode.stage).toBe("reverted");
    expect(revertedZeroCode.revertSpecCommitSha).toBe(
      "eeee5555eeee5555eeee5555eeee5555eeee5555",
    );
    expect(revertedZeroCode.revertCodeCommitSha).toBeUndefined();

    // 2. Verify ModeBBitableApiClient routes each project's Base strictly through its own dedicated Bot client!
    const orderClientApi = new InMemoryBitableApiClient();
    const billingClientApi = new InMemoryBitableApiClient();
    const globalClientApi = new InMemoryBitableApiClient();

    // Clear previously persisted Base tokens to verify fresh Mode B provisioning isolation
    store.writeGlobalConfig({
      ...store.readGlobalConfig(),
      globalConfigBaseToken: undefined,
      globalConfigTableId: undefined,
    });
    store.writeProjectConfig({
      ...store.readProjectConfig("order-svc"),
      controlBaseToken: undefined,
      changesFlowTableId: undefined,
      projectConfigTableId: undefined,
    });
    store.writeProjectConfig({
      ...store.readProjectConfig("billing-svc"),
      controlBaseToken: undefined,
      changesFlowTableId: undefined,
      projectConfigTableId: undefined,
    });

    const modeBApi = new ModeBBitableApiClient({
      getGlobalApi: () => globalClientApi,
      getProjectApi: (pid) =>
        pid === "order-svc"
          ? orderClientApi
          : pid === "billing-svc"
            ? billingClientApi
            : undefined,
      listProjects: () =>
        store.listProjectIds().map((pid) => {
          const cfg = store.readProjectConfig(pid);
          return {
            id: cfg.id,
            ...(cfg.controlBaseToken ? { controlBaseToken: cfg.controlBaseToken } : {}),
          };
        }),
    });

    const modeBProvisioner = new BitableProvisioner({ store, api: modeBApi });
    const ensured = await modeBProvisioner.ensureAllBases();

    // Global Base exists ONLY in globalClientApi; order Base ONLY in orderClientApi; billing Base ONLY in billingClientApi!
    expect(await globalClientApi.getApp(ensured.global.appToken)).not.toBeNull();
    expect(await orderClientApi.getApp(ensured.global.appToken)).toBeNull();
    expect(await billingClientApi.getApp(ensured.global.appToken)).toBeNull();

    const orderEnsured = ensured.projects.find((p) => p.projectId === "order-svc")!;
    const billingEnsured = ensured.projects.find((p) => p.projectId === "billing-svc")!;
    expect(await orderClientApi.getApp(orderEnsured.appToken)).not.toBeNull();
    expect(await billingClientApi.getApp(orderEnsured.appToken)).toBeNull();
    expect(await billingClientApi.getApp(billingEnsured.appToken)).not.toBeNull();
    expect(await orderClientApi.getApp(billingEnsured.appToken)).toBeNull();
  });
});

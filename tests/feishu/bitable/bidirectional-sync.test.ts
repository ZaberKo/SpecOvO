import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SpecovoStore,
  type Config,
  type FeishuConfig,
  type ProjectConfig,
  type TaskState,
} from "../../../src/storage/index.js";
import {
  BitableSyncEngine,
  CHANGES_FLOW_FIELDS,
  CONFIG_TABLE_FIELDS,
  InMemoryBitableApiClient,
  ROLE_NAME_GLOBAL_ADMIN,
  ROLE_NAME_PROJECT_MAINTAINER,
  configToRoleRows,
  formatCompactDevelopmentOverride,
  parseCompactDevelopmentOverride,
  roleRowsToConfig,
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

describe("Deterministic Bidirectional .jsonc <-> Feishu Base Sync Engine", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoOrderPath: string;
  let repoBillingPath: string;
  let store: SpecovoStore;
  let api: InMemoryBitableApiClient;
  let notifications: BitableNotification[];
  let approvalCallbacks: ApprovalDecisionCallbackPayload[];
  let revertRequests: PairedRevertRequest[];
  let nextRevertOutcome:
    | {
        ok: true;
        revertSpecCommitSha?: string;
        revertCodeCommitSha?: string;
      }
    | {
        ok: false;
        reason: string;
      };
  let echoResults: InboundEventResult[];
  let engine: BitableSyncEngine;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "specovo-bitable-sync-"));
    specovoHome = path.join(tempRoot, "specovo-home");
    repoOrderPath = path.join(tempRoot, "repos", "order-svc");
    repoBillingPath = path.join(tempRoot, "repos", "billing-svc");
    fs.mkdirSync(repoOrderPath, { recursive: true });
    fs.mkdirSync(repoBillingPath, { recursive: true });

    store = new SpecovoStore({ homeDir: specovoHome });
    const seedFeishu: FeishuConfig = {
      appId: "cli_global_bot",
      appSecretEnvVar: "FEISHU_APP_SECRET",
      domain: "feishu",
      globalAdmins: ["ou_global_admin"],
    };
    const seedGlobal: Config = {
      workflow: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          thinkingLevel: "medium",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          maxTurns: 25,
          retry: { enabled: true, maxRetries: 3 },
        },
      },
      development: {
        coder: {
          harness: "claude",
          model: "claude-sonnet-4-6",
          permission: "auto",
        },
      },
    };
    store.initializeSync({
      initialFeishuConfig: seedFeishu,
      initialConfig: seedGlobal,
    });

    const orderProject: ProjectConfig = {
      id: "order-svc",
      repoPath: repoOrderPath,
      baseBranch: "develop",
      chatId: "oc_order_group",
      maintainers: ["ou_maint_lead", "ou_maint_2"],
      members: ["ou_maint_lead", "ou_maint_2", "ou_member_dev"],
      initialized: true,
    };
    store.writeProjectConfig(orderProject);

    const billingProject: ProjectConfig = {
      id: "billing-svc",
      repoPath: repoBillingPath,
      baseBranch: "release",
      chatId: "oc_billing_group",
      maintainers: ["ou_maint_lead"],
      members: ["ou_maint_lead", "ou_member_dev"],
      initialized: true,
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

  it("sets and later clears role overrides in Project Config Table (coder, reviewer, orchestrator, subagent), removing keys from projects/<id>/config.jsonc to inherit global defaults", async () => {
    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    const initialRows = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    const subagentRec = initialRows[1]!;
    const coderRec = initialRows[2]!;

    // Scenario 1: Maintainer sets coder override to pi / openai-codex/gpt-5 / high in Project Config Table
    const editedCoder = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: coderRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi",
        [CONFIG_TABLE_FIELDS.model]: "openai-codex/gpt-5",
        [CONFIG_TABLE_FIELDS.thinkingLevel]: "high",
      },
    });

    const setRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: coderRec.recordId,
      operatorId: "ou_maint_lead",
      fields: editedCoder.fields,
    });
    expect(setRes.status).toBe("applied");

    // Written to projects/order-svc/config.jsonc with ONLY the non-empty coder override
    const savedOverride1 = store.readProjectOverrideConfig("order-svc");
    expect(savedOverride1).toEqual({
      $schema: "../../schemas/config.schema.json",
      development: {
        coder: {
          harness: "pi",
          model: "openai-codex/gpt-5",
          thinkingLevel: "high",
        },
      },
    });

    // Effective config inherits global permission="auto" and orchestrator="anthropic/claude-sonnet-4-6"
    const effective1 = store.resolveEffectiveConfig("order-svc");
    expect(effective1.development.coder).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-5",
      thinkingLevel: "high",
      permission: "auto",
      args: [],
    });
    // Reviewer inherits from effective default coder when reviewer itself is unset!
    expect(effective1.development.reviewer.harness).toBe("pi");

    // Also override subagent thinkingLevel + maxTurns in Project Config Table
    const editedSubagent = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.thinkingLevel]: "xhigh",
        [CONFIG_TABLE_FIELDS.extra]: JSON.stringify({ maxTurns: 60 }),
      },
    });
    const subRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      operatorId: "ou_maint_lead",
      fields: editedSubagent.fields,
    });
    expect(subRes.status).toBe("applied");
    expect(store.resolveEffectiveConfig("order-svc").workflow.subagent).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      thinkingLevel: "xhigh",
      maxTurns: 60,
    });

    // Now clear the coder row cells back to blank ""
    const clearedCoder = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: coderRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "",
        [CONFIG_TABLE_FIELDS.model]: "",
        [CONFIG_TABLE_FIELDS.thinkingLevel]: "",
      },
    });
    const clearCoderRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: coderRec.recordId,
      operatorId: "ou_maint_lead",
      fields: clearedCoder.fields,
    });
    expect(clearCoderRes.status).toBe("applied");

    // `development` / `coder` key removed from projects/order-svc/config.jsonc; inherits global claude again!
    const savedOverride2 = store.readProjectOverrideConfig("order-svc");
    expect(savedOverride2?.development).toBeUndefined();
    expect(savedOverride2?.workflow?.subagent).toEqual({
      thinkingLevel: "xhigh",
      maxTurns: 60,
    });
    expect(store.resolveEffectiveConfig("order-svc").development.coder).toEqual({
      harness: "claude",
      model: "claude-sonnet-4-6",
      permission: "auto",
      args: [],
    });

    // Clear subagent row too -> entire projects/order-svc/config.jsonc has zero overrides
    const clearedSubagent = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.thinkingLevel]: "",
        [CONFIG_TABLE_FIELDS.extra]: "",
      },
    });
    const clearSubRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      operatorId: "ou_maint_lead",
      fields: clearedSubagent.fields,
    });
    expect(clearSubRes.status).toBe("applied");
    expect(store.readProjectOverrideConfig("order-svc")).toEqual({
      $schema: "../../schemas/config.schema.json",
    });

    // Scenario 2: Distinct global subagent (`openai`) & reviewer (`codex`) with sparse per-project Model-only overrides
    store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
        subagent: {
          provider: "openai",
          model: "gpt-4.1-mini",
          apiKeyEnvVar: "OPENAI_API_KEY",
        },
      },
      development: {
        coder: {
          harness: "claude",
          model: "claude-sonnet-4-6",
          permission: "auto",
        },
        reviewer: {
          harness: "codex",
        },
      },
    });
    await engine.reconcileAll();

    const reviewerRec = initialRows[3]!;
    const editedSubModelOnly = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "",
        [CONFIG_TABLE_FIELDS.model]: "gpt-5",
      },
    });
    const subModelOnlyRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: subagentRec.recordId,
      operatorId: "ou_maint_lead",
      fields: editedSubModelOnly.fields,
    });
    expect(subModelOnlyRes.status).toBe("applied");

    const editedReviewerModelOnly = api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: reviewerRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "",
        [CONFIG_TABLE_FIELDS.model]: "gpt-5-codex",
      },
    });
    const revModelOnlyRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: reviewerRec.recordId,
      operatorId: "ou_maint_lead",
      fields: editedReviewerModelOnly.fields,
    });
    expect(revModelOnlyRes.status).toBe("applied");

    const effectiveSparse = store.resolveEffectiveConfig("order-svc");
    expect(effectiveSparse.workflow.subagent).toEqual({
      provider: "openai",
      model: "gpt-5",
      apiKeyEnvVar: "OPENAI_API_KEY",
    });
    expect(effectiveSparse.development.reviewer).toEqual({
      harness: "codex",
      model: "gpt-5-codex",
      permission: "auto",
      args: [],
    });
  });

  it("round-trips full Global Config pi-durable workflow options and development harnesses losslessly", async () => {
    const richGlobal: Config = {
      $schema: "./schemas/config.schema.json",
      workflow: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-opus-4-6",
          thinkingLevel: "high",
          baseUrl: "https://api.anthropic.example/v1",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          maxTurns: 40,
          stream: {
            transport: "sse",
            timeoutMs: 60000,
            cacheRetention: "long",
            thinkingBudgets: { high: 16384 },
          },
          retry: { enabled: true, maxRetries: 4, baseDelayMs: 500 },
          compaction: { enabled: true, reserveTokens: 16000, keepRecentTokens: 8000 },
          parameters: { temperature: 0.1 },
        },
        subagent: {
          provider: "openai",
          model: "gpt-5",
          thinkingLevel: "medium",
          maxTurns: 20,
        },
      },
      development: {
        coder: {
          harness: "pi",
          model: "openai-codex/gpt-5",
          thinkingLevel: "high",
          permission: "auto",
          args: ["--no-session", "--note", "hello world"],
        },
        reviewer: {
          harness: "agy",
          model: "gemini-2.5-pro",
          thinkingLevel: "xhigh",
          permission: "ask",
        },
      },
    };

    const rows = configToRoleRows(richGlobal);
    const parsed = roleRowsToConfig(rows, {
      isGlobal: true,
      baseConfig: richGlobal,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config).toEqual(richGlobal);
    }

    // Verify inbound Global Config edit via BitableSyncEngine updates ~/.specovo/config.jsonc
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const globalRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    const globalCoderRec = globalRecords[2]!;
    const editedGlobalCoder = api.simulateUserUiEdit({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalCoderRec.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi",
        [CONFIG_TABLE_FIELDS.model]: "openai-codex/gpt-5",
        [CONFIG_TABLE_FIELDS.thinkingLevel]: "high",
        [CONFIG_TABLE_FIELDS.permission]: "bypass",
        [CONFIG_TABLE_FIELDS.extra]: "--provider openai-codex",
      },
    });
    const globalRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalCoderRec.recordId,
      operatorId: "ou_global_admin",
      fields: editedGlobalCoder.fields,
    });
    expect(globalRes.status).toBe("applied");
    expect(store.readGlobalConfig().development?.coder).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-5",
      thinkingLevel: "high",
      permission: "bypass",
      args: ["--provider", "openai-codex"],
    });
    // Orchestrator extra options (apiKeyEnvVar, maxTurns, retry) remained intact
    expect(store.readGlobalConfig().workflow?.orchestrator).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      thinkingLevel: "medium",
      apiKeyEnvVar: "ANTHROPIC_API_KEY",
      maxTurns: 25,
      retry: { enabled: true, maxRetries: 3 },
    });
  });

  it("bidirectionally syncs compact per-task Coder and Reviewer overrides (including slash-qualified models like pi / openai-codex/gpt-5 / high) and rejects invalid cells", async () => {
    // Unit check compact formatter/parser edge cases
    expect(formatCompactDevelopmentOverride(undefined)).toBe("");
    expect(parseCompactDevelopmentOverride("")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(
      parseCompactDevelopmentOverride("pi / openai-codex/gpt-5 / high"),
    ).toEqual({
      ok: true,
      value: {
        harness: "pi",
        model: "openai-codex/gpt-5",
        thinkingLevel: "high",
      },
    });
    expect(
      parseCompactDevelopmentOverride(
        "codex / gpt-5-codex / xhigh / ask / --full-auto",
      ),
    ).toEqual({
      ok: true,
      value: {
        harness: "codex",
        model: "gpt-5-codex",
        thinkingLevel: "xhigh",
        permission: "ask",
        args: ["--full-auto"],
      },
    });
    // Partial harness-less natural-language override round-trips via compact JSON
    const partialStr = formatCompactDevelopmentOverride({ thinkingLevel: "max" });
    expect(partialStr).toBe('{"thinkingLevel":"max"}');
    expect(parseCompactDevelopmentOverride(partialStr)).toEqual({
      ok: true,
      value: { thinkingLevel: "max" },
    });

    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    const flowRecords = await api.listRecords(
      orderBinding.appToken,
      orderBinding.changesFlowTableId,
    );
    const yellowRec = flowRecords.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "retry-webhook",
    )!;

    // Default cells are empty "" when task.coder / task.reviewer are undefined
    expect(yellowRec.fields[CHANGES_FLOW_FIELDS.coder]).toBe("");
    expect(yellowRec.fields[CHANGES_FLOW_FIELDS.reviewer]).toBe("");

    // 1. Maintainer sets compact Coder & Reviewer overrides in Changes Flow Table
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "pi / openai-codex/gpt-5 / high",
        [CHANGES_FLOW_FIELDS.reviewer]: "claude / claude-opus-4-6 / xhigh / ask",
      },
    });
    const applyOverrideRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "pi / openai-codex/gpt-5 / high",
        [CHANGES_FLOW_FIELDS.reviewer]: "claude / claude-opus-4-6 / xhigh / ask",
      },
    });
    expect(applyOverrideRes.status).toBe("applied");

    const updatedTask = store.readTaskState("order-svc", "retry-webhook");
    expect(updatedTask.coder).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-5",
      thinkingLevel: "high",
    });
    expect(updatedTask.reviewer).toEqual({
      harness: "claude",
      model: "claude-opus-4-6",
      thinkingLevel: "xhigh",
      permission: "ask",
    });

    const effectiveTaskCfg = store.resolveEffectiveConfig(
      "order-svc",
      "retry-webhook",
    );
    expect(effectiveTaskCfg.development.coder).toEqual({
      harness: "pi",
      model: "openai-codex/gpt-5",
      thinkingLevel: "high",
      permission: "auto",
      args: [],
    });
    expect(effectiveTaskCfg.development.reviewer).toEqual({
      harness: "claude",
      model: "claude-opus-4-6",
      thinkingLevel: "xhigh",
      permission: "ask",
      args: [],
    });

    // 2. Invalid compact override ("cursor / gpt-5" or unspaced "claude/claude-opus-4-6" or bad thinkingLevel) -> rejected & reverted
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "claude / claude-opus-4-6 / ultra-turbo",
      },
    });
    const invalidOverrideRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "claude / claude-opus-4-6 / ultra-turbo",
      },
    });
    expect(invalidOverrideRes.status).toBe("rejected_validation");
    expect(notifications.at(-1)?.kind).toBe("validation_error");
    // Reverted back to "pi / openai-codex/gpt-5 / high" in Bitable and on disk
    const revertedRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === yellowRec.recordId)!;
    expect(revertedRow.fields[CHANGES_FLOW_FIELDS.coder]).toBe(
      "pi / openai-codex/gpt-5 / high",
    );
    expect(store.readTaskState("order-svc", "retry-webhook").coder?.harness).toBe(
      "pi",
    );

    // 3. Clearing Coder & Reviewer back to "" removes keys from state/<slug>.jsonc
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "",
        [CHANGES_FLOW_FIELDS.reviewer]: "",
      },
    });
    const clearTaskOverrideRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: yellowRec.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CHANGES_FLOW_FIELDS.coder]: "",
        [CHANGES_FLOW_FIELDS.reviewer]: "",
      },
    });
    expect(clearTaskOverrideRes.status).toBe("applied");
    const clearedTask = store.readTaskState("order-svc", "retry-webhook");
    expect(clearedTask.coder).toBeUndefined();
    expect(clearedTask.reviewer).toBeUndefined();
  });

  it("syncs debounced fs.watch edits across projects/<id>/config.jsonc, config.jsonc, feishu.jsonc, project.jsonc, and state/*.jsonc once with echo suppression while keeping .env invisible", async () => {
    await engine.start();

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

    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // 1. Write secrets to ~/.specovo/.env -> MUST trigger zero Bitable mutations and stay completely invisible!
    const mutationCountBeforeDotEnv = api.mutationLog.length;
    store.upsertDotEnv({
      FEISHU_APP_SECRET: "sec_super_secret_do_not_sync",
      ANTHROPIC_API_KEY: "sk-ant-super-secret-value",
    });
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(api.mutationLog.length).toBe(mutationCountBeforeDotEnv);

    // 2. Spec Scenario: Local edit to projects/order-svc/config.jsonc syncs reviewer row to Project Config Table once without echo loop
    const projMutationsBefore = api.mutationLog.filter(
      (m) =>
        m.operation === "updateRecord" &&
        m.tableId === orderBinding.projectConfigTableId,
    ).length;

    const orderOverridePath = store.paths.projectOverrideConfigPath("order-svc");
    const rawOverrideWithComment = `// Local operator edit with URL comment https://open.feishu.cn
{
  "$schema": "../../schemas/config.schema.json",
  "development": {
    "reviewer": {
      "harness": "codex"
    }
  }
}
`;
    fs.writeFileSync(orderOverridePath, rawOverrideWithComment, "utf8");

    await waitForCondition(async () => {
      const rows = await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      );
      return rows[3]?.fields[CONFIG_TABLE_FIELDS.providerOrHarness] === "codex";
    });

    await new Promise((resolve) => setTimeout(resolve, 90));

    const projMutationsAfter = api.mutationLog.filter(
      (m) =>
        m.operation === "updateRecord" &&
        m.tableId === orderBinding.projectConfigTableId,
    ).length;

    expect(projMutationsAfter - projMutationsBefore).toBe(1);
    expect(echoResults.length).toBeGreaterThanOrEqual(1);
    expect(echoResults.every((r) => r.status === "suppressed_echo")).toBe(true);
    // Original file comments preserved (not rewritten by inbound echo!)
    expect(fs.readFileSync(orderOverridePath, "utf8")).toBe(rawOverrideWithComment);

    // 3. Local edit to feishu.jsonc globalAdmins refreshes Global Base permissions via fs.watch
    store.updateFeishuConfig((cur) => ({
      ...cur,
      globalAdmins: ["ou_global_admin", "ou_global_admin_2"],
    }));
    await waitForCondition(() => {
      const perms = api.inspectAppPermissions(globalBinding.appToken);
      const role = perms.customRoles.find((r) => r.roleName === ROLE_NAME_GLOBAL_ADMIN);
      return Boolean(role?.memberOpenIds.includes("ou_global_admin_2"));
    });

    // 4. Local edit to projects/order-svc/project.jsonc maintainers refreshes Project Base permissions via fs.watch
    store.updateProjectConfig("order-svc", (cur) => ({
      ...cur,
      maintainers: ["ou_maint_lead", "ou_maint_2", "ou_maint_3"],
      members: ["ou_maint_lead", "ou_maint_2", "ou_maint_3", "ou_member_dev"],
    }));
    await waitForCondition(() => {
      const perms = api.inspectAppPermissions(orderBinding.appToken);
      const role = perms.customRoles.find(
        (r) => r.roleName === ROLE_NAME_PROJECT_MAINTAINER,
      );
      return Boolean(role?.memberOpenIds.includes("ou_maint_3"));
    });

    // 5. New task state/<slug>.jsonc with per-task coder override syncs via fs.watch without echo loops
    echoResults.length = 0;
    store.writeTaskState({
      slug: "new-watched-task",
      projectId: "order-svc",
      title: "Watched Task",
      threadId: "omt_watch_99",
      requesterId: "ou_member_dev",
      stage: "intake",
      coder: { harness: "pi", model: "openai-codex/gpt-5" },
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
      const found = rows.find(
        (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "new-watched-task",
      );
      return found?.fields[CHANGES_FLOW_FIELDS.coder] === "pi / openai-codex/gpt-5";
    });
    expect(echoResults.every((r) => r.status === "suppressed_echo")).toBe(true);
  });

  it("validates inbound Global and Project Config edits with typebox and cross-layer inheritance rules, reverting invalid cells immediately", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    const globalRows = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );

    // 1. Unknown harness ("cursor-cli") in SpecOvO Global Config -> rejected & reverted
    api.simulateUserUiEdit({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalRows[2]!.recordId,
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "cursor-cli" },
    });
    const badHarnessRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalRows[2]!.recordId,
      operatorId: "ou_global_admin",
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "cursor-cli" },
    });
    expect(badHarnessRes.status).toBe("rejected_validation");
    expect(store.readGlobalConfig().development?.coder?.harness).toBe("claude");
    expect(
      (
        await api.listRecords(
          globalBinding.appToken,
          globalBinding.globalAgentConfigTableId,
        )
      )[2]!.fields[CONFIG_TABLE_FIELDS.providerOrHarness],
    ).toBe("claude");

    // 2. Non-empty Permission on workflow `orchestrator` row -> rejected & reverted
    api.simulateUserUiEdit({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalRows[0]!.recordId,
      fields: { [CONFIG_TABLE_FIELDS.permission]: "auto" },
    });
    const badOrchPermRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalRows[0]!.recordId,
      operatorId: "ou_global_admin",
      fields: { [CONFIG_TABLE_FIELDS.permission]: "auto" },
    });
    expect(badOrchPermRes.status).toBe("rejected_validation");

    // 3. Overriding orchestrator provider to "openai" in Project Config Table WITHOUT specifying model -> rejected by cross-layer validation!
    const projRows = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projRows[0]!.recordId,
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "openai",
        [CONFIG_TABLE_FIELDS.model]: "",
      },
    });
    const crossProviderNoModelRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projRows[0]!.recordId,
      operatorId: "ou_maint_lead",
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "openai",
        [CONFIG_TABLE_FIELDS.model]: "",
      },
    });
    expect(crossProviderNoModelRes.status).toBe("rejected_validation");
    expect(store.readProjectOverrideConfig("order-svc")).toBeUndefined();
    expect(
      (
        await api.listRecords(
          orderBinding.appToken,
          orderBinding.projectConfigTableId,
        )
      )[0]!.fields[CONFIG_TABLE_FIELDS.providerOrHarness],
    ).toBe("");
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

    const revertedYellowRec = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === yellowRec.recordId)!;
    expect(revertedYellowRec.fields[CHANGES_FLOW_FIELDS.approvalAction]).toBe(
      "Pending",
    );

    const dmPrompt = notifications.at(-1)!;
    expect(dmPrompt.kind).toBe("anti_rubber_stamp_prompt");
    expect(dmPrompt.recipientId).toBe("ou_maint_lead");
    expect(dmPrompt.unconfirmedChecklistItems).toEqual([
      "Coding-time implicit 30s retry timeout assumed",
      "External staging webhook endpoint Not verified live",
    ]);

    // 2. Maintainer attempts approving `🔴` row with empty remark -> blocked & reverted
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

    // 3. Maintainer provides explicit confirmation remark on `🟡` row -> gate unlocks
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

  it("supports bidirectional DM-card -> Changes Flow Table approval sync, paired git revert (clean, conflict, and zero-code), and drive.file.bitable_record_changed_v1 translation", async () => {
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
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
    expect(api.subscribedAppTokens.has(globalBinding.appToken)).toBe(true);
    expect(api.subscribedAppTokens.has(orderBinding.appToken)).toBe(true);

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

    // 2. Maintainer-only One-Click Revert: conflict abort leaves task untouched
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
      fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert" },
    });
    const conflictRevertRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      operatorId: "ou_maint_lead",
      fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert" },
    });
    expect(conflictRevertRes.status).toBe("rejected_revert_failed");
    expect(store.readTaskState("order-svc", "ship-audit-log").stage).toBe("merged");
    expect(notifications.at(-1)?.kind).toBe("revert_conflict");

    // 3. Clean paired git revert
    nextRevertOutcome = {
      ok: true,
      revertSpecCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      revertCodeCommitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    };
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert" },
    });
    const cleanRevertRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: mergedRec.recordId,
      operatorId: "ou_maint_lead",
      fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: "Revert" },
    });
    expect(cleanRevertRes.status).toBe("applied");
    const revertedTask = store.readTaskState("order-svc", "ship-audit-log");
    expect(revertedTask.stage).toBe("reverted");
    expect(revertedTask.revertSpecCommitSha).toBe(
      "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    );
    expect(revertedTask.revertCodeCommitSha).toBe(
      "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    );

    // 4. Raw `drive.file.bitable_record_changed_v1` translation (without table_id) on both Changes Flow Table and Project Config Table!
    const zeroCodeRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find(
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
    expect(
      store.readTaskState("order-svc", "initialize-baseline-spec").stage,
    ).toBe("reverted");

    // Also test drive event deleting a pinned row in Project Config Table without table_id -> inferred & restored!
    const projRows = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    const deletedCoderId = projRows[2]!.recordId;
    api.simulateUserUiDeleteRow({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: deletedCoderId,
    });
    const driveDelResults = await engine.handleDriveBitableRecordChanged({
      event_id: "evt_drive_proj_cfg_del_1",
      file_type: "bitable",
      file_token: orderBinding.appToken,
      operator_id: { open_id: "ou_maint_lead" },
      action_list: [
        {
          record_id: deletedCoderId,
          action: "record_deleted",
        },
      ],
    });
    expect(driveDelResults).toEqual([
      expect.objectContaining({ status: "rejected_pinned_row" }),
    ]);
    expect(
      await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      ),
    ).toHaveLength(4);
  });

  it("resolves Feishu SingleSelect option IDs in drive.file.bitable_record_changed_v1 and normalizes SingleSelect writes in LarkSdkBitableApiClient", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const globalFields = await api.listFields(
      globalBinding.appToken,
      globalBinding.globalConfigTableId,
    );
    const thinkingField = globalFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.thinkingLevel,
    )!;
    // Assign realistic Feishu SingleSelect option IDs (`opt...`) to verify option-ID translation.
    await api.updateField(
      globalBinding.appToken,
      globalBinding.globalConfigTableId,
      thinkingField.fieldId!,
      {
        ...thinkingField,
        options: (thinkingField.options ?? []).map((opt, idx) => ({
          ...opt,
          id: `opt_think_${idx}`,
        })),
      },
    );
    const updatedFields = await api.listFields(
      globalBinding.appToken,
      globalBinding.globalConfigTableId,
    );
    const updatedThinking = updatedFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.thinkingLevel,
    )!;
    const highOptId = updatedThinking.options!.find((o) => o.name === "high")!.id!;

    const globalRows = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalConfigTableId,
    );
    const orchRowId = globalRows[0]!.recordId;

    const results = await engine.handleDriveBitableRecordChanged({
      event_id: "evt_drive_select_opt_id_1",
      file_type: "bitable",
      file_token: globalBinding.appToken,
      table_id: globalBinding.globalConfigTableId,
      operator_id: { open_id: "ou_global_admin" },
      action_list: [
        {
          record_id: orchRowId,
          action: "record_edited",
          after_value: [
            {
              field_id: updatedThinking.fieldId!,
              field_value: JSON.stringify(highOptId),
            },
          ],
        },
      ],
    });
    expect(results).toEqual([{ status: "applied" }]);
    expect(store.readGlobalConfig().workflow?.orchestrator?.thinkingLevel).toBe("high");

    // Verify LarkSdkBitableApiClient normalizes empty SingleSelect strings (`""` -> omitted on create, `null` on update)
    // and auto-appends unknown custom provider options via `appTableField.update`.
    const { LarkSdkBitableApiClient } = await import("../../../src/feishu/bitable/lark-client.js");
    const sdkCalls: Array<{ op: string; data: unknown }> = [];
    const fakeSdkClient = {
      bitable: {
        appTableField: {
          list: async () => ({
            code: 0,
            data: {
              items: [
                { field_id: "fld_role", field_name: "Role", type: 1 },
                {
                  field_id: "fld_prov",
                  field_name: "Provider / Harness",
                  type: 3,
                  property: { options: [{ id: "opt_1", name: "deepseek" }] },
                },
                {
                  field_id: "fld_perm",
                  field_name: "Permission",
                  type: 3,
                  property: { options: [{ id: "opt_a", name: "auto" }] },
                },
              ],
            },
          }),
          update: async (req: { data: unknown }) => {
            sdkCalls.push({ op: "updateField", data: req.data });
            return { code: 0, data: {} };
          },
        },
        appTableRecord: {
          create: async (req: { data: unknown }) => {
            sdkCalls.push({ op: "createRecord", data: req.data });
            return { code: 0, data: { record: { record_id: "rec_1", fields: {} } } };
          },
          update: async (req: { data: unknown }) => {
            sdkCalls.push({ op: "updateRecord", data: req.data });
            return { code: 0, data: { record: { record_id: "rec_1", fields: {} } } };
          },
        },
      },
    };

    const sdkAdapter = new LarkSdkBitableApiClient(fakeSdkClient as never);
    await sdkAdapter.createRecord("app_1", "tbl_1", {
      Role: "orchestrator",
      "Provider / Harness": "my-custom-gateway",
      Permission: "",
    });
    expect(sdkCalls[0]?.op).toBe("updateField");
    expect(sdkCalls[1]).toEqual({
      op: "createRecord",
      data: {
        fields: {
          Role: "orchestrator",
          "Provider / Harness": "my-custom-gateway",
        },
      },
    });

    await sdkAdapter.updateRecord("app_1", "tbl_1", "rec_1", {
      Role: "orchestrator",
      "Provider / Harness": "deepseek",
      Permission: "",
    });
    expect(sdkCalls.at(-1)).toEqual({
      op: "updateRecord",
      data: {
        fields: {
          Role: "orchestrator",
          "Provider / Harness": "deepseek",
          Permission: null,
        },
      },
    });

    // Dynamically switching Provider / Harness from anthropic -> deepseek refreshes Model SingleSelect options
    const preSwitchModelOpts = (
      await api.listFields(globalBinding.appToken, globalBinding.globalConfigTableId)
    )
      .find((f) => f.fieldName === CONFIG_TABLE_FIELDS.model)!
      .options!.map((o) => o.name);
    expect(preSwitchModelOpts).toContain("auto");
    expect(preSwitchModelOpts).toContain("claude-opus-4-6");
    expect(preSwitchModelOpts).not.toContain("deepseek-flash");

    const switchRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalConfigTableId,
      recordId: orchRowId,
      operatorId: "ou_global_admin",
      fields: {
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "deepseek",
        [CONFIG_TABLE_FIELDS.model]: "deepseek-flash",
      },
    });
    expect(switchRes.status).toBe("applied");

    const postSwitchModelOpts = (
      await api.listFields(globalBinding.appToken, globalBinding.globalConfigTableId)
    )
      .find((f) => f.fieldName === CONFIG_TABLE_FIELDS.model)!
      .options!.map((o) => o.name);
    expect(postSwitchModelOpts).toContain("auto");
    expect(postSwitchModelOpts).toContain("deepseek-flash");
    expect(postSwitchModelOpts).toContain("deepseek-v4-pro");
    expect(postSwitchModelOpts).not.toContain("claude-haiku-4-5");
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SpecovoStore,
  type Config,
  type FeishuConfig,
  type ProjectConfig,
  type TaskState,
} from "../../../src/storage/index.js";
import {
  BitableFieldType,
  BitableSyncEngine,
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  CONFIG_TABLE_FIELDS,
  GLOBAL_AGENT_CONFIG_TABLE_NAME,
  InMemoryBitableApiClient,
  LarkSdkBitableApiClient,
  PINNED_CONFIG_ROLES,
  PROJECT_CONFIG_TABLE_NAME,
  ROLE_NAME_GLOBAL_ADMIN,
  ROLE_NAME_PROJECT_MAINTAINER,
  ROLE_NAME_PROJECT_MEMBER,
  type BitableNotification,
} from "../../../src/feishu/bitable/index.js";

describe("3-Tier Feishu Base Provisioning, Symmetric 4-Row Schema & Dual-Lock Permissions", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoOrderPath: string;
  let repoBillingPath: string;
  let store: SpecovoStore;
  let api: InMemoryBitableApiClient;
  let notifications: BitableNotification[];
  let engine: BitableSyncEngine;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "specovo-bitable-prov-"));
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
      globalAdmins: ["ou_global_admin_1", "ou_global_admin_2"],
    };
    const seedGlobal: Config = {
      workflow: {
        orchestrator: {
          provider: "anthropic",
          model: "claude-opus-4-6",
          thinkingLevel: "medium",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          maxTurns: 30,
          parameters: { temperature: 0.2 },
        },
        subagent: {
          thinkingLevel: "high",
        },
      },
      development: {
        coder: {
          harness: "claude",
          model: "claude-sonnet-4-6",
          thinkingLevel: "medium",
          permission: "auto",
          args: ["--effort", "medium"],
        },
        reviewer: {
          harness: "codex",
          model: "gpt-5-codex",
          thinkingLevel: "high",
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
      maintainers: ["ou_owner_1", "ou_manager_1"],
      members: ["ou_owner_1", "ou_manager_1", "ou_member_alice", "ou_member_bob"],
      initialized: true,
    };
    store.writeProjectConfig(orderProject);

    const billingProject: ProjectConfig = {
      id: "billing-svc",
      repoPath: repoBillingPath,
      baseBranch: "release",
      chatId: "oc_billing_group",
      maintainers: ["ou_billing_owner"],
      members: ["ou_billing_owner", "ou_billing_member"],
      initialized: true,
    };
    store.writeProjectConfig(billingProject);

    const aliceTask: TaskState = {
      slug: "add-csv-export",
      projectId: "order-svc",
      title: "Add CSV Export",
      threadId: "omt_thread_csv",
      requesterId: "ou_member_alice",
      stage: "plan_review",
      revisionRound: 1,
      riskTier: "green",
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: "pending" },
      },
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
    };
    store.writeTaskState(aliceTask);

    const bobTask: TaskState = {
      slug: "fix-tax-rounding",
      projectId: "order-svc",
      title: "Fix Tax Rounding",
      threadId: "omt_thread_tax",
      requesterId: "ou_member_bob",
      stage: "coding",
      revisionRound: 1,
      riskTier: "green",
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: {
          status: "approved",
          approvedBy: "ou_owner_1",
          decidedAt: "2026-12-19T10:05:00.000Z",
        },
      },
      createdAt: "2026-12-19T10:01:00.000Z",
      updatedAt: "2026-12-19T10:05:00.000Z",
    };
    store.writeTaskState(bobTask);

    api = new InMemoryBitableApiClient();
    notifications = [];
    engine = new BitableSyncEngine({
      store,
      api,
      notifier: (note) => {
        notifications.push(note);
      },
    });
  });

  afterEach(async () => {
    await engine.stop();
  });

  it("provisions standalone 4-row SpecOvO Global Config Base and isolated 2-sheet Project Control Bases while persisting tokens exclusively to feishu.jsonc and project.jsonc", async () => {
    // Seed comments in global config.jsonc and order-svc/config.jsonc to verify provisioning never touches them
    const globalConfigRaw = `// user global comment must survive Base provisioning
${fs.readFileSync(store.paths.configPath, "utf8")}`;
    fs.writeFileSync(store.paths.configPath, globalConfigRaw, "utf8");

    const orderOverridePath = store.paths.projectOverrideConfigPath("order-svc");
    const orderOverrideRaw = `// team override comment must survive Base provisioning and role sync
{
  "$schema": "../../schemas/config.schema.json",
  "development": {
    "coder": {
      "thinkingLevel": "high"
    }
  }
}
`;
    fs.writeFileSync(orderOverridePath, orderOverrideRaw, "utf8");

    await engine.reconcileAll();

    // Comments in config.jsonc and projects/order-svc/config.jsonc remain 100% untouched
    expect(fs.readFileSync(store.paths.configPath, "utf8")).toBe(globalConfigRaw);
    expect(fs.readFileSync(orderOverridePath, "utf8")).toBe(orderOverrideRaw);

    const globalBinding = engine.provisioner.getGlobalBinding();
    expect(globalBinding).not.toBeNull();

    // Tokens saved exclusively to feishu.jsonc
    const persistedFeishu = store.readFeishuConfig();
    expect(persistedFeishu.globalConfigBaseToken).toBe(globalBinding!.appToken);
    expect(persistedFeishu.globalConfigTableId).toBe(
      globalBinding!.globalAgentConfigTableId,
    );

    // Strictly 1 sheet in SpecOvO Global Config Base with the 6 symmetric columns
    const globalTables = await api.listTables(globalBinding!.appToken);
    expect(globalTables).toHaveLength(1);
    expect(globalTables[0]!.name).toBe(GLOBAL_AGENT_CONFIG_TABLE_NAME);

    const globalFields = await api.listFields(
      globalBinding!.appToken,
      globalBinding!.globalAgentConfigTableId,
    );
    expect(globalFields.map((f) => [f.fieldName, f.type])).toEqual([
      [CONFIG_TABLE_FIELDS.role, BitableFieldType.Text],
      [CONFIG_TABLE_FIELDS.providerOrHarness, BitableFieldType.SingleSelect],
      [CONFIG_TABLE_FIELDS.model, BitableFieldType.SingleSelect],
      [CONFIG_TABLE_FIELDS.thinkingLevel, BitableFieldType.SingleSelect],
      [CONFIG_TABLE_FIELDS.permission, BitableFieldType.SingleSelect],
      [CONFIG_TABLE_FIELDS.extra, BitableFieldType.Text],
    ]);
    const providerField = globalFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.providerOrHarness,
    );
    expect(providerField?.options?.map((o) => o.name)).toEqual(
      expect.arrayContaining(["claude", "codex", "agy", "pi", "anthropic", "deepseek", "openai"]),
    );
    const modelField = globalFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.model,
    );
    expect(modelField?.options?.map((o) => o.name)).toEqual(
      expect.arrayContaining(["auto", "claude-opus-4-6", "claude-sonnet-4-6"]),
    );
    const thinkingField = globalFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.thinkingLevel,
    );
    expect(thinkingField?.options?.map((o) => o.name)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    const permissionField = globalFields.find(
      (f) => f.fieldName === CONFIG_TABLE_FIELDS.permission,
    );
    expect(permissionField?.options?.map((o) => o.name)).toEqual(["auto", "ask", "bypass"]);

    // Fixed 4 pinned rows in exact order: orchestrator, subagent, coder, reviewer
    const globalRows = await api.listRecords(
      globalBinding!.appToken,
      globalBinding!.globalAgentConfigTableId,
    );
    expect(globalRows).toHaveLength(4);
    expect(globalRows.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);
    expect(globalRows[0]!.fields).toMatchObject({
      [CONFIG_TABLE_FIELDS.role]: "orchestrator",
      [CONFIG_TABLE_FIELDS.providerOrHarness]: "anthropic",
      [CONFIG_TABLE_FIELDS.model]: "claude-opus-4-6",
      [CONFIG_TABLE_FIELDS.thinkingLevel]: "medium",
      [CONFIG_TABLE_FIELDS.permission]: "",
    });
    expect(
      JSON.parse(String(globalRows[0]!.fields[CONFIG_TABLE_FIELDS.extra])),
    ).toEqual({
      apiKeyEnvVar: "ANTHROPIC_API_KEY",
      maxTurns: 30,
      parameters: { temperature: 0.2 },
    });
    expect(globalRows[2]!.fields).toEqual({
      [CONFIG_TABLE_FIELDS.role]: "coder",
      [CONFIG_TABLE_FIELDS.providerOrHarness]: "claude",
      [CONFIG_TABLE_FIELDS.model]: "claude-sonnet-4-6",
      [CONFIG_TABLE_FIELDS.thinkingLevel]: "medium",
      [CONFIG_TABLE_FIELDS.permission]: "auto",
      [CONFIG_TABLE_FIELDS.extra]: "--effort medium",
    });

    // Global Base permissions restricted strictly to feishu.jsonc globalAdmins with pinned rows locked
    const globalPerms = api.inspectAppPermissions(globalBinding!.appToken);
    expect(globalPerms.isAdvancedPermission).toBe(true);
    expect(globalPerms.publicLinkSharingClosed).toBe(true);
    expect(globalPerms.collaborators.map((c) => c.memberId)).toEqual([
      "ou_global_admin_1",
      "ou_global_admin_2",
    ]);
    expect(globalPerms.customRoles[0]?.roleName).toBe(ROLE_NAME_GLOBAL_ADMIN);
    expect(globalPerms.customRoles[0]?.tableRoles[0]?.allowAddRecord).toBe(false);
    expect(globalPerms.customRoles[0]?.tableRoles[0]?.allowDeleteRecord).toBe(false);

    // DM shortcut restricted strictly to feishu.jsonc globalAdmins
    const adminShortcut = await engine.provisioner.getGlobalConfigDmShortcut(
      "ou_global_admin_1",
    );
    expect(adminShortcut.allowed).toBe(true);
    if (adminShortcut.allowed) {
      expect(adminShortcut.appToken).toBe(globalBinding!.appToken);
    }

    const nonAdminShortcut = await engine.provisioner.getGlobalConfigDmShortcut(
      "ou_owner_1",
    );
    expect(nonAdminShortcut.allowed).toBe(false);

    // Per-project isolated 2-sheet Project Control Bases
    const orderBinding = engine.provisioner.getProjectBinding("order-svc");
    const billingBinding = engine.provisioner.getProjectBinding("billing-svc");
    expect(orderBinding).not.toBeNull();
    expect(billingBinding).not.toBeNull();
    expect(orderBinding!.appToken).not.toBe(globalBinding!.appToken);
    expect(orderBinding!.appToken).not.toBe(billingBinding!.appToken);

    // Project Config Table shares the EXACT same 6 symmetric columns and 4 pinned rows
    const orderProjFields = await api.listFields(
      orderBinding!.appToken,
      orderBinding!.projectConfigTableId,
    );
    expect(orderProjFields.map((f) => [f.fieldName, f.type])).toEqual(
      globalFields.map((f) => [f.fieldName, f.type]),
    );

    const orderProjRows = await api.listRecords(
      orderBinding!.appToken,
      orderBinding!.projectConfigTableId,
    );
    expect(orderProjRows).toHaveLength(4);
    expect(orderProjRows.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);
    // order-svc only overrides development.coder.thinkingLevel = "high"; all other cells are blank
    expect(orderProjRows[2]!.fields).toEqual({
      [CONFIG_TABLE_FIELDS.role]: "coder",
      [CONFIG_TABLE_FIELDS.providerOrHarness]: "",
      [CONFIG_TABLE_FIELDS.model]: "",
      [CONFIG_TABLE_FIELDS.thinkingLevel]: "high",
      [CONFIG_TABLE_FIELDS.permission]: "",
      [CONFIG_TABLE_FIELDS.extra]: "",
    });

    // billing-svc has no projects/billing-svc/config.jsonc file yet -> 4 blank override rows without creating disk file
    expect(store.hasProjectOverrideConfig("billing-svc")).toBe(false);
    const billingProjRows = await api.listRecords(
      billingBinding!.appToken,
      billingBinding!.projectConfigTableId,
    );
    expect(billingProjRows.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);
    for (const row of billingProjRows) {
      expect(row.fields[CONFIG_TABLE_FIELDS.providerOrHarness]).toBe("");
      expect(row.fields[CONFIG_TABLE_FIELDS.model]).toBe("");
    }

    // Changes Flow Table has compact Text Coder & Reviewer columns
    const changesFlowFields = await api.listFields(
      orderBinding!.appToken,
      orderBinding!.changesFlowTableId,
    );
    expect(
      changesFlowFields.find((f) => f.fieldName === CHANGES_FLOW_FIELDS.coder)?.type,
    ).toBe(BitableFieldType.Text);
    expect(
      changesFlowFields.find((f) => f.fieldName === CHANGES_FLOW_FIELDS.reviewer)?.type,
    ).toBe(BitableFieldType.Text);

    // Zero target-repo pollution
    expect(fs.readdirSync(repoOrderPath)).toEqual([]);
    expect(fs.readdirSync(repoBillingPath)).toEqual([]);
  });

  it("rejects cross-project and global Base token collisions", async () => {
    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // Attempt to point billing-svc at order-svc's controlBaseToken
    store.writeProjectConfig({
      ...store.readProjectConfig("billing-svc"),
      controlBaseToken: orderBinding.appToken,
    });

    const freshEngine = new BitableSyncEngine({ store, api });
    await expect(freshEngine.reconcileAll()).rejects.toThrow(
      /Cross-project Base collision/,
    );
  });

  it("protects all 4 pinned role rows against deletion, renaming, duplication, and 5th-row addition on BOTH SpecOvO Global Config and Project Config Table", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // 1. Delete `subagent` row in SpecOvO Global Config -> rejected & restored
    const globalRecords1 = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    const globalSubagentRec = globalRecords1[1]!;
    api.simulateUserUiDeleteRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalSubagentRec.recordId,
    });
    const delGlobalRes = await engine.handleInboundEvent({
      action: "record_deleted",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalSubagentRec.recordId,
      operatorId: "ou_global_admin_1",
    });
    expect(delGlobalRes.status).toBe("rejected_pinned_row");
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");
    const globalAfterDel = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    expect(globalAfterDel.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);

    // 2. Rename `reviewer` row in Project Config Table -> rejected & restored
    const projRecords1 = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    const projReviewerRec = projRecords1[3]!;
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projReviewerRec.recordId,
      fields: { [CONFIG_TABLE_FIELDS.role]: "security-auditor" },
    });
    const renameProjRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projReviewerRec.recordId,
      operatorId: "ou_owner_1",
      fields: { [CONFIG_TABLE_FIELDS.role]: "security-auditor" },
    });
    expect(renameProjRes.status).toBe("rejected_pinned_row");
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");
    const projAfterRename = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    expect(projAfterRename.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);

    // 3. Delete `subagent` row in Project Config Table -> rejected & restored
    const projSubagentRec = projAfterRename[1]!;
    api.simulateUserUiDeleteRow({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projSubagentRec.recordId,
    });
    const delProjRes = await engine.handleInboundEvent({
      action: "record_deleted",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projSubagentRec.recordId,
      operatorId: "ou_owner_1",
    });
    expect(delProjRes.status).toBe("rejected_pinned_row");
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");
    const projAfterDel = await api.listRecords(
      orderBinding.appToken,
      orderBinding.projectConfigTableId,
    );
    expect(projAfterDel.map((r) => r.fields[CONFIG_TABLE_FIELDS.role])).toEqual([
      ...PINNED_CONFIG_ROLES,
    ]);

    // 4. Attempt adding a 5th row in SpecOvO Global Config -> rejected & deleted
    const fifthRec = api.simulateUserUiCreateRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      fields: {
        [CONFIG_TABLE_FIELDS.role]: "extra-preset",
        [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi",
      },
    });
    const addFifthRes = await engine.handleInboundEvent({
      action: "record_created",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: fifthRec.recordId,
      operatorId: "ou_global_admin_1",
      fields: fifthRec.fields,
    });
    expect(addFifthRes.status).toBe("rejected_pinned_row");
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");
    expect(
      await api.listRecords(
        globalBinding.appToken,
        globalBinding.globalAgentConfigTableId,
      ),
    ).toHaveLength(4);
  });

  it("provisions Dual-Lock Layer-1 Feishu Base role rules and refreshes permissions on group role changes without touching config.jsonc", async () => {
    const orderOverridePath = store.paths.projectOverrideConfigPath("order-svc");
    const orderOverrideWithComment = `// preserve comment across role sync
{
  "$schema": "../../schemas/config.schema.json",
  "development": { "coder": { "harness": "pi" } }
}
`;
    fs.writeFileSync(orderOverridePath, orderOverrideWithComment, "utf8");

    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    const initialPerms = api.inspectAppPermissions(orderBinding.appToken);
    expect(initialPerms.isAdvancedPermission).toBe(true);
    expect(initialPerms.publicLinkSharingClosed).toBe(true);

    const maintainerRole = initialPerms.customRoles.find(
      (r) => r.roleName === ROLE_NAME_PROJECT_MAINTAINER,
    )!;
    const memberRole = initialPerms.customRoles.find(
      (r) => r.roleName === ROLE_NAME_PROJECT_MEMBER,
    )!;

    expect(maintainerRole.memberOpenIds).toEqual(["ou_owner_1", "ou_manager_1"]);
    expect(memberRole.memberOpenIds).toEqual([
      "ou_member_alice",
      "ou_member_bob",
    ]);

    // Project Config Table: Maintainer edit (2), Member read-only (1), neither can add/delete pinned rows
    const maintProjCfgRule = maintainerRole.tableRoles.find(
      (tr) => tr.tableName === PROJECT_CONFIG_TABLE_NAME,
    )!;
    const memProjCfgRule = memberRole.tableRoles.find(
      (tr) => tr.tableName === PROJECT_CONFIG_TABLE_NAME,
    )!;
    expect(maintProjCfgRule.tablePerm).toBe(2);
    expect(maintProjCfgRule.allowAddRecord).toBe(false);
    expect(maintProjCfgRule.allowDeleteRecord).toBe(false);
    expect(memProjCfgRule.tablePerm).toBe(1);
    expect(memProjCfgRule.allowAddRecord).toBe(false);
    expect(memProjCfgRule.allowDeleteRecord).toBe(false);

    // Changes Flow Table: Member restricted to own-row `Abandon / Close`
    const memFlowRule = memberRole.tableRoles.find(
      (tr) => tr.tableName === CHANGES_FLOW_TABLE_NAME,
    )!;
    expect(memFlowRule.recordRule?.conditions[0]?.fieldName).toBe(
      CHANGES_FLOW_FIELDS.requester,
    );
    expect(memFlowRule.recordRule?.conditions[0]?.matchCurrentUser).toBe(true);
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.abandonOrClose]).toBe(2);
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.approvalAction]).toBe(1);
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.coder]).toBe(1);
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.reviewer]).toBe(1);
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.oneClickRevert]).toBe(1);

    // Promote `ou_member_alice` to Group Admin (`chat_managers`)
    await engine.handleGroupRoleChanged("order-svc", {
      maintainers: ["ou_owner_1", "ou_manager_1", "ou_member_alice"],
      members: ["ou_owner_1", "ou_manager_1", "ou_member_alice", "ou_member_bob"],
    });

    const refreshedPerms = api.inspectAppPermissions(orderBinding.appToken);
    const refreshedMaintainers = refreshedPerms.customRoles.find(
      (r) => r.roleName === ROLE_NAME_PROJECT_MAINTAINER,
    )!;
    const refreshedMembers = refreshedPerms.customRoles.find(
      (r) => r.roleName === ROLE_NAME_PROJECT_MEMBER,
    )!;

    expect(refreshedMaintainers.memberOpenIds).toContain("ou_member_alice");
    expect(refreshedMembers.memberOpenIds).toEqual(["ou_member_bob"]);
    expect(store.readProjectConfig("order-svc").maintainers).toContain(
      "ou_member_alice",
    );
    // Comment in projects/order-svc/config.jsonc remained completely untouched!
    expect(fs.readFileSync(orderOverridePath, "utf8")).toBe(orderOverrideWithComment);
  });

  it("enforces Dual-Lock Layer-2 operator checks across Global Config, Project Config Table, and Changes Flow Table", async () => {
    const lifecycleActions: Array<{ slug: string; action: string; operatorId: string }> = [];
    engine = new BitableSyncEngine({
      store,
      api,
      notifier: (note) => {
        notifications.push(note);
      },
      callbacks: {
        onTaskLifecycleAction: (payload) => {
          lifecycleActions.push({
            slug: payload.taskSlug,
            action: payload.action,
            operatorId: payload.operatorId,
          });
        },
      },
    });
    await engine.reconcileAll();

    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // 1. Project Maintainer (not in feishu.jsonc globalAdmins) tries to edit SpecOvO Global Config -> denied & reverted
    const globalCoderRec = (
      await api.listRecords(
        globalBinding.appToken,
        globalBinding.globalAgentConfigTableId,
      )
    )[2]!;
    api.simulateUserUiEdit({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalCoderRec.recordId,
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi" },
    });
    const nonGlobalAdminRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: globalCoderRec.recordId,
      operatorId: "ou_owner_1",
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi" },
    });
    expect(nonGlobalAdminRes.status).toBe("rejected_permission");
    expect(store.readGlobalConfig().development?.coder?.harness).toBe("claude");

    // 2. Regular Member Alice tries to edit Project Config Table -> denied & reverted
    const projCoderRec = (
      await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      )
    )[2]!;
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projCoderRec.recordId,
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi" },
    });
    const projCfgRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projCoderRec.recordId,
      operatorId: "ou_member_alice",
      fields: { [CONFIG_TABLE_FIELDS.providerOrHarness]: "pi" },
    });
    expect(projCfgRes.status).toBe("rejected_permission");
    expect(store.readProjectOverrideConfig("order-svc")).toBeUndefined();

    // 3. Regular Member Alice tries to self-approve her own task or edit Coder override -> denied & reverted
    const flowRecords = await api.listRecords(
      orderBinding.appToken,
      orderBinding.changesFlowTableId,
    );
    const aliceRec = flowRecords.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "add-csv-export",
    )!;
    const bobRec = flowRecords.find(
      (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === "fix-tax-rounding",
    )!;

    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: aliceRec.recordId,
      fields: { [CHANGES_FLOW_FIELDS.approvalAction]: "Approve" },
    });
    const selfApproveRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: aliceRec.recordId,
      operatorId: "ou_member_alice",
      fields: { [CHANGES_FLOW_FIELDS.approvalAction]: "Approve" },
    });
    expect(selfApproveRes.status).toBe("rejected_permission");
    expect(
      store.readTaskState("order-svc", "add-csv-export").approvalState.gate1?.status,
    ).toBe("pending");

    // 4. Regular Member Alice tries to abandon Bob's row -> denied & reverted
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      fields: { [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close" },
    });
    const crossRowRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      operatorId: "ou_member_alice",
      fields: { [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close" },
    });
    expect(crossRowRes.status).toBe("rejected_permission");
    expect(store.readTaskState("order-svc", "fix-tax-rounding").stage).toBe("coding");

    // 5. Regular Member Bob abandons HIS OWN task row -> permitted!
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      fields: { [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close" },
    });
    const ownAbandonRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      operatorId: "ou_member_bob",
      fields: { [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close" },
    });
    expect(ownAbandonRes.status).toBe("applied");
    expect(store.readTaskState("order-svc", "fix-tax-rounding").stage).toBe(
      "abandoned",
    );
    expect(lifecycleActions).toEqual([
      {
        slug: "fix-tax-rounding",
        action: "abandon_and_close",
        operatorId: "ou_member_bob",
      },
    ]);
  });

  it("maps LarkSdkBitableApiClient operations cleanly onto the single global @larksuiteoapi/node-sdk Client", async () => {
    const mockSdkClient = {
      bitable: {
        app: {
          create: vi.fn().mockResolvedValue({
            code: 0,
            data: {
              app: {
                app_token: "bascn_sdk_1",
                name: "Test",
                url: "https://feishu.cn/base/bascn_sdk_1",
                is_advanced: false,
              },
            },
          }),
          get: vi.fn().mockResolvedValue({
            code: 0,
            data: {
              app: { app_token: "bascn_sdk_1", name: "Test", is_advanced: true },
            },
          }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTable: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi
            .fn()
            .mockResolvedValue({ code: 0, data: { table_id: "tbl_sdk_1" } }),
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTableField: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi
            .fn()
            .mockResolvedValue({ code: 0, data: { field: { field_id: "fld_1" } } }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTableRecord: {
          list: vi
            .fn()
            .mockResolvedValue({ code: 0, data: { items: [], has_more: false } }),
          create: vi.fn().mockResolvedValue({
            code: 0,
            data: { record: { record_id: "rec_1", fields: { Role: "coder" } } },
          }),
          update: vi.fn().mockResolvedValue({
            code: 0,
            data: { record: { record_id: "rec_1", fields: { Role: "coder" } } },
          }),
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appRole: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi
            .fn()
            .mockResolvedValue({ code: 0, data: { role: { role_id: "rol_1" } } }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appRoleMember: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          batchCreate: vi.fn().mockResolvedValue({ code: 0 }),
          batchDelete: vi.fn().mockResolvedValue({ code: 0 }),
        },
      },
      drive: {
        permissionPublic: {
          patch: vi.fn().mockResolvedValue({ code: 0 }),
        },
        permissionMember: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi.fn().mockResolvedValue({ code: 0 }),
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
        file: {
          subscribe: vi.fn().mockResolvedValue({ code: 0 }),
        },
      },
    };

    const sdkAdapter = new LarkSdkBitableApiClient(mockSdkClient as any);
    const created = await sdkAdapter.createApp({ name: "SpecOvO Global Config" });
    expect(created.appToken).toBe("bascn_sdk_1");

    await sdkAdapter.setAdvancedPermission("bascn_sdk_1", true);
    expect(mockSdkClient.bitable.app.update).toHaveBeenCalledWith({
      path: { app_token: "bascn_sdk_1" },
      data: { is_advanced: true },
    });

    await sdkAdapter.disablePublicLinkSharing("bascn_sdk_1");
    expect(mockSdkClient.drive.permissionPublic.patch).toHaveBeenCalledWith({
      path: { token: "bascn_sdk_1" },
      params: { type: "bitable" },
      data: { external_access: false, link_share_entity: "closed" },
    });

    await sdkAdapter.syncCustomRoles("bascn_sdk_1", [
      {
        roleName: ROLE_NAME_PROJECT_MAINTAINER,
        memberOpenIds: ["ou_maint_1"],
        tableRoles: [
          {
            tableName: PROJECT_CONFIG_TABLE_NAME,
            tablePerm: 2,
            allowAddRecord: false,
            allowDeleteRecord: false,
          },
        ],
      },
    ]);
    expect(mockSdkClient.bitable.appRole.create).toHaveBeenCalledTimes(1);
    expect(mockSdkClient.bitable.appRoleMember.batchCreate).toHaveBeenCalledWith({
      path: { app_token: "bascn_sdk_1", role_id: "rol_1" },
      data: { member_list: [{ type: "open_id", id: "ou_maint_1" }] },
    });

    await sdkAdapter.subscribeFileEvents("bascn_sdk_1");
    expect(mockSdkClient.drive.file.subscribe).toHaveBeenCalledWith({
      path: { file_token: "bascn_sdk_1" },
      params: { file_type: "bitable" },
    });

    // Preserves bot appid owner entry (never deleting member_type === "appid"), uses page_size <= 30,
    // and degrades gracefully when Free/Standard Feishu tenants return code 1254304 on custom roles.
    mockSdkClient.drive.permissionMember.list.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          { member_id: "cli_bot_self", member_type: "appid", perm: "full_access" },
          { member_id: "ou_stale_user", member_type: "openid", perm: "edit" },
        ],
      },
    });
    await sdkAdapter.syncCollaborators("bascn_sdk_1", [
      { memberId: "ou_maint_1", memberType: "openid", perm: "full_access" },
    ]);
    expect(mockSdkClient.drive.permissionMember.delete).toHaveBeenCalledTimes(1);
    expect(mockSdkClient.drive.permissionMember.delete).toHaveBeenCalledWith({
      path: { token: "bascn_sdk_1", member_id: "ou_stale_user" },
      params: { type: "bitable", member_type: "openid" },
    });

    expect(mockSdkClient.bitable.appRole.list).toHaveBeenCalledWith({
      path: { app_token: "bascn_sdk_1" },
      params: { page_size: 30 },
    });

    mockSdkClient.bitable.appRole.create.mockRejectedValueOnce({
      response: {
        status: 403,
        data: { code: 1254304, msg: "Only Available For Business and Enterprise Editions" },
      },
    });
    await expect(
      sdkAdapter.syncCustomRoles("bascn_sdk_1", [
        {
          roleName: ROLE_NAME_PROJECT_MAINTAINER,
          memberOpenIds: ["ou_maint_1"],
          tableRoles: [{ tableName: PROJECT_CONFIG_TABLE_NAME, tablePerm: 2 }],
        },
      ]),
    ).resolves.toBeUndefined();
  });
});

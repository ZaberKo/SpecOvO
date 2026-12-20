import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SpecovoStore,
  type GlobalConfig,
  type ProjectConfig,
  type TaskState,
} from "../../../src/storage/index.js";
import {
  BitableSyncEngine,
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  GLOBAL_AGENT_CONFIG_TABLE_NAME,
  GLOBAL_AGENT_FIELDS,
  InMemoryBitableApiClient,
  LarkSdkBitableApiClient,
  PINNED_ORCHESTRATOR_ID,
  PROJECT_CONFIG_FIELDS,
  PROJECT_CONFIG_TABLE_NAME,
  ROLE_NAME_GLOBAL_ADMIN,
  ROLE_NAME_PROJECT_MAINTAINER,
  ROLE_NAME_PROJECT_MEMBER,
  type BitableNotification,
} from "../../../src/feishu/bitable/index.js";

describe("Phase 6.1: 3-Tier Feishu Base Provisioning & Dual-Lock Role Permissions", () => {
  let tempRoot: string;
  let specovoHome: string;
  let repoOrderPath: string;
  let repoBillingPath: string;
  let store: SpecovoStore;
  let api: InMemoryBitableApiClient;
  let notifications: BitableNotification[];
  let engine: BitableSyncEngine;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "specovo-bitable-p61-"));
    specovoHome = path.join(tempRoot, "specovo-home");
    repoOrderPath = path.join(tempRoot, "repos", "order-svc");
    repoBillingPath = path.join(tempRoot, "repos", "billing-svc");
    fs.mkdirSync(repoOrderPath, { recursive: true });
    fs.mkdirSync(repoBillingPath, { recursive: true });

    store = new SpecovoStore({ homeDir: specovoHome });
    const seedGlobal: GlobalConfig = {
      globalAdmins: ["ou_global_admin_1", "ou_global_admin_2"],
      orchestrator: {
        provider: "anthropic",
        model: "claude-opus-4-6",
        apiKeyEnvVar: "ANTHROPIC_API_KEY",
        maxReworkRounds: 3,
        parameters: { effort: "high" },
      },
      agents: {
        cc: { cli: "claude", model: "claude-sonnet-4-6", args: ["--effort", "medium"] },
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
      maintainers: ["ou_owner_1", "ou_manager_1"],
      members: ["ou_owner_1", "ou_manager_1", "ou_member_alice", "ou_member_bob"],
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
      maintainers: ["ou_billing_owner"],
      members: ["ou_billing_owner", "ou_billing_member"],
      initialized: true,
      defaults: {
        coder: "cc-opus",
        reviewer: "agy",
      },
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

  it("provisions standalone single-sheet SpecOvO Global Config Base and isolated 2-sheet Project Control Bases with zero target-repo pollution", async () => {
    await engine.reconcileAll();

    const globalBinding = engine.provisioner.getGlobalBinding();
    expect(globalBinding).not.toBeNull();

    // Strictly 1 sheet in SpecOvO Global Config Base
    const globalTables = await api.listTables(globalBinding!.appToken);
    expect(globalTables).toHaveLength(1);
    expect(globalTables[0]!.name).toBe(GLOBAL_AGENT_CONFIG_TABLE_NAME);

    // Row 1 is pinned `orchestrator`; Rows 2..5 are CLI presets
    const globalRows = await api.listRecords(
      globalBinding!.appToken,
      globalBinding!.globalAgentConfigTableId,
    );
    expect(globalRows).toHaveLength(5);
    expect(globalRows[0]!.fields[GLOBAL_AGENT_FIELDS.presetId]).toBe(
      PINNED_ORCHESTRATOR_ID,
    );
    expect(globalRows[0]!.fields[GLOBAL_AGENT_FIELDS.engineOrProvider]).toBe(
      "anthropic",
    );
    expect(
      globalRows.slice(1).map((r) => r.fields[GLOBAL_AGENT_FIELDS.presetId]),
    ).toEqual(["cc", "cc-opus", "codex", "agy"]);

    // Global Base permissions restricted strictly to globalAdmins
    const globalPerms = api.inspectAppPermissions(globalBinding!.appToken);
    expect(globalPerms.isAdvancedPermission).toBe(true);
    expect(globalPerms.publicLinkSharingClosed).toBe(true);
    expect(globalPerms.collaborators.map((c) => c.memberId)).toEqual([
      "ou_global_admin_1",
      "ou_global_admin_2",
    ]);
    expect(globalPerms.customRoles[0]?.roleName).toBe(ROLE_NAME_GLOBAL_ADMIN);

    // DM menu / command shortcut restricted strictly to globalAdmins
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

    const orderTables = await api.listTables(orderBinding!.appToken);
    expect(orderTables.map((t) => t.name).sort()).toEqual(
      [CHANGES_FLOW_TABLE_NAME, PROJECT_CONFIG_TABLE_NAME].sort(),
    );

    const billingTables = await api.listTables(billingBinding!.appToken);
    expect(billingTables.map((t) => t.name).sort()).toEqual(
      [CHANGES_FLOW_TABLE_NAME, PROJECT_CONFIG_TABLE_NAME].sort(),
    );

    // Zero target-repo pollution
    expect(fs.readdirSync(repoOrderPath)).toEqual([]);
    expect(fs.readdirSync(repoBillingPath)).toEqual([]);
  });

  it("rejects cross-project mixed Base token configuration", async () => {
    await engine.reconcileAll();
    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;

    // Attempt to point billing-svc at order-svc's controlBaseToken
    const colliding = {
      ...store.readProjectConfig("billing-svc"),
      controlBaseToken: orderBinding.appToken,
    };
    store.writeProjectConfig(colliding);

    const freshProvisionerEngine = new BitableSyncEngine({ store, api });
    await expect(freshProvisionerEngine.reconcileAll()).rejects.toThrow(
      /Cross-project Base collision/,
    );
  });

  it("protects pinned row 1 (orchestrator) against deletion, renaming, or duplication and restores it immediately", async () => {
    await engine.reconcileAll();
    const globalBinding = engine.provisioner.getGlobalBinding()!;
    const beforeRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    const orchestratorRecord = beforeRecords[0]!;

    // 1. Attempt to rename row 1 `orchestrator` -> `my-orchestrator`
    api.simulateUserUiEdit({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: orchestratorRecord.recordId,
      fields: {
        [GLOBAL_AGENT_FIELDS.presetId]: "my-orchestrator",
      },
    });

    const renameResult = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: orchestratorRecord.recordId,
      operatorId: "ou_global_admin_1",
      fields: {
        [GLOBAL_AGENT_FIELDS.presetId]: "my-orchestrator",
      },
    });

    expect(renameResult.status).toBe("rejected_pinned_row");
    expect(store.readGlobalConfig().orchestrator.model).toBe("claude-opus-4-6");

    const afterRenameRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    expect(afterRenameRecords[0]!.fields[GLOBAL_AGENT_FIELDS.presetId]).toBe(
      PINNED_ORCHESTRATOR_ID,
    );
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");

    // 2. Attempt to delete row 1 (`orchestrator`)
    api.simulateUserUiDeleteRow({
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: afterRenameRecords[0]!.recordId,
    });

    const deleteResult = await engine.handleInboundEvent({
      action: "record_deleted",
      appToken: globalBinding.appToken,
      tableId: globalBinding.globalAgentConfigTableId,
      recordId: afterRenameRecords[0]!.recordId,
      operatorId: "ou_global_admin_1",
    });

    expect(deleteResult.status).toBe("rejected_pinned_row");
    const afterDeleteRecords = await api.listRecords(
      globalBinding.appToken,
      globalBinding.globalAgentConfigTableId,
    );
    expect(afterDeleteRecords).toHaveLength(5);
    expect(afterDeleteRecords[0]!.fields[GLOBAL_AGENT_FIELDS.presetId]).toBe(
      PINNED_ORCHESTRATOR_ID,
    );
    expect(notifications.at(-1)?.kind).toBe("pinned_row_protected");
  });

  it("provisions Dual-Lock Layer-1 Feishu Base role rules and refreshes permissions when Feishu group roles change", async () => {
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

    // Project Config Table: Maintainer edit (2), Member read-only (1)
    const maintProjCfgRule = maintainerRole.tableRoles.find(
      (tr) => tr.tableName === PROJECT_CONFIG_TABLE_NAME,
    )!;
    const memProjCfgRule = memberRole.tableRoles.find(
      (tr) => tr.tableName === PROJECT_CONFIG_TABLE_NAME,
    )!;
    expect(maintProjCfgRule.tablePerm).toBe(2);
    expect(memProjCfgRule.tablePerm).toBe(1);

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
    expect(memFlowRule.fieldPerm?.[CHANGES_FLOW_FIELDS.oneClickRevert]).toBe(1);

    // Simulate Feishu group event promoting `ou_member_alice` to Group Admin (`chat_managers`)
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
  });

  it("enforces Dual-Lock Layer-2 backend TypeScript operator checks: reverts unauthorized Member approvals and cross-row edits while permitting own-row Pause/Cancel", async () => {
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

    const orderBinding = engine.provisioner.getProjectBinding("order-svc")!;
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

    // 1. Regular Member Alice tries to self-approve her own task in Bitable
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: aliceRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
      },
    });
    const selfApproveRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: aliceRec.recordId,
      operatorId: "ou_member_alice",
      fields: {
        [CHANGES_FLOW_FIELDS.approvalAction]: "Approve",
      },
    });

    expect(selfApproveRes.status).toBe("rejected_permission");
    expect(
      store.readTaskState("order-svc", "add-csv-export").approvalState.gate1?.status,
    ).toBe("pending");
    const revertedAliceRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === aliceRec.recordId)!;
    expect(revertedAliceRow.fields[CHANGES_FLOW_FIELDS.approvalAction]).toBe(
      "Pending",
    );
    expect(notifications.at(-1)?.kind).toBe("permission_denied");

    // 2. Regular Member Alice tries to abandon Bob's row
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close",
      },
    });
    const crossRowRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      operatorId: "ou_member_alice",
      fields: {
        [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close",
      },
    });

    expect(crossRowRes.status).toBe("rejected_permission");
    expect(store.readTaskState("order-svc", "fix-tax-rounding").stage).toBe(
      "coding",
    );
    const revertedBobRow = (
      await api.listRecords(orderBinding.appToken, orderBinding.changesFlowTableId)
    ).find((r) => r.recordId === bobRec.recordId)!;
    expect(revertedBobRow.fields[CHANGES_FLOW_FIELDS.abandonOrClose]).toBe("");

    // 3. Regular Member Alice tries to edit Project Config Table
    const projCfgRec = (
      await api.listRecords(
        orderBinding.appToken,
        orderBinding.projectConfigTableId,
      )
    )[0]!;
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projCfgRec.recordId,
      fields: {
        [PROJECT_CONFIG_FIELDS.defaultCoder]: "cc-opus",
      },
    });
    const projCfgRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.projectConfigTableId,
      recordId: projCfgRec.recordId,
      operatorId: "ou_member_alice",
      fields: {
        [PROJECT_CONFIG_FIELDS.defaultCoder]: "cc-opus",
      },
    });
    expect(projCfgRes.status).toBe("rejected_permission");
    expect(store.readProjectConfig("order-svc").defaults.coder).toBe("cc");

    // 4. Regular Member Bob abandons HIS OWN task row -> permitted!
    api.simulateUserUiEdit({
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      fields: {
        [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close",
      },
    });
    const ownAbandonRes = await engine.handleInboundEvent({
      action: "record_edited",
      appToken: orderBinding.appToken,
      tableId: orderBinding.changesFlowTableId,
      recordId: bobRec.recordId,
      operatorId: "ou_member_bob",
      fields: {
        [CHANGES_FLOW_FIELDS.abandonOrClose]: "Abandon & Close",
      },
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

  it("maps LarkSdkBitableApiClient operations cleanly onto @larksuiteoapi/node-sdk Client namespaces", async () => {
    const mockSdkClient = {
      bitable: {
        app: {
          create: vi.fn().mockResolvedValue({
            code: 0,
            data: { app: { app_token: "bascn_sdk_1", name: "Test", url: "https://feishu.cn/base/bascn_sdk_1", is_advanced: false } },
          }),
          get: vi.fn().mockResolvedValue({
            code: 0,
            data: { app: { app_token: "bascn_sdk_1", name: "Test", is_advanced: true } },
          }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTable: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi.fn().mockResolvedValue({ code: 0, data: { table_id: "tbl_sdk_1" } }),
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTableField: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi.fn().mockResolvedValue({ code: 0, data: { field: { field_id: "fld_1" } } }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appTableRecord: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [], has_more: false } }),
          create: vi.fn().mockResolvedValue({ code: 0, data: { record: { record_id: "rec_1", fields: { A: "1" } } } }),
          update: vi.fn().mockResolvedValue({ code: 0, data: { record: { record_id: "rec_1", fields: { A: "2" } } } }),
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
        appRole: {
          list: vi.fn().mockResolvedValue({ code: 0, data: { items: [] } }),
          create: vi.fn().mockResolvedValue({ code: 0, data: { role: { role_id: "rol_1" } } }),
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
        tableRoles: [{ tableName: PROJECT_CONFIG_TABLE_NAME, tablePerm: 2 }],
      },
    ]);
    expect(mockSdkClient.bitable.appRole.create).toHaveBeenCalledTimes(1);
    expect(mockSdkClient.bitable.appRoleMember.batchCreate).toHaveBeenCalledWith({
      path: { app_token: "bascn_sdk_1", role_id: "rol_1" },
      data: { member_list: [{ type: "open_id", id: "ou_maint_1" }] },
    });
  });
});

import type { SpecovoStore } from "../../storage/index.js";
import { resolveFeishuWebOrigin } from "../types.js";
import {
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  GLOBAL_AGENT_CONFIG_TABLE_NAME,
  GLOBAL_CONFIG_BASE_NAME,
  INHERIT_PROJECT_DEFAULT_OPTION,
  PROJECT_CONFIG_FIELDS,
  PROJECT_CONFIG_TABLE_NAME,
  PROJECT_CONTROL_BASE_PREFIX,
  buildChangesFlowFieldSchemas,
  buildGlobalAgentConfigFieldSchemas,
  buildProjectConfigFieldSchemas,
} from "./mappers.js";
import {
  applyGlobalBasePermissions,
  applyProjectBasePermissions,
  resolveGlobalConfigDmAccess,
} from "./permissions.js";
import { normalizeBitableStore } from "./store-adapter.js";
import type {
  BitableApiClient,
  BitableFieldSchema,
  BitableStateStore,
  GlobalBaseBinding,
  ProjectBaseBinding,
} from "./types.js";

export interface BitableProvisionerOptions {
  store: SpecovoStore | BitableStateStore;
  api: BitableApiClient;
  globalFolderToken?: string;
}

/**
 * Owns Task 6.1: Provisioning, schema synchronization, strict per-project Base isolation,
 * dropdown option propagation, and Dual-Lock Layer-1 Feishu Base permission synchronization
 * for Tier-1 `SpecOvO Global Config` and per-project 2-sheet `Project Control Base`s.
 */
export class BitableProvisioner {
  private readonly store: BitableStateStore;
  private readonly api: BitableApiClient;
  private readonly globalFolderToken?: string;

  private globalBinding: GlobalBaseBinding | null = null;
  private readonly projectBindings = new Map<string, ProjectBaseBinding>();

  constructor(options: BitableProvisionerOptions) {
    this.store = normalizeBitableStore(options.store);
    this.api = options.api;
    this.globalFolderToken = options.globalFolderToken;
  }

  public getGlobalBinding(): GlobalBaseBinding | null {
    return this.globalBinding ? { ...this.globalBinding } : null;
  }

  public getProjectBinding(projectId: string): ProjectBaseBinding | null {
    const found = this.projectBindings.get(projectId);
    return found ? { ...found } : null;
  }

  public listProjectBindings(): ProjectBaseBinding[] {
    return [...this.projectBindings.values()].map((binding) => ({ ...binding }));
  }

  /**
   * Resolves the Bot DM menu / command shortcut link for `SpecOvO Global Config` Base,
   * strictly enforcing `config.jsonc` `globalAdmins` authorization.
   */
  public async getGlobalConfigDmShortcut(operatorId: string | undefined): Promise<
    | { allowed: true; title: string; url: string; appToken: string }
    | { allowed: false; reason: string }
  > {
    const globalConfig = await this.store.readGlobalConfig();
    return resolveGlobalConfigDmAccess({
      operatorId,
      globalConfig,
      binding: this.globalBinding,
    });
  }

  private async resolveDefaultWebOrigin(): Promise<string> {
    try {
      const projectIds = await this.store.listProjectIds();
      for (const projectId of projectIds) {
        try {
          const project = await this.store.readProjectConfig(projectId);
          return resolveFeishuWebOrigin(project);
        } catch {
          // Skip invalid project configs.
        }
      }
    } catch {
      // Fall back to default Feishu origin.
    }
    return "https://feishu.cn";
  }

  /**
   * Provisions or attaches to the standalone single-sheet `SpecOvO Global Config` Base:
   * - Contains strictly 1 sheet (`Global Agent Config`).
   * - Restricted exclusively to `config.jsonc` `globalAdmins`.
   */
  public async ensureGlobalConfigBase(): Promise<GlobalBaseBinding> {
    const globalConfig = await this.store.readGlobalConfig();
    const defaultOrigin = await this.resolveDefaultWebOrigin();
    let appToken = globalConfig.globalConfigBaseToken;
    let appUrl = appToken ? `${defaultOrigin}/base/${appToken}` : "";

    if (appToken) {
      const existingApp = await this.api.getApp(appToken);
      if (existingApp) {
        appUrl = existingApp.url;
      } else {
        appToken = undefined;
      }
    }

    if (!appToken) {
      const createdApp = await this.api.createApp({
        name: GLOBAL_CONFIG_BASE_NAME,
        folderToken: this.globalFolderToken,
      });
      appToken = createdApp.appToken;
      appUrl = createdApp.url;
    }

    const desiredFields = buildGlobalAgentConfigFieldSchemas();
    const existingTables = await this.api.listTables(appToken);
    let targetTable = existingTables.find(
      (tbl) =>
        (globalConfig.globalConfigTableId &&
          tbl.tableId === globalConfig.globalConfigTableId) ||
        tbl.name === GLOBAL_AGENT_CONFIG_TABLE_NAME,
    );

    if (!targetTable) {
      targetTable = await this.api.createTable(appToken, {
        name: GLOBAL_AGENT_CONFIG_TABLE_NAME,
        fields: desiredFields,
      });
    } else {
      await this.reconcileTableFields(appToken, targetTable.tableId, desiredFields);
    }

    // Remove any extraneous default tables so `SpecOvO Global Config` has strictly 1 sheet.
    const tablesAfterCreate = await this.api.listTables(appToken);
    for (const tbl of tablesAfterCreate) {
      if (tbl.tableId !== targetTable.tableId) {
        await this.api.deleteTable(appToken, tbl.tableId);
      }
    }

    if (
      globalConfig.globalConfigBaseToken !== appToken ||
      globalConfig.globalConfigTableId !== targetTable.tableId
    ) {
      await this.store.writeGlobalConfig({
        ...globalConfig,
        globalConfigBaseToken: appToken,
        globalConfigTableId: targetTable.tableId,
      });
    }

    const binding: GlobalBaseBinding = {
      appToken,
      url: appUrl,
      globalAgentConfigTableId: targetTable.tableId,
    };
    this.globalBinding = binding;

    await applyGlobalBasePermissions(this.api, binding, globalConfig.globalAdmins);
    await this.trySubscribeFileEvents(appToken);
    return { ...binding };
  }

  private async trySubscribeFileEvents(appToken: string): Promise<void> {
    if (!this.api.subscribeFileEvents) {
      return;
    }
    try {
      await this.api.subscribeFileEvents(appToken);
    } catch {
      // Non-fatal on environments or plans where Drive file event subscriptions are pre-configured.
    }
  }

  /**
   * Provisions or attaches to an isolated 2-sheet `Project Control Base` for `projectId`:
   * - Sheet A: `Changes Flow Table`
   * - Sheet B: `Project Config Table`
   * - Guarantees zero cross-project mixed table sharing.
   * - Applies Dual-Lock Layer-1 Feishu Base permission rules for `Maintainer`s and `Member`s.
   */
  public async ensureProjectControlBase(projectId: string): Promise<ProjectBaseBinding> {
    const globalConfig = await this.store.readGlobalConfig();
    const project = await this.store.readProjectConfig(projectId);
    const agentKeys = Object.keys(globalConfig.agents);

    await this.assertIsolatedControlBaseToken(
      projectId,
      project.controlBaseToken,
      globalConfig.globalConfigBaseToken,
    );

    const projectOrigin = resolveFeishuWebOrigin(project);
    let appToken = project.controlBaseToken;
    let appUrl = appToken ? `${projectOrigin}/base/${appToken}` : "";

    if (appToken) {
      const existingApp = await this.api.getApp(appToken);
      if (existingApp) {
        appUrl = existingApp.url;
      } else {
        appToken = undefined;
      }
    }

    if (!appToken) {
      const createdApp = await this.api.createApp({
        name: `${PROJECT_CONTROL_BASE_PREFIX}${project.id}`,
        folderToken: project.cloudDocsRootToken,
      });
      appToken = createdApp.appToken;
      appUrl = createdApp.url;
      await this.assertIsolatedControlBaseToken(
        projectId,
        appToken,
        globalConfig.globalConfigBaseToken,
      );
    }

    const changesFlowFields = buildChangesFlowFieldSchemas(agentKeys);
    const projectConfigFields = buildProjectConfigFieldSchemas(agentKeys);

    const existingTables = await this.api.listTables(appToken);
    let changesFlowTable = existingTables.find(
      (tbl) =>
        (project.changesFlowTableId && tbl.tableId === project.changesFlowTableId) ||
        tbl.name === CHANGES_FLOW_TABLE_NAME,
    );
    if (!changesFlowTable) {
      changesFlowTable = await this.api.createTable(appToken, {
        name: CHANGES_FLOW_TABLE_NAME,
        fields: changesFlowFields,
      });
    } else {
      await this.reconcileTableFields(
        appToken,
        changesFlowTable.tableId,
        changesFlowFields,
      );
    }

    let projectConfigTable = existingTables.find(
      (tbl) =>
        (project.projectConfigTableId &&
          tbl.tableId === project.projectConfigTableId) ||
        tbl.name === PROJECT_CONFIG_TABLE_NAME,
    );
    if (!projectConfigTable) {
      projectConfigTable = await this.api.createTable(appToken, {
        name: PROJECT_CONFIG_TABLE_NAME,
        fields: projectConfigFields,
      });
    } else {
      await this.reconcileTableFields(
        appToken,
        projectConfigTable.tableId,
        projectConfigFields,
      );
    }

    // Remove default blank tables so the project Base has strictly 2 sheets.
    const allTables = await this.api.listTables(appToken);
    for (const tbl of allTables) {
      if (
        tbl.tableId !== changesFlowTable.tableId &&
        tbl.tableId !== projectConfigTable.tableId
      ) {
        await this.api.deleteTable(appToken, tbl.tableId);
      }
    }

    if (
      project.controlBaseToken !== appToken ||
      project.changesFlowTableId !== changesFlowTable.tableId ||
      project.projectConfigTableId !== projectConfigTable.tableId
    ) {
      await this.store.writeProjectConfig(projectId, {
        ...project,
        controlBaseToken: appToken,
        changesFlowTableId: changesFlowTable.tableId,
        projectConfigTableId: projectConfigTable.tableId,
      });
    }

    const binding: ProjectBaseBinding = {
      projectId,
      appToken,
      url: appUrl,
      changesFlowTableId: changesFlowTable.tableId,
      projectConfigTableId: projectConfigTable.tableId,
    };
    this.projectBindings.set(projectId, binding);

    await applyProjectBasePermissions(this.api, binding, project);
    await this.trySubscribeFileEvents(appToken);
    return { ...binding };
  }

  /**
   * Provisions both the standalone `SpecOvO Global Config` Base and every registered
   * project's isolated 2-sheet `Project Control Base`.
   */
  public async ensureAllBases(): Promise<{
    global: GlobalBaseBinding;
    projects: ProjectBaseBinding[];
  }> {
    const global = await this.ensureGlobalConfigBase();
    const projectIds = await this.store.listProjectIds();
    const projects: ProjectBaseBinding[] = [];
    for (const projectId of projectIds) {
      projects.push(await this.ensureProjectControlBase(projectId));
    }
    return { global, projects };
  }

  /**
   * Refreshes Feishu Base permission rules for `projectId` when Feishu group
   * owner/admin/member role change events fire (`owner_id` + `chat_managers` = `Maintainer`).
   */
  public async refreshProjectPermissionsOnRoleChange(
    projectId: string,
    updatedRoles?: { maintainers: string[]; members: string[] },
  ): Promise<void> {
    let project = await this.store.readProjectConfig(projectId);
    if (updatedRoles) {
      project = {
        ...project,
        maintainers: [...new Set(updatedRoles.maintainers)],
        members: [...new Set(updatedRoles.members)],
      };
      await this.store.writeProjectConfig(projectId, project);
    }

    let binding = this.projectBindings.get(projectId);
    if (!binding) {
      binding = await this.ensureProjectControlBase(projectId);
    } else {
      await applyProjectBasePermissions(this.api, binding, project);
    }
  }

  /**
   * Refreshes `SpecOvO Global Config` Base permissions whenever `config.jsonc` `globalAdmins` changes.
   */
  public async refreshGlobalBasePermissions(): Promise<void> {
    const globalConfig = await this.store.readGlobalConfig();
    if (!this.globalBinding) {
      await this.ensureGlobalConfigBase();
      return;
    }
    await applyGlobalBasePermissions(
      this.api,
      this.globalBinding,
      globalConfig.globalAdmins,
    );
  }

  /**
   * Propagates Tier-1 `config.jsonc` `agents` preset keys into single-select dropdown options
   * for `Default Coder`/`Default Reviewer` (`Project Config Table`) and `Coder`/`Reviewer`
   * (`Changes Flow Table`) across every provisioned `Project Control Base`.
   */
  public async propagateAgentPresetDropdowns(
    agentPresetKeys: readonly string[],
  ): Promise<void> {
    const projectPresetOptions = [...agentPresetKeys].map((name) => ({ name }));
    const taskOverrideOptions = [
      { name: INHERIT_PROJECT_DEFAULT_OPTION },
      ...projectPresetOptions,
    ];

    for (const binding of this.projectBindings.values()) {
      await this.updateDropdownFieldOptions(
        binding.appToken,
        binding.projectConfigTableId,
        [PROJECT_CONFIG_FIELDS.defaultCoder, PROJECT_CONFIG_FIELDS.defaultReviewer],
        projectPresetOptions,
      );
      await this.updateDropdownFieldOptions(
        binding.appToken,
        binding.changesFlowTableId,
        [CHANGES_FLOW_FIELDS.coder, CHANGES_FLOW_FIELDS.reviewer],
        taskOverrideOptions,
      );
    }
  }

  private async updateDropdownFieldOptions(
    appToken: string,
    tableId: string,
    targetFieldNames: readonly string[],
    desiredOptions: Array<{ name: string }>,
  ): Promise<void> {
    const currentFields = await this.api.listFields(appToken, tableId);
    const desiredNamesKey = desiredOptions.map((opt) => opt.name).join("\0");

    for (const fieldName of targetFieldNames) {
      const existing = currentFields.find((fld) => fld.fieldName === fieldName);
      if (!existing?.fieldId) {
        continue;
      }
      const existingNamesKey = (existing.options ?? [])
        .map((opt) => opt.name)
        .join("\0");
      if (existingNamesKey === desiredNamesKey) {
        continue;
      }
      const existingOptionByName = new Map(
        (existing.options ?? []).map((opt) => [opt.name, opt]),
      );
      const mergedOptions = desiredOptions.map((opt) => {
        const prev = existingOptionByName.get(opt.name);
        return prev ? { ...prev, name: opt.name } : { name: opt.name };
      });
      await this.api.updateField(appToken, tableId, existing.fieldId, {
        ...existing,
        options: mergedOptions,
      });
    }
  }

  private async reconcileTableFields(
    appToken: string,
    tableId: string,
    desiredFields: readonly BitableFieldSchema[],
  ): Promise<void> {
    const existingFields = await this.api.listFields(appToken, tableId);
    const existingByName = new Map(
      existingFields.map((fld) => [fld.fieldName, fld]),
    );

    for (const desired of desiredFields) {
      const existing = existingByName.get(desired.fieldName);
      if (!existing) {
        await this.api.createField(appToken, tableId, desired);
        continue;
      }
      if (desired.options && existing.fieldId) {
        const currentNames = (existing.options ?? [])
          .map((opt) => opt.name)
          .join("\0");
        const desiredNames = desired.options.map((opt) => opt.name).join("\0");
        if (currentNames !== desiredNames) {
          await this.api.updateField(appToken, tableId, existing.fieldId, {
            ...existing,
            type: desired.type,
            options: desired.options,
          });
        }
      }
    }
  }

  private async assertIsolatedControlBaseToken(
    projectId: string,
    candidateToken: string | undefined,
    globalToken: string | undefined,
  ): Promise<void> {
    if (!candidateToken) {
      return;
    }
    if (globalToken && candidateToken === globalToken) {
      throw new Error(
        `Project "${projectId}" controlBaseToken "${candidateToken}" collides with globalConfigBaseToken; projects must have isolated Bases`,
      );
    }
    for (const [otherId, binding] of this.projectBindings.entries()) {
      if (otherId !== projectId && binding.appToken === candidateToken) {
        throw new Error(
          `Cross-project Base collision detected: project "${projectId}" cannot share controlBaseToken "${candidateToken}" with project "${otherId}"`,
        );
      }
    }
    const allProjectIds = await this.store.listProjectIds();
    for (const otherId of allProjectIds) {
      if (otherId === projectId) {
        continue;
      }
      const otherConfig = await this.store.readProjectConfig(otherId);
      if (otherConfig.controlBaseToken && otherConfig.controlBaseToken === candidateToken) {
        throw new Error(
          `Cross-project Base collision detected: project "${projectId}" cannot share controlBaseToken "${candidateToken}" with project "${otherId}"`,
        );
      }
    }
  }
}

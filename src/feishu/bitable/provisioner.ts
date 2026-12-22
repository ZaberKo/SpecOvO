import type { SpecovoStore } from "../../storage/index.js";
import { resolveFeishuWebOrigin } from "../types.js";
import {
  CHANGES_FLOW_TABLE_NAME,
  CONFIG_TABLE_FIELDS,
  GLOBAL_AGENT_CONFIG_TABLE_NAME,
  GLOBAL_CONFIG_BASE_NAME,
  LEGACY_GLOBAL_AGENT_CONFIG_TABLE_NAME,
  PROJECT_CONFIG_TABLE_NAME,
  PROJECT_CONTROL_BASE_PREFIX,
  buildChangesFlowFieldSchemas,
  buildModelSelectOptions,
  buildProjectConfigFieldSchemas,
  buildRoleConfigFieldSchemas,
  extractConfigActiveProvidersAndModels,
} from "./mappers.js";
import {
  applyGlobalBasePermissions,
  applyProjectBasePermissions,
  resolveGlobalConfigDmAccess,
} from "./permissions.js";
import { normalizeBitableStore } from "./store-adapter.js";
import {
  BitableFieldType,
  type BitableApiClient,
  type BitableConfig,
  type BitableFieldSchema,
  type BitableStateStore,
  type GlobalBaseBinding,
  type ProjectBaseBinding,
} from "./types.js";

export interface BitableProvisionerOptions {
  store: SpecovoStore | BitableStateStore;
  api: BitableApiClient;
  globalFolderToken?: string;
}

/**
 * Provisions and reconciles SpecOvO's Feishu Base surfaces using the single global Bot client:
 * 1. Standalone single-sheet `SpecOvO Global Config` Base (`globalAdmins`-only; token persisted
 *    exclusively in `~/.specovo/feishu.jsonc`, never touching `config.jsonc`).
 * 2. Isolated 2-sheet `Project Control Base` per project (`Changes Flow Table` + symmetric 4-row
 *    `Project Config Table`; tokens persisted exclusively in `projects/<id>/project.jsonc`,
 *    never touching `projects/<id>/config.jsonc`).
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
   * strictly enforcing `feishu.jsonc` `globalAdmins` authorization.
   */
  public async getGlobalConfigDmShortcut(operatorId: string | undefined): Promise<
    | { allowed: true; title: string; url: string; appToken: string }
    | { allowed: false; reason: string }
  > {
    const feishuConfig = await this.store.readFeishuConfig();
    return resolveGlobalConfigDmAccess({
      operatorId,
      feishuConfig,
      binding: this.globalBinding,
    });
  }

  /**
   * Provisions or attaches to the standalone single-sheet `SpecOvO Global Config` Base:
   * - Contains strictly 1 sheet (`Global Config`) with the 6 symmetric role columns.
   * - Restricted exclusively to `feishu.jsonc` `globalAdmins`.
   * - Persists `globalConfigBaseToken` and `globalConfigTableId` ONLY to `feishu.jsonc`.
   */
  public async ensureGlobalConfigBase(): Promise<GlobalBaseBinding> {
    const feishuConfig = await this.store.readFeishuConfig();
    const webOrigin = resolveFeishuWebOrigin(feishuConfig);
    let appToken = feishuConfig.globalConfigBaseToken;
    let appUrl = appToken ? `${webOrigin}/base/${appToken}` : "";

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

    const globalConfig = await this.store.readGlobalConfig();
    const { activeProviders, extraModels } = extractConfigActiveProvidersAndModels(globalConfig);
    const desiredFields = buildRoleConfigFieldSchemas({
      extraProviders: activeProviders,
      activeProviders,
      extraModels,
    });
    const existingTables = await this.api.listTables(appToken);
    let targetTable = existingTables.find(
      (tbl) =>
        (feishuConfig.globalConfigTableId &&
          tbl.tableId === feishuConfig.globalConfigTableId) ||
        tbl.name === GLOBAL_AGENT_CONFIG_TABLE_NAME ||
        tbl.name === LEGACY_GLOBAL_AGENT_CONFIG_TABLE_NAME,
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
      feishuConfig.globalConfigBaseToken !== appToken ||
      feishuConfig.globalConfigTableId !== targetTable.tableId
    ) {
      await this.store.writeFeishuConfig({
        ...feishuConfig,
        globalConfigBaseToken: appToken,
        globalConfigTableId: targetTable.tableId,
      });
    }

    const binding: GlobalBaseBinding = {
      appToken,
      url: appUrl,
      globalAgentConfigTableId: targetTable.tableId,
      globalConfigTableId: targetTable.tableId,
    };
    this.globalBinding = binding;

    await applyGlobalBasePermissions(this.api, binding, feishuConfig.globalAdmins);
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
   * - Sheet A: `Changes Flow Table` (compact Text `Coder` / `Reviewer` override columns)
   * - Sheet B: `Project Config Table` (symmetric 4-row role override table)
   * - Guarantees zero cross-project mixed table sharing.
   * - Persists tokens ONLY to `projects/<id>/project.jsonc`, leaving `projects/<id>/config.jsonc` untouched.
   * - Applies Dual-Lock Layer-1 Feishu Base permission rules for `Maintainer`s and `Member`s.
   */
  public async ensureProjectControlBase(projectId: string): Promise<ProjectBaseBinding> {
    const feishuConfig = await this.store.readFeishuConfig();
    const project = await this.store.readProjectConfig(projectId);

    await this.assertIsolatedControlBaseToken(
      projectId,
      project.controlBaseToken,
      feishuConfig.globalConfigBaseToken,
    );

    const webOrigin = resolveFeishuWebOrigin(feishuConfig);
    let appToken = project.controlBaseToken;
    let appUrl = appToken ? `${webOrigin}/base/${appToken}` : "";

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
        feishuConfig.globalConfigBaseToken,
      );
    }

    const globalConfig = await this.store.readGlobalConfig();
    const projectOverrideConfig = await this.store.readProjectOverrideConfig(projectId);
    const { activeProviders: activeProjectProviders, extraModels: projectExtraModels } =
      extractConfigActiveProvidersAndModels(projectOverrideConfig, globalConfig);
    const changesFlowFields = buildChangesFlowFieldSchemas();
    const projectConfigFields = buildProjectConfigFieldSchemas({
      extraProviders: activeProjectProviders,
      activeProviders: activeProjectProviders,
      extraModels: projectExtraModels,
    });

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
   * Writes ONLY to `projects/<id>/project.jsonc` when `updatedRoles` is supplied.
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

    const binding = this.projectBindings.get(projectId);
    if (!binding) {
      await this.ensureProjectControlBase(projectId);
    } else {
      await applyProjectBasePermissions(this.api, binding, project);
    }
  }

  /**
   * Refreshes `SpecOvO Global Config` Base permissions whenever `feishu.jsonc` `globalAdmins` changes.
   */
  public async refreshGlobalBasePermissions(): Promise<void> {
    const feishuConfig = await this.store.readFeishuConfig();
    if (!this.globalBinding) {
      await this.ensureGlobalConfigBase();
      return;
    }
    await applyGlobalBasePermissions(
      this.api,
      this.globalBinding,
      feishuConfig.globalAdmins,
    );
  }

  /**
   * Dynamically syncs the `Model` column's `SingleSelect` options on a Global or Project
   * Config Table to `"auto"` plus the `@earendil-works/pi-ai` models of the currently
   * active provider(s) and configured models, preserving existing Feishu option IDs so
   * selected cells remain intact while pruning models from no-longer-selected providers.
   */
  public async refreshConfigModelOptions(
    appToken: string,
    tableId: string,
    configs: ReadonlyArray<BitableConfig | undefined>,
  ): Promise<void> {
    const existingFields = await this.api.listFields(appToken, tableId);
    const modelField = existingFields.find(
      (fld) => fld.fieldName === CONFIG_TABLE_FIELDS.model,
    );
    if (!modelField?.fieldId) {
      return;
    }

    const { activeProviders, extraModels } = extractConfigActiveProvidersAndModels(...configs);
    const desiredNames = buildModelSelectOptions(activeProviders, extraModels);
    const existingOptions = modelField.options ?? [];
    const existingByName = new Map(existingOptions.map((opt) => [opt.name, opt]));

    const typeChanged = modelField.type !== BitableFieldType.SingleSelect;
    const desiredNameSet = new Set(desiredNames);
    const optionsChanged =
      typeChanged ||
      existingOptions.length !== desiredNames.length ||
      existingOptions.some((opt) => !desiredNameSet.has(opt.name)) ||
      desiredNames.some((name) => !existingByName.has(name));

    if (!optionsChanged) {
      return;
    }

    const nextOptions = desiredNames.map((name) => {
      const existingOpt = typeChanged ? undefined : existingByName.get(name);
      return existingOpt ? { ...existingOpt } : { name };
    });

    await this.api.updateField(appToken, tableId, modelField.fieldId, {
      fieldId: modelField.fieldId,
      fieldName: CONFIG_TABLE_FIELDS.model,
      type: BitableFieldType.SingleSelect,
      options: nextOptions,
    });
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
      if (existing.fieldId) {
        const typeChanged = existing.type !== desired.type;
        const existingOptions = existing.options ?? [];
        const desiredOptions = desired.options ?? [];
        const existingOptionNameSet = new Set(existingOptions.map((opt) => opt.name));
        const missingDesiredOptions = desiredOptions.filter(
          (opt) => !existingOptionNameSet.has(opt.name),
        );
        const optionsNeedUpdate =
          desired.options !== undefined &&
          (typeChanged || missingDesiredOptions.length > 0);

        if (typeChanged || optionsNeedUpdate) {
          const mergedOptions =
            desired.options !== undefined
              ? [
                  ...(typeChanged ? [] : existingOptions),
                  ...missingDesiredOptions.filter(
                    (opt) =>
                      typeChanged || !existingOptionNameSet.has(opt.name),
                  ),
                ]
              : undefined;

          await this.api.updateField(appToken, tableId, existing.fieldId, {
            fieldId: existing.fieldId,
            fieldName: desired.fieldName,
            type: desired.type,
            ...(mergedOptions
              ? {
                  options: typeChanged ? desiredOptions : mergedOptions,
                }
              : {}),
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

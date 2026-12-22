import { randomUUID } from "node:crypto";
import type * as lark from "@larksuiteoapi/node-sdk";
import {
  BitableFieldType,
  type BitableApiClient,
  type BitableAppMeta,
  type BitableCollaboratorEntry,
  type BitableCustomRoleSpec,
  type BitableFieldSchema,
  type BitableRecord,
  type BitableRecordFields,
  type BitableTableMeta,
} from "./types.js";

function isFeishuEnterpriseOnlyError(error: unknown): boolean {
  const err = error as {
    code?: unknown;
    response?: { data?: { code?: unknown; msg?: unknown } };
    message?: unknown;
  };
  const code = err?.response?.data?.code ?? err?.code;
  if (Number(code) === 1254304) {
    return true;
  }
  const msg = String(err?.response?.data?.msg ?? err?.message ?? "");
  return msg.includes("Only Available For Business and Enterprise Editions");
}

/**
 * Production Feishu OpenAPI adapter wrapping the single global `@larksuiteoapi/node-sdk`
 * `Client` (`client.bitable.*` and `client.drive.*`) for Base provisioning, schema sync,
 * record CRUD, and Dual-Lock Layer-1 custom role/collaborator permissions.
 */
export class LarkSdkBitableApiClient implements BitableApiClient {
  private readonly client: lark.Client;
  private readonly webOrigin: string;
  private advancedRolesUnsupported = false;
  private readonly tableFieldsCache = new Map<string, Map<string, BitableFieldSchema>>();

  constructor(client: lark.Client, options?: { webOrigin?: string }) {
    this.client = client;
    this.webOrigin = (options?.webOrigin ?? "https://feishu.cn").replace(/\/+$/, "");
  }

  public async createApp(params: {
    name: string;
    folderToken?: string;
  }): Promise<BitableAppMeta> {
    const res = await this.client.bitable.app.create({
      data: {
        name: params.name,
        ...(params.folderToken ? { folder_token: params.folderToken } : {}),
      },
    });
    const app = res.data?.app;
    if (!app?.app_token) {
      throw new Error(`Feishu Bitable createApp failed (code=${String(res.code ?? "unknown")})`);
    }
    return {
      appToken: app.app_token,
      name: app.name ?? params.name,
      url: app.url ?? `${this.webOrigin}/base/${app.app_token}`,
      isAdvancedPermission: false,
    };
  }

  public async getApp(appToken: string): Promise<BitableAppMeta | null> {
    const res = await this.client.bitable.app.get({
      path: { app_token: appToken },
    });
    const app = res.data?.app;
    if (!app?.app_token) {
      return null;
    }
    return {
      appToken: app.app_token,
      name: app.name ?? "",
      url: `${this.webOrigin}/base/${app.app_token}`,
      isAdvancedPermission: Boolean(app.is_advanced),
    };
  }

  public async setAdvancedPermission(appToken: string, enabled: boolean): Promise<void> {
    if (this.advancedRolesUnsupported) {
      return;
    }
    try {
      await this.client.bitable.app.update({
        path: { app_token: appToken },
        data: { is_advanced: enabled },
      });
    } catch (error) {
      if (isFeishuEnterpriseOnlyError(error)) {
        this.advancedRolesUnsupported = true;
        return;
      }
      throw error;
    }
  }

  public async disablePublicLinkSharing(appToken: string): Promise<void> {
    await this.client.drive.permissionPublic.patch({
      path: { token: appToken },
      params: { type: "bitable" },
      data: {
        external_access: false,
        link_share_entity: "closed",
      },
    });
  }

  public async listTables(appToken: string): Promise<BitableTableMeta[]> {
    const res = await this.client.bitable.appTable.list({
      path: { app_token: appToken },
      params: { page_size: 100 },
    });
    const items = res.data?.items ?? [];
    return items
      .filter((item): item is NonNullable<typeof item> & { table_id: string } =>
        Boolean(item?.table_id),
      )
      .map((item) => ({
        tableId: item.table_id,
        name: item.name ?? "",
        revision: item.revision,
      }));
  }

  public async createTable(
    appToken: string,
    params: { name: string; fields: BitableFieldSchema[] },
  ): Promise<BitableTableMeta> {
    const res = await this.client.bitable.appTable.create({
      path: { app_token: appToken },
      data: {
        table: {
          name: params.name,
          fields: params.fields.map((field) => ({
            field_name: field.fieldName,
            type: field.type as number,
            ...(field.options
              ? {
                  property: {
                    options: field.options.map((opt) => ({
                      name: opt.name,
                      ...(opt.color !== undefined ? { color: opt.color } : {}),
                    })),
                  },
                }
              : {}),
          })),
        },
      },
    });
    const tableId = res.data?.table_id;
    if (!tableId) {
      throw new Error(
        `Feishu Bitable createTable("${params.name}") failed (code=${String(res.code ?? "unknown")})`,
      );
    }
    return {
      tableId,
      name: params.name,
    };
  }

  public async deleteTable(appToken: string, tableId: string): Promise<void> {
    await this.client.bitable.appTable.delete({
      path: { app_token: appToken, table_id: tableId },
    });
    this.tableFieldsCache.delete(`${appToken}:${tableId}`);
  }

  public async listFields(appToken: string, tableId: string): Promise<BitableFieldSchema[]> {
    const res = await this.client.bitable.appTableField.list({
      path: { app_token: appToken, table_id: tableId },
      params: { page_size: 100 },
    });
    const items = res.data?.items ?? [];
    const mapped = items
      .filter((item): item is NonNullable<typeof item> & { field_name: string; type: number } =>
        Boolean(item?.field_name && typeof item.type === "number"),
      )
      .map((item) => {
        const rawOptions = (
          item.property as { options?: Array<{ id?: string; name?: string; color?: number }> } | undefined
        )?.options;
        return {
          fieldId: item.field_id,
          fieldName: item.field_name,
          type: item.type as BitableFieldType,
          ...(Array.isArray(rawOptions)
            ? {
                options: rawOptions
                  .filter((opt): opt is { id?: string; name: string; color?: number } =>
                    typeof opt?.name === "string",
                  )
                  .map((opt) => ({
                    ...(opt.id ? { id: opt.id } : {}),
                    name: opt.name,
                    ...(opt.color !== undefined ? { color: opt.color } : {}),
                  })),
              }
            : {}),
        };
      });
    this.cacheTableFields(appToken, tableId, mapped);
    return mapped;
  }

  public async createField(
    appToken: string,
    tableId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema> {
    const res = await this.client.bitable.appTableField.create({
      path: { app_token: appToken, table_id: tableId },
      data: {
        field_name: field.fieldName,
        type: field.type as number,
        ...(field.options
          ? {
              property: {
                options: field.options.map((opt) => ({
                  name: opt.name,
                  ...(opt.color !== undefined ? { color: opt.color } : {}),
                })),
              },
            }
          : {}),
      },
    });
    const created = res.data?.field;
    const result: BitableFieldSchema = {
      ...field,
      fieldId: created?.field_id ?? field.fieldId,
    };
    this.tableFieldsCache.delete(`${appToken}:${tableId}`);
    return result;
  }

  public async updateField(
    appToken: string,
    tableId: string,
    fieldId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema> {
    await this.client.bitable.appTableField.update({
      path: { app_token: appToken, table_id: tableId, field_id: fieldId },
      data: {
        field_name: field.fieldName,
        type: field.type as number,
        ...(field.options
          ? {
              property: {
                options: field.options.map((opt) => ({
                  ...(opt.id ? { id: opt.id } : {}),
                  name: opt.name,
                  ...(opt.color !== undefined ? { color: opt.color } : {}),
                })),
              },
            }
          : {}),
      },
    });
    this.tableFieldsCache.delete(`${appToken}:${tableId}`);
    return {
      ...field,
      fieldId,
    };
  }

  private cacheTableFields(
    appToken: string,
    tableId: string,
    fields: readonly BitableFieldSchema[],
  ): Map<string, BitableFieldSchema> {
    const byName = new Map<string, BitableFieldSchema>();
    for (const fld of fields) {
      byName.set(fld.fieldName, fld);
    }
    this.tableFieldsCache.set(`${appToken}:${tableId}`, byName);
    return byName;
  }

  private async getTableFieldsByName(
    appToken: string,
    tableId: string,
  ): Promise<Map<string, BitableFieldSchema>> {
    const cacheKey = `${appToken}:${tableId}`;
    const cached = this.tableFieldsCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    await this.listFields(appToken, tableId);
    return this.tableFieldsCache.get(cacheKey) ?? new Map();
  }

  /**
   * Normalizes record cells for Feishu Bitable OpenAPI `SingleSelect` constraints:
   * - Empty `SingleSelect` cells are omitted on `createRecord` and sent as `null` on `updateRecord`
   *   (Feishu rejects `""` for `SingleSelect` fields).
   * - Non-empty `SingleSelect` values not yet registered in the column's options (for example,
   *   a custom OpenAI-compatible provider configured locally in `config.jsonc`) are appended
   *   via `updateField` while preserving existing Feishu option IDs before writing the row.
   */
  private async prepareFieldsForWrite(
    appToken: string,
    tableId: string,
    fields: BitableRecordFields,
    mode: "create" | "update",
  ): Promise<Record<string, unknown>> {
    const fieldMap = await this.getTableFieldsByName(appToken, tableId);
    const prepared: Record<string, unknown> = {};

    for (const [fieldName, rawValue] of Object.entries(fields)) {
      const schema = fieldMap.get(fieldName);
      if (schema?.type === BitableFieldType.SingleSelect) {
        if (rawValue === null || rawValue === undefined || rawValue === "") {
          if (mode === "update") {
            prepared[fieldName] = null;
          }
          continue;
        }
        if (typeof rawValue === "string") {
          const trimmed = rawValue.trim();
          if (trimmed.length === 0) {
            if (mode === "update") {
              prepared[fieldName] = null;
            }
            continue;
          }
          const existingOptions = schema.options ?? [];
          if (
            schema.fieldId &&
            !existingOptions.some((opt) => opt.name === trimmed)
          ) {
            const nextOptions = [...existingOptions, { name: trimmed }];
            await this.updateField(appToken, tableId, schema.fieldId, {
              ...schema,
              options: nextOptions,
            });
            await this.listFields(appToken, tableId);
          }
          prepared[fieldName] = trimmed;
          continue;
        }
      }
      prepared[fieldName] = rawValue;
    }

    return prepared;
  }

  public async listRecords(appToken: string, tableId: string): Promise<BitableRecord[]> {
    const records: BitableRecord[] = [];
    let pageToken: string | undefined;

    do {
      const res = await this.client.bitable.appTableRecord.list({
        path: { app_token: appToken, table_id: tableId },
        params: {
          page_size: 500,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      for (const item of res.data?.items ?? []) {
        if (item?.record_id) {
          records.push({
            recordId: item.record_id,
            fields: (item.fields ?? {}) as BitableRecordFields,
          });
        }
      }
      pageToken = res.data?.has_more ? res.data.page_token : undefined;
    } while (pageToken);

    return records;
  }

  public async createRecord(
    appToken: string,
    tableId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    const normalizedFields = await this.prepareFieldsForWrite(
      appToken,
      tableId,
      fields,
      "create",
    );
    const res = await this.client.bitable.appTableRecord.create({
      path: { app_token: appToken, table_id: tableId },
      data: {
        fields: normalizedFields as Record<string, any>,
      },
    });
    const recordId = res.data?.record?.record_id;
    if (!recordId) {
      throw new Error(
        `Feishu Bitable createRecord failed (code=${String(res.code ?? "unknown")})`,
      );
    }
    return {
      recordId,
      fields: (res.data?.record?.fields ?? fields) as BitableRecordFields,
    };
  }

  public async updateRecord(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    const normalizedFields = await this.prepareFieldsForWrite(
      appToken,
      tableId,
      fields,
      "update",
    );
    const res = await this.client.bitable.appTableRecord.update({
      path: { app_token: appToken, table_id: tableId, record_id: recordId },
      data: {
        fields: normalizedFields as Record<string, any>,
      },
    });
    return {
      recordId: res.data?.record?.record_id ?? recordId,
      fields: (res.data?.record?.fields ?? fields) as BitableRecordFields,
    };
  }

  public async deleteRecord(
    appToken: string,
    tableId: string,
    recordId: string,
  ): Promise<void> {
    await this.client.bitable.appTableRecord.delete({
      path: { app_token: appToken, table_id: tableId, record_id: recordId },
    });
  }

  public async syncCollaborators(
    appToken: string,
    collaborators: BitableCollaboratorEntry[],
  ): Promise<void> {
    const existingRes = await this.client.drive.permissionMember.list({
      path: { token: appToken },
      params: { type: "bitable" },
    });
    const desiredMap = new Map(collaborators.map((entry) => [entry.memberId, entry]));
    const existingItems = existingRes.data?.items ?? [];

    for (const existing of existingItems) {
      const memberId = existing.member_id;
      const rawMemberType = String(existing.member_type ?? "openid");
      if (!memberId || (rawMemberType !== "openid" && rawMemberType !== "userid")) {
        // Never remove non-user principals such as the Bot's own `appid` owner entry.
        continue;
      }
      const memberType = rawMemberType as "openid" | "userid";
      const rawPerm = String(existing.perm ?? "");
      if (!desiredMap.has(memberId) && rawPerm !== "full_access_owner") {
        await this.client.drive.permissionMember.delete({
          path: { token: appToken, member_id: memberId },
          params: { type: "bitable", member_type: memberType },
        });
      }
    }

    for (const entry of collaborators) {
      await this.client.drive.permissionMember.create({
        path: { token: appToken },
        params: { type: "bitable", need_notification: false },
        data: {
          member_type: entry.memberType,
          member_id: entry.memberId,
          perm: entry.perm,
        },
      });
    }
  }

  public async syncCustomRoles(
    appToken: string,
    roles: BitableCustomRoleSpec[],
  ): Promise<void> {
    if (this.advancedRolesUnsupported) {
      return;
    }
    try {
      await this.syncCustomRolesInternal(appToken, roles);
    } catch (error) {
      if (isFeishuEnterpriseOnlyError(error)) {
        this.advancedRolesUnsupported = true;
        return;
      }
      throw error;
    }
  }

  private async syncCustomRolesInternal(
    appToken: string,
    roles: BitableCustomRoleSpec[],
  ): Promise<void> {
    const existingByName = new Map<string, string>();
    let rolePageToken: string | undefined;
    do {
      const existingRes = await this.client.bitable.appRole.list({
        path: { app_token: appToken },
        params: {
          page_size: 30,
          ...(rolePageToken ? { page_token: rolePageToken } : {}),
        },
      });
      for (const item of existingRes.data?.items ?? []) {
        if (item?.role_name && item.role_id) {
          existingByName.set(item.role_name, item.role_id);
        }
      }
      rolePageToken = existingRes.data?.has_more ? existingRes.data.page_token : undefined;
    } while (rolePageToken);

    for (const role of roles) {
      const tableRolesPayload = role.tableRoles.map((tr) => ({
        table_name: tr.tableName,
        ...(tr.tableId ? { table_id: tr.tableId } : {}),
        table_perm: tr.tablePerm,
        ...(tr.allowAddRecord !== undefined ? { allow_add_record: tr.allowAddRecord } : {}),
        ...(tr.allowDeleteRecord !== undefined
          ? { allow_delete_record: tr.allowDeleteRecord }
          : {}),
        ...(tr.recordRule
          ? {
              rec_rule: {
                conjunction: tr.recordRule.conjunction,
                conditions: tr.recordRule.conditions.map((cond) => ({
                  field_name: cond.fieldName,
                  operator: cond.operator,
                  ...(cond.values ? { value: cond.values } : {}),
                })),
              },
            }
          : {}),
        ...(tr.fieldPerm ? { field_perm: tr.fieldPerm } : {}),
      }));

      let roleId = existingByName.get(role.roleName);
      if (roleId) {
        await this.client.bitable.appRole.update({
          path: { app_token: appToken, role_id: roleId },
          data: {
            role_name: role.roleName,
            table_roles: tableRolesPayload as any,
          },
        });
      } else {
        const created = await this.client.bitable.appRole.create({
          path: { app_token: appToken },
          data: {
            role_name: role.roleName,
            table_roles: tableRolesPayload as any,
          },
        });
        roleId = created.data?.role?.role_id;
      }

      if (!roleId) {
        continue;
      }

      const existingMembersRes = await this.client.bitable.appRoleMember.list({
        path: { app_token: appToken, role_id: roleId },
        params: { page_size: 100 },
      });
      const currentMemberIds = new Set<string>();
      for (const member of existingMembersRes.data?.items ?? []) {
        if (member?.open_id) {
          currentMemberIds.add(member.open_id);
        }
      }

      const desiredSet = new Set(role.memberOpenIds);
      const toRemove = [...currentMemberIds].filter((id) => !desiredSet.has(id));
      const toAdd = role.memberOpenIds.filter((id) => !currentMemberIds.has(id));

      if (toRemove.length > 0) {
        await this.client.bitable.appRoleMember.batchDelete({
          path: { app_token: appToken, role_id: roleId },
          data: {
            member_list: toRemove.map((id) => ({ type: "open_id" as const, id })),
          },
        });
      }

      if (toAdd.length > 0) {
        await this.client.bitable.appRoleMember.batchCreate({
          path: { app_token: appToken, role_id: roleId },
          data: {
            member_list: toAdd.map((id) => ({ type: "open_id" as const, id })),
          },
        });
      }
    }
  }

  public async subscribeFileEvents(appToken: string): Promise<void> {
    await this.client.drive.file.subscribe({
      path: { file_token: appToken },
      params: { file_type: "bitable" },
    });
  }
}

interface InMemoryTableState {
  meta: BitableTableMeta;
  fields: BitableFieldSchema[];
  records: BitableRecord[];
}

interface InMemoryAppState {
  meta: BitableAppMeta;
  publicLinkSharingClosed: boolean;
  collaborators: BitableCollaboratorEntry[];
  customRoles: BitableCustomRoleSpec[];
  tables: Map<string, InMemoryTableState>;
}

export interface OutboundMutationLogEntry {
  operation:
    | "createApp"
    | "createTable"
    | "deleteTable"
    | "createField"
    | "updateField"
    | "createRecord"
    | "updateRecord"
    | "deleteRecord"
    | "syncCollaborators"
    | "syncCustomRoles";
  appToken: string;
  tableId?: string;
  recordId?: string;
}

/**
 * Full-fidelity stateful in-memory `BitableApiClient` supporting real end-to-end
 * verification of Base provisioning, single/dual-sheet invariants, symmetric 4-row
 * role tables, Dual-Lock role updates, cell reversions, and simulated webhook echoes.
 */
export class InMemoryBitableApiClient implements BitableApiClient {
  private readonly apps = new Map<string, InMemoryAppState>();
  private revisionCounter = 1;
  public readonly mutationLog: OutboundMutationLogEntry[] = [];
  public readonly subscribedAppTokens = new Set<string>();
  private echoListener?: (event: {
    appToken: string;
    tableId: string;
    recordId: string;
    fields: BitableRecordFields;
    revision: number;
  }) => Promise<void> | void;

  /**
   * Optional hook simulating Feishu's asynchronous webhook echo whenever SpecOvO pushes
   * a `createRecord` or `updateRecord` outbound, used to verify zero echo-loop regressions.
   */
  public setOutboundWebhookEchoSimulator(
    listener:
      | ((event: {
          appToken: string;
          tableId: string;
          recordId: string;
          fields: BitableRecordFields;
          revision: number;
        }) => Promise<void> | void)
      | undefined,
  ): void {
    this.echoListener = listener;
  }

  private getAppOrThrow(appToken: string): InMemoryAppState {
    const app = this.apps.get(appToken);
    if (!app) {
      throw new Error(`Unknown Bitable appToken "${appToken}"`);
    }
    return app;
  }

  private getTableOrThrow(appToken: string, tableId: string): InMemoryTableState {
    const app = this.getAppOrThrow(appToken);
    const table = app.tables.get(tableId);
    if (!table) {
      throw new Error(`Unknown Bitable tableId "${tableId}" in app "${appToken}"`);
    }
    return table;
  }

  public async createApp(params: {
    name: string;
    folderToken?: string;
  }): Promise<BitableAppMeta> {
    const appToken = `bascn_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const meta: BitableAppMeta = {
      appToken,
      name: params.name,
      url: `https://feishu.cn/base/${appToken}`,
      isAdvancedPermission: false,
    };
    // Match real Feishu behavior: a newly created Base starts with 1 default blank sheet
    const defaultTableId = `tbl_default_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const tables = new Map<string, InMemoryTableState>();
    tables.set(defaultTableId, {
      meta: { tableId: defaultTableId, name: "Table1", revision: 1 },
      fields: [],
      records: [],
    });

    this.apps.set(appToken, {
      meta,
      publicLinkSharingClosed: false,
      collaborators: [],
      customRoles: [],
      tables,
    });
    this.mutationLog.push({ operation: "createApp", appToken });
    return { ...meta };
  }

  public async getApp(appToken: string): Promise<BitableAppMeta | null> {
    const app = this.apps.get(appToken);
    return app ? { ...app.meta } : null;
  }

  public async setAdvancedPermission(appToken: string, enabled: boolean): Promise<void> {
    const app = this.getAppOrThrow(appToken);
    app.meta.isAdvancedPermission = enabled;
  }

  public async disablePublicLinkSharing(appToken: string): Promise<void> {
    const app = this.getAppOrThrow(appToken);
    app.publicLinkSharingClosed = true;
  }

  public async listTables(appToken: string): Promise<BitableTableMeta[]> {
    const app = this.getAppOrThrow(appToken);
    return [...app.tables.values()].map((tbl) => ({ ...tbl.meta }));
  }

  public async createTable(
    appToken: string,
    params: { name: string; fields: BitableFieldSchema[] },
  ): Promise<BitableTableMeta> {
    const app = this.getAppOrThrow(appToken);
    const tableId = `tbl_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const meta: BitableTableMeta = {
      tableId,
      name: params.name,
      revision: 1,
    };
    const fields = params.fields.map((field) => ({
      ...field,
      fieldId: field.fieldId ?? `fld_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      ...(field.options ? { options: field.options.map((opt) => ({ ...opt })) } : {}),
    }));
    app.tables.set(tableId, {
      meta,
      fields,
      records: [],
    });
    this.mutationLog.push({ operation: "createTable", appToken, tableId });
    return { ...meta };
  }

  public async deleteTable(appToken: string, tableId: string): Promise<void> {
    const app = this.getAppOrThrow(appToken);
    app.tables.delete(tableId);
    this.mutationLog.push({ operation: "deleteTable", appToken, tableId });
  }

  public async listFields(appToken: string, tableId: string): Promise<BitableFieldSchema[]> {
    const table = this.getTableOrThrow(appToken, tableId);
    return table.fields.map((field) => ({
      ...field,
      ...(field.options ? { options: field.options.map((opt) => ({ ...opt })) } : {}),
    }));
  }

  public async createField(
    appToken: string,
    tableId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema> {
    const table = this.getTableOrThrow(appToken, tableId);
    const created: BitableFieldSchema = {
      ...field,
      fieldId: field.fieldId ?? `fld_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      ...(field.options ? { options: field.options.map((opt) => ({ ...opt })) } : {}),
    };
    table.fields.push(created);
    this.mutationLog.push({ operation: "createField", appToken, tableId });
    return { ...created };
  }

  public async updateField(
    appToken: string,
    tableId: string,
    fieldId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema> {
    const table = this.getTableOrThrow(appToken, tableId);
    const index = table.fields.findIndex((item) => item.fieldId === fieldId);
    if (index === -1) {
      throw new Error(`Unknown fieldId "${fieldId}" in table "${tableId}"`);
    }
    const updated: BitableFieldSchema = {
      ...field,
      fieldId,
      ...(field.options ? { options: field.options.map((opt) => ({ ...opt })) } : {}),
    };
    table.fields[index] = updated;
    this.mutationLog.push({ operation: "updateField", appToken, tableId });
    return { ...updated };
  }

  public async listRecords(appToken: string, tableId: string): Promise<BitableRecord[]> {
    const table = this.getTableOrThrow(appToken, tableId);
    return table.records.map((rec) => ({
      recordId: rec.recordId,
      fields: { ...rec.fields },
      revision: rec.revision,
    }));
  }

  public async createRecord(
    appToken: string,
    tableId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    const table = this.getTableOrThrow(appToken, tableId);
    this.revisionCounter += 1;
    const record: BitableRecord = {
      recordId: `rec_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      fields: { ...fields },
      revision: this.revisionCounter,
    };
    table.records.push(record);
    this.mutationLog.push({
      operation: "createRecord",
      appToken,
      tableId,
      recordId: record.recordId,
    });
    if (this.echoListener) {
      await this.echoListener({
        appToken,
        tableId,
        recordId: record.recordId,
        fields: { ...record.fields },
        revision: record.revision ?? this.revisionCounter,
      });
    }
    return {
      recordId: record.recordId,
      fields: { ...record.fields },
      revision: record.revision,
    };
  }

  public async updateRecord(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    const table = this.getTableOrThrow(appToken, tableId);
    const existing = table.records.find((item) => item.recordId === recordId);
    if (!existing) {
      throw new Error(`Unknown recordId "${recordId}" in table "${tableId}"`);
    }
    this.revisionCounter += 1;
    existing.fields = { ...existing.fields, ...fields };
    existing.revision = this.revisionCounter;
    this.mutationLog.push({
      operation: "updateRecord",
      appToken,
      tableId,
      recordId,
    });
    if (this.echoListener) {
      await this.echoListener({
        appToken,
        tableId,
        recordId,
        fields: { ...existing.fields },
        revision: existing.revision,
      });
    }
    return {
      recordId: existing.recordId,
      fields: { ...existing.fields },
      revision: existing.revision,
    };
  }

  public async deleteRecord(
    appToken: string,
    tableId: string,
    recordId: string,
  ): Promise<void> {
    const table = this.getTableOrThrow(appToken, tableId);
    table.records = table.records.filter((item) => item.recordId !== recordId);
    this.mutationLog.push({
      operation: "deleteRecord",
      appToken,
      tableId,
      recordId,
    });
  }

  public async syncCollaborators(
    appToken: string,
    collaborators: BitableCollaboratorEntry[],
  ): Promise<void> {
    const app = this.getAppOrThrow(appToken);
    app.collaborators = collaborators.map((item) => ({ ...item }));
    this.mutationLog.push({ operation: "syncCollaborators", appToken });
  }

  public async syncCustomRoles(
    appToken: string,
    roles: BitableCustomRoleSpec[],
  ): Promise<void> {
    const app = this.getAppOrThrow(appToken);
    app.customRoles = structuredClone(roles);
    this.mutationLog.push({ operation: "syncCustomRoles", appToken });
  }

  public async subscribeFileEvents(appToken: string): Promise<void> {
    this.getAppOrThrow(appToken);
    this.subscribedAppTokens.add(appToken);
  }

  /**
   * Test inspection helper returning current permission state for an app.
   */
  public inspectAppPermissions(appToken: string): {
    isAdvancedPermission: boolean;
    publicLinkSharingClosed: boolean;
    collaborators: BitableCollaboratorEntry[];
    customRoles: BitableCustomRoleSpec[];
  } {
    const app = this.getAppOrThrow(appToken);
    return {
      isAdvancedPermission: app.meta.isAdvancedPermission,
      publicLinkSharingClosed: app.publicLinkSharingClosed,
      collaborators: structuredClone(app.collaborators),
      customRoles: structuredClone(app.customRoles),
    };
  }

  /**
   * Simulates a direct user edit inside the Feishu Base web/mobile UI (mutating remote state
   * without triggering outbound echo listener) so inbound event handlers can be tested
   * against real remote record divergence and cell reversion.
   */
  public simulateUserUiEdit(params: {
    appToken: string;
    tableId: string;
    recordId: string;
    fields: BitableRecordFields;
  }): BitableRecord {
    const table = this.getTableOrThrow(params.appToken, params.tableId);
    const existing = table.records.find((item) => item.recordId === params.recordId);
    if (!existing) {
      throw new Error(`Unknown recordId "${params.recordId}"`);
    }
    this.revisionCounter += 1;
    existing.fields = { ...existing.fields, ...params.fields };
    existing.revision = this.revisionCounter;
    return {
      recordId: existing.recordId,
      fields: { ...existing.fields },
      revision: existing.revision,
    };
  }

  public simulateUserUiCreateRow(params: {
    appToken: string;
    tableId: string;
    fields: BitableRecordFields;
    atIndex?: number;
  }): BitableRecord {
    const table = this.getTableOrThrow(params.appToken, params.tableId);
    this.revisionCounter += 1;
    const record: BitableRecord = {
      recordId: `rec_user_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      fields: { ...params.fields },
      revision: this.revisionCounter,
    };
    if (params.atIndex !== undefined && params.atIndex >= 0 && params.atIndex <= table.records.length) {
      table.records.splice(params.atIndex, 0, record);
    } else {
      table.records.push(record);
    }
    return {
      recordId: record.recordId,
      fields: { ...record.fields },
      revision: record.revision,
    };
  }

  public simulateUserUiDeleteRow(params: {
    appToken: string;
    tableId: string;
    recordId: string;
  }): void {
    const table = this.getTableOrThrow(params.appToken, params.tableId);
    table.records = table.records.filter((item) => item.recordId !== params.recordId);
  }
}

import {
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  GLOBAL_AGENT_CONFIG_TABLE_NAME,
  PROJECT_CONFIG_TABLE_NAME,
} from "./mappers.js";
import type {
  BitableApiClient,
  BitableCollaboratorEntry,
  BitableCustomRoleSpec,
  BitableFeishuConfig,
  BitableProjectConfig,
  BitableTaskState,
  GlobalBaseBinding,
  ProjectBaseBinding,
} from "./types.js";

export const ROLE_NAME_PROJECT_MAINTAINER = "Project Maintainer";
export const ROLE_NAME_PROJECT_MEMBER = "Project Member";
export const ROLE_NAME_GLOBAL_ADMIN = "Global Machine Admin";

export type OperatorVerificationResult =
  | {
      allowed: true;
      role: "global_admin" | "maintainer" | "member";
    }
  | {
      allowed: false;
      reason: string;
    };

function normalizeNonEmptyUserId(operatorId: string | undefined): string | null {
  if (typeof operatorId !== "string") {
    return null;
  }
  const trimmed = operatorId.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || /[\x00-\x20\x7f]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Lock 2 (Backend TypeScript): Fail-closed verification that `operatorId` is in
 * `feishu.jsonc` `globalAdmins` before allowing any `SpecOvO Global Config` mutation or DM access.
 */
export function verifyGlobalBaseOperator(
  operatorId: string | undefined,
  feishuConfigOrAdmins: Pick<BitableFeishuConfig, "globalAdmins"> | readonly string[],
): OperatorVerificationResult {
  const cleanId = normalizeNonEmptyUserId(operatorId);
  if (!cleanId) {
    return {
      allowed: false,
      reason: "Missing or malformed operator Feishu ID",
    };
  }
  const rawAdmins: readonly string[] =
    "globalAdmins" in feishuConfigOrAdmins
      ? feishuConfigOrAdmins.globalAdmins
      : feishuConfigOrAdmins;
  const adminSet = new Set(rawAdmins.map((id: string) => id.trim()));
  if (!adminSet.has(cleanId)) {
    return {
      allowed: false,
      reason: `Operator "${cleanId}" is not listed in feishu.jsonc globalAdmins`,
    };
  }
  return {
    allowed: true,
    role: "global_admin",
  };
}

/**
 * Resolves the Bot DM menu / command shortcut link for `SpecOvO Global Config` Base,
 * strictly restricting visibility and access to `feishu.jsonc` `globalAdmins`.
 */
export function resolveGlobalConfigDmAccess(params: {
  operatorId: string | undefined;
  feishuConfig: Pick<BitableFeishuConfig, "globalAdmins">;
  binding: GlobalBaseBinding | null;
}):
  | {
      allowed: true;
      title: string;
      url: string;
      appToken: string;
    }
  | {
      allowed: false;
      reason: string;
    } {
  const check = verifyGlobalBaseOperator(params.operatorId, params.feishuConfig);
  if (!check.allowed) {
    return {
      allowed: false,
      reason: "Access denied: SpecOvO Global Config Base is restricted to Global Machine Admins.",
    };
  }
  if (!params.binding) {
    return {
      allowed: false,
      reason: "SpecOvO Global Config Base has not been provisioned yet.",
    };
  }
  return {
    allowed: true,
    title: "SpecOvO Global Config",
    url: params.binding.url,
    appToken: params.binding.appToken,
  };
}

/**
 * Lock 2 (Backend TypeScript): Fail-closed verification that `operatorId` is a
 * `Project Maintainer` (`owner_id` + `chat_managers`) for `Project Config Table`.
 */
export function verifyProjectConfigOperator(
  operatorId: string | undefined,
  projectConfig: BitableProjectConfig,
): OperatorVerificationResult {
  const cleanId = normalizeNonEmptyUserId(operatorId);
  if (!cleanId) {
    return {
      allowed: false,
      reason: "Missing or malformed operator Feishu ID",
    };
  }
  const maintainerSet = new Set(projectConfig.maintainers.map((id) => id.trim()));
  if (!maintainerSet.has(cleanId)) {
    return {
      allowed: false,
      reason: `Operator "${cleanId}" is not a Project Maintainer of "${projectConfig.id}"`,
    };
  }
  return {
    allowed: true,
    role: "maintainer",
  };
}

/**
 * Lock 2 (Backend TypeScript): Fail-closed role classification for `Changes Flow Table` events.
 * - `Maintainer`: `owner_id` + `chat_managers` in `project.maintainers`
 * - `Member`: normal group member in `project.members` (further restricted to own-row `Abandon / Close`)
 * - Anyone else (or missing ID): denied immediately.
 */
export function verifyChangesFlowOperator(params: {
  operatorId: string | undefined;
  projectConfig: BitableProjectConfig;
  task?: BitableTaskState;
  changedFields?: readonly string[];
}): OperatorVerificationResult {
  const cleanId = normalizeNonEmptyUserId(params.operatorId);
  if (!cleanId) {
    return {
      allowed: false,
      reason: "Missing or malformed operator Feishu ID",
    };
  }

  const maintainerSet = new Set(params.projectConfig.maintainers.map((id) => id.trim()));
  if (maintainerSet.has(cleanId)) {
    return {
      allowed: true,
      role: "maintainer",
    };
  }

  const memberSet = new Set(params.projectConfig.members.map((id) => id.trim()));
  if (!memberSet.has(cleanId)) {
    return {
      allowed: false,
      reason: `Operator "${cleanId}" is neither a Maintainer nor a Member of project "${params.projectConfig.id}"`,
    };
  }

  if (params.task && params.task.requesterId !== cleanId) {
    return {
      allowed: false,
      reason: `Member "${cleanId}" cannot modify task "${params.task.slug}" owned by "${params.task.requesterId}"`,
    };
  }

  if (params.changedFields && params.changedFields.length > 0) {
    const disallowed = params.changedFields.filter(
      (field) => field !== CHANGES_FLOW_FIELDS.abandonOrClose,
    );
    if (disallowed.length > 0) {
      return {
        allowed: false,
        reason: `Member "${cleanId}" is restricted to own-row "${CHANGES_FLOW_FIELDS.abandonOrClose}" only (unauthorized fields: ${disallowed.join(", ")})`,
      };
    }
  }

  return {
    allowed: true,
    role: "member",
  };
}

/**
 * Builds the deterministic Feishu Base custom role specification for `SpecOvO Global Config`.
 * Enforces `allowAddRecord: false` and `allowDeleteRecord: false` to protect the 4 pinned role rows.
 */
export function buildGlobalBaseRoleSpecs(
  binding: GlobalBaseBinding,
  globalAdmins: readonly string[],
): {
  collaborators: BitableCollaboratorEntry[];
  roles: BitableCustomRoleSpec[];
} {
  const dedupedAdmins = [...new Set(globalAdmins.map((id) => id.trim()).filter(Boolean))];
  const collaborators: BitableCollaboratorEntry[] = dedupedAdmins.map((memberId) => ({
    memberId,
    memberType: "openid",
    perm: "full_access",
  }));

  const roles: BitableCustomRoleSpec[] = [
    {
      roleName: ROLE_NAME_GLOBAL_ADMIN,
      memberOpenIds: dedupedAdmins,
      tableRoles: [
        {
          tableName: GLOBAL_AGENT_CONFIG_TABLE_NAME,
          tableId: binding.globalAgentConfigTableId,
          tablePerm: 2,
          allowAddRecord: false,
          allowDeleteRecord: false,
        },
      ],
    },
  ];

  return { collaborators, roles };
}

/**
 * Builds the deterministic Feishu Base Dual-Lock Layer-1 permission rules for a project's
 * isolated 2-sheet `Project Control Base`:
 * - `Project Config Table`: 4 pinned role rows; edit for `Maintainer`s (`allowAddRecord: false`,
 *   `allowDeleteRecord: false`), read-only for `Member`s.
 * - `Changes Flow Table`: Readable by all group members; full edit for `Maintainer`s;
 *   `Member`s restricted strictly to editing `Abandon / Close` on rows where `Requester` matches their own ID.
 */
export function buildProjectBaseRoleSpecs(
  binding: ProjectBaseBinding,
  project: BitableProjectConfig,
): {
  collaborators: BitableCollaboratorEntry[];
  roles: BitableCustomRoleSpec[];
} {
  const maintainerIds = [...new Set(project.maintainers.map((id) => id.trim()).filter(Boolean))];
  const maintainerSet = new Set(maintainerIds);
  const pureMemberIds = [
    ...new Set(
      project.members
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && !maintainerSet.has(id)),
    ),
  ];

  const collaborators: BitableCollaboratorEntry[] = [
    ...maintainerIds.map(
      (memberId): BitableCollaboratorEntry => ({
        memberId,
        memberType: "openid",
        perm: "full_access",
      }),
    ),
    ...pureMemberIds.map(
      (memberId): BitableCollaboratorEntry => ({
        memberId,
        memberType: "openid",
        perm: "edit",
      }),
    ),
  ];

  const memberFieldPerm: Record<string, 1 | 2> = {};
  for (const fieldName of Object.values(CHANGES_FLOW_FIELDS)) {
    memberFieldPerm[fieldName] =
      fieldName === CHANGES_FLOW_FIELDS.abandonOrClose ? 2 : 1;
  }

  const roles: BitableCustomRoleSpec[] = [
    {
      roleName: ROLE_NAME_PROJECT_MAINTAINER,
      memberOpenIds: maintainerIds,
      tableRoles: [
        {
          tableName: PROJECT_CONFIG_TABLE_NAME,
          tableId: binding.projectConfigTableId,
          tablePerm: 2,
          allowAddRecord: false,
          allowDeleteRecord: false,
        },
        {
          tableName: CHANGES_FLOW_TABLE_NAME,
          tableId: binding.changesFlowTableId,
          tablePerm: 2,
          allowAddRecord: false,
          allowDeleteRecord: false,
        },
      ],
    },
    {
      roleName: ROLE_NAME_PROJECT_MEMBER,
      memberOpenIds: pureMemberIds,
      tableRoles: [
        {
          tableName: PROJECT_CONFIG_TABLE_NAME,
          tableId: binding.projectConfigTableId,
          tablePerm: 1,
          allowAddRecord: false,
          allowDeleteRecord: false,
        },
        {
          tableName: CHANGES_FLOW_TABLE_NAME,
          tableId: binding.changesFlowTableId,
          tablePerm: 2,
          allowAddRecord: false,
          allowDeleteRecord: false,
          recordRule: {
            conjunction: "and",
            conditions: [
              {
                fieldName: CHANGES_FLOW_FIELDS.requester,
                operator: "is",
                matchCurrentUser: true,
              },
            ],
          },
          fieldPerm: memberFieldPerm,
        },
      ],
    },
  ];

  return { collaborators, roles };
}

/**
 * Lock 1 (Feishu OpenAPI): Applies `globalAdmins`-only Base permissions on `SpecOvO Global Config`.
 */
export async function applyGlobalBasePermissions(
  api: BitableApiClient,
  binding: GlobalBaseBinding,
  globalAdmins: readonly string[],
): Promise<void> {
  await api.setAdvancedPermission(binding.appToken, true);
  await api.disablePublicLinkSharing(binding.appToken);
  const { collaborators, roles } = buildGlobalBaseRoleSpecs(binding, globalAdmins);
  await api.syncCollaborators(binding.appToken, collaborators);
  await api.syncCustomRoles(binding.appToken, roles);
}

/**
 * Lock 1 (Feishu OpenAPI): Applies `Maintainer` vs `Member` custom role & collaborator rules
 * on a project's `Project Control Base`. Invoked on initial Base provisioning and whenever
 * Feishu group owner/admin/member role change events fire.
 */
export async function applyProjectBasePermissions(
  api: BitableApiClient,
  binding: ProjectBaseBinding,
  project: BitableProjectConfig,
): Promise<void> {
  await api.setAdvancedPermission(binding.appToken, true);
  await api.disablePublicLinkSharing(binding.appToken);
  const { collaborators, roles } = buildProjectBaseRoleSpecs(binding, project);
  await api.syncCollaborators(binding.appToken, collaborators);
  await api.syncCustomRoles(binding.appToken, roles);
}

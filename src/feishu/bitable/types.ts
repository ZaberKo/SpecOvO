/**
 * Types and interfaces for SpecOvO's 3-tier Feishu Base (Bitable) control surfaces,
 * dual-lock role permission enforcement, and deterministic bidirectional `.jsonc` sync.
 *
 * Directly aligned with `src/storage/schemas.ts` (`FeishuConfig`, `Config`, `ProjectConfig`, `TaskState`).
 */

import type {
  CodingHarness,
  Config,
  DevelopmentPermission,
  DevelopmentRoleConfig,
  FeishuConfig,
  GateApprovalRecord,
  GateApprovalStatus,
  ProjectConfig,
  RiskTier,
  TaskApprovalState,
  TaskStage,
  TaskState,
  ThinkingLevel,
  WorkflowRoleConfig,
} from "../../storage/schemas.js";

export type PinnedConfigRole = "orchestrator" | "subagent" | "coder" | "reviewer";
export type AllowedCodingHarness = CodingHarness;
export type BitableThinkingLevel = ThinkingLevel;
export type BitableDevelopmentPermission = DevelopmentPermission;
export type BitableWorkflowRoleConfig = WorkflowRoleConfig;
export type BitableDevelopmentRoleConfig = DevelopmentRoleConfig;
export type BitableFeishuConfig = FeishuConfig;
export type BitableConfig = Config;
export type BitableGlobalConfig = Config;
export type BitableProjectOverrideConfig = Config;
export type BitableProjectConfig = ProjectConfig;
export type BitableTaskStage = TaskStage;
export type BitableRiskTier = RiskTier;
export type BitableGateKey = "gate1" | "gate2";
export type BitableGateApprovalStatus = GateApprovalStatus;
export type BitableGateApprovalRecord = GateApprovalRecord;
export type BitableTaskApprovalState = TaskApprovalState;
export type BitableTaskState = TaskState;

/**
 * Local `.jsonc` store adapter interface decoupled from Feishu transport so both
 * `SpecovoStore` (`src/storage`) and test harnesses plug in cleanly while keeping
 * machine-managed binding files (`feishu.jsonc`, `projects/<id>/project.jsonc`)
 * strictly separated from symmetric runtime config files (`config.jsonc`, `projects/<id>/config.jsonc`).
 */
export interface BitableStateStore {
  readonly specovoHome: string;
  readFeishuConfig(): Promise<BitableFeishuConfig> | BitableFeishuConfig;
  writeFeishuConfig(config: BitableFeishuConfig): Promise<void> | void;
  readGlobalConfig(): Promise<BitableConfig> | BitableConfig;
  writeGlobalConfig(config: BitableConfig): Promise<void> | void;
  readProjectOverrideConfig(
    projectId: string,
  ): Promise<BitableConfig | undefined> | BitableConfig | undefined;
  writeProjectOverrideConfig(
    projectId: string,
    config: BitableConfig,
  ): Promise<void> | void;
  listProjectIds(): Promise<string[]> | string[];
  readProjectConfig(
    projectId: string,
  ): Promise<BitableProjectConfig> | BitableProjectConfig;
  writeProjectConfig(
    projectId: string,
    config: BitableProjectConfig,
  ): Promise<void> | void;
  listTaskSlugs(projectId: string): Promise<string[]> | string[];
  readTaskState(
    projectId: string,
    slug: string,
  ): Promise<BitableTaskState> | BitableTaskState;
  writeTaskState(
    projectId: string,
    slug: string,
    task: BitableTaskState,
  ): Promise<void> | void;
}

/**
 * Feishu Bitable v1 field type numeric identifiers.
 */
export enum BitableFieldType {
  Text = 1,
  Number = 2,
  SingleSelect = 3,
  MultiSelect = 4,
  DateTime = 5,
  Checkbox = 7,
  User = 11,
  Url = 15,
}

export interface BitableFieldOption {
  id?: string;
  name: string;
  color?: number;
}

export interface BitableFieldSchema {
  fieldId?: string;
  fieldName: string;
  type: BitableFieldType;
  options?: BitableFieldOption[];
  description?: string;
}

export type BitableCellValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | { text: string; link: string }
  | Array<{ text?: string; link?: string; id?: string; name?: string }>;

export type BitableRecordFields = Record<string, BitableCellValue>;

export interface BitableRecord {
  recordId: string;
  fields: BitableRecordFields;
  revision?: number;
}

export interface BitableTableMeta {
  tableId: string;
  name: string;
  revision?: number;
}

export interface BitableAppMeta {
  appToken: string;
  name: string;
  url: string;
  isAdvancedPermission: boolean;
}

/**
 * Feishu Bitable custom role permission level:
 * 0 = no access, 1 = read-only, 2 = edit, 4 = manage.
 */
export type BitableTablePermLevel = 0 | 1 | 2 | 4;

export interface BitableRecordCondition {
  fieldName: string;
  operator: "is" | "contains";
  matchCurrentUser?: boolean;
  values?: string[];
}

export interface BitableTableRoleRule {
  tableName: string;
  tableId?: string;
  tablePerm: BitableTablePermLevel;
  allowAddRecord?: boolean;
  allowDeleteRecord?: boolean;
  recordRule?: {
    conjunction: "and" | "or";
    conditions: BitableRecordCondition[];
  };
  /**
   * Per-field permission overrides (`1` = read-only, `2` = editable).
   */
  fieldPerm?: Record<string, 1 | 2>;
}

export interface BitableCustomRoleSpec {
  roleId?: string;
  roleName: string;
  tableRoles: BitableTableRoleRule[];
  memberOpenIds: string[];
}

export interface BitableCollaboratorEntry {
  memberId: string;
  memberType: "openid" | "userid";
  perm: "view" | "edit" | "full_access";
}

/**
 * Abstracted Feishu Bitable & Drive Permission OpenAPI client backed by the single global Feishu Bot.
 */
export interface BitableApiClient {
  createApp(params: { name: string; folderToken?: string }): Promise<BitableAppMeta>;
  getApp(appToken: string): Promise<BitableAppMeta | null>;
  setAdvancedPermission(appToken: string, enabled: boolean): Promise<void>;
  disablePublicLinkSharing(appToken: string): Promise<void>;

  listTables(appToken: string): Promise<BitableTableMeta[]>;
  createTable(
    appToken: string,
    params: { name: string; fields: BitableFieldSchema[] },
  ): Promise<BitableTableMeta>;
  deleteTable(appToken: string, tableId: string): Promise<void>;

  listFields(appToken: string, tableId: string): Promise<BitableFieldSchema[]>;
  createField(
    appToken: string,
    tableId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema>;
  updateField(
    appToken: string,
    tableId: string,
    fieldId: string,
    field: BitableFieldSchema,
  ): Promise<BitableFieldSchema>;

  listRecords(appToken: string, tableId: string): Promise<BitableRecord[]>;
  createRecord(
    appToken: string,
    tableId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord>;
  updateRecord(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord>;
  deleteRecord(
    appToken: string,
    tableId: string,
    recordId: string,
  ): Promise<void>;

  syncCollaborators(
    appToken: string,
    collaborators: BitableCollaboratorEntry[],
  ): Promise<void>;
  syncCustomRoles(
    appToken: string,
    roles: BitableCustomRoleSpec[],
  ): Promise<void>;

  /**
   * Subscribes `appToken` via `drive.file.subscribe({ file_type: "bitable" })` so
   * `drive.file.bitable_record_changed_v1` events stream over the Bot's `WSClient`.
   */
  subscribeFileEvents?(appToken: string): Promise<void>;
}

export interface GlobalBaseBinding {
  appToken: string;
  url: string;
  globalAgentConfigTableId: string;
  globalConfigTableId: string;
}

export interface ProjectBaseBinding {
  projectId: string;
  appToken: string;
  url: string;
  changesFlowTableId: string;
  projectConfigTableId: string;
}

export type BitableInboundEventAction =
  | "record_edited"
  | "record_created"
  | "record_deleted"
  | "table_snapshot";

export interface BitableInboundEvent {
  eventId?: string;
  action: BitableInboundEventAction;
  appToken: string;
  tableId: string;
  recordId?: string;
  operatorId: string;
  fields?: BitableRecordFields;
  beforeFields?: BitableRecordFields;
  revision?: number;
  timestamp?: string;
}

export type BitableNotificationKind =
  | "permission_denied"
  | "pinned_row_protected"
  | "anti_rubber_stamp_prompt"
  | "validation_error"
  | "revert_conflict"
  | "revert_completed";

export interface BitableNotification {
  recipientId: string;
  kind: BitableNotificationKind;
  title: string;
  message: string;
  projectId?: string;
  taskSlug?: string;
  unconfirmedChecklistItems?: string[];
}

export type BitableNotifier = (
  notification: BitableNotification,
) => Promise<void> | void;

export interface ApprovalDecisionCallbackPayload {
  source: "bitable" | "dm_card";
  projectId: string;
  taskSlug: string;
  gate: BitableGateKey;
  operatorId: string;
  decision: "approved" | "changes_requested" | "rejected";
  remark: string;
  riskTier: BitableRiskTier;
  checkedDecisions: string[];
}

export interface TaskLifecycleCallbackPayload {
  source: "bitable";
  projectId: string;
  taskSlug: string;
  operatorId: string;
  action: "abandon_and_close";
}

export interface DriveBitableRecordChangedEvent {
  event_id?: string;
  file_type?: string;
  file_token?: string;
  table_id?: string;
  revision?: number;
  operator_id?: {
    union_id?: string;
    user_id?: string;
    open_id?: string;
  };
  action_list?: Array<{
    record_id: string;
    action: string;
    before_value?: Array<{ field_id: string; field_value?: string }>;
    after_value?: Array<{ field_id: string; field_value?: string }>;
  }>;
}

export interface PairedRevertRequest {
  projectId: string;
  taskSlug: string;
  operatorId: string;
  specCommitSha: string;
  codeCommitSha?: string;
}

export type PairedRevertResult =
  | {
      ok: true;
      revertSpecCommitSha?: string;
      revertCodeCommitSha?: string;
    }
  | {
      ok: false;
      reason: string;
    };

export interface BitableSyncCallbacks {
  onApprovalDecision?: (
    payload: ApprovalDecisionCallbackPayload,
  ) => Promise<void> | void;
  onTaskLifecycleAction?: (
    payload: TaskLifecycleCallbackPayload,
  ) => Promise<void> | void;
  onPairedRevertRequested?: (
    request: PairedRevertRequest,
  ) => Promise<PairedRevertResult> | PairedRevertResult;
  onGlobalConfigUpdated?: (
    config: BitableConfig,
  ) => Promise<void> | void;
  onProjectOverrideConfigUpdated?: (
    projectId: string,
    config: BitableConfig,
  ) => Promise<void> | void;
  onProjectConfigUpdated?: (
    projectId: string,
    config: BitableConfig,
  ) => Promise<void> | void;
}

export interface DmCardApprovalSyncInput {
  projectId: string;
  taskSlug: string;
  gate?: BitableGateKey;
  maintainerId: string;
  maintainerName?: string;
  decision: "approved" | "changes_requested" | "rejected";
  remark?: string;
  checkedDecisions?: string[];
}

export type InboundEventResultStatus =
  | "applied"
  | "suppressed_echo"
  | "rejected_permission"
  | "rejected_pinned_row"
  | "rejected_anti_rubber_stamp"
  | "rejected_validation"
  | "rejected_revert_failed"
  | "ignored_unknown_target";

export interface InboundEventResult {
  status: InboundEventResultStatus;
  reason?: string;
}

import assert from 'node:assert/strict';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import type { TLocalizedValidationError } from 'typebox/error';
import {
  SchemaValidationError,
  type SchemaValidationIssue,
} from './errors.js';
import { atomicWriteFile, atomicWriteFileSync } from './jsonc.js';
import type { SpecovoPaths } from './paths.js';
import { SAFE_IDENTIFIER_PATTERN } from './paths.js';
import { ENV_VAR_NAME_PATTERN } from './secrets.js';

export const SafeIdentifierSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: SAFE_IDENTIFIER_PATTERN.source,
});

export const EnvVarNameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: ENV_VAR_NAME_PATTERN.source,
});

export const THINKING_LEVEL_VALUES = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export const ThinkingLevelSchema = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
  Type.Literal('max'),
]);
export type ThinkingLevel = Static<typeof ThinkingLevelSchema>;

export const CODING_HARNESS_VALUES = [
  'claude',
  'codex',
  'agy',
  'pi',
] as const;

export const CodingHarnessSchema = Type.Union([
  Type.Literal('claude'),
  Type.Literal('codex'),
  Type.Literal('agy'),
  Type.Literal('pi'),
]);
export type CodingHarness = Static<typeof CodingHarnessSchema>;

export const DEVELOPMENT_PERMISSION_VALUES = [
  'auto',
  'ask',
  'bypass',
] as const;

export const DevelopmentPermissionSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('ask'),
  Type.Literal('bypass'),
]);
export type DevelopmentPermission = Static<typeof DevelopmentPermissionSchema>;

export const WorkflowParameterValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
]);

export const WorkflowStreamTransportSchema = Type.Union([
  Type.Literal('sse'),
  Type.Literal('websocket'),
  Type.Literal('websocket-cached'),
  Type.Literal('auto'),
]);
export type WorkflowStreamTransport = Static<typeof WorkflowStreamTransportSchema>;

export const WorkflowCacheRetentionSchema = Type.Union([
  Type.Literal('none'),
  Type.Literal('short'),
  Type.Literal('long'),
]);
export type WorkflowCacheRetention = Static<typeof WorkflowCacheRetentionSchema>;

export const WorkflowThinkingBudgetsSchema = Type.Object(
  {
    minimal: Type.Optional(Type.Integer({ minimum: 0 })),
    low: Type.Optional(Type.Integer({ minimum: 0 })),
    medium: Type.Optional(Type.Integer({ minimum: 0 })),
    high: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type WorkflowThinkingBudgets = Static<typeof WorkflowThinkingBudgetsSchema>;

export const WorkflowStreamDeferredWindowSchema = Type.Object(
  {
    window: Type.Optional(
      Type.Union([
        Type.Literal('15m'),
        Type.Literal('1h'),
        Type.Literal('24h'),
      ]),
    ),
  },
  { additionalProperties: false },
);

export const WorkflowStreamOptionsSchema = Type.Object(
  {
    transport: Type.Optional(WorkflowStreamTransportSchema),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    websocketConnectTimeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    thinkingBudgets: Type.Optional(WorkflowThinkingBudgetsSchema),
    maxRetries: Type.Optional(Type.Integer({ minimum: 0 })),
    maxRetryDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    metadata: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]),
      ),
    ),
    cacheRetention: Type.Optional(WorkflowCacheRetentionSchema),
    deferred: Type.Optional(
      Type.Union([Type.Boolean(), WorkflowStreamDeferredWindowSchema]),
    ),
  },
  { additionalProperties: false },
);
export type WorkflowStreamOptions = Static<typeof WorkflowStreamOptionsSchema>;

export const WorkflowRetryPolicySchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    maxRetries: Type.Optional(Type.Integer({ minimum: 0 })),
    baseDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
    maxAgentDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type WorkflowRetryPolicy = Static<typeof WorkflowRetryPolicySchema>;

export const WorkflowCompactionPolicyOverrideSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    reserveTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    keepRecentTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    backgroundTokens: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type WorkflowCompactionPolicyOverride = Static<
  typeof WorkflowCompactionPolicyOverrideSchema
>;

export const WorkflowCompactionSettingsSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    reserveTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    keepRecentTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    backgroundTokens: Type.Optional(Type.Integer({ minimum: 0 })),
    modelOverrides: Type.Optional(
      Type.Record(Type.String(), WorkflowCompactionPolicyOverrideSchema),
    ),
  },
  { additionalProperties: false },
);
export type WorkflowCompactionSettings = Static<typeof WorkflowCompactionSettingsSchema>;

export const WorkflowRoleConfigSchema = Type.Object(
  {
    provider: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(Type.String({ minLength: 1 })),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    baseUrl: Type.Optional(Type.String({ minLength: 1 })),
    apiKeyEnvVar: Type.Optional(EnvVarNameSchema),
    maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
    stream: Type.Optional(WorkflowStreamOptionsSchema),
    retry: Type.Optional(WorkflowRetryPolicySchema),
    compaction: Type.Optional(WorkflowCompactionSettingsSchema),
    parameters: Type.Optional(
      Type.Record(Type.String(), WorkflowParameterValueSchema),
    ),
  },
  { additionalProperties: false },
);
export type WorkflowRoleConfig = Static<typeof WorkflowRoleConfigSchema>;

export const DevelopmentRoleConfigSchema = Type.Object(
  {
    harness: Type.Optional(CodingHarnessSchema),
    model: Type.Optional(Type.String({ minLength: 1 })),
    thinkingLevel: Type.Optional(ThinkingLevelSchema),
    permission: Type.Optional(DevelopmentPermissionSchema),
    args: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);
export type DevelopmentRoleConfig = Static<typeof DevelopmentRoleConfigSchema>;

export const DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES = 30;
export const DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES = 15;
export const DEFAULT_WORKFLOW_WEB_ENABLED = true;

export const WorkflowWebProviderNameSchema = Type.String({
  minLength: 1,
  pattern: '\\S',
});

export const WorkflowWebProviderSchema = Type.Union([
  WorkflowWebProviderNameSchema,
  Type.Array(WorkflowWebProviderNameSchema, { minItems: 1 }),
]);
export type WorkflowWebProvider = Static<typeof WorkflowWebProviderSchema>;

export const WorkflowWebConfigSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    provider: Type.Optional(WorkflowWebProviderSchema),
  },
  { additionalProperties: false },
);
export type WorkflowWebConfig = Static<typeof WorkflowWebConfigSchema>;

export const WorkflowSectionSchema = Type.Object(
  {
    orchestrator: Type.Optional(WorkflowRoleConfigSchema),
    subagent: Type.Optional(WorkflowRoleConfigSchema),
    idleTimeoutMinutes: Type.Optional(Type.Integer({ minimum: 0 })),
    web: Type.Optional(WorkflowWebConfigSchema),
  },
  { additionalProperties: false },
);
export type WorkflowSection = Static<typeof WorkflowSectionSchema>;

export const DevelopmentSectionSchema = Type.Object(
  {
    coder: Type.Optional(DevelopmentRoleConfigSchema),
    reviewer: Type.Optional(DevelopmentRoleConfigSchema),
    herdrIdleTimeoutMinutes: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type DevelopmentSection = Static<typeof DevelopmentSectionSchema>;

/**
 * 100% schema-identical configuration schema shared by `~/.specovo/config.jsonc`
 * (global fallback defaults) and `~/.specovo/projects/<id>/config.jsonc`
 * (per-project optional overrides).
 */
export const ConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    workflow: Type.Optional(WorkflowSectionSchema),
    development: Type.Optional(DevelopmentSectionSchema),
  },
  {
    $id: 'https://specovo.internal/schemas/config.schema.json',
    title: 'SpecOvO Symmetric Runtime Configuration',
    description:
      'Symmetric workflow (orchestrator, subagent, idleTimeoutMinutes, web) and development (coder, reviewer, herdrIdleTimeoutMinutes) configuration shared identically by ~/.specovo/config.jsonc and ~/.specovo/projects/<id>/config.jsonc.',
    additionalProperties: false,
  },
);
export type Config = Static<typeof ConfigSchema>;

export const FeishuDomainKindSchema = Type.Union([
  Type.Literal('feishu'),
  Type.Literal('lark'),
]);
export type FeishuDomainKind = Static<typeof FeishuDomainKindSchema>;

export const FEISHU_ADDON_COMPONENT_TYPE_ID_PATTERN = /^blk_[A-Za-z0-9_]+$/;

export const FeishuAddonComponentTypeIdSchema = Type.String({
  minLength: 5,
  maxLength: 128,
  pattern: FEISHU_ADDON_COMPONENT_TYPE_ID_PATTERN.source,
});

export const FeishuConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    appId: Type.String(),
    appSecretEnvVar: Type.Optional(EnvVarNameSchema),
    botOpenId: Type.Optional(Type.String({ minLength: 1 })),
    domain: Type.Optional(FeishuDomainKindSchema),
    feishuDomain: Type.Optional(Type.String({ minLength: 1 })),
    reposDir: Type.Optional(Type.String({ minLength: 1 })),
    gitGraphAddonComponentTypeId: Type.Optional(FeishuAddonComponentTypeIdSchema),
    globalAdmins: Type.Array(Type.String({ minLength: 1 })),
  },
  {
    $id: 'https://specovo.internal/schemas/feishu.schema.json',
    title: 'SpecOvO Global Feishu Bot Configuration',
    description:
      'Single global Feishu Bot connection metadata, managed workspace root, optional Project Board Git Graph Docs Add-on component type ID, and Global Machine Admins.',
    additionalProperties: false,
  },
);
export type FeishuConfig = Static<typeof FeishuConfigSchema>;

export const ProjectConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    name: SafeIdentifierSchema,
    repoPath: Type.String({ minLength: 1 }),
    chatId: Type.String({ minLength: 1 }),
    maintainers: Type.Array(Type.String({ minLength: 1 })),
    members: Type.Array(Type.String({ minLength: 1 })),
    initialized: Type.Boolean(),
    cloudDocsRootToken: Type.Optional(Type.String({ minLength: 1 })),
    dashboardCardId: Type.Optional(Type.String({ minLength: 1 })),
    dashboardMessageId: Type.Optional(Type.String({ minLength: 1 })),
    dashboardTopNoticeMessageId: Type.Optional(Type.String({ minLength: 1 })),
    dashboardTopNoticePending: Type.Optional(Type.Boolean()),
    boardDocToken: Type.Optional(Type.String({ minLength: 1 })),
    boardChatTabId: Type.Optional(Type.String({ minLength: 1 })),
    boardAddonBlockId: Type.Optional(Type.String({ minLength: 1 })),
    boardDataBlockId: Type.Optional(Type.String({ minLength: 1 })),
    boardDataHash: Type.Optional(Type.String({ minLength: 1 })),
  },
  {
    $id: 'https://specovo.internal/schemas/project.schema.json',
    title: 'SpecOvO Per-Project Repository & Feishu Group Binding',
    description:
      'Decoupled per-project name, repository path, bound Feishu group chatId, synced group roles, Cloud Docs root token, pinned Project Workflows Dashboard card IDs, and full-screen Project Board doc/tab/add-on anchor IDs.',
    additionalProperties: false,
  },
);
export type ProjectConfig = Static<typeof ProjectConfigSchema>;

export const WORKFLOW_STAGES = [
  'initializing',
  'intake',
  'plan_review',
  'coding',
  'verifying',
  'outcome_review',
  'merging',
  'merged',
  'abandoned',
  'reverted',
  'blocked',
] as const;

export const WorkflowStageSchema = Type.Union([
  Type.Literal('initializing'),
  Type.Literal('intake'),
  Type.Literal('plan_review'),
  Type.Literal('coding'),
  Type.Literal('verifying'),
  Type.Literal('outcome_review'),
  Type.Literal('merging'),
  Type.Literal('merged'),
  Type.Literal('abandoned'),
  Type.Literal('reverted'),
  Type.Literal('blocked'),
]);
export type WorkflowStage = Static<typeof WorkflowStageSchema>;

/** Workflow stages that have reached terminal closeout and no longer hold active worktrees or sessions. */
export const TERMINAL_TASK_STAGES = [
  'merged',
  'abandoned',
  'reverted',
] as const;
export type TerminalTaskStage = (typeof TERMINAL_TASK_STAGES)[number];

const TERMINAL_TASK_STAGE_SET: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>(
  TERMINAL_TASK_STAGES,
);

export function isActiveChangeStage(stage: WorkflowStage): boolean {
  return !TERMINAL_TASK_STAGE_SET.has(stage);
}

export const RiskTierSchema = Type.Union([
  Type.Literal('green'),
  Type.Literal('yellow'),
  Type.Literal('red'),
]);
export type RiskTier = Static<typeof RiskTierSchema>;

export const GateApprovalStatusSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('approved'),
  Type.Literal('changes_requested'),
  Type.Literal('rejected'),
]);
export type GateApprovalStatus = Static<typeof GateApprovalStatusSchema>;

export const GateApprovalRecordSchema = Type.Object(
  {
    status: GateApprovalStatusSchema,
    approved: Type.Optional(Type.Boolean()),
    approvedBy: Type.Optional(Type.String({ minLength: 1 })),
    approvedByName: Type.Optional(Type.String({ minLength: 1 })),
    approvedAt: Type.Optional(Type.String({ minLength: 1 })),
    decidedAt: Type.Optional(Type.String({ minLength: 1 })),
    remark: Type.Optional(Type.String()),
    overrideReason: Type.Optional(Type.String()),
    dmCardMessageIds: Type.Optional(Type.Record(Type.String(), Type.String())),
  },
  { additionalProperties: false },
);
export type GateApprovalRecord = Static<typeof GateApprovalRecordSchema>;

export const TaskApprovalStateSchema = Type.Object(
  {
    gate1: Type.Optional(GateApprovalRecordSchema),
    gate2: Type.Optional(GateApprovalRecordSchema),
  },
  { additionalProperties: false },
);
export type TaskApprovalState = Static<typeof TaskApprovalStateSchema>;

export const WorkflowStateSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    slug: SafeIdentifierSchema,
    project: SafeIdentifierSchema,
    title: Type.Optional(Type.String()),
    threadId: Type.String({ minLength: 1 }),
    requesterId: Type.String({ minLength: 1 }),
    requesterName: Type.Optional(Type.String()),
    stage: WorkflowStageSchema,
    coder: Type.Optional(DevelopmentRoleConfigSchema),
    reviewer: Type.Optional(DevelopmentRoleConfigSchema),
    branch: Type.Optional(Type.String({ minLength: 1 })),
    codeBaseRef: Type.Optional(Type.String({ minLength: 1 })),
    codeBaseSha: Type.Optional(Type.String({ minLength: 1 })),
    codeTargetBranch: Type.Optional(Type.String({ minLength: 1 })),
    codeBranch: Type.Optional(Type.String({ minLength: 1 })),
    progressCardId: Type.Optional(Type.String({ minLength: 1 })),
    progressMessageId: Type.Optional(Type.String({ minLength: 1 })),
    progressCardMessageId: Type.Optional(Type.String({ minLength: 1 })),
    approvalCardId: Type.Optional(Type.String({ minLength: 1 })),
    approvalCardMessageId: Type.Optional(Type.String({ minLength: 1 })),
    reviewDocToken: Type.Optional(Type.String({ minLength: 1 })),
    planDocToken: Type.Optional(Type.String({ minLength: 1 })),
    acceptanceDocToken: Type.Optional(Type.String({ minLength: 1 })),
    gate1DocToken: Type.Optional(Type.String({ minLength: 1 })),
    gate2DocToken: Type.Optional(Type.String({ minLength: 1 })),
    revisionRound: Type.Integer({ minimum: 0 }),
    reworkRound: Type.Optional(Type.Integer({ minimum: 0 })),
    riskTier: Type.Optional(RiskTierSchema),
    flaggedDecisions: Type.Array(Type.String()),
    checkedDecisions: Type.Array(Type.String()),
    approvalState: TaskApprovalStateSchema,
    overlappingSlugs: Type.Optional(Type.Array(Type.String())),
    gate1ApprovedSpecCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    latestApprovedSpecCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    codeCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    revertCodeCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    lastRemindAt: Type.Optional(Type.String({ minLength: 1 })),
    mergedAt: Type.Optional(Type.String({ minLength: 1 })),
    createdAt: Type.String({ minLength: 1 }),
    updatedAt: Type.String({ minLength: 1 }),
  },
  {
    $id: 'https://specovo.internal/schemas/task.schema.json',
    title: 'SpecOvO Tier-3 Task State',
    description:
      'Portable per-workflow lifecycle state, single-repo Git branch/commit anchors (zero hardcoded host worktree paths), optional coder/reviewer overrides, review/approval card tokens, and checkpoints.',
    additionalProperties: false,
  },
);
export type WorkflowState = Static<typeof WorkflowStateSchema>;

// ---------------------------------------------------------------------------
// Co-Located Per-Session Feishu Cursor (`cursor.json`) & Active Streams Ledger (`run/active-streams.json`)
// ---------------------------------------------------------------------------

export const SessionFeishuCursorSchema = Type.Object(
  {
    lastMessageId: Type.String({ minLength: 1 }),
    lastCreateTimeMs: Type.Number({ minimum: 0 }),
    chatId: Type.Optional(Type.String({ minLength: 1 })),
    feishuThreadId: Type.Optional(Type.String({ minLength: 1 })),
    updatedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type SessionFeishuCursor = Static<typeof SessionFeishuCursorSchema>;

export const ActiveStreamScopeSchema = Type.Union([
  Type.Literal('bound_group'),
  Type.Literal('dm'),
  Type.Literal('unbound_group'),
]);
export type ActiveStreamScope = Static<typeof ActiveStreamScopeSchema>;

export const ActiveStreamEntrySchema = Type.Object(
  {
    key: Type.String({ minLength: 1 }),
    scope: ActiveStreamScopeSchema,
    projectId: Type.Optional(Type.String({ minLength: 1 })),
    threadId: Type.Optional(Type.String({ minLength: 1 })),
    dmSenderId: Type.Optional(Type.String({ minLength: 1 })),
    chatId: Type.Optional(Type.String({ minLength: 1 })),
    cardId: Type.String({ minLength: 1 }),
    messageId: Type.Optional(Type.String({ minLength: 1 })),
    lastSequence: Type.Integer({ minimum: 1 }),
    startedAt: Type.String({ minLength: 1 }),
    updatedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type ActiveStreamEntry = Static<typeof ActiveStreamEntrySchema>;

export const ActiveStreamsLedgerSchema = Type.Object(
  {
    version: Type.Literal(1),
    streams: Type.Array(ActiveStreamEntrySchema),
  },
  { additionalProperties: false },
);
export type ActiveStreamsLedger = Static<typeof ActiveStreamsLedgerSchema>;

/**
 * Verifies that global `~/.specovo/config.jsonc` provides the baseline required
 * defaults (`workflow.orchestrator.{provider,model}` and `development.coder.harness`),
 * and ensures that overriding `workflow.subagent.provider` to a different provider
 * supplies a matching `model`.
 */
export function assertGlobalBaselineConfig(config: Config, sourcePath?: string): void {
  const issues: SchemaValidationIssue[] = [];
  const orch = config.workflow?.orchestrator;
  if (!orch?.provider) {
    issues.push({
      path: '/workflow/orchestrator/provider',
      keyword: 'required',
      message: 'Global config.jsonc requires "workflow.orchestrator.provider"',
    });
  }
  if (!orch?.model) {
    issues.push({
      path: '/workflow/orchestrator/model',
      keyword: 'required',
      message: 'Global config.jsonc requires "workflow.orchestrator.model"',
    });
  }
  const sub = config.workflow?.subagent;
  if (
    sub?.provider !== undefined &&
    orch?.provider !== undefined &&
    sub.provider !== orch.provider &&
    !sub.model
  ) {
    issues.push({
      path: '/workflow/subagent/model',
      keyword: 'required',
      message: `Overriding "workflow.subagent.provider" to "${sub.provider}" requires specifying "workflow.subagent.model"`,
    });
  }
  if (!config.development?.coder?.harness) {
    issues.push({
      path: '/development/coder/harness',
      keyword: 'required',
      message: 'Global config.jsonc requires "development.coder.harness"',
    });
  }

  if (issues.length > 0) {
    throw new SchemaValidationError('Config', issues, sourcePath);
  }
}

function formatValidationErrors(
  rawErrors: readonly TLocalizedValidationError[],
): SchemaValidationIssue[] {
  const issues: SchemaValidationIssue[] = [];

  for (const err of rawErrors) {
    const basePath = err.instancePath || '';

    if (
      err.keyword === 'required' &&
      'requiredProperties' in err.params &&
      Array.isArray(err.params.requiredProperties)
    ) {
      for (const prop of err.params.requiredProperties) {
        issues.push({
          path: `${basePath}/${String(prop)}`,
          keyword: err.keyword,
          message: `Missing required property "${String(prop)}"`,
        });
      }
      continue;
    }

    if (
      err.keyword === 'additionalProperties' &&
      'additionalProperties' in err.params &&
      Array.isArray(err.params.additionalProperties)
    ) {
      for (const prop of err.params.additionalProperties) {
        issues.push({
          path: `${basePath}/${String(prop)}`,
          keyword: err.keyword,
          message: `Unexpected additional property "${String(prop)}"`,
        });
      }
      continue;
    }

    issues.push({
      path: basePath || '/',
      keyword: err.keyword,
      message: err.message,
    });
  }

  return issues;
}

/**
 * Validates `value` at runtime against a `typebox` schema paired with
 * `node:assert/strict`, throwing `SchemaValidationError` with structured
 * field-path diagnostics if invalid.
 */
export function validateWithSchema<T extends TSchema>(
  schema: T,
  value: unknown,
  schemaName: string,
  sourcePath?: string,
): Static<T> {
  const rawErrors = Value.Errors(schema, value);
  if (rawErrors.length > 0) {
    const issues = formatValidationErrors(rawErrors);
    throw new SchemaValidationError(schemaName, issues, sourcePath);
  }
  assert.ok(
    Value.Check(schema, value),
    `node:assert invariant failed for schema ${schemaName}`,
  );
  return value as Static<T>;
}

function stripTypeboxInternalMetadata(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => stripTypeboxInternalMetadata(item));
  }
  if (node !== null && typeof node === 'object') {
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key.startsWith('~')) {
        continue;
      }
      cleaned[key] = stripTypeboxInternalMetadata(val);
    }
    return cleaned;
  }
  return node;
}

/**
 * Converts a TypeBox schema into a pure JSON Schema Draft 2020-12 document
 * suitable for writing to `schemas/*.schema.json`.
 */
export function buildJsonSchemaDocument(schema: TSchema): Record<string, unknown> {
  const stripped = stripTypeboxInternalMetadata(schema);
  assert.ok(
    stripped !== null && typeof stripped === 'object' && !Array.isArray(stripped),
    'JSON Schema root must be an object',
  );
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...(stripped as Record<string, unknown>),
  };
}

export interface EmittedSchemaPaths {
  readonly feishuSchemaPath: string;
  readonly configSchemaPath: string;
  readonly projectSchemaPath: string;
  readonly taskSchemaPath: string;
}

export function emitJsonSchemasSync(paths: SpecovoPaths): EmittedSchemaPaths {
  const feishuDoc = JSON.stringify(buildJsonSchemaDocument(FeishuConfigSchema), null, 2) + '\n';
  const configDoc = JSON.stringify(buildJsonSchemaDocument(ConfigSchema), null, 2) + '\n';
  const projectDoc = JSON.stringify(buildJsonSchemaDocument(ProjectConfigSchema), null, 2) + '\n';
  const taskDoc = JSON.stringify(buildJsonSchemaDocument(WorkflowStateSchema), null, 2) + '\n';

  atomicWriteFileSync(paths.feishuSchemaPath, feishuDoc, { mode: 0o644 });
  atomicWriteFileSync(paths.configSchemaPath, configDoc, { mode: 0o644 });
  atomicWriteFileSync(paths.projectSchemaPath, projectDoc, { mode: 0o644 });
  atomicWriteFileSync(paths.taskSchemaPath, taskDoc, { mode: 0o644 });

  return {
    feishuSchemaPath: paths.feishuSchemaPath,
    configSchemaPath: paths.configSchemaPath,
    projectSchemaPath: paths.projectSchemaPath,
    taskSchemaPath: paths.taskSchemaPath,
  };
}

export async function emitJsonSchemas(paths: SpecovoPaths): Promise<EmittedSchemaPaths> {
  const feishuDoc = JSON.stringify(buildJsonSchemaDocument(FeishuConfigSchema), null, 2) + '\n';
  const configDoc = JSON.stringify(buildJsonSchemaDocument(ConfigSchema), null, 2) + '\n';
  const projectDoc = JSON.stringify(buildJsonSchemaDocument(ProjectConfigSchema), null, 2) + '\n';
  const taskDoc = JSON.stringify(buildJsonSchemaDocument(WorkflowStateSchema), null, 2) + '\n';

  await Promise.all([
    atomicWriteFile(paths.feishuSchemaPath, feishuDoc, { mode: 0o644 }),
    atomicWriteFile(paths.configSchemaPath, configDoc, { mode: 0o644 }),
    atomicWriteFile(paths.projectSchemaPath, projectDoc, { mode: 0o644 }),
    atomicWriteFile(paths.taskSchemaPath, taskDoc, { mode: 0o644 }),
  ]);

  return {
    feishuSchemaPath: paths.feishuSchemaPath,
    configSchemaPath: paths.configSchemaPath,
    projectSchemaPath: paths.projectSchemaPath,
    taskSchemaPath: paths.taskSchemaPath,
  };
}

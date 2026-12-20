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

export const PresetKeySchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: SAFE_IDENTIFIER_PATTERN.source,
});

export const EnvVarNameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: ENV_VAR_NAME_PATTERN.source,
});

export const CliEngineSchema = Type.Union([
  Type.Literal('codex'),
  Type.Literal('claude'),
  Type.Literal('agy'),
]);
export type CliEngine = Static<typeof CliEngineSchema>;

export const CliAgentPresetSchema = Type.Object(
  {
    cli: CliEngineSchema,
    model: Type.Optional(Type.String({ minLength: 1 })),
    args: Type.Optional(Type.Array(Type.String())),
    description: Type.Optional(Type.String()),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
    envVars: Type.Optional(Type.Array(EnvVarNameSchema)),
  },
  { additionalProperties: false },
);
export type CliAgentPreset = Static<typeof CliAgentPresetSchema>;

export const OrchestratorParameterValueSchema = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
]);

export const OrchestratorConfigSchema = Type.Object(
  {
    provider: Type.String({ minLength: 1 }),
    model: Type.String({ minLength: 1 }),
    apiKeyEnvVar: Type.Optional(EnvVarNameSchema),
    baseUrl: Type.Optional(Type.String({ minLength: 1 })),
    maxReworkRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    parameters: Type.Optional(
      Type.Record(Type.String(), OrchestratorParameterValueSchema),
    ),
  },
  { additionalProperties: false },
);
export type OrchestratorConfig = Static<typeof OrchestratorConfigSchema>;

export const GlobalConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    globalAdmins: Type.Array(Type.String({ minLength: 1 })),
    orchestrator: OrchestratorConfigSchema,
    agents: Type.Record(Type.String(), CliAgentPresetSchema, {
      propertyNames: PresetKeySchema,
    }),
    globalConfigBaseToken: Type.Optional(Type.String({ minLength: 1 })),
    globalConfigTableId: Type.Optional(Type.String({ minLength: 1 })),
  },
  {
    $id: 'https://specovo.internal/schemas/config.schema.json',
    title: 'SpecOvO Tier-1 Global Configuration',
    description: 'Global settings, Orchestrator model configuration, and downstream CLI presets.',
    additionalProperties: false,
  },
);
export type GlobalConfig = Static<typeof GlobalConfigSchema>;

export const ProjectDefaultsSchema = Type.Object(
  {
    coder: PresetKeySchema,
    reviewer: PresetKeySchema,
  },
  { additionalProperties: false },
);
export type ProjectDefaults = Static<typeof ProjectDefaultsSchema>;

export const FeishuDomainKindSchema = Type.Union([
  Type.Literal('feishu'),
  Type.Literal('lark'),
]);
export type FeishuDomainKind = Static<typeof FeishuDomainKindSchema>;

export const ProjectConfigSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    id: SafeIdentifierSchema,
    name: Type.Optional(Type.String({ minLength: 1 })),
    repoPath: Type.String({ minLength: 1 }),
    baseBranch: Type.String({ minLength: 1 }),
    appId: Type.String({ minLength: 1 }),
    appSecretEnvVar: EnvVarNameSchema,
    botOpenId: Type.Optional(Type.String({ minLength: 1 })),
    domain: Type.Optional(FeishuDomainKindSchema),
    feishuDomain: Type.Optional(Type.String({ minLength: 1 })),
    chatId: Type.String({ minLength: 1 }),
    maintainers: Type.Array(Type.String({ minLength: 1 })),
    members: Type.Array(Type.String({ minLength: 1 })),
    initialized: Type.Boolean(),
    defaults: ProjectDefaultsSchema,
    controlBaseToken: Type.Optional(Type.String({ minLength: 1 })),
    changesFlowTableId: Type.Optional(Type.String({ minLength: 1 })),
    projectConfigTableId: Type.Optional(Type.String({ minLength: 1 })),
    cloudDocsRootToken: Type.Optional(Type.String({ minLength: 1 })),
  },
  {
    $id: 'https://specovo.internal/schemas/project.schema.json',
    title: 'SpecOvO Tier-2 Project Configuration',
    description: 'Per-project repository binding, Feishu group roster, Bitable/Docs tokens, and default Coder/Reviewer presets.',
    additionalProperties: false,
  },
);
export type ProjectConfig = Static<typeof ProjectConfigSchema>;

export const TASK_STAGES = [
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

export const TaskStageSchema = Type.Union([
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
export type TaskStage = Static<typeof TaskStageSchema>;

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

export const TaskStateSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1 })),
    slug: SafeIdentifierSchema,
    projectId: SafeIdentifierSchema,
    title: Type.Optional(Type.String()),
    threadId: Type.String({ minLength: 1 }),
    requesterId: Type.String({ minLength: 1 }),
    requesterName: Type.Optional(Type.String()),
    stage: TaskStageSchema,
    coder: Type.Optional(PresetKeySchema),
    reviewer: Type.Optional(PresetKeySchema),
    specBranch: Type.Optional(Type.String({ minLength: 1 })),
    codeBranch: Type.Optional(Type.String({ minLength: 1 })),
    specWorktreePath: Type.Optional(Type.String({ minLength: 1 })),
    codeWorktreePath: Type.Optional(Type.String({ minLength: 1 })),
    progressCardMessageId: Type.Optional(Type.String({ minLength: 1 })),
    reviewDocToken: Type.Optional(Type.String({ minLength: 1 })),
    gate1DocToken: Type.Optional(Type.String({ minLength: 1 })),
    gate2DocToken: Type.Optional(Type.String({ minLength: 1 })),
    bitableRecordId: Type.Optional(Type.String({ minLength: 1 })),
    revisionRound: Type.Integer({ minimum: 0 }),
    reworkRound: Type.Optional(Type.Integer({ minimum: 0 })),
    riskTier: Type.Optional(RiskTierSchema),
    flaggedDecisions: Type.Array(Type.String()),
    checkedDecisions: Type.Array(Type.String()),
    approvalState: TaskApprovalStateSchema,
    overlappingSlugs: Type.Optional(Type.Array(Type.String())),
    gate1ApprovedSpecCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    latestApprovedSpecCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    specCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    codeCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    revertSpecCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    revertCodeCommitSha: Type.Optional(Type.String({ minLength: 1 })),
    lastRemindAt: Type.Optional(Type.String({ minLength: 1 })),
    createdAt: Type.String({ minLength: 1 }),
    updatedAt: Type.String({ minLength: 1 }),
  },
  {
    $id: 'https://specovo.internal/schemas/task.schema.json',
    title: 'SpecOvO Tier-3 Task State',
    description: 'Per-task lifecycle state, branch/worktree bindings, pre-review risk grading, and approval checkpoints.',
    additionalProperties: false,
  },
);
export type TaskState = Static<typeof TaskStateSchema>;

export const ChatLogEntrySchema = Type.Object(
  {
    messageId: Type.String({ minLength: 1 }),
    threadId: Type.Optional(Type.String()),
    senderId: Type.String({ minLength: 1 }),
    senderName: Type.String(),
    isBotMention: Type.Boolean(),
    text: Type.String(),
    timestamp: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type ChatLogEntry = Static<typeof ChatLogEntrySchema>;

export interface ChatLogEntryInput {
  readonly messageId: string;
  readonly threadId?: string | null;
  readonly senderId: string;
  readonly senderName?: string;
  readonly isBotMention: boolean;
  readonly text: string;
  readonly timestamp: string;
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
  readonly configSchemaPath: string;
  readonly projectSchemaPath: string;
  readonly taskSchemaPath: string;
}

export function emitJsonSchemasSync(paths: SpecovoPaths): EmittedSchemaPaths {
  const configDoc = JSON.stringify(buildJsonSchemaDocument(GlobalConfigSchema), null, 2) + '\n';
  const projectDoc = JSON.stringify(buildJsonSchemaDocument(ProjectConfigSchema), null, 2) + '\n';
  const taskDoc = JSON.stringify(buildJsonSchemaDocument(TaskStateSchema), null, 2) + '\n';

  atomicWriteFileSync(paths.configSchemaPath, configDoc, { mode: 0o644 });
  atomicWriteFileSync(paths.projectSchemaPath, projectDoc, { mode: 0o644 });
  atomicWriteFileSync(paths.taskSchemaPath, taskDoc, { mode: 0o644 });

  return {
    configSchemaPath: paths.configSchemaPath,
    projectSchemaPath: paths.projectSchemaPath,
    taskSchemaPath: paths.taskSchemaPath,
  };
}

export async function emitJsonSchemas(paths: SpecovoPaths): Promise<EmittedSchemaPaths> {
  const configDoc = JSON.stringify(buildJsonSchemaDocument(GlobalConfigSchema), null, 2) + '\n';
  const projectDoc = JSON.stringify(buildJsonSchemaDocument(ProjectConfigSchema), null, 2) + '\n';
  const taskDoc = JSON.stringify(buildJsonSchemaDocument(TaskStateSchema), null, 2) + '\n';

  await Promise.all([
    atomicWriteFile(paths.configSchemaPath, configDoc, { mode: 0o644 }),
    atomicWriteFile(paths.projectSchemaPath, projectDoc, { mode: 0o644 }),
    atomicWriteFile(paths.taskSchemaPath, taskDoc, { mode: 0o644 }),
  ]);

  return {
    configSchemaPath: paths.configSchemaPath,
    projectSchemaPath: paths.projectSchemaPath,
    taskSchemaPath: paths.taskSchemaPath,
  };
}

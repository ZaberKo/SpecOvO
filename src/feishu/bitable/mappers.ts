import assert from "node:assert/strict";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  assertGlobalBaselineConfig,
  assertNoEmbeddedSecrets,
  CODING_HARNESS_VALUES,
  CodingHarnessSchema,
  ConfigSchema,
  DEVELOPMENT_PERMISSION_VALUES,
  DevelopmentRoleConfigSchema,
  FeishuConfigSchema,
  normalizeConfigOverrides,
  ProjectConfigSchema,
  resolveEffectiveConfigFromLayers,
  SchemaValidationError,
  SecretIsolationError,
  TASK_STAGES,
  TaskStateSchema,
  THINKING_LEVEL_VALUES,
  WorkflowRoleConfigSchema,
} from "../../storage/index.js";
import {
  BitableFieldType,
  type AllowedCodingHarness,
  type BitableCellValue,
  type BitableConfig,
  type BitableDevelopmentPermission,
  type BitableDevelopmentRoleConfig,
  type BitableFieldSchema,
  type BitableGateApprovalRecord,
  type BitableGateApprovalStatus,
  type BitableGateKey,
  type BitableRecordFields,
  type BitableRiskTier,
  type BitableTaskStage,
  type BitableTaskState,
  type BitableThinkingLevel,
  type BitableWorkflowRoleConfig,
  type PinnedConfigRole,
} from "./types.js";

export {
  ConfigSchema as BitableConfigSchema,
  ConfigSchema as BitableGlobalConfigSchema,
  FeishuConfigSchema as BitableFeishuConfigSchema,
  ProjectConfigSchema as BitableProjectConfigSchema,
  TaskStateSchema as BitableTaskStateSchema,
  WorkflowRoleConfigSchema as BitableWorkflowRoleConfigSchema,
  DevelopmentRoleConfigSchema as BitableDevelopmentRoleConfigSchema,
  CodingHarnessSchema as AllowedCodingHarnessSchema,
};

export const GLOBAL_CONFIG_BASE_NAME = "SpecOvO Global Config";
export const GLOBAL_CONFIG_TABLE_NAME = "Global Config";
export const GLOBAL_AGENT_CONFIG_TABLE_NAME = GLOBAL_CONFIG_TABLE_NAME;
export const LEGACY_GLOBAL_AGENT_CONFIG_TABLE_NAME = "Global Agent Config";
export const PROJECT_CONTROL_BASE_PREFIX = "SpecOvO Project Control - ";
export const CHANGES_FLOW_TABLE_NAME = "Changes Flow Table";
export const PROJECT_CONFIG_TABLE_NAME = "Project Config Table";

/**
 * Fixed 4 pinned role rows shared symmetrically by `SpecOvO Global Config`
 * (`~/.specovo/config.jsonc`) and every project's `Project Config Table`
 * (`~/.specovo/projects/<id>/config.jsonc`).
 */
export const PINNED_CONFIG_ROLES = [
  "orchestrator",
  "subagent",
  "coder",
  "reviewer",
] as const;

export const PINNED_ORCHESTRATOR_ID = "orchestrator";

/**
 * 6 symmetric columns shared identically by `SpecOvO Global Config` and `Project Config Table`.
 */
export const CONFIG_TABLE_FIELDS = {
  role: "Role",
  providerOrHarness: "Provider / Harness",
  model: "Model",
  thinkingLevel: "Thinking Level",
  permission: "Permission",
  extra: "Extra (Args / Options)",
} as const;

export const CONFIG_ROLE_FIELDS = CONFIG_TABLE_FIELDS;
export const GLOBAL_AGENT_FIELDS = CONFIG_TABLE_FIELDS;
export const PROJECT_CONFIG_FIELDS = CONFIG_TABLE_FIELDS;

export const CHANGES_FLOW_FIELDS = {
  changeSlug: "Change Slug",
  changeTitleOrThread: "Change Title / Thread",
  requester: "Requester",
  currentStage: "Current Stage",
  reviewCloudDoc: "Review Cloud Doc",
  riskTier: "Risk Tier",
  flaggedDecisionSummary: "Flagged Decision Summary",
  approvalAction: "Approval Action",
  approvalRemark: "Approval Confirmation / Rejection Remark",
  coder: "Coder",
  reviewer: "Reviewer",
  abandonOrClose: "Abandon / Close",
  oneClickRevert: "One-Click Revert",
} as const;

export const DISPLAY_ONLY_CHANGES_FLOW_FIELD_SET = new Set<string>([
  CHANGES_FLOW_FIELDS.changeSlug,
  CHANGES_FLOW_FIELDS.changeTitleOrThread,
  CHANGES_FLOW_FIELDS.requester,
  CHANGES_FLOW_FIELDS.currentStage,
  CHANGES_FLOW_FIELDS.reviewCloudDoc,
  CHANGES_FLOW_FIELDS.riskTier,
  CHANGES_FLOW_FIELDS.flaggedDecisionSummary,
]);

export const RISK_TIER_LABELS: Record<BitableRiskTier, string> = {
  green: "🟢 Routine",
  yellow: "🟡 Decision / Risk Confirmation Required",
  red: "🔴 Blocking Issue",
};

export const APPROVAL_ACTION_OPTIONS = [
  "Pending",
  "Approve",
  "Request Changes",
  "Reject",
] as const;

export const ABANDON_CLOSE_OPTIONS = [
  "Abandon & Close",
] as const;

export const ONE_CLICK_REVERT_OPTIONS = [
  "Revert",
  "Reverted",
] as const;

export const TASK_STAGE_OPTIONS: readonly BitableTaskStage[] = TASK_STAGES;

export const DEFAULT_MAX_MODELS_PER_PROVIDER = 50;

const BUILTIN_MODEL_CATALOG = builtinModels();

export const BUILTIN_WORKFLOW_PROVIDER_IDS: readonly string[] = Object.freeze(
  [...new Set(BUILTIN_MODEL_CATALOG.getProviders().map((provider) => provider.id))].sort(),
);

export const PROVIDER_AND_HARNESS_OPTIONS: readonly string[] = Object.freeze([
  ...CODING_HARNESS_VALUES,
  ...BUILTIN_WORKFLOW_PROVIDER_IDS.filter(
    (providerId) => !(CODING_HARNESS_VALUES as readonly string[]).includes(providerId),
  ),
]);

/**
 * Collects active workflow provider IDs and configured model IDs across one or more
 * `Config` layers so the `Model` `SingleSelect` dropdown stays scoped to the providers
 * actually in use on that table.
 */
export function extractConfigActiveProvidersAndModels(
  ...configs: Array<BitableConfig | undefined>
): { activeProviders: string[]; extraModels: string[] } {
  const providers: string[] = [];
  const seenProviders = new Set<string>();
  const models: string[] = [];
  const seenModels = new Set<string>();

  const addProvider = (raw?: string) => {
    const trimmed = raw?.trim();
    if (trimmed && !seenProviders.has(trimmed)) {
      seenProviders.add(trimmed);
      providers.push(trimmed);
    }
  };
  const addModel = (raw?: string) => {
    const trimmed = raw?.trim();
    if (trimmed && !seenModels.has(trimmed)) {
      seenModels.add(trimmed);
      models.push(trimmed);
    }
  };

  for (const cfg of configs) {
    if (!cfg) {
      continue;
    }
    addProvider(cfg.workflow?.orchestrator?.provider);
    addProvider(cfg.workflow?.subagent?.provider);
    addModel(cfg.workflow?.orchestrator?.model);
    addModel(cfg.workflow?.subagent?.model);
    addModel(cfg.development?.coder?.model);
    addModel(cfg.development?.reviewer?.model);
  }

  return { activeProviders: providers, extraModels: models };
}

/**
 * Builds the curated `SingleSelect` option list for the `Model` column scoped to the
 * currently selected `activeProviders` (`"auto"` + `@earendil-works/pi-ai` models per
 * active provider, capped at `maxPerProvider`, plus any currently configured `extraModels`).
 */
export function buildModelSelectOptions(
  activeProviders?: Iterable<string>,
  extraModels?: Iterable<string>,
  maxPerProvider = DEFAULT_MAX_MODELS_PER_PROVIDER,
): string[] {
  const options: string[] = ["auto"];
  const seen = new Set<string>(options);

  const pushUnique = (raw?: string) => {
    const trimmed = raw?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      options.push(trimmed);
    }
  };

  if (activeProviders) {
    for (const rawProvider of activeProviders) {
      const providerId = rawProvider.trim();
      if (!providerId) {
        continue;
      }
      const providerModels = BUILTIN_MODEL_CATALOG.getModels(providerId);
      const limit = Math.max(0, maxPerProvider);
      for (let idx = 0; idx < providerModels.length && idx < limit; idx += 1) {
        pushUnique(providerModels[idx]?.id);
      }
    }
  }

  if (extraModels) {
    for (const rawModel of extraModels) {
      pushUnique(rawModel);
    }
  }

  return options;
}

const SAFE_PROVIDER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

const CODING_HARNESS_SET = new Set<string>(CODING_HARNESS_VALUES);
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVEL_VALUES);
const DEVELOPMENT_PERMISSION_SET = new Set<string>(DEVELOPMENT_PERMISSION_VALUES);

const WORKFLOW_EXTRA_KEYS = [
  "baseUrl",
  "apiKeyEnvVar",
  "maxTurns",
  "stream",
  "retry",
  "compaction",
  "parameters",
] as const;
const WORKFLOW_EXTRA_KEY_SET = new Set<string>(WORKFLOW_EXTRA_KEYS);

/**
 * Formats structured `typebox` schema diagnostics with field paths.
 */
export function formatTypeboxErrors(
  schema: TSchema,
  payload: unknown,
): string {
  const rawErrors = [...Value.Errors(schema, payload)] as Array<{
    instancePath?: string;
    path?: string;
    message?: string;
  }>;
  if (rawErrors.length === 0) {
    return "Unknown schema validation failure";
  }
  return rawErrors
    .map((err) => {
      const pointer = err.instancePath ?? err.path ?? "/";
      const cleanPath = pointer.length > 0 ? pointer : "/";
      return `${cleanPath}: ${err.message ?? "invalid value"}`;
    })
    .join("; ");
}

/**
 * Validates a Git branch name against git-check-ref-format rules to block traversal,
 * option injection (`-foo`), or shell/control characters.
 */
export function isValidGitBranchName(branch: string): boolean {
  if (!branch || branch.length > 128) {
    return false;
  }
  if (
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch === "@"
  ) {
    return false;
  }
  if (branch.includes("..") || branch.includes("//") || branch.includes("@{")) {
    return false;
  }
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(branch)) {
    return false;
  }
  return true;
}

/**
 * Extracts normalized plain text from a Feishu Bitable cell value.
 */
export function readCellString(cell: BitableCellValue): string {
  if (cell === null || cell === undefined) {
    return "";
  }
  if (typeof cell === "string") {
    return cell.trim();
  }
  if (typeof cell === "number" || typeof cell === "boolean") {
    return String(cell);
  }
  if (Array.isArray(cell)) {
    return cell
      .map((item) => {
        if (typeof item === "object" && item !== null) {
          if (typeof item.text === "string") {
            return item.text;
          }
          if (typeof item.name === "string") {
            return item.name;
          }
          if (typeof item.id === "string") {
            return item.id;
          }
        }
        return String(item);
      })
      .join("")
      .trim();
  }
  if (typeof cell === "object" && "text" in cell) {
    return `${cell.text ?? ""}`.trim();
  }
  return "";
}

/**
 * Quote-aware deterministic CLI argument tokenizer (zero shell invocation).
 * Rejects control characters (`\0`, `\r`, `\n`) and unmatched quotes.
 */
export function parseCliArgsString(
  raw: string,
): { ok: true; args: string[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, args: [] };
  }
  if (/[\x00\r\n]/.test(trimmed)) {
    return {
      ok: false,
      error: "CLI arguments must not contain control or newline characters",
    };
  }

  const args: string[] = [];
  let current = "";
  let inQuote: "'" | '"' | null = null;
  let tokenStarted = false;

  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx]!;
    if (inQuote !== null) {
      if (ch === "\\" && inQuote === '"' && idx + 1 < trimmed.length) {
        idx += 1;
        current += trimmed[idx]!;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      tokenStarted = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }

    tokenStarted = true;
    current += ch;
  }

  if (inQuote !== null) {
    return { ok: false, error: `Unclosed quote (${inQuote}) in CLI arguments` };
  }
  if (tokenStarted) {
    args.push(current);
  }
  return { ok: true, args };
}

/**
 * Serializes a CLI arguments array back into a clean display string for Bitable cells.
 */
export function formatCliArgsArray(args: readonly string[] | undefined): string {
  if (!args || args.length === 0) {
    return "";
  }
  return args
    .map((arg) => {
      if (arg.length === 0 || /\s|"|'/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

export interface RoleConfigFieldSchemaOptions {
  readonly extraProviders?: Iterable<string>;
  readonly activeProviders?: Iterable<string>;
  readonly extraModels?: Iterable<string>;
}

/**
 * Builds the 6 symmetric field schemas shared identically by `SpecOvO Global Config`
 * (`Global Config`) and every project's `Project Config Table` (Sheet B).
 *
 * - `Role` remains `Text` because Feishu Bitable requires the primary index column to be a
 *   primary-capable field type (and backend TypeScript enforces the 4 pinned role rows).
 * - `Provider / Harness`, `Model`, `Thinking Level`, and `Permission` use `SingleSelect`
 *   dropdowns pre-populated from canonical schemas (`Provider / Harness` from coding
 *   harnesses + `@earendil-works/pi-ai` providers, `Model` dynamically scoped to `"auto"` +
 *   the active providers' `@earendil-works/pi-ai` models + configured models, `Thinking Level`
 *   from `THINKING_LEVEL_VALUES`, and `Permission` from `DEVELOPMENT_PERMISSION_VALUES`).
 * - `Extra (Args / Options)` remains `Text` for JSON options and CLI flag lists.
 */
export function buildRoleConfigFieldSchemas(
  options?: Iterable<string> | RoleConfigFieldSchemaOptions,
): BitableFieldSchema[] {
  const normalized: RoleConfigFieldSchemaOptions =
    options && Symbol.iterator in Object(options)
      ? {
          extraProviders: options as Iterable<string>,
          activeProviders: options as Iterable<string>,
        }
      : ((options as RoleConfigFieldSchemaOptions | undefined) ?? {});

  const providerOptions: string[] = [...PROVIDER_AND_HARNESS_OPTIONS];
  const seenProviders = new Set(providerOptions);
  for (const source of [normalized.extraProviders, normalized.activeProviders]) {
    if (!source) {
      continue;
    }
    for (const raw of source) {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !seenProviders.has(trimmed)) {
        seenProviders.add(trimmed);
        providerOptions.push(trimmed);
      }
    }
  }

  const modelOptions = buildModelSelectOptions(
    normalized.activeProviders,
    normalized.extraModels,
  );

  return [
    { fieldName: CONFIG_TABLE_FIELDS.role, type: BitableFieldType.Text },
    {
      fieldName: CONFIG_TABLE_FIELDS.providerOrHarness,
      type: BitableFieldType.SingleSelect,
      options: providerOptions.map((name) => ({ name })),
    },
    {
      fieldName: CONFIG_TABLE_FIELDS.model,
      type: BitableFieldType.SingleSelect,
      options: modelOptions.map((name) => ({ name })),
    },
    {
      fieldName: CONFIG_TABLE_FIELDS.thinkingLevel,
      type: BitableFieldType.SingleSelect,
      options: THINKING_LEVEL_VALUES.map((name) => ({ name })),
    },
    {
      fieldName: CONFIG_TABLE_FIELDS.permission,
      type: BitableFieldType.SingleSelect,
      options: DEVELOPMENT_PERMISSION_VALUES.map((name) => ({ name })),
    },
    { fieldName: CONFIG_TABLE_FIELDS.extra, type: BitableFieldType.Text },
  ];
}

export const buildGlobalAgentConfigFieldSchemas = buildRoleConfigFieldSchemas;
export const buildProjectConfigFieldSchemas = buildRoleConfigFieldSchemas;

/**
 * Builds the canonical field schemas for a project's `Changes Flow Table` (Sheet A),
 * using compact `BitableFieldType.Text` columns for per-task `Coder` and `Reviewer` overrides.
 */
export function buildChangesFlowFieldSchemas(): BitableFieldSchema[] {
  return [
    { fieldName: CHANGES_FLOW_FIELDS.changeSlug, type: BitableFieldType.Text },
    { fieldName: CHANGES_FLOW_FIELDS.changeTitleOrThread, type: BitableFieldType.Text },
    { fieldName: CHANGES_FLOW_FIELDS.requester, type: BitableFieldType.Text },
    {
      fieldName: CHANGES_FLOW_FIELDS.currentStage,
      type: BitableFieldType.SingleSelect,
      options: TASK_STAGE_OPTIONS.map((name) => ({ name })),
    },
    { fieldName: CHANGES_FLOW_FIELDS.reviewCloudDoc, type: BitableFieldType.Text },
    {
      fieldName: CHANGES_FLOW_FIELDS.riskTier,
      type: BitableFieldType.SingleSelect,
      options: Object.values(RISK_TIER_LABELS).map((name) => ({ name })),
    },
    { fieldName: CHANGES_FLOW_FIELDS.flaggedDecisionSummary, type: BitableFieldType.Text },
    {
      fieldName: CHANGES_FLOW_FIELDS.approvalAction,
      type: BitableFieldType.SingleSelect,
      options: APPROVAL_ACTION_OPTIONS.map((name) => ({ name })),
    },
    { fieldName: CHANGES_FLOW_FIELDS.approvalRemark, type: BitableFieldType.Text },
    { fieldName: CHANGES_FLOW_FIELDS.coder, type: BitableFieldType.Text },
    { fieldName: CHANGES_FLOW_FIELDS.reviewer, type: BitableFieldType.Text },
    {
      fieldName: CHANGES_FLOW_FIELDS.abandonOrClose,
      type: BitableFieldType.SingleSelect,
      options: ABANDON_CLOSE_OPTIONS.map((name) => ({ name })),
    },
    {
      fieldName: CHANGES_FLOW_FIELDS.oneClickRevert,
      type: BitableFieldType.SingleSelect,
      options: ONE_CLICK_REVERT_OPTIONS.map((name) => ({ name })),
    },
  ];
}

// -----------------------------------------------------------------------------
// Symmetric 4-Row `Config` (`config.jsonc` & `projects/<id>/config.jsonc`) Mapping
// -----------------------------------------------------------------------------

type WorkflowExtraOptions = Omit<
  BitableWorkflowRoleConfig,
  "provider" | "model" | "thinkingLevel"
>;

export function serializeWorkflowExtraOptions(
  roleConfig: BitableWorkflowRoleConfig | undefined,
): string {
  if (!roleConfig) {
    return "";
  }
  const extra: Record<string, unknown> = {};
  for (const key of WORKFLOW_EXTRA_KEYS) {
    const val = roleConfig[key];
    if (val === undefined) {
      continue;
    }
    if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      if (Object.keys(val).length === 0) {
        continue;
      }
    }
    extra[key] = val;
  }
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : "";
}

export function parseWorkflowExtraOptions(
  raw: string,
):
  | { ok: true; extra: WorkflowExtraOptions }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, extra: {} };
  }
  if (/[\x00]/.test(trimmed)) {
    return {
      ok: false,
      error: "Workflow extra options must not contain NUL characters",
    };
  }
  if (!trimmed.startsWith("{")) {
    return {
      ok: false,
      error:
        'Workflow "Extra (Args / Options)" must be a JSON object (e.g. {"maxTurns":25,"apiKeyEnvVar":"ANTHROPIC_API_KEY"})',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: 'Malformed JSON in workflow "Extra (Args / Options)" cell',
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Workflow "Extra (Args / Options)" JSON must be an object',
    };
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!WORKFLOW_EXTRA_KEY_SET.has(key)) {
      return {
        ok: false,
        error: `Unsupported workflow extra option "${key}" (allowed: ${WORKFLOW_EXTRA_KEYS.join(", ")})`,
      };
    }
  }
  return { ok: true, extra: record as WorkflowExtraOptions };
}

function workflowRoleToRow(
  role: "orchestrator" | "subagent",
  cfg: BitableWorkflowRoleConfig | undefined,
): BitableRecordFields {
  return {
    [CONFIG_TABLE_FIELDS.role]: role,
    [CONFIG_TABLE_FIELDS.providerOrHarness]: cfg?.provider ?? "",
    [CONFIG_TABLE_FIELDS.model]: cfg?.model ?? "",
    [CONFIG_TABLE_FIELDS.thinkingLevel]: cfg?.thinkingLevel ?? "",
    [CONFIG_TABLE_FIELDS.permission]: "",
    [CONFIG_TABLE_FIELDS.extra]: serializeWorkflowExtraOptions(cfg),
  };
}

function developmentRoleToRow(
  role: "coder" | "reviewer",
  cfg: BitableDevelopmentRoleConfig | undefined,
): BitableRecordFields {
  return {
    [CONFIG_TABLE_FIELDS.role]: role,
    [CONFIG_TABLE_FIELDS.providerOrHarness]: cfg?.harness ?? "",
    [CONFIG_TABLE_FIELDS.model]: cfg?.model ?? "",
    [CONFIG_TABLE_FIELDS.thinkingLevel]: cfg?.thinkingLevel ?? "",
    [CONFIG_TABLE_FIELDS.permission]: cfg?.permission ?? "",
    [CONFIG_TABLE_FIELDS.extra]: formatCliArgsArray(cfg?.args),
  };
}

/**
 * Serializes a global or per-project `Config` into the exact 4 pinned role rows
 * (`orchestrator`, `subagent`, `coder`, `reviewer`) across the 6 symmetric columns.
 * Empty / unset fields serialize as `""` so project tables display blank cells when
 * inheriting from global `~/.specovo/config.jsonc`.
 */
export function configToRoleRows(config?: BitableConfig): BitableRecordFields[] {
  if (config !== undefined) {
    assert(
      Value.Check(ConfigSchema, config),
      `Invalid Config: ${formatTypeboxErrors(ConfigSchema, config)}`,
    );
  }
  return [
    workflowRoleToRow("orchestrator", config?.workflow?.orchestrator),
    workflowRoleToRow("subagent", config?.workflow?.subagent),
    developmentRoleToRow("coder", config?.development?.coder),
    developmentRoleToRow("reviewer", config?.development?.reviewer),
  ];
}

export type RoleRowsToConfigResult =
  | {
      ok: true;
      config: BitableConfig;
    }
  | {
      ok: false;
      kind: "pinned_row_violation" | "validation_error";
      error: string;
    };

export interface RoleRowsToConfigOptions {
  readonly isGlobal: boolean;
  readonly baseConfig?: BitableConfig;
  /**
   * Required when `isGlobal: false` to cross-check cross-provider override constraints
   * via `resolveEffectiveConfigFromLayers({ globalConfig, projectOverrideConfig })`.
   */
  readonly globalConfig?: BitableConfig;
}

function parseWorkflowRow(
  role: "orchestrator" | "subagent",
  row: BitableRecordFields,
):
  | { ok: true; value: BitableWorkflowRoleConfig | undefined }
  | { ok: false; error: string } {
  const prefix = `/workflow/${role}`;
  const provider = readCellString(row[CONFIG_TABLE_FIELDS.providerOrHarness]);
  const model = readCellString(row[CONFIG_TABLE_FIELDS.model]);
  const thinkingRaw = readCellString(row[CONFIG_TABLE_FIELDS.thinkingLevel]);
  const permissionRaw = readCellString(row[CONFIG_TABLE_FIELDS.permission]);
  const extraRaw = readCellString(row[CONFIG_TABLE_FIELDS.extra]);

  if (permissionRaw.length > 0) {
    return {
      ok: false,
      error: `${prefix}/permission: "${CONFIG_TABLE_FIELDS.permission}" must be empty for workflow role "${role}"`,
    };
  }
  if (provider.length > 0 && !SAFE_PROVIDER_ID_REGEX.test(provider)) {
    return {
      ok: false,
      error: `${prefix}/provider: Invalid provider identifier "${provider}"`,
    };
  }
  if (model.length > 0 && !SAFE_MODEL_ID_REGEX.test(model)) {
    return {
      ok: false,
      error: `${prefix}/model: Invalid model identifier "${model}"`,
    };
  }
  if (thinkingRaw.length > 0 && !THINKING_LEVEL_SET.has(thinkingRaw)) {
    return {
      ok: false,
      error: `${prefix}/thinkingLevel: Invalid thinking level "${thinkingRaw}" (expected one of: ${THINKING_LEVEL_VALUES.join(", ")})`,
    };
  }

  const parsedExtra = parseWorkflowExtraOptions(extraRaw);
  if (!parsedExtra.ok) {
    return {
      ok: false,
      error: `${prefix}/extra: ${parsedExtra.error}`,
    };
  }

  const candidate: BitableWorkflowRoleConfig = {
    ...parsedExtra.extra,
    ...(provider.length > 0 ? { provider } : {}),
    ...(model.length > 0 ? { model } : {}),
    ...(thinkingRaw.length > 0
      ? { thinkingLevel: thinkingRaw as BitableThinkingLevel }
      : {}),
  };

  if (Object.keys(candidate).length === 0) {
    return { ok: true, value: undefined };
  }

  if (!Value.Check(WorkflowRoleConfigSchema, candidate)) {
    return {
      ok: false,
      error: `${prefix}: ${formatTypeboxErrors(WorkflowRoleConfigSchema, candidate)}`,
    };
  }

  return { ok: true, value: candidate };
}

function parseDevelopmentRow(
  role: "coder" | "reviewer",
  row: BitableRecordFields,
):
  | { ok: true; value: BitableDevelopmentRoleConfig | undefined }
  | { ok: false; error: string } {
  const prefix = `/development/${role}`;
  const harnessRaw = readCellString(row[CONFIG_TABLE_FIELDS.providerOrHarness]);
  const model = readCellString(row[CONFIG_TABLE_FIELDS.model]);
  const thinkingRaw = readCellString(row[CONFIG_TABLE_FIELDS.thinkingLevel]);
  const permissionRaw = readCellString(row[CONFIG_TABLE_FIELDS.permission]);
  const extraRaw = readCellString(row[CONFIG_TABLE_FIELDS.extra]);

  if (harnessRaw.length > 0 && !CODING_HARNESS_SET.has(harnessRaw)) {
    return {
      ok: false,
      error: `${prefix}/harness: Invalid coding harness "${harnessRaw}" (expected one of: ${CODING_HARNESS_VALUES.join(", ")})`,
    };
  }
  if (model.length > 0 && !SAFE_MODEL_ID_REGEX.test(model)) {
    return {
      ok: false,
      error: `${prefix}/model: Invalid model identifier "${model}"`,
    };
  }
  if (thinkingRaw.length > 0 && !THINKING_LEVEL_SET.has(thinkingRaw)) {
    return {
      ok: false,
      error: `${prefix}/thinkingLevel: Invalid thinking level "${thinkingRaw}" (expected one of: ${THINKING_LEVEL_VALUES.join(", ")})`,
    };
  }
  if (permissionRaw.length > 0 && !DEVELOPMENT_PERMISSION_SET.has(permissionRaw)) {
    return {
      ok: false,
      error: `${prefix}/permission: Invalid permission "${permissionRaw}" (expected one of: ${DEVELOPMENT_PERMISSION_VALUES.join(", ")})`,
    };
  }

  const parsedArgs = parseCliArgsString(extraRaw);
  if (!parsedArgs.ok) {
    return {
      ok: false,
      error: `${prefix}/args: ${parsedArgs.error}`,
    };
  }

  const candidate: BitableDevelopmentRoleConfig = {
    ...(harnessRaw.length > 0 ? { harness: harnessRaw as AllowedCodingHarness } : {}),
    ...(model.length > 0 ? { model } : {}),
    ...(thinkingRaw.length > 0
      ? { thinkingLevel: thinkingRaw as BitableThinkingLevel }
      : {}),
    ...(permissionRaw.length > 0
      ? { permission: permissionRaw as BitableDevelopmentPermission }
      : {}),
    ...(parsedArgs.args.length > 0 ? { args: parsedArgs.args } : {}),
  };

  if (Object.keys(candidate).length === 0) {
    return { ok: true, value: undefined };
  }

  if (!Value.Check(DevelopmentRoleConfigSchema, candidate)) {
    return {
      ok: false,
      error: `${prefix}: ${formatTypeboxErrors(DevelopmentRoleConfigSchema, candidate)}`,
    };
  }

  return { ok: true, value: candidate };
}

/**
 * Parses and validates the 4 ordered symmetric role rows (`orchestrator`, `subagent`,
 * `coder`, `reviewer`) from `SpecOvO Global Config` or a project's `Project Config Table`.
 *
 * - Rejects any row deletion, renaming, reordering, duplication, or 5th row addition with
 *   `kind: "pinned_row_violation"`.
 * - Enforces `ConfigSchema` + `assertNoEmbeddedSecrets`, plus `assertGlobalBaselineConfig`
 *   for global configs (`isGlobal: true`) and `resolveEffectiveConfigFromLayers` for
 *   per-project override configs (`isGlobal: false`).
 */
export function roleRowsToConfig(
  rows: readonly BitableRecordFields[],
  options: RoleRowsToConfigOptions,
): RoleRowsToConfigResult {
  const tableLabel = options.isGlobal
    ? GLOBAL_AGENT_CONFIG_TABLE_NAME
    : PROJECT_CONFIG_TABLE_NAME;

  if (rows.length !== PINNED_CONFIG_ROLES.length) {
    const actualRoles = rows
      .map((r) => readCellString(r[CONFIG_TABLE_FIELDS.role]) || "<empty>")
      .join(", ");
    return {
      ok: false,
      kind: "pinned_row_violation",
      error: `${tableLabel} must contain strictly the 4 pinned role rows (${PINNED_CONFIG_ROLES.join(", ")}); received ${rows.length} row(s) [${actualRoles}]`,
    };
  }

  for (let idx = 0; idx < PINNED_CONFIG_ROLES.length; idx += 1) {
    const expectedRole: PinnedConfigRole = PINNED_CONFIG_ROLES[idx]!;
    const actualRole = readCellString(rows[idx]![CONFIG_TABLE_FIELDS.role]);
    if (actualRole !== expectedRole) {
      return {
        ok: false,
        kind: "pinned_row_violation",
        error: `Pinned row ${idx + 1} Role in ${tableLabel} must remain "${expectedRole}" (received "${actualRole || "<empty>"}")`,
      };
    }
  }

  const orchParsed = parseWorkflowRow("orchestrator", rows[0]!);
  if (!orchParsed.ok) {
    return { ok: false, kind: "validation_error", error: orchParsed.error };
  }
  const subParsed = parseWorkflowRow("subagent", rows[1]!);
  if (!subParsed.ok) {
    return { ok: false, kind: "validation_error", error: subParsed.error };
  }
  const coderParsed = parseDevelopmentRow("coder", rows[2]!);
  if (!coderParsed.ok) {
    return { ok: false, kind: "validation_error", error: coderParsed.error };
  }
  const reviewerParsed = parseDevelopmentRow("reviewer", rows[3]!);
  if (!reviewerParsed.ok) {
    return { ok: false, kind: "validation_error", error: reviewerParsed.error };
  }

  const candidateConfig = normalizeConfigOverrides({
    ...(options.baseConfig?.$schema ? { $schema: options.baseConfig.$schema } : {}),
    workflow: {
      ...(orchParsed.value ? { orchestrator: orchParsed.value } : {}),
      ...(subParsed.value ? { subagent: subParsed.value } : {}),
    },
    development: {
      ...(coderParsed.value ? { coder: coderParsed.value } : {}),
      ...(reviewerParsed.value ? { reviewer: reviewerParsed.value } : {}),
    },
  });

  try {
    assertNoEmbeddedSecrets(candidateConfig);
  } catch (err) {
    if (err instanceof SecretIsolationError) {
      return { ok: false, kind: "validation_error", error: err.message };
    }
    throw err;
  }

  if (!Value.Check(ConfigSchema, candidateConfig)) {
    return {
      ok: false,
      kind: "validation_error",
      error: formatTypeboxErrors(ConfigSchema, candidateConfig),
    };
  }

  if (options.isGlobal) {
    try {
      assertGlobalBaselineConfig(candidateConfig);
      resolveEffectiveConfigFromLayers({ globalConfig: candidateConfig });
    } catch (err) {
      if (err instanceof SchemaValidationError) {
        return { ok: false, kind: "validation_error", error: err.message };
      }
      throw err;
    }
  } else if (options.globalConfig) {
    try {
      resolveEffectiveConfigFromLayers({
        globalConfig: options.globalConfig,
        projectOverrideConfig: candidateConfig,
      });
    } catch (err) {
      if (err instanceof SchemaValidationError) {
        return { ok: false, kind: "validation_error", error: err.message };
      }
      throw err;
    }
  }

  return {
    ok: true,
    config: candidateConfig,
  };
}

/**
 * Convenience wrapper for Tier-1 `SpecOvO Global Config` serialization.
 */
export function globalConfigToRows(config: BitableConfig): BitableRecordFields[] {
  assertGlobalBaselineConfig(config);
  return configToRoleRows(config);
}

/**
 * Convenience wrapper for Tier-1 `SpecOvO Global Config` parsing.
 */
export function rowsToGlobalConfig(
  rows: readonly BitableRecordFields[],
  baseConfig?: BitableConfig,
): RoleRowsToConfigResult {
  return roleRowsToConfig(rows, { isGlobal: true, baseConfig });
}

// -----------------------------------------------------------------------------
// Compact Per-Task `Coder` & `Reviewer` Override Formatting & Parsing
// -----------------------------------------------------------------------------

function splitSpacedSlashSegments(
  input: string,
): { ok: true; segments: string[] } | { ok: false; error: string } {
  const segments: string[] = [];
  let current = "";
  let inQuote: "'" | '"' | null = null;

  for (let idx = 0; idx < input.length; idx += 1) {
    const ch = input[idx]!;
    if (inQuote !== null) {
      current += ch;
      if (ch === "\\" && inQuote === '"' && idx + 1 < input.length) {
        idx += 1;
        current += input[idx]!;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }

    if (input.slice(idx, idx + 3) === " / ") {
      segments.push(current.trim());
      current = "";
      idx += 2;
      continue;
    }

    current += ch;
  }

  if (inQuote !== null) {
    return { ok: false, error: `Unclosed quote (${inQuote}) in compact override` };
  }
  segments.push(current.trim());

  if (segments.some((seg) => seg.length === 0)) {
    return {
      ok: false,
      error:
        'Empty segment in compact override (expected "harness" or "harness / model / thinkingLevel / permission / args")',
    };
  }

  return { ok: true, segments };
}

/**
 * Formats a per-task `DevelopmentRoleConfig` override into a compact single-cell string
 * for `Changes Flow Table` `Coder` / `Reviewer` columns using spaced `" / "` separators
 * so slash-qualified model IDs like `"openai-codex/gpt-5"` remain intact.
 *
 * - `undefined` -> `""`
 * - `{ harness: "pi" }` -> `"pi"`
 * - `{ harness: "pi", model: "openai-codex/gpt-5" }` -> `"pi / openai-codex/gpt-5"`
 * - `{ harness: "claude", model: "claude-opus-4-6", thinkingLevel: "high" }` -> `"claude / claude-opus-4-6 / high"`
 * - `{ harness: "codex", model: "gpt-5-codex", thinkingLevel: "high", permission: "ask" }` -> `"codex / gpt-5-codex / high / ask"`
 * - Partial overrides without `harness` (e.g. `{ thinkingLevel: "high" }` from chat) serialize
 *   losslessly as compact JSON `{"thinkingLevel":"high"}`.
 */
export function formatCompactDevelopmentOverride(
  override: BitableDevelopmentRoleConfig | undefined,
): string {
  if (!override) {
    return "";
  }
  const hasHarness = override.harness !== undefined;
  const hasModel = override.model !== undefined && override.model.length > 0;
  const hasThinking = override.thinkingLevel !== undefined;
  const hasPermission = override.permission !== undefined;
  const hasArgs = override.args !== undefined && override.args.length > 0;
  const hasExplicitEmptyArgs = override.args !== undefined && override.args.length === 0;

  if (!hasHarness && !hasModel && !hasThinking && !hasPermission && !hasArgs) {
    return "";
  }

  // Fallback to lossless JSON if harness is omitted (partial chat override) or if positional args
  // do not begin with a CLI `-` flag or explicitly carry empty `args: []`.
  if (
    !hasHarness ||
    hasExplicitEmptyArgs ||
    (hasArgs && !override.args![0]!.startsWith("-"))
  ) {
    return JSON.stringify(override);
  }

  const segments: string[] = [override.harness!];
  if (hasModel) {
    segments.push(override.model!);
  }
  if (hasThinking) {
    segments.push(override.thinkingLevel!);
  }
  if (hasPermission) {
    segments.push(override.permission!);
  }
  if (hasArgs) {
    segments.push(formatCliArgsArray(override.args));
  }
  return segments.join(" / ");
}

/**
 * Parses and validates a compact `Changes Flow Table` `Coder` / `Reviewer` cell value
 * against `DevelopmentRoleConfigSchema`.
 */
export function parseCompactDevelopmentOverride(
  raw: string,
):
  | { ok: true; value: BitableDevelopmentRoleConfig | undefined }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (/[\x00\r\n]/.test(trimmed)) {
    return {
      ok: false,
      error: "Compact development override must not contain control or newline characters",
    };
  }

  if (trimmed.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: "Malformed JSON in compact development override" };
    }
    if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
      return { ok: false, error: "JSON development override must be an object" };
    }
    try {
      assertNoEmbeddedSecrets(parsedJson);
    } catch (err) {
      if (err instanceof SecretIsolationError) {
        return { ok: false, error: err.message };
      }
      throw err;
    }
    if (!Value.Check(DevelopmentRoleConfigSchema, parsedJson)) {
      return {
        ok: false,
        error: formatTypeboxErrors(DevelopmentRoleConfigSchema, parsedJson),
      };
    }
    const candidate = parsedJson as BitableDevelopmentRoleConfig;
    if (candidate.model !== undefined && !SAFE_MODEL_ID_REGEX.test(candidate.model)) {
      return { ok: false, error: `Invalid model identifier "${candidate.model}"` };
    }
    if (
      candidate.args !== undefined &&
      candidate.args.some((arg) => /[\x00\r\n]/.test(arg))
    ) {
      return {
        ok: false,
        error: "CLI arguments must not contain control or newline characters",
      };
    }
    if (Object.keys(candidate).length === 0) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: candidate };
  }

  const split = splitSpacedSlashSegments(trimmed);
  if (!split.ok) {
    return { ok: false, error: split.error };
  }

  const [harnessRaw, ...restSegments] = split.segments;
  if (!harnessRaw || !CODING_HARNESS_SET.has(harnessRaw)) {
    return {
      ok: false,
      error: `Invalid coding harness "${harnessRaw ?? ""}" (expected one of: ${CODING_HARNESS_VALUES.join(", ")}; separate segments with spaced " / ")`,
    };
  }

  const candidate: BitableDevelopmentRoleConfig = {
    harness: harnessRaw as AllowedCodingHarness,
  };

  // Ordered slots after harness (0): 1=model, 2=thinkingLevel, 3=permission, 4=args
  let cursorSlot = 1;
  for (let idx = 0; idx < restSegments.length; idx += 1) {
    const seg = restSegments[idx]!;
    const isLast = idx === restSegments.length - 1;

    if (cursorSlot <= 2 && THINKING_LEVEL_SET.has(seg)) {
      candidate.thinkingLevel = seg as BitableThinkingLevel;
      cursorSlot = 3;
      continue;
    }

    if (cursorSlot <= 3 && DEVELOPMENT_PERMISSION_SET.has(seg)) {
      candidate.permission = seg as BitableDevelopmentPermission;
      cursorSlot = 4;
      continue;
    }

    if (cursorSlot === 1 && !seg.startsWith("-") && !seg.startsWith('"') && !seg.startsWith("'")) {
      if (!SAFE_MODEL_ID_REGEX.test(seg)) {
        return {
          ok: false,
          error: `Invalid model identifier "${seg}"`,
        };
      }
      candidate.model = seg;
      cursorSlot = 2;
      continue;
    }

    if (cursorSlot <= 4 && isLast) {
      const parsedArgs = parseCliArgsString(seg);
      if (!parsedArgs.ok) {
        return { ok: false, error: parsedArgs.error };
      }
      if (parsedArgs.args.length > 0 && parsedArgs.args[0]!.startsWith("-")) {
        candidate.args = parsedArgs.args;
        cursorSlot = 5;
        continue;
      }
    }

    if (cursorSlot === 2) {
      return {
        ok: false,
        error: `Invalid thinking level or permission "${seg}" (expected thinkingLevel in ${THINKING_LEVEL_VALUES.join("|")}, permission in ${DEVELOPMENT_PERMISSION_VALUES.join("|")}, or CLI flags starting with "-")`,
      };
    }
    if (cursorSlot === 3) {
      return {
        ok: false,
        error: `Invalid permission "${seg}" (expected one of: ${DEVELOPMENT_PERMISSION_VALUES.join(", ")}, or CLI flags starting with "-")`,
      };
    }
    return {
      ok: false,
      error: `Invalid CLI arguments segment "${seg}" (CLI flag arguments must start with "-")`,
    };
  }

  try {
    assertNoEmbeddedSecrets(candidate);
  } catch (err) {
    if (err instanceof SecretIsolationError) {
      return { ok: false, error: err.message };
    }
    throw err;
  }

  if (!Value.Check(DevelopmentRoleConfigSchema, candidate)) {
    return {
      ok: false,
      error: formatTypeboxErrors(DevelopmentRoleConfigSchema, candidate),
    };
  }

  return { ok: true, value: candidate };
}

// -----------------------------------------------------------------------------
// Tier-3 `Changes Flow Table` (`projects/<id>/state/<slug>.jsonc`) Mapping
// -----------------------------------------------------------------------------

/**
 * Determines which Gate checkpoint (`gate1` vs `gate2`) is currently displayed/controlled
 * in `Changes Flow Table` for `task`.
 */
export function resolveActiveGateKey(task: BitableTaskState): BitableGateKey {
  if (
    task.stage === "outcome_review" ||
    task.stage === "merging" ||
    task.stage === "merged" ||
    task.stage === "reverted"
  ) {
    return "gate2";
  }
  if (
    task.approvalState.gate2 !== undefined &&
    task.stage !== "plan_review" &&
    task.stage !== "intake" &&
    task.stage !== "initializing"
  ) {
    return "gate2";
  }
  return "gate1";
}

export function getActiveGateRecord(
  task: BitableTaskState,
): BitableGateApprovalRecord | undefined {
  return task.approvalState[resolveActiveGateKey(task)];
}

export function approvalStatusToBitableAction(
  status: BitableGateApprovalStatus | undefined,
): string {
  switch (status) {
    case "approved":
      return "Approve";
    case "changes_requested":
      return "Request Changes";
    case "rejected":
      return "Reject";
    case "pending":
    default:
      return "Pending";
  }
}

export function formatTitleAndThreadDisplay(task: BitableTaskState): string {
  const label = task.title?.trim() || task.slug;
  return `${label} (thread:${task.threadId})`;
}

export function formatReviewDocDisplay(task: BitableTaskState): string {
  const gateKey = resolveActiveGateKey(task);
  const docToken =
    task.reviewDocToken?.trim() ||
    (gateKey === "gate2" ? task.gate2DocToken?.trim() : task.gate1DocToken?.trim()) ||
    "";
  return docToken ? `docx:${docToken}` : "";
}

export function formatFlaggedDecisionSummary(task: BitableTaskState): string {
  if (!task.flaggedDecisions || task.flaggedDecisions.length === 0) {
    return "";
  }
  return task.flaggedDecisions.map((item, idx) => `${idx + 1}. ${item}`).join("\n");
}

export function formatAbandonCloseCell(stage: BitableTaskStage): string {
  if (stage === "abandoned") {
    return "Abandon & Close";
  }
  return "";
}

export function formatOneClickRevertCell(stage: BitableTaskStage): string {
  if (stage === "reverted") {
    return "Reverted";
  }
  return "";
}

/**
 * Serializes Tier-3 `projects/<id>/state/<slug>.jsonc` into its `Changes Flow Table` row.
 */
export function taskStateToRow(task: BitableTaskState): BitableRecordFields {
  assert(
    Value.Check(TaskStateSchema, task),
    `Invalid TaskState: ${formatTypeboxErrors(TaskStateSchema, task)}`,
  );

  const activeGate = getActiveGateRecord(task);

  return {
    [CHANGES_FLOW_FIELDS.changeSlug]: task.slug,
    [CHANGES_FLOW_FIELDS.changeTitleOrThread]: formatTitleAndThreadDisplay(task),
    [CHANGES_FLOW_FIELDS.requester]: task.requesterId,
    [CHANGES_FLOW_FIELDS.currentStage]: task.stage,
    [CHANGES_FLOW_FIELDS.reviewCloudDoc]: formatReviewDocDisplay(task),
    [CHANGES_FLOW_FIELDS.riskTier]: task.riskTier ? RISK_TIER_LABELS[task.riskTier] : "",
    [CHANGES_FLOW_FIELDS.flaggedDecisionSummary]: formatFlaggedDecisionSummary(task),
    [CHANGES_FLOW_FIELDS.approvalAction]: approvalStatusToBitableAction(
      activeGate?.status,
    ),
    [CHANGES_FLOW_FIELDS.approvalRemark]: activeGate?.remark ?? "",
    [CHANGES_FLOW_FIELDS.coder]: formatCompactDevelopmentOverride(task.coder),
    [CHANGES_FLOW_FIELDS.reviewer]: formatCompactDevelopmentOverride(task.reviewer),
    [CHANGES_FLOW_FIELDS.abandonOrClose]: formatAbandonCloseCell(task.stage),
    [CHANGES_FLOW_FIELDS.oneClickRevert]: formatOneClickRevertCell(task.stage),
  };
}

/**
 * Computes which field names actually differ between a base canonical row and an edited row.
 */
export function diffChangedFieldNames(
  canonicalRow: BitableRecordFields,
  incomingPartialOrFullFields: BitableRecordFields,
): string[] {
  const merged: BitableRecordFields = {
    ...canonicalRow,
    ...incomingPartialOrFullFields,
  };
  const changed: string[] = [];
  const allKeys = new Set([...Object.keys(canonicalRow), ...Object.keys(merged)]);
  for (const key of allKeys) {
    if (readCellString(canonicalRow[key]) !== readCellString(merged[key])) {
      changed.push(key);
    }
  }
  return changed;
}

export type ChangesFlowEditEvaluation =
  | {
      ok: true;
      nextTask: BitableTaskState;
      approvalDecision?: {
        gate: BitableGateKey;
        decision: "approved" | "changes_requested" | "rejected";
        remark: string;
        riskTier: BitableRiskTier;
        checkedDecisions: string[];
      };
      lifecycleAction?: "abandon_and_close";
      triggerPairedRevert: boolean;
    }
  | {
      ok: false;
      kind:
        | "permission_denied"
        | "anti_rubber_stamp_blocked"
        | "validation_error";
      error: string;
      unconfirmedChecklistItems?: string[];
      riskTier?: BitableRiskTier;
    };

/**
 * Deterministically evaluates an inbound edit to a row in `Changes Flow Table`, enforcing:
 * 1. Read-only display column integrity (no manual forging of stage, risk tier, requester, etc.)
 * 2. Role & own-row authorization (`Maintainer` full control vs `Member` own-row `Abandon / Close` only)
 * 3. `🟡` / `🔴` anti-rubber-stamp mandatory non-empty confirmation remark guard on `Approve`
 * 4. Compact `Coder` / `Reviewer` per-task override parsing & `DevelopmentRoleConfigSchema` validation
 * 5. `Maintainer`-only `One-Click Revert` precondition verification on merged tasks
 */
export function evaluateChangesFlowRowEdit(params: {
  incomingFields: BitableRecordFields;
  currentTask: BitableTaskState;
  operatorId: string;
  operatorRole: "maintainer" | "member";
  nowIso?: string;
}): ChangesFlowEditEvaluation {
  const {
    incomingFields,
    currentTask,
    operatorId,
    operatorRole,
    nowIso = new Date().toISOString(),
  } = params;

  const canonicalRow = taskStateToRow(currentTask);
  const mergedRow: BitableRecordFields = {
    ...canonicalRow,
    ...incomingFields,
  };
  const changedFields = diffChangedFieldNames(canonicalRow, mergedRow);

  const validFieldSet = new Set<string>(Object.values(CHANGES_FLOW_FIELDS));
  for (const field of changedFields) {
    if (!validFieldSet.has(field)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Unknown column "${field}" in ${CHANGES_FLOW_TABLE_NAME}`,
      };
    }
  }

  // Member strict dual-lock enforcement: only own-row `Abandon / Close`
  if (operatorRole === "member") {
    if (currentTask.requesterId !== operatorId) {
      return {
        ok: false,
        kind: "permission_denied",
        error: `Project Member "${operatorId}" cannot edit task "${currentTask.slug}" requested by "${currentTask.requesterId}"`,
      };
    }
    const unauthorizedMemberFields = changedFields.filter(
      (field) => field !== CHANGES_FLOW_FIELDS.abandonOrClose,
    );
    if (unauthorizedMemberFields.length > 0) {
      return {
        ok: false,
        kind: "permission_denied",
        error: `Project Member "${operatorId}" is only authorized to edit "${CHANGES_FLOW_FIELDS.abandonOrClose}" on own rows (attempted: ${unauthorizedMemberFields.join(", ")})`,
      };
    }
  }

  // Even Maintainers cannot manually overwrite display-only system columns in Bitable
  const tamperedDisplayFields = changedFields.filter((field) =>
    DISPLAY_ONLY_CHANGES_FLOW_FIELD_SET.has(field),
  );
  if (tamperedDisplayFields.length > 0) {
    return {
      ok: false,
      kind: "validation_error",
      error: `Display-only columns cannot be manually edited in ${CHANGES_FLOW_TABLE_NAME}: ${tamperedDisplayFields.join(", ")}`,
    };
  }

  const gateKey = resolveActiveGateKey(currentTask);
  const prevGateRecord = currentTask.approvalState[gateKey];

  let nextStage: BitableTaskStage = currentTask.stage;
  let nextCoder: BitableDevelopmentRoleConfig | undefined = currentTask.coder;
  let nextReviewer: BitableDevelopmentRoleConfig | undefined = currentTask.reviewer;
  let nextGateRecord: BitableGateApprovalRecord | undefined = prevGateRecord
    ? { ...prevGateRecord }
    : undefined;
  let nextCheckedDecisions: string[] = [...currentTask.checkedDecisions];

  let approvalDecision:
    | {
        gate: BitableGateKey;
        decision: "approved" | "changes_requested" | "rejected";
        remark: string;
        riskTier: BitableRiskTier;
        checkedDecisions: string[];
      }
    | undefined;
  let lifecycleAction: "abandon_and_close" | undefined;
  let triggerPairedRevert = false;

  // 1. Evaluate compact `Coder` and `Reviewer` per-task overrides
  if (changedFields.includes(CHANGES_FLOW_FIELDS.coder)) {
    const rawCoder = readCellString(mergedRow[CHANGES_FLOW_FIELDS.coder]);
    const parsedCoder = parseCompactDevelopmentOverride(rawCoder);
    if (!parsedCoder.ok) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/coder: ${parsedCoder.error}`,
      };
    }
    nextCoder = parsedCoder.value;
  }

  if (changedFields.includes(CHANGES_FLOW_FIELDS.reviewer)) {
    const rawReviewer = readCellString(mergedRow[CHANGES_FLOW_FIELDS.reviewer]);
    const parsedReviewer = parseCompactDevelopmentOverride(rawReviewer);
    if (!parsedReviewer.ok) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/reviewer: ${parsedReviewer.error}`,
      };
    }
    nextReviewer = parsedReviewer.value;
  }

  // 2. Evaluate `Approval Confirmation / Rejection Remark` & `Approval Action`
  const remarkRaw = readCellString(mergedRow[CHANGES_FLOW_FIELDS.approvalRemark]);
  if (changedFields.includes(CHANGES_FLOW_FIELDS.approvalRemark)) {
    nextGateRecord = {
      status: nextGateRecord?.status ?? "pending",
      ...(nextGateRecord ?? {}),
      remark: remarkRaw,
    };
  }

  if (changedFields.includes(CHANGES_FLOW_FIELDS.approvalAction)) {
    const action = readCellString(mergedRow[CHANGES_FLOW_FIELDS.approvalAction]);
    if (
      !APPROVAL_ACTION_OPTIONS.includes(
        action as (typeof APPROVAL_ACTION_OPTIONS)[number],
      )
    ) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/approvalState/${gateKey}/status: Invalid Approval Action "${action}" (expected one of: ${APPROVAL_ACTION_OPTIONS.join(", ")})`,
      };
    }

    const isAtApprovalGate =
      currentTask.stage === "plan_review" || currentTask.stage === "outcome_review";

    if (action !== "Pending" && !isAtApprovalGate) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Task "${currentTask.slug}" is in stage "${currentTask.stage}" and is not awaiting Gate-1 or Gate-2 approval`,
      };
    }

    const activeGateKey: BitableGateKey =
      currentTask.stage === "outcome_review" ? "gate2" : "gate1";
    const effectiveRiskTier: BitableRiskTier = currentTask.riskTier ?? "green";

    if (action === "Approve") {
      // Anti-Rubber-Stamp Guard for `🟡` (`yellow`) and `🔴` (`red`) tasks!
      if (effectiveRiskTier === "yellow" || effectiveRiskTier === "red") {
        if (remarkRaw.trim().length === 0) {
          const flagged = currentTask.flaggedDecisions;
          const alreadyChecked = new Set(currentTask.checkedDecisions);
          const unconfirmed = flagged.filter((item) => !alreadyChecked.has(item));
          const itemsToReport =
            unconfirmed.length > 0
              ? unconfirmed
              : flagged.length > 0
                ? [...flagged]
                : [
                    effectiveRiskTier === "red"
                      ? "Explicit override rationale required for 🔴 Blocking Issue"
                      : "Explicit decision confirmation required for 🟡 risk items",
                  ];
          return {
            ok: false,
            kind: "anti_rubber_stamp_blocked",
            riskTier: effectiveRiskTier,
            unconfirmedChecklistItems: itemsToReport,
            error: `Approving a ${RISK_TIER_LABELS[effectiveRiskTier]} task in Bitable requires a non-empty "${CHANGES_FLOW_FIELDS.approvalRemark}" cell (or ticking all checker items in the DM approval card)`,
          };
        }
      }

      nextCheckedDecisions = [...currentTask.flaggedDecisions];
      nextGateRecord = {
        ...(currentTask.approvalState[activeGateKey] ?? {}),
        status: "approved",
        approvedBy: operatorId,
        decidedAt: nowIso,
        remark: remarkRaw,
      };
      approvalDecision = {
        gate: activeGateKey,
        decision: "approved",
        remark: remarkRaw,
        riskTier: effectiveRiskTier,
        checkedDecisions: nextCheckedDecisions,
      };
    } else if (action === "Request Changes") {
      nextGateRecord = {
        ...(currentTask.approvalState[activeGateKey] ?? {}),
        status: "changes_requested",
        approvedBy: operatorId,
        decidedAt: nowIso,
        remark: remarkRaw,
      };
      approvalDecision = {
        gate: activeGateKey,
        decision: "changes_requested",
        remark: remarkRaw,
        riskTier: effectiveRiskTier,
        checkedDecisions: nextCheckedDecisions,
      };
    } else if (action === "Reject") {
      nextGateRecord = {
        ...(currentTask.approvalState[activeGateKey] ?? {}),
        status: "rejected",
        approvedBy: operatorId,
        decidedAt: nowIso,
        remark: remarkRaw,
      };
      approvalDecision = {
        gate: activeGateKey,
        decision: "rejected",
        remark: remarkRaw,
        riskTier: effectiveRiskTier,
        checkedDecisions: nextCheckedDecisions,
      };
    } else {
      nextGateRecord = {
        ...(currentTask.approvalState[activeGateKey] ?? {}),
        status: "pending",
        remark: remarkRaw,
      };
    }
  }

  // 3. Evaluate `Abandon / Close`
  if (changedFields.includes(CHANGES_FLOW_FIELDS.abandonOrClose)) {
    const abandonAction = readCellString(mergedRow[CHANGES_FLOW_FIELDS.abandonOrClose]);
    if (
      currentTask.stage === "merged" ||
      currentTask.stage === "reverted" ||
      currentTask.stage === "abandoned"
    ) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Cannot abandon or close task "${currentTask.slug}" in terminal stage "${currentTask.stage}"`,
      };
    }
    if (abandonAction === "Abandon & Close") {
      nextStage = "abandoned";
      lifecycleAction = "abandon_and_close";
    } else {
      return {
        ok: false,
        kind: "validation_error",
        error: `Invalid "${CHANGES_FLOW_FIELDS.abandonOrClose}" value "${abandonAction}" (expected "Abandon & Close")`,
      };
    }
  }

  // 4. Evaluate `Maintainer`-only `One-Click Revert`
  if (changedFields.includes(CHANGES_FLOW_FIELDS.oneClickRevert)) {
    if (operatorRole !== "maintainer") {
      return {
        ok: false,
        kind: "permission_denied",
        error: `Only Project Maintainers are authorized to trigger "${CHANGES_FLOW_FIELDS.oneClickRevert}"`,
      };
    }
    const revertCell = readCellString(mergedRow[CHANGES_FLOW_FIELDS.oneClickRevert]);
    if (revertCell !== "Revert") {
      return {
        ok: false,
        kind: "validation_error",
        error: `Invalid "${CHANGES_FLOW_FIELDS.oneClickRevert}" trigger "${revertCell}" (select "Revert" on a merged task)`,
      };
    }
    if (currentTask.stage !== "merged") {
      return {
        ok: false,
        kind: "validation_error",
        error: `One-Click Revert is only available for tasks in "merged" stage (current stage: "${currentTask.stage}")`,
      };
    }
    if (!currentTask.specCommitSha) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Merged task "${currentTask.slug}" is missing specCommitSha required for revert`,
      };
    }
    triggerPairedRevert = true;
  }

  const targetGateKey: BitableGateKey =
    approvalDecision?.gate ?? gateKey;
  const nextApprovalState = {
    ...currentTask.approvalState,
    ...(nextGateRecord !== undefined ? { [targetGateKey]: nextGateRecord } : {}),
  };

  const nextTask: BitableTaskState = {
    ...currentTask,
    stage: nextStage,
    checkedDecisions: nextCheckedDecisions,
    approvalState: nextApprovalState,
    updatedAt: nowIso,
  };

  if (nextCoder !== undefined) {
    nextTask.coder = nextCoder;
  } else {
    delete nextTask.coder;
  }

  if (nextReviewer !== undefined) {
    nextTask.reviewer = nextReviewer;
  } else {
    delete nextTask.reviewer;
  }

  if (!Value.Check(TaskStateSchema, nextTask)) {
    return {
      ok: false,
      kind: "validation_error",
      error: formatTypeboxErrors(TaskStateSchema, nextTask),
    };
  }

  return {
    ok: true,
    nextTask,
    approvalDecision,
    lifecycleAction,
    triggerPairedRevert,
  };
}

import assert from "node:assert/strict";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  CliAgentPresetSchema,
  CliEngineSchema,
  GlobalConfigSchema,
  OrchestratorConfigSchema,
  ProjectConfigSchema,
  TASK_STAGES,
  TaskStateSchema,
} from "../../storage/schemas.js";
import {
  BitableFieldType,
  type AllowedCliEngine,
  type BitableCellValue,
  type BitableCliPreset,
  type BitableFieldSchema,
  type BitableGateApprovalRecord,
  type BitableGateApprovalStatus,
  type BitableGateKey,
  type BitableGlobalConfig,
  type BitableOrchestratorConfig,
  type BitableProjectConfig,
  type BitableRecordFields,
  type BitableRiskTier,
  type BitableTaskStage,
  type BitableTaskState,
} from "./types.js";

export {
  GlobalConfigSchema as BitableGlobalConfigSchema,
  ProjectConfigSchema as BitableProjectConfigSchema,
  TaskStateSchema as BitableTaskStateSchema,
  CliAgentPresetSchema as BitableCliPresetSchema,
  OrchestratorConfigSchema as BitableOrchestratorSchema,
  CliEngineSchema as AllowedCliEngineSchema,
};

export const GLOBAL_CONFIG_BASE_NAME = "SpecOvO Global Config";
export const GLOBAL_AGENT_CONFIG_TABLE_NAME = "Global Agent Config";
export const PROJECT_CONTROL_BASE_PREFIX = "SpecOvO Project Control - ";
export const CHANGES_FLOW_TABLE_NAME = "Changes Flow Table";
export const PROJECT_CONFIG_TABLE_NAME = "Project Config Table";
export const PINNED_ORCHESTRATOR_ID = "orchestrator";
export const INHERIT_PROJECT_DEFAULT_OPTION = "(Inherit Default)";

export const GLOBAL_AGENT_FIELDS = {
  presetId: "Preset ID",
  engineOrProvider: "Engine / Provider",
  model: "Model",
  parametersOrArgs: "Parameters / Args",
} as const;

export const PROJECT_CONFIG_FIELDS = {
  projectId: "Project ID",
  baseBranch: "Base Branch",
  defaultCoder: "Default Coder",
  defaultReviewer: "Default Reviewer",
} as const;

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
  pauseOrCancel: "Pause / Cancel",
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

export const PAUSE_CANCEL_OPTIONS = [
  "Pause & Revise",
  "Abandon & Close",
] as const;

export const ONE_CLICK_REVERT_OPTIONS = [
  "Revert",
  "Reverted",
] as const;

export const TASK_STAGE_OPTIONS: readonly BitableTaskStage[] = TASK_STAGES;

const SAFE_PRESET_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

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

/**
 * Builds the canonical field schemas for the standalone single-sheet `Global Agent Config` table.
 */
export function buildGlobalAgentConfigFieldSchemas(): BitableFieldSchema[] {
  return [
    { fieldName: GLOBAL_AGENT_FIELDS.presetId, type: BitableFieldType.Text },
    { fieldName: GLOBAL_AGENT_FIELDS.engineOrProvider, type: BitableFieldType.Text },
    { fieldName: GLOBAL_AGENT_FIELDS.model, type: BitableFieldType.Text },
    { fieldName: GLOBAL_AGENT_FIELDS.parametersOrArgs, type: BitableFieldType.Text },
  ];
}

/**
 * Builds the canonical field schemas for a project's `Project Config Table` (Sheet B),
 * wiring `Default Coder` and `Default Reviewer` single-select options from Tier-1 `agents`.
 */
export function buildProjectConfigFieldSchemas(
  agentPresetKeys: readonly string[],
): BitableFieldSchema[] {
  const presetOptions = [...agentPresetKeys].map((name) => ({ name }));
  return [
    { fieldName: PROJECT_CONFIG_FIELDS.projectId, type: BitableFieldType.Text },
    { fieldName: PROJECT_CONFIG_FIELDS.baseBranch, type: BitableFieldType.Text },
    {
      fieldName: PROJECT_CONFIG_FIELDS.defaultCoder,
      type: BitableFieldType.SingleSelect,
      options: presetOptions,
    },
    {
      fieldName: PROJECT_CONFIG_FIELDS.defaultReviewer,
      type: BitableFieldType.SingleSelect,
      options: presetOptions,
    },
  ];
}

/**
 * Builds the canonical field schemas for a project's `Changes Flow Table` (Sheet A),
 * wiring per-task `Coder` and `Reviewer` override single-select options from Tier-1 `agents`.
 */
export function buildChangesFlowFieldSchemas(
  agentPresetKeys: readonly string[],
): BitableFieldSchema[] {
  const overrideOptions = [
    { name: INHERIT_PROJECT_DEFAULT_OPTION },
    ...[...agentPresetKeys].map((name) => ({ name })),
  ];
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
    {
      fieldName: CHANGES_FLOW_FIELDS.coder,
      type: BitableFieldType.SingleSelect,
      options: overrideOptions,
    },
    {
      fieldName: CHANGES_FLOW_FIELDS.reviewer,
      type: BitableFieldType.SingleSelect,
      options: overrideOptions,
    },
    {
      fieldName: CHANGES_FLOW_FIELDS.pauseOrCancel,
      type: BitableFieldType.SingleSelect,
      options: PAUSE_CANCEL_OPTIONS.map((name) => ({ name })),
    },
    {
      fieldName: CHANGES_FLOW_FIELDS.oneClickRevert,
      type: BitableFieldType.SingleSelect,
      options: ONE_CLICK_REVERT_OPTIONS.map((name) => ({ name })),
    },
  ];
}

function serializeOrchestratorParameters(
  params: BitableOrchestratorConfig["parameters"],
): string {
  if (!params || Object.keys(params).length === 0) {
    return "";
  }
  return JSON.stringify(params);
}

function parsePrimitiveScalar(rawVal: string): string | number | boolean {
  if (rawVal === "true") {
    return true;
  }
  if (rawVal === "false") {
    return false;
  }
  if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
    const num = Number(rawVal);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return rawVal;
}

function parseOrchestratorParameters(
  raw: string,
):
  | { ok: true; value: Record<string, string | number | boolean> | undefined }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (/[\x00]/.test(trimmed)) {
    return {
      ok: false,
      error: "Orchestrator parameters must not contain NUL characters",
    };
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {
          ok: false,
          error: "Orchestrator JSON parameters must be a flat JSON object",
        };
      }
      const record: Record<string, string | number | boolean> = {};
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          typeof val !== "string" &&
          typeof val !== "number" &&
          typeof val !== "boolean"
        ) {
          return {
            ok: false,
            error: `Orchestrator parameter "${key}" must be a string, number, or boolean`,
          };
        }
        record[key] = val;
      }
      return {
        ok: true,
        value: Object.keys(record).length > 0 ? record : undefined,
      };
    } catch {
      return {
        ok: false,
        error: "Malformed JSON in orchestrator Parameters / Args cell",
      };
    }
  }

  // Also support `--key value` or `key=value` tokens cleanly
  const tokenized = parseCliArgsString(trimmed);
  if (!tokenized.ok) {
    return { ok: false, error: tokenized.error };
  }
  const record: Record<string, string | number | boolean> = {};
  for (let idx = 0; idx < tokenized.args.length; idx += 1) {
    const tok = tokenized.args[idx]!;
    if (tok.includes("=")) {
      const eqPos = tok.indexOf("=");
      const rawKey = tok.slice(0, eqPos).replace(/^--?/, "");
      const rawVal = tok.slice(eqPos + 1);
      if (!rawKey) {
        return { ok: false, error: `Invalid parameter token "${tok}"` };
      }
      record[rawKey] = parsePrimitiveScalar(rawVal);
    } else if (tok.startsWith("-")) {
      const rawKey = tok.replace(/^--?/, "");
      if (!rawKey) {
        return { ok: false, error: `Invalid flag "${tok}"` };
      }
      const nextTok = tokenized.args[idx + 1];
      if (nextTok !== undefined && !nextTok.startsWith("-")) {
        record[rawKey] = parsePrimitiveScalar(nextTok);
        idx += 1;
      } else {
        record[rawKey] = true;
      }
    } else {
      return {
        ok: false,
        error: `Invalid orchestrator parameter "${tok}" (use JSON object or --key value pairs)`,
      };
    }
  }

  return {
    ok: true,
    value: Object.keys(record).length > 0 ? record : undefined,
  };
}

/**
 * Serializes Tier-1 `config.jsonc` into ordered Bitable rows for `Global Agent Config`:
 * - Row 1 (index 0) is ALWAYS the pinned `orchestrator` row.
 * - Rows 2..N are downstream CLI presets.
 */
export function globalConfigToRows(config: BitableGlobalConfig): BitableRecordFields[] {
  assert(
    Value.Check(GlobalConfigSchema, config),
    `Invalid GlobalConfig: ${formatTypeboxErrors(GlobalConfigSchema, config)}`,
  );

  const orchestratorRow: BitableRecordFields = {
    [GLOBAL_AGENT_FIELDS.presetId]: PINNED_ORCHESTRATOR_ID,
    [GLOBAL_AGENT_FIELDS.engineOrProvider]: config.orchestrator.provider,
    [GLOBAL_AGENT_FIELDS.model]: config.orchestrator.model,
    [GLOBAL_AGENT_FIELDS.parametersOrArgs]: serializeOrchestratorParameters(
      config.orchestrator.parameters,
    ),
  };

  const presetRows: BitableRecordFields[] = Object.entries(config.agents).map(
    ([presetKey, preset]) => ({
      [GLOBAL_AGENT_FIELDS.presetId]: presetKey,
      [GLOBAL_AGENT_FIELDS.engineOrProvider]: preset.cli,
      [GLOBAL_AGENT_FIELDS.model]: preset.model ?? "",
      [GLOBAL_AGENT_FIELDS.parametersOrArgs]: formatCliArgsArray(preset.args),
    }),
  );

  return [orchestratorRow, ...presetRows];
}

export type RowsToGlobalConfigResult =
  | {
      ok: true;
      config: BitableGlobalConfig;
      addedPresets: string[];
      removedPresets: string[];
    }
  | {
      ok: false;
      kind: "pinned_row_violation" | "validation_error";
      error: string;
    };

/**
 * Parses and validates ordered Bitable rows from `Global Agent Config` back into Tier-1 `config.jsonc`.
 * Strictly enforces that Row 1 is the pinned `orchestrator` row (neither deleted, renamed, nor duplicated).
 */
export function rowsToGlobalConfig(
  rows: readonly BitableRecordFields[],
  baseConfig: BitableGlobalConfig,
): RowsToGlobalConfigResult {
  if (rows.length === 0) {
    return {
      ok: false,
      kind: "pinned_row_violation",
      error: `Row 1 ("${PINNED_ORCHESTRATOR_ID}") cannot be deleted from ${GLOBAL_AGENT_CONFIG_TABLE_NAME}`,
    };
  }

  const row1 = rows[0]!;
  const row1Id = readCellString(row1[GLOBAL_AGENT_FIELDS.presetId]);
  if (row1Id !== PINNED_ORCHESTRATOR_ID) {
    return {
      ok: false,
      kind: "pinned_row_violation",
      error: `Row 1 Preset ID must remain "${PINNED_ORCHESTRATOR_ID}" (received "${row1Id || "<empty>"}")`,
    };
  }

  const orchProvider = readCellString(row1[GLOBAL_AGENT_FIELDS.engineOrProvider]);
  const orchModel = readCellString(row1[GLOBAL_AGENT_FIELDS.model]);
  const orchParamsRaw = readCellString(row1[GLOBAL_AGENT_FIELDS.parametersOrArgs]);

  if (!orchProvider || !SAFE_PRESET_KEY_REGEX.test(orchProvider)) {
    return {
      ok: false,
      kind: "validation_error",
      error: `/orchestrator/provider: Invalid or empty provider "${orchProvider}"`,
    };
  }
  if (!orchModel || !SAFE_MODEL_ID_REGEX.test(orchModel)) {
    return {
      ok: false,
      kind: "validation_error",
      error: `/orchestrator/model: Invalid or empty model "${orchModel}"`,
    };
  }

  const parsedOrchParams = parseOrchestratorParameters(orchParamsRaw);
  if (!parsedOrchParams.ok) {
    return {
      ok: false,
      kind: "validation_error",
      error: `/orchestrator/parameters: ${parsedOrchParams.error}`,
    };
  }

  const orchestrator: BitableOrchestratorConfig = {
    ...baseConfig.orchestrator,
    provider: orchProvider,
    model: orchModel,
  };
  if (parsedOrchParams.value !== undefined) {
    orchestrator.parameters = parsedOrchParams.value;
  } else {
    delete orchestrator.parameters;
  }

  if (!Value.Check(OrchestratorConfigSchema, orchestrator)) {
    return {
      ok: false,
      kind: "validation_error",
      error: `/orchestrator: ${formatTypeboxErrors(OrchestratorConfigSchema, orchestrator)}`,
    };
  }

  const agents: Record<string, BitableCliPreset> = {};
  for (let idx = 1; idx < rows.length; idx += 1) {
    const row = rows[idx]!;
    const presetId = readCellString(row[GLOBAL_AGENT_FIELDS.presetId]);
    const cliRaw = readCellString(row[GLOBAL_AGENT_FIELDS.engineOrProvider]);
    const model = readCellString(row[GLOBAL_AGENT_FIELDS.model]);
    const argsRaw = readCellString(row[GLOBAL_AGENT_FIELDS.parametersOrArgs]);

    if (presetId === PINNED_ORCHESTRATOR_ID) {
      return {
        ok: false,
        kind: "pinned_row_violation",
        error: `Duplicate "${PINNED_ORCHESTRATOR_ID}" row at position ${idx + 1} is prohibited`,
      };
    }
    if (!presetId || !SAFE_PRESET_KEY_REGEX.test(presetId)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/agents[${idx + 1}]/presetId: Invalid or empty Preset ID "${presetId}"`,
      };
    }
    if (Object.prototype.hasOwnProperty.call(agents, presetId)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/agents/${presetId}: Duplicate preset ID "${presetId}" at row ${idx + 1}`,
      };
    }
    if (model.length > 0 && !SAFE_MODEL_ID_REGEX.test(model)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/agents/${presetId}/model: Invalid model identifier "${model}"`,
      };
    }

    const parsedArgs = parseCliArgsString(argsRaw);
    if (!parsedArgs.ok) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/agents/${presetId}/args: ${parsedArgs.error}`,
      };
    }

    const prevPreset = baseConfig.agents[presetId];
    const candidatePreset: BitableCliPreset = {
      ...(prevPreset ?? {}),
      cli: cliRaw as AllowedCliEngine,
      args: parsedArgs.args,
    };
    if (model.length > 0) {
      candidatePreset.model = model;
    } else {
      delete candidatePreset.model;
    }

    if (!Value.Check(CliAgentPresetSchema, candidatePreset)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/agents/${presetId}: ${formatTypeboxErrors(CliAgentPresetSchema, candidatePreset)}`,
      };
    }

    agents[presetId] = candidatePreset;
  }

  const nextConfig: BitableGlobalConfig = {
    ...baseConfig,
    orchestrator,
    agents,
  };

  if (!Value.Check(GlobalConfigSchema, nextConfig)) {
    return {
      ok: false,
      kind: "validation_error",
      error: formatTypeboxErrors(GlobalConfigSchema, nextConfig),
    };
  }

  assert.equal(
    Object.prototype.hasOwnProperty.call(nextConfig.agents, PINNED_ORCHESTRATOR_ID),
    false,
    "Pinned orchestrator ID must never enter downstream CLI agents dictionary",
  );

  const prevKeys = new Set(Object.keys(baseConfig.agents));
  const nextKeys = new Set(Object.keys(agents));
  const addedPresets = [...nextKeys].filter((key) => !prevKeys.has(key));
  const removedPresets = [...prevKeys].filter((key) => !nextKeys.has(key));

  return {
    ok: true,
    config: nextConfig,
    addedPresets,
    removedPresets,
  };
}

/**
 * Serializes Tier-2 `projects/<id>/project.jsonc` into its single `Project Config Table` row.
 */
export function projectConfigToRow(project: BitableProjectConfig): BitableRecordFields {
  assert(
    Value.Check(ProjectConfigSchema, project),
    `Invalid ProjectConfig: ${formatTypeboxErrors(ProjectConfigSchema, project)}`,
  );
  return {
    [PROJECT_CONFIG_FIELDS.projectId]: project.id,
    [PROJECT_CONFIG_FIELDS.baseBranch]: project.baseBranch,
    [PROJECT_CONFIG_FIELDS.defaultCoder]: project.defaults.coder,
    [PROJECT_CONFIG_FIELDS.defaultReviewer]: project.defaults.reviewer,
  };
}

export type ApplyProjectRowResult =
  | {
      ok: true;
      project: BitableProjectConfig;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates and applies an inbound `Project Config Table` row edit onto `project.jsonc`.
 */
export function applyRowToProjectConfig(
  row: BitableRecordFields,
  currentProject: BitableProjectConfig,
  allowedAgentKeys: ReadonlySet<string>,
): ApplyProjectRowResult {
  const rowProjectId = readCellString(row[PROJECT_CONFIG_FIELDS.projectId]);
  if (rowProjectId !== currentProject.id) {
    return {
      ok: false,
      error: `/id: Read-only Project ID "${currentProject.id}" cannot be changed to "${rowProjectId}"`,
    };
  }

  const baseBranch = readCellString(row[PROJECT_CONFIG_FIELDS.baseBranch]);
  if (!isValidGitBranchName(baseBranch)) {
    return {
      ok: false,
      error: `/baseBranch: Invalid Git branch name "${baseBranch}"`,
    };
  }

  const defaultCoder = readCellString(row[PROJECT_CONFIG_FIELDS.defaultCoder]);
  const defaultReviewer = readCellString(row[PROJECT_CONFIG_FIELDS.defaultReviewer]);

  if (!allowedAgentKeys.has(defaultCoder)) {
    return {
      ok: false,
      error: `/defaults/coder: Unknown agent preset "${defaultCoder}" (allowed: ${[...allowedAgentKeys].join(", ") || "<none>"})`,
    };
  }
  if (!allowedAgentKeys.has(defaultReviewer)) {
    return {
      ok: false,
      error: `/defaults/reviewer: Unknown agent preset "${defaultReviewer}" (allowed: ${[...allowedAgentKeys].join(", ") || "<none>"})`,
    };
  }

  const nextProject: BitableProjectConfig = {
    ...currentProject,
    baseBranch,
    defaults: {
      coder: defaultCoder,
      reviewer: defaultReviewer,
    },
  };

  if (!Value.Check(ProjectConfigSchema, nextProject)) {
    return {
      ok: false,
      error: formatTypeboxErrors(ProjectConfigSchema, nextProject),
    };
  }

  return {
    ok: true,
    project: nextProject,
  };
}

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

export function formatPauseCancelCell(stage: BitableTaskStage): string {
  if (stage === "paused") {
    return "Pause & Revise";
  }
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
 * Serializes Tier-3 `projects/<id>/tasks/<slug>.jsonc` into its `Changes Flow Table` row.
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
    [CHANGES_FLOW_FIELDS.coder]: task.coder ?? INHERIT_PROJECT_DEFAULT_OPTION,
    [CHANGES_FLOW_FIELDS.reviewer]: task.reviewer ?? INHERIT_PROJECT_DEFAULT_OPTION,
    [CHANGES_FLOW_FIELDS.pauseOrCancel]: formatPauseCancelCell(task.stage),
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
      lifecycleAction?: "pause_and_revise" | "abandon_and_close";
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
 * 2. Role & own-row authorization (`Maintainer` full control vs `Member` own-row `Pause / Cancel` only)
 * 3. `🟡` / `🔴` anti-rubber-stamp mandatory non-empty confirmation remark guard on `Approve`
 * 4. `typebox` schema & Tier-1 `agents` preset referential validation
 * 5. `Maintainer`-only `One-Click Revert` precondition verification on merged tasks
 */
export function evaluateChangesFlowRowEdit(params: {
  incomingFields: BitableRecordFields;
  currentTask: BitableTaskState;
  operatorId: string;
  operatorRole: "maintainer" | "member";
  allowedAgentKeys: ReadonlySet<string>;
  nowIso?: string;
}): ChangesFlowEditEvaluation {
  const {
    incomingFields,
    currentTask,
    operatorId,
    operatorRole,
    allowedAgentKeys,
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

  // Member strict dual-lock enforcement: only own-row `Pause / Cancel`
  if (operatorRole === "member") {
    if (currentTask.requesterId !== operatorId) {
      return {
        ok: false,
        kind: "permission_denied",
        error: `Project Member "${operatorId}" cannot edit task "${currentTask.slug}" requested by "${currentTask.requesterId}"`,
      };
    }
    const unauthorizedMemberFields = changedFields.filter(
      (field) => field !== CHANGES_FLOW_FIELDS.pauseOrCancel,
    );
    if (unauthorizedMemberFields.length > 0) {
      return {
        ok: false,
        kind: "permission_denied",
        error: `Project Member "${operatorId}" is only authorized to edit "${CHANGES_FLOW_FIELDS.pauseOrCancel}" on own rows (attempted: ${unauthorizedMemberFields.join(", ")})`,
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
  let nextCoder: string | undefined = currentTask.coder;
  let nextReviewer: string | undefined = currentTask.reviewer;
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
  let lifecycleAction: "pause_and_revise" | "abandon_and_close" | undefined;
  let triggerPairedRevert = false;

  // 1. Evaluate `Coder` and `Reviewer` override dropdowns
  if (changedFields.includes(CHANGES_FLOW_FIELDS.coder)) {
    const rawCoder = readCellString(mergedRow[CHANGES_FLOW_FIELDS.coder]);
    if (rawCoder === "" || rawCoder === INHERIT_PROJECT_DEFAULT_OPTION) {
      nextCoder = undefined;
    } else if (!allowedAgentKeys.has(rawCoder)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/coder: Unknown agent preset "${rawCoder}" (allowed: ${[...allowedAgentKeys].join(", ") || "<none>"})`,
      };
    } else {
      nextCoder = rawCoder;
    }
  }

  if (changedFields.includes(CHANGES_FLOW_FIELDS.reviewer)) {
    const rawReviewer = readCellString(mergedRow[CHANGES_FLOW_FIELDS.reviewer]);
    if (rawReviewer === "" || rawReviewer === INHERIT_PROJECT_DEFAULT_OPTION) {
      nextReviewer = undefined;
    } else if (!allowedAgentKeys.has(rawReviewer)) {
      return {
        ok: false,
        kind: "validation_error",
        error: `/reviewer: Unknown agent preset "${rawReviewer}" (allowed: ${[...allowedAgentKeys].join(", ") || "<none>"})`,
      };
    } else {
      nextReviewer = rawReviewer;
    }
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

  // 3. Evaluate `Pause / Cancel`
  if (changedFields.includes(CHANGES_FLOW_FIELDS.pauseOrCancel)) {
    const pauseAction = readCellString(mergedRow[CHANGES_FLOW_FIELDS.pauseOrCancel]);
    if (
      currentTask.stage === "merged" ||
      currentTask.stage === "reverted" ||
      currentTask.stage === "abandoned"
    ) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Cannot pause or cancel task "${currentTask.slug}" in terminal stage "${currentTask.stage}"`,
      };
    }
    if (pauseAction === "Pause & Revise") {
      nextStage = "paused";
      lifecycleAction = "pause_and_revise";
    } else if (pauseAction === "Abandon & Close") {
      nextStage = "abandoned";
      lifecycleAction = "abandon_and_close";
    } else {
      return {
        ok: false,
        kind: "validation_error",
        error: `Invalid "${CHANGES_FLOW_FIELDS.pauseOrCancel}" value "${pauseAction}" (expected "Pause & Revise" or "Abandon & Close")`,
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
    if (!currentTask.specCommitSha || !currentTask.codeCommitSha) {
      return {
        ok: false,
        kind: "validation_error",
        error: `Merged task "${currentTask.slug}" is missing paired commit SHAs (specCommitSha / codeCommitSha)`,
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

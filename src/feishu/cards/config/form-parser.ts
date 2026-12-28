import {
  CODING_HARNESS_VALUES,
  DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_SHOW_ACTIVITY,
  DEVELOPMENT_PERMISSION_VALUES,
  THINKING_LEVEL_VALUES,
  type CodingHarness,
  type Config,
  type DevelopmentPermission,
  type DevelopmentRoleConfig,
  type ThinkingLevel,
  type WorkflowRoleConfig,
} from "../../../storage/schemas.js";
import { assertNoEmbeddedSecrets } from "../../../storage/secrets.js";
import {
  normalizeConfigOverrides,
  resolveEffectiveConfigFromLayers,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
} from "../../../storage/store.js";

export {
  DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_SHOW_ACTIVITY,
};

export const UNSET_SENTINEL = "__unset__";
const MAX_IDLE_TIMEOUT_MINUTES = 1440;

const ALLOWED_ADVANCED_WORKFLOW_KEYS = new Set([
  "provider",
  "model",
  "baseUrl",
  "apiKeyEnvVar",
  "maxTurns",
  "stream",
  "retry",
  "compaction",
  "parameters",
]);

const STORED_ADVANCED_WORKFLOW_KEYS = new Set([
  "baseUrl",
  "apiKeyEnvVar",
  "maxTurns",
  "stream",
  "retry",
  "compaction",
  "parameters",
]);

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVEL_VALUES as readonly string[]).includes(value);
}

function isCodingHarness(value: string): value is CodingHarness {
  return (CODING_HARNESS_VALUES as readonly string[]).includes(value);
}

function isDevelopmentPermission(value: string): value is DevelopmentPermission {
  return (DEVELOPMENT_PERMISSION_VALUES as readonly string[]).includes(value);
}

export function hasAnyDefinedValue(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) {
    return false;
  }
  return Object.values(obj).some((v) => v !== undefined);
}

export function resolveEffectiveShowActivity(params: {
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effective: ResolvedEffectiveConfig;
}): boolean {
  return (
    params.projectOverrideConfig?.workflow?.showActivity ??
    params.effective.workflow.showActivity ??
    params.globalConfig.workflow?.showActivity ??
    DEFAULT_WORKFLOW_SHOW_ACTIVITY
  );
}

export function resolveEffectiveIdleTimeouts(params: {
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effective: ResolvedEffectiveConfig;
}): {
  readonly workflowIdleTimeoutMinutes: number;
  readonly herdrIdleTimeoutMinutes: number;
} {
  const workflowIdleTimeoutMinutes =
    params.projectOverrideConfig?.workflow?.idleTimeoutMinutes ??
    params.effective.workflow.idleTimeoutMinutes ??
    params.globalConfig.workflow?.idleTimeoutMinutes ??
    DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES;
  const herdrIdleTimeoutMinutes =
    params.projectOverrideConfig?.development?.herdrIdleTimeoutMinutes ??
    params.effective.development.herdrIdleTimeoutMinutes ??
    params.globalConfig.development?.herdrIdleTimeoutMinutes ??
    DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES;
  return {
    workflowIdleTimeoutMinutes,
    herdrIdleTimeoutMinutes,
  };
}

/**
 * Validates non-negative integer idle timeout input (`0..1440` minutes; `0` disables idle eviction).
 * Blank input resolves cleanly to `fallbackMinutes`.
 */
export function parseIdleTimeoutMinutesInput(
  raw: string,
  label: string,
  fallbackMinutes: number,
): { ok: true; minutes: number } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, minutes: fallbackMinutes };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      reason: `${label} must be a whole number of minutes (0–${MAX_IDLE_TIMEOUT_MINUTES}; 0 disables).`,
    };
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(value) || value < 0 || value > MAX_IDLE_TIMEOUT_MINUTES) {
    return {
      ok: false,
      reason: `${label} must be between 0 and ${MAX_IDLE_TIMEOUT_MINUTES} minutes (0 disables).`,
    };
  }
  return { ok: true, minutes: value };
}

export function extractAdvancedWorkflowFields(
  roleConfig: WorkflowRoleConfig | ResolvedWorkflowRoleConfig | undefined,
): Record<string, unknown> | undefined {
  if (!roleConfig) {
    return undefined;
  }
  const advanced: Record<string, unknown> = {};
  for (const key of STORED_ADVANCED_WORKFLOW_KEYS) {
    const val = (roleConfig as Record<string, unknown>)[key];
    if (val !== undefined) {
      advanced[key] = val;
    }
  }
  return Object.keys(advanced).length > 0 ? advanced : undefined;
}

export function canonicalWorkflowEquals(
  a: WorkflowRoleConfig,
  b: ResolvedWorkflowRoleConfig,
): boolean {
  const aAdv = extractAdvancedWorkflowFields(a) ?? {};
  const bAdv = extractAdvancedWorkflowFields(b) ?? {};
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    (a.thinkingLevel ?? undefined) === (b.thinkingLevel ?? undefined) &&
    JSON.stringify(aAdv) === JSON.stringify(bAdv)
  );
}

export function canonicalDevelopmentEquals(
  a: DevelopmentRoleConfig,
  b: ResolvedDevelopmentRoleConfig,
): boolean {
  const aArgs = a.args ?? [];
  const bArgs = b.args ?? [];
  return (
    a.harness === b.harness &&
    (a.model ?? undefined) === (b.model ?? undefined) &&
    (a.thinkingLevel ?? undefined) === (b.thinkingLevel ?? undefined) &&
    (a.permission ?? "auto") === b.permission &&
    aArgs.length === bArgs.length &&
    aArgs.every((val, idx) => val === bArgs[idx])
  );
}

/**
 * Quote-aware CLI argument splitter (`--flag "a b"` -> `["--flag", "a b"]`).
 */
export function parseCliArgsInput(
  raw: string,
): { ok: true; args: string[] } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, args: [] };
  }
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, reason: "Unclosed quote in Extra CLI Args." };
  }
  if (inToken) {
    tokens.push(current);
  }
  return { ok: true, args: tokens };
}

export function formatCliArgsForInput(args: readonly string[]): string {
  return args
    .map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg))
    .join(" ");
}

export function formatProviderModelValue(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export function splitProviderModelValue(
  raw: string,
): { provider: string; model: string } | undefined {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slashIdx).trim();
  const model = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !model) {
    return undefined;
  }
  return { provider, model };
}

export function readFormString(
  formValue: Record<string, unknown> | undefined,
  key: string,
): string {
  const val = formValue?.[key];
  return typeof val === "string" ? val.trim() : "";
}

export function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") {
      return true;
    }
    if (normalized === "false") {
      return false;
    }
  }
  return undefined;
}

function parseAdvancedWorkflowInput(
  raw: string,
  roleLabel: string,
):
  | {
      ok: true;
      customProvider?: string;
      customModel?: string;
      advanced: Partial<WorkflowRoleConfig>;
    }
  | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, advanced: {} };
  }
  if (!trimmed.startsWith("{")) {
    const split = splitProviderModelValue(trimmed);
    if (split) {
      return {
        ok: true,
        customProvider: split.provider,
        customModel: split.model,
        advanced: {},
      };
    }
    return { ok: true, customModel: trimmed, advanced: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      reason: `Invalid ${roleLabel} Advanced JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `${roleLabel} Advanced JSON must be a JSON object.` };
  }
  const result: Record<string, unknown> = {};
  let customProvider: string | undefined;
  let customModel: string | undefined;
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (!ALLOWED_ADVANCED_WORKFLOW_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Unsupported key "${key}" in ${roleLabel} Advanced JSON (allowed: ${[...ALLOWED_ADVANCED_WORKFLOW_KEYS].join(", ")}).`,
      };
    }
    if (key === "provider") {
      if (typeof val !== "string" || !val.trim()) {
        return {
          ok: false,
          reason: `${roleLabel} Advanced JSON "provider" must be a non-empty string.`,
        };
      }
      customProvider = val.trim();
      continue;
    }
    if (key === "model") {
      if (typeof val !== "string" || !val.trim()) {
        return {
          ok: false,
          reason: `${roleLabel} Advanced JSON "model" must be a non-empty string.`,
        };
      }
      customModel = val.trim();
      continue;
    }
    result[key] = val;
  }
  try {
    assertNoEmbeddedSecrets(result);
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error
          ? error.message
          : "Embedded secrets are not allowed here.",
    };
  }
  return {
    ok: true,
    ...(customProvider ? { customProvider } : {}),
    ...(customModel ? { customModel } : {}),
    advanced: result as Partial<WorkflowRoleConfig>,
  };
}

export function parseSubmittedWorkflowRole(params: {
  readonly prefix: "o" | "s";
  readonly roleLabel: string;
  readonly formValue: Record<string, unknown> | undefined;
  readonly existingEffective: ResolvedWorkflowRoleConfig;
  readonly showAdvanced: boolean;
}): { ok: true; config: WorkflowRoleConfig } | { ok: false; reason: string } {
  const { prefix, roleLabel, formValue, existingEffective, showAdvanced } = params;
  const rawSelection = readFormString(formValue, `${prefix}_mdl`);
  const parsedSelection = splitProviderModelValue(rawSelection);
  const dropdownProvider = parsedSelection?.provider || existingEffective.provider;
  const dropdownModel =
    parsedSelection?.model ||
    (!rawSelection ? existingEffective.model : rawSelection);
  const rawThinking = readFormString(formValue, `${prefix}_thk`);

  let customProvider = "";
  let customModel = "";
  let advanced: Partial<WorkflowRoleConfig> = {};
  if (showAdvanced) {
    const parsedAdv = parseAdvancedWorkflowInput(
      readFormString(formValue, `${prefix}_adv`),
      roleLabel,
    );
    if (!parsedAdv.ok) {
      return parsedAdv;
    }
    customProvider = parsedAdv.customProvider ?? "";
    customModel = parsedAdv.customModel ?? "";
    advanced = parsedAdv.advanced;
  } else if (dropdownProvider === existingEffective.provider) {
    advanced = (extractAdvancedWorkflowFields(existingEffective) ?? {}) as Partial<WorkflowRoleConfig>;
  }

  const provider = customProvider || dropdownProvider;
  const model = customModel || dropdownModel;

  if (!provider) {
    return { ok: false, reason: `${roleLabel} Provider is required.` };
  }
  if (!model) {
    return { ok: false, reason: `${roleLabel} Model is required.` };
  }
  if (rawThinking && rawThinking !== UNSET_SENTINEL && !isThinkingLevel(rawThinking)) {
    return { ok: false, reason: `Invalid ${roleLabel} thinking level "${rawThinking}".` };
  }

  const config: WorkflowRoleConfig = {
    ...advanced,
    provider,
    model,
    ...(rawThinking && rawThinking !== UNSET_SENTINEL
      ? { thinkingLevel: rawThinking as ThinkingLevel }
      : {}),
  };
  assertNoEmbeddedSecrets(config);
  return { ok: true, config };
}

export function parseSubmittedDevelopmentRole(params: {
  readonly prefix: "c" | "r";
  readonly roleLabel: string;
  readonly formValue: Record<string, unknown> | undefined;
  readonly existingEffective: ResolvedDevelopmentRoleConfig;
  readonly showAdvanced: boolean;
}): { ok: true; config: DevelopmentRoleConfig } | { ok: false; reason: string } {
  const { prefix, roleLabel, formValue, existingEffective, showAdvanced } = params;
  const harness = readFormString(formValue, `${prefix}_hrn`) || existingEffective.harness;
  const model = readFormString(formValue, `${prefix}_mdl`);
  const rawThinking = readFormString(formValue, `${prefix}_thk`);
  const permission = readFormString(formValue, `${prefix}_perm`) || existingEffective.permission;

  if (!isCodingHarness(harness)) {
    return {
      ok: false,
      reason: `${roleLabel} harness must be one of: ${CODING_HARNESS_VALUES.join(", ")}.`,
    };
  }
  if (rawThinking && rawThinking !== UNSET_SENTINEL && !isThinkingLevel(rawThinking)) {
    return { ok: false, reason: `Invalid ${roleLabel} thinking level "${rawThinking}".` };
  }
  if (!isDevelopmentPermission(permission)) {
    return {
      ok: false,
      reason: `${roleLabel} permission must be one of: ${DEVELOPMENT_PERMISSION_VALUES.join(", ")}.`,
    };
  }

  let args: string[] = [];
  if (showAdvanced) {
    const parsedArgs = parseCliArgsInput(readFormString(formValue, `${prefix}_args`));
    if (!parsedArgs.ok) {
      return { ok: false, reason: `${roleLabel}: ${parsedArgs.reason}` };
    }
    args = parsedArgs.args;
  } else if (harness === existingEffective.harness && existingEffective.args.length > 0) {
    args = [...existingEffective.args];
  }

  const config: DevelopmentRoleConfig = {
    harness,
    ...(model ? { model } : {}),
    ...(rawThinking && rawThinking !== UNSET_SENTINEL
      ? { thinkingLevel: rawThinking as ThinkingLevel }
      : {}),
    permission,
    ...(args.length > 0 ? { args } : {}),
  };
  assertNoEmbeddedSecrets(config);
  return { ok: true, config };
}

export interface ParsedConfigSubmission {
  readonly orchestrator: WorkflowRoleConfig;
  readonly subagent: WorkflowRoleConfig;
  readonly coder: DevelopmentRoleConfig;
  readonly reviewer: DevelopmentRoleConfig;
  readonly showActivity: boolean;
  readonly workflowIdleTimeoutMinutes: number;
  readonly herdrIdleTimeoutMinutes: number;
}

export function parseSubmittedAllRolesAndIdleTimeouts(params: {
  readonly formValue: Record<string, unknown> | undefined;
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effectiveBefore: ResolvedEffectiveConfig;
  readonly showAdvanced: boolean;
}): { readonly ok: true; readonly parsed: ParsedConfigSubmission } | { readonly ok: false; readonly reason: string } {
  const {
    formValue,
    globalConfig,
    projectOverrideConfig,
    effectiveBefore,
    showAdvanced,
  } = params;

  const parsedOrch = parseSubmittedWorkflowRole({
    prefix: "o",
    roleLabel: "Orchestrator",
    formValue,
    existingEffective: effectiveBefore.workflow.orchestrator,
    showAdvanced,
  });
  if (!parsedOrch.ok) {
    return parsedOrch;
  }

  const parsedSub = parseSubmittedWorkflowRole({
    prefix: "s",
    roleLabel: "Subagent",
    formValue,
    existingEffective: effectiveBefore.workflow.subagent,
    showAdvanced,
  });
  if (!parsedSub.ok) {
    return parsedSub;
  }

  const parsedCoder = parseSubmittedDevelopmentRole({
    prefix: "c",
    roleLabel: "Coder",
    formValue,
    existingEffective: effectiveBefore.development.coder,
    showAdvanced,
  });
  if (!parsedCoder.ok) {
    return parsedCoder;
  }

  const parsedReviewer = parseSubmittedDevelopmentRole({
    prefix: "r",
    roleLabel: "Reviewer",
    formValue,
    existingEffective: effectiveBefore.development.reviewer,
    showAdvanced,
  });
  if (!parsedReviewer.ok) {
    return parsedReviewer;
  }

  const priorShowActivity = resolveEffectiveShowActivity({
    globalConfig,
    projectOverrideConfig,
    effective: effectiveBefore,
  });
  let nextShowActivity = priorShowActivity;
  if (formValue && "w_act" in formValue) {
    const rawActivity = formValue.w_act;
    if (typeof rawActivity === "boolean") {
      nextShowActivity = rawActivity;
    } else {
      const strActivity = readFormString(formValue, "w_act");
      if (strActivity) {
        const parsedBool = parseOptionalBoolean(strActivity);
        if (parsedBool === undefined) {
          return {
            ok: false,
            reason: 'Agent Activity must be "true" or "false".',
          };
        }
        nextShowActivity = parsedBool;
      }
    }
  }

  const priorIdle = resolveEffectiveIdleTimeouts({
    globalConfig,
    projectOverrideConfig,
    effective: effectiveBefore,
  });
  let nextWorkflowIdle = priorIdle.workflowIdleTimeoutMinutes;
  let nextHerdrIdle = priorIdle.herdrIdleTimeoutMinutes;

  if (showAdvanced && formValue) {
    if ("w_idle" in formValue) {
      const parsedW = parseIdleTimeoutMinutesInput(
        readFormString(formValue, "w_idle"),
        "Workflow Idle Timeout",
        priorIdle.workflowIdleTimeoutMinutes,
      );
      if (!parsedW.ok) {
        return parsedW;
      }
      nextWorkflowIdle = parsedW.minutes;
    }
    if ("d_idle" in formValue) {
      const parsedD = parseIdleTimeoutMinutesInput(
        readFormString(formValue, "d_idle"),
        "Herdr Idle Timeout",
        priorIdle.herdrIdleTimeoutMinutes,
      );
      if (!parsedD.ok) {
        return parsedD;
      }
      nextHerdrIdle = parsedD.minutes;
    }
  }

  return {
    ok: true,
    parsed: {
      orchestrator: parsedOrch.config,
      subagent: parsedSub.config,
      coder: parsedCoder.config,
      reviewer: parsedReviewer.config,
      showActivity: nextShowActivity,
      workflowIdleTimeoutMinutes: nextWorkflowIdle,
      herdrIdleTimeoutMinutes: nextHerdrIdle,
    },
  };
}

export function buildGlobalConfigNext(params: {
  readonly current: Config;
  readonly globalBefore: Config;
  readonly effectiveBefore: ResolvedEffectiveConfig;
  readonly submission: ParsedConfigSubmission;
}): Config {
  const { current, globalBefore, effectiveBefore, submission } = params;
  const nextOrch = submission.orchestrator;
  const resolvedNextOrch: ResolvedWorkflowRoleConfig = {
    ...nextOrch,
    provider: nextOrch.provider!,
    model: nextOrch.model!,
  };
  const nextCoder = submission.coder;
  const resolvedNextCoder: ResolvedDevelopmentRoleConfig = {
    harness: nextCoder.harness!,
    ...(nextCoder.model ? { model: nextCoder.model } : {}),
    ...(nextCoder.thinkingLevel ? { thinkingLevel: nextCoder.thinkingLevel } : {}),
    permission: nextCoder.permission ?? "auto",
    args: nextCoder.args ?? [],
  };

  const hadExplicitGlobalSub = hasAnyDefinedValue(
    globalBefore.workflow?.subagent as Record<string, unknown> | undefined,
  );
  const subUntouchedInherited =
    !hadExplicitGlobalSub &&
    canonicalWorkflowEquals(submission.subagent, effectiveBefore.workflow.subagent);
  const omitSubagent =
    subUntouchedInherited || canonicalWorkflowEquals(submission.subagent, resolvedNextOrch);

  const hadExplicitGlobalRev = hasAnyDefinedValue(
    globalBefore.development?.reviewer as Record<string, unknown> | undefined,
  );
  const revUntouchedInherited =
    !hadExplicitGlobalRev &&
    canonicalDevelopmentEquals(submission.reviewer, effectiveBefore.development.reviewer);
  const omitReviewer =
    revUntouchedInherited ||
    canonicalDevelopmentEquals(submission.reviewer, resolvedNextCoder);

  const nextConfig: Config = {
    $schema: current.$schema,
    workflow: {
      orchestrator: nextOrch,
      ...(omitSubagent ? {} : { subagent: submission.subagent }),
      ...(submission.showActivity !== DEFAULT_WORKFLOW_SHOW_ACTIVITY
        ? { showActivity: submission.showActivity }
        : {}),
      idleTimeoutMinutes: submission.workflowIdleTimeoutMinutes,
      ...(current.workflow?.web ? { web: current.workflow.web } : {}),
    },
    development: {
      coder: nextCoder,
      ...(omitReviewer ? {} : { reviewer: submission.reviewer }),
      herdrIdleTimeoutMinutes: submission.herdrIdleTimeoutMinutes,
    },
  };
  return normalizeConfigOverrides(nextConfig);
}

export function buildProjectOverrideDiff(params: {
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effectiveBefore: ResolvedEffectiveConfig;
  readonly submission: ParsedConfigSubmission;
}): Config {
  const { globalConfig, projectOverrideConfig, effectiveBefore, submission } = params;
  const globalEffective = resolveEffectiveConfigFromLayers({ globalConfig });
  const globalIdle = resolveEffectiveIdleTimeouts({
    globalConfig,
    effective: globalEffective,
  });

  const orchOverride = canonicalWorkflowEquals(
    submission.orchestrator,
    globalEffective.workflow.orchestrator,
  )
    ? undefined
    : submission.orchestrator;

  const baseAfterOrch = resolveEffectiveConfigFromLayers({
    globalConfig,
    projectOverrideConfig: orchOverride
      ? { workflow: { orchestrator: orchOverride } }
      : undefined,
  });
  const hadExplicitProjSub = hasAnyDefinedValue(
    projectOverrideConfig?.workflow?.subagent as Record<string, unknown> | undefined,
  );
  const projSubUntouchedInherited =
    !hadExplicitProjSub &&
    canonicalWorkflowEquals(submission.subagent, effectiveBefore.workflow.subagent);
  const subOverride =
    projSubUntouchedInherited ||
    canonicalWorkflowEquals(submission.subagent, baseAfterOrch.workflow.subagent)
      ? undefined
      : submission.subagent;

  const coderOverride = canonicalDevelopmentEquals(
    submission.coder,
    globalEffective.development.coder,
  )
    ? undefined
    : submission.coder;

  const baseAfterCoder = resolveEffectiveConfigFromLayers({
    globalConfig,
    projectOverrideConfig: coderOverride
      ? { development: { coder: coderOverride } }
      : undefined,
  });
  const hadExplicitProjRev = hasAnyDefinedValue(
    projectOverrideConfig?.development?.reviewer as Record<string, unknown> | undefined,
  );
  const projRevUntouchedInherited =
    !hadExplicitProjRev &&
    canonicalDevelopmentEquals(submission.reviewer, effectiveBefore.development.reviewer);
  const reviewerOverride =
    projRevUntouchedInherited ||
    canonicalDevelopmentEquals(submission.reviewer, baseAfterCoder.development.reviewer)
      ? undefined
      : submission.reviewer;

  const showActivityOverride =
    submission.showActivity !== globalEffective.workflow.showActivity
      ? submission.showActivity
      : undefined;
  const workflowIdleOverride =
    submission.workflowIdleTimeoutMinutes !== globalIdle.workflowIdleTimeoutMinutes
      ? submission.workflowIdleTimeoutMinutes
      : undefined;
  const herdrIdleOverride =
    submission.herdrIdleTimeoutMinutes !== globalIdle.herdrIdleTimeoutMinutes
      ? submission.herdrIdleTimeoutMinutes
      : undefined;
  const webOverride = projectOverrideConfig?.workflow?.web;

  const nextOverride: Config = {
    ...(orchOverride ||
    subOverride ||
    showActivityOverride !== undefined ||
    workflowIdleOverride !== undefined ||
    webOverride !== undefined
      ? {
          workflow: {
            ...(orchOverride ? { orchestrator: orchOverride } : {}),
            ...(subOverride ? { subagent: subOverride } : {}),
            ...(showActivityOverride !== undefined
              ? { showActivity: showActivityOverride }
              : {}),
            ...(workflowIdleOverride !== undefined
              ? { idleTimeoutMinutes: workflowIdleOverride }
              : {}),
            ...(webOverride !== undefined ? { web: webOverride } : {}),
          },
        }
      : {}),
    ...(coderOverride || reviewerOverride || herdrIdleOverride !== undefined
      ? {
          development: {
            ...(coderOverride ? { coder: coderOverride } : {}),
            ...(reviewerOverride ? { reviewer: reviewerOverride } : {}),
            ...(herdrIdleOverride !== undefined
              ? { herdrIdleTimeoutMinutes: herdrIdleOverride }
              : {}),
          },
        }
      : {}),
  };

  return normalizeConfigOverrides(nextOverride);
}

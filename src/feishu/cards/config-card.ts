import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { isVerifiedMaintainer } from "../../execution/auth-guard.js";
import { SchemaValidationError } from "../../storage/errors.js";
import {
  CODING_HARNESS_VALUES,
  DEVELOPMENT_PERMISSION_VALUES,
  THINKING_LEVEL_VALUES,
  type CodingHarness,
  type Config,
  type DevelopmentPermission,
  type DevelopmentRoleConfig,
  type ThinkingLevel,
  type WorkflowRoleConfig,
} from "../../storage/schemas.js";
import { assertNoEmbeddedSecrets } from "../../storage/secrets.js";
import {
  normalizeConfigOverrides,
  resolveEffectiveConfigFromLayers,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
  type SpecovoStore,
} from "../../storage/store.js";
import type {
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2Form,
  CardKitV2NonFormElement,
  CardKitV2SelectOption,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../types.js";
import { assertValidCardV2Schema } from "./schema-guard.js";

export const CONFIG_CARD_ACTIONS = {
  TOGGLE_ADVANCED: "cfg.advanced",
  SAVE_ALL: "cfg.save",
  RESET_ALL: "cfg.reset",
  REFRESH: "cfg.refresh",
} as const;

export type ConfigCardScope = "global" | "project";
export type ConfigRoleKey = "orchestrator" | "subagent" | "coder" | "reviewer";

const PERMISSION_LABELS: Readonly<Record<DevelopmentPermission, string>> = {
  auto: "auto",
  ask: "ask",
  bypass: "bypass",
};

const UNSET_SENTINEL = "__unset__";
/**
 * Feishu CardKit JSON 2.0 enforces a strict 200-node cap (`code: 300305`)
 * across all `{ tag }` objects in the serialized card tree (including
 * `plain_text` labels inside `select_static.options`).
 * With unified searchable `provider/model` dropdowns (`o_mdl` & `s_mdl`) and
 * 106 fixed tagged nodes in worst-case `+ Advanced` mode, capping each
 * workflow dropdown at 44 options keeps the entire card strictly <= 194 nodes.
 */
const MAX_WORKFLOW_MODEL_OPTIONS = 44;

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

export interface ConfigProviderCatalog {
  listProviders(): Array<{ id: string; label: string }>;
  listModels(providerId: string): Array<{ id: string; label: string }>;
  /**
   * Optional list of provider IDs authenticated in `auth.json`
   * (`~/.specovo/auth.json` + `~/.pi/agent/auth.json`).
   * When provided, workflow `provider/model` dropdowns enumerate ONLY models
   * from these authenticated providers (plus the currently configured value).
   */
  listAuthenticatedProviders?(): string[];
}

function isValidAuthJsonCredential(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "api_key") {
    return record.key === undefined || typeof record.key === "string";
  }
  if (record.type === "oauth") {
    return (
      typeof record.refresh === "string" &&
      typeof record.access === "string" &&
      typeof record.expires === "number"
    );
  }
  return false;
}

function readAuthJsonProviderKeysSync(filePath: string | null | undefined): string[] {
  if (!filePath) {
    return [];
  }
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return [];
    }
    const keys: string[] = [];
    for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = providerId.trim();
      if (cleanId && isValidAuthJsonCredential(entry)) {
        keys.push(cleanId);
      }
    }
    return keys;
  } catch {
    return [];
  }
}

function resolveDefaultPiAuthJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  const customAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (customAgentDir) {
    return path.join(customAgentDir, "auth.json");
  }
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, ".pi", "agent", "auth.json");
}

/**
 * Synchronously reads authenticated provider IDs from `~/.specovo/auth.json`
 * and optional host `~/.pi/agent/auth.json` without exposing any secret values.
 */
export function readAuthenticatedAuthJsonProviders(options: {
  readonly specovoAuthPath?: string | null;
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): string[] {
  const effectivePiPath =
    options.piAuthPath === undefined
      ? resolveDefaultPiAuthJsonPath(options.env)
      : options.piAuthPath;
  const set = new Set<string>();
  for (const id of readAuthJsonProviderKeysSync(options.specovoAuthPath)) {
    set.add(id);
  }
  for (const id of readAuthJsonProviderKeysSync(effectivePiPath)) {
    set.add(id);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export interface CreatePiAiProviderCatalogOptions {
  readonly models?: Models;
  readonly specovoAuthPath?: string | null;
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Default provider/model catalog backed by `@earendil-works/pi-ai` `builtinModels()`,
 * optionally scoped to providers authenticated in `auth.json` (`~/.specovo/auth.json`
 * + `~/.pi/agent/auth.json`).
 */
export function createPiAiProviderCatalog(
  modelsOrOptions?: Models | CreatePiAiProviderCatalogOptions,
): ConfigProviderCatalog {
  const isModelsArg =
    modelsOrOptions !== undefined &&
    typeof (modelsOrOptions as Models).getProviders === "function";
  const opts: CreatePiAiProviderCatalogOptions = isModelsArg
    ? { models: modelsOrOptions as Models }
    : ((modelsOrOptions as CreatePiAiProviderCatalogOptions | undefined) ?? {});

  const registry = opts.models ?? builtinModels();
  const hasAuthPaths =
    opts.specovoAuthPath !== undefined || opts.piAuthPath !== undefined;

  return {
    listProviders(): Array<{ id: string; label: string }> {
      return registry
        .getProviders()
        .map((p) => ({
          id: p.id,
          label: p.name && p.name !== p.id ? `${p.id} (${p.name})` : p.id,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },
    listModels(providerId: string): Array<{ id: string; label: string }> {
      const cleanProvider = providerId.trim();
      if (!cleanProvider) {
        return [];
      }
      const rawModels = registry.getModels(cleanProvider) ?? [];
      return rawModels.map((m) => ({
        id: m.id,
        label: m.id,
      }));
    },
    ...(hasAuthPaths
      ? {
          listAuthenticatedProviders(): string[] {
            return readAuthenticatedAuthJsonProviders({
              specovoAuthPath: opts.specovoAuthPath,
              piAuthPath: opts.piAuthPath,
              env: opts.env,
            });
          },
        }
      : {}),
  };
}

export interface ConfigCardViewState {
  readonly showAdvanced?: boolean;
}

export interface BuildConfigCardParams {
  readonly scope: ConfigCardScope;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effective: ResolvedEffectiveConfig;
  /**
   * Optional explicit list of authenticated `auth.json` provider IDs.
   * Overrides `catalog.listAuthenticatedProviders()` when provided.
   */
  readonly authenticatedProviders?: readonly string[];
  readonly showAdvanced?: boolean;
  readonly catalog?: ConfigProviderCatalog;
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVEL_VALUES as readonly string[]).includes(value);
}

function isCodingHarness(value: string): value is CodingHarness {
  return (CODING_HARNESS_VALUES as readonly string[]).includes(value);
}

function isDevelopmentPermission(value: string): value is DevelopmentPermission {
  return (DEVELOPMENT_PERMISSION_VALUES as readonly string[]).includes(value);
}

function hasAnyDefinedValue(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) {
    return false;
  }
  return Object.values(obj).some((v) => v !== undefined);
}

function projectOverrideBadge(
  scope: ConfigCardScope,
  role: ConfigRoleKey,
  projectOverrideConfig?: Config,
): string {
  if (scope !== "project") {
    return "";
  }
  const layer =
    role === "orchestrator" || role === "subagent"
      ? (projectOverrideConfig?.workflow?.[role] as Record<string, unknown> | undefined)
      : (projectOverrideConfig?.development?.[role] as Record<string, unknown> | undefined);
  return hasAnyDefinedValue(layer) ? " *(project)*" : " *(global)*";
}

function extractAdvancedWorkflowFields(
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

function canonicalWorkflowEquals(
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

function canonicalDevelopmentEquals(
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

function formatCliArgsForInput(args: readonly string[]): string {
  return args
    .map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg))
    .join(" ");
}

function formatProviderModelValue(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function formatProviderModelLabel(
  provider: string,
  model: string,
  suffix?: string,
): string {
  const base = `${provider} / ${model}`;
  const full = suffix ? `${base} ${suffix}` : base;
  return full.length > 72 ? `${full.slice(0, 69)}...` : full;
}

function splitProviderModelValue(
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

/**
 * Water-filling fair quota allocation across authenticated providers so compact
 * providers (`deepseek`, `zai`) always retain 100% of their models while huge
 * catalogs (`openai`, `openrouter`) smoothly fill the remaining budget up to
 * `MAX_WORKFLOW_MODEL_OPTIONS` (48), preferring newer/higher-version models first.
 */
function buildAuthenticatedWorkflowModelOptions(params: {
  readonly catalog: ConfigProviderCatalog;
  readonly authenticatedProviders: readonly string[];
  readonly currentProvider: string;
  readonly currentModel: string;
}): { options: CardKitV2SelectOption[]; initialOption: string } {
  const { catalog, authenticatedProviders, currentProvider, currentModel } = params;
  const authSet = new Set(authenticatedProviders);
  const currentValue = formatProviderModelValue(currentProvider, currentModel);
  const options: CardKitV2SelectOption[] = [];
  const seen = new Set<string>();

  const currentIsAuth = authSet.has(currentProvider);
  seen.add(currentValue);
  options.push({
    text: {
      tag: "plain_text",
      content: formatProviderModelLabel(
        currentProvider,
        currentModel,
        currentIsAuth ? undefined : "(not logged in)",
      ),
    },
    value: currentValue,
  });

  // Collect candidate models per authenticated provider (newest/highest-sorted first).
  const orderedProviders = [...authSet].sort((a, b) => {
    if (a === currentProvider) return -1;
    if (b === currentProvider) return 1;
    return a.localeCompare(b);
  });

  const providerBuckets: Array<{ providerId: string; models: string[] }> = [];
  for (const providerId of orderedProviders) {
    const models = catalog
      .listModels(providerId)
      .map((m) => m.id.trim())
      .filter((id) => id.length > 0 && !seen.has(formatProviderModelValue(providerId, id)))
      .reverse();
    if (models.length > 0) {
      providerBuckets.push({ providerId, models });
    }
  }

  let remainingSlots = Math.max(0, MAX_WORKFLOW_MODEL_OPTIONS - options.length);
  const quotas = new Map<string, number>();

  // Fair water-filling quota distribution so small providers never get crowded out.
  let activeBuckets = providerBuckets.filter((b) => b.models.length > 0);
  while (remainingSlots > 0 && activeBuckets.length > 0) {
    const fairShare = Math.max(1, Math.floor(remainingSlots / activeBuckets.length));
    let consumedThisRound = 0;
    const nextActive: typeof activeBuckets = [];
    for (const bucket of activeBuckets) {
      if (remainingSlots <= 0) {
        break;
      }
      const already = quotas.get(bucket.providerId) ?? 0;
      const available = bucket.models.length - already;
      const take = Math.min(available, fairShare, remainingSlots);
      if (take > 0) {
        quotas.set(bucket.providerId, already + take);
        remainingSlots -= take;
        consumedThisRound += take;
      }
      if (already + take < bucket.models.length) {
        nextActive.push(bucket);
      }
    }
    if (consumedThisRound === 0) {
      break;
    }
    activeBuckets = nextActive;
  }

  for (const bucket of providerBuckets) {
    const take = quotas.get(bucket.providerId) ?? 0;
    for (const modelId of bucket.models.slice(0, take)) {
      const val = formatProviderModelValue(bucket.providerId, modelId);
      if (seen.has(val)) {
        continue;
      }
      seen.add(val);
      options.push({
        text: {
          tag: "plain_text",
          content: formatProviderModelLabel(bucket.providerId, modelId),
        },
        value: val,
      });
    }
  }

  return { options, initialOption: currentValue };
}

function buildThinkingOptions(): CardKitV2SelectOption[] {
  return [
    { text: { tag: "plain_text", content: "Thinking: default" }, value: UNSET_SENTINEL },
    ...THINKING_LEVEL_VALUES.map((level) => ({
      text: { tag: "plain_text" as const, content: level },
      value: level,
    })),
  ];
}

function buildWorkflowRoleElements(params: {
  readonly prefix: "o" | "s";
  readonly title: string;
  readonly badge: string;
  readonly effectiveRole: ResolvedWorkflowRoleConfig;
  readonly authenticatedProviders: readonly string[];
  readonly showAdvanced: boolean;
  readonly catalog: ConfigProviderCatalog;
}): CardKitV2NonFormElement[] {
  const {
    prefix,
    title,
    badge,
    effectiveRole,
    authenticatedProviders,
    showAdvanced,
    catalog,
  } = params;

  const modelSel = buildAuthenticatedWorkflowModelOptions({
    catalog,
    authenticatedProviders,
    currentProvider: effectiveRole.provider,
    currentModel: effectiveRole.model,
  });
  const advObj = extractAdvancedWorkflowFields(effectiveRole);
  const advDefault = advObj ? JSON.stringify(advObj) : "";

  const elements: CardKitV2NonFormElement[] = [
    {
      tag: "markdown",
      element_id: `hdr_${prefix}`,
      content: `**${title}**${badge}`,
    },
    {
      tag: "column_set",
      element_id: `row_${prefix}`,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 4,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_mdl`,
              name: `${prefix}_mdl`,
              width: "fill",
              initial_option: modelSel.initialOption,
              options: modelSel.options,
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 2,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_thk`,
              name: `${prefix}_thk`,
              width: "fill",
              initial_option: effectiveRole.thinkingLevel ?? UNSET_SENTINEL,
              options: buildThinkingOptions(),
            },
          ],
        },
      ],
    },
  ];

  if (showAdvanced) {
    elements.push({
      tag: "input",
      element_id: `${prefix}_adv`,
      name: `${prefix}_adv`,
      width: "fill",
      placeholder: {
        tag: "plain_text",
        content: `${title}: custom provider/model or JSON {"baseUrl":"...","maxTurns":20}`,
      },
      ...(advDefault ? { default_value: advDefault } : {}),
    });
  }

  return elements;
}

function buildDevelopmentRoleElements(params: {
  readonly prefix: "c" | "r";
  readonly title: string;
  readonly badge: string;
  readonly effectiveRole: ResolvedDevelopmentRoleConfig;
  readonly showAdvanced: boolean;
}): CardKitV2NonFormElement[] {
  const { prefix, title, badge, effectiveRole, showAdvanced } = params;
  const argsDefault = formatCliArgsForInput(effectiveRole.args);

  const elements: CardKitV2NonFormElement[] = [
    {
      tag: "markdown",
      element_id: `hdr_${prefix}`,
      content: `**${title}**${badge}`,
    },
    {
      tag: "column_set",
      element_id: `row_${prefix}1`,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 2,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_hrn`,
              name: `${prefix}_hrn`,
              width: "fill",
              initial_option: effectiveRole.harness,
              options: CODING_HARNESS_VALUES.map((h) => ({
                text: { tag: "plain_text" as const, content: h },
                value: h,
              })),
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 3,
          elements: [
            {
              tag: "input",
              element_id: `${prefix}_mdl`,
              name: `${prefix}_mdl`,
              width: "fill",
              placeholder: { tag: "plain_text", content: "Model (blank = default)" },
              ...(effectiveRole.model ? { default_value: effectiveRole.model } : {}),
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 2,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_thk`,
              name: `${prefix}_thk`,
              width: "fill",
              initial_option: effectiveRole.thinkingLevel ?? UNSET_SENTINEL,
              options: buildThinkingOptions(),
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 2,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_perm`,
              name: `${prefix}_perm`,
              width: "fill",
              initial_option: effectiveRole.permission,
              options: DEVELOPMENT_PERMISSION_VALUES.map((perm) => ({
                text: { tag: "plain_text" as const, content: PERMISSION_LABELS[perm] },
                value: perm,
              })),
            },
          ],
        },
      ],
    },
  ];

  if (showAdvanced) {
    elements.push({
      tag: "input",
      element_id: `${prefix}_args`,
      name: `${prefix}_args`,
      width: "fill",
      placeholder: {
        tag: "plain_text",
        content: `${title} extra CLI args (highest priority), e.g. --max-turns 30`,
      },
      ...(argsDefault ? { default_value: argsDefault } : {}),
    });
  }

  return elements;
}

/**
 * Builds a unified CardKit JSON 2.0 (`"schema": "2.0"`) Global or Project Config Card:
 * - Loads all 4 roles (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) together inside ONE
 *   compact multi-column `form` with ONE primary `[ Save ]` submit button
 * - Workflow roles (`Orchestrator`, `Subagent`) use a single searchable `provider/model`
 *   dropdown enumerated strictly from providers authenticated in `auth.json`
 *   (zero broken inside-`form` cascading callbacks and zero unauthenticated noise)
 * - Development roles (`Coder`, `Reviewer`) expose `Harness` + free-text `Model` + `Thinking`
 *   + `Permission` (+ `Extra CLI Args` in Advanced)
 * - Utility actions (`[ Refresh ]`, `[ + Advanced ]`, `[ Reset Inherited / Reset to Global ]`)
 *   render as crisp bordered `type: "default"` buttons directly below `form` so every button
 *   looks unmistakably clickable and fires `card.action.trigger` reliably
 * - Strictly validated via `assertValidCardV2Schema` (`element_id <= 20`, total nodes `<= 200`,
 *   zero `form` inside `collapsible_panel`).
 */
export function buildConfigCard(params: BuildConfigCardParams): CardKitV2Card {
  const catalog = params.catalog ?? createPiAiProviderCatalog();
  const isGlobal = params.scope === "global";
  const projectLabel = params.projectName?.trim() || params.projectId?.trim() || "Project";

  const authenticatedProviders: readonly string[] =
    params.authenticatedProviders !== undefined
      ? params.authenticatedProviders
      : catalog.listAuthenticatedProviders
        ? catalog.listAuthenticatedProviders()
        : catalog.listProviders().map((p) => p.id);

  const hasExistingAdvanced = Boolean(
    extractAdvancedWorkflowFields(params.effective.workflow.orchestrator) ||
      extractAdvancedWorkflowFields(params.effective.workflow.subagent) ||
      params.effective.development.coder.args.length > 0 ||
      params.effective.development.reviewer.args.length > 0,
  );
  const showAdvanced = params.showAdvanced ?? hasExistingAdvanced;

  const basePayload: Record<string, unknown> = {
    scope: params.scope,
    ...(params.projectId ? { projectId: params.projectId } : {}),
  };

  const formElements: CardKitV2NonFormElement[] = [
    ...buildWorkflowRoleElements({
      prefix: "o",
      title: "Orchestrator",
      badge: projectOverrideBadge(params.scope, "orchestrator", params.projectOverrideConfig),
      effectiveRole: params.effective.workflow.orchestrator,
      authenticatedProviders,
      showAdvanced,
      catalog,
    }),
    ...buildWorkflowRoleElements({
      prefix: "s",
      title: "Subagent",
      badge: projectOverrideBadge(params.scope, "subagent", params.projectOverrideConfig),
      effectiveRole: params.effective.workflow.subagent,
      authenticatedProviders,
      showAdvanced,
      catalog,
    }),
    ...buildDevelopmentRoleElements({
      prefix: "c",
      title: "Coder",
      badge: projectOverrideBadge(params.scope, "coder", params.projectOverrideConfig),
      effectiveRole: params.effective.development.coder,
      showAdvanced,
    }),
    ...buildDevelopmentRoleElements({
      prefix: "r",
      title: "Reviewer",
      badge: projectOverrideBadge(params.scope, "reviewer", params.projectOverrideConfig),
      effectiveRole: params.effective.development.reviewer,
      showAdvanced,
    }),
    {
      tag: "column_set",
      element_id: "cfg_save_row",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "auto",
          elements: [
            {
              tag: "button",
              element_id: "btn_cfg_save",
              name: "btn_cfg_save",
              type: "primary",
              size: "small",
              form_action_type: "submit",
              text: { tag: "plain_text", content: "Save" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    ...basePayload,
                    action: CONFIG_CARD_ACTIONS.SAVE_ALL,
                    showAdvanced,
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  ];

  const form: CardKitV2Form = {
    tag: "form",
    element_id: "cfg_form",
    name: "cfg_form",
    elements: formElements,
  };

  const toolsBar: CardKitV2Element = {
    tag: "column_set",
    element_id: "cfg_tools",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            element_id: "btn_cfg_ref",
            type: "default",
            size: "small",
            text: { tag: "plain_text", content: "Refresh" },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: CONFIG_CARD_ACTIONS.REFRESH,
                  showAdvanced,
                },
              },
            ],
          },
        ],
      },
      {
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            element_id: "btn_cfg_adv",
            type: "default",
            size: "small",
            text: {
              tag: "plain_text",
              content: showAdvanced ? "Hide Advanced" : "+ Advanced",
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: CONFIG_CARD_ACTIONS.TOGGLE_ADVANCED,
                  showAdvanced: !showAdvanced,
                },
              },
            ],
          },
        ],
      },
      {
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            element_id: "btn_cfg_rst",
            type: "default",
            size: "small",
            text: {
              tag: "plain_text",
              content: isGlobal ? "Reset Inherited" : "Reset to Global",
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  ...basePayload,
                  action: CONFIG_CARD_ACTIONS.RESET_ALL,
                  showAdvanced,
                },
              },
            ],
          },
        ],
      },
    ],
  };

  const authSummary =
    authenticatedProviders.length > 0
      ? `Logged-in providers: \`${authenticatedProviders.join("`, `")}\``
      : "No logged-in model providers yet — sign in on the host then click Refresh";

  const elements: CardKitV2Element[] = [
    form,
    toolsBar,
    {
      tag: "markdown",
      element_id: "cfg_note",
      text_size: "notation",
      content: isGlobal
        ? `${authSummary} · Editable by **Global Admins** only · API keys stay host-only`
        : `${authSummary} · Editable by **Project Maintainers** only · Chat overrides take top priority`,
    },
  ];

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: isGlobal
          ? "SpecOvO Global Config"
          : `Project Config · ${projectLabel}`,
      },
    },
    header: {
      title: {
        tag: "plain_text",
        content: isGlobal
          ? "SpecOvO Global Config"
          : `Project Config · ${projectLabel}`,
      },
      subtitle: {
        tag: "plain_text",
        content: isGlobal
          ? "Default workflow & development roles for all projects"
          : `Project overrides for ${projectLabel}`,
      },
      template: isGlobal ? "indigo" : "turquoise",
    },
    body: {
      vertical_spacing: "small",
      elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

function formatFeishuSafeConfigError(error: unknown): string {
  if (error instanceof SchemaValidationError) {
    return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  }
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/~\/\.specovo(?:\/[^\s),;:'"]*)?/g, "configuration")
    .replace(/\/[^\s),;:'"]+/g, "<redacted-path>")
    .replace(/\b(?:config\.jsonc|feishu\.jsonc|project\.jsonc|auth\.json|\.env)\b/g, "configuration")
    .trim();
}

export interface ConfigPanelControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly catalog?: ConfigProviderCatalog;
  /** Optional override for host `~/.pi/agent/auth.json` path (pass `null` to disable host fallback). */
  readonly piAuthPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly onConfigUpdated?: (info: {
    readonly scope: ConfigCardScope;
    readonly projectId?: string;
    readonly role?: ConfigRoleKey;
  }) => void | Promise<void>;
}

function readFormString(
  formValue: Record<string, unknown> | undefined,
  key: string,
): string {
  const val = formValue?.[key];
  return typeof val === "string" ? val.trim() : "";
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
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
        return { ok: false, reason: `${roleLabel} Advanced JSON "model" must be a non-empty string.` };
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

function parseSubmittedWorkflowRole(params: {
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
    return {
      ok: false,
      reason: `${roleLabel} Model is required.`,
    };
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

function parseSubmittedDevelopmentRole(params: {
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

/**
 * Stateful Feishu CardKit 2.0 controller for both **Global Config Card** (DM `/config`)
 * and **Project Config Card** (group `@<bot-name> config` or Dashboard `[ Project Config ]`),
 * loading all 4 roles inside one single form with one primary `[ Save ]` submit button,
 * `auth.json`-filtered searchable `provider/model` workflow dropdowns, bordered utility buttons,
 * deterministic `operator.open_id` RBAC, TypeBox `ConfigSchema` validation, and atomic `.jsonc`
 * persistence.
 */
export class ConfigPanelController {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly catalog: ConfigProviderCatalog;
  private readonly onConfigUpdated?: ConfigPanelControllerOptions["onConfigUpdated"];

  public constructor(options: ConfigPanelControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.catalog =
      options.catalog ??
      createPiAiProviderCatalog({
        specovoAuthPath: options.store.paths.authPath,
        piAuthPath: options.piAuthPath,
        env: options.env,
      });
    this.onConfigUpdated = options.onConfigUpdated;
  }

  public buildGlobalConfigCard(viewState?: ConfigCardViewState): CardKitV2Card {
    const globalConfig = this.store.readGlobalConfig();
    const effective = resolveEffectiveConfigFromLayers({ globalConfig });
    return buildConfigCard({
      scope: "global",
      globalConfig,
      effective,
      ...(viewState?.showAdvanced !== undefined ? { showAdvanced: viewState.showAdvanced } : {}),
      catalog: this.catalog,
    });
  }

  public buildProjectConfigCard(
    projectId: string,
    viewState?: ConfigCardViewState,
  ): CardKitV2Card {
    const project = this.store.readProjectConfig(projectId);
    const globalConfig = this.store.readGlobalConfig();
    const projectOverrideConfig = this.store.readProjectOverrideConfig(projectId);
    const effective = resolveEffectiveConfigFromLayers({
      globalConfig,
      projectOverrideConfig,
    });
    return buildConfigCard({
      scope: "project",
      projectId: project.id,
      ...(project.name ? { projectName: project.name } : {}),
      globalConfig,
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      effective,
      ...(viewState?.showAdvanced !== undefined ? { showAdvanced: viewState.showAdvanced } : {}),
      catalog: this.catalog,
    });
  }

  /**
   * Sends the interactive Global Config Card in a DM to `recipientOpenId`.
   * Checks `feishu.jsonc` `globalAdmins` before dispatching.
   */
  public async sendGlobalConfigCardDm(
    recipientOpenId: string,
  ): Promise<
    | { ok: true; cardId: string; messageId: string }
    | { ok: false; reason: string }
  > {
    const cleanId = recipientOpenId.trim();
    if (!this.isAuthorizedGlobalAdmin(cleanId)) {
      return {
        ok: false,
        reason:
          "Permission denied: Only Global Admins may access Global Config.",
      };
    }
    const card = this.buildGlobalConfigCard();
    const client = this.getClient();
    const sent = await this.createAndSendCard(client, "open_id", cleanId, card);
    return { ok: true, ...sent };
  }

  /**
   * Posts the interactive Project Config Card in the bound project group `chatId`.
   */
  public async sendProjectConfigCardToGroup(
    projectId: string,
    replyToMessageId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const project = this.store.readProjectConfig(projectId);
    const card = this.buildProjectConfigCard(projectId);
    const client = this.getClient(projectId);
    if (replyToMessageId?.trim()) {
      return this.createAndReplyCard(client, replyToMessageId.trim(), card);
    }
    return this.createAndSendCard(client, "chat_id", project.chatId, card);
  }

  /**
   * Handles all `cfg.*` `card.action.trigger` callbacks synchronously and returns an
   * immediate toast + updated CardKit 2.0 payload for in-place rendering inside Feishu.
   */
  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    const scope: ConfigCardScope = value.scope === "project" ? "project" : "global";
    const projectId =
      typeof value.projectId === "string" && value.projectId.trim().length > 0
        ? value.projectId.trim()
        : undefined;
    const operatorId = event.operator?.open_id?.trim() ?? "";

    if (scope === "project" && !projectId) {
      return {
        toast: { type: "error", content: "Missing projectId on Project Config Card." },
      };
    }

    const showAdvanced = parseOptionalBoolean(value.showAdvanced);

    const renderCurrent = (viewState?: ConfigCardViewState): CardKitV2Card =>
      scope === "global"
        ? this.buildGlobalConfigCard(viewState)
        : this.buildProjectConfigCard(projectId!, viewState);

    // 1. Toggle Advanced Workflow JSON / Custom provider/model & Extra CLI Args inputs
    if (action === CONFIG_CARD_ACTIONS.TOGGLE_ADVANCED) {
      return {
        card: {
          type: "raw",
          data: renderCurrent({
            showAdvanced: Boolean(showAdvanced),
          }),
        },
      };
    }

    // 2. Read-only Refresh (reloads config.jsonc & auth.json authenticated providers)
    if (action === CONFIG_CARD_ACTIONS.REFRESH) {
      return {
        toast: { type: "info", content: "Refreshed latest settings and available models." },
        card: {
          type: "raw",
          data: renderCurrent(showAdvanced !== undefined ? { showAdvanced } : undefined),
        },
      };
    }

    // 3. Mutating actions (`cfg.save` / `cfg.reset`) require deterministic RBAC verification!
    const authErr = this.verifyMutationAuthority(scope, projectId, operatorId);
    if (authErr) {
      return {
        toast: { type: "error", content: authErr },
      };
    }

    if (action === CONFIG_CARD_ACTIONS.RESET_ALL) {
      return this.handleResetAll(scope, projectId, showAdvanced, renderCurrent);
    }

    if (action === CONFIG_CARD_ACTIONS.SAVE_ALL) {
      return this.handleSaveAll(
        scope,
        projectId,
        event,
        { showAdvanced: Boolean(showAdvanced) },
        renderCurrent,
      );
    }

    return {
      toast: { type: "warning", content: "Unrecognized config card action." },
    };
  }

  private isAuthorizedGlobalAdmin(operatorId: string): boolean {
    if (!operatorId) {
      return false;
    }
    try {
      const feishu = this.store.readFeishuConfig();
      return feishu.globalAdmins.some((id) => id.trim() === operatorId);
    } catch {
      return false;
    }
  }

  private verifyMutationAuthority(
    scope: ConfigCardScope,
    projectId: string | undefined,
    operatorId: string,
  ): string | undefined {
    if (!operatorId) {
      return "Permission denied: missing Feishu operator open_id.";
    }
    if (scope === "global") {
      if (!this.isAuthorizedGlobalAdmin(operatorId)) {
        return "Permission denied: Only Global Admins may edit Global Config.";
      }
      return undefined;
    }
    const project = this.store.getProject(projectId!);
    if (!project) {
      return `Project "${projectId}" was not found.`;
    }
    const allowed =
      isVerifiedMaintainer(project, operatorId) ||
      (!project.initialized && this.isAuthorizedGlobalAdmin(operatorId));
    if (!allowed) {
      return "Permission denied: Only Project Maintainers may edit Project Config.";
    }
    return undefined;
  }

  private async handleResetAll(
    scope: ConfigCardScope,
    projectId: string | undefined,
    showAdvanced: boolean | undefined,
    renderCurrent: (view?: ConfigCardViewState) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    try {
      if (scope === "global") {
        this.store.updateGlobalConfig((current) => {
          const next: Config = {
            ...current,
            ...(current.workflow ? { workflow: { ...current.workflow } } : {}),
            ...(current.development ? { development: { ...current.development } } : {}),
          };
          if (next.workflow) {
            delete next.workflow.subagent;
          }
          if (next.development) {
            delete next.development.reviewer;
          }
          return normalizeConfigOverrides(next);
        });
      } else {
        this.store.writeProjectOverrideConfig(projectId!, {});
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
      });

      return {
        toast: {
          type: "success",
          content:
            scope === "project"
              ? "Project overrides cleared; all 4 roles now inherit Global Config."
              : "Reset Subagent & Reviewer to inherit Orchestrator & Coder.",
        },
        card: {
          type: "raw",
          data: renderCurrent(showAdvanced !== undefined ? { showAdvanced } : undefined),
        },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Reset failed: ${formatFeishuSafeConfigError(error)}`,
        },
      };
    }
  }

  private async handleSaveAll(
    scope: ConfigCardScope,
    projectId: string | undefined,
    event: FeishuCardActionTriggerEvent,
    viewState: { showAdvanced: boolean },
    renderCurrent: (view?: ConfigCardViewState) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    const formValue = event.action?.form_value;
    const effectiveShowAdvanced =
      viewState.showAdvanced ||
      (formValue !== undefined &&
        ("o_adv" in formValue ||
          "s_adv" in formValue ||
          "c_args" in formValue ||
          "r_args" in formValue));

    try {
      const globalConfig = this.store.readGlobalConfig();
      const projectOverrideConfig =
        scope === "project" ? this.store.readProjectOverrideConfig(projectId!) : undefined;
      const effectiveBefore = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig,
      });

      const parsedOrch = parseSubmittedWorkflowRole({
        prefix: "o",
        roleLabel: "Orchestrator",
        formValue,
        existingEffective: effectiveBefore.workflow.orchestrator,
        showAdvanced: effectiveShowAdvanced,
      });
      if (!parsedOrch.ok) {
        return { toast: { type: "error", content: parsedOrch.reason } };
      }

      const parsedSub = parseSubmittedWorkflowRole({
        prefix: "s",
        roleLabel: "Subagent",
        formValue,
        existingEffective: effectiveBefore.workflow.subagent,
        showAdvanced: effectiveShowAdvanced,
      });
      if (!parsedSub.ok) {
        return { toast: { type: "error", content: parsedSub.reason } };
      }

      const parsedCoder = parseSubmittedDevelopmentRole({
        prefix: "c",
        roleLabel: "Coder",
        formValue,
        existingEffective: effectiveBefore.development.coder,
        showAdvanced: effectiveShowAdvanced,
      });
      if (!parsedCoder.ok) {
        return { toast: { type: "error", content: parsedCoder.reason } };
      }

      const parsedReviewer = parseSubmittedDevelopmentRole({
        prefix: "r",
        roleLabel: "Reviewer",
        formValue,
        existingEffective: effectiveBefore.development.reviewer,
        showAdvanced: effectiveShowAdvanced,
      });
      if (!parsedReviewer.ok) {
        return { toast: { type: "error", content: parsedReviewer.reason } };
      }

      if (scope === "global") {
        const nextOrch = parsedOrch.config;
        const resolvedNextOrch: ResolvedWorkflowRoleConfig = {
          ...nextOrch,
          provider: nextOrch.provider!,
          model: nextOrch.model!,
        };
        const nextCoder = parsedCoder.config;
        const resolvedNextCoder: ResolvedDevelopmentRoleConfig = {
          harness: nextCoder.harness!,
          ...(nextCoder.model ? { model: nextCoder.model } : {}),
          ...(nextCoder.thinkingLevel ? { thinkingLevel: nextCoder.thinkingLevel } : {}),
          permission: nextCoder.permission ?? "auto",
          args: nextCoder.args ?? [],
        };

        // Feishu submits every form control's rendered default_value / initial_option.
        // If Subagent or Reviewer was previously inherited (absent from this layer) and its
        // submitted fields still equal the pre-edit effective values, treat it as untouched
        // so it continues inheriting from the newly saved Orchestrator / Coder instead of
        // pinning a stale override.
        const hadExplicitGlobalSub = hasAnyDefinedValue(
          globalConfig.workflow?.subagent as Record<string, unknown> | undefined,
        );
        const subUntouchedInherited =
          !hadExplicitGlobalSub &&
          canonicalWorkflowEquals(parsedSub.config, effectiveBefore.workflow.subagent);
        const omitSubagent =
          subUntouchedInherited || canonicalWorkflowEquals(parsedSub.config, resolvedNextOrch);

        const hadExplicitGlobalRev = hasAnyDefinedValue(
          globalConfig.development?.reviewer as Record<string, unknown> | undefined,
        );
        const revUntouchedInherited =
          !hadExplicitGlobalRev &&
          canonicalDevelopmentEquals(parsedReviewer.config, effectiveBefore.development.reviewer);
        const omitReviewer =
          revUntouchedInherited ||
          canonicalDevelopmentEquals(parsedReviewer.config, resolvedNextCoder);

        this.store.updateGlobalConfig((current) =>
          normalizeConfigOverrides({
            $schema: current.$schema,
            workflow: {
              orchestrator: nextOrch,
              ...(omitSubagent ? {} : { subagent: parsedSub.config }),
            },
            development: {
              coder: nextCoder,
              ...(omitReviewer ? {} : { reviewer: parsedReviewer.config }),
            },
          }),
        );
      } else {
        const globalEffective = resolveEffectiveConfigFromLayers({ globalConfig });

        const orchOverride = canonicalWorkflowEquals(
          parsedOrch.config,
          globalEffective.workflow.orchestrator,
        )
          ? undefined
          : parsedOrch.config;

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
          canonicalWorkflowEquals(parsedSub.config, effectiveBefore.workflow.subagent);
        const subOverride =
          projSubUntouchedInherited ||
          canonicalWorkflowEquals(parsedSub.config, baseAfterOrch.workflow.subagent)
            ? undefined
            : parsedSub.config;

        const coderOverride = canonicalDevelopmentEquals(
          parsedCoder.config,
          globalEffective.development.coder,
        )
          ? undefined
          : parsedCoder.config;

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
          canonicalDevelopmentEquals(parsedReviewer.config, effectiveBefore.development.reviewer);
        const reviewerOverride =
          projRevUntouchedInherited ||
          canonicalDevelopmentEquals(parsedReviewer.config, baseAfterCoder.development.reviewer)
            ? undefined
            : parsedReviewer.config;

        this.store.writeProjectOverrideConfig(
          projectId!,
          normalizeConfigOverrides({
            ...(orchOverride || subOverride
              ? {
                  workflow: {
                    ...(orchOverride ? { orchestrator: orchOverride } : {}),
                    ...(subOverride ? { subagent: subOverride } : {}),
                  },
                }
              : {}),
            ...(coderOverride || reviewerOverride
              ? {
                  development: {
                    ...(coderOverride ? { coder: coderOverride } : {}),
                    ...(reviewerOverride ? { reviewer: reviewerOverride } : {}),
                  },
                }
              : {}),
          }),
        );
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
      });

      return {
        toast: {
          type: "success",
          content: "Saved all 4 roles.",
        },
        card: {
          type: "raw",
          data: renderCurrent({ showAdvanced: effectiveShowAdvanced }),
        },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Validation failed: ${formatFeishuSafeConfigError(error)}`,
        },
      };
    }
  }

  private async createAndSendCard(
    client: FeishuSdkClient,
    receiveIdType: "open_id" | "chat_id",
    receiveId: string,
    card: CardKitV2Card,
  ): Promise<{ cardId: string; messageId: string }> {
    const createRes = await client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create Config Card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id?.trim();
    if (!cardId) {
      throw new Error("CardKit create response missing card_id for Config Card");
    }
    const sendRes = await client.im.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: receiveId,
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    });
    if (sendRes.code !== undefined && sendRes.code !== 0) {
      throw new Error(
        `Failed to send Config Card: ${sendRes.msg ?? String(sendRes.code)}`,
      );
    }
    return {
      cardId,
      messageId: sendRes.data?.message_id ?? "",
    };
  }

  private async createAndReplyCard(
    client: FeishuSdkClient,
    replyToMessageId: string,
    card: CardKitV2Card,
  ): Promise<{ cardId: string; messageId: string }> {
    const createRes = await client.cardkit.v1.card.create({
      data: {
        type: "card_json",
        data: JSON.stringify(card),
      },
    });
    if (createRes.code !== undefined && createRes.code !== 0) {
      throw new Error(
        `Failed to create Config Card: ${createRes.msg ?? String(createRes.code)}`,
      );
    }
    const cardId = createRes.data?.card_id?.trim();
    if (!cardId) {
      throw new Error("CardKit create response missing card_id for Config Card");
    }
    const replyRes = await client.im.message.reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: cardId },
        }),
      },
    });
    if (replyRes.code !== undefined && replyRes.code !== 0) {
      throw new Error(
        `Failed to reply with Config Card: ${replyRes.msg ?? String(replyRes.code)}`,
      );
    }
    return {
      cardId,
      messageId: replyRes.data?.message_id ?? "",
    };
  }
}

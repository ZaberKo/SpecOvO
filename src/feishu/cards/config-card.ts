import type { Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { isVerifiedMaintainer } from "../../execution/auth-guard.js";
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
  type ResolvedEffectiveConfig,
  type SpecovoStore,
} from "../../storage/store.js";
import type {
  CardKitV2Button,
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2Form,
  CardKitV2NonFormElement,
  CardKitV2SelectOption,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
} from "./schema-guard.js";

export const CONFIG_CARD_ACTIONS = {
  SELECT_TAB: "cfg.tab",
  SELECT_PROVIDER: "cfg.provider",
  SAVE_ROLE: "cfg.save",
  RESET_ROLE: "cfg.reset",
  REFRESH: "cfg.refresh",
} as const;

export type ConfigCardScope = "global" | "project";
export type ConfigRoleKey = "orchestrator" | "subagent" | "coder" | "reviewer";

const ROLE_ORDER: readonly ConfigRoleKey[] = [
  "orchestrator",
  "subagent",
  "coder",
  "reviewer",
];

const ROLE_LABELS: Readonly<Record<ConfigRoleKey, string>> = {
  orchestrator: "Orchestrator",
  subagent: "Subagent",
  coder: "Coder",
  reviewer: "Reviewer",
};

const ROLE_DESCRIPTIONS: Readonly<Record<ConfigRoleKey, string>> = {
  orchestrator: "Primary thread agent (spec-grill, spec-plan, review, spec-sync)",
  subagent: "Blank-context background supervisor (recon, pre-review, Herdr orchestration)",
  coder: "Interactive coding CLI inside sandboxed Herdr pane",
  reviewer: "Fresh-session behavioral verification CLI inside sandboxed Herdr pane",
};

const HARNESS_LABELS: Readonly<Record<CodingHarness, string>> = {
  claude: "claude (Claude Code)",
  codex: "codex (OpenAI Codex)",
  agy: "agy (Antigravity)",
  pi: "pi (Pi Coding Agent)",
};

const PERMISSION_LABELS: Readonly<Record<DevelopmentPermission, string>> = {
  auto: "auto (Workspace edits inside sandbox)",
  ask: "ask (Prompt before edits)",
  bypass: "bypass (Skip harness approval prompts)",
};

const UNSET_SENTINEL = "__unset__";
const CUSTOM_MODEL_SENTINEL = "__custom__";
const MAX_MODEL_DROPDOWN_OPTIONS = 80;

const ALLOWED_ADVANCED_WORKFLOW_KEYS = new Set([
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
}

/**
 * Default provider/model catalog backed by `@earendil-works/pi-ai` `builtinModels()`.
 */
export function createPiAiProviderCatalog(models?: Models): ConfigProviderCatalog {
  const registry = models ?? builtinModels();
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
      return rawModels.slice(0, MAX_MODEL_DROPDOWN_OPTIONS).map((m) => ({
        id: m.id,
        label: m.name && m.name !== m.id ? `${m.id} — ${m.name}` : m.id,
      }));
    },
  };
}

export interface BuildConfigCardParams {
  readonly scope: ConfigCardScope;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly activeRole: ConfigRoleKey;
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effective: ResolvedEffectiveConfig;
  /** Draft provider selected in the dropdown before `[ Save ]` is clicked. */
  readonly draftProvider?: string;
  readonly catalog?: ConfigProviderCatalog;
}

function isConfigRoleKey(value: unknown): value is ConfigRoleKey {
  return (
    value === "orchestrator" ||
    value === "subagent" ||
    value === "coder" ||
    value === "reviewer"
  );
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

function roleSourceTag(
  scope: ConfigCardScope,
  role: ConfigRoleKey,
  globalConfig: Config,
  projectOverrideConfig?: Config,
): string {
  const isWorkflow = role === "orchestrator" || role === "subagent";
  const projectLayer = isWorkflow
    ? (projectOverrideConfig?.workflow?.[role] as Record<string, unknown> | undefined)
    : (projectOverrideConfig?.development?.[role] as Record<string, unknown> | undefined);
  const globalLayer = isWorkflow
    ? (globalConfig.workflow?.[role] as Record<string, unknown> | undefined)
    : (globalConfig.development?.[role] as Record<string, unknown> | undefined);

  if (scope === "project") {
    if (hasAnyDefinedValue(projectLayer)) {
      return " *(project)*";
    }
    if (role === "subagent" && !hasAnyDefinedValue(globalLayer)) {
      return " *(inherits Orchestrator)*";
    }
    if (role === "reviewer" && !hasAnyDefinedValue(globalLayer)) {
      return " *(inherits Coder)*";
    }
    return " *(global)*";
  }

  if (role === "subagent" && !hasAnyDefinedValue(globalLayer)) {
    return " *(inherits Orchestrator)*";
  }
  if (role === "reviewer" && !hasAnyDefinedValue(globalLayer)) {
    return " *(inherits Coder)*";
  }
  return "";
}

function formatWorkflowLine(
  label: string,
  role: { provider: string; model: string; thinkingLevel?: ThinkingLevel },
  tag: string,
): string {
  const think = role.thinkingLevel ? ` · ${role.thinkingLevel}` : "";
  return `• **${label}**: \`${escapeCardMarkdownText(role.provider)} / ${escapeCardMarkdownText(role.model)}\`${think}${tag}`;
}

function formatDevelopmentLine(
  label: string,
  role: {
    harness: CodingHarness;
    model?: string;
    thinkingLevel?: ThinkingLevel;
    permission: DevelopmentPermission;
    args: readonly string[];
  },
  tag: string,
): string {
  const parts: string[] = [role.harness];
  if (role.model) {
    parts.push(role.model);
  }
  if (role.thinkingLevel) {
    parts.push(role.thinkingLevel);
  }
  const extra = role.args.length > 0 ? ` · +${role.args.length} arg(s)` : "";
  return `• **${label}**: \`${escapeCardMarkdownText(parts.join(" / "))}\` · ${role.permission}${extra}${tag}`;
}

function extractAdvancedWorkflowFields(
  roleConfig: WorkflowRoleConfig | undefined,
): Record<string, unknown> | undefined {
  if (!roleConfig) {
    return undefined;
  }
  const advanced: Record<string, unknown> = {};
  for (const key of ALLOWED_ADVANCED_WORKFLOW_KEYS) {
    const val = (roleConfig as Record<string, unknown>)[key];
    if (val !== undefined) {
      advanced[key] = val;
    }
  }
  return Object.keys(advanced).length > 0 ? advanced : undefined;
}

/**
 * Quote-aware CLI argument splitter (`--flag "a b"` -> `["--flag", "a b"]`).
 */
export function parseCliArgsInput(raw: string): { ok: true; args: string[] } | { ok: false; reason: string } {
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

function canResetRole(scope: ConfigCardScope, role: ConfigRoleKey): boolean {
  if (scope === "project") {
    return true;
  }
  return role === "subagent" || role === "reviewer";
}

function buildProviderOptions(
  catalog: ConfigProviderCatalog,
  selectedProvider: string,
): CardKitV2SelectOption[] {
  const providers = catalog.listProviders();
  const seen = new Set<string>();
  const options: CardKitV2SelectOption[] = [];

  if (selectedProvider && !providers.some((p) => p.id === selectedProvider)) {
    seen.add(selectedProvider);
    options.push({
      text: { tag: "plain_text", content: `${selectedProvider} (custom)` },
      value: selectedProvider,
    });
  }

  for (const p of providers) {
    if (seen.has(p.id)) {
      continue;
    }
    seen.add(p.id);
    options.push({
      text: { tag: "plain_text", content: p.label.slice(0, 72) },
      value: p.id,
    });
  }

  if (options.length === 0) {
    options.push({
      text: { tag: "plain_text", content: selectedProvider || "anthropic" },
      value: selectedProvider || "anthropic",
    });
  }
  return options;
}

function buildModelOptionsForProvider(
  catalog: ConfigProviderCatalog,
  providerId: string,
  preferredModelId?: string,
): { options: CardKitV2SelectOption[]; initialOption: string; customFallbackValue: string } {
  const models = catalog.listModels(providerId);
  const options: CardKitV2SelectOption[] = [];
  const seen = new Set<string>();

  for (const m of models) {
    if (seen.has(m.id)) {
      continue;
    }
    seen.add(m.id);
    options.push({
      text: { tag: "plain_text", content: m.label.slice(0, 72) },
      value: m.id,
    });
  }

  const trimmedPref = preferredModelId?.trim();
  if (trimmedPref && seen.has(trimmedPref)) {
    return {
      options,
      initialOption: trimmedPref,
      customFallbackValue: "",
    };
  }

  if (trimmedPref) {
    options.unshift({
      text: { tag: "plain_text", content: `${trimmedPref} (current)` },
      value: trimmedPref,
    });
    return {
      options: options.slice(0, MAX_MODEL_DROPDOWN_OPTIONS),
      initialOption: trimmedPref,
      customFallbackValue: "",
    };
  }

  if (options.length > 0) {
    return {
      options,
      initialOption: options[0]!.value,
      customFallbackValue: "",
    };
  }

  options.push({
    text: { tag: "plain_text", content: "Custom model (enter ID below)" },
    value: CUSTOM_MODEL_SENTINEL,
  });
  return {
    options,
    initialOption: CUSTOM_MODEL_SENTINEL,
    customFallbackValue: "",
  };
}

function buildThinkingOptions(): CardKitV2SelectOption[] {
  return [
    { text: { tag: "plain_text", content: "default (unset)" }, value: UNSET_SENTINEL },
    ...THINKING_LEVEL_VALUES.map((level) => ({
      text: { tag: "plain_text" as const, content: level },
      value: level,
    })),
  ];
}

/**
 * Builds a polished CardKit JSON 2.0 (`"schema": "2.0"`) Global or Project Config Card:
 * - Compact 2-column effective 4-role overview (Workflow vs. Development)
 * - 4-role tab switcher (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`)
 * - Live cascading `Provider -> Model` dropdowns for workflow roles
 * - Free-text `Model` + `Harness` / `Thinking Level` / `Permission` / `Args` for development roles
 * - 1-click `[ Reset to Inherited ]` / `[ Reset to Global ]` action
 * - Strictly validated via `assertValidCardV2Schema` (`element_id <= 20`, zero `form` in `collapsible_panel`).
 */
export function buildConfigCard(params: BuildConfigCardParams): CardKitV2Card {
  const catalog = params.catalog ?? createPiAiProviderCatalog();
  const isGlobal = params.scope === "global";
  const projectLabel = params.projectName?.trim() || params.projectId?.trim() || "Project";

  const basePayload: Record<string, unknown> = {
    scope: params.scope,
    ...(params.projectId ? { projectId: params.projectId } : {}),
  };

  // 1. Compact 2-column effective 4-role overview
  const orchLine = formatWorkflowLine(
    "Orchestrator",
    params.effective.workflow.orchestrator,
    roleSourceTag(params.scope, "orchestrator", params.globalConfig, params.projectOverrideConfig),
  );
  const subLine = formatWorkflowLine(
    "Subagent",
    params.effective.workflow.subagent,
    roleSourceTag(params.scope, "subagent", params.globalConfig, params.projectOverrideConfig),
  );
  const coderLine = formatDevelopmentLine(
    "Coder",
    params.effective.development.coder,
    roleSourceTag(params.scope, "coder", params.globalConfig, params.projectOverrideConfig),
  );
  const reviewerLine = formatDevelopmentLine(
    "Reviewer",
    params.effective.development.reviewer,
    roleSourceTag(params.scope, "reviewer", params.globalConfig, params.projectOverrideConfig),
  );

  const elements: CardKitV2Element[] = [
    {
      tag: "column_set",
      element_id: "cfg_overview",
      flex_mode: "bisect",
      horizontal_spacing: "default",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "top",
          elements: [
            {
              tag: "markdown",
              element_id: "cfg_ov_wf",
              content: `**Workflow (\`pi-durable\`)**\n${orchLine}\n${subLine}`,
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "top",
          elements: [
            {
              tag: "markdown",
              element_id: "cfg_ov_dev",
              content: `**Development (Herdr)**\n${coderLine}\n${reviewerLine}`,
            },
          ],
        },
      ],
    },
    { tag: "hr", element_id: "cfg_hr_top" },
    // 2. 4-role tab switcher row
    {
      tag: "column_set",
      element_id: "cfg_tabs",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: ROLE_ORDER.map((role) => ({
        tag: "column" as const,
        width: "auto" as const,
        elements: [
          {
            tag: "button" as const,
            element_id: `tab_${role.slice(0, 8)}`,
            type: params.activeRole === role ? ("primary" as const) : ("default" as const),
            size: "small" as const,
            text: { tag: "plain_text" as const, content: ROLE_LABELS[role] },
            behaviors: [
              {
                type: "callback" as const,
                value: {
                  ...basePayload,
                  action: CONFIG_CARD_ACTIONS.SELECT_TAB,
                  role,
                },
              },
            ],
          },
        ],
      })),
    },
    {
      tag: "markdown",
      element_id: "cfg_role_hdr",
      content: `**Editing · ${ROLE_LABELS[params.activeRole]}** — ${ROLE_DESCRIPTIONS[params.activeRole]}`,
    },
  ];

  // 3. Role-tailored editor
  if (params.activeRole === "orchestrator" || params.activeRole === "subagent") {
    const effectiveRole = params.effective.workflow[params.activeRole];
    const explicitLayer =
      params.scope === "project"
        ? params.projectOverrideConfig?.workflow?.[params.activeRole]
        : params.globalConfig.workflow?.[params.activeRole];

    const activeProvider = params.draftProvider?.trim() || effectiveRole.provider;
    const providerSwitched = activeProvider !== effectiveRole.provider;
    const providerOptions = buildProviderOptions(catalog, activeProvider);
    const modelSelection = buildModelOptionsForProvider(
      catalog,
      activeProvider,
      providerSwitched ? undefined : effectiveRole.model,
    );
    const advancedObj = extractAdvancedWorkflowFields(
      providerSwitched ? undefined : (explicitLayer ?? effectiveRole),
    );
    const advancedDefault = advancedObj ? JSON.stringify(advancedObj) : "";

    // Live cascading Provider selector OUTSIDE form so changing it triggers an immediate in-place card re-render
    elements.push(
      {
        tag: "markdown",
        element_id: "cfg_prov_lbl",
        text_size: "notation",
        content: "**Provider** — switching refreshes the Model dropdown below immediately",
      },
      {
        tag: "select_static",
        element_id: "cfg_provider",
        name: "provider",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select provider..." },
        initial_option: activeProvider,
        options: providerOptions,
        behaviors: [
          {
            type: "callback",
            value: {
              ...basePayload,
              action: CONFIG_CARD_ACTIONS.SELECT_PROVIDER,
              role: params.activeRole,
            },
          },
        ],
      },
    );

    const formElements: CardKitV2NonFormElement[] = [
      {
        tag: "markdown",
        element_id: "cfg_mdl_lbl",
        text_size: "notation",
        content: `**Model** (\`${escapeCardMarkdownText(activeProvider)}\`)`,
      },
      {
        tag: "select_static",
        element_id: "cfg_model",
        name: "model",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select model..." },
        initial_option: modelSelection.initialOption,
        options: modelSelection.options,
      },
      {
        tag: "input",
        element_id: "cfg_cust_mdl",
        name: "customModel",
        width: "fill",
        label: { tag: "plain_text", content: "Custom Model ID (optional)" },
        placeholder: {
          tag: "plain_text",
          content: "Leave blank to use dropdown selection above",
        },
        ...(modelSelection.customFallbackValue
          ? { default_value: modelSelection.customFallbackValue }
          : {}),
      },
      {
        tag: "markdown",
        element_id: "cfg_thk_lbl",
        text_size: "notation",
        content: "**Thinking Level**",
      },
      {
        tag: "select_static",
        element_id: "cfg_think",
        name: "thinkingLevel",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select thinking level..." },
        initial_option: effectiveRole.thinkingLevel ?? UNSET_SENTINEL,
        options: buildThinkingOptions(),
      },
      {
        tag: "input",
        element_id: "cfg_adv_json",
        name: "advancedJson",
        width: "fill",
        label: { tag: "plain_text", content: "Advanced Workflow JSON (optional)" },
        placeholder: {
          tag: "plain_text",
          content: '{"baseUrl":"...","apiKeyEnvVar":"...","maxTurns":20}',
        },
        ...(advancedDefault ? { default_value: advancedDefault } : {}),
      },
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
                text: { tag: "plain_text", content: `Save ${ROLE_LABELS[params.activeRole]}` },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      ...basePayload,
                      action: CONFIG_CARD_ACTIONS.SAVE_ROLE,
                      role: params.activeRole,
                      provider: activeProvider,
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
    elements.push(form);
  } else {
    const effectiveRole = params.effective.development[params.activeRole];
    const argsDefault = formatCliArgsForInput(effectiveRole.args);

    const formElements: CardKitV2NonFormElement[] = [
      {
        tag: "markdown",
        element_id: "cfg_hrn_lbl",
        text_size: "notation",
        content: "**Coding Harness**",
      },
      {
        tag: "select_static",
        element_id: "cfg_harness",
        name: "harness",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select harness..." },
        initial_option: effectiveRole.harness,
        options: CODING_HARNESS_VALUES.map((h) => ({
          text: { tag: "plain_text", content: HARNESS_LABELS[h] },
          value: h,
        })),
      },
      {
        tag: "input",
        element_id: "cfg_dev_mdl",
        name: "model",
        width: "fill",
        label: { tag: "plain_text", content: "Model (free text, blank = harness default)" },
        placeholder: {
          tag: "plain_text",
          content: "auto (harness default) — e.g. claude-opus-4-6 or gpt-5-codex",
        },
        ...(effectiveRole.model ? { default_value: effectiveRole.model } : {}),
      },
      {
        tag: "markdown",
        element_id: "cfg_thk_lbl",
        text_size: "notation",
        content: "**Thinking Level**",
      },
      {
        tag: "select_static",
        element_id: "cfg_think",
        name: "thinkingLevel",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select thinking level..." },
        initial_option: effectiveRole.thinkingLevel ?? UNSET_SENTINEL,
        options: buildThinkingOptions(),
      },
      {
        tag: "markdown",
        element_id: "cfg_prm_lbl",
        text_size: "notation",
        content: "**Permission Policy**",
      },
      {
        tag: "select_static",
        element_id: "cfg_perm",
        name: "permission",
        width: "fill",
        placeholder: { tag: "plain_text", content: "Select permission policy..." },
        initial_option: effectiveRole.permission,
        options: DEVELOPMENT_PERMISSION_VALUES.map((perm) => ({
          text: { tag: "plain_text", content: PERMISSION_LABELS[perm] },
          value: perm,
        })),
      },
      {
        tag: "input",
        element_id: "cfg_args",
        name: "args",
        width: "fill",
        label: { tag: "plain_text", content: "Extra CLI Args (appended last, highest priority)" },
        placeholder: {
          tag: "plain_text",
          content: "Optional whitespace-separated flags, e.g. --max-turns 30",
        },
        ...(argsDefault ? { default_value: argsDefault } : {}),
      },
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
                text: { tag: "plain_text", content: `Save ${ROLE_LABELS[params.activeRole]}` },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      ...basePayload,
                      action: CONFIG_CARD_ACTIONS.SAVE_ROLE,
                      role: params.activeRole,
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
    elements.push(form);
  }

  // 4. Secondary action row (Reset inheritance + Refresh) & subtle permission footer
  const footerButtons: CardKitV2Button[] = [];
  if (canResetRole(params.scope, params.activeRole)) {
    const resetLabel =
      params.scope === "project" ? "Reset to Global" : "Reset to Inherited";
    footerButtons.push({
      tag: "button",
      element_id: "btn_cfg_rst",
      type: "default",
      size: "small",
      text: { tag: "plain_text", content: resetLabel },
      behaviors: [
        {
          type: "callback",
          value: {
            ...basePayload,
            action: CONFIG_CARD_ACTIONS.RESET_ROLE,
            role: params.activeRole,
          },
        },
      ],
    });
  }
  footerButtons.push({
    tag: "button",
    element_id: "btn_cfg_ref",
    type: "text",
    size: "small",
    text: { tag: "plain_text", content: "Refresh" },
    behaviors: [
      {
        type: "callback",
        value: {
          ...basePayload,
          action: CONFIG_CARD_ACTIONS.REFRESH,
          role: params.activeRole,
        },
      },
    ],
  });

  elements.push(
    { tag: "hr", element_id: "cfg_hr_btm" },
    {
      tag: "column_set",
      element_id: "cfg_footer",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: footerButtons.map((btn) => ({
        tag: "column" as const,
        width: "auto" as const,
        elements: [btn],
      })),
    },
    {
      tag: "markdown",
      element_id: "cfg_note",
      text_size: "notation",
      content: isGlobal
        ? "Editable by **Global Admins** only · API keys & secrets stay local in `~/.specovo/.env`"
        : "Editable by **Project Maintainers** only · Per-thread user requests still take highest priority",
    },
  );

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
          ? "Default workflow & development roles · ~/.specovo/config.jsonc"
          : `Overrides global defaults · projects/${params.projectId ?? ""}/config.jsonc`,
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

export interface ConfigPanelControllerOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly catalog?: ConfigProviderCatalog;
  readonly onConfigUpdated?: (info: {
    readonly scope: ConfigCardScope;
    readonly projectId?: string;
    readonly role: ConfigRoleKey;
  }) => void | Promise<void>;
}

function readFormString(
  formValue: Record<string, unknown> | undefined,
  key: string,
): string {
  const val = formValue?.[key];
  return typeof val === "string" ? val.trim() : "";
}

function parseAdvancedWorkflowJson(
  raw: string,
): { ok: true; value: Partial<WorkflowRoleConfig> } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      reason: `Invalid Advanced Workflow JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Advanced Workflow JSON must be a JSON object." };
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (!ALLOWED_ADVANCED_WORKFLOW_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Unsupported key "${key}" in Advanced Workflow JSON (allowed: ${[...ALLOWED_ADVANCED_WORKFLOW_KEYS].join(", ")}).`,
      };
    }
    result[key] = val;
  }
  try {
    assertNoEmbeddedSecrets(result);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Embedded secrets are not allowed in config.jsonc.",
    };
  }
  return { ok: true, value: result as Partial<WorkflowRoleConfig> };
}

/**
 * Stateful Feishu CardKit 2.0 controller for both **Global Config Card** (DM `/config`)
 * and **Project Config Card** (group `@<bot-name> config` or Dashboard `[ Project Config ]`),
 * enforcing deterministic `operator.open_id` RBAC, live cascading `Provider -> Model`
 * dropdowns, TypeBox `ConfigSchema` validation, and atomic `.jsonc` writes.
 */
export class ConfigPanelController {
  private readonly store: SpecovoStore;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly catalog: ConfigProviderCatalog;
  private readonly onConfigUpdated?: ConfigPanelControllerOptions["onConfigUpdated"];

  public constructor(options: ConfigPanelControllerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.catalog = options.catalog ?? createPiAiProviderCatalog();
    this.onConfigUpdated = options.onConfigUpdated;
  }

  public buildGlobalConfigCard(
    activeRole: ConfigRoleKey = "orchestrator",
    draftProvider?: string,
  ): CardKitV2Card {
    const globalConfig = this.store.readGlobalConfig();
    const effective = resolveEffectiveConfigFromLayers({ globalConfig });
    return buildConfigCard({
      scope: "global",
      activeRole,
      globalConfig,
      effective,
      ...(draftProvider ? { draftProvider } : {}),
      catalog: this.catalog,
    });
  }

  public buildProjectConfigCard(
    projectId: string,
    activeRole: ConfigRoleKey = "orchestrator",
    draftProvider?: string,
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
      activeRole,
      globalConfig,
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      effective,
      ...(draftProvider ? { draftProvider } : {}),
      catalog: this.catalog,
    });
  }

  /**
   * Sends the interactive Global Config Card in a DM to `recipientOpenId`.
   * Checks `feishu.jsonc` `globalAdmins` before dispatching.
   */
  public async sendGlobalConfigCardDm(
    recipientOpenId: string,
    activeRole: ConfigRoleKey = "orchestrator",
  ): Promise<
    | { ok: true; cardId: string; messageId: string }
    | { ok: false; reason: string }
  > {
    const cleanId = recipientOpenId.trim();
    if (!this.isAuthorizedGlobalAdmin(cleanId)) {
      return {
        ok: false,
        reason: "Permission denied: Only Global Admins (feishu.jsonc globalAdmins) may access Global Config.",
      };
    }
    const card = this.buildGlobalConfigCard(activeRole);
    const client = this.getClient();
    const sent = await this.createAndSendCard(client, "open_id", cleanId, card);
    return { ok: true, ...sent };
  }

  /**
   * Posts the interactive Project Config Card in the bound project group `chatId`.
   */
  public async sendProjectConfigCardToGroup(
    projectId: string,
    activeRole: ConfigRoleKey = "orchestrator",
    replyToMessageId?: string,
  ): Promise<{ cardId: string; messageId: string }> {
    const project = this.store.readProjectConfig(projectId);
    const card = this.buildProjectConfigCard(projectId, activeRole);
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
    const role: ConfigRoleKey = isConfigRoleKey(value.role) ? value.role : "orchestrator";
    const operatorId = event.operator?.open_id?.trim() ?? "";

    if (scope === "project" && !projectId) {
      return {
        toast: { type: "error", content: "Missing projectId on Project Config Card." },
      };
    }

    const renderCurrent = (activeRole: ConfigRoleKey, draftProvider?: string): CardKitV2Card =>
      scope === "global"
        ? this.buildGlobalConfigCard(activeRole, draftProvider)
        : this.buildProjectConfigCard(projectId!, activeRole, draftProvider);

    // 1. Read-only tab switch
    if (action === CONFIG_CARD_ACTIONS.SELECT_TAB) {
      return {
        card: { type: "raw", data: renderCurrent(role) },
      };
    }

    // 2. Read-only live cascading Provider dropdown change
    if (action === CONFIG_CARD_ACTIONS.SELECT_PROVIDER) {
      const selectedProvider =
        event.action?.option?.trim() ||
        (typeof value.provider === "string" ? value.provider.trim() : "");
      if (!selectedProvider) {
        return {
          toast: { type: "warning", content: "Please choose a provider." },
        };
      }
      return {
        toast: {
          type: "info",
          content: `Loaded models for ${selectedProvider}. Pick a model and click Save.`,
        },
        card: { type: "raw", data: renderCurrent(role, selectedProvider) },
      };
    }

    // 3. Read-only Refresh
    if (action === CONFIG_CARD_ACTIONS.REFRESH) {
      return {
        toast: { type: "info", content: "Refreshed from local config.jsonc." },
        card: { type: "raw", data: renderCurrent(role) },
      };
    }

    // 4. Mutating actions (`cfg.save` / `cfg.reset`) require deterministic RBAC verification!
    const authErr = this.verifyMutationAuthority(scope, projectId, operatorId);
    if (authErr) {
      return {
        toast: { type: "error", content: authErr },
      };
    }

    if (action === CONFIG_CARD_ACTIONS.RESET_ROLE) {
      return this.handleResetRole(scope, projectId, role, renderCurrent);
    }

    if (action === CONFIG_CARD_ACTIONS.SAVE_ROLE) {
      return this.handleSaveRole(scope, projectId, role, event, renderCurrent);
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
        return "Permission denied: Only Global Admins (feishu.jsonc globalAdmins) may edit Global Config.";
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

  private async handleResetRole(
    scope: ConfigCardScope,
    projectId: string | undefined,
    role: ConfigRoleKey,
    renderCurrent: (r: ConfigRoleKey) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    if (!canResetRole(scope, role)) {
      return {
        toast: {
          type: "warning",
          content: `Global ${ROLE_LABELS[role]} is the baseline fallback and cannot be cleared.`,
        },
      };
    }

    try {
      if (scope === "global") {
        this.store.updateGlobalConfig((current) => {
          const next: Config = {
            ...current,
            ...(current.workflow ? { workflow: { ...current.workflow } } : {}),
            ...(current.development ? { development: { ...current.development } } : {}),
          };
          if (role === "subagent" && next.workflow) {
            delete next.workflow.subagent;
          } else if (role === "reviewer" && next.development) {
            delete next.development.reviewer;
          }
          return normalizeConfigOverrides(next);
        });
      } else {
        this.store.updateProjectOverrideConfig(projectId!, (current) => {
          const next: Config = {
            ...current,
            ...(current.workflow ? { workflow: { ...current.workflow } } : {}),
            ...(current.development ? { development: { ...current.development } } : {}),
          };
          if (role === "orchestrator" && next.workflow) {
            delete next.workflow.orchestrator;
          } else if (role === "subagent" && next.workflow) {
            delete next.workflow.subagent;
          } else if (role === "coder" && next.development) {
            delete next.development.coder;
          } else if (role === "reviewer" && next.development) {
            delete next.development.reviewer;
          }
          return normalizeConfigOverrides(next);
        });
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
        role,
      });

      const targetDesc = scope === "project" ? "global default" : "inherited baseline";
      return {
        toast: {
          type: "success",
          content: `${ROLE_LABELS[role]} reset to ${targetDesc}.`,
        },
        card: { type: "raw", data: renderCurrent(role) },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Reset failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
  }

  private async handleSaveRole(
    scope: ConfigCardScope,
    projectId: string | undefined,
    role: ConfigRoleKey,
    event: FeishuCardActionTriggerEvent,
    renderCurrent: (r: ConfigRoleKey, draftProvider?: string) => CardKitV2Card,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const formValue = event.action?.form_value;

    try {
      if (role === "orchestrator" || role === "subagent") {
        const provider =
          (typeof value.provider === "string" ? value.provider.trim() : "") ||
          readFormString(formValue, "provider");
        const selectedModel = readFormString(formValue, "model");
        const customModel = readFormString(formValue, "customModel");
        const model =
          customModel || (selectedModel === CUSTOM_MODEL_SENTINEL ? "" : selectedModel);
        const rawThinking = readFormString(formValue, "thinkingLevel");
        const rawAdvanced = readFormString(formValue, "advancedJson");

        if (!provider) {
          return {
            toast: { type: "error", content: "Provider is required." },
          };
        }
        if (!model) {
          return {
            toast: {
              type: "error",
              content: "Model is required (pick from the dropdown or enter a Custom Model ID).",
            },
          };
        }
        if (rawThinking && rawThinking !== UNSET_SENTINEL && !isThinkingLevel(rawThinking)) {
          return {
            toast: { type: "error", content: `Invalid thinking level "${rawThinking}".` },
          };
        }
        const parsedAdvanced = parseAdvancedWorkflowJson(rawAdvanced);
        if (!parsedAdvanced.ok) {
          return {
            toast: { type: "error", content: parsedAdvanced.reason },
          };
        }

        const rolePatch: WorkflowRoleConfig = {
          ...parsedAdvanced.value,
          provider,
          model,
          ...(rawThinking && rawThinking !== UNSET_SENTINEL
            ? { thinkingLevel: rawThinking as ThinkingLevel }
            : {}),
        };
        assertNoEmbeddedSecrets(rolePatch);

        if (scope === "global") {
          this.store.updateGlobalConfig((current) => ({
            ...current,
            workflow: {
              ...(current.workflow ?? {}),
              [role]: rolePatch,
            },
          }));
        } else {
          this.store.updateProjectOverrideConfig(projectId!, (current) => ({
            ...current,
            workflow: {
              ...(current.workflow ?? {}),
              [role]: rolePatch,
            },
          }));
        }
      } else {
        const harness = readFormString(formValue, "harness");
        const model = readFormString(formValue, "model");
        const rawThinking = readFormString(formValue, "thinkingLevel");
        const permission = readFormString(formValue, "permission");
        const rawArgs = readFormString(formValue, "args");

        if (!harness || !isCodingHarness(harness)) {
          return {
            toast: {
              type: "error",
              content: `Harness must be one of: ${CODING_HARNESS_VALUES.join(", ")}.`,
            },
          };
        }
        if (rawThinking && rawThinking !== UNSET_SENTINEL && !isThinkingLevel(rawThinking)) {
          return {
            toast: { type: "error", content: `Invalid thinking level "${rawThinking}".` },
          };
        }
        if (permission && !isDevelopmentPermission(permission)) {
          return {
            toast: {
              type: "error",
              content: `Permission must be one of: ${DEVELOPMENT_PERMISSION_VALUES.join(", ")}.`,
            },
          };
        }
        const parsedArgs = parseCliArgsInput(rawArgs);
        if (!parsedArgs.ok) {
          return {
            toast: { type: "error", content: parsedArgs.reason },
          };
        }

        const rolePatch: DevelopmentRoleConfig = {
          harness,
          ...(model ? { model } : {}),
          ...(rawThinking && rawThinking !== UNSET_SENTINEL
            ? { thinkingLevel: rawThinking as ThinkingLevel }
            : {}),
          ...(permission ? { permission: permission as DevelopmentPermission } : {}),
          ...(parsedArgs.args.length > 0 ? { args: parsedArgs.args } : {}),
        };
        assertNoEmbeddedSecrets(rolePatch);

        if (scope === "global") {
          this.store.updateGlobalConfig((current) => ({
            ...current,
            development: {
              ...(current.development ?? {}),
              [role]: rolePatch,
            },
          }));
        } else {
          this.store.updateProjectOverrideConfig(projectId!, (current) => ({
            ...current,
            development: {
              ...(current.development ?? {}),
              [role]: rolePatch,
            },
          }));
        }
      }

      await this.onConfigUpdated?.({
        scope,
        ...(projectId ? { projectId } : {}),
        role,
      });

      return {
        toast: {
          type: "success",
          content: `Saved ${ROLE_LABELS[role]} configuration to config.jsonc.`,
        },
        card: { type: "raw", data: renderCurrent(role) },
      };
    } catch (error) {
      return {
        toast: {
          type: "error",
          content: `Validation failed: ${error instanceof Error ? error.message : String(error)}`,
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

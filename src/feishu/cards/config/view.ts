import {
  CODING_HARNESS_VALUES,
  DEVELOPMENT_PERMISSION_VALUES,
  THINKING_LEVEL_VALUES,
  type Config,
  type DevelopmentPermission,
} from "../../../storage/schemas.js";
import type {
  ResolvedDevelopmentRoleConfig,
  ResolvedEffectiveConfig,
  ResolvedWorkflowRoleConfig,
} from "../../../storage/store.js";
import type {
  CardKitV2Card,
  CardKitV2Element,
  CardKitV2Form,
  CardKitV2NonFormElement,
  CardKitV2SelectOption,
} from "../../types.js";
import {
  assertValidCardV2Schema,
  buildStandardIcon,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
} from "../schema-guard.js";
import {
  DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES,
  extractAdvancedWorkflowFields,
  formatCliArgsForInput,
  formatProviderModelValue,
  hasAnyDefinedValue,
  resolveEffectiveIdleTimeouts,
  resolveEffectiveShowActivity,
  UNSET_SENTINEL,
} from "./form-parser.js";
import {
  createPiAiProviderCatalog,
  type ConfigProviderCatalog,
} from "./provider-catalog.js";

export const CONFIG_CARD_ACTIONS = {
  TOGGLE_ADVANCED: "cfg.advanced",
  SAVE_ALL: "cfg.save",
  RESET_ALL: "cfg.reset",
  REFRESH: "cfg.refresh",
  CLOSE: "cfg.close",
} as const;

export type ConfigCardScope = "global" | "project";
export type ConfigRoleKey = "orchestrator" | "subagent" | "coder" | "reviewer";

/** Backward-compatible alias of `Config` (`idleTimeoutMinutes` / `herdrIdleTimeoutMinutes` are native in `ConfigSchema`). */
export type ConfigWithIdleTimeouts = Config;

/** Backward-compatible alias of `ResolvedEffectiveConfig`. */
export type ResolvedEffectiveConfigWithIdleTimeouts = ResolvedEffectiveConfig;

const PERMISSION_LABELS: Readonly<Record<DevelopmentPermission, string>> = {
  auto: "auto",
  ask: "ask",
  bypass: "bypass",
};

const MAX_WORKFLOW_MODEL_OPTIONS = 20;

export interface ConfigCardViewState {
  readonly showAdvanced?: boolean;
  readonly dismissible?: boolean;
  readonly ephemeral?: boolean;
  readonly readOnly?: boolean;
  readonly openedByOpenId?: string;
}

export interface BuildConfigCardParams {
  readonly scope: ConfigCardScope;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly effective: ResolvedEffectiveConfig;
  readonly authenticatedProviders?: readonly string[];
  readonly showAdvanced?: boolean;
  readonly dismissible?: boolean;
  readonly ephemeral?: boolean;
  readonly readOnly?: boolean;
  readonly openedByOpenId?: string;
  readonly catalog?: ConfigProviderCatalog;
}

function hasProjectRoleOverride(
  scope: ConfigCardScope,
  role: ConfigRoleKey,
  projectOverrideConfig?: Config,
): boolean {
  if (scope !== "project") {
    return false;
  }
  const layer =
    role === "orchestrator" || role === "subagent"
      ? (projectOverrideConfig?.workflow?.[role] as Record<string, unknown> | undefined)
      : (projectOverrideConfig?.development?.[role] as Record<string, unknown> | undefined);
  return hasAnyDefinedValue(layer);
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

/**
 * Water-filling fair quota allocation across authenticated providers so compact
 * providers retain 100% of their models while large catalogs fill remaining slots
 * up to `MAX_WORKFLOW_MODEL_OPTIONS`.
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

function buildRoleHeadingElement(params: {
  readonly prefix: "o" | "s" | "c" | "r";
  readonly title: string;
  readonly scope: ConfigCardScope;
  readonly isProjectOverride: boolean;
}): CardKitV2NonFormElement {
  if (params.scope !== "project" || !params.isProjectOverride) {
    return {
      tag: "markdown",
      element_id: `hdr_${params.prefix}`,
      content: `**${params.title}**`,
    };
  }
  return {
    tag: "markdown",
    element_id: `hdr_${params.prefix}`,
    content: `**${params.title}** ${formatMarkdownTextTag("override", "turquoise")}`,
  };
}

function buildWorkflowActivityElement(params: {
  readonly scope: ConfigCardScope;
  readonly isProjectOverride: boolean;
  readonly showActivity: boolean;
  readonly readOnly: boolean;
}): CardKitV2NonFormElement {
  const labelContent =
    params.scope === "project" && params.isProjectOverride
      ? `**Agent Activity** ${formatMarkdownTextTag("override", "turquoise")}`
      : "**Agent Activity**";

  return {
    tag: "column_set",
    element_id: "row_w_act",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 2,
        vertical_align: "center",
        elements: [
          {
            tag: "markdown",
            element_id: "hdr_w_act",
            content: labelContent,
          },
        ],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 4,
        vertical_align: "center",
        elements: [
          {
            tag: "select_static",
            element_id: "w_act",
            name: "w_act",
            width: "fill",
            initial_option: params.showActivity ? "true" : "false",
            options: [
              {
                text: { tag: "plain_text", content: "Show thinking & tools" },
                value: "true",
              },
              {
                text: { tag: "plain_text", content: "Compact live progress" },
                value: "false",
              },
            ],
            ...(params.readOnly ? { disabled: true } : {}),
          },
        ],
      },
    ],
  };
}

function buildWorkflowRoleElements(params: {
  readonly prefix: "o" | "s";
  readonly title: string;
  readonly scope: ConfigCardScope;
  readonly isProjectOverride: boolean;
  readonly effectiveRole: ResolvedWorkflowRoleConfig;
  readonly authenticatedProviders: readonly string[];
  readonly showAdvanced: boolean;
  readonly readOnly: boolean;
  readonly catalog: ConfigProviderCatalog;
}): CardKitV2NonFormElement[] {
  const {
    prefix,
    title,
    scope,
    isProjectOverride,
    effectiveRole,
    authenticatedProviders,
    showAdvanced,
    readOnly,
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
    buildRoleHeadingElement({ prefix, title, scope, isProjectOverride }),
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
              ...(readOnly ? { disabled: true } : {}),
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
              ...(readOnly ? { disabled: true } : {}),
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
      ...(readOnly ? { disabled: true } : {}),
    });
  }

  return elements;
}

function buildDevelopmentRoleElements(params: {
  readonly prefix: "c" | "r";
  readonly title: string;
  readonly scope: ConfigCardScope;
  readonly isProjectOverride: boolean;
  readonly effectiveRole: ResolvedDevelopmentRoleConfig;
  readonly showAdvanced: boolean;
  readonly readOnly: boolean;
}): CardKitV2NonFormElement[] {
  const { prefix, title, scope, isProjectOverride, effectiveRole, showAdvanced, readOnly } = params;
  const argsDefault = formatCliArgsForInput(effectiveRole.args);

  const elements: CardKitV2NonFormElement[] = [
    buildRoleHeadingElement({ prefix, title, scope, isProjectOverride }),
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
              ...(readOnly ? { disabled: true } : {}),
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 4,
          elements: [
            {
              tag: "input",
              element_id: `${prefix}_mdl`,
              name: `${prefix}_mdl`,
              width: "fill",
              placeholder: { tag: "plain_text", content: "Model (blank = default)" },
              ...(effectiveRole.model ? { default_value: effectiveRole.model } : {}),
              ...(readOnly ? { disabled: true } : {}),
            },
          ],
        },
      ],
    },
    {
      tag: "column_set",
      element_id: `row_${prefix}2`,
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "select_static",
              element_id: `${prefix}_thk`,
              name: `${prefix}_thk`,
              width: "fill",
              initial_option: effectiveRole.thinkingLevel ?? UNSET_SENTINEL,
              options: buildThinkingOptions(),
              ...(readOnly ? { disabled: true } : {}),
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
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
              ...(readOnly ? { disabled: true } : {}),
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
      ...(readOnly ? { disabled: true } : {}),
    });
  }

  return elements;
}

function buildConfigCardTopBar(params: {
  readonly isGlobal: boolean;
  readonly projectLabel: string;
  readonly showAdvanced: boolean;
  readonly dismissible: boolean;
  readonly readOnly: boolean;
  readonly basePayload: Record<string, unknown>;
}): CardKitV2Element {
  const readOnlySuffix = params.readOnly
    ? ` ${formatMarkdownTextTag("Read-only", "neutral")}`
    : "";
  const topBarTitle = params.isGlobal
    ? `**Global Config** ${formatMarkdownTextTag("Global Defaults", "indigo")}${readOnlySuffix}`
    : `**${escapeCardMarkdownText(params.projectLabel)}** ${formatMarkdownTextTag("Project Overrides", "turquoise")}${readOnlySuffix}`;

  return {
    tag: "column_set",
    element_id: "cfg_topbar",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [
          {
            tag: "markdown",
            element_id: "cfg_title",
            content: topBarTitle,
          },
        ],
      },
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        horizontal_align: "right",
        elements: [
          {
            tag: "column_set",
            element_id: "cfg_tools",
            flex_mode: "none",
            horizontal_spacing: "small",
            horizontal_align: "right",
            columns: [
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  {
                    tag: "button",
                    element_id: "btn_cfg_adv",
                    type: "default",
                    size: "tiny",
                    text: {
                      tag: "plain_text",
                      content: params.showAdvanced ? "− Advanced" : "+ Advanced",
                    },
                    behaviors: [
                      {
                        type: "callback",
                        value: {
                          ...params.basePayload,
                          action: CONFIG_CARD_ACTIONS.TOGGLE_ADVANCED,
                          showAdvanced: !params.showAdvanced,
                        },
                      },
                    ],
                  },
                ],
              },
              ...(params.readOnly
                ? []
                : [
                    {
                      tag: "column" as const,
                      width: "auto" as const,
                      vertical_align: "center" as const,
                      elements: [
                        {
                          tag: "button" as const,
                          element_id: "btn_cfg_rst",
                          type: "default" as const,
                          size: "tiny" as const,
                          text: {
                            tag: "plain_text" as const,
                            content: "Reset",
                          },
                          behaviors: [
                            {
                              type: "callback" as const,
                              value: {
                                ...params.basePayload,
                                action: CONFIG_CARD_ACTIONS.RESET_ALL,
                                showAdvanced: params.showAdvanced,
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ]),
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  {
                    tag: "button",
                    element_id: "btn_cfg_ref",
                    type: "default",
                    size: "tiny",
                    icon: buildStandardIcon("refresh_outlined"),
                    text: { tag: "plain_text", content: "Refresh" },
                    behaviors: [
                      {
                        type: "callback",
                        value: {
                          ...params.basePayload,
                          action: CONFIG_CARD_ACTIONS.REFRESH,
                          showAdvanced: params.showAdvanced,
                        },
                      },
                    ],
                  },
                ],
              },
              ...(params.dismissible
                ? [
                    {
                      tag: "column" as const,
                      width: "auto" as const,
                      vertical_align: "center" as const,
                      elements: [
                        {
                          tag: "button" as const,
                          element_id: "btn_cfg_cls",
                          type: "default" as const,
                          size: "tiny" as const,
                          text: { tag: "plain_text" as const, content: "Close" },
                          behaviors: [
                            {
                              type: "callback" as const,
                              value: {
                                ...params.basePayload,
                                action: CONFIG_CARD_ACTIONS.CLOSE,
                                showAdvanced: params.showAdvanced,
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ]
                : []),
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Builds a headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * Global or Project Config Card.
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

  const showActivity = resolveEffectiveShowActivity({
    globalConfig: params.globalConfig,
    projectOverrideConfig: params.projectOverrideConfig,
    effective: params.effective,
  });

  const idleTimeouts = resolveEffectiveIdleTimeouts({
    globalConfig: params.globalConfig,
    projectOverrideConfig: params.projectOverrideConfig,
    effective: params.effective,
  });

  const hasNonDefaultIdle =
    idleTimeouts.workflowIdleTimeoutMinutes !== DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES ||
    idleTimeouts.herdrIdleTimeoutMinutes !== DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES;

  const hasExistingAdvanced = Boolean(
    extractAdvancedWorkflowFields(params.effective.workflow.orchestrator) ||
      extractAdvancedWorkflowFields(params.effective.workflow.subagent) ||
      params.effective.development.coder.args.length > 0 ||
      params.effective.development.reviewer.args.length > 0 ||
      hasNonDefaultIdle,
  );
  const showAdvanced = params.showAdvanced ?? hasExistingAdvanced;
  const dismissible = Boolean(params.dismissible);
  const ephemeral = Boolean(params.ephemeral);
  const readOnly = Boolean(params.readOnly);
  const openedByOpenId = params.openedByOpenId?.trim() || undefined;

  const basePayload: Record<string, unknown> = {
    scope: params.scope,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(dismissible ? { dismissible: true } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
    ...(openedByOpenId ? { openedByOpenId } : {}),
  };

  const formElements: CardKitV2NonFormElement[] = [
    ...buildWorkflowRoleElements({
      prefix: "o",
      title: "Orchestrator",
      scope: params.scope,
      isProjectOverride: hasProjectRoleOverride(
        params.scope,
        "orchestrator",
        params.projectOverrideConfig,
      ),
      effectiveRole: params.effective.workflow.orchestrator,
      authenticatedProviders,
      showAdvanced,
      readOnly,
      catalog,
    }),
    ...buildWorkflowRoleElements({
      prefix: "s",
      title: "Subagent",
      scope: params.scope,
      isProjectOverride: hasProjectRoleOverride(
        params.scope,
        "subagent",
        params.projectOverrideConfig,
      ),
      effectiveRole: params.effective.workflow.subagent,
      authenticatedProviders,
      showAdvanced,
      readOnly,
      catalog,
    }),
    buildWorkflowActivityElement({
      scope: params.scope,
      isProjectOverride: params.projectOverrideConfig?.workflow?.showActivity !== undefined,
      showActivity,
      readOnly,
    }),
    { tag: "hr", element_id: "cfg_hr_mid" },
    ...buildDevelopmentRoleElements({
      prefix: "c",
      title: "Coder",
      scope: params.scope,
      isProjectOverride: hasProjectRoleOverride(
        params.scope,
        "coder",
        params.projectOverrideConfig,
      ),
      effectiveRole: params.effective.development.coder,
      showAdvanced,
      readOnly,
    }),
    ...buildDevelopmentRoleElements({
      prefix: "r",
      title: "Reviewer",
      scope: params.scope,
      isProjectOverride: hasProjectRoleOverride(
        params.scope,
        "reviewer",
        params.projectOverrideConfig,
      ),
      effectiveRole: params.effective.development.reviewer,
      showAdvanced,
      readOnly,
    }),
  ];

  if (showAdvanced) {
    formElements.push(
      { tag: "hr", element_id: "cfg_hr_idle" },
      {
        tag: "markdown",
        element_id: "hdr_idle",
        content: "**Idle Timeouts**",
      },
      {
        tag: "column_set",
        element_id: "row_idle",
        flex_mode: "none",
        horizontal_spacing: "small",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "input",
                element_id: "w_idle",
                name: "w_idle",
                width: "fill",
                label: { tag: "plain_text", content: "Workflow Idle (min)" },
                placeholder: {
                  tag: "plain_text",
                  content: `Default: ${DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES} (0 disables)`,
                },
                default_value: String(idleTimeouts.workflowIdleTimeoutMinutes),
                ...(readOnly ? { disabled: true } : {}),
              },
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "input",
                element_id: "d_idle",
                name: "d_idle",
                width: "fill",
                label: { tag: "plain_text", content: "Herdr Idle (min)" },
                placeholder: {
                  tag: "plain_text",
                  content: `Default: ${DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES} (0 disables)`,
                },
                default_value: String(idleTimeouts.herdrIdleTimeoutMinutes),
                ...(readOnly ? { disabled: true } : {}),
              },
            ],
          },
        ],
      },
    );
  }

  let bodyControls: CardKitV2Element[];
  if (readOnly) {
    bodyControls = formElements;
  } else {
    formElements.push({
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
    });

    const form: CardKitV2Form = {
      tag: "form",
      element_id: "cfg_form",
      name: "cfg_form",
      elements: formElements,
    };
    bodyControls = [form];
  }

  const elements: CardKitV2Element[] = [
    buildConfigCardTopBar({
      isGlobal,
      projectLabel,
      showAdvanced,
      dismissible,
      readOnly,
      basePayload,
    }),
    { tag: "hr", element_id: "cfg_hr_top" },
    ...bodyControls,
    ...(authenticatedProviders.length === 0
      ? [
          {
            tag: "markdown" as const,
            element_id: "cfg_note",
            text_size: "notation" as const,
            content:
              "No logged-in model providers yet — sign in on the host then click Refresh.",
          },
        ]
      : []),
  ];

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: isGlobal ? "SpecOvO Global Config" : `Project Config · ${projectLabel}`,
      },
    },
    body: {
      vertical_spacing: "small",
      elements,
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

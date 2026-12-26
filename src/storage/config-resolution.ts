import { SchemaValidationError } from './errors.js';
import {
  assertGlobalBaselineConfig,
  DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_WEB_ENABLED,
  type CodingHarness,
  type Config,
  type DevelopmentPermission,
  type DevelopmentRoleConfig,
  type FeishuConfig,
  type ThinkingLevel,
  type WorkflowCompactionPolicyOverride,
  type WorkflowCompactionSettings,
  type WorkflowRetryPolicy,
  type WorkflowRoleConfig,
  type WorkflowState,
  type WorkflowStreamOptions,
} from './schemas.js';
import { DEFAULT_FEISHU_APP_SECRET_ENV_VAR } from './secrets.js';

export const FEISHU_CONFIG_SCHEMA_REF = './schemas/feishu.schema.json';
export const GLOBAL_CONFIG_SCHEMA_REF = './schemas/config.schema.json';
export const PROJECT_OVERRIDE_CONFIG_SCHEMA_REF = '../../schemas/config.schema.json';
export const PROJECT_CONFIG_SCHEMA_REF = '../../schemas/project.schema.json';
export const TASK_STATE_SCHEMA_REF = '../../../schemas/task.schema.json';

export interface ResolvedWorkflowRoleConfig {
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly baseUrl?: string;
  readonly apiKeyEnvVar?: string;
  readonly maxTurns?: number;
  readonly stream?: WorkflowStreamOptions;
  readonly retry?: WorkflowRetryPolicy;
  readonly compaction?: WorkflowCompactionSettings;
  readonly parameters?: Record<string, string | number | boolean>;
}

export interface ResolvedDevelopmentRoleConfig {
  readonly harness: CodingHarness;
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly permission: DevelopmentPermission;
  readonly args: readonly string[];
}

export interface ResolvedWorkflowWebConfig {
  readonly enabled: boolean;
  readonly provider?: string | readonly string[];
}

export interface ResolvedEffectiveConfig {
  readonly workflow: {
    readonly orchestrator: ResolvedWorkflowRoleConfig;
    readonly subagent: ResolvedWorkflowRoleConfig;
    readonly idleTimeoutMinutes: number;
    readonly web: ResolvedWorkflowWebConfig;
  };
  readonly development: {
    readonly coder: ResolvedDevelopmentRoleConfig;
    readonly reviewer: ResolvedDevelopmentRoleConfig;
    readonly herdrIdleTimeoutMinutes: number;
  };
  readonly idleTimeoutMinutes: number;
  readonly herdrIdleTimeoutMinutes: number;
}

export interface RuntimeDevelopmentOverrides {
  readonly coder?: DevelopmentRoleConfig;
  readonly reviewer?: DevelopmentRoleConfig;
}

export function createDefaultFeishuConfig(): FeishuConfig {
  return {
    $schema: FEISHU_CONFIG_SCHEMA_REF,
    appId: '',
    appSecretEnvVar: DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
    domain: 'feishu',
    globalAdmins: [],
  };
}

export function createDefaultGlobalConfig(): Config {
  return {
    $schema: GLOBAL_CONFIG_SCHEMA_REF,
    workflow: {
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
    },
    development: {
      coder: {
        harness: 'claude',
        permission: 'auto',
      },
    },
  };
}

function mergeStreamOptions(
  base?: WorkflowStreamOptions,
  override?: WorkflowStreamOptions,
): WorkflowStreamOptions | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    ...base,
    ...override,
    ...(base?.thinkingBudgets || override?.thinkingBudgets
      ? {
          thinkingBudgets: {
            ...base?.thinkingBudgets,
            ...override?.thinkingBudgets,
          },
        }
      : {}),
    ...(base?.headers || override?.headers
      ? {
          headers: {
            ...base?.headers,
            ...override?.headers,
          },
        }
      : {}),
    ...(base?.metadata || override?.metadata
      ? {
          metadata: {
            ...base?.metadata,
            ...override?.metadata,
          },
        }
      : {}),
  };
}

function mergeCompactionSettings(
  base?: WorkflowCompactionSettings,
  override?: WorkflowCompactionSettings,
): WorkflowCompactionSettings | undefined {
  if (!base && !override) {
    return undefined;
  }
  let modelOverrides: Record<string, WorkflowCompactionPolicyOverride> | undefined;
  if (base?.modelOverrides || override?.modelOverrides) {
    modelOverrides = {};
    for (const [key, val] of Object.entries(base?.modelOverrides ?? {})) {
      modelOverrides[key] = { ...val };
    }
    for (const [key, val] of Object.entries(override?.modelOverrides ?? {})) {
      modelOverrides[key] = {
        ...(modelOverrides[key] ?? {}),
        ...val,
      };
    }
  }
  return {
    ...base,
    ...override,
    ...(modelOverrides ? { modelOverrides } : {}),
  };
}

function mergeWorkflowRoleLayer(
  base: ResolvedWorkflowRoleConfig,
  override: WorkflowRoleConfig | undefined,
  fieldPathPrefix: string,
): ResolvedWorkflowRoleConfig {
  if (!override) {
    return base;
  }

  const provider = override.provider ?? base.provider;
  const providerChanged = override.provider !== undefined && override.provider !== base.provider;

  if (providerChanged && !override.model) {
    throw new SchemaValidationError('Config', [
      {
        path: `${fieldPathPrefix}/model`,
        keyword: 'required',
        message: `Overriding "${fieldPathPrefix}/provider" to "${provider}" requires specifying "${fieldPathPrefix}/model"`,
      },
    ]);
  }

  const model = providerChanged ? override.model! : (override.model ?? base.model);
  const baseUrl = providerChanged ? override.baseUrl : (override.baseUrl ?? base.baseUrl);
  const apiKeyEnvVar = providerChanged
    ? override.apiKeyEnvVar
    : (override.apiKeyEnvVar ?? base.apiKeyEnvVar);
  const thinkingLevel = override.thinkingLevel ?? base.thinkingLevel;
  const maxTurns = override.maxTurns ?? base.maxTurns;
  const stream = mergeStreamOptions(base.stream, override.stream);
  const retry =
    base.retry || override.retry ? { ...base.retry, ...override.retry } : undefined;
  const compaction = mergeCompactionSettings(base.compaction, override.compaction);
  const parameters =
    base.parameters || override.parameters
      ? { ...base.parameters, ...override.parameters }
      : undefined;

  return {
    provider,
    model,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKeyEnvVar !== undefined ? { apiKeyEnvVar } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(stream !== undefined ? { stream } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(compaction !== undefined ? { compaction } : {}),
    ...(parameters !== undefined ? { parameters } : {}),
  };
}

function mergeDevelopmentRoleLayer(
  base: ResolvedDevelopmentRoleConfig,
  override: DevelopmentRoleConfig | undefined,
): ResolvedDevelopmentRoleConfig {
  if (!override) {
    return base;
  }

  const harness = override.harness ?? base.harness;
  const harnessChanged = override.harness !== undefined && override.harness !== base.harness;

  const model = harnessChanged ? override.model : (override.model ?? base.model);
  const thinkingLevel = override.thinkingLevel ?? base.thinkingLevel;
  const permission = override.permission ?? base.permission;
  const args = harnessChanged
    ? [...(override.args ?? [])]
    : override.args !== undefined
      ? [...override.args]
      : base.args;

  return {
    harness,
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    permission,
    args,
  };
}

function normalizeGlobalSubagentWithImplicitProvider(
  globalSubagent: WorkflowRoleConfig | undefined,
  baseOrch: ResolvedWorkflowRoleConfig,
  effectiveOrchestrator: ResolvedWorkflowRoleConfig,
): WorkflowRoleConfig | undefined {
  if (!globalSubagent) {
    return undefined;
  }
  if (
    globalSubagent.provider === undefined &&
    (globalSubagent.model !== undefined ||
      globalSubagent.baseUrl !== undefined ||
      globalSubagent.apiKeyEnvVar !== undefined)
  ) {
    const projectSwitchedOrchProvider = effectiveOrchestrator.provider !== baseOrch.provider;
    return {
      ...globalSubagent,
      provider: baseOrch.provider,
      ...(projectSwitchedOrchProvider &&
      globalSubagent.baseUrl === undefined &&
      baseOrch.baseUrl !== undefined
        ? { baseUrl: baseOrch.baseUrl }
        : {}),
      ...(projectSwitchedOrchProvider &&
      globalSubagent.apiKeyEnvVar === undefined &&
      baseOrch.apiKeyEnvVar !== undefined
        ? { apiKeyEnvVar: baseOrch.apiKeyEnvVar }
        : {}),
    };
  }
  return globalSubagent;
}

function normalizeGlobalReviewerWithImplicitHarness(
  globalReviewer: DevelopmentRoleConfig | undefined,
  baseGlobalCoder: ResolvedDevelopmentRoleConfig,
  defaultCoder: ResolvedDevelopmentRoleConfig,
): DevelopmentRoleConfig | undefined {
  if (!globalReviewer) {
    return undefined;
  }
  if (
    globalReviewer.harness === undefined &&
    (globalReviewer.model !== undefined || globalReviewer.args !== undefined)
  ) {
    const projectSwitchedCoderHarness = defaultCoder.harness !== baseGlobalCoder.harness;
    return {
      ...globalReviewer,
      harness: baseGlobalCoder.harness,
      ...(projectSwitchedCoderHarness &&
      globalReviewer.args === undefined &&
      baseGlobalCoder.args.length > 0
        ? { args: [...baseGlobalCoder.args] }
        : {}),
    };
  }
  return globalReviewer;
}

/**
 * Pure field-by-field effective configuration resolver enforcing:
 * 1. `workflow.orchestrator`: `project.workflow.orchestrator` over `global.workflow.orchestrator`
 * 2. `workflow.subagent`: `project.workflow.subagent` over `global.workflow.subagent` over effective `workflow.orchestrator`
 * 3. `development.coder`: `runtime.coder` over `task.coder` over `project.development.coder` over `global.development.coder`
 * 4. `development.reviewer`: `runtime.reviewer` over `task.reviewer` over `project.development.reviewer` over `global.development.reviewer` over effective default `coder`
 */
export function resolveEffectiveConfigFromLayers(input: {
  readonly globalConfig: Config;
  readonly projectOverrideConfig?: Config;
  readonly taskState?: Pick<WorkflowState, 'coder' | 'reviewer'>;
  readonly runtimeOverrides?: RuntimeDevelopmentOverrides;
}): ResolvedEffectiveConfig {
  assertGlobalBaselineConfig(input.globalConfig);

  const globalOrch = input.globalConfig.workflow!.orchestrator!;
  const baseOrch: ResolvedWorkflowRoleConfig = {
    provider: globalOrch.provider!,
    model: globalOrch.model!,
    ...(globalOrch.thinkingLevel !== undefined ? { thinkingLevel: globalOrch.thinkingLevel } : {}),
    ...(globalOrch.baseUrl !== undefined ? { baseUrl: globalOrch.baseUrl } : {}),
    ...(globalOrch.apiKeyEnvVar !== undefined ? { apiKeyEnvVar: globalOrch.apiKeyEnvVar } : {}),
    ...(globalOrch.maxTurns !== undefined ? { maxTurns: globalOrch.maxTurns } : {}),
    ...(globalOrch.stream !== undefined
      ? { stream: mergeStreamOptions(undefined, globalOrch.stream) }
      : {}),
    ...(globalOrch.retry !== undefined ? { retry: { ...globalOrch.retry } } : {}),
    ...(globalOrch.compaction !== undefined
      ? { compaction: mergeCompactionSettings(undefined, globalOrch.compaction) }
      : {}),
    ...(globalOrch.parameters !== undefined ? { parameters: { ...globalOrch.parameters } } : {}),
  };

  const effectiveOrchestrator = mergeWorkflowRoleLayer(
    baseOrch,
    input.projectOverrideConfig?.workflow?.orchestrator,
    '/workflow/orchestrator',
  );

  const normalizedGlobalSubagent = normalizeGlobalSubagentWithImplicitProvider(
    input.globalConfig.workflow?.subagent,
    baseOrch,
    effectiveOrchestrator,
  );

  const afterGlobalSubagent = mergeWorkflowRoleLayer(
    effectiveOrchestrator,
    normalizedGlobalSubagent,
    '/workflow/subagent',
  );
  const effectiveSubagent = mergeWorkflowRoleLayer(
    afterGlobalSubagent,
    input.projectOverrideConfig?.workflow?.subagent,
    '/workflow/subagent',
  );

  const globalCoder = input.globalConfig.development!.coder!;
  const baseGlobalCoder: ResolvedDevelopmentRoleConfig = {
    harness: globalCoder.harness!,
    ...(globalCoder.model !== undefined ? { model: globalCoder.model } : {}),
    ...(globalCoder.thinkingLevel !== undefined
      ? { thinkingLevel: globalCoder.thinkingLevel }
      : {}),
    permission: globalCoder.permission ?? 'auto',
    args: [...(globalCoder.args ?? [])],
  };

  const defaultCoder = mergeDevelopmentRoleLayer(
    baseGlobalCoder,
    input.projectOverrideConfig?.development?.coder,
  );
  const afterTaskCoder = mergeDevelopmentRoleLayer(defaultCoder, input.taskState?.coder);
  const effectiveCoder = mergeDevelopmentRoleLayer(
    afterTaskCoder,
    input.runtimeOverrides?.coder,
  );

  const normalizedGlobalReviewer = normalizeGlobalReviewerWithImplicitHarness(
    input.globalConfig.development?.reviewer,
    baseGlobalCoder,
    defaultCoder,
  );

  const afterGlobalReviewer = mergeDevelopmentRoleLayer(
    defaultCoder,
    normalizedGlobalReviewer,
  );
  const afterProjectReviewer = mergeDevelopmentRoleLayer(
    afterGlobalReviewer,
    input.projectOverrideConfig?.development?.reviewer,
  );
  const afterTaskReviewer = mergeDevelopmentRoleLayer(
    afterProjectReviewer,
    input.taskState?.reviewer,
  );
  const effectiveReviewer = mergeDevelopmentRoleLayer(
    afterTaskReviewer,
    input.runtimeOverrides?.reviewer,
  );

  const idleTimeoutMinutes =
    input.projectOverrideConfig?.workflow?.idleTimeoutMinutes ??
    input.globalConfig.workflow?.idleTimeoutMinutes ??
    DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES;
  const rawWebProvider =
    input.projectOverrideConfig?.workflow?.web?.provider !== undefined
      ? input.projectOverrideConfig.workflow.web.provider
      : input.globalConfig.workflow?.web?.provider;
  const normalizedWebProvider =
    rawWebProvider === undefined
      ? undefined
      : Array.isArray(rawWebProvider)
        ? rawWebProvider.map((entry) => entry.trim())
        : rawWebProvider.trim();
  const effectiveWeb: ResolvedWorkflowWebConfig = {
    enabled:
      input.projectOverrideConfig?.workflow?.web?.enabled ??
      input.globalConfig.workflow?.web?.enabled ??
      DEFAULT_WORKFLOW_WEB_ENABLED,
    ...(normalizedWebProvider !== undefined ? { provider: normalizedWebProvider } : {}),
  };
  const herdrIdleTimeoutMinutes =
    input.projectOverrideConfig?.development?.herdrIdleTimeoutMinutes ??
    input.globalConfig.development?.herdrIdleTimeoutMinutes ??
    DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES;

  return {
    workflow: {
      orchestrator: effectiveOrchestrator,
      subagent: effectiveSubagent,
      idleTimeoutMinutes,
      web: effectiveWeb,
    },
    development: {
      coder: effectiveCoder,
      reviewer: effectiveReviewer,
      herdrIdleTimeoutMinutes,
    },
    idleTimeoutMinutes,
    herdrIdleTimeoutMinutes,
  };
}

export function pruneEmptyRecord<T extends Record<string, unknown>>(
  obj: T | undefined,
): T | undefined {
  if (!obj) {
    return undefined;
  }
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) {
      continue;
    }
    if (Array.isArray(val)) {
      next[key] = val;
      continue;
    }
    if (val !== null && typeof val === 'object') {
      const prunedChild = pruneEmptyRecord(val as Record<string, unknown>);
      if (prunedChild && Object.keys(prunedChild).length > 0) {
        next[key] = prunedChild;
      }
      continue;
    }
    next[key] = val;
  }
  return Object.keys(next).length > 0 ? (next as T) : undefined;
}

export function normalizeConfigOverrides(config: Config): Config {
  const workflow = pruneEmptyRecord(
    config.workflow as Record<string, unknown> | undefined,
  ) as Config['workflow'];
  const development = pruneEmptyRecord(
    config.development as Record<string, unknown> | undefined,
  ) as Config['development'];

  return {
    ...(config.$schema ? { $schema: config.$schema } : {}),
    ...(workflow ? { workflow } : {}),
    ...(development ? { development } : {}),
  };
}

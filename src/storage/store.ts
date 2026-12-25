import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  emitCuratedSkills,
  emitCuratedSkillsSync,
} from './curated-skills.js';
import { SchemaValidationError } from './errors.js';
import {
  atomicWriteFileSync,
  parseJsonc,
  serializeJsonc,
} from './jsonc.js';
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  createSpecovoPaths,
  resolveReposDir,
  resolveSpecovoHome,
  type SpecovoPaths,
} from './paths.js';
import {
  ActiveStreamEntrySchema,
  ActiveStreamsLedgerSchema,
  assertGlobalBaselineConfig,
  ConfigSchema,
  DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKFLOW_IDLE_TIMEOUT_MINUTES,
  emitJsonSchemas,
  emitJsonSchemasSync,
  FeishuConfigSchema,
  ProjectConfigSchema,
  SessionFeishuCursorSchema,
  WorkflowStateSchema,
  validateWithSchema,
  type ActiveStreamEntry,
  type ActiveStreamsLedger,
  type CodingHarness,
  type Config,
  type DevelopmentPermission,
  type DevelopmentRoleConfig,
  type FeishuConfig,
  type ProjectConfig,
  type SessionFeishuCursor,
  type WorkflowState,
  type ThinkingLevel,
  type WorkflowCompactionPolicyOverride,
  type WorkflowCompactionSettings,
  type WorkflowRetryPolicy,
  type WorkflowRoleConfig,
  type WorkflowStreamOptions,
} from './schemas.js';
import {
  assertNoEmbeddedSecrets,
  DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
  isGlobalBotConfigured,
  loadSpecovoDotEnv,
  readSpecovoDotEnv,
  resolveGlobalBotCredentials,
  resolveWorkflowRoleApiKey,
  upsertSpecovoDotEnv,
  type ResolvedBotCredentials,
} from './secrets.js';

export const FEISHU_CONFIG_SCHEMA_REF = './schemas/feishu.schema.json';
export const GLOBAL_CONFIG_SCHEMA_REF = './schemas/config.schema.json';
export const PROJECT_OVERRIDE_CONFIG_SCHEMA_REF = '../../schemas/config.schema.json';
export const PROJECT_CONFIG_SCHEMA_REF = '../../schemas/project.schema.json';
export const TASK_STATE_SCHEMA_REF = '../../../schemas/task.schema.json';
export const DEFAULT_PROJECT_SCRATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneProjectScratchOptions {
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export interface PruneProjectScratchResult {
  readonly prunedFiles: number;
  readonly prunedDirs: number;
}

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

export interface ResolvedEffectiveConfig {
  readonly workflow: {
    readonly orchestrator: ResolvedWorkflowRoleConfig;
    readonly subagent: ResolvedWorkflowRoleConfig;
    readonly idleTimeoutMinutes: number;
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
  const merged: WorkflowStreamOptions = {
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
  return merged;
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
    ...(globalOrch.stream !== undefined ? { stream: mergeStreamOptions(undefined, globalOrch.stream) } : {}),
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
  const herdrIdleTimeoutMinutes =
    input.projectOverrideConfig?.development?.herdrIdleTimeoutMinutes ??
    input.globalConfig.development?.herdrIdleTimeoutMinutes ??
    DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES;

  return {
    workflow: {
      orchestrator: effectiveOrchestrator,
      subagent: effectiveSubagent,
      idleTimeoutMinutes,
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

function pruneEmptyRecord<T extends Record<string, unknown>>(obj: T | undefined): T | undefined {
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

export interface SpecovoStoreOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface WriteJsoncOptions {
  readonly headerComments?: readonly string[];
}

export interface InitializeStoreOptions {
  readonly initialConfig?: Config;
  readonly initialFeishuConfig?: FeishuConfig;
}

const LEGACY_FEISHU_BITABLE_KEYS = [
  'globalConfigBaseToken',
  'globalConfigTableId',
] as const;

const LEGACY_WORKFLOW_STATE_KEYS = [
  'specWorktreePath',
  'codeWorktreePath',
  'specBranch',
  'specCommitSha',
  'revertSpecCommitSha',
] as const;

function stripLegacyKeys(
  value: unknown,
  legacyKeys: readonly string[],
): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const source = value as Record<string, unknown>;
  let stripped: Record<string, unknown> | undefined;
  for (const key of legacyKeys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      if (!stripped) {
        stripped = { ...source };
      }
      delete stripped[key];
    }
  }
  return stripped ?? source;
}

export class SpecovoStore {
  public readonly homeDir: string;
  public readonly specovoHome: string;
  public readonly paths: SpecovoPaths;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(options: SpecovoStoreOptions = {}) {
    this.baseEnv = options.env ?? process.env;
    this.homeDir = resolveSpecovoHome(options.homeDir, this.baseEnv);
    this.specovoHome = this.homeDir;
    this.paths = createSpecovoPaths(this.homeDir);
  }

  /**
   * Returns the effective environment dictionary merging `~/.specovo/.env`
   * underneath `this.baseEnv` (`process.env > .env`).
   */
  public getEffectiveEnv(): NodeJS.ProcessEnv {
    return loadSpecovoDotEnv(this.paths.dotEnvPath, this.baseEnv);
  }

  public readDotEnv(): Record<string, string> {
    return readSpecovoDotEnv(this.paths.dotEnvPath);
  }

  public upsertDotEnv(updates: Readonly<Record<string, string | null | undefined>>): void {
    assertPathWithinBoundary(this.homeDir, this.paths.dotEnvPath);
    upsertSpecovoDotEnv(this.paths.dotEnvPath, updates);
  }

  public hasFeishuConfig(): boolean {
    return fs.existsSync(this.paths.feishuConfigPath);
  }

  public hasGlobalConfig(): boolean {
    return fs.existsSync(this.paths.configPath);
  }

  public hasProjectOverrideConfig(projectId: string): boolean {
    return fs.existsSync(this.paths.projectOverrideConfigPath(projectId));
  }

  /**
   * Synchronously initializes `SPECOVO_HOME` (`feishu.jsonc`, `config.jsonc`,
   * `schemas/*.schema.json`, `skills/{workflow,subagent,development}/`, `lark-home/`,
   * and `projects/`), writing zero files outside `SPECOVO_HOME`.
   */
  public initializeSync(
    initialConfigOrOptions?: Config | InitializeStoreOptions,
    initialFeishuConfig?: FeishuConfig,
  ): Config {
    const opts: InitializeStoreOptions =
      initialConfigOrOptions &&
      ('initialConfig' in initialConfigOrOptions ||
        'initialFeishuConfig' in initialConfigOrOptions)
        ? (initialConfigOrOptions as InitializeStoreOptions)
        : {
            initialConfig: initialConfigOrOptions as Config | undefined,
            ...(initialFeishuConfig ? { initialFeishuConfig } : {}),
          };

    fs.mkdirSync(this.paths.homeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.runDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.schemasDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.skillsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.globalDurableDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.projectsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.larkHomeDir, { recursive: true, mode: 0o700 });

    emitJsonSchemasSync(this.paths);
    emitCuratedSkillsSync(this.paths);

    if (!fs.existsSync(this.paths.feishuConfigPath)) {
      const feishuSeed = opts.initialFeishuConfig ?? createDefaultFeishuConfig();
      this.writeFeishuConfig(feishuSeed, {
        headerComments: [
          'SpecOvO Global Feishu Bot Configuration',
          'Store FEISHU_APP_SECRET in ~/.specovo/.env (0600) or startup environment variables.',
        ],
      });
    }

    if (!fs.existsSync(this.paths.configPath)) {
      const seed = opts.initialConfig ?? createDefaultGlobalConfig();
      return this.writeGlobalConfig(seed, {
        headerComments: [
          'SpecOvO Global Runtime Configuration (workflow + development)',
          'Per-project overrides in ~/.specovo/projects/<id>/config.jsonc share this exact schema.',
        ],
      });
    }

    return this.readGlobalConfig();
  }

  /**
   * Asynchronously initializes `SPECOVO_HOME` (`feishu.jsonc`, `config.jsonc`,
   * `schemas/*.schema.json`, `skills/{workflow,subagent,development}/`, `lark-home/`,
   * and `projects/`), writing zero files outside `SPECOVO_HOME`.
   */
  public async initialize(
    initialConfigOrOptions?: Config | InitializeStoreOptions,
    initialFeishuConfig?: FeishuConfig,
  ): Promise<Config> {
    const opts: InitializeStoreOptions =
      initialConfigOrOptions &&
      ('initialConfig' in initialConfigOrOptions ||
        'initialFeishuConfig' in initialConfigOrOptions)
        ? (initialConfigOrOptions as InitializeStoreOptions)
        : {
            initialConfig: initialConfigOrOptions as Config | undefined,
            ...(initialFeishuConfig ? { initialFeishuConfig } : {}),
          };

    await fsp.mkdir(this.paths.homeDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.runDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.schemasDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.skillsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.globalDurableDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.projectsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.larkHomeDir, { recursive: true, mode: 0o700 });

    await emitJsonSchemas(this.paths);
    await emitCuratedSkills(this.paths);

    if (!fs.existsSync(this.paths.feishuConfigPath)) {
      const feishuSeed = opts.initialFeishuConfig ?? createDefaultFeishuConfig();
      this.writeFeishuConfig(feishuSeed, {
        headerComments: [
          'SpecOvO Global Feishu Bot Configuration',
          'Store FEISHU_APP_SECRET in ~/.specovo/.env (0600) or startup environment variables.',
        ],
      });
    }

    if (!fs.existsSync(this.paths.configPath)) {
      const seed = opts.initialConfig ?? createDefaultGlobalConfig();
      return this.writeGlobalConfig(seed, {
        headerComments: [
          'SpecOvO Global Runtime Configuration (workflow + development)',
          'Per-project overrides in ~/.specovo/projects/<id>/config.jsonc share this exact schema.',
        ],
      });
    }

    return this.readGlobalConfig();
  }

  // ---------------------------------------------------------------------------
  // Global Feishu Bot Configuration (`feishu.jsonc`)
  // ---------------------------------------------------------------------------

  public readFeishuConfig(): FeishuConfig {
    const raw = fs.readFileSync(this.paths.feishuConfigPath, 'utf8');
    const parsed = stripLegacyKeys(
      parseJsonc(raw, this.paths.feishuConfigPath),
      LEGACY_FEISHU_BITABLE_KEYS,
    );
    assertNoEmbeddedSecrets(parsed);
    return validateWithSchema(
      FeishuConfigSchema,
      parsed,
      'FeishuConfig',
      this.paths.feishuConfigPath,
    );
  }

  public writeFeishuConfig(
    config: FeishuConfig,
    options: WriteJsoncOptions = {},
  ): FeishuConfig {
    const cleaned = stripLegacyKeys(config, LEGACY_FEISHU_BITABLE_KEYS) as FeishuConfig;
    assertNoEmbeddedSecrets(cleaned);
    const payload: FeishuConfig = {
      ...cleaned,
      $schema: cleaned.$schema ?? FEISHU_CONFIG_SCHEMA_REF,
      appSecretEnvVar: cleaned.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
    };
    const validated = validateWithSchema(
      FeishuConfigSchema,
      payload,
      'FeishuConfig',
      this.paths.feishuConfigPath,
    );
    if (validated.reposDir !== undefined) {
      resolveReposDir(validated.reposDir, this.homeDir);
    }
    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? FEISHU_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, this.paths.feishuConfigPath);
    atomicWriteFileSync(this.paths.feishuConfigPath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateFeishuConfig(
    updater: (current: FeishuConfig) => FeishuConfig,
  ): FeishuConfig {
    const current = this.hasFeishuConfig()
      ? this.readFeishuConfig()
      : createDefaultFeishuConfig();
    return this.writeFeishuConfig(updater(current));
  }

  // ---------------------------------------------------------------------------
  // Tier 1: Global Runtime Configuration (`config.jsonc`)
  // ---------------------------------------------------------------------------

  public readGlobalConfig(): Config {
    const raw = fs.readFileSync(this.paths.configPath, 'utf8');
    const parsed = parseJsonc(raw, this.paths.configPath);
    assertNoEmbeddedSecrets(parsed);
    const validated = validateWithSchema(
      ConfigSchema,
      parsed,
      'Config',
      this.paths.configPath,
    );
    assertGlobalBaselineConfig(validated, this.paths.configPath);
    return validated;
  }

  public writeGlobalConfig(
    config: Config,
    options: WriteJsoncOptions = {},
  ): Config {
    assertNoEmbeddedSecrets(config);
    const payload: Config = {
      ...config,
      $schema: config.$schema ?? GLOBAL_CONFIG_SCHEMA_REF,
    };
    const validated = validateWithSchema(
      ConfigSchema,
      payload,
      'Config',
      this.paths.configPath,
    );
    assertGlobalBaselineConfig(validated, this.paths.configPath);
    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? GLOBAL_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, this.paths.configPath);
    atomicWriteFileSync(this.paths.configPath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateGlobalConfig(updater: (current: Config) => Config): Config {
    const current = this.readGlobalConfig();
    return this.writeGlobalConfig(updater(current));
  }

  // ---------------------------------------------------------------------------
  // Tier 2a: Per-Project Symmetric Override Configuration (`projects/<id>/config.jsonc`)
  // ---------------------------------------------------------------------------

  public readProjectOverrideConfig(projectId: string): Config | undefined {
    const filePath = this.paths.projectOverrideConfigPath(projectId);
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseJsonc(raw, filePath);
    assertNoEmbeddedSecrets(parsed);
    return validateWithSchema(ConfigSchema, parsed, 'Config', filePath);
  }

  public writeProjectOverrideConfig(
    projectId: string,
    config: Config,
    options: WriteJsoncOptions = {},
  ): Config {
    const filePath = this.paths.projectOverrideConfigPath(projectId);
    assertNoEmbeddedSecrets(config);
    const normalized = normalizeConfigOverrides(config);
    const payload: Config = {
      ...normalized,
      $schema: normalized.$schema ?? PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
    };
    const validated = validateWithSchema(ConfigSchema, payload, 'Config', filePath);

    // Validate against global baseline if global config exists so incompatible cross-provider
    // overrides without a matching model fail early before mutating disk.
    if (this.hasGlobalConfig()) {
      resolveEffectiveConfigFromLayers({
        globalConfig: this.readGlobalConfig(),
        projectOverrideConfig: validated,
      });
    }

    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, filePath);
    atomicWriteFileSync(filePath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateProjectOverrideConfig(
    projectId: string,
    updater: (current: Config) => Config,
  ): Config {
    const current = this.readProjectOverrideConfig(projectId) ?? {
      $schema: PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
    };
    return this.writeProjectOverrideConfig(projectId, updater(current));
  }

  // ---------------------------------------------------------------------------
  // Tier 2b: Per-Project Binding (`projects/<project>/project.jsonc`) & Shared `MEMORY.md`
  // ---------------------------------------------------------------------------

  public ensureProjectMemoryFile(project: string): string {
    const filePath = this.paths.projectMemoryPath(project);
    if (!fs.existsSync(filePath)) {
      atomicWriteFileSync(
        filePath,
        '# Project Memory\n\nShared project-wide collaboration habits, branch preferences, and conventions across all threads.\n',
        { mode: 0o600 },
      );
    }
    return filePath;
  }

  /**
   * Ensures the shared per-project temporary scratch directory (`projects/<project>/artifacts/tmp/`,
   * mode `0700`) exists outside Git for cross-command, `bash` <-> `read`/`write`, and `Herdr` use.
   */
  public ensureProjectScratchTmpDir(project: string): string {
    const scratchDir = this.paths.projectScratchTmpDir(project);
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(scratchDir, 0o700);
    } catch {
      // Ignore chmod failure on restricted filesystems.
    }
    return scratchDir;
  }

  /**
   * Prunes entries older than `maxAgeMs` (default 24 hours) inside `projects/<project>/artifacts/tmp/`
   * without following symlinks and without touching sibling `projects/<project>/artifacts/<slug>/`
   * directories or recent `< 24h` scratch files.
   */
  public async pruneStaleProjectScratchDirs(
    options: PruneProjectScratchOptions = {},
  ): Promise<PruneProjectScratchResult> {
    const maxAgeMs =
      options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
        ? options.maxAgeMs
        : DEFAULT_PROJECT_SCRATCH_MAX_AGE_MS;
    const nowMs = options.nowMs ?? Date.now();
    let prunedFiles = 0;
    let prunedDirs = 0;

    const pruneDirectoryChildren = async (
      rootScratchDir: string,
      currentDir: string,
    ): Promise<number> => {
      assertPathWithinBoundary(rootScratchDir, currentDir, true);
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(currentDir, { withFileTypes: true });
      } catch {
        return 0;
      }

      let removedHere = 0;
      for (const entry of entries) {
        const childPath = assertPathWithinBoundary(
          rootScratchDir,
          path.join(currentDir, entry.name),
        );
        let entryStat: fs.Stats;
        try {
          entryStat = await fsp.lstat(childPath);
        } catch {
          continue;
        }
        const isStale = nowMs - entryStat.mtimeMs > maxAgeMs;

        if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
          const removedNested = await pruneDirectoryChildren(rootScratchDir, childPath);
          removedHere += removedNested;
          if (isStale || removedNested > 0) {
            try {
              const remaining = await fsp.readdir(childPath);
              if (remaining.length === 0) {
                await fsp.rmdir(childPath);
                prunedDirs += 1;
                removedHere += 1;
              }
            } catch {
              // Ignore concurrent removal or non-empty race.
            }
          }
          continue;
        }

        if (isStale) {
          try {
            await fsp.unlink(childPath);
            prunedFiles += 1;
            removedHere += 1;
          } catch {
            // Ignore concurrent unlink race.
          }
        }
      }
      return removedHere;
    };

    for (const projectId of this.listProjectIds()) {
      const scratchDir = this.ensureProjectScratchTmpDir(projectId);
      await pruneDirectoryChildren(scratchDir, scratchDir);
    }

    return { prunedFiles, prunedDirs };
  }

  public readProjectMemory(project: string): string {
    const filePath = this.paths.projectMemoryPath(project);
    if (!fs.existsSync(filePath)) {
      return '';
    }
    return fs.readFileSync(filePath, 'utf8');
  }

  public readProjectConfig(project: string): ProjectConfig {
    const filePath = this.paths.projectConfigPath(project);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseJsonc(raw, filePath);
    assertNoEmbeddedSecrets(parsed);
    const validated = validateWithSchema(
      ProjectConfigSchema,
      parsed,
      'ProjectConfig',
      filePath,
    );
    if (validated.name !== project) {
      throw new SchemaValidationError(
        'ProjectConfig',
        [
          {
            path: '/name',
            keyword: 'const',
            message: `Project name "${validated.name}" does not match directory "${project}"`,
          },
        ],
        filePath,
      );
    }
    assertTargetRepoIsolated(this.homeDir, validated.repoPath);
    return validated;
  }

  public getProject(project: string): ProjectConfig | undefined {
    const filePath = this.paths.projectConfigPath(project);
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    return this.readProjectConfig(project);
  }

  public findProjectByChatId(chatId: string): ProjectConfig | undefined {
    const trimmed = chatId.trim();
    if (!trimmed) {
      return undefined;
    }
    for (const project of this.listProjects()) {
      if (project.chatId === trimmed) {
        return project;
      }
    }
    return undefined;
  }

  public writeProjectConfig(
    project: ProjectConfig,
    options?: WriteJsoncOptions,
  ): ProjectConfig;
  public writeProjectConfig(
    projectName: string,
    project: ProjectConfig,
    options?: WriteJsoncOptions,
  ): ProjectConfig;
  public writeProjectConfig(
    projectOrName: ProjectConfig | string,
    projectOrOptions?: ProjectConfig | WriteJsoncOptions,
    maybeOptions?: WriteJsoncOptions,
  ): ProjectConfig {
    let project: ProjectConfig;
    let options: WriteJsoncOptions = {};

    if (typeof projectOrName === 'string') {
      project = projectOrOptions as ProjectConfig;
      options = maybeOptions ?? {};
      if (project && typeof project === 'object' && project.name !== projectOrName) {
        throw new SchemaValidationError('ProjectConfig', [
          {
            path: '/name',
            keyword: 'const',
            message: `Project name "${String(project.name)}" does not match expected "${projectOrName}"`,
          },
        ]);
      }
    } else {
      project = projectOrName;
      options = (projectOrOptions as WriteJsoncOptions | undefined) ?? {};
    }

    assertNoEmbeddedSecrets(project);
    const payload: ProjectConfig = {
      ...project,
      $schema: project.$schema ?? PROJECT_CONFIG_SCHEMA_REF,
    };
    const filePath = this.paths.projectConfigPath(payload.name);
    const validated = validateWithSchema(
      ProjectConfigSchema,
      payload,
      'ProjectConfig',
      filePath,
    );

    assertTargetRepoIsolated(this.homeDir, validated.repoPath);

    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? PROJECT_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, filePath);
    atomicWriteFileSync(filePath, serialized, { mode: 0o600 });
    this.ensureProjectScratchTmpDir(validated.name);
    return validated;
  }

  public updateProjectRoles(
    project: string,
    roles: { readonly maintainers: readonly string[]; readonly members: readonly string[] },
  ): ProjectConfig {
    return this.updateProjectConfig(project, (current) => ({
      ...current,
      maintainers: [...roles.maintainers],
      members: [...roles.members],
    }));
  }

  public updateProjectConfig(
    project: string,
    updater: (current: ProjectConfig) => ProjectConfig,
  ): ProjectConfig {
    const current = this.readProjectConfig(project);
    const next = updater(current);
    if (next.name !== project) {
      throw new SchemaValidationError('ProjectConfig', [
        {
          path: '/name',
          keyword: 'const',
          message: `Cannot mutate project name from "${project}" to "${next.name}"`,
        },
      ]);
    }
    return this.writeProjectConfig(next);
  }

  public listProjectIds(): string[] {
    if (!fs.existsSync(this.paths.projectsDir)) {
      return [];
    }
    const entries = fs.readdirSync(this.paths.projectsDir, { withFileTypes: true });
    const ids: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      try {
        assertSafeIdentifier(entry.name, 'projectId');
      } catch {
        continue;
      }
      if (fs.existsSync(this.paths.projectConfigPath(entry.name))) {
        ids.push(entry.name);
      }
    }
    ids.sort();
    return ids;
  }

  public listProjects(): ProjectConfig[] {
    return this.listProjectIds().map((id) => this.readProjectConfig(id));
  }

  // ---------------------------------------------------------------------------
  // Tier 3: Per-Task State (`projects/<project-id>/state/<slug>.jsonc`)
  // ---------------------------------------------------------------------------

  public readWorkflowState(project: string, slug: string): WorkflowState {
    const filePath = this.paths.workflowStatePath(project, slug);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = stripLegacyKeys(
      parseJsonc(raw, filePath),
      LEGACY_WORKFLOW_STATE_KEYS,
    );
    assertNoEmbeddedSecrets(parsed);
    const validated = validateWithSchema(
      WorkflowStateSchema,
      parsed,
      'WorkflowState',
      filePath,
    );
    if (validated.project !== project || validated.slug !== slug) {
      throw new SchemaValidationError(
        'WorkflowState',
        [
          ...(validated.project !== project
            ? [
                {
                  path: '/project',
                  keyword: 'const',
                  message: `Workflow project "${validated.project}" does not match "${project}"`,
                },
              ]
            : []),
          ...(validated.slug !== slug
            ? [
                {
                  path: '/slug',
                  keyword: 'const',
                  message: `Workflow slug "${validated.slug}" does not match filename "${slug}"`,
                },
              ]
            : []),
        ],
        filePath,
      );
    }
    return validated;
  }

  public getWorkflowState(project: string, slug: string): WorkflowState | undefined {
    const filePath = this.paths.workflowStatePath(project, slug);
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    return this.readWorkflowState(project, slug);
  }

  public writeWorkflowState(
    task: WorkflowState,
    options?: WriteJsoncOptions,
  ): WorkflowState;
  public writeWorkflowState(
    project: string,
    slug: string,
    task: WorkflowState,
    options?: WriteJsoncOptions,
  ): WorkflowState;
  public writeWorkflowState(
    taskOrProject: WorkflowState | string,
    optionsOrSlug?: WriteJsoncOptions | string,
    maybeTask?: WorkflowState,
    maybeOptions?: WriteJsoncOptions,
  ): WorkflowState {
    let task: WorkflowState;
    let options: WriteJsoncOptions = {};

    if (typeof taskOrProject === 'string') {
      const expectedProject = taskOrProject;
      const expectedSlug = optionsOrSlug as string;
      task = maybeTask as WorkflowState;
      options = maybeOptions ?? {};
      if (
        task &&
        typeof task === 'object' &&
        (task.project !== expectedProject || task.slug !== expectedSlug)
      ) {
        throw new SchemaValidationError('WorkflowState', [
          {
            path: '/slug',
            keyword: 'const',
            message: `Workflow (${String(task.project)}/${String(task.slug)}) does not match expected (${expectedProject}/${expectedSlug})`,
          },
        ]);
      }
    } else {
      task = taskOrProject;
      options = (optionsOrSlug as WriteJsoncOptions | undefined) ?? {};
    }

    const sanitizedTask = stripLegacyKeys(task, LEGACY_WORKFLOW_STATE_KEYS) as WorkflowState;
    assertNoEmbeddedSecrets(sanitizedTask);
    const cleanedCoder = pruneEmptyRecord(
      sanitizedTask.coder as Record<string, unknown> | undefined,
    ) as DevelopmentRoleConfig | undefined;
    const cleanedReviewer = pruneEmptyRecord(
      sanitizedTask.reviewer as Record<string, unknown> | undefined,
    ) as DevelopmentRoleConfig | undefined;

    const { coder: _oldCoder, reviewer: _oldReviewer, ...restTask } = sanitizedTask;
    const payload: WorkflowState = {
      ...restTask,
      ...(cleanedCoder ? { coder: cleanedCoder } : {}),
      ...(cleanedReviewer ? { reviewer: cleanedReviewer } : {}),
      $schema: sanitizedTask.$schema ?? TASK_STATE_SCHEMA_REF,
    };
    const filePath = this.paths.workflowStatePath(payload.project, payload.slug);
    const validated = validateWithSchema(
      WorkflowStateSchema,
      payload,
      'WorkflowState',
      filePath,
    );

    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? TASK_STATE_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, filePath);
    atomicWriteFileSync(filePath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateWorkflowState(
    project: string,
    slug: string,
    updater: (current: WorkflowState) => WorkflowState,
  ): WorkflowState {
    const current = this.readWorkflowState(project, slug);
    const next = updater(current);
    if (next.project !== project || next.slug !== slug) {
      throw new SchemaValidationError('WorkflowState', [
        {
          path: '/slug',
          keyword: 'const',
          message: `Cannot mutate workflow identity (${project}/${slug})`,
        },
      ]);
    }
    return this.writeWorkflowState(next);
  }

  public listWorkflowSlugs(projectId: string): string[] {
    const dir = this.paths.stateDir(projectId);
    if (!fs.existsSync(dir)) {
      return [];
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const slugs: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonc')) {
        continue;
      }
      const slug = entry.name.slice(0, -'.jsonc'.length);
      try {
        assertSafeIdentifier(slug, 'slug');
        slugs.push(slug);
      } catch {
        // Ignore temp files such as `.fix-auth.jsonc.tmp-*`.
      }
    }
    slugs.sort();
    return slugs;
  }

  public listWorkflows(projectId: string): WorkflowState[] {
    return this.listWorkflowSlugs(projectId).map((slug) =>
      this.readWorkflowState(projectId, slug),
    );
  }

  // ---------------------------------------------------------------------------
  // 3-Tier Field-by-Field `workflow` & `development` Resolution (100% Local Disk)
  // ---------------------------------------------------------------------------

  public resolveEffectiveConfig(
    projectId?: string,
    slugOrTask?: string | Pick<WorkflowState, 'coder' | 'reviewer'>,
    runtimeOverrides?: RuntimeDevelopmentOverrides,
  ): ResolvedEffectiveConfig {
    const globalConfig = this.readGlobalConfig();
    const projectOverrideConfig =
      projectId !== undefined ? this.readProjectOverrideConfig(projectId) : undefined;
    const taskState =
      typeof slugOrTask === 'string' && projectId !== undefined
        ? this.getWorkflowState(projectId, slugOrTask)
        : typeof slugOrTask === 'object'
          ? slugOrTask
          : undefined;
    return resolveEffectiveConfigFromLayers({
      globalConfig,
      projectOverrideConfig,
      taskState,
      runtimeOverrides,
    });
  }

  // ---------------------------------------------------------------------------
  // Credentials Accessors (`process.env > ~/.specovo/.env`)
  // ---------------------------------------------------------------------------

  public isGlobalBotConfigured(): boolean {
    if (!this.hasFeishuConfig()) {
      return false;
    }
    return isGlobalBotConfigured(this.readFeishuConfig(), this.getEffectiveEnv());
  }

  public getGlobalBotCredentials(): ResolvedBotCredentials {
    const feishu = this.readFeishuConfig();
    return resolveGlobalBotCredentials(feishu, this.getEffectiveEnv());
  }

  public getWorkflowRoleApiKey(
    role: 'orchestrator' | 'subagent',
    projectId?: string,
  ): string | undefined {
    const effective = this.resolveEffectiveConfig(projectId);
    return resolveWorkflowRoleApiKey(effective.workflow[role], this.getEffectiveEnv());
  }

  // ---------------------------------------------------------------------------
  // Co-Located Per-Session Feishu Cursors (`cursor.json`) & Active Streams (`run/active-streams.json`)
  // ---------------------------------------------------------------------------

  public readThreadCursor(
    projectId: string,
    threadId: string,
    onCorrupt?: (message: string) => void,
  ): SessionFeishuCursor | undefined {
    return readSessionCursorAtPath(this.paths.threadCursorPath(projectId, threadId), onCorrupt);
  }

  public writeThreadCursor(
    projectId: string,
    threadId: string,
    cursor: Omit<SessionFeishuCursor, 'updatedAt'> & { readonly updatedAt?: string },
  ): SessionFeishuCursor {
    const targetPath = this.paths.threadCursorPath(projectId, threadId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return writeSessionCursorAtPath(targetPath, cursor);
  }

  public advanceThreadCursor(
    projectId: string,
    threadId: string,
    patch: {
      readonly lastMessageId: string;
      readonly lastCreateTimeMs: number;
      readonly chatId?: string;
      readonly feishuThreadId?: string;
      readonly updatedAt?: string;
    },
  ): SessionFeishuCursor {
    const targetPath = this.paths.threadCursorPath(projectId, threadId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return advanceSessionCursorAtPath(targetPath, patch);
  }

  public readDmCursor(
    openId: string,
    onCorrupt?: (message: string) => void,
  ): SessionFeishuCursor | undefined {
    return readSessionCursorAtPath(this.paths.dmCursorPath(openId), onCorrupt);
  }

  public writeDmCursor(
    openId: string,
    cursor: Omit<SessionFeishuCursor, 'updatedAt'> & { readonly updatedAt?: string },
  ): SessionFeishuCursor {
    const targetPath = this.paths.dmCursorPath(openId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return writeSessionCursorAtPath(targetPath, cursor);
  }

  public advanceDmCursor(
    openId: string,
    patch: {
      readonly lastMessageId: string;
      readonly lastCreateTimeMs: number;
      readonly chatId?: string;
      readonly updatedAt?: string;
    },
  ): SessionFeishuCursor {
    const targetPath = this.paths.dmCursorPath(openId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return advanceSessionCursorAtPath(targetPath, patch);
  }

  public readActiveStreams(onCorrupt?: (message: string) => void): ActiveStreamEntry[] {
    return readActiveStreamsAtPath(this.paths.activeStreamsPath, onCorrupt);
  }

  public upsertActiveStream(entry: ActiveStreamEntry): void {
    upsertActiveStreamAtPath(this.paths.activeStreamsPath, entry);
  }

  public removeActiveStream(filter: { readonly key?: string; readonly cardId?: string }): void {
    removeActiveStreamAtPath(this.paths.activeStreamsPath, filter);
  }

  public clearActiveStreams(): void {
    clearActiveStreamsAtPath(this.paths.activeStreamsPath);
  }
}

export function readSessionCursorAtPath(
  cursorPath: string,
  onCorrupt?: (message: string) => void,
): SessionFeishuCursor | undefined {
  if (!fs.existsSync(cursorPath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(cursorPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return validateWithSchema(
      SessionFeishuCursorSchema,
      parsed,
      'SessionFeishuCursor',
      cursorPath,
    );
  } catch (error) {
    onCorrupt?.(
      `Corrupt or invalid session cursor at "${cursorPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export function writeSessionCursorAtPath(
  cursorPath: string,
  cursor: Omit<SessionFeishuCursor, 'updatedAt'> & { readonly updatedAt?: string },
): SessionFeishuCursor {
  const payload: SessionFeishuCursor = {
    lastMessageId: cursor.lastMessageId.trim(),
    lastCreateTimeMs: Math.max(0, Math.floor(cursor.lastCreateTimeMs)),
    ...(cursor.chatId?.trim() ? { chatId: cursor.chatId.trim() } : {}),
    ...(cursor.feishuThreadId?.trim() ? { feishuThreadId: cursor.feishuThreadId.trim() } : {}),
    updatedAt: cursor.updatedAt?.trim() || new Date().toISOString(),
  };
  const validated = validateWithSchema(
    SessionFeishuCursorSchema,
    payload,
    'SessionFeishuCursor',
    cursorPath,
  );
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(cursorPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  return validated;
}

export function advanceSessionCursorAtPath(
  cursorPath: string,
  patch: {
    readonly lastMessageId: string;
    readonly lastCreateTimeMs: number;
    readonly chatId?: string;
    readonly feishuThreadId?: string;
    readonly updatedAt?: string;
  },
): SessionFeishuCursor {
  const existing = readSessionCursorAtPath(cursorPath);
  const incomingTime = Math.max(0, Math.floor(patch.lastCreateTimeMs));
  const shouldAdvanceMessage =
    !existing || incomingTime >= existing.lastCreateTimeMs || !existing.lastMessageId;
  const nextMessageId = shouldAdvanceMessage
    ? patch.lastMessageId.trim()
    : existing.lastMessageId;
  const nextCreateTimeMs = existing
    ? Math.max(existing.lastCreateTimeMs, incomingTime)
    : incomingTime;
  const nextChatId = patch.chatId?.trim() || existing?.chatId;
  const incomingThreadId = patch.feishuThreadId?.trim();
  const nextFeishuThreadId =
    existing?.feishuThreadId?.startsWith('omt_') &&
    incomingThreadId &&
    !incomingThreadId.startsWith('omt_')
      ? existing.feishuThreadId
      : incomingThreadId || existing?.feishuThreadId;
  return writeSessionCursorAtPath(cursorPath, {
    lastMessageId: nextMessageId,
    lastCreateTimeMs: nextCreateTimeMs,
    ...(nextChatId ? { chatId: nextChatId } : {}),
    ...(nextFeishuThreadId ? { feishuThreadId: nextFeishuThreadId } : {}),
    ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
  });
}

export function readActiveStreamsAtPath(
  activeStreamsPath: string,
  onCorrupt?: (message: string) => void,
): ActiveStreamEntry[] {
  if (!fs.existsSync(activeStreamsPath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(activeStreamsPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { streams?: unknown }).streams)
    ) {
      try {
        const validated = validateWithSchema(
          ActiveStreamsLedgerSchema,
          parsed,
          'ActiveStreamsLedger',
          activeStreamsPath,
        );
        return [...validated.streams];
      } catch (err) {
        onCorrupt?.(
          `Partially malformed active-streams ledger at "${activeStreamsPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
        const rawStreams = (parsed as { streams: unknown[] }).streams;
        const salvaged: ActiveStreamEntry[] = [];
        for (const item of rawStreams) {
          try {
            salvaged.push(
              validateWithSchema(
                ActiveStreamEntrySchema,
                item,
                'ActiveStreamEntry',
                activeStreamsPath,
              ),
            );
          } catch {
            // Skip malformed individual stream entry while preserving valid sibling entries.
          }
        }
        return salvaged;
      }
    }
    onCorrupt?.(`Invalid active-streams ledger format at "${activeStreamsPath}"`);
    return [];
  } catch (error) {
    onCorrupt?.(
      `Corrupt active-streams ledger at "${activeStreamsPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

export function writeActiveStreamsAtPath(
  activeStreamsPath: string,
  streams: readonly ActiveStreamEntry[],
): ActiveStreamsLedger {
  const payload: ActiveStreamsLedger = {
    version: 1,
    streams: [...streams],
  };
  const validated = validateWithSchema(
    ActiveStreamsLedgerSchema,
    payload,
    'ActiveStreamsLedger',
    activeStreamsPath,
  );
  fs.mkdirSync(path.dirname(activeStreamsPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(activeStreamsPath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
  return validated;
}

export function upsertActiveStreamAtPath(
  activeStreamsPath: string,
  entry: ActiveStreamEntry,
): void {
  const validated = validateWithSchema(
    ActiveStreamEntrySchema,
    entry,
    'ActiveStreamEntry',
    activeStreamsPath,
  );
  const current = readActiveStreamsAtPath(activeStreamsPath);
  const filtered = current.filter(
    (item) => item.key !== validated.key && item.cardId !== validated.cardId,
  );
  filtered.push(validated);
  writeActiveStreamsAtPath(activeStreamsPath, filtered);
}

export function removeActiveStreamAtPath(
  activeStreamsPath: string,
  filter: { readonly key?: string; readonly cardId?: string },
): void {
  if (!fs.existsSync(activeStreamsPath)) {
    return;
  }
  if (!filter.key && !filter.cardId) {
    return;
  }
  const current = readActiveStreamsAtPath(activeStreamsPath);
  const remaining = current.filter((item) => {
    if (filter.key && item.key === filter.key) {
      return false;
    }
    if (filter.cardId && item.cardId === filter.cardId) {
      return false;
    }
    return true;
  });
  if (remaining.length === current.length) {
    return;
  }
  writeActiveStreamsAtPath(activeStreamsPath, remaining);
}

export function clearActiveStreamsAtPath(activeStreamsPath: string): void {
  if (!fs.existsSync(activeStreamsPath)) {
    return;
  }
  writeActiveStreamsAtPath(activeStreamsPath, []);
}

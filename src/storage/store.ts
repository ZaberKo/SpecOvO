import fs from 'node:fs';
import {
  clearActiveStreamsAtPath,
  readActiveStreamsAtPath,
  removeActiveStreamAtPath,
  upsertActiveStreamAtPath,
  writeActiveStreamsAtPath,
} from './active-streams.js';
import {
  DEFAULT_BOT_CARDS_MAX_ENTRIES,
  getBotCardSummaryAtPath,
  readBotCardSummariesAtPath,
  recordBotCardSummaryAtPath,
  type BotCardSummaryEntry,
  type BotCardsStateFile,
  type RecordBotCardSummaryInput,
  type RecordBotCardSummaryOptions,
} from './bot-cards.js';
import {
  createDefaultFeishuConfig,
  createDefaultGlobalConfig,
  FEISHU_CONFIG_SCHEMA_REF,
  GLOBAL_CONFIG_SCHEMA_REF,
  normalizeConfigOverrides,
  PROJECT_CONFIG_SCHEMA_REF,
  PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
  pruneEmptyRecord,
  resolveEffectiveConfigFromLayers,
  TASK_STATE_SCHEMA_REF,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
  type ResolvedWorkflowWebConfig,
  type RuntimeDevelopmentOverrides,
} from './config-resolution.js';
import { emitCuratedSkillsSync } from './curated-skills.js';
import {
  clearPendingThreadFilesAtPath,
  readPendingThreadFilesAtPath,
  writePendingThreadFilesAtPath,
  type PendingThreadFileItem,
  type PendingThreadFilesLedger,
} from './pending-thread-files.js';
import { SchemaValidationError } from './errors.js';
import {
  atomicWriteFileSync,
  parseJsonc,
  serializeJsonc,
} from './jsonc.js';
import {
  RESERVED_WORKFLOW_SLUGS,
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  createSpecovoPaths,
  resolveReposDir,
  resolveSpecovoHome,
  type SpecovoPaths,
} from './paths.js';
import {
  ensureProjectArtifactsDirsAtPaths,
  ensureProjectScratchTmpDirAtPath,
  type ProjectArtifactsDirs,
} from './project-scratch.js';
import {
  assertGlobalBaselineConfig,
  ConfigSchema,
  emitJsonSchemasSync,
  FeishuConfigSchema,
  ProjectConfigSchema,
  WorkflowStateSchema,
  validateWithSchema,
  type ActiveStreamEntry,
  type Config,
  type DevelopmentRoleConfig,
  type FeishuConfig,
  type ProjectConfig,
  type SessionFeishuCursor,
  type WorkflowState,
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
import {
  advanceSessionCursorAtPath,
  readSessionCursorAtPath,
  writeSessionCursorAtPath,
} from './session-cursors.js';
import {
  discoverWebSearchSecretEnvVarsAtPath,
  materializeManagedWebSearchConfigSync,
  readWebSearchConfigAtPath,
  type MaterializedWebSearchConfig,
  type ValidatedWebSearchConfig,
} from './web-search-config.js';

export {
  FEISHU_CONFIG_SCHEMA_REF,
  GLOBAL_CONFIG_SCHEMA_REF,
  PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
  PROJECT_CONFIG_SCHEMA_REF,
  TASK_STATE_SCHEMA_REF,
  createDefaultFeishuConfig,
  createDefaultGlobalConfig,
  resolveEffectiveConfigFromLayers,
  normalizeConfigOverrides,
  type ResolvedWorkflowRoleConfig,
  type ResolvedWorkflowWebConfig,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type RuntimeDevelopmentOverrides,
  ensureProjectArtifactsDirsAtPaths,
  ensureProjectScratchTmpDirAtPath,
  type ProjectArtifactsDirs,
  DEFAULT_BOT_CARDS_MAX_ENTRIES,
  readBotCardSummariesAtPath,
  recordBotCardSummaryAtPath,
  getBotCardSummaryAtPath,
  type BotCardSummaryEntry,
  type BotCardsStateFile,
  type RecordBotCardSummaryInput,
  type RecordBotCardSummaryOptions,
  readSessionCursorAtPath,
  writeSessionCursorAtPath,
  advanceSessionCursorAtPath,
  readActiveStreamsAtPath,
  writeActiveStreamsAtPath,
  upsertActiveStreamAtPath,
  removeActiveStreamAtPath,
  clearActiveStreamsAtPath,
};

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
  private cachedDotEnvSignature: string | undefined;
  private cachedDotEnvEntries: Record<string, string> = {};

  constructor(options: SpecovoStoreOptions = {}) {
    this.baseEnv = options.env ?? process.env;
    this.homeDir = resolveSpecovoHome(options.homeDir, this.baseEnv);
    this.specovoHome = this.homeDir;
    this.paths = createSpecovoPaths(this.homeDir);
  }

  private readDotEnvCached(): Record<string, string> {
    try {
      const stat = fs.statSync(this.paths.dotEnvPath);
      const sig = `${stat.mtimeMs}:${stat.size}`;
      if (sig === this.cachedDotEnvSignature) {
        return this.cachedDotEnvEntries;
      }
      const parsed = readSpecovoDotEnv(this.paths.dotEnvPath);
      this.cachedDotEnvSignature = sig;
      this.cachedDotEnvEntries = parsed;
      return parsed;
    } catch {
      this.cachedDotEnvSignature = 'missing';
      this.cachedDotEnvEntries = {};
      return {};
    }
  }

  /**
   * Returns the effective environment dictionary merging `~/.specovo/.env`
   * underneath `this.baseEnv` (`process.env > .env`), backed by a stat-gated `.env` cache.
   */
  public getEffectiveEnv(): NodeJS.ProcessEnv {
    const fileEntries = this.readDotEnvCached();
    const merged: NodeJS.ProcessEnv = { ...fileEntries };
    for (const [key, value] of Object.entries(this.baseEnv)) {
      if (value !== undefined && value !== '') {
        merged[key] = value;
      } else if (!(key in fileEntries)) {
        merged[key] = value;
      }
    }
    return merged;
  }

  public readDotEnv(): Record<string, string> {
    return { ...this.readDotEnvCached() };
  }

  public getDotEnvSecretEnvVars(): string[] {
    return Object.keys(this.readDotEnvCached()).sort();
  }

  public upsertDotEnv(updates: Readonly<Record<string, string | null | undefined>>): void {
    assertPathWithinBoundary(this.homeDir, this.paths.dotEnvPath);
    upsertSpecovoDotEnv(this.paths.dotEnvPath, updates);
    this.cachedDotEnvSignature = undefined;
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

  public hasWebSearchConfig(): boolean {
    return fs.existsSync(this.paths.webSearchConfigPath);
  }

  public readWebSearchConfig(): ValidatedWebSearchConfig {
    assertPathWithinBoundary(this.homeDir, this.paths.webSearchConfigPath);
    return readWebSearchConfigAtPath(this.paths.webSearchConfigPath);
  }

  public getWebSearchSecretEnvVars(): string[] {
    assertPathWithinBoundary(this.homeDir, this.paths.webSearchConfigPath);
    return discoverWebSearchSecretEnvVarsAtPath(this.paths.webSearchConfigPath);
  }

  public materializeManagedWebSearchConfig(): MaterializedWebSearchConfig {
    return materializeManagedWebSearchConfigSync(this.paths);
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
   * and `projects/`), delegating directly to `initializeSync`.
   */
  public async initialize(
    initialConfigOrOptions?: Config | InitializeStoreOptions,
    initialFeishuConfig?: FeishuConfig,
  ): Promise<Config> {
    return this.initializeSync(initialConfigOrOptions, initialFeishuConfig);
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
   * Ensures the unified non-Git project artifacts root (`projects/<project>/artifacts/`, mode `0700`)
   * along with `artifacts/attachments/` and `artifacts/tmp/` exists on disk without deleting files.
   */
  public ensureProjectArtifactsDirs(project: string): ProjectArtifactsDirs {
    return ensureProjectArtifactsDirsAtPaths({
      artifactsDir: this.paths.artifactsRootDir(project),
      attachmentsDir: this.paths.projectAttachmentsDir(project),
      tmpDir: this.paths.projectScratchTmpDir(project),
    });
  }

  /**
   * Ensures the project temporary subdirectory (`projects/<project>/artifacts/tmp/`, mode `0700`)
   * exists outside Git without deleting any existing files.
   */
  public ensureProjectScratchTmpDir(project: string): string {
    return this.ensureProjectArtifactsDirs(project).tmpDir;
  }

  /**
   * Atomically records a CardKit 2.0 bot-card Markdown summary in
   * `projects/<project>/state/bot-cards.json` (`0600`, bounded to the latest 500 entries).
   */
  public recordProjectBotCardSummary(
    projectId: string,
    messageId: string,
    entry: RecordBotCardSummaryInput,
    options?: RecordBotCardSummaryOptions,
  ): BotCardSummaryEntry | undefined {
    const targetPath = this.paths.botCardsStatePath(projectId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return recordBotCardSummaryAtPath(targetPath, messageId, entry, options);
  }

  /**
   * Looks up a persisted CardKit 2.0 bot-card Markdown summary by `messageId`,
   * failing safe (`undefined`) when absent or corrupt.
   */
  public getProjectBotCardSummary(
    projectId: string,
    messageId: string,
    onCorrupt?: (message: string) => void,
  ): BotCardSummaryEntry | undefined {
    const targetPath = this.paths.botCardsStatePath(projectId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return getBotCardSummaryAtPath(targetPath, messageId, onCorrupt);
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
    this.ensureProjectArtifactsDirs(validated.name);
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

  /**
   * Lists all valid `ProjectConfig` records across `projects/<id>/project.jsonc`,
   * skipping malformed or unisolated project configs and invoking `onInvalid` if supplied.
   */
  public listValidProjects(
    onInvalid?: (projectId: string, error: unknown) => void,
  ): ProjectConfig[] {
    const valid: ProjectConfig[] = [];
    for (const projectId of this.listProjectIds()) {
      try {
        valid.push(this.readProjectConfig(projectId));
      } catch (error) {
        onInvalid?.(projectId, error);
      }
    }
    return valid;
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
      if (RESERVED_WORKFLOW_SLUGS.has(slug)) {
        continue;
      }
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

  /**
   * Lists all valid `WorkflowState` records under `projects/<projectId>/state/*.jsonc`,
   * skipping malformed task files and invoking `onInvalid` if supplied.
   */
  public listValidWorkflows(
    projectId: string,
    onInvalid?: (slug: string, error: unknown) => void,
  ): WorkflowState[] {
    const valid: WorkflowState[] = [];
    for (const slug of this.listWorkflowSlugs(projectId)) {
      try {
        valid.push(this.readWorkflowState(projectId, slug));
      } catch (error) {
        onInvalid?.(slug, error);
      }
    }
    return valid;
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

  public readThreadPendingFiles(
    projectId: string,
    threadId: string,
    onCorrupt?: (message: string) => void,
  ): PendingThreadFilesLedger | undefined {
    return readPendingThreadFilesAtPath(
      this.paths.threadPendingFilesPath(projectId, threadId),
      onCorrupt,
    );
  }

  public writeThreadPendingFiles(
    projectId: string,
    threadId: string,
    input: {
      readonly receiptMessageId?: string;
      readonly receiptCardId?: string;
      readonly receiptSequence?: number;
      readonly items: readonly PendingThreadFileItem[];
      readonly updatedAt?: string;
    },
  ): PendingThreadFilesLedger | undefined {
    const targetPath = this.paths.threadPendingFilesPath(projectId, threadId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    return writePendingThreadFilesAtPath(targetPath, input);
  }

  public clearThreadPendingFiles(projectId: string, threadId: string): void {
    const targetPath = this.paths.threadPendingFilesPath(projectId, threadId);
    assertPathWithinBoundary(this.homeDir, targetPath);
    clearPendingThreadFilesAtPath(targetPath);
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

  public readProjectCloudDocsMirrorSnapshot(
    projectId: string,
  ):
    | {
        readonly rootFolderToken: string;
        readonly specsFolderToken?: string;
        readonly changesFolderToken?: string;
        readonly archiveFolderToken?: string;
        readonly domainFolders: Record<string, string>;
        readonly changeFolders: Record<string, string>;
        readonly archivedChangeFolders: Record<string, string>;
        readonly documents: Record<string, string>;
      }
    | undefined {
    const filePath = this.paths.cloudDocsMirrorStatePath(projectId);
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
      }
      const rec = parsed as Record<string, unknown>;
      const toStrMap = (v: unknown): Record<string, string> => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          return {};
        }
        const out: Record<string, string> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (typeof val === 'string' && val.trim()) {
            out[k] = val.trim();
          }
        }
        return out;
      };
      return {
        rootFolderToken:
          typeof rec.rootFolderToken === 'string' ? rec.rootFolderToken.trim() : '',
        ...(typeof rec.specsFolderToken === 'string' && rec.specsFolderToken.trim()
          ? { specsFolderToken: rec.specsFolderToken.trim() }
          : {}),
        ...(typeof rec.changesFolderToken === 'string' && rec.changesFolderToken.trim()
          ? { changesFolderToken: rec.changesFolderToken.trim() }
          : {}),
        ...(typeof rec.archiveFolderToken === 'string' && rec.archiveFolderToken.trim()
          ? { archiveFolderToken: rec.archiveFolderToken.trim() }
          : {}),
        domainFolders: toStrMap(rec.domainFolders),
        changeFolders: toStrMap(rec.changeFolders),
        archivedChangeFolders: toStrMap(rec.archivedChangeFolders),
        documents: toStrMap(rec.documents),
      };
    } catch {
      return undefined;
    }
  }

  public writeProjectCloudDocsMirrorSnapshot(
    projectId: string,
    snapshot: {
      readonly rootFolderToken: string;
      readonly specsFolderToken?: string;
      readonly changesFolderToken?: string;
      readonly archiveFolderToken?: string;
      readonly domainFolders: Record<string, string>;
      readonly changeFolders: Record<string, string>;
      readonly archivedChangeFolders: Record<string, string>;
      readonly documents: Record<string, string>;
    },
  ): void {
    const filePath = this.paths.cloudDocsMirrorStatePath(projectId);
    assertPathWithinBoundary(this.homeDir, filePath);
    fs.mkdirSync(this.paths.stateDir(projectId), { recursive: true });
    atomicWriteFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    if (snapshot.rootFolderToken.trim()) {
      const existing = this.getProject(projectId);
      if (existing && existing.cloudDocsRootToken !== snapshot.rootFolderToken.trim()) {
        this.updateProjectConfig(projectId, (cur) => ({
          ...cur,
          cloudDocsRootToken: snapshot.rootFolderToken.trim(),
        }));
      }
    }
  }
}

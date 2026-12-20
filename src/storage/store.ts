import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {
  appendChatLogEntry,
  appendChatLogEntrySync,
  queryChatLog,
  queryChatLogSync,
  type BotThreadSummary,
  type ChatLogQueryOptions,
  type ChatLogSearchResult,
} from './chat-log.js';
import {
  emitCuratedSkills,
  emitCuratedSkillsSync,
} from './curated-skills.js';
import {
  SchemaValidationError,
  UnknownPresetError,
} from './errors.js';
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
  resolveSpecovoHome,
  type SpecovoPaths,
} from './paths.js';
import {
  emitJsonSchemas,
  emitJsonSchemasSync,
  GlobalConfigSchema,
  ProjectConfigSchema,
  TaskStateSchema,
  validateWithSchema,
  type ChatLogEntry,
  type ChatLogEntryInput,
  type CliAgentPreset,
  type GlobalConfig,
  type ProjectConfig,
  type TaskStage,
  type TaskState,
} from './schemas.js';
import {
  assertNoEmbeddedSecrets,
  resolveOrchestratorApiKey,
  resolveProjectBotCredentials,
  type ResolvedBotCredentials,
} from './secrets.js';

export const GLOBAL_CONFIG_SCHEMA_REF = './schemas/config.schema.json';
export const PROJECT_CONFIG_SCHEMA_REF = '../../schemas/project.schema.json';
export const TASK_STATE_SCHEMA_REF = '../../../schemas/task.schema.json';

export interface ResolvedSlotBinding {
  readonly key: string;
  readonly preset: CliAgentPreset;
  readonly source: 'task' | 'project';
}

export interface ResolvedExecutionSlots {
  readonly coder: ResolvedSlotBinding;
  readonly reviewer: ResolvedSlotBinding;
}

export function createDefaultGlobalConfig(): GlobalConfig {
  return {
    $schema: GLOBAL_CONFIG_SCHEMA_REF,
    globalAdmins: [],
    orchestrator: {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      maxReworkRounds: 3,
    },
    agents: {
      cc: {
        cli: 'claude',
        model: 'claude-sonnet-4-6',
        args: [],
        description: 'Claude Code default preset',
      },
      'cc-opus': {
        cli: 'claude',
        model: 'claude-opus-4-6',
        args: [],
        description: 'Claude Code Opus deep-reasoning preset',
      },
      codex: {
        cli: 'codex',
        args: [],
        description: 'OpenAI Codex CLI preset',
      },
      agy: {
        cli: 'agy',
        args: [],
        description: 'Antigravity CLI preset',
      },
    },
  };
}

export function assertPresetExists(
  globalConfig: GlobalConfig,
  slot: 'coder' | 'reviewer' | 'preset',
  presetKey: string,
): CliAgentPreset {
  const allowedKeys = Object.keys(globalConfig.agents);
  if (!Object.prototype.hasOwnProperty.call(globalConfig.agents, presetKey)) {
    throw new UnknownPresetError(slot, presetKey, allowedKeys);
  }
  const preset = globalConfig.agents[presetKey];
  assert.ok(preset !== undefined, `Preset "${presetKey}" must be defined`);
  return preset;
}

/**
 * Pure local 3-tier `Coder` and `Reviewer` slot inheritance resolver:
 * `effectiveSlot = task.<slot> ?? project.defaults.<slot>` -> verified against
 * `config.jsonc` `agents`.
 */
export function resolveSlotsFromConfigs(
  globalConfig: GlobalConfig,
  projectConfig: ProjectConfig,
  taskState?: Pick<TaskState, 'coder' | 'reviewer'>,
): ResolvedExecutionSlots {
  // Verify project defaults as well as any per-task override against global agents.
  assertPresetExists(globalConfig, 'coder', projectConfig.defaults.coder);
  assertPresetExists(globalConfig, 'reviewer', projectConfig.defaults.reviewer);

  if (taskState?.coder !== undefined) {
    assertPresetExists(globalConfig, 'coder', taskState.coder);
  }
  if (taskState?.reviewer !== undefined) {
    assertPresetExists(globalConfig, 'reviewer', taskState.reviewer);
  }

  const coderKey = taskState?.coder ?? projectConfig.defaults.coder;
  const reviewerKey = taskState?.reviewer ?? projectConfig.defaults.reviewer;

  const coderPreset = assertPresetExists(globalConfig, 'coder', coderKey);
  const reviewerPreset = assertPresetExists(globalConfig, 'reviewer', reviewerKey);

  return {
    coder: {
      key: coderKey,
      preset: coderPreset,
      source: taskState?.coder !== undefined ? 'task' : 'project',
    },
    reviewer: {
      key: reviewerKey,
      preset: reviewerPreset,
      source: taskState?.reviewer !== undefined ? 'task' : 'project',
    },
  };
}

export interface SpecovoStoreOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface WriteJsoncOptions {
  readonly headerComments?: readonly string[];
}

export class SpecovoStore {
  public readonly homeDir: string;
  public readonly specovoHome: string;
  public readonly paths: SpecovoPaths;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: SpecovoStoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = resolveSpecovoHome(options.homeDir, this.env);
    this.specovoHome = this.homeDir;
    this.paths = createSpecovoPaths(this.homeDir);
  }

  /**
   * Synchronously initializes `SPECOVO_HOME` (`config.jsonc`, `schemas/*.schema.json`,
   * and `projects/`), writing zero files outside `SPECOVO_HOME`.
   */
  public initializeSync(initialConfig?: GlobalConfig): GlobalConfig {
    fs.mkdirSync(this.paths.homeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.schemasDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.skillsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.paths.projectsDir, { recursive: true, mode: 0o700 });

    emitJsonSchemasSync(this.paths);
    emitCuratedSkillsSync(this.paths);

    if (!fs.existsSync(this.paths.configPath)) {
      const seed = initialConfig ?? createDefaultGlobalConfig();
      return this.writeGlobalConfig(seed, {
        headerComments: [
          'SpecOvO Tier-1 Global Configuration',
          'Secrets (API keys / Feishu appSecret) are read exclusively from environment variables.',
        ],
      });
    }

    return this.readGlobalConfig();
  }

  /**
   * Asynchronously initializes `SPECOVO_HOME` (`config.jsonc`, `schemas/*.schema.json`,
   * and `projects/`), writing zero files outside `SPECOVO_HOME`.
   */
  public async initialize(initialConfig?: GlobalConfig): Promise<GlobalConfig> {
    await fsp.mkdir(this.paths.homeDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.schemasDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.skillsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.paths.projectsDir, { recursive: true, mode: 0o700 });

    await emitJsonSchemas(this.paths);
    await emitCuratedSkills(this.paths);

    if (!fs.existsSync(this.paths.configPath)) {
      const seed = initialConfig ?? createDefaultGlobalConfig();
      return this.writeGlobalConfig(seed, {
        headerComments: [
          'SpecOvO Tier-1 Global Configuration',
          'Secrets (API keys / Feishu appSecret) are read exclusively from environment variables.',
        ],
      });
    }

    return this.readGlobalConfig();
  }

  // ---------------------------------------------------------------------------
  // Tier 1: Global Configuration (`config.jsonc`)
  // ---------------------------------------------------------------------------

  public readGlobalConfig(): GlobalConfig {
    const raw = fs.readFileSync(this.paths.configPath, 'utf8');
    const parsed = parseJsonc(raw, this.paths.configPath);
    assertNoEmbeddedSecrets(parsed);
    return validateWithSchema(
      GlobalConfigSchema,
      parsed,
      'GlobalConfig',
      this.paths.configPath,
    );
  }

  public writeGlobalConfig(
    config: GlobalConfig,
    options: WriteJsoncOptions = {},
  ): GlobalConfig {
    assertNoEmbeddedSecrets(config);
    const payload: GlobalConfig = {
      ...config,
      $schema: config.$schema ?? GLOBAL_CONFIG_SCHEMA_REF,
    };
    const validated = validateWithSchema(
      GlobalConfigSchema,
      payload,
      'GlobalConfig',
      this.paths.configPath,
    );
    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? GLOBAL_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, this.paths.configPath);
    atomicWriteFileSync(this.paths.configPath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateGlobalConfig(
    updater: (current: GlobalConfig) => GlobalConfig,
  ): GlobalConfig {
    const current = this.readGlobalConfig();
    return this.writeGlobalConfig(updater(current));
  }

  // ---------------------------------------------------------------------------
  // Tier 2: Per-Project Configuration (`projects/<project-id>/project.jsonc`)
  // ---------------------------------------------------------------------------

  public readProjectConfig(projectId: string): ProjectConfig {
    const filePath = this.paths.projectConfigPath(projectId);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseJsonc(raw, filePath);
    assertNoEmbeddedSecrets(parsed);
    const validated = validateWithSchema(
      ProjectConfigSchema,
      parsed,
      'ProjectConfig',
      filePath,
    );
    if (validated.id !== projectId) {
      throw new SchemaValidationError(
        'ProjectConfig',
        [
          {
            path: '/id',
            keyword: 'const',
            message: `Project id "${validated.id}" does not match directory "${projectId}"`,
          },
        ],
        filePath,
      );
    }
    assertTargetRepoIsolated(this.homeDir, validated.repoPath);
    return validated;
  }

  public getProject(projectId: string): ProjectConfig | undefined {
    const filePath = this.paths.projectConfigPath(projectId);
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    return this.readProjectConfig(projectId);
  }

  public writeProjectConfig(
    project: ProjectConfig,
    options?: WriteJsoncOptions,
  ): ProjectConfig;
  public writeProjectConfig(
    projectId: string,
    project: ProjectConfig,
    options?: WriteJsoncOptions,
  ): ProjectConfig;
  public writeProjectConfig(
    projectOrId: ProjectConfig | string,
    projectOrOptions?: ProjectConfig | WriteJsoncOptions,
    maybeOptions?: WriteJsoncOptions,
  ): ProjectConfig {
    let project: ProjectConfig;
    let options: WriteJsoncOptions = {};

    if (typeof projectOrId === 'string') {
      project = projectOrOptions as ProjectConfig;
      options = maybeOptions ?? {};
      if (project && typeof project === 'object' && project.id !== projectOrId) {
        throw new SchemaValidationError('ProjectConfig', [
          {
            path: '/id',
            keyword: 'const',
            message: `Project id "${String(project.id)}" does not match expected "${projectOrId}"`,
          },
        ]);
      }
    } else {
      project = projectOrId;
      options = (projectOrOptions as WriteJsoncOptions | undefined) ?? {};
    }

    assertNoEmbeddedSecrets(project);
    const payload: ProjectConfig = {
      ...project,
      $schema: project.$schema ?? PROJECT_CONFIG_SCHEMA_REF,
    };
    const filePath = this.paths.projectConfigPath(payload.id);
    const validated = validateWithSchema(
      ProjectConfigSchema,
      payload,
      'ProjectConfig',
      filePath,
    );

    assertTargetRepoIsolated(this.homeDir, validated.repoPath);

    // Verify default presets exist in Tier-1 `config.jsonc` `agents`.
    const globalConfig = this.readGlobalConfig();
    assertPresetExists(globalConfig, 'coder', validated.defaults.coder);
    assertPresetExists(globalConfig, 'reviewer', validated.defaults.reviewer);

    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? PROJECT_CONFIG_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, filePath);
    atomicWriteFileSync(filePath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateProjectRoles(
    projectId: string,
    roles: { readonly maintainers: readonly string[]; readonly members: readonly string[] },
  ): ProjectConfig {
    return this.updateProjectConfig(projectId, (current) => ({
      ...current,
      maintainers: [...roles.maintainers],
      members: [...roles.members],
    }));
  }

  public updateProjectConfig(
    projectId: string,
    updater: (current: ProjectConfig) => ProjectConfig,
  ): ProjectConfig {
    const current = this.readProjectConfig(projectId);
    const next = updater(current);
    if (next.id !== projectId) {
      throw new SchemaValidationError('ProjectConfig', [
        {
          path: '/id',
          keyword: 'const',
          message: `Cannot mutate project id from "${projectId}" to "${next.id}"`,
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

  public readTaskState(projectId: string, slug: string): TaskState {
    const filePath = this.paths.taskStatePath(projectId, slug);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseJsonc(raw, filePath);
    assertNoEmbeddedSecrets(parsed);
    const validated = validateWithSchema(
      TaskStateSchema,
      parsed,
      'TaskState',
      filePath,
    );
    if (validated.projectId !== projectId || validated.slug !== slug) {
      throw new SchemaValidationError(
        'TaskState',
        [
          ...(validated.projectId !== projectId
            ? [
                {
                  path: '/projectId',
                  keyword: 'const',
                  message: `Task projectId "${validated.projectId}" does not match "${projectId}"`,
                },
              ]
            : []),
          ...(validated.slug !== slug
            ? [
                {
                  path: '/slug',
                  keyword: 'const',
                  message: `Task slug "${validated.slug}" does not match filename "${slug}"`,
                },
              ]
            : []),
        ],
        filePath,
      );
    }
    return validated;
  }

  public writeTaskState(
    task: TaskState,
    options?: WriteJsoncOptions,
  ): TaskState;
  public writeTaskState(
    projectId: string,
    slug: string,
    task: TaskState,
    options?: WriteJsoncOptions,
  ): TaskState;
  public writeTaskState(
    taskOrProjectId: TaskState | string,
    optionsOrSlug?: WriteJsoncOptions | string,
    maybeTask?: TaskState,
    maybeOptions?: WriteJsoncOptions,
  ): TaskState {
    let task: TaskState;
    let options: WriteJsoncOptions = {};

    if (typeof taskOrProjectId === 'string') {
      const expectedProjectId = taskOrProjectId;
      const expectedSlug = optionsOrSlug as string;
      task = maybeTask as TaskState;
      options = maybeOptions ?? {};
      if (
        task &&
        typeof task === 'object' &&
        (task.projectId !== expectedProjectId || task.slug !== expectedSlug)
      ) {
        throw new SchemaValidationError('TaskState', [
          {
            path: '/slug',
            keyword: 'const',
            message: `Task (${String(task.projectId)}/${String(task.slug)}) does not match expected (${expectedProjectId}/${expectedSlug})`,
          },
        ]);
      }
    } else {
      task = taskOrProjectId;
      options = (optionsOrSlug as WriteJsoncOptions | undefined) ?? {};
    }

    assertNoEmbeddedSecrets(task);
    const payload: TaskState = {
      ...task,
      $schema: task.$schema ?? TASK_STATE_SCHEMA_REF,
    };
    const filePath = this.paths.taskStatePath(payload.projectId, payload.slug);
    const validated = validateWithSchema(
      TaskStateSchema,
      payload,
      'TaskState',
      filePath,
    );

    // Worktrees MUST reside inside SPECOVO_HOME, never inside Target Code Repositories.
    if (validated.specWorktreePath !== undefined) {
      assertPathWithinBoundary(this.homeDir, validated.specWorktreePath);
    }
    if (validated.codeWorktreePath !== undefined) {
      assertPathWithinBoundary(this.homeDir, validated.codeWorktreePath);
    }

    // Verify optional per-task overrides exist in Tier-1 `config.jsonc` `agents`.
    const globalConfig = this.readGlobalConfig();
    if (validated.coder !== undefined) {
      assertPresetExists(globalConfig, 'coder', validated.coder);
    }
    if (validated.reviewer !== undefined) {
      assertPresetExists(globalConfig, 'reviewer', validated.reviewer);
    }

    const serialized = serializeJsonc(validated, {
      schemaRef: validated.$schema ?? TASK_STATE_SCHEMA_REF,
      headerComments: options.headerComments,
    });
    assertPathWithinBoundary(this.homeDir, filePath);
    atomicWriteFileSync(filePath, serialized, { mode: 0o600 });
    return validated;
  }

  public updateTaskState(
    projectId: string,
    slug: string,
    updater: (current: TaskState) => TaskState,
  ): TaskState {
    const current = this.readTaskState(projectId, slug);
    const next = updater(current);
    if (next.projectId !== projectId || next.slug !== slug) {
      throw new SchemaValidationError('TaskState', [
        {
          path: '/slug',
          keyword: 'const',
          message: `Cannot mutate task identity (${projectId}/${slug})`,
        },
      ]);
    }
    return this.writeTaskState(next);
  }

  public listTaskSlugs(projectId: string): string[] {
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

  public listTasks(projectId: string): TaskState[] {
    return this.listTaskSlugs(projectId).map((slug) =>
      this.readTaskState(projectId, slug),
    );
  }

  // ---------------------------------------------------------------------------
  // 3-Tier `Coder` / `Reviewer` Slot Inheritance Resolution (100% Local Disk)
  // ---------------------------------------------------------------------------

  public resolveExecutionSlots(
    projectId: string,
    slug?: string,
  ): ResolvedExecutionSlots {
    const globalConfig = this.readGlobalConfig();
    const projectConfig = this.readProjectConfig(projectId);
    const taskState =
      slug !== undefined ? this.readTaskState(projectId, slug) : undefined;
    return resolveSlotsFromConfigs(globalConfig, projectConfig, taskState);
  }

  // ---------------------------------------------------------------------------
  // Environment-Only Credentials Accessors
  // ---------------------------------------------------------------------------

  public getProjectBotCredentials(projectId: string): ResolvedBotCredentials {
    const project = this.readProjectConfig(projectId);
    return resolveProjectBotCredentials(project, this.env);
  }

  public getOrchestratorApiKey(): string | undefined {
    const globalConfig = this.readGlobalConfig();
    return resolveOrchestratorApiKey(globalConfig, this.env);
  }

  // ---------------------------------------------------------------------------
  // Append-Only Group Chat Log & Local Agentic Search Helper
  // ---------------------------------------------------------------------------

  public appendChatLogSync(projectId: string, entry: ChatLogEntryInput): string {
    return appendChatLogEntrySync(this.paths, projectId, entry);
  }

  public appendChatLog(projectId: string, entry: ChatLogEntryInput): Promise<string> {
    return appendChatLogEntry(this.paths, projectId, entry);
  }

  public queryChatLogSync(
    projectId: string,
    options?: ChatLogQueryOptions,
  ): ChatLogSearchResult {
    return queryChatLogSync(this.paths, projectId, options);
  }

  public queryChatLog(
    projectId: string,
    options?: ChatLogQueryOptions,
  ): Promise<ChatLogSearchResult> {
    return queryChatLog(this.paths, projectId, options);
  }

  public search(
    projectId: string,
    query: ChatLogQueryOptions,
  ): ChatLogEntry[] {
    return this.queryChatLogSync(projectId, query).entries;
  }

  public listRecentBotThreadsSync(
    projectId: string,
    limit = 20,
  ): BotThreadSummary[] {
    return this.queryChatLogSync(projectId, {
      onlyBotMentions: false,
      threadSummaryLimit: limit,
    }).recentBotThreads;
  }

  public listRecentBotInvocations(
    projectId: string,
    limit = 20,
  ): Array<{
    readonly threadId: string;
    readonly senderName: string;
    readonly summary: string;
    readonly timestamp: string;
    readonly stage?: TaskStage;
  }> {
    const threads = this.listRecentBotThreadsSync(projectId, limit);
    const tasksByThread = new Map<string, TaskStage>();
    for (const task of this.listTasks(projectId)) {
      tasksByThread.set(task.threadId, task.stage);
    }
    return threads.map((thread) => ({
      threadId: thread.threadId,
      senderName: thread.initiatorName,
      summary: thread.initialPrompt,
      timestamp: thread.startedAt,
      ...(tasksByThread.has(thread.threadId)
        ? { stage: tasksByThread.get(thread.threadId)! }
        : {}),
    }));
  }
}

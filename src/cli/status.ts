import fs from 'node:fs';
import path from 'node:path';
import { assertSafeIdentifier, resolveSpecovoHome } from '../storage/paths.js';
import type { Config, FeishuConfig, WorkflowStage, WorkflowState } from '../storage/schemas.js';
import { isGlobalBotConfigured } from '../storage/secrets.js';
import {
  resolveEffectiveConfigFromLayers,
  SpecovoStore,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedWorkflowRoleConfig,
} from '../storage/store.js';
import { describeError } from './errors.js';
import {
  isProcessAlive,
  readDaemonLock,
  readDaemonStatus,
  resolveDaemonRuntimePaths,
  type DaemonLockRecord,
  type DaemonRuntimeStatus,
  type ProcessLivenessCheck,
} from './runtime-files.js';

/** Task stages that no longer hold worktrees, sessions, or progress cards. */
export const TERMINAL_TASK_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>([
  'merged',
  'abandoned',
  'reverted',
]);

export function isActiveChangeStage(stage: WorkflowStage): boolean {
  return !TERMINAL_TASK_STAGES.has(stage);
}

export interface WorktreeStatus {
  readonly path: string;
  readonly exists: boolean;
}

export interface ActiveTaskStatus {
  readonly slug: string;
  readonly title?: string;
  readonly stage: WorkflowStage;
  readonly threadId: string;
  readonly requesterId: string;
  readonly coder?: string;
  readonly reviewer?: string;
  readonly coderSource?: 'task' | 'project' | 'global';
  readonly reviewerSource?: 'task' | 'project' | 'global';
  readonly specWorktree?: WorktreeStatus;
  readonly codeWorktree?: WorktreeStatus;
  readonly progressCardMessageId?: string;
  readonly updatedAt: string;
}

export interface InvalidFileStatus {
  readonly file: string;
  readonly error: string;
}

export interface ProjectStatus {
  readonly id: string;
  readonly valid: boolean;
  readonly error?: string;
  readonly name?: string;
  readonly initialized?: boolean;
  readonly repoPath?: string;
  readonly baseBranch?: string;
  readonly chatId?: string;
  readonly hasOverrideConfig?: boolean;
  readonly overrideConfigError?: string;
  readonly defaults?: {
    readonly orchestrator: string;
    readonly subagent: string;
    readonly coder: string;
    readonly reviewer: string;
  };
  readonly taskCounts: Readonly<Record<string, number>>;
  readonly totalTasks: number;
  readonly activeTasks: readonly ActiveTaskStatus[];
  readonly invalidTasks: readonly InvalidFileStatus[];
}

export type DaemonStatusState = 'running' | 'stale' | 'stopped' | 'not_started';

export interface DaemonStatusView {
  readonly state: DaemonStatusState;
  readonly pid?: number;
  readonly lock?: DaemonLockRecord;
  readonly lockCorrupt?: boolean;
  readonly runtime?: DaemonRuntimeStatus;
  readonly runtimeCorrupt?: boolean;
}

export interface StatusReport {
  readonly specovoHome: string;
  readonly generatedAt: string;
  readonly homeExists: boolean;
  readonly feishuBot: {
    readonly valid: boolean;
    readonly configured: boolean;
    readonly error?: string;
    readonly appId?: string;
    readonly domain?: string;
    readonly globalAdminsCount: number;
  };
  readonly globalConfig: {
    readonly valid: boolean;
    readonly error?: string;
    readonly orchestrator?: string;
    readonly subagent?: string;
    readonly coder?: string;
    readonly reviewer?: string;
  };
  readonly projects: readonly ProjectStatus[];
  readonly daemon: DaemonStatusView;
}

export interface StatusOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly isAlive?: ProcessLivenessCheck;
}

function formatWorkflowRole(role: ResolvedWorkflowRoleConfig): string {
  return `${role.provider}/${role.model}${role.thinkingLevel ? ` (${role.thinkingLevel})` : ''}`;
}

function formatDevelopmentRole(role: ResolvedDevelopmentRoleConfig): string {
  const parts: string[] = [role.harness];
  if (role.model) {
    parts.push(role.model);
  }
  if (role.thinkingLevel) {
    parts.push(role.thinkingLevel);
  }
  return parts.join('/');
}

function hasRoleFields(role: Record<string, unknown> | undefined): boolean {
  return Boolean(role && Object.values(role).some((v) => v !== undefined));
}

function worktreeStatus(worktreePath: string | undefined): WorktreeStatus | undefined {
  if (worktreePath === undefined) {
    return undefined;
  }
  return { path: worktreePath, exists: fs.existsSync(worktreePath) };
}

function collectTaskFiles(store: SpecovoStore, projectId: string): string[] {
  const dir = store.paths.stateDir(projectId);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonc') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

function buildActiveTask(
  globalConfig: Config | undefined,
  projectOverrideConfig: Config | undefined,
  task: WorkflowState,
): ActiveTaskStatus {
  let coderSummary: string | undefined;
  let reviewerSummary: string | undefined;
  let coderSource: 'task' | 'project' | 'global' | undefined;
  let reviewerSource: 'task' | 'project' | 'global' | undefined;

  if (globalConfig) {
    try {
      const effective = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig,
        taskState: task,
      });
      coderSummary = formatDevelopmentRole(effective.development.coder);
      reviewerSummary = formatDevelopmentRole(effective.development.reviewer);
      coderSource = hasRoleFields(task.coder as Record<string, unknown> | undefined)
        ? 'task'
        : hasRoleFields(projectOverrideConfig?.development?.coder as Record<string, unknown> | undefined)
          ? 'project'
          : 'global';
      reviewerSource = hasRoleFields(task.reviewer as Record<string, unknown> | undefined)
        ? 'task'
        : hasRoleFields(
              (projectOverrideConfig?.development?.reviewer ??
                projectOverrideConfig?.development?.coder) as Record<string, unknown> | undefined,
            )
          ? 'project'
          : 'global';
    } catch {
      coderSummary = task.coder?.harness;
      reviewerSummary = task.reviewer?.harness;
    }
  }

  return {
    slug: task.slug,
    ...(task.title !== undefined ? { title: task.title } : {}),
    stage: task.stage,
    threadId: task.threadId,
    requesterId: task.requesterId,
    ...(coderSummary !== undefined ? { coder: coderSummary } : {}),
    ...(reviewerSummary !== undefined ? { reviewer: reviewerSummary } : {}),
    ...(coderSource !== undefined ? { coderSource } : {}),
    ...(reviewerSource !== undefined ? { reviewerSource } : {}),
    ...(task.specWorktreePath !== undefined ? { specWorktree: worktreeStatus(task.specWorktreePath)! } : {}),
    ...(task.codeWorktreePath !== undefined ? { codeWorktree: worktreeStatus(task.codeWorktreePath)! } : {}),
    ...(task.progressCardMessageId !== undefined
      ? { progressCardMessageId: task.progressCardMessageId }
      : {}),
    updatedAt: task.updatedAt,
  };
}

function collectProjectStatus(
  store: SpecovoStore,
  globalConfig: Config | undefined,
  projectId: string,
): ProjectStatus {
  let project;
  try {
    project = store.readProjectConfig(projectId);
  } catch (error) {
    return {
      id: projectId,
      valid: false,
      error: describeError(error),
      taskCounts: {},
      totalTasks: 0,
      activeTasks: [],
      invalidTasks: [],
    };
  }

  const hasOverrideConfig = store.hasProjectOverrideConfig(projectId);
  let projectOverrideConfig: Config | undefined;
  let overrideConfigError: string | undefined;
  if (hasOverrideConfig) {
    try {
      projectOverrideConfig = store.readProjectOverrideConfig(projectId);
    } catch (error) {
      overrideConfigError = describeError(error);
    }
  }

  let defaults: ProjectStatus['defaults'];
  if (globalConfig) {
    try {
      const effective = resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig,
      });
      defaults = {
        orchestrator: formatWorkflowRole(effective.workflow.orchestrator),
        subagent: formatWorkflowRole(effective.workflow.subagent),
        coder: formatDevelopmentRole(effective.development.coder),
        reviewer: formatDevelopmentRole(effective.development.reviewer),
      };
    } catch (error) {
      overrideConfigError = overrideConfigError ?? describeError(error);
    }
  }

  const taskCounts: Record<string, number> = {};
  const activeTasks: ActiveTaskStatus[] = [];
  const invalidTasks: InvalidFileStatus[] = [];
  let totalTasks = 0;
  for (const fileName of collectTaskFiles(store, projectId)) {
    const slug = fileName.slice(0, -'.jsonc'.length);
    try {
      assertSafeIdentifier(slug, 'slug');
      const task = store.readWorkflowState(projectId, slug);
      totalTasks += 1;
      taskCounts[task.stage] = (taskCounts[task.stage] ?? 0) + 1;
      if (isActiveChangeStage(task.stage)) {
        activeTasks.push(buildActiveTask(globalConfig, projectOverrideConfig, task));
      }
    } catch (error) {
      invalidTasks.push({ file: fileName, error: describeError(error) });
    }
  }

  return {
    id: project.id,
    valid: true,
    ...(project.name !== undefined ? { name: project.name } : {}),
    initialized: project.initialized,
    repoPath: project.repoPath,
    baseBranch: project.baseBranch,
    chatId: project.chatId,
    hasOverrideConfig,
    ...(overrideConfigError !== undefined ? { overrideConfigError } : {}),
    ...(defaults ? { defaults } : {}),
    taskCounts,
    totalTasks,
    activeTasks,
    invalidTasks,
  };
}

function listProjectDirNames(store: SpecovoStore): string[] {
  if (!fs.existsSync(store.paths.projectsDir)) {
    return [];
  }
  return fs
    .readdirSync(store.paths.projectsDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }
      try {
        assertSafeIdentifier(entry.name, 'projectId');
      } catch {
        return false;
      }
      return fs.existsSync(path.join(store.paths.projectsDir, entry.name, 'project.jsonc'));
    })
    .map((entry) => entry.name)
    .sort();
}

export function inspectDaemonState(
  specovoHome: string,
  isAlive: ProcessLivenessCheck = isProcessAlive,
): DaemonStatusView {
  const paths = resolveDaemonRuntimePaths(specovoHome);
  const lock = readDaemonLock(paths);
  const runtime = readDaemonStatus(paths);
  const runtimeFields =
    runtime === 'corrupt'
      ? { runtimeCorrupt: true }
      : runtime !== undefined
        ? { runtime }
        : {};

  if (lock === 'corrupt') {
    return { state: 'stale', lockCorrupt: true, ...runtimeFields };
  }
  if (lock !== undefined) {
    return {
      state: isAlive(lock.pid) ? 'running' : 'stale',
      pid: lock.pid,
      lock,
      ...runtimeFields,
    };
  }
  if (runtime !== undefined && runtime !== 'corrupt') {
    const crashed = runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping';
    return { state: crashed && isAlive(runtime.pid) ? 'running' : crashed ? 'stale' : 'stopped', pid: runtime.pid, runtime };
  }
  return { state: 'not_started', ...runtimeFields };
}

/**
 * `specovo status`: 100% offline snapshot built solely from local `.jsonc` / `.env`
 * files and daemon runtime files under `SPECOVO_HOME` (zero Feishu calls).
 */
export function collectStatus(options: StatusOptions = {}): StatusReport {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const specovoHome = resolveSpecovoHome(options.homeDir, env);
  const store = new SpecovoStore({ homeDir: specovoHome, env });
  const homeExists = fs.existsSync(specovoHome);

  let feishuConfig: FeishuConfig | undefined;
  let feishuError: string | undefined;
  let feishuConfigured = false;
  if (!homeExists) {
    feishuError = `${specovoHome} does not exist`;
  } else if (!fs.existsSync(store.paths.feishuConfigPath)) {
    feishuError = `${store.paths.feishuConfigPath} does not exist`;
  } else {
    try {
      feishuConfig = store.readFeishuConfig();
      feishuConfigured = isGlobalBotConfigured(feishuConfig, store.getEffectiveEnv());
    } catch (error) {
      feishuError = describeError(error);
    }
  }

  let globalConfig: Config | undefined;
  let globalEffective: ReturnType<typeof resolveEffectiveConfigFromLayers> | undefined;
  let globalError: string | undefined;
  if (!homeExists) {
    globalError = `${specovoHome} does not exist`;
  } else if (!fs.existsSync(store.paths.configPath)) {
    globalError = `${store.paths.configPath} does not exist`;
  } else {
    try {
      globalConfig = store.readGlobalConfig();
      globalEffective = resolveEffectiveConfigFromLayers({ globalConfig });
    } catch (error) {
      globalError = describeError(error);
    }
  }

  const projects = homeExists
    ? listProjectDirNames(store).map((projectId) => collectProjectStatus(store, globalConfig, projectId))
    : [];

  return {
    specovoHome,
    generatedAt: now().toISOString(),
    homeExists,
    feishuBot: {
      valid: feishuConfig !== undefined,
      configured: feishuConfigured,
      ...(feishuError !== undefined ? { error: feishuError } : {}),
      ...(feishuConfig?.appId ? { appId: feishuConfig.appId } : {}),
      ...(feishuConfig ? { domain: feishuConfig.domain ?? 'feishu' } : {}),
      globalAdminsCount: feishuConfig?.globalAdmins.length ?? 0,
    },
    globalConfig: {
      valid: globalConfig !== undefined,
      ...(globalError !== undefined ? { error: globalError } : {}),
      ...(globalEffective
        ? {
            orchestrator: formatWorkflowRole(globalEffective.workflow.orchestrator),
            subagent: formatWorkflowRole(globalEffective.workflow.subagent),
            coder: formatDevelopmentRole(globalEffective.development.coder),
            reviewer: formatDevelopmentRole(globalEffective.development.reviewer),
          }
        : {}),
    },
    projects,
    daemon: inspectDaemonState(specovoHome, options.isAlive),
  };
}

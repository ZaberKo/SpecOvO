import fs from 'node:fs';
import path from 'node:path';
import { assertSafeIdentifier, resolveSpecovoHome } from '../storage/paths.js';
import type { GlobalConfig, TaskStage, TaskState } from '../storage/schemas.js';
import { resolveSlotsFromConfigs, SpecovoStore } from '../storage/store.js';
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
export const TERMINAL_TASK_STAGES: ReadonlySet<TaskStage> = new Set<TaskStage>([
  'merged',
  'abandoned',
  'reverted',
]);

export function isActiveTaskStage(stage: TaskStage): boolean {
  return !TERMINAL_TASK_STAGES.has(stage);
}

export interface WorktreeStatus {
  readonly path: string;
  readonly exists: boolean;
}

export interface ActiveTaskStatus {
  readonly slug: string;
  readonly title?: string;
  readonly stage: TaskStage;
  readonly threadId: string;
  readonly requesterId: string;
  readonly coder?: string;
  readonly reviewer?: string;
  readonly coderSource?: 'task' | 'project';
  readonly reviewerSource?: 'task' | 'project';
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
  readonly defaults?: {
    readonly coder: string;
    readonly reviewer: string;
    readonly coderCli?: string;
    readonly reviewerCli?: string;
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
  readonly globalConfig: {
    readonly valid: boolean;
    readonly error?: string;
    readonly presets: readonly string[];
    readonly orchestrator?: string;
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
  globalConfig: GlobalConfig | undefined,
  project: Parameters<typeof resolveSlotsFromConfigs>[1],
  task: TaskState,
): ActiveTaskStatus {
  let slots: ReturnType<typeof resolveSlotsFromConfigs> | undefined;
  if (globalConfig) {
    try {
      slots = resolveSlotsFromConfigs(globalConfig, project, task);
    } catch {
      slots = undefined;
    }
  }
  return {
    slug: task.slug,
    ...(task.title !== undefined ? { title: task.title } : {}),
    stage: task.stage,
    threadId: task.threadId,
    requesterId: task.requesterId,
    coder: slots?.coder.key ?? task.coder ?? project.defaults.coder,
    reviewer: slots?.reviewer.key ?? task.reviewer ?? project.defaults.reviewer,
    ...(slots ? { coderSource: slots.coder.source, reviewerSource: slots.reviewer.source } : {}),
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
  globalConfig: GlobalConfig | undefined,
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

  const taskCounts: Record<string, number> = {};
  const activeTasks: ActiveTaskStatus[] = [];
  const invalidTasks: InvalidFileStatus[] = [];
  let totalTasks = 0;
  for (const fileName of collectTaskFiles(store, projectId)) {
    const slug = fileName.slice(0, -'.jsonc'.length);
    try {
      assertSafeIdentifier(slug, 'slug');
      const task = store.readTaskState(projectId, slug);
      totalTasks += 1;
      taskCounts[task.stage] = (taskCounts[task.stage] ?? 0) + 1;
      if (isActiveTaskStage(task.stage)) {
        activeTasks.push(buildActiveTask(globalConfig, project, task));
      }
    } catch (error) {
      invalidTasks.push({ file: fileName, error: describeError(error) });
    }
  }

  const coderPreset = globalConfig?.agents[project.defaults.coder];
  const reviewerPreset = globalConfig?.agents[project.defaults.reviewer];
  return {
    id: project.id,
    valid: true,
    ...(project.name !== undefined ? { name: project.name } : {}),
    initialized: project.initialized,
    repoPath: project.repoPath,
    baseBranch: project.baseBranch,
    chatId: project.chatId,
    defaults: {
      coder: project.defaults.coder,
      reviewer: project.defaults.reviewer,
      ...(coderPreset ? { coderCli: coderPreset.cli } : {}),
      ...(reviewerPreset ? { reviewerCli: reviewerPreset.cli } : {}),
    },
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
 * `specovo status`: 100% offline snapshot built solely from local `.jsonc`
 * files and daemon runtime files under `SPECOVO_HOME` (zero Feishu calls).
 */
export function collectStatus(options: StatusOptions = {}): StatusReport {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const specovoHome = resolveSpecovoHome(options.homeDir, env);
  const store = new SpecovoStore({ homeDir: specovoHome, env });
  const homeExists = fs.existsSync(specovoHome);

  let globalConfig: GlobalConfig | undefined;
  let globalError: string | undefined;
  if (!homeExists) {
    globalError = `${specovoHome} does not exist`;
  } else if (!fs.existsSync(store.paths.configPath)) {
    globalError = `${store.paths.configPath} does not exist`;
  } else {
    try {
      globalConfig = store.readGlobalConfig();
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
    globalConfig: {
      valid: globalConfig !== undefined,
      ...(globalError !== undefined ? { error: globalError } : {}),
      presets: globalConfig ? Object.keys(globalConfig.agents).sort() : [],
      ...(globalConfig
        ? { orchestrator: `${globalConfig.orchestrator.provider}/${globalConfig.orchestrator.model}` }
        : {}),
    },
    projects,
    daemon: inspectDaemonState(specovoHome, options.isAlive),
  };
}

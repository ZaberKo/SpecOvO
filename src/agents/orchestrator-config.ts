import fsSync from 'node:fs';
import {
  SpecovoStore,
  TERMINAL_TASK_STAGES,
  parseDotEnv,
  resolveEffectiveConfigFromLayers,
  type Config,
  type DevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type RuntimeDevelopmentOverrides,
  type WorkflowState,
} from '../storage/index.js';
import type { GlobalAgentConfig } from './types.js';

export type TaskDevelopmentOverrideRecorder = (input: {
  readonly projectId: string;
  readonly threadId: string;
  readonly changeSlug?: string;
  readonly coder?: DevelopmentRoleConfig;
  readonly reviewer?: DevelopmentRoleConfig;
}) => void | Promise<void>;

export function hasNonEmptyDevelopmentRoleOverride(
  role: DevelopmentRoleConfig | undefined,
): role is DevelopmentRoleConfig {
  return Boolean(
    role &&
      (role.harness !== undefined ||
        role.model !== undefined ||
        role.thinkingLevel !== undefined ||
        role.permission !== undefined ||
        role.args !== undefined),
  );
}

export function mergeRuntimeDevelopmentOverrides(
  base: RuntimeDevelopmentOverrides | undefined,
  incoming: RuntimeDevelopmentOverrides | undefined,
): RuntimeDevelopmentOverrides | undefined {
  if (!base && !incoming) {
    return undefined;
  }
  const coder =
    base?.coder || incoming?.coder
      ? { ...(base?.coder ?? {}), ...(incoming?.coder ?? {}) }
      : undefined;
  const reviewer =
    base?.reviewer || incoming?.reviewer
      ? { ...(base?.reviewer ?? {}), ...(incoming?.reviewer ?? {}) }
      : undefined;
  if (!coder && !reviewer) {
    return undefined;
  }
  return {
    ...(coder ? { coder } : {}),
    ...(reviewer ? { reviewer } : {}),
  };
}

export interface OrchestratorConfigResolverOptions {
  readonly specovoHome: string;
  readonly globalConfig: GlobalAgentConfig | (() => GlobalAgentConfig);
  readonly projectOverrideConfig?: (projectId: string) => Config | undefined;
  readonly taskDevelopmentOverrides?: (
    projectId: string,
    changeSlug: string,
  ) => Pick<WorkflowState, 'coder' | 'reviewer'> | undefined;
  readonly now?: () => number;
}

/**
 * Per-thread 4-layer configuration resolver, stat-gated `.env` secret reader, and runtime
 * development override recorder backed by a single cached `SpecovoStore` instance.
 */
export class OrchestratorConfigResolver {
  public readonly store: SpecovoStore;
  private readonly options: OrchestratorConfigResolverOptions;
  private readonly nowFn: () => number;
  private readonly threadDevelopmentOverrides = new Map<string, RuntimeDevelopmentOverrides>();
  private cachedDotEnvMtimeMs = -1;
  private cachedDotEnvSize = -1;
  private cachedDotEnvEntries: Record<string, string> = {};

  public constructor(options: OrchestratorConfigResolverOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.store = new SpecovoStore({ homeDir: options.specovoHome });
  }

  public getGlobalConfig(): GlobalAgentConfig {
    return typeof this.options.globalConfig === 'function'
      ? this.options.globalConfig()
      : this.options.globalConfig;
  }

  /**
   * Stat-gated `.env` lookup (`process.env > .env`) avoiding redundant `readFileSync` on
   * hot model/stream callbacks when `~/.specovo/.env` has not changed on disk.
   */
  public resolveEffectiveEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const dotEnvPath = this.store.paths.dotEnvPath;
    try {
      const stat = fsSync.statSync(dotEnvPath);
      if (stat.mtimeMs !== this.cachedDotEnvMtimeMs || stat.size !== this.cachedDotEnvSize) {
        this.cachedDotEnvEntries = parseDotEnv(fsSync.readFileSync(dotEnvPath, 'utf8'));
        this.cachedDotEnvMtimeMs = stat.mtimeMs;
        this.cachedDotEnvSize = stat.size;
      }
    } catch {
      this.cachedDotEnvMtimeMs = -1;
      this.cachedDotEnvSize = -1;
      this.cachedDotEnvEntries = {};
    }

    const merged: NodeJS.ProcessEnv = { ...this.cachedDotEnvEntries };
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined && value !== '') {
        merged[key] = value;
      } else if (!(key in this.cachedDotEnvEntries)) {
        merged[key] = value;
      }
    }
    return merged;
  }

  public readProjectOverrideConfig(projectId: string): Config | undefined {
    if (this.options.projectOverrideConfig) {
      return this.options.projectOverrideConfig(projectId);
    }
    try {
      const overridePath = this.store.paths.projectOverrideConfigPath(projectId);
      if (fsSync.existsSync(overridePath)) {
        return this.store.readProjectOverrideConfig(projectId);
      }
    } catch {
      // Optional when standalone tests omit projects/<id>/config.jsonc.
    }
    return undefined;
  }

  public readTaskDevelopmentOverrides(
    projectId: string,
    changeSlug?: string,
  ): Pick<WorkflowState, 'coder' | 'reviewer'> | undefined {
    if (!changeSlug) {
      return undefined;
    }
    if (this.options.taskDevelopmentOverrides) {
      return this.options.taskDevelopmentOverrides(projectId, changeSlug);
    }
    try {
      const statePath = this.store.paths.workflowStatePath(projectId, changeSlug);
      if (fsSync.existsSync(statePath)) {
        const task = this.store.readWorkflowState(projectId, changeSlug);
        return {
          ...(task.coder ? { coder: task.coder } : {}),
          ...(task.reviewer ? { reviewer: task.reviewer } : {}),
        };
      }
    } catch {
      // Optional when standalone tests omit state/<slug>.jsonc.
    }
    return undefined;
  }

  public isWorkflowTerminalOnDisk(projectId: string, changeSlug?: string): boolean {
    if (!changeSlug) {
      return false;
    }
    try {
      const statePath = this.store.paths.workflowStatePath(projectId, changeSlug);
      if (!fsSync.existsSync(statePath)) {
        return false;
      }
      const task = this.store.readWorkflowState(projectId, changeSlug);
      return (TERMINAL_TASK_STAGES as readonly string[]).includes(task.stage);
    } catch {
      return false;
    }
  }

  public getThreadOverrides(sessionKey: string): RuntimeDevelopmentOverrides | undefined {
    return this.threadDevelopmentOverrides.get(sessionKey);
  }

  public clearThreadOverrides(sessionKey: string): void {
    this.threadDevelopmentOverrides.delete(sessionKey);
  }

  public resolveForThread(
    sessionKey: string,
    projectId: string,
    changeSlug?: string,
    extraOverrides?: RuntimeDevelopmentOverrides,
  ): ResolvedEffectiveConfig {
    const globalConfig = this.getGlobalConfig();
    const projectOverrideConfig = this.readProjectOverrideConfig(projectId);
    const taskState = this.readTaskDevelopmentOverrides(projectId, changeSlug);
    const threadOverrides = this.threadDevelopmentOverrides.get(sessionKey);
    const runtimeOverrides = mergeRuntimeDevelopmentOverrides(threadOverrides, extraOverrides);

    return resolveEffectiveConfigFromLayers({
      globalConfig,
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      ...(taskState ? { taskState } : {}),
      ...(runtimeOverrides ? { runtimeOverrides } : {}),
    });
  }

  public async persistThreadDevelopmentOverrides(input: {
    readonly sessionKey: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly coder?: DevelopmentRoleConfig;
    readonly reviewer?: DevelopmentRoleConfig;
    readonly recorder?: TaskDevelopmentOverrideRecorder;
  }): Promise<RuntimeDevelopmentOverrides | undefined> {
    const cleanCoder = hasNonEmptyDevelopmentRoleOverride(input.coder) ? input.coder : undefined;
    const cleanReviewer = hasNonEmptyDevelopmentRoleOverride(input.reviewer)
      ? input.reviewer
      : undefined;
    if (!cleanCoder && !cleanReviewer) {
      return undefined;
    }

    const merged = mergeRuntimeDevelopmentOverrides(
      this.threadDevelopmentOverrides.get(input.sessionKey),
      {
        ...(cleanCoder ? { coder: cleanCoder } : {}),
        ...(cleanReviewer ? { reviewer: cleanReviewer } : {}),
      },
    );
    if (merged) {
      this.threadDevelopmentOverrides.set(input.sessionKey, merged);
    }

    if (input.recorder) {
      await input.recorder({
        projectId: input.projectId,
        threadId: input.threadId,
        ...(input.changeSlug ? { changeSlug: input.changeSlug } : {}),
        ...(merged?.coder ? { coder: merged.coder } : {}),
        ...(merged?.reviewer ? { reviewer: merged.reviewer } : {}),
      });
    } else if (input.changeSlug) {
      try {
        const statePath = this.store.paths.workflowStatePath(input.projectId, input.changeSlug);
        if (fsSync.existsSync(statePath)) {
          this.store.updateWorkflowState(input.projectId, input.changeSlug, (current) => ({
            ...current,
            ...(merged?.coder ? { coder: { ...(current.coder ?? {}), ...merged.coder } } : {}),
            ...(merged?.reviewer
              ? { reviewer: { ...(current.reviewer ?? {}), ...merged.reviewer } }
              : {}),
            updatedAt: new Date(this.nowFn()).toISOString(),
          }));
        }
      } catch {
        // Non-fatal in standalone unit tests without state/<slug>.jsonc.
      }
    }
    return merged;
  }
}

import fsSync from 'node:fs';
import path from 'node:path';
import {
  GLOBAL_SPECOVO_HERDR_SESSION,
  TaskHerdrSessionController,
  type ThreadOrchestratorManager,
} from '../agents/index.js';
import type { SingleWorktreeManager } from '../execution/index.js';
import {
  assertSafeIdentifier,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import type { WorkflowLogger } from './types.js';

export interface HerdrLifecycleDeps {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly useHerdrSupervisor: boolean;
  readonly herdrSessionName?: string;
  readonly logger: WorkflowLogger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Supervises per-workflow `TaskHerdrSessionController` instances (`herdr --session specovo`),
 * refreshing `herdrIdleTimeoutMinutes` on wake and tearing down panes/sessions on workflow closeout
 * or engine disposal.
 */
export class HerdrLifecycleManager {
  private readonly deps: HerdrLifecycleDeps;
  private readonly taskHerdrControllers = new Map<string, TaskHerdrSessionController>();

  public constructor(deps: HerdrLifecycleDeps) {
    this.deps = deps;
  }

  private taskKey(projectId: string, slug: string): string {
    return `${projectId}/${slug}`;
  }

  public async ensureHerdrControllerIfActive(
    projectId: string,
    slug: string,
  ): Promise<TaskHerdrSessionController | undefined> {
    if (!this.deps.useHerdrSupervisor) {
      return undefined;
    }
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    const task = this.deps.store.getWorkflowState(projectId, slug);
    if (
      !task ||
      (task.stage !== 'coding' &&
        task.stage !== 'verifying' &&
        task.stage !== 'outcome_review')
    ) {
      return undefined;
    }
    const project = this.deps.store.readProjectConfig(projectId);
    return this.ensureTaskHerdrController(project, task);
  }

  public async ensureTaskHerdrController(
    project: ProjectConfig,
    task: WorkflowState,
  ): Promise<TaskHerdrSessionController | undefined> {
    if (!this.deps.useHerdrSupervisor) {
      return undefined;
    }
    const effective = this.deps.store.resolveEffectiveConfig(project.name, task.slug);
    const herdrIdleTimeoutMinutes = effective.development.herdrIdleTimeoutMinutes;
    const key = this.taskKey(project.name, task.slug);
    const existing = this.taskHerdrControllers.get(key);
    if (existing) {
      existing.setIdleTimeoutMinutes(herdrIdleTimeoutMinutes);
      await existing.ensureStarted();
      this.deps.orchestrator.attachTaskHerdrController(project.name, task.threadId, existing);
      return existing;
    }
    const worktreePath = this.deps.worktreeManager.getWorktreePath(project.name, task.slug);
    const controller = new TaskHerdrSessionController({
      specovoHome: this.deps.store.homeDir,
      project,
      task,
      ...(this.deps.herdrSessionName ? { sessionName: this.deps.herdrSessionName } : {}),
      worktreePath,
      artifactsDirPath: this.deps.worktreeManager.getArtifactsPath(project.name, task.slug),
      skillsDirPath: this.deps.store.paths.developmentSkillsDir,
      herdrIdleTimeoutMinutes,
    });
    await controller.ensureStarted();
    this.taskHerdrControllers.set(key, controller);
    this.deps.orchestrator.attachTaskHerdrController(project.name, task.threadId, controller);
    return controller;
  }

  public getExistingControllerWithRefreshedTimeout(
    projectId: string,
    slug: string,
  ): TaskHerdrSessionController | undefined {
    const controller = this.taskHerdrControllers.get(this.taskKey(projectId, slug));
    if (controller) {
      const effective = this.deps.store.resolveEffectiveConfig(projectId, slug);
      controller.setIdleTimeoutMinutes(effective.development.herdrIdleTimeoutMinutes);
    }
    return controller;
  }

  public async stopTaskHerdrController(
    projectId: string,
    slug: string,
    threadId?: string,
  ): Promise<void> {
    const key = this.taskKey(projectId, slug);
    const existing = this.taskHerdrControllers.get(key);
    if (existing) {
      this.taskHerdrControllers.delete(key);
      try {
        await existing.dispose();
      } catch (error) {
        this.deps.logger.warn('Failed to stop task Herdr controller cleanly', {
          projectId,
          slug,
          error: errorMessage(error),
        });
      }
    }
    if (threadId) {
      this.deps.orchestrator.attachTaskHerdrController(projectId, threadId, undefined);
    }
  }

  public async disposeAll(): Promise<void> {
    const controllers = [...this.taskHerdrControllers.values()];
    this.taskHerdrControllers.clear();
    for (const ctrl of controllers) {
      ctrl.detach();
    }
    if (this.deps.useHerdrSupervisor) {
      const targetSessionName =
        this.deps.herdrSessionName?.trim() || GLOBAL_SPECOVO_HERDR_SESSION;
      const managedConfigPath = path.join(
        this.deps.store.homeDir,
        'run',
        'herdr',
        targetSessionName,
        'herdr.toml',
      );
      if (controllers.length > 0 || fsSync.existsSync(managedConfigPath)) {
        await TaskHerdrSessionController.stopGlobalSession(targetSessionName).catch(
          () => undefined,
        );
      }
    }
  }
}

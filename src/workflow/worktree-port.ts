import type {
  PreSyncSpecGuardReport,
  ProvisionedProjectWorkspace,
  WorktreeLifecyclePort,
} from '../agents/index.js';
import {
  checkPreSyncSpecImmutability,
  getRefSha,
  type DualWorktreeManager,
} from '../execution/index.js';
import type { SpecovoStore } from '../storage/index.js';

export type InitialWorkspaceProvisioner = (
  projectId: string,
) => Promise<ProvisionedProjectWorkspace>;

/**
 * Adapter exposing `DualWorktreeManager` + local `.jsonc` state to the `Orchestrator`
 * and `spec-apply` `Subagent` through the agents-layer `WorktreeLifecyclePort` contract.
 *
 * `provisionInitialWorkspace` is late-bound by `ProjectOnboardingWorkflow` so the
 * `Orchestrator` can be constructed before the onboarding workflow exists.
 */
export class WorkflowWorktreePort implements WorktreeLifecyclePort {
  private readonly store: SpecovoStore;
  private readonly worktreeManager: DualWorktreeManager;
  private initialWorkspaceProvisioner?: InitialWorkspaceProvisioner;
  private readonly rollbackLog: Array<{ projectId: string; slug: string }> = [];

  public constructor(options: { store: SpecovoStore; worktreeManager: DualWorktreeManager }) {
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
  }

  public setInitialWorkspaceProvisioner(provisioner: InitialWorkspaceProvisioner | undefined): void {
    this.initialWorkspaceProvisioner = provisioner;
  }

  public getRollbackLog(): ReadonlyArray<{ projectId: string; slug: string }> {
    return this.rollbackLog;
  }

  public async rollbackCodeWorktree(projectId: string, changeSlug: string): Promise<void> {
    const project = this.store.readProjectConfig(projectId);
    await this.worktreeManager.rollbackCodeWorktree({ project, slug: changeSlug });
    this.rollbackLog.push({ projectId, slug: changeSlug });
  }

  public async verifyBaselineSpecImmutable(
    projectId: string,
    changeSlug: string,
    specWorktreePath: string,
  ): Promise<PreSyncSpecGuardReport> {
    const project = this.store.readProjectConfig(projectId);
    const headSha = await getRefSha(specWorktreePath, 'HEAD');
    const result = await checkPreSyncSpecImmutability({
      specWorktreePath,
      baseBranch: project.baseBranch,
      ...(headSha ? { approvedGate1CommitSha: headSha } : {}),
      slug: changeSlug,
      restoreOnViolation: true,
    });
    return {
      clean: result.clean,
      violatedPaths: result.violatedPaths,
      restoredPaths: result.restoredPaths,
    };
  }

  public async isTargetRepoEmpty(repoPath: string): Promise<boolean> {
    return this.worktreeManager.isTargetRepoEmpty(repoPath);
  }

  public async provisionInitialWorkspace(projectId: string): Promise<ProvisionedProjectWorkspace> {
    if (this.initialWorkspaceProvisioner) {
      return this.initialWorkspaceProvisioner(projectId);
    }
    const project = this.store.readProjectConfig(projectId);
    const specRepoPath = await this.worktreeManager.ensureSpecRepo(project);
    return { specRepoPath };
  }
}

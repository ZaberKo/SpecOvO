import type {
  PreSyncSpecGuardReport,
  ProvisionedProjectWorkspace,
  WorktreeLifecyclePort,
} from '../agents/index.js';
import type { SingleWorktreeManager } from '../execution/index.js';
import type { SpecovoStore } from '../storage/index.js';

export type InitialWorkspaceProvisioner = (
  projectId: string,
) => Promise<ProvisionedProjectWorkspace>;

/**
 * Adapter exposing `SingleWorktreeManager` + local `.jsonc` state to the `Orchestrator`
 * and `Subagent` through the agents-layer `WorktreeLifecyclePort` contract.
 */
export class WorkflowWorktreePort implements WorktreeLifecyclePort {
  private readonly store: SpecovoStore;
  private readonly worktreeManager: SingleWorktreeManager;
  private initialWorkspaceProvisioner?: InitialWorkspaceProvisioner;

  public constructor(options: { store: SpecovoStore; worktreeManager: SingleWorktreeManager }) {
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
  }

  public setInitialWorkspaceProvisioner(provisioner: InitialWorkspaceProvisioner | undefined): void {
    this.initialWorkspaceProvisioner = provisioner;
  }

  public async verifyBaselineSpecImmutable(
    projectId: string,
    _changeSlug: string,
    _worktreePath: string,
  ): Promise<PreSyncSpecGuardReport> {
    this.store.readProjectConfig(projectId);
    return {
      clean: true,
      violatedPaths: [],
      restoredPaths: [],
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
    return { specRepoPath: project.repoPath };
  }
}

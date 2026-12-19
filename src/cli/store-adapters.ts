import type { SpecovoStore } from '../storage/store.js';
import type { FeishuProjectBinding, FeishuProjectStoreAdapter } from '../feishu/types.js';

/**
 * Adapts `SpecovoStore` into the decoupled `FeishuProjectStoreAdapter` consumed by
 * `MultiProjectFeishuGateway`, its role synchronizer, and its thread router.
 * Invalid `project.jsonc` files are skipped from listings (fail-closed: such a
 * project never gets a live `WSClient`) instead of breaking healthy projects.
 */
export function createFeishuStoreAdapter(
  store: SpecovoStore,
  onInvalidProject?: (projectId: string, error: unknown) => void,
): FeishuProjectStoreAdapter {
  return {
    getProject(projectId: string): FeishuProjectBinding | undefined {
      return store.getProject(projectId);
    },
    listProjects(): FeishuProjectBinding[] {
      const projects: FeishuProjectBinding[] = [];
      for (const projectId of store.listProjectIds()) {
        try {
          projects.push(store.readProjectConfig(projectId));
        } catch (error) {
          onInvalidProject?.(projectId, error);
        }
      }
      return projects;
    },
    updateProjectRoles(projectId, roles) {
      return store.updateProjectRoles(projectId, roles);
    },
    appendChatLog(projectId, entry) {
      return store.appendChatLog(projectId, entry);
    },
  };
}

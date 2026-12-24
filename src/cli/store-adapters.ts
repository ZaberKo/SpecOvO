import type { SpecovoStore } from '../storage/store.js';
import type { FeishuBotConfig, FeishuProjectBinding, FeishuProjectStoreAdapter } from '../feishu/types.js';

/**
 * Adapts `SpecovoStore` into the decoupled `FeishuProjectStoreAdapter` consumed by
 * `GlobalFeishuGateway` (`MultiProjectFeishuGateway`), its role synchronizer, and its
 * thread router (including `globalAdmins`-authorized in-chat project registration).
 * Invalid `project.jsonc` files are skipped from listings (fail-closed) instead of
 * breaking healthy project groups.
 */
export function createFeishuStoreAdapter(
  store: SpecovoStore,
  onInvalidProject?: (projectId: string, error: unknown) => void,
): FeishuProjectStoreAdapter {
  const listValidProjects = (): FeishuProjectBinding[] => {
    const projects: FeishuProjectBinding[] = [];
    for (const projectId of store.listProjectIds()) {
      try {
        projects.push(store.readProjectConfig(projectId));
      } catch (error) {
        onInvalidProject?.(projectId, error);
      }
    }
    return projects;
  };

  return {
    homeDir: store.homeDir,
    paths: store.paths,
    readFeishuConfig(): FeishuBotConfig {
      return store.readFeishuConfig();
    },
    writeFeishuConfig(config: FeishuBotConfig): FeishuBotConfig {
      return store.writeFeishuConfig(config);
    },
    getEffectiveEnv(): NodeJS.ProcessEnv {
      return store.getEffectiveEnv();
    },
    getProject(projectId: string): FeishuProjectBinding | undefined {
      return store.getProject(projectId);
    },
    findProjectByChatId(chatId: string): FeishuProjectBinding | undefined {
      const trimmed = chatId.trim();
      if (!trimmed) {
        return undefined;
      }
      return listValidProjects().find((project) => project.chatId.trim() === trimmed);
    },
    listProjects(): FeishuProjectBinding[] {
      return listValidProjects();
    },
    writeProjectConfig(project: FeishuProjectBinding): FeishuProjectBinding {
      return store.writeProjectConfig(project);
    },
    updateProjectRoles(projectId, roles) {
      return store.updateProjectRoles(projectId, roles);
    },
  };
}

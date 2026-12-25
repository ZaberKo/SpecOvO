import fs from 'node:fs';
import path from 'node:path';
import type {
  FeishuBotConfig,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
} from '../feishu/types.js';
import { encodeDurableSessionKey } from '../storage/paths.js';
import type { SpecovoStore } from '../storage/store.js';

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
  const listValidProjects = (): FeishuProjectBinding[] =>
    store.listValidProjects(onInvalidProject);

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
    hasPersistedThread(query): boolean {
      try {
        if (query.scope === 'project') {
          const projectId = query.projectId.trim();
          const threadId = query.threadId.trim();
          if (!projectId || !threadId) {
            return false;
          }
          return fs.existsSync(
            path.join(store.paths.threadDurableDir(projectId, threadId), 'main.jsonl'),
          );
        }
        const chatId = query.chatId.trim();
        const threadId = query.threadId.trim();
        if (!chatId || !threadId) {
          return false;
        }
        const encodedKey = encodeDurableSessionKey(
          `${chatId}:${threadId}`,
          'unboundThreadKey',
        );
        return fs.existsSync(
          path.join(store.paths.unboundDurableDir(encodedKey), 'main.jsonl'),
        );
      } catch {
        return false;
      }
    },
    updateProjectRoles(projectId, roles) {
      return store.updateProjectRoles(projectId, roles);
    },
  };
}

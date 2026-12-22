import { SpecovoStore } from "../../storage/index.js";
import type {
  BitableConfig,
  BitableFeishuConfig,
  BitableProjectConfig,
  BitableStateStore,
  BitableTaskState,
} from "./types.js";

/**
 * Adapts a `SpecovoStore` instance from `src/storage` into `BitableStateStore`,
 * strictly isolating `feishu.jsonc` / `projects/<id>/project.jsonc` binding writes
 * from `config.jsonc` / `projects/<id>/config.jsonc` runtime configuration writes.
 */
export function createBitableStoreAdapter(store: SpecovoStore): BitableStateStore {
  return {
    get specovoHome(): string {
      return store.homeDir;
    },
    readFeishuConfig(): BitableFeishuConfig {
      return store.readFeishuConfig();
    },
    writeFeishuConfig(config: BitableFeishuConfig): void {
      store.writeFeishuConfig(config);
    },
    readGlobalConfig(): BitableConfig {
      return store.readGlobalConfig();
    },
    writeGlobalConfig(config: BitableConfig): void {
      store.writeGlobalConfig(config);
    },
    readProjectOverrideConfig(projectId: string): BitableConfig | undefined {
      return store.readProjectOverrideConfig(projectId);
    },
    writeProjectOverrideConfig(
      projectId: string,
      config: BitableConfig,
    ): void {
      store.writeProjectOverrideConfig(projectId, config);
    },
    listProjectIds(): string[] {
      return store.listProjectIds();
    },
    readProjectConfig(projectId: string): BitableProjectConfig {
      return store.readProjectConfig(projectId);
    },
    writeProjectConfig(
      projectId: string,
      config: BitableProjectConfig,
    ): void {
      if (config.id !== projectId) {
        throw new Error(
          `Project ID mismatch: cannot write id "${config.id}" to project "${projectId}"`,
        );
      }
      store.writeProjectConfig(projectId, config);
    },
    listTaskSlugs(projectId: string): string[] {
      return store.listTaskSlugs(projectId);
    },
    readTaskState(projectId: string, slug: string): BitableTaskState {
      return store.readTaskState(projectId, slug);
    },
    writeTaskState(
      projectId: string,
      slug: string,
      task: BitableTaskState,
    ): void {
      if (task.projectId !== projectId || task.slug !== slug) {
        throw new Error(
          `Task identity mismatch: cannot write "${task.projectId}/${task.slug}" to "${projectId}/${slug}"`,
        );
      }
      store.writeTaskState(projectId, slug, task);
    },
  };
}

/**
 * Accepts either a `SpecovoStore` directly or a custom `BitableStateStore`.
 */
export function normalizeBitableStore(
  input: SpecovoStore | BitableStateStore,
): BitableStateStore {
  if (input instanceof SpecovoStore) {
    return createBitableStoreAdapter(input);
  }
  return input;
}

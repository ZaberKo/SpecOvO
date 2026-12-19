import { SpecovoStore } from "../../storage/index.js";
import type {
  BitableGlobalConfig,
  BitableProjectConfig,
  BitableStateStore,
  BitableTaskState,
} from "./types.js";

/**
 * Adapts a `SpecovoStore` instance from `src/storage` into `BitableStateStore`.
 */
export function createBitableStoreAdapter(store: SpecovoStore): BitableStateStore {
  return {
    get specovoHome(): string {
      return store.homeDir;
    },
    readGlobalConfig(): BitableGlobalConfig {
      return store.readGlobalConfig();
    },
    writeGlobalConfig(config: BitableGlobalConfig): void {
      store.writeGlobalConfig(config);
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
      store.writeProjectConfig(config);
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
      store.writeTaskState(task);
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

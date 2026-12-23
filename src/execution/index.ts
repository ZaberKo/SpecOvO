export * from './types.js';
export * from './security.js';
export * from './git.js';
export * from './auth-guard.js';
export * from './worktree-manager.js';
export * from './bwrap-sandbox.js';
export * from './merger.js';

import type { PreSyncGuardResult } from './types.js';

/**
 * @deprecated Pre-sync `spec/` Git-diff guard is retired. Kept temporarily as a no-op
 * until Phase 4 removes legacy imports in `src/agents` and `src/workflow`.
 */
export async function checkPreSyncSpecImmutability(_options?: unknown): Promise<PreSyncGuardResult> {
  return { clean: true, violatedPaths: [], restoredPaths: [] };
}

/**
 * @deprecated Pre-sync locked-commit guard is retired. Kept temporarily as a no-op
 * until Phase 4 removes legacy imports in `src/agents`.
 */
export async function checkLockedCommitSpecImmutability(_options?: unknown): Promise<PreSyncGuardResult> {
  return { clean: true, violatedPaths: [], restoredPaths: [] };
}

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assertPathWithinBoundary } from './paths.js';

export const DEFAULT_PROJECT_SCRATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneProjectScratchOptions {
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export interface PruneProjectScratchResult {
  readonly prunedFiles: number;
  readonly prunedDirs: number;
}

/**
 * Ensures a project temporary scratch directory (`projects/<project>/artifacts/tmp/`, mode `0700`)
 * exists on disk.
 */
export function ensureProjectScratchTmpDirAtPath(scratchDir: string): string {
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(scratchDir, 0o700);
  } catch {
    // Ignore chmod failure on restricted filesystems.
  }
  return scratchDir;
}

/**
 * Prunes entries older than `maxAgeMs` (default 24 hours) inside the given `scratchDirs`
 * without following symlinks and without touching sibling workflow artifact directories
 * or recent `< 24h` scratch files.
 */
export async function pruneStaleProjectScratchDirs(
  scratchDirs: Iterable<string>,
  options: PruneProjectScratchOptions = {},
): Promise<PruneProjectScratchResult> {
  const maxAgeMs =
    options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
      ? options.maxAgeMs
      : DEFAULT_PROJECT_SCRATCH_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  let prunedFiles = 0;
  let prunedDirs = 0;

  const pruneDirectoryChildren = async (
    rootScratchDir: string,
    currentDir: string,
  ): Promise<number> => {
    assertPathWithinBoundary(rootScratchDir, currentDir, true);
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      return 0;
    }

    let removedHere = 0;
    for (const entry of entries) {
      const childPath = assertPathWithinBoundary(
        rootScratchDir,
        path.join(currentDir, entry.name),
      );
      let entryStat: fs.Stats;
      try {
        entryStat = await fsp.lstat(childPath);
      } catch {
        continue;
      }
      const isStale = nowMs - entryStat.mtimeMs > maxAgeMs;

      if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
        const removedNested = await pruneDirectoryChildren(rootScratchDir, childPath);
        removedHere += removedNested;
        if (isStale || removedNested > 0) {
          try {
            const remaining = await fsp.readdir(childPath);
            if (remaining.length === 0) {
              await fsp.rmdir(childPath);
              prunedDirs += 1;
              removedHere += 1;
            }
          } catch {
            // Ignore concurrent removal or non-empty race.
          }
        }
        continue;
      }

      if (isStale) {
        try {
          await fsp.unlink(childPath);
          prunedFiles += 1;
          removedHere += 1;
        } catch {
          // Ignore concurrent unlink race.
        }
      }
    }
    return removedHere;
  };

  for (const scratchDir of scratchDirs) {
    ensureProjectScratchTmpDirAtPath(scratchDir);
    await pruneDirectoryChildren(scratchDir, scratchDir);
  }

  return { prunedFiles, prunedDirs };
}

import fs from 'node:fs';

export interface ProjectArtifactsDirs {
  readonly artifactsDir: string;
  readonly attachmentsDir: string;
  readonly tmpDir: string;
}

function ensureDir0700(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore chmod failure on restricted filesystems.
  }
  return dirPath;
}

/**
 * Ensures a project temporary scratch directory (`projects/<project>/artifacts/tmp/`, mode `0700`)
 * exists on disk without deleting any existing files.
 */
export function ensureProjectScratchTmpDirAtPath(scratchDir: string): string {
  return ensureDir0700(scratchDir);
}

/**
 * Ensures the unified non-Git project artifacts root (`projects/<project>/artifacts/`) along with
 * its `attachments/` and `tmp/` subdirectories exist with `0700` permissions without ever pruning
 * or deleting files.
 */
export function ensureProjectArtifactsDirsAtPaths(
  dirs: ProjectArtifactsDirs,
): ProjectArtifactsDirs {
  ensureDir0700(dirs.artifactsDir);
  ensureDir0700(dirs.attachmentsDir);
  ensureDir0700(dirs.tmpDir);
  return dirs;
}

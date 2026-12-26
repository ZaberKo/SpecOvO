import fs from 'node:fs';
import path from 'node:path';
import type { SpecovoStore } from '../storage/index.js';
import type { WorkflowLogger } from './types.js';

export const DEFAULT_GIT_GRAPH_WATCH_DEBOUNCE_MS = 1_500;
const MAX_REF_SUBDIR_DEPTH = 4;
const MAX_WATCHERS_PER_PROJECT = 64;

export interface ProjectGitGraphWatcherOptions {
  readonly store: SpecovoStore;
  readonly syncProjectGitGraphData: (projectId: string) => Promise<unknown>;
  readonly debounceMs?: number;
  readonly logger?: WorkflowLogger;
}

interface ProjectWatchEntry {
  readonly watchers: Map<string, fs.FSWatcher>;
  debounceTimer?: NodeJS.Timeout;
  inFlight: Promise<void> | undefined;
  pendingResync: boolean;
}

function resolveGitDirSync(dirPath: string): string | undefined {
  const dotGitPath = path.join(dirPath, '.git');
  try {
    const stat = fs.statSync(dotGitPath);
    if (stat.isDirectory()) {
      return dotGitPath;
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        const resolved = path.resolve(dirPath, match[1].trim());
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          return resolved;
        }
      }
    }
  } catch {
    // Not a Git repository or unreadable.
  }
  return undefined;
}

function collectSubdirsSync(
  rootDir: string,
  maxDepth: number,
  out: Set<string>,
  budget: number,
): void {
  if (out.size >= budget) {
    return;
  }
  try {
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      return;
    }
  } catch {
    return;
  }
  out.add(rootDir);
  if (maxDepth <= 0 || out.size >= budget) {
    return;
  }
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (out.size >= budget) break;
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      collectSubdirsSync(path.join(rootDir, entry.name), maxDepth - 1, out, budget);
    }
  } catch {
    // Ignore transient directory disappearance.
  }
}

/**
 * Event-driven `.git` and active-worktree filesystem watcher that triggers
 * debounced, single-flight per-project `syncProjectGitGraphData` calls with
 * zero background polling.
 */
export class ProjectGitGraphWatcher {
  private readonly store: SpecovoStore;
  private readonly syncProjectGitGraphData: (projectId: string) => Promise<unknown>;
  private readonly debounceMs: number;
  private readonly logger?: WorkflowLogger;
  private readonly entries = new Map<string, ProjectWatchEntry>();
  private closed = false;

  public constructor(options: ProjectGitGraphWatcherOptions) {
    this.store = options.store;
    this.syncProjectGitGraphData = options.syncProjectGitGraphData;
    this.debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_GIT_GRAPH_WATCH_DEBOUNCE_MS);
    this.logger = options.logger;
  }

  /**
   * Starts watching all currently registered bound projects and their active worktrees.
   */
  public start(): void {
    if (this.closed) {
      return;
    }
    this.refreshProjects();
  }

  /**
   * Synchronizes active watchers against all valid projects in `store` (adding newly
   * bound projects or newly created worktrees and pruning removed directories).
   */
  public refreshProjects(): void {
    if (this.closed) {
      return;
    }
    const projects = this.store.listValidProjects();
    const activeIds = new Set<string>();
    for (const project of projects) {
      activeIds.add(project.name);
      this.watchProject(project.name);
    }
    for (const existingId of Array.from(this.entries.keys())) {
      if (!activeIds.has(existingId)) {
        this.unwatchProject(existingId);
      }
    }
  }

  /**
   * Registers or refreshes `fs.watch` handles for a single project's `.git` tree
   * (`HEAD`, `refs/**`, `packed-refs`, `worktrees/**`) and active worktrees.
   */
  public watchProject(projectId: string): void {
    if (this.closed) {
      return;
    }
    const project = this.store.getProject(projectId);
    if (!project) {
      this.unwatchProject(projectId);
      return;
    }

    let entry = this.entries.get(projectId);
    if (!entry) {
      entry = {
        watchers: new Map(),
        inFlight: undefined,
        pendingResync: false,
      };
      this.entries.set(projectId, entry);
    }

    const desiredDirs = this.discoverProjectWatchDirs(projectId, project.repoPath);

    // Close watchers for directories that no longer exist or are no longer tracked.
    for (const [dirPath, watcher] of Array.from(entry.watchers.entries())) {
      if (!desiredDirs.has(dirPath)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        entry.watchers.delete(dirPath);
      }
    }

    // Open watchers for newly discovered directories.
    for (const dirPath of desiredDirs) {
      if (entry.watchers.has(dirPath)) {
        continue;
      }
      try {
        const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, rawFilename) => {
          if (this.closed) {
            return;
          }
          const filename = typeof rawFilename === 'string' ? rawFilename : '';
          // Re-scan if new branch namespace, ref dir, or worktree directory may have appeared.
          if (
            !filename ||
            dirPath.endsWith(`${path.sep}refs`) ||
            dirPath.endsWith(`${path.sep}heads`) ||
            dirPath.endsWith(`${path.sep}remotes`) ||
            dirPath.endsWith(`${path.sep}worktrees`)
          ) {
            this.watchProject(projectId);
          }
          this.scheduleSync(projectId);
        });
        watcher.on('error', () => {
          // Directory may have been removed (e.g., finished/abandoned worktree).
          try {
            watcher.close();
          } catch {
            // Ignore.
          }
          entry?.watchers.delete(dirPath);
        });
        entry.watchers.set(dirPath, watcher);
      } catch {
        // Directory may have disappeared between discovery and watch; ignore safely.
      }
    }
  }

  /**
   * Stops watching a single project and clears any pending debounce timer.
   */
  public unwatchProject(projectId: string): void {
    const entry = this.entries.get(projectId);
    if (!entry) {
      return;
    }
    if (entry.debounceTimer !== undefined) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    entry.pendingResync = false;
    for (const watcher of entry.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore.
      }
    }
    entry.watchers.clear();
    this.entries.delete(projectId);
  }

  /**
   * Returns the list of directories currently being watched for `projectId` (useful for diagnostics/tests).
   */
  public getWatchedDirectories(projectId: string): string[] {
    const entry = this.entries.get(projectId);
    return entry ? Array.from(entry.watchers.keys()).sort() : [];
  }

  /**
   * Cleanly closes all `fs.watch` handles, clears pending timers, and waits for any
   * currently in-flight sync callbacks to settle.
   */
  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const inflightPromises: Promise<void>[] = [];
    for (const projectId of Array.from(this.entries.keys())) {
      const entry = this.entries.get(projectId);
      if (entry?.inFlight) {
        inflightPromises.push(entry.inFlight);
      }
      this.unwatchProject(projectId);
    }
    if (inflightPromises.length > 0) {
      await Promise.allSettled(inflightPromises);
    }
  }

  private discoverProjectWatchDirs(projectId: string, repoPath: string): Set<string> {
    const dirs = new Set<string>();
    const resolvedRepo = path.resolve(repoPath);
    const gitDir = resolveGitDirSync(resolvedRepo);

    if (gitDir) {
      dirs.add(gitDir);
      collectSubdirsSync(
        path.join(gitDir, 'refs'),
        MAX_REF_SUBDIR_DEPTH,
        dirs,
        MAX_WATCHERS_PER_PROJECT,
      );
      collectSubdirsSync(
        path.join(gitDir, 'worktrees'),
        2,
        dirs,
        MAX_WATCHERS_PER_PROJECT,
      );
    }

    const worktreesRoot = this.store.paths.worktreesDir(projectId);
    try {
      if (fs.existsSync(worktreesRoot) && fs.statSync(worktreesRoot).isDirectory()) {
        dirs.add(worktreesRoot);
        for (const wtEntry of fs.readdirSync(worktreesRoot, { withFileTypes: true })) {
          if (dirs.size >= MAX_WATCHERS_PER_PROJECT) break;
          if (!wtEntry.isDirectory() || wtEntry.name.startsWith('.')) continue;
          const wtPath = path.join(worktreesRoot, wtEntry.name);
          dirs.add(wtPath);
          const wtGitDir = resolveGitDirSync(wtPath);
          if (wtGitDir && dirs.size < MAX_WATCHERS_PER_PROJECT) {
            dirs.add(wtGitDir);
          }
          const changeDir = path.join(wtPath, 'spec', 'changes', wtEntry.name);
          try {
            if (
              dirs.size < MAX_WATCHERS_PER_PROJECT &&
              fs.existsSync(changeDir) &&
              fs.statSync(changeDir).isDirectory()
            ) {
              dirs.add(changeDir);
            }
          } catch {
            // Change dir not created yet.
          }
        }
      }
    } catch {
      // Worktrees root does not exist yet.
    }

    return dirs;
  }

  private scheduleSync(projectId: string): void {
    if (this.closed) {
      return;
    }
    const entry = this.entries.get(projectId);
    if (!entry) {
      return;
    }
    if (entry.debounceTimer !== undefined) {
      clearTimeout(entry.debounceTimer);
    }
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined;
      this.triggerSingleFlightSync(projectId);
    }, this.debounceMs);
    entry.debounceTimer.unref?.();
  }

  private triggerSingleFlightSync(projectId: string): void {
    if (this.closed) {
      return;
    }
    const entry = this.entries.get(projectId);
    if (!entry) {
      return;
    }
    if (entry.inFlight) {
      entry.pendingResync = true;
      return;
    }

    const run = (async () => {
      try {
        await this.syncProjectGitGraphData(projectId);
      } catch (error) {
        this.logger?.warn('Git graph watcher sync failed', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        entry.inFlight = undefined;
        if (!this.closed && entry.pendingResync && this.entries.has(projectId)) {
          entry.pendingResync = false;
          this.scheduleSync(projectId);
        }
      }
    })();

    entry.inFlight = run;
  }
}

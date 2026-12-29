import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import {
  defineTool,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import {
  ExecutionError,
  FileError,
  err,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileInfo,
  type FileWatcher,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { isPathEqualOrInside } from '../storage/paths.js';
import {
  shellQuote,
  type SandboxCallerRole,
  type SandboxedBashExecutor,
  type SandboxedBashResult,
} from './types.js';

export interface SandboxedEnvPolicy {
  readonly envId: string;
  readonly cwd: string;
  readonly projectId: string;
  readonly callerRole?: SandboxCallerRole;
  readonly changeSlug?: string;
  /** Optional `SPECOVO_HOME` root treated as masked unless overridden by a more specific allowed root inside it. */
  readonly specovoHome?: string;
  /** Optional preferred project scratch directory (`projects/<project>/artifacts/tmp/`) for `createTempDir`/`createTempFile`. */
  readonly scratchDirPath?: string;
  /** Additional masked roots (e.g. sibling repos or `reposDir`) evaluated with longest-prefix mount semantics. */
  readonly maskedRoots?: readonly string[];
  readonly readableRoots: readonly string[];
  readonly writableRoots: readonly string[];
  /** Files or directories mounted strictly read-only (`--ro-bind` / `EROFS` on write). */
  readonly readOnlyPaths?: readonly string[];
  readonly worktreePath?: string;
  readonly readOnlyMode?: boolean;
  readonly bashExecutor: SandboxedBashExecutor;
}

export interface ProjectSandboxRoots {
  readonly readableRoots: readonly string[];
  readonly writableRoots: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly maskedRoots: readonly string[];
}

export interface BuildProjectSandboxRootsOptions {
  readonly specovoHome?: string;
  readonly projectId: string;
  readonly repoPath?: string;
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly skillDirs?: readonly (string | undefined)[];
  readonly extraReadableRoots?: readonly (string | undefined)[];
  readonly extraWritableRoots?: readonly (string | undefined)[];
  readonly extraReadOnlyPaths?: readonly (string | undefined)[];
  readonly maskedRoots?: readonly (string | undefined)[];
  readonly cwd?: string;
}

function addResolvedPath(target: Set<string>, candidate: string | undefined): void {
  if (candidate && candidate.trim().length > 0) {
    target.add(path.resolve(candidate));
  }
}

/**
 * Builds the lightweight per-project filesystem boundary matching outer `bwrap`:
 * - Writable: `project.repoPath`, `projects/<project>/MEMORY.md`,
 *   `projects/<project>/worktrees/**`, `projects/<project>/artifacts/**`, and `/tmp/**`.
 * - Read-only (`--ro-bind`, `EROFS` on write): `projects/<project>/{project.jsonc, config.jsonc, state/**, durable/**}`
 *   and actor-scoped `SPECOVO_HOME/skills/**`.
 * - Masked (inaccessible): `SPECOVO_HOME/{.env, auth.json, feishu.jsonc, config.jsonc, durable/**}`
 *   and all sibling projects.
 */
export function buildProjectSandboxRoots(
  options: BuildProjectSandboxRootsOptions,
): ProjectSandboxRoots {
  const readable = new Set<string>();
  const writable = new Set<string>();
  const readOnly = new Set<string>();
  const masked = new Set<string>();

  addResolvedPath(writable, '/tmp');
  const tmpDir = os.tmpdir();
  if (tmpDir) {
    addResolvedPath(writable, tmpDir);
  }

  addResolvedPath(writable, options.repoPath);
  addResolvedPath(writable, options.worktreePath);
  addResolvedPath(writable, options.artifactsDirPath);

  if (options.specovoHome && options.specovoHome.trim().length > 0) {
    const resolvedHome = path.resolve(options.specovoHome);
    const projectDir = path.join(resolvedHome, 'projects', options.projectId);
    masked.add(resolvedHome);

    // Writable project subdirectories & shared MEMORY.md
    writable.add(path.join(projectDir, 'MEMORY.md'));
    writable.add(path.join(projectDir, 'worktrees'));
    writable.add(path.join(projectDir, 'artifacts'));

    // Project directory itself is readable (covering MEMORY.md, worktrees, artifacts,
    // project.jsonc, config.jsonc, state/, durable/) while host-owned metadata is read-only.
    readable.add(projectDir);
    readOnly.add(path.join(projectDir, 'project.jsonc'));
    readOnly.add(path.join(projectDir, 'config.jsonc'));
    readOnly.add(path.join(projectDir, 'state'));
    readOnly.add(path.join(projectDir, 'durable'));
    readOnly.add(path.join(resolvedHome, 'skills'));
  }

  for (const dir of options.skillDirs ?? []) {
    addResolvedPath(readable, dir);
    addResolvedPath(readOnly, dir);
  }
  for (const dir of options.extraWritableRoots ?? []) {
    addResolvedPath(writable, dir);
  }
  for (const dir of options.extraReadableRoots ?? []) {
    addResolvedPath(readable, dir);
  }
  for (const dir of options.extraReadOnlyPaths ?? []) {
    addResolvedPath(readOnly, dir);
  }
  for (const dir of options.maskedRoots ?? []) {
    addResolvedPath(masked, dir);
  }

  // Standalone fixture fallback when neither specovoHome, repoPath, worktreePath, nor extraWritableRoots was supplied.
  if (
    !options.specovoHome &&
    !options.repoPath &&
    !options.worktreePath &&
    (!options.extraWritableRoots || options.extraWritableRoots.length === 0) &&
    options.cwd
  ) {
    addResolvedPath(writable, options.cwd);
  }

  addResolvedPath(readable, options.cwd);
  for (const w of writable) {
    readable.add(w);
  }

  return {
    readableRoots: [...readable],
    writableRoots: [...writable],
    readOnlyPaths: [...readOnly],
    maskedRoots: [...masked],
  };
}

/**
 * Resolves `targetPath` via `fs.realpathSync` across existing targets, existing ancestors,
 * AND dangling symbolic links so symlink escapes (including non-existent trailing filenames
 * inside symlinked directories or dangling symlinks pointing outside boundaries) are caught
 * before delegating to host `NodeExecutionEnv`.
 */
function resolveRealPathWithMissingSuffix(
  targetPath: string,
  maxSymlinkHops = 40,
): string {
  let current = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const realExisting = fs.realpathSync(current);
      return trailingSegments.length > 0
        ? path.resolve(realExisting, ...[...trailingSegments].reverse())
        : realExisting;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ELOOP') {
        throw new FileError(
          'permission_denied',
          `Symlink loop detected while resolving "${targetPath}"`,
          targetPath,
        );
      }

      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          hops += 1;
          if (hops > maxSymlinkHops) {
            throw new FileError(
              'permission_denied',
              `Exceeded symlink resolution depth while resolving "${targetPath}"`,
              targetPath,
            );
          }
          const rawLink = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), rawLink);
          current =
            trailingSegments.length > 0
              ? path.resolve(resolvedLink, ...[...trailingSegments].reverse())
              : resolvedLink;
          trailingSegments.length = 0;
          continue;
        }
      } catch (innerErr) {
        if (innerErr instanceof FileError) {
          throw innerErr;
        }
        // Segment does not exist on disk; walk up to the nearest existing ancestor.
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return trailingSegments.length > 0
          ? path.resolve(current, ...[...trailingSegments].reverse())
          : current;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function canonicalizeRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of roots) {
    if (!raw || raw.trim().length === 0) {
      continue;
    }
    try {
      out.push(resolveRealPathWithMissingSuffix(raw));
    } catch {
      out.push(path.resolve(raw));
    }
  }
  return out;
}

function longestMatchingRootLength(
  resolvedCandidate: string,
  roots: readonly string[],
): number {
  let best = -1;
  for (const rawRoot of roots) {
    const resolvedRoot = path.resolve(rawRoot);
    if (isPathEqualOrInside(resolvedCandidate, resolvedRoot) && resolvedRoot.length > best) {
      best = resolvedRoot.length;
    }
  }
  return best;
}

function collectMaskedRoots(policy: SandboxedEnvPolicy): readonly string[] {
  const masked: string[] = [];
  if (policy.specovoHome && policy.specovoHome.trim().length > 0) {
    masked.push(path.resolve(policy.specovoHome));
  }
  if (policy.maskedRoots) {
    for (const root of policy.maskedRoots) {
      if (root && root.trim().length > 0) {
        masked.push(path.resolve(root));
      }
    }
  }
  return masked;
}

function isAllowedUnderMountSemantics(
  resolvedCandidate: string,
  allowedRoots: readonly string[],
  maskedRoots: readonly string[],
): boolean {
  const allowedLen = longestMatchingRootLength(resolvedCandidate, allowedRoots);
  if (allowedLen < 0) {
    return false;
  }
  if (maskedRoots.length === 0) {
    return true;
  }
  const maskedLen = longestMatchingRootLength(resolvedCandidate, maskedRoots);
  // Any path inside a masked root (e.g. SPECOVO_HOME) is denied unless a strictly
  // more specific allowed root inside that masked root explicitly mounts it.
  return maskedLen < 0 || allowedLen > maskedLen;
}

function isSafeTempAffix(affix: string | undefined): boolean {
  if (affix === undefined) {
    return true;
  }
  return (
    !affix.includes('\0') &&
    !affix.includes('/') &&
    !affix.includes('\\') &&
    !affix.includes('..')
  );
}

/**
 * Execution environment for `@earendil-works/pi-durable` conversations aligned with
 * SpecOvO's lightweight per-project `bwrap` boundary, with `fs.realpathSync` target/ancestor
 * symlink boundary enforcement on every filesystem access and `createTempDir`/`createTempFile`.
 */
export class SandboxedDurableExecutionEnv implements ExecutionEnv {
  public readonly id: string;
  private customCwd?: string;
  private readonly delegate: NodeExecutionEnv;
  private readonly policySource: SandboxedEnvPolicy | (() => SandboxedEnvPolicy);

  public constructor(policy: SandboxedEnvPolicy | (() => SandboxedEnvPolicy)) {
    const initial = typeof policy === 'function' ? policy() : policy;
    this.id = initial.envId;
    this.policySource = policy;
    this.delegate = new NodeExecutionEnv({ cwd: path.resolve(initial.cwd) });
  }

  private get policy(): SandboxedEnvPolicy {
    return typeof this.policySource === 'function' ? this.policySource() : this.policySource;
  }

  public get cwd(): string {
    if (typeof this.policySource === 'function') {
      return path.resolve(this.policySource().cwd);
    }
    return this.customCwd ?? path.resolve(this.policySource.cwd);
  }

  public set cwd(next: string) {
    this.customCwd = path.resolve(next);
  }

  private resolveTarget(inputPath: string): string {
    let normalized = inputPath;
    if (normalized === '~') {
      normalized = os.homedir();
    } else if (normalized.startsWith('~/')) {
      normalized = path.join(os.homedir(), normalized.slice(2));
    } else if (normalized.startsWith('file://')) {
      try {
        normalized = fileURLToPath(normalized);
      } catch {
        // Keep malformed file:// strings as ordinary paths so FileError contracts hold.
      }
    }
    return path.isAbsolute(normalized)
      ? path.resolve(normalized)
      : path.resolve(this.cwd, normalized);
  }

  private checkReadable(inputPath: string): Result<string, FileError> {
    if (inputPath.includes('\0')) {
      return err(new FileError('invalid', 'Path must not contain null bytes', inputPath));
    }
    const resolved = this.resolveTarget(inputPath);
    let realTarget: string;
    try {
      realTarget = resolveRealPathWithMissingSuffix(resolved);
    } catch (cause) {
      if (cause instanceof FileError) {
        return err(cause);
      }
      return err(
        new FileError(
          'permission_denied',
          `Failed to verify canonical read path for "${resolved}"`,
          inputPath,
        ),
      );
    }

    const maskedRoots = collectMaskedRoots(this.policy);
    const canonicalReadable = canonicalizeRoots(this.policy.readableRoots);
    const canonicalMasked = canonicalizeRoots(maskedRoots);

    if (
      !isAllowedUnderMountSemantics(resolved, this.policy.readableRoots, maskedRoots) ||
      !isAllowedUnderMountSemantics(realTarget, canonicalReadable, canonicalMasked)
    ) {
      return err(
        new FileError(
          'permission_denied',
          `Read access to "${resolved}" is outside allowed project sandbox boundaries`,
          inputPath,
        ),
      );
    }
    return ok(resolved);
  }

  private checkWritable(inputPath: string): Result<string, FileError> {
    if (inputPath.includes('\0')) {
      return err(new FileError('invalid', 'Path must not contain null bytes', inputPath));
    }
    if (this.policy.readOnlyMode) {
      return err(
        new FileError(
          'permission_denied',
          'Write operations are disabled in read-only execution mode (EROFS)',
          inputPath,
        ),
      );
    }
    const resolved = this.resolveTarget(inputPath);
    let realTarget: string;
    try {
      realTarget = resolveRealPathWithMissingSuffix(resolved);
    } catch (cause) {
      if (cause instanceof FileError) {
        return err(cause);
      }
      return err(
        new FileError(
          'permission_denied',
          `Failed to verify canonical write path for "${resolved}"`,
          inputPath,
        ),
      );
    }

    if (this.policy.readOnlyPaths && this.policy.readOnlyPaths.length > 0) {
      const canonicalReadOnly = canonicalizeRoots(this.policy.readOnlyPaths);
      if (
        longestMatchingRootLength(resolved, this.policy.readOnlyPaths) >= 0 ||
        longestMatchingRootLength(realTarget, canonicalReadOnly) >= 0
      ) {
        return err(
          new FileError(
            'permission_denied',
            `Write access to read-only mount "${resolved}" is denied (EROFS)`,
            inputPath,
          ),
        );
      }
    }

    const maskedRoots = collectMaskedRoots(this.policy);
    const canonicalWritable = canonicalizeRoots(this.policy.writableRoots);
    const canonicalMasked = canonicalizeRoots(maskedRoots);

    if (
      !isAllowedUnderMountSemantics(resolved, this.policy.writableRoots, maskedRoots) ||
      !isAllowedUnderMountSemantics(realTarget, canonicalWritable, canonicalMasked)
    ) {
      return err(
        new FileError(
          'permission_denied',
          `Write access to "${resolved}" is outside writable project sandbox boundaries (EROFS)`,
          inputPath,
        ),
      );
    }
    return ok(resolved);
  }

  private resolveCheckedTempRoot(): Result<string, FileError> {
    if (this.policy.readOnlyMode) {
      return err(
        new FileError(
          'permission_denied',
          'Temporary file creation is disabled in read-only execution mode (EROFS)',
        ),
      );
    }

    const candidates: string[] = [];
    if (this.policy.scratchDirPath && this.policy.scratchDirPath.trim().length > 0) {
      candidates.push(path.resolve(this.policy.scratchDirPath));
    }
    if (
      this.policy.specovoHome &&
      this.policy.specovoHome.trim().length > 0 &&
      this.policy.projectId.trim().length > 0
    ) {
      candidates.push(
        path.join(
          path.resolve(this.policy.specovoHome),
          'projects',
          this.policy.projectId,
          'artifacts',
          'tmp',
        ),
      );
    }
    const envArtifacts = process.env.SPECOVO_ARTIFACTS_DIR?.trim();
    if (envArtifacts) {
      const resolvedArtifacts = path.resolve(envArtifacts);
      candidates.push(path.join(resolvedArtifacts, 'tmp'), resolvedArtifacts);
    }
    const osTmp = os.tmpdir();
    if (osTmp) {
      candidates.push(path.resolve(osTmp));
    }
    candidates.push('/tmp');

    for (const candidate of candidates) {
      const checked = this.checkWritable(candidate);
      if (checked.ok) {
        return checked;
      }
    }

    return err(
      new FileError(
        'permission_denied',
        'No writable scratch or temporary directory is permitted by the project sandbox policy (EROFS)',
      ),
    );
  }

  public async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const commandString =
      typeof command === 'string'
        ? command
        : command.map((token) => shellQuote(token)).join(' ');

    const candidateCwd = options?.cwd ? this.resolveTarget(options.cwd) : this.cwd;
    const checkedCwd = this.checkReadable(candidateCwd);
    if (!checkedCwd.ok) {
      return err(
        new ExecutionError(
          'spawn_error',
          `Execution directory "${candidateCwd}" is outside allowed project sandbox boundaries`,
        ),
      );
    }
    const effectiveCwd = checkedCwd.value;
    const activeWorktree = this.policy.worktreePath;

    try {
      let streamedLive = false;
      const result = await this.policy.bashExecutor({
        command: commandString,
        cwd: effectiveCwd,
        callerRole: this.policy.callerRole,
        projectId: this.policy.projectId,
        changeSlug: this.policy.changeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        env: options?.env,
        timeoutMs: options?.timeout,
        signal: context.abortSignal,
        onOutput: (chunk, stream) => {
          streamedLive = true;
          options?.onOutput?.(chunk, context, { stream });
        },
      });

      if (result.cancelled || context.abortSignal?.aborted) {
        return err(new ExecutionError('aborted', 'Sandboxed bash command was cancelled'));
      }
      if (result.timedOut) {
        return err(new ExecutionError('timeout', 'Sandboxed bash command timed out'));
      }

      if (options?.onOutput && !streamedLive) {
        if (result.stdout.length > 0) {
          options.onOutput(result.stdout, context, { stream: 'stdout' });
        }
        if (result.stderr.length > 0) {
          options.onOutput(result.stderr, context, { stream: 'stderr' });
        }
      }

      return ok({ exitCode: result.exitCode });
    } catch (cause) {
      if (context.abortSignal?.aborted) {
        return err(
          new ExecutionError(
            'aborted',
            'Sandboxed bash command aborted',
            cause instanceof Error ? cause : undefined,
          ),
        );
      }
      return err(
        new ExecutionError(
          'unknown',
          cause instanceof Error ? cause.message : String(cause),
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
  }

  public watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    for (const target of targets) {
      const checked = this.checkReadable(target.path);
      if (!checked.ok) {
        return Promise.resolve(checked);
      }
    }
    return this.delegate.watch(targets, onChange, context);
  }

  public absolutePath(targetPath: string, _context: Context): Promise<Result<string, FileError>> {
    return Promise.resolve(this.checkReadable(targetPath));
  }

  public joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    return this.delegate.joinPath(parts, context);
  }

  public openTextLineReader(
    targetPath: string,
    context: Context,
  ): Promise<Result<TextLineReader, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.openTextLineReader(checked.value, context);
  }

  public readTextFile(targetPath: string, context: Context): Promise<Result<string, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.readTextFile(checked.value, context);
  }

  public readTextLines(
    targetPath: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.readTextLines(checked.value, options, context);
  }

  public readBinaryFile(
    targetPath: string,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.readBinaryFile(checked.value, context);
  }

  public openBinaryReader(
    targetPath: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.openBinaryReader(checked.value, options, context);
  }

  public writeFile(
    targetPath: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.writeFile(checked.value, content, context);
  }

  public appendFile(
    targetPath: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.appendFile(checked.value, content, context);
  }

  public truncateFile(
    targetPath: string,
    size: number,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.truncateFile(checked.value, size, context);
  }

  public flushFile(targetPath: string, context: Context): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.flushFile(checked.value, context);
  }

  public flushDir(targetPath: string, context: Context): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.flushDir(checked.value, context);
  }

  public renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const srcChecked = this.checkWritable(sourcePath);
    if (!srcChecked.ok) return Promise.resolve(srcChecked);
    const dstChecked = this.checkWritable(destinationPath);
    if (!dstChecked.ok) return Promise.resolve(dstChecked);
    return this.delegate.renameFile(srcChecked.value, dstChecked.value, context);
  }

  public fileInfo(targetPath: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.fileInfo(checked.value, context);
  }

  public listDir(targetPath: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.listDir(checked.value, context);
  }

  public openDirReader(
    targetPath: string,
    context: Context,
  ): Promise<Result<DirReader, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.openDirReader(checked.value, context);
  }

  public canonicalPath(
    targetPath: string,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.canonicalPath(checked.value, context);
  }

  public exists(targetPath: string, context: Context): Promise<Result<boolean, FileError>> {
    const checked = this.checkReadable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.exists(checked.value, context);
  }

  public createDir(
    targetPath: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.createDir(checked.value, options, context);
  }

  public remove(
    targetPath: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const checked = this.checkWritable(targetPath);
    if (!checked.ok) return Promise.resolve(checked);
    return this.delegate.remove(checked.value, options, context);
  }

  public async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) {
      return err(new FileError('aborted', 'aborted'));
    }
    const safePrefix = prefix ?? 'tmp-';
    if (!isSafeTempAffix(safePrefix)) {
      return err(
        new FileError(
          'invalid',
          'Temporary directory prefix must be a single segment without traversal characters',
          safePrefix,
        ),
      );
    }
    const tempRoot = this.resolveCheckedTempRoot();
    if (!tempRoot.ok) {
      return tempRoot;
    }
    const prefixTarget = path.join(tempRoot.value, safePrefix);
    const checkedPrefix = this.checkWritable(prefixTarget);
    if (!checkedPrefix.ok) {
      return checkedPrefix;
    }
    try {
      await fsp.mkdir(tempRoot.value, { recursive: true, mode: 0o700 });
      const created = await fsp.mkdtemp(checkedPrefix.value);
      const verifiedCreated = this.checkWritable(created);
      if (!verifiedCreated.ok) {
        await fsp.rm(created, { recursive: true, force: true }).catch(() => undefined);
        return verifiedCreated;
      }
      this.createdTempDirs.add(verifiedCreated.value);
      return ok(verifiedCreated.value);
    } catch (cause) {
      return err(
        new FileError(
          'unknown',
          cause instanceof Error ? cause.message : String(cause),
          prefixTarget,
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
  }

  public async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) {
      return err(new FileError('aborted', 'aborted'));
    }
    const safePrefix = options?.prefix ?? '';
    const safeSuffix = options?.suffix ?? '';
    if (!isSafeTempAffix(safePrefix) || !isSafeTempAffix(safeSuffix)) {
      return err(
        new FileError(
          'invalid',
          'Temporary file prefix and suffix must be single segments without traversal characters',
        ),
      );
    }
    const dirResult = await this.createTempDir('tmp-', context);
    if (!dirResult.ok) {
      return dirResult;
    }
    const candidateFile = path.join(
      dirResult.value,
      `${safePrefix}${crypto.randomUUID()}${safeSuffix}`,
    );
    const checkedFile = this.checkWritable(candidateFile);
    if (!checkedFile.ok) {
      return checkedFile;
    }
    try {
      await fsp.writeFile(checkedFile.value, '', { mode: 0o600 });
      return ok(checkedFile.value);
    } catch (cause) {
      return err(
        new FileError(
          'unknown',
          cause instanceof Error ? cause.message : String(cause),
          checkedFile.value,
          cause instanceof Error ? cause : undefined,
        ),
      );
    }
  }

  private readonly createdTempDirs = new Set<string>();

  public async cleanup(context: Context): Promise<void> {
    const dirs = [...this.createdTempDirs];
    this.createdTempDirs.clear();
    await Promise.all(
      dirs.map((dir) => fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
    await this.delegate.cleanup(context);
  }
}

export const UnifiedBashParametersSchema = Type.Object(
  {
    command: Type.String({
      minLength: 1,
      description:
        'Bash command string executed inside the outer Linux bwrap sandbox (`/tmp` is an ephemeral per-command tmpfs; use `$SPECOVO_ARTIFACTS_DIR` under `projects/<project>/artifacts/` for shared temporary files and workflow/attachment artifacts).',
    }),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 500,
        maximum: 1_800_000,
        description: 'Optional command timeout in milliseconds.',
      }),
    ),
  },
  { additionalProperties: false },
);

export interface UnifiedBwrapBashToolOptions {
  readonly bashExecutor: SandboxedBashExecutor;
  readonly onStep?: (command: string) => void | Promise<void>;
  readonly onAfterExec?: (result: SandboxedBashResult) => void | Promise<void>;
  readonly getExecutionTarget: () =>
    | {
        readonly projectId: string;
        readonly callerRole?: SandboxCallerRole;
        readonly cwd: string;
        readonly changeSlug?: string;
        readonly worktreePath?: string;
        readonly env?: Readonly<Record<string, string>>;
      }
    | Promise<{
        readonly projectId: string;
        readonly callerRole?: SandboxCallerRole;
        readonly cwd: string;
        readonly changeSlug?: string;
        readonly worktreePath?: string;
        readonly env?: Readonly<Record<string, string>>;
      }>;
}

/**
 * Unified outer-`bwrap`-wrapped `bash` tool shared by `Orchestrator` and generic `Subagent`.
 */
export function createUnifiedBwrapBashTool(
  options: UnifiedBwrapBashToolOptions,
): ToolRegistration<any> {
  return defineTool({
    name: 'bash',
    description:
      'Execute a bash command inside the per-project outer Linux bwrap sandbox. Note: `/tmp` inside `bwrap` is an ephemeral per-command `tmpfs` (wiped when each `bash` call exits and NOT shared with built-in `read`/`write`/`edit`, subsequent `bash` calls, or host `Herdr` panes); place any cross-command or cross-tool temporary files, workflow review JSONs/proofs (`artifacts/<slug>/`), and shared artifacts under `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`, where incoming Feishu attachments also reside under `artifacts/attachments/`).',
    parameters: UnifiedBashParametersSchema,
    async execute(rawArgs, api, context) {
      assert.ok(Value.Check(UnifiedBashParametersSchema, rawArgs), 'Invalid bash tool arguments');
      const args = rawArgs as { command: string; timeoutMs?: number };
      await options.onStep?.(args.command);
      const target = await options.getExecutionTarget();
      const activeWorktree = target.worktreePath;

      const result = await options.bashExecutor({
        command: args.command,
        cwd: target.cwd,
        callerRole: target.callerRole,
        projectId: target.projectId,
        changeSlug: target.changeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        ...(target.env ? { env: target.env } : {}),
        timeoutMs: args.timeoutMs,
        signal: context.abortSignal,
        onOutput: (chunk) => {
          api.output(chunk);
        },
      });

      await options.onAfterExec?.(result);

      const combined = [result.stdout, result.stderr].filter((s) => s.length > 0).join('\n');

      return {
        output: [{ type: 'text', text: combined || `(exit code ${result.exitCode})` }],
        isError: result.exitCode !== 0 || Boolean(result.timedOut) || Boolean(result.cancelled),
        details: { exitCode: result.exitCode },
      };
    },
  });
}

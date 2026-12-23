import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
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
import {
  assertWithinDirectoryBoundary,
  shellQuote,
  type SandboxCallerRole,
  type SandboxCeilingStage,
  type SandboxedBashExecutor,
  type SandboxedBashResult,
} from './types.js';

export interface SandboxedEnvPolicy {
  readonly envId: string;
  readonly cwd: string;
  readonly projectId: string;
  /** @deprecated 4-stage ceilings are retired; kept optional for transitional callers. */
  readonly stage?: SandboxCeilingStage;
  readonly callerRole?: SandboxCallerRole;
  readonly changeSlug?: string;
  /** @deprecated Per-sender write toggling is retired; ignored. */
  readonly projectWriteAuthorized?: boolean;
  /** Optional `SPECOVO_HOME` root treated as masked unless overridden by a more specific allowed root inside it. */
  readonly specovoHome?: string;
  /** Additional masked roots (e.g. sibling repos or `reposDir`) evaluated with longest-prefix mount semantics. */
  readonly maskedRoots?: readonly string[];
  readonly readableRoots: readonly string[];
  readonly writableRoots: readonly string[];
  /** Files or directories mounted strictly read-only (`--ro-bind` / `EROFS` on write). */
  readonly readOnlyPaths?: readonly string[];
  readonly worktreePath?: string;
  /** @deprecated Transitional alias of `worktreePath`. */
  readonly specWorktreePath?: string;
  /** @deprecated Transitional alias of `worktreePath`. */
  readonly codeWorktreePath?: string;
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

function isEqualOrInside(candidatePath: string, rootPath: string): boolean {
  try {
    assertWithinDirectoryBoundary(rootPath, candidatePath, true);
    return true;
  } catch {
    return false;
  }
}

function longestMatchingRootLength(
  resolvedCandidate: string,
  roots: readonly string[],
): number {
  let best = -1;
  for (const rawRoot of roots) {
    const resolvedRoot = path.resolve(rawRoot);
    if (isEqualOrInside(resolvedCandidate, resolvedRoot) && resolvedRoot.length > best) {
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

/**
 * Execution environment for `@earendil-works/pi-durable` conversations aligned with
 * SpecOvO's lightweight per-project `bwrap` boundary:
 * - Writable: `project.repoPath`, `projects/<project>/MEMORY.md`, `projects/<project>/worktrees/**`,
 *   `projects/<project>/artifacts/**`, and `/tmp/**`.
 * - Read-only (`EROFS` on write): `projects/<project>/{project.jsonc, config.jsonc, state/**, durable/**}`
 *   and `SPECOVO_HOME/skills/**`.
 * - Inaccessible: `SPECOVO_HOME/{.env, auth.json, feishu.jsonc, config.jsonc, durable/**}` and sibling projects.
 * - Routes 100% of shell executions through the outer `bwrap`-wrapped `bash` executor.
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
    return path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(this.cwd, inputPath);
  }

  private checkReadable(inputPath: string): Result<string, FileError> {
    if (inputPath.includes('\0')) {
      return err(new FileError('invalid', 'Path must not contain null bytes', inputPath));
    }
    const resolved = this.resolveTarget(inputPath);
    const maskedRoots = collectMaskedRoots(this.policy);
    if (!isAllowedUnderMountSemantics(resolved, this.policy.readableRoots, maskedRoots)) {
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
    if (
      this.policy.readOnlyPaths &&
      longestMatchingRootLength(resolved, this.policy.readOnlyPaths) >= 0
    ) {
      return err(
        new FileError(
          'permission_denied',
          `Write access to read-only mount "${resolved}" is denied (EROFS)`,
          inputPath,
        ),
      );
    }
    const maskedRoots = collectMaskedRoots(this.policy);
    if (!isAllowedUnderMountSemantics(resolved, this.policy.writableRoots, maskedRoots)) {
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

  public async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const commandString =
      typeof command === 'string'
        ? command
        : command.map((token) => shellQuote(token)).join(' ');

    const effectiveCwd = options?.cwd ? this.resolveTarget(options.cwd) : this.cwd;
    const maskedRoots = collectMaskedRoots(this.policy);
    if (!isAllowedUnderMountSemantics(effectiveCwd, this.policy.readableRoots, maskedRoots)) {
      return err(
        new ExecutionError(
          'spawn_error',
          `Execution directory "${effectiveCwd}" is outside allowed project sandbox boundaries`,
        ),
      );
    }

    const activeWorktree =
      this.policy.worktreePath ??
      this.policy.codeWorktreePath ??
      this.policy.specWorktreePath;

    try {
      let streamedLive = false;
      const result = await this.policy.bashExecutor({
        command: commandString,
        cwd: effectiveCwd,
        ...(this.policy.stage ? { stage: this.policy.stage } : {}),
        callerRole: this.policy.callerRole,
        projectId: this.policy.projectId,
        changeSlug: this.policy.changeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        ...(this.policy.specWorktreePath
          ? { specWorktreePath: this.policy.specWorktreePath }
          : activeWorktree
            ? { specWorktreePath: activeWorktree }
            : {}),
        ...(this.policy.codeWorktreePath
          ? { codeWorktreePath: this.policy.codeWorktreePath }
          : activeWorktree
            ? { codeWorktreePath: activeWorktree }
            : {}),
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

  public createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    return this.delegate.createTempDir(prefix, context);
  }

  public createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    return this.delegate.createTempFile(options, context);
  }

  public cleanup(context: Context): Promise<void> {
    return this.delegate.cleanup(context);
  }
}

export const UnifiedBashParametersSchema = Type.Object(
  {
    command: Type.String({
      minLength: 1,
      description: 'Bash command string executed inside the outer Linux bwrap sandbox.',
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
  readonly getExecutionTarget: () => {
    readonly projectId: string;
    /** @deprecated 4-stage ceilings are retired; kept optional for transitional callers. */
    readonly stage?: SandboxCeilingStage;
    readonly callerRole?: SandboxCallerRole;
    readonly cwd: string;
    readonly changeSlug?: string;
    readonly worktreePath?: string;
    /** @deprecated Transitional alias of `worktreePath`. */
    readonly specWorktreePath?: string;
    /** @deprecated Transitional alias of `worktreePath`. */
    readonly codeWorktreePath?: string;
    readonly env?: Readonly<Record<string, string>>;
  };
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
      'Execute a bash command inside the per-project outer Linux bwrap sandbox.',
    parameters: UnifiedBashParametersSchema,
    async execute(rawArgs, api, context) {
      assert.ok(Value.Check(UnifiedBashParametersSchema, rawArgs), 'Invalid bash tool arguments');
      const args = rawArgs as { command: string; timeoutMs?: number };
      await options.onStep?.(args.command);
      const target = options.getExecutionTarget();
      const activeWorktree =
        target.worktreePath ?? target.codeWorktreePath ?? target.specWorktreePath;

      const result = await options.bashExecutor({
        command: args.command,
        cwd: target.cwd,
        ...(target.stage ? { stage: target.stage } : {}),
        callerRole: target.callerRole,
        projectId: target.projectId,
        changeSlug: target.changeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        ...(target.specWorktreePath
          ? { specWorktreePath: target.specWorktreePath }
          : activeWorktree
            ? { specWorktreePath: activeWorktree }
            : {}),
        ...(target.codeWorktreePath
          ? { codeWorktreePath: target.codeWorktreePath }
          : activeWorktree
            ? { codeWorktreePath: activeWorktree }
            : {}),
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

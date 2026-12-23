import assert from 'node:assert/strict';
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
  readonly stage: SandboxCeilingStage;
  readonly callerRole?: SandboxCallerRole;
  readonly changeSlug?: string;
  readonly projectWriteAuthorized?: boolean;
  readonly readableRoots: readonly string[];
  readonly writableRoots: readonly string[];
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly readOnlyMode?: boolean;
  readonly bashExecutor: SandboxedBashExecutor;
}

const IMMUTABLE_PRE_SYNC_SPEC_SUBPATHS = [
  'OVERVIEW.md',
  'CONSTITUTION.md',
  'specs',
  path.join('changes', 'archive'),
  path.join('spec', 'OVERVIEW.md'),
  path.join('spec', 'CONSTITUTION.md'),
  path.join('spec', 'specs'),
  path.join('spec', 'changes', 'archive'),
];

function isPathInsideAnyRoot(candidatePath: string, roots: readonly string[]): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  for (const root of roots) {
    try {
      assertWithinDirectoryBoundary(root, resolvedCandidate, true);
      return true;
    } catch {
      // Check next allowed root.
    }
  }
  return false;
}

function violatesPreSyncBaselineSpecLock(
  resolvedPath: string,
  specWorktreePath: string | undefined,
  stage: SandboxCeilingStage,
): boolean {
  if (!specWorktreePath || stage === 'post_gate_2_sync') {
    return false;
  }
  const resolvedSpecWt = path.resolve(specWorktreePath);
  for (const relSubpath of IMMUTABLE_PRE_SYNC_SPEC_SUBPATHS) {
    const protectedTarget = path.join(resolvedSpecWt, relSubpath);
    if (resolvedPath === protectedTarget) {
      return true;
    }
    const prefix = protectedTarget.endsWith(path.sep)
      ? protectedTarget
      : `${protectedTarget}${path.sep}`;
    if (resolvedPath.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Execution environment for `@earendil-works/pi-durable` conversations that
 * enforces read/write root boundaries (with pre-sync baseline `spec/` protection)
 * and routes 100% of shell executions through the outer `bwrap`-wrapped `bash` executor.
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
    if (!isPathInsideAnyRoot(resolved, this.policy.readableRoots)) {
      return err(
        new FileError(
          'permission_denied',
          `Read access to "${resolved}" is outside allowed workspace roots`,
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
          'Write operations are disabled in read-only Subagent sessions',
          inputPath,
        ),
      );
    }
    const resolved = this.resolveTarget(inputPath);
    if (!isPathInsideAnyRoot(resolved, this.policy.writableRoots)) {
      return err(
        new FileError(
          'permission_denied',
          `Write access to "${resolved}" is blocked by stage ceiling "${this.policy.stage}"`,
          inputPath,
        ),
      );
    }
    if (
      violatesPreSyncBaselineSpecLock(
        resolved,
        this.policy.specWorktreePath,
        this.policy.stage,
      )
    ) {
      return err(
        new FileError(
          'permission_denied',
          `Baseline spec path "${resolved}" is immutable prior to post_gate_2_sync`,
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
    if (!isPathInsideAnyRoot(effectiveCwd, this.policy.readableRoots)) {
      return err(
        new ExecutionError(
          'spawn_error',
          `Execution directory "${effectiveCwd}" is outside allowed workspace roots`,
        ),
      );
    }

    try {
      let streamedLive = false;
      const result = await this.policy.bashExecutor({
        command: commandString,
        cwd: effectiveCwd,
        stage: this.policy.stage,
        callerRole: this.policy.callerRole,
        projectId: this.policy.projectId,
        changeSlug: this.policy.changeSlug,
        specWorktreePath: this.policy.specWorktreePath,
        codeWorktreePath: this.policy.codeWorktreePath,
        ...(this.policy.projectWriteAuthorized !== undefined
          ? { projectWriteAuthorized: this.policy.projectWriteAuthorized }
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
    readonly stage: SandboxCeilingStage;
    readonly callerRole?: SandboxCallerRole;
    readonly cwd: string;
    readonly changeSlug?: string;
    readonly specWorktreePath?: string;
    readonly codeWorktreePath?: string;
    readonly projectWriteAuthorized?: boolean;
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
      'Execute a bash command inside the unified outer Linux bwrap sandbox respecting current gate stage write ceilings.',
    parameters: UnifiedBashParametersSchema,
    async execute(rawArgs, api, context) {
      assert.ok(Value.Check(UnifiedBashParametersSchema, rawArgs), 'Invalid bash tool arguments');
      const args = rawArgs as { command: string; timeoutMs?: number };
      await options.onStep?.(args.command);
      const target = options.getExecutionTarget();

      const result = await options.bashExecutor({
        command: args.command,
        cwd: target.cwd,
        stage: target.stage,
        callerRole: target.callerRole,
        projectId: target.projectId,
        changeSlug: target.changeSlug,
        specWorktreePath: target.specWorktreePath,
        codeWorktreePath: target.codeWorktreePath,
        ...(target.projectWriteAuthorized !== undefined
          ? { projectWriteAuthorized: target.projectWriteAuthorized }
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
      if (result.preSyncGuard && !result.preSyncGuard.clean) {
        return {
          output: [
            {
              type: 'text',
              text: `Blocked pre-sync mutation of baseline spec paths: ${result.preSyncGuard.violatedPaths.join(', ')}`,
            },
          ],
          isError: true,
          details: { exitCode: result.exitCode, violatedPaths: [...result.preSyncGuard.violatedPaths] },
        };
      }

      return {
        output: [{ type: 'text', text: combined || `(exit code ${result.exitCode})` }],
        isError: result.exitCode !== 0 || Boolean(result.timedOut) || Boolean(result.cancelled),
        details: { exitCode: result.exitCode, violatedPaths: [] as string[] },
      };
    },
  });
}

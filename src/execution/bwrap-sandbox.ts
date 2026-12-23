import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { SpecovoStore } from '../storage/index.js';
import { assertStageCeilingAuthorized } from './auth-guard.js';
import { ensureLooseBranchRef, isGitRepository, resolveWorktreeGitDirs } from './git.js';
import { checkPreSyncSpecImmutability, enforcePreSyncSpecGuard } from './pre-sync-guard.js';
import {
  assertWithinBoundary,
  buildSanitizedSandboxEnv,
  isPathEqualOrInside,
  validateBashBinary,
  validateBwrapBinary,
  validateSafeIdentifier,
} from './security.js';
import {
  type BwrapBuildOptions,
  type BwrapCommandSpec,
  type BwrapExecOptions,
  type BwrapExecResult,
  type BwrapMountEntry,
  type PathAccessEvaluation,
  type SandboxCallerRole,
  WorktreeError,
} from './types.js';
import { DualWorktreeManager, SPEC_REPO_BRANCH } from './worktree-manager.js';

const requireFromExecution = createRequire(import.meta.url);

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolvePackagedLarkCliBinDir(): Promise<string | undefined> {
  try {
    const pkgJsonPath = requireFromExecution.resolve('@larksuite/cli/package.json');
    const binDir = path.join(path.dirname(pkgJsonPath), 'bin');
    return (await pathExists(binDir)) ? binDir : undefined;
  } catch {
    return undefined;
  }
}

function resolveShortGlobalLarkHomeDir(globalLarkHome: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(globalLarkHome))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-home-${digest}`);
}

function prependPathEntry(currentPath: string | undefined, dir: string): string {
  const entries = (currentPath ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== dir);
  return [dir, ...entries].join(path.delimiter);
}

function appendPathEntry(currentPath: string | undefined, dir: string): string {
  const entries = (currentPath ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (entries.includes(dir)) {
    return entries.join(path.delimiter);
  }
  return [...entries, dir].join(path.delimiter);
}

const HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS: readonly RegExp[] = [
  /bwrap:\s*Creating new namespace failed:\s*(?:Function not implemented|Operation not permitted|Permission denied)/i,
  /bwrap:\s*No permissions to creating? new namespace/i,
  /bwrap:\s*setting up uid map:\s*(?:Operation not permitted|Permission denied)/i,
];

/**
 * Computes a deterministic short `/tmp/spv-<12hex>` mount path (`<= 21` chars) for a task's
 * `.runtime` directory so Linux `AF_UNIX` sockets (`sockaddr_un.sun_path <= 108` bytes) inside
 * `Herdr` never overflow regardless of `SPECOVO_HOME` or `changeSlug` length.
 */
export function resolveShortTaskRuntimeSocketDir(taskRuntimePath: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(taskRuntimePath))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-${digest}`);
}
export function isHostNamespaceSeccompBlocked(stderr: string, exitCode: number): boolean {
  if (exitCode === 0 || !stderr) {
    return false;
  }
  return HOST_SECCOMP_NAMESPACE_ERROR_PATTERNS.some((pattern) => pattern.test(stderr));
}

async function listSiblingEntriesExcept(dirPath: string, allowedName: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dirPath);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name !== allowedName && !name.startsWith(`${allowedName}.lock`))
    .sort()
    .map((name) => path.join(dirPath, name));
}

function appendMount(mounts: BwrapMountEntry[], args: string[], entry: BwrapMountEntry): void {
  mounts.push(entry);
  switch (entry.kind) {
    case 'ro-bind':
      args.push('--ro-bind', entry.src!, entry.dest);
      break;
    case 'ro-bind-try':
      args.push('--ro-bind-try', entry.src!, entry.dest);
      break;
    case 'bind':
      args.push('--bind', entry.src!, entry.dest);
      break;
    case 'dev':
      args.push('--dev', entry.dest);
      break;
    case 'tmpfs':
      args.push('--tmpfs', entry.dest);
      break;
    case 'remount-ro':
      args.push('--remount-ro', entry.dest);
      break;
  }
}

async function appendWritableWorktreeMounts(params: {
  mounts: BwrapMountEntry[];
  args: string[];
  worktreePath: string;
  primaryRepoPath: string;
  branchName: string;
  slug: string;
  protectedBranch?: string;
  lockPrimaryGitRefs: boolean;
}): Promise<void> {
  const {
    mounts,
    args,
    worktreePath,
    primaryRepoPath,
    branchName,
    slug,
    protectedBranch,
    lockPrimaryGitRefs,
  } = params;
  const { worktreeGitDir, commonGitDir } = await resolveWorktreeGitDirs(
    worktreePath,
    primaryRepoPath,
  );
  const { refParentDir, logParentDir } = await ensureLooseBranchRef(
    primaryRepoPath,
    commonGitDir,
    branchName,
  );

  // 1. Whole-worktree directory writable mount (permits atomic temp-file rename and `git mv`).
  appendMount(mounts, args, {
    kind: 'bind',
    src: worktreePath,
    dest: worktreePath,
  });

  // 2. Repository `.git/objects` writable so `git add` and `git commit` write blobs/trees/commits.
  const objectsDir = path.join(commonGitDir, 'objects');
  appendMount(mounts, args, {
    kind: 'bind',
    src: objectsDir,
    dest: objectsDir,
  });

  // 3. Dedicated `.git/worktrees/<wt-name>` writable for index.lock, HEAD, COMMIT_EDITMSG.
  appendMount(mounts, args, {
    kind: 'bind',
    src: worktreeGitDir,
    dest: worktreeGitDir,
  });

  // 4. Dedicated branch ref directory writable for `<slug>.lock` -> `<slug>` atomic ref updates,
  //    while read-only binding every sibling task's ref file in that directory.
  appendMount(mounts, args, {
    kind: 'bind',
    src: refParentDir,
    dest: refParentDir,
  });
  for (const siblingRefPath of await listSiblingEntriesExcept(refParentDir, slug)) {
    appendMount(mounts, args, {
      kind: 'ro-bind',
      src: siblingRefPath,
      dest: siblingRefPath,
    });
  }

  // 5. Dedicated branch reflog directory writable for commit reflog appends,
  //    while read-only binding sibling reflog files.
  appendMount(mounts, args, {
    kind: 'bind',
    src: logParentDir,
    dest: logParentDir,
  });
  for (const siblingLogPath of await listSiblingEntriesExcept(logParentDir, slug)) {
    appendMount(mounts, args, {
      kind: 'ro-bind',
      src: siblingLogPath,
      dest: siblingLogPath,
    });
  }

  // 6. Explicit defensive read-only locks on primary `.git/HEAD`, `refs/heads/<protectedBranch>`, and `packed-refs`
  //    whenever the caller does not hold project-level Git authority over `primaryRepoPath`.
  if (lockPrimaryGitRefs) {
    const primaryHeadFile = path.join(commonGitDir, 'HEAD');
    appendMount(mounts, args, {
      kind: 'ro-bind',
      src: primaryHeadFile,
      dest: primaryHeadFile,
    });

    if (protectedBranch) {
      const protectedRefFile = path.join(
        commonGitDir,
        'refs',
        'heads',
        ...protectedBranch.split('/'),
      );
      appendMount(mounts, args, {
        kind: 'ro-bind-try',
        src: protectedRefFile,
        dest: protectedRefFile,
      });
    }

    const packedRefsFile = path.join(commonGitDir, 'packed-refs');
    appendMount(mounts, args, {
      kind: 'ro-bind-try',
      src: packedRefsFile,
      dest: packedRefsFile,
    });
  }
}

/**
 * Evaluates effective visibility and write permission for any `candidatePath` against a
 * constructed `BwrapCommandSpec` mount table using Linux longest-prefix mount semantics.
 */
export function evaluateMountTableAccess(
  spec: BwrapCommandSpec,
  candidatePath: string,
  existingHostChecker?: (hostPath: string) => boolean,
): PathAccessEvaluation {
  const resolvedCandidate = path.resolve(candidatePath);

  interface SimMount {
    dest: string;
    kind: 'ro-bind' | 'bind' | 'dev' | 'tmpfs';
    writable: boolean;
  }

  const activeMounts: SimMount[] = [];

  for (const entry of spec.mounts) {
    const dest = path.resolve(entry.dest);

    if (entry.kind === 'ro-bind-try') {
      if (existingHostChecker && entry.src && !existingHostChecker(entry.src)) {
        continue;
      }
      activeMounts.push({ dest, kind: 'ro-bind', writable: false });
      continue;
    }

    if (entry.kind === 'remount-ro') {
      // `--remount-ro` remounts the most recent mountpoint at `dest` non-recursively.
      for (let i = activeMounts.length - 1; i >= 0; i -= 1) {
        if (activeMounts[i]!.dest === dest) {
          activeMounts[i]!.writable = false;
          break;
        }
      }
      continue;
    }

    if (entry.kind === 'tmpfs') {
      // Mounting a new tmpfs hides any previous mounts strictly beneath `dest`.
      for (let i = activeMounts.length - 1; i >= 0; i -= 1) {
        if (isPathEqualOrInside(activeMounts[i]!.dest, dest)) {
          activeMounts.splice(i, 1);
        }
      }
      activeMounts.push({ dest, kind: 'tmpfs', writable: true });
      continue;
    }

    if (entry.kind === 'ro-bind') {
      activeMounts.push({ dest, kind: 'ro-bind', writable: false });
    } else if (entry.kind === 'bind') {
      activeMounts.push({ dest, kind: 'bind', writable: true });
    } else if (entry.kind === 'dev') {
      activeMounts.push({ dest, kind: 'dev', writable: true });
    }
  }

  // Find the last deepest matching mount covering `resolvedCandidate`.
  let best: SimMount | undefined;
  for (const m of activeMounts) {
    if (isPathEqualOrInside(resolvedCandidate, m.dest)) {
      if (!best || m.dest.length >= best.dest.length) {
        best = m;
      }
    }
  }

  if (!best) {
    return {
      candidatePath: resolvedCandidate,
      visible: false,
      writable: false,
      matchedMountDest: '/',
      effectiveKind: 'ro-bind',
    };
  }

  // If covered by a `tmpfs` (other than writable scratch `/tmp`), only explicitly created
  // child mountpoint parent directories exist inside that masked tmpfs; host files like
  // `SPECOVO_HOME/config.jsonc` or sibling worktrees do not exist inside the tmpfs.
  if (best.kind === 'tmpfs' && best.dest !== '/tmp') {
    const isAutoCreatedMountParent = activeMounts.some(
      (child) =>
        child !== best &&
        isPathEqualOrInside(child.dest, best.dest) &&
        isPathEqualOrInside(child.dest, resolvedCandidate),
    );
    return {
      candidatePath: resolvedCandidate,
      visible: isAutoCreatedMountParent || resolvedCandidate === best.dest,
      writable: best.writable,
      matchedMountDest: best.dest,
      effectiveKind: isAutoCreatedMountParent ? 'tmpfs' : 'masked-child',
    };
  }

  return {
    candidatePath: resolvedCandidate,
    visible: true,
    writable: best.writable,
    matchedMountDest: best.dest,
    effectiveKind: best.kind,
  };
}

/**
 * Unified outer Linux `bwrap` (`bubblewrap`) `bash` tool wrapper enforcing whole-worktree
 * stage write ceilings (`pre_gate_1`, `post_gate_1`, `post_gate_2_sync`), preserving `/proc`
 * without `unshare`-blocking `seccomp` so nested CLI sandboxes (`codex`, `claude`, `agy`)
 * work seamlessly, and running the deterministic pre-sync `spec/` guard.
 */
export class BwrapSandbox {
  private readonly defaultBwrapBinary: string;
  private readonly defaultBashBinary: string;

  public constructor(options?: { bwrapBinary?: string; bashBinary?: string }) {
    this.defaultBwrapBinary = validateBwrapBinary(options?.bwrapBinary ?? '/usr/bin/bwrap');
    this.defaultBashBinary = validateBashBinary(options?.bashBinary ?? '/bin/bash');
  }

  /**
   * Builds and validates the deterministic `bwrap` command specification and mount table
   * for a given task and stage ceiling.
   */
  public async buildCommandSpec(options: BwrapBuildOptions): Promise<BwrapCommandSpec> {
    const { project, task, stage, command } = options;
    validateSafeIdentifier(project.name, 'project.name');
    validateSafeIdentifier(task.slug, 'task.slug');

    // 1. Deterministic backend Maintainer stage ceiling authorization check.
    assertStageCeilingAuthorized(project, task, stage, options.maintainerId);

    const bwrapBinary = options.bwrapBinary
      ? validateBwrapBinary(options.bwrapBinary)
      : this.defaultBwrapBinary;
    const bashBinary = options.bashBinary
      ? validateBashBinary(options.bashBinary)
      : this.defaultBashBinary;

    const manager = new DualWorktreeManager({ specovoHome: options.specovoHome });
    const specovoHome = manager.specovoHome;
    const specRepoPath = manager.getSpecRepoPath(project.name);
    const projectMemoryPath = manager.paths.projectMemoryPath(project.name);
    const targetCodeRepoPath = path.resolve(project.repoPath);

    const specWorktreePath = task.specWorktreePath
      ? assertWithinBoundary(
          task.specWorktreePath,
          manager.getTaskWorktreeRoot(project.name, task.slug),
          'task.specWorktreePath',
          { allowEqual: false },
        )
      : manager.getSpecWorktreePath(project.name, task.slug);

    const hasSpecWorktree = await isGitRepository(specWorktreePath);
    if (!hasSpecWorktree && stage !== 'read_only') {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Spec worktree "${specWorktreePath}" is not provisioned for workflow "${task.slug}".`,
      );
    }

    let codeWorktreePath: string | undefined;
    const candidateCodeWt = task.codeWorktreePath
      ? assertWithinBoundary(
          task.codeWorktreePath,
          manager.getTaskWorktreeRoot(project.name, task.slug),
          'task.codeWorktreePath',
          { allowEqual: false },
        )
      : manager.getCodeWorktreePath(project.name, task.slug);

    if (stage === 'post_gate_1' || stage === 'post_gate_2_sync') {
      if (stage === 'post_gate_1') {
        if (!(await isGitRepository(candidateCodeWt))) {
          throw new WorktreeError(
            'WORKTREE_ERROR',
            `Code worktree "${candidateCodeWt}" must be provisioned before entering "post_gate_1" sandbox.`,
          );
        }
        codeWorktreePath = candidateCodeWt;
      } else if (await isGitRepository(candidateCodeWt)) {
        codeWorktreePath = candidateCodeWt;
      }
    } else if (stage === 'read_only' && (await isGitRepository(candidateCodeWt))) {
      codeWorktreePath = candidateCodeWt;
    }

    const mounts: BwrapMountEntry[] = [];
    const args: string[] = ['--die-with-parent'];

    // Base root read-only filesystem + full `/proc` hierarchy (without subpath masks or seccomp
    // filters blocking nested `unshare`/`clone` for codex/claude/agy native `--sandbox`).
    appendMount(mounts, args, { kind: 'ro-bind', src: '/', dest: '/' });
    appendMount(mounts, args, { kind: 'bind', src: '/proc', dest: '/proc' });
    appendMount(mounts, args, { kind: 'dev', dest: '/dev' });
    appendMount(mounts, args, { kind: 'tmpfs', dest: '/tmp' });

    // Expose the host-signed internal `specovo-bot` Unix socket strictly to `orchestrator`
    // (never to `subagent_internal` or `subagent_cli` harnesses).
    if (options.callerRole === 'orchestrator' && options.extraEnv?.SPECOVO_BOT_SOCK) {
      const candidateSock = path.resolve(options.extraEnv.SPECOVO_BOT_SOCK);
      if (
        isPathEqualOrInside(candidateSock, os.tmpdir()) &&
        (await pathExists(candidateSock))
      ) {
        appendMount(mounts, args, {
          kind: 'bind',
          src: candidateSock,
          dest: candidateSock,
        });
      }
    }

    // Mask any unrelated project directories outside SPECOVO_HOME and remount them read-only
    // so reads see an empty directory (`ENOENT`) and writes fail immediately with `EROFS`,
    // while also collecting configured Feishu secret env-var names.
    const discoveredSiblingProjectRepos: string[] = [];
    const discoveredSecretEnvVars = new Set<string>(['FEISHU_APP_SECRET']);
    if (options.globalAppSecretEnvVar) {
      discoveredSecretEnvVars.add(options.globalAppSecretEnvVar);
    }
    if (project.appSecretEnvVar) {
      discoveredSecretEnvVars.add(project.appSecretEnvVar);
    }
    try {
      if (manager.store.hasFeishuConfig()) {
        const feishuCfg = manager.store.readFeishuConfig();
        if (feishuCfg.appSecretEnvVar) {
          discoveredSecretEnvVars.add(feishuCfg.appSecretEnvVar);
        }
      }
      for (const otherId of manager.store.listProjectIds()) {
        const otherCfg = manager.store.readProjectConfig(otherId);
        if (otherId !== project.name) {
          discoveredSiblingProjectRepos.push(otherCfg.repoPath);
        }
      }
    } catch {
      // Optional store auto-discovery when SPECOVO_HOME has initialized configs.
    }

    const combinedMaskedPaths = new Set<string>([
      ...discoveredSiblingProjectRepos,
      ...(options.additionalMaskedPaths ?? []),
    ]);

    for (const rawMaskPath of combinedMaskedPaths) {
      const resolvedMask = path.resolve(rawMaskPath);
      if (
        resolvedMask === '/' ||
        resolvedMask === targetCodeRepoPath ||
        isPathEqualOrInside(targetCodeRepoPath, resolvedMask) ||
        isPathEqualOrInside(specovoHome, resolvedMask)
      ) {
        continue;
      }
      appendMount(mounts, args, { kind: 'tmpfs', dest: resolvedMask });
      appendMount(mounts, args, { kind: 'remount-ro', dest: resolvedMask });
    }

    // Mask entire SPECOVO_HOME (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`,
    // `projects/*/config.jsonc`, `projects/*/project.jsonc`, `projects/*/state/`, `durable/`,
    // `lark-home/`, and sibling worktrees).
    appendMount(mounts, args, { kind: 'tmpfs', dest: specovoHome });

    // Fail-closed default: untrusted callers without explicit `callerRole` run with the strictest
    // external harness ceiling (`subagent_cli`).
    const callerRole: SandboxCallerRole = options.callerRole ?? 'subagent_cli';
    const isInternalAgent = callerRole === 'orchestrator' || callerRole === 'subagent_internal';
    const allowOrchestratorProjectWrite =
      callerRole === 'orchestrator' && options.projectWriteAuthorized === true;

    // Expose actor-scoped platform skills strictly read-only:
    // - `orchestrator`: mounts ONLY `SPECOVO_HOME/skills/workflow`
    // - `subagent_internal`: mounts `SPECOVO_HOME/skills/workflow` + `SPECOVO_HOME/skills/subagent`
    // - `subagent_cli` (Herdr / external harnesses): mounts ONLY `SPECOVO_HOME/skills/development`
    const mountedSkillDirs: string[] =
      callerRole === 'orchestrator'
        ? [manager.paths.workflowSkillsDir]
        : callerRole === 'subagent_internal'
          ? [manager.paths.workflowSkillsDir, manager.paths.subagentSkillsDir]
          : [manager.paths.developmentSkillsDir];

    for (const skillMountPath of mountedSkillDirs) {
      appendMount(mounts, args, {
        kind: 'ro-bind-try',
        src: skillMountPath,
        dest: skillMountPath,
      });
    }

    // Always mask the host user's personal `~/.lark-cli` and `~/.local/share/lark-cli` whenever those
    // directories exist on the host so personal host `lark-cli` sessions never leak into any sandbox.
    const hostHome = path.resolve(os.homedir());
    const hostLarkCliDir = path.join(hostHome, '.lark-cli');
    const hostLarkDataDir = path.join(hostHome, '.local', 'share', 'lark-cli');
    const [hasHostLarkCliDir, hasHostLarkDataDir] = await Promise.all([
      pathExists(hostLarkCliDir),
      pathExists(hostLarkDataDir),
    ]);

    if (hasHostLarkCliDir) {
      appendMount(mounts, args, { kind: 'tmpfs', dest: hostLarkCliDir });
      appendMount(mounts, args, { kind: 'remount-ro', dest: hostLarkCliDir });
    }
    if (hasHostLarkDataDir) {
      appendMount(mounts, args, { kind: 'tmpfs', dest: hostLarkDataDir });
      appendMount(mounts, args, { kind: 'remount-ro', dest: hostLarkDataDir });
    }

    // Mount the single global isolated `lark-cli` profile (`SPECOVO_HOME/lark-home`) read-write
    // (for refreshed `tenant_access_token` caching) strictly for internal `pi-durable` agents.
    let syntheticLarkHome: string | undefined;
    if (isInternalAgent) {
      const globalLarkHome = manager.paths.larkHomeDir;
      const globalLarkCliDir = path.join(globalLarkHome, '.lark-cli');
      const globalLarkDataDir = path.join(globalLarkHome, '.local', 'share', 'lark-cli');
      const [hasGlobalLarkCliDir, hasGlobalLarkDataDir] = await Promise.all([
        pathExists(globalLarkCliDir),
        pathExists(globalLarkDataDir),
      ]);

      if (hasGlobalLarkCliDir || hasGlobalLarkDataDir) {
        const canBindDirectlyOntoHostHome =
          (!hasGlobalLarkCliDir || hasHostLarkCliDir) &&
          (!hasGlobalLarkDataDir || hasHostLarkDataDir);

        if (canBindDirectlyOntoHostHome) {
          if (hasGlobalLarkCliDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkCliDir,
              dest: hostLarkCliDir,
            });
          }
          if (hasGlobalLarkDataDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkDataDir,
              dest: hostLarkDataDir,
            });
          }
        } else {
          // Under `--ro-bind / /`, `bwrap` cannot mkdir new mountpoints directly in read-only `$HOME`
          // when the host has no `~/.lark-cli` or `~/.local/share/lark-cli`. Bind them into a
          // deterministic synthetic HOME beneath writable `/tmp` and preserve Git config read-only.
          syntheticLarkHome = resolveShortGlobalLarkHomeDir(globalLarkHome);
          if (hasGlobalLarkCliDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkCliDir,
              dest: path.posix.join(syntheticLarkHome, '.lark-cli'),
            });
          }
          if (hasGlobalLarkDataDir) {
            appendMount(mounts, args, {
              kind: 'bind',
              src: globalLarkDataDir,
              dest: path.posix.join(syntheticLarkHome, '.local', 'share', 'lark-cli'),
            });
          }
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.gitconfig'),
            dest: path.posix.join(syntheticLarkHome, '.gitconfig'),
          });
          appendMount(mounts, args, {
            kind: 'ro-bind-try',
            src: path.join(hostHome, '.config', 'git'),
            dest: path.posix.join(syntheticLarkHome, '.config', 'git'),
          });
          if (allowOrchestratorProjectWrite) {
            appendMount(mounts, args, {
              kind: 'ro-bind-try',
              src: path.join(hostHome, '.ssh'),
              dest: path.posix.join(syntheticLarkHome, '.ssh'),
            });
            appendMount(mounts, args, {
              kind: 'ro-bind-try',
              src: path.join(hostHome, '.git-credentials'),
              dest: path.posix.join(syntheticLarkHome, '.git-credentials'),
            });
          }
        }
      }
    }

    // Mount shared per-project `MEMORY.md` strictly for `Orchestrator` (writable on Maintainer/pre-init Admin
    // turns, read-only on Member turns; masked completely from `Subagent`/`Coder`/`Reviewer`).
    if (callerRole === 'orchestrator' && (await pathExists(projectMemoryPath))) {
      appendMount(mounts, args, {
        kind: allowOrchestratorProjectWrite ? 'bind' : 'ro-bind',
        src: projectMemoryPath,
        dest: projectMemoryPath,
      });
    }

    // `Spec Repo` primary checkout is ALWAYS strictly read-only for all roles (single-trunk `main`).
    if (await isGitRepository(specRepoPath)) {
      appendMount(mounts, args, {
        kind: 'ro-bind',
        src: specRepoPath,
        dest: specRepoPath,
      });
    }

    // `Target Code Repo` primary checkout:
    // - `Orchestrator` on verified `Maintainer` (or pre-init `Global Admin`) turns gets writable project-level Git access
    // - `Member` `Orchestrator`, `Subagent`, `Coder`, and `Reviewer` see primary checkout strictly read-only.
    const hasTargetCodeRepo = await isGitRepository(targetCodeRepoPath);
    if (hasTargetCodeRepo) {
      appendMount(mounts, args, {
        kind: allowOrchestratorProjectWrite ? 'bind' : 'ro-bind',
        src: targetCodeRepoPath,
        dest: targetCodeRepoPath,
      });
    }

    let taskArtifactsPath: string | undefined;
    let taskRuntimePath: string | undefined;
    let shortRuntimeMount: string | undefined;

    if (stage === 'read_only') {
      // No workflow worktree writes; only `/tmp` (plus `MEMORY.md` & `Target Code Repo` when `allowOrchestratorProjectWrite`) is writable.
      if (hasSpecWorktree) {
        appendMount(mounts, args, {
          kind: 'ro-bind',
          src: specWorktreePath,
          dest: specWorktreePath,
        });
      }
      if (codeWorktreePath) {
        appendMount(mounts, args, {
          kind: 'ro-bind',
          src: codeWorktreePath,
          dest: codeWorktreePath,
        });
      }
    } else {
      // Mount Spec worktree writable across `pre_gate_1`, `post_gate_1`, and `post_gate_2_sync`
      // paired with `.git/objects`, `.git/worktrees/<wt>`, and dedicated branch ref (keeping `Spec Repo` `main` locked).
      await appendWritableWorktreeMounts({
        mounts,
        args,
        worktreePath: specWorktreePath,
        primaryRepoPath: specRepoPath,
        branchName: manager.getSpecBranchName(task.slug),
        slug: task.slug,
        protectedBranch: SPEC_REPO_BRANCH,
        lockPrimaryGitRefs: true,
      });

      // Mount Code worktree writable strictly in `post_gate_1` (and `post_gate_2_sync` when present),
      // paired with the workflow-scoped surviving verification artifacts directory (`worktrees/<slug>/artifacts`)
      // and workflow-scoped Herdr socket/runtime directory (`worktrees/<slug>/.runtime`) outside both Git trees.
      if (codeWorktreePath) {
        await appendWritableWorktreeMounts({
          mounts,
          args,
          worktreePath: codeWorktreePath,
          primaryRepoPath: targetCodeRepoPath,
          branchName: manager.getCodeBranchName(task.slug),
          slug: task.slug,
          protectedBranch: task.codeTargetBranch,
          lockPrimaryGitRefs: !allowOrchestratorProjectWrite,
        });
        taskArtifactsPath = manager.getTaskArtifactsPath(project.name, task.slug);
        await fs.mkdir(taskArtifactsPath, { recursive: true });
        appendMount(mounts, args, {
          kind: 'bind',
          src: taskArtifactsPath,
          dest: taskArtifactsPath,
        });
        if (stage === 'post_gate_1' || stage === 'post_gate_2_sync') {
          taskRuntimePath = manager.getTaskRuntimePath(project.name, task.slug);
          await fs.mkdir(taskRuntimePath, { recursive: true });
          appendMount(mounts, args, {
            kind: 'bind',
            src: taskRuntimePath,
            dest: taskRuntimePath,
          });
          shortRuntimeMount = resolveShortTaskRuntimeSocketDir(taskRuntimePath);
          appendMount(mounts, args, {
            kind: 'bind',
            src: taskRuntimePath,
            dest: shortRuntimeMount,
          });
        }
      }
    }

    // Remount the SPECOVO_HOME tmpfs superblock read-only (non-recursive in bwrap) so attempts
    // to create `SPECOVO_HOME/config.jsonc` or sibling directories fail with `EROFS`/`ENOENT`
    // while the separate `--bind` worktree mountpoints remain writable.
    appendMount(mounts, args, { kind: 'remount-ro', dest: specovoHome });

    const defaultCwd =
      stage === 'post_gate_1' && codeWorktreePath
        ? codeWorktreePath
        : hasSpecWorktree
          ? specWorktreePath
          : targetCodeRepoPath;
    const effectiveCwd = options.cwd ? path.resolve(options.cwd) : defaultCwd;

    const allowedCwdRoots = [
      specWorktreePath,
      targetCodeRepoPath,
      specRepoPath,
      ...mountedSkillDirs,
      '/tmp',
    ];
    if (codeWorktreePath) {
      allowedCwdRoots.push(codeWorktreePath);
    }
    if (taskArtifactsPath) {
      allowedCwdRoots.push(taskArtifactsPath);
    }
    if (taskRuntimePath) {
      allowedCwdRoots.push(taskRuntimePath);
    }
    if (!allowedCwdRoots.some((root) => isPathEqualOrInside(effectiveCwd, root))) {
      throw new WorktreeError(
        'WORKTREE_ERROR',
        `Sandbox working directory "${effectiveCwd}" is outside accessible task repositories.`,
      );
    }

    args.push('--chdir', effectiveCwd, '--', bashBinary, '-c', command);

    if (callerRole !== 'orchestrator') {
      discoveredSecretEnvVars.add('SPECOVO_BOT_SOCK');
      discoveredSecretEnvVars.add('SPECOVO_BOT_TOKEN');
    }

    const env = buildSanitizedSandboxEnv(process.env, {
      projectAppSecretEnvVar: project.appSecretEnvVar,
      blockedEnvVars: discoveredSecretEnvVars,
      extraEnv: options.extraEnv,
    });

    if (callerRole !== 'orchestrator' && options.extraEnv?.SPECOVO_SKILLS_DIR === undefined) {
      env.SPECOVO_SKILLS_DIR = manager.paths.developmentSkillsDir;
    }
    if (taskArtifactsPath && options.extraEnv?.SPECOVO_PROOF_ARTIFACTS_DIR === undefined) {
      env.SPECOVO_PROOF_ARTIFACTS_DIR = taskArtifactsPath;
    }

    if (isInternalAgent) {
      if (syntheticLarkHome) {
        if (options.extraEnv?.HOME === undefined) {
          env.HOME = syntheticLarkHome;
        }
        if (options.extraEnv?.XDG_DATA_HOME === undefined) {
          env.XDG_DATA_HOME = path.posix.join(syntheticLarkHome, '.local', 'share');
        }
      }
      const larkCliBinDir = await resolvePackagedLarkCliBinDir();
      if (larkCliBinDir) {
        env.PATH = prependPathEntry(env.PATH, larkCliBinDir);
      }
    }

    if (callerRole === 'subagent_internal' && shortRuntimeMount) {
      const defaultHerdrSocket = path.posix.join(shortRuntimeMount, 'h.sock');
      const defaultHerdrConfig = path.posix.join(shortRuntimeMount, 'c.toml');
      if (options.extraEnv?.HERDR_ENV === undefined) {
        env.HERDR_ENV = '1';
      }
      if (options.extraEnv?.HERDR_SOCKET_PATH === undefined) {
        env.HERDR_SOCKET_PATH = defaultHerdrSocket;
      }
      if (options.extraEnv?.HC_SOCKET === undefined) {
        env.HC_SOCKET = defaultHerdrSocket;
      }
      if (options.extraEnv?.HERDR_CONFIG_PATH === undefined) {
        env.HERDR_CONFIG_PATH = defaultHerdrConfig;
      }
      const hostLocalBinDir = path.join(hostHome, '.local', 'bin');
      if (await pathExists(hostLocalBinDir)) {
        env.PATH = appendPathEntry(env.PATH, hostLocalBinDir);
      }
    }

    return {
      binary: bwrapBinary,
      args,
      mounts,
      cwd: effectiveCwd,
      stage,
      env,
    };
  }

  /**
   * Executes a `bash` command inside the unified outer `bwrap` sandbox and enforces
   * the deterministic pre-sync `spec/` immutability guard prior to `post_gate_2_sync`.
   */
  public async executeBash(options: BwrapExecOptions): Promise<BwrapExecResult> {
    const spec = await this.buildCommandSpec(options);
    const manager = new DualWorktreeManager({ specovoHome: options.specovoHome });
    const specWorktreePath = options.task.specWorktreePath
      ? path.resolve(options.task.specWorktreePath)
      : manager.getSpecWorktreePath(options.project.name, options.task.slug);

    const execResult = await new Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      cancelled: boolean;
    }>((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve({
          exitCode: 130,
          stdout: '',
          stderr: 'Sandbox command aborted before launch.',
          timedOut: false,
          cancelled: true,
        });
        return;
      }

      const child = spawn(spec.binary, spec.args, {
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        options.onOutput?.(chunk.toString('utf8'), 'stdout');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
        options.onOutput?.(chunk.toString('utf8'), 'stderr');
      });

      const timeoutHandle =
        options.timeoutMs && options.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGKILL');
            }, options.timeoutMs)
          : undefined;

      const onAbort = (): void => {
        cancelled = true;
        child.kill('SIGKILL');
      };

      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        options.signal?.removeEventListener('abort', onAbort);
      };

      child.on('error', (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code) => {
        cleanup();
        if (!settled) {
          settled = true;
          resolve({
            exitCode: typeof code === 'number' ? code : cancelled ? 130 : 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            timedOut,
            cancelled,
          });
        }
      });
    });

    const namespaceBlocked = isHostNamespaceSeccompBlocked(
      execResult.stderr,
      execResult.exitCode,
    );

    let preSyncGuardResult;
    const shouldEnforcePreSyncGuard =
      (options.enforcePreSyncGuard ?? true) &&
      options.stage !== 'post_gate_2_sync' &&
      options.stage !== 'read_only';

    if (shouldEnforcePreSyncGuard) {
      // Only untrusted external CLI / Subagent runs (`callerRole !== 'orchestrator'`) are locked
      // against `changes/<slug>/{proposal.md,specs/**}` post-Gate-1; `Orchestrator` (`Bot`) is
      // authorized to author and commit `changes/<slug>/` revisions while baseline living `spec/`
      // (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/archive/**`) stays locked for all.
      const effectiveCallerRole: SandboxCallerRole = options.callerRole ?? 'subagent_cli';
      const postGateApprovedSha =
        options.stage === 'post_gate_1' && effectiveCallerRole !== 'orchestrator'
          ? (options.task.latestApprovedSpecCommitSha ?? options.task.gate1ApprovedSpecCommitSha)
          : undefined;
      const guardOptions = {
        specWorktreePath,
        baseBranch: SPEC_REPO_BRANCH,
        ...(postGateApprovedSha
          ? { approvedGate1CommitSha: postGateApprovedSha, slug: options.task.slug }
          : {}),
      };
      if (options.throwOnPreSyncViolation ?? true) {
        preSyncGuardResult = await enforcePreSyncSpecGuard(guardOptions);
      } else {
        preSyncGuardResult = await checkPreSyncSpecImmutability({
          ...guardOptions,
          restoreOnViolation: true,
        });
      }
    }

    return {
      ...execResult,
      namespaceBlockedByHostSeccomp: namespaceBlocked,
      preSyncGuard: preSyncGuardResult,
    };
  }

  /**
   * Creates a `SandboxedBashExecutor`-compatible function wired directly to `SpecovoStore`
   * for `pi-durable` `Orchestrator` and `Subagent` unified `bash` tool execution.
   */
  public createStoreBackedBashExecutor(store: SpecovoStore) {
    return async (request: {
      readonly command: string;
      readonly cwd: string;
      readonly stage: BwrapBuildOptions['stage'];
      readonly callerRole?: BwrapExecOptions['callerRole'];
      readonly projectId: string;
      readonly changeSlug?: string;
      readonly specWorktreePath?: string;
      readonly codeWorktreePath?: string;
      readonly projectWriteAuthorized?: boolean;
      readonly env?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
    }): Promise<BwrapExecResult> => {
      const project = store.readProjectConfig(request.projectId);
      const slug = request.changeSlug;
      if (!slug && request.stage !== 'read_only') {
        throw new WorktreeError(
          'WORKTREE_ERROR',
          `Sandboxed bash execution in project "${request.projectId}" requires a workflow changeSlug.`,
        );
      }
      const task: BwrapBuildOptions['task'] = slug
        ? (() => {
            try {
              return store.readWorkflowState(request.projectId, slug);
            } catch (err) {
              if (request.stage === 'read_only') {
                return {
                  slug,
                  project: request.projectId,
                  stage: 'intake' as const,
                };
              }
              throw err;
            }
          })()
        : {
            slug: 'read-only-explore',
            project: request.projectId,
            stage: 'intake',
          };
      if (request.callerRole === 'orchestrator') {
        store.ensureProjectMemoryFile(request.projectId);
      }
      return this.executeBash({
        specovoHome: store.homeDir,
        project,
        task: {
          ...task,
          ...(request.specWorktreePath ? { specWorktreePath: request.specWorktreePath } : {}),
          ...(request.codeWorktreePath ? { codeWorktreePath: request.codeWorktreePath } : {}),
        },
        stage: request.stage,
        callerRole: request.callerRole,
        projectWriteAuthorized: request.projectWriteAuthorized,
        command: request.command,
        cwd: request.cwd,
        extraEnv: request.env,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        onOutput: request.onOutput,
        throwOnPreSyncViolation: false,
      });
    };
  }
}

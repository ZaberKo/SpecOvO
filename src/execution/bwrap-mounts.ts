import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SpecovoPaths } from '../storage/index.js';
import { isGitRepository } from './git.js';
import { isPathEqualOrInside } from './security.js';
import type {
  BwrapCommandSpec,
  BwrapMountEntry,
  ExecutionChangeState,
  ExecutionProjectConfig,
  PathAccessEvaluation,
  SandboxCallerRole,
} from './types.js';

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function resolveHostHerdrDirs(
  hostHome: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly primaryConfigDir: string;
  readonly defaultStateDir: string;
  readonly extraBindDirs: readonly string[];
} {
  const defaultConfigDir = path.join(hostHome, '.config', 'herdr');
  const defaultStateDir = path.join(hostHome, '.local', 'state', 'herdr');
  const extra = new Set<string>();

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && path.isAbsolute(xdgConfigHome)) {
    const candidate = path.join(path.resolve(xdgConfigHome), 'herdr');
    if (candidate !== defaultConfigDir) {
      extra.add(candidate);
    }
  }

  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome && path.isAbsolute(xdgStateHome)) {
    const candidate = path.join(path.resolve(xdgStateHome), 'herdr');
    if (candidate !== defaultConfigDir) {
      extra.add(candidate);
    }
  }

  if (defaultStateDir !== defaultConfigDir) {
    extra.add(defaultStateDir);
  }

  return {
    primaryConfigDir: defaultConfigDir,
    defaultStateDir,
    extraBindDirs: [...extra],
  };
}

export function resolveShortGlobalLarkHomeDir(globalLarkHome: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(globalLarkHome))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-home-${digest}`);
}

/**
 * Computes a deterministic short `/tmp/spv-<12hex>` mount path (`<= 21` chars) for a workflow's
 * `.runtime` directory so Linux `AF_UNIX` sockets (`sockaddr_un.sun_path <= 108` bytes) inside
 * `Herdr` never overflow regardless of `SPECOVO_HOME` or workflow `slug` length.
 */
export function resolveShortTaskRuntimeSocketDir(taskRuntimePath: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(path.resolve(taskRuntimePath))
    .digest('hex')
    .slice(0, 12);
  return path.posix.join('/tmp', `spv-${digest}`);
}

export function appendMount(
  mounts: BwrapMountEntry[],
  args: string[],
  entry: BwrapMountEntry,
): void {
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
      for (let i = activeMounts.length - 1; i >= 0; i -= 1) {
        if (activeMounts[i]!.dest === dest) {
          activeMounts[i]!.writable = false;
          break;
        }
      }
      continue;
    }

    if (entry.kind === 'tmpfs') {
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
 * Mounts base root read-only filesystem, full `/proc` hierarchy (without seccomp filters blocking
 * nested `unshare`/`clone` for external coding harness sandboxes), `/dev`, and ephemeral `/tmp`.
 */
export function mountBaseRootFilesystem(mounts: BwrapMountEntry[], args: string[]): void {
  appendMount(mounts, args, { kind: 'ro-bind', src: '/', dest: '/' });
  appendMount(mounts, args, { kind: 'bind', src: '/proc', dest: '/proc' });
  appendMount(mounts, args, { kind: 'dev', dest: '/dev' });
  appendMount(mounts, args, { kind: 'tmpfs', dest: '/tmp' });
}

/**
 * Masks managed `reposDir` and sibling project repositories / custom masked paths.
 */
export async function mountMaskedReposAndSiblingPaths(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly specovoHome: string;
  readonly targetCodeRepoPath?: string;
  readonly configuredReposDir?: string;
  readonly discoveredSiblingProjectRepos: readonly string[];
  readonly additionalMaskedPaths?: readonly string[];
}): Promise<string | undefined> {
  const {
    mounts,
    args,
    specovoHome,
    targetCodeRepoPath,
    configuredReposDir,
    discoveredSiblingProjectRepos,
    additionalMaskedPaths,
  } = params;

  let maskedReposDirToRemountRo: string | undefined;
  if (
    configuredReposDir &&
    configuredReposDir !== '/' &&
    !isPathEqualOrInside(specovoHome, configuredReposDir) &&
    (await pathExists(configuredReposDir))
  ) {
    if (!targetCodeRepoPath || targetCodeRepoPath !== configuredReposDir) {
      appendMount(mounts, args, { kind: 'tmpfs', dest: configuredReposDir });
      maskedReposDirToRemountRo = configuredReposDir;
    }
  }

  const combinedMaskedPaths = new Set<string>([
    ...discoveredSiblingProjectRepos,
    ...(additionalMaskedPaths ?? []),
  ]);

  for (const rawMaskPath of combinedMaskedPaths) {
    const resolvedMask = path.resolve(rawMaskPath);
    if (
      resolvedMask === '/' ||
      isPathEqualOrInside(specovoHome, resolvedMask) ||
      (targetCodeRepoPath &&
        (resolvedMask === targetCodeRepoPath ||
          isPathEqualOrInside(targetCodeRepoPath, resolvedMask))) ||
      (maskedReposDirToRemountRo &&
        isPathEqualOrInside(resolvedMask, maskedReposDirToRemountRo))
    ) {
      continue;
    }
    if (!(await pathExists(resolvedMask))) {
      continue;
    }
    appendMount(mounts, args, { kind: 'tmpfs', dest: resolvedMask });
    appendMount(mounts, args, { kind: 'remount-ro', dest: resolvedMask });
  }

  return maskedReposDirToRemountRo;
}

/**
 * Masks entire `SPECOVO_HOME` (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `durable/`,
 * `run/`, `lark-home/`, and all sibling `projects/*`) and selectively binds `SPECOVO_BOT_SOCK`
 * strictly for `orchestrator` (plus `lark-home` for internal agents when present).
 */
export async function mountMaskedSpecovoHomeAndBotSocket(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly specovoHome: string;
  readonly paths: SpecovoPaths;
  readonly callerRole: SandboxCallerRole;
  readonly isInternalAgent: boolean;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<boolean> {
  const { mounts, args, specovoHome, paths, callerRole, isInternalAgent, extraEnv } = params;

  appendMount(mounts, args, { kind: 'tmpfs', dest: specovoHome });

  if (callerRole === 'orchestrator' && extraEnv?.SPECOVO_BOT_SOCK) {
    const candidateSock = path.resolve(extraEnv.SPECOVO_BOT_SOCK);
    const isAllowedBotSock =
      candidateSock.endsWith('.sock') &&
      (isPathEqualOrInside(candidateSock, paths.runDir) ||
        isPathEqualOrInside(candidateSock, os.tmpdir()) ||
        isPathEqualOrInside(candidateSock, '/tmp')) &&
      (!isPathEqualOrInside(candidateSock, specovoHome) ||
        isPathEqualOrInside(candidateSock, paths.runDir));
    if (isAllowedBotSock && (await pathExists(candidateSock))) {
      appendMount(mounts, args, {
        kind: 'bind',
        src: candidateSock,
        dest: candidateSock,
      });
    }
  }

  let hasGlobalLarkHome = false;
  if (isInternalAgent && (await pathExists(paths.larkHomeDir))) {
    hasGlobalLarkHome = true;
    appendMount(mounts, args, {
      kind: 'bind',
      src: paths.larkHomeDir,
      dest: paths.larkHomeDir,
    });
  }

  return hasGlobalLarkHome;
}

/**
 * Exposes actor-scoped platform skills strictly read-only:
 * - `orchestrator`: `SPECOVO_HOME/skills/workflow`
 * - `subagent_internal`: `SPECOVO_HOME/skills/workflow` + `SPECOVO_HOME/skills/subagent`
 * - `subagent_cli` (Herdr / external harnesses): `SPECOVO_HOME/skills/development` ONLY
 */
export function mountActorScopedSkills(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly paths: SpecovoPaths;
  readonly callerRole: SandboxCallerRole;
}): string[] {
  const { mounts, args, paths, callerRole } = params;
  const mountedSkillDirs: string[] =
    callerRole === 'orchestrator'
      ? [paths.workflowSkillsDir]
      : callerRole === 'subagent_internal'
        ? [paths.workflowSkillsDir, paths.subagentSkillsDir]
        : [paths.developmentSkillsDir];

  for (const skillMountPath of mountedSkillDirs) {
    appendMount(mounts, args, {
      kind: 'ro-bind-try',
      src: skillMountPath,
      dest: skillMountPath,
    });
  }

  return mountedSkillDirs;
}

/**
 * Masks host personal credential directories (`~/.pi`, `$PI_CODING_AGENT_DIR`, `~/.lark-cli`,
 * `~/.config/lark-cli`, `~/.local/share/lark-cli`) whenever present on disk, and mounts isolated
 * `SPECOVO_HOME/lark-home` onto host or synthetic `/tmp/spv-home-*` for internal agents.
 */
export async function mountHostSecretMasksAndIsolatedLarkHome(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly hostHome: string;
  readonly specovoHome: string;
  readonly paths: SpecovoPaths;
  readonly isInternalAgent: boolean;
  readonly targetCodeRepoPath?: string;
  readonly maskedReposDirToRemountRo?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{ readonly syntheticLarkHome?: string }> {
  const {
    mounts,
    args,
    hostHome,
    specovoHome,
    paths,
    isInternalAgent,
    targetCodeRepoPath,
    maskedReposDirToRemountRo,
    env = process.env,
  } = params;

  const hostPiDir = path.join(hostHome, '.pi');
  const customPiDir = env.PI_CODING_AGENT_DIR?.trim()
    ? path.resolve(env.PI_CODING_AGENT_DIR.trim())
    : undefined;
  const hostLarkCliDir = path.join(hostHome, '.lark-cli');
  const hostLarkConfigDir = path.join(hostHome, '.config', 'lark-cli');
  const hostLarkDataDir = path.join(hostHome, '.local', 'share', 'lark-cli');

  const canMaskHostSecretDir = (dir: string): boolean => {
    const resolved = path.resolve(dir);
    if (
      resolved === '/' ||
      isPathEqualOrInside(specovoHome, resolved) ||
      isPathEqualOrInside(resolved, specovoHome) ||
      (targetCodeRepoPath &&
        (isPathEqualOrInside(targetCodeRepoPath, resolved) ||
          isPathEqualOrInside(resolved, targetCodeRepoPath))) ||
      (maskedReposDirToRemountRo &&
        isPathEqualOrInside(resolved, maskedReposDirToRemountRo))
    ) {
      return false;
    }
    return true;
  };

  const hostSecretCandidates = [
    hostPiDir,
    ...(customPiDir ? [customPiDir] : []),
    hostLarkCliDir,
    hostLarkConfigDir,
    hostLarkDataDir,
  ];

  const maskedSecretDirs = new Set<string>();
  let hasHostLarkCliDir = false;
  let hasHostLarkDataDir = false;

  for (const candidate of hostSecretCandidates) {
    const resolved = path.resolve(candidate);
    if (maskedSecretDirs.has(resolved) || !canMaskHostSecretDir(resolved)) {
      continue;
    }
    maskedSecretDirs.add(resolved);
    if (!(await pathExists(resolved))) {
      continue;
    }
    if (resolved === hostLarkCliDir) {
      hasHostLarkCliDir = true;
    }
    if (resolved === hostLarkDataDir) {
      hasHostLarkDataDir = true;
    }
    appendMount(mounts, args, { kind: 'tmpfs', dest: resolved });
    appendMount(mounts, args, { kind: 'remount-ro', dest: resolved });
  }

  let syntheticLarkHome: string | undefined;
  if (isInternalAgent) {
    const globalLarkHome = paths.larkHomeDir;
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

  return { ...(syntheticLarkHome ? { syntheticLarkHome } : {}) };
}

/**
 * Bind-mounts host Herdr config/state/socket directories (`~/.config/herdr`, `$XDG_CONFIG_HOME/herdr`,
 * `$XDG_STATE_HOME/herdr`, `~/.local/state/herdr`) for `subagent_internal` and `subagent_cli`.
 */
export async function mountHostHerdrSockets(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly hostHome: string;
  readonly specovoHome: string;
  readonly callerRole: SandboxCallerRole;
  readonly syntheticLarkHome?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<void> {
  const { mounts, args, hostHome, specovoHome, callerRole, syntheticLarkHome, extraEnv } = params;
  if (callerRole !== 'subagent_internal' && callerRole !== 'subagent_cli') {
    return;
  }

  const isSafeHerdrHostDir = (dir: string): boolean =>
    dir !== '/' &&
    !isPathEqualOrInside(dir, specovoHome) &&
    !isPathEqualOrInside(specovoHome, dir);

  const hostHerdrDirs = resolveHostHerdrDirs(hostHome, process.env);
  const mountedHerdrDirs = new Set<string>();

  if (isSafeHerdrHostDir(hostHerdrDirs.primaryConfigDir)) {
    try {
      await fs.mkdir(hostHerdrDirs.primaryConfigDir, { recursive: true });
    } catch {
      // Ignore if host home is read-only; bind only if present.
    }
    if (await pathExists(hostHerdrDirs.primaryConfigDir)) {
      mountedHerdrDirs.add(hostHerdrDirs.primaryConfigDir);
      appendMount(mounts, args, {
        kind: 'bind',
        src: hostHerdrDirs.primaryConfigDir,
        dest: hostHerdrDirs.primaryConfigDir,
      });
      if (syntheticLarkHome) {
        appendMount(mounts, args, {
          kind: 'bind',
          src: hostHerdrDirs.primaryConfigDir,
          dest: path.posix.join(syntheticLarkHome, '.config', 'herdr'),
        });
      }
    }
  }

  const extraHerdrCandidates = new Set<string>(hostHerdrDirs.extraBindDirs);
  if (extraEnv?.XDG_CONFIG_HOME && path.isAbsolute(extraEnv.XDG_CONFIG_HOME)) {
    extraHerdrCandidates.add(
      path.join(path.resolve(extraEnv.XDG_CONFIG_HOME), 'herdr'),
    );
  }
  if (extraEnv?.XDG_STATE_HOME && path.isAbsolute(extraEnv.XDG_STATE_HOME)) {
    extraHerdrCandidates.add(
      path.join(path.resolve(extraEnv.XDG_STATE_HOME), 'herdr'),
    );
  }

  for (const candidateDir of extraHerdrCandidates) {
    if (mountedHerdrDirs.has(candidateDir) || !isSafeHerdrHostDir(candidateDir)) {
      continue;
    }
    if (await pathExists(candidateDir)) {
      mountedHerdrDirs.add(candidateDir);
      appendMount(mounts, args, {
        kind: 'bind',
        src: candidateDir,
        dest: candidateDir,
      });
      if (syntheticLarkHome && candidateDir === hostHerdrDirs.defaultStateDir) {
        appendMount(mounts, args, {
          kind: 'bind',
          src: candidateDir,
          dest: path.posix.join(syntheticLarkHome, '.local', 'state', 'herdr'),
        });
      }
    }
  }
}

export interface MountedProjectWorkspace {
  readonly projectArtifactsDir?: string;
  readonly taskArtifactsPath?: string;
  readonly taskRuntimePath?: string;
  readonly workflowWorktreePath?: string;
}

/**
 * Mounts project repository writable (`--bind`) and `SPECOVO_HOME/projects/<project>/` read-only
 * (`--ro-bind`), overlaid with writable `--bind` mounts on `MEMORY.md`, `worktrees/`, and `artifacts/`.
 */
export async function mountProjectWorkspace(params: {
  readonly mounts: BwrapMountEntry[];
  readonly args: string[];
  readonly paths: SpecovoPaths;
  readonly project?: ExecutionProjectConfig;
  readonly targetCodeRepoPath?: string;
  readonly projectDir?: string;
  readonly task?: Pick<ExecutionChangeState, 'slug' | 'project'> & Partial<ExecutionChangeState>;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<MountedProjectWorkspace> {
  const { mounts, args, paths, project, targetCodeRepoPath, projectDir, task, extraEnv } = params;
  if (!project || !targetCodeRepoPath || !projectDir) {
    return {};
  }

  if (await pathExists(targetCodeRepoPath)) {
    appendMount(mounts, args, {
      kind: 'bind',
      src: targetCodeRepoPath,
      dest: targetCodeRepoPath,
    });
  }

  await fs.mkdir(projectDir, { recursive: true });
  const projectWorktreesDir = paths.worktreesDir(project.name);
  const projectArtifactsDir = paths.artifactsRootDir(project.name);
  const projectAttachmentsDir = paths.projectAttachmentsDir(project.name);
  const projectScratchTmpPath = paths.projectScratchTmpDir(project.name);
  const projectStateDir = paths.stateDir(project.name);
  const projectDurableDir = paths.durableDir(project.name);
  const projectMemoryPath = paths.projectMemoryPath(project.name);

  await Promise.all([
    fs.mkdir(projectWorktreesDir, { recursive: true }),
    fs.mkdir(projectArtifactsDir, { recursive: true, mode: 0o700 }),
    fs.mkdir(projectAttachmentsDir, { recursive: true, mode: 0o700 }),
    fs.mkdir(projectScratchTmpPath, { recursive: true, mode: 0o700 }),
    fs.mkdir(projectStateDir, { recursive: true }),
    fs.mkdir(projectDurableDir, { recursive: true }),
  ]);
  if (!(await pathExists(projectMemoryPath))) {
    const memoryHandle = await fs.open(projectMemoryPath, 'a');
    await memoryHandle.close();
  }

  appendMount(mounts, args, {
    kind: 'ro-bind',
    src: projectDir,
    dest: projectDir,
  });

  appendMount(mounts, args, {
    kind: 'bind',
    src: projectMemoryPath,
    dest: projectMemoryPath,
  });
  appendMount(mounts, args, {
    kind: 'bind',
    src: projectWorktreesDir,
    dest: projectWorktreesDir,
  });
  appendMount(mounts, args, {
    kind: 'bind',
    src: projectArtifactsDir,
    dest: projectArtifactsDir,
  });

  let workflowWorktreePath: string | undefined;
  let taskArtifactsPath: string | undefined;
  let taskRuntimePath: string | undefined;

  if (task?.slug) {
    const candidateWt = paths.worktreeDir(project.name, task.slug);
    if (await isGitRepository(candidateWt)) {
      workflowWorktreePath = candidateWt;
    }
    taskArtifactsPath = paths.workflowArtifactsDir(project.name, task.slug);
    taskRuntimePath = paths.taskRuntimeDir(project.name, task.slug);
    await fs.mkdir(taskArtifactsPath, { recursive: true });

    const shortRuntimeMount = resolveShortTaskRuntimeSocketDir(taskRuntimePath);
    if (
      extraEnv?.HERDR_SOCKET_PATH &&
      isPathEqualOrInside(extraEnv.HERDR_SOCKET_PATH, shortRuntimeMount)
    ) {
      await fs.mkdir(taskRuntimePath, { recursive: true });
      appendMount(mounts, args, {
        kind: 'bind',
        src: taskRuntimePath,
        dest: shortRuntimeMount,
      });
    }
  }

  return {
    projectArtifactsDir,
    ...(taskArtifactsPath ? { taskArtifactsPath } : {}),
    ...(taskRuntimePath ? { taskRuntimePath } : {}),
    ...(workflowWorktreePath ? { workflowWorktreePath } : {}),
  };
}

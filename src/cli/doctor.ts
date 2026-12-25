import fs from 'node:fs';
import path from 'node:path';
import type { Models } from '@earendil-works/pi-ai';
import {
  HERDR_INTEGRATION_TARGETS,
  parseHerdrIntegrationStatus,
} from '../agents/herdr-runtime.js';
import { withRoleBaseUrlModels } from '../agents/orchestrator.js';
import { isHostNamespaceSeccompBlocked } from '../execution/bwrap-sandbox.js';
import { validateBashBinary, validateBwrapBinary } from '../execution/security.js';
import {
  ALL_PLATFORM_SKILLS,
  DEVELOPMENT_SKILL_NAMES,
  OFFICIAL_HERDR_SKILL_NAME,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  SUBAGENT_SKILL_NAMES,
  WORKFLOW_SKILL_NAMES,
  resolvePlatformSkillFilePath,
  resolveSubagentSkillFilePath,
  resolveWorkflowSkillFilePath,
} from '../storage/curated-skills.js';
import { assertSafeIdentifier, resolveSpecovoHome } from '../storage/paths.js';
import {
  CODING_HARNESS_VALUES,
  type CodingHarness,
  type Config,
  type FeishuConfig,
  type ProjectConfig,
} from '../storage/schemas.js';
import { DEFAULT_FEISHU_APP_SECRET_ENV_VAR, loadSpecovoDotEnv } from '../storage/secrets.js';
import {
  resolveEffectiveConfigFromLayers,
  SpecovoStore,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
} from '../storage/store.js';
import { describeError } from './errors.js';
import { NodeHostProbe, type HostProbe } from './host-probe.js';
import { createConfiguredModels } from './models-auth.js';
import { assessNodeRuntime } from './node-runtime.js';

export type DiagnosticStatus = 'pass' | 'warn' | 'fail' | 'skip';

export type DiagnosticCategory = 'runtime' | 'binaries' | 'sandbox' | 'home' | 'config' | 'secrets' | 'agents';

export type DiagnosticDetailValue = string | number | boolean | readonly string[];

export interface DiagnosticCheck {
  readonly id: string;
  readonly category: DiagnosticCategory;
  readonly title: string;
  readonly status: DiagnosticStatus;
  readonly message: string;
  readonly hint?: string;
  readonly details?: Readonly<Record<string, DiagnosticDetailValue>>;
}

export interface DoctorSummary {
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
  readonly skip: number;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly specovoHome: string;
  readonly generatedAt: string;
  readonly summary: DoctorSummary;
  readonly checks: readonly DiagnosticCheck[];
}

export interface DoctorOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: HostProbe;
  /** Downgrades Node.js 24/25 from `fail` to a non-fatal development `warn`. */
  readonly allowNode24?: boolean;
  readonly bwrapPath?: string;
  readonly piAuthPath?: string | null;
  readonly now?: () => Date;
}

export type BwrapNamespaceFailureCause =
  | 'host_max_user_namespaces_zero'
  | 'host_unprivileged_userns_clone_disabled'
  | 'host_apparmor_userns_restricted'
  | 'container_seccomp_blocked'
  | 'unknown';

export const USER_NAMESPACE_SYSCTL_PATHS = {
  maxUserNamespaces: '/proc/sys/user/max_user_namespaces',
  unprivilegedUsernsClone: '/proc/sys/kernel/unprivileged_userns_clone',
  apparmorRestrictUserns: '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
} as const;

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap';
const TRUE_BINARY_CANDIDATES = ['/usr/bin/true', '/bin/true'] as const;

const HARNESS_PRELOGIN_HINTS: Readonly<Record<CodingHarness, string>> = {
  claude: 'Install Claude Code and sign in ahead of time (`claude auth status` / `claude login`).',
  codex: 'Install OpenAI Codex CLI and sign in ahead of time (`codex login` or `OPENAI_API_KEY`).',
  agy: 'Install Antigravity (`agy`) CLI and ensure the host user is signed in ahead of time.',
  pi: 'Install `pi` coding agent and sign in ahead of time (`pi` -> `/login` or `specovo login`).',
};

class CheckCollector {
  public readonly checks: DiagnosticCheck[] = [];

  public add(check: DiagnosticCheck): DiagnosticCheck {
    this.checks.push(check);
    return check;
  }
}

function parseSysctlInteger(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(value) ? undefined : value;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.trim() ?? '';
}

async function checkNodeRuntime(
  probe: HostProbe,
  options: DoctorOptions,
  out: CheckCollector,
): Promise<void> {
  const assessment = assessNodeRuntime(probe.nodeVersion(), { allowNode24: options.allowNode24 });
  out.add({
    id: 'runtime.node',
    category: 'runtime',
    title: 'Node.js runtime',
    status:
      assessment.verdict === 'supported'
        ? 'pass'
        : assessment.verdict === 'dev_fallback'
          ? 'warn'
          : 'fail',
    message: assessment.message,
    details: { version: assessment.version, required: '>=26.0.0' },
    ...(assessment.verdict === 'supported'
      ? {}
      : { hint: 'Install Node.js 26 LTS (e.g. `fnm install 26`) for production hosts.' }),
  });

  const platform = probe.platform();
  out.add({
    id: 'runtime.platform',
    category: 'runtime',
    title: 'Host operating system',
    status: platform === 'linux' ? 'pass' : 'fail',
    message:
      platform === 'linux'
        ? 'Linux host detected'
        : `Unsupported platform "${platform}": SpecOvO requires Linux for bwrap sandboxing`,
  });
}

export interface ParsedGitVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

export function parseGitVersion(output: string): ParsedGitVersion | undefined {
  const match = /git\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output);
  if (!match) {
    return undefined;
  }
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return undefined;
  }
  return {
    major,
    minor,
    patch,
    raw: `${major}.${minor}.${patch}`,
  };
}

export function isSupportedGitVersion(version: ParsedGitVersion): boolean {
  return version.major > 2 || (version.major === 2 && version.minor >= 30);
}

async function checkGit(probe: HostProbe, out: CheckCollector): Promise<string | undefined> {
  const gitPath = await probe.resolveExecutable('git');
  if (!gitPath) {
    out.add({
      id: 'binary.git',
      category: 'binaries',
      title: 'git',
      status: 'fail',
      message: '`git` was not found on PATH',
      hint: 'Install git >= 2.30 (e.g. `apt install git`).',
    });
    return undefined;
  }
  const version = await probe.runCommand(gitPath, ['--version']);
  if (version.exitCode !== 0) {
    out.add({
      id: 'binary.git',
      category: 'binaries',
      title: 'git',
      status: 'fail',
      message: `\`${gitPath} --version\` failed: ${firstLine(version.stderr) || version.spawnError || 'unknown error'}`,
      details: { path: gitPath, required: '>=2.30' },
    });
    return undefined;
  }

  const versionLine = firstLine(version.stdout);
  const parsed = parseGitVersion(versionLine);
  if (!parsed) {
    out.add({
      id: 'binary.git',
      category: 'binaries',
      title: 'git',
      status: 'fail',
      message: `Unable to parse git version from "${versionLine}" (Git >= 2.30 required for \`git worktree repair\`)`,
      hint: 'Install Git >= 2.30 (e.g. `apt install git`).',
      details: { path: gitPath, required: '>=2.30' },
    });
    return undefined;
  }

  if (!isSupportedGitVersion(parsed)) {
    out.add({
      id: 'binary.git',
      category: 'binaries',
      title: 'git',
      status: 'fail',
      message: `Git ${parsed.raw} (${gitPath}) is older than required Git >= 2.30 (needed for \`git worktree repair\`)`,
      hint: 'Upgrade git to >= 2.30 (e.g. `apt install git`).',
      details: { path: gitPath, version: parsed.raw, required: '>=2.30' },
    });
    return undefined;
  }

  out.add({
    id: 'binary.git',
    category: 'binaries',
    title: 'git',
    status: 'pass',
    message: `${versionLine} (${gitPath})`,
    details: { path: gitPath, version: parsed.raw, required: '>=2.30' },
  });
  return gitPath;
}

async function resolveTrueBinary(probe: HostProbe): Promise<string | undefined> {
  for (const candidate of TRUE_BINARY_CANDIDATES) {
    if (await probe.isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Classifies a failed unprivileged user-namespace probe, distinguishing host
 * kernel policy (`max_user_namespaces`, Debian `unprivileged_userns_clone`,
 * Ubuntu AppArmor) from an outer container seccomp profile blocking `CLONE_NEWUSER`.
 */
export function classifyBwrapNamespaceFailure(input: {
  readonly maxUserNamespaces?: number;
  readonly unprivilegedUsernsClone?: number;
  readonly apparmorRestrictUserns?: number;
  readonly stderr: string;
  readonly exitCode: number;
}): BwrapNamespaceFailureCause {
  if (input.maxUserNamespaces === 0) {
    return 'host_max_user_namespaces_zero';
  }
  if (input.unprivilegedUsernsClone === 0) {
    return 'host_unprivileged_userns_clone_disabled';
  }
  if (input.apparmorRestrictUserns === 1) {
    return 'host_apparmor_userns_restricted';
  }
  if (isHostNamespaceSeccompBlocked(input.stderr, input.exitCode)) {
    return 'container_seccomp_blocked';
  }
  return 'unknown';
}

const NAMESPACE_FAILURE_HINTS: Record<BwrapNamespaceFailureCause, { message: string; hint: string }> = {
  host_max_user_namespaces_zero: {
    message: 'Host kernel disables user namespaces (user.max_user_namespaces = 0)',
    hint: 'Run `sysctl -w user.max_user_namespaces=15000` on the host and persist it in /etc/sysctl.d/.',
  },
  host_unprivileged_userns_clone_disabled: {
    message: 'Host kernel disables unprivileged user namespaces (kernel.unprivileged_userns_clone = 0)',
    hint: 'Run `sysctl -w kernel.unprivileged_userns_clone=1` on the host and persist it in /etc/sysctl.d/.',
  },
  host_apparmor_userns_restricted: {
    message: 'Host AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1)',
    hint: 'Add an AppArmor profile granting `userns` to /usr/bin/bwrap or set kernel.apparmor_restrict_unprivileged_userns=0.',
  },
  container_seccomp_blocked: {
    message: 'Host sysctls permit user namespaces, but the enclosing container seccomp profile blocks CLONE_NEWUSER/unshare',
    hint: 'Run the SpecOvO service outside the container or relax the container seccomp profile (e.g. allow `unshare`/`clone` with CLONE_NEWUSER).',
  },
  unknown: {
    message: 'bwrap could not create an unprivileged user namespace',
    hint: 'Run `/usr/bin/bwrap --unshare-user --ro-bind / / -- /bin/true` manually to inspect the error.',
  },
};

async function checkBwrap(
  probe: HostProbe,
  options: DoctorOptions,
  out: CheckCollector,
): Promise<void> {
  let bwrapPath: string;
  try {
    bwrapPath = validateBwrapBinary(options.bwrapPath ?? DEFAULT_BWRAP_PATH);
  } catch (error) {
    out.add({
      id: 'binary.bwrap',
      category: 'binaries',
      title: 'bwrap (bubblewrap)',
      status: 'fail',
      message: describeError(error),
    });
    out.add({
      id: 'sandbox.userns',
      category: 'sandbox',
      title: 'Unprivileged user namespaces',
      status: 'skip',
      message: 'Skipped because bwrap is unavailable',
    });
    return;
  }

  if (!(await probe.isExecutableFile(bwrapPath))) {
    out.add({
      id: 'binary.bwrap',
      category: 'binaries',
      title: 'bwrap (bubblewrap)',
      status: 'fail',
      message: `${bwrapPath} is missing or not executable`,
      hint: 'Install bubblewrap (e.g. `apt install bubblewrap`).',
    });
    out.add({
      id: 'sandbox.userns',
      category: 'sandbox',
      title: 'Unprivileged user namespaces',
      status: 'skip',
      message: 'Skipped because bwrap is unavailable',
    });
    return;
  }

  const versionResult = await probe.runCommand(bwrapPath, ['--version']);
  out.add({
    id: 'binary.bwrap',
    category: 'binaries',
    title: 'bwrap (bubblewrap)',
    status: 'pass',
    message: `${firstLine(versionResult.stdout) || 'bubblewrap'} (${bwrapPath})`,
    details: { path: bwrapPath },
  });

  const maxUserNamespaces = parseSysctlInteger(
    await probe.readTextFile(USER_NAMESPACE_SYSCTL_PATHS.maxUserNamespaces),
  );
  const unprivilegedUsernsClone = parseSysctlInteger(
    await probe.readTextFile(USER_NAMESPACE_SYSCTL_PATHS.unprivilegedUsernsClone),
  );
  const apparmorRestrictUserns = parseSysctlInteger(
    await probe.readTextFile(USER_NAMESPACE_SYSCTL_PATHS.apparmorRestrictUserns),
  );
  const sysctlDetails: Record<string, DiagnosticDetailValue> = {
    ...(maxUserNamespaces !== undefined ? { maxUserNamespaces } : {}),
    ...(unprivilegedUsernsClone !== undefined ? { unprivilegedUsernsClone } : {}),
    ...(apparmorRestrictUserns !== undefined ? { apparmorRestrictUserns } : {}),
  };

  const trueBinary = await resolveTrueBinary(probe);
  if (!trueBinary) {
    out.add({
      id: 'sandbox.userns',
      category: 'sandbox',
      title: 'Unprivileged user namespaces',
      status: 'fail',
      message: 'Neither /usr/bin/true nor /bin/true exists to run the bwrap namespace probe',
      details: sysctlDetails,
    });
    return;
  }

  const probeResult = await probe.runCommand(
    bwrapPath,
    ['--unshare-user', '--ro-bind', '/', '/', '--dev', '/dev', '--', trueBinary],
    { timeoutMs: 10_000 },
  );

  if (probeResult.exitCode === 0 && probeResult.spawnError === undefined) {
    out.add({
      id: 'sandbox.userns',
      category: 'sandbox',
      title: 'Unprivileged user namespaces',
      status: 'pass',
      message: 'bwrap created an unprivileged user + mount namespace successfully',
      details: sysctlDetails,
    });
    return;
  }

  const cause = classifyBwrapNamespaceFailure({
    maxUserNamespaces,
    unprivilegedUsernsClone,
    apparmorRestrictUserns,
    stderr: probeResult.stderr,
    exitCode: probeResult.exitCode,
  });
  const presentation = NAMESPACE_FAILURE_HINTS[cause];
  const stderrLine = firstLine(probeResult.stderr) || probeResult.spawnError || '';
  out.add({
    id: 'sandbox.userns',
    category: 'sandbox',
    title: 'Unprivileged user namespaces',
    status: 'fail',
    message: stderrLine ? `${presentation.message} (${stderrLine})` : presentation.message,
    hint: presentation.hint,
    details: { ...sysctlDetails, cause },
  });
}

async function checkBash(probe: HostProbe, out: CheckCollector): Promise<void> {
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    if (await probe.isExecutableFile(candidate)) {
      validateBashBinary(candidate);
      out.add({
        id: 'binary.bash',
        category: 'binaries',
        title: 'bash',
        status: 'pass',
        message: `bash available at ${candidate}`,
      });
      return;
    }
  }
  out.add({
    id: 'binary.bash',
    category: 'binaries',
    title: 'bash',
    status: 'fail',
    message: 'bash was not found at /bin/bash or /usr/bin/bash',
  });
}

async function checkHerdr(probe: HostProbe, out: CheckCollector): Promise<string | undefined> {
  const herdrPath = (await probe.resolveExecutable('herdr')) ?? (await probe.resolveExecutable('hc'));
  if (!herdrPath) {
    out.add({
      id: 'binary.herdr',
      category: 'binaries',
      title: 'herdr (agent terminal runtime)',
      status: 'fail',
      message: '`herdr` (or `hc`) was not found on PATH',
      hint: 'Install Herdr (`curl -fsSL https://releases.herdr.dev/app/install.sh | sh` or https://herdr.dev/install.sh) and ensure ~/.local/bin is on PATH.',
    });
    return undefined;
  }
  const version = await probe.runCommand(herdrPath, ['--version']);
  out.add({
    id: 'binary.herdr',
    category: 'binaries',
    title: 'herdr (agent terminal runtime)',
    status: version.exitCode === 0 ? 'pass' : 'fail',
    message:
      version.exitCode === 0
        ? `${firstLine(version.stdout) || 'herdr'} (${herdrPath})`
        : `\`${herdrPath} --version\` failed: ${firstLine(version.stderr) || version.spawnError || 'unknown error'}`,
    details: { path: herdrPath },
  });
  return version.exitCode === 0 ? herdrPath : undefined;
}

async function checkLarkCli(probe: HostProbe, out: CheckCollector): Promise<void> {
  const packageDir = probe.larkCliPackageDir();
  const packagedBinary = packageDir ? path.join(packageDir, 'bin', 'lark-cli') : undefined;
  if (packagedBinary && (await probe.isExecutableFile(packagedBinary))) {
    out.add({
      id: 'binary.lark-cli',
      category: 'binaries',
      title: 'lark-cli (@larksuite/cli)',
      status: 'pass',
      message: `Native lark-cli binary installed at ${packagedBinary}`,
      details: { path: packagedBinary },
    });
    return;
  }

  const onPath = await probe.resolveExecutable('lark-cli');
  if (onPath) {
    const resolved = (await probe.realPath(onPath)) ?? onPath;
    const isNpmShim = resolved.endsWith(path.join('scripts', 'run.js'));
    if (!isNpmShim) {
      out.add({
        id: 'binary.lark-cli',
        category: 'binaries',
        title: 'lark-cli (@larksuite/cli)',
        status: 'pass',
        message: `lark-cli resolved on PATH at ${onPath}`,
        details: { path: onPath },
      });
      return;
    }
  }

  const installScript = packageDir ? path.join(packageDir, 'scripts', 'install.js') : undefined;
  out.add({
    id: 'binary.lark-cli',
    category: 'binaries',
    title: 'lark-cli (@larksuite/cli)',
    status: 'fail',
    message: packageDir
      ? `@larksuite/cli is installed at ${packageDir} but its native binary (bin/lark-cli) is missing`
      : '@larksuite/cli is not installed and lark-cli is not on PATH',
    hint: installScript
      ? `Run \`node ${installScript}\` (requires network access) or \`pnpm install\`.`
      : 'Run `pnpm install` to install @larksuite/cli.',
  });
}

async function checkHomeDirectory(
  probe: HostProbe,
  specovoHome: string,
  out: CheckCollector,
): Promise<boolean> {
  const stats = await probe.stat(specovoHome);
  if (!stats) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: `${specovoHome} does not exist`,
      hint: 'Run `specovo setup` (or `specovo init`) to initialize SPECOVO_HOME, or pass --home <path>.',
    });
    return false;
  }
  if (!stats.isDirectory) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: `${specovoHome} exists but is not a directory`,
    });
    return false;
  }

  const problems: string[] = [];
  let status: DiagnosticStatus = 'pass';
  const uid = probe.currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    problems.push(`owned by uid ${stats.uid}, not the current uid ${uid}`);
    status = 'fail';
  }
  if ((stats.mode & 0o022) !== 0) {
    problems.push(`group/world writable (mode ${(stats.mode & 0o777).toString(8)})`);
    status = 'fail';
  } else if ((stats.mode & 0o077) !== 0 && status === 'pass') {
    problems.push(`readable by group/others (mode ${(stats.mode & 0o777).toString(8)}); 700 recommended`);
    status = 'warn';
  }
  if (!(await probe.isWritable(specovoHome))) {
    problems.push('not writable by the current user');
    status = 'fail';
  }

  out.add({
    id: 'home.directory',
    category: 'home',
    title: 'SPECOVO_HOME directory',
    status,
    message:
      problems.length === 0
        ? `${specovoHome} is a private directory owned by the current user`
        : `${specovoHome} is ${problems.join('; ')}`,
    details: { path: specovoHome, mode: (stats.mode & 0o777).toString(8) },
    ...(status === 'pass' ? {} : { hint: `Run \`chmod 700 ${specovoHome}\` and ensure the service user owns it.` }),
  });
  return true;
}

async function checkPrivateSecretFile(
  probe: HostProbe,
  filePath: string,
  checkId: string,
  title: string,
  out: CheckCollector,
): Promise<void> {
  const stats = await probe.stat(filePath);
  if (!stats) {
    return;
  }
  if (!stats.isFile) {
    out.add({
      id: checkId,
      category: 'secrets',
      title,
      status: 'fail',
      message: `${filePath} exists but is not a regular file`,
    });
    return;
  }
  const modeOctal = (stats.mode & 0o777).toString(8);
  const groupOrWorldAccess = (stats.mode & 0o077) !== 0;
  out.add({
    id: checkId,
    category: 'secrets',
    title,
    status: groupOrWorldAccess ? 'fail' : 'pass',
    message: groupOrWorldAccess
      ? `${filePath} has unsafe permissions (mode ${modeOctal}); must be owner-only (0600)`
      : `${filePath} is owner-only (mode ${modeOctal})`,
    details: { path: filePath, mode: modeOctal },
    ...(groupOrWorldAccess ? { hint: `Run \`chmod 600 ${filePath}\`.` } : {}),
  });
}

function checkFeishuConfigAndSecret(
  store: SpecovoStore,
  effectiveEnv: NodeJS.ProcessEnv,
  out: CheckCollector,
): FeishuConfig | undefined {
  if (!fs.existsSync(store.paths.feishuConfigPath)) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: `${store.paths.feishuConfigPath} does not exist`,
      hint: 'Run `specovo setup` to configure the global Feishu Bot and ~/.specovo/.env.',
    });
    out.add({
      id: 'secrets.feishu',
      category: 'secrets',
      title: 'Global Feishu Bot appSecret',
      status: 'skip',
      message: 'Skipped because feishu.jsonc is missing',
    });
    return undefined;
  }

  let feishuConfig: FeishuConfig;
  try {
    feishuConfig = store.readFeishuConfig();
  } catch (error) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: describeError(error),
      hint: `Fix ${store.paths.feishuConfigPath} against schemas/feishu.schema.json or run \`specovo setup\`.`,
    });
    out.add({
      id: 'secrets.feishu',
      category: 'secrets',
      title: 'Global Feishu Bot appSecret',
      status: 'skip',
      message: 'Skipped because feishu.jsonc is invalid',
    });
    return undefined;
  }

  if (feishuConfig.appId.trim().length === 0) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: 'Global Feishu Bot appId is empty in feishu.jsonc',
      hint: 'Run `specovo setup` (or set "appId" in feishu.jsonc).',
    });
  } else {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'pass',
      message: `Valid (appId ${feishuConfig.appId}, domain ${feishuConfig.domain ?? 'feishu'}, ${feishuConfig.globalAdmins.length} global admin(s))`,
      details: {
        appId: feishuConfig.appId,
        domain: feishuConfig.domain ?? 'feishu',
        globalAdminsCount: feishuConfig.globalAdmins.length,
      },
    });
  }

  const secretEnvVar = feishuConfig.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
  const secretPresent =
    typeof effectiveEnv[secretEnvVar] === 'string' && effectiveEnv[secretEnvVar]!.trim().length > 0;
  out.add({
    id: 'secrets.feishu',
    category: 'secrets',
    title: 'Global Feishu Bot appSecret',
    status: secretPresent ? 'pass' : 'fail',
    message: secretPresent
      ? `Secret variable ${secretEnvVar} is set (via process.env or ~/.specovo/.env)`
      : `Secret variable ${secretEnvVar} (feishu.jsonc appSecretEnvVar) is not set`,
    ...(secretPresent
      ? {}
      : {
          hint: `Run \`specovo setup\` to save ${secretEnvVar} into 0600 ~/.specovo/.env (never store raw appSecret in .jsonc files).`,
        }),
  });

  return feishuConfig;
}

function checkGlobalConfig(store: SpecovoStore, out: CheckCollector): {
  readonly config?: Config;
  readonly effective?: ResolvedEffectiveConfig;
} {
  if (!fs.existsSync(store.paths.configPath)) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'fail',
      message: `${store.paths.configPath} does not exist`,
      hint: 'Run `specovo setup` or `specovo init` to seed default config.jsonc.',
    });
    return {};
  }
  try {
    const config = store.readGlobalConfig();
    const effective = resolveEffectiveConfigFromLayers({ globalConfig: config });
    const orch = effective.workflow.orchestrator;
    const sub = effective.workflow.subagent;
    const coder = effective.development.coder;
    const reviewer = effective.development.reviewer;
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'pass',
      message: `Valid (orchestrator ${orch.provider}/${orch.model}, subagent ${sub.provider}/${sub.model}, coder ${coder.harness}, reviewer ${reviewer.harness})`,
    });
    return { config, effective };
  } catch (error) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'fail',
      message: describeError(error),
      hint: `Fix ${store.paths.configPath} against schemas/config.schema.json.`,
    });
    return {};
  }
}

function checkSchemaFiles(store: SpecovoStore, out: CheckCollector): void {
  const missing = [
    store.paths.feishuSchemaPath,
    store.paths.configSchemaPath,
    store.paths.projectSchemaPath,
    store.paths.taskSchemaPath,
  ].filter((schemaPath) => !fs.existsSync(schemaPath));
  out.add({
    id: 'config.schemas',
    category: 'config',
    title: 'JSON Schemas (schemas/*.schema.json)',
    status: missing.length === 0 ? 'pass' : 'warn',
    message:
      missing.length === 0
        ? 'feishu/config/project/task JSON Schemas are present'
        : `Missing schema files: ${missing.map((p) => path.basename(p)).join(', ')}`,
    ...(missing.length === 0 ? {} : { hint: 'Run `specovo init` (or `specovo start`) to regenerate JSON Schemas.' }),
  });
}

function checkCuratedSkills(store: SpecovoStore, out: CheckCollector): void {
  const missing = ALL_PLATFORM_SKILLS.filter(
    (skill) => !fs.existsSync(resolvePlatformSkillFilePath(store.paths, skill.namespace, skill.name)),
  ).map((skill) => skill.key);

  const extractedOfficialSkills: string[] = [];
  if (fs.existsSync(resolveSubagentSkillFilePath(store.paths, OFFICIAL_HERDR_SKILL_NAME))) {
    extractedOfficialSkills.push(`subagent/${OFFICIAL_HERDR_SKILL_NAME}`);
  }
  for (const name of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
    if (fs.existsSync(resolveWorkflowSkillFilePath(store.paths, name))) {
      extractedOfficialSkills.push(`workflow/${name}`);
    }
  }

  const extractedSummary =
    extractedOfficialSkills.length > 0
      ? ` plus ${extractedOfficialSkills.length} extracted official skill(s)`
      : '';

  out.add({
    id: 'config.skills',
    category: 'config',
    title: 'Platform skills (skills/{workflow,subagent,development}/)',
    status: missing.length === 0 ? 'pass' : 'warn',
    message:
      missing.length === 0
        ? `All ${ALL_PLATFORM_SKILLS.length} bundled platform skills (${WORKFLOW_SKILL_NAMES.length} workflow + ${SUBAGENT_SKILL_NAMES.length} subagent + ${DEVELOPMENT_SKILL_NAMES.length} development) are staged under skills/{workflow,subagent,development}/${extractedSummary}`
        : `Missing platform skills: ${missing.join(', ')}`,
    details: {
      skills: ALL_PLATFORM_SKILLS.map((s) => s.key),
      workflowSkills: WORKFLOW_SKILL_NAMES.map((name) => `workflow/${name}`),
      subagentSkills: SUBAGENT_SKILL_NAMES.map((name) => `subagent/${name}`),
      developmentSkills: DEVELOPMENT_SKILL_NAMES.map((name) => `development/${name}`),
      extractedOfficialSkills,
    },
    ...(missing.length === 0
      ? {}
      : { hint: 'Run `specovo init` (or `specovo start`) to sync bundled platform skills.' }),
  });
}

async function checkWorkflowRoleModelAndSecret(params: {
  readonly models: Models;
  readonly roleLabel: string;
  readonly modelCheckId: string;
  readonly secretCheckId: string;
  readonly roleConfig: ResolvedWorkflowRoleConfig;
  readonly effectiveEnv: NodeJS.ProcessEnv;
  readonly out: CheckCollector;
}): Promise<void> {
  const { models, roleLabel, modelCheckId, secretCheckId, roleConfig, effectiveEnv, out } = params;
  const providerId = roleConfig.provider.trim();
  const modelId = roleConfig.model.trim();
  const rawBaseUrl = roleConfig.baseUrl?.trim();

  if (rawBaseUrl) {
    let validUrl = false;
    try {
      const parsed = new URL(rawBaseUrl);
      validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      validUrl = false;
    }
    if (!validUrl) {
      out.add({
        id: modelCheckId,
        category: 'config',
        title: `${roleLabel} model`,
        status: 'fail',
        message: `Invalid baseUrl "${rawBaseUrl}": must be a valid http(s) URL`,
        hint: 'Set baseUrl to an http:// or https:// endpoint URL, or remove it to use the built-in provider URL.',
      });
      return;
    }
  }

  const roleModels = withRoleBaseUrlModels(models, roleConfig, effectiveEnv);
  const provider = roleModels.getProvider(providerId);
  const resolvedModel = provider ? roleModels.getModel(providerId, modelId) : undefined;
  if (!provider) {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'fail',
      message: `Unknown ${roleLabel} provider "${providerId}" (no built-in provider and no baseUrl configured)`,
      hint: 'Use a built-in pi-ai provider (e.g. anthropic, openai, openai-codex, google, deepseek, openrouter) or set baseUrl for a custom OpenAI-compatible endpoint.',
    });
  } else if (!resolvedModel) {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'fail',
      message: `Model "${modelId}" was not found under provider "${providerId}"`,
      hint: `Check config.jsonc model against models supported by "${providerId}", or set baseUrl if using a custom proxy model alias.`,
    });
  } else {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'pass',
      message: `Resolved ${providerId}/${modelId}${rawBaseUrl ? ` via ${rawBaseUrl}` : ''}`,
      details: {
        provider: providerId,
        model: modelId,
        api: resolvedModel.api,
        baseUrl: resolvedModel.baseUrl,
        ...(roleConfig.thinkingLevel ? { thinkingLevel: roleConfig.thinkingLevel } : {}),
      },
    });
  }

  const envVar = roleConfig.apiKeyEnvVar;
  if (envVar !== undefined) {
    const present = typeof effectiveEnv[envVar] === 'string' && effectiveEnv[envVar]!.trim().length > 0;
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: present ? 'pass' : 'fail',
      message: present
        ? `Secret variable ${envVar} is set`
        : `Secret variable ${envVar} (apiKeyEnvVar) is not set in process.env or ~/.specovo/.env`,
      ...(present
        ? {}
        : {
            hint: `Save ${envVar} in ~/.specovo/.env (via \`specovo setup\`), export it in the service environment, or omit apiKeyEnvVar to use \`specovo login\` OAuth / ~/.pi/agent/auth.json.`,
          }),
    });
    return;
  }

  if (!provider) {
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: 'skip',
      message: `apiKeyEnvVar is not configured (unknown provider "${providerId}")`,
    });
    return;
  }

  const authCheck = await roleModels.checkAuth(providerId);
  if (authCheck) {
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: 'pass',
      message: `${roleLabel} provider "${providerId}" credentials resolved (${authCheck.source ?? authCheck.type})`,
    });
    return;
  }

  out.add({
    id: secretCheckId,
    category: 'secrets',
    title: `${roleLabel} model credentials`,
    status: 'warn',
    message: `No credentials detected for ${roleLabel} provider "${providerId}"`,
    hint: 'Run `specovo login` for OAuth providers, save the provider API key into ~/.specovo/.env, or sign in via ~/.pi/agent/auth.json.',
  });
}

interface ProjectDirEntry {
  readonly dirName: string;
  readonly safe: boolean;
  readonly hasConfig: boolean;
}

function listProjectDirectories(store: SpecovoStore): ProjectDirEntry[] {
  if (!fs.existsSync(store.paths.projectsDir)) {
    return [];
  }
  const entries = fs.readdirSync(store.paths.projectsDir, { withFileTypes: true });
  const result: ProjectDirEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let safe = true;
    try {
      assertSafeIdentifier(entry.name, 'projectId');
    } catch {
      safe = false;
    }
    result.push({
      dirName: entry.name,
      safe,
      hasConfig: safe && fs.existsSync(store.paths.projectConfigPath(entry.name)),
    });
  }
  result.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return result;
}

function pathsOverlap(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) {
    return true;
  }
  return ra.startsWith(rb + path.sep) || rb.startsWith(ra + path.sep);
}

async function checkProjectRepository(
  probe: HostProbe,
  gitPath: string | undefined,
  project: ProjectConfig,
  out: CheckCollector,
): Promise<void> {
  const id = `repo.${project.name}`;
  const title = `Target repository (${project.name})`;
  if (!path.isAbsolute(project.repoPath)) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `repoPath "${project.repoPath}" must be an absolute path`,
    });
    return;
  }
  const stats = await probe.stat(project.repoPath);
  if (!stats?.isDirectory) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `repoPath ${project.repoPath} does not exist or is not a directory`,
    });
    return;
  }
  if (!gitPath) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'skip',
      message: 'Skipped Git verification because git is unavailable',
    });
    return;
  }
  const inside = await probe.runCommand(gitPath, ['-C', project.repoPath, 'rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `${project.repoPath} is not a Git working tree`,
    });
    return;
  }
  const headBranch = await probe.runCommand(gitPath, [
    '-C',
    project.repoPath,
    'symbolic-ref',
    '--short',
    '-q',
    'HEAD',
  ]);
  const currentBranch =
    headBranch.exitCode === 0 && headBranch.stdout.trim()
      ? headBranch.stdout.trim()
      : undefined;
  const branchNote = currentBranch ? ` (current branch: ${currentBranch})` : '';

  const inRepoSpecDir = path.join(project.repoPath, 'spec');
  const specStats = await probe.stat(inRepoSpecDir);
  if (specStats && !specStats.isDirectory) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `${inRepoSpecDir} exists but is not a directory`,
      hint: 'Remove or rename the non-directory `spec` file so `<repo>/spec/` can store Spec-as-Source files.',
      details: {
        repoPath: project.repoPath,
        ...(currentBranch ? { currentBranch } : {}),
        inRepoSpecPresent: false,
      },
    });
    return;
  }

  if (specStats?.isDirectory) {
    const [overviewStats, constitutionStats] = await Promise.all([
      probe.stat(path.join(inRepoSpecDir, 'OVERVIEW.md')),
      probe.stat(path.join(inRepoSpecDir, 'CONSTITUTION.md')),
    ]);
    const hasOverview = Boolean(overviewStats?.isFile);
    const hasConstitution = Boolean(constitutionStats?.isFile);
    const missingSpecFiles: string[] = [];
    if (!hasOverview) {
      missingSpecFiles.push('spec/OVERVIEW.md');
    }
    if (!hasConstitution) {
      missingSpecFiles.push('spec/CONSTITUTION.md');
    }

    if (missingSpecFiles.length > 0) {
      out.add({
        id,
        category: 'config',
        title,
        status: 'warn',
        message: `${project.repoPath} is a valid Git working tree${branchNote}, but in-repo spec/ is missing ${missingSpecFiles.join(', ')}`,
        hint: 'Run `spec-bootstrap` or `spec-sync` to populate missing in-repo `<repo>/spec/` baseline files.',
        details: {
          repoPath: project.repoPath,
          ...(currentBranch ? { currentBranch } : {}),
          inRepoSpecPresent: true,
          hasOverview,
          hasConstitution,
        },
      });
      return;
    }

    out.add({
      id,
      category: 'config',
      title,
      status: 'pass',
      message: `${project.repoPath} is a valid Git working tree${branchNote} with healthy in-repo spec/`,
      details: {
        repoPath: project.repoPath,
        ...(currentBranch ? { currentBranch } : {}),
        inRepoSpecPresent: true,
        hasOverview: true,
        hasConstitution: true,
      },
    });
    return;
  }

  out.add({
    id,
    category: 'config',
    title,
    status: 'pass',
    message: `${project.repoPath} is a valid Git working tree${branchNote}`,
    details: {
      repoPath: project.repoPath,
      ...(currentBranch ? { currentBranch } : {}),
      inRepoSpecPresent: false,
    },
  });
}

function checkProjectTasks(
  store: SpecovoStore,
  globalConfig: Config | undefined,
  projectOverrideConfig: Config | undefined,
  project: ProjectConfig,
  referencedHarnesses: Map<CodingHarness, Set<string>>,
  out: CheckCollector,
): void {
  const stateDir = store.paths.stateDir(project.name);
  const files = fs.existsSync(stateDir)
    ? fs
        .readdirSync(stateDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonc'))
        .map((entry) => entry.name)
        .sort()
    : [];
  const invalid: string[] = [];
  let valid = 0;
  for (const fileName of files) {
    const slug = fileName.slice(0, -'.jsonc'.length);
    try {
      assertSafeIdentifier(slug, 'slug');
    } catch {
      if (!slug.startsWith('.')) {
        invalid.push(`${fileName}: invalid task slug file name`);
      }
      continue;
    }
    try {
      const task = store.readWorkflowState(project.name, slug);
      if (globalConfig) {
        const effective = resolveEffectiveConfigFromLayers({
          globalConfig,
          projectOverrideConfig,
          taskState: task,
        });
        addHarnessReference(referencedHarnesses, effective.development.coder.harness, `task:${project.name}/${slug}:coder`);
        addHarnessReference(referencedHarnesses, effective.development.reviewer.harness, `task:${project.name}/${slug}:reviewer`);
      }
      valid += 1;
    } catch (error) {
      invalid.push(`${fileName}: ${describeError(error)}`);
    }
  }
  out.add({
    id: `config.tasks.${project.name}`,
    category: 'config',
    title: `state/*.jsonc (Tier 3, ${project.name})`,
    status: invalid.length === 0 ? 'pass' : 'fail',
    message:
      invalid.length === 0
        ? `${valid} task state file(s) valid`
        : `${invalid.length} invalid task state file(s): ${invalid.join(' | ')}`,
    ...(invalid.length === 0 ? {} : { details: { invalid } }),
  });
}

function addHarnessReference(
  map: Map<CodingHarness, Set<string>>,
  harness: CodingHarness,
  source: string,
): void {
  let set = map.get(harness);
  if (!set) {
    set = new Set();
    map.set(harness, set);
  }
  set.add(source);
}

async function checkProjects(
  probe: HostProbe,
  store: SpecovoStore,
  globalConfig: Config | undefined,
  models: Models | undefined,
  gitPath: string | undefined,
  effectiveEnv: NodeJS.ProcessEnv,
  referencedHarnesses: Map<CodingHarness, Set<string>>,
  out: CheckCollector,
): Promise<void> {
  const dirs = listProjectDirectories(store);
  if (dirs.length === 0) {
    out.add({
      id: 'config.projects',
      category: 'config',
      title: 'Projects (Tier 2)',
      status: 'warn',
      message: 'No projects are configured under projects/<id>/project.jsonc',
      hint: 'Mention `@<bot-name>` in an unbound Feishu/Lark group (as Global Admin) to initialize a new or remote repository in natural language, or run `pnpm specovo init --project <id> --repo /abs/path/to/repo --chat-id oc_...`.',
    });
    return;
  }

  const validProjects: ProjectConfig[] = [];
  for (const dir of dirs) {
    if (!dir.safe) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'fail',
        message: `Project directory name "${dir.dirName}" is not a safe identifier`,
      });
      continue;
    }
    if (!dir.hasConfig) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'warn',
        message: `projects/${dir.dirName}/ has no project.jsonc and is ignored`,
      });
      continue;
    }

    let project: ProjectConfig;
    try {
      project = store.readProjectConfig(dir.dirName);
    } catch (error) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'fail',
        message: describeError(error),
        hint: `Fix projects/${dir.dirName}/project.jsonc against schemas/project.schema.json.`,
      });
      continue;
    }

    let projectOverride: Config | undefined;
    let projectEffective: ResolvedEffectiveConfig | undefined;
    const hasOverrideFile = store.hasProjectOverrideConfig(project.name);
    if (hasOverrideFile) {
      try {
        projectOverride = store.readProjectOverrideConfig(project.name);
        if (globalConfig) {
          projectEffective = resolveEffectiveConfigFromLayers({
            globalConfig,
            projectOverrideConfig: projectOverride,
          });
        }
        out.add({
          id: `config.project_override.${project.name}`,
          category: 'config',
          title: `projects/${project.name}/config.jsonc`,
          status: 'pass',
          message: projectEffective
            ? `Valid overrides (orchestrator ${projectEffective.workflow.orchestrator.provider}/${projectEffective.workflow.orchestrator.model}, subagent ${projectEffective.workflow.subagent.provider}/${projectEffective.workflow.subagent.model}, coder ${projectEffective.development.coder.harness}, reviewer ${projectEffective.development.reviewer.harness})`
            : 'Valid project override config.jsonc',
        });
      } catch (error) {
        out.add({
          id: `config.project_override.${project.name}`,
          category: 'config',
          title: `projects/${project.name}/config.jsonc`,
          status: 'fail',
          message: describeError(error),
          hint: `Fix projects/${project.name}/config.jsonc against schemas/config.schema.json.`,
        });
      }
    } else if (globalConfig) {
      projectEffective = resolveEffectiveConfigFromLayers({ globalConfig });
    }

    out.add({
      id: `config.project.${project.name}`,
      category: 'config',
      title: `project.jsonc (${project.name})`,
      status: 'pass',
      message: projectEffective
        ? `Valid (initialized: ${project.initialized}, chatId: ${project.chatId}, coder: ${projectEffective.development.coder.harness}, reviewer: ${projectEffective.development.reviewer.harness})`
        : `Valid (initialized: ${project.initialized}, chatId: ${project.chatId})`,
    });
    validProjects.push(project);

    if (projectEffective) {
      addHarnessReference(
        referencedHarnesses,
        projectEffective.development.coder.harness,
        `project:${project.name}:coder`,
      );
      addHarnessReference(
        referencedHarnesses,
        projectEffective.development.reviewer.harness,
        `project:${project.name}:reviewer`,
      );

      if (models && projectOverride?.workflow?.orchestrator) {
        await checkWorkflowRoleModelAndSecret({
          models,
          roleLabel: `Project "${project.name}" Orchestrator`,
          modelCheckId: `config.orchestrator.model.${project.name}`,
          secretCheckId: `secrets.orchestrator.${project.name}`,
          roleConfig: projectEffective.workflow.orchestrator,
          effectiveEnv,
          out,
        });
      }
      if (models && (projectOverride?.workflow?.subagent || projectOverride?.workflow?.orchestrator)) {
        await checkWorkflowRoleModelAndSecret({
          models,
          roleLabel: `Project "${project.name}" Subagent`,
          modelCheckId: `config.subagent.model.${project.name}`,
          secretCheckId: `secrets.subagent.${project.name}`,
          roleConfig: projectEffective.workflow.subagent,
          effectiveEnv,
          out,
        });
      }
    }

    await checkProjectRepository(probe, gitPath, project, out);
    checkProjectTasks(store, globalConfig, projectOverride, project, referencedHarnesses, out);
  }

  // Cross-project isolation: unique Feishu group `chatId` and non-overlapping Target Repositories.
  const conflicts: string[] = [];
  for (let i = 0; i < validProjects.length; i += 1) {
    for (let j = i + 1; j < validProjects.length; j += 1) {
      const a = validProjects[i]!;
      const b = validProjects[j]!;
      if (pathsOverlap(a.repoPath, b.repoPath)) {
        conflicts.push(`repoPath of "${a.name}" and "${b.name}" overlap`);
      }
      if (a.chatId === b.chatId) {
        conflicts.push(`"${a.name}" and "${b.name}" share Feishu chatId ${a.chatId}`);
      }
    }
  }
  out.add({
    id: 'config.isolation',
    category: 'config',
    title: 'Multi-project isolation',
    status: conflicts.length === 0 ? 'pass' : 'fail',
    message:
      conflicts.length === 0
        ? `${validProjects.length} project(s) with distinct repositories and Feishu groups`
        : conflicts.join('; '),
  });
}

async function checkDevelopmentHarnesses(
  probe: HostProbe,
  globalConfig: Config | undefined,
  referencedHarnesses: ReadonlyMap<CodingHarness, ReadonlySet<string>>,
  out: CheckCollector,
): Promise<void> {
  if (!globalConfig) {
    out.add({
      id: 'agents.cli',
      category: 'agents',
      title: 'Development coding harnesses',
      status: 'skip',
      message: 'Skipped because config.jsonc is invalid or missing',
    });
    return;
  }

  const resolvedPaths = new Map<CodingHarness, string | undefined>();
  for (const harness of CODING_HARNESS_VALUES) {
    resolvedPaths.set(harness, await probe.resolveExecutable(harness));
  }
  const anyInstalled = [...resolvedPaths.values()].some((p) => p !== undefined);

  for (const harness of CODING_HARNESS_VALUES) {
    const resolved = resolvedPaths.get(harness);
    const sources = [...(referencedHarnesses.get(harness) ?? [])].sort();
    const isReferenced = sources.length > 0 || !anyInstalled;
    const preLoginHint = HARNESS_PRELOGIN_HINTS[harness];
    const status: DiagnosticStatus = resolved ? 'pass' : isReferenced ? 'fail' : 'skip';

    out.add({
      id: `agents.${harness}`,
      category: 'agents',
      title: `${harness} coding harness`,
      status,
      message: resolved
        ? `${harness} resolved at ${resolved}${sources.length > 0 ? ` (used by: ${sources.join(', ')})` : ''} — ensure pre-authenticated before tasks run`
        : isReferenced
          ? `\`${harness}\` is not on PATH and is required by: ${sources.join(', ') || 'development config'}`
          : `\`${harness}\` is not on PATH (optional; not referenced by active defaults)`,
      details: {
        harness,
        referencedBy: sources,
        preLoginHint,
        ...(resolved ? { path: resolved } : {}),
      },
      ...(resolved ? {} : isReferenced ? { hint: preLoginHint } : {}),
    });
  }
}

async function checkHerdrIntegrations(
  probe: HostProbe,
  herdrPath: string | undefined,
  globalConfig: Config | undefined,
  referencedHarnesses: ReadonlyMap<CodingHarness, ReadonlySet<string>>,
  out: CheckCollector,
): Promise<void> {
  if (!herdrPath || !globalConfig) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'skip',
      message: !herdrPath
        ? 'Skipped because herdr is unavailable'
        : 'Skipped because config.jsonc is invalid or missing',
    });
    return;
  }

  const activeHarnesses = CODING_HARNESS_VALUES.filter(
    (h) => (referencedHarnesses.get(h)?.size ?? 0) > 0,
  );
  if (activeHarnesses.length === 0) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'skip',
      message: 'No active coding harnesses referenced in configuration',
    });
    return;
  }

  const statusRes = await probe.runCommand(herdrPath, ['integration', 'status']);
  if (statusRes.exitCode !== 0) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'warn',
      message: `Unable to query \`herdr integration status\`: ${firstLine(statusRes.stderr) || statusRes.spawnError || 'non-zero exit'}`,
      hint: `Run \`herdr integration status\` to verify session-restore hooks for ${activeHarnesses.map((h) => HERDR_INTEGRATION_TARGETS[h]).join(', ')}.`,
    });
    return;
  }

  const parsed = parseHerdrIntegrationStatus(statusRes.stdout);
  const missingTargets: string[] = [];
  const installedTargets: string[] = [];
  for (const harness of activeHarnesses) {
    const target = HERDR_INTEGRATION_TARGETS[harness];
    const state = parsed.get(target);
    if (state === 'not_installed' || state === 'outdated') {
      if (!missingTargets.includes(target)) {
        missingTargets.push(target);
      }
    } else {
      if (!installedTargets.includes(target)) {
        installedTargets.push(target);
      }
    }
  }

  if (missingTargets.length > 0) {
    const commands = missingTargets.map((t) => `herdr integration install ${t}`).join(' && ');
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'warn',
      message: `Herdr session-restore hook not installed/up-to-date for: ${missingTargets.join(', ')}`,
      hint: `Run \`${commands}\` so Herdr can auto-restore interrupted Coder sessions into idle state across restarts and reboots.`,
      details: {
        missingTargets,
        installedTargets,
      },
    });
    return;
  }

  out.add({
    id: 'agents.herdr_integrations',
    category: 'agents',
    title: 'Herdr session-restore integrations',
    status: 'pass',
    message: `Herdr session-restore hooks ready for configured harness(es): ${installedTargets.join(', ')}`,
    details: {
      installedTargets,
    },
  });
}

export function summarizeChecks(checks: readonly DiagnosticCheck[]): DoctorSummary {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }
  return summary;
}

/**
 * `specovo doctor`: read-only host readiness diagnostics. Never writes to
 * `SPECOVO_HOME`, never contacts Feishu, and never prints secret values.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const baseEnv = options.env ?? process.env;
  const probe = options.probe ?? new NodeHostProbe({ env: baseEnv });
  const now = options.now ?? (() => new Date());
  const out = new CheckCollector();

  await checkNodeRuntime(probe, options, out);
  const gitPath = await checkGit(probe, out);
  await checkBash(probe, out);
  await checkBwrap(probe, options, out);
  const herdrPath = await checkHerdr(probe, out);
  await checkLarkCli(probe, out);

  let specovoHome: string;
  try {
    specovoHome = resolveSpecovoHome(options.homeDir, baseEnv);
  } catch (error) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: describeError(error),
    });
    const checks = out.checks;
    return {
      ok: false,
      specovoHome: options.homeDir ?? baseEnv.SPECOVO_HOME ?? '',
      generatedAt: now().toISOString(),
      summary: summarizeChecks(checks),
      checks,
    };
  }

  const homeUsable = await checkHomeDirectory(probe, specovoHome, out);
  let globalConfig: Config | undefined;
  const referencedHarnesses = new Map<CodingHarness, Set<string>>();

  if (homeUsable) {
    const store = new SpecovoStore({ homeDir: specovoHome, env: baseEnv });
    const effectiveEnv = loadSpecovoDotEnv(store.paths.dotEnvPath, baseEnv);

    await checkPrivateSecretFile(
      probe,
      store.paths.dotEnvPath,
      'secrets.dotenv',
      'Local secrets file (.env)',
      out,
    );
    await checkPrivateSecretFile(
      probe,
      store.paths.authPath,
      'secrets.auth',
      'OAuth credentials file (auth.json)',
      out,
    );

    checkFeishuConfigAndSecret(store, effectiveEnv, out);
    const globalResult = checkGlobalConfig(store, out);
    globalConfig = globalResult.config;
    checkSchemaFiles(store, out);
    checkCuratedSkills(store, out);

    let models: Models | undefined;
    if (globalConfig && globalResult.effective) {
      addHarnessReference(
        referencedHarnesses,
        globalResult.effective.development.coder.harness,
        'global:coder',
      );
      addHarnessReference(
        referencedHarnesses,
        globalResult.effective.development.reviewer.harness,
        'global:reviewer',
      );

      models = createConfiguredModels({
        store,
        env: effectiveEnv,
        ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
      });

      await checkWorkflowRoleModelAndSecret({
        models,
        roleLabel: 'Orchestrator',
        modelCheckId: 'config.orchestrator.model',
        secretCheckId: 'secrets.orchestrator',
        roleConfig: globalResult.effective.workflow.orchestrator,
        effectiveEnv,
        out,
      });
      await checkWorkflowRoleModelAndSecret({
        models,
        roleLabel: 'Subagent',
        modelCheckId: 'config.subagent.model',
        secretCheckId: 'secrets.subagent',
        roleConfig: globalResult.effective.workflow.subagent,
        effectiveEnv,
        out,
      });
    }

    await checkProjects(
      probe,
      store,
      globalConfig,
      models,
      gitPath,
      effectiveEnv,
      referencedHarnesses,
      out,
    );
  } else {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'skip',
      message: 'Skipped because SPECOVO_HOME is unavailable',
    });
  }

  await checkDevelopmentHarnesses(probe, globalConfig, referencedHarnesses, out);
  await checkHerdrIntegrations(probe, herdrPath, globalConfig, referencedHarnesses, out);

  const checks = out.checks;
  const summary = summarizeChecks(checks);
  return {
    ok: summary.fail === 0,
    specovoHome,
    generatedAt: now().toISOString(),
    summary,
    checks,
  };
}

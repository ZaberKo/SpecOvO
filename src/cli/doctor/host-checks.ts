import path from 'node:path';
import { isHostNamespaceSeccompBlocked } from '../../execution/bwrap-sandbox.js';
import { validateBashBinary, validateBwrapBinary } from '../../execution/security.js';
import { describeError } from '../errors.js';
import type { HostProbe } from '../host-probe.js';
import { assessNodeRuntime } from '../node-runtime.js';
import {
  CheckCollector,
  firstLine,
  type DiagnosticDetailValue,
  type DoctorOptions,
} from './types.js';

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

function parseSysctlInteger(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(value) ? undefined : value;
}

export async function checkNodeRuntime(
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

export async function checkGit(
  probe: HostProbe,
  out: CheckCollector,
): Promise<string | undefined> {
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

const NAMESPACE_FAILURE_HINTS: Record<
  BwrapNamespaceFailureCause,
  { message: string; hint: string }
> = {
  host_max_user_namespaces_zero: {
    message: 'Host kernel disables user namespaces (user.max_user_namespaces = 0)',
    hint: 'Run `sysctl -w user.max_user_namespaces=15000` on the host and persist it in /etc/sysctl.d/.',
  },
  host_unprivileged_userns_clone_disabled: {
    message:
      'Host kernel disables unprivileged user namespaces (kernel.unprivileged_userns_clone = 0)',
    hint: 'Run `sysctl -w kernel.unprivileged_userns_clone=1` on the host and persist it in /etc/sysctl.d/.',
  },
  host_apparmor_userns_restricted: {
    message:
      'Host AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1)',
    hint: 'Add an AppArmor profile granting `userns` to /usr/bin/bwrap or set kernel.apparmor_restrict_unprivileged_userns=0.',
  },
  container_seccomp_blocked: {
    message:
      'Host sysctls permit user namespaces, but the enclosing container seccomp profile blocks CLONE_NEWUSER/unshare',
    hint: 'Run the SpecOvO service outside the container or relax the container seccomp profile (e.g. allow `unshare`/`clone` with CLONE_NEWUSER).',
  },
  unknown: {
    message: 'bwrap could not create an unprivileged user namespace',
    hint: 'Run `/usr/bin/bwrap --unshare-user --ro-bind / / -- /bin/true` manually to inspect the error.',
  },
};

export async function checkBwrap(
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

export async function checkBash(probe: HostProbe, out: CheckCollector): Promise<void> {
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

export async function checkHerdr(
  probe: HostProbe,
  out: CheckCollector,
): Promise<string | undefined> {
  const herdrPath =
    (await probe.resolveExecutable('herdr', { includeUserLocalBins: true })) ??
    (await probe.resolveExecutable('hc', { includeUserLocalBins: true }));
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

export async function checkLarkCli(probe: HostProbe, out: CheckCollector): Promise<void> {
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

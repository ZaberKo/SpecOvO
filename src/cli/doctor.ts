import fs from 'node:fs';
import path from 'node:path';
import { isHostNamespaceSeccompBlocked } from '../execution/bwrap-sandbox.js';
import { validateBashBinary, validateBranchRefName, validateBwrapBinary } from '../execution/security.js';
import {
  ALL_PLATFORM_SKILLS,
  CLI_SKILL_NAMES,
  OFFICIAL_HERDR_WORKFLOW_SKILL_NAME,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  WORKFLOW_SKILL_NAMES,
  resolvePlatformSkillFilePath,
  resolveWorkflowSkillFilePath,
} from '../storage/curated-skills.js';
import { assertSafeIdentifier, resolveSpecovoHome } from '../storage/paths.js';
import {
  resolveSlotsFromConfigs,
  SpecovoStore,
} from '../storage/store.js';
import type { GlobalConfig, ProjectConfig } from '../storage/schemas.js';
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

async function checkGit(probe: HostProbe, out: CheckCollector): Promise<string | undefined> {
  const gitPath = await probe.resolveExecutable('git');
  if (!gitPath) {
    out.add({
      id: 'binary.git',
      category: 'binaries',
      title: 'git',
      status: 'fail',
      message: '`git` was not found on PATH',
      hint: 'Install git (e.g. `apt install git`).',
    });
    return undefined;
  }
  const version = await probe.runCommand(gitPath, ['--version']);
  out.add({
    id: 'binary.git',
    category: 'binaries',
    title: 'git',
    status: version.exitCode === 0 ? 'pass' : 'fail',
    message:
      version.exitCode === 0
        ? `${firstLine(version.stdout)} (${gitPath})`
        : `\`${gitPath} --version\` failed: ${firstLine(version.stderr) || version.spawnError || 'unknown error'}`,
    details: { path: gitPath },
  });
  return version.exitCode === 0 ? gitPath : undefined;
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
      hint: 'Install Herdr (`curl -fsSL https://herdr.dev/install.sh | sh`) and ensure ~/.local/bin is on PATH.',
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
  // Never execute the npm `scripts/run.js` shim here: it silently downloads the
  // native binary over the network when missing. Only resolve paths.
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
      hint: 'Run `specovo init` (or `specovo start`) to initialize SPECOVO_HOME, or pass --home <path>.',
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
  // Configuration files are still validated when only permissions are wrong.
  return true;
}

function checkGlobalConfig(store: SpecovoStore, out: CheckCollector): GlobalConfig | undefined {
  if (!fs.existsSync(store.paths.configPath)) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Tier 1)',
      status: 'fail',
      message: `${store.paths.configPath} does not exist`,
      hint: 'Run `specovo init` (or `specovo start`) to seed a default config.jsonc.',
    });
    return undefined;
  }
  try {
    const config = store.readGlobalConfig();
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Tier 1)',
      status: 'pass',
      message: `Valid (${Object.keys(config.agents).length} CLI presets, orchestrator ${config.orchestrator.provider}/${config.orchestrator.model})`,
    });
    return config;
  } catch (error) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Tier 1)',
      status: 'fail',
      message: describeError(error),
      hint: `Fix ${store.paths.configPath} against schemas/config.schema.json.`,
    });
    return undefined;
  }
}

function checkSchemaFiles(store: SpecovoStore, out: CheckCollector): void {
  const missing = [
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
        ? 'config/project/task JSON Schemas are present'
        : `Missing schema files: ${missing.map((p) => path.basename(p)).join(', ')}`,
    ...(missing.length === 0 ? {} : { hint: 'Run `specovo init` (or `specovo start`) to regenerate JSON Schemas.' }),
  });
}

function checkCuratedSkills(store: SpecovoStore, out: CheckCollector): void {
  const missing = ALL_PLATFORM_SKILLS.filter(
    (skill) => !fs.existsSync(resolvePlatformSkillFilePath(store.paths, skill.namespace, skill.name)),
  ).map((skill) => skill.key);

  const officialSkillNames = [
    OFFICIAL_HERDR_WORKFLOW_SKILL_NAME,
    ...OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  ] as const;
  const extractedOfficialSkills = officialSkillNames
    .filter((name) => fs.existsSync(resolveWorkflowSkillFilePath(store.paths, name)))
    .map((name) => `workflow/${name}`);

  const extractedSummary =
    extractedOfficialSkills.length > 0
      ? ` plus ${extractedOfficialSkills.length} extracted official workflow skill(s)`
      : '';

  out.add({
    id: 'config.skills',
    category: 'config',
    title: 'Platform skills (skills/{workflow,cli}/*/SKILL.md)',
    status: missing.length === 0 ? 'pass' : 'warn',
    message:
      missing.length === 0
        ? `All ${ALL_PLATFORM_SKILLS.length} bundled platform skills (${WORKFLOW_SKILL_NAMES.length} workflow + ${CLI_SKILL_NAMES.length} cli) are staged under skills/{workflow,cli}/${extractedSummary}`
        : `Missing platform skills: ${missing.join(', ')}`,
    details: {
      skills: ALL_PLATFORM_SKILLS.map((s) => s.key),
      workflowSkills: WORKFLOW_SKILL_NAMES.map((name) => `workflow/${name}`),
      cliSkills: CLI_SKILL_NAMES.map((name) => `cli/${name}`),
      extractedOfficialSkills,
    },
    ...(missing.length === 0
      ? {}
      : { hint: 'Run `specovo init` (or `specovo start`) to sync bundled platform skills.' }),
  });
}

async function checkOrchestratorModelAndSecret(
  store: SpecovoStore,
  config: GlobalConfig,
  env: NodeJS.ProcessEnv,
  piAuthPath: string | null | undefined,
  out: CheckCollector,
): Promise<void> {
  const providerId = config.orchestrator.provider.trim();
  const modelId = config.orchestrator.model.trim();
  const rawBaseUrl = config.orchestrator.baseUrl?.trim();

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
        id: 'config.orchestrator.model',
        category: 'config',
        title: 'Orchestrator model',
        status: 'fail',
        message: `Invalid orchestrator.baseUrl "${rawBaseUrl}": must be a valid http(s) URL`,
        hint: 'Set orchestrator.baseUrl to an http:// or https:// endpoint URL, or remove it to use the built-in provider URL.',
      });
      return;
    }
  }

  const models = createConfiguredModels({
    store,
    env,
    ...(piAuthPath !== undefined ? { piAuthPath } : {}),
  });

  const provider = models.getProvider(providerId);
  const resolvedModel = provider ? models.getModel(providerId, modelId) : undefined;
  if (!provider) {
    out.add({
      id: 'config.orchestrator.model',
      category: 'config',
      title: 'Orchestrator model',
      status: 'fail',
      message: `Unknown Orchestrator provider "${providerId}" (no built-in provider and no orchestrator.baseUrl configured)`,
      hint: 'Use a built-in pi-ai provider (e.g. anthropic, openai, google, deepseek, openrouter) or set orchestrator.baseUrl for a custom OpenAI-compatible endpoint.',
    });
  } else if (!resolvedModel) {
    out.add({
      id: 'config.orchestrator.model',
      category: 'config',
      title: 'Orchestrator model',
      status: 'fail',
      message: `Model "${modelId}" was not found under provider "${providerId}"`,
      hint: `Check config.jsonc orchestrator.model against models supported by "${providerId}", or set orchestrator.baseUrl if using a custom proxy model alias.`,
    });
  } else {
    out.add({
      id: 'config.orchestrator.model',
      category: 'config',
      title: 'Orchestrator model',
      status: 'pass',
      message: `Resolved ${providerId}/${modelId}${rawBaseUrl ? ` via ${rawBaseUrl}` : ''}`,
      details: {
        provider: providerId,
        model: modelId,
        api: resolvedModel.api,
        baseUrl: resolvedModel.baseUrl,
        ...(config.orchestrator.thinkingLevel
          ? { thinkingLevel: config.orchestrator.thinkingLevel }
          : {}),
      },
    });
  }

  const envVar = config.orchestrator.apiKeyEnvVar;
  if (envVar !== undefined) {
    const present = typeof env[envVar] === 'string' && env[envVar]!.trim().length > 0;
    out.add({
      id: 'secrets.orchestrator',
      category: 'secrets',
      title: 'Orchestrator model API key',
      status: present ? 'pass' : 'fail',
      message: present
        ? `Environment variable ${envVar} is set`
        : `Environment variable ${envVar} (orchestrator.apiKeyEnvVar) is not set`,
      ...(present
        ? {}
        : {
            hint: `Export ${envVar} in the service environment before \`specovo start\` (or omit orchestrator.apiKeyEnvVar in config.jsonc to use ambient provider env vars / ~/.pi/agent/auth.json).`,
          }),
    });
    return;
  }

  if (!provider) {
    out.add({
      id: 'secrets.orchestrator',
      category: 'secrets',
      title: 'Orchestrator model API key',
      status: 'skip',
      message: `orchestrator.apiKeyEnvVar is not configured (unknown provider "${providerId}")`,
    });
    return;
  }

  const authCheck = await models.checkAuth(providerId);
  if (authCheck) {
    out.add({
      id: 'secrets.orchestrator',
      category: 'secrets',
      title: 'Orchestrator model API key',
      status: 'pass',
      message: `Orchestrator provider "${providerId}" credentials resolved (${authCheck.source ?? authCheck.type})`,
    });
    return;
  }

  out.add({
    id: 'secrets.orchestrator',
    category: 'secrets',
    title: 'Orchestrator model API key',
    status: 'warn',
    message: `No credentials detected for Orchestrator provider "${providerId}"`,
    hint: 'Set orchestrator.apiKeyEnvVar in config.jsonc, export the provider API key environment variable, or sign in via ~/.pi/agent/auth.json.',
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
  const id = `repo.${project.id}`;
  const title = `Target repository (${project.id})`;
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
  try {
    validateBranchRefName(project.baseBranch);
  } catch (error) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `Invalid baseBranch "${project.baseBranch}": ${describeError(error)}`,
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
  const branch = await probe.runCommand(gitPath, [
    '-C',
    project.repoPath,
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/heads/${project.baseBranch}`,
  ]);
  out.add({
    id,
    category: 'config',
    title,
    status: branch.exitCode === 0 ? 'pass' : 'fail',
    message:
      branch.exitCode === 0
        ? `${project.repoPath} has baseBranch "${project.baseBranch}"`
        : `Configured baseBranch "${project.baseBranch}" does not exist in ${project.repoPath}`,
    details: { repoPath: project.repoPath, baseBranch: project.baseBranch },
  });
}

function checkProjectTasks(
  store: SpecovoStore,
  globalConfig: GlobalConfig | undefined,
  project: ProjectConfig,
  out: CheckCollector,
): void {
  const stateDir = store.paths.stateDir(project.id);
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
      const task = store.readTaskState(project.id, slug);
      if (globalConfig) {
        resolveSlotsFromConfigs(globalConfig, project, task);
      }
      valid += 1;
    } catch (error) {
      invalid.push(`${fileName}: ${describeError(error)}`);
    }
  }
  out.add({
    id: `config.tasks.${project.id}`,
    category: 'config',
    title: `state/*.jsonc (Tier 3, ${project.id})`,
    status: invalid.length === 0 ? 'pass' : 'fail',
    message:
      invalid.length === 0
        ? `${valid} task state file(s) valid`
        : `${invalid.length} invalid task state file(s): ${invalid.join(' | ')}`,
    ...(invalid.length === 0 ? {} : { details: { invalid } }),
  });
}

async function checkProjects(
  probe: HostProbe,
  store: SpecovoStore,
  globalConfig: GlobalConfig | undefined,
  gitPath: string | undefined,
  env: NodeJS.ProcessEnv,
  out: CheckCollector,
): Promise<ReadonlySet<string>> {
  const referencedPresets = new Set<string>();
  const dirs = listProjectDirectories(store);
  if (dirs.length === 0) {
    out.add({
      id: 'config.projects',
      category: 'config',
      title: 'Projects (Tier 2)',
      status: 'warn',
      message: 'No projects are configured under projects/<id>/project.jsonc',
      hint: 'Run `specovo init --project <id> --repo /abs/path/to/repo` to scaffold a project binding.',
    });
    return referencedPresets;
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
      if (globalConfig) {
        resolveSlotsFromConfigs(globalConfig, project);
      }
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
    out.add({
      id: `config.project.${project.id}`,
      category: 'config',
      title: `project.jsonc (${project.id})`,
      status: 'pass',
      message: `Valid (initialized: ${project.initialized}, coder: ${project.defaults.coder}, reviewer: ${project.defaults.reviewer})`,
    });
    validProjects.push(project);
    referencedPresets.add(project.defaults.coder);
    referencedPresets.add(project.defaults.reviewer);
    for (const slug of store.listTaskSlugs(project.id)) {
      try {
        const task = store.readTaskState(project.id, slug);
        if (task.coder) referencedPresets.add(task.coder);
        if (task.reviewer) referencedPresets.add(task.reviewer);
      } catch {
        // Invalid tasks are reported by checkProjectTasks.
      }
    }

    const secretPresent =
      typeof env[project.appSecretEnvVar] === 'string' && env[project.appSecretEnvVar]!.trim().length > 0;
    out.add({
      id: `secrets.feishu.${project.id}`,
      category: 'secrets',
      title: `Feishu appSecret (${project.id})`,
      status: secretPresent ? 'pass' : 'fail',
      message: secretPresent
        ? `Environment variable ${project.appSecretEnvVar} is set`
        : `Environment variable ${project.appSecretEnvVar} (appSecretEnvVar) is not set`,
      ...(secretPresent
        ? {}
        : { hint: `Export ${project.appSecretEnvVar} in the service environment; never store appSecret in .jsonc files.` }),
    });

    await checkProjectRepository(probe, gitPath, project, out);
    checkProjectTasks(store, globalConfig, project, out);
  }

  // Cross-project isolation: Mode B 1:1 bindings and non-overlapping Target Repositories.
  const conflicts: string[] = [];
  for (let i = 0; i < validProjects.length; i += 1) {
    for (let j = i + 1; j < validProjects.length; j += 1) {
      const a = validProjects[i]!;
      const b = validProjects[j]!;
      if (pathsOverlap(a.repoPath, b.repoPath)) {
        conflicts.push(`repoPath of "${a.id}" and "${b.id}" overlap`);
      }
      if (a.appId === b.appId) {
        conflicts.push(`"${a.id}" and "${b.id}" share Feishu appId ${a.appId}`);
      }
      if (a.chatId === b.chatId) {
        conflicts.push(`"${a.id}" and "${b.id}" share Feishu chatId ${a.chatId}`);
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
        ? `${validProjects.length} project(s) with distinct repositories, Bots, and groups`
        : conflicts.join('; '),
  });
  return referencedPresets;
}

async function checkRegisteredAgents(
  probe: HostProbe,
  globalConfig: GlobalConfig | undefined,
  referencedPresets: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  out: CheckCollector,
): Promise<void> {
  if (!globalConfig) {
    out.add({
      id: 'agents.cli',
      category: 'agents',
      title: 'Registered coding CLIs',
      status: 'skip',
      message: 'Skipped because config.jsonc is invalid or missing',
    });
    return;
  }
  const presetsByEngine = new Map<string, string[]>();
  for (const [presetKey, preset] of Object.entries(globalConfig.agents)) {
    const list = presetsByEngine.get(preset.cli) ?? [];
    list.push(presetKey);
    presetsByEngine.set(preset.cli, list);
  }
  if (presetsByEngine.size === 0) {
    out.add({
      id: 'agents.cli',
      category: 'agents',
      title: 'Registered coding CLIs',
      status: 'fail',
      message: 'config.jsonc agents registers zero CLI presets',
    });
    return;
  }

  const engineResults: Array<{
    engine: string;
    presets: string[];
    referenced: string[];
    resolved: string | undefined;
  }> = [];
  for (const engine of [...presetsByEngine.keys()].sort()) {
    const presets = presetsByEngine.get(engine)!;
    const referenced = presets.filter((key) => referencedPresets.has(key));
    const resolved = await probe.resolveExecutable(engine);
    engineResults.push({ engine, presets, referenced, resolved });
  }

  const anyEngineInstalled = engineResults.some((entry) => entry.resolved !== undefined);
  for (const entry of engineResults) {
    const isRequired = entry.referenced.length > 0 || !anyEngineInstalled;
    const status: DiagnosticStatus = entry.resolved ? 'pass' : isRequired ? 'fail' : 'warn';
    out.add({
      id: `agents.${entry.engine}`,
      category: 'agents',
      title: `${entry.engine} CLI`,
      status,
      message: entry.resolved
        ? `${entry.engine} resolved at ${entry.resolved} (presets: ${entry.presets.join(', ')})`
        : isRequired
          ? `\`${entry.engine}\` is not on PATH and is required by presets: ${(entry.referenced.length > 0 ? entry.referenced : entry.presets).join(', ')}`
          : `\`${entry.engine}\` is not on PATH (unused presets: ${entry.presets.join(', ')})`,
      details: {
        presets: entry.presets,
        referencedPresets: entry.referenced,
        ...(entry.resolved ? { path: entry.resolved } : {}),
      },
      ...(entry.resolved
        ? {}
        : {
            hint: `Install and log in to the ${entry.engine} CLI for the service user, or remove unused presets from config.jsonc.`,
          }),
    });
  }

  // Validate declared `envVars` on each CLI preset without ever printing secret values.
  for (const [presetKey, preset] of Object.entries(globalConfig.agents).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const requiredEnvVars = preset.envVars ?? [];
    if (requiredEnvVars.length === 0) {
      continue;
    }
    const missing = requiredEnvVars.filter(
      (varName) => typeof env[varName] !== 'string' || env[varName]!.trim().length === 0,
    );
    const isReferenced = referencedPresets.has(presetKey);
    const status: DiagnosticStatus =
      missing.length === 0 ? 'pass' : isReferenced ? 'fail' : 'warn';
    out.add({
      id: `secrets.agent.${presetKey}`,
      category: 'secrets',
      title: `CLI preset envVars (${presetKey})`,
      status,
      message:
        missing.length === 0
          ? `All declared envVars are set (${requiredEnvVars.join(', ')})`
          : `Missing declared envVar(s) for preset "${presetKey}": ${missing.join(', ')}`,
      ...(missing.length === 0
        ? {}
        : {
            hint: `Export ${missing.join(', ')} in the service environment before running tasks with preset "${presetKey}".`,
          }),
    });
  }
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
  const env = options.env ?? process.env;
  const probe = options.probe ?? new NodeHostProbe({ env });
  const now = options.now ?? (() => new Date());
  const out = new CheckCollector();

  await checkNodeRuntime(probe, options, out);
  const gitPath = await checkGit(probe, out);
  await checkBash(probe, out);
  await checkBwrap(probe, options, out);
  await checkHerdr(probe, out);
  await checkLarkCli(probe, out);

  let specovoHome: string;
  try {
    specovoHome = resolveSpecovoHome(options.homeDir, env);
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
      specovoHome: options.homeDir ?? env.SPECOVO_HOME ?? '',
      generatedAt: now().toISOString(),
      summary: summarizeChecks(checks),
      checks,
    };
  }

  const homeUsable = await checkHomeDirectory(probe, specovoHome, out);
  let globalConfig: GlobalConfig | undefined;
  let referencedPresets: ReadonlySet<string> = new Set();
  if (homeUsable) {
    const store = new SpecovoStore({ homeDir: specovoHome, env });
    globalConfig = checkGlobalConfig(store, out);
    checkSchemaFiles(store, out);
    checkCuratedSkills(store, out);
    if (globalConfig) {
      await checkOrchestratorModelAndSecret(store, globalConfig, env, options.piAuthPath, out);
    }
    referencedPresets = await checkProjects(probe, store, globalConfig, gitPath, env, out);
  } else {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Tier 1)',
      status: 'skip',
      message: 'Skipped because SPECOVO_HOME is unavailable',
    });
  }
  await checkRegisteredAgents(probe, globalConfig, referencedPresets, env, out);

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

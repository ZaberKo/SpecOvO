import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { AuthInteraction, Models } from '@earendil-works/pi-ai';
import {
  CODING_HARNESS_VALUES,
  SpecovoStore,
  type CodingHarness,
  type FeishuDomainKind,
} from '../storage/index.js';
import { DaemonAlreadyRunningError } from './runtime-files.js';
import {
  createStreamLogger,
  NodeRuntimeUnsupportedError,
  SpecovoDaemon,
  type DaemonStopSummary,
  type SpecovoDaemonOptions,
} from './daemon.js';
import { runDoctor } from './doctor.js';
import { describeError } from './errors.js';
import { formatDoctorReport, formatStatusReport, sanitizeTerminalText } from './format.js';
import type { HostProbe } from './host-probe.js';
import { formatInitReport, runInit } from './init.js';
import { formatLoginReport, runLogin } from './login.js';
import { formatSetupReport, runSetup, type SetupPrompter } from './setup.js';
import { collectStatus } from './status.js';

export interface CliOutputStream {
  write(chunk: string): unknown;
}

/** Minimal daemon surface used by `specovo start`, injectable for tests. */
export interface CliDaemonRunner {
  start(): Promise<void>;
  waitUntilStopped(): Promise<DaemonStopSummary>;
}

export interface SpecovoCliDeps {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: CliOutputStream;
  readonly stderr?: CliOutputStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: HostProbe;
  readonly prompter?: SetupPrompter;
  readonly isInteractiveTty?: boolean;
  readonly models?: Models;
  readonly loginInteraction?: AuthInteraction;
  readonly piAuthPath?: string | null;
  readonly larkCliBinary?: string | null;
  /** Extra daemon wiring (workflow handlers, signal target, factories). */
  readonly daemonOptions?: Omit<SpecovoDaemonOptions, 'homeDir' | 'env' | 'allowNode24'>;
  readonly createDaemon?: (options: SpecovoDaemonOptions) => CliDaemonRunner;
  readonly now?: () => Date;
}

export const CLI_EXIT_CODES = {
  ok: 0,
  failure: 1,
  usage: 2,
} as const;

export const SPECOVO_USAGE = `Usage: specovo <command> [options]

Commands:
  setup               Interactive global setup (feishu.jsonc, config.jsonc, and 0600 ~/.specovo/.env)
  login [provider]    Sign in to a pi-ai model provider via OAuth (-> 0600 ~/.specovo/auth.json)
  init                Register or update a local project binding (projects/<id>/project.jsonc)
  start               Start the SpecOvO service daemon (global Feishu Bot, CardKit panels, recovery)
  status              Show global Bot, configured projects, active tasks, and daemon state (offline)
  doctor              Validate host readiness (Node.js, git, bwrap, herdr, lark-cli, configs, harnesses)
  help                Show this help

Options:
  --home <path>             SPECOVO_HOME directory (default: $SPECOVO_HOME or ~/.specovo)
  --project <id>            Project ID for projects/<id>/project.jsonc (init)
  --name <name>             Human-readable project name (init)
  --repo <path>             Target Git repository path (init)
  --base-branch <name>      Base Git branch (init, default: main)
  --chat-id <id>            Bound Feishu/Lark group chat ID oc_... (init)
  --with-config             Also scaffold projects/<id>/config.jsonc overrides (init)
  --coder <harness>         Default coder harness: claude | codex | agy | pi (setup, init)
  --reviewer <harness>      Default reviewer harness: claude | codex | agy | pi (init)
  --app-id <id>             Global Feishu/Lark Bot App ID cli_... (setup)
  --app-secret <secret>     Global Feishu/Lark Bot App Secret -> 0600 .env (setup)
  --app-secret-env <name>   Env var name for Bot App Secret (setup, default: FEISHU_APP_SECRET)
  --domain <kind>           Feishu platform domain: feishu | lark (setup)
  --feishu-domain <url>     Custom enterprise web domain, e.g. https://acme.feishu.cn (setup)
  --repos-dir <path>        Managed workspace root for Feishu @<bot-name> bind repos (setup, default: ~/specovo-repos)
  --global-admin <open_id>  Comma-separated Global Admin Feishu open_id(s) (setup)
  --provider <id>           Default workflow.orchestrator provider (setup)
  --model <id>              Default workflow.orchestrator model (setup)
  --api-key-env <name>      Optional API key env var name for workflow.orchestrator (setup)
  --api-key <secret>        Optional provider API key -> 0600 .env (setup)
  --non-interactive         Apply provided setup flags without prompting on stdin (setup)
  --list                    List supported pi-ai login providers and auth status (login)
  --logout                  Remove stored credentials for <provider> from auth.json (login)
  --json                    Print machine-readable JSON (setup, login, init, status, doctor)
  --allow-node24            Tolerate Node.js 24/25 as a development fallback (start, doctor)
  -h, --help                Show this help
  -v, --version             Print the SpecOvO version
`;

const COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  setup: new Set([
    'home',
    'app-id',
    'app-secret',
    'app-secret-env',
    'domain',
    'feishu-domain',
    'repos-dir',
    'global-admin',
    'provider',
    'model',
    'api-key-env',
    'api-key',
    'coder',
    'non-interactive',
    'json',
  ]),
  login: new Set(['home', 'list', 'logout', 'json']),
  init: new Set([
    'home',
    'project',
    'name',
    'repo',
    'base-branch',
    'chat-id',
    'with-config',
    'coder',
    'reviewer',
    'json',
  ]),
  start: new Set(['home', 'allow-node24']),
  status: new Set(['home', 'json']),
  doctor: new Set(['home', 'json', 'allow-node24']),
  help: new Set([]),
};

class CliUsageError extends Error {}

function isCodingHarness(value: string): value is CodingHarness {
  return (CODING_HARNESS_VALUES as readonly string[]).includes(value);
}

export function readSpecovoVersion(): string {
  try {
    const manifestUrl = new URL('../../package.json', import.meta.url);
    const manifest = JSON.parse(fs.readFileSync(manifestUrl, 'utf8')) as { name?: unknown; version?: unknown };
    if (manifest.name === 'specovo' && typeof manifest.version === 'string') {
      return manifest.version;
    }
  } catch {
    // Fall through to the unknown marker.
  }
  return 'unknown';
}

interface ParsedCli {
  readonly command: string | undefined;
  readonly loginProvider?: string;
  readonly home?: string;
  readonly project?: string;
  readonly name?: string;
  readonly repo?: string;
  readonly baseBranch?: string;
  readonly chatId?: string;
  readonly withConfig: boolean;
  readonly coder?: CodingHarness;
  readonly reviewer?: CodingHarness;
  readonly appId?: string;
  readonly appSecret?: string;
  readonly appSecretEnv?: string;
  readonly domain?: FeishuDomainKind;
  readonly feishuDomain?: string;
  readonly reposDir?: string;
  readonly globalAdmins?: readonly string[];
  readonly provider?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly nonInteractive: boolean;
  readonly list: boolean;
  readonly logout: boolean;
  readonly json: boolean;
  readonly allowNode24: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

function parseCli(argv: readonly string[]): ParsedCli {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        home: { type: 'string' },
        project: { type: 'string' },
        name: { type: 'string' },
        repo: { type: 'string' },
        'base-branch': { type: 'string' },
        'chat-id': { type: 'string' },
        'with-config': { type: 'boolean', default: false },
        coder: { type: 'string' },
        reviewer: { type: 'string' },
        'app-id': { type: 'string' },
        'app-secret': { type: 'string' },
        'app-secret-env': { type: 'string' },
        domain: { type: 'string' },
        'feishu-domain': { type: 'string' },
        'repos-dir': { type: 'string' },
        'global-admin': { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        'api-key-env': { type: 'string' },
        'api-key': { type: 'string' },
        'non-interactive': { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        logout: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'allow-node24': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    throw new CliUsageError(describeError(error));
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (command !== undefined && !(command in COMMAND_FLAGS)) {
    throw new CliUsageError(`Unknown command "${command}"`);
  }
  if (command === 'login') {
    if (positionals.length > 2) {
      throw new CliUsageError(`Unexpected argument "${positionals[2]}"`);
    }
  } else if (positionals.length > 1) {
    throw new CliUsageError(`Unexpected argument "${positionals[1]}"`);
  }
  if (values.home !== undefined && values.home.trim().length === 0) {
    throw new CliUsageError('--home requires a non-empty path');
  }
  if (values.project !== undefined && values.project.trim().length === 0) {
    throw new CliUsageError('--project requires a non-empty project ID');
  }
  if (
    values.domain !== undefined &&
    values.domain !== 'feishu' &&
    values.domain !== 'lark'
  ) {
    throw new CliUsageError('--domain must be either "feishu" or "lark"');
  }
  if (values.coder !== undefined && !isCodingHarness(values.coder)) {
    throw new CliUsageError(
      `--coder must be one of ${CODING_HARNESS_VALUES.join(', ')}`,
    );
  }
  if (values.reviewer !== undefined && !isCodingHarness(values.reviewer)) {
    throw new CliUsageError(
      `--reviewer must be one of ${CODING_HARNESS_VALUES.join(', ')}`,
    );
  }

  if (command !== undefined) {
    const allowed = COMMAND_FLAGS[command]!;
    const used: string[] = [];
    if (values.home !== undefined) used.push('home');
    if (values.project !== undefined) used.push('project');
    if (values.name !== undefined) used.push('name');
    if (values.repo !== undefined) used.push('repo');
    if (values['base-branch'] !== undefined) used.push('base-branch');
    if (values['chat-id'] !== undefined) used.push('chat-id');
    if (values['with-config']) used.push('with-config');
    if (values.coder !== undefined) used.push('coder');
    if (values.reviewer !== undefined) used.push('reviewer');
    if (values['app-id'] !== undefined) used.push('app-id');
    if (values['app-secret'] !== undefined) used.push('app-secret');
    if (values['app-secret-env'] !== undefined) used.push('app-secret-env');
    if (values.domain !== undefined) used.push('domain');
    if (values['feishu-domain'] !== undefined) used.push('feishu-domain');
    if (values['repos-dir'] !== undefined) used.push('repos-dir');
    if (values['global-admin'] !== undefined) used.push('global-admin');
    if (values.provider !== undefined) used.push('provider');
    if (values.model !== undefined) used.push('model');
    if (values['api-key-env'] !== undefined) used.push('api-key-env');
    if (values['api-key'] !== undefined) used.push('api-key');
    if (values['non-interactive']) used.push('non-interactive');
    if (values.list) used.push('list');
    if (values.logout) used.push('logout');
    if (values.json) used.push('json');
    if (values['allow-node24']) used.push('allow-node24');
    for (const flag of used) {
      if (!allowed.has(flag)) {
        throw new CliUsageError(`Option --${flag} is not supported by "specovo ${command}"`);
      }
    }
  }

  const globalAdmins =
    values['global-admin'] !== undefined
      ? values['global-admin']
          .split(/[\s,]+/)
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;

  return {
    command,
    ...(command === 'login' && positionals[1] !== undefined ? { loginProvider: positionals[1] } : {}),
    ...(values.home !== undefined ? { home: values.home } : {}),
    ...(values.project !== undefined ? { project: values.project } : {}),
    ...(values.name !== undefined ? { name: values.name } : {}),
    ...(values.repo !== undefined ? { repo: values.repo } : {}),
    ...(values['base-branch'] !== undefined ? { baseBranch: values['base-branch'] } : {}),
    ...(values['chat-id'] !== undefined ? { chatId: values['chat-id'] } : {}),
    withConfig: values['with-config'] === true,
    ...(values.coder !== undefined && isCodingHarness(values.coder) ? { coder: values.coder } : {}),
    ...(values.reviewer !== undefined && isCodingHarness(values.reviewer)
      ? { reviewer: values.reviewer }
      : {}),
    ...(values['app-id'] !== undefined ? { appId: values['app-id'] } : {}),
    ...(values['app-secret'] !== undefined ? { appSecret: values['app-secret'] } : {}),
    ...(values['app-secret-env'] !== undefined ? { appSecretEnv: values['app-secret-env'] } : {}),
    ...(values.domain === 'feishu' || values.domain === 'lark' ? { domain: values.domain } : {}),
    ...(values['feishu-domain'] !== undefined ? { feishuDomain: values['feishu-domain'] } : {}),
    ...(values['repos-dir'] !== undefined ? { reposDir: values['repos-dir'] } : {}),
    ...(globalAdmins !== undefined ? { globalAdmins } : {}),
    ...(values.provider !== undefined ? { provider: values.provider } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values['api-key-env'] !== undefined ? { apiKeyEnv: values['api-key-env'] } : {}),
    ...(values['api-key'] !== undefined ? { apiKey: values['api-key'] } : {}),
    nonInteractive: values['non-interactive'] === true,
    list: values.list === true,
    logout: values.logout === true,
    json: values.json === true,
    allowNode24: values['allow-node24'] === true,
    help: values.help === true,
    version: values.version === true,
  };
}

function resolveIsInteractiveTty(deps: SpecovoCliDeps): boolean {
  if (deps.isInteractiveTty !== undefined) {
    return deps.isInteractiveTty;
  }
  if (deps.prompter !== undefined) {
    return true;
  }
  if (deps.stdin !== undefined || deps.stdout !== undefined) {
    return Boolean((deps.stdin as { isTTY?: boolean } | undefined)?.isTTY);
  }
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function runStart(
  parsed: ParsedCli,
  deps: SpecovoCliDeps,
  stdout: CliOutputStream,
  stderr: CliOutputStream,
): Promise<number> {
  const env = deps.env ?? process.env;
  if (!deps.createDaemon) {
    const store = new SpecovoStore({ homeDir: parsed.home, env });
    if (!store.isGlobalBotConfigured()) {
      if (resolveIsInteractiveTty(deps)) {
        stdout.write(
          'Global Feishu Bot is not configured yet — launching interactive `specovo setup`...\n',
        );
        const setupReport = await runSetup({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(deps.stdin ? { stdin: deps.stdin } : {}),
          stdout,
          ...(deps.prompter ? { prompter: deps.prompter } : {}),
          ...(deps.larkCliBinary !== undefined ? { larkCliBinary: deps.larkCliBinary } : {}),
        });
        stdout.write(formatSetupReport(setupReport));
      } else if (!deps.daemonOptions?.createGateway) {
        stderr.write(
          'specovo start: Global Feishu Bot is not configured in feishu.jsonc / ~/.specovo/.env. Run `specovo setup` first.\n',
        );
        return CLI_EXIT_CODES.failure;
      }
    }
  }

  const options: SpecovoDaemonOptions = {
    logger: createStreamLogger(stderr),
    ...deps.daemonOptions,
    ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    allowNode24: parsed.allowNode24,
  };
  const daemon = deps.createDaemon ? deps.createDaemon(options) : new SpecovoDaemon(options);
  try {
    await daemon.start();
  } catch (error) {
    if (error instanceof NodeRuntimeUnsupportedError || error instanceof DaemonAlreadyRunningError) {
      stderr.write(`specovo start: ${sanitizeTerminalText(error.message)}\n`);
    } else {
      stderr.write(`specovo start: daemon failed to start: ${sanitizeTerminalText(describeError(error))}\n`);
    }
    return CLI_EXIT_CODES.failure;
  }
  const summary = await daemon.waitUntilStopped();
  if (summary.errors.length > 0) {
    stderr.write(`specovo start: shutdown completed with ${summary.errors.length} error(s)\n`);
    return CLI_EXIT_CODES.failure;
  }
  return CLI_EXIT_CODES.ok;
}

/**
 * Programmatic `specovo` CLI runner. Returns the process exit code instead of
 * exiting so it can be embedded and tested without spawning processes.
 */
export async function runSpecovoCli(argv: readonly string[], deps: SpecovoCliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;

  let parsed: ParsedCli;
  try {
    parsed = parseCli(argv);
  } catch (error) {
    stderr.write(`specovo: ${sanitizeTerminalText(describeError(error))}\n\n${SPECOVO_USAGE}`);
    return CLI_EXIT_CODES.usage;
  }

  if (parsed.version) {
    stdout.write(`specovo ${readSpecovoVersion()}\n`);
    return CLI_EXIT_CODES.ok;
  }
  if (parsed.help || parsed.command === undefined || parsed.command === 'help') {
    stdout.write(SPECOVO_USAGE);
    return parsed.command === undefined && !parsed.help ? CLI_EXIT_CODES.usage : CLI_EXIT_CODES.ok;
  }

  try {
    switch (parsed.command) {
      case 'setup': {
        const report = await runSetup({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(deps.stdin ? { stdin: deps.stdin } : {}),
          stdout,
          ...(deps.prompter ? { prompter: deps.prompter } : {}),
          nonInteractive: parsed.nonInteractive || !resolveIsInteractiveTty(deps),
          ...(parsed.appId !== undefined ? { appId: parsed.appId } : {}),
          ...(parsed.appSecret !== undefined ? { appSecret: parsed.appSecret } : {}),
          ...(parsed.appSecretEnv !== undefined ? { appSecretEnvVar: parsed.appSecretEnv } : {}),
          ...(parsed.domain !== undefined ? { domain: parsed.domain } : {}),
          ...(parsed.feishuDomain !== undefined ? { feishuDomain: parsed.feishuDomain } : {}),
          ...(parsed.reposDir !== undefined ? { reposDir: parsed.reposDir } : {}),
          ...(parsed.globalAdmins !== undefined ? { globalAdmins: parsed.globalAdmins } : {}),
          ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
          ...(parsed.model !== undefined ? { model: parsed.model } : {}),
          ...(parsed.apiKeyEnv !== undefined ? { apiKeyEnvVar: parsed.apiKeyEnv } : {}),
          ...(parsed.apiKey !== undefined ? { apiKey: parsed.apiKey } : {}),
          ...(parsed.coder !== undefined ? { coderHarness: parsed.coder } : {}),
          ...(deps.larkCliBinary !== undefined ? { larkCliBinary: deps.larkCliBinary } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatSetupReport(report));
        return CLI_EXIT_CODES.ok;
      }
      case 'login': {
        const report = await runLogin({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(parsed.loginProvider !== undefined ? { providerId: parsed.loginProvider } : {}),
          listOnly: parsed.list || (!parsed.loginProvider && !parsed.logout && !resolveIsInteractiveTty(deps)),
          logout: parsed.logout,
          ...(deps.models ? { models: deps.models } : {}),
          ...(deps.piAuthPath !== undefined ? { piAuthPath: deps.piAuthPath } : {}),
          ...(deps.loginInteraction ? { interaction: deps.loginInteraction } : {}),
          ...(deps.stdin ? { stdin: deps.stdin } : {}),
          stdout,
          ...(deps.prompter ? { prompter: deps.prompter } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatLoginReport(report));
        return CLI_EXIT_CODES.ok;
      }
      case 'init': {
        const report = await runInit({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(parsed.project !== undefined ? { projectId: parsed.project } : {}),
          ...(parsed.name !== undefined ? { projectName: parsed.name } : {}),
          ...(parsed.repo !== undefined ? { repoPath: parsed.repo } : {}),
          ...(parsed.baseBranch !== undefined ? { baseBranch: parsed.baseBranch } : {}),
          ...(parsed.chatId !== undefined ? { chatId: parsed.chatId } : {}),
          withOverrideConfig: parsed.withConfig,
          ...(parsed.coder !== undefined ? { coderHarness: parsed.coder } : {}),
          ...(parsed.reviewer !== undefined ? { reviewerHarness: parsed.reviewer } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatInitReport(report));
        return CLI_EXIT_CODES.ok;
      }
      case 'doctor': {
        const report = await runDoctor({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(deps.probe ? { probe: deps.probe } : {}),
          ...(deps.piAuthPath !== undefined ? { piAuthPath: deps.piAuthPath } : {}),
          allowNode24: parsed.allowNode24,
          ...(deps.now ? { now: deps.now } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
        return report.ok ? CLI_EXIT_CODES.ok : CLI_EXIT_CODES.failure;
      }
      case 'status': {
        const report = collectStatus({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(deps.now ? { now: deps.now } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatusReport(report));
        return CLI_EXIT_CODES.ok;
      }
      case 'start':
        return await runStart(parsed, { ...deps, env }, stdout, stderr);
      default:
        stderr.write(`specovo: unknown command\n\n${SPECOVO_USAGE}`);
        return CLI_EXIT_CODES.usage;
    }
  } catch (error) {
    stderr.write(`specovo ${parsed.command}: ${sanitizeTerminalText(describeError(error))}\n`);
    return CLI_EXIT_CODES.failure;
  }
}

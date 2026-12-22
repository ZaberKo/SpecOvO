import fs from 'node:fs';
import { parseArgs } from 'node:util';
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
  readonly stdout?: CliOutputStream;
  readonly stderr?: CliOutputStream;
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: HostProbe;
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
  init      Initialize SPECOVO_HOME (config.jsonc, schemas, skills) and optionally scaffold a project
  start     Start the SpecOvO service daemon (Feishu WSClients, Bitable sync, recovery)
  status    Show configured projects, active tasks, and daemon state (offline)
  doctor    Validate host readiness (Node.js, git, bwrap, herdr, lark-cli, configs, CLIs)
  help      Show this help

Options:
  --home <path>         SPECOVO_HOME directory (default: $SPECOVO_HOME or ~/.specovo)
  --project <id>        Scaffold projects/<id>/project.jsonc if absent (init)
  --repo <path>         Target repository path for scaffolded project.jsonc (init)
  --base-branch <name>  Base Git branch for scaffolded project.jsonc (init, default: main)
  --app-id <id>         Feishu/Lark App ID for scaffolded project.jsonc (init)
  --chat-id <id>        Feishu/Lark group chat ID for scaffolded project.jsonc (init)
  --domain <kind>       Feishu domain: feishu | lark (init, default: feishu)
  --json                Print machine-readable JSON (init, status, doctor)
  --allow-node24        Tolerate Node.js 24/25 as a development fallback (start, doctor)
  -h, --help            Show this help
  -v, --version         Print the SpecOvO version
`;

const COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  init: new Set(['home', 'project', 'repo', 'base-branch', 'app-id', 'chat-id', 'domain', 'json']),
  start: new Set(['home', 'allow-node24']),
  status: new Set(['home', 'json']),
  doctor: new Set(['home', 'json', 'allow-node24']),
  help: new Set([]),
};

class CliUsageError extends Error {}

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
  readonly home?: string;
  readonly project?: string;
  readonly repo?: string;
  readonly baseBranch?: string;
  readonly appId?: string;
  readonly chatId?: string;
  readonly domain?: 'feishu' | 'lark';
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
        repo: { type: 'string' },
        'base-branch': { type: 'string' },
        'app-id': { type: 'string' },
        'chat-id': { type: 'string' },
        domain: { type: 'string' },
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
  if (positionals.length > 1) {
    throw new CliUsageError(`Unexpected argument "${positionals[1]}"`);
  }
  const command = positionals[0];
  if (command !== undefined && !(command in COMMAND_FLAGS)) {
    throw new CliUsageError(`Unknown command "${command}"`);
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
  if (command !== undefined) {
    const allowed = COMMAND_FLAGS[command]!;
    const used: string[] = [];
    if (values.home !== undefined) used.push('home');
    if (values.project !== undefined) used.push('project');
    if (values.repo !== undefined) used.push('repo');
    if (values['base-branch'] !== undefined) used.push('base-branch');
    if (values['app-id'] !== undefined) used.push('app-id');
    if (values['chat-id'] !== undefined) used.push('chat-id');
    if (values.domain !== undefined) used.push('domain');
    if (values.json) used.push('json');
    if (values['allow-node24']) used.push('allow-node24');
    for (const flag of used) {
      if (!allowed.has(flag)) {
        throw new CliUsageError(`Option --${flag} is not supported by "specovo ${command}"`);
      }
    }
  }
  return {
    command,
    ...(values.home !== undefined ? { home: values.home } : {}),
    ...(values.project !== undefined ? { project: values.project } : {}),
    ...(values.repo !== undefined ? { repo: values.repo } : {}),
    ...(values['base-branch'] !== undefined ? { baseBranch: values['base-branch'] } : {}),
    ...(values['app-id'] !== undefined ? { appId: values['app-id'] } : {}),
    ...(values['chat-id'] !== undefined ? { chatId: values['chat-id'] } : {}),
    ...(values.domain === 'feishu' || values.domain === 'lark' ? { domain: values.domain } : {}),
    json: values.json === true,
    allowNode24: values['allow-node24'] === true,
    help: values.help === true,
    version: values.version === true,
  };
}

async function runStart(parsed: ParsedCli, deps: SpecovoCliDeps, stderr: CliOutputStream): Promise<number> {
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
      case 'init': {
        const report = await runInit({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(parsed.project !== undefined ? { projectId: parsed.project } : {}),
          ...(parsed.repo !== undefined ? { repoPath: parsed.repo } : {}),
          ...(parsed.baseBranch !== undefined ? { baseBranch: parsed.baseBranch } : {}),
          ...(parsed.appId !== undefined ? { appId: parsed.appId } : {}),
          ...(parsed.chatId !== undefined ? { chatId: parsed.chatId } : {}),
          ...(parsed.domain !== undefined ? { domain: parsed.domain } : {}),
        });
        stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatInitReport(report));
        return CLI_EXIT_CODES.ok;
      }
      case 'doctor': {
        const report = await runDoctor({
          ...(parsed.home !== undefined ? { homeDir: parsed.home } : {}),
          env,
          ...(deps.probe ? { probe: deps.probe } : {}),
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
        return await runStart(parsed, { ...deps, env }, stderr);
      default:
        stderr.write(`specovo: unknown command\n\n${SPECOVO_USAGE}`);
        return CLI_EXIT_CODES.usage;
    }
  } catch (error) {
    stderr.write(`specovo ${parsed.command}: ${sanitizeTerminalText(describeError(error))}\n`);
    return CLI_EXIT_CODES.failure;
  }
}

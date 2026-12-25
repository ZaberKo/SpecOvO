import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  HERDR_INTEGRATION_TARGETS,
  parseHerdrIntegrationStatus,
  resolveHerdrBinary as resolveStorageHerdrBinary,
  type HerdrIntegrationInstallState,
} from '../storage/binaries.js';
import { DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES } from '../storage/schemas.js';
import {
  AgentRuntimeError,
  type AllowedCodingHarness,
  type ExternalCliSlot,
  type ResolvedDevelopmentRoleConfig,
} from './types.js';

export {
  HERDR_INTEGRATION_TARGETS,
  parseHerdrIntegrationStatus,
  type HerdrIntegrationInstallState,
};

/**
 * Default global named host `Herdr` session shared across all active SpecOvO projects and
 * workflows (`herdr --session specovo`), attachable anytime via `herdr session attach specovo`.
 */
export const GLOBAL_SPECOVO_HERDR_SESSION = 'specovo';

export const DEFAULT_HERDR_IDLE_TIMEOUT_MS = DEFAULT_HERDR_IDLE_TIMEOUT_MINUTES * 60_000;

export type HerdrAgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export interface HerdrAgentSnapshot {
  readonly name: string;
  readonly kind: string;
  readonly status: HerdrAgentStatus;
  readonly paneId: string;
  readonly tabId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly interactiveReady: boolean;
  readonly stateChangeSeq?: number;
}

export interface HerdrAgentSessionHandle {
  readonly sessionName: string;
  readonly alias?: string;
  readonly slot: ExternalCliSlot;
  readonly harness: AllowedCodingHarness;
  readonly engine: AllowedCodingHarness;
  readonly cliSessionId: string;
  readonly freshBlankSession: boolean;
  readonly workspaceId: string;
  readonly tabId?: string;
  readonly paneId: string;
  readonly cliArgs: readonly string[];
  readonly initialSnapshot: HerdrAgentSnapshot;
}

export interface StartHerdrAgentSessionOptions {
  readonly slot: ExternalCliSlot;
  readonly harness?: AllowedCodingHarness;
  readonly roleConfig?: ResolvedDevelopmentRoleConfig;
  readonly cliArgs?: readonly string[];
  readonly agentName?: string;
  readonly cliSessionId?: string;
  readonly startupTimeoutMs?: number;
  readonly initialPrompt?: string;
  readonly waitForInitialPrompt?: boolean;
  readonly promptTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface RunHerdrTurnOptions {
  readonly slot: ExternalCliSlot;
  readonly prompt: string;
  readonly agentName?: string;
  readonly harness?: AllowedCodingHarness;
  readonly roleConfig?: ResolvedDevelopmentRoleConfig;
  readonly cliArgs?: readonly string[];
  readonly startupTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface RunHerdrTurnResult {
  readonly handle: HerdrAgentSessionHandle;
  readonly snapshot: HerdrAgentSnapshot;
}

export const AMBIENT_HERDR_ENV_VARS = [
  'HERDR_SOCKET_PATH',
  'HC_SOCKET',
  'HERDR_CONFIG_PATH',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'HERDR_SESSION',
] as const;

const HERDR_AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const HERDR_SESSION_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const SESSION_CONTINUATION_FLAG_PREFIXES = [
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--session-id',
  '--fork-session',
  '--conversation',
  '--session',
] as const;

const NON_INTERACTIVE_FLAG_TOKENS = new Set(['-p', '--print', 'exec']);

/**
 * Strips one-shot flags (`-p`, `--print`, `exec`) on interactive Herdr launches and
 * strips session-continuation flags (`--continue`, `--resume`, `-c`, `-r`, `--session-id`, etc.)
 * whenever `slot === 'reviewer'` so `Reviewer` sessions always start completely blank.
 */
export function sanitizeInteractiveHarnessArgs(
  rawArgs: readonly string[] | undefined,
  slot: ExternalCliSlot,
): string[] {
  if (!rawArgs || rawArgs.length === 0) {
    return [];
  }
  const sanitized: string[] = [];
  let skipNextValue = false;

  for (const token of rawArgs) {
    if (typeof token !== 'string' || token.length === 0 || /[\0\r\n]/.test(token)) {
      throw new AgentRuntimeError(
        'UNSAFE_CLI_ARGUMENT',
        'Harness argument must be a non-empty single-line string without null bytes',
      );
    }
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }

    const normalized = token.trim().toLowerCase();
    if (NON_INTERACTIVE_FLAG_TOKENS.has(normalized)) {
      continue;
    }

    if (slot === 'reviewer') {
      if (normalized === 'resume') {
        continue;
      }
      const matchesContinuation = SESSION_CONTINUATION_FLAG_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}=`),
      );
      if (matchesContinuation) {
        if (
          !normalized.includes('=') &&
          (normalized === '--resume' ||
            normalized === '-r' ||
            normalized === '--session-id' ||
            normalized === '--conversation' ||
            normalized === '--session')
        ) {
          skipNextValue = true;
        }
        continue;
      }
    }

    sanitized.push(token);
  }

  return sanitized;
}

export function buildHerdrServerConfigToml(shellScriptPath: string): string {
  return [
    '[terminal]',
    `default_shell = ${JSON.stringify(shellScriptPath)}`,
    'shell_mode = "non_login"',
    '',
    '[update]',
    'version_check = false',
    'manifest_check = false',
    '',
    '[ui.toast]',
    'delivery = "off"',
    '',
    '[ui.sound]',
    'enabled = false',
    '',
    '[session]',
    'resume_agents_on_restore = true',
    '',
    '[experimental]',
    'pane_history = false',
    '',
  ].join('\n');
}

/**
 * Resolves and validates the absolute `herdr` (or `hc`) binary path on the Linux host,
 * delegating PATH and fallback discovery to `src/storage/binaries.ts`.
 */
export function resolveHerdrBinary(
  explicitBinary?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    return resolveStorageHerdrBinary(explicitBinary, env, { throwIfNotFound: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = message.includes('Unsupported Herdr binary basename')
      ? 'DISALLOWED_CLI_ENGINE'
      : 'UNSAFE_CLI_ARGUMENT';
    throw new AgentRuntimeError(
      code,
      message,
      err instanceof Error ? { cause: err } : undefined,
    );
  }
}

export function assertValidHerdrSessionName(name: string): string {
  if (!HERDR_SESSION_NAME_PATTERN.test(name)) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid Herdr session name "${name}": must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`,
    );
  }
  return name;
}

export function assertValidHerdrAgentName(name: string): string {
  if (!HERDR_AGENT_NAME_PATTERN.test(name)) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid Herdr agent name "${name}": must match [a-z][a-z0-9_-]{0,31}`,
    );
  }
  return name;
}

function sanitizeShortToken(raw: string, maxLen: number, fallback: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned.slice(0, maxLen) || fallback;
}

function buildHerdrAgentBasePrefix(params: {
  readonly projectId: string;
  readonly changeSlug: string;
}): string {
  const rawProj = sanitizeShortToken(params.projectId, 6, 'proj');
  const shortProj = /^[a-z]/.test(rawProj) ? rawProj : `p${rawProj.slice(0, 5)}`;
  const shortSlug = sanitizeShortToken(params.changeSlug, 8, 'wf');
  const digest = crypto
    .createHash('sha256')
    .update(`${params.projectId}\0${params.changeSlug}`)
    .digest('hex')
    .slice(0, 4);
  return `${shortProj}-${shortSlug}-${digest}`;
}

/**
 * Generates the globally unique reviewer agent name prefix (`<shortProj>-<shortSlug>-<hash4>-r`)
 * matching `buildUniqueHerdrAgentName(..., { slot: 'reviewer', reviewerRound: N })` so
 * `${prefix}<N>` is always valid `[a-z][a-z0-9_-]{0,31}` and `<= 32` chars.
 */
export function buildUniqueHerdrReviewerPrefix(params: {
  readonly projectId: string;
  readonly changeSlug: string;
}): string {
  return assertValidHerdrAgentName(`${buildHerdrAgentBasePrefix(params)}-r`);
}

/**
 * Generates a globally unique `<= 32`-character live Herdr agent name
 * (`<shortProj>-<shortSlug>-<hash4>-c` / `-r<N>`) so parallel projects and workflows
 * sharing `herdr --session specovo` never collide on live agent names.
 */
export function buildUniqueHerdrAgentName(params: {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly slot: ExternalCliSlot;
  readonly reviewerRound?: number;
  readonly customName?: string;
  readonly disambiguator?: string;
}): string {
  const prefix = buildHerdrAgentBasePrefix(params);

  let suffix: string;
  if (params.slot === 'reviewer') {
    const round = Math.max(1, Math.floor(params.reviewerRound ?? 1));
    suffix = params.disambiguator ? `r${round}-${params.disambiguator}` : `r${round}`;
  } else {
    const custom = params.customName?.trim().toLowerCase();
    if (custom && custom !== 'coder') {
      const cleanCustom = sanitizeShortToken(custom, 7, 'c');
      suffix = params.disambiguator
        ? `c-${cleanCustom.slice(0, 4)}-${params.disambiguator}`
        : `c-${cleanCustom}`;
    } else {
      suffix = params.disambiguator ? `c-${params.disambiguator}` : 'c';
    }
  }

  const combined = `${prefix}-${suffix}`.slice(0, 32).replace(/[-_]+$/, '');
  return assertValidHerdrAgentName(combined);
}

export function resolveHostHerdrConfigDir(env: NodeJS.ProcessEnv): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && path.isAbsolute(xdgConfigHome)) {
    return path.join(path.resolve(xdgConfigHome), 'herdr');
  }
  const homeDir = env.HOME?.trim() || os.homedir();
  return path.join(path.resolve(homeDir), '.config', 'herdr');
}

export function parseHerdrAgentStatus(raw: unknown): HerdrAgentStatus {
  if (
    raw === 'idle' ||
    raw === 'working' ||
    raw === 'blocked' ||
    raw === 'done' ||
    raw === 'unknown'
  ) {
    return raw;
  }
  return 'unknown';
}

export function parseAgentInfoRecord(record: Record<string, unknown>): HerdrAgentSnapshot {
  return {
    name: typeof record.name === 'string' ? record.name : '',
    kind: typeof record.agent === 'string' ? record.agent : 'unknown',
    status: parseHerdrAgentStatus(record.agent_status),
    paneId: typeof record.pane_id === 'string' ? record.pane_id : '',
    tabId: typeof record.tab_id === 'string' ? record.tab_id : '',
    workspaceId: typeof record.workspace_id === 'string' ? record.workspace_id : '',
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    interactiveReady: record.interactive_ready === true,
    ...(typeof record.state_change_seq === 'number'
      ? { stateChangeSeq: record.state_change_seq }
      : {}),
  };
}

export function parseHerdrErrorFromStderr(stderr: string): { code?: string; message?: string } {
  const trimmed = stderr.trim();
  if (!trimmed) {
    return {};
  }
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line) as {
        error?: { code?: string; message?: string };
      };
      if (parsed && typeof parsed === 'object' && parsed.error) {
        return {
          code: parsed.error.code,
          message: parsed.error.message,
        };
      }
    } catch {
      // Non-JSON diagnostic line.
    }
  }
  return { message: trimmed };
}

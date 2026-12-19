import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { Value } from 'typebox/value';
import {
  ALLOWED_CLI_ENGINES,
  AgentRuntimeError,
  CliPresetInputSchema,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  shellQuote,
  type AllowedCliEngine,
  type ExternalCliSlot,
  type GlobalAgentConfig,
  type NormalizedCliPreset,
  type ProjectAgentConfig,
  type ResolvedExecutionSlot,
  type ResolvedExecutionSlots,
  type TaskAgentState,
} from './types.js';

const SESSION_CONTINUATION_FLAG_PREFIXES = [
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--session-id',
  '--fork-session',
] as const;

function validateCliBinary(engine: AllowedCliEngine, customBinary: string | undefined): string {
  if (customBinary === undefined) {
    return engine;
  }
  if (
    typeof customBinary !== 'string' ||
    customBinary.trim().length === 0 ||
    customBinary.includes('\0') ||
    customBinary.includes('..')
  ) {
    throw new AgentRuntimeError(
      'UNSAFE_CLI_ARGUMENT',
      `Invalid CLI binary path for engine "${engine}"`,
    );
  }
  const base = path.basename(customBinary);
  if (base !== engine) {
    throw new AgentRuntimeError(
      'DISALLOWED_CLI_ENGINE',
      `Custom binary "${customBinary}" basename "${base}" must match allowlisted engine "${engine}"`,
    );
  }
  if (customBinary !== engine && !path.isAbsolute(customBinary)) {
    throw new AgentRuntimeError(
      'UNSAFE_CLI_ARGUMENT',
      `Custom CLI binary "${customBinary}" must be either bare "${engine}" or an absolute path`,
    );
  }
  return customBinary;
}

function sanitizePresetFlags(
  flags: readonly string[] | undefined,
  slot: ExternalCliSlot,
): string[] {
  if (!flags || flags.length === 0) {
    return [];
  }
  const sanitized: string[] = [];
  let skipNextValue = false;

  for (const rawFlag of flags) {
    if (typeof rawFlag !== 'string' || rawFlag.length === 0 || /[\0\r\n]/.test(rawFlag)) {
      throw new AgentRuntimeError(
        'UNSAFE_CLI_ARGUMENT',
        'CLI preset flag must be a non-empty single-line string without null bytes',
      );
    }

    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }

    if (slot === 'reviewer') {
      const normalized = rawFlag.trim().toLowerCase();
      if (normalized === 'resume') {
        continue;
      }
      const matchesContinuation = SESSION_CONTINUATION_FLAG_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}=`),
      );
      if (matchesContinuation) {
        if (!normalized.includes('=') && (normalized === '--resume' || normalized === '-r' || normalized === '--session-id')) {
          skipNextValue = true;
        }
        continue;
      }
    }

    sanitized.push(rawFlag);
  }

  return sanitized;
}

function resolveSingleSlot(
  slot: ExternalCliSlot,
  globalConfig: GlobalAgentConfig,
  projectConfig: ProjectAgentConfig,
  taskState?: Pick<TaskAgentState, 'coder' | 'reviewer'>,
): ResolvedExecutionSlot {
  const taskOverrideRaw = taskState?.[slot];
  const taskOverride =
    typeof taskOverrideRaw === 'string' && taskOverrideRaw.trim().length > 0
      ? taskOverrideRaw.trim()
      : undefined;

  const projectDefaultRaw = projectConfig.defaults?.[slot] ?? projectConfig[slot];
  const projectDefault =
    typeof projectDefaultRaw === 'string' && projectDefaultRaw.trim().length > 0
      ? projectDefaultRaw.trim()
      : undefined;

  const presetKey = taskOverride ?? projectDefault;
  const allowedKeys = Object.keys(globalConfig.agents).sort();

  if (!presetKey) {
    throw new AgentRuntimeError(
      'UNKNOWN_AGENT_PRESET',
      `No preset configured for "${slot}" slot (allowed global presets: ${allowedKeys.join(', ') || 'none'})`,
    );
  }

  const rawPreset = globalConfig.agents[presetKey];
  if (!rawPreset) {
    throw new AgentRuntimeError(
      'UNKNOWN_AGENT_PRESET',
      `Unknown "${slot}" preset "${presetKey}". Allowed presets in config.jsonc agents: [${allowedKeys.join(', ')}]`,
    );
  }

  const resolvedEngine = rawPreset.engine ?? rawPreset.cli;
  if (
    !resolvedEngine ||
    !ALLOWED_CLI_ENGINES.includes(resolvedEngine) ||
    !Value.Check(CliPresetInputSchema, rawPreset)
  ) {
    throw new AgentRuntimeError(
      'DISALLOWED_CLI_ENGINE',
      `Preset "${presetKey}" specifies invalid engine "${String(resolvedEngine)}"; allowed engines: ${ALLOWED_CLI_ENGINES.join(', ')}`,
    );
  }

  const normalizedPreset: NormalizedCliPreset = {
    engine: resolvedEngine,
    binary: rawPreset.binary,
    model: rawPreset.model,
    flags: rawPreset.flags ?? rawPreset.args ?? [],
    timeoutMs: rawPreset.timeoutMs,
  };

  return {
    slot,
    presetKey,
    source: taskOverride !== undefined ? 'task_override' : 'project_default',
    preset: normalizedPreset,
  };
}

/**
 * Synchronously resolves effective `Coder` and `Reviewer` CLI presets purely
 * from local 3-tier configuration (`task.<slot> ?? project.defaults.<slot>` -> `global.agents`).
 */
export function resolveExecutionSlots(
  globalConfig: GlobalAgentConfig,
  projectConfig: ProjectAgentConfig,
  taskState?: Pick<TaskAgentState, 'coder' | 'reviewer'>,
): ResolvedExecutionSlots {
  assert.ok(globalConfig && typeof globalConfig === 'object', 'globalConfig is required');
  assert.ok(projectConfig && typeof projectConfig === 'object', 'projectConfig is required');

  return {
    coder: resolveSingleSlot('coder', globalConfig, projectConfig, taskState),
    reviewer: resolveSingleSlot('reviewer', globalConfig, projectConfig, taskState),
  };
}

export interface BuildExternalCliInvocationOptions {
  readonly resolvedSlot: ResolvedExecutionSlot;
  readonly prompt: string;
  readonly codeWorktreePath: string;
  readonly specWorktreePath: string;
  readonly changeSlug: string;
  readonly artifactsDirPath?: string;
  readonly specovoHome?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
}

export interface BuiltExternalCliInvocation {
  readonly slot: ExternalCliSlot;
  readonly presetKey: string;
  readonly engine: AllowedCliEngine;
  readonly binary: string;
  readonly sessionId: string;
  readonly freshBlankSession: boolean;
  readonly argv: readonly string[];
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Builds a direct `bash` invocation command for `codex`, `claude`, or `agy`
 * (zero `acpx`, zero custom CLI wrapper process) with native `--sandbox` and
 * allowed-directory flags, enforcing a brand-new blank session for every `Reviewer` run.
 */
export function buildExternalCliInvocation(
  options: BuildExternalCliInvocationOptions,
): BuiltExternalCliInvocation {
  assertSafeSegment(options.changeSlug, 'changeSlug');
  if (typeof options.prompt !== 'string' || options.prompt.trim().length === 0) {
    throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'CLI prompt must be non-empty');
  }
  if (!path.isAbsolute(options.codeWorktreePath) || !path.isAbsolute(options.specWorktreePath)) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      'codeWorktreePath and specWorktreePath must be absolute paths',
    );
  }

  const resolvedCodeWorktree = path.resolve(options.codeWorktreePath);
  const resolvedSpecWorktree = path.resolve(options.specWorktreePath);
  if (resolvedCodeWorktree === resolvedSpecWorktree) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      'codeWorktreePath and specWorktreePath must be isolated directories',
    );
  }

  let resolvedArtifactsDir = options.artifactsDirPath
    ? path.resolve(options.artifactsDirPath)
    : undefined;

  if (options.specovoHome && options.projectId) {
    const safeProjectId = assertSafeSegment(options.projectId, 'projectId');
    const safeChangeSlug = assertSafeSegment(options.changeSlug, 'changeSlug');
    const projectWorktreesRoot = path.join(
      path.resolve(options.specovoHome),
      'projects',
      safeProjectId,
      'worktrees',
    );
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedCodeWorktree);
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedSpecWorktree);
    if (!resolvedArtifactsDir) {
      resolvedArtifactsDir = path.join(projectWorktreesRoot, safeChangeSlug, 'artifacts');
    }
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedArtifactsDir);
  }
  if (
    resolvedArtifactsDir &&
    (resolvedArtifactsDir === resolvedCodeWorktree || resolvedArtifactsDir === resolvedSpecWorktree)
  ) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      'artifactsDirPath must be isolated from codeWorktreePath and specWorktreePath',
    );
  }

  const { slot, presetKey, preset } = options.resolvedSlot;
  const binary = validateCliBinary(preset.engine, preset.binary);
  const sessionId = options.sessionId ?? crypto.randomUUID();
  assertSafeSegment(sessionId, 'sessionId');

  const userFlags = sanitizePresetFlags(preset.flags, slot);
  const argv: string[] = [binary];

  if (preset.engine === 'codex') {
    argv.push(
      'exec',
      '--ephemeral',
      '--sandbox',
      'workspace-write',
      '-C',
      resolvedCodeWorktree,
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
    );
    if (preset.model) {
      argv.push('--model', preset.model);
    }
    argv.push(...userFlags, options.prompt);
  } else if (preset.engine === 'claude') {
    argv.push(
      '-p',
      '--no-session-persistence',
      '--session-id',
      sessionId,
      '--sandbox',
      '--add-dir',
      resolvedCodeWorktree,
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
    );
    if (preset.model) {
      argv.push('--model', preset.model);
    }
    argv.push(...userFlags, options.prompt);
  } else {
    assert.equal(preset.engine, 'agy');
    argv.push(
      '--new-session',
      '--session-id',
      sessionId,
      '--sandbox',
      '--workspace',
      resolvedCodeWorktree,
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
    );
    if (preset.model) {
      argv.push('--model', preset.model);
    }
    argv.push(...userFlags, options.prompt);
  }

  const command = argv.map((token) => shellQuote(token)).join(' ');

  return {
    slot,
    presetKey,
    engine: preset.engine,
    binary,
    sessionId,
    freshBlankSession: true,
    argv,
    command,
    cwd: resolvedCodeWorktree,
    env: {
      SPECOVO_CLI_SLOT: slot,
      SPECOVO_CLI_PRESET: presetKey,
      SPECOVO_CLI_SESSION_ID: sessionId,
      SPECOVO_ACTIVE_SPEC_ROOT: path.join(resolvedSpecWorktree, 'spec'),
      ...(resolvedArtifactsDir ? { SPECOVO_PROOF_ARTIFACTS_DIR: resolvedArtifactsDir } : {}),
    },
  };
}

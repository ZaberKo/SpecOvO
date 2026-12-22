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
  '--conversation',
] as const;

const NON_INTERACTIVE_FLAG_TOKENS = new Set(['-p', '--print', 'exec']);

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

    if (NON_INTERACTIVE_FLAG_TOKENS.has(rawFlag.trim().toLowerCase())) {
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
        if (
          !normalized.includes('=') &&
          (normalized === '--resume' ||
            normalized === '-r' ||
            normalized === '--session-id' ||
            normalized === '--conversation')
        ) {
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
    ...(rawPreset.envVars && rawPreset.envVars.length > 0
      ? { envVars: [...rawPreset.envVars] }
      : {}),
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
  readonly skillsDirPath?: string;
  readonly specovoHome?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
}

export interface BuildHerdrCliLaunchOptions {
  readonly resolvedSlot: ResolvedExecutionSlot;
  readonly codeWorktreePath: string;
  readonly specWorktreePath: string;
  readonly changeSlug: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly specovoHome?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
}

export interface HerdrCliLaunchSpec {
  readonly slot: ExternalCliSlot;
  readonly presetKey: string;
  readonly engine: AllowedCliEngine;
  readonly binary: string;
  readonly sessionId: string;
  readonly freshBlankSession: boolean;
  /** Arguments passed after `--` to `herdr agent start <name> --kind <engine> --pane <id> -- ...` */
  readonly cliArgs: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface BuiltExternalCliInvocation extends HerdrCliLaunchSpec {
  readonly argv: readonly string[];
  readonly command: string;
}

/**
 * Builds verified interactive CLI launch arguments and environment for `herdr agent start`
 * across `codex`, `claude`, and `agy` (zero `-p`/`exec` one-shot mode, zero `tmux`, zero `acpx`),
 * keeping native CLI sandboxes active inside outer `bwrap` and enforcing a brand-new blank
 * session for every `Reviewer` run.
 */
export function buildHerdrCliLaunchSpec(
  options: BuildHerdrCliLaunchOptions,
): HerdrCliLaunchSpec {
  assertSafeSegment(options.changeSlug, 'changeSlug');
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
  let resolvedSkillsDir = options.skillsDirPath
    ? path.resolve(options.skillsDirPath)
    : undefined;

  if (options.specovoHome && options.projectId) {
    const resolvedHome = path.resolve(options.specovoHome);
    const safeProjectId = assertSafeSegment(options.projectId, 'projectId');
    const safeChangeSlug = assertSafeSegment(options.changeSlug, 'changeSlug');
    const projectWorktreesRoot = path.join(resolvedHome, 'projects', safeProjectId, 'worktrees');
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedCodeWorktree);
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedSpecWorktree);
    if (!resolvedArtifactsDir) {
      resolvedArtifactsDir = path.join(projectWorktreesRoot, safeChangeSlug, 'artifacts');
    }
    assertWithinDirectoryBoundary(projectWorktreesRoot, resolvedArtifactsDir);
    if (!resolvedSkillsDir) {
      resolvedSkillsDir = path.join(resolvedHome, 'skills', 'cli');
    }
    assertWithinDirectoryBoundary(resolvedHome, resolvedSkillsDir);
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
  // Every `Reviewer` run MUST allocate a brand-new blank session ID even if a caller passes one.
  const sessionId =
    slot === 'reviewer' || options.sessionId === undefined
      ? crypto.randomUUID()
      : options.sessionId;
  assertSafeSegment(sessionId, 'sessionId');

  const userFlags = sanitizePresetFlags(preset.flags, slot);
  const cliArgs: string[] = [];

  if (preset.engine === 'codex') {
    cliArgs.push(
      '--no-alt-screen',
      '--no-daemon',
      '--sandbox',
      'workspace-write',
      '--ask-for-approval',
      'on-request',
      '-C',
      resolvedCodeWorktree,
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
      ...(resolvedSkillsDir ? ['--add-dir', resolvedSkillsDir] : []),
    );
    if (preset.model) {
      cliArgs.push('--model', preset.model);
    }
    cliArgs.push(...userFlags);
  } else if (preset.engine === 'claude') {
    cliArgs.push(
      '--session-id',
      sessionId,
      '--settings',
      '{"sandbox":{"enabled":true}}',
      '--permission-mode',
      'auto',
      '--add-dir',
      resolvedCodeWorktree,
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
      ...(resolvedSkillsDir ? ['--add-dir', resolvedSkillsDir] : []),
    );
    if (preset.model) {
      cliArgs.push('--model', preset.model);
    }
    cliArgs.push(...userFlags);
  } else {
    assert.equal(preset.engine, 'agy');
    cliArgs.push(
      '--no-server',
      '--sandbox',
      '--mode',
      'auto',
      '--add-dir',
      resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? ['--add-dir', resolvedArtifactsDir] : []),
      ...(resolvedSkillsDir ? ['--add-dir', resolvedSkillsDir] : []),
    );
    if (preset.model) {
      cliArgs.push('--model', preset.model);
    }
    cliArgs.push(...userFlags);
  }

  return {
    slot,
    presetKey,
    engine: preset.engine,
    binary,
    sessionId,
    freshBlankSession: slot === 'reviewer' || options.sessionId === undefined,
    cliArgs,
    cwd: resolvedCodeWorktree,
    env: {
      SPECOVO_CLI_SLOT: slot,
      SPECOVO_CLI_PRESET: presetKey,
      SPECOVO_CLI_SESSION_ID: sessionId,
      SPECOVO_ACTIVE_SPEC_ROOT: resolvedSpecWorktree,
      ...(resolvedArtifactsDir ? { SPECOVO_PROOF_ARTIFACTS_DIR: resolvedArtifactsDir } : {}),
      ...(resolvedSkillsDir ? { SPECOVO_SKILLS_DIR: resolvedSkillsDir } : {}),
    },
  };
}

/**
 * Builds an interactive CLI invocation spec for `codex`, `claude`, or `agy`
 * (zero `acpx`, zero custom CLI wrapper process) with verified interactive flags,
 * native CLI sandboxing, allowed directories, and fresh blank session enforcement on `Reviewer`.
 */
export function buildExternalCliInvocation(
  options: BuildExternalCliInvocationOptions,
): BuiltExternalCliInvocation {
  if (typeof options.prompt !== 'string' || options.prompt.trim().length === 0) {
    throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'CLI prompt must be non-empty');
  }

  const launch = buildHerdrCliLaunchSpec(options);
  const argv: string[] = [
    launch.binary,
    ...launch.cliArgs,
    ...(launch.engine === 'agy' ? ['-i', options.prompt] : [options.prompt]),
  ];
  const command = argv.map((token) => shellQuote(token)).join(' ');

  return {
    ...launch,
    argv,
    command,
  };
}

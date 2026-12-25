import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai';
import type { HarnessSettings, ModelRef } from '@earendil-works/pi-durable';
import { BwrapSandbox } from '../execution/index.js';
import {
  SpecovoStore,
  resolveEffectiveConfigFromLayers,
  type Config,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type RuntimeDevelopmentOverrides,
} from '../storage/index.js';
import {
  TaskHerdrSessionController,
  sanitizeInteractiveHarnessArgs,
} from './herdr-runtime.js';
import {
  buildCoderCliPrompt,
  buildReviewerCliPrompt,
} from './prompts.js';
import {
  SubagentReplyPayloadSchema,
  SubagentReplySignal,
  ensurePlatformSkillsStaged,
  extractLastJsonFence,
  startGenericSubagent,
  type GenericSubagentHandle,
  type PendingSubagentQuestion,
  type SubagentReplyPayload,
} from './subagents.js';
import {
  AgentRuntimeError,
  INTERNAL_REWORK_SAFETY_CEILING,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  formatDevelopmentRoleSummary,
  isTaskGate1Approved,
  shellQuote,
  type AllowedCodingHarness,
  type BlastRadiusProof,
  type BlastRadiusProofLevel,
  type CodingImplicitDecision,
  type ExternalCliSlot,
  type GlobalAgentConfig,
  type MailboxDelivery,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ResolvedDevelopmentRoles,
  type ReviewerFinding,
  type ReviewerRunReport,
  type SandboxedBashExecutor,
  type TaskAgentState,
  type VerificationSurface,
  type VerifiedScenarioProof,
  type WorktreeLifecyclePort,
} from './types.js';

export {
  SubagentReplyPayloadSchema,
  SubagentReplySignal,
  type PendingSubagentQuestion,
  type SubagentReplyPayload,
};

export interface RecordedCliInvocation {
  readonly round: number;
  readonly slot: ExternalCliSlot;
  readonly harness: AllowedCodingHarness;
  readonly engine: AllowedCodingHarness;
  readonly sessionId: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly exitCode: number;
}

export interface SpecApplyExecutionResult {
  readonly status: 'ready_for_gate_2' | 'exhausted_rework' | 'blocked_error';
  readonly subagentConversationId: string;
  readonly roundsUsed: number;
  readonly development: ResolvedDevelopmentRoles;
  readonly reviewerReport?: ReviewerRunReport;
  readonly cliInvocations: readonly RecordedCliInvocation[];
  readonly errorMessage?: string;
}

export interface SpecApplyExecutionHandle {
  readonly subagentConversationId: string;
  readonly changeSlug: string;
  isRunning(): boolean;
  latestHeartbeat(): ProgressHeartbeatEvent | undefined;
  pendingQuestion(): PendingSubagentQuestion | undefined;
  deliverBotReply(input: {
    readonly replyText: string;
    readonly answeredBy: string;
    readonly questionId?: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  steerSubagent(input: {
    readonly guidance: string;
    readonly steeredBy: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  cancel(): Promise<void>;
  readonly result: Promise<SpecApplyExecutionResult>;
}

export interface StartSpecApplySubagentOptions {
  readonly specovoHome?: string;
  readonly globalConfig: GlobalAgentConfig;
  readonly projectOverrideConfig?: Config;
  readonly projectConfig: ProjectAgentConfig;
  readonly taskState: TaskAgentState;
  readonly runtimeOverrides?: RuntimeDevelopmentOverrides;
  readonly globalAdmins?: readonly string[];
  /** Flattened single workflow Git worktree (`projects/<project>/worktrees/<slug>/`). */
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly herdrController?: TaskHerdrSessionController;
  readonly herdrBinary?: string;
  /**
   * Runs the async persistent `Subagent` (`read` + `write` + `edit` + `bash` + `send_message`
   * + `<available_skills>`) reading `coding-harnesses` and driving native `herdr` CLI commands
   * over the global named host `Herdr` session (`herdr --session specovo`, `HERDR_ENV=1`).
   */
  readonly useHerdrSupervisor?: boolean;
  readonly useOuterBwrapForHerdr?: boolean;
  readonly subagentId?: string;
  readonly parentId?: string;
  readonly durableDir?: string;
  readonly archivedChangeRelativePath?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly approvedSpecCommitSha?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly worktreePort?: WorktreeLifecyclePort;
  /** Set to `false` when a verified Maintainer fast-tracks `spec-apply` without a separate Plan Approval round. */
  readonly requireGate1Approval?: boolean;
  readonly models?: Models;
  readonly subagentModel?: ModelRef;
  readonly safetyMaxRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly onHeartbeat?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onProgressReport?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
  readonly onSendMessage?: (delivery: MailboxDelivery) => void | Promise<void>;
  readonly gate2BugfixRemark?: string;
  readonly retryGuidance?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

/**
 * Parses `Reviewer` harness (or generic `Subagent`) structured fenced JSON output into a
 * `ReviewerRunReport` without brittle natural-language `[Must Fix]:` line-scraping regexes.
 */
export function parseReviewerCliOutput(options: {
  readonly rawOutput: string;
  readonly exitCode: number;
  readonly sessionId: string;
  readonly harness?: AllowedCodingHarness;
  readonly engine?: AllowedCodingHarness;
  readonly presetKey?: string;
  readonly round: number;
}): ReviewerRunReport {
  const harness = options.harness ?? options.engine ?? 'claude';
  const { rawOutput, exitCode, sessionId, presetKey, round } = options;
  const mustFix: ReviewerFinding[] = [];
  const notes: ReviewerFinding[] = [];
  const notVerifiedBoundaries: string[] = [];
  const implicitDecisions: CodingImplicitDecision[] = [];
  const scenarioProofs: VerifiedScenarioProof[] = [];
  let blastRadius: BlastRadiusProof | undefined;

  const VALID_SURFACES = new Set<VerificationSurface>([
    'cli',
    'api',
    'ui',
    'storage',
    'library',
    'other',
  ]);
  const VALID_PROOF_LEVELS = new Set<BlastRadiusProofLevel>([
    'live_app',
    'executed_code',
    'trace_walkthrough',
    'unproven',
  ]);

  const parsedObj = extractLastJsonFence(rawOutput);
  const parsedJson = typeof parsedObj === 'object' && parsedObj !== null && !Array.isArray(parsedObj);

  if (parsedJson) {
    const obj = parsedObj as Record<string, unknown>;

    if (Array.isArray(obj.mustFix)) {
      for (const item of obj.mustFix) {
        if (typeof item === 'string' && item.trim().length > 0) {
          mustFix.push({
            severity: 'must_fix',
            section: 'spec_and_ledger',
            summary: item.trim(),
          });
        } else if (typeof item === 'object' && item !== null) {
          const record = item as Record<string, unknown>;
          const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
          if (summary.length > 0) {
            mustFix.push({
              severity: 'must_fix',
              section:
                record.section === 'code_and_test_quality'
                  ? 'code_and_test_quality'
                  : 'spec_and_ledger',
              summary,
              file: typeof record.file === 'string' ? record.file : undefined,
              line: typeof record.line === 'number' ? record.line : undefined,
            });
          }
        }
      }
    }

    if (Array.isArray(obj.notes)) {
      for (const item of obj.notes) {
        if (typeof item === 'string' && item.trim().length > 0) {
          notes.push({
            severity: 'note',
            section: 'code_and_test_quality',
            summary: item.trim(),
          });
        } else if (typeof item === 'object' && item !== null) {
          const record = item as Record<string, unknown>;
          const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
          if (summary.length > 0) {
            notes.push({
              severity: 'note',
              section:
                record.section === 'spec_and_ledger'
                  ? 'spec_and_ledger'
                  : 'code_and_test_quality',
              summary,
              file: typeof record.file === 'string' ? record.file : undefined,
              line: typeof record.line === 'number' ? record.line : undefined,
            });
          }
        }
      }
    }

    if (Array.isArray(obj.notVerifiedBoundaries)) {
      for (const b of obj.notVerifiedBoundaries) {
        if (typeof b === 'string' && b.trim().length > 0) {
          notVerifiedBoundaries.push(b.trim());
        }
      }
    }

    if (Array.isArray(obj.implicitDecisions)) {
      for (const d of obj.implicitDecisions) {
        if (typeof d === 'string' && d.trim().length > 0) {
          implicitDecisions.push({
            headline: d.trim(),
            rationale: d.trim(),
          });
        } else if (typeof d === 'object' && d !== null) {
          const record = d as Record<string, unknown>;
          const headline = typeof record.headline === 'string' ? record.headline.trim() : '';
          const rationale =
            typeof record.rationale === 'string' ? record.rationale.trim() : headline;
          if (headline.length > 0) {
            implicitDecisions.push({
              headline,
              rationale,
              file: typeof record.file === 'string' ? record.file : undefined,
            });
          }
        }
      }
    }

    if (Array.isArray(obj.scenarioProofs)) {
      for (const rawProof of obj.scenarioProofs) {
        if (typeof rawProof !== 'object' || rawProof === null) {
          continue;
        }
        const rec = rawProof as Record<string, unknown>;
        const scenario = typeof rec.scenario === 'string' ? rec.scenario.trim() : '';
        const observedResult =
          typeof rec.observedResult === 'string' ? rec.observedResult.trim() : '';
        if (!scenario || !observedResult) {
          continue;
        }
        const surfaceCandidate = typeof rec.surface === 'string' ? rec.surface.trim() : 'other';
        const surface: VerificationSurface = VALID_SURFACES.has(
          surfaceCandidate as VerificationSurface,
        )
          ? (surfaceCandidate as VerificationSurface)
          : 'other';
        const artifactPaths = Array.isArray(rec.artifactPaths)
          ? rec.artifactPaths
              .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
              .map((p) => p.trim())
          : undefined;
        scenarioProofs.push({
          scenario,
          ...(typeof rec.capability === 'string' && rec.capability.trim()
            ? { capability: rec.capability.trim() }
            : {}),
          surface,
          ...(typeof rec.command === 'string' && rec.command.trim()
            ? { command: rec.command.trim() }
            : {}),
          observedResult,
          ...(typeof rec.ioSample === 'string' && rec.ioSample.trim()
            ? { ioSample: rec.ioSample }
            : {}),
          ...(artifactPaths && artifactPaths.length > 0 ? { artifactPaths } : {}),
          verified: rec.verified !== false,
        });
      }
    }

    if (typeof obj.blastRadius === 'object' && obj.blastRadius !== null) {
      const br = obj.blastRadius as Record<string, unknown>;
      const safetyFact = typeof br.safetyFact === 'string' ? br.safetyFact.trim() : '';
      const result = typeof br.result === 'string' ? br.result.trim() : '';
      if (safetyFact && result) {
        const levelCandidate = typeof br.proofLevel === 'string' ? br.proofLevel.trim() : '';
        const proofLevel: BlastRadiusProofLevel = VALID_PROOF_LEVELS.has(
          levelCandidate as BlastRadiusProofLevel,
        )
          ? (levelCandidate as BlastRadiusProofLevel)
          : 'executed_code';
        blastRadius = {
          safetyFact,
          proofLevel,
          ...(typeof br.commandOrTest === 'string' && br.commandOrTest.trim()
            ? { commandOrTest: br.commandOrTest.trim() }
            : {}),
          result,
        };
      }
    }
  }

  if (exitCode !== 0 && mustFix.length === 0) {
    mustFix.push({
      severity: 'must_fix',
      section: 'spec_and_ledger',
      summary: `Reviewer harness exited with non-zero code ${exitCode}`,
    });
  } else if (exitCode === 0 && !parsedJson) {
    mustFix.push({
      severity: 'must_fix',
      section: 'spec_and_ledger',
      summary:
        'Reviewer harness did not emit a structured JSON verification report block (`mustFix`, `scenarioProofs`, `blastRadius`).',
    });
  }

  return {
    sessionId,
    harness,
    engine: harness,
    ...(presetKey ? { presetKey } : {}),
    round,
    passed: exitCode === 0 && parsedJson && mustFix.length === 0,
    mustFix,
    notes,
    notVerifiedBoundaries,
    implicitDecisions,
    ...(scenarioProofs.length > 0 ? { scenarioProofs } : {}),
    ...(blastRadius ? { blastRadius } : {}),
    rawOutput,
  };
}

function createHerdrHostBashExecutor(
  herdrController: TaskHerdrSessionController,
  baseEnv: NodeJS.ProcessEnv,
): SandboxedBashExecutor {
  const herdrBinDir = path.dirname(herdrController.herdrBinary);
  return async (req) => {
    if (req.signal?.aborted) {
      return { exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true };
    }
    const existingPath = req.env?.PATH ?? baseEnv.PATH ?? process.env.PATH ?? '/usr/bin:/bin';
    const pathParts = existingPath.split(path.delimiter).filter(Boolean);
    if (!pathParts.includes(herdrBinDir)) {
      pathParts.unshift(herdrBinDir);
    }
    const mergedEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      HERDR_ENV: '1',
      ...herdrController.getClientEnv(),
      ...(req.env ?? {}),
      PATH: pathParts.join(path.delimiter),
    };
    delete mergedEnv.SPECOVO_BOT_SOCK;
    delete mergedEnv.SPECOVO_BOT_TOKEN;

    return new Promise((resolve) => {
      const child = spawn('/bin/bash', ['-lc', req.command], {
        cwd: req.cwd,
        env: mergedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let cancelled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdout += text;
        req.onOutput?.(text, 'stdout');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderr += text;
        req.onOutput?.(text, 'stderr');
      });

      const onAbort = (): void => {
        cancelled = true;
        child.kill('SIGTERM');
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });

      const timer =
        req.timeoutMs !== undefined && req.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
            }, req.timeoutMs)
          : undefined;
      timer?.unref?.();

      child.on('close', (code) => {
        if (timer !== undefined) clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: code ?? (cancelled ? 130 : 1),
          stdout,
          stderr,
          ...(timedOut ? { timedOut: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
        });
      });
      child.on('error', (err) => {
        if (timer !== undefined) clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: 1,
          stdout,
          stderr: stderr || err.message,
        });
      });
    });
  };
}

function resolveEffectiveRunnerConfig(
  options: StartSpecApplySubagentOptions,
): ResolvedEffectiveConfig {
  let projectOverride = options.projectOverrideConfig;
  if (!projectOverride && options.specovoHome) {
    try {
      const candidatePath = path.join(
        path.resolve(options.specovoHome),
        'projects',
        options.projectConfig.name,
        'config.jsonc',
      );
      if (fsSync.existsSync(candidatePath)) {
        const store = new SpecovoStore({ homeDir: options.specovoHome });
        projectOverride = store.readProjectOverrideConfig(options.projectConfig.name);
      }
    } catch {
      // Optional when running standalone unit tests without a full SpecovoStore directory.
    }
  }
  return resolveEffectiveConfigFromLayers({
    globalConfig: options.globalConfig,
    ...(projectOverride ? { projectOverrideConfig: projectOverride } : {}),
    taskState: {
      ...(options.taskState.coder ? { coder: options.taskState.coder } : {}),
      ...(options.taskState.reviewer ? { reviewer: options.taskState.reviewer } : {}),
    },
    ...(options.runtimeOverrides ? { runtimeOverrides: options.runtimeOverrides } : {}),
  });
}

function buildSimulatedPassCommand(params: {
  readonly slot: ExternalCliSlot;
  readonly role: ResolvedDevelopmentRoleConfig;
  readonly prompt: string;
  readonly worktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly sessionId: string;
}): {
  readonly argv: readonly string[];
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
} {
  if (typeof params.prompt !== 'string' || params.prompt.trim().length === 0) {
    throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'CLI prompt must be non-empty');
  }
  const sanitizedArgs = sanitizeInteractiveHarnessArgs(params.role.args, params.slot);
  const argv: string[] = [
    params.role.harness,
    ...(params.role.model ? ['--model', params.role.model] : []),
    ...sanitizedArgs,
    params.prompt,
  ];
  const command = argv.map((token) => shellQuote(token)).join(' ');
  return {
    argv,
    command,
    env: {
      SPECOVO_CLI_SLOT: params.slot,
      SPECOVO_CLI_HARNESS: params.role.harness,
      SPECOVO_CLI_SESSION_ID: params.sessionId,
      SPECOVO_ACTIVE_SPEC_ROOT: path.join(params.worktreePath, 'spec'),
      ...(params.artifactsDirPath ? { SPECOVO_PROOF_ARTIFACTS_DIR: params.artifactsDirPath } : {}),
      ...(params.skillsDirPath ? { SPECOVO_SKILLS_DIR: params.skillsDirPath } : {}),
    },
  };
}

/**
 * Launches background `spec-apply` + fresh-session `spec-verify` execution inside the single
 * flattened workflow worktree (`projects/<project>/worktrees/<slug>/`):
 * - When `useHerdrSupervisor` is enabled, delegates to SpecOvO's single generic `Subagent`
 *   (`startGenericSubagent` with unshackled `read`/`write`/`edit`/`bash`/`send_message`
 *   and scoped `<available_skills>`), injecting the merged `development.{coder,reviewer}` JSON
 *   so `Subagent` reads `coding-harnesses` and drives `herdr` natively in `bash`.
 * - When `useHerdrSupervisor` is false (simulated `bashExecutor` test mode), runs the deterministic
 *   `Coder` + fresh-session `Reviewer` test loop against `bashExecutor`.
 */
export async function startSpecApplySubagent(
  options: StartSpecApplySubagentOptions,
): Promise<SpecApplyExecutionHandle> {
  if (
    options.requireGate1Approval !== false &&
    !isTaskGate1Approved(options.projectConfig, options.taskState, options.globalAdmins)
  ) {
    throw new AgentRuntimeError(
      'GATE1_LOCK_REQUIRED',
      `Task "${options.taskState.slug}" cannot start spec-apply before verified Maintainer Gate-1 approval`,
    );
  }

  const resolvedWorktreePath = path.resolve(
    options.worktreePath ??
      (() => {
        if (!options.specovoHome) {
          throw new AgentRuntimeError(
            'PATH_BOUNDARY_VIOLATION',
            'worktreePath (or specovoHome) is required for spec-apply execution',
          );
        }
        return path.join(
          path.resolve(options.specovoHome),
          'projects',
          assertSafeSegment(options.projectConfig.name, 'projectId'),
          'worktrees',
          assertSafeSegment(options.taskState.slug, 'changeSlug'),
        );
      })(),
  );

  const safetyMaxRounds = options.safetyMaxRounds ?? INTERNAL_REWORK_SAFETY_CEILING;
  if (!Number.isInteger(safetyMaxRounds) || safetyMaxRounds < 1) {
    throw new RangeError('safetyMaxRounds must be an integer >= 1');
  }
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  const nowFn = options.now ?? Date.now;
  const effectiveConfig = resolveEffectiveRunnerConfig(options);
  const development = effectiveConfig.development;
  const subagentRole = effectiveConfig.workflow.subagent;

  const shouldUseHerdrSupervisor =
    options.useHerdrSupervisor ??
    (options.herdrController !== undefined || options.bashExecutor === undefined);

  const resolvedSubagentModel: ModelRef = options.subagentModel ?? {
    provider: subagentRole.provider,
    modelId: subagentRole.model,
  };

  let resolvedArtifactsDir = options.artifactsDirPath
    ? path.resolve(options.artifactsDirPath)
    : undefined;
  let resolvedSkillsDir = options.skillsDirPath ? path.resolve(options.skillsDirPath) : undefined;
  let resolvedWorkflowSkillsDir: string | undefined;
  let resolvedSubagentSkillsDir: string | undefined;
  if (options.specovoHome) {
    const resolvedHome = path.resolve(options.specovoHome);
    const safeProj = assertSafeSegment(options.projectConfig.name, 'projectId');
    const safeSlug = assertSafeSegment(options.taskState.slug, 'changeSlug');
    const artifactsRoot = path.join(resolvedHome, 'projects', safeProj, 'artifacts');
    if (!resolvedArtifactsDir) {
      resolvedArtifactsDir = assertWithinDirectoryBoundary(
        artifactsRoot,
        path.join(artifactsRoot, safeSlug),
      );
    }
    const staged = ensurePlatformSkillsStaged(resolvedHome);
    resolvedWorkflowSkillsDir = staged.workflowSkillsDir;
    resolvedSubagentSkillsDir = staged.subagentSkillsDir;
    if (!resolvedSkillsDir) {
      resolvedSkillsDir = staged.developmentSkillsDir;
    }
  }

  const abortController = new AbortController();
  const startedAt = nowFn();

  if (shouldUseHerdrSupervisor) {
    let ownedHerdrController: TaskHerdrSessionController | undefined = options.herdrController;
    if (!ownedHerdrController) {
      if (!options.specovoHome) {
        throw new AgentRuntimeError(
          'PATH_BOUNDARY_VIOLATION',
          'specovoHome is required when launching task-scoped Herdr sessions',
        );
      }
      ownedHerdrController = new TaskHerdrSessionController({
        specovoHome: options.specovoHome,
        project: options.projectConfig,
        task: options.taskState,
        worktreePath: resolvedWorktreePath,
        ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
        ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
        ...(options.herdrBinary ? { herdrBinary: options.herdrBinary } : {}),
        useOuterBwrap: options.useOuterBwrapForHerdr ?? true,
        herdrIdleTimeoutMinutes: effectiveConfig.development.herdrIdleTimeoutMinutes,
        bwrapSandbox: new BwrapSandbox(),
        ...(options.env ? { env: options.env } : {}),
      });
    }

    if (resolvedArtifactsDir) {
      await fs.mkdir(resolvedArtifactsDir, { recursive: true });
    }
    if (resolvedSkillsDir) {
      await fs.mkdir(resolvedSkillsDir, { recursive: true });
    }
    await ownedHerdrController.ensureStarted(abortController.signal);

    const activeChangeRelDir =
      options.archivedChangeRelativePath ?? `spec/changes/${options.taskState.slug}`;

    const kickoffPrompt = [
      `Supervise interactive \`spec-apply\` and fresh-tab \`spec-verify\` via Herdr for approved workflow \`${options.taskState.slug}\`.`,
      `- Single workflow Git worktree (code + \`./spec/\` together): \`${resolvedWorktreePath}\` (\`${activeChangeRelDir}/tasks.md\`)`,
      ...(resolvedArtifactsDir
        ? [`- Proof artifacts dir (\`$SPECOVO_PROOF_ARTIFACTS_DIR\`): \`${resolvedArtifactsDir}\``]
        : []),
      ...(resolvedSkillsDir
        ? [`- External development skills dir (\`$SPECOVO_SKILLS_DIR\`, 6 skills): \`${resolvedSkillsDir}\``]
        : []),
      `- Effective Coder harness: \`${formatDevelopmentRoleSummary(development.coder)}\``,
      `- Effective Reviewer harness (fresh blank \`reviewer-r<N>\` tab & session): \`${formatDevelopmentRoleSummary(development.reviewer)}\``,
      ...(options.gate2BugfixRemark
        ? [`- Revision feedback: ${options.gate2BugfixRemark}`]
        : []),
      ...(options.retryGuidance
        ? [`- Supplemental thread & live steering guidance: ${options.retryGuidance}`]
        : []),
      'Read `coding-harnesses` first (which overrides upstream `herdr` defaults — never use `--current` or `pane split`, always isolate to `$SPECOVO_HERDR_WORKSPACE_ID` and run `Reviewer` in a fresh `reviewer-r<N>` tab closed after reading) to translate the injected `development` JSON into interactive `herdr` commands (`args` appended last with highest conflict precedence). Resolve `Coder` questions from `<worktree>/spec/` and existing codebase conventions when clear (instructing `Coder` to record minor repo-consistent defaults under `Implicit Decisions`), relaying only material product/Spec forks to your parent via `send_message`. Sanity-check `Reviewer` `mustFix` items against `<worktree>/spec/` and run-proven evidence (downgrading speculative or out-of-spec nitpicks to `notes`), and iterate `Coder` -> fresh-tab `Reviewer` while valid `mustFix` defects make progress; report `"ready_for_gate_2"` once no valid `mustFix` defects remain, `"exhausted_rework"` if identical defects repeat without progress, or `"blocked_error"` (adding `"errorMessage": "..."`) on unrecoverable environment blockers. End with a fenced ```json ... ``` summary block: `{"status": "ready_for_gate_2"|"exhausted_rework"|"blocked_error", "roundsUsed": 1, "mustFix": [], "notes": [], "scenarioProofs": [], "blastRadius": {...}, "notVerifiedBoundaries": [], "implicitDecisions": []}`.',
    ].join('\n');

    const bashExec =
      options.bashExecutor ??
      createHerdrHostBashExecutor(ownedHerdrController, options.env ?? process.env);

    const subagentHarnessSettings: HarnessSettings | undefined =
      subagentRole.stream || subagentRole.retry || subagentRole.compaction
        ? {
            ...(subagentRole.stream ? { stream: subagentRole.stream } : {}),
            ...(subagentRole.retry ? { retry: subagentRole.retry } : {}),
            ...(subagentRole.compaction ? { compaction: subagentRole.compaction } : {}),
          }
        : undefined;

    const genericHandle: GenericSubagentHandle = await startGenericSubagent({
      ...(options.subagentId ? { id: options.subagentId } : {}),
      ...(options.parentId ? { parentId: options.parentId } : {}),
      ...(options.durableDir ? { durableDir: options.durableDir } : {}),
      description: `spec-apply (${options.taskState.slug})`,
      projectId: options.projectConfig.name,
      ...(options.projectConfig.chatId ? { chatId: options.projectConfig.chatId } : {}),
      repoPath: options.projectConfig.repoPath,
      changeSlug: options.taskState.slug,
      threadId: options.taskState.threadId,
      task: kickoffPrompt,
      mode: 'async',
      readOnly: false,
      label: 'spec-apply',
      models: options.models ?? createModels(),
      model: resolvedSubagentModel,
      ...(subagentRole.thinkingLevel ? { thinkingLevel: subagentRole.thinkingLevel } : {}),
      ...(subagentRole.compaction ? { compaction: subagentRole.compaction } : {}),
      ...(subagentHarnessSettings ? { harnessSettings: subagentHarnessSettings } : {}),
      cwd: resolvedWorktreePath,
      worktreePath: resolvedWorktreePath,
      bashExecutor: bashExec,
      specovoHome: options.specovoHome,
      workflowSkillsDirPath: resolvedWorkflowSkillsDir,
      subagentSkillsDirPath: resolvedSubagentSkillsDir,
      developmentSkillsDirPath: resolvedSkillsDir,
      effectiveDevelopment: development,
      artifactsDirPath: resolvedArtifactsDir,
      herdrController: ownedHerdrController,
      maxTurns: subagentRole.maxTurns ?? 40,
      onSendMessage: async (delivery) => {
        await options.onSendMessage?.(delivery);
        if (options.onAskBot) {
          await options.onAskBot({
            questionId: delivery.id,
            projectId: options.projectConfig.name,
            changeSlug: options.taskState.slug,
            threadId: options.taskState.threadId,
            question: delivery.content,
            askedAt: delivery.createdAt,
          });
        }
      },
      signal: abortController.signal,
      now: nowFn,
    });

    const resultPromise = genericHandle.result
      .then((res): SpecApplyExecutionResult => {
        const parsed = extractLastJsonFence(res.answerText);
        const obj =
          typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
        const roundsUsed =
          typeof obj?.roundsUsed === 'number' && Number.isInteger(obj.roundsUsed) && obj.roundsUsed >= 1
            ? obj.roundsUsed
            : 1;
        const reviewerReport = parseReviewerCliOutput({
          rawOutput: res.answerText,
          exitCode: 0,
          sessionId: crypto.randomUUID(),
          harness: development.reviewer.harness,
          round: roundsUsed,
        });
        const explicitStatus = obj?.status;
        const status: SpecApplyExecutionResult['status'] =
          explicitStatus === 'ready_for_gate_2' ||
          explicitStatus === 'exhausted_rework' ||
          explicitStatus === 'blocked_error'
            ? explicitStatus
            : reviewerReport.passed && reviewerReport.mustFix.length === 0
              ? 'ready_for_gate_2'
              : 'blocked_error';
        const errorMessage =
          typeof obj?.errorMessage === 'string' && obj.errorMessage.trim().length > 0
            ? obj.errorMessage.trim()
            : status === 'blocked_error' && reviewerReport.mustFix.length > 0
              ? reviewerReport.mustFix[0]?.summary
              : undefined;

        return {
          status,
          subagentConversationId: res.subagentConversationId,
          roundsUsed,
          development,
          reviewerReport,
          cliInvocations: [],
          ...(errorMessage ? { errorMessage } : {}),
        };
      })
      .finally(async () => {
        if (ownedHerdrController && !options.herdrController) {
          await ownedHerdrController.dispose().catch(() => undefined);
        }
      });

    return {
      subagentConversationId: genericHandle.subagentConversationId,
      changeSlug: options.taskState.slug,
      isRunning: () => genericHandle.isRunning(),
      latestHeartbeat: () => genericHandle.latestHeartbeat(),
      pendingQuestion: () => genericHandle.pendingQuestion(),
      deliverBotReply: (input) => genericHandle.deliverBotReply(input),
      steerSubagent: (input) => genericHandle.steerSubagent(input),
      cancel: async () => {
        await genericHandle.cancel();
        if (ownedHerdrController && !options.herdrController) {
          await ownedHerdrController.dispose().catch(() => undefined);
        }
      },
      result: resultPromise,
    };
  }

  // Deterministic simulated-`bashExecutor` mode (used by unit/workflow tests when `useHerdrSupervisor: false`).
  assert.ok(options.bashExecutor, 'bashExecutor is required in deterministic runner mode');
  const bashExecutor = options.bashExecutor;
  const subagentConversationId = `slot-runner:${crypto.randomUUID()}`;

  let running = true;
  let currentStage: ProgressHeartbeatEvent['stage'] = 'coding';
  let currentAction = 'Initializing deterministic spec-apply runner';
  let currentRound = 1;
  let lastHeartbeat: ProgressHeartbeatEvent | undefined;
  const pendingSteeredGuidance: string[] = [];
  const cliInvocations: RecordedCliInvocation[] = [];

  const emitProgressAndHeartbeat = async (
    stage: ProgressHeartbeatEvent['stage'],
    action: string,
    reworkRound?: number,
  ): Promise<ProgressHeartbeatEvent> => {
    currentStage = stage;
    currentAction = action;
    if (reworkRound !== undefined) {
      currentRound = reworkRound;
    }
    const event: ProgressHeartbeatEvent = {
      projectId: options.projectConfig.name,
      changeSlug: options.taskState.slug,
      threadId: options.taskState.threadId,
      stage,
      action,
      elapsedMs: Math.max(0, nowFn() - startedAt),
      reworkRound: reworkRound ?? currentRound,
      timestamp: nowFn(),
    };
    lastHeartbeat = event;
    await options.onProgressReport?.(event);
    await options.onHeartbeat?.(event);
    return event;
  };

  const runSimulatedPass = async (params: {
    readonly slot: ExternalCliSlot;
    readonly role: ResolvedDevelopmentRoleConfig;
    readonly prompt: string;
    readonly round: number;
    readonly sessionId: string;
  }) => {
    const built = buildSimulatedPassCommand({
      slot: params.slot,
      role: params.role,
      prompt: params.prompt,
      worktreePath: resolvedWorktreePath,
      ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
      ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
      sessionId: params.sessionId,
    });

    const execRes = await bashExecutor({
      command: built.command,
      cwd: resolvedWorktreePath,
      callerRole: 'subagent_cli',
      projectId: options.projectConfig.name,
      changeSlug: options.taskState.slug,
      worktreePath: resolvedWorktreePath,
      env: built.env,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted || execRes.cancelled) {
      throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'CLI pass was cancelled');
    }

    const recorded: RecordedCliInvocation = {
      round: params.round,
      slot: params.slot,
      harness: params.role.harness,
      engine: params.role.harness,
      sessionId: params.sessionId,
      command: built.command,
      argv: built.argv,
      exitCode: execRes.exitCode,
    };
    return { recorded, exitCode: execRes.exitCode, stdout: execRes.stdout, stderr: execRes.stderr };
  };

  const resultPromise = (async (): Promise<SpecApplyExecutionResult> => {
    if (resolvedArtifactsDir) {
      await fs.mkdir(resolvedArtifactsDir, { recursive: true });
    }
    if (resolvedSkillsDir) {
      await fs.mkdir(resolvedSkillsDir, { recursive: true });
    }

    const heartbeatTimer =
      heartbeatIntervalMs > 0
        ? setInterval(() => {
            if (running && !abortController.signal.aborted) {
              void options.onHeartbeat?.({
                projectId: options.projectConfig.name,
                changeSlug: options.taskState.slug,
                threadId: options.taskState.threadId,
                stage: currentStage,
                action: currentAction,
                elapsedMs: Math.max(0, nowFn() - startedAt),
                reworkRound: currentRound,
                timestamp: nowFn(),
              });
            }
          }, heartbeatIntervalMs)
        : undefined;
    heartbeatTimer?.unref?.();

    try {
      const usedSessionIds = new Set<string>();
      let priorMustFix: readonly ReviewerFinding[] = [];
      let latestReviewerReport: ReviewerRunReport | undefined;
      let effectiveMaxRounds = safetyMaxRounds;
      let activeSteerGuidance: string | undefined;
      let previousMustFixSignature: string | undefined;

      for (let round = 1; round <= effectiveMaxRounds; round += 1) {
        if (abortController.signal.aborted) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Runner was cancelled');
        }

        let lastCoderSessionId = '';
        let isFollowupSteerPassInRound = false;
        do {
          if (abortController.signal.aborted) {
            throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Runner was cancelled');
          }

          if (pendingSteeredGuidance.length > 0) {
            activeSteerGuidance = pendingSteeredGuidance.splice(0).join('\n');
          } else if (round > 1 || isFollowupSteerPassInRound) {
            activeSteerGuidance = undefined;
          }

          const combinedGuidance = [
            round === 1 && !isFollowupSteerPassInRound ? options.retryGuidance : undefined,
            activeSteerGuidance,
          ]
            .filter((s): s is string => Boolean(s && s.trim().length > 0))
            .join('\n\n');

          const coderPrompt = buildCoderCliPrompt({
            changeSlug: options.taskState.slug,
            worktreePath: resolvedWorktreePath,
            ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
            ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
            ...(options.archivedChangeRelativePath
              ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
              : {}),
            reworkRound: round,
            priorMustFix: isFollowupSteerPassInRound ? [] : priorMustFix,
            gate2BugfixRemark:
              round === 1 && !isFollowupSteerPassInRound ? options.gate2BugfixRemark : undefined,
            retryGuidance: combinedGuidance || undefined,
          });

          let coderSessionId = crypto.randomUUID();
          while (usedSessionIds.has(coderSessionId)) {
            coderSessionId = crypto.randomUUID();
          }
          usedSessionIds.add(coderSessionId);
          lastCoderSessionId = coderSessionId;

          await emitProgressAndHeartbeat(
            'coding',
            isFollowupSteerPassInRound
              ? `Applying live Bot-steered guidance via Coder (${development.coder.harness})`
              : round === 1
                ? `Running Coder harness (${development.coder.harness})`
                : `Rework round ${round}: running Coder harness (${development.coder.harness})`,
            round,
          );

          const coderPass = await runSimulatedPass({
            slot: 'coder',
            role: development.coder,
            prompt: coderPrompt,
            round,
            sessionId: coderSessionId,
          });

          cliInvocations.push(coderPass.recorded);

          if (coderPass.exitCode !== 0) {
            await emitProgressAndHeartbeat(
              'blocked',
              `Coder harness (${development.coder.harness}) failed with exit code ${coderPass.exitCode}`,
              round,
            );
            return {
              status: 'blocked_error',
              subagentConversationId,
              roundsUsed: round,
              development,
              cliInvocations,
              errorMessage:
                coderPass.stderr.trim() || `Coder harness exited with code ${coderPass.exitCode}`,
            };
          }

          isFollowupSteerPassInRound = true;
        } while (pendingSteeredGuidance.length > 0);

        let reviewerSessionId = crypto.randomUUID();
        while (usedSessionIds.has(reviewerSessionId)) {
          reviewerSessionId = crypto.randomUUID();
        }
        usedSessionIds.add(reviewerSessionId);
        assert.notEqual(
          reviewerSessionId,
          lastCoderSessionId,
          'Reviewer session must always use a fresh session ID distinct from Coder',
        );

        const reviewerPrompt = buildReviewerCliPrompt({
          changeSlug: options.taskState.slug,
          worktreePath: resolvedWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
          ...(options.archivedChangeRelativePath
            ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
            : {}),
          round,
        });

        await emitProgressAndHeartbeat(
          'verifying',
          `Running fresh-session Reviewer harness (${development.reviewer.harness}) [round ${round}]`,
          round,
        );

        const reviewerPass = await runSimulatedPass({
          slot: 'reviewer',
          role: development.reviewer,
          prompt: reviewerPrompt,
          round,
          sessionId: reviewerSessionId,
        });

        cliInvocations.push(reviewerPass.recorded);

        const combinedReviewerOut = [reviewerPass.stdout, reviewerPass.stderr]
          .filter((part) => part.trim().length > 0)
          .join('\n');

        latestReviewerReport = parseReviewerCliOutput({
          rawOutput: combinedReviewerOut,
          exitCode: reviewerPass.exitCode,
          sessionId: reviewerSessionId,
          harness: development.reviewer.harness,
          round,
        });

        if (pendingSteeredGuidance.length > 0) {
          priorMustFix = latestReviewerReport.mustFix;
          effectiveMaxRounds += 1;
          continue;
        }

        if (latestReviewerReport.passed && latestReviewerReport.mustFix.length === 0) {
          await emitProgressAndHeartbeat(
            'outcome_review',
            `Verification passed on round ${round}; ready for acceptance review`,
            round,
          );
          return {
            status: 'ready_for_gate_2',
            subagentConversationId,
            roundsUsed: round,
            development,
            reviewerReport: latestReviewerReport,
            cliInvocations,
          };
        }

        // Semantic stagnation check: if the exact same Must Fix defects repeat across consecutive
        // rounds without progress (or safety ceiling is reached), escalate to blocked!
        const currentSignature = JSON.stringify(
          latestReviewerReport.mustFix.map((f) => `${f.section}:${f.file ?? ''}:${f.summary}`),
        );
        if (
          previousMustFixSignature !== undefined &&
          currentSignature === previousMustFixSignature &&
          options.safetyMaxRounds === undefined
        ) {
          await emitProgressAndHeartbeat(
            'blocked',
            `Verification stalled on round ${round} with repeating Must Fix defect(s)`,
            round,
          );
          return {
            status: 'exhausted_rework',
            subagentConversationId,
            roundsUsed: round,
            development,
            reviewerReport: latestReviewerReport,
            cliInvocations,
          };
        }
        previousMustFixSignature = currentSignature;
        priorMustFix = latestReviewerReport.mustFix;
      }

      await emitProgressAndHeartbeat(
        'blocked',
        `Stopped after ${effectiveMaxRounds} verification rounds with ${latestReviewerReport?.mustFix.length ?? 0} remaining Must Fix defect(s)`,
        effectiveMaxRounds,
      );

      return {
        status: 'exhausted_rework',
        subagentConversationId,
        roundsUsed: effectiveMaxRounds,
        development,
        reviewerReport: latestReviewerReport,
        cliInvocations,
      };
    } finally {
      running = false;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
      }
    }
  })();

  return {
    subagentConversationId,
    changeSlug: options.taskState.slug,
    isRunning: () => running,
    latestHeartbeat: () => lastHeartbeat,
    pendingQuestion: () => undefined,
    deliverBotReply: async () => false,
    steerSubagent: async (input) => {
      if (!running) {
        return false;
      }
      pendingSteeredGuidance.push(
        `[Live Steering Guidance from ${input.steeredBy}]: ${input.guidance}`,
      );
      return true;
    },
    cancel: async () => {
      if (!abortController.signal.aborted) {
        abortController.abort(new AgentRuntimeError('SUBAGENT_CANCELLED', 'Runner cancelled'));
      }
    },
    result: resultPromise,
  };
}

export const startDirectSlotExecution = startSpecApplySubagent;

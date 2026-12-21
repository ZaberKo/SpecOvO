import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import {
  BwrapSandbox,
  getRefSha,
  isGitRepository,
} from '../execution/index.js';
import { TaskHerdrSessionController } from './herdr-runtime.js';
import {
  buildCoderCliPrompt,
  buildReviewerCliPrompt,
} from './prompts.js';
import {
  buildExternalCliInvocation,
  buildHerdrCliLaunchSpec,
  resolveExecutionSlots,
  type BuiltExternalCliInvocation,
} from './slots.js';
import {
  SubagentReplyPayloadSchema,
  SubagentReplySignal,
  assertLockedSpecUnchanged,
  ensureWorkflowSkillsStaged,
  extractLastJsonFence,
  startGenericSubagent,
  type GenericSubagentHandle,
  type PendingSubagentQuestion,
  type SubagentReplyPayload,
} from './subagents.js';
import {
  AgentRuntimeError,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  isTaskGate1Approved,
  shellQuote,
  type AllowedCliEngine,
  type BlastRadiusProof,
  type BlastRadiusProofLevel,
  type CodingImplicitDecision,
  type ExternalCliSlot,
  type GlobalAgentConfig,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ResolvedExecutionSlot,
  type ResolvedExecutionSlots,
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
  assertLockedSpecUnchanged,
  type PendingSubagentQuestion,
  type SubagentReplyPayload,
};

export interface RecordedCliInvocation {
  readonly round: number;
  readonly slot: ExternalCliSlot;
  readonly presetKey: string;
  readonly engine: AllowedCliEngine;
  readonly sessionId: string;
  readonly command: string;
  readonly argv: readonly string[];
  readonly exitCode: number;
}

export interface SpecApplyExecutionResult {
  readonly status: 'ready_for_gate_2' | 'exhausted_rework' | 'blocked_error';
  readonly subagentConversationId: string;
  readonly roundsUsed: number;
  readonly slots: ResolvedExecutionSlots;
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
  readonly projectConfig: ProjectAgentConfig;
  readonly taskState: TaskAgentState;
  readonly codeWorktreePath: string;
  readonly specWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly herdrController?: TaskHerdrSessionController;
  readonly herdrBinary?: string;
  /**
   * Runs the async generic `Subagent` (`read` + `bash` + `report_progress` + `ask_bot`
   * + `<available_skills>`) driving native `herdr` CLI commands over the task-scoped
   * `Herdr` server (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`). Enabled automatically when
   * `herdrController` is supplied or no simulated `bashExecutor` override is injected.
   */
  readonly useHerdrSupervisor?: boolean;
  readonly useOuterBwrapForHerdr?: boolean;
  readonly sandboxStage?: 'post_gate_1' | 'post_gate_2_sync';
  readonly archivedChangeRelativePath?: string;
  readonly approvedSpecCommitSha?: string;
  readonly worktreePort?: WorktreeLifecyclePort;
  readonly models?: Models;
  readonly subagentModel?: ModelRef;
  readonly maxReworkRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly onHeartbeat?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onProgressReport?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
  readonly gate2BugfixRemark?: string;
  readonly retryGuidance?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

/**
 * Parses `Reviewer` CLI (or generic `Subagent`) structured fenced JSON output into a
 * `ReviewerRunReport` without brittle natural-language `[Must Fix]:` line-scraping regexes.
 */
export function parseReviewerCliOutput(options: {
  readonly rawOutput: string;
  readonly exitCode: number;
  readonly sessionId: string;
  readonly presetKey: string;
  readonly engine: AllowedCliEngine;
  readonly round: number;
}): ReviewerRunReport {
  const { rawOutput, exitCode, sessionId, presetKey, engine, round } = options;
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
      summary: `Reviewer CLI exited with non-zero code ${exitCode}`,
    });
  } else if (exitCode === 0 && !parsedJson) {
    mustFix.push({
      severity: 'must_fix',
      section: 'spec_and_ledger',
      summary:
        'Reviewer CLI did not emit a structured JSON verification report block (`mustFix`, `scenarioProofs`, `blastRadius`).',
    });
  }

  return {
    sessionId,
    presetKey,
    engine,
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

export interface RunConfiguredCliSlotPassOptions {
  readonly resolvedSlot: ResolvedExecutionSlot;
  readonly prompt: string;
  readonly round: number;
  readonly projectId: string;
  readonly baseBranch: string;
  readonly changeSlug: string;
  readonly codeWorktreePath: string;
  readonly specWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly specovoHome?: string;
  readonly sessionId?: string;
  readonly sandboxStage: 'post_gate_1' | 'post_gate_2_sync';
  readonly approvedGate1CommitSha?: string;
  readonly getApprovedGate1CommitSha?: () => string | undefined;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort?: WorktreeLifecyclePort;
  readonly signal?: AbortSignal;
}

export interface RunConfiguredCliSlotPassResult {
  readonly invocation: BuiltExternalCliInvocation;
  readonly recorded: RecordedCliInvocation;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Executes a single configured `Coder` or fresh-session `Reviewer` CLI pass directly
 * through `SandboxedBashExecutor` and verifies post-Gate-1 Spec immutability.
 */
export async function runConfiguredCliSlotPass(
  options: RunConfiguredCliSlotPassOptions,
): Promise<RunConfiguredCliSlotPassResult> {
  const invocation = buildExternalCliInvocation({
    resolvedSlot: options.resolvedSlot,
    prompt: options.prompt,
    codeWorktreePath: options.codeWorktreePath,
    specWorktreePath: options.specWorktreePath,
    ...(options.artifactsDirPath ? { artifactsDirPath: options.artifactsDirPath } : {}),
    ...(options.skillsDirPath ? { skillsDirPath: options.skillsDirPath } : {}),
    changeSlug: options.changeSlug,
    specovoHome: options.specovoHome,
    projectId: options.projectId,
    sessionId: options.sessionId,
  });

  const execRes = await options.bashExecutor({
    command: invocation.command,
    cwd: invocation.cwd,
    stage: options.sandboxStage,
    callerRole: 'subagent_cli',
    projectId: options.projectId,
    changeSlug: options.changeSlug,
    specWorktreePath: options.specWorktreePath,
    codeWorktreePath: options.codeWorktreePath,
    env: invocation.env,
    timeoutMs: options.resolvedSlot.preset.timeoutMs,
    signal: options.signal,
  });

  if (options.signal?.aborted || execRes.cancelled) {
    throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'CLI slot pass was cancelled');
  }

  await assertLockedSpecUnchanged({
    specWorktreePath: options.specWorktreePath,
    changeSlug: options.changeSlug,
    projectId: options.projectId,
    baseBranch: options.baseBranch,
    approvedGate1CommitSha:
      options.getApprovedGate1CommitSha?.() ?? options.approvedGate1CommitSha,
    sandboxStage: options.sandboxStage,
    preSyncGuard: execRes.preSyncGuard,
    worktreePort: options.worktreePort,
  });

  return {
    invocation,
    recorded: {
      round: options.round,
      slot: options.resolvedSlot.slot,
      presetKey: invocation.presetKey,
      engine: invocation.engine,
      sessionId: invocation.sessionId,
      command: invocation.command,
      argv: invocation.argv,
      exitCode: execRes.exitCode,
    },
    exitCode: execRes.exitCode,
    stdout: execRes.stdout,
    stderr: execRes.stderr,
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

/**
 * Launches post-Gate-1 `spec-apply` background execution with ZERO bespoke workflow tools:
 * - When `useHerdrSupervisor` is enabled, delegates to SpecOvO's single generic `Subagent`
 *   (`startGenericSubagent` with `read` + `bash` + `report_progress` + `ask_bot` + `<available_skills>`)
 *   supervising interactive `Coder` and fresh-pane `Reviewer` via native `herdr` CLI commands in `bash`.
 * - When `useHerdrSupervisor` is false (simulated `bashExecutor` mode), executes the deterministic
 *   bounded `Coder` + fresh-session `Reviewer` slot loop via `runConfiguredCliSlotPass`.
 */
export async function startSpecApplySubagent(
  options: StartSpecApplySubagentOptions,
): Promise<SpecApplyExecutionHandle> {
  if (!isTaskGate1Approved(options.projectConfig, options.taskState)) {
    throw new AgentRuntimeError(
      'GATE1_LOCK_REQUIRED',
      `Task "${options.taskState.slug}" cannot start spec-apply before verified Maintainer Gate-1 approval`,
    );
  }

  const maxReworkRounds =
    options.maxReworkRounds ?? options.globalConfig.orchestrator.maxReworkRounds ?? 3;
  if (!Number.isInteger(maxReworkRounds) || maxReworkRounds < 1) {
    throw new RangeError('maxReworkRounds must be an integer >= 1');
  }
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  const nowFn = options.now ?? Date.now;
  const slots = resolveExecutionSlots(
    options.globalConfig,
    options.projectConfig,
    options.taskState,
  );

  const shouldUseHerdrSupervisor =
    options.useHerdrSupervisor ??
    (options.herdrController !== undefined || options.bashExecutor === undefined);

  const resolvedSubagentModel: ModelRef | undefined =
    options.subagentModel ??
    (() => {
      const mId =
        options.globalConfig.orchestrator.modelId ?? options.globalConfig.orchestrator.model;
      return mId
        ? { provider: options.globalConfig.orchestrator.provider, modelId: mId }
        : undefined;
    })();

  let resolvedArtifactsDir = options.artifactsDirPath
    ? path.resolve(options.artifactsDirPath)
    : undefined;
  let resolvedSkillsDir = options.skillsDirPath ? path.resolve(options.skillsDirPath) : undefined;
  let resolvedWorkflowSkillsDir: string | undefined;
  if (options.specovoHome) {
    const resolvedHome = path.resolve(options.specovoHome);
    const safeProj = assertSafeSegment(options.projectConfig.id, 'projectId');
    const safeSlug = assertSafeSegment(options.taskState.slug, 'changeSlug');
    const worktreesRoot = path.join(resolvedHome, 'projects', safeProj, 'worktrees');
    if (!resolvedArtifactsDir) {
      resolvedArtifactsDir = assertWithinDirectoryBoundary(
        worktreesRoot,
        path.join(worktreesRoot, safeSlug, 'artifacts'),
      );
    }
    if (!resolvedSkillsDir) {
      resolvedSkillsDir = assertWithinDirectoryBoundary(
        resolvedHome,
        path.join(resolvedHome, 'skills', 'cli'),
      );
    }
    resolvedWorkflowSkillsDir = ensureWorkflowSkillsStaged(resolvedHome);
  }

  const sandboxStage = options.sandboxStage ?? 'post_gate_1';
  const abortController = new AbortController();
  const startedAt = nowFn();

  if (shouldUseHerdrSupervisor) {
    if (!resolvedSubagentModel) {
      throw new AgentRuntimeError(
        'INVALID_IDENTIFIER',
        'Generic Subagent requires an orchestrator/subagent model configuration',
      );
    }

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
        codeWorktreePath: options.codeWorktreePath,
        specWorktreePath: options.specWorktreePath,
        ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
        ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
        ...(options.herdrBinary ? { herdrBinary: options.herdrBinary } : {}),
        useOuterBwrap: options.useOuterBwrapForHerdr ?? true,
        sandboxStage,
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

    const approvedGate1CommitSha =
      options.approvedSpecCommitSha ??
      (sandboxStage === 'post_gate_1'
        ? (options.taskState.latestApprovedSpecCommitSha ??
            options.taskState.gate1ApprovedSpecCommitSha)
        : undefined) ??
      ((await isGitRepository(options.specWorktreePath))
        ? ((await getRefSha(options.specWorktreePath, 'HEAD')) ?? undefined)
        : undefined);

    const coderLaunchSpec = buildHerdrCliLaunchSpec({
      resolvedSlot: slots.coder,
      codeWorktreePath: options.codeWorktreePath,
      specWorktreePath: options.specWorktreePath,
      changeSlug: options.taskState.slug,
      artifactsDirPath: resolvedArtifactsDir,
      skillsDirPath: resolvedSkillsDir,
      specovoHome: options.specovoHome,
      projectId: options.projectConfig.id,
    });
    const reviewerLaunchSpec = buildHerdrCliLaunchSpec({
      resolvedSlot: slots.reviewer,
      codeWorktreePath: options.codeWorktreePath,
      specWorktreePath: options.specWorktreePath,
      changeSlug: options.taskState.slug,
      artifactsDirPath: resolvedArtifactsDir,
      skillsDirPath: resolvedSkillsDir,
      specovoHome: options.specovoHome,
      projectId: options.projectConfig.id,
    });

    const activeChangeRelDir =
      options.archivedChangeRelativePath ?? `changes/${options.taskState.slug}`;
    const formatArgs = (args: readonly string[]): string =>
      args.map((a) => shellQuote(a)).join(' ');

    const kickoffPrompt = [
      `Supervise interactive \`spec-apply\` and fresh-pane \`spec-verify\` via Herdr for approved change \`${options.taskState.slug}\` (max rework rounds: ${maxReworkRounds}).`,
      `- Spec worktree: \`${options.specWorktreePath}\` (\`${activeChangeRelDir}/tasks.md\`)`,
      `- Code worktree: \`${options.codeWorktreePath}\``,
      ...(resolvedArtifactsDir ? [`- Proof artifacts dir (\`$SPECOVO_PROOF_ARTIFACTS_DIR\`): \`${resolvedArtifactsDir}\``] : []),
      ...(resolvedSkillsDir ? [`- External CLI skills dir (\`$SPECOVO_SKILLS_DIR\`): \`${resolvedSkillsDir}\``] : []),
      `- Herdr Coder workflow: (1) create a blank shell pane in \`${options.codeWorktreePath}\` via \`herdr workspace create --name coder-ws --cwd ${shellQuote(options.codeWorktreePath)} --no-focus\` and read \`pane_id\` from JSON -> (2) \`herdr agent start coder --kind ${coderLaunchSpec.engine} --pane <pane_id> -- ${formatArgs(coderLaunchSpec.cliArgs)}\` -> (3) send prompt via \`herdr agent prompt coder <prompt> --wait --timeout 300000\` and inspect output via \`herdr agent read coder --source recent-unwrapped --lines 160\`.`,
      `- Herdr Reviewer workflow (brand-new blank shell pane every round — never reuse Coder's pane): (1) \`herdr workspace create --name reviewer-r<N>-ws --cwd ${shellQuote(options.codeWorktreePath)} --no-focus\` -> (2) \`herdr agent start reviewer-r<N> --kind ${reviewerLaunchSpec.engine} --pane <new_pane_id> -- ${formatArgs(reviewerLaunchSpec.cliArgs)}\` -> (3) send \`live-verify\` prompt via \`herdr agent prompt reviewer-r<N> <prompt> --wait --timeout 300000\`, read full output, and close the Reviewer pane when done.`,
      ...(options.gate2BugfixRemark
        ? [`- Gate-2 revision feedback: ${options.gate2BugfixRemark}`]
        : []),
      ...(options.retryGuidance
        ? [`- Supplemental thread & live steering guidance: ${options.retryGuidance}`]
        : []),
      'Consult `herdr`, `spec-apply`, and `spec-verify` from `<available_skills>`, push milestones via `report_progress`, and relay any out-of-Spec Coder blocker via `ask_bot`. When finished, return a fenced ```json ... ``` summary block with shape: `{"status": "ready_for_gate_2"|"exhausted_rework"|"blocked_error", "roundsUsed": 1, "mustFix": [], "notes": [], "scenarioProofs": [], "blastRadius": {...}, "notVerifiedBoundaries": [], "implicitDecisions": []}`.',
    ].join('\n');

    const bashExec =
      options.bashExecutor ??
      createHerdrHostBashExecutor(ownedHerdrController, options.env ?? process.env);

    const genericHandle: GenericSubagentHandle = await startGenericSubagent({
      projectId: options.projectConfig.id,
      changeSlug: options.taskState.slug,
      threadId: options.taskState.threadId,
      baseBranch: options.projectConfig.baseBranch,
      task: kickoffPrompt,
      mode: 'async',
      readOnly: false,
      label: 'spec-apply',
      models: options.models ?? createModels(),
      model: resolvedSubagentModel,
      cwd: options.codeWorktreePath,
      readableRoots: [
        resolvedWorkflowSkillsDir,
        options.specWorktreePath,
        options.codeWorktreePath,
        resolvedArtifactsDir,
        '/tmp',
      ].filter((p): p is string => Boolean(p)),
      bashExecutor: bashExec,
      specovoHome: options.specovoHome,
      workflowSkillsDirPath: resolvedWorkflowSkillsDir,
      cliSkillsDirPath: resolvedSkillsDir,
      artifactsDirPath: resolvedArtifactsDir,
      specWorktreePath: options.specWorktreePath,
      codeWorktreePath: options.codeWorktreePath,
      sandboxStage,
      approvedSpecCommitSha: approvedGate1CommitSha,
      worktreePort: options.worktreePort,
      herdrController: ownedHerdrController,
      maxTurns: Math.max(24, maxReworkRounds * 10),
      maxReworkRounds,
      heartbeatIntervalMs,
      onProgressReport: options.onProgressReport,
      onHeartbeat: options.onHeartbeat,
      onAskBot: options.onAskBot,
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
          sessionId: reviewerLaunchSpec.sessionId,
          presetKey: slots.reviewer.presetKey,
          engine: slots.reviewer.preset.engine,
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
          slots,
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

  // Deterministic CLI slot runner mode (simulated bashExecutor / non-Herdr tests; zero defineTool calls).
  assert.ok(options.bashExecutor, 'bashExecutor is required in deterministic slot runner mode');
  const bashExecutor = options.bashExecutor;
  const subagentConversationId = `slot-runner:${crypto.randomUUID()}`;
  let running = true;
  let currentStage: ProgressHeartbeatEvent['stage'] = 'coding';
  let currentAction = 'Initializing deterministic spec-apply slot runner';
  let currentRound = 1;
  let lastHeartbeat: ProgressHeartbeatEvent | undefined;
  let approvedGate1CommitSha: string | undefined;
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
      projectId: options.projectConfig.id,
      changeSlug: options.taskState.slug,
      threadId: options.taskState.threadId,
      stage,
      action,
      elapsedMs: Math.max(0, nowFn() - startedAt),
      reworkRound: reworkRound ?? currentRound,
      maxReworkRounds,
      timestamp: nowFn(),
    };
    lastHeartbeat = event;
    await options.onProgressReport?.(event);
    await options.onHeartbeat?.(event);
    return event;
  };

  const resultPromise = (async (): Promise<SpecApplyExecutionResult> => {
    if (resolvedArtifactsDir) {
      await fs.mkdir(resolvedArtifactsDir, { recursive: true });
    }
    if (resolvedSkillsDir) {
      await fs.mkdir(resolvedSkillsDir, { recursive: true });
    }
    approvedGate1CommitSha =
      options.approvedSpecCommitSha ??
      (sandboxStage === 'post_gate_1'
        ? (options.taskState.latestApprovedSpecCommitSha ??
            options.taskState.gate1ApprovedSpecCommitSha)
        : undefined) ??
      ((await isGitRepository(options.specWorktreePath))
        ? ((await getRefSha(options.specWorktreePath, 'HEAD')) ?? undefined)
        : undefined);

    const heartbeatTimer =
      heartbeatIntervalMs > 0
        ? setInterval(() => {
            if (running && !abortController.signal.aborted) {
              void options.onHeartbeat?.({
                projectId: options.projectConfig.id,
                changeSlug: options.taskState.slug,
                threadId: options.taskState.threadId,
                stage: currentStage,
                action: currentAction,
                elapsedMs: Math.max(0, nowFn() - startedAt),
                reworkRound: currentRound,
                maxReworkRounds,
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
      let effectiveMaxRounds = maxReworkRounds;
      let activeSteerGuidance: string | undefined;

      for (let round = 1; round <= effectiveMaxRounds; round += 1) {
        if (abortController.signal.aborted) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Slot runner was cancelled');
        }

        let lastCoderSessionId = '';
        let isFollowupSteerPassInRound = false;
        do {
          if (abortController.signal.aborted) {
            throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Slot runner was cancelled');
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
            specWorktreePath: options.specWorktreePath,
            codeWorktreePath: options.codeWorktreePath,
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
              ? `Applying live Bot-steered guidance via Coder CLI (${slots.coder.presetKey})`
              : round === 1
                ? `Running Coder CLI (${slots.coder.presetKey})`
                : `Auto-rework round ${round}/${maxReworkRounds}: running Coder CLI (${slots.coder.presetKey})`,
            round,
          );

          const coderPass = await runConfiguredCliSlotPass({
            resolvedSlot: slots.coder,
            prompt: coderPrompt,
            round,
            projectId: options.projectConfig.id,
            baseBranch: options.projectConfig.baseBranch,
            changeSlug: options.taskState.slug,
            codeWorktreePath: options.codeWorktreePath,
            specWorktreePath: options.specWorktreePath,
            artifactsDirPath: resolvedArtifactsDir,
            skillsDirPath: resolvedSkillsDir,
            specovoHome: options.specovoHome,
            sessionId: coderSessionId,
            sandboxStage,
            getApprovedGate1CommitSha: () => approvedGate1CommitSha,
            bashExecutor,
            worktreePort: options.worktreePort,
            signal: abortController.signal,
          });

          cliInvocations.push(coderPass.recorded);

          if (coderPass.exitCode !== 0) {
            await emitProgressAndHeartbeat(
              'blocked',
              `Coder CLI (${slots.coder.presetKey}) failed with exit code ${coderPass.exitCode}`,
              round,
            );
            return {
              status: 'blocked_error',
              subagentConversationId,
              roundsUsed: round,
              slots,
              cliInvocations,
              errorMessage:
                coderPass.stderr.trim() || `Coder CLI exited with code ${coderPass.exitCode}`,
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
          'Reviewer CLI session must always use a fresh session ID distinct from Coder',
        );

        const reviewerPrompt = buildReviewerCliPrompt({
          changeSlug: options.taskState.slug,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
          ...(options.archivedChangeRelativePath
            ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
            : {}),
          round,
        });

        await emitProgressAndHeartbeat(
          'verifying',
          `Running fresh-session Reviewer CLI (${slots.reviewer.presetKey}) [round ${round}/${maxReworkRounds}]`,
          round,
        );

        const reviewerPass = await runConfiguredCliSlotPass({
          resolvedSlot: slots.reviewer,
          prompt: reviewerPrompt,
          round,
          projectId: options.projectConfig.id,
          baseBranch: options.projectConfig.baseBranch,
          changeSlug: options.taskState.slug,
          codeWorktreePath: options.codeWorktreePath,
          specWorktreePath: options.specWorktreePath,
          artifactsDirPath: resolvedArtifactsDir,
          skillsDirPath: resolvedSkillsDir,
          specovoHome: options.specovoHome,
          sessionId: reviewerSessionId,
          sandboxStage,
          approvedGate1CommitSha,
          bashExecutor,
          worktreePort: options.worktreePort,
          signal: abortController.signal,
        });

        cliInvocations.push(reviewerPass.recorded);

        const combinedReviewerOut = [reviewerPass.stdout, reviewerPass.stderr]
          .filter((part) => part.trim().length > 0)
          .join('\n');

        latestReviewerReport = parseReviewerCliOutput({
          rawOutput: combinedReviewerOut,
          exitCode: reviewerPass.exitCode,
          sessionId: reviewerPass.invocation.sessionId,
          presetKey: reviewerPass.invocation.presetKey,
          engine: reviewerPass.invocation.engine,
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
            `Verification passed on round ${round}/${maxReworkRounds}; ready for Gate-2 pre-review`,
            round,
          );
          return {
            status: 'ready_for_gate_2',
            subagentConversationId,
            roundsUsed: round,
            slots,
            reviewerReport: latestReviewerReport,
            cliInvocations,
          };
        }

        priorMustFix = latestReviewerReport.mustFix;
      }

      await emitProgressAndHeartbeat(
        'blocked',
        `Exhausted ${maxReworkRounds} Reviewer auto-rework rounds with ${latestReviewerReport?.mustFix.length ?? 0} remaining Must Fix defect(s)`,
        maxReworkRounds,
      );

      return {
        status: 'exhausted_rework',
        subagentConversationId,
        roundsUsed: maxReworkRounds,
        slots,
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
    deliverBotReply: async (input) => {
      if (input.updatedSpecCommitSha) {
        approvedGate1CommitSha = input.updatedSpecCommitSha;
      }
      return false;
    },
    steerSubagent: async (input) => {
      if (!running) {
        return false;
      }
      if (input.updatedSpecCommitSha) {
        approvedGate1CommitSha = input.updatedSpecCommitSha;
      }
      pendingSteeredGuidance.push(
        `[Live Steering Guidance from ${input.steeredBy}]: ${input.guidance}`,
      );
      return true;
    },
    cancel: async () => {
      if (!abortController.signal.aborted) {
        abortController.abort(new AgentRuntimeError('SUBAGENT_CANCELLED', 'Slot runner cancelled'));
      }
    },
    result: resultPromise,
  };
}

export const startDirectSlotExecution = startSpecApplySubagent;

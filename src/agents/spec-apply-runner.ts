import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai';
import {
  Harness,
  MemoryStorage,
  ToolTask,
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  hook,
  type Conversation,
  type ModelRef,
  type TaskId,
} from '@earendil-works/pi-durable';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  BwrapSandbox,
  checkLockedCommitSpecImmutability,
  getRefSha,
  isGitRepository,
} from '../execution/index.js';
import { emitCuratedSkillsSync } from '../storage/curated-skills.js';
import { SandboxedDurableExecutionEnv } from './durable-env.js';
import {
  TaskHerdrSessionController,
  type HerdrAgentStatus,
} from './herdr-runtime.js';
import {
  buildCoderCliPrompt,
  buildExecutionSubagentSystemPrompt,
  buildReviewerCliPrompt,
} from './prompts.js';
import {
  buildExternalCliInvocation,
  resolveExecutionSlots,
  type BuiltExternalCliInvocation,
} from './slots.js';
import {
  AgentRuntimeError,
  assertSafeSegment,
  assertWithinDirectoryBoundary,
  isTaskGate1Approved,
  type AllowedCliEngine,
  type BlastRadiusProof,
  type BlastRadiusProofLevel,
  type CodingImplicitDecision,
  type ExternalCliSlot,
  type GlobalAgentConfig,
  type PreSyncSpecGuardReport,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ResolvedExecutionSlots,
  type ReviewerFinding,
  type ReviewerRunReport,
  type SandboxedBashExecutor,
  type TaskAgentState,
  type VerificationSurface,
  type VerifiedScenarioProof,
  type WorktreeLifecyclePort,
} from './types.js';

export const SubagentReplyPayloadSchema = Type.Object(
  {
    questionId: Type.String({ minLength: 1 }),
    replyText: Type.String({ minLength: 1 }),
    answeredBy: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type SubagentReplyPayload = Static<typeof SubagentReplyPayloadSchema>;

export const SubagentReplySignal = defineSignal({
  name: 'specovo.subagent.bot_reply',
  version: 1,
  schema: SubagentReplyPayloadSchema,
});

export interface PendingSubagentQuestion {
  readonly questionId: string;
  readonly projectId: string;
  readonly changeSlug: string;
  readonly threadId: string;
  readonly question: string;
  readonly contextSummary?: string;
  readonly sessionName?: string;
  readonly askedAt: number;
  readonly toolTaskId?: TaskId;
}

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
   * Runs the full non-coding `pi-durable` LLM `Execution Subagent` supervisor driving
   * interactive `Herdr` panes (`herdr_start_session`, `herdr_send`, `herdr_wait`, `herdr_read`,
   * `report_progress`, `ask_bot`, `complete_execution`). Enabled automatically when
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

const CompleteExecutionFindingSchema = Type.Object(
  {
    section: Type.Union([
      Type.Literal('spec_and_ledger'),
      Type.Literal('code_and_test_quality'),
    ]),
    summary: Type.String({ minLength: 1 }),
    file: Type.Optional(Type.String({ minLength: 1 })),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const CompleteExecutionScenarioProofSchema = Type.Object(
  {
    scenario: Type.String({ minLength: 1 }),
    capability: Type.Optional(Type.String({ minLength: 1 })),
    surface: Type.Union([
      Type.Literal('cli'),
      Type.Literal('api'),
      Type.Literal('ui'),
      Type.Literal('storage'),
      Type.Literal('library'),
      Type.Literal('other'),
    ]),
    command: Type.Optional(Type.String({ minLength: 1 })),
    observedResult: Type.String({ minLength: 1 }),
    ioSample: Type.Optional(Type.String()),
    artifactPaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    verified: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const CompleteExecutionBlastRadiusSchema = Type.Object(
  {
    safetyFact: Type.String({ minLength: 1 }),
    proofLevel: Type.Union([
      Type.Literal('live_app'),
      Type.Literal('executed_code'),
      Type.Literal('trace_walkthrough'),
      Type.Literal('unproven'),
    ]),
    commandOrTest: Type.Optional(Type.String({ minLength: 1 })),
    result: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const CompleteExecutionImplicitDecisionSchema = Type.Object(
  {
    headline: Type.String({ minLength: 1 }),
    rationale: Type.String({ minLength: 1 }),
    file: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export const CompleteExecutionPayloadSchema = Type.Object(
  {
    status: Type.Union([
      Type.Literal('ready_for_gate_2'),
      Type.Literal('exhausted_rework'),
      Type.Literal('blocked_error'),
    ]),
    roundsUsed: Type.Integer({ minimum: 1 }),
    mustFix: Type.Array(CompleteExecutionFindingSchema),
    notes: Type.Optional(Type.Array(CompleteExecutionFindingSchema)),
    scenarioProofs: Type.Optional(Type.Array(CompleteExecutionScenarioProofSchema)),
    blastRadius: Type.Optional(CompleteExecutionBlastRadiusSchema),
    notVerifiedBoundaries: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    implicitDecisions: Type.Optional(Type.Array(CompleteExecutionImplicitDecisionSchema)),
    rawReviewerOutput: Type.Optional(Type.String()),
    errorMessage: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export type CompleteExecutionPayload = Static<typeof CompleteExecutionPayloadSchema>;

/**
 * Enforces post-Gate-1 `Spec`/`CONSTITUTION.md` immutability by delegating directly
 * to `checkLockedCommitSpecImmutability` in `execution/pre-sync-guard.ts` (restoring
 * any unauthorized drift to `approvedGate1CommitSha` before throwing `SPEC_LOCK_VIOLATION`).
 */
async function assertLockedSpecUnchanged(params: {
  specWorktreePath: string;
  changeSlug: string;
  projectId: string;
  baseBranch: string;
  approvedGate1CommitSha?: string;
  sandboxStage?: 'post_gate_1' | 'post_gate_2_sync';
  preSyncGuard?: PreSyncSpecGuardReport;
  worktreePort?: WorktreeLifecyclePort;
}): Promise<void> {
  const {
    specWorktreePath,
    changeSlug,
    approvedGate1CommitSha,
    sandboxStage = 'post_gate_1',
    preSyncGuard,
  } = params;
  const violatedSet = new Set<string>(
    preSyncGuard && !preSyncGuard.clean ? preSyncGuard.violatedPaths : [],
  );

  if (approvedGate1CommitSha && (await isGitRepository(specWorktreePath))) {
    const guard = await checkLockedCommitSpecImmutability({
      specWorktreePath,
      approvedCommitSha: approvedGate1CommitSha,
      slug: changeSlug,
      allowTasksChecklistEdit: sandboxStage === 'post_gate_1',
      restoreOnViolation: true,
    });
    for (const violatedPath of guard.violatedPaths) {
      violatedSet.add(violatedPath);
    }
  }

  if (violatedSet.size > 0) {
    const violated = [...violatedSet].sort();
    throw new AgentRuntimeError(
      'SPEC_LOCK_VIOLATION',
      `Post-Gate-1 Spec/CONSTITUTION.md lock violated; unauthorized modifications in Spec worktree: ${violated.join(', ')}`,
    );
  }
}

/**
 * Parses `Reviewer` CLI structured JSON output into a `ReviewerRunReport`
 * without brittle natural-language `[Must Fix]:` line-scraping regexes.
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

  const fencedJsonMatches = [...rawOutput.matchAll(/```json\s*([\s\S]*?)```/gi)];
  const candidateJson =
    fencedJsonMatches.length > 0
      ? fencedJsonMatches.at(-1)![1]!.trim()
      : rawOutput.trim().startsWith('{')
        ? rawOutput.trim()
        : undefined;

  let parsedJson = false;
  if (candidateJson) {
    try {
      const obj = JSON.parse(candidateJson) as Record<string, unknown>;
      parsedJson = true;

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
    } catch {
      parsedJson = false;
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

function buildReportFromCompletePayload(
  payload: CompleteExecutionPayload,
  slotPresetKey: string,
  slotEngine: AllowedCliEngine,
  reviewerSessionId: string,
): ReviewerRunReport {
  const mustFix: ReviewerFinding[] = payload.mustFix.map((f) => ({
    severity: 'must_fix',
    section: f.section,
    summary: f.summary,
    ...(f.file ? { file: f.file } : {}),
    ...(f.line !== undefined ? { line: f.line } : {}),
  }));
  const notes: ReviewerFinding[] = (payload.notes ?? []).map((f) => ({
    severity: 'note',
    section: f.section,
    summary: f.summary,
    ...(f.file ? { file: f.file } : {}),
    ...(f.line !== undefined ? { line: f.line } : {}),
  }));
  const scenarioProofs: VerifiedScenarioProof[] = (payload.scenarioProofs ?? []).map((p) => ({
    scenario: p.scenario,
    ...(p.capability ? { capability: p.capability } : {}),
    surface: p.surface,
    ...(p.command ? { command: p.command } : {}),
    observedResult: p.observedResult,
    ...(p.ioSample ? { ioSample: p.ioSample } : {}),
    ...(p.artifactPaths ? { artifactPaths: p.artifactPaths } : {}),
    verified: p.verified !== false,
  }));
  const implicitDecisions: CodingImplicitDecision[] = (payload.implicitDecisions ?? []).map(
    (d) => ({
      headline: d.headline,
      rationale: d.rationale,
      ...(d.file ? { file: d.file } : {}),
    }),
  );

  return {
    sessionId: reviewerSessionId,
    presetKey: slotPresetKey,
    engine: slotEngine,
    round: payload.roundsUsed,
    passed: payload.status === 'ready_for_gate_2' && mustFix.length === 0,
    mustFix,
    notes,
    notVerifiedBoundaries: payload.notVerifiedBoundaries ?? [],
    implicitDecisions,
    ...(scenarioProofs.length > 0 ? { scenarioProofs } : {}),
    ...(payload.blastRadius ? { blastRadius: payload.blastRadius } : {}),
    rawOutput: payload.rawReviewerOutput ?? JSON.stringify(payload),
  };
}

/**
 * Launches a post-Gate-1 `Execution Subagent` (`@earendil-works/pi-durable` non-coding LLM
 * supervisor) delegated by `Orchestrator` during `spec-apply`:
 * - Strictly blocks direct `write`/`edit` mutations on `Execution Subagent` (`beforeTool` guard).
 * - Drives interactive `Coder` and fresh-session `Reviewer` panes via task-scoped `Herdr` (`herdr` / `hc`).
 * - Reports centralized progress to `Orchestrator` via `report_progress` without direct Feishu calls.
 * - Parks in-place via `ask_bot` (`pi-durable` `ToolPark` + `SubagentReplySignal`) when `Coder` asks
 *   an out-of-Spec question, resuming via `deliverBotReply` (`reply_subagent`) to relay answers into live `Coder`.
 * - Enforces the deterministic Git `diff` post-Gate-1 `Spec` / `CONSTITUTION.md` lock.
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
    resolvedWorkflowSkillsDir = assertWithinDirectoryBoundary(
      resolvedHome,
      path.join(resolvedHome, 'skills', 'workflow'),
    );
    emitCuratedSkillsSync({
      homeDir: resolvedHome,
      skillsDir: path.join(resolvedHome, 'skills'),
      workflowSkillsDir: resolvedWorkflowSkillsDir,
      cliSkillsDir: resolvedSkillsDir,
    });
  }

  const abortController = new AbortController();
  const startedAt = nowFn();
  let running = true;
  let currentStage: ProgressHeartbeatEvent['stage'] = 'coding';
  let currentAction = 'Initializing spec-apply Execution Subagent';
  let currentRound = 1;
  let lastHeartbeat: ProgressHeartbeatEvent | undefined;
  let activePendingQuestion: PendingSubagentQuestion | undefined;
  const cliInvocations: RecordedCliInvocation[] = [];
  let latestReviewerSessionId: string = crypto.randomUUID();
  let capturedCompletion: CompleteExecutionPayload | undefined;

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

  const sandboxStage = options.sandboxStage ?? 'post_gate_1';
  let ownedHerdrController: TaskHerdrSessionController | undefined = options.herdrController;
  if (shouldUseHerdrSupervisor && !ownedHerdrController) {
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

  let approvedGate1CommitSha: string | undefined;
  const pendingSteeredGuidance: string[] = [];

  const reportProgressTool = defineTool({
    name: 'report_progress',
    description:
      'Report live execution milestone or stage progress to Orchestrator (Bot), which centrally owns thread progress state and refreshes the Feishu progress card.',
    parameters: Type.Object(
      {
        stage: Type.Union([
          Type.Literal('coding'),
          Type.Literal('verifying'),
          Type.Literal('outcome_review'),
          Type.Literal('blocked'),
        ]),
        action: Type.String({ minLength: 1 }),
        reworkRound: Type.Optional(Type.Integer({ minimum: 1 })),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(rawArgs) {
      const args = rawArgs as {
        stage: ProgressHeartbeatEvent['stage'];
        action: string;
        reworkRound?: number;
      };
      const ev = await emitProgressAndHeartbeat(args.stage, args.action, args.reworkRound);
      return {
        output: [
          {
            type: 'text',
            text: `Progress recorded by Orchestrator: [${ev.stage}] ${ev.action} (round ${ev.reworkRound}/${ev.maxReworkRounds}).`,
          },
        ],
      };
    },
  });

  const askBotTool = defineTool({
    name: 'ask_bot',
    description:
      'Relay an out-of-Spec question or blocker raised by Coder in Herdr to Orchestrator (Bot) in the Feishu thread and park in-place until Orchestrator replies via reply_subagent while Coder stays alive in Herdr.',
    parameters: Type.Object(
      {
        question: Type.String({ minLength: 1 }),
        contextSummary: Type.Optional(Type.String()),
        sessionName: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(rawArgs, api, toolContext) {
      const args = rawArgs as {
        question: string;
        contextSummary?: string;
        sessionName?: string;
      };
      const checkpoint = api.checkpoint as { questionId: string } | undefined;
      if (!checkpoint) {
        const questionId = crypto.randomUUID();
        const pending: PendingSubagentQuestion = {
          questionId,
          projectId: options.projectConfig.id,
          changeSlug: options.taskState.slug,
          threadId: options.taskState.threadId,
          question: args.question,
          ...(args.contextSummary ? { contextSummary: args.contextSummary } : {}),
          ...(args.sessionName ? { sessionName: args.sessionName } : {}),
          askedAt: nowFn(),
          toolTaskId: api.taskId,
        };
        activePendingQuestion = pending;
        await emitProgressAndHeartbeat(
          'blocked',
          `Awaiting thread clarification: ${args.question.slice(0, 96)}`,
          currentRound,
        );
        await options.onAskBot?.(pending);
        return {
          kind: 'sleep',
          signals: [SubagentReplySignal.key(questionId)],
          checkpoint: { questionId },
        };
      }

      const signalState = await api.readSignal(
        SubagentReplySignal,
        checkpoint.questionId,
        toolContext,
      );
      activePendingQuestion = undefined;
      const replyText =
        signalState && signalState.kind === 'value' ? signalState.value.replyText : '';
      const answeredBy =
        signalState && signalState.kind === 'value' ? signalState.value.answeredBy : 'user';
      await emitProgressAndHeartbeat(
        'coding',
        `Received thread clarification; resuming Coder (${slots.coder.presetKey})`,
        currentRound,
      );
      return {
        output: [
          {
            type: 'text',
            text: `Clarification from ${answeredBy}: ${replyText}`,
          },
        ],
      };
    },
  });

  const herdrStartSessionTool = defineTool({
    name: 'herdr_start_session',
    description:
      'Start an interactive Coder or fresh blank-session Reviewer CLI pane inside task-scoped Herdr.',
    parameters: Type.Object(
      {
        slot: Type.Union([Type.Literal('coder'), Type.Literal('reviewer')]),
        agentName: Type.Optional(Type.String({ minLength: 1 })),
        round: Type.Optional(Type.Integer({ minimum: 1 })),
        initialPrompt: Type.Optional(Type.String({ minLength: 1 })),
        wait: Type.Optional(Type.Boolean()),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
      },
      { additionalProperties: false },
    ),
    replay: 'unsafe',
    async execute(rawArgs) {
      if (!ownedHerdrController) {
        throw new Error('TaskHerdrSessionController is not configured');
      }
      const args = rawArgs as {
        slot: ExternalCliSlot;
        agentName?: string;
        round?: number;
        initialPrompt?: string;
        wait?: boolean;
        timeoutMs?: number;
      };
      const round = args.round ?? currentRound;
      currentRound = round;
      const resolvedSlot = args.slot === 'coder' ? slots.coder : slots.reviewer;
      await emitProgressAndHeartbeat(
        args.slot === 'coder' ? 'coding' : 'verifying',
        args.slot === 'coder'
          ? `Running interactive Coder (${resolvedSlot.presetKey}) in Herdr [round ${round}/${maxReworkRounds}]`
          : `Running fresh-session Reviewer (${resolvedSlot.presetKey}) in Herdr [round ${round}/${maxReworkRounds}]`,
        round,
      );

      const defaultPrompt =
        args.initialPrompt ??
        (args.slot === 'coder'
          ? buildCoderCliPrompt({
              changeSlug: options.taskState.slug,
              specWorktreePath: options.specWorktreePath,
              codeWorktreePath: options.codeWorktreePath,
              ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
              ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
              ...(options.archivedChangeRelativePath
                ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
                : {}),
              reworkRound: round,
              gate2BugfixRemark: round === 1 ? options.gate2BugfixRemark : undefined,
              retryGuidance: round === 1 ? options.retryGuidance : undefined,
            })
          : buildReviewerCliPrompt({
              changeSlug: options.taskState.slug,
              specWorktreePath: options.specWorktreePath,
              codeWorktreePath: options.codeWorktreePath,
              ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
              ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
              ...(options.archivedChangeRelativePath
                ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
                : {}),
              round,
            }));

      const handle = await ownedHerdrController.startAgentSession({
        resolvedSlot,
        ...(args.agentName ? { agentName: args.agentName } : {}),
        initialPrompt: defaultPrompt,
        waitForInitialPrompt: args.wait ?? true,
        promptTimeoutMs: args.timeoutMs ?? resolvedSlot.preset.timeoutMs ?? 300_000,
        signal: abortController.signal,
      });

      if (args.slot === 'reviewer') {
        latestReviewerSessionId = handle.cliSessionId;
      }

      cliInvocations.push({
        round,
        slot: args.slot,
        presetKey: handle.presetKey,
        engine: handle.engine,
        sessionId: handle.cliSessionId,
        command: `herdr agent start ${handle.sessionName} --kind ${handle.engine}`,
        argv: [handle.engine, ...handle.launchSpec.cliArgs],
        exitCode: 0,
      });

      await assertLockedSpecUnchanged({
        specWorktreePath: options.specWorktreePath,
        changeSlug: options.taskState.slug,
        projectId: options.projectConfig.id,
        baseBranch: options.projectConfig.baseBranch,
        approvedGate1CommitSha,
        sandboxStage,
        worktreePort: options.worktreePort,
      });

      const transcript = await ownedHerdrController.readSession(handle.sessionName, {
        lines: 120,
        signal: abortController.signal,
      });

      return {
        output: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                sessionName: handle.sessionName,
                slot: handle.slot,
                engine: handle.engine,
                cliSessionId: handle.cliSessionId,
                freshBlankSession: handle.freshBlankSession,
                paneId: handle.paneId,
                status: handle.initialSnapshot.status,
                transcript,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  });

  const herdrSendTool = defineTool({
    name: 'herdr_send',
    description:
      'Send a follow-up prompt, user clarification answer, or Reviewer Must-Fix rework brief into a live Herdr agent session.',
    parameters: Type.Object(
      {
        sessionName: Type.String({ minLength: 1 }),
        text: Type.String({ minLength: 1 }),
        wait: Type.Optional(Type.Boolean()),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
      },
      { additionalProperties: false },
    ),
    replay: 'unsafe',
    async execute(rawArgs) {
      if (!ownedHerdrController) {
        throw new Error('TaskHerdrSessionController is not configured');
      }
      const args = rawArgs as {
        sessionName: string;
        text: string;
        wait?: boolean;
        timeoutMs?: number;
      };
      const snapshot = await ownedHerdrController.sendToSession(args.sessionName, args.text, {
        wait: args.wait ?? true,
        timeoutMs: args.timeoutMs,
        signal: abortController.signal,
      });

      await assertLockedSpecUnchanged({
        specWorktreePath: options.specWorktreePath,
        changeSlug: options.taskState.slug,
        projectId: options.projectConfig.id,
        baseBranch: options.projectConfig.baseBranch,
        approvedGate1CommitSha,
        sandboxStage,
        worktreePort: options.worktreePort,
      });

      const transcript = await ownedHerdrController.readSession(args.sessionName, {
        lines: 120,
        signal: abortController.signal,
      });
      return {
        output: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                sessionName: args.sessionName,
                status: snapshot.status,
                transcript,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  });

  const herdrWaitTool = defineTool({
    name: 'herdr_wait',
    description:
      'Wait for a Herdr agent session to reach a settled state (idle, done, or blocked).',
    parameters: Type.Object(
      {
        sessionName: Type.String({ minLength: 1 }),
        until: Type.Optional(
          Type.Array(
            Type.Union([
              Type.Literal('idle'),
              Type.Literal('working'),
              Type.Literal('blocked'),
              Type.Literal('done'),
            ]),
          ),
        ),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
      },
      { additionalProperties: false },
    ),
    replay: 'unsafe',
    async execute(rawArgs) {
      if (!ownedHerdrController) {
        throw new Error('TaskHerdrSessionController is not configured');
      }
      const args = rawArgs as {
        sessionName: string;
        until?: readonly HerdrAgentStatus[];
        timeoutMs?: number;
      };
      const snapshot = await ownedHerdrController.waitSession(args.sessionName, {
        until: args.until,
        timeoutMs: args.timeoutMs,
        signal: abortController.signal,
      });
      return {
        output: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }],
      };
    },
  });

  const herdrReadTool = defineTool({
    name: 'herdr_read',
    description: 'Read recent unwrapped terminal output from a Herdr agent session.',
    parameters: Type.Object(
      {
        sessionName: Type.String({ minLength: 1 }),
        lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        source: Type.Optional(
          Type.Union([
            Type.Literal('visible'),
            Type.Literal('recent'),
            Type.Literal('recent-unwrapped'),
            Type.Literal('detection'),
          ]),
        ),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(rawArgs) {
      if (!ownedHerdrController) {
        throw new Error('TaskHerdrSessionController is not configured');
      }
      const args = rawArgs as {
        sessionName: string;
        lines?: number;
        source?: 'visible' | 'recent' | 'recent-unwrapped' | 'detection';
      };
      const text = await ownedHerdrController.readSession(args.sessionName, {
        lines: args.lines ?? 120,
        source: args.source ?? 'recent-unwrapped',
        signal: abortController.signal,
      });
      return {
        output: [{ type: 'text', text }],
      };
    },
  });

  const herdrCloseTool = defineTool({
    name: 'herdr_close',
    description: 'Close a finished Herdr agent workspace/pane.',
    parameters: Type.Object(
      {
        sessionName: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    replay: 'unsafe',
    async execute(rawArgs) {
      if (!ownedHerdrController) {
        throw new Error('TaskHerdrSessionController is not configured');
      }
      const { sessionName } = rawArgs as { sessionName: string };
      await ownedHerdrController.closeSession(sessionName);
      return {
        output: [{ type: 'text', text: `Closed Herdr session "${sessionName}".` }],
      };
    },
  });

  const completeExecutionTool = defineTool({
    name: 'complete_execution',
    description:
      'Submit the structured final verification outcome from fresh-session Reviewer and finish Execution Subagent.',
    parameters: CompleteExecutionPayloadSchema,
    replay: 'safe',
    async execute(rawArgs) {
      if (!Value.Check(CompleteExecutionPayloadSchema, rawArgs)) {
        const errs = [...Value.Errors(CompleteExecutionPayloadSchema, rawArgs)]
          .map((e) => `${e.instancePath || '/'}: ${e.message}`)
          .join('; ');
        throw new AgentRuntimeError(
          'INVALID_AUDIT_VERDICT',
          `Invalid complete_execution payload: ${errs}`,
        );
      }
      capturedCompletion = rawArgs;
      await emitProgressAndHeartbeat(
        rawArgs.status === 'ready_for_gate_2' ? 'outcome_review' : 'blocked',
        rawArgs.status === 'ready_for_gate_2'
          ? `Verification passed on round ${rawArgs.roundsUsed}/${maxReworkRounds}; ready for Gate-2 pre-review`
          : (rawArgs.errorMessage ??
              `Execution ended with status=${rawArgs.status} (${rawArgs.mustFix.length} Must Fix remaining)`),
        rawArgs.roundsUsed,
      );
      return {
        output: [
          {
            type: 'text',
            text: `Execution Subagent completed with status=${rawArgs.status}.`,
          },
        ],
        control: { terminate: true },
      };
    },
  });

  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: 'specovo-execution-subagent',
      tools: [
        createReadTool(),
        reportProgressTool,
        askBotTool,
        herdrStartSessionTool,
        herdrSendTool,
        herdrWaitTool,
        herdrReadTool,
        herdrCloseTool,
        completeExecutionTool,
      ],
      hooks: [
        hook(ToolTask, {
          beforeTool(call) {
            if (call.name === 'write' || call.name === 'edit') {
              return {
                block: `Tool "${call.name}" is forbidden: Execution Subagent is a non-coding supervisor and must never modify application or Spec files directly.`,
              };
            }
            return undefined;
          },
        }),
      ],
    }),
  );

  const subagentReadableRoots = [
    resolvedWorkflowSkillsDir,
    options.specWorktreePath,
    options.codeWorktreePath,
    '/tmp',
  ].filter((p): p is string => Boolean(p));

  const subagentHarness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models ?? createModels(),
      registry,
      env: ({ cwd }) =>
        new SandboxedDurableExecutionEnv({
          envId: `exec-subagent:${options.projectConfig.id}:${options.taskState.slug}`,
          cwd: cwd ?? options.codeWorktreePath,
          projectId: options.projectConfig.id,
          stage: sandboxStage,
          callerRole: 'subagent_cli',
          changeSlug: options.taskState.slug,
          readableRoots: subagentReadableRoots,
          writableRoots: [],
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          bashExecutor:
            options.bashExecutor ??
            (async () => ({
              exitCode: 1,
              stdout: '',
              stderr: 'Direct bash tool is not enabled on Execution Subagent',
            })),
        }),
    },
    BACKGROUND_CONTEXT,
  );
  subagentHarness.resume();

  const supervisorSystemPrompt = buildExecutionSubagentSystemPrompt({
    changeSlug: options.taskState.slug,
    specWorktreePath: options.specWorktreePath,
    codeWorktreePath: options.codeWorktreePath,
    ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
    ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
    ...(resolvedWorkflowSkillsDir
      ? { workflowSkillsDirPath: resolvedWorkflowSkillsDir }
      : {}),
    ...(options.archivedChangeRelativePath
      ? { archivedChangeRelativePath: options.archivedChangeRelativePath }
      : {}),
    coderPresetKey: slots.coder.presetKey,
    reviewerPresetKey: slots.reviewer.presetKey,
    maxReworkRounds,
  });

  const subagentConversation: Conversation = await subagentHarness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      agent: {
        model: resolvedSubagentModel,
        cwd: options.codeWorktreePath,
        maxTurns: Math.max(24, maxReworkRounds * 10),
        instructions: supervisorSystemPrompt,
      },
    },
    BACKGROUND_CONTEXT,
  );

  let harnessClosed = false;

  const deliverBotReply = async (input: {
    readonly replyText: string;
    readonly answeredBy: string;
    readonly questionId?: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean> => {
    if (input.updatedSpecCommitSha) {
      approvedGate1CommitSha = input.updatedSpecCommitSha;
    }
    const pending = activePendingQuestion;
    if (
      !pending ||
      !pending.toolTaskId ||
      (input.questionId && input.questionId !== pending.questionId)
    ) {
      return false;
    }
    const res = await subagentHarness.signal(
      pending.toolTaskId,
      SubagentReplySignal,
      pending.questionId,
      {
        questionId: pending.questionId,
        replyText: input.replyText,
        answeredBy: input.answeredBy,
      },
      BACKGROUND_CONTEXT,
    );
    return res === 'delivered' || res === 'duplicate';
  };

  const steerSubagent = async (input: {
    readonly guidance: string;
    readonly steeredBy: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean> => {
    if (!running || harnessClosed) {
      return false;
    }
    if (input.updatedSpecCommitSha) {
      approvedGate1CommitSha = input.updatedSpecCommitSha;
    }
    if (!shouldUseHerdrSupervisor) {
      pendingSteeredGuidance.push(
        `[Live Steering Guidance from ${input.steeredBy}]: ${input.guidance}`,
      );
      return true;
    }
    try {
      await subagentConversation.submit(
        {
          type: 'input',
          content: `[Live Steering Guidance from ${input.steeredBy}]: ${input.guidance}`,
          whenBusy: 'steer',
        },
        BACKGROUND_CONTEXT,
      );
      return true;
    } catch {
      return false;
    }
  };

  const cancel = async (): Promise<void> => {
    activePendingQuestion = undefined;
    if (!harnessClosed) {
      try {
        await subagentConversation.abort(BACKGROUND_CONTEXT, { background: true });
      } catch {
        // Ignore if harness raced to close concurrently.
      }
    }
    if (!abortController.signal.aborted) {
      abortController.abort(new AgentRuntimeError('SUBAGENT_CANCELLED', 'Subagent cancelled'));
    }
    if (ownedHerdrController && !options.herdrController) {
      await ownedHerdrController.dispose().catch(() => undefined);
    }
  };

  const runSupervisorLlmLoop = async (): Promise<SpecApplyExecutionResult> => {
    if (!resolvedSubagentModel) {
      throw new AgentRuntimeError(
        'INVALID_IDENTIFIER',
        'Execution Subagent requires an orchestrator/subagent model configuration',
      );
    }
    const runCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);
    const activeChangeRelDir =
      options.archivedChangeRelativePath ?? `changes/${options.taskState.slug}`;
    const kickoffPrompt = [
      `Supervise spec-apply for approved change \`${options.taskState.slug}\` (max rework rounds: ${maxReworkRounds}).`,
      `- Spec worktree: \`${options.specWorktreePath}\` (\`${activeChangeRelDir}/tasks.md\`)`,
      `- Code worktree: \`${options.codeWorktreePath}\``,
      `- Coder preset: \`${slots.coder.presetKey}\` (${slots.coder.preset.engine})`,
      `- Reviewer preset: \`${slots.reviewer.presetKey}\` (${slots.reviewer.preset.engine}) — MUST launch in a fresh blank Herdr session every verification round.`,
      ...(options.gate2BugfixRemark
        ? [
            `- Gate-2 revision feedback (re-read active Spec delta in ${activeChangeRelDir}/ before editing code): ${options.gate2BugfixRemark}`,
          ]
        : []),
      ...(options.retryGuidance
        ? [`- Supplemental thread & live steering guidance: ${options.retryGuidance}`]
        : []),
      'Drive Coder via `herdr_start_session`, relay any out-of-Spec Coder blocker via `ask_bot` -> `herdr_send`, verify in a fresh `Reviewer` session, rework any run-proven `Must Fix` defects up to `maxReworkRounds`, and finish via `complete_execution`.',
    ].join('\n');

    const submission = await subagentConversation.submit(
      {
        type: 'input',
        content: kickoffPrompt,
      },
      runCtx,
    );
    const settled = await submission.wait(runCtx);

    if (
      abortController.signal.aborted ||
      (settled.status === 'unanswered' && settled.reason === 'aborted')
    ) {
      throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Execution Subagent was cancelled');
    }

    await assertLockedSpecUnchanged({
      specWorktreePath: options.specWorktreePath,
      changeSlug: options.taskState.slug,
      projectId: options.projectConfig.id,
      baseBranch: options.projectConfig.baseBranch,
      approvedGate1CommitSha,
      sandboxStage,
      worktreePort: options.worktreePort,
    });

    if (!capturedCompletion) {
      return {
        status: 'blocked_error',
        subagentConversationId: String(subagentConversation.id),
        roundsUsed: currentRound,
        slots,
        cliInvocations,
        errorMessage: `Execution Subagent finished without calling complete_execution (status=${settled.status})`,
      };
    }

    const reviewerReport = buildReportFromCompletePayload(
      capturedCompletion,
      slots.reviewer.presetKey,
      slots.reviewer.preset.engine,
      latestReviewerSessionId,
    );

    return {
      status: capturedCompletion.status,
      subagentConversationId: String(subagentConversation.id),
      roundsUsed: capturedCompletion.roundsUsed,
      slots,
      reviewerReport,
      cliInvocations,
      ...(capturedCompletion.errorMessage
        ? { errorMessage: capturedCompletion.errorMessage }
        : {}),
    };
  };

  const runSimulatedBashSlotLoop = async (): Promise<SpecApplyExecutionResult> => {
    assert.ok(options.bashExecutor, 'bashExecutor is required in simulated slot mode');
    const usedSessionIds = new Set<string>();
    let priorMustFix: readonly ReviewerFinding[] = [];
    let latestReviewerReport: ReviewerRunReport | undefined;
    let effectiveMaxRounds = maxReworkRounds;
    let activeSteerGuidance: string | undefined;

    for (let round = 1; round <= effectiveMaxRounds; round += 1) {
      if (abortController.signal.aborted) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Execution Subagent was cancelled');
      }

      let lastCoderSessionId = '';
      let isFollowupSteerPassInRound = false;
      do {
        if (abortController.signal.aborted) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Execution Subagent was cancelled');
        }

        if (pendingSteeredGuidance.length > 0) {
          activeSteerGuidance = pendingSteeredGuidance.splice(0).join('\n');
        } else if (round > 1 || isFollowupSteerPassInRound) {
          activeSteerGuidance = undefined;
        }

        await subagentConversation.submit(
          {
            type: 'write',
            entry: {
              kind: 'specovo.spec-apply.round',
              data: { round, slot: 'coder', preset: slots.coder.presetKey },
            },
          },
          BACKGROUND_CONTEXT,
        );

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

        const coderInvocation: BuiltExternalCliInvocation = buildExternalCliInvocation({
          resolvedSlot: slots.coder,
          prompt: coderPrompt,
          codeWorktreePath: options.codeWorktreePath,
          specWorktreePath: options.specWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
          changeSlug: options.taskState.slug,
          specovoHome: options.specovoHome,
          projectId: options.projectConfig.id,
          sessionId: coderSessionId,
        });

        await emitProgressAndHeartbeat(
          'coding',
          isFollowupSteerPassInRound
            ? `Applying live Bot-steered guidance via Coder CLI (${slots.coder.presetKey})`
            : round === 1
              ? `Running Coder CLI (${slots.coder.presetKey})`
              : `Auto-rework round ${round}/${maxReworkRounds}: running Coder CLI (${slots.coder.presetKey})`,
          round,
        );

        const coderExecResult = await options.bashExecutor({
          command: coderInvocation.command,
          cwd: coderInvocation.cwd,
          stage: sandboxStage,
          callerRole: 'subagent_cli',
          projectId: options.projectConfig.id,
          changeSlug: options.taskState.slug,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          env: coderInvocation.env,
          timeoutMs: slots.coder.preset.timeoutMs,
          signal: abortController.signal,
        });

        if (abortController.signal.aborted || coderExecResult.cancelled) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Execution Subagent was cancelled');
        }

        cliInvocations.push({
          round,
          slot: 'coder',
          presetKey: coderInvocation.presetKey,
          engine: coderInvocation.engine,
          sessionId: coderInvocation.sessionId,
          command: coderInvocation.command,
          argv: coderInvocation.argv,
          exitCode: coderExecResult.exitCode,
        });

        await assertLockedSpecUnchanged({
          specWorktreePath: options.specWorktreePath,
          changeSlug: options.taskState.slug,
          projectId: options.projectConfig.id,
          baseBranch: options.projectConfig.baseBranch,
          approvedGate1CommitSha,
          sandboxStage,
          preSyncGuard: coderExecResult.preSyncGuard,
          worktreePort: options.worktreePort,
        });

        if (coderExecResult.exitCode !== 0) {
          await emitProgressAndHeartbeat(
            'blocked',
            `Coder CLI (${slots.coder.presetKey}) failed with exit code ${coderExecResult.exitCode}`,
            round,
          );
          return {
            status: 'blocked_error',
            subagentConversationId: String(subagentConversation.id),
            roundsUsed: round,
            slots,
            cliInvocations,
            errorMessage:
              coderExecResult.stderr.trim() ||
              `Coder CLI exited with code ${coderExecResult.exitCode}`,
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

      await subagentConversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'specovo.spec-apply.round',
            data: {
              round,
              slot: 'reviewer',
              preset: slots.reviewer.presetKey,
              freshSessionId: reviewerSessionId,
            },
          },
        },
        BACKGROUND_CONTEXT,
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

      const reviewerInvocation = buildExternalCliInvocation({
        resolvedSlot: slots.reviewer,
        prompt: reviewerPrompt,
        codeWorktreePath: options.codeWorktreePath,
        specWorktreePath: options.specWorktreePath,
        ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
        ...(resolvedSkillsDir ? { skillsDirPath: resolvedSkillsDir } : {}),
        changeSlug: options.taskState.slug,
        specovoHome: options.specovoHome,
        projectId: options.projectConfig.id,
        sessionId: reviewerSessionId,
      });

      await emitProgressAndHeartbeat(
        'verifying',
        `Running fresh-session Reviewer CLI (${slots.reviewer.presetKey}) [round ${round}/${maxReworkRounds}]`,
        round,
      );

      const reviewerExecResult = await options.bashExecutor({
        command: reviewerInvocation.command,
        cwd: reviewerInvocation.cwd,
        stage: sandboxStage,
        callerRole: 'subagent_cli',
        projectId: options.projectConfig.id,
        changeSlug: options.taskState.slug,
        specWorktreePath: options.specWorktreePath,
        codeWorktreePath: options.codeWorktreePath,
        env: reviewerInvocation.env,
        timeoutMs: slots.reviewer.preset.timeoutMs,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted || reviewerExecResult.cancelled) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Execution Subagent was cancelled');
      }

      cliInvocations.push({
        round,
        slot: 'reviewer',
        presetKey: reviewerInvocation.presetKey,
        engine: reviewerInvocation.engine,
        sessionId: reviewerInvocation.sessionId,
        command: reviewerInvocation.command,
        argv: reviewerInvocation.argv,
        exitCode: reviewerExecResult.exitCode,
      });

      await assertLockedSpecUnchanged({
        specWorktreePath: options.specWorktreePath,
        changeSlug: options.taskState.slug,
        projectId: options.projectConfig.id,
        baseBranch: options.projectConfig.baseBranch,
        approvedGate1CommitSha,
        sandboxStage,
        preSyncGuard: reviewerExecResult.preSyncGuard,
        worktreePort: options.worktreePort,
      });

      const combinedReviewerOut = [reviewerExecResult.stdout, reviewerExecResult.stderr]
        .filter((part) => part.trim().length > 0)
        .join('\n');

      latestReviewerReport = parseReviewerCliOutput({
        rawOutput: combinedReviewerOut,
        exitCode: reviewerExecResult.exitCode,
        sessionId: reviewerInvocation.sessionId,
        presetKey: reviewerInvocation.presetKey,
        engine: reviewerInvocation.engine,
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
          subagentConversationId: String(subagentConversation.id),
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
      subagentConversationId: String(subagentConversation.id),
      roundsUsed: maxReworkRounds,
      slots,
      reviewerReport: latestReviewerReport,
      cliInvocations,
    };
  };

  const runLoop = async (): Promise<SpecApplyExecutionResult> => {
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
      return shouldUseHerdrSupervisor
        ? await runSupervisorLlmLoop()
        : await runSimulatedBashSlotLoop();
    } finally {
      running = false;
      harnessClosed = true;
      activePendingQuestion = undefined;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
      }
      if (ownedHerdrController && !options.herdrController) {
        await ownedHerdrController.dispose().catch(() => undefined);
      }
      await subagentHarness.close(BACKGROUND_CONTEXT);
    }
  };

  const resultPromise = runLoop();

  return {
    subagentConversationId: String(subagentConversation.id),
    changeSlug: options.taskState.slug,
    isRunning: () => running,
    latestHeartbeat: () => lastHeartbeat,
    pendingQuestion: () => activePendingQuestion,
    deliverBotReply,
    steerSubagent,
    cancel,
    result: resultPromise,
  };
}

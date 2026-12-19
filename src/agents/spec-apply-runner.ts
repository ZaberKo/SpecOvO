import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai';
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import { buildCoderCliPrompt, buildReviewerCliPrompt } from './prompts.js';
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
  type Gate2RejectionKind,
  type GlobalAgentConfig,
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
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort?: WorktreeLifecyclePort;
  readonly models?: Models;
  readonly subagentModel?: ModelRef;
  readonly maxReworkRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly onHeartbeat?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly gate2BugfixRemark?: string;
  readonly retryGuidance?: string;
  readonly now?: () => number;
}

interface SpecFileSnapshot {
  readonly files: Map<string, string>;
}

async function walkDirectoryFiles(rootDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const children = await walkDirectoryFiles(fullPath);
      results.push(...children);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function sha256Text(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Captures SHA-256 digests of every locked file under `<specWorktreePath>/spec/`,
 * excluding ONLY `<specWorktreePath>/spec/changes/<changeSlug>/tasks.md` (which
 * `Coder` updates with `- [x]` task checkpoints during `post_gate_1`).
 */
async function captureLockedSpecSnapshot(
  specWorktreePath: string,
  changeSlug: string,
): Promise<SpecFileSnapshot> {
  const specRoot = path.join(path.resolve(specWorktreePath), 'spec');
  const allowedEditableTasksFile = path.join(specRoot, 'changes', changeSlug, 'tasks.md');
  const allFiles = await walkDirectoryFiles(specRoot);
  const digestMap = new Map<string, string>();

  for (const filePath of allFiles) {
    if (path.resolve(filePath) === path.resolve(allowedEditableTasksFile)) {
      continue;
    }
    const rel = path.relative(specRoot, filePath);
    const bytes = await fs.readFile(filePath);
    digestMap.set(rel, sha256Text(bytes));
  }

  return { files: digestMap };
}

async function assertLockedSpecUnchanged(
  before: SpecFileSnapshot,
  specWorktreePath: string,
  changeSlug: string,
  projectId: string,
  worktreePort?: WorktreeLifecyclePort,
): Promise<void> {
  if (worktreePort?.verifyBaselineSpecImmutable) {
    const guard = await worktreePort.verifyBaselineSpecImmutable(
      projectId,
      changeSlug,
      specWorktreePath,
    );
    if (!guard.clean) {
      throw new AgentRuntimeError(
        'SPEC_LOCK_VIOLATION',
        `Post-Gate-1 baseline Spec lock violated on paths: ${guard.violatedPaths.join(', ')}`,
      );
    }
  }

  const after = await captureLockedSpecSnapshot(specWorktreePath, changeSlug);
  const mutated: string[] = [];

  for (const [relPath, beforeHash] of before.files.entries()) {
    const afterHash = after.files.get(relPath);
    if (afterHash !== beforeHash) {
      mutated.push(`spec/${relPath}`);
    }
  }
  for (const relPath of after.files.keys()) {
    if (!before.files.has(relPath)) {
      mutated.push(`spec/${relPath}`);
    }
  }

  if (mutated.length > 0) {
    throw new AgentRuntimeError(
      'SPEC_LOCK_VIOLATION',
      `Post-Gate-1 Spec/CONSTITUTION.md lock violated; unauthorized modifications in Spec worktree: ${mutated.sort().join(', ')}`,
    );
  }
}

/**
 * Parses `Reviewer` CLI stdout into a structured `ReviewerRunReport`,
 * supporting fenced JSON blocks as well as structured markdown bullet headings.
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

  const fencedJsonMatch = /```json\s*([\s\S]*?)```/i.exec(rawOutput);
  const candidateJson = fencedJsonMatch
    ? fencedJsonMatch[1]!.trim()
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

  if (!parsedJson) {
    for (const rawLine of rawOutput.split('\n')) {
      const line = rawLine.trim();
      const mustFixMatch = /^(?:[-*]\s*)?\[?Must Fix\]?:\s*(.+)$/i.exec(line);
      if (mustFixMatch && !/^none\b|^0\b/i.test(mustFixMatch[1]!.trim())) {
        mustFix.push({
          severity: 'must_fix',
          section: 'spec_and_ledger',
          summary: mustFixMatch[1]!.trim(),
        });
        continue;
      }
      const notVerifiedMatch = /^(?:[-*]\s*)?Not verified(?:\s*\(([^)]+)\))?:?\s*(.*)$/i.exec(
        line,
      );
      if (notVerifiedMatch) {
        const detail = [notVerifiedMatch[1], notVerifiedMatch[2]]
          .filter((part): part is string => Boolean(part && part.trim().length > 0))
          .join(': ')
          .trim();
        if (detail.length > 0) {
          notVerifiedBoundaries.push(detail);
        }
        continue;
      }
      const implicitMatch = /^(?:[-*]\s*)?Implicit Decision:\s*(.+)$/i.exec(line);
      if (implicitMatch) {
        const text = implicitMatch[1]!.trim();
        implicitDecisions.push({ headline: text, rationale: text });
      }
    }
  }

  if (exitCode !== 0 && mustFix.length === 0) {
    mustFix.push({
      severity: 'must_fix',
      section: 'spec_and_ledger',
      summary: `Reviewer CLI exited with non-zero code ${exitCode}`,
    });
  }

  return {
    sessionId,
    presetKey,
    engine,
    round,
    passed: exitCode === 0 && mustFix.length === 0,
    mustFix,
    notes,
    notVerifiedBoundaries,
    implicitDecisions,
    ...(scenarioProofs.length > 0 ? { scenarioProofs } : {}),
    ...(blastRadius ? { blastRadius } : {}),
    rawOutput,
  };
}

/**
 * Launches a post-Gate-1 `spec-apply` execution `Subagent` (backed by an isolated
 * ephemeral `@earendil-works/pi-durable` `Subagent` session) that invokes `Coder`
 * and fresh-session `Reviewer` CLIs directly via `bwrap`-wrapped `bash`, runs a
 * bounded `Must Fix` auto-rework loop (default max 3 rounds) with silent heartbeats,
 * and enforces the zero-bypass post-Gate-1 `Spec`/`CONSTITUTION.md` lock.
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

  // Open an isolated stateless pi-durable Subagent Harness & Conversation so
  // mid-flight cancellation cleanly aborts the Subagent via pi-durable.
  const registry = createRegistry();
  const noopMarkerTool = defineTool({
    name: 'record_checkpoint',
    description: 'Internal durable checkpoint marker for spec-apply Subagent.',
    parameters: Type.Object({ phase: Type.String() }),
    replay: 'safe',
    async execute(args) {
      return { output: [{ type: 'text', text: String((args as { phase: string }).phase) }] };
    },
  });
  registry.install(
    defineExtension({
      name: 'specovo-spec-apply-subagent',
      tools: [noopMarkerTool],
    }),
  );

  const subagentHarness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models ?? createModels(),
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  const subagentConversation: Conversation = await subagentHarness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      agent: {
        model: options.subagentModel,
        cwd: options.codeWorktreePath,
        instructions: `Stateless spec-apply execution Subagent for change ${options.taskState.slug}.`,
      },
    },
    BACKGROUND_CONTEXT,
  );

  const abortController = new AbortController();
  const startedAt = nowFn();
  let running = true;
  let currentStage: ProgressHeartbeatEvent['stage'] = 'coding';
  let currentAction = 'Initializing spec-apply execution';
  let currentRound = 1;
  let lastHeartbeat: ProgressHeartbeatEvent | undefined;

  const emitHeartbeat = async (
    stage: ProgressHeartbeatEvent['stage'],
    action: string,
    reworkRound?: number,
  ): Promise<void> => {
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
    await options.onHeartbeat?.(event);
  };

  let harnessClosed = false;

  const cancel = async (): Promise<void> => {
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
  };

  const runLoop = async (): Promise<SpecApplyExecutionResult> => {
    const cliInvocations: RecordedCliInvocation[] = [];
    const usedSessionIds = new Set<string>();
    let resolvedArtifactsDir = options.artifactsDirPath
      ? path.resolve(options.artifactsDirPath)
      : undefined;
    if (!resolvedArtifactsDir && options.specovoHome) {
      const safeProj = assertSafeSegment(options.projectConfig.id, 'projectId');
      const safeSlug = assertSafeSegment(options.taskState.slug, 'changeSlug');
      const worktreesRoot = path.join(
        path.resolve(options.specovoHome),
        'projects',
        safeProj,
        'worktrees',
      );
      resolvedArtifactsDir = assertWithinDirectoryBoundary(
        worktreesRoot,
        path.join(worktreesRoot, safeSlug, 'artifacts'),
      );
    }
    if (resolvedArtifactsDir) {
      await fs.mkdir(resolvedArtifactsDir, { recursive: true });
    }
    const lockedSpecSnapshot = await captureLockedSpecSnapshot(
      options.specWorktreePath,
      options.taskState.slug,
    );

    const heartbeatTimer =
      heartbeatIntervalMs > 0
        ? setInterval(() => {
            if (running && !abortController.signal.aborted) {
              void emitHeartbeat(currentStage, currentAction, currentRound);
            }
          }, heartbeatIntervalMs)
        : undefined;
    heartbeatTimer?.unref?.();

    try {
      let priorMustFix: readonly ReviewerFinding[] = [];
      let latestReviewerReport: ReviewerRunReport | undefined;

      for (let round = 1; round <= maxReworkRounds; round += 1) {
        if (abortController.signal.aborted) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'spec-apply Subagent was cancelled');
        }

        // Record durable write entry on the pi-durable Subagent transcript.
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

        const coderPrompt = buildCoderCliPrompt({
          changeSlug: options.taskState.slug,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          reworkRound: round,
          priorMustFix,
          gate2BugfixRemark: round === 1 ? options.gate2BugfixRemark : undefined,
          retryGuidance: round === 1 ? options.retryGuidance : undefined,
        });

        const coderSessionId = crypto.randomUUID();
        usedSessionIds.add(coderSessionId);

        const coderInvocation: BuiltExternalCliInvocation = buildExternalCliInvocation({
          resolvedSlot: slots.coder,
          prompt: coderPrompt,
          codeWorktreePath: options.codeWorktreePath,
          specWorktreePath: options.specWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          changeSlug: options.taskState.slug,
          specovoHome: options.specovoHome,
          projectId: options.projectConfig.id,
          sessionId: coderSessionId,
        });

        await emitHeartbeat(
          'coding',
          round === 1
            ? `Running Coder CLI (${slots.coder.presetKey})`
            : `Auto-rework round ${round}/${maxReworkRounds}: running Coder CLI (${slots.coder.presetKey})`,
          round,
        );

        const coderExecResult = await options.bashExecutor({
          command: coderInvocation.command,
          cwd: coderInvocation.cwd,
          stage: 'post_gate_1',
          projectId: options.projectConfig.id,
          changeSlug: options.taskState.slug,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          env: coderInvocation.env,
          timeoutMs: slots.coder.preset.timeoutMs,
          signal: abortController.signal,
        });

        if (abortController.signal.aborted || coderExecResult.cancelled) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'spec-apply Subagent was cancelled');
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

        await assertLockedSpecUnchanged(
          lockedSpecSnapshot,
          options.specWorktreePath,
          options.taskState.slug,
          options.projectConfig.id,
          options.worktreePort,
        );

        if (coderExecResult.exitCode !== 0) {
          await emitHeartbeat(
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

        // Launch a brand-new blank CLI session for Reviewer (even when coder & reviewer share a preset).
        let reviewerSessionId = crypto.randomUUID();
        while (usedSessionIds.has(reviewerSessionId)) {
          reviewerSessionId = crypto.randomUUID();
        }
        usedSessionIds.add(reviewerSessionId);
        assert.notEqual(
          reviewerSessionId,
          coderSessionId,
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
          round,
        });

        const reviewerInvocation = buildExternalCliInvocation({
          resolvedSlot: slots.reviewer,
          prompt: reviewerPrompt,
          codeWorktreePath: options.codeWorktreePath,
          specWorktreePath: options.specWorktreePath,
          ...(resolvedArtifactsDir ? { artifactsDirPath: resolvedArtifactsDir } : {}),
          changeSlug: options.taskState.slug,
          specovoHome: options.specovoHome,
          projectId: options.projectConfig.id,
          sessionId: reviewerSessionId,
        });

        await emitHeartbeat(
          'verifying',
          `Running fresh-session Reviewer CLI (${slots.reviewer.presetKey}) [round ${round}/${maxReworkRounds}]`,
          round,
        );

        const reviewerExecResult = await options.bashExecutor({
          command: reviewerInvocation.command,
          cwd: reviewerInvocation.cwd,
          stage: 'post_gate_1',
          projectId: options.projectConfig.id,
          changeSlug: options.taskState.slug,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          env: reviewerInvocation.env,
          timeoutMs: slots.reviewer.preset.timeoutMs,
          signal: abortController.signal,
        });

        if (abortController.signal.aborted || reviewerExecResult.cancelled) {
          throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'spec-apply Subagent was cancelled');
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

        await assertLockedSpecUnchanged(
          lockedSpecSnapshot,
          options.specWorktreePath,
          options.taskState.slug,
          options.projectConfig.id,
          options.worktreePort,
        );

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

        if (latestReviewerReport.passed && latestReviewerReport.mustFix.length === 0) {
          await emitHeartbeat(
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

      await emitHeartbeat(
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
    } finally {
      running = false;
      harnessClosed = true;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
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
    cancel,
    result: resultPromise,
  };
}

export interface Gate2RejectionRoutingInput {
  readonly projectConfig: ProjectAgentConfig;
  readonly taskState: TaskAgentState;
  readonly maintainerId: string;
  readonly rejectionRemark: string;
  readonly explicitKind?: Gate2RejectionKind;
  readonly worktreePort: WorktreeLifecyclePort;
}

export interface Gate2RejectionRoutingDecision {
  readonly kind: Gate2RejectionKind;
  readonly action: 'incremental_code_bugfix' | 'rollback_to_gate_1';
  readonly rolledBackCodeWorktree: boolean;
  readonly autoPromotedToConstitution: false;
  readonly explicitlyMentionsGlobalRule: boolean;
  readonly nextStage: 'coding' | 'intake';
}

const REQUIREMENT_OR_CONSTITUTION_CHANGE_PATTERN =
  /\b(change\s+(?:the\s+)?(?:requirement|spec|pagination|api|contract|schema|behavior|rule|workflow)|instead\s+of|switch\s+(?:from|to)|replace\s+.+\s+with|add\s+(?:a\s+)?(?:new\s+)?(?:feature|column|field|endpoint|capability|dependency|rule)|remove\s+(?:the\s+)?(?:feature|endpoint|capability)|constitution\.md|overview\.md|global\s+update)\b/i;

/**
 * Classifies a Gate-2 rejection without ever heuristically auto-promoting
 * feedback into `CONSTITUTION.md`. Implementation bugs keep `Spec` locked and
 * run incremental `Coder` + `Reviewer` fixes on `Code worktree`; requirement or
 * `CONSTITUTION.md` rule changes roll back `Code worktree` and route back through Gate 1.
 */
export function classifyGate2RejectionRemark(remark: string): {
  kind: Gate2RejectionKind;
  explicitlyMentionsGlobalRule: boolean;
} {
  const explicitlyMentionsGlobalRule = /\b(constitution\.md|overview\.md|global\s+updates?)\b/i.test(
    remark,
  );
  if (explicitlyMentionsGlobalRule || REQUIREMENT_OR_CONSTITUTION_CHANGE_PATTERN.test(remark)) {
    return {
      kind: 'requirement_or_constitution_change',
      explicitlyMentionsGlobalRule,
    };
  }
  return {
    kind: 'implementation_bug',
    explicitlyMentionsGlobalRule: false,
  };
}

export async function routeGate2Rejection(
  input: Gate2RejectionRoutingInput,
): Promise<Gate2RejectionRoutingDecision> {
  if (!input.projectConfig.maintainers.includes(input.maintainerId)) {
    throw new AgentRuntimeError(
      'UNAUTHORIZED_ROLE',
      `Operator "${input.maintainerId}" is not an authorized Project Maintainer`,
    );
  }

  const analyzed = classifyGate2RejectionRemark(input.rejectionRemark);
  const effectiveKind = input.explicitKind ?? analyzed.kind;

  if (effectiveKind === 'requirement_or_constitution_change') {
    await input.worktreePort.rollbackCodeWorktree(
      input.projectConfig.id,
      input.taskState.slug,
    );
    return {
      kind: 'requirement_or_constitution_change',
      action: 'rollback_to_gate_1',
      rolledBackCodeWorktree: true,
      autoPromotedToConstitution: false,
      explicitlyMentionsGlobalRule: analyzed.explicitlyMentionsGlobalRule,
      nextStage: 'intake',
    };
  }

  return {
    kind: 'implementation_bug',
    action: 'incremental_code_bugfix',
    rolledBackCodeWorktree: false,
    autoPromotedToConstitution: false,
    explicitlyMentionsGlobalRule: false,
    nextStage: 'coding',
  };
}

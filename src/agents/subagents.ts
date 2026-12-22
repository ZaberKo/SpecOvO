import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  MemoryStorage,
  ToolTask,
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  hook,
  type Conversation,
  type HarnessSettings,
  type ModelRef,
  type TaskId,
} from '@earendil-works/pi-durable';
import { createReadTool } from '@earendil-works/pi-durable/tools';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  checkLockedCommitSpecImmutability,
  isGitRepository,
} from '../execution/index.js';
import {
  SUBAGENT_VISIBLE_SKILL_NAMES,
  emitCuratedSkillsSync,
} from '../storage/curated-skills.js';
import {
  SandboxedDurableExecutionEnv,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { buildGenericSubagentSystemPrompt } from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  AgentRuntimeError,
  PreApprovalAuditVerdictSchema,
  validatePreApprovalAuditVerdict,
  type AuditChecklistItem,
  type AuditGateKind,
  type CodingImplicitDecision,
  type DurableConversationRef,
  type OrchestratorThinkingLevel,
  type PostGate1SpecDeltaItem,
  type PreApprovalAuditVerdict,
  type PreSyncSpecGuardReport,
  type ProgressHeartbeatEvent,
  type ResolvedDevelopmentRoles,
  type ReviewerRunReport,
  type SandboxCeilingStage,
  type SandboxedBashExecutor,
  type WorkflowCompactionSettings,
  type WorktreeLifecyclePort,
} from './types.js';

const emittedHomesCache = new Set<string>();
const SUBAGENT_ALLOWED_SKILL_SET: ReadonlySet<string> = new Set(SUBAGENT_VISIBLE_SKILL_NAMES);

export interface StagedPlatformSkillDirs {
  readonly workflowSkillsDir: string;
  readonly subagentSkillsDir: string;
  readonly developmentSkillsDir: string;
}

/**
 * Ensures all 3 actor-isolated skill namespaces (`skills/{workflow,subagent,development}/`)
 * are populated under `SPECOVO_HOME` before opening `pi-durable` sessions.
 */
export function ensurePlatformSkillsStaged(specovoHome: string): StagedPlatformSkillDirs {
  const resolvedHome = path.resolve(specovoHome);
  const skillsDir = path.join(resolvedHome, 'skills');
  const workflowSkillsDir = path.join(skillsDir, 'workflow');
  const subagentSkillsDir = path.join(skillsDir, 'subagent');
  const developmentSkillsDir = path.join(skillsDir, 'development');
  const workflowSentinel = path.join(workflowSkillsDir, 'spec-grill', 'SKILL.md');
  const subagentSentinel = path.join(subagentSkillsDir, 'coding-harnesses', 'SKILL.md');
  const developmentSentinel = path.join(developmentSkillsDir, 'live-verify', 'SKILL.md');

  if (
    !emittedHomesCache.has(resolvedHome) ||
    !fsSync.existsSync(workflowSentinel) ||
    !fsSync.existsSync(subagentSentinel) ||
    !fsSync.existsSync(developmentSentinel)
  ) {
    emitCuratedSkillsSync({
      homeDir: resolvedHome,
      skillsDir,
      workflowSkillsDir,
      subagentSkillsDir,
      developmentSkillsDir,
    });
    emittedHomesCache.add(resolvedHome);
  }

  return {
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  };
}

/**
 * Ensures `SPECOVO_HOME/skills/{workflow,subagent,development}/` are populated and
 * returns `workflowSkillsDir`.
 */
export function ensureWorkflowSkillsStaged(specovoHome: string): string {
  return ensurePlatformSkillsStaged(specovoHome).workflowSkillsDir;
}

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

/**
 * Enforces post-Gate-1 `Spec`/`CONSTITUTION.md` immutability by delegating directly
 * to `checkLockedCommitSpecImmutability` in `execution/pre-sync-guard.ts` (restoring
 * any unauthorized drift to `approvedGate1CommitSha` before throwing `SPEC_LOCK_VIOLATION`).
 */
export async function assertLockedSpecUnchanged(params: {
  specWorktreePath: string;
  changeSlug: string;
  projectId: string;
  baseBranch?: string;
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

export interface GenericSubagentOptions {
  readonly projectId: string;
  readonly task: string;
  readonly mode?: 'sync' | 'async';
  readonly readOnly?: boolean;
  readonly label?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
  readonly cwd: string;
  readonly readableRoots: readonly string[];
  readonly bashExecutor: SandboxedBashExecutor;
  readonly specovoHome?: string;
  readonly workflowSkillsDirPath?: string;
  readonly subagentSkillsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly artifactsDirPath?: string;
  readonly changeSlug?: string;
  readonly threadId?: string;
  readonly baseBranch?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly sandboxStage?: SandboxCeilingStage;
  readonly approvedSpecCommitSha?: string;
  readonly worktreePort?: WorktreeLifecyclePort;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly authorConversationId?: DurableConversationRef;
  readonly maxTurns?: number;
  readonly heartbeatIntervalMs?: number;
  readonly onProgressReport?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onHeartbeat?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  readonly onAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly context?: Context;
  readonly now?: () => number;
}

export interface GenericSubagentResult {
  readonly subagentId: string;
  readonly subagentConversationId: string;
  readonly blankInitialTranscriptVerified: boolean;
  readonly answerText: string;
  readonly transcriptEntryCount: number;
  readonly elapsedMs: number;
  readonly label?: string;
  readonly mode: 'sync' | 'async';
  readonly readOnly: boolean;
}

export interface GenericSubagentHandle {
  readonly subagentId: string;
  readonly subagentConversationId: string;
  readonly changeSlug: string;
  readonly label?: string;
  readonly mode: 'sync' | 'async';
  readonly readOnly: boolean;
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
  readonly result: Promise<GenericSubagentResult>;
}

const ReportProgressParametersSchema = Type.Object(
  {
    stage: Type.Optional(
      Type.Union([
        Type.Literal('coding'),
        Type.Literal('verifying'),
        Type.Literal('outcome_review'),
        Type.Literal('blocked'),
      ]),
    ),
    summary: Type.Optional(Type.String({ minLength: 1 })),
    action: Type.Optional(Type.String({ minLength: 1 })),
    round: Type.Optional(Type.Integer({ minimum: 1 })),
    reworkRound: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const AskBotParametersSchema = Type.Object(
  {
    question: Type.String({ minLength: 1 }),
    contextSummary: Type.Optional(Type.String()),
    sessionName: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/**
 * Launches SpecOvO's single generic blank-context `@earendil-works/pi-durable` `Subagent`:
 * - Built-in `read` + unified outer-`bwrap` `bash` (`callerRole: 'subagent_internal'`)
 * - Strictly 2 custom inter-agent tools: `report_progress` and `ask_bot` (`pi-durable` `ToolPark`/`Signal`)
 * - Zero `write`/`edit` tools (`beforeTool` hook also blocks `write` and `edit`)
 * - Scoped 12-skill `createPiSkillsExtension` (`spec-apply`, `spec-verify`, `coding-harnesses`, `herdr`, + 8 `lark-*`)
 * - Optional task-scoped `Herdr` environment (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HC_SOCKET`) in `bash`
 * - Supports live `deliverBotReply` (`ask_bot` wakeup), `steerSubagent` (`whenBusy: 'steer'`), and `cancel()`
 */
export async function startGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentHandle> {
  const mode: 'sync' | 'async' = options.mode ?? 'sync';
  const effectiveReadOnly = options.readOnly ?? (mode !== 'async');
  const effectiveStage: SandboxCeilingStage = effectiveReadOnly
    ? 'read_only'
    : (options.sandboxStage ?? 'post_gate_1');
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? (mode === 'async' ? 30_000 : 0);
  const changeSlug = options.changeSlug ?? 'generic';
  const threadId = options.threadId ?? 'thread';

  const stagedDirs = options.specovoHome ? ensurePlatformSkillsStaged(options.specovoHome) : undefined;
  const resolvedWorkflowSkillsDir = options.workflowSkillsDirPath ?? stagedDirs?.workflowSkillsDir;
  const resolvedSubagentSkillsDir = options.subagentSkillsDirPath ?? stagedDirs?.subagentSkillsDir;
  const resolvedDevelopmentSkillsDir =
    options.developmentSkillsDirPath ?? stagedDirs?.developmentSkillsDir;

  const readableRootsSet = new Set<string>();
  for (const r of [
    ...options.readableRoots,
    options.cwd,
    resolvedWorkflowSkillsDir,
    resolvedSubagentSkillsDir,
    options.specWorktreePath,
    options.codeWorktreePath,
    options.artifactsDirPath,
    '/tmp',
  ]) {
    if (r && r.trim().length > 0) {
      readableRootsSet.add(path.resolve(r));
    }
  }
  const readableRoots = [...readableRootsSet];

  const abortController = new AbortController();
  const onExternalAbort = (): void => {
    if (!abortController.signal.aborted) {
      abortController.abort(options.signal?.reason);
    }
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let running = true;
  let harnessClosed = false;
  let currentStage: ProgressHeartbeatEvent['stage'] = 'coding';
  let currentAction = options.label
    ? `Running generic Subagent (${options.label})`
    : 'Running generic Subagent';
  let currentRound = 1;
  let lastHeartbeat: ProgressHeartbeatEvent | undefined;
  let activePendingQuestion: PendingSubagentQuestion | undefined;
  let approvedSpecCommitSha = options.approvedSpecCommitSha;

  const emitProgressAndHeartbeat = async (
    stage: ProgressHeartbeatEvent['stage'],
    action: string,
    round?: number,
  ): Promise<ProgressHeartbeatEvent> => {
    currentStage = stage;
    currentAction = action;
    if (round !== undefined) {
      currentRound = round;
    }
    const event: ProgressHeartbeatEvent = {
      projectId: options.projectId,
      changeSlug,
      threadId,
      stage,
      action,
      elapsedMs: Math.max(0, nowFn() - startedAt),
      reworkRound: round ?? currentRound,
      timestamp: nowFn(),
    };
    lastHeartbeat = event;
    await options.onProgressReport?.(event);
    await options.onHeartbeat?.(event);
    return event;
  };

  const buildBashEnv = (): Readonly<Record<string, string>> | undefined => {
    const herdrEnv = options.herdrController?.getClientEnv();
    if (!herdrEnv && !options.extraBashEnv) {
      return undefined;
    }
    return {
      ...(herdrEnv ? { HERDR_ENV: '1', ...herdrEnv } : {}),
      ...(options.extraBashEnv ?? {}),
    };
  };

  const unifiedBashTool = createUnifiedBwrapBashTool({
    bashExecutor: options.bashExecutor,
    getExecutionTarget: () => ({
      projectId: options.projectId,
      stage: effectiveStage,
      callerRole: 'subagent_internal',
      cwd: options.cwd,
      changeSlug: options.changeSlug,
      specWorktreePath: options.specWorktreePath,
      codeWorktreePath: options.codeWorktreePath,
      env: buildBashEnv(),
    }),
    onAfterExec: async (execRes) => {
      if (
        !effectiveReadOnly &&
        options.specWorktreePath &&
        options.changeSlug &&
        (effectiveStage === 'post_gate_1' || effectiveStage === 'post_gate_2_sync')
      ) {
        await assertLockedSpecUnchanged({
          specWorktreePath: options.specWorktreePath,
          changeSlug: options.changeSlug,
          projectId: options.projectId,
          baseBranch: options.baseBranch,
          approvedGate1CommitSha: approvedSpecCommitSha,
          sandboxStage: effectiveStage,
          preSyncGuard: execRes.preSyncGuard,
          worktreePort: options.worktreePort,
        });
      }
    },
  });

  const reportProgressTool = defineTool({
    name: 'report_progress',
    description:
      'Report live execution milestone or stage progress to Orchestrator (Bot), which centrally owns thread progress state and refreshes the Feishu progress card.',
    parameters: ReportProgressParametersSchema,
    replay: 'safe',
    async execute(rawArgs) {
      assert.ok(
        Value.Check(ReportProgressParametersSchema, rawArgs),
        'Invalid report_progress arguments',
      );
      const args = rawArgs as Static<typeof ReportProgressParametersSchema>;
      const stage = args.stage ?? currentStage;
      const summary = (args.summary ?? args.action ?? '').trim();
      if (!summary) {
        return {
          output: [{ type: 'text', text: 'report_progress requires a non-empty summary.' }],
          isError: true,
        };
      }
      const round = args.round ?? args.reworkRound;
      const ev = await emitProgressAndHeartbeat(stage, summary, round);
      return {
        output: [
          {
            type: 'text',
            text: `Progress recorded by Orchestrator: [${ev.stage}] ${ev.action} (round ${ev.reworkRound ?? 1}).`,
          },
        ],
      };
    },
  });

  const askBotTool = defineTool({
    name: 'ask_bot',
    description:
      'Relay an out-of-Spec question or blocker to Orchestrator (Bot) in the Feishu thread and park in-place until Orchestrator replies via reply_subagent while Herdr stays alive.',
    parameters: AskBotParametersSchema,
    replay: 'safe',
    async execute(rawArgs, api, toolContext) {
      assert.ok(Value.Check(AskBotParametersSchema, rawArgs), 'Invalid ask_bot arguments');
      const args = rawArgs as Static<typeof AskBotParametersSchema>;
      const checkpoint = api.checkpoint as { questionId: string } | undefined;
      if (!checkpoint) {
        const questionId = crypto.randomUUID();
        const pending: PendingSubagentQuestion = {
          questionId,
          projectId: options.projectId,
          changeSlug,
          threadId,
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
        'Received thread clarification; resuming background Subagent',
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

  const GenericSubagentExtension = defineExtension({
    name: 'specovo-generic-subagent',
    tools: [createReadTool(), unifiedBashTool, reportProgressTool, askBotTool],
    hooks: [
      hook(ToolTask, {
        beforeTool(call) {
          if (call.name === 'write' || call.name === 'edit') {
            return {
              block: `Tool "${call.name}" is forbidden: generic Subagent is a non-mutating supervisor/inspector and must never directly modify repository or Spec files.`,
            };
          }
          return undefined;
        },
      }),
    ],
  });

  const registry = createRegistry();
  registry.install(GenericSubagentExtension);
  registry.install(
    createPiSkillsExtension({
      getSkillDirs: () => [resolvedWorkflowSkillsDir, resolvedSubagentSkillsDir],
      filterSkill: (skill) => SUBAGENT_ALLOWED_SKILL_SET.has(skill.name),
    }),
  );

  const effectiveHarnessSettings: HarnessSettings | undefined =
    options.harnessSettings || options.compaction
      ? {
          ...(options.harnessSettings ?? {}),
          ...(options.compaction && !options.harnessSettings?.compaction
            ? { compaction: options.compaction }
            : {}),
        }
      : undefined;

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: options.models,
      registry,
      ...(effectiveHarnessSettings ? { settings: effectiveHarnessSettings } : {}),
      env: ({ cwd }) =>
        new SandboxedDurableExecutionEnv({
          envId: `subagent:${options.projectId}:${changeSlug}`,
          cwd: cwd ?? options.cwd,
          projectId: options.projectId,
          stage: effectiveStage,
          callerRole: 'subagent_internal',
          changeSlug: options.changeSlug,
          readableRoots,
          writableRoots: [],
          readOnlyMode: true,
          specWorktreePath: options.specWorktreePath,
          codeWorktreePath: options.codeWorktreePath,
          bashExecutor: options.bashExecutor,
        }),
    },
    BACKGROUND_CONTEXT,
  );
  harness.resume();

  let conversation: Conversation;
  try {
    conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: options.model,
          ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
          ...(options.compaction ? { compaction: options.compaction } : {}),
          cwd: options.cwd,
          maxTurns: options.maxTurns ?? (mode === 'async' ? 32 : 16),
          instructions: buildGenericSubagentSystemPrompt({
            projectId: options.projectId,
            mode,
            readOnly: effectiveReadOnly,
            changeSlug: options.changeSlug,
            specWorktreePath: options.specWorktreePath,
            codeWorktreePath: options.codeWorktreePath,
            artifactsDirPath: options.artifactsDirPath,
            developmentSkillsDirPath: resolvedDevelopmentSkillsDir,
            ...(options.effectiveDevelopment
              ? { effectiveDevelopment: options.effectiveDevelopment }
              : {}),
            herdrEnabled: Boolean(options.herdrController),
            label: options.label,
          }),
        },
      },
      BACKGROUND_CONTEXT,
    );

    if (
      options.authorConversationId !== undefined &&
      String(conversation.id) === String(options.authorConversationId)
    ) {
      throw new AgentRuntimeError(
        'SELF_AUDIT_FORBIDDEN',
        'Subagent conversation must never reuse Orchestrator conversation ID',
      );
    }

    const initialContext = await conversation.context(BACKGROUND_CONTEXT);
    assert.equal(
      initialContext.entries.length,
      0,
      'Generic Subagent must start with a blank transcript (zero parent history)',
    );
  } catch (err) {
    running = false;
    harnessClosed = true;
    options.signal?.removeEventListener('abort', onExternalAbort);
    await harness.close(BACKGROUND_CONTEXT);
    throw err;
  }

  const subagentId = String(conversation.id);

  const deliverBotReply = async (input: {
    readonly replyText: string;
    readonly answeredBy: string;
    readonly questionId?: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean> => {
    if (input.updatedSpecCommitSha) {
      approvedSpecCommitSha = input.updatedSpecCommitSha;
    }
    const pending = activePendingQuestion;
    if (
      !pending ||
      !pending.toolTaskId ||
      (input.questionId && input.questionId !== pending.questionId)
    ) {
      return false;
    }
    const res = await harness.signal(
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
      approvedSpecCommitSha = input.updatedSpecCommitSha;
    }
    try {
      await conversation.submit(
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
        await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      } catch {
        // Ignore concurrent close race.
      }
    }
    if (!abortController.signal.aborted) {
      abortController.abort(new AgentRuntimeError('SUBAGENT_CANCELLED', 'Generic Subagent cancelled'));
    }
  };

  const onAbortConversation = (): void => {
    if (!harnessClosed) {
      void conversation.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => undefined);
    }
  };
  abortController.signal.addEventListener('abort', onAbortConversation, { once: true });

  const baseCtx = options.context ?? BACKGROUND_CONTEXT;
  const runCtx = withAbortSignal(abortController.signal, baseCtx);

  const runPromise = (async (): Promise<GenericSubagentResult> => {
    const heartbeatTimer =
      heartbeatIntervalMs > 0
        ? setInterval(() => {
            if (running && !abortController.signal.aborted) {
              void options.onHeartbeat?.({
                projectId: options.projectId,
                changeSlug,
                threadId,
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
      const submission = await conversation.submit(
        { type: 'input', content: options.task },
        runCtx,
      );
      const settled = await submission.wait(runCtx);

      if (
        abortController.signal.aborted ||
        (settled.status === 'unanswered' && settled.reason === 'aborted')
      ) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Generic Subagent was cancelled');
      }
      if (settled.status !== 'done' || settled.type !== 'input') {
        throw new Error(
          `Generic Subagent did not produce an answer (settled=${JSON.stringify(settled)})`,
        );
      }

      if (
        !effectiveReadOnly &&
        options.specWorktreePath &&
        options.changeSlug &&
        (effectiveStage === 'post_gate_1' || effectiveStage === 'post_gate_2_sync')
      ) {
        await assertLockedSpecUnchanged({
          specWorktreePath: options.specWorktreePath,
          changeSlug: options.changeSlug,
          projectId: options.projectId,
          baseBranch: options.baseBranch,
          approvedGate1CommitSha: approvedSpecCommitSha,
          sandboxStage: effectiveStage,
          worktreePort: options.worktreePort,
        });
      }

      const entry = await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const answerMessage = entry?.model?.[0];
      const answerText = answerMessage ? contentText(answerMessage.content).trim() : '';
      const finalContext = await conversation.context(BACKGROUND_CONTEXT);

      return {
        subagentId,
        subagentConversationId: subagentId,
        blankInitialTranscriptVerified: true,
        answerText,
        transcriptEntryCount: finalContext.entries.length,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        ...(options.label ? { label: options.label } : {}),
        mode,
        readOnly: effectiveReadOnly,
      };
    } finally {
      running = false;
      harnessClosed = true;
      activePendingQuestion = undefined;
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
      }
      options.signal?.removeEventListener('abort', onExternalAbort);
      abortController.signal.removeEventListener('abort', onAbortConversation);
      await harness.close(BACKGROUND_CONTEXT);
    }
  })();

  return {
    subagentId,
    subagentConversationId: subagentId,
    changeSlug,
    ...(options.label ? { label: options.label } : {}),
    mode,
    readOnly: effectiveReadOnly,
    isRunning: () => running,
    latestHeartbeat: () => lastHeartbeat,
    pendingQuestion: () => activePendingQuestion,
    deliverBotReply,
    steerSubagent,
    cancel,
    result: runPromise,
  };
}

/**
 * Convenience wrapper running SpecOvO's single generic `Subagent` synchronously
 * (defaults to `mode: 'sync'`, `readOnly: true`) and awaiting its result.
 */
export async function runGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentResult> {
  const handle = await startGenericSubagent({
    ...options,
    mode: options.mode ?? 'sync',
    readOnly: options.readOnly ?? true,
  });
  return handle.result;
}

/**
 * Extracts and `JSON.parse`s the last fenced ```` ```json ... ``` ```` block from an
 * `Orchestrator` or `Subagent` reply (or falls back to raw JSON object/array text),
 * avoiding brittle natural-language prose regexes.
 */
export function extractLastJsonFence(text: string): unknown | undefined {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return undefined;
  }
  const matches = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i]?.[1]?.trim();
    if (!candidate) {
      continue;
    }
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try earlier fence if the last block was malformed.
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface PlanAssumptionNote {
  readonly headline: string;
  readonly rationale: string;
  readonly sourcePath?: string;
}

export interface Gate1AuditInput {
  readonly gate: 'gate_1';
  readonly changeSlug: string;
  readonly proposalMarkdown: string;
  readonly deltaSpecs: Readonly<Record<string, string>>;
  readonly tasksMarkdown?: string;
  readonly baselineOverviewMarkdown?: string;
  readonly baselineConstitutionMarkdown?: string;
  readonly baselineSpecs?: Readonly<Record<string, string>>;
  readonly planAssumptions?: readonly PlanAssumptionNote[];
  readonly siblingOverlaps?: readonly string[];
  readonly preSyncGuard?: PreSyncSpecGuardReport;
  readonly packageJsonContent?: string | Readonly<Record<string, unknown>>;
}

export interface Gate2AuditInput {
  readonly gate: 'gate_2';
  readonly changeSlug: string;
  readonly approvedProposalMarkdown: string;
  readonly approvedDeltaSpecs: Readonly<Record<string, string>>;
  readonly tasksMarkdown?: string;
  readonly baselineConstitutionMarkdown?: string;
  readonly reviewerReport: ReviewerRunReport;
  readonly preSyncGuard?: PreSyncSpecGuardReport;
  readonly specMutatedPostGate1?: readonly string[];
  readonly postGate1SpecDeltas?: readonly PostGate1SpecDeltaItem[];
  readonly addedDependencies?: readonly string[];
  readonly packageJsonContent?: string | Readonly<Record<string, unknown>>;
}

export type PreApprovalAuditArtifacts = Gate1AuditInput | Gate2AuditInput;

export interface FreshGateReviewSubagentOptions {
  readonly projectId?: string;
  readonly artifacts: PreApprovalAuditArtifacts;
  readonly models: Models;
  readonly model: ModelRef;
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
  readonly maxTurns?: number;
  readonly cwd?: string;
  readonly readableRoots?: readonly string[];
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly specovoHome?: string;
  readonly authorConversationId?: DurableConversationRef;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface FreshGateReviewSubagentResult {
  readonly subagentConversationId: string;
  readonly auditorConversationId: string;
  readonly blankInitialTranscriptVerified: boolean;
  readonly answerText: string;
  readonly verdict: PreApprovalAuditVerdict;
}

const PROHIBITED_PACKAGE_NAMES: Readonly<Record<string, string>> = {
  zod: 'Prohibited dependency "zod" declared in package.json (CONSTITUTION.md mandates TypeBox + node:assert only).',
  acpx: 'Prohibited CLI wrapper "acpx" declared in package.json (CONSTITUTION.md requires direct Herdr/bash CLI invocation).',
};

function extractPackageNamesFromManifest(
  packageJsonContent: string | Readonly<Record<string, unknown>> | undefined,
): string[] {
  if (!packageJsonContent) {
    return [];
  }
  let parsed: Record<string, unknown>;
  if (typeof packageJsonContent === 'string') {
    try {
      const candidate = JSON.parse(packageJsonContent) as unknown;
      if (typeof candidate !== 'object' || candidate === null) {
        return [];
      }
      parsed = candidate as Record<string, unknown>;
    } catch {
      return [];
    }
  } else {
    parsed = packageJsonContent as Record<string, unknown>;
  }

  const names = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const) {
    const block = parsed[field];
    if (typeof block === 'object' && block !== null) {
      for (const pkgName of Object.keys(block)) {
        names.add(pkgName.trim());
      }
    }
  }
  return [...names];
}

function extractMarkdownSection(markdown: string, headingName: string): string | undefined {
  const escaped = headingName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRegex = new RegExp(`^##\\s+${escaped}\\b[^\\n]*$`, 'im');
  const match = headingRegex.exec(markdown);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const afterHeading = markdown.slice(match.index + match[0].length);
  const nextH2 = /^##\s+/m.exec(afterHeading);
  const body = nextH2 ? afterHeading.slice(0, nextH2.index) : afterHeading;
  return body.trim();
}

function parseAffectedCapabilities(proposalMarkdown: string): {
  isNone: boolean;
  paths: string[];
} {
  const sectionBody = extractMarkdownSection(proposalMarkdown, 'Affected Capabilities');
  if (!sectionBody) {
    return { isNone: false, paths: [] };
  }
  if (/^\s*none\b/i.test(sectionBody)) {
    return { isNone: true, paths: [] };
  }
  const paths: string[] = [];
  for (const rawLine of sectionBody.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('-') && !line.startsWith('*')) {
      continue;
    }
    const backticked = /`([^`]+\.md)`/.exec(line);
    const extracted = backticked
      ? backticked[1]!
      : line
          .replace(/^[-*]\s+/, '')
          .replace(/\(.*?\)/g, '')
          .trim();
    if (extracted.endsWith('.md')) {
      const normalized = extracted.replace(/^specs\//, '');
      paths.push(normalized);
    }
  }
  return { isNone: false, paths };
}

function extractInlinePlanAssumptions(
  proposalMarkdown: string,
  deltaSpecs: Readonly<Record<string, string>>,
): PlanAssumptionNote[] {
  const detected: PlanAssumptionNote[] = [];
  const assumptionRegex =
    /(?:\[AI[ -]?Assumption\]|AI-assumed default:|Assumed default:)\s*([^\n]+)/gi;

  let match: RegExpExecArray | null = assumptionRegex.exec(proposalMarkdown);
  while (match !== null) {
    const statement = match[1]!.trim();
    if (statement.length > 0) {
      detected.push({
        headline: `Confirm AI-assumed plan default: ${statement}`,
        rationale: `Plan artifact proposal.md includes an unconfirmed AI assumption ("${statement}").`,
        sourcePath: 'proposal.md',
      });
    }
    match = assumptionRegex.exec(proposalMarkdown);
  }

  for (const [specPath, content] of Object.entries(deltaSpecs)) {
    assumptionRegex.lastIndex = 0;
    let specMatch = assumptionRegex.exec(content);
    while (specMatch !== null) {
      const statement = specMatch[1]!.trim();
      if (statement.length > 0) {
        detected.push({
          headline: `Confirm AI-assumed spec rule in ${specPath}: ${statement}`,
          rationale: `Delta spec ${specPath} includes an AI-supplied assumption ("${statement}").`,
          sourcePath: `specs/${specPath}`,
        });
      }
      specMatch = assumptionRegex.exec(content);
    }
  }

  return detected;
}

function inspectDeterministicArtifactFindings(artifacts: PreApprovalAuditArtifacts): {
  blockingReasons: string[];
  checklistItems: AuditChecklistItem[];
} {
  const blockingReasons: string[] = [];
  const checklistItems: AuditChecklistItem[] = [];

  if (artifacts.preSyncGuard && !artifacts.preSyncGuard.clean) {
    blockingReasons.push(
      `Premature mutation of living baseline spec paths detected: ${artifacts.preSyncGuard.violatedPaths.join(', ')}`,
    );
  }

  const manifestPackages = extractPackageNamesFromManifest(artifacts.packageJsonContent);
  for (const pkgName of manifestPackages) {
    const prohibitedReason = PROHIBITED_PACKAGE_NAMES[pkgName.toLowerCase()];
    if (prohibitedReason) {
      blockingReasons.push(prohibitedReason);
    }
  }

  if (artifacts.gate === 'gate_1') {
    const globalUpdatesBody = extractMarkdownSection(
      artifacts.proposalMarkdown,
      'Global Updates',
    );
    const hasGlobalUpdates = Boolean(globalUpdatesBody && globalUpdatesBody.length > 0);

    const affected = parseAffectedCapabilities(artifacts.proposalMarkdown);
    const actualSpecPaths = Object.keys(artifacts.deltaSpecs)
      .map((p) => p.replace(/^specs\//, ''))
      .sort();
    const declaredPaths = [...affected.paths].sort();

    if (affected.isNone) {
      if (actualSpecPaths.length > 0) {
        blockingReasons.push(
          `proposal.md declares "Affected Capabilities: None" but delta specs exist: ${actualSpecPaths.join(', ')}`,
        );
      }
      if (!hasGlobalUpdates) {
        blockingReasons.push(
          'Zero-capability proposal declares neither Affected Capabilities nor Global Updates.',
        );
      }
    } else {
      if (declaredPaths.length === 0) {
        blockingReasons.push('proposal.md is missing valid Affected Capabilities entries.');
      } else if (
        declaredPaths.length !== actualSpecPaths.length ||
        declaredPaths.some((p, i) => p !== actualSpecPaths[i])
      ) {
        blockingReasons.push(
          `1:1 mismatch between proposal.md Affected Capabilities [${declaredPaths.join(', ')}] and delta specs [${actualSpecPaths.join(', ')}].`,
        );
      }
      const isTasklessBaselineBootstrap =
        artifacts.tasksMarkdown === undefined &&
        artifacts.changeSlug === 'initialize-baseline-spec' &&
        hasGlobalUpdates;
      if (!isTasklessBaselineBootstrap) {
        const checkedOrUncheckedTasks =
          artifacts.tasksMarkdown?.match(/^-\s*\[[ xX]\]\s+/gm) ?? [];
        if (checkedOrUncheckedTasks.length === 0) {
          blockingReasons.push(
            'Code-bearing change package is missing tasks.md or contains zero checklist items.',
          );
        }
      }
    }

    if (hasGlobalUpdates) {
      checklistItems.push({
        id: 'gate1-global-updates',
        category: 'global_update_or_dependency',
        headline: 'Approve proposed Global Updates to OVERVIEW.md / CONSTITUTION.md',
        rationale:
          'proposal.md includes a ## Global Updates section modifying project-wide architecture, glossary, or dependency allowlists.',
        sourcePath: 'proposal.md',
      });
    }

    const allAssumptions: PlanAssumptionNote[] = [
      ...(artifacts.planAssumptions ?? []),
      ...extractInlinePlanAssumptions(artifacts.proposalMarkdown, artifacts.deltaSpecs),
    ];
    allAssumptions.forEach((assumption, index) => {
      checklistItems.push({
        id: `gate1-plan-assumption-${index + 1}`,
        category: 'plan_ai_assumption',
        headline: assumption.headline,
        rationale: assumption.rationale,
        sourcePath: assumption.sourcePath,
      });
    });
  } else {
    if (artifacts.specMutatedPostGate1 && artifacts.specMutatedPostGate1.length > 0) {
      blockingReasons.push(
        `Post-Gate-1 Spec lock violated; modified spec files during coding: ${artifacts.specMutatedPostGate1.join(', ')}`,
      );
    }

    if (artifacts.tasksMarkdown !== undefined) {
      const remainingUnchecked = artifacts.tasksMarkdown.match(/^-\s*\[\s\]\s+.+$/gm) ?? [];
      if (remainingUnchecked.length > 0) {
        blockingReasons.push(
          `tasks.md still has ${remainingUnchecked.length} unchecked task item(s).`,
        );
      }
    }

    if (artifacts.reviewerReport.mustFix.length > 0 || !artifacts.reviewerReport.passed) {
      for (const defect of artifacts.reviewerReport.mustFix) {
        const loc = defect.file ? ` (${defect.file}${defect.line ? `:${defect.line}` : ''})` : '';
        blockingReasons.push(`Unresolved Reviewer Must Fix${loc}: ${defect.summary}`);
      }
      if (artifacts.reviewerReport.mustFix.length === 0) {
        blockingReasons.push('Independent Reviewer session reported non-passing verification status.');
      }
    }

    if (artifacts.addedDependencies && artifacts.addedDependencies.length > 0) {
      const globalUpdates =
        extractMarkdownSection(artifacts.approvedProposalMarkdown, 'Global Updates') ?? '';
      const constitution = artifacts.baselineConstitutionMarkdown ?? '';

      for (const dep of artifacts.addedDependencies) {
        const prohibitedReason = PROHIBITED_PACKAGE_NAMES[dep.trim().toLowerCase()];
        if (prohibitedReason) {
          blockingReasons.push(prohibitedReason);
          continue;
        }
        const approvedInSpec = constitution.includes(dep) || globalUpdates.includes(dep);
        if (!approvedInSpec) {
          blockingReasons.push(
            `Unapproved dependency "${dep}" added outside CONSTITUTION.md and Gate-1 approved Global Updates.`,
          );
        } else {
          checklistItems.push({
            id: `gate2-dependency-${dep.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
            category: 'global_update_or_dependency',
            headline: `Confirm newly introduced dependency "${dep}"`,
            rationale: `Build introduces allowlisted dependency "${dep}" declared under Global Updates.`,
            sourcePath: 'package.json',
          });
        }
      }
    }

    if (artifacts.postGate1SpecDeltas && artifacts.postGate1SpecDeltas.length > 0) {
      artifacts.postGate1SpecDeltas.forEach((delta, idx) => {
        checklistItems.push({
          id: `gate2-post-gate1-spec-delta-${idx + 1}`,
          category: 'post_gate_1_spec_delta',
          headline: `Confirm post-Gate-1 Spec revision in ${delta.filePath}: ${delta.summary}`,
          rationale: `Orchestrator committed a Spec revision to ${delta.filePath} after initial Gate-1 approval (${delta.summary}).`,
          sourcePath: delta.filePath,
        });
      });
    }

    artifacts.reviewerReport.implicitDecisions.forEach(
      (decision: CodingImplicitDecision, idx: number) => {
        checklistItems.push({
          id: `gate2-implicit-decision-${idx + 1}`,
          category: 'coding_implicit_decision',
          headline: decision.headline,
          rationale: decision.rationale,
          sourcePath: decision.file,
        });
      },
    );

    artifacts.reviewerReport.notVerifiedBoundaries.forEach((boundary, idx) => {
      checklistItems.push({
        id: `gate2-not-verified-${idx + 1}`,
        category: 'not_verified_boundary',
        headline: `Confirm unverified external boundary: ${boundary}`,
        rationale: `Reviewer marked external boundary as Not verified: ${boundary}`,
      });
    });

    if (artifacts.reviewerReport.blastRadius?.proofLevel === 'unproven') {
      checklistItems.push({
        id: 'gate2-unproven-blast-radius',
        category: 'not_verified_boundary',
        headline: `Confirm unproven blast-radius safety invariant: ${artifacts.reviewerReport.blastRadius.safetyFact}`,
        rationale: `Reviewer could not prove blast-radius safety invariant by executing code: ${artifacts.reviewerReport.blastRadius.result}`,
      });
    }
  }

  return { blockingReasons, checklistItems };
}

function normalizeModelVerdictCandidate(
  gate: AuditGateKind,
  parsedCandidate: unknown,
): PreApprovalAuditVerdict | undefined {
  if (typeof parsedCandidate !== 'object' || parsedCandidate === null) {
    return undefined;
  }
  const withGate = { gate, ...(parsedCandidate as Record<string, unknown>) };
  if (!Value.Check(PreApprovalAuditVerdictSchema, withGate)) {
    return undefined;
  }
  try {
    return validatePreApprovalAuditVerdict(withGate);
  } catch {
    return undefined;
  }
}

/**
 * Validates and merges any structured JSON gate verdict returned by a fresh-context
 * generic `Subagent` (`extractLastJsonFence(answerText)`) with deterministic artifact
 * guards (`Global Updates`, `[AI-Assumption]`, `postGate1SpecDeltas`, `implicitDecisions`,
 * `notVerifiedBoundaries`, prohibited `zod`/`acpx`, unchecked `tasks.md`, post-Gate-1 Spec
 * lock violations, and unresolved `mustFix`).
 */
export function synthesizeGateAuditVerdict(
  artifacts: PreApprovalAuditArtifacts,
  parsedCandidate?: unknown,
): PreApprovalAuditVerdict {
  const gate = artifacts.gate;
  const modelCandidate = normalizeModelVerdictCandidate(gate, parsedCandidate);
  const deterministic = inspectDeterministicArtifactFindings(artifacts);

  const mergedBlocking = new Set<string>(deterministic.blockingReasons);
  if (modelCandidate) {
    for (const reason of modelCandidate.blockingReasons) {
      if (reason.trim().length > 0) {
        mergedBlocking.add(reason.trim());
      }
    }
  }

  const checklistByHeadline = new Map<string, AuditChecklistItem>();
  for (const item of deterministic.checklistItems) {
    checklistByHeadline.set(item.headline.toLowerCase(), item);
  }
  if (modelCandidate) {
    for (const item of modelCandidate.checklistItems) {
      const key = item.headline.toLowerCase();
      if (!checklistByHeadline.has(key)) {
        checklistByHeadline.set(key, item);
      }
    }
  }

  const finalBlocking = [...mergedBlocking];
  const finalChecklist = [...checklistByHeadline.values()];

  if (finalBlocking.length > 0) {
    return validatePreApprovalAuditVerdict({
      gate,
      riskTier: 'red',
      recommendation: 'Recommend Reject',
      summary:
        modelCandidate?.riskTier === 'red' && modelCandidate.summary.trim().length > 0
          ? modelCandidate.summary
          : `Recommend Reject: ${finalBlocking[0]}`,
      checklistItems: finalChecklist,
      blockingReasons: finalBlocking,
    });
  }

  if (finalChecklist.length > 0) {
    return validatePreApprovalAuditVerdict({
      gate,
      riskTier: 'yellow',
      recommendation: 'Recommend Accept',
      summary:
        modelCandidate?.riskTier === 'yellow' && modelCandidate.summary.trim().length > 0
          ? modelCandidate.summary
          : `Recommend Accept conditional on Maintainer confirmation of ${finalChecklist.length} flagged decision/risk item(s).`,
      checklistItems: finalChecklist,
      blockingReasons: [],
    });
  }

  return validatePreApprovalAuditVerdict({
    gate,
    riskTier: 'green',
    recommendation: 'Recommend Accept',
    summary:
      modelCandidate?.riskTier === 'green' && modelCandidate.summary.trim().length > 0
        ? modelCandidate.summary
        : 'Recommend Accept: routine change with zero Global Updates, zero unapproved assumptions, and 100% verified scenarios.',
    checklistItems: [],
    blockingReasons: [],
  });
}

function buildGateReviewTaskPrompt(artifacts: PreApprovalAuditArtifacts): string {
  const schemaAndRubric = [
    'All artifacts are provided inline below; do NOT call `bash` or `ask_bot` — analyze directly and return ONLY a fenced ```json ... ``` verdict block.',
    'Tier & invariant rules:',
    '- `"red"` (`"Recommend Reject"`): `blockingReasons` MUST be non-empty (e.g. 1:1 `Affected Capabilities` <-> `specs/**` mismatch, missing `tasks.md` on code-bearing changes, constitutional/security boundary violation, prohibited dependency, post-Gate-1 Spec lock violation, or remaining `Must Fix` defects).',
    '- `"yellow"` (`"Recommend Accept"`): `blockingReasons` MUST be `[]` and `checklistItems` MUST have `>= 1` explicit Maintainer confirmation items (`Global Updates` / new dependencies, `[AI-Assumption]` defaults, `postGate1SpecDeltas`, coding-time `implicitDecisions`, `unproven` blast radius, `Not verified` external boundaries, or active sibling capability overlaps).',
    '- `"green"` (`"Recommend Accept"`): routine change with `blockingReasons: []` and `checklistItems: []`.',
    'Exact JSON shape:',
    '{"gate": "' +
      artifacts.gate +
      '", "riskTier": "green"|"yellow"|"red", "recommendation": "Recommend Accept"|"Recommend Reject", "summary": "...", "checklistItems": [{"id": "...", "category": "global_update_or_dependency"|"plan_ai_assumption"|"post_gate_1_spec_delta"|"coding_implicit_decision"|"not_verified_boundary", "headline": "...", "rationale": "...", "sourcePath": "..."}], "blockingReasons": ["..."]}',
  ].join('\n');

  if (artifacts.gate === 'gate_1') {
    const deltaBlocks = Object.entries(artifacts.deltaSpecs)
      .map(([specPath, body]) => `### specs/${specPath}\n${body}`)
      .join('\n\n');
    return [
      `Independently pre-review Gate-1 Spec change package \`${artifacts.changeSlug}\` with zero author conversation history.`,
      schemaAndRubric,
      artifacts.baselineOverviewMarkdown
        ? `## Baseline OVERVIEW.md\n${artifacts.baselineOverviewMarkdown}`
        : '',
      artifacts.baselineConstitutionMarkdown
        ? `## Baseline CONSTITUTION.md\n${artifacts.baselineConstitutionMarkdown}`
        : '',
      `## proposal.md\n${artifacts.proposalMarkdown}`,
      `## Delta Specs\n${deltaBlocks || '(none)'}`,
      `## tasks.md\n${artifacts.tasksMarkdown ?? '(omitted)'}`,
      artifacts.siblingOverlaps && artifacts.siblingOverlaps.length > 0
        ? `## Overlapping Active Sibling Slugs\n${artifacts.siblingOverlaps.join(', ')}`
        : '',
      artifacts.planAssumptions && artifacts.planAssumptions.length > 0
        ? `## Declared Plan Assumptions\n${JSON.stringify(artifacts.planAssumptions, null, 2)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const approvedDeltaBlocks = Object.entries(artifacts.approvedDeltaSpecs)
    .map(([specPath, body]) => `### specs/${specPath}\n${body}`)
    .join('\n\n');

  return [
    `Independently pre-review Gate-2 verification outcome for \`${artifacts.changeSlug}\` with zero author conversation history.`,
    schemaAndRubric,
    artifacts.baselineConstitutionMarkdown
      ? `## Baseline CONSTITUTION.md\n${artifacts.baselineConstitutionMarkdown}`
      : '',
    `## Approved proposal.md\n${artifacts.approvedProposalMarkdown}`,
    `## Approved Delta Specs\n${approvedDeltaBlocks || '(none)'}`,
    `## tasks.md\n${artifacts.tasksMarkdown ?? '(omitted)'}`,
    artifacts.postGate1SpecDeltas && artifacts.postGate1SpecDeltas.length > 0
      ? `## Spec Delta Since Gate 1\n${JSON.stringify(artifacts.postGate1SpecDeltas, null, 2)}`
      : '',
    artifacts.packageJsonContent
      ? `## Code Worktree package.json\n${typeof artifacts.packageJsonContent === 'string' ? artifacts.packageJsonContent : JSON.stringify(artifacts.packageJsonContent, null, 2)}`
      : '',
    `## Independent Reviewer Report (session=${artifacts.reviewerReport.sessionId}, round=${artifacts.reviewerReport.round})\n${JSON.stringify(
      {
        passed: artifacts.reviewerReport.passed,
        mustFix: artifacts.reviewerReport.mustFix,
        notes: artifacts.reviewerReport.notes,
        scenarioProofs: artifacts.reviewerReport.scenarioProofs ?? [],
        blastRadius: artifacts.reviewerReport.blastRadius ?? null,
        notVerifiedBoundaries: artifacts.reviewerReport.notVerifiedBoundaries,
        implicitDecisions: artifacts.reviewerReport.implicitDecisions,
      },
      null,
      2,
    )}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Runs a fresh blank-context Gate-1 or Gate-2 pre-approval review using SpecOvO's
 * single generic `Subagent` (`runGenericSubagent`, `readOnly: true`, zero hardcoded
 * verdict tools) and synthesizes the final verdict through
 * `synthesizeGateAuditVerdict`.
 */
export async function runFreshGateReviewSubagent(
  options: FreshGateReviewSubagentOptions,
): Promise<FreshGateReviewSubagentResult> {
  const cwd = options.cwd ?? process.cwd();
  const subagentResult = await runGenericSubagent({
    projectId: options.projectId ?? 'gate-review',
    changeSlug: options.artifacts.changeSlug,
    task: buildGateReviewTaskPrompt(options.artifacts),
    mode: 'sync',
    readOnly: true,
    label: options.artifacts.gate === 'gate_1' ? 'gate1-review' : 'gate2-review',
    models: options.models,
    model: options.model,
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.harnessSettings ? { harnessSettings: options.harnessSettings } : {}),
    cwd,
    readableRoots: options.readableRoots ?? [cwd, '/tmp'],
    specovoHome: options.specovoHome,
    bashExecutor:
      options.bashExecutor ??
      (async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'No bash executor supplied for standalone artifact review.',
      })),
    authorConversationId: options.authorConversationId,
    maxTurns: options.maxTurns ?? 4,
    signal: options.signal,
    context: options.context,
  });

  const parsedCandidate = extractLastJsonFence(subagentResult.answerText);
  const verdict = synthesizeGateAuditVerdict(options.artifacts, parsedCandidate);

  return {
    subagentConversationId: subagentResult.subagentConversationId,
    auditorConversationId: subagentResult.subagentConversationId,
    blankInitialTranscriptVerified: subagentResult.blankInitialTranscriptVerified,
    answerText: subagentResult.answerText,
    verdict,
  };
}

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
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  type Conversation,
  type HarnessSettings,
  type ModelRef,
  type TaskId,
} from '@earendil-works/pi-durable';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-durable/tools';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  SUBAGENT_VISIBLE_SKILL_NAMES,
  emitCuratedSkillsSync,
} from '../storage/curated-skills.js';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { buildGenericSubagentSystemPrompt } from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  AgentRuntimeError,
  type DurableConversationRef,
  type OrchestratorThinkingLevel,
  type ProgressHeartbeatEvent,
  type ResolvedDevelopmentRoles,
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

export interface GenericSubagentOptions {
  readonly projectId: string;
  readonly task: string;
  readonly mode?: 'sync' | 'async';
  /** Prompt-level reconnaissance hint; does NOT cripple `write`/`edit` tools inside the project sandbox. */
  readonly readOnly?: boolean;
  readonly label?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
  readonly cwd: string;
  readonly repoPath?: string;
  readonly readableRoots?: readonly string[];
  readonly writableRoots?: readonly string[];
  readonly readOnlyPaths?: readonly string[];
  readonly maskedRoots?: readonly string[];
  readonly bashExecutor: SandboxedBashExecutor;
  readonly specovoHome?: string;
  readonly workflowSkillsDirPath?: string;
  readonly subagentSkillsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly artifactsDirPath?: string;
  readonly changeSlug?: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
  /** @deprecated Transitional alias of `worktreePath`. */
  readonly specWorktreePath?: string;
  /** @deprecated Transitional alias of `worktreePath`. */
  readonly codeWorktreePath?: string;
  /** @deprecated 4-stage ceilings are retired; accepted as optional no-op for transitional callers. */
  readonly sandboxStage?: SandboxCeilingStage;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly baseBranch?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly approvedSpecCommitSha?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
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
 * - Unshackled built-in `read`, `write`, `edit` + per-project outer-`bwrap` `bash` (`callerRole: 'subagent_internal'`)
 * - Strictly 2 custom inter-agent tools: `report_progress` and `ask_bot` (`pi-durable` `ToolPark`/`Signal`)
 * - Omits `specovo-bot` socket/token (`SPECOVO_BOT_SOCK`, `SPECOVO_BOT_TOKEN`)
 * - Enforces the lightweight per-project sandbox boundary (writable repo/`MEMORY.md`/`worktrees`/`artifacts`/`/tmp`;
 *   read-only `project.jsonc`/`config.jsonc`/`state/`/`durable/`/`skills/`; masked global `.env`/`auth.json`/siblings)
 * - Scoped 12-skill `createPiSkillsExtension` (`spec-apply`, `spec-verify`, `coding-harnesses`, `herdr`, + 8 `lark-*`)
 * - Optional task-scoped `Herdr` environment (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HC_SOCKET`) in `bash`
 * - Supports live `deliverBotReply` (`ask_bot` wakeup), `steerSubagent` (`whenBusy: 'steer'`), and `cancel()`
 */
export async function startGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentHandle> {
  const mode: 'sync' | 'async' = options.mode ?? 'sync';
  const effectiveReadOnly = options.readOnly ?? false;
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? (mode === 'async' ? 30_000 : 0);
  const changeSlug = options.changeSlug ?? 'generic';
  const threadId = options.threadId ?? 'thread';
  const activeWorktree =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath;

  const stagedDirs = options.specovoHome ? ensurePlatformSkillsStaged(options.specovoHome) : undefined;
  const resolvedWorkflowSkillsDir = options.workflowSkillsDirPath ?? stagedDirs?.workflowSkillsDir;
  const resolvedSubagentSkillsDir = options.subagentSkillsDirPath ?? stagedDirs?.subagentSkillsDir;
  const resolvedDevelopmentSkillsDir =
    options.developmentSkillsDirPath ?? stagedDirs?.developmentSkillsDir;

  const sandboxRoots = buildProjectSandboxRoots({
    specovoHome: options.specovoHome,
    projectId: options.projectId,
    repoPath: options.repoPath,
    worktreePath: activeWorktree,
    artifactsDirPath: options.artifactsDirPath,
    skillDirs: [resolvedWorkflowSkillsDir, resolvedSubagentSkillsDir],
    extraReadableRoots: [
      ...(options.readableRoots ?? []),
      options.specWorktreePath,
      options.codeWorktreePath,
    ],
    extraWritableRoots: options.writableRoots,
    extraReadOnlyPaths: options.readOnlyPaths,
    maskedRoots: options.maskedRoots,
    cwd: options.cwd,
  });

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
    const merged: Record<string, string> = {
      ...(herdrEnv ? { HERDR_ENV: '1', ...herdrEnv } : {}),
      ...(options.extraBashEnv ?? {}),
    };
    // Subagent must never receive Orchestrator's turn-signed `specovo-bot` control credentials.
    delete merged.SPECOVO_BOT_SOCK;
    delete merged.SPECOVO_BOT_TOKEN;
    return merged;
  };

  const unifiedBashTool = createUnifiedBwrapBashTool({
    bashExecutor: options.bashExecutor,
    getExecutionTarget: () => ({
      projectId: options.projectId,
      callerRole: 'subagent_internal',
      cwd: options.cwd,
      changeSlug: options.changeSlug,
      ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
      env: buildBashEnv(),
    }),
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
    tools: [
      createReadTool(),
      createWriteTool(),
      createEditTool(),
      unifiedBashTool,
      reportProgressTool,
      askBotTool,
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
          callerRole: 'subagent_internal',
          changeSlug: options.changeSlug,
          specovoHome: options.specovoHome,
          maskedRoots: sandboxRoots.maskedRoots,
          readableRoots: sandboxRoots.readableRoots,
          writableRoots: sandboxRoots.writableRoots,
          readOnlyPaths: sandboxRoots.readOnlyPaths,
          readOnlyMode: false,
          worktreePath: activeWorktree,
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
            worktreePath: activeWorktree,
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
 * (defaults to `mode: 'sync'`) and awaiting its result.
 */
export async function runGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentResult> {
  const handle = await startGenericSubagent({
    ...options,
    mode: options.mode ?? 'sync',
    readOnly: options.readOnly ?? false,
  });
  return handle.result;
}

/**
 * Extracts and `JSON.parse`s the last fenced ```` ```json ... ``` ```` block from a
 * `Reviewer` harness verification report (or falls back to raw JSON object/array text).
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

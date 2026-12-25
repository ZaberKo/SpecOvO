import crypto from 'node:crypto';
import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import {
  ThreadOrchestratorManager,
  buildBlockedWorkflowTurnContext,
  buildReviewDocCommentsTurnContext,
  type SandboxedBashExecutor,
} from '../agents/index.js';
import {
  BwrapSandbox,
  SingleRepoMerger,
  SingleWorktreeManager,
} from '../execution/index.js';
import {
  defaultStreamingReplyFoldRegistry,
  type StreamingReplyFoldRegistry,
} from '../feishu/cards/index.js';
import type { SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  RoutedOrchestratorTurn,
} from '../feishu/types.js';
import type { SpecovoStore, WorkflowState } from '../storage/index.js';
import type { BotControlServer, BotControlServerOptions } from './bot-control.js';
import { GateWorkflowEngine } from './gate-workflow.js';
import {
  streamOrchestratorTurnInThread,
  type ThreadAliasRegistrar,
} from './thread-messaging.js';
import type {
  ProjectDashboardPort,
  WorkflowLogger,
} from './types.js';
import { WorkflowWorktreePort } from './worktree-port.js';

export interface CreateSpecovoWorkflowRuntimeOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly dashboard?: ProjectDashboardPort;
  readonly botControl?: BotControlServer;
  /**
   * When true (default when `botControl` is provided), new bound-group `@Bot` threads start
   * without eagerly allocating a workflow state or Git worktree; `Orchestrator` runs
   * `specovo-bot start <workflow-slug>` only for actual workflow requests.
   */
  readonly lazyChangeIntake?: boolean;
  readonly models: Models;
  readonly subagentModel?: ModelRef;
  readonly worktreeManager?: SingleWorktreeManager;
  readonly merger?: SingleRepoMerger;
  readonly sandbox?: BwrapSandbox;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly useHerdrSupervisor?: boolean;
  readonly herdrSessionName?: string;
  readonly orchestrateLifecycleViaBot?: boolean;
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly idleHibernationMs?: number;
  readonly safetyMaxRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly remindCooldownMs?: number;
  readonly cloudDocsDomainOrigin?: string;
  readonly onThreadAlias?: ThreadAliasRegistrar;
  readonly now?: () => Date;
  readonly logger?: WorkflowLogger;
}

export interface SpecovoWorkflowRuntime {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly merger: SingleRepoMerger;
  readonly sandbox: BwrapSandbox;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort: WorkflowWorktreePort;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly gate: GateWorkflowEngine;
  readonly foldRegistry: StreamingReplyFoldRegistry;
  handleRoutedTurn(turn: RoutedOrchestratorTurn): Promise<void>;
  recoverBoundThreadSessionTurn(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly replyToMessageId: string;
    readonly senderId: string;
    readonly senderName?: string;
    readonly wakePrompt: string;
    readonly initialStatus?: string;
  }): Promise<void>;
  handleCardAction(event: FeishuCardActionTriggerEvent): Promise<FeishuCardActionResponse>;
  dispose(): Promise<void>;
}

function extractAsciiAlnumTokens(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const lower = input.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlphaNum =
      (code >= 97 && code <= 122) || // a-z
      (code >= 48 && code <= 57); // 0-9
    const isHyphenInsideToken = code === 45 && current.length > 0;
    if (isAlphaNum || isHyphenInsideToken) {
      current += lower[i]!;
    } else if (current.length > 0) {
      const trimmed = current.replace(/-+$/g, '');
      if (trimmed.length >= 2 || /^[0-9]+$/.test(trimmed)) {
        tokens.push(trimmed);
      }
      current = '';
    }
  }
  if (current.length > 0) {
    const trimmed = current.replace(/-+$/g, '');
    if (trimmed.length >= 2 || /^[0-9]+$/.test(trimmed)) {
      tokens.push(trimmed);
    }
  }
  return tokens;
}

/**
 * Derives a deterministic, filesystem-safe ASCII `kebab-case` workflow slug for eager intake
 * (used when `lazyChangeIntake: false`), falling back cleanly to `req-<8hex>` for pure CJK prompts.
 */
export function deriveTaskSlugFromPrompt(
  promptText: string,
  threadId: string,
  existingSlugs: ReadonlySet<string>,
): string {
  const tokens = extractAsciiAlnumTokens(promptText).slice(0, 5);
  const cleanThreadChars = extractAsciiAlnumTokens(threadId).join('').replace(/-/g, '').slice(-8);
  const threadDigest =
    cleanThreadChars ||
    crypto
      .createHash('sha256')
      .update(threadId || promptText)
      .digest('hex')
      .slice(0, 8);
  const rawStem = tokens.length > 0 ? tokens.join('-').slice(0, 40).replace(/-+$/g, '') : '';
  const firstCode = rawStem.charCodeAt(0);
  const startsAlphaNum =
    rawStem.length > 0 &&
    ((firstCode >= 97 && firstCode <= 122) || (firstCode >= 48 && firstCode <= 57));
  const safeStem = startsAlphaNum ? rawStem : `req-${threadDigest}`;

  if (!existingSlugs.has(safeStem)) {
    return safeStem;
  }
  const withThread = `${safeStem}-${threadDigest}`;
  if (!existingSlugs.has(withThread)) {
    return withThread;
  }
  let counter = 2;
  while (existingSlugs.has(`${withThread}-${counter}`)) {
    counter += 1;
  }
  return `${withThread}-${counter}`;
}

function findActiveChangeByThread(
  tasks: readonly WorkflowState[],
  threadId: string,
): WorkflowState | undefined {
  return tasks.find(
    (task) =>
      task.threadId === threadId &&
      task.stage !== 'merged' &&
      task.stage !== 'abandoned' &&
      task.stage !== 'reverted',
  );
}

/**
 * Assembles the SpecOvO single-worktree workflow stack (`WorkflowWorktreePort`,
 * `ThreadOrchestratorManager`, `GateWorkflowEngine`) over a shared `SpecovoStore`,
 * `SingleWorktreeManager`, `BwrapSandbox`, and `SingleRepoMerger`.
 */
export function createSpecovoWorkflowRuntime(
  options: CreateSpecovoWorkflowRuntimeOptions,
): SpecovoWorkflowRuntime {
  const nowFn = options.now ?? (() => new Date());
  const foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
  const worktreeManager =
    options.worktreeManager ?? new SingleWorktreeManager({ store: options.store });
  const merger =
    options.merger ?? new SingleRepoMerger({ store: options.store, worktreeManager });
  const sandbox = options.sandbox ?? new BwrapSandbox();
  const hasInjectedBashExecutor = options.bashExecutor !== undefined;
  const bashExecutor =
    options.bashExecutor ?? sandbox.createStoreBackedBashExecutor(options.store);
  const effectiveUseHerdrSupervisor =
    options.useHerdrSupervisor ?? !hasInjectedBashExecutor;
  const effectiveOrchestrateLifecycleViaBot =
    options.orchestrateLifecycleViaBot ?? true;
  const worktreePort = new WorkflowWorktreePort({
    store: options.store,
    worktreeManager,
  });

  let gateRef: GateWorkflowEngine | undefined;

  const orchestrator = new ThreadOrchestratorManager({
    specovoHome: options.store.homeDir,
    models: options.models,
    globalConfig: () => options.store.readGlobalConfig(),
    projectOverrideConfig: (projectId) => options.store.readProjectOverrideConfig(projectId),
    taskDevelopmentOverrides: (projectId, changeSlug) => {
      try {
        if (!options.store.listWorkflowSlugs(projectId).includes(changeSlug)) {
          return undefined;
        }
        const t = options.store.readWorkflowState(projectId, changeSlug);
        return {
          ...(t.coder ? { coder: t.coder } : {}),
          ...(t.reviewer ? { reviewer: t.reviewer } : {}),
        };
      } catch {
        return undefined;
      }
    },
    globalAdmins: () => options.store.readFeishuConfig().globalAdmins,
    bashExecutor,
    worktreePort,
    ...(options.idleHibernationMs !== undefined
      ? { idleHibernationMs: options.idleHibernationMs }
      : {}),
    onTaskDevelopmentOverride: async ({ projectId, threadId, changeSlug, coder, reviewer }) => {
      try {
        const matched =
          changeSlug && options.store.listWorkflowSlugs(projectId).includes(changeSlug)
            ? options.store.readWorkflowState(projectId, changeSlug)
            : findActiveChangeByThread(options.store.listWorkflows(projectId), threadId);
        if (!matched) {
          return;
        }
        options.store.updateWorkflowState(projectId, matched.slug, (current) => ({
          ...current,
          ...(coder ? { coder: { ...(current.coder ?? {}), ...coder } } : {}),
          ...(reviewer ? { reviewer: { ...(current.reviewer ?? {}), ...reviewer } } : {}),
          updatedAt: nowFn().toISOString(),
        }));
        await gateRef?.refreshProjectDashboard(projectId);
      } catch {
        // Non-fatal if workflow state is not registered yet.
      }
    },
    now: () => nowFn().getTime(),
  });

  const gate = new GateWorkflowEngine({
    store: options.store,
    worktreeManager,
    merger,
    orchestrator,
    worktreePort,
    getClient: options.getClient,
    models: options.models,
    ...(options.botControl ? { botControl: options.botControl } : {}),
    foldRegistry,
    ...(options.subagentModel ? { subagentModel: options.subagentModel } : {}),
    bashExecutor,
    useHerdrSupervisor: effectiveUseHerdrSupervisor,
    ...(options.herdrSessionName ? { herdrSessionName: options.herdrSessionName } : {}),
    orchestrateLifecycleViaBot: effectiveOrchestrateLifecycleViaBot,
    ...(options.dashboard ? { dashboard: options.dashboard } : {}),
    ...(options.getMirror ? { getMirror: options.getMirror } : {}),
    ...(options.resolveMemberName ? { resolveMemberName: options.resolveMemberName } : {}),
    ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
    ...(options.safetyMaxRounds !== undefined ? { safetyMaxRounds: options.safetyMaxRounds } : {}),
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
    ...(options.progressHeartbeatIntervalMs !== undefined
      ? { progressHeartbeatIntervalMs: options.progressHeartbeatIntervalMs }
      : {}),
    ...(options.remindCooldownMs !== undefined
      ? { remindCooldownMs: options.remindCooldownMs }
      : {}),
    ...(options.cloudDocsDomainOrigin
      ? { cloudDocsDomainOrigin: options.cloudDocsDomainOrigin }
      : {}),
    now: nowFn,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  gateRef = gate;

  // Auto-wire `specovo-bot stage` and `specovo-bot finish --abandon` onto the provided
  // `BotControlServer` when unset so `GateWorkflowEngine` updates WorkflowState, tasks.md
  // checklist, pinned Workflow Card, worktree teardown, and Project Board + `chat_tab` Board Doc.
  if (options.botControl) {
    const controlInternal = options.botControl as unknown as {
      setWorkflowStage?: BotControlServerOptions['setWorkflowStage'];
      abandonBoundWorkflow?: BotControlServerOptions['abandonBoundWorkflow'];
    };
    if (!controlInternal.setWorkflowStage) {
      controlInternal.setWorkflowStage = async (req) => {
        try {
          const updated = await gate.setWorkflowStage({
            projectId: req.projectId,
            ...(req.slug ? { slug: req.slug } : {}),
            senderId: req.senderId,
            threadId: req.threadId,
            rootMessageId: req.rootMessageId,
            stageVerb: req.stageVerb,
            workflowStage: req.workflowStage,
            ...(req.note !== undefined ? { note: req.note } : {}),
          });
          return {
            ok: true,
            slug: updated.slug,
            stageVerb: req.stageVerb,
            workflowStage: updated.stage,
            message: `Updated workflow "${updated.slug}" stage to ${req.stageVerb} (${updated.stage})${req.note ? `: ${req.note}` : ''}.`,
          };
        } catch (error) {
          return {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      };
    }
    if (!controlInternal.abandonBoundWorkflow) {
      controlInternal.abandonBoundWorkflow = async (req) => {
        try {
          await gate.abandonTask(req.projectId, req.slug, req.senderId, {
            ...(req.callerThreadId ? { callerThreadId: req.callerThreadId } : {}),
            ...(req.allowGlobalAdmin ? { allowGlobalAdmin: true } : {}),
          });
          return {
            ok: true,
            slug: req.slug,
            stage: 'abandoned',
          };
        } catch (error) {
          return {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      };
    }
  }

  const handleRoutedTurn = async (turn: RoutedOrchestratorTurn): Promise<void> => {
    const project = options.store.readProjectConfig(turn.projectId);
    const lazyIntake = options.lazyChangeIntake ?? Boolean(options.botControl);
    const botTurnEnv = options.botControl?.buildOrchestratorTurnEnv({
      scope: 'bound_group',
      projectId: project.name,
      chatId: turn.chatId,
      threadId: turn.threadId,
      rootMessageId: turn.rootMessageId,
      messageId: turn.messageId,
      senderId: turn.senderId,
    });

    gate.registerThreadAnchorByThread(project.name, turn.threadId, turn.rootMessageId);
    const inboundCreateTimeMs =
      turn.createTimeMs ??
      (Number.isFinite(Date.parse(turn.timestamp))
        ? Date.parse(turn.timestamp)
        : nowFn().getTime());
    const inferredFeishuThreadId =
      turn.feishuThreadId ??
      (turn.threadId.startsWith('omt_')
        ? turn.threadId
        : turn.threadId.startsWith('thread_')
          ? turn.threadId.slice('thread_'.length)
          : turn.rootMessageId);
    options.store.advanceThreadCursor(project.name, turn.threadId, {
      lastMessageId: turn.messageId,
      lastCreateTimeMs: inboundCreateTimeMs,
      chatId: turn.chatId,
      ...(inferredFeishuThreadId ? { feishuThreadId: inferredFeishuThreadId } : {}),
    });

    let task = findActiveChangeByThread(options.store.listWorkflows(project.name), turn.threadId);
    if (!task && !lazyIntake) {
      const existingSlugs = new Set(options.store.listWorkflowSlugs(project.name));
      const slug = deriveTaskSlugFromPrompt(turn.text, turn.threadId, existingSlugs);
      task = await gate.startWorkflowIntake({
        projectId: project.name,
        slug,
        threadId: turn.threadId,
        rootMessageId: turn.rootMessageId,
        requesterId: turn.senderId,
        ...(turn.senderName ? { requesterName: turn.senderName } : {}),
        title: turn.text.slice(0, 100),
      });
    } else if (task) {
      gate.registerThreadAnchor(project.name, task.slug, turn.rootMessageId);
    }

    const wasBlockedBeforeTurn = task?.stage === 'blocked';
    const worktreePath = task
      ? worktreeManager.getWorktreePath(project.name, task.slug)
      : undefined;
    const artifactsDirPath = task
      ? worktreeManager.getArtifactsPath(project.name, task.slug)
      : undefined;
    const herdrController =
      task &&
      (task.stage === 'coding' ||
        task.stage === 'verifying' ||
        task.stage === 'outcome_review')
        ? await gate.ensureHerdrControllerIfActive(project.name, task.slug)
        : undefined;

    let effectiveMessageText = turn.text;
    if (task && wasBlockedBeforeTurn) {
      const blockedErrorSummary = gate
        .getProgressCard(project.name, task.slug)
        ?.getState().errorSummary;
      effectiveMessageText = buildBlockedWorkflowTurnContext({
        workflowSlug: task.slug,
        ...(blockedErrorSummary ? { errorSummary: blockedErrorSummary } : {}),
        userMessageText: turn.text,
      });
    } else if (
      task &&
      (task.stage === 'plan_review' || task.stage === 'outcome_review')
    ) {
      const activeReviewComments = await gate.fetchActiveReviewDocComments(
        project.name,
        task,
      );
      if (activeReviewComments) {
        effectiveMessageText = buildReviewDocCommentsTurnContext({
          phase: activeReviewComments.phase,
          workflowSlug: task.slug,
          cloudDocToken: activeReviewComments.docToken,
          cloudDocComments: activeReviewComments.comments.map((comment) => ({
            commentId: comment.commentId,
            ...(comment.quote ? { quote: comment.quote } : {}),
            replies: comment.replies.map((r) => r.text),
          })),
          userMessageText: turn.text,
        });
      }
    }

    const result = await streamOrchestratorTurnInThread({
      client: options.getClient(project.name),
      replyToMessageId: turn.messageId,
      projectId: project.name,
      canonicalThreadId: turn.threadId,
      specovoHome: options.store.homeDir,
      chatId: turn.chatId,
      origin: 'user',
      orchestrator,
      registry: gate.getStreamingCardRegistry(),
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: turn.threadId,
      },
      initialStatus: 'Analyzing request...',
      foldRegistry,
      ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
      onOutboundCardMessage: (info) => {
        if (info.threadId) {
          const cur = options.store.readThreadCursor(project.name, turn.threadId);
          if (cur) {
            options.store.advanceThreadCursor(project.name, turn.threadId, {
              lastMessageId: cur.lastMessageId,
              lastCreateTimeMs: cur.lastCreateTimeMs,
              chatId: turn.chatId,
              feishuThreadId: info.threadId,
            });
          }
        }
      },
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: turn.threadId,
          senderId: turn.senderId,
          ...(turn.senderName ? { senderName: turn.senderName } : {}),
          messageText: effectiveMessageText,
          messageId: turn.messageId,
          changeSlug: task ? task.slug : null,
          worktreePath: worktreePath ?? null,
          ...(artifactsDirPath ? { artifactsDirPath } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      result.spawnedAsyncSubagentId ||
      !orchestrator.isThreadQuiescent(project.name, turn.threadId)
    ) {
      gate.trackThreadQuiescence(project.name, turn.threadId);
    }

    if (result.status === 'steered' || result.status === 'interrupted') {
      return;
    }

    // Re-check whether `specovo-bot start <workflow-slug>` promoted this thread during the turn.
    if (!task) {
      task = findActiveChangeByThread(options.store.listWorkflows(project.name), turn.threadId);
    }
    if (!task) {
      return;
    }

    if (result.steeredSubagent) {
      const progress = gate.getProgressCard(project.name, task.slug);
      await progress?.updateProgress({
        currentAction:
          'Live steer delivered; Coder applying incremental updates in existing workflow worktree',
      });
      await gate.refreshProjectDashboard(project.name);
      return;
    }
  };

  const recoverBoundThreadSessionTurn = async (input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly replyToMessageId: string;
    readonly senderId: string;
    readonly senderName?: string;
    readonly wakePrompt: string;
    readonly initialStatus?: string;
  }): Promise<void> => {
    const project = options.store.readProjectConfig(input.projectId);
    const task = findActiveChangeByThread(
      options.store.listWorkflows(project.name),
      input.threadId,
    );
    const rootMessageId = input.threadId.startsWith('thread_')
      ? input.threadId.slice('thread_'.length)
      : (task?.progressCardMessageId ?? input.replyToMessageId);
    gate.registerThreadAnchorByThread(project.name, input.threadId, rootMessageId);
    if (task) {
      gate.registerThreadAnchor(project.name, task.slug, rootMessageId);
    }

    const botTurnEnv = options.botControl?.buildOrchestratorTurnEnv({
      scope: 'bound_group',
      projectId: project.name,
      chatId: project.chatId,
      threadId: input.threadId,
      rootMessageId,
      messageId: input.replyToMessageId,
      senderId: input.senderId,
    });
    const worktreePath = task
      ? worktreeManager.getWorktreePath(project.name, task.slug)
      : undefined;
    const artifactsDirPath = task
      ? worktreeManager.getArtifactsPath(project.name, task.slug)
      : undefined;
    const herdrController =
      task &&
      (task.stage === 'coding' ||
        task.stage === 'verifying' ||
        task.stage === 'outcome_review')
        ? await gate.ensureHerdrControllerIfActive(project.name, task.slug)
        : undefined;

    const result = await streamOrchestratorTurnInThread({
      client: options.getClient(project.name),
      replyToMessageId: input.replyToMessageId,
      projectId: project.name,
      canonicalThreadId: input.threadId,
      specovoHome: options.store.homeDir,
      chatId: project.chatId,
      origin: 'system',
      orchestrator,
      registry: gate.getStreamingCardRegistry(),
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: input.threadId,
      },
      initialStatus: input.initialStatus ?? 'Recovering session...',
      foldRegistry,
      ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: input.threadId,
          senderId: input.senderId,
          ...(input.senderName ? { senderName: input.senderName } : {}),
          messageText: input.wakePrompt,
          messageId: input.replyToMessageId,
          changeSlug: task ? task.slug : null,
          worktreePath: worktreePath ?? null,
          ...(artifactsDirPath ? { artifactsDirPath } : {}),
          ...(task?.coder ? { coderOverride: task.coder } : {}),
          ...(task?.reviewer ? { reviewerOverride: task.reviewer } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          allowBatchQuestions: true,
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      result.spawnedAsyncSubagentId ||
      !orchestrator.isThreadQuiescent(project.name, input.threadId)
    ) {
      gate.trackThreadQuiescence(project.name, input.threadId);
    }
  };

  return {
    store: options.store,
    worktreeManager,
    merger,
    sandbox,
    bashExecutor,
    worktreePort,
    orchestrator,
    gate,
    foldRegistry,
    handleRoutedTurn,
    recoverBoundThreadSessionTurn,
    handleCardAction: (event) => gate.handleCardAction(event),
    dispose: async () => {
      await gate.dispose();
      await orchestrator.closeAll();
    },
  };
}

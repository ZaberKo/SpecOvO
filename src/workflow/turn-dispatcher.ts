import fs from 'node:fs/promises';
import {
  AgentRuntimeError,
  buildApprovalVerifiedWakePrompt,
  type AsyncSubagentCompletionEvent,
  type MailboxWakeEvent,
  type OrchestratorTurnResult,
  type TaskHerdrSessionController,
  type ThreadOrchestratorManager,
} from '../agents/index.js';
import type { SingleWorktreeManager } from '../execution/index.js';
import type {
  ApprovalVerifiedWakeEvent,
  StreamingReplyFoldRegistry,
  ThreadProgressCardState,
} from '../feishu/cards/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from '../feishu/types.js';
import {
  isActiveChangeStage,
  type GateApprovalRecord,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import { gateRecordKey, type ApprovalSessionRecord } from './approval-lifecycle.js';
import type { BotControlServer } from './bot-control.js';
import { hasChangeTasksMarkdown } from './change-package.js';
import { WorkflowError } from './errors.js';
import type { HerdrLifecycleManager } from './herdr-lifecycle.js';
import {
  streamOrchestratorTurnInThread,
  type AuxStreamingStopHandler,
  type StreamingTurnOrigin,
  type ThreadAliasRegistrar,
  type ThreadStreamingCardRegistry,
} from './thread-messaging.js';
import type { WorkflowLogger } from './types.js';

const MAX_BOUNDED_EVENT_IDS = 500;

export interface DispatchBoundThreadTurnInput {
  readonly project: ProjectConfig;
  readonly threadId: string;
  readonly chatId?: string;
  readonly replyToMessageId: string;
  readonly rootMessageId?: string;
  /** Optional inbound Feishu message ID recorded on the Orchestrator turn (`handleRoutedTurn` / `recoverBoundThreadSessionTurn`). */
  readonly turnMessageId?: string;
  /** Optional message ID embedded in `SPECOVO_BOT_TOKEN` (defaults to `turnMessageId ?? replyToMessageId`). */
  readonly envMessageId?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly messageText: string;
  readonly origin: StreamingTurnOrigin;
  readonly initialStatus: string;
  readonly task?: WorkflowState;
  readonly worktreePath?: string | null;
  readonly artifactsDirPath?: string;
  readonly herdrController?: TaskHerdrSessionController;
  readonly ensureHerdrIfActive?: boolean;
  readonly includeRoleOverrides?: boolean;
  readonly allowBatchQuestions?: boolean;
  readonly releaseMailboxWake?: () => void;
}

export interface WorkflowTurnDispatcherDeps {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly streamingCards: ThreadStreamingCardRegistry;
  readonly herdrLifecycle: HerdrLifecycleManager;
  readonly botControl?: BotControlServer;
  readonly foldRegistry: StreamingReplyFoldRegistry;
  readonly onThreadAlias?: ThreadAliasRegistrar;
  readonly getClient: (projectId: string) => FeishuSdkClient;
  readonly getAuxStopHandler: () => AuxStreamingStopHandler | undefined;
  readonly resolveThreadReplyAnchor: (projectId: string, task: WorkflowState) => string;
  readonly resolveGenericThreadAnchor: (projectId: string, threadId: string) => string;
  readonly isProjectMemberOrMaintainer: (projectId: string, openId: string) => boolean;
  readonly syncTasksChecklistFromDisk: (projectId: string, slug: string) => Promise<boolean>;
  readonly updateProgressCard: (
    projectId: string,
    slug: string,
    patch: Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>>,
  ) => Promise<void>;
  readonly syncTaskOutbound: (projectId: string, slug: string) => Promise<void>;
  readonly enqueueTaskJob: <T>(
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  readonly markTaskBlocked: (projectId: string, slug: string, summary: string) => Promise<void>;
  readonly track: <T>(promise: Promise<T>) => Promise<T>;
  readonly recordFailure: (
    projectId: string,
    slug: string,
    job: string,
    error: unknown,
  ) => void;
  readonly isDisposed: () => boolean;
  readonly now: () => Date;
  readonly logger: WorkflowLogger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function addBoundedId(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > MAX_BOUNDED_EVENT_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
}

/**
 * Consolidates all 5 bound-thread `streamOrchestratorTurnInThread` call sites,
 * Mailbox queue serialization, background `Subagent` completion tracking (bounded to 500 IDs),
 * event-driven thread quiescence waiting, and `[ Stop ]` action routing.
 */
export class WorkflowTurnDispatcher {
  private readonly deps: WorkflowTurnDispatcherDeps;
  private readonly approvalThreadQueues = new Map<string, Promise<void>>();
  private readonly mailboxThreadQueues = new Map<string, Promise<void>>();
  private readonly handledMailboxDeliveryIds = new Set<string>();
  private readonly completedAsyncSubagentIds = new Set<string>();
  private readonly pendingAsyncSubagentResolvers = new Map<string, () => void>();
  private readonly trackedQuiescentThreads = new Map<
    string,
    { readonly projectId: string; readonly threadId: string }
  >();
  private readonly quiescenceCancelers = new Set<() => void>();

  public constructor(deps: WorkflowTurnDispatcherDeps) {
    this.deps = deps;
  }

  public trackThreadQuiescence(projectId: string, threadId: string): void {
    const cleanProject = projectId.trim();
    const cleanThread = threadId.trim();
    if (cleanProject && cleanThread) {
      this.trackedQuiescentThreads.set(`${cleanProject}::${cleanThread}`, {
        projectId: cleanProject,
        threadId: cleanThread,
      });
    }
  }

  public isThreadBusy(projectId: string, threadId: string): boolean {
    return (
      !this.deps.orchestrator.isThreadQuiescent(projectId, threadId) ||
      this.deps.streamingCards.hasPendingWork(projectId, threadId) ||
      Boolean(this.deps.streamingCards.get(projectId, threadId))
    );
  }

  public isWorkflowThreadBusy(projectId: string, slug: string): boolean {
    const task = this.deps.store.getWorkflowState(projectId, slug);
    if (!task) {
      return false;
    }
    return this.isThreadBusy(projectId, task.threadId);
  }

  public async waitForThreadQuiescence(
    projectId: string,
    threadId: string,
    timeoutMs = 15 * 60_000,
  ): Promise<void> {
    if (this.deps.isDisposed() || !this.isThreadBusy(projectId, threadId)) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let fallbackTimer: ReturnType<typeof setInterval> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.quiescenceCancelers.delete(finish);
        unsubscribe?.();
        if (fallbackTimer) {
          clearInterval(fallbackTimer);
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        resolve();
      };

      const check = (): void => {
        if (this.deps.isDisposed() || !this.isThreadBusy(projectId, threadId)) {
          finish();
        }
      };

      this.quiescenceCancelers.add(finish);
      unsubscribe = this.deps.streamingCards.onThreadActivitySettled(
        projectId,
        threadId,
        check,
      );
      fallbackTimer = setInterval(check, 50);
      fallbackTimer.unref?.();
      timeoutTimer = setTimeout(finish, timeoutMs);
      timeoutTimer.unref?.();
      check();
    });
  }

  public pruneSettledTrackedThreads(): boolean {
    let anyActiveThread = false;
    for (const [k, tracked] of [...this.trackedQuiescentThreads.entries()]) {
      const quiescent =
        this.deps.orchestrator.isThreadQuiescent(tracked.projectId, tracked.threadId) &&
        !this.deps.streamingCards.hasPendingWork(tracked.projectId, tracked.threadId);
      if (quiescent) {
        this.trackedQuiescentThreads.delete(k);
      } else {
        anyActiveThread = true;
      }
    }
    return anyActiveThread;
  }

  public getActiveTrackedThreads(): Array<{ readonly projectId: string; readonly threadId: string }> {
    this.pruneSettledTrackedThreads();
    return [...this.trackedQuiescentThreads.values()];
  }

  public trackAsyncSubagent(
    projectId: string,
    threadId: string,
    subagentId: string,
  ): void {
    if (this.completedAsyncSubagentIds.has(subagentId)) {
      return;
    }
    const activeBg = this.deps.orchestrator.getActiveBackgroundSubagent(
      projectId,
      threadId,
      subagentId,
    );
    if (!activeBg) {
      return;
    }
    if (this.pendingAsyncSubagentResolvers.has(subagentId)) {
      return;
    }
    const waitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingAsyncSubagentResolvers.delete(subagentId);
        this.deps.streamingCards.notifyThreadSettled(projectId, threadId);
        resolve();
      };
      this.pendingAsyncSubagentResolvers.set(subagentId, done);
      void activeBg.result.then(
        () => {
          setTimeout(done, 25).unref?.();
        },
        () => {
          setTimeout(done, 25).unref?.();
        },
      );
    });
    this.deps.track(waitPromise);
  }

  /**
   * Unified bound-group thread turn runner shared across user turns, startup session recovery,
   * verified Approval Card wakes, Subagent Mailbox wakeups, and blocked-workflow retries.
   */
  public async dispatchBoundThreadTurn(
    input: DispatchBoundThreadTurnInput,
  ): Promise<OrchestratorTurnResult> {
    const { project, task } = input;
    const effectiveChatId = input.chatId ?? project.chatId;
    const effectiveRootId = input.rootMessageId ?? input.replyToMessageId;
    const effectiveEnvMsgId =
      input.envMessageId ?? input.turnMessageId ?? input.replyToMessageId;

    const botTurnEnv = this.deps.botControl?.buildOrchestratorTurnEnv({
      scope: 'bound_group',
      projectId: project.name,
      chatId: effectiveChatId,
      threadId: input.threadId,
      rootMessageId: effectiveRootId,
      messageId: effectiveEnvMsgId,
      senderId: input.senderId,
    });

    const worktreePath =
      input.worktreePath !== undefined
        ? input.worktreePath
        : task
          ? this.deps.worktreeManager.getWorktreePath(project.name, task.slug)
          : null;
    const artifactsDirPath =
      input.artifactsDirPath ??
      (task
        ? this.deps.worktreeManager.getArtifactsPath(project.name, task.slug)
        : undefined);
    const herdrController =
      input.herdrController ??
      (input.ensureHerdrIfActive &&
      task &&
      (task.stage === 'coding' ||
        task.stage === 'verifying' ||
        task.stage === 'outcome_review')
        ? await this.deps.herdrLifecycle.ensureHerdrControllerIfActive(
            project.name,
            task.slug,
          )
        : undefined);

    const result = await streamOrchestratorTurnInThread({
      client: this.deps.getClient(project.name),
      replyToMessageId: input.replyToMessageId,
      projectId: project.name,
      canonicalThreadId: input.threadId,
      specovoHome: this.deps.store.homeDir,
      chatId: effectiveChatId,
      origin: input.origin,
      orchestrator: this.deps.orchestrator,
      registry: this.deps.streamingCards,
      ...(input.releaseMailboxWake ? { releaseMailboxWake: input.releaseMailboxWake } : {}),
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: input.threadId,
      },
      initialStatus: input.initialStatus,
      foldRegistry: this.deps.foldRegistry,
      ...(this.deps.onThreadAlias ? { onThreadAlias: this.deps.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        this.deps.orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: input.threadId,
          senderId: input.senderId,
          ...(input.senderName ? { senderName: input.senderName } : {}),
          messageText: input.messageText,
          ...(input.turnMessageId ? { messageId: input.turnMessageId } : {}),
          changeSlug: task ? task.slug : null,
          worktreePath,
          ...(artifactsDirPath ? { artifactsDirPath } : {}),
          ...(input.includeRoleOverrides && task?.coder
            ? { coderOverride: task.coder }
            : {}),
          ...(input.includeRoleOverrides && task?.reviewer
            ? { reviewerOverride: task.reviewer }
            : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          ...(input.allowBatchQuestions ? { allowBatchQuestions: true } : {}),
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      result.spawnedAsyncSubagentId ||
      !this.deps.orchestrator.isThreadQuiescent(project.name, input.threadId)
    ) {
      this.trackThreadQuiescence(project.name, input.threadId);
      if (result.spawnedAsyncSubagentId) {
        this.trackAsyncSubagent(
          project.name,
          input.threadId,
          result.spawnedAsyncSubagentId,
        );
      }
    }

    return result;
  }

  public onApprovalVerified(
    session: ApprovalSessionRecord,
    wakeEvent: ApprovalVerifiedWakeEvent,
  ): void {
    const task = this.deps.store.getWorkflowState(session.projectId, session.slug);
    const threadId = task?.threadId ?? session.slug;
    this.deferApprovalWake(
      session.projectId,
      session.slug,
      threadId,
      `${session.phase}-approved`,
      () => this.processApprovalVerified(session, wakeEvent),
    );
  }

  private deferApprovalWake(
    projectId: string,
    slug: string,
    threadId: string,
    label: string,
    fn: () => Promise<void>,
  ): void {
    const threadKey = `${projectId}::${threadId}`;
    const prev = this.approvalThreadQueues.get(threadKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        await this.waitForThreadQuiescence(projectId, threadId);
        if (this.deps.isDisposed()) {
          return;
        }
        await this.deps.enqueueTaskJob(projectId, slug, label, fn);
      })
      .catch(async (error: unknown) => {
        if (
          error instanceof WorkflowError &&
          (error.code === 'UNAUTHORIZED_OPERATOR' ||
            error.code === 'UNAUTHORIZED_MAINTAINER')
        ) {
          return;
        }
        if (error instanceof AgentRuntimeError && error.code === 'SUBAGENT_CANCELLED') {
          return;
        }
        await this.deps.markTaskBlocked(
          projectId,
          slug,
          `${label} failed: ${errorMessage(error)}`,
        );
      });

    this.approvalThreadQueues.set(threadKey, run);
    void run.finally(() => {
      if (this.approvalThreadQueues.get(threadKey) === run) {
        this.approvalThreadQueues.delete(threadKey);
      }
    });
    this.deps.track(run);
  }

  private async processApprovalVerified(
    session: ApprovalSessionRecord,
    wakeEvent: ApprovalVerifiedWakeEvent,
  ): Promise<void> {
    const project = this.deps.store.readProjectConfig(session.projectId);
    if (!this.deps.isProjectMemberOrMaintainer(project.name, wakeEvent.approvedBy)) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${wakeEvent.approvedBy}" is not a member of "${project.name}".`,
      );
    }

    const latestTask = this.deps.store.getWorkflowState(session.projectId, session.slug);
    if (!latestTask || !isActiveChangeStage(latestTask.stage)) {
      this.deps.logger.warn(
        'Dropped stale queued approval wake (workflow missing or terminal)',
        {
          projectId: session.projectId,
          slug: session.slug,
          phase: wakeEvent.phase,
          stage: latestTask?.stage,
        },
      );
      return;
    }

    const sessionCardId = session.controller.getThreadCard()?.cardId;
    if (
      session.controller.getSupersededByRound() !== undefined ||
      session.controller.getClosedReason() !== undefined ||
      (latestTask.approvalCardId &&
        sessionCardId &&
        latestTask.approvalCardId !== sessionCardId)
    ) {
      this.deps.logger.warn(
        'Dropped stale queued approval wake (card superseded or locked)',
        {
          projectId: session.projectId,
          slug: session.slug,
          phase: wakeEvent.phase,
          sessionCardId,
          latestApprovalCardId: latestTask.approvalCardId,
        },
      );
      return;
    }

    const expectedStage: WorkflowStage =
      wakeEvent.phase === 'plan' ? 'plan_review' : 'outcome_review';
    if (latestTask.stage !== expectedStage) {
      this.deps.logger.warn('Ignored stale approval wake event', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        stage: latestTask.stage,
      });
      return;
    }

    const worktreePath = this.deps.worktreeManager.getWorktreePath(
      project.name,
      latestTask.slug,
    );
    const artifactsDirPath = this.deps.worktreeManager.getArtifactsPath(
      project.name,
      latestTask.slug,
    );
    await fs.mkdir(artifactsDirPath, { recursive: true });

    const isZeroCodePlan =
      wakeEvent.phase === 'plan' &&
      !(await hasChangeTasksMarkdown(worktreePath, latestTask.slug));
    const shouldMergeAfterSync = wakeEvent.phase === 'acceptance' || isZeroCodePlan;

    const recordKey = gateRecordKey(session.gate);
    const nowIso = this.deps.now().toISOString();
    const approvalRecord: GateApprovalRecord = {
      status: 'approved',
      approved: true,
      approvedBy: wakeEvent.approvedBy,
      approvedByName: wakeEvent.approvedByName,
      approvedAt: wakeEvent.resolvedAt,
      decidedAt: wakeEvent.resolvedAt,
      ...(wakeEvent.remark ? { remark: wakeEvent.remark } : {}),
      ...(wakeEvent.isRedOverride && wakeEvent.remark
        ? { overrideReason: wakeEvent.remark }
        : {}),
    };

    const nextStage: WorkflowStage = shouldMergeAfterSync ? 'merging' : 'coding';
    this.deps.store.updateWorkflowState(project.name, latestTask.slug, (current) => ({
      ...current,
      stage: nextStage,
      checkedDecisions:
        wakeEvent.checkedItems.length > 0
          ? [...wakeEvent.checkedItems]
          : current.checkedDecisions,
      approvalState: {
        ...current.approvalState,
        [recordKey]: approvalRecord,
        ...(isZeroCodePlan ? { gate2: approvalRecord } : {}),
      },
      ...(nextStage === 'coding' ? { reworkRound: 0 } : {}),
      updatedAt: nowIso,
    }));

    await this.deps.updateProgressCard(project.name, latestTask.slug, {
      stage: nextStage,
      currentAction: shouldMergeAfterSync
        ? `${wakeEvent.phase === 'plan' ? 'Zero-code plan' : 'Outcome'} approved by ${wakeEvent.approvedByName}; running spec-sync & merge`
        : `Plan approved by ${wakeEvent.approvedByName}; waking Orchestrator for spec-apply`,
    });
    await this.deps.syncTaskOutbound(project.name, latestTask.slug);

    const updatedTask = this.deps.store.readWorkflowState(project.name, latestTask.slug);
    const herdrController = !shouldMergeAfterSync
      ? await this.deps.herdrLifecycle.ensureTaskHerdrController(project, updatedTask)
      : undefined;

    const wakePrompt = buildApprovalVerifiedWakePrompt({
      phase: wakeEvent.phase,
      workflowSlug: latestTask.slug,
      approvedByName: wakeEvent.approvedByName,
      approvedById: wakeEvent.approvedBy,
      revisionRound: wakeEvent.revisionRound,
      checkedItems: wakeEvent.checkedItems,
      ...(wakeEvent.isRedOverride ? { isRedOverride: true } : {}),
      ...(wakeEvent.remark ? { remark: wakeEvent.remark } : {}),
    });

    const anchor = this.deps.resolveThreadReplyAnchor(project.name, updatedTask);
    await this.dispatchBoundThreadTurn({
      project,
      threadId: updatedTask.threadId,
      replyToMessageId: anchor,
      rootMessageId: anchor,
      senderId: wakeEvent.approvedBy,
      senderName: wakeEvent.approvedByName,
      messageText: wakePrompt,
      origin: 'system',
      initialStatus: shouldMergeAfterSync
        ? 'Syncing specification and archiving change...'
        : 'Starting implementation...',
      task: updatedTask,
      worktreePath,
      artifactsDirPath,
      ...(herdrController ? { herdrController } : {}),
      includeRoleOverrides: true,
      allowBatchQuestions: true,
    });
  }

  private findActiveWorkflowForThread(
    projectId: string,
    threadId: string,
    preferredSlug?: string,
  ): WorkflowState | undefined {
    try {
      if (preferredSlug?.trim()) {
        const direct = this.deps.store.getWorkflowState(projectId, preferredSlug.trim());
        if (direct && isActiveChangeStage(direct.stage)) {
          return direct;
        }
      }
      return this.deps.store
        .listWorkflows(projectId)
        .find((wf) => wf.threadId === threadId && isActiveChangeStage(wf.stage));
    } catch {
      return undefined;
    }
  }

  public handleMailboxDelivery(event: MailboxWakeEvent): Promise<void> {
    if (event.delivery.id) {
      addBoundedId(this.handledMailboxDeliveryIds, event.delivery.id);
    }

    const releaseWake = this.deps.streamingCards.beginMailboxWake(
      event.projectId,
      event.threadId,
    );
    this.trackThreadQuiescence(event.projectId, event.threadId);

    const threadKey = `${event.projectId}::${event.threadId}`;
    const prev = this.mailboxThreadQueues.get(threadKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.processMailboxDelivery(event, releaseWake))
      .catch((error: unknown) => {
        releaseWake();
        this.deps.streamingCards.notifyThreadSettled(event.projectId, event.threadId);
        this.deps.recordFailure(
          event.projectId,
          event.changeSlug ?? event.threadId,
          'mailbox-delivery',
          error,
        );
      });

    this.mailboxThreadQueues.set(threadKey, run);
    void run.finally(() => {
      if (this.mailboxThreadQueues.get(threadKey) === run) {
        this.mailboxThreadQueues.delete(threadKey);
      }
    });
    this.deps.track(run);
    return run;
  }

  private async processMailboxDelivery(
    event: MailboxWakeEvent,
    releaseWake: () => void,
  ): Promise<void> {
    const project = this.deps.store.readProjectConfig(event.projectId);
    const activeTask = this.findActiveWorkflowForThread(
      event.projectId,
      event.threadId,
      event.changeSlug,
    );

    if (event.changeSlug) {
      const explicitTask = this.deps.store.getWorkflowState(
        event.projectId,
        event.changeSlug,
      );
      if (explicitTask && !isActiveChangeStage(explicitTask.stage)) {
        releaseWake();
        this.deps.streamingCards.notifyThreadSettled(event.projectId, event.threadId);
        return;
      }
    }

    if (activeTask && (activeTask.stage === 'coding' || activeTask.stage === 'verifying')) {
      await this.deps
        .syncTasksChecklistFromDisk(project.name, activeTask.slug)
        .catch(() => undefined);
    }

    const slug = activeTask?.slug;
    const worktreePath = slug
      ? this.deps.worktreeManager.getWorktreePath(project.name, slug)
      : null;
    const artifactsDirPath = slug
      ? this.deps.worktreeManager.getArtifactsPath(project.name, slug)
      : undefined;

    let herdrController: TaskHerdrSessionController | undefined;
    if (
      activeTask &&
      (activeTask.stage === 'coding' ||
        activeTask.stage === 'verifying' ||
        activeTask.stage === 'outcome_review')
    ) {
      herdrController = await this.deps.herdrLifecycle.ensureTaskHerdrController(
        project,
        activeTask,
      );
    } else if (slug) {
      herdrController = this.deps.herdrLifecycle.getExistingControllerWithRefreshedTimeout(
        project.name,
        slug,
      );
    }

    const wakeSenderId =
      activeTask?.approvalState.gate1?.approvedBy ??
      project.maintainers[0] ??
      activeTask?.requesterId ??
      'system';
    const anchor = activeTask
      ? this.deps.resolveThreadReplyAnchor(project.name, activeTask)
      : this.deps.resolveGenericThreadAnchor(project.name, event.threadId);

    await this.dispatchBoundThreadTurn({
      project,
      threadId: event.threadId,
      replyToMessageId: anchor,
      rootMessageId: anchor,
      senderId: wakeSenderId,
      messageText: event.delivery.content,
      origin: 'mailbox',
      initialStatus: 'Processing subagent update...',
      ...(activeTask ? { task: activeTask } : {}),
      worktreePath,
      ...(artifactsDirPath ? { artifactsDirPath } : {}),
      ...(herdrController ? { herdrController } : {}),
      includeRoleOverrides: true,
      allowBatchQuestions: true,
      releaseMailboxWake: releaseWake,
    });

    if (activeTask && (activeTask.stage === 'coding' || activeTask.stage === 'verifying')) {
      await this.deps
        .syncTasksChecklistFromDisk(project.name, activeTask.slug)
        .catch(() => undefined);
    }
  }

  public handleAsyncSubagentCompleted(event: AsyncSubagentCompletionEvent): void {
    addBoundedId(this.completedAsyncSubagentIds, event.subagentId);
    const releaseTracker = (): void => {
      const done = this.pendingAsyncSubagentResolvers.get(event.subagentId);
      if (done) {
        this.pendingAsyncSubagentResolvers.delete(event.subagentId);
        done();
      } else {
        this.deps.streamingCards.notifyThreadSettled(event.projectId, event.threadId);
      }
    };

    if (event.deliveryId && this.handledMailboxDeliveryIds.has(event.deliveryId)) {
      releaseTracker();
      return;
    }

    if (event.status === 'cancelled') {
      releaseTracker();
      return;
    }

    const description = event.description ?? event.label ?? 'background';
    const outputText =
      event.answerText.trim() || event.errorMessage?.trim() || '(no output)';
    const content =
      event.deliveryContent?.trim() ||
      [`Subagent ${event.subagentId} finished.`, description, outputText].join('\n');

    void this.handleMailboxDelivery({
      projectId: event.projectId,
      threadId: event.threadId,
      rootId:
        this.deps.orchestrator.getThreadRootId(event.projectId, event.threadId) ??
        'root00',
      ...(event.changeSlug ? { changeSlug: event.changeSlug } : {}),
      delivery: {
        id: event.deliveryId ?? `legacy-${event.subagentId}-${this.deps.now().getTime()}`,
        from: event.subagentId,
        to:
          this.deps.orchestrator.getThreadRootId(event.projectId, event.threadId) ??
          'root00',
        kind: event.deliveryKind ?? 'completion',
        description,
        content,
        createdAt: this.deps.now().getTime(),
        ...(event.changeSlug ? { changeSlug: event.changeSlug } : {}),
      },
      subagentStatus: event.status === 'error' ? 'failed' : 'idle',
      elapsedMs: event.elapsedMs,
    });
    releaseTracker();
  }

  public async handleStreamingStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const scope = typeof value.scope === 'string' ? value.scope.trim() : '';
    const dispatchAux = async (): Promise<FeishuCardActionResponse | undefined> => {
      const handler = this.deps.getAuxStopHandler();
      return handler ? handler(event) : undefined;
    };

    if (scope === 'dm' || scope === 'unbound_group') {
      const auxRes = await dispatchAux();
      if (auxRes) {
        return auxRes;
      }
      return {
        toast: { type: 'info', content: 'Stopped current execution' },
      };
    }

    const operatorId = event.operator?.open_id?.trim() ?? '';
    if (!operatorId) {
      return {
        toast: { type: 'error', content: 'Cannot verify operator identity.' },
      };
    }

    let projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
    let threadId = typeof value.threadId === 'string' ? value.threadId.trim() : '';

    const openMessageId = event.context?.open_message_id?.trim() ?? '';
    if ((!projectId || !threadId) && openMessageId) {
      const matched = this.deps.streamingCards.findByMessageId(openMessageId);
      if (matched) {
        if (!projectId) {
          projectId = matched.projectId;
        }
        if (!threadId) {
          threadId = matched.threadId;
        }
      }
    }
    if (!projectId && event.context?.open_chat_id?.trim()) {
      const bound = this.deps.store.findProjectByChatId(
        event.context.open_chat_id.trim(),
      );
      if (bound) {
        projectId = bound.name;
      }
    }

    if (!projectId || !threadId) {
      const auxRes = await dispatchAux();
      if (auxRes) {
        return auxRes;
      }
      return {
        toast: { type: 'info', content: 'Stopped current execution' },
      };
    }

    if (!this.deps.isProjectMemberOrMaintainer(projectId, operatorId)) {
      return {
        toast: {
          type: 'error',
          content:
            'Permission denied: Only project group members may stop execution.',
        },
      };
    }

    this.deps.orchestrator.setThreadTurnEventObserver(projectId, threadId, undefined);
    await this.deps.orchestrator.interruptThreadExecution(projectId, threadId);
    await this.deps.streamingCards.interruptThread(projectId, threadId);

    return {
      toast: { type: 'info', content: 'Stopped current execution' },
    };
  }

  public disposeAll(): void {
    for (const cancel of [...this.quiescenceCancelers]) {
      cancel();
    }
    this.quiescenceCancelers.clear();
    for (const resolver of this.pendingAsyncSubagentResolvers.values()) {
      resolver();
    }
    this.pendingAsyncSubagentResolvers.clear();
    this.trackedQuiescentThreads.clear();
  }
}

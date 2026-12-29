import {
  AgentRuntimeError,
  type AsyncSubagentCompletionEvent,
  type MailboxWakeEvent,
  type OrchestratorTurnResult,
  type TaskHerdrSessionController,
  type ThreadOrchestratorManager,
} from '../agents/index.js';
import {
  isVerifiedMaintainer,
  type SingleRepoMerger,
  type SingleWorktreeManager,
} from '../execution/index.js';
import {
  ApprovalCardsController,
  STREAMING_CARD_ACTIONS,
  ThreadProgressCardController,
  defaultStreamingReplyFoldRegistry,
  handleStreamingReplyFoldAction,
  type MaintainerRecipient,
  type StreamingReplyFoldRegistry,
  type ThreadProgressCardState,
} from '../feishu/cards/index.js';
import {
  SpecCloudDocsMirror,
  type ApprovalPhase,
} from '../feishu/docs/index.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import {
  resolveFeishuWebOrigin,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
  type WorkflowStageVerb,
} from '../feishu/types.js';
import {
  assertSafeIdentifier,
  isActiveChangeStage,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import { ApprovalLifecycleManager } from './approval-lifecycle.js';
import { WORKFLOW_STAGE_VERB_TO_LIFECYCLE } from './bot-control.js';
import { CloseoutLifecycleManager } from './closeout-lifecycle.js';
import { WorkflowError } from './errors.js';
import { HerdrLifecycleManager } from './herdr-lifecycle.js';
import { ProgressCardLifecycleManager } from './progress-lifecycle.js';
import {
  ThreadStreamingCardRegistry,
  extractThreadPrefixedRootMessageId,
  normalizeFeishuThreadContainerId,
  type AuxStreamingStopHandler,
} from './thread-messaging.js';
import {
  WorkflowTurnDispatcher,
  type DispatchBoundThreadTurnInput,
} from './turn-dispatcher.js';
import {
  SILENT_WORKFLOW_LOGGER,
  type ApprovalCardSubmissionInput,
  type ApprovalCardSubmissionResult,
  type GateWorkflowEngineOptions,
  type PairedRevertRequest,
  type PairedRevertResult,
  type ProjectDashboardPort,
  type TaskIntakeInput,
  type WorkflowJobFailure,
  type WorkflowLogger,
} from './types.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * End-to-end single-worktree workflow engine facade coordinating:
 * - `ApprovalLifecycleManager`: point-first TextFold Markdown parsing, inline screenshot uploads,
 *   in-thread `ApprovalCard` publishing, `review-<phase>-r<round>.md` persistence, and post-restart
 *   `hydrateThreadCard` re-hydration.
 * - `ProgressCardLifecycleManager`: unified `ThreadProgressCardController` instantiation, Pin/Unpin,
 *   15s `tasks.md` checklist disk polling, and terminal pruning.
 * - `HerdrLifecycleManager`: per-workflow `TaskHerdrSessionController` supervision (`herdr --session specovo`).
 * - `WorkflowTurnDispatcher`: unified 5-site bound-thread streaming turn execution, Mailbox queue,
 *   bounded async `Subagent` completion tracking, and event-driven quiescence notifications.
 * - `CloseoutLifecycleManager`: serialized closeout, Cloud Docs `spec/` archive sync, `Merged` Delivery
 *   Card broadcast, workflow abandonment, blocked retries, and 2-step `git revert`.
 */
export class GateWorkflowEngine {
  private readonly options: GateWorkflowEngineOptions;
  private readonly store: SpecovoStore;
  private readonly worktreeManager: SingleWorktreeManager;
  private readonly orchestrator: ThreadOrchestratorManager;
  private readonly foldRegistry: StreamingReplyFoldRegistry;
  private readonly logger: WorkflowLogger;
  private readonly nowFn: () => Date;
  private dashboard?: ProjectDashboardPort;
  private auxStopHandler?: AuxStreamingStopHandler;

  private readonly mirrors = new Map<string, SpecCloudDocsMirror>();
  private readonly threadAnchors = new Map<string, string>();
  private readonly threadAnchorsByThread = new Map<string, string>();
  private readonly streamingCards: ThreadStreamingCardRegistry;
  private readonly taskQueues = new Map<string, Promise<void>>();
  private readonly startingSlugs = new Set<string>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly failures: WorkflowJobFailure[] = [];
  private disposed = false;

  private readonly herdrLifecycle: HerdrLifecycleManager;
  private readonly progressLifecycle: ProgressCardLifecycleManager;
  private readonly approvalLifecycle: ApprovalLifecycleManager;
  private readonly turnDispatcher: WorkflowTurnDispatcher;
  private readonly closeoutLifecycle: CloseoutLifecycleManager;

  public constructor(options: GateWorkflowEngineOptions) {
    this.options = options;
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
    this.orchestrator = options.orchestrator;
    this.foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
    this.logger = options.logger ?? SILENT_WORKFLOW_LOGGER;
    this.nowFn = options.now ?? (() => new Date());
    this.dashboard = options.dashboard;
    this.auxStopHandler = options.auxStopHandler;
    this.streamingCards = new ThreadStreamingCardRegistry({
      specovoHome: options.store.homeDir,
    });

    this.herdrLifecycle = new HerdrLifecycleManager({
      store: this.store,
      worktreeManager: this.worktreeManager,
      orchestrator: this.orchestrator,
      useHerdrSupervisor: Boolean(options.useHerdrSupervisor),
      ...(options.herdrSessionName ? { herdrSessionName: options.herdrSessionName } : {}),
      logger: this.logger,
    });

    this.progressLifecycle = new ProgressCardLifecycleManager({
      store: this.store,
      worktreeManager: this.worktreeManager,
      getClient: (projectId) => this.options.getClient(projectId),
      ...(options.getBotName ? { getBotName: options.getBotName } : {}),
      resolveDocUrl: (projectId, token) => this.resolveDocUrl(projectId, token),
      resolveThreadReplyAnchor: (projectId, task) =>
        this.resolveThreadReplyAnchor(projectId, task),
      getThreadAnchor: (projectId, slug) => this.getThreadAnchor(projectId, slug),
      isProjectMemberOrMaintainer: (projectId, openId) =>
        this.isProjectMemberOrMaintainer(projectId, openId),
      onAbandonRequested: (projectId, slug, operatorId) => {
        this.deferTaskJob(projectId, slug, 'abandon', () =>
          this.closeoutLifecycle.abandonTaskInternal(projectId, slug, operatorId, {
            skipProgressCardUpdate: true,
          }),
        );
      },
      onRetryRequested: (projectId, slug, operatorId, guidanceText) => {
        this.deferRetryWake(projectId, slug, () =>
          this.closeoutLifecycle.retryTaskInternal(
            projectId,
            slug,
            operatorId,
            guidanceText,
          ),
        );
      },
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
        : {}),
      ...(options.progressHeartbeatIntervalMs !== undefined
        ? { progressHeartbeatIntervalMs: options.progressHeartbeatIntervalMs }
        : {}),
      now: this.nowFn,
      logger: this.logger,
    });

    this.turnDispatcher = new WorkflowTurnDispatcher({
      store: this.store,
      worktreeManager: this.worktreeManager,
      orchestrator: this.orchestrator,
      streamingCards: this.streamingCards,
      herdrLifecycle: this.herdrLifecycle,
      ...(options.botControl ? { botControl: options.botControl } : {}),
      ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
      getClient: (projectId) => this.options.getClient(projectId),
      ...(options.getBotName ? { getBotName: options.getBotName } : {}),
      getAuxStopHandler: () => this.resolveAuxStopHandler(),
      resolveThreadReplyAnchor: (projectId, task) =>
        this.resolveThreadReplyAnchor(projectId, task),
      resolveGenericThreadAnchor: (projectId, threadId) =>
        this.resolveGenericThreadAnchor(projectId, threadId),
      isProjectMemberOrMaintainer: (projectId, openId) =>
        this.isProjectMemberOrMaintainer(projectId, openId),
      syncTasksChecklistFromDisk: (projectId, slug) =>
        this.progressLifecycle.syncTasksChecklistFromDisk(projectId, slug),
      updateProgressCard: (projectId, slug, patch) =>
        this.progressLifecycle.updateProgressCard(projectId, slug, patch),
      syncTaskOutbound: (projectId, slug) => this.syncTaskOutbound(projectId, slug),
      enqueueTaskJob: (projectId, slug, label, fn) =>
        this.enqueueTaskJob(projectId, slug, label, fn),
      markTaskBlocked: (projectId, slug, summary) =>
        this.markTaskBlocked(projectId, slug, summary),
      track: (promise) => this.track(promise),
      recordFailure: (projectId, slug, job, error) =>
        this.recordFailure(projectId, slug, job, error),
      isDisposed: () => this.disposed,
      now: this.nowFn,
      logger: this.logger,
    });

    this.approvalLifecycle = new ApprovalLifecycleManager({
      store: this.store,
      worktreeManager: this.worktreeManager,
      getClient: (projectId) => this.options.getClient(projectId),
      getMirror: (projectId) => this.getMirror(projectId),
      ...(options.getBotName ? { getBotName: options.getBotName } : {}),
      resolveDocUrl: (projectId, token) => this.resolveDocUrl(projectId, token),
      registerThreadAnchor: (projectId, slug, rootMessageId) =>
        this.registerThreadAnchor(projectId, slug, rootMessageId),
      getThreadAnchor: (projectId, slug) => this.getThreadAnchor(projectId, slug),
      resolveThreadReplyAnchor: (projectId, task) =>
        this.resolveThreadReplyAnchor(projectId, task),
      listMaintainerRecipients: (projectId) => this.listMaintainerRecipients(projectId),
      resolveMemberName: (projectId, openId) => this.resolveName(projectId, openId),
      isProjectMemberOrMaintainer: (projectId, openId) =>
        this.isProjectMemberOrMaintainer(projectId, openId),
      isWorkflowThreadBusy: (projectId, slug) =>
        this.turnDispatcher.isWorkflowThreadBusy(projectId, slug),
      onApprovalVerified: (session, wakeEvent) =>
        this.turnDispatcher.onApprovalVerified(session, wakeEvent),
      updateProgressCard: (projectId, slug, patch) =>
        this.progressLifecycle.updateProgressCard(projectId, slug, patch),
      syncTaskOutbound: (projectId, slug) => this.syncTaskOutbound(projectId, slug),
      enqueueApprovalJob: (_queues, projectId, slug, label, fn) =>
        this.enqueueTaskJob(projectId, slug, label, fn),
      now: this.nowFn,
      logger: this.logger,
    });

    this.closeoutLifecycle = new CloseoutLifecycleManager({
      store: this.store,
      worktreeManager: this.worktreeManager,
      merger: options.merger,
      orchestrator: this.orchestrator,
      streamingCards: this.streamingCards,
      approvalLifecycle: this.approvalLifecycle,
      progressLifecycle: this.progressLifecycle,
      herdrLifecycle: this.herdrLifecycle,
      turnDispatcher: this.turnDispatcher,
      getClient: (projectId) => this.options.getClient(projectId),
      getMirror: (projectId) => this.getMirror(projectId),
      ...(options.getBotName ? { getBotName: options.getBotName } : {}),
      resolveDocUrl: (projectId, token) => this.resolveDocUrl(projectId, token),
      resolveName: (projectId, openId) => this.resolveName(projectId, openId),
      resolveThreadReplyAnchor: (projectId, task) =>
        this.resolveThreadReplyAnchor(projectId, task),
      isProjectMemberOrMaintainer: (projectId, openId) =>
        this.isProjectMemberOrMaintainer(projectId, openId),
      syncTaskOutbound: (projectId, slug) => this.syncTaskOutbound(projectId, slug),
      pruneTerminalAnchors: (projectId, slug, threadId) =>
        this.pruneTerminalAnchors(projectId, slug, threadId),
      enqueueTaskJob: (projectId, slug, label, fn) =>
        this.enqueueTaskJob(projectId, slug, label, fn),
      track: (promise) => this.track(promise),
      recordFailure: (projectId, slug, job, error) =>
        this.recordFailure(projectId, slug, job, error),
      now: this.nowFn,
      logger: this.logger,
    });

    this.orchestrator.setMailboxDeliveryHandler((event) =>
      this.handleMailboxDelivery(event),
    );
    this.orchestrator.setAsyncSubagentCompletionHandler((event) =>
      this.handleAsyncSubagentCompleted(event),
    );
  }

  // ---------------------------------------------------------------------------
  // Wiring & accessors
  // ---------------------------------------------------------------------------

  public attachDashboard(port: ProjectDashboardPort | undefined): void {
    this.dashboard = port;
  }

  public attachAuxStopHandler(handler: AuxStreamingStopHandler | undefined): void {
    this.auxStopHandler = handler;
  }

  private resolveAuxStopHandler(): AuxStreamingStopHandler | undefined {
    const direct = this.auxStopHandler;
    const botControl = this.options.botControl;
    if (!direct && !botControl) {
      return undefined;
    }
    return async (event) => {
      if (direct) {
        const res = await direct(event);
        if (res !== undefined) {
          return res;
        }
      }
      return botControl?.dispatchAuxStopAction(event);
    };
  }

  public getClient(projectId: string): FeishuSdkClient {
    return this.options.getClient(projectId);
  }

  public getMirror(projectId: string): SpecCloudDocsMirror {
    if (this.options.getMirror) {
      return this.options.getMirror(projectId);
    }
    assertSafeIdentifier(projectId, 'projectId');
    let mirror = this.mirrors.get(projectId);
    if (!mirror) {
      const project = this.store.readProjectConfig(projectId);
      const savedSnapshot = this.store.readProjectCloudDocsMirrorSnapshot(projectId);
      const effectiveOrigin =
        this.options.cloudDocsDomainOrigin ??
        resolveFeishuWebOrigin(this.store.readFeishuConfig());
      mirror = new SpecCloudDocsMirror({
        client: this.options.getClient(projectId),
        projectId,
        ...(project.cloudDocsRootToken
          ? { rootFolderToken: project.cloudDocsRootToken }
          : {}),
        ...(savedSnapshot ? { initialSnapshot: savedSnapshot } : {}),
        onSnapshotChanged: (snap) => {
          this.store.writeProjectCloudDocsMirrorSnapshot(projectId, snap);
        },
        domainOrigin: effectiveOrigin,
      });
      this.mirrors.set(projectId, mirror);
    }
    return mirror;
  }

  public getStreamingCardRegistry(): ThreadStreamingCardRegistry {
    return this.streamingCards;
  }

  public registerThreadAnchorByThread(
    projectId: string,
    threadId: string,
    rootMessageId: string,
  ): void {
    const cleanProject = projectId.trim();
    const cleanThread = threadId.trim();
    const cleanRoot = rootMessageId.trim();
    if (cleanProject && cleanThread && cleanRoot) {
      this.threadAnchorsByThread.set(`${cleanProject}::${cleanThread}`, cleanRoot);
    }
  }

  public trackThreadQuiescence(projectId: string, threadId: string): void {
    this.turnDispatcher.trackThreadQuiescence(projectId, threadId);
  }

  public registerThreadAnchor(
    projectId: string,
    slug: string,
    rootMessageId: string,
  ): void {
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    const trimmed = rootMessageId.trim();
    if (trimmed.length > 0) {
      this.threadAnchors.set(this.taskKey(projectId, slug), trimmed);
      try {
        const task = this.store.getWorkflowState(projectId, slug);
        if (task?.threadId) {
          this.registerThreadAnchorByThread(projectId, task.threadId, trimmed);
        }
      } catch {
        // Non-fatal if workflow state has not been persisted yet.
      }
    }
  }

  public getThreadAnchor(projectId: string, slug: string): string | undefined {
    return this.threadAnchors.get(this.taskKey(projectId, slug));
  }

  private pruneTerminalAnchors(
    projectId: string,
    slug: string,
    threadId: string,
  ): void {
    this.threadAnchors.delete(this.taskKey(projectId, slug));
    const cleanThread = threadId.trim();
    if (!cleanThread) {
      return;
    }
    const hasOtherActiveWorkflowOnThread = this.store
      .listWorkflows(projectId)
      .some(
        (wf) =>
          wf.slug !== slug &&
          wf.threadId === cleanThread &&
          isActiveChangeStage(wf.stage),
      );
    if (!hasOtherActiveWorkflowOnThread) {
      this.threadAnchorsByThread.delete(`${projectId}::${cleanThread}`);
    }
  }

  public getProgressCard(
    projectId: string,
    slug: string,
  ): ThreadProgressCardController | undefined {
    return this.progressLifecycle.getProgressCard(projectId, slug);
  }

  public getActiveApprovalSession(
    projectId: string,
    slug: string,
    gateOrPhase: GateKind | ApprovalPhase,
  ): ApprovalCardsController | undefined {
    return this.approvalLifecycle.getActiveApprovalSession(
      projectId,
      slug,
      gateOrPhase,
    );
  }

  public getRecentFailures(): readonly WorkflowJobFailure[] {
    return [...this.failures];
  }

  /**
   * Resolves once every queued job, background execution, subagent Mailbox wakeup,
   * and deferred decision settles.
   */
  public async whenIdle(maxIterations = 500): Promise<void> {
    for (let i = 0; i < maxIterations; i += 1) {
      if (this.inflight.size > 0) {
        await Promise.allSettled([...this.inflight]);
        continue;
      }
      const activeThreads = this.turnDispatcher.getActiveTrackedThreads();
      if (activeThreads.length === 0) {
        return;
      }
      await Promise.race([
        Promise.all(
          activeThreads.map((t) =>
            this.turnDispatcher.waitForThreadQuiescence(t.projectId, t.threadId, 50),
          ),
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 15)),
      ]);
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.turnDispatcher.disposeAll();
    this.progressLifecycle.disposeAll();
    await this.herdrLifecycle.disposeAll();
    await this.streamingCards.closeAll();
    await this.whenIdle();
  }

  // ---------------------------------------------------------------------------
  // Single-Worktree Intake & Stage Transitions
  // ---------------------------------------------------------------------------

  public async startWorkflowIntake(input: TaskIntakeInput): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');
    const project = this.store.readProjectConfig(input.projectId);
    const slugLockKey = `${project.name}:${input.slug}`;
    if (this.startingSlugs.has(slugLockKey)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow slug "${input.slug}" is already being initialized in project "${project.name}". Choose a different semantic slug.`,
      );
    }
    this.startingSlugs.add(slugLockKey);

    try {
      await this.worktreeManager.assertWorkflowSlugAvailable({
        project,
        slug: input.slug,
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      });

      return await this.enqueueTaskJob(project.name, input.slug, 'intake', async () => {
        await this.worktreeManager.assertWorkflowSlugAvailable({
          project,
          slug: input.slug,
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        });
        const provision = await this.worktreeManager.provisionWorktree({
          project,
          slug: input.slug,
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
          ...(input.plannedCapabilities
            ? { plannedCapabilities: input.plannedCapabilities }
            : {}),
        });
        const nowIso = this.nowFn().toISOString();
        const task = this.store.writeWorkflowState({
          slug: input.slug,
          project: project.name,
          ...(input.title ? { title: input.title } : {}),
          threadId: input.threadId,
          requesterId: input.requesterId,
          ...(input.requesterName ? { requesterName: input.requesterName } : {}),
          stage: 'intake',
          branch: provision.branch,
          codeBaseRef: provision.baseRef,
          codeBaseSha: provision.baseCommitSha,
          ...(provision.targetBranch ? { codeTargetBranch: provision.targetBranch } : {}),
          revisionRound: 0,
          flaggedDecisions: [],
          checkedDecisions: [],
          approvalState: {},
          ...(provision.overlaps.length > 0
            ? { overlappingSlugs: provision.overlaps.map((o) => o.siblingSlug) }
            : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        this.registerThreadAnchor(project.name, input.slug, input.rootMessageId);
        await this.progressLifecycle.updateProgressCard(project.name, input.slug, {
          stage: 'intake',
        });
        await this.syncTaskOutbound(project.name, input.slug);
        return task;
      });
    } finally {
      this.startingSlugs.delete(slugLockKey);
    }
  }

  public async setWorkflowStage(input: {
    readonly projectId: string;
    readonly slug?: string;
    readonly senderId: string;
    readonly threadId: string;
    readonly rootMessageId?: string;
    readonly stageVerb: WorkflowStageVerb;
    readonly workflowStage?: WorkflowStage;
    readonly note?: string;
  }): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    const cleanThreadId = input.threadId.trim();
    const workflows = this.store.listWorkflows(input.projectId);
    const activeWf = input.slug?.trim()
      ? workflows.find(
          (wf) =>
            wf.slug === input.slug!.trim() &&
            wf.threadId === cleanThreadId &&
            isActiveChangeStage(wf.stage),
        )
      : workflows.find(
          (wf) => wf.threadId === cleanThreadId && isActiveChangeStage(wf.stage),
        );

    if (!activeWf) {
      throw new WorkflowError(
        'WORKFLOW_NOT_FOUND',
        `No active workflow is attached to thread "${cleanThreadId}" in project "${input.projectId}".`,
      );
    }

    const nextStage: WorkflowStage =
      input.workflowStage ?? WORKFLOW_STAGE_VERB_TO_LIFECYCLE[input.stageVerb];
    if (input.rootMessageId?.trim()) {
      this.registerThreadAnchor(
        input.projectId,
        activeWf.slug,
        input.rootMessageId.trim(),
      );
    }

    return this.enqueueTaskJob(
      input.projectId,
      activeWf.slug,
      `stage-${input.stageVerb}`,
      async () => {
        const latestWf = this.store.readWorkflowState(input.projectId, activeWf.slug);
        if (!isActiveChangeStage(latestWf.stage)) {
          throw new WorkflowError(
            'INVALID_STAGE',
            `Workflow "${activeWf.slug}" is already "${latestWf.stage}" and cannot advance to "${input.stageVerb}".`,
          );
        }

        const nowIso = this.nowFn().toISOString();
        const updated = this.store.updateWorkflowState(
          input.projectId,
          activeWf.slug,
          (current) => ({
            ...current,
            stage: nextStage,
            updatedAt: nowIso,
          }),
        );

        const exceptPhase: ApprovalPhase | undefined =
          nextStage === 'plan_review'
            ? 'plan'
            : nextStage === 'outcome_review'
              ? 'acceptance'
              : undefined;
        await this.approvalLifecycle.lockOpenApprovalCards(
          input.projectId,
          activeWf.slug,
          `Closed — workflow advanced to ${input.stageVerb}`,
          {
            ...(exceptPhase ? { exceptPhase } : {}),
            previousTask: latestWf,
          },
        );

        if (
          (nextStage === 'coding' || nextStage === 'verifying') &&
          this.options.useHerdrSupervisor
        ) {
          const project = this.store.readProjectConfig(input.projectId);
          await this.herdrLifecycle.ensureTaskHerdrController(project, updated);
        }

        const checklist = await this.progressLifecycle.readWorktreeTasksChecklist(
          input.projectId,
          activeWf.slug,
        );
        const trimmedNote = input.note?.trim();
        await this.progressLifecycle.updateProgressCard(input.projectId, activeWf.slug, {
          stage: nextStage,
          ...(nextStage !== 'blocked' ? { errorSummary: undefined } : {}),
          ...(trimmedNote !== undefined ? { currentAction: trimmedNote || undefined } : {}),
          ...(checklist.length > 0 ? { checklist } : {}),
        });
        await this.syncTaskOutbound(input.projectId, activeWf.slug);
        return updated;
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Collaborator facades (Approval, Progress, Herdr, Turn Dispatch, Closeout)
  // ---------------------------------------------------------------------------

  public submitApprovalCard(
    input: ApprovalCardSubmissionInput,
  ): Promise<ApprovalCardSubmissionResult> {
    return this.approvalLifecycle.submitApprovalCard(input);
  }

  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === 'string' ? value.action : '';

    if (action === STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL) {
      return handleStreamingReplyFoldAction(event, this.foldRegistry);
    }
    if (action === STREAMING_CARD_ACTIONS.STOP) {
      return this.handleStreamingStopAction(event);
    }
    if (action.startsWith('approval.')) {
      return this.approvalLifecycle.handleApprovalCardAction(event);
    }
    if (action.startsWith('progress.')) {
      return this.progressLifecycle.handleProgressCardAction(event);
    }
    return { toast: { type: 'warning', content: 'Unrecognized card action.' } };
  }

  public handleStreamingStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    return this.turnDispatcher.handleStreamingStopAction(event);
  }

  public dispatchBoundThreadTurn(
    input: DispatchBoundThreadTurnInput,
  ): Promise<OrchestratorTurnResult> {
    return this.turnDispatcher.dispatchBoundThreadTurn(input);
  }

  public handleMailboxDelivery(event: MailboxWakeEvent): Promise<void> {
    return this.turnDispatcher.handleMailboxDelivery(event);
  }

  public handleAsyncSubagentCompleted(event: AsyncSubagentCompletionEvent): void {
    this.turnDispatcher.handleAsyncSubagentCompleted(event);
  }

  public ensureHerdrControllerIfActive(
    projectId: string,
    slug: string,
  ): Promise<TaskHerdrSessionController | undefined> {
    return this.herdrLifecycle.ensureHerdrControllerIfActive(projectId, slug);
  }

  public ensureProgressCard(
    projectId: string,
    slug: string,
  ): Promise<ThreadProgressCardController | undefined> {
    return this.progressLifecycle.ensureProgressCard(projectId, slug);
  }

  public syncTasksChecklistFromDisk(projectId: string, slug: string): Promise<boolean> {
    return this.progressLifecycle.syncTasksChecklistFromDisk(projectId, slug);
  }

  public finishWorkflow(input: {
    projectId: string;
    slug: string;
    operatorId: string;
    targetBranch?: string;
    commitSha?: string;
    noMerge?: boolean;
    allowGlobalAdmin?: boolean;
  }): Promise<WorkflowState> {
    return this.closeoutLifecycle.finishWorkflow(input);
  }

  public async abandonTask(
    projectId: string,
    slug: string,
    operatorId: string,
    options?: {
      skipProgressCardUpdate?: boolean;
      deferOutboundSync?: boolean;
      callerThreadId?: string;
      allowGlobalAdmin?: boolean;
    },
  ): Promise<void> {
    await this.enqueueTaskJob(projectId, slug, 'abandon', () =>
      this.closeoutLifecycle.abandonTaskInternal(projectId, slug, operatorId, options),
    );
  }

  public revertMergedTask(
    request: PairedRevertRequest,
    options?: { deferOutboundSync?: boolean },
  ): Promise<PairedRevertResult> {
    return this.closeoutLifecycle.revertMergedTask(request, options);
  }

  public async refreshProjectDashboard(projectId: string): Promise<void> {
    if (!this.dashboard) {
      return;
    }
    try {
      await this.dashboard.refreshProjectDashboard(projectId);
    } catch (error) {
      this.logger.warn('Project Dashboard refresh failed', {
        projectId,
        error: errorMessage(error),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Shared internal helpers & per-workflow serialized job queue
  // ---------------------------------------------------------------------------

  private resolveDocUrl(projectId: string, token: string): string {
    const trimmed = token.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    try {
      return this.getMirror(projectId).getDocUrl(trimmed);
    } catch {
      const origin = this.options.cloudDocsDomainOrigin ?? 'https://feishu.cn';
      return `${origin.replace(/\/+$/, '')}/docx/${encodeURIComponent(trimmed)}`;
    }
  }

  private resolveGenericThreadAnchor(projectId: string, threadId: string): string {
    const byThread = this.threadAnchorsByThread.get(`${projectId}::${threadId}`);
    if (byThread) {
      return byThread;
    }
    const openMsgId = this.streamingCards.get(projectId, threadId)?.getMessageId();
    if (openMsgId) {
      return openMsgId;
    }
    const cursorMsgId = this.store.readThreadCursor(projectId, threadId)?.lastMessageId;
    if (cursorMsgId && cursorMsgId.startsWith('om_')) {
      return cursorMsgId;
    }
    return (
      extractThreadPrefixedRootMessageId(threadId) ??
      normalizeFeishuThreadContainerId(threadId)
    );
  }

  private resolveThreadReplyAnchor(projectId: string, task: WorkflowState): string {
    return (
      this.getThreadAnchor(projectId, task.slug) ??
      task.approvalCardMessageId ??
      task.progressCardMessageId ??
      normalizeFeishuThreadContainerId(task.threadId)
    );
  }

  private async syncTaskOutbound(projectId: string, _slug: string): Promise<void> {
    await this.refreshProjectDashboard(projectId);
  }

  private async markTaskBlocked(
    projectId: string,
    slug: string,
    summary: string,
  ): Promise<void> {
    let blockedFromStage: WorkflowStage | undefined;
    try {
      const updated = this.store.updateWorkflowState(projectId, slug, (current) => {
        if (!isActiveChangeStage(current.stage)) {
          return current;
        }
        const prevStage =
          current.stage !== 'blocked' ? current.stage : current.blockedFromStage;
        return {
          ...current,
          stage: 'blocked',
          ...(prevStage ? { blockedFromStage: prevStage } : {}),
          updatedAt: this.nowFn().toISOString(),
        };
      });
      blockedFromStage = updated.blockedFromStage;
    } catch (error) {
      this.logger.error('Failed to persist blocked stage', {
        error: errorMessage(error),
      });
    }
    const sanitizedSummary = sanitizeFeishuErrorMessage(summary);
    await this.progressLifecycle.updateProgressCard(projectId, slug, {
      stage: 'blocked',
      ...(blockedFromStage ? { blockedFromStage } : {}),
      errorSummary: sanitizedSummary,
    });
    await this.syncTaskOutbound(projectId, slug);
  }

  private isProjectMemberOrMaintainer(projectId: string, openId: string): boolean {
    const clean = openId.trim();
    if (!clean) {
      return false;
    }
    const project = this.store.getProject(projectId);
    if (!project) {
      return false;
    }
    return isVerifiedMaintainer(project, clean) || project.members.includes(clean);
  }

  private async listMaintainerRecipients(
    projectId: string,
  ): Promise<MaintainerRecipient[]> {
    const project = this.store.readProjectConfig(projectId);
    return Promise.all(
      project.maintainers.map(async (openId) => ({
        openId,
        name: await this.resolveName(projectId, openId),
      })),
    );
  }

  private async resolveName(projectId: string, openId: string): Promise<string> {
    if (!this.options.resolveMemberName) {
      return openId;
    }
    try {
      const name = await this.options.resolveMemberName(projectId, openId);
      return name.trim() || openId;
    } catch {
      return openId;
    }
  }

  private taskKey(projectId: string, slug: string): string {
    return `${projectId}/${slug}`;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    void promise.then(
      () => this.inflight.delete(promise),
      () => this.inflight.delete(promise),
    );
    return promise;
  }

  private recordFailure(
    projectId: string,
    slug: string,
    job: string,
    error: unknown,
  ): void {
    const failure: WorkflowJobFailure = {
      projectId,
      slug,
      job,
      message: errorMessage(error),
      at: this.nowFn().toISOString(),
    };
    this.failures.push(failure);
    if (this.failures.length > 200) {
      this.failures.shift();
    }
    this.logger.error('Workflow job failed', { ...failure });
  }

  private enqueueTaskJob<T>(
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.enqueueOnMap(this.taskQueues, projectId, slug, label, fn);
  }

  private enqueueOnMap<T>(
    queues: Map<string, Promise<void>>,
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = this.taskKey(projectId, slug);
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.then(
      () => undefined,
      (error: unknown) => {
        this.recordFailure(projectId, slug, label, error);
      },
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) {
        queues.delete(key);
      }
    });
    this.track(settled);
    return run;
  }

  private deferTaskJob(
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<void>,
  ): void {
    void this.enqueueTaskJob(projectId, slug, label, fn).catch(async (error: unknown) => {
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
      await this.markTaskBlocked(
        projectId,
        slug,
        `${label} failed: ${errorMessage(error)}`,
      );
    });
  }

  private deferRetryWake(
    projectId: string,
    slug: string,
    fn: () => Promise<void>,
  ): void {
    const run = fn().catch(async (error: unknown) => {
      this.recordFailure(projectId, slug, 'retry', error);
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
      await this.markTaskBlocked(
        projectId,
        slug,
        `retry failed: ${errorMessage(error)}`,
      );
    });
    this.track(run);
  }
}

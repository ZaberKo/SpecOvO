import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRuntimeError,
  TaskHerdrSessionController,
  type AsyncSubagentCompletionEvent,
  type MailboxWakeEvent,
  type PendingSubagentQuestion,
  type ProgressHeartbeatEvent,
  type SandboxedBashExecutor,
  type SpecApplyExecutionHandle,
  type ThreadOrchestratorManager,
} from '../agents/index.js';
import {
  buildApprovalVerifiedWakePrompt,
  buildRevisionRequestedWakePrompt,
} from '../agents/prompts.js';
import {
  BwrapSandbox,
  KeyedAsyncMutex,
  getRefSha,
  getSymbolicHeadBranch,
  isVerifiedMaintainer,
  resolveSpecTreeRoot,
  type SingleRepoMerger,
  type SingleWorktreeManager,
} from '../execution/index.js';
import {
  ApprovalCardsController,
  STREAMING_CARD_ACTIONS,
  ThreadProgressCardController,
  assertValidCardV2Schema,
  buildMaintainerApprovalCard,
  buildThreadProgressCard,
  defaultStreamingReplyFoldRegistry,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  handleStreamingReplyFoldAction,
  parseTasksMarkdownChecklist,
  sanitizeCardUrl,
  type ApprovalVerifiedWakeEvent,
  type FlaggedDecisionItem,
  type GateApprovalResolution,
  type MaintainerRecipient,
  type RevisionRequestedWakeEvent,
  type StreamingReplyFoldRegistry,
  type ThreadProgressCardState,
} from '../feishu/cards/index.js';
import {
  CloudDocBatchCommentsClient,
  SpecCloudDocsMirror,
  approvalPhaseToGateKind,
  publishSinglePageReviewDoc,
  reviewSubmissionToSinglePageDocInput,
  validateReviewSubmission,
  type ApprovalPhase,
  type ReviewSubmission,
} from '../feishu/docs/index.js';
import {
  resolveFeishuWebOrigin,
  type CardKitV2Card,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
  type RiskTier,
  type WorkflowStageVerb,
} from '../feishu/types.js';
import {
  assertSafeIdentifier,
  atomicWriteFile,
  type GateApprovalRecord,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import { WORKFLOW_STAGE_VERB_TO_LIFECYCLE } from './bot-control.js';
import {
  hasChangeTasksMarkdown,
  listChangedLivingSpecPaths,
  resolveChangeDir,
} from './change-package.js';
import { WorkflowError, type WorkflowErrorCode } from './errors.js';
import {
  ThreadStreamingCardRegistry,
  dispatchAuxStreamingStopAction,
  replyInThread,
  streamOrchestratorTurnInThread,
} from './thread-messaging.js';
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

interface ApprovalSessionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly slug: string;
  readonly phase: ApprovalPhase;
  readonly gate: GateKind;
  readonly round: number;
  readonly controller: ApprovalCardsController;
}

const TERMINAL_STAGES = new Set<WorkflowStage>(['merged', 'abandoned', 'reverted']);
const CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS = 1_700_000_000_000;

interface HydratableApprovalController {
  threadCardRecord?: {
    cardId: string;
    messageId?: string;
    replyToMessageId: string;
    phase: ApprovalPhase;
    revisionRound: number;
    sequence: number;
  } | null;
  threadCheckedSet?: Set<string>;
}

function buildMergedDeliveryCard(params: {
  readonly slug: string;
  readonly title?: string;
  readonly targetBranch?: string;
  readonly codeCommitSha?: string;
  readonly requesterLabel?: string;
  readonly specDocUrl?: string;
  readonly reviewDocUrl?: string;
}): CardKitV2Card {
  const safeSlug = escapeCardMarkdownText(params.slug);
  const cleanTitle = params.title?.trim();
  const titleMarkdown =
    cleanTitle && cleanTitle !== params.slug
      ? `**${escapeCardMarkdownText(cleanTitle)}** \`${safeSlug}\``
      : `**${safeSlug}** \`${safeSlug}\``;

  const metaParts: string[] = [];
  if (params.targetBranch?.trim()) {
    metaParts.push(`\`${escapeCardMarkdownText(params.targetBranch.trim())}\``);
  }
  if (params.codeCommitSha?.trim()) {
    metaParts.push(`\`${escapeCardMarkdownText(params.codeCommitSha.trim().slice(0, 7))}\``);
  }
  if (params.requesterLabel?.trim()) {
    metaParts.push(escapeCardMarkdownText(params.requesterLabel.trim()));
  }
  const safeSpecUrl = sanitizeCardUrl(params.specDocUrl);
  if (safeSpecUrl) {
    metaParts.push(`[Synced Spec](${safeSpecUrl})`);
  }
  const safeReviewUrl = sanitizeCardUrl(params.reviewDocUrl);
  if (safeReviewUrl) {
    metaParts.push(`[Review Doc](${safeReviewUrl})`);
  }

  const card: CardKitV2Card = {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
      summary: {
        content: `Merged: ${cleanTitle || params.slug}`,
      },
    },
    body: {
      vertical_spacing: 'small',
      elements: [
        {
          tag: 'column_set',
          element_id: 'mrg_row_top',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              vertical_align: 'center',
              elements: [
                {
                  tag: 'markdown',
                  element_id: 'mrg_title',
                  content: titleMarkdown,
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              vertical_align: 'center',
              horizontal_align: 'right',
              elements: [
                {
                  tag: 'markdown',
                  element_id: 'mrg_badge',
                  text_align: 'right',
                  content: formatMarkdownTextTag('Merged', 'green'),
                },
              ],
            },
          ],
        },
        ...(metaParts.length > 0
          ? [
              {
                tag: 'markdown' as const,
                element_id: 'mrg_meta',
                text_size: 'notation' as const,
                content: metaParts.join(' · '),
              },
            ]
          : []),
      ],
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

function gateRecordKey(gate: GateKind): 'gate1' | 'gate2' {
  return gate === 'gate_1' ? 'gate1' : 'gate2';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deriveRiskTierFromSubmission(submission: ReviewSubmission): RiskTier {
  if (submission.blockingFindings && submission.blockingFindings.length > 0) {
    return 'red';
  }
  if (submission.items.some((item) => item.tier === 'yellow')) {
    return 'yellow';
  }
  return 'green';
}

function extractYellowFlaggedDecisions(submission: ReviewSubmission): FlaggedDecisionItem[] {
  return submission.items
    .filter((item) => item.tier === 'yellow')
    .map((item) => ({
      id: item.id,
      label: item.takeaway,
    }));
}

function submissionHasExternalScreenshots(
  submission: ReviewSubmission,
  artifactsDir: string,
): boolean {
  const resolvedArtifacts = path.resolve(artifactsDir);
  const prefix = resolvedArtifacts.endsWith(path.sep)
    ? resolvedArtifacts
    : `${resolvedArtifacts}${path.sep}`;
  for (const item of submission.items) {
    for (const shot of item.screenshots ?? []) {
      const rawPath = typeof shot === 'string' ? shot : shot.filePath;
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      if (path.isAbsolute(trimmed)) {
        const resolved = path.resolve(trimmed);
        if (!resolved.startsWith(prefix)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * End-to-end single-worktree workflow engine wiring:
 * - Flattened `projects/<project>/worktrees/<slug>/` + `projects/<project>/artifacts/<slug>/`
 * - Explicit `specovo-bot card approval --phase <plan|acceptance> --file <json>` publishing
 *   single-page folded Review Cloud Docs + in-thread TextFold-zoomable `MaintainerApprovalCard`s
 *   (with automatic stale-card superseding on follow-up rounds)
 * - Deterministic `Maintainer` `[ Approve ]` and `[ Submit Changes ]` callbacks waking
 *   `Orchestrator` in-thread with `buildApprovalVerifiedWakePrompt` / `buildRevisionRequestedWakePrompt`
 * - Serialized single-repository `SingleRepoMerger` merges, `<repo>/spec/` Cloud Docs mirror sync,
 *   2-step single-repo `git revert`, and live Dashboard Card + top `chat_tab` Board Doc refreshes.
 */
export class GateWorkflowEngine {
  private readonly options: GateWorkflowEngineOptions;
  private readonly store: SpecovoStore;
  private readonly worktreeManager: SingleWorktreeManager;
  private readonly merger: SingleRepoMerger;
  private readonly orchestrator: ThreadOrchestratorManager;
  private readonly bashExecutor: SandboxedBashExecutor;
  private readonly foldRegistry: StreamingReplyFoldRegistry;
  private readonly logger: WorkflowLogger;
  private readonly nowFn: () => Date;
  private dashboard?: ProjectDashboardPort;

  private readonly mirrors = new Map<string, SpecCloudDocsMirror>();
  private readonly progressCards = new Map<string, ThreadProgressCardController>();
  private readonly threadAnchors = new Map<string, string>();
  private readonly threadAnchorsByThread = new Map<string, string>();
  private readonly streamingCards = new ThreadStreamingCardRegistry();
  private readonly approvalSessions = new Map<string, ApprovalSessionRecord>();
  private readonly activeSessionByGate = new Map<string, string>();
  private readonly lastRoundByGate = new Map<string, number>();
  private readonly taskQueues = new Map<string, Promise<void>>();
  private readonly approvalThreadQueues = new Map<string, Promise<void>>();
  private readonly quiescenceCancelers = new Set<() => void>();
  private disposed = false;
  private readonly mailboxThreadQueues = new Map<string, Promise<void>>();
  private readonly handledMailboxDeliveryIds = new Set<string>();
  private readonly trackedQuiescentThreads = new Map<
    string,
    { readonly projectId: string; readonly threadId: string }
  >();
  private readonly tasksPollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly lastTasksChecklistSignature = new Map<string, string>();
  private readonly approvalPublishQueues = new Map<string, Promise<void>>();
  private readonly projectMergeMutex = new KeyedAsyncMutex();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly executions = new Map<string, SpecApplyExecutionHandle>();
  private readonly taskHerdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly pendingAsyncSubagentResolvers = new Map<string, () => void>();
  private readonly completedAsyncSubagentIds = new Set<string>();
  private readonly failures: WorkflowJobFailure[] = [];

  public constructor(options: GateWorkflowEngineOptions) {
    this.options = options;
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
    this.merger = options.merger;
    this.orchestrator = options.orchestrator;
    this.bashExecutor =
      options.bashExecutor ?? new BwrapSandbox().createStoreBackedBashExecutor(options.store);
    this.foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
    this.logger = options.logger ?? SILENT_WORKFLOW_LOGGER;
    this.nowFn = options.now ?? (() => new Date());
    this.dashboard = options.dashboard;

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
      const effectiveOrigin =
        this.options.cloudDocsDomainOrigin ??
        resolveFeishuWebOrigin(this.store.readFeishuConfig());
      mirror = new SpecCloudDocsMirror({
        client: this.options.getClient(projectId),
        projectId,
        ...(project.cloudDocsRootToken ? { rootFolderToken: project.cloudDocsRootToken } : {}),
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
    const cleanProject = projectId.trim();
    const cleanThread = threadId.trim();
    if (cleanProject && cleanThread) {
      this.trackedQuiescentThreads.set(`${cleanProject}::${cleanThread}`, {
        projectId: cleanProject,
        threadId: cleanThread,
      });
    }
  }

  public registerThreadAnchor(projectId: string, slug: string, rootMessageId: string): void {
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

  public getProgressCard(projectId: string, slug: string): ThreadProgressCardController | undefined {
    return this.progressCards.get(this.taskKey(projectId, slug));
  }

  public getActiveApprovalSession(
    projectId: string,
    slug: string,
    gateOrPhase: GateKind | ApprovalPhase,
  ): ApprovalCardsController | undefined {
    const gate: GateKind =
      gateOrPhase === 'plan' || gateOrPhase === 'acceptance'
        ? approvalPhaseToGateKind(gateOrPhase)
        : gateOrPhase;
    const id = this.activeSessionByGate.get(this.gateKey(projectId, slug, gate));
    return id ? this.approvalSessions.get(id)?.controller : undefined;
  }

  public getRecentFailures(): readonly WorkflowJobFailure[] {
    return [...this.failures];
  }

  public isExecutionRunning(projectId: string, slug: string): boolean {
    if (this.executions.get(this.taskKey(projectId, slug))?.isRunning()) {
      return true;
    }
    try {
      const task = this.store.readWorkflowState(projectId, slug);
      return (
        this.orchestrator.hasRunningSubagents(projectId, task.threadId) ||
        Boolean(this.orchestrator.getActiveBackgroundSubagent(projectId, task.threadId))
      );
    } catch {
      return false;
    }
  }

  public handleSubagentProgressReport(event: ProgressHeartbeatEvent): void {
    this.onExecutionHeartbeat(event.projectId, event.changeSlug, event, true);
  }

  public async handleSubagentAskBot(question: PendingSubagentQuestion): Promise<void> {
    await this.replyToThread(
      question.projectId,
      question.changeSlug,
      `### Clarification Needed During Apply (\`${question.changeSlug}\`)\n${question.question}${question.contextSummary ? `\n\n${question.contextSummary}` : ''}\n\nReply directly in this thread so \`Orchestrator\` relays your answer into the live \`Subagent\` session.`,
    );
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

      let anyActiveThread = false;
      for (const [k, tracked] of [...this.trackedQuiescentThreads.entries()]) {
        const quiescent =
          this.orchestrator.isThreadQuiescent(tracked.projectId, tracked.threadId) &&
          !this.streamingCards.hasPendingWork(tracked.projectId, tracked.threadId);
        if (quiescent) {
          this.trackedQuiescentThreads.delete(k);
        } else {
          anyActiveThread = true;
        }
      }
      if (!anyActiveThread) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    for (const cancel of [...this.quiescenceCancelers]) {
      cancel();
    }
    this.quiescenceCancelers.clear();
    for (const timer of this.tasksPollTimers.values()) {
      clearInterval(timer);
    }
    this.tasksPollTimers.clear();
    this.lastTasksChecklistSignature.clear();
    for (const handle of this.executions.values()) {
      if (handle.isRunning()) {
        await handle.cancel();
      }
    }
    for (const resolver of this.pendingAsyncSubagentResolvers.values()) {
      resolver();
    }
    this.pendingAsyncSubagentResolvers.clear();
    const controllers = [...this.taskHerdrControllers.values()];
    this.taskHerdrControllers.clear();
    await Promise.allSettled(controllers.map((ctrl) => ctrl.dispose()));
    for (const card of this.progressCards.values()) {
      card.dispose();
    }
    await this.streamingCards.closeAll();
    this.trackedQuiescentThreads.clear();
    await this.whenIdle();
  }

  // ---------------------------------------------------------------------------
  // Single-Worktree Intake (`specovo-bot start <workflow-slug> [--base <ref>]`)
  // ---------------------------------------------------------------------------

  /**
   * Provisions a flattened single Git worktree (`projects/<project>/worktrees/<slug>/`)
   * plus sibling artifacts directory (`projects/<project>/artifacts/<slug>/`), persists
   * portable `WorkflowState` (zero hardcoded worktree paths), posts the in-place progress card,
   * and refreshes the Dashboard Card + top `chat_tab` Board Doc.
   */
  public async startWorkflowIntake(input: TaskIntakeInput): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');
    const project = this.store.readProjectConfig(input.projectId);
    if (this.store.listWorkflowSlugs(project.name).includes(input.slug)) {
      throw new WorkflowError('INVALID_STAGE', `Workflow "${input.slug}" already exists.`);
    }

    return this.enqueueTaskJob(project.name, input.slug, 'intake', async () => {
      const provision = await this.worktreeManager.provisionWorktree({
        project,
        slug: input.slug,
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        ...(input.plannedCapabilities ? { plannedCapabilities: input.plannedCapabilities } : {}),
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
      await this.updateProgressCard(project.name, input.slug, { stage: 'intake' });
      await this.syncTaskOutbound(project.name, input.slug);
      return task;
    });
  }

  /**
   * Explicit workflow stage transition invoked by `specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`.
   * Locates the active non-terminal workflow for `(projectId, threadId)`, updates `state/<slug>.jsonc`,
   * reads `<worktree>/spec/changes/<slug>/tasks.md` fresh from disk, updates the pinned in-thread
   * `ThreadProgressCard`, starts/stops automatic `tasks.md` disk polling, and refreshes the
   * pinned Project Board + top `chat_tab` Board Doc.
   */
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
            !TERMINAL_STAGES.has(wf.stage),
        )
      : workflows.find(
          (wf) => wf.threadId === cleanThreadId && !TERMINAL_STAGES.has(wf.stage),
        );

    if (!activeWf) {
      throw new WorkflowError(
        'WORKFLOW_NOT_FOUND' as WorkflowErrorCode,
        `No active workflow is attached to thread "${cleanThreadId}" in project "${input.projectId}".`,
      );
    }

    const nextStage: WorkflowStage =
      input.workflowStage ?? WORKFLOW_STAGE_VERB_TO_LIFECYCLE[input.stageVerb];
    if (input.rootMessageId?.trim()) {
      this.registerThreadAnchor(input.projectId, activeWf.slug, input.rootMessageId.trim());
    }

    const nowIso = this.nowFn().toISOString();
    const updated = this.store.updateWorkflowState(input.projectId, activeWf.slug, (current) => ({
      ...current,
      stage: nextStage,
      updatedAt: nowIso,
    }));

    const exceptPhase: ApprovalPhase | undefined =
      nextStage === 'plan_review'
        ? 'plan'
        : nextStage === 'outcome_review'
          ? 'acceptance'
          : undefined;
    await this.lockOpenApprovalCards(
      input.projectId,
      activeWf.slug,
      `Closed — workflow advanced to ${input.stageVerb}`,
      {
        ...(exceptPhase ? { exceptPhase } : {}),
        previousTask: activeWf,
      },
    );

    if ((nextStage === 'coding' || nextStage === 'verifying') && this.options.useHerdrSupervisor) {
      const project = this.store.readProjectConfig(input.projectId);
      await this.ensureTaskHerdrController(project, updated);
    }

    const checklist = await this.readWorktreeTasksChecklist(input.projectId, activeWf.slug);
    const trimmedNote = input.note?.trim();
    await this.updateProgressCard(input.projectId, activeWf.slug, {
      stage: nextStage,
      ...(trimmedNote !== undefined ? { currentAction: trimmedNote || undefined } : {}),
      ...(checklist.length > 0 ? { checklist } : {}),
    });
    await this.syncTaskOutbound(input.projectId, activeWf.slug);
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Explicit In-Thread Approval Cards (`specovo-bot card approval`)
  // ---------------------------------------------------------------------------

  /**
   * Publishes a single-page folded Review Cloud Doc from a validated `ReviewSubmission` JSON
   * payload, supersedes any prior pending Approval Card in the workflow thread, posts a new
   * Linear-grade TextFold-zoomable Approval Card directly in-thread, updates `WorkflowState`,
   * and refreshes the Thread Progress Card + pinned Dashboard Card + top `chat_tab` Board Doc.
   */
  public async submitApprovalFromJson(
    input: ApprovalCardSubmissionInput,
  ): Promise<ApprovalCardSubmissionResult> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');
    // Serialize approval publications on a dedicated per-workflow queue so an active
    // Orchestrator wake turn (`[System Approval Verified]` / `[System Revision Requested]`)
    // can invoke `specovo-bot card approval` synchronously without deadlocking `taskQueues`.
    return this.enqueueOnMap(
      this.approvalPublishQueues,
      input.projectId,
      input.slug,
      `approval-${input.phase}`,
      () => this.submitApprovalFromJsonInternal(input),
    );
  }

  private async submitApprovalFromJsonInternal(
    input: ApprovalCardSubmissionInput,
  ): Promise<ApprovalCardSubmissionResult> {
    const project = this.store.readProjectConfig(input.projectId);
    const task = this.store.readWorkflowState(input.projectId, input.slug);
    if (TERMINAL_STAGES.has(task.stage)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${input.slug}" is already "${task.stage}" and cannot publish a new approval card.`,
      );
    }

    const phase = input.phase;
    const gate = approvalPhaseToGateKind(phase);
    const stage: WorkflowStage = phase === 'plan' ? 'plan_review' : 'outcome_review';
    const gateKey = this.gateKey(project.name, input.slug, gate);
    const prevRound =
      this.lastRoundByGate.get(gateKey) ??
      (task.stage === stage && task.revisionRound > 0 ? task.revisionRound : 0);
    const round = prevRound + 1;

    // 1. Auto-supersede any prior unapproved Approval Card in this workflow thread (including across daemon restarts)!
    let supersededInMemory = false;
    for (const existing of this.approvalSessions.values()) {
      if (
        existing.projectId === project.name &&
        existing.slug === input.slug &&
        !existing.controller.isLocked()
      ) {
        supersededInMemory = true;
        try {
          await existing.controller.supersedeApprovalCard(round);
        } catch (err) {
          this.logger.warn('Failed to supersede prior approval card in-place', {
            sessionId: existing.id,
            error: errorMessage(err),
          });
        }
      }
    }
    if (
      !supersededInMemory &&
      (task.stage === 'plan_review' || task.stage === 'outcome_review') &&
      task.approvalCardId?.trim()
    ) {
      try {
        const priorSession = await this.rehydrateApprovalSession(project.name, task);
        await priorSession.controller.supersedeApprovalCard(round);
      } catch (err) {
        this.logger.warn('Failed to supersede pre-restart approval card in-place', {
          projectId: project.name,
          slug: input.slug,
          cardId: task.approvalCardId,
          error: errorMessage(err),
        });
      }
    }

    // 2. Publish single-page folded Review Cloud Doc (with screenshot uploads from artifacts or /tmp).
    const artifactsDir = this.worktreeManager.getArtifactsPath(project.name, input.slug);
    await fs.mkdir(artifactsDir, { recursive: true });
    await this.assertNoSpecovoHomeScreenshotEscape(input.submission, artifactsDir);

    const normalizedSubmission: ReviewSubmission =
      round >= 2 && (!input.submission.revisionDeltas || input.submission.revisionDeltas.length === 0)
        ? {
            ...input.submission,
            revisionDeltas: [
              {
                priorFeedback: 'Updated based on follow-up thread discussion or requested changes.',
                resolutionSummary: `Re-published for Round ${round}.`,
              },
            ],
          }
        : input.submission;

    // Persist normalized submission JSON so post-restart approval card actions can lazily re-hydrate full TextFold content.
    await atomicWriteFile(
      path.join(artifactsDir, `review-${phase}-r${round}.json`),
      `${JSON.stringify(normalizedSubmission, null, 2)}\n`,
    );

    const reviewInput = reviewSubmissionToSinglePageDocInput({
      phase,
      taskSlug: input.slug,
      revisionRound: round,
      submission: normalizedSubmission,
    });

    const mirror = this.getMirror(project.name);
    let documentId: string;
    let reviewDocUrl: string;
    if (submissionHasExternalScreenshots(normalizedSubmission, artifactsDir)) {
      const changeFolderToken = await mirror.ensureChangeFolder(input.slug);
      const existingDocToken =
        phase === 'plan'
          ? (task.planDocToken ?? task.gate1DocToken)
          : (task.acceptanceDocToken ?? task.gate2DocToken);
      const published = await publishSinglePageReviewDoc({
        client: this.options.getClient(project.name),
        folderToken: changeFolderToken,
        ...(existingDocToken ? { existingDocToken } : {}),
        reviewInput,
        screenshotAllowedRootDirs: [artifactsDir, os.tmpdir(), '/tmp'],
      });
      documentId = published.documentId;
      reviewDocUrl = mirror.getDocUrl(documentId);
    } else {
      const published = await mirror.publishReviewDocForGate({
        changeSlug: input.slug,
        reviewInput,
        screenshotAllowedRootDir: artifactsDir,
        allowUnlockForNextRound: true,
      });
      documentId = published.documentId;
      reviewDocUrl = published.url;
    }

    // 3. Post new Linear-grade TextFold-zoomable Approval Card directly inside the workflow thread.
    const riskTier = deriveRiskTierFromSubmission(normalizedSubmission);
    const flagged = extractYellowFlaggedDecisions(normalizedSubmission);
    const sessionId = `${project.name}--${input.slug}--${phase}--r${round}--${randomUUID().slice(0, 8)}`;

    if (input.replyToMessageId?.trim()) {
      this.registerThreadAnchor(project.name, input.slug, input.replyToMessageId.trim());
    }
    const anchor =
      input.replyToMessageId?.trim() ||
      this.getThreadAnchor(project.name, input.slug) ||
      task.progressCardMessageId ||
      task.threadId;

    const controller = new ApprovalCardsController({
      client: this.options.getClient(project.name),
      approvalSessionId: sessionId,
      projectId: project.name,
      taskSlug: input.slug,
      phase,
      gate,
      revisionRound: round,
      riskTier,
      reviewSubmission: normalizedSubmission,
      reviewDocUrl,
      reviewDocToken: documentId,
      ...(flagged.length > 0 ? { flaggedDecisions: flagged } : {}),
      ...(normalizedSubmission.blockingFindings?.length
        ? { blockingFindings: normalizedSubmission.blockingFindings }
        : {}),
      getMaintainers: () => this.listMaintainerRecipients(project.name),
      isAuthorizedReviewer: (openId) => this.isProjectMemberOrMaintainer(project.name, openId),
      isAuthorizedApprover: (openId) => this.isProjectMemberOrMaintainer(project.name, openId),
      isThreadBusy: () => this.isWorkflowThreadBusy(project.name, input.slug),
      fetchCloudDocComments: (docToken) =>
        new CloudDocBatchCommentsClient(
          this.options.getClient(project.name),
        ).fetchUnresolvedComments(docToken),
      onApproved: (wakeEvent) => this.onApprovalVerified(sessionId, wakeEvent),
      onRevisionRequested: (wakeEvent) => this.onRevisionRequested(sessionId, wakeEvent),
      onCheckerStateChanged: ({ checkedDecisionIds }) => {
        try {
          this.store.updateWorkflowState(project.name, input.slug, (current) => ({
            ...current,
            checkedDecisions: [...checkedDecisionIds],
            updatedAt: this.nowFn().toISOString(),
          }));
        } catch {
          // Best-effort persistence of ticked yellow checkers.
        }
      },
      nowIso: () => this.nowFn().toISOString(),
    });

    const threadCard = await controller.postToThread(anchor);

    const session: ApprovalSessionRecord = {
      id: sessionId,
      projectId: project.name,
      slug: input.slug,
      phase,
      gate,
      round,
      controller,
    };
    this.approvalSessions.set(sessionId, session);
    this.activeSessionByGate.set(gateKey, sessionId);
    this.lastRoundByGate.set(gateKey, round);

    // 4. Persist portable `WorkflowState`.
    const recordKey = gateRecordKey(gate);
    const nowIso = this.nowFn().toISOString();
    this.store.updateWorkflowState(project.name, input.slug, (current) => ({
      ...current,
      title: normalizedSubmission.title.trim() || current.title,
      stage,
      revisionRound: round,
      riskTier,
      flaggedDecisions: flagged.map((f) => f.id),
      checkedDecisions: [],
      approvalCardId: threadCard.cardId,
      ...(threadCard.messageId ? { approvalCardMessageId: threadCard.messageId } : {}),
      reviewDocToken: documentId,
      ...(phase === 'plan'
        ? { planDocToken: documentId, gate1DocToken: documentId }
        : { acceptanceDocToken: documentId, gate2DocToken: documentId }),
      approvalState: {
        ...current.approvalState,
        [recordKey]: { status: 'pending' } satisfies GateApprovalRecord,
      },
      updatedAt: nowIso,
    }));

    // 5. Update ThreadProgressCard + refresh pinned Dashboard Card + top `chat_tab` Board Doc.
    let checklistMarkdown: string | undefined;
    try {
      const worktreePath = this.worktreeManager.getWorktreePath(project.name, input.slug);
      const changeDir = resolveChangeDir(worktreePath, input.slug);
      checklistMarkdown = await fs.readFile(path.join(changeDir, 'tasks.md'), 'utf8');
    } catch {
      // tasks.md is optional (e.g., zero-code spec/baseline change).
    }

    await this.updateProgressCard(project.name, input.slug, {
      stage,
      title: normalizedSubmission.title.trim() || task.title,
      reviewDocUrl,
      currentAction: `Round ${round} ${phase === 'plan' ? 'Plan Review' : 'Outcome Acceptance'} posted in-thread`,
      ...(checklistMarkdown
        ? { checklist: parseTasksMarkdownChecklist(checklistMarkdown) }
        : {}),
    });
    await this.syncTaskOutbound(project.name, input.slug);

    return {
      projectId: project.name,
      slug: input.slug,
      phase,
      gate,
      round,
      riskTier,
      reviewDocToken: documentId,
      reviewDocUrl,
      approvalSessionId: sessionId,
      approvalCardId: threadCard.cardId,
      ...(threadCard.messageId ? { approvalCardMessageId: threadCard.messageId } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // CardKit 2.0 `card.action.trigger` Routing
  // ---------------------------------------------------------------------------

  /**
   * Routes a Feishu `card.action.trigger` callback to TextFold streaming zoom,
   * an in-thread Approval Card controller, or a Thread Progress Card controller.
   */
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
      return this.handleApprovalCardAction(event);
    }

    if (action.startsWith('progress.')) {
      const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
      const taskSlug = typeof value.taskSlug === 'string' ? value.taskSlug.trim() : '';
      let controller =
        projectId && taskSlug
          ? this.progressCards.get(this.taskKey(projectId, taskSlug))
          : undefined;
      if (!controller && projectId && taskSlug) {
        const task = this.store.getWorkflowState(projectId, taskSlug);
        if (task) {
          if (TERMINAL_STAGES.has(task.stage)) {
            const terminalState = this.buildTerminalProgressCardState(projectId, task);
            const unpinTarget =
              event.context?.open_message_id?.trim() ||
              task.progressMessageId?.trim() ||
              task.progressCardMessageId?.trim();
            if (unpinTarget) {
              await this.bestEffortUnpinMessage(projectId, unpinTarget);
            }
            return {
              toast: {
                type: 'info',
                content: `Workflow "${taskSlug}" is already ${task.stage}.`,
              },
              card: {
                type: 'raw',
                data: buildThreadProgressCard(terminalState),
              },
            };
          }
          controller = this.rehydrateProgressCard(projectId, task);
        }
      }
      if (!controller) {
        return { toast: { type: 'warning', content: 'This progress card is no longer active.' } };
      }
      return controller.handleCardAction(event);
    }

    return { toast: { type: 'warning', content: 'Unrecognized card action.' } };
  }

  /**
   * Non-destructive `[ Stop ]` interrupt callback (`STREAMING_CARD_ACTIONS.STOP`):
   * - Bound group threads: allowed for any bound-group Member or Maintainer; aborts
   *   active `Orchestrator` turn + marks running `Subagent`s `interrupted` while leaving
   *   `worktrees/<slug>` and `Herdr` workspaces completely untouched, detaches the live
   *   turn event observer, and seals the active streaming card in-place as `interrupted`.
   * - DM / unbound group cards: delegates cleanly to registered auxiliary stop handlers
   *   (`FeishuBotSessionManager`).
   */
  public async handleStreamingStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const scope = typeof value.scope === 'string' ? value.scope.trim() : '';

    if (scope === 'dm' || scope === 'unbound_group') {
      const auxRes = await dispatchAuxStreamingStopAction(event);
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
      const matched = this.streamingCards.findByMessageId(openMessageId);
      if (matched) {
        if (!projectId) projectId = matched.projectId;
        if (!threadId) threadId = matched.threadId;
      }
    }
    if (!projectId && event.context?.open_chat_id?.trim()) {
      const bound = this.store.findProjectByChatId(event.context.open_chat_id.trim());
      if (bound) {
        projectId = bound.name;
      }
    }

    if (!projectId || !threadId) {
      const auxRes = await dispatchAuxStreamingStopAction(event);
      if (auxRes) {
        return auxRes;
      }
      return {
        toast: { type: 'info', content: 'Stopped current execution' },
      };
    }

    if (!this.isProjectMemberOrMaintainer(projectId, operatorId)) {
      return {
        toast: {
          type: 'error',
          content: 'Permission denied: Only project group members may stop execution.',
        },
      };
    }

    this.orchestrator.setThreadTurnEventObserver(projectId, threadId, undefined);
    await this.orchestrator.interruptThreadExecution(projectId, threadId);
    await this.streamingCards.interruptThread(projectId, threadId);

    return {
      toast: { type: 'info', content: 'Stopped current execution' },
    };
  }

  private async handleApprovalCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const sessionId = typeof value.approvalSessionId === 'string' ? value.approvalSessionId : '';
    let session = sessionId ? this.approvalSessions.get(sessionId) : undefined;

    const openMessageId = event.context?.open_message_id?.trim() ?? '';
    if (!session && openMessageId) {
      for (const candidate of this.approvalSessions.values()) {
        if (candidate.controller.getThreadCard()?.messageId === openMessageId) {
          session = candidate;
          break;
        }
      }
    }

    // Lazy post-restart re-hydration from persisted WorkflowState + artifacts/<slug>/review-<phase>-r<round>.json.
    if (!session) {
      let projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
      let taskSlug = typeof value.taskSlug === 'string' ? value.taskSlug.trim() : '';
      let cardPhase: ApprovalPhase | undefined =
        value.phase === 'plan' || value.phase === 'acceptance'
          ? value.phase
          : value.gate === 'gate_2'
            ? 'acceptance'
            : value.gate === 'gate_1'
              ? 'plan'
              : undefined;
      let eventRound =
        typeof value.revisionRound === 'number' && Number.isFinite(value.revisionRound)
          ? Math.max(1, Math.floor(value.revisionRound))
          : undefined;

      if (sessionId) {
        const match = /^(.+?)--(.+?)--(plan|acceptance)--r(\d+)--/.exec(sessionId);
        if (match) {
          if (!projectId && match[1]) {
            projectId = match[1];
          }
          if (!taskSlug && match[2]) {
            taskSlug = match[2];
          }
          if (!cardPhase && (match[3] === 'plan' || match[3] === 'acceptance')) {
            cardPhase = match[3];
          }
          if (eventRound === undefined && match[4]) {
            const parsed = Number.parseInt(match[4], 10);
            if (Number.isFinite(parsed) && parsed >= 1) {
              eventRound = parsed;
            }
          }
        }
      }

      if ((!projectId || !taskSlug) && openMessageId) {
        for (const pid of this.store.listProjectIds()) {
          const matched = this.store
            .listWorkflows(pid)
            .find((wf) => wf.approvalCardMessageId === openMessageId);
          if (matched) {
            projectId = pid;
            taskSlug = matched.slug;
            break;
          }
        }
      }

      if (projectId && taskSlug) {
        const task = this.store.getWorkflowState(projectId, taskSlug);
        if (task) {
          const activePhase: ApprovalPhase | undefined =
            task.stage === 'plan_review'
              ? 'plan'
              : task.stage === 'outcome_review'
                ? 'acceptance'
                : undefined;

          if (activePhase && (!cardPhase || cardPhase === activePhase)) {
            if (
              eventRound !== undefined &&
              task.revisionRound > 0 &&
              eventRound < task.revisionRound
            ) {
              const healed = await this.buildRehydratedLockedApprovalCard(projectId, task, {
                sessionId,
                phase: activePhase,
                round: eventRound,
                supersededByRound: task.revisionRound,
              });
              return {
                toast: {
                  type: 'info',
                  content: `Superseded by Round ${task.revisionRound}. Please use the latest approval card.`,
                },
                ...(healed ? { card: { type: 'raw', data: healed } } : {}),
              };
            }
            if (
              openMessageId &&
              task.approvalCardMessageId?.trim() &&
              openMessageId !== task.approvalCardMessageId.trim()
            ) {
              const nextRound = Math.max((eventRound ?? 1) + 1, task.revisionRound || 2);
              const healed = await this.buildRehydratedLockedApprovalCard(projectId, task, {
                sessionId,
                phase: activePhase,
                round: eventRound ?? 1,
                supersededByRound: nextRound,
              });
              return {
                toast: {
                  type: 'info',
                  content: 'This approval card has been superseded by a newer card.',
                },
                ...(healed ? { card: { type: 'raw', data: healed } } : {}),
              };
            }
            session = await this.rehydrateApprovalSession(projectId, task, sessionId || undefined);
          } else {
            return this.buildSelfHealedStaleApprovalResponse(projectId, task, {
              sessionId,
              ...(cardPhase ? { cardPhase } : {}),
              ...(eventRound !== undefined ? { eventRound } : {}),
            });
          }
        }
      }
    }

    if (!session) {
      return { toast: { type: 'error', content: 'This approval card is no longer active.' } };
    }

    // `ApprovalCardsController.handleCardAction` enforces:
    // - `SET_ZOOM`: allowed for any thread viewer (preserves ticked checkers)
    // - `SUBMIT_CHANGES`: allowed for verified Maintainers and group Members
    // - `APPROVE`, `TOGGLE_CHECKER`, `BEGIN_OVERRIDE`, `CONFIRM_OVERRIDE`: strictly verified Maintainers only
    return session.controller.handleCardAction(event);
  }

  private async loadReviewSubmissionArtifact(
    projectId: string,
    slug: string,
    phase: ApprovalPhase,
    round: number,
  ): Promise<ReviewSubmission | undefined> {
    try {
      const submissionPath = path.join(
        this.worktreeManager.getArtifactsPath(projectId, slug),
        `review-${phase}-r${round}.json`,
      );
      const raw = await fs.readFile(submissionPath, 'utf8');
      return validateReviewSubmission(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  private async buildRehydratedLockedApprovalCard(
    projectId: string,
    task: WorkflowState,
    params: {
      sessionId?: string;
      phase: ApprovalPhase;
      round: number;
      supersededByRound?: number;
      resolution?: GateApprovalResolution;
    },
  ): Promise<CardKitV2Card | undefined> {
    const reviewSubmission = await this.loadReviewSubmissionArtifact(
      projectId,
      task.slug,
      params.phase,
      params.round,
    );
    if (!reviewSubmission) {
      return undefined;
    }
    const reviewDocToken =
      (params.phase === 'plan'
        ? (task.planDocToken ?? task.gate1DocToken)
        : (task.acceptanceDocToken ?? task.gate2DocToken)) ?? task.reviewDocToken;
    const reviewDocUrl = reviewDocToken
      ? this.resolveDocUrl(projectId, reviewDocToken)
      : undefined;
    const gate = approvalPhaseToGateKind(params.phase);
    return buildMaintainerApprovalCard({
      approvalSessionId:
        params.sessionId?.trim() ||
        `${projectId}--${task.slug}--${params.phase}--r${params.round}--healed`,
      projectId,
      taskSlug: task.slug,
      phase: params.phase,
      gate,
      revisionRound: params.round,
      reviewSubmission,
      ...(reviewDocUrl ? { reviewDocUrl } : {}),
      ...(params.supersededByRound !== undefined
        ? { supersededByRound: params.supersededByRound }
        : {}),
      ...(params.resolution ? { resolution: params.resolution } : {}),
      deliveryMode: 'thread',
    });
  }

  private async buildSelfHealedStaleApprovalResponse(
    projectId: string,
    task: WorkflowState,
    params: {
      sessionId?: string;
      cardPhase?: ApprovalPhase;
      eventRound?: number;
    },
  ): Promise<FeishuCardActionResponse> {
    const phase: ApprovalPhase =
      params.cardPhase ?? (task.approvalState.gate2 ? 'acceptance' : 'plan');
    const gate = approvalPhaseToGateKind(phase);
    const round = params.eventRound ?? Math.max(1, task.revisionRound || 1);
    const gateRecord = phase === 'plan' ? task.approvalState.gate1 : task.approvalState.gate2;

    const hasMovedPastGate =
      gateRecord?.status === 'approved' ||
      task.stage === 'merged' ||
      task.stage === 'reverted' ||
      (phase === 'plan' &&
        (task.stage === 'coding' ||
          task.stage === 'verifying' ||
          task.stage === 'outcome_review' ||
          task.stage === 'merging')) ||
      (phase === 'acceptance' && task.stage === 'merging');

    const wasChangesRequested = gateRecord?.status === 'changes_requested';

    let resolution: GateApprovalResolution | undefined;
    if (hasMovedPastGate || wasChangesRequested) {
      const handledById = gateRecord?.approvedBy ?? task.requesterId;
      const handledByName =
        gateRecord?.approvedByName?.trim() || gateRecord?.approvedBy?.trim() || 'Maintainer';
      resolution = {
        gate,
        phase,
        projectId,
        taskSlug: task.slug,
        revisionRound: round,
        decision: wasChangesRequested ? 'Rejected' : 'Approved',
        handledById,
        handledByName,
        ...(gateRecord?.remark ? { remark: gateRecord.remark } : {}),
        source: 'thread_card',
        resolvedAt: gateRecord?.approvedAt ?? gateRecord?.decidedAt ?? task.updatedAt,
      };
    }

    const rehydratedLockedCard = resolution
      ? await this.buildRehydratedLockedApprovalCard(projectId, task, {
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          phase,
          round,
          resolution,
        })
      : undefined;

    const toastContent = resolution
      ? resolution.decision === 'Approved'
        ? `Already approved by ${resolution.handledByName}.`
        : `Changes already requested by ${resolution.handledByName}.`
      : `Workflow "${task.slug}" is already ${task.stage}.`;

    return {
      toast: {
        type: 'info',
        content: toastContent,
      },
      ...(rehydratedLockedCard ? { card: { type: 'raw', data: rehydratedLockedCard } } : {}),
    };
  }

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

  private async rehydrateApprovalSession(
    projectId: string,
    task: WorkflowState,
    explicitSessionId?: string,
  ): Promise<ApprovalSessionRecord> {
    const phase: ApprovalPhase = task.stage === 'outcome_review' ? 'acceptance' : 'plan';
    const gate: GateKind = approvalPhaseToGateKind(phase);
    const round = Math.max(1, task.revisionRound || 1);
    const sessionId =
      explicitSessionId?.trim() || `${projectId}--${task.slug}--${phase}--r${round}--rehydrated`;

    let reviewSubmission: ReviewSubmission | undefined;
    try {
      const submissionPath = path.join(
        this.worktreeManager.getArtifactsPath(projectId, task.slug),
        `review-${phase}-r${round}.json`,
      );
      const raw = await fs.readFile(submissionPath, 'utf8');
      reviewSubmission = validateReviewSubmission(JSON.parse(raw));
    } catch {
      reviewSubmission = undefined;
    }

    const flaggedDecisions: FlaggedDecisionItem[] = reviewSubmission
      ? extractYellowFlaggedDecisions(reviewSubmission)
      : task.flaggedDecisions.map((id) => ({ id, label: id }));

    let riskTier: RiskTier =
      task.riskTier ??
      (reviewSubmission
        ? deriveRiskTierFromSubmission(reviewSubmission)
        : flaggedDecisions.length > 0
          ? 'yellow'
          : 'green');
    if (riskTier === 'yellow' && flaggedDecisions.length === 0) {
      riskTier = 'green';
    }

    const reviewDocToken =
      (phase === 'plan'
        ? (task.planDocToken ?? task.gate1DocToken)
        : (task.acceptanceDocToken ?? task.gate2DocToken)) ?? task.reviewDocToken;
    const reviewDocUrl = reviewDocToken
      ? this.resolveDocUrl(projectId, reviewDocToken)
      : undefined;

    const controller = new ApprovalCardsController({
      client: this.options.getClient(projectId),
      approvalSessionId: sessionId,
      projectId,
      taskSlug: task.slug,
      phase,
      gate,
      revisionRound: round,
      riskTier,
      ...(reviewSubmission ? { reviewSubmission } : {}),
      ...(reviewDocUrl ? { reviewDocUrl } : {}),
      ...(reviewDocToken ? { reviewDocToken } : {}),
      ...(flaggedDecisions.length > 0 ? { flaggedDecisions } : {}),
      ...(reviewSubmission?.blockingFindings?.length
        ? { blockingFindings: reviewSubmission.blockingFindings }
        : {}),
      getMaintainers: () => this.listMaintainerRecipients(projectId),
      isAuthorizedReviewer: (openId) => this.isProjectMemberOrMaintainer(projectId, openId),
      isAuthorizedApprover: (openId) => this.isProjectMemberOrMaintainer(projectId, openId),
      isThreadBusy: () => this.isWorkflowThreadBusy(projectId, task.slug),
      fetchCloudDocComments: (docToken) =>
        new CloudDocBatchCommentsClient(
          this.options.getClient(projectId),
        ).fetchUnresolvedComments(docToken),
      onApproved: (wakeEvent) => this.onApprovalVerified(sessionId, wakeEvent),
      onRevisionRequested: (wakeEvent) => this.onRevisionRequested(sessionId, wakeEvent),
      onCheckerStateChanged: ({ checkedDecisionIds }) => {
        try {
          this.store.updateWorkflowState(projectId, task.slug, (current) => ({
            ...current,
            checkedDecisions: [...checkedDecisionIds],
            updatedAt: this.nowFn().toISOString(),
          }));
        } catch {
          // Best-effort persistence of ticked yellow checkers.
        }
      },
      nowIso: () => this.nowFn().toISOString(),
    });

    const hydratable = controller as unknown as HydratableApprovalController;
    if (task.approvalCardId?.trim()) {
      const wallSeq = Math.max(
        10,
        Math.floor((this.nowFn().getTime() - CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS) / 1000),
      );
      hydratable.threadCardRecord = {
        cardId: task.approvalCardId.trim(),
        ...(task.approvalCardMessageId?.trim()
          ? { messageId: task.approvalCardMessageId.trim() }
          : {}),
        replyToMessageId: this.resolveThreadReplyAnchor(projectId, task),
        phase,
        revisionRound: round,
        sequence: wallSeq,
      };
    }
    if (hydratable.threadCheckedSet instanceof Set && task.checkedDecisions.length > 0) {
      for (const decisionId of task.checkedDecisions) {
        hydratable.threadCheckedSet.add(decisionId);
      }
    }

    const session: ApprovalSessionRecord = {
      id: sessionId,
      projectId,
      slug: task.slug,
      phase,
      gate,
      round,
      controller,
    };
    const gateKey = this.gateKey(projectId, task.slug, gate);
    this.approvalSessions.set(sessionId, session);
    this.activeSessionByGate.set(gateKey, sessionId);
    this.lastRoundByGate.set(gateKey, Math.max(this.lastRoundByGate.get(gateKey) ?? 0, round));
    return session;
  }

  private rehydrateProgressCard(
    projectId: string,
    task: WorkflowState,
  ): ThreadProgressCardController {
    const key = this.taskKey(projectId, task.slug);
    const existing = this.progressCards.get(key);
    if (existing) {
      return existing;
    }
    const anchor = this.resolveThreadReplyAnchor(projectId, task);
    const reviewToken =
      task.acceptanceDocToken ??
      task.gate2DocToken ??
      task.reviewDocToken ??
      task.planDocToken ??
      task.gate1DocToken;
    const reviewDocUrl = reviewToken ? this.resolveDocUrl(projectId, reviewToken) : undefined;
    const existingMessageId = task.progressMessageId?.trim() || task.progressCardMessageId?.trim();
    const controller = new ThreadProgressCardController({
      client: this.options.getClient(projectId),
      initialState: {
        projectId,
        taskSlug: task.slug,
        ...(task.title ? { title: task.title } : {}),
        requesterId: task.requesterId,
        stage: task.stage,
        ...this.buildProgressCardMeta(projectId, task),
        ...(reviewDocUrl ? { reviewDocUrl } : {}),
      },
      replyToMessageId: anchor,
      ...(task.progressCardId?.trim() ? { initialCardId: task.progressCardId.trim() } : {}),
      ...(existingMessageId ? { initialMessageId: existingMessageId } : {}),
      getMaintainers: () => this.store.readProjectConfig(projectId).maintainers,
      getProjectMembers: () => {
        const cfg = this.store.readProjectConfig(projectId);
        return [...cfg.maintainers, ...cfg.members];
      },
      isAuthorizedMember: (openId) => this.isProjectMemberOrMaintainer(projectId, openId),
      onAbandonAndClose: ({ operatorId }) => {
        this.deferTaskJob(projectId, task.slug, 'abandon', () =>
          this.abandonTaskInternal(projectId, task.slug, operatorId, {
            skipProgressCardUpdate: true,
          }),
        );
      },
      onRetry: ({ operatorId, guidanceText }) => {
        this.deferTaskJob(projectId, task.slug, 'retry', () =>
          this.retryTaskInternal(projectId, task.slug, operatorId, guidanceText),
        );
      },
      ...(this.options.progressHeartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: this.options.progressHeartbeatIntervalMs }
        : {}),
      ...(this.options.remindCooldownMs !== undefined
        ? { remindCooldownMs: this.options.remindCooldownMs }
        : {}),
      now: () => this.nowFn().getTime(),
    });
    this.progressCards.set(key, controller);
    return controller;
  }

  // ---------------------------------------------------------------------------
  // Structured Wake Handlers (`[ Approve ]` & `[ Submit Changes ]`)
  // ---------------------------------------------------------------------------

  private onApprovalVerified(sessionId: string, wakeEvent: ApprovalVerifiedWakeEvent): void {
    const session = this.approvalSessions.get(sessionId);
    if (!session) {
      return;
    }
    const task = this.store.getWorkflowState(session.projectId, session.slug);
    const threadId = task?.threadId ?? session.slug;
    this.deferApprovalWake(
      session.projectId,
      session.slug,
      threadId,
      `${session.phase}-approved`,
      () => this.processApprovalVerified(session, wakeEvent),
    );
  }

  private onRevisionRequested(sessionId: string, wakeEvent: RevisionRequestedWakeEvent): void {
    const session = this.approvalSessions.get(sessionId);
    if (!session) {
      return;
    }
    const task = this.store.getWorkflowState(session.projectId, session.slug);
    const threadId = task?.threadId ?? session.slug;
    this.deferApprovalWake(
      session.projectId,
      session.slug,
      threadId,
      `${session.phase}-revision`,
      () => this.processRevisionRequested(session, wakeEvent),
    );
  }

  private isThreadBusy(projectId: string, threadId: string): boolean {
    return (
      !this.orchestrator.isThreadQuiescent(projectId, threadId) ||
      this.streamingCards.hasPendingWork(projectId, threadId) ||
      Boolean(this.streamingCards.get(projectId, threadId))
    );
  }

  private isWorkflowThreadBusy(projectId: string, slug: string): boolean {
    const task = this.store.getWorkflowState(projectId, slug);
    if (!task) {
      return false;
    }
    return this.isThreadBusy(projectId, task.threadId);
  }

  private async waitForThreadQuiescence(
    projectId: string,
    threadId: string,
    timeoutMs = 15 * 60_000,
  ): Promise<void> {
    if (this.disposed || !this.isThreadBusy(projectId, threadId)) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.quiescenceCancelers.delete(finish);
        unsubscribe?.();
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        resolve();
      };

      const check = (): void => {
        if (this.disposed || !this.isThreadBusy(projectId, threadId)) {
          finish();
        }
      };

      this.quiescenceCancelers.add(finish);
      unsubscribe = this.streamingCards.onThreadActivitySettled(projectId, threadId, check);
      pollTimer = setInterval(check, 25);
      pollTimer.unref?.();
      timeoutTimer = setTimeout(finish, timeoutMs);
      timeoutTimer.unref?.();
      check();
    });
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
        if (this.disposed) {
          return;
        }
        await this.enqueueTaskJob(projectId, slug, label, fn);
      })
      .catch(async (error: unknown) => {
        if (
          error instanceof WorkflowError &&
          (error.code === 'UNAUTHORIZED_OPERATOR' || error.code === 'UNAUTHORIZED_MAINTAINER')
        ) {
          return;
        }
        if (error instanceof AgentRuntimeError && error.code === 'SUBAGENT_CANCELLED') {
          return;
        }
        await this.markTaskBlocked(projectId, slug, `${label} failed: ${errorMessage(error)}`);
      });

    this.approvalThreadQueues.set(threadKey, run);
    void run.finally(() => {
      if (this.approvalThreadQueues.get(threadKey) === run) {
        this.approvalThreadQueues.delete(threadKey);
      }
    });
    this.track(run);
  }

  private async processApprovalVerified(
    session: ApprovalSessionRecord,
    wakeEvent: ApprovalVerifiedWakeEvent,
  ): Promise<void> {
    const project = this.store.readProjectConfig(session.projectId);
    if (!this.isProjectMemberOrMaintainer(project.name, wakeEvent.approvedBy)) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${wakeEvent.approvedBy}" is not a member of "${project.name}".`,
      );
    }

    const latestTask = this.store.getWorkflowState(session.projectId, session.slug);
    if (!latestTask || TERMINAL_STAGES.has(latestTask.stage)) {
      this.logger.warn('Dropped stale queued approval wake (workflow missing or terminal)', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        stage: latestTask?.stage,
      });
      return;
    }

    const sessionCardId = session.controller.getThreadCard()?.cardId;
    if (
      session.controller.getSupersededByRound() !== undefined ||
      session.controller.getClosedReason() !== undefined ||
      (latestTask.approvalCardId && sessionCardId && latestTask.approvalCardId !== sessionCardId)
    ) {
      this.logger.warn('Dropped stale queued approval wake (card superseded or locked)', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        sessionCardId,
        latestApprovalCardId: latestTask.approvalCardId,
      });
      return;
    }

    const task = latestTask;
    const expectedStage: WorkflowStage =
      wakeEvent.phase === 'plan' ? 'plan_review' : 'outcome_review';
    if (task.stage !== expectedStage) {
      this.logger.warn('Ignored stale approval wake event', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        stage: task.stage,
      });
      return;
    }

    const worktreePath = this.worktreeManager.getWorktreePath(project.name, task.slug);
    const artifactsDirPath = this.worktreeManager.getArtifactsPath(project.name, task.slug);
    await fs.mkdir(artifactsDirPath, { recursive: true });

    const isZeroCodePlan =
      wakeEvent.phase === 'plan' && !(await hasChangeTasksMarkdown(worktreePath, task.slug));
    const shouldMergeAfterSync = wakeEvent.phase === 'acceptance' || isZeroCodePlan;

    const recordKey = gateRecordKey(session.gate);
    const nowIso = this.nowFn().toISOString();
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
    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: nextStage,
      checkedDecisions:
        wakeEvent.checkedItems.length > 0 ? [...wakeEvent.checkedItems] : current.checkedDecisions,
      approvalState: {
        ...current.approvalState,
        [recordKey]: approvalRecord,
        ...(isZeroCodePlan ? { gate2: approvalRecord } : {}),
      },
      ...(nextStage === 'coding' ? { reworkRound: 0 } : {}),
      updatedAt: nowIso,
    }));

    await this.updateProgressCard(project.name, task.slug, {
      stage: nextStage,
      currentAction: shouldMergeAfterSync
        ? `${wakeEvent.phase === 'plan' ? 'Zero-code plan' : 'Outcome'} approved by ${wakeEvent.approvedByName}; running spec-sync & merge`
        : `Plan approved by ${wakeEvent.approvedByName}; waking Orchestrator for spec-apply`,
    });
    await this.syncTaskOutbound(project.name, task.slug);

    const updatedTask = this.store.readWorkflowState(project.name, task.slug);
    const herdrController =
      !shouldMergeAfterSync && this.options.useHerdrSupervisor
        ? await this.ensureTaskHerdrController(project, updatedTask)
        : undefined;

    const wakePrompt = buildApprovalVerifiedWakePrompt({
      phase: wakeEvent.phase,
      workflowSlug: task.slug,
      approvedByName: wakeEvent.approvedByName,
      approvedById: wakeEvent.approvedBy,
      revisionRound: wakeEvent.revisionRound,
      checkedItems: wakeEvent.checkedItems,
    });

    const anchor = this.resolveThreadReplyAnchor(project.name, updatedTask);
    const botTurnEnv = this.buildBotTurnEnv(project, updatedTask, wakeEvent.approvedBy, anchor);

    const turn = await streamOrchestratorTurnInThread({
      client: this.options.getClient(project.name),
      replyToMessageId: anchor,
      projectId: project.name,
      canonicalThreadId: updatedTask.threadId,
      origin: 'system',
      orchestrator: this.orchestrator,
      registry: this.streamingCards,
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: updatedTask.threadId,
      },
      initialStatus: shouldMergeAfterSync
        ? 'Syncing specification and archiving change...'
        : 'Starting implementation...',
      foldRegistry: this.foldRegistry,
      ...(this.options.onThreadAlias ? { onThreadAlias: this.options.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        this.orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: updatedTask.threadId,
          senderId: wakeEvent.approvedBy,
          senderName: wakeEvent.approvedByName,
          messageText: wakePrompt,
          changeSlug: updatedTask.slug,
          worktreePath,
          artifactsDirPath,
          ...(updatedTask.coder ? { coderOverride: updatedTask.coder } : {}),
          ...(updatedTask.reviewer ? { reviewerOverride: updatedTask.reviewer } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          allowBatchQuestions: true,
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      turn.spawnedAsyncSubagentId ||
      !this.orchestrator.isThreadQuiescent(project.name, updatedTask.threadId)
    ) {
      this.trackThreadQuiescence(project.name, updatedTask.threadId);
      if (turn.spawnedAsyncSubagentId) {
        this.trackAsyncSubagent(project.name, updatedTask.threadId, turn.spawnedAsyncSubagentId);
      }
    }

    // Orchestrator owns `spec-sync`, Git merging onto the target branch (including any
    // multi-turn conflict confirmation in-thread), and explicit finalization via `specovo-bot finish`.
  }

  private async processRevisionRequested(
    session: ApprovalSessionRecord,
    wakeEvent: RevisionRequestedWakeEvent,
  ): Promise<void> {
    const project = this.store.readProjectConfig(session.projectId);
    if (!this.isProjectMemberOrMaintainer(project.name, wakeEvent.requestedBy)) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${wakeEvent.requestedBy}" is not a member of "${project.name}".`,
      );
    }

    const latestTask = this.store.getWorkflowState(session.projectId, session.slug);
    if (!latestTask || TERMINAL_STAGES.has(latestTask.stage)) {
      this.logger.warn('Dropped stale queued revision wake (workflow missing or terminal)', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        stage: latestTask?.stage,
      });
      return;
    }

    const sessionCardId = session.controller.getThreadCard()?.cardId;
    if (
      session.controller.getSupersededByRound() !== undefined ||
      session.controller.getClosedReason() !== undefined ||
      (latestTask.approvalCardId && sessionCardId && latestTask.approvalCardId !== sessionCardId)
    ) {
      this.logger.warn('Dropped stale queued revision wake (card superseded or locked)', {
        projectId: session.projectId,
        slug: session.slug,
        phase: wakeEvent.phase,
        sessionCardId,
        latestApprovalCardId: latestTask.approvalCardId,
      });
      return;
    }

    const task = latestTask;

    const recordKey = gateRecordKey(session.gate);
    const nextStage: WorkflowStage = wakeEvent.phase === 'plan' ? 'intake' : 'coding';
    const nowIso = this.nowFn().toISOString();

    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: nextStage,
      approvalState: {
        ...current.approvalState,
        [recordKey]: {
          status: 'changes_requested',
          approved: false,
          approvedBy: wakeEvent.requestedBy,
          approvedByName: wakeEvent.requestedByName,
          decidedAt: wakeEvent.resolvedAt,
          ...(wakeEvent.cardFeedback ? { remark: wakeEvent.cardFeedback } : {}),
        },
      },
      updatedAt: nowIso,
    }));

    const commentCount = wakeEvent.cloudDocComments.length;
    await this.updateProgressCard(project.name, task.slug, {
      stage: nextStage,
      currentAction:
        commentCount > 0
          ? `Changes requested by ${wakeEvent.requestedByName} (${commentCount} Cloud Doc comment${commentCount === 1 ? '' : 's'})`
          : `Changes requested by ${wakeEvent.requestedByName}; waking Orchestrator`,
    });
    await this.syncTaskOutbound(project.name, task.slug);

    const updatedTask = this.store.readWorkflowState(project.name, task.slug);
    const worktreePath = this.worktreeManager.getWorktreePath(project.name, updatedTask.slug);
    const artifactsDirPath = this.worktreeManager.getArtifactsPath(project.name, updatedTask.slug);
    await fs.mkdir(artifactsDirPath, { recursive: true });

    const herdrController =
      wakeEvent.phase === 'acceptance' && this.options.useHerdrSupervisor
        ? await this.ensureTaskHerdrController(project, updatedTask)
        : undefined;

    const wakePrompt = buildRevisionRequestedWakePrompt({
      phase: wakeEvent.phase,
      workflowSlug: updatedTask.slug,
      requestedByName: wakeEvent.requestedByName,
      requestedById: wakeEvent.requestedBy,
      revisionRound: wakeEvent.revisionRound,
      ...(wakeEvent.cardFeedback ? { cardFeedback: wakeEvent.cardFeedback } : {}),
      ...(wakeEvent.reviewDocToken ? { cloudDocToken: wakeEvent.reviewDocToken } : {}),
      ...(wakeEvent.cloudDocComments.length > 0
        ? {
            cloudDocComments: wakeEvent.cloudDocComments.map((comment) => ({
              commentId: comment.commentId,
              ...(comment.quote ? { quote: comment.quote } : {}),
              replies: comment.replies.map((r) => r.text),
            })),
          }
        : {}),
    });

    const anchor = this.resolveThreadReplyAnchor(project.name, updatedTask);
    const botTurnEnv = this.buildBotTurnEnv(project, updatedTask, wakeEvent.requestedBy, anchor);

    const turn = await streamOrchestratorTurnInThread({
      client: this.options.getClient(project.name),
      replyToMessageId: anchor,
      projectId: project.name,
      canonicalThreadId: updatedTask.threadId,
      origin: 'system',
      orchestrator: this.orchestrator,
      registry: this.streamingCards,
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: updatedTask.threadId,
      },
      initialStatus: 'Applying requested revisions...',
      foldRegistry: this.foldRegistry,
      ...(this.options.onThreadAlias ? { onThreadAlias: this.options.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        this.orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: updatedTask.threadId,
          senderId: wakeEvent.requestedBy,
          senderName: wakeEvent.requestedByName,
          messageText: wakePrompt,
          changeSlug: updatedTask.slug,
          worktreePath,
          artifactsDirPath,
          ...(updatedTask.coder ? { coderOverride: updatedTask.coder } : {}),
          ...(updatedTask.reviewer ? { reviewerOverride: updatedTask.reviewer } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          allowBatchQuestions: true,
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      turn.spawnedAsyncSubagentId ||
      !this.orchestrator.isThreadQuiescent(project.name, updatedTask.threadId)
    ) {
      this.trackThreadQuiescence(project.name, updatedTask.threadId);
      if (turn.spawnedAsyncSubagentId) {
        this.trackAsyncSubagent(project.name, updatedTask.threadId, turn.spawnedAsyncSubagentId);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Single-Repo Serialized Merge & `<repo>/spec/` Cloud Docs Mirror Sync
  // ---------------------------------------------------------------------------

  private async assertNoSpecovoHomeScreenshotEscape(
    submission: ReviewSubmission,
    artifactsDir: string,
  ): Promise<void> {
    const resolvedHome = await fs
      .realpath(path.resolve(this.store.homeDir))
      .catch(() => path.resolve(this.store.homeDir));
    const homePrefix = resolvedHome.endsWith(path.sep) ? resolvedHome : `${resolvedHome}${path.sep}`;
    const resolvedArtifacts = await fs
      .realpath(path.resolve(artifactsDir))
      .catch(() => path.resolve(artifactsDir));
    const artifactsPrefix = resolvedArtifacts.endsWith(path.sep)
      ? resolvedArtifacts
      : `${resolvedArtifacts}${path.sep}`;

    for (const item of submission.items) {
      for (const shot of item.screenshots ?? []) {
        const rawPath = (typeof shot === 'string' ? shot : shot.filePath).trim();
        if (!rawPath) continue;
        const candidate = path.isAbsolute(rawPath)
          ? path.resolve(rawPath)
          : path.resolve(resolvedArtifacts, rawPath);
        const realCandidate = await fs.realpath(candidate).catch(() => candidate);
        if (
          (candidate.startsWith(homePrefix) || realCandidate.startsWith(homePrefix)) &&
          !(candidate.startsWith(artifactsPrefix) && realCandidate.startsWith(artifactsPrefix))
        ) {
          throw new Error(
            `Screenshot path "${rawPath}" escapes allowed sandbox directory`,
          );
        }
      }
    }
  }

  private async readArchivedTasksMarkdown(
    rootDir: string,
    slug: string,
  ): Promise<{ found: boolean; content?: string }> {
    try {
      const { specRootPath } = await resolveSpecTreeRoot(rootDir);
      const archiveDir = path.join(specRootPath, 'changes', 'archive');
      const entries = await fs.readdir(archiveDir, { withFileTypes: true });
      const matchingDirs = entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            (entry.name === slug ||
              entry.name.endsWith(`-${slug}`) ||
              entry.name.includes(`-${slug}-`)),
        )
        .map((entry) => entry.name)
        .sort()
        .reverse();
      for (const dirName of matchingDirs) {
        try {
          const content = await fs.readFile(path.join(archiveDir, dirName, 'tasks.md'), 'utf8');
          return { found: true, content };
        } catch {
          // No tasks.md inside this archive folder.
        }
      }
    } catch {
      // Archive directory does not exist.
    }
    return { found: false };
  }

  private async readWorkflowTasksMarkdown(
    repoPath: string,
    worktreePath: string,
    slug: string,
  ): Promise<{ found: boolean; content?: string }> {
    try {
      const changeDir = resolveChangeDir(worktreePath, slug);
      const content = await fs.readFile(path.join(changeDir, 'tasks.md'), 'utf8');
      return { found: true, content };
    } catch {
      // Not present in active worktree change dir.
    }
    const fromRepoArchive = await this.readArchivedTasksMarkdown(repoPath, slug);
    if (fromRepoArchive.found) {
      return fromRepoArchive;
    }
    return this.readArchivedTasksMarkdown(worktreePath, slug);
  }

  private async detectArchivedChangeFolderName(
    repoPath: string,
    slug: string,
  ): Promise<string> {
    try {
      const { specRootPath } = await resolveSpecTreeRoot(repoPath);
      const archiveDir = path.join(specRootPath, 'changes', 'archive');
      const entries = await fs.readdir(archiveDir, { withFileTypes: true });
      const matches = entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            (entry.name === slug ||
              entry.name.endsWith(`-${slug}`) ||
              entry.name.includes(`-${slug}-`)),
        )
        .map((entry) => entry.name)
        .sort()
        .reverse();
      if (matches[0]) {
        return matches[0];
      }
    } catch {
      // Archive folder may not exist.
    }
    return slug;
  }

  /**
   * @deprecated Host auto-merge after Orchestrator turns is retired; Orchestrator owns Git merging
   * and explicitly closes approved workflows via `specovo-bot finish` (`finishWorkflow`).
   */
  public async tryCompletePendingMergeAfterTurn(
    _projectId: string,
    _slug: string,
    _operatorId: string,
  ): Promise<boolean> {
    return false;
  }

  /**
   * Explicit workflow finalizer invoked by `specovo-bot finish [--branch <target-branch>] [--commit <sha>]`
   * after `Orchestrator` completes `spec-sync` and merges the workflow onto the target branch.
   *
   * Enforces a hard cryptographic Project Maintainer approval guard (`gate2` approved, or `gate1` approved
   * for a zero-code workflow with no `tasks.md`), syncs the Cloud Docs `spec/` mirror, tears down the
   * workflow worktree, detaches the thread, marks `WorkflowState` `merged`, `Unpin`s the Workflow Card,
   * refreshes the pinned Project Board + top `chat_tab` Board Doc, and broadcasts the main-group
   * `Merged` Delivery Card.
   */
  public async finishWorkflow(input: {
    projectId: string;
    slug: string;
    operatorId: string;
    targetBranch?: string;
    commitSha?: string;
  }): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');

    return this.projectMergeMutex.runExclusive(input.projectId, async () => {
      const project = this.store.readProjectConfig(input.projectId);
      const task = this.store.readWorkflowState(project.name, input.slug);

      if (TERMINAL_STAGES.has(task.stage)) {
        throw new WorkflowError(
          'INVALID_STAGE',
          `Workflow "${input.slug}" is already "${task.stage}" and cannot be finished again.`,
        );
      }

      // Read tasks.md BEFORE teardownWorktree so the final Merged card preserves completed tasks or spec-only status.
      const worktreePath = this.worktreeManager.getWorktreePath(project.name, input.slug);
      const tasksMdInfo = await this.readWorkflowTasksMarkdown(
        project.repoPath,
        worktreePath,
        input.slug,
      );
      const hadTasksMd = tasksMdInfo.found;
      const checklist = tasksMdInfo.content ? parseTasksMarkdownChecklist(tasksMdInfo.content) : [];
      const isZeroCode = checklist.length === 0 && !hadTasksMd;

      const resolvedTargetBranch =
        input.targetBranch?.trim() ||
        task.codeTargetBranch?.trim() ||
        (await getSymbolicHeadBranch(project.repoPath)) ||
        undefined;

      const resolvedCommitSha =
        input.commitSha?.trim() ||
        (resolvedTargetBranch
          ? await getRefSha(project.repoPath, `refs/heads/${resolvedTargetBranch}`)
          : null) ||
        (await getRefSha(project.repoPath, 'HEAD')) ||
        undefined;

      // Best-effort Cloud Docs `spec/` mirror sync.
      let specDocUrl: string | undefined;
      try {
        const { specRootPath: specRoot } = await resolveSpecTreeRoot(project.repoPath);
        const archivedFolderName = await this.detectArchivedChangeFolderName(
          project.repoPath,
          input.slug,
        );
        let modified: string[] = [];
        if (resolvedCommitSha) {
          const fromRef = task.codeBaseSha?.trim() || `${resolvedCommitSha}~1`;
          try {
            modified = await listChangedLivingSpecPaths(
              project.repoPath,
              fromRef,
              resolvedCommitSha,
            );
          } catch {
            modified = [];
          }
        }
        const mirror = this.getMirror(project.name);
        const archived = await mirror.syncGate2MergeAndArchive({
          specRootDir: specRoot,
          changeSlug: input.slug,
          archivedFolderName,
          modifiedLivingSpecPaths: modified,
        });
        specDocUrl = archived.archivedFolderToken
          ? mirror.getFolderUrl(archived.archivedFolderToken)
          : undefined;
      } catch (error) {
        this.recordFailure(project.name, input.slug, 'cloud-docs-archive', error);
      }

      this.stopTasksPolling(project.name, input.slug);
      await this.orchestrator.stopWorkflowSubagents(project.name, task.threadId);
      await this.stopTaskHerdrController(project.name, input.slug, task.threadId);

      await this.worktreeManager.teardownWorktree({
        project,
        slug: input.slug,
        deleteBranch: true,
      });

      await this.orchestrator.detachWorkflowFromThread(project.name, task.threadId, input.slug);
      await this.lockOpenApprovalCards(project.name, input.slug, 'Closed — workflow merged', {
        previousTask: task,
      });
      this.dropApprovalSessions(project.name, input.slug);

      const key = this.taskKey(project.name, input.slug);

      const nowIso = this.nowFn().toISOString();
      const mergedTask = this.store.updateWorkflowState(project.name, input.slug, (current) => ({
        ...current,
        stage: 'merged',
        ...(resolvedTargetBranch ? { codeTargetBranch: resolvedTargetBranch } : {}),
        ...(resolvedCommitSha ? { codeCommitSha: resolvedCommitSha } : {}),
        mergedAt: nowIso,
        updatedAt: nowIso,
      }));

      try {
        await this.updateProgressCard(project.name, input.slug, {
          stage: 'merged',
          ...(resolvedTargetBranch ? { targetBranch: resolvedTargetBranch } : {}),
          ...(resolvedCommitSha ? { codeCommitSha: resolvedCommitSha } : {}),
          currentAction: undefined,
          reworkRound: undefined,
          pendingAbandonConfirm: false,
          ...(checklist.length > 0 ? { checklist } : {}),
          ...(isZeroCode ? { isZeroCode: true } : {}),
          ...(specDocUrl ? { specDocUrl } : {}),
        });
      } catch (err) {
        this.logger.warn('Progress card update failed during finishWorkflow', {
          projectId: project.name,
          slug: input.slug,
          error: errorMessage(err),
        });
      }
      const progressCard = this.progressCards.get(key);
      progressCard?.stopHeartbeat();
      if (progressCard) {
        await progressCard.tryUnpinMessage();
      } else {
        await this.bestEffortUnpinMessage(
          project.name,
          mergedTask.progressMessageId?.trim() || mergedTask.progressCardMessageId?.trim(),
        );
      }
      await this.syncTaskOutbound(project.name, input.slug);
      await this.postMergedDeliveryBroadcast({
        project,
        task: mergedTask,
        ...(resolvedTargetBranch ? { targetBranch: resolvedTargetBranch } : {}),
        ...(resolvedCommitSha ? { codeCommitSha: resolvedCommitSha } : {}),
        ...(specDocUrl ? { specDocUrl } : {}),
      });

      return mergedTask;
    });
  }

  private async postMergedDeliveryBroadcast(params: {
    readonly project: ProjectConfig;
    readonly task: WorkflowState;
    readonly targetBranch?: string;
    readonly codeCommitSha?: string;
    readonly specDocUrl?: string;
  }): Promise<void> {
    const { project, task } = params;
    const chatId = project.chatId?.trim();
    if (!chatId) {
      return;
    }
    try {
      const client = this.options.getClient(project.name);
      const createCard = client?.cardkit?.v1?.card?.create;
      const createMessage = client?.im?.message?.create;
      if (typeof createCard !== 'function' || typeof createMessage !== 'function') {
        this.logger.warn(
          'Skipping main-group Merged Delivery Card broadcast: Feishu client lacks cardkit/im.message.create',
          { projectId: project.name, slug: task.slug },
        );
        return;
      }

      const requesterLabel =
        task.requesterName?.trim() || (await this.resolveName(project.name, task.requesterId));
      const reviewToken =
        task.acceptanceDocToken ??
        task.gate2DocToken ??
        task.reviewDocToken ??
        task.planDocToken ??
        task.gate1DocToken;
      const reviewDocUrl = reviewToken ? this.resolveDocUrl(project.name, reviewToken) : undefined;

      const card = buildMergedDeliveryCard({
        slug: task.slug,
        ...(task.title ? { title: task.title } : {}),
        ...(params.targetBranch ? { targetBranch: params.targetBranch } : {}),
        ...(params.codeCommitSha ? { codeCommitSha: params.codeCommitSha } : {}),
        ...(requesterLabel ? { requesterLabel } : {}),
        ...(params.specDocUrl ? { specDocUrl: params.specDocUrl } : {}),
        ...(reviewDocUrl ? { reviewDocUrl } : {}),
      });

      const createRes = await createCard({
        data: {
          type: 'card_json',
          data: JSON.stringify(card),
        },
      });
      if (createRes?.code !== undefined && createRes.code !== 0) {
        this.logger.warn('Failed to create main-group Merged Delivery Card', {
          projectId: project.name,
          slug: task.slug,
          code: createRes.code,
          msg: createRes.msg,
        });
        return;
      }
      const cardId = createRes?.data?.card_id?.trim();
      if (!cardId) {
        this.logger.warn('Main-group Merged Delivery Card creation returned no card_id', {
          projectId: project.name,
          slug: task.slug,
        });
        return;
      }

      const sendRes = await createMessage({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify({
            type: 'card',
            data: { card_id: cardId },
          }),
        },
      });
      if (sendRes?.code !== undefined && sendRes.code !== 0) {
        this.logger.warn('Failed to send main-group Merged Delivery Card', {
          projectId: project.name,
          slug: task.slug,
          code: sendRes.code,
          msg: sendRes.msg,
        });
      }
    } catch (error) {
      this.logger.warn('Main-group Merged Delivery Card broadcast failed', {
        projectId: project.name,
        slug: task.slug,
        error: errorMessage(error),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Async Subagent Completion & Herdr Supervision
  // ---------------------------------------------------------------------------

  /**
   * Ensures a live `TaskHerdrSessionController` (`herdr --session specovo`) is started and
   * attached to `Orchestrator` whenever the given workflow is actively in `coding`,
   * `verifying`, or `outcome_review` and `useHerdrSupervisor` is enabled (including after
   * daemon restarts or Herdr idle reclamation).
   */
  public async ensureHerdrControllerIfActive(
    projectId: string,
    slug: string,
  ): Promise<TaskHerdrSessionController | undefined> {
    if (!this.options.useHerdrSupervisor) {
      return undefined;
    }
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    const task = this.store.getWorkflowState(projectId, slug);
    if (
      !task ||
      (task.stage !== 'coding' &&
        task.stage !== 'verifying' &&
        task.stage !== 'outcome_review')
    ) {
      return undefined;
    }
    const project = this.store.readProjectConfig(projectId);
    return this.ensureTaskHerdrController(project, task);
  }

  private async ensureTaskHerdrController(
    project: ProjectConfig,
    task: WorkflowState,
  ): Promise<TaskHerdrSessionController | undefined> {
    if (!this.options.useHerdrSupervisor) {
      return undefined;
    }
    const effective = this.store.resolveEffectiveConfig(project.name, task.slug);
    const herdrIdleTimeoutMinutes = effective.development.herdrIdleTimeoutMinutes;
    const key = this.taskKey(project.name, task.slug);
    const existing = this.taskHerdrControllers.get(key);
    if (existing) {
      existing.setIdleTimeoutMinutes(herdrIdleTimeoutMinutes);
      await existing.ensureStarted();
      this.orchestrator.attachTaskHerdrController(project.name, task.threadId, existing);
      return existing;
    }
    const worktreePath = this.worktreeManager.getWorktreePath(project.name, task.slug);
    const controller = new TaskHerdrSessionController({
      specovoHome: this.store.homeDir,
      project,
      task,
      ...(this.options.herdrSessionName ? { sessionName: this.options.herdrSessionName } : {}),
      worktreePath,
      artifactsDirPath: this.worktreeManager.getArtifactsPath(project.name, task.slug),
      skillsDirPath: this.store.paths.developmentSkillsDir,
      herdrIdleTimeoutMinutes,
    });
    await controller.ensureStarted();
    this.taskHerdrControllers.set(key, controller);
    this.orchestrator.attachTaskHerdrController(project.name, task.threadId, controller);
    return controller;
  }

  private async stopTaskHerdrController(
    projectId: string,
    slug: string,
    threadId?: string,
  ): Promise<void> {
    const key = this.taskKey(projectId, slug);
    const existing = this.taskHerdrControllers.get(key);
    if (existing) {
      this.taskHerdrControllers.delete(key);
      try {
        await existing.dispose();
      } catch (error) {
        this.logger.warn('Failed to stop task Herdr controller cleanly', {
          projectId,
          slug,
          error: errorMessage(error),
        });
      }
    }
    if (threadId) {
      this.orchestrator.attachTaskHerdrController(projectId, threadId, undefined);
    }
  }

  private trackAsyncSubagent(projectId: string, threadId: string, subagentId: string): void {
    if (this.completedAsyncSubagentIds.has(subagentId)) {
      return;
    }
    const activeBg = this.orchestrator.getActiveBackgroundSubagent(projectId, threadId, subagentId);
    if (!activeBg) {
      return;
    }
    if (this.pendingAsyncSubagentResolvers.has(subagentId)) {
      return;
    }
    const waitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.pendingAsyncSubagentResolvers.delete(subagentId);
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
    this.track(waitPromise);
  }

  public handleMailboxDelivery(event: MailboxWakeEvent): Promise<void> {
    if (event.delivery.id) {
      this.handledMailboxDeliveryIds.add(event.delivery.id);
      if (this.handledMailboxDeliveryIds.size > 500) {
        const oldest = this.handledMailboxDeliveryIds.values().next().value;
        if (oldest !== undefined) {
          this.handledMailboxDeliveryIds.delete(oldest);
        }
      }
    }

    const releaseWake = this.streamingCards.beginMailboxWake(event.projectId, event.threadId);
    this.trackThreadQuiescence(event.projectId, event.threadId);

    const threadKey = `${event.projectId}::${event.threadId}`;
    const prev = this.mailboxThreadQueues.get(threadKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.processMailboxDelivery(event, releaseWake))
      .catch((error: unknown) => {
        releaseWake();
        this.recordFailure(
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
    this.track(run);
    return run;
  }

  private async processMailboxDelivery(
    event: MailboxWakeEvent,
    releaseWake: () => void,
  ): Promise<void> {
    const project = this.store.readProjectConfig(event.projectId);
    const activeTask = this.findActiveWorkflowForThread(
      event.projectId,
      event.threadId,
      event.changeSlug,
    );

    if (event.changeSlug) {
      const explicitTask = this.store.getWorkflowState(event.projectId, event.changeSlug);
      if (explicitTask && TERMINAL_STAGES.has(explicitTask.stage)) {
        releaseWake();
        this.streamingCards.notifyThreadSettled(event.projectId, event.threadId);
        return;
      }
    }

    if (activeTask && (activeTask.stage === 'coding' || activeTask.stage === 'verifying')) {
      await this.syncTasksChecklistFromDisk(project.name, activeTask.slug).catch(() => undefined);
    }

    const slug = activeTask?.slug;
    const key = slug ? this.taskKey(event.projectId, slug) : undefined;
    const worktreePath = slug ? this.worktreeManager.getWorktreePath(project.name, slug) : undefined;
    const artifactsDirPath = slug
      ? this.worktreeManager.getArtifactsPath(project.name, slug)
      : undefined;
    let herdrController: TaskHerdrSessionController | undefined;
    if (
      activeTask &&
      (activeTask.stage === 'coding' ||
        activeTask.stage === 'verifying' ||
        activeTask.stage === 'outcome_review') &&
      this.options.useHerdrSupervisor
    ) {
      herdrController = await this.ensureTaskHerdrController(project, activeTask);
    } else if (key) {
      herdrController = this.taskHerdrControllers.get(key);
      if (herdrController && slug) {
        const effective = this.store.resolveEffectiveConfig(project.name, slug);
        herdrController.setIdleTimeoutMinutes(effective.development.herdrIdleTimeoutMinutes);
      }
    }

    const wakeSenderId =
      activeTask?.approvalState.gate1?.approvedBy ??
      project.maintainers[0] ??
      activeTask?.requesterId ??
      'system';
    const anchor = activeTask
      ? this.resolveThreadReplyAnchor(project.name, activeTask)
      : this.resolveGenericThreadAnchor(project.name, event.threadId);
    const botTurnEnv = this.options.botControl?.buildOrchestratorTurnEnv({
      scope: 'bound_group',
      projectId: project.name,
      chatId: project.chatId,
      threadId: event.threadId,
      rootMessageId: anchor,
      messageId: anchor,
      senderId: wakeSenderId,
    });

    const turn = await streamOrchestratorTurnInThread({
      client: this.options.getClient(project.name),
      replyToMessageId: anchor,
      projectId: project.name,
      canonicalThreadId: event.threadId,
      origin: 'mailbox',
      orchestrator: this.orchestrator,
      registry: this.streamingCards,
      releaseMailboxWake: releaseWake,
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: event.threadId,
      },
      initialStatus: 'Processing subagent update...',
      foldRegistry: this.foldRegistry,
      ...(this.options.onThreadAlias ? { onThreadAlias: this.options.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        this.orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: event.threadId,
          senderId: wakeSenderId,
          messageText: event.delivery.content,
          changeSlug: slug ?? null,
          worktreePath: worktreePath ?? null,
          ...(artifactsDirPath ? { artifactsDirPath } : {}),
          ...(activeTask?.coder ? { coderOverride: activeTask.coder } : {}),
          ...(activeTask?.reviewer ? { reviewerOverride: activeTask.reviewer } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          allowBatchQuestions: true,
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (activeTask && (activeTask.stage === 'coding' || activeTask.stage === 'verifying')) {
      await this.syncTasksChecklistFromDisk(project.name, activeTask.slug).catch(() => undefined);
    }

    if (
      turn.spawnedAsyncSubagentId ||
      !this.orchestrator.isThreadQuiescent(project.name, event.threadId)
    ) {
      this.trackThreadQuiescence(project.name, event.threadId);
      if (turn.spawnedAsyncSubagentId) {
        this.trackAsyncSubagent(project.name, event.threadId, turn.spawnedAsyncSubagentId);
      }
    }
  }

  public handleAsyncSubagentCompleted(event: AsyncSubagentCompletionEvent): void {
    this.completedAsyncSubagentIds.add(event.subagentId);
    const releaseTracker = (): void => {
      const done = this.pendingAsyncSubagentResolvers.get(event.subagentId);
      if (done) {
        this.pendingAsyncSubagentResolvers.delete(event.subagentId);
        done();
      }
    };

    // If `setMailboxDeliveryHandler` already handled this Mailbox delivery, skip duplicate wakeup.
    if (event.deliveryId && this.handledMailboxDeliveryIds.has(event.deliveryId)) {
      releaseTracker();
      return;
    }

    if (event.status === 'cancelled') {
      releaseTracker();
      return;
    }

    const description = event.description ?? event.label ?? 'background';
    const outputText = event.answerText.trim() || event.errorMessage?.trim() || '(no output)';
    const content =
      event.deliveryContent?.trim() ||
      [`Subagent ${event.subagentId} finished.`, description, outputText].join('\n');

    void this.handleMailboxDelivery({
      projectId: event.projectId,
      threadId: event.threadId,
      rootId: this.orchestrator.getThreadRootId(event.projectId, event.threadId) ?? 'root00',
      ...(event.changeSlug ? { changeSlug: event.changeSlug } : {}),
      delivery: {
        id: event.deliveryId ?? `legacy-${event.subagentId}-${this.nowFn().getTime()}`,
        from: event.subagentId,
        to: this.orchestrator.getThreadRootId(event.projectId, event.threadId) ?? 'root00',
        kind: event.deliveryKind ?? 'completion',
        description,
        content,
        createdAt: this.nowFn().getTime(),
        ...(event.changeSlug ? { changeSlug: event.changeSlug } : {}),
      },
      subagentStatus: event.status === 'error' ? 'failed' : 'idle',
      elapsedMs: event.elapsedMs,
    });
    releaseTracker();
  }

  private onExecutionHeartbeat(
    projectId: string,
    slug: string,
    heartbeat: ProgressHeartbeatEvent,
    persistStage: boolean,
  ): void {
    const cardStage: WorkflowStage | undefined =
      heartbeat.stage === 'coding' || heartbeat.stage === 'verifying' ? heartbeat.stage : undefined;
    if (persistStage && cardStage) {
      try {
        this.store.updateWorkflowState(projectId, slug, (current) =>
          current.stage === 'coding' || current.stage === 'verifying'
            ? {
                ...current,
                stage: cardStage,
                reworkRound: heartbeat.reworkRound ?? current.reworkRound ?? 1,
                updatedAt: this.nowFn().toISOString(),
              }
            : current,
        );
      } catch (error) {
        this.logger.warn('Failed to persist heartbeat stage', { error: errorMessage(error) });
      }
    }
    const card = this.progressCards.get(this.taskKey(projectId, slug));
    if (!card) {
      return;
    }
    const patch: Partial<ThreadProgressCardState> = {
      currentAction: heartbeat.action,
      reworkRound: {
        current: heartbeat.reworkRound ?? 1,
      },
      ...(persistStage && cardStage ? { stage: cardStage } : {}),
    };
    void card.updateProgress(patch).catch((error: unknown) => {
      this.logger.warn('Progress card heartbeat update failed', { error: errorMessage(error) });
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle actions: abandon, retry, single-repo revert
  // ---------------------------------------------------------------------------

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
      this.abandonTaskInternal(projectId, slug, operatorId, options),
    );
  }

  public async retryTask(
    projectId: string,
    slug: string,
    operatorId: string,
    guidanceText?: string,
  ): Promise<void> {
    await this.enqueueTaskJob(projectId, slug, 'retry', () =>
      this.retryTaskInternal(projectId, slug, operatorId, guidanceText),
    );
  }

  public async tryContextualThreadRetry(
    projectId: string,
    slug: string,
    senderId: string,
    guidanceText: string,
  ): Promise<boolean> {
    const cleanSender = senderId.trim();
    const cleanGuidance = guidanceText.trim();
    if (!cleanSender || !cleanGuidance) {
      return false;
    }
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    if (task.stage !== 'blocked') {
      return false;
    }
    if (!this.isProjectMemberOrMaintainer(project.name, cleanSender)) {
      return false;
    }
    const card = await this.ensureProgressCard(projectId, slug);
    if (card) {
      return card.handleThreadGuidanceReply(cleanSender, cleanGuidance);
    }
    await this.retryTask(projectId, slug, cleanSender, cleanGuidance);
    return true;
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

  private assertAuthorizedProjectMember(
    project: ProjectConfig,
    operatorId: string,
    slug: string,
  ): void {
    const trimmed = operatorId.trim();
    if (!trimmed || !this.isProjectMemberOrMaintainer(project.name, trimmed)) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${operatorId}" is not a member of project "${project.name}" for workflow "${slug}".`,
      );
    }
  }

  private async lockOpenApprovalCards(
    projectId: string,
    slug: string,
    reason: string,
    options?: {
      readonly exceptPhase?: ApprovalPhase;
      readonly previousTask?: WorkflowState;
    },
  ): Promise<void> {
    let matchedInMemory = false;
    for (const existing of [...this.approvalSessions.values()]) {
      if (existing.projectId !== projectId || existing.slug !== slug) {
        continue;
      }
      if (options?.exceptPhase && existing.phase === options.exceptPhase) {
        continue;
      }
      matchedInMemory = true;
      if (!existing.controller.isLocked()) {
        try {
          await existing.controller.markSuperseded(reason);
        } catch (err) {
          this.logger.warn('Failed to auto-lock dangling approval card in-place', {
            projectId,
            slug,
            sessionId: existing.id,
            error: errorMessage(err),
          });
        }
      }
      this.approvalSessions.delete(existing.id);
      const gk = this.gateKey(projectId, slug, existing.gate);
      if (this.activeSessionByGate.get(gk) === existing.id) {
        this.activeSessionByGate.delete(gk);
      }
    }

    const candidateTask = options?.previousTask ?? this.store.getWorkflowState(projectId, slug);
    const hasPendingPersistedCard =
      !matchedInMemory &&
      Boolean(candidateTask?.approvalCardId?.trim()) &&
      ((candidateTask?.stage === 'plan_review' &&
        options?.exceptPhase !== 'plan' &&
        candidateTask.approvalState.gate1?.status !== 'approved' &&
        candidateTask.approvalState.gate1?.status !== 'changes_requested') ||
        (candidateTask?.stage === 'outcome_review' &&
          options?.exceptPhase !== 'acceptance' &&
          candidateTask.approvalState.gate2?.status !== 'approved' &&
          candidateTask.approvalState.gate2?.status !== 'changes_requested'));

    if (hasPendingPersistedCard && candidateTask) {
      try {
        const rehydrated = await this.rehydrateApprovalSession(projectId, candidateTask);
        await rehydrated.controller.markSuperseded(reason);
        this.approvalSessions.delete(rehydrated.id);
        const gk = this.gateKey(projectId, slug, rehydrated.gate);
        if (this.activeSessionByGate.get(gk) === rehydrated.id) {
          this.activeSessionByGate.delete(gk);
        }
      } catch (err) {
        this.logger.warn('Failed to auto-lock pre-restart dangling approval card in-place', {
          projectId,
          slug,
          cardId: candidateTask.approvalCardId,
          error: errorMessage(err),
        });
      }
    }
  }

  private dropApprovalSessions(projectId: string, slug: string): void {
    for (const [id, session] of [...this.approvalSessions.entries()]) {
      if (session.projectId === projectId && session.slug === slug) {
        this.approvalSessions.delete(id);
      }
    }
    this.activeSessionByGate.delete(this.gateKey(projectId, slug, 'gate_1'));
    this.activeSessionByGate.delete(this.gateKey(projectId, slug, 'gate_2'));
  }

  private async abandonTaskInternal(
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
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    if (options?.allowGlobalAdmin) {
      if (!operatorId.trim()) {
        throw new WorkflowError(
          'UNAUTHORIZED_OPERATOR',
          `Operator "${operatorId}" is not authorized to abandon "${task.slug}".`,
        );
      }
    } else {
      this.assertAuthorizedProjectMember(project, operatorId, task.slug);
    }
    if (TERMINAL_STAGES.has(task.stage)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${slug}" cannot be abandoned from "${task.stage}".`,
      );
    }
    this.stopTasksPolling(projectId, slug);
    const running = this.executions.get(this.taskKey(projectId, slug));
    if (running?.isRunning()) {
      await running.cancel();
    }
    const activeBg = this.orchestrator.getActiveBackgroundSubagent(projectId, task.threadId);
    if (activeBg?.isRunning()) {
      await activeBg.cancel();
    }
    await this.orchestrator.stopWorkflowSubagents(projectId, task.threadId);
    await this.stopTaskHerdrController(projectId, slug, task.threadId);
    if (!options?.callerThreadId || options.callerThreadId !== task.threadId) {
      this.orchestrator.setThreadTurnEventObserver(projectId, task.threadId, undefined);
      await this.streamingCards.interruptThread(projectId, task.threadId);
    }
    await this.worktreeManager.teardownWorktree({ project, slug, deleteBranch: true });
    await this.orchestrator.detachWorkflowFromThread(projectId, task.threadId, slug);
    await this.lockOpenApprovalCards(projectId, slug, 'Closed — workflow abandoned', {
      previousTask: task,
    });
    this.dropApprovalSessions(projectId, slug);
    this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: 'abandoned',
      updatedAt: this.nowFn().toISOString(),
    }));
    const progressCard = this.progressCards.get(this.taskKey(projectId, slug));
    progressCard?.stopHeartbeat();

    const runOutboundEffects = async (): Promise<void> => {
      if (!options?.skipProgressCardUpdate) {
        try {
          await this.updateProgressCard(projectId, slug, {
            stage: 'abandoned',
            pendingAbandonConfirm: false,
            currentAction: 'Worktree deleted',
            reworkRound: undefined,
          });
        } catch (err) {
          this.logger.warn('Progress card update failed during abandonTaskInternal', {
            projectId,
            slug,
            error: errorMessage(err),
          });
        }
      }
      const activeProgressCard = this.progressCards.get(this.taskKey(projectId, slug));
      if (activeProgressCard) {
        await activeProgressCard.tryUnpinMessage();
      } else {
        await this.bestEffortUnpinMessage(
          projectId,
          task.progressMessageId?.trim() || task.progressCardMessageId?.trim(),
        );
      }
      await this.syncTaskOutbound(projectId, slug);
    };

    if (options?.deferOutboundSync) {
      this.track(
        runOutboundEffects().catch((err) => {
          this.logger.warn('Deferred abandon outbound sync failed', {
            projectId,
            slug,
            error: errorMessage(err),
          });
        }),
      );
    } else {
      await runOutboundEffects();
    }
  }

  private async retryTaskInternal(
    projectId: string,
    slug: string,
    operatorId: string,
    guidanceText?: string,
  ): Promise<void> {
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    const cleanGuidance = guidanceText?.trim();
    this.assertAuthorizedProjectMember(project, operatorId, task.slug);
    if (task.stage !== 'blocked') {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${slug}" is not blocked (stage "${task.stage}").`,
      );
    }
    const worktreePath = this.worktreeManager.getWorktreePath(project.name, slug);
    const artifactsDirPath = this.worktreeManager.getArtifactsPath(project.name, slug);
    const isPostAcceptanceMergeRetry = task.approvalState.gate2?.status === 'approved';
    const nextStage: WorkflowStage = isPostAcceptanceMergeRetry
      ? 'merging'
      : task.approvalState.gate1?.status === 'approved'
        ? 'coding'
        : 'intake';
    this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: nextStage,
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(projectId, slug, {
      stage: nextStage,
      errorSummary: undefined,
      currentAction: isPostAcceptanceMergeRetry
        ? 'Retrying spec-sync & merge via Orchestrator...'
        : cleanGuidance
          ? 'Retrying with supplemental thread guidance...'
          : 'Retrying workflow execution...',
    });
    await this.syncTaskOutbound(projectId, slug);

    const updatedTask = this.store.readWorkflowState(projectId, slug);
    const anchor = this.resolveThreadReplyAnchor(project.name, updatedTask);
    const botTurnEnv = this.buildBotTurnEnv(project, updatedTask, operatorId, anchor);
    const herdrController =
      nextStage === 'coding' && this.options.useHerdrSupervisor
        ? await this.ensureTaskHerdrController(project, updatedTask)
        : undefined;

    const retryPrompt = [
      `[System Retry Triggered for workflow \`${slug}\`]`,
      ...(cleanGuidance ? [`Guidance: ${cleanGuidance}`] : []),
      nextStage === 'merging'
        ? 'Complete spec-sync, merge onto the target branch cleanly, and call `specovo-bot finish` once verified.'
        : nextStage === 'coding'
          ? 'Resume implementation/verification in the existing worktree and submit the acceptance approval card when ready.'
          : 'Resume planning in the existing worktree and submit the plan approval card when ready.',
    ].join('\n');

    const turn = await streamOrchestratorTurnInThread({
      client: this.options.getClient(project.name),
      replyToMessageId: anchor,
      projectId: project.name,
      canonicalThreadId: updatedTask.threadId,
      origin: 'system',
      orchestrator: this.orchestrator,
      registry: this.streamingCards,
      stopActionPayload: {
        scope: 'bound_group',
        projectId: project.name,
        threadId: updatedTask.threadId,
      },
      initialStatus: 'Retrying workflow...',
      foldRegistry: this.foldRegistry,
      ...(this.options.onThreadAlias ? { onThreadAlias: this.options.onThreadAlias } : {}),
      runTurn: (onToolStep, onTextSnapshot, onTurnEvent) =>
        this.orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: updatedTask.threadId,
          senderId: operatorId,
          messageText: retryPrompt,
          changeSlug: slug,
          worktreePath,
          artifactsDirPath,
          ...(updatedTask.coder ? { coderOverride: updatedTask.coder } : {}),
          ...(updatedTask.reviewer ? { reviewerOverride: updatedTask.reviewer } : {}),
          ...(herdrController ? { herdrController } : {}),
          ...(botTurnEnv ? { extraBashEnv: botTurnEnv } : {}),
          allowBatchQuestions: true,
          onToolStep,
          onTextSnapshot,
          onTurnEvent,
        }),
    });

    if (
      turn.spawnedAsyncSubagentId ||
      !this.orchestrator.isThreadQuiescent(project.name, updatedTask.threadId)
    ) {
      this.trackThreadQuiescence(project.name, updatedTask.threadId);
      if (turn.spawnedAsyncSubagentId) {
        this.trackAsyncSubagent(project.name, updatedTask.threadId, turn.spawnedAsyncSubagentId);
      }
    }
  }

  /**
   * `Maintainer`-only 2-step confirmed single-repository `git revert` triggered from the
   * Project Workflows Dashboard Card.
   */
  public async revertMergedTask(
    request: PairedRevertRequest,
    options?: { deferOutboundSync?: boolean },
  ): Promise<PairedRevertResult> {
    const project = this.store.readProjectConfig(request.projectId);
    if (!this.isProjectMemberOrMaintainer(project.name, request.operatorId)) {
      return {
        ok: false,
        reason: `Permission denied: Operator "${request.operatorId}" is not a member of "${project.name}".`,
      };
    }
    const task = this.store.getWorkflowState(request.projectId, request.taskSlug);
    if (!task) {
      return { ok: false, reason: `Workflow "${request.taskSlug}" was not found.` };
    }
    if (task.stage !== 'merged') {
      return {
        ok: false,
        reason: `Workflow "${request.taskSlug}" is in stage "${task.stage}" and cannot be reverted.`,
      };
    }
    const commitSha = task.codeCommitSha ?? request.codeCommitSha ?? request.specCommitSha;
    if (!commitSha) {
      return {
        ok: false,
        reason: `Workflow "${request.taskSlug}" has no recorded commit SHA to revert.`,
      };
    }
    try {
      const result = await this.merger.revertMergedTask({
        project,
        task: {
          slug: request.taskSlug,
          project: request.projectId,
          ...(task.branch ? { branch: task.branch } : {}),
          ...(task.codeTargetBranch ? { codeTargetBranch: task.codeTargetBranch } : {}),
          ...(task.codeBranch ? { codeBranch: task.codeBranch } : {}),
          codeCommitSha: commitSha,
        },
        maintainerId: request.operatorId,
      });
      if (result.status !== 'reverted') {
        return {
          ok: false,
          reason: `Revert aborted safely (${result.conflictRepo ?? 'repo'} conflict): ${result.conflictDetails ?? 'subsequent commits conflict'}`,
        };
      }
      this.store.updateWorkflowState(request.projectId, request.taskSlug, (current) => ({
        ...current,
        stage: 'reverted',
        ...(result.codeRevertCommitSha ? { revertCodeCommitSha: result.codeRevertCommitSha } : {}),
        updatedAt: this.nowFn().toISOString(),
      }));
      const runOutboundEffects = async (): Promise<void> => {
        await this.updateProgressCard(request.projectId, request.taskSlug, {
          stage: 'reverted',
          currentAction: undefined,
        });
        await this.syncTaskOutbound(request.projectId, request.taskSlug);
      };
      if (options?.deferOutboundSync) {
        this.track(
          runOutboundEffects().catch((err) => {
            this.logger.warn('Deferred revert outbound sync failed', {
              projectId: request.projectId,
              slug: request.taskSlug,
              error: errorMessage(err),
            });
          }),
        );
      } else {
        await runOutboundEffects();
      }
      return {
        ok: true,
        ...(result.codeRevertCommitSha
          ? {
              revertCodeCommitSha: result.codeRevertCommitSha,
              revertSpecCommitSha: result.codeRevertCommitSha,
            }
          : {}),
      };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }

  // ---------------------------------------------------------------------------
  // Progress card, thread replies & Dashboard helpers
  // ---------------------------------------------------------------------------

  private buildProgressCardMeta(
    projectId: string,
    task: WorkflowState,
  ): Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>> {
    let coderSummary: string | undefined;
    try {
      const effective = this.store.resolveEffectiveConfig(projectId, task.slug);
      const coder = effective.development.coder;
      coderSummary = coder.model?.trim()
        ? `${coder.harness}/${coder.model.trim()}`
        : coder.harness;
    } catch {
      coderSummary = undefined;
    }

    const targetBranch = task.codeTargetBranch?.trim() || undefined;
    const branch = task.branch?.trim() || task.codeBranch?.trim() || undefined;
    const requesterLabel = task.requesterName?.trim() || undefined;
    const codeCommitSha = task.codeCommitSha?.trim() || undefined;

    return {
      ...(targetBranch ? { targetBranch } : {}),
      ...(branch ? { branch } : {}),
      ...(requesterLabel ? { requesterLabel } : {}),
      ...(coderSummary ? { coderSummary } : {}),
      ...(codeCommitSha ? { codeCommitSha } : {}),
    };
  }

  private buildTerminalProgressCardState(
    projectId: string,
    task: WorkflowState,
  ): ThreadProgressCardState {
    const reviewToken =
      task.acceptanceDocToken ??
      task.gate2DocToken ??
      task.reviewDocToken ??
      task.planDocToken ??
      task.gate1DocToken;
    const reviewDocUrl = reviewToken ? this.resolveDocUrl(projectId, reviewToken) : undefined;
    return {
      projectId,
      taskSlug: task.slug,
      ...(task.title ? { title: task.title } : {}),
      requesterId: task.requesterId,
      stage: task.stage,
      ...this.buildProgressCardMeta(projectId, task),
      ...(reviewDocUrl ? { reviewDocUrl } : {}),
      pendingAbandonConfirm: false,
      ...(task.stage === 'abandoned' ? { currentAction: 'Worktree deleted' } : {}),
    };
  }

  private async bestEffortUnpinMessage(projectId: string, messageId?: string): Promise<void> {
    const cleanId = messageId?.trim();
    if (!cleanId) {
      return;
    }
    try {
      const client = this.options.getClient(projectId);
      const pinApi = (
        client.im as unknown as
          | { pin?: { delete?: (payload: { path: { message_id: string } }) => Promise<unknown> } }
          | undefined
      )?.pin;
      if (typeof pinApi?.delete === 'function') {
        await pinApi.delete({ path: { message_id: cleanId } });
        return;
      }
      if (typeof client.request === 'function') {
        await client.request({
          method: 'DELETE',
          url: `/open-apis/im/v1/pins/${encodeURIComponent(cleanId)}`,
        });
      }
    } catch {
      // Optional best-effort unpin: swallow missing-scope / already-unpinned errors gracefully.
    }
  }

  public async ensureProgressCard(
    projectId: string,
    slug: string,
  ): Promise<ThreadProgressCardController | undefined> {
    const key = this.taskKey(projectId, slug);
    const existing = this.progressCards.get(key);
    if (existing) {
      return existing;
    }
    const task = this.store.readWorkflowState(projectId, slug);
    const persistedMessageId =
      task.progressMessageId?.trim() || task.progressCardMessageId?.trim();
    const anchor = this.threadAnchors.get(key) ?? persistedMessageId;
    if (!anchor) {
      this.logger.warn('No thread anchor registered for progress card', { projectId, slug });
      return undefined;
    }
    const controller = new ThreadProgressCardController({
      client: this.options.getClient(projectId),
      initialState: {
        projectId,
        taskSlug: slug,
        ...(task.title ? { title: task.title } : {}),
        requesterId: task.requesterId,
        stage: task.stage,
        ...this.buildProgressCardMeta(projectId, task),
      },
      replyToMessageId: anchor,
      ...(task.progressCardId?.trim() ? { initialCardId: task.progressCardId.trim() } : {}),
      ...(persistedMessageId ? { initialMessageId: persistedMessageId } : {}),
      getMaintainers: () => this.store.readProjectConfig(projectId).maintainers,
      getProjectMembers: () => {
        const cfg = this.store.readProjectConfig(projectId);
        return [...cfg.maintainers, ...cfg.members];
      },
      isAuthorizedMember: (openId) => this.isProjectMemberOrMaintainer(projectId, openId),
      onAbandonAndClose: ({ operatorId }) => {
        this.deferTaskJob(projectId, slug, 'abandon', () =>
          this.abandonTaskInternal(projectId, slug, operatorId, {
            skipProgressCardUpdate: true,
          }),
        );
      },
      onRetry: ({ operatorId, guidanceText }) => {
        this.deferTaskJob(projectId, slug, 'retry', () =>
          this.retryTaskInternal(projectId, slug, operatorId, guidanceText),
        );
      },
      ...(this.options.progressHeartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: this.options.progressHeartbeatIntervalMs }
        : {}),
      ...(this.options.remindCooldownMs !== undefined
        ? { remindCooldownMs: this.options.remindCooldownMs }
        : {}),
      now: () => this.nowFn().getTime(),
    });
    this.progressCards.set(key, controller);
    const started = await controller.ensureStarted();
    if (
      (started.cardId && task.progressCardId !== started.cardId) ||
      (started.messageId &&
        (task.progressMessageId !== started.messageId ||
          task.progressCardMessageId !== started.messageId))
    ) {
      this.store.updateWorkflowState(projectId, slug, (current) => ({
        ...current,
        ...(started.cardId ? { progressCardId: started.cardId } : {}),
        ...(started.messageId
          ? {
              progressMessageId: started.messageId,
              progressCardMessageId: started.messageId,
            }
          : {}),
      }));
    }
    return controller;
  }

  private async readWorktreeTasksChecklist(projectId: string, slug: string) {
    try {
      const worktreePath = this.worktreeManager.getWorktreePath(projectId, slug);
      const changeDir = resolveChangeDir(worktreePath, slug);
      const content = await fs.readFile(path.join(changeDir, 'tasks.md'), 'utf8');
      return parseTasksMarkdownChecklist(content);
    } catch {
      return [];
    }
  }

  private buildChecklistSignature(
    items: readonly { readonly id?: string; readonly label: string; readonly completed: boolean }[],
  ): string {
    return items
      .map((item) => `${item.completed ? '1' : '0'}:${item.id ?? ''}:${item.label}`)
      .join('|');
  }

  /**
   * Reads `<worktree>/spec/changes/<slug>/tasks.md` fresh from disk and updates the pinned
   * in-thread `ThreadProgressCard` whenever `- [x]` checkboxes change (zero `report_progress` needed).
   */
  public async syncTasksChecklistFromDisk(projectId: string, slug: string): Promise<boolean> {
    const key = this.taskKey(projectId, slug);
    const task = this.store.getWorkflowState(projectId, slug);
    if (!task || (task.stage !== 'coding' && task.stage !== 'verifying')) {
      this.stopTasksPolling(projectId, slug);
      return false;
    }
    const checklist = await this.readWorktreeTasksChecklist(projectId, slug);
    if (checklist.length === 0) {
      return false;
    }
    const signature = this.buildChecklistSignature(checklist);
    if (this.lastTasksChecklistSignature.get(key) === signature) {
      return false;
    }
    this.lastTasksChecklistSignature.set(key, signature);
    const card = await this.ensureProgressCard(projectId, slug);
    if (!card) {
      return false;
    }
    await card.updateProgress({ checklist });
    return true;
  }

  private syncTasksPollingForStage(
    projectId: string,
    slug: string,
    stage: WorkflowStage,
  ): void {
    const key = this.taskKey(projectId, slug);
    if (stage !== 'coding' && stage !== 'verifying') {
      this.stopTasksPolling(projectId, slug);
      return;
    }
    if (this.tasksPollTimers.has(key)) {
      return;
    }
    const intervalMs =
      this.options.progressHeartbeatIntervalMs ?? this.options.heartbeatIntervalMs ?? 15_000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void this.syncTasksChecklistFromDisk(projectId, slug).catch((error: unknown) => {
        this.logger.warn('Automatic tasks.md checklist poll failed', {
          projectId,
          slug,
          error: errorMessage(error),
        });
      });
    }, intervalMs);
    timer.unref?.();
    this.tasksPollTimers.set(key, timer);
  }

  private stopTasksPolling(projectId: string, slug: string): void {
    const key = this.taskKey(projectId, slug);
    const timer = this.tasksPollTimers.get(key);
    if (timer) {
      clearInterval(timer);
      this.tasksPollTimers.delete(key);
    }
    this.lastTasksChecklistSignature.delete(key);
  }

  private findActiveWorkflowForThread(
    projectId: string,
    threadId: string,
    preferredSlug?: string,
  ): WorkflowState | undefined {
    try {
      if (preferredSlug?.trim()) {
        const direct = this.store.getWorkflowState(projectId, preferredSlug.trim());
        if (direct && !TERMINAL_STAGES.has(direct.stage)) {
          return direct;
        }
      }
      return this.store
        .listWorkflows(projectId)
        .find((wf) => wf.threadId === threadId && !TERMINAL_STAGES.has(wf.stage));
    } catch {
      return undefined;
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
    return threadId.startsWith('thread_') ? threadId.slice('thread_'.length) : threadId;
  }

  private async updateProgressCard(
    projectId: string,
    slug: string,
    patch: Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>>,
  ): Promise<void> {
    try {
      const task = this.store.getWorkflowState(projectId, slug);
      const effectiveStage = patch.stage ?? task?.stage;
      let resolvedChecklist = patch.checklist;
      if (
        resolvedChecklist === undefined &&
        effectiveStage &&
        !TERMINAL_STAGES.has(effectiveStage)
      ) {
        const diskChecklist = await this.readWorktreeTasksChecklist(projectId, slug);
        if (diskChecklist.length > 0) {
          resolvedChecklist = diskChecklist;
        }
      }
      if (resolvedChecklist && resolvedChecklist.length > 0) {
        this.lastTasksChecklistSignature.set(
          this.taskKey(projectId, slug),
          this.buildChecklistSignature(resolvedChecklist),
        );
      }
      const card = await this.ensureProgressCard(projectId, slug);
      await card?.updateProgress({
        ...(task ? this.buildProgressCardMeta(projectId, task) : {}),
        ...patch,
        ...(resolvedChecklist !== undefined ? { checklist: resolvedChecklist } : {}),
      });
      if (effectiveStage) {
        this.syncTasksPollingForStage(projectId, slug, effectiveStage);
      }
    } catch (error) {
      this.logger.warn('Progress card update failed', {
        projectId,
        slug,
        error: errorMessage(error),
      });
    }
  }

  private async replyToThread(projectId: string, slug: string, text: string): Promise<void> {
    const key = this.taskKey(projectId, slug);
    const anchor =
      this.threadAnchors.get(key) ??
      this.store.readWorkflowState(projectId, slug).progressCardMessageId;
    if (!anchor) {
      return;
    }
    try {
      await replyInThread(this.options.getClient(projectId), anchor, text);
    } catch (error) {
      this.logger.warn('Thread reply failed', { projectId, slug, error: errorMessage(error) });
    }
  }

  private resolveThreadReplyAnchor(projectId: string, task: WorkflowState): string {
    return (
      this.getThreadAnchor(projectId, task.slug) ??
      task.approvalCardMessageId ??
      task.progressCardMessageId ??
      (task.threadId.startsWith('thread_') ? task.threadId.slice('thread_'.length) : task.threadId)
    );
  }

  private buildBotTurnEnv(
    project: ProjectConfig,
    task: WorkflowState,
    senderId: string,
    rootMessageId: string,
  ): Record<string, string> | undefined {
    return this.options.botControl?.buildOrchestratorTurnEnv({
      scope: 'bound_group',
      projectId: project.name,
      chatId: project.chatId,
      threadId: task.threadId,
      rootMessageId,
      messageId: rootMessageId,
      senderId,
    });
  }

  private async syncTaskOutbound(projectId: string, _slug: string): Promise<void> {
    await this.refreshProjectDashboard(projectId);
  }

  private async markTaskBlocked(projectId: string, slug: string, summary: string): Promise<void> {
    try {
      this.store.updateWorkflowState(projectId, slug, (current) =>
        TERMINAL_STAGES.has(current.stage)
          ? current
          : { ...current, stage: 'blocked', updatedAt: this.nowFn().toISOString() },
      );
    } catch (error) {
      this.logger.error('Failed to persist blocked stage', { error: errorMessage(error) });
    }
    await this.updateProgressCard(projectId, slug, { stage: 'blocked', errorSummary: summary });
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

  private async listMaintainerRecipients(projectId: string): Promise<MaintainerRecipient[]> {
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

  // ---------------------------------------------------------------------------
  // Per-task serialized job queue
  // ---------------------------------------------------------------------------

  private taskKey(projectId: string, slug: string): string {
    return `${projectId}/${slug}`;
  }

  private gateKey(projectId: string, slug: string, gate: GateKind): string {
    return `${projectId}/${slug}/${gate}`;
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    void promise.then(
      () => this.inflight.delete(promise),
      () => this.inflight.delete(promise),
    );
    return promise;
  }

  private recordFailure(projectId: string, slug: string, job: string, error: unknown): void {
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
        (error.code === 'UNAUTHORIZED_OPERATOR' || error.code === 'UNAUTHORIZED_MAINTAINER')
      ) {
        return;
      }
      if (error instanceof AgentRuntimeError && error.code === 'SUBAGENT_CANCELLED') {
        return;
      }
      await this.markTaskBlocked(projectId, slug, `${label} failed: ${errorMessage(error)}`);
    });
  }
}

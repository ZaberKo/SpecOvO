import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AgentRuntimeError,
  INTERNAL_REWORK_SAFETY_CEILING,
  TaskHerdrSessionController,
  extractLastJsonFence,
  inspectGate1PackageReadiness,
  parseReviewerCliOutput,
  resolveWorkflowRoleRuntimeOptions,
  runFreshGateReviewSubagent,
  startSpecApplySubagent,
  withRoleBaseUrlModels,
  type AsyncSubagentCompletionEvent,
  type GlobalAgentConfig,
  type PendingSubagentQuestion,
  type PostGate1SpecDeltaItem,
  type PreApprovalAuditArtifacts,
  type PreApprovalAuditVerdict,
  type ProgressHeartbeatEvent,
  type ReviewerRunReport,
  type SandboxedBashExecutor,
  type SpecApplyExecutionHandle,
  type SpecApplyExecutionResult,
  type ThreadOrchestratorManager,
  type WorktreeLifecyclePort,
} from '../agents/index.js';
import {
  BwrapSandbox,
  KeyedAsyncMutex,
  SPEC_REPO_BRANCH,
  checkPreSyncSpecImmutability,
  getRefSha,
  isGitRepository,
  isVerifiedMaintainer,
  resolveCodeBaseRef,
  resolveSpecTreeRoot,
  runGit,
  type CodeReconciliationContext,
  type CodeReconciliationResult,
  type DualWorktreeManager,
  type PairedMergeResult,
  type SpecFirstMerger,
} from '../execution/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  ApprovalCardsController,
  ThreadProgressCardController,
  parseTasksMarkdownChecklist,
  type GateApprovalResolution,
  type MaintainerRecipient,
  type ThreadProgressCardState,
} from '../feishu/cards/index.js';
import {
  CloudDocBatchCommentsClient,
  SpecCloudDocsMirror,
  buildGate1ReviewInputFromChangeFiles,
  type MappedBatchDocumentComment,
  type RevisionDeltaEntry,
  type SinglePageReviewDocInput,
} from '../feishu/docs/index.js';
import {
  resolveFeishuWebOrigin,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuSdkClient,
  type GateKind,
} from '../feishu/types.js';
import {
  assertSafeIdentifier,
  type GateApprovalRecord,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import {
  commitChangePackage,
  listChangedLivingSpecPaths,
  readChangePackage,
} from './change-package.js';
import { WorkflowError } from './errors.js';
import {
  applyGate1RoundAnnotations,
  buildGate2ReviewInput,
  firstSentence,
  mapVerdictToFlaggedDecisions,
} from './review-inputs.js';
import { OrchestratorSpecRevisionAuthor } from './revision-author.js';
import { replyInThread } from './thread-messaging.js';
import {
  SILENT_WORKFLOW_LOGGER,
  type GateDecisionEvent,
  type GateDecisionKind,
  type GateSubmissionResult,
  type GateWorkflowEngineOptions,
  type PairedRevertRequest,
  type PairedRevertResult,
  type ProjectDashboardPort,
  type RevisionCommentInput,
  type SpecRevisionAuthor,
  type SpecRevisionReason,
  type TaskIntakeInput,
  type WorkflowJobFailure,
  type WorkflowLogger,
} from './types.js';

interface ApprovalSessionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly slug: string;
  readonly gate: GateKind;
  readonly round: number;
  readonly controller: ApprovalCardsController;
  pendingDecisionKind?: GateDecisionKind;
}

interface GateRevisionPlan {
  readonly round: number;
  readonly deltas: readonly RevisionDeltaEntry[];
  readonly touchedPaths: readonly string[];
}

interface Gate2BugfixContext {
  readonly round: number;
  readonly docToken: string;
  readonly comments: readonly MappedBatchDocumentComment[];
  readonly remark?: string;
  readonly specDeltas?: readonly RevisionDeltaEntry[];
  readonly specResolutionById?: ReadonlyMap<string, string>;
  readonly touchedSpecPaths?: readonly string[];
}

interface ExecutionLaunchOptions {
  readonly bugfixRemark?: string;
  readonly retryGuidance?: string;
  readonly gate2Bugfix?: Gate2BugfixContext;
}

interface AppliedRevision {
  readonly deltas: RevisionDeltaEntry[];
  readonly touchedPaths: string[];
  readonly resolutionById: ReadonlyMap<string, string>;
}

const TERMINAL_STAGES = new Set<WorkflowStage>(['merged', 'abandoned', 'reverted']);
const GATE1_SUBMITTABLE_STAGES = new Set<WorkflowStage>(['intake', 'initializing']);
const BASELINE_MERGE_REMARK =
  'Zero-code baseline Spec initialization: verified Maintainer Gate-1 approval accepted as baseline merge acceptance.';

function gateRecordKey(gate: GateKind): 'gate1' | 'gate2' {
  return gate === 'gate_1' ? 'gate1' : 'gate2';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancellationError(error: unknown): boolean {
  return error instanceof AgentRuntimeError && error.code === 'SUBAGENT_CANCELLED';
}

function withoutCodeWorktree(task: WorkflowState): WorkflowState {
  const { codeWorktreePath: _codePath, codeBranch: _codeBranch, ...rest } = task;
  return rest;
}

function ensureRevisionDeltas(
  deltas: readonly RevisionDeltaEntry[] | undefined,
  round: number,
): RevisionDeltaEntry[] {
  if (deltas && deltas.length > 0) {
    return [...deltas];
  }
  return [
    {
      priorFeedback: 'Maintainer requested another review round.',
      resolutionSummary: `Re-published for Round ${round}.`,
    },
  ];
}

/**
 * End-to-end Gate-1 / Gate-2 state machine wiring the `Orchestrator`,
 * independent pre-review auditor, single-page review Cloud Docs, multi-Maintainer DM
 * approval cards, pinned Project Changes Dashboard Card updates, batch inline-comment
 * revisions, post-Gate-1 `spec-apply` execution, and the `Spec`-first serialized merger.
 *
 * Every gate decision is re-verified against `project.maintainers` in backend TypeScript
 * before any side effect. Heavy follow-up work (revisions, coding, merging) runs on a
 * per-task serialized job queue so Feishu callbacks return immediately.
 */
export class GateWorkflowEngine {
  private readonly options: GateWorkflowEngineOptions;
  private readonly store: SpecovoStore;
  private readonly worktreeManager: DualWorktreeManager;
  private readonly merger: SpecFirstMerger;
  private readonly orchestrator: ThreadOrchestratorManager;
  private readonly worktreePort: WorktreeLifecyclePort;
  private readonly bashExecutor: SandboxedBashExecutor;
  private readonly revisionAuthor: SpecRevisionAuthor;
  private readonly logger: WorkflowLogger;
  private readonly nowFn: () => Date;
  private dashboard?: ProjectDashboardPort;

  private readonly mirrors = new Map<string, SpecCloudDocsMirror>();
  private readonly progressCards = new Map<string, ThreadProgressCardController>();
  private readonly threadAnchors = new Map<string, string>();
  private readonly approvalSessions = new Map<string, ApprovalSessionRecord>();
  private readonly activeSessionByGate = new Map<string, string>();
  private readonly lastRoundByGate = new Map<string, number>();
  private readonly taskQueues = new Map<string, Promise<void>>();
  private readonly projectMergeMutex = new KeyedAsyncMutex();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly executions = new Map<string, SpecApplyExecutionHandle>();
  private readonly taskHerdrControllers = new Map<string, TaskHerdrSessionController>();
  private readonly pendingBotExecutionLaunch = new Map<string, ExecutionLaunchOptions>();
  private readonly botVerificationRounds = new Map<string, number>();
  private readonly pendingAsyncSubagentResolvers = new Map<string, () => void>();
  private readonly completedAsyncSubagentIds = new Set<string>();
  private readonly failures: WorkflowJobFailure[] = [];

  public constructor(options: GateWorkflowEngineOptions) {
    this.options = options;
    this.store = options.store;
    this.worktreeManager = options.worktreeManager;
    this.merger = options.merger;
    this.orchestrator = options.orchestrator;
    this.worktreePort = options.worktreePort;
    this.bashExecutor =
      options.bashExecutor ?? new BwrapSandbox().createStoreBackedBashExecutor(options.store);
    this.revisionAuthor =
      options.revisionAuthor ?? new OrchestratorSpecRevisionAuthor(options.orchestrator);
    this.logger = options.logger ?? SILENT_WORKFLOW_LOGGER;
    this.nowFn = options.now ?? (() => new Date());
    this.dashboard = options.dashboard;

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

  public registerThreadAnchor(projectId: string, slug: string, rootMessageId: string): void {
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    const trimmed = rootMessageId.trim();
    if (trimmed.length > 0) {
      this.threadAnchors.set(this.taskKey(projectId, slug), trimmed);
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
    gate: GateKind,
  ): ApprovalCardsController | undefined {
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
      return Boolean(this.orchestrator.getActiveBackgroundSubagent(projectId, task.threadId));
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
      `### Clarification Needed During Coding (\`${question.changeSlug}\`)\n${question.question}${question.contextSummary ? `\n\n${question.contextSummary}` : ''}\n\nReply directly in this thread so \`Orchestrator\` relays your answer into the live \`Subagent\` session.`,
    );
  }

  /**
   * Resolves once every queued job, background execution, and deferred decision settles.
   */
  public async whenIdle(maxIterations = 500): Promise<void> {
    for (let i = 0; i < maxIterations; i += 1) {
      if (this.inflight.size === 0) {
        return;
      }
      await Promise.allSettled([...this.inflight]);
    }
  }

  public async dispose(): Promise<void> {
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
    await this.whenIdle();
  }

  // ---------------------------------------------------------------------------
  // Intake & Gate-1 submission
  // ---------------------------------------------------------------------------

  /**
   * Registers a new daily `@Bot` request thread: provisions the task `Spec worktree`,
   * writes the Tier-3 task state, and posts the single in-place progress card.
   */
  public async startWorkflowIntake(input: TaskIntakeInput): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');
    const project = this.store.readProjectConfig(input.projectId);
    if (!project.initialized) {
      throw new WorkflowError(
        'PROJECT_NOT_INITIALIZED',
        `Project "${project.name}" awaits Maintainer initialization before accepting requests.`,
      );
    }
    if (this.store.listWorkflowSlugs(project.name).includes(input.slug)) {
      throw new WorkflowError('INVALID_STAGE', `Task "${input.slug}" already exists.`);
    }

    return this.enqueueTaskJob(project.name, input.slug, 'intake', async () => {
      let resolvedBase:
        | { baseRef: string; baseCommitSha: string; targetBranch?: string }
        | undefined;
      if (input.baseRef || (await isGitRepository(project.repoPath))) {
        resolvedBase = await resolveCodeBaseRef(project.repoPath, input.baseRef);
      }

      const provision = await this.worktreeManager.provisionSpecWorktree({
        project,
        slug: input.slug,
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
        ...(resolvedBase?.baseRef ? { codeBaseRef: resolvedBase.baseRef } : {}),
        ...(resolvedBase?.baseCommitSha ? { codeBaseSha: resolvedBase.baseCommitSha } : {}),
        ...(resolvedBase?.targetBranch ? { codeTargetBranch: resolvedBase.targetBranch } : {}),
        specBranch: provision.branch,
        specWorktreePath: provision.worktreePath,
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
   * Commits the authored change package, runs the independent Gate-1 pre-review auditor,
   * publishes the Round-1 single-page review Cloud Doc, and DMs every `Maintainer`.
   */
  public async submitGate1ForReview(projectId: string, slug: string): Promise<GateSubmissionResult> {
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    return this.enqueueTaskJob(projectId, slug, 'gate1-submit', () =>
      this.submitGate1Internal(projectId, slug),
    );
  }

  private async submitGate1Internal(
    projectId: string,
    slug: string,
    revision?: GateRevisionPlan,
  ): Promise<GateSubmissionResult> {
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    if (!GATE1_SUBMITTABLE_STAGES.has(task.stage)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Task "${slug}" cannot enter Gate-1 review from stage "${task.stage}".`,
      );
    }
    const specWorktreePath = this.requireSpecWorktree(task);
    const prevRound = this.lastRoundByGate.get(this.gateKey(projectId, slug, 'gate_1')) ?? 0;
    const round = revision?.round ?? (prevRound > 0 ? prevRound + 1 : 1);

    const guard = await checkPreSyncSpecImmutability({
      specWorktreePath,
      baseBranch: SPEC_REPO_BRANCH,
      restoreOnViolation: true,
    });
    if (!guard.clean) {
      this.logger.warn('Restored unauthorized baseline spec mutations before Gate-1 review', {
        projectId,
        slug,
        violatedPaths: guard.violatedPaths,
      });
    }
    await commitChangePackage(
      specWorktreePath,
      slug,
      `Submit change package ${slug} for Gate-1 review (round ${round})`,
    );
    const pkg = await readChangePackage(specWorktreePath, slug);

    const verdict = await this.runAudit(
      {
        gate: 'gate_1',
        changeSlug: slug,
        proposalMarkdown: pkg.proposalMarkdown,
        deltaSpecs: pkg.deltaSpecs,
        ...(pkg.tasksMarkdown !== undefined ? { tasksMarkdown: pkg.tasksMarkdown } : {}),
        ...(pkg.baselineOverviewMarkdown !== undefined
          ? { baselineOverviewMarkdown: pkg.baselineOverviewMarkdown }
          : {}),
        ...(pkg.baselineConstitutionMarkdown !== undefined
          ? { baselineConstitutionMarkdown: pkg.baselineConstitutionMarkdown }
          : {}),
        ...(task.overlappingSlugs ? { siblingOverlaps: task.overlappingSlugs } : {}),
        preSyncGuard: guard,
      },
      projectId,
    );

    const baseInput = buildGate1ReviewInputFromChangeFiles({
      taskSlug: slug,
      revisionRound: round,
      proposalMarkdown: pkg.proposalMarkdown,
      deltaSpecFiles: pkg.canonicalFiles.filter((f) => f.relativePath.startsWith('specs/')),
      ...(round >= 2 ? { revisionDeltas: ensureRevisionDeltas(revision?.deltas, round) } : {}),
    });
    const reviewInput = applyGate1RoundAnnotations(baseInput, {
      round,
      touchedPaths: new Set(revision?.touchedPaths ?? []),
      verdict,
    });

    this.lastRoundByGate.set(this.gateKey(projectId, slug, 'gate_1'), round);
    return this.publishGateReview({
      project,
      slug,
      gate: 'gate_1',
      round,
      reviewInput,
      verdict,
      checklistMarkdown: pkg.tasksMarkdown,
    });
  }

  private async submitGate2Internal(
    projectId: string,
    slug: string,
    reviewerReport: ReviewerRunReport,
    revision?: { round: number; deltas: readonly RevisionDeltaEntry[] },
  ): Promise<GateSubmissionResult> {
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    if (task.stage !== 'outcome_review') {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Task "${slug}" cannot enter Gate-2 review from stage "${task.stage}".`,
      );
    }
    const specWorktreePath = this.requireSpecWorktree(task);
    const prevGate2Round = this.lastRoundByGate.get(this.gateKey(projectId, slug, 'gate_2')) ?? 0;
    const round = revision?.round ?? (prevGate2Round > 0 ? prevGate2Round + 1 : 1);
    const guard = await checkPreSyncSpecImmutability({
      specWorktreePath,
      baseBranch: SPEC_REPO_BRANCH,
      restoreOnViolation: true,
    });
    const pkg = await readChangePackage(specWorktreePath, slug);

    let packageJsonContent: string | undefined;
    if (task.codeWorktreePath) {
      try {
        packageJsonContent = await fs.readFile(
          path.join(task.codeWorktreePath, 'package.json'),
          'utf8',
        );
      } catch {
        // Target repository may not have a root package.json.
      }
    }

    const postGate1SpecDeltas = await this.computePostGate1SpecDeltas(
      specWorktreePath,
      slug,
      task.gate1ApprovedSpecCommitSha,
    );

    const verdict = await this.runAudit(
      {
        gate: 'gate_2',
        changeSlug: slug,
        approvedProposalMarkdown: pkg.proposalMarkdown,
        approvedDeltaSpecs: pkg.deltaSpecs,
        ...(pkg.tasksMarkdown !== undefined ? { tasksMarkdown: pkg.tasksMarkdown } : {}),
        ...(pkg.baselineConstitutionMarkdown !== undefined
          ? { baselineConstitutionMarkdown: pkg.baselineConstitutionMarkdown }
          : {}),
        reviewerReport,
        preSyncGuard: guard,
        ...(postGate1SpecDeltas.length > 0 ? { postGate1SpecDeltas } : {}),
        ...(packageJsonContent !== undefined ? { packageJsonContent } : {}),
      },
      projectId,
    );

    const reviewInput = buildGate2ReviewInput({
      slug,
      round,
      proposalMarkdown: pkg.proposalMarkdown,
      reviewerReport,
      verdict,
      artifactsDirPath: this.worktreeManager.getTaskArtifactsPath(projectId, slug),
      ...(round >= 2 ? { revisionDeltas: ensureRevisionDeltas(revision?.deltas, round) } : {}),
      ...(postGate1SpecDeltas.length > 0 ? { postGate1SpecDeltas } : {}),
    });

    this.lastRoundByGate.set(this.gateKey(projectId, slug, 'gate_2'), round);
    return this.publishGateReview({
      project,
      slug,
      gate: 'gate_2',
      round,
      reviewInput,
      verdict,
      checklistMarkdown: pkg.tasksMarkdown,
    });
  }

  private async runAudit(
    artifacts: PreApprovalAuditArtifacts,
    projectId?: string,
  ): Promise<PreApprovalAuditVerdict> {
    const effective = projectId
      ? this.store.resolveEffectiveConfig(projectId, artifacts.changeSlug)
      : undefined;
    const subagentRole = effective?.workflow.subagent;
    const runtimeOpts = subagentRole ? resolveWorkflowRoleRuntimeOptions(subagentRole) : undefined;
    const effectiveModels = subagentRole
      ? withRoleBaseUrlModels(this.options.models, subagentRole, () => this.store.getEffectiveEnv())
      : this.options.models;
    const effectiveModel =
      this.options.auditorModel ??
      (subagentRole
        ? { provider: subagentRole.provider, modelId: subagentRole.model }
        : {
            provider: this.store.readGlobalConfig().workflow!.orchestrator!.provider!,
            modelId: this.store.readGlobalConfig().workflow!.orchestrator!.model!,
          });

    const result = await runFreshGateReviewSubagent({
      ...(projectId ? { projectId } : {}),
      artifacts,
      models: effectiveModels,
      model: effectiveModel,
      ...(runtimeOpts?.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
      ...(runtimeOpts?.compaction ? { compaction: runtimeOpts.compaction } : {}),
      ...(runtimeOpts?.harnessSettings ? { harnessSettings: runtimeOpts.harnessSettings } : {}),
      specovoHome: this.store.homeDir,
    });
    return result.verdict;
  }

  private async publishGateReview(params: {
    project: ProjectConfig;
    slug: string;
    gate: GateKind;
    round: number;
    reviewInput: SinglePageReviewDocInput;
    verdict: PreApprovalAuditVerdict;
    checklistMarkdown?: string;
  }): Promise<GateSubmissionResult> {
    const { project, slug, gate, round, reviewInput, verdict } = params;
    const mirror = this.getMirror(project.name);
    let screenshotAllowedRootDir: string | undefined;
    if (gate === 'gate_2') {
      screenshotAllowedRootDir = this.worktreeManager.getTaskArtifactsPath(project.name, slug);
      await fs.mkdir(screenshotAllowedRootDir, { recursive: true });
    }
    const published = await mirror.publishReviewDocForGate({
      changeSlug: slug,
      reviewInput,
      ...(screenshotAllowedRootDir ? { screenshotAllowedRootDir } : {}),
      allowUnlockForNextRound: true,
    });

    const flagged = verdict.riskTier === 'yellow' ? mapVerdictToFlaggedDecisions(verdict) : [];
    const sessionId = `${project.name}--${slug}--${gate}--r${round}--${randomUUID().slice(0, 8)}`;
    const recordKey = gateRecordKey(gate);
    const stage: WorkflowStage = gate === 'gate_1' ? 'plan_review' : 'outcome_review';
    const nowIso = this.nowFn().toISOString();

    this.store.updateWorkflowState(project.name, slug, (current) => ({
      ...current,
      stage,
      revisionRound: round,
      riskTier: verdict.riskTier,
      flaggedDecisions: flagged.map((f) => f.id),
      checkedDecisions: [],
      reviewDocToken: published.documentId,
      ...(gate === 'gate_1'
        ? { gate1DocToken: published.documentId }
        : { gate2DocToken: published.documentId }),
      approvalState: {
        ...current.approvalState,
        [recordKey]: { status: 'pending' } satisfies GateApprovalRecord,
      },
      updatedAt: nowIso,
    }));

    const controller = new ApprovalCardsController({
      client: this.options.getClient(project.name),
      approvalSessionId: sessionId,
      projectId: project.name,
      taskSlug: slug,
      gate,
      revisionRound: round,
      riskTier: verdict.riskTier,
      verdictSummary: verdict.summary,
      reviewDocUrl: published.url,
      l1DecisionHeadlines: reviewInput.items.map(
        (item) => `${item.tier === 'yellow' ? '🟡' : '🟢'} ${item.decisionHeadline}`,
      ),
      ...(flagged.length > 0 ? { flaggedDecisions: flagged } : {}),
      ...(verdict.blockingReasons.length > 0 ? { blockingFindings: verdict.blockingReasons } : {}),
      getMaintainers: () => this.listMaintainerRecipients(project.name),
      onGateResolved: (resolution) => this.onGateResolved(sessionId, resolution),
      nowIso: () => this.nowFn().toISOString(),
    });
    const session: ApprovalSessionRecord = {
      id: sessionId,
      projectId: project.name,
      slug,
      gate,
      round,
      controller,
    };
    this.approvalSessions.set(sessionId, session);
    this.activeSessionByGate.set(this.gateKey(project.name, slug, gate), sessionId);

    const dispatched = await controller.dispatchToMaintainers();
    const dmCardMessageIds: Record<string, string> = {};
    for (const record of dispatched) {
      if (record.messageId) {
        dmCardMessageIds[record.maintainerId] = record.messageId;
      }
    }
    if (Object.keys(dmCardMessageIds).length > 0) {
      this.store.updateWorkflowState(project.name, slug, (current) => ({
        ...current,
        approvalState: {
          ...current.approvalState,
          [recordKey]: {
            ...(current.approvalState[recordKey] ?? { status: 'pending' }),
            dmCardMessageIds,
          },
        },
      }));
    }

    const tierLabel =
      verdict.riskTier === 'green'
        ? '🟢 Routine'
        : verdict.riskTier === 'yellow'
          ? '🟡 Decision / Risk Confirmation Required'
          : '🔴 Blocking Issue';
    await this.updateProgressCard(project.name, slug, {
      stage,
      reviewDocUrl: published.url,
      currentAction: `Round ${round} ${gate === 'gate_1' ? 'Spec review' : 'outcome acceptance'} published (${tierLabel})`,
      ...(params.checklistMarkdown
        ? { checklist: parseTasksMarkdownChecklist(params.checklistMarkdown) }
        : {}),
    });
    await this.syncTaskOutbound(project.name, slug);

    return {
      projectId: project.name,
      slug,
      gate,
      round,
      riskTier: verdict.riskTier,
      reviewDocId: published.documentId,
      reviewDocUrl: published.url,
      approvalSessionId: sessionId,
      dispatchedMaintainers: dispatched.map((d) => d.maintainerId),
    };
  }

  // ---------------------------------------------------------------------------
  // Gate decision entry points (Maintainer DM approval cards)
  // ---------------------------------------------------------------------------

  /**
   * Routes a Feishu `card.action.trigger` callback to the matching DM approval session
   * or thread progress card. Returns immediately; follow-up work runs on the task queue.
   */
  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === 'string' ? value.action : '';
    if (action.startsWith('approval.')) {
      return this.handleApprovalCardAction(event);
    }
    if (action.startsWith('progress.')) {
      const projectId = typeof value.projectId === 'string' ? value.projectId : '';
      const taskSlug = typeof value.taskSlug === 'string' ? value.taskSlug : '';
      const controller = this.progressCards.get(this.taskKey(projectId, taskSlug));
      if (!controller) {
        return { toast: { type: 'warning', content: 'This progress card is no longer active.' } };
      }
      return controller.handleCardAction(event);
    }
    return { toast: { type: 'warning', content: 'Unrecognized card action.' } };
  }

  private async handleApprovalCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const sessionId = typeof value.approvalSessionId === 'string' ? value.approvalSessionId : '';
    const session = this.approvalSessions.get(sessionId);
    if (!session) {
      return { toast: { type: 'error', content: 'This approval card is no longer active.' } };
    }

    const operatorId = event.operator?.open_id?.trim() ?? '';
    const project = this.store.readProjectConfig(session.projectId);
    if (!this.isAuthorizedMaintainer(project, operatorId)) {
      return {
        toast: {
          type: 'error',
          content: 'Permission denied: Only verified Project Maintainers may act on Gate approvals.',
        },
      };
    }

    const activeId = this.activeSessionByGate.get(
      this.gateKey(session.projectId, session.slug, session.gate),
    );
    if (!session.controller.isLocked() && activeId !== session.id) {
      return {
        toast: {
          type: 'info',
          content: 'This review round was superseded by a newer round. Please use the latest card.',
        },
      };
    }

    const actionKind = typeof value.action === 'string' ? value.action : '';
    session.pendingDecisionKind =
      actionKind === APPROVAL_CARD_ACTIONS.APPROVE ||
      actionKind === APPROVAL_CARD_ACTIONS.CONFIRM_OVERRIDE
        ? 'approved'
        : actionKind === APPROVAL_CARD_ACTIONS.REQUEST_CHANGES
          ? 'changes_requested'
          : actionKind === APPROVAL_CARD_ACTIONS.REJECT_WITH_REASON
            ? 'rejected'
            : undefined;
    try {
      return await session.controller.handleCardAction(event);
    } finally {
      session.pendingDecisionKind = undefined;
    }
  }

  /**
   * Dispatches or re-sends the active anti-rubber-stamp Gate-1 or Gate-2 DM approval
   * card directly to a verified `Maintainer` (invoked from Project Changes Dashboard Card).
   */
  public async sendApprovalCardToMaintainer(
    projectId: string,
    slug: string,
    operatorId: string,
  ): Promise<{ ok: true; gate: GateKind; round: number } | { ok: false; reason: string }> {
    assertSafeIdentifier(projectId, 'projectId');
    assertSafeIdentifier(slug, 'slug');
    const project = this.store.readProjectConfig(projectId);
    const cleanOperator = operatorId.trim();
    if (!this.isAuthorizedMaintainer(project, cleanOperator)) {
      return {
        ok: false,
        reason: 'Permission denied: Only verified Project Maintainers may request approval cards.',
      };
    }

    const task = this.store.getWorkflowState(projectId, slug);
    if (!task) {
      return { ok: false, reason: `Task "${slug}" was not found.` };
    }
    if (task.stage !== 'plan_review' && task.stage !== 'outcome_review') {
      return {
        ok: false,
        reason: `Task "${slug}" is in stage "${task.stage}" and is not awaiting Gate approval.`,
      };
    }

    const gate: GateKind = task.stage === 'plan_review' ? 'gate_1' : 'gate_2';
    const gateMapKey = this.gateKey(projectId, slug, gate);
    let sessionId = this.activeSessionByGate.get(gateMapKey);
    let session = sessionId ? this.approvalSessions.get(sessionId) : undefined;

    if (!session || session.controller.isLocked()) {
      const round = Math.max(1, task.revisionRound || 1);
      const docToken =
        (gate === 'gate_1' ? task.gate1DocToken : task.gate2DocToken) ?? task.reviewDocToken;
      const webOrigin =
        this.options.cloudDocsDomainOrigin ??
        resolveFeishuWebOrigin(this.store.readFeishuConfig());
      const reviewDocUrl = docToken ? `${webOrigin}/docx/${docToken}` : '';
      const riskTier = task.riskTier ?? 'green';
      const flagged =
        riskTier === 'yellow'
          ? task.flaggedDecisions.length > 0
            ? task.flaggedDecisions.map((id) => ({ id, label: id }))
            : [{ id: 'confirm_review', label: 'Confirm Review Cloud Doc findings before approval' }]
          : [];
      const newSessionId = `${project.name}--${slug}--${gate}--r${round}--${randomUUID().slice(0, 8)}`;
      const controller = new ApprovalCardsController({
        client: this.options.getClient(project.name),
        approvalSessionId: newSessionId,
        projectId: project.name,
        taskSlug: slug,
        gate,
        revisionRound: round,
        riskTier,
        verdictSummary: `Round ${round} ${gate === 'gate_1' ? 'Gate-1 Spec review' : 'Gate-2 outcome acceptance'} awaiting Maintainer sign-off.`,
        reviewDocUrl,
        l1DecisionHeadlines: task.flaggedDecisions.length > 0 ? [...task.flaggedDecisions] : [task.title ?? slug],
        ...(flagged.length > 0 ? { flaggedDecisions: flagged } : {}),
        ...(riskTier === 'red' ? { blockingFindings: ['Blocking issue recorded for this review round; inspect the Review Cloud Doc before overriding.'] } : {}),
        getMaintainers: () => this.listMaintainerRecipients(project.name),
        onGateResolved: (resolution) => this.onGateResolved(newSessionId, resolution),
        nowIso: () => this.nowFn().toISOString(),
      });
      session = {
        id: newSessionId,
        projectId: project.name,
        slug,
        gate,
        round,
        controller,
      };
      this.approvalSessions.set(newSessionId, session);
      this.activeSessionByGate.set(gateMapKey, newSessionId);
    }

    const operatorName = await this.resolveName(projectId, cleanOperator);
    const dispatched = await session.controller.dispatchToMaintainer({
      openId: cleanOperator,
      name: operatorName,
    });
    const recordKey = gateRecordKey(gate);
    if (dispatched.messageId) {
      this.store.updateWorkflowState(projectId, slug, (current) => ({
        ...current,
        approvalState: {
          ...current.approvalState,
          [recordKey]: {
            ...(current.approvalState[recordKey] ?? { status: 'pending' }),
            dmCardMessageIds: {
              ...(current.approvalState[recordKey]?.dmCardMessageIds ?? {}),
              [cleanOperator]: dispatched.messageId,
            },
          },
        },
      }));
    }
    return { ok: true, gate, round: session.round };
  }

  private async onGateResolved(sessionId: string, resolution: GateApprovalResolution): Promise<void> {
    const session = this.approvalSessions.get(sessionId);
    if (!session) {
      return;
    }
    const decision: GateDecisionKind =
      resolution.decision === 'Approved'
        ? 'approved'
        : session.pendingDecisionKind === 'rejected'
          ? 'rejected'
          : 'changes_requested';
    const event: GateDecisionEvent = {
      projectId: session.projectId,
      slug: session.slug,
      gate: session.gate,
      round: session.round,
      decision,
      operatorId: resolution.handledById,
      operatorName: resolution.handledByName,
      ...(resolution.remark ? { remark: resolution.remark } : {}),
      ...(resolution.checkedDecisionIds ? { checkedDecisionIds: resolution.checkedDecisionIds } : {}),
      ...(resolution.isRedOverride ? { isRedOverride: true } : {}),
      source: resolution.source,
    };
    this.deferTaskJob(session.projectId, session.slug, `${session.gate}-decision`, () =>
      this.processGateDecision(event),
    );
  }

  private async processGateDecision(event: GateDecisionEvent): Promise<void> {
    const project = this.store.readProjectConfig(event.projectId);
    if (!this.isAuthorizedMaintainer(project, event.operatorId)) {
      throw new WorkflowError(
        'UNAUTHORIZED_MAINTAINER',
        `Operator "${event.operatorId}" is not a verified Maintainer of "${project.name}".`,
      );
    }
    let task = this.store.readWorkflowState(event.projectId, event.slug);
    const expectedStage: WorkflowStage = event.gate === 'gate_1' ? 'plan_review' : 'outcome_review';
    if (task.stage !== expectedStage || task.revisionRound !== event.round) {
      this.logger.warn('Ignored stale gate decision', {
        projectId: event.projectId,
        slug: event.slug,
        gate: event.gate,
        stage: task.stage,
        round: task.revisionRound,
        decisionRound: event.round,
      });
      return;
    }

    await this.persistDmDecision(event);
    task = this.store.readWorkflowState(event.projectId, event.slug);

    if (event.gate === 'gate_1') {
      if (event.decision === 'approved') {
        if (project.initialized) {
          await this.onGate1Approved(project, task, event);
        } else {
          await this.onBaselineApproved(project, task, event);
        }
      } else {
        await this.onGate1ChangesRequested(project, task, event);
      }
      return;
    }

    if (event.decision === 'approved') {
      await this.onGate2Approved(project, task, event);
    } else {
      await this.onGate2ChangesRequested(project, task, event);
    }
  }

  private async persistDmDecision(event: GateDecisionEvent): Promise<void> {
    this.persistLocalGateRecord(event);
    await this.syncTaskOutbound(event.projectId, event.slug);
  }

  private persistLocalGateRecord(event: GateDecisionEvent): void {
    const recordKey = gateRecordKey(event.gate);
    const nowIso = this.nowFn().toISOString();
    this.store.updateWorkflowState(event.projectId, event.slug, (current) => {
      const approved = event.decision === 'approved';
      const record: GateApprovalRecord = {
        ...(current.approvalState[recordKey] ?? {}),
        status: event.decision,
        approved,
        approvedBy: event.operatorId,
        approvedByName: event.operatorName,
        decidedAt: nowIso,
        ...(approved ? { approvedAt: nowIso } : {}),
        ...(event.remark ? { remark: event.remark } : {}),
        ...(event.isRedOverride && event.remark ? { overrideReason: event.remark } : {}),
      };
      return {
        ...current,
        checkedDecisions:
          approved && current.flaggedDecisions.length > 0
            ? [...(event.checkedDecisionIds ?? current.flaggedDecisions)]
            : current.checkedDecisions,
        approvalState: { ...current.approvalState, [recordKey]: record },
        updatedAt: nowIso,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Gate-1 transitions
  // ---------------------------------------------------------------------------

  private async onGate1Approved(
    project: ProjectConfig,
    task: WorkflowState,
    event: GateDecisionEvent,
  ): Promise<void> {
    const specWorktreePath = this.requireSpecWorktree(task);
    const gate1SpecSha = (await isGitRepository(specWorktreePath))
      ? ((await getRefSha(specWorktreePath, 'HEAD')) ?? undefined)
      : undefined;
    const provision = await this.worktreeManager.provisionCodeWorktree({
      project,
      task,
      maintainerId: event.operatorId,
    });
    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: 'coding',
      codeBaseRef: provision.baseRef,
      codeBaseSha: provision.baseCommitSha,
      ...(provision.targetBranch ? { codeTargetBranch: provision.targetBranch } : {}),
      codeBranch: provision.branch,
      codeWorktreePath: provision.worktreePath,
      ...(gate1SpecSha
        ? {
            gate1ApprovedSpecCommitSha: gate1SpecSha,
            latestApprovedSpecCommitSha: gate1SpecSha,
          }
        : {}),
      reworkRound: 0,
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(project.name, task.slug, {
      stage: 'coding',
      currentAction: this.options.orchestrateLifecycleViaBot
        ? `Gate-1 approved by ${event.operatorName}; waking Orchestrator for spec-apply`
        : `Gate-1 approved by ${event.operatorName}; running Coder CLI`,
    });
    await this.syncTaskOutbound(project.name, task.slug);
    if (this.options.orchestrateLifecycleViaBot) {
      const updatedTask = this.store.readWorkflowState(project.name, task.slug);
      const key = this.taskKey(project.name, task.slug);
      this.botVerificationRounds.delete(key);
      this.pendingBotExecutionLaunch.delete(key);
      await this.wakeOrchestratorForSpecApply(project, updatedTask, event.operatorId, {});
      return;
    }
    this.launchExecution(project.name, task.slug, {});
  }

  private async onGate1ChangesRequested(
    project: ProjectConfig,
    task: WorkflowState,
    event: GateDecisionEvent,
  ): Promise<void> {
    const docToken = task.gate1DocToken;
    if (!docToken) {
      throw new WorkflowError('MISSING_REVIEW_DOC', `Task "${task.slug}" has no Gate-1 review doc.`);
    }
    const specWorktreePath = this.requireSpecWorktree(task);
    const pkg = await readChangePackage(specWorktreePath, task.slug);
    const comments = await new CloudDocBatchCommentsClient(
      this.options.getClient(project.name),
    ).fetchAndMapUnresolvedComments(docToken, pkg.canonicalFiles);
    const nextRound = task.revisionRound + 1;

    const revisedStage: WorkflowStage = project.initialized ? 'intake' : 'initializing';
    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: revisedStage,
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(project.name, task.slug, {
      stage: revisedStage,
      currentAction: `Applying ${comments.length} inline review comment(s) for Gate-1 Round ${nextRound}`,
    });
    await this.syncTaskOutbound(project.name, task.slug);

    const applied = await this.applySpecRevision({
      project,
      task: this.store.readWorkflowState(project.name, task.slug),
      reason: 'gate1_request_changes',
      operatorId: event.operatorId,
      specWorktreePath,
      changeDir: pkg.changeDir,
      docToken,
      comments,
      ...(event.remark ? { remark: event.remark } : {}),
      nextRound,
    });

    await this.resolveCommentThreads(
      project.name,
      docToken,
      comments,
      applied.resolutionById,
      `Resolved in Gate-1 Round ${nextRound}: `,
    );

    await this.submitGate1Internal(project.name, task.slug, {
      round: nextRound,
      deltas: applied.deltas,
      touchedPaths: applied.touchedPaths,
    });
  }

  /**
   * Zero-code baseline initialization (`initialized: false`): the verified Maintainer's
   * Gate-1 approval doubles as baseline acceptance and runs the `Spec`-only merge.
   */
  private async onBaselineApproved(
    project: ProjectConfig,
    task: WorkflowState,
    event: GateDecisionEvent,
  ): Promise<void> {
    const nowIso = this.nowFn().toISOString();
    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: 'merging',
      approvalState: {
        ...current.approvalState,
        gate2: {
          status: 'approved',
          approved: true,
          approvedBy: event.operatorId,
          approvedByName: event.operatorName,
          approvedAt: nowIso,
          decidedAt: nowIso,
          remark: BASELINE_MERGE_REMARK,
        },
      },
      updatedAt: nowIso,
    }));
    await this.updateProgressCard(project.name, task.slug, {
      stage: 'merging',
      currentAction: 'Merging approved baseline spec/ into Spec Repo',
    });

    const specRepoPath = this.worktreeManager.getSpecRepoPath(project.name);
    const preSpecSha = await getRefSha(specRepoPath, `refs/heads/${SPEC_REPO_BRANCH}`);
    const result = await this.merger.mergeAcceptedTask({
      project,
      task: this.store.readWorkflowState(project.name, task.slug),
      maintainerId: event.operatorId,
      requireAllTasksChecked: false,
      cleanupWorktreesOnMerge: true,
      now: this.nowFn(),
    });
    if (result.status !== 'merged') {
      await this.markTaskBlocked(
        project.name,
        task.slug,
        `Baseline merge paused for Maintainer arbitration: ${(result.contradictions ?? []).map((c) => c.reason).join('; ')}`,
      );
      return;
    }

    this.store.updateProjectConfig(project.name, (current) => ({ ...current, initialized: true }));
    await this.finalizeMerged(project.name, task.slug, preSpecSha, result);
    await this.replyToThread(
      project.name,
      task.slug,
      `Baseline Spec approved by ${event.operatorName} and merged into \`${SPEC_REPO_BRANCH}\`. Project initialization is complete: Project Members can now mention the bot to submit requests.`,
    );
    await this.options.onProjectInitialized?.(project.name);
  }

  // ---------------------------------------------------------------------------
  // Post-Gate-1 execution (Coder + fresh-session Reviewer)
  // ---------------------------------------------------------------------------

  private globalAgentConfig(): GlobalAgentConfig {
    return this.store.readGlobalConfig();
  }

  private launchExecution(projectId: string, slug: string, launch: ExecutionLaunchOptions): void {
    const key = this.taskKey(projectId, slug);
    const execution = (async () => {
      const project = this.store.readProjectConfig(projectId);
      const task = this.store.readWorkflowState(projectId, slug);
      const projectOverrideConfig = this.store.readProjectOverrideConfig(projectId);
      const effective = this.store.resolveEffectiveConfig(projectId, slug);
      const approvedSpecCommitSha =
        task.latestApprovedSpecCommitSha ?? task.gate1ApprovedSpecCommitSha;
      const handle = await startSpecApplySubagent({
        specovoHome: this.store.homeDir,
        globalConfig: this.globalAgentConfig(),
        ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
        projectConfig: project,
        taskState: task,
        globalAdmins: this.store.readFeishuConfig().globalAdmins,
        codeWorktreePath: this.requireCodeWorktree(task),
        specWorktreePath: this.requireSpecWorktree(task),
        bashExecutor: this.bashExecutor,
        useHerdrSupervisor: this.options.useHerdrSupervisor ?? false,
        sandboxStage: 'post_gate_1',
        ...(approvedSpecCommitSha ? { approvedSpecCommitSha } : {}),
        worktreePort: this.worktreePort,
        models: withRoleBaseUrlModels(this.options.models, effective.workflow.subagent, () =>
          this.store.getEffectiveEnv(),
        ),
        ...(this.options.subagentModel ? { subagentModel: this.options.subagentModel } : {}),
        ...(this.options.safetyMaxRounds ? { safetyMaxRounds: this.options.safetyMaxRounds } : {}),
        ...(this.options.heartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: this.options.heartbeatIntervalMs }
          : {}),
        onProgressReport: async (progress) => {
          await this.orchestrator
            .recordSubagentProgress(project, task.threadId, progress)
            .catch((err: unknown) => {
              this.logger.warn('Failed to persist Subagent progress in Orchestrator state', {
                error: errorMessage(err),
              });
            });
        },
        onAskBot: async (question: PendingSubagentQuestion) => {
          await this.orchestrator
            .recordSubagentQuestion(project, task.threadId, question)
            .catch((err: unknown) => {
              this.logger.warn('Failed to persist Subagent ask_bot question in Orchestrator state', {
                error: errorMessage(err),
              });
            });
          await this.replyToThread(
            projectId,
            slug,
            `### Clarification Needed During Coding (\`${slug}\`)\n${question.question}${question.contextSummary ? `\n\n${question.contextSummary}` : ''}\n\nReply directly in this thread so \`Orchestrator\` relays your answer into the live \`Herdr\` \`Coder\` session.`,
          );
        },
        onHeartbeat: (heartbeat) => this.onExecutionHeartbeat(projectId, slug, heartbeat, true),
        ...(launch.bugfixRemark ? { gate2BugfixRemark: launch.bugfixRemark } : {}),
        ...(launch.retryGuidance ? { retryGuidance: launch.retryGuidance } : {}),
      });
      this.executions.set(key, handle);
      this.orchestrator.attachBackgroundSpecApply(projectId, task.threadId, handle);

      let result: SpecApplyExecutionResult;
      try {
        result = await handle.result;
      } catch (error) {
        if (isCancellationError(error)) {
          this.logger.info('spec-apply Subagent cancelled', { projectId, slug });
          return;
        }
        throw error;
      } finally {
        if (this.executions.get(key) === handle) {
          this.executions.delete(key);
        }
      }
      await this.enqueueTaskJob(projectId, slug, 'execution-complete', () =>
        this.onExecutionFinished(projectId, slug, result, launch),
      );
    })();

    this.track(
      execution.catch(async (error: unknown) => {
        this.recordFailure(projectId, slug, 'execution', error);
        await this.markTaskBlocked(projectId, slug, `Execution failed: ${errorMessage(error)}`);
      }),
    );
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

  private async onExecutionFinished(
    projectId: string,
    slug: string,
    result: SpecApplyExecutionResult,
    launch: ExecutionLaunchOptions,
  ): Promise<void> {
    const task = this.store.readWorkflowState(projectId, slug);
    if (task.stage !== 'coding' && task.stage !== 'verifying') {
      this.logger.warn('Discarded spec-apply result for task no longer coding', {
        projectId,
        slug,
        stage: task.stage,
      });
      return;
    }

    if (result.status !== 'ready_for_gate_2' || !result.reviewerReport) {
      const summary =
        result.status === 'exhausted_rework'
          ? `Reviewer auto-rework exhausted after ${result.roundsUsed} round(s) with ${result.reviewerReport?.mustFix.length ?? 0} Must Fix remaining`
          : `Coder execution blocked: ${result.errorMessage ?? 'unknown error'}`;
      await this.markTaskBlocked(projectId, slug, summary);
      return;
    }

    this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: 'outcome_review',
      reworkRound: result.roundsUsed,
      updatedAt: this.nowFn().toISOString(),
    }));

    let revision: { round: number; deltas: RevisionDeltaEntry[] } | undefined;
    if (launch.gate2Bugfix) {
      const specUpdated =
        (launch.gate2Bugfix.touchedSpecPaths?.length ?? 0) > 0;
      const fixSummary = specUpdated
        ? `Updated changes/${slug}/ Spec (${launch.gate2Bugfix.touchedSpecPaths!.join(', ')}) and verified incremental Coder + fresh-session Reviewer pass in existing Code worktree (Reviewer round ${result.reviewerReport.round}, 0 Must Fix).`
        : `Fixed via incremental Coder + fresh-session Reviewer pass in existing Code worktree (Reviewer round ${result.reviewerReport.round}, 0 Must Fix).`;
      const resolutionById = new Map<string, string>();
      for (const c of launch.gate2Bugfix.comments) {
        const specRes = launch.gate2Bugfix.specResolutionById?.get(c.commentId);
        resolutionById.set(c.commentId, specUpdated && specRes ? `${specRes} ${fixSummary}` : fixSummary);
      }
      await this.resolveCommentThreads(
        projectId,
        launch.gate2Bugfix.docToken,
        launch.gate2Bugfix.comments,
        resolutionById,
        `Resolved in Gate-2 Round ${launch.gate2Bugfix.round}: `,
      );
      const deltas: RevisionDeltaEntry[] =
        specUpdated && launch.gate2Bugfix.specDeltas && launch.gate2Bugfix.specDeltas.length > 0
          ? launch.gate2Bugfix.specDeltas.map((d) => ({
              ...d,
              resolutionSummary: `${d.resolutionSummary} (${fixSummary})`,
            }))
          : [
              ...launch.gate2Bugfix.comments.map((c) => ({
                priorFeedback: c.combinedFeedback || 'Inline Gate-2 comment',
                ...(c.quote ? { quote: c.quote } : {}),
                resolutionSummary: fixSummary,
              })),
              ...(launch.gate2Bugfix.remark?.trim()
                ? [
                    {
                      priorFeedback: launch.gate2Bugfix.remark.trim(),
                      resolutionSummary: fixSummary,
                    },
                  ]
                : []),
            ];
      revision = { round: launch.gate2Bugfix.round, deltas };
    }

    await this.submitGate2Internal(projectId, slug, result.reviewerReport, revision);
  }

  private async computePostGate1SpecDeltas(
    specWorktreePath: string,
    slug: string,
    gate1ApprovedSpecCommitSha: string | undefined,
  ): Promise<PostGate1SpecDeltaItem[]> {
    if (!gate1ApprovedSpecCommitSha || !(await isGitRepository(specWorktreePath))) {
      return [];
    }
    const headSha = await getRefSha(specWorktreePath, 'HEAD');
    if (!headSha || headSha === gate1ApprovedSpecCommitSha) {
      return [];
    }
    const proposalRel = `changes/${slug}/proposal.md`;
    const specsRel = `changes/${slug}/specs`;
    const diffRes = await runGit(
      specWorktreePath,
      ['diff', '--name-status', `${gate1ApprovedSpecCommitSha}..${headSha}`, '--', proposalRel, specsRel],
      { allowFailure: true },
    );
    if (diffRes.exitCode !== 0 || diffRes.stdout.trim().length === 0) {
      return [];
    }
    const logRes = await runGit(
      specWorktreePath,
      ['log', '--format=%s', `${gate1ApprovedSpecCommitSha}..${headSha}`, '--', proposalRel, specsRel],
      { allowFailure: true },
    );
    const subjects = (logRes.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const summaryLabel =
      subjects.length > 0 ? subjects.join('; ') : 'Revised after Gate-1 approval';

    const deltas: PostGate1SpecDeltaItem[] = [];
    for (const rawLine of diffRes.stdout.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\t+/);
      const status = parts[0] ?? 'M';
      const filePath = (parts[parts.length - 1] ?? '').trim();
      if (!filePath) continue;
      const verb = status.startsWith('A')
        ? 'Added'
        : status.startsWith('D')
          ? 'Removed'
          : 'Modified';
      deltas.push({
        filePath,
        summary: `${verb} since Gate 1 (${summaryLabel})`,
      });
    }
    return deltas;
  }

  // ---------------------------------------------------------------------------
  // Gate-2 transitions
  // ---------------------------------------------------------------------------

  private async onGate2ChangesRequested(
    project: ProjectConfig,
    task: WorkflowState,
    event: GateDecisionEvent,
  ): Promise<void> {
    const docToken = task.gate2DocToken;
    if (!docToken) {
      throw new WorkflowError('MISSING_REVIEW_DOC', `Task "${task.slug}" has no Gate-2 review doc.`);
    }
    const specWorktreePath = this.requireSpecWorktree(task);
    const pkg = await readChangePackage(specWorktreePath, task.slug);
    const comments = await new CloudDocBatchCommentsClient(
      this.options.getClient(project.name),
    ).fetchAndMapUnresolvedComments(docToken, pkg.canonicalFiles);

    const feedbackParts = [
      ...comments.map((c) => c.combinedFeedback.trim()).filter((t) => t.length > 0),
      ...(event.remark?.trim() ? [event.remark.trim()] : []),
    ];
    const joinedFeedback =
      feedbackParts.join('\n') || 'Maintainer requested changes on Gate 2 without remarks.';

    const nextGate2Round =
      (this.lastRoundByGate.get(this.gateKey(project.name, task.slug, 'gate_2')) ?? task.revisionRound ?? 1) + 1;

    // Unified incremental Gate-2 rework: Bot updates `changes/<slug>/` first if feedback modifies
    // requirements/rules (leaving `changes/<slug>/` untouched for pure implementation bugs and never
    // auto-promoting into `CONSTITUTION.md` unless explicitly requested), while preserving `Code worktree`.
    const applied = await this.applySpecRevision({
      project,
      task,
      reason: 'gate2_request_changes',
      operatorId: event.operatorId,
      specWorktreePath,
      changeDir: pkg.changeDir,
      docToken,
      comments,
      ...(event.remark ? { remark: event.remark } : {}),
      nextRound: nextGate2Round,
    });

    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: 'coding',
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(project.name, task.slug, {
      stage: 'coding',
      currentAction:
        applied.touchedPaths.length > 0
          ? `Updated changes/${task.slug}/ Spec and running incremental Coder + fresh Reviewer rework in existing Code worktree`
          : `Incremental Coder + fresh Reviewer rework for ${Math.max(comments.length, 1)} Gate-2 finding(s)`,
    });
    await this.syncTaskOutbound(project.name, task.slug);
    const launchOptions: ExecutionLaunchOptions = {
      bugfixRemark: joinedFeedback,
      gate2Bugfix: {
        round: nextGate2Round,
        docToken,
        comments,
        ...(event.remark ? { remark: event.remark } : {}),
        specDeltas: applied.deltas,
        specResolutionById: applied.resolutionById,
        touchedSpecPaths: applied.touchedPaths,
      },
    };
    if (this.options.orchestrateLifecycleViaBot) {
      const updatedTask = this.store.readWorkflowState(project.name, task.slug);
      this.pendingBotExecutionLaunch.set(this.taskKey(project.name, task.slug), launchOptions);
      await this.wakeOrchestratorForSpecApply(project, updatedTask, event.operatorId, launchOptions);
      return;
    }
    this.launchExecution(project.name, task.slug, launchOptions);
  }

  private async ensureTaskHerdrController(
    project: ProjectConfig,
    task: WorkflowState,
  ): Promise<TaskHerdrSessionController | undefined> {
    if (!this.options.useHerdrSupervisor) {
      return undefined;
    }
    const key = this.taskKey(project.name, task.slug);
    const existing = this.taskHerdrControllers.get(key);
    if (existing) {
      this.orchestrator.attachTaskHerdrController(project.name, task.threadId, existing);
      return existing;
    }
    const controller = new TaskHerdrSessionController({
      specovoHome: this.store.homeDir,
      project,
      task,
      codeWorktreePath: this.requireCodeWorktree(task),
      specWorktreePath: this.requireSpecWorktree(task),
      artifactsDirPath: this.worktreeManager.getTaskArtifactsPath(project.name, task.slug),
      skillsDirPath: this.store.paths.developmentSkillsDir,
      sandboxStage: 'post_gate_1',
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

  private async wakeOrchestratorForSpecApply(
    project: ProjectConfig,
    task: WorkflowState,
    operatorId: string,
    launch: ExecutionLaunchOptions,
  ): Promise<void> {
    const specWorktreePath = this.requireSpecWorktree(task);
    const codeWorktreePath = this.requireCodeWorktree(task);
    const artifactsDirPath = this.worktreeManager.getTaskArtifactsPath(project.name, task.slug);
    await fs.mkdir(artifactsDirPath, { recursive: true });
    const herdrController = await this.ensureTaskHerdrController(project, task);
    const approvedSpecSha =
      task.latestApprovedSpecCommitSha ?? task.gate1ApprovedSpecCommitSha;

    const extraContext: string[] = [];
    if (launch.bugfixRemark) {
      extraContext.push(`Gate-2 Requested Changes / Rework Feedback:\n${launch.bugfixRemark}`);
    }
    if (launch.retryGuidance) {
      extraContext.push(`Supplemental Thread Recovery Guidance:\n${launch.retryGuidance}`);
    }

    const wakeEventHeader = launch.gate2Bugfix
      ? `[System Event: Maintainer Requested Changes at Gate 2 — Incremental Rework for \`${task.slug}\` (Existing Code Worktree Preserved)]`
      : launch.retryGuidance
        ? `[System Event: Blocked Task Retry Triggered — Resume \`spec-apply\` for \`${task.slug}\`]`
        : `[System Event: Maintainer Gate-1 Approved — Start \`spec-apply\` for \`${task.slug}\`]`;

    const wakePrompt = [
      wakeEventHeader,
      `Code worktree: ${codeWorktreePath}`,
      `Spec worktree: ${specWorktreePath}`,
      `Proof artifacts directory: ${artifactsDirPath}`,
      ...extraContext,
      'Read `workflow/spec-apply/SKILL.md` and launch interactive Herdr coding asynchronously via `spawn_subagent({ mode: "async", readOnly: false, label: "spec-apply", task: ... })` (passing workspace paths, any user-requested `coderOverride` / `reviewerOverride`, and any rework/retry feedback — `Subagent` translates the merged `development` JSON via `coding-harnesses`), then end your turn immediately so this Feishu thread remains non-blocking.',
    ].join('\n\n');

    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: project,
      threadId: task.threadId,
      senderId: operatorId,
      messageText: wakePrompt,
      changeSlug: task.slug,
      specWorktreePath,
      codeWorktreePath,
      artifactsDirPath,
      sandboxStage: 'post_gate_1',
      ...(approvedSpecSha ? { approvedSpecCommitSha: approvedSpecSha } : {}),
      ...(task.coder ? { coderOverride: task.coder } : {}),
      ...(task.reviewer ? { reviewerOverride: task.reviewer } : {}),
      ...(herdrController ? { herdrController } : {}),
      allowBatchQuestions: true,
    });

    if (turn.spawnedAsyncSubagentId) {
      this.trackAsyncSubagent(project.name, task.threadId, turn.spawnedAsyncSubagentId);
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

    let slug = event.changeSlug;
    try {
      const slugs = this.store.listWorkflowSlugs(event.projectId);
      if (!slug || !slugs.includes(slug)) {
        const matched = this.store
          .listWorkflows(event.projectId)
          .find(
            (t) =>
              t.threadId === event.threadId &&
              (t.stage === 'coding' || t.stage === 'verifying'),
          );
        slug = matched?.slug;
      }
    } catch {
      slug = undefined;
    }

    if (!slug) {
      releaseTracker();
      return;
    }

    const resolvedSlug = slug;
    this.deferTaskJob(event.projectId, resolvedSlug, 'async-subagent-complete', () =>
      this.processAsyncSubagentCompleted(event, resolvedSlug),
    );
    releaseTracker();
  }

  private async processAsyncSubagentCompleted(
    event: AsyncSubagentCompletionEvent,
    slug: string,
  ): Promise<void> {
    const project = this.store.readProjectConfig(event.projectId);
    const task = this.store.readWorkflowState(event.projectId, slug);
    if (task.stage !== 'coding' && task.stage !== 'verifying') {
      this.logger.info('Ignored async Subagent completion for task no longer coding/verifying', {
        projectId: event.projectId,
        slug,
        stage: task.stage,
        subagentId: event.subagentId,
      });
      return;
    }
    if (event.status === 'cancelled') {
      this.logger.info('Async Subagent was cancelled', {
        projectId: event.projectId,
        slug,
        subagentId: event.subagentId,
      });
      return;
    }

    const key = this.taskKey(event.projectId, slug);
    const rawJson = extractLastJsonFence(event.answerText);
    const hasStructuredReviewerJson =
      typeof rawJson === 'object' &&
      rawJson !== null &&
      !Array.isArray(rawJson) &&
      ('mustFix' in rawJson || 'passed' in rawJson || 'scenarioProofs' in rawJson);
    const isVerifySubagent =
      Boolean(event.label && /verify|review/i.test(event.label)) ||
      task.stage === 'verifying' ||
      hasStructuredReviewerJson;

    const safetyCeiling = this.options.safetyMaxRounds ?? INTERNAL_REWORK_SAFETY_CEILING;
    const verifyRound = isVerifySubagent
      ? (this.botVerificationRounds.get(key) ?? 0) + 1
      : (this.botVerificationRounds.get(key) ?? 0);
    if (isVerifySubagent) {
      this.botVerificationRounds.set(key, verifyRound);
    }

    const specWorktreePath = this.requireSpecWorktree(task);
    const codeWorktreePath = this.requireCodeWorktree(task);
    const artifactsDirPath = this.worktreeManager.getTaskArtifactsPath(project.name, slug);
    const approvedSpecSha =
      task.latestApprovedSpecCommitSha ?? task.gate1ApprovedSpecCommitSha;
    const herdrController = this.taskHerdrControllers.get(key);

    const outputText = event.answerText.trim() || event.errorMessage?.trim() || '(no output)';
    const phaseGuidance = isVerifySubagent
      ? `Verification Subagent finished (round ${verifyRound}). Evaluate findings semantically (zero fixed maxReworkRounds config):\n- If 0 Must Fix remain: reply concisely in the thread's conversation language summarizing verified outcomes, any \`Spec Delta Since Gate 1\`, and any \`Not verified\` boundaries with zero open questions so SpecOvO publishes the Gate-2 review Cloud Doc and dispatches Maintainer DM approval cards.\n- If a finding exposed an uncovered Spec ambiguity requiring human alignment: record the open question in \`changes/${slug}/grill.md\` \`## Open Frontier\` (or include \`\`\`json { "awaitingHumanInput": true } \`\`\`), and ask 1 concise zero-emoji question in-thread (\`### <Topic>\` + 1-2 sentences + \`>\` blockquote recommendation when grounded) without spawning rework yet.\n- If identical Must Fix defects repeated from the previous round without meaningful progress${verifyRound >= safetyCeiling ? ` (or because internal safety ceiling ${safetyCeiling} was reached)` : ''}: do NOT spawn another Subagent (and optionally include \`\`\`json { "escalateBlocked": true, "reason": "..." } \`\`\`); summarize the remaining blockers concisely so SpecOvO transitions the task to \`blocked\` for human intervention.\n- Otherwise${verifyRound >= safetyCeiling ? ' (safety ceiling reached — do NOT spawn another Subagent)' : ''}: dispatch incremental Herdr rework via \`spawn_subagent({ mode: "async", readOnly: false, label: "spec-apply", ... })\`.`
      : `Coding Subagent finished (Code worktree: \`${codeWorktreePath}\`, Spec worktree: \`${specWorktreePath}\`, Proof artifacts: \`${artifactsDirPath}\`). Read \`workflow/spec-verify/SKILL.md\` and spawn a brand-new blank-context Herdr verification Subagent via \`spawn_subagent({ mode: "async", readOnly: false, label: "spec-verify", ... })\` passing ONLY objective disk pointers (zero author implementation narrative) and requiring the Subagent to return the fenced \`\`\`json ... \`\`\` verification report block (\`mustFix\`, \`notes\`, \`scenarioProofs\`, \`blastRadius\`, \`notVerifiedBoundaries\`, \`implicitDecisions\`) verbatim.`;

    const wakeMessage = [
      `[System Event: Async Subagent Completed (subagentId=${event.subagentId}, label=${event.label ?? 'background'}, status=${event.status})]`,
      '',
      outputText,
      '',
      phaseGuidance,
    ].join('\n');

    const wakeSenderId =
      task.approvalState.gate1?.approvedBy ?? project.maintainers[0] ?? task.requesterId;

    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: project,
      threadId: task.threadId,
      senderId: wakeSenderId,
      messageText: wakeMessage,
      changeSlug: slug,
      specWorktreePath,
      codeWorktreePath,
      artifactsDirPath,
      sandboxStage: 'post_gate_1',
      ...(approvedSpecSha ? { approvedSpecCommitSha: approvedSpecSha } : {}),
      ...(task.coder ? { coderOverride: task.coder } : {}),
      ...(task.reviewer ? { reviewerOverride: task.reviewer } : {}),
      ...(herdrController ? { herdrController } : {}),
      allowBatchQuestions: true,
    });

    if (turn.spawnedAsyncSubagentId) {
      if (isVerifySubagent && verifyRound >= safetyCeiling) {
        const runaway = this.orchestrator.getActiveBackgroundSubagent(
          project.name,
          task.threadId,
          turn.spawnedAsyncSubagentId,
        );
        await runaway?.cancel();
        await this.markTaskBlocked(
          project.name,
          slug,
          `Verification escalated to blocked after reaching internal safety ceiling (${safetyCeiling} rounds).`,
        );
        return;
      }
      const nextStage: WorkflowStage = isVerifySubagent ? 'coding' : 'verifying';
      const nextRound = isVerifySubagent ? verifyRound + 1 : Math.max(verifyRound, 1);
      this.store.updateWorkflowState(project.name, slug, (current) => ({
        ...current,
        stage: nextStage,
        reworkRound: nextRound,
        updatedAt: this.nowFn().toISOString(),
      }));
      await this.updateProgressCard(project.name, slug, {
        stage: nextStage,
        currentAction:
          nextStage === 'verifying'
            ? `Launched fresh-context verification Subagent (round ${nextRound})`
            : `Launched Coder rework Subagent (round ${nextRound})`,
        reworkRound: { current: nextRound },
      });
      await this.syncTaskOutbound(project.name, slug);
      this.trackAsyncSubagent(project.name, task.threadId, turn.spawnedAsyncSubagentId);
      return;
    }

    if (event.status === 'error') {
      await this.markTaskBlocked(
        project.name,
        slug,
        `Async Subagent (${event.label ?? 'background'}) failed: ${event.errorMessage ?? outputText}`,
      );
      return;
    }

    const replyJson = extractLastJsonFence(turn.replyText);
    const replyJsonObj =
      typeof replyJson === 'object' && replyJson !== null && !Array.isArray(replyJson)
        ? (replyJson as Record<string, unknown>)
        : undefined;
    const diskReadiness = await inspectGate1PackageReadiness(specWorktreePath, slug).catch(
      () => undefined,
    );
    const awaitingHumanClarification =
      turn.interviewQuestionCount > 0 ||
      replyJsonObj?.awaitingHumanInput === true ||
      Boolean(diskReadiness?.hasOpenGrillFrontier);

    if (awaitingHumanClarification) {
      if (turn.replyText.trim().length > 0) {
        await this.replyToThread(project.name, slug, turn.replyText);
      }
      return;
    }

    const replyHasReviewerJson =
      replyJsonObj !== undefined &&
      ('mustFix' in replyJsonObj || 'passed' in replyJsonObj || 'scenarioProofs' in replyJsonObj);

    if (isVerifySubagent || replyHasReviewerJson) {
      const effective = this.store.resolveEffectiveConfig(project.name, slug);
      const reportSource = hasStructuredReviewerJson ? event.answerText : turn.replyText;
      const reviewerReport = parseReviewerCliOutput({
        rawOutput: reportSource,
        exitCode: 0,
        sessionId: event.subagentId,
        harness: effective.development.reviewer.harness,
        round: Math.max(verifyRound, 1),
      });

      if (
        replyJsonObj?.escalateBlocked === true ||
        reviewerReport.mustFix.length > 0 ||
        !reviewerReport.passed
      ) {
        if (turn.replyText.trim().length > 0) {
          await this.replyToThread(project.name, slug, turn.replyText);
        }
        const customReason =
          typeof replyJsonObj?.reason === 'string' && replyJsonObj.reason.trim().length > 0
            ? replyJsonObj.reason.trim()
            : `Verification blocked after ${Math.max(verifyRound, 1)} round(s) with ${reviewerReport.mustFix.length} Must Fix remaining`;
        await this.markTaskBlocked(project.name, slug, customReason);
        return;
      }

      const pendingLaunch = this.pendingBotExecutionLaunch.get(key) ?? {};
      this.pendingBotExecutionLaunch.delete(key);

      await this.onExecutionFinished(
        project.name,
        slug,
        {
          status: 'ready_for_gate_2',
          subagentConversationId: event.subagentId,
          roundsUsed: Math.max(verifyRound, 1),
          development: effective.development,
          reviewerReport,
          cliInvocations: [],
        },
        pendingLaunch,
      );
      if (turn.replyText.trim().length > 0) {
        await this.replyToThread(project.name, slug, turn.replyText);
      }
      return;
    }

    await this.markTaskBlocked(
      project.name,
      slug,
      `Orchestrator finished coding wakeup without launching spec-verify for "${slug}".`,
    );
  }

  private async onGate2Approved(
    project: ProjectConfig,
    task: WorkflowState,
    event: GateDecisionEvent,
  ): Promise<void> {
    this.store.updateWorkflowState(project.name, task.slug, (current) => ({
      ...current,
      stage: 'merging',
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(project.name, task.slug, {
      stage: 'merging',
      currentAction: `Gate-2 accepted by ${event.operatorName}; running serialized Spec-first merge`,
    });
    await this.syncTaskOutbound(project.name, task.slug);
    await this.runSpecFirstMerge(project, task.slug, event.operatorId);
  }

  private async runOrchestratorSemanticSpecSync(
    project: ProjectConfig,
    slug: string,
    maintainerId: string,
  ): Promise<'proceed' | 'paused'> {
    const task = this.store.readWorkflowState(project.name, slug);
    if (!task.specWorktreePath || !(await isGitRepository(task.specWorktreePath))) {
      return 'proceed';
    }
    const specWorktreePath = task.specWorktreePath;
    const { specRootPath } = await resolveSpecTreeRoot(specWorktreePath);
    const activeChangeDir = path.join(specRootPath, 'changes', slug);

    try {
      await fs.access(activeChangeDir);
    } catch {
      // Already archived (e.g. retrying after a downstream code-merge issue).
      return 'proceed';
    }

    await checkPreSyncSpecImmutability({
      specWorktreePath,
      baseBranch: SPEC_REPO_BRANCH,
      restoreOnViolation: true,
    });
    await commitChangePackage(
      specWorktreePath,
      slug,
      `Finalize change package ${slug} prior to semantic spec-sync`,
    );

    const prePullSha = await getRefSha(specWorktreePath, 'HEAD');
    const mergeRes = await runGit(
      specWorktreePath,
      ['merge', '--no-edit', `refs/heads/${SPEC_REPO_BRANCH}`],
      { allowFailure: true },
    );
    if (mergeRes.exitCode !== 0) {
      await runGit(specWorktreePath, ['merge', '--abort'], { allowFailure: true });
      if (prePullSha) {
        await runGit(specWorktreePath, ['update-ref', 'HEAD', prePullSha], { allowFailure: true });
        await runGit(specWorktreePath, ['read-tree', '--reset', '-u', 'HEAD'], {
          allowFailure: true,
        });
      }
      await this.markTaskBlocked(
        project.name,
        slug,
        `Spec-first merge paused for Maintainer arbitration: Git merge conflict pulling latest Spec "${SPEC_REPO_BRANCH}" into Spec worktree.`,
      );
      return 'paused';
    }

    const nowDate = this.nowFn();
    const yyyy = nowDate.getUTCFullYear();
    const mm = String(nowDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(nowDate.getUTCDate()).padStart(2, '0');
    const suggestedArchiveName = /^\d{4}-\d{2}-\d{2}-/.test(slug)
      ? slug
      : `${yyyy}-${mm}-${dd}-${slug}`;

    await fs.mkdir(path.join(specRootPath, 'changes', 'archive'), { recursive: true });

    const syncPrompt = [
      `[System Event: Maintainer Gate-2 Approved — Execute Semantic \`spec-sync\` for \`${slug}\`]`,
      `Latest Spec \`${SPEC_REPO_BRANCH}\` has been merged into Spec worktree (\`${specWorktreePath}\`), and \`post_gate_2_sync\` write ceiling is now unlocked.`,
      'Read and execute `workflow/spec-sync/SKILL.md`:',
      `1. Compare \`changes/${slug}/\` (\`## Global Updates\` and capability deltas under \`changes/${slug}/specs/**\`) semantically against current living \`OVERVIEW.md\`, \`CONSTITUTION.md\`, and \`specs/**\`.`,
      `2. If a concurrently merged sibling change introduced a genuine business-rule contradiction requiring Project Maintainer arbitration, DO NOT archive \`changes/${slug}/\` — leave it unarchived, explain the conflicting living vs. incoming rules concisely using zero-emoji typography (\`### <Topic>\`, \`1.\` / \`2.\` options, and a \`>\` blockquote recommendation), and include a fenced \`\`\`json { "contradiction": true, "reason": "<one-sentence summary>" } \`\`\` block.`,
      `3. Otherwise, semantically merge accepted updates in-place into \`OVERVIEW.md\` (updating \`## 3. Capability Map\`), \`CONSTITUTION.md\`, and living \`specs/**\` with zero stale duplicate paragraphs, move \`changes/${slug}\` to \`changes/archive/${suggestedArchiveName}\` via \`git mv\`, commit \`sync(${slug}): merge spec deltas and archive change\`, and reply concisely with zero open questions so SpecOvO verifies post-sync integrity, merges \`${SPEC_REPO_BRANCH}\` atomically, and updates the 1:1 Feishu Cloud Docs tree.`,
    ].join('\n\n');

    const turn = await this.orchestrator.handleThreadMessage({
      projectConfig: project,
      threadId: task.threadId,
      senderId: maintainerId,
      messageText: syncPrompt,
      changeSlug: slug,
      specWorktreePath,
      ...(task.codeWorktreePath ? { codeWorktreePath: task.codeWorktreePath } : {}),
      sandboxStage: 'post_gate_2_sync',
      allowBatchQuestions: true,
    });

    let stillUnarchived = false;
    try {
      await fs.access(activeChangeDir);
      stillUnarchived = true;
    } catch {
      stillUnarchived = false;
    }

    const parsedJson = extractLastJsonFence(turn.replyText);
    const jsonObj =
      typeof parsedJson === 'object' && parsedJson !== null && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>)
        : undefined;
    const reportedContradiction =
      jsonObj?.contradiction === true ||
      (Array.isArray(jsonObj?.contradictions) && jsonObj.contradictions.length > 0);

    if (stillUnarchived && (turn.interviewQuestionCount > 0 || reportedContradiction)) {
      let reason = '';
      if (typeof jsonObj?.reason === 'string' && jsonObj.reason.trim().length > 0) {
        reason = jsonObj.reason.trim();
      } else if (Array.isArray(jsonObj?.contradictions)) {
        reason = jsonObj.contradictions
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (typeof item === 'object' && item !== null && 'reason' in item) {
              return String((item as { reason?: unknown }).reason ?? '').trim();
            }
            return '';
          })
          .filter(Boolean)
          .join('; ');
      }
      if (!reason) {
        reason = firstSentence(
          turn.replyText,
          'Concurrent Spec rule contradiction requires Maintainer arbitration.',
        );
      }
      if (turn.replyText.trim().length > 0) {
        await this.replyToThread(project.name, slug, turn.replyText);
      }
      await this.markTaskBlocked(
        project.name,
        slug,
        `Spec-first merge paused for Maintainer arbitration: ${reason}`,
      );
      return 'paused';
    }

    return 'proceed';
  }

  private async runSpecFirstMerge(
    project: ProjectConfig,
    slug: string,
    maintainerId: string,
  ): Promise<void> {
    await this.projectMergeMutex.runExclusive(project.name, async () => {
      if (this.options.orchestrateLifecycleViaBot || this.options.enableOrchestratorSpecSync) {
        try {
          const syncOutcome = await this.runOrchestratorSemanticSpecSync(
            project,
            slug,
            maintainerId,
          );
          if (syncOutcome === 'paused') {
            return;
          }
        } catch (error) {
          this.recordFailure(project.name, slug, 'semantic-spec-sync', error);
          await this.markTaskBlocked(
            project.name,
            slug,
            `Spec-first semantic sync failed: ${errorMessage(error)}`,
          );
          return;
        }
      }

      const specRepoPath = this.worktreeManager.getSpecRepoPath(project.name);
      const preSpecSha = await getRefSha(specRepoPath, `refs/heads/${SPEC_REPO_BRANCH}`);
      let result: PairedMergeResult;
      try {
        result = await this.merger.mergeAcceptedTask({
          project,
          task: this.store.readWorkflowState(project.name, slug),
          maintainerId,
          reconcileCode: (context) => this.reconcileWithCoderAndReviewer(project.name, slug, context),
          cleanupWorktreesOnMerge: true,
          now: this.nowFn(),
        });
      } catch (error) {
        this.recordFailure(project.name, slug, 'spec-first-merge', error);
        await this.markTaskBlocked(project.name, slug, `Spec-first merge failed: ${errorMessage(error)}`);
        return;
      }
      if (result.status !== 'merged') {
        await this.markTaskBlocked(
          project.name,
          slug,
          `Spec-first merge paused for Maintainer arbitration: ${(result.contradictions ?? []).map((c) => c.reason).join('; ')}`,
        );
        return;
      }
      await this.finalizeMerged(project.name, slug, preSpecSha, result);
    });
  }

  /**
   * `SpecFirstMerger` post-advance reconciliation hook: dispatches `Coder` + a brand-new
   * fresh-session `Reviewer` guided by the newly synced authoritative `spec/` and latest code.
   */
  private async reconcileWithCoderAndReviewer(
    projectId: string,
    slug: string,
    context: CodeReconciliationContext,
  ): Promise<CodeReconciliationResult> {
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    await this.updateProgressCard(projectId, slug, {
      stage: 'merging',
      currentAction: `Reconciling with advanced ${context.targetBranch} via Coder + fresh Reviewer`,
    });
    const remark = [
      `Post-advance Spec-first merge reconciliation for change ${slug}.`,
      `Code target branch "${context.targetBranch}" advanced from ${context.previousMergeBaseSha} to ${context.latestBaseSha}.`,
      context.hasGitConflicts
        ? `Resolve Git conflicts in: ${context.conflictedFiles.join(', ')}.`
        : 'No textual Git conflicts; re-verify every scenario against the merged code.',
      'Reconcile strictly against the newly synced authoritative spec/ in the Spec worktree plus the latest base-branch code, then re-run all tests until green.',
    ].join('\n');

    const postSyncSpecHeadSha = (await isGitRepository(context.specWorktreePath))
      ? ((await getRefSha(context.specWorktreePath, 'HEAD')) ?? undefined)
      : undefined;

    const projectOverrideConfig = this.store.readProjectOverrideConfig(projectId);
    const effective = this.store.resolveEffectiveConfig(projectId, slug);
    const handle = await startSpecApplySubagent({
      specovoHome: this.store.homeDir,
      globalConfig: this.globalAgentConfig(),
      ...(projectOverrideConfig ? { projectOverrideConfig } : {}),
      projectConfig: project,
      taskState: task,
      globalAdmins: this.store.readFeishuConfig().globalAdmins,
      codeWorktreePath: context.codeWorktreePath,
      specWorktreePath: context.specWorktreePath,
      bashExecutor: this.bashExecutor,
      useHerdrSupervisor: this.options.useHerdrSupervisor ?? false,
      sandboxStage: 'post_gate_2_sync',
      ...(context.archiveRelativePath
        ? { archivedChangeRelativePath: context.archiveRelativePath }
        : {}),
      ...(postSyncSpecHeadSha ? { approvedSpecCommitSha: postSyncSpecHeadSha } : {}),
      models: withRoleBaseUrlModels(this.options.models, effective.workflow.subagent, () =>
        this.store.getEffectiveEnv(),
      ),
      ...(this.options.subagentModel ? { subagentModel: this.options.subagentModel } : {}),
      ...(this.options.safetyMaxRounds ? { safetyMaxRounds: this.options.safetyMaxRounds } : {}),
      ...(this.options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: this.options.heartbeatIntervalMs }
        : {}),
      onHeartbeat: (heartbeat) => this.onExecutionHeartbeat(projectId, slug, heartbeat, false),
      gate2BugfixRemark: remark,
    });
    const result = await handle.result;
    const verified =
      result.status === 'ready_for_gate_2' && (result.reviewerReport?.passed ?? false);
    return {
      resolved: result.status === 'ready_for_gate_2',
      verifiedByReviewer: verified,
      summary:
        result.status === 'ready_for_gate_2'
          ? `Reconciled and re-verified by fresh Reviewer in ${result.roundsUsed} round(s).`
          : `Reconciliation ${result.status}: ${result.errorMessage ?? `${result.reviewerReport?.mustFix.length ?? 0} Must Fix remaining`}`,
    };
  }

  private async finalizeMerged(
    projectId: string,
    slug: string,
    preSpecSha: string | null,
    result: PairedMergeResult,
  ): Promise<void> {
    const specRepoPath = this.worktreeManager.getSpecRepoPath(projectId);
    const { specRootPath: specRoot } = await resolveSpecTreeRoot(specRepoPath);
    let specDocUrl: string | undefined;
    try {
      const modified =
        preSpecSha && result.specCommitSha
          ? await listChangedLivingSpecPaths(specRepoPath, preSpecSha, result.specCommitSha)
          : [];
      const mirror = this.getMirror(projectId);
      const archived = await mirror.syncGate2MergeAndArchive({
        specRootDir: specRoot,
        changeSlug: slug,
        archivedFolderName: path.posix.basename(result.archiveRelativePath ?? slug),
        modifiedLivingSpecPaths: modified,
      });
      specDocUrl = archived.archivedFolderToken
        ? mirror.getFolderUrl(archived.archivedFolderToken)
        : undefined;
    } catch (error) {
      this.recordFailure(projectId, slug, 'cloud-docs-archive', error);
    }

    const mergedTask = this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: 'merged',
      ...(result.specCommitSha ? { specCommitSha: result.specCommitSha } : {}),
      ...(result.codeCommitSha ? { codeCommitSha: result.codeCommitSha } : {}),
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.stopTaskHerdrController(projectId, slug, mergedTask.threadId);
    const key = this.taskKey(projectId, slug);
    this.pendingBotExecutionLaunch.delete(key);
    this.botVerificationRounds.delete(key);
    await this.updateProgressCard(projectId, slug, {
      stage: 'merged',
      currentAction: undefined,
      reworkRound: undefined,
      ...(specDocUrl ? { specDocUrl } : {}),
    });
    this.progressCards.get(key)?.stopHeartbeat();
    await this.syncTaskOutbound(projectId, slug);
  }

  // ---------------------------------------------------------------------------
  // Batch revisions
  // ---------------------------------------------------------------------------

  private async applySpecRevision(request: {
    project: ProjectConfig;
    task: WorkflowState;
    reason: SpecRevisionReason;
    operatorId: string;
    specWorktreePath: string;
    changeDir: string;
    docToken?: string;
    comments: readonly MappedBatchDocumentComment[];
    remark?: string;
    nextRound: number;
  }): Promise<AppliedRevision> {
    const revisionComments: RevisionCommentInput[] = request.comments.map((c) => ({
      commentId: c.commentId,
      isWhole: c.isWhole,
      ...(c.quote ? { quote: c.quote } : {}),
      feedback: c.combinedFeedback,
      sourceMatches: c.sourceMatches,
    }));
    const hasSpecGit = await isGitRepository(request.specWorktreePath);
    const preRevisionHead = hasSpecGit
      ? await getRefSha(request.specWorktreePath, 'HEAD')
      : null;
    const result = await this.revisionAuthor.reviseChangePackage({
      project: request.project,
      task: request.task,
      reason: request.reason,
      operatorId: request.operatorId,
      specWorktreePath: request.specWorktreePath,
      changeDir: request.changeDir,
      ...(request.docToken ? { docToken: request.docToken } : {}),
      comments: revisionComments,
      ...(request.remark ? { remark: request.remark } : {}),
      nextRound: request.nextRound,
    });

    const guard = await checkPreSyncSpecImmutability({
      specWorktreePath: request.specWorktreePath,
      baseBranch: SPEC_REPO_BRANCH,
      restoreOnViolation: true,
    });
    if (!guard.clean) {
      this.logger.warn('Restored baseline spec paths mutated during batch revision', {
        violatedPaths: guard.violatedPaths,
      });
    }
    const touchedSet = new Set(
      await commitChangePackage(
        request.specWorktreePath,
        request.task.slug,
        `Revise change package ${request.task.slug} for review round ${request.nextRound}`,
      ),
    );
    const postRevisionHead = hasSpecGit
      ? await getRefSha(request.specWorktreePath, 'HEAD')
      : null;
    if (preRevisionHead && postRevisionHead && preRevisionHead !== postRevisionHead) {
      const changePrefix = `changes/${request.task.slug}/`;
      const diffRes = await runGit(
        request.specWorktreePath,
        ['diff', '--name-only', preRevisionHead, postRevisionHead, '--', `changes/${request.task.slug}`],
        { allowFailure: true },
      );
      if (diffRes.exitCode === 0) {
        for (const rawLine of diffRes.stdout.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (trimmed.startsWith(changePrefix)) {
            touchedSet.add(trimmed.slice(changePrefix.length));
          }
        }
      }
    }
    const touchedPaths = [...touchedSet].sort();
    if (request.reason === 'gate2_request_changes' && postRevisionHead) {
      this.store.updateWorkflowState(request.project.name, request.task.slug, (current) => ({
        ...current,
        latestApprovedSpecCommitSha: postRevisionHead,
        updatedAt: this.nowFn().toISOString(),
      }));
    }

    const resolutionById = new Map<string, string>();
    for (const comment of request.comments) {
      const fromAuthor = result.resolutions.find((r) => r.commentId === comment.commentId);
      const target = comment.sourceMatches[0]?.relativePath;
      resolutionById.set(
        comment.commentId,
        fromAuthor?.resolutionSummary.trim() ||
          (target ? `Revised ${target}.` : `Addressed in round ${request.nextRound}.`),
      );
    }

    const deltas: RevisionDeltaEntry[] = request.comments.map((comment) => ({
      priorFeedback: comment.combinedFeedback.trim() || 'Inline review comment',
      ...(comment.quote ? { quote: comment.quote } : {}),
      resolutionSummary: resolutionById.get(comment.commentId) ?? 'Addressed.',
      ...(comment.sourceMatches[0] ? { targetFile: comment.sourceMatches[0].relativePath } : {}),
    }));
    if (request.remark?.trim()) {
      deltas.push({
        priorFeedback: request.remark.trim(),
        resolutionSummary: result.summary?.trim()
          ? firstSentence(result.summary, `Addressed in round ${request.nextRound}.`)
          : `Addressed in round ${request.nextRound}.`,
      });
    }
    if (deltas.length === 0) {
      deltas.push({
        priorFeedback: 'Maintainer requested changes without inline comments.',
        resolutionSummary:
          touchedPaths.length > 0
            ? `Revised ${touchedPaths.join(', ')}.`
            : 'Re-submitted the change package for another review round.',
      });
    }

    return { deltas, touchedPaths, resolutionById };
  }

  private async resolveCommentThreads(
    projectId: string,
    docToken: string,
    comments: readonly MappedBatchDocumentComment[],
    resolutionById: ReadonlyMap<string, string>,
    prefix: string,
  ): Promise<void> {
    if (comments.length === 0) {
      return;
    }
    const client = new CloudDocBatchCommentsClient(this.options.getClient(projectId));
    await client.resolveCommentBatch(
      docToken,
      comments.map((comment) => ({
        commentId: comment.commentId,
        isWhole: comment.isWhole,
        replyText: `${prefix}${resolutionById.get(comment.commentId) ?? 'Addressed.'}`,
      })),
    );
  }

  // ---------------------------------------------------------------------------
  // Lifecycle actions: abandon, retry, paired revert
  // ---------------------------------------------------------------------------

  public async abandonTask(projectId: string, slug: string, operatorId: string): Promise<void> {
    await this.enqueueTaskJob(projectId, slug, 'abandon', () =>
      this.abandonTaskInternal(projectId, slug, operatorId),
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

  /**
   * Handles contextual error recovery when the requester or a Project Maintainer replies
   * in-thread with supplemental guidance text while a task is `blocked`.
   */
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
    if (cleanSender !== task.requesterId && !isVerifiedMaintainer(project, cleanSender)) {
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
      this.logger.warn('Project Changes Dashboard refresh failed', {
        projectId,
        error: errorMessage(error),
      });
    }
  }

  private assertRequesterOrMaintainer(project: ProjectConfig, task: WorkflowState, operatorId: string): void {
    const trimmed = operatorId.trim();
    const isRequester = trimmed.length > 0 && task.requesterId === trimmed;
    const allowed = isRequester || isVerifiedMaintainer(project, trimmed);
    if (!allowed) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${operatorId}" is neither the requester nor a Maintainer for "${task.slug}".`,
      );
    }
  }

  private dropApprovalSessions(projectId: string, slug: string): void {
    this.activeSessionByGate.delete(this.gateKey(projectId, slug, 'gate_1'));
    this.activeSessionByGate.delete(this.gateKey(projectId, slug, 'gate_2'));
  }

  private async abandonTaskInternal(projectId: string, slug: string, operatorId: string): Promise<void> {
    const project = this.store.readProjectConfig(projectId);
    const task = this.store.readWorkflowState(projectId, slug);
    this.assertRequesterOrMaintainer(project, task, operatorId);
    if (TERMINAL_STAGES.has(task.stage) || task.stage === 'merging') {
      throw new WorkflowError('INVALID_STAGE', `Task "${slug}" cannot be abandoned from "${task.stage}".`);
    }
    const running = this.executions.get(this.taskKey(projectId, slug));
    if (running?.isRunning()) {
      await running.cancel();
    }
    const activeBg = this.orchestrator.getActiveBackgroundSubagent(projectId, task.threadId);
    if (activeBg?.isRunning()) {
      await activeBg.cancel();
    }
    await this.stopTaskHerdrController(projectId, slug, task.threadId);
    this.pendingBotExecutionLaunch.delete(this.taskKey(projectId, slug));
    this.botVerificationRounds.delete(this.taskKey(projectId, slug));
    await this.worktreeManager.teardownTaskWorktrees({ project, slug, deleteBranches: true });
    this.dropApprovalSessions(projectId, slug);
    this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...withoutCodeWorktree(current),
      stage: 'abandoned',
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.updateProgressCard(projectId, slug, {
      stage: 'abandoned',
      currentAction: undefined,
      reworkRound: undefined,
    });
    this.progressCards.get(this.taskKey(projectId, slug))?.stopHeartbeat();
    await this.syncTaskOutbound(projectId, slug);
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
    if (cleanGuidance) {
      this.assertRequesterOrMaintainer(project, task, operatorId);
    } else if (!isVerifiedMaintainer(project, operatorId)) {
      throw new WorkflowError('UNAUTHORIZED_MAINTAINER', `Only Maintainers may retry "${slug}".`);
    }
    if (task.stage !== 'blocked') {
      throw new WorkflowError('INVALID_STAGE', `Task "${slug}" is not blocked (stage "${task.stage}").`);
    }
    if (task.approvalState.gate2?.status === 'approved') {
      this.store.updateWorkflowState(projectId, slug, (current) => ({
        ...current,
        stage: 'merging',
        updatedAt: this.nowFn().toISOString(),
      }));
      await this.updateProgressCard(projectId, slug, {
        stage: 'merging',
        errorSummary: undefined,
        currentAction: cleanGuidance
          ? 'Retrying serialized Spec-first merge with supplemental thread guidance'
          : 'Retrying serialized Spec-first merge',
      });
      await this.syncTaskOutbound(projectId, slug);
      await this.runSpecFirstMerge(project, slug, task.approvalState.gate2.approvedBy ?? operatorId);
      return;
    }
    if (task.approvalState.gate1?.status === 'approved' && task.codeWorktreePath) {
      let latestSpecSha: string | undefined;
      if (task.specWorktreePath && (await isGitRepository(task.specWorktreePath))) {
        await checkPreSyncSpecImmutability({
          specWorktreePath: task.specWorktreePath,
          baseBranch: SPEC_REPO_BRANCH,
          restoreOnViolation: true,
        });
        await commitChangePackage(
          task.specWorktreePath,
          slug,
          `plan(${slug}): commit pre-retry Spec clarification`,
        );
        latestSpecSha = (await getRefSha(task.specWorktreePath, 'HEAD')) ?? undefined;
      }
      this.store.updateWorkflowState(projectId, slug, (current) => ({
        ...current,
        stage: 'coding',
        ...(latestSpecSha ? { latestApprovedSpecCommitSha: latestSpecSha } : {}),
        updatedAt: this.nowFn().toISOString(),
      }));
      await this.updateProgressCard(projectId, slug, {
        stage: 'coding',
        errorSummary: undefined,
        currentAction: cleanGuidance
          ? 'Retrying with supplemental thread guidance...'
          : 'Retrying Coder + fresh Reviewer execution',
      });
      await this.syncTaskOutbound(projectId, slug);
      if (this.options.orchestrateLifecycleViaBot) {
        const updatedTask = this.store.readWorkflowState(projectId, slug);
        await this.wakeOrchestratorForSpecApply(project, updatedTask, operatorId, {
          ...(cleanGuidance ? { retryGuidance: cleanGuidance } : {}),
        });
        return;
      }
      this.launchExecution(projectId, slug, {
        ...(cleanGuidance ? { retryGuidance: cleanGuidance } : {}),
      });
      return;
    }
    this.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: project.initialized ? 'intake' : 'initializing',
      updatedAt: this.nowFn().toISOString(),
    }));
    await this.syncTaskOutbound(projectId, slug);
    await this.submitGate1Internal(projectId, slug);
  }

  /**
   * `Maintainer`-only 2-step confirmed paired `git revert` triggered from the
   * Project Changes Dashboard Card.
   */
  public async revertMergedTask(request: PairedRevertRequest): Promise<PairedRevertResult> {
    const project = this.store.readProjectConfig(request.projectId);
    if (!isVerifiedMaintainer(project, request.operatorId)) {
      return { ok: false, reason: `Operator "${request.operatorId}" is not a verified Maintainer.` };
    }
    const task = this.store.getWorkflowState(request.projectId, request.taskSlug);
    if (!task) {
      return { ok: false, reason: `Task "${request.taskSlug}" was not found.` };
    }
    if (task.stage !== 'merged') {
      return {
        ok: false,
        reason: `Task "${request.taskSlug}" is in stage "${task.stage}" and cannot be reverted.`,
      };
    }
    try {
      const result = await this.merger.revertMergedTask({
        project,
        task: {
          slug: request.taskSlug,
          project: request.projectId,
          ...(task.codeTargetBranch ? { codeTargetBranch: task.codeTargetBranch } : {}),
          ...(task.codeBranch ? { codeBranch: task.codeBranch } : {}),
          specCommitSha: request.specCommitSha,
          ...(request.codeCommitSha ? { codeCommitSha: request.codeCommitSha } : {}),
        },
        maintainerId: request.operatorId,
      });
      if (result.status !== 'reverted') {
        return {
          ok: false,
          reason: `Paired revert aborted safely (${result.conflictRepo ?? 'unknown'} conflict): ${result.conflictDetails ?? 'subsequent commits conflict'}`,
        };
      }
      this.store.updateWorkflowState(request.projectId, request.taskSlug, (current) => ({
        ...current,
        stage: 'reverted',
        ...(result.specRevertCommitSha ? { revertSpecCommitSha: result.specRevertCommitSha } : {}),
        ...(result.codeRevertCommitSha ? { revertCodeCommitSha: result.codeRevertCommitSha } : {}),
        updatedAt: this.nowFn().toISOString(),
      }));
      await this.updateProgressCard(request.projectId, request.taskSlug, {
        stage: 'reverted',
        currentAction: undefined,
      });
      await this.syncTaskOutbound(request.projectId, request.taskSlug);
      return {
        ok: true,
        ...(result.specRevertCommitSha ? { revertSpecCommitSha: result.specRevertCommitSha } : {}),
        ...(result.codeRevertCommitSha ? { revertCodeCommitSha: result.codeRevertCommitSha } : {}),
      };
    } catch (error) {
      return { ok: false, reason: errorMessage(error) };
    }
  }

  // ---------------------------------------------------------------------------
  // Progress card, thread replies & Dashboard helpers
  // ---------------------------------------------------------------------------

  /**
   * Creates (once) the single in-place thread progress card for a task.
   */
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
    const anchor = this.threadAnchors.get(key) ?? task.progressCardMessageId;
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
      },
      replyToMessageId: anchor,
      getMaintainers: () => this.store.readProjectConfig(projectId).maintainers,
      onAbandonAndClose: ({ operatorId }) => {
        this.deferTaskJob(projectId, slug, 'abandon', () =>
          this.abandonTaskInternal(projectId, slug, operatorId),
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
    if (started.messageId && !task.progressCardMessageId) {
      this.store.updateWorkflowState(projectId, slug, (current) => ({
        ...current,
        progressCardMessageId: started.messageId,
      }));
    }
    return controller;
  }

  private async updateProgressCard(
    projectId: string,
    slug: string,
    patch: Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>>,
  ): Promise<void> {
    try {
      const card = await this.ensureProgressCard(projectId, slug);
      await card?.updateProgress(patch);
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
      this.threadAnchors.get(key) ?? this.store.readWorkflowState(projectId, slug).progressCardMessageId;
    if (!anchor) {
      return;
    }
    try {
      await replyInThread(this.options.getClient(projectId), anchor, text);
    } catch (error) {
      this.logger.warn('Thread reply failed', { projectId, slug, error: errorMessage(error) });
    }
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

  private isAuthorizedMaintainer(project: ProjectConfig, operatorId: string): boolean {
    const clean = String(operatorId).trim();
    if (isVerifiedMaintainer(project, operatorId)) {
      return true;
    }
    if (!project.initialized) {
      return clean.length > 0 && this.store.readFeishuConfig().globalAdmins.includes(clean);
    }
    return false;
  }

  private async listMaintainerRecipients(projectId: string): Promise<MaintainerRecipient[]> {
    const project = this.store.readProjectConfig(projectId);
    const openIds =
      project.maintainers.length > 0
        ? project.maintainers
        : !project.initialized
          ? this.store.readFeishuConfig().globalAdmins
          : [];
    return Promise.all(
      openIds.map(async (openId) => ({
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

  private requireSpecWorktree(task: WorkflowState): string {
    if (!task.specWorktreePath) {
      throw new WorkflowError('MISSING_WORKTREE', `Task "${task.slug}" has no Spec worktree.`);
    }
    return task.specWorktreePath;
  }

  private requireCodeWorktree(task: WorkflowState): string {
    if (!task.codeWorktreePath) {
      throw new WorkflowError('MISSING_WORKTREE', `Task "${task.slug}" has no Code worktree.`);
    }
    return task.codeWorktreePath;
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
    const key = this.taskKey(projectId, slug);
    const previous = this.taskQueues.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.then(
      () => undefined,
      (error: unknown) => {
        this.recordFailure(projectId, slug, label, error);
      },
    );
    this.taskQueues.set(key, settled);
    void settled.then(() => {
      if (this.taskQueues.get(key) === settled) {
        this.taskQueues.delete(key);
      }
    });
    this.track(settled);
    return run;
  }

  /**
   * Schedules a fire-and-forget task job; failures mark the task `blocked`.
   */
  private deferTaskJob(projectId: string, slug: string, label: string, fn: () => Promise<void>): void {
    void this.enqueueTaskJob(projectId, slug, label, fn).catch(async (error: unknown) => {
      if (error instanceof WorkflowError && error.code === 'UNAUTHORIZED_OPERATOR') {
        return;
      }
      await this.markTaskBlocked(projectId, slug, `${label} failed: ${errorMessage(error)}`);
    });
  }
}

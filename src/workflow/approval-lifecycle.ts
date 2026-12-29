import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SingleWorktreeManager } from '../execution/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  ApprovalCardsController,
  buildMaintainerApprovalCard,
  computeNextStatelessTextFoldView,
  parseTasksMarkdownChecklist,
  type ApprovalCardZoomLevel,
  type ApprovalVerifiedWakeEvent,
  type GateApprovalResolution,
  type MaintainerRecipient,
  type ThreadProgressCardState,
} from '../feishu/cards/index.js';
import {
  approvalPhaseToGateKind,
  isFeishuOpenId,
  parseReviewMarkdown,
  serializeReviewMarkdown,
  uploadCardMessageScreenshot,
  type ApprovalPhase,
  type ReviewFoldItem,
  type ReviewScreenshotRef,
  type ReviewSubmission,
  type SpecCloudDocsMirror,
} from '../feishu/docs/index.js';
import type {
  CardKitV2Card,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  GateKind,
  RiskTier,
} from '../feishu/types.js';
import {
  assertSafeIdentifier,
  atomicWriteFile,
  isActiveChangeStage,
  type GateApprovalRecord,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import { assertNoSpecovoHomeScreenshotEscape } from './bot-control/command-handlers.js';
import { resolveChangeDir } from './change-package.js';
import { WorkflowError } from './errors.js';
import type {
  ApprovalCardSubmissionInput,
  ApprovalCardSubmissionResult,
  WorkflowLogger,
} from './types.js';

const CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS = 1_700_000_000_000;

export interface ApprovalSessionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly slug: string;
  readonly phase: ApprovalPhase;
  readonly gate: GateKind;
  readonly round: number;
  readonly controller: ApprovalCardsController;
}

export interface ApprovalLifecycleDeps {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly getClient: (projectId: string) => FeishuSdkClient;
  readonly getMirror: (projectId: string) => SpecCloudDocsMirror;
  readonly getBotName?: () => string | undefined;
  readonly resolveDocUrl: (projectId: string, token: string) => string;
  readonly registerThreadAnchor: (
    projectId: string,
    slug: string,
    rootMessageId: string,
  ) => void;
  readonly getThreadAnchor: (projectId: string, slug: string) => string | undefined;
  readonly resolveThreadReplyAnchor: (projectId: string, task: WorkflowState) => string;
  readonly listMaintainerRecipients: (projectId: string) => Promise<MaintainerRecipient[]>;
  readonly resolveMemberName: (projectId: string, openId: string) => Promise<string>;
  readonly isProjectMemberOrMaintainer: (projectId: string, openId: string) => boolean;
  readonly isWorkflowThreadBusy: (projectId: string, slug: string) => boolean;
  readonly onApprovalVerified: (
    session: ApprovalSessionRecord,
    wakeEvent: ApprovalVerifiedWakeEvent,
  ) => void;
  readonly updateProgressCard: (
    projectId: string,
    slug: string,
    patch: Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>>,
  ) => Promise<void>;
  readonly syncTaskOutbound: (projectId: string, slug: string) => Promise<void>;
  readonly enqueueApprovalJob: <T>(
    queues: Map<string, Promise<void>>,
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  readonly now: () => Date;
  readonly logger: WorkflowLogger;
}

export function gateRecordKey(gate: GateKind): 'gate1' | 'gate2' {
  return gate === 'gate_1' ? 'gate1' : 'gate2';
}

function formatApprovalCardQuoteSummary(params: {
  readonly phase: ApprovalPhase;
  readonly slug: string;
  readonly round: number;
  readonly submission: ReviewSubmission;
}): string {
  const phaseLabel = params.phase === 'plan' ? 'Plan Review' : 'Outcome Acceptance';
  const lines: string[] = [
    `### ${phaseLabel} · \`${params.slug}\` (Round ${params.round})`,
    `**${params.submission.title.trim()}**`,
  ];
  if (params.submission.goal?.trim()) {
    lines.push(`Goal: ${params.submission.goal.trim()}`);
  }
  if (params.submission.blockingFindings && params.submission.blockingFindings.length > 0) {
    lines.push('Blocking Findings:');
    for (const finding of params.submission.blockingFindings) {
      const clean = finding.trim();
      if (clean) {
        lines.push(`- ${clean}`);
      }
    }
  }
  if (params.submission.items.length > 0) {
    lines.push('Items:');
    params.submission.items.forEach((item, idx) => {
      lines.push(`${idx + 1}. ${item.point.trim()}`);
    });
  }
  return lines.join('\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deriveRiskTierFromSubmission(submission: ReviewSubmission): RiskTier {
  if (submission.blockingFindings && submission.blockingFindings.length > 0) {
    return 'red';
  }
  return 'green';
}

async function resolveAndUploadSubmissionScreenshots(params: {
  readonly client: FeishuSdkClient;
  readonly submission: ReviewSubmission;
  readonly allowedRootDirs: readonly string[];
}): Promise<ReviewSubmission> {
  const hasUnresolved = params.submission.items.some((item) =>
    item.screenshots?.some((shot) => Boolean(shot.filePath) && !shot.imgKey),
  );
  if (!hasUnresolved) {
    return params.submission;
  }

  const nextItems: ReviewFoldItem[] = [];
  for (const item of params.submission.items) {
    if (!item.screenshots || item.screenshots.length === 0) {
      nextItems.push(item);
      continue;
    }
    const nextShots: ReviewScreenshotRef[] = [];
    for (const shot of item.screenshots) {
      if (shot.imgKey || !shot.filePath) {
        nextShots.push(shot);
        continue;
      }
      const imgKey = await uploadCardMessageScreenshot({
        client: params.client,
        filePath: shot.filePath,
        allowedRootDirs: params.allowedRootDirs,
      });
      nextShots.push({
        imgKey,
        ...(shot.caption ? { caption: shot.caption } : {}),
      });
    }
    nextItems.push({
      ...item,
      screenshots: nextShots,
    });
  }

  return {
    ...params.submission,
    items: nextItems,
  };
}

/**
 * Encapsulates in-thread TextFold Approval Card publishing, artifact snapshot
 * persistence, lazy post-restart re-hydration, and dangling-card locking.
 */
export class ApprovalLifecycleManager {
  private readonly deps: ApprovalLifecycleDeps;
  private readonly approvalSessions = new Map<string, ApprovalSessionRecord>();
  private readonly activeSessionByGate = new Map<string, string>();
  private readonly lastRoundByGate = new Map<string, number>();
  private readonly approvalPublishQueues = new Map<string, Promise<void>>();

  public constructor(deps: ApprovalLifecycleDeps) {
    this.deps = deps;
  }

  private gateKey(projectId: string, slug: string, gate: GateKind): string {
    return `${projectId}/${slug}/${gate}`;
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

  public async submitApprovalCard(
    input: ApprovalCardSubmissionInput,
  ): Promise<ApprovalCardSubmissionResult> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');
    return this.deps.enqueueApprovalJob(
      this.approvalPublishQueues,
      input.projectId,
      input.slug,
      `approval-${input.phase}`,
      () => this.submitApprovalCardInternal(input),
    );
  }

  private async submitApprovalCardInternal(
    input: ApprovalCardSubmissionInput,
  ): Promise<ApprovalCardSubmissionResult> {
    const project = this.deps.store.readProjectConfig(input.projectId);
    const task = this.deps.store.readWorkflowState(input.projectId, input.slug);
    if (!isActiveChangeStage(task.stage)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${input.slug}" is already "${task.stage}" and cannot publish a new approval card.`,
      );
    }

    const phase = input.phase;
    const gate = approvalPhaseToGateKind(phase);
    const stage: WorkflowStage = phase === 'plan' ? 'plan_review' : 'outcome_review';
    const gateKey = this.gateKey(project.name, input.slug, gate);
    const savedRound = await this.findHighestSavedRound(project.name, input.slug, phase);
    const prevRound = Math.max(
      this.lastRoundByGate.get(gateKey) ?? 0,
      task.stage === stage && task.revisionRound > 0 ? task.revisionRound : 0,
      savedRound,
    );
    const round = prevRound + 1;

    // 1. Auto-supersede any prior unapproved Approval Card in this workflow thread (including across daemon restarts).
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
          this.deps.logger.warn('Failed to supersede prior approval card in-place', {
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
        this.deps.logger.warn('Failed to supersede pre-restart approval card in-place', {
          projectId: project.name,
          slug: input.slug,
          cardId: task.approvalCardId,
          error: errorMessage(err),
        });
      }
    }

    // 2. Validate & upload any local verification screenshots and persist `review-<phase>-r<round>.md`.
    const artifactsDir = this.deps.worktreeManager.getArtifactsPath(project.name, input.slug);
    const worktreeDir = this.deps.worktreeManager.getWorktreePath(project.name, input.slug);
    const { artifactsDir: artifactsRootDir } = this.deps.store.ensureProjectArtifactsDirs(
      project.name,
    );
    await fs.mkdir(artifactsDir, { recursive: true });
    await assertNoSpecovoHomeScreenshotEscape({
      specovoHome: this.deps.store.homeDir,
      submission: input.submission,
      allowedSpecovoDirs: [artifactsDir, artifactsRootDir, worktreeDir],
    });

    const uploadedSubmission = await resolveAndUploadSubmissionScreenshots({
      client: this.deps.getClient(project.name),
      submission: input.submission,
      allowedRootDirs: [artifactsDir, artifactsRootDir, worktreeDir, os.tmpdir(), '/tmp'],
    });

    const normalizedSubmission: ReviewSubmission = uploadedSubmission;

    await atomicWriteFile(
      path.join(artifactsDir, `review-${phase}-r${round}.md`),
      serializeReviewMarkdown(normalizedSubmission),
    );

    // 3. Post new Linear-grade TextFold Approval Card directly inside the workflow thread.
    const riskTier = deriveRiskTierFromSubmission(normalizedSubmission);
    const sessionId = `${project.name}--${input.slug}--${phase}--r${round}--${randomUUID().slice(0, 8)}`;

    if (input.replyToMessageId?.trim()) {
      this.deps.registerThreadAnchor(project.name, input.slug, input.replyToMessageId.trim());
    }
    const anchor =
      input.replyToMessageId?.trim() ||
      this.deps.getThreadAnchor(project.name, input.slug) ||
      task.progressCardMessageId ||
      task.threadId;

    const controller = new ApprovalCardsController({
      client: this.deps.getClient(project.name),
      approvalSessionId: sessionId,
      projectId: project.name,
      taskSlug: input.slug,
      phase,
      gate,
      revisionRound: round,
      riskTier,
      reviewSubmission: normalizedSubmission,
      ...(normalizedSubmission.blockingFindings?.length
        ? { blockingFindings: normalizedSubmission.blockingFindings }
        : {}),
      getMaintainers: () => this.deps.listMaintainerRecipients(project.name),
      resolveOperatorName: (openId) => this.deps.resolveMemberName(project.name, openId),
      isAuthorizedReviewer: (openId) =>
        this.deps.isProjectMemberOrMaintainer(project.name, openId),
      isAuthorizedApprover: (openId) =>
        this.deps.isProjectMemberOrMaintainer(project.name, openId),
      isThreadBusy: () => this.deps.isWorkflowThreadBusy(project.name, input.slug),
      onApproved: (wakeEvent) => {
        const currentSession = this.approvalSessions.get(sessionId);
        if (currentSession) {
          this.deps.onApprovalVerified(currentSession, wakeEvent);
        }
      },
      nowIso: () => this.deps.now().toISOString(),
    });

    const threadCard = await controller.postToThread(anchor);

    if (threadCard.messageId?.trim()) {
      try {
        this.deps.store.recordProjectBotCardSummary(project.name, threadCard.messageId.trim(), {
          markdown: formatApprovalCardQuoteSummary({
            phase,
            slug: input.slug,
            round,
            submission: normalizedSubmission,
          }),
          senderName: this.deps.getBotName?.()?.trim() || 'SpecOvO',
          kind: 'approval_card',
        });
      } catch {
        // Best-effort quote index write must never block Approval Card publishing.
      }
    }

    // 4. Re-verify active workflow state after async uploads/card creation before mutating disk.
    const latestBeforeWrite = this.deps.store.readWorkflowState(project.name, input.slug);
    if (!isActiveChangeStage(latestBeforeWrite.stage)) {
      await controller
        .markSuperseded(`Closed — workflow is ${latestBeforeWrite.stage}`)
        .catch(() => undefined);
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${input.slug}" became "${latestBeforeWrite.stage}" while publishing the approval card.`,
      );
    }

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

    // 5. Persist portable `WorkflowState` (without creating per-round Review Cloud Doc tokens).
    const recordKey = gateRecordKey(gate);
    const nowIso = this.deps.now().toISOString();
    this.deps.store.updateWorkflowState(project.name, input.slug, (current) => {
      const nextBase: WorkflowState = {
        ...current,
        title: normalizedSubmission.title.trim() || current.title,
        stage,
        revisionRound: round,
        riskTier,
        flaggedDecisions: [],
        checkedDecisions: [],
        approvalCardId: threadCard.cardId,
        ...(threadCard.messageId ? { approvalCardMessageId: threadCard.messageId } : {}),
        approvalState: {
          ...current.approvalState,
          [recordKey]: { status: 'pending' } satisfies GateApprovalRecord,
        },
        updatedAt: nowIso,
      };
      delete nextBase.reviewDocToken;
      delete nextBase.planDocToken;
      delete nextBase.acceptanceDocToken;
      delete nextBase.gate1DocToken;
      delete nextBase.gate2DocToken;
      return nextBase;
    });

    // 5. Update ThreadProgressCard + refresh pinned Dashboard Card + top `chat_tab` Board Doc.
    let checklistMarkdown: string | undefined;
    try {
      const worktreePath = this.deps.worktreeManager.getWorktreePath(project.name, input.slug);
      const changeDir = resolveChangeDir(worktreePath, input.slug);
      checklistMarkdown = await fs.readFile(path.join(changeDir, 'tasks.md'), 'utf8');
    } catch {
      // tasks.md is optional (e.g. zero-code spec/baseline change).
    }

    await this.deps.updateProgressCard(project.name, input.slug, {
      stage,
      title: normalizedSubmission.title.trim() || task.title,
      currentAction: `Round ${round} ${phase === 'plan' ? 'Plan Review' : 'Outcome Acceptance'} posted in-thread`,
      ...(checklistMarkdown
        ? { checklist: parseTasksMarkdownChecklist(checklistMarkdown) }
        : {}),
    });
    await this.deps.syncTaskOutbound(project.name, input.slug);

    return {
      projectId: project.name,
      slug: input.slug,
      phase,
      gate,
      round,
      riskTier,
      approvalSessionId: sessionId,
      approvalCardId: threadCard.cardId,
      ...(threadCard.messageId ? { approvalCardMessageId: threadCard.messageId } : {}),
    };
  }

  public async handleApprovalCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const sessionId =
      typeof value.approvalSessionId === 'string' ? value.approvalSessionId : '';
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
        for (const pid of this.deps.store.listProjectIds()) {
          const matched = this.deps.store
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
        const task = this.deps.store.getWorkflowState(projectId, taskSlug);
        if (task) {
          const activePhase: ApprovalPhase | undefined =
            task.stage === 'plan_review'
              ? 'plan'
              : task.stage === 'outcome_review'
                ? 'acceptance'
                : undefined;

          if (activePhase && (!cardPhase || cardPhase === activePhase)) {
            const actionKind = typeof value.action === 'string' ? value.action : '';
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
                actionValue: value,
              });
              const isReadFoldToggle =
                actionKind === APPROVAL_CARD_ACTIONS.SET_ZOOM ||
                actionKind === APPROVAL_CARD_ACTIONS.TOGGLE_ITEM;
              return {
                ...(!isReadFoldToggle
                  ? {
                      toast: {
                        type: 'info',
                        content: `Superseded by Round ${task.revisionRound}. Please use the latest approval card.`,
                      },
                    }
                  : {}),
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
                actionValue: value,
              });
              const isReadFoldToggle =
                actionKind === APPROVAL_CARD_ACTIONS.SET_ZOOM ||
                actionKind === APPROVAL_CARD_ACTIONS.TOGGLE_ITEM;
              return {
                ...(!isReadFoldToggle
                  ? {
                      toast: {
                        type: 'info',
                        content: 'This approval card has been superseded by a newer card.',
                      },
                    }
                  : {}),
                ...(healed ? { card: { type: 'raw', data: healed } } : {}),
              };
            }
            session = await this.rehydrateApprovalSession(
              projectId,
              task,
              sessionId || undefined,
            );
          } else {
            return this.buildSelfHealedStaleApprovalResponse(projectId, task, {
              sessionId,
              ...(cardPhase ? { cardPhase } : {}),
              ...(eventRound !== undefined ? { eventRound } : {}),
              actionValue: value,
            });
          }
        }
      }
    }

    if (!session) {
      return { toast: { type: 'error', content: 'This approval card is no longer active.' } };
    }

    return session.controller.handleCardAction(event);
  }

  private async findHighestSavedRound(
    projectId: string,
    slug: string,
    phase: ApprovalPhase,
  ): Promise<number> {
    try {
      const dir = this.deps.worktreeManager.getArtifactsPath(projectId, slug);
      const entries = await fs.readdir(dir);
      const prefix = `review-${phase}-r`;
      let maxRound = 0;
      for (const name of entries) {
        if (!name.startsWith(prefix) || !name.endsWith('.md')) {
          continue;
        }
        const parsed = Number.parseInt(name.slice(prefix.length, -3), 10);
        if (Number.isInteger(parsed) && parsed > maxRound) {
          maxRound = parsed;
        }
      }
      return maxRound;
    } catch {
      return 0;
    }
  }

  private async loadReviewSubmissionArtifact(
    projectId: string,
    slug: string,
    phase: ApprovalPhase,
    round: number,
  ): Promise<ReviewSubmission | undefined> {
    try {
      const submissionPath = path.join(
        this.deps.worktreeManager.getArtifactsPath(projectId, slug),
        `review-${phase}-r${round}.md`,
      );
      const raw = await fs.readFile(submissionPath, 'utf8');
      return parseReviewMarkdown(raw, { allowResolvedImageKeys: true });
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
      closedReason?: string;
      resolution?: GateApprovalResolution;
      actionValue?: Record<string, unknown>;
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
    const actionKind =
      typeof params.actionValue?.action === 'string' ? params.actionValue.action : '';
    const foldState = computeNextStatelessTextFoldView({
      action: actionKind,
      actionValue: params.actionValue ?? {},
      currentZoomLevel: 'points' satisfies ApprovalCardZoomLevel,
      items: reviewSubmission.items,
      itemCount: reviewSubmission.items.length,
    });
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
      zoomLevel: foldState.zoomLevel,
      itemLevels: foldState.itemLevels,
      ...(params.supersededByRound !== undefined
        ? { supersededByRound: params.supersededByRound }
        : {}),
      ...(params.closedReason !== undefined ? { closedReason: params.closedReason } : {}),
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
      actionValue?: Record<string, unknown>;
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
      task.stage === 'finished' ||
      task.stage === 'reverted' ||
      (phase === 'plan' &&
        (task.stage === 'coding' ||
          task.stage === 'verifying' ||
          task.stage === 'outcome_review' ||
          task.stage === 'merging')) ||
      (phase === 'acceptance' && task.stage === 'merging');

    const wasChangesRequested = gateRecord?.status === 'changes_requested';
    const highestSavedRound = await this.findHighestSavedRound(projectId, task.slug, phase);
    const supersededByRound = highestSavedRound > round ? highestSavedRound : undefined;

    let resolution: GateApprovalResolution | undefined;
    let closedReason: string | undefined;
    if (supersededByRound === undefined) {
      if (hasMovedPastGate || wasChangesRequested) {
        if (gateRecord?.status === 'approved' || wasChangesRequested) {
          const handledById = gateRecord?.approvedBy ?? task.requesterId;
          let storedName = gateRecord?.approvedByName?.trim() || '';
          if (!storedName || isFeishuOpenId(storedName)) {
            const resolved = (await this.deps.resolveMemberName(projectId, handledById)).trim();
            if (resolved && !isFeishuOpenId(resolved)) {
              storedName = resolved;
            }
          }
          const handledByName = storedName || gateRecord?.approvedBy?.trim() || 'Maintainer';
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
        } else {
          closedReason = `Closed — workflow is ${task.stage}`;
        }
      } else if (task.stage === 'abandoned') {
        closedReason = 'Closed — workflow abandoned';
      }
    }

    const rehydratedLockedCard =
      supersededByRound !== undefined || resolution || closedReason
        ? await this.buildRehydratedLockedApprovalCard(projectId, task, {
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            phase,
            round,
            ...(supersededByRound !== undefined ? { supersededByRound } : {}),
            ...(resolution ? { resolution } : {}),
            ...(closedReason ? { closedReason } : {}),
            ...(params.actionValue ? { actionValue: params.actionValue } : {}),
          })
        : undefined;

    const actionKind =
      typeof params.actionValue?.action === 'string' ? params.actionValue.action : '';
    const isReadFoldToggle =
      actionKind === APPROVAL_CARD_ACTIONS.SET_ZOOM ||
      actionKind === APPROVAL_CARD_ACTIONS.TOGGLE_ITEM;
    if (isReadFoldToggle && rehydratedLockedCard) {
      return {
        card: { type: 'raw', data: rehydratedLockedCard },
      };
    }

    const toastContent =
      supersededByRound !== undefined
        ? `Superseded by Round ${supersededByRound}. Please use the latest approval card.`
        : resolution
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

  public async rehydrateApprovalSession(
    projectId: string,
    task: WorkflowState,
    explicitSessionId?: string,
  ): Promise<ApprovalSessionRecord> {
    const phase: ApprovalPhase = task.stage === 'outcome_review' ? 'acceptance' : 'plan';
    const gate: GateKind = approvalPhaseToGateKind(phase);
    const round = Math.max(1, task.revisionRound || 1);
    const sessionId =
      explicitSessionId?.trim() ||
      `${projectId}--${task.slug}--${phase}--r${round}--rehydrated`;

    const reviewSubmission = await this.loadReviewSubmissionArtifact(
      projectId,
      task.slug,
      phase,
      round,
    );

    const riskTier: RiskTier =
      task.riskTier === 'red' || reviewSubmission?.blockingFindings?.length
        ? 'red'
        : 'green';

    const controller = new ApprovalCardsController({
      client: this.deps.getClient(projectId),
      approvalSessionId: sessionId,
      projectId,
      taskSlug: task.slug,
      phase,
      gate,
      revisionRound: round,
      riskTier,
      ...(reviewSubmission ? { reviewSubmission } : {}),
      ...(reviewSubmission?.blockingFindings?.length
        ? { blockingFindings: reviewSubmission.blockingFindings }
        : {}),
      getMaintainers: () => this.deps.listMaintainerRecipients(projectId),
      resolveOperatorName: (openId) => this.deps.resolveMemberName(projectId, openId),
      isAuthorizedReviewer: (openId) =>
        this.deps.isProjectMemberOrMaintainer(projectId, openId),
      isAuthorizedApprover: (openId) =>
        this.deps.isProjectMemberOrMaintainer(projectId, openId),
      isThreadBusy: () => this.deps.isWorkflowThreadBusy(projectId, task.slug),
      onApproved: (wakeEvent) => {
        const currentSession = this.approvalSessions.get(sessionId);
        if (currentSession) {
          this.deps.onApprovalVerified(currentSession, wakeEvent);
        }
      },
      nowIso: () => this.deps.now().toISOString(),
    });

    if (task.approvalCardId?.trim()) {
      const wallSeq = Math.max(
        10,
        Math.floor(
          (this.deps.now().getTime() - CARDKIT_REHYDRATE_SEQUENCE_EPOCH_MS) / 1000,
        ),
      );
      controller.hydrateThreadCard(
        {
          cardId: task.approvalCardId.trim(),
          ...(task.approvalCardMessageId?.trim()
            ? { messageId: task.approvalCardMessageId.trim() }
            : {}),
          replyToMessageId: this.deps.resolveThreadReplyAnchor(projectId, task),
          phase,
          revisionRound: round,
          sequence: wallSeq,
        },
        task.checkedDecisions,
      );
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
    this.lastRoundByGate.set(
      gateKey,
      Math.max(this.lastRoundByGate.get(gateKey) ?? 0, round),
    );
    return session;
  }

  public async lockOpenApprovalCards(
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
          this.deps.logger.warn('Failed to auto-lock dangling approval card in-place', {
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

    const candidateTask =
      options?.previousTask ?? this.deps.store.getWorkflowState(projectId, slug);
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
        this.deps.logger.warn(
          'Failed to auto-lock pre-restart dangling approval card in-place',
          {
            projectId,
            slug,
            cardId: candidateTask.approvalCardId,
            error: errorMessage(err),
          },
        );
      }
    }
  }

  public dropApprovalSessions(
    projectId: string,
    slug: string,
    options?: { readonly pruneRoundHistory?: boolean },
  ): void {
    for (const [id, session] of [...this.approvalSessions.entries()]) {
      if (session.projectId === projectId && session.slug === slug) {
        this.approvalSessions.delete(id);
      }
    }
    const gate1Key = this.gateKey(projectId, slug, 'gate_1');
    const gate2Key = this.gateKey(projectId, slug, 'gate_2');
    this.activeSessionByGate.delete(gate1Key);
    this.activeSessionByGate.delete(gate2Key);
    if (options?.pruneRoundHistory) {
      this.lastRoundByGate.delete(gate1Key);
      this.lastRoundByGate.delete(gate2Key);
    }
  }
}

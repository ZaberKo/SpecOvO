import fs from 'node:fs/promises';
import path from 'node:path';
import type { SingleWorktreeManager } from '../execution/index.js';
import {
  ThreadProgressCardController,
  buildThreadProgressCard,
  parseTasksMarkdownChecklist,
  tryUnpinMessage,
  type ThreadProgressCardState,
} from '../feishu/cards/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
} from '../feishu/types.js';
import {
  isActiveChangeStage,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import { resolveChangeDir } from './change-package.js';
import type { WorkflowLogger } from './types.js';

export interface ProgressCardLifecycleDeps {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly getClient: (projectId: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly resolveDocUrl: (projectId: string, token: string) => string;
  readonly resolveThreadReplyAnchor: (projectId: string, task: WorkflowState) => string;
  readonly getThreadAnchor: (projectId: string, slug: string) => string | undefined;
  readonly isProjectMemberOrMaintainer: (projectId: string, openId: string) => boolean;
  readonly onAbandonRequested: (projectId: string, slug: string, operatorId: string) => void;
  readonly onRetryRequested: (
    projectId: string,
    slug: string,
    operatorId: string,
    guidanceText?: string,
  ) => void;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly now: () => Date;
  readonly logger: WorkflowLogger;
}

function formatProgressCardQuoteSummary(state: Readonly<ThreadProgressCardState>): string {
  const titlePart = state.title?.trim() ? ` — ${state.title.trim()}` : '';
  const lines: string[] = [
    `### Workflow \`${state.taskSlug}\`${titlePart}`,
    `- Stage: \`${state.stage}\``,
  ];
  if (state.branch?.trim()) {
    lines.push(`- Branch: \`${state.branch.trim()}\``);
  }
  if (state.currentAction?.trim()) {
    lines.push(`- Status: ${state.currentAction.trim()}`);
  }
  if (state.errorSummary?.trim()) {
    lines.push(`- Error: ${state.errorSummary.trim()}`);
  }
  return lines.join('\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Manages in-thread `ThreadProgressCardController` instances, Pin/Unpin operations,
 * 15s `tasks.md` checklist disk polling during `coding` / `verifying`, and terminal pruning.
 */
export class ProgressCardLifecycleManager {
  private readonly deps: ProgressCardLifecycleDeps;
  private readonly progressCards = new Map<string, ThreadProgressCardController>();
  private readonly tasksPollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly lastTasksChecklistSignature = new Map<string, string>();

  public constructor(deps: ProgressCardLifecycleDeps) {
    this.deps = deps;
  }

  private taskKey(projectId: string, slug: string): string {
    return `${projectId}/${slug}`;
  }

  public getProgressCard(
    projectId: string,
    slug: string,
  ): ThreadProgressCardController | undefined {
    return this.progressCards.get(this.taskKey(projectId, slug));
  }

  public buildProgressCardMeta(
    projectId: string,
    task: WorkflowState,
  ): Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>> {
    let coderSummary: string | undefined;
    try {
      const effective = this.deps.store.resolveEffectiveConfig(projectId, task.slug);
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
      ...(task.blockedFromStage ? { blockedFromStage: task.blockedFromStage } : {}),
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
    return {
      projectId,
      taskSlug: task.slug,
      ...(task.title ? { title: task.title } : {}),
      requesterId: task.requesterId,
      stage: task.stage,
      ...this.buildProgressCardMeta(projectId, task),
      pendingAbandonConfirm: false,
      ...(task.stage === 'abandoned' ? { currentAction: 'Worktree deleted' } : {}),
    };
  }

  private createProgressCardController(
    projectId: string,
    task: WorkflowState,
    anchor: string,
    persistedMessageId?: string,
    initialChecklist?: ThreadProgressCardState['checklist'],
  ): ThreadProgressCardController {
    const controller = new ThreadProgressCardController({
      client: this.deps.getClient(projectId),
      initialState: {
        projectId,
        taskSlug: task.slug,
        ...(task.title ? { title: task.title } : {}),
        requesterId: task.requesterId,
        stage: task.stage,
        ...this.buildProgressCardMeta(projectId, task),
        ...(initialChecklist && initialChecklist.length > 0
          ? { checklist: initialChecklist }
          : {}),
      },
      replyToMessageId: anchor,
      ...(task.progressCardId?.trim() ? { initialCardId: task.progressCardId.trim() } : {}),
      ...(persistedMessageId ? { initialMessageId: persistedMessageId } : {}),
      getMaintainers: () => this.deps.store.readProjectConfig(projectId).maintainers,
      getProjectMembers: () => {
        const cfg = this.deps.store.readProjectConfig(projectId);
        return [...cfg.maintainers, ...cfg.members];
      },
      isAuthorizedMember: (openId) =>
        this.deps.isProjectMemberOrMaintainer(projectId, openId),
      onAbandonAndClose: ({ operatorId }) => {
        this.deps.onAbandonRequested(projectId, task.slug, operatorId);
      },
      onRetry: ({ operatorId, guidanceText }) => {
        this.deps.onRetryRequested(projectId, task.slug, operatorId, guidanceText);
      },
      ...(this.deps.progressHeartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: this.deps.progressHeartbeatIntervalMs }
        : {}),
      now: () => this.deps.now().getTime(),
    });
    this.progressCards.set(this.taskKey(projectId, task.slug), controller);
    return controller;
  }

  public rehydrateProgressCard(
    projectId: string,
    task: WorkflowState,
  ): ThreadProgressCardController {
    const existing = this.progressCards.get(this.taskKey(projectId, task.slug));
    if (existing) {
      return existing;
    }
    const anchor = this.deps.resolveThreadReplyAnchor(projectId, task);
    const existingMessageId =
      task.progressMessageId?.trim() || task.progressCardMessageId?.trim();
    return this.createProgressCardController(projectId, task, anchor, existingMessageId);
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
    const task = this.deps.store.readWorkflowState(projectId, slug);
    const persistedMessageId =
      task.progressMessageId?.trim() || task.progressCardMessageId?.trim();
    const anchor = this.deps.getThreadAnchor(projectId, slug) ?? persistedMessageId;
    if (!anchor) {
      this.deps.logger.warn('No thread anchor registered for progress card', {
        projectId,
        slug,
      });
      return undefined;
    }
    const diskChecklist = isActiveChangeStage(task.stage)
      ? await this.readWorktreeTasksChecklist(projectId, slug)
      : [];
    if (diskChecklist.length > 0) {
      this.lastTasksChecklistSignature.set(
        key,
        this.buildChecklistSignature(diskChecklist),
      );
    }
    const controller = this.createProgressCardController(
      projectId,
      task,
      anchor,
      persistedMessageId,
      diskChecklist,
    );
    const started = await controller.ensureStarted();
    this.syncTasksPollingForStage(projectId, slug, task.stage);
    if (
      (started.cardId && task.progressCardId !== started.cardId) ||
      (started.messageId &&
        (task.progressMessageId !== started.messageId ||
          task.progressCardMessageId !== started.messageId))
    ) {
      this.deps.store.updateWorkflowState(projectId, slug, (current) => ({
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
    if (started.messageId?.trim()) {
      this.recordProgressCardQuoteSummary(projectId, started.messageId.trim(), controller.getState());
    }
    return controller;
  }

  private recordProgressCardQuoteSummary(
    projectId: string,
    messageId: string,
    state: Readonly<ThreadProgressCardState>,
  ): void {
    try {
      this.deps.store.recordProjectBotCardSummary(projectId, messageId, {
        markdown: formatProgressCardQuoteSummary(state),
        senderName: this.deps.getBotName?.()?.trim() || 'SpecOvO',
        kind: 'progress_card',
      });
    } catch {
      // Best-effort quote index write must never disrupt progress card lifecycle.
    }
  }

  public async handleProgressCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
    const taskSlug = typeof value.taskSlug === 'string' ? value.taskSlug.trim() : '';
    let controller =
      projectId && taskSlug
        ? this.progressCards.get(this.taskKey(projectId, taskSlug))
        : undefined;
    if (!controller && projectId && taskSlug) {
      const task = this.deps.store.getWorkflowState(projectId, taskSlug);
      if (task) {
        if (!isActiveChangeStage(task.stage)) {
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
      return {
        toast: { type: 'warning', content: 'This progress card is no longer active.' },
      };
    }
    return controller.handleCardAction(event);
  }

  public async bestEffortUnpinMessage(
    projectId: string,
    messageId?: string,
  ): Promise<void> {
    const cleanId = messageId?.trim();
    if (!cleanId) {
      return;
    }
    try {
      await tryUnpinMessage(this.deps.getClient(projectId), cleanId);
    } catch {
      // Optional best-effort unpin: swallow missing-scope / already-unpinned errors gracefully.
    }
  }

  public async readWorktreeTasksChecklist(projectId: string, slug: string) {
    try {
      const worktreePath = this.deps.worktreeManager.getWorktreePath(projectId, slug);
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

  public async syncTasksChecklistFromDisk(
    projectId: string,
    slug: string,
  ): Promise<boolean> {
    const key = this.taskKey(projectId, slug);
    const task = this.deps.store.getWorkflowState(projectId, slug);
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
      this.deps.progressHeartbeatIntervalMs ?? this.deps.heartbeatIntervalMs ?? 15_000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void this.syncTasksChecklistFromDisk(projectId, slug).catch((error: unknown) => {
        this.deps.logger.warn('Automatic tasks.md checklist poll failed', {
          projectId,
          slug,
          error: errorMessage(error),
        });
      });
    }, intervalMs);
    timer.unref?.();
    this.tasksPollTimers.set(key, timer);
  }

  public stopTasksPolling(projectId: string, slug: string): void {
    const key = this.taskKey(projectId, slug);
    const timer = this.tasksPollTimers.get(key);
    if (timer) {
      clearInterval(timer);
      this.tasksPollTimers.delete(key);
    }
    this.lastTasksChecklistSignature.delete(key);
  }

  public async updateProgressCard(
    projectId: string,
    slug: string,
    patch: Partial<Omit<ThreadProgressCardState, 'projectId' | 'taskSlug' | 'requesterId'>>,
  ): Promise<void> {
    try {
      const task = this.deps.store.getWorkflowState(projectId, slug);
      const effectiveStage = patch.stage ?? task?.stage;
      let resolvedChecklist = patch.checklist;
      if (
        resolvedChecklist === undefined &&
        effectiveStage &&
        isActiveChangeStage(effectiveStage)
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
      if (card) {
        const msgId =
          card.getMessageId()?.trim() ||
          task?.progressMessageId?.trim() ||
          task?.progressCardMessageId?.trim();
        if (msgId) {
          this.recordProgressCardQuoteSummary(projectId, msgId, card.getState());
        }
      }
      if (effectiveStage) {
        this.syncTasksPollingForStage(projectId, slug, effectiveStage);
      }
    } catch (error) {
      this.deps.logger.warn('Progress card update failed', {
        projectId,
        slug,
        error: errorMessage(error),
      });
    }
  }

  public stopHeartbeat(projectId: string, slug: string): void {
    this.progressCards.get(this.taskKey(projectId, slug))?.stopHeartbeat();
  }

  /**
   * Stops polling and heartbeat, unpins the Workflow Card in-thread, disposes the controller,
   * and prunes the in-memory `progressCards` entry on terminal closeout.
   */
  public async unpinAndPruneTerminalCard(
    projectId: string,
    slug: string,
    fallbackMessageId?: string,
  ): Promise<void> {
    this.stopTasksPolling(projectId, slug);
    const key = this.taskKey(projectId, slug);
    const progressCard = this.progressCards.get(key);
    if (progressCard) {
      progressCard.stopHeartbeat();
      await progressCard.tryUnpinMessage();
      progressCard.dispose();
      this.progressCards.delete(key);
      return;
    }
    await this.bestEffortUnpinMessage(projectId, fallbackMessageId);
  }

  public pruneCard(projectId: string, slug: string): void {
    this.stopTasksPolling(projectId, slug);
    const key = this.taskKey(projectId, slug);
    const existing = this.progressCards.get(key);
    if (existing) {
      existing.dispose();
      this.progressCards.delete(key);
    }
  }

  public disposeAll(): void {
    for (const timer of this.tasksPollTimers.values()) {
      clearInterval(timer);
    }
    this.tasksPollTimers.clear();
    this.lastTasksChecklistSignature.clear();
    for (const card of this.progressCards.values()) {
      card.dispose();
    }
    this.progressCards.clear();
  }
}

import type { ThreadOrchestratorManager } from '../agents/index.js';
import {
  KeyedAsyncMutex,
  getRefSha,
  getSymbolicHeadBranch,
  isGitRepository,
  resolveSpecTreeRoot,
  runGit,
  type SingleRepoMerger,
  type SingleWorktreeManager,
} from '../execution/index.js';
import {
  buildMergedDeliveryCard,
  parseTasksMarkdownChecklist,
} from '../feishu/cards/index.js';
import type { SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type { FeishuSdkClient } from '../feishu/types.js';
import {
  assertSafeIdentifier,
  isActiveChangeStage,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowStage,
  type WorkflowState,
} from '../storage/index.js';
import type { ApprovalLifecycleManager } from './approval-lifecycle.js';
import {
  detectArchivedChangeFolderName,
  listChangedLivingSpecPaths,
  readWorkflowTasksMarkdown,
} from './change-package.js';
import { WorkflowError } from './errors.js';
import type { HerdrLifecycleManager } from './herdr-lifecycle.js';
import type { ProgressCardLifecycleManager } from './progress-lifecycle.js';
import type { ThreadStreamingCardRegistry } from './thread-messaging.js';
import type { WorkflowTurnDispatcher } from './turn-dispatcher.js';
import type {
  PairedRevertRequest,
  PairedRevertResult,
  WorkflowLogger,
} from './types.js';

export interface CloseoutLifecycleDeps {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly merger: SingleRepoMerger;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly streamingCards: ThreadStreamingCardRegistry;
  readonly approvalLifecycle: ApprovalLifecycleManager;
  readonly progressLifecycle: ProgressCardLifecycleManager;
  readonly herdrLifecycle: HerdrLifecycleManager;
  readonly turnDispatcher: WorkflowTurnDispatcher;
  readonly getClient: (projectId: string) => FeishuSdkClient;
  readonly getMirror: (projectId: string) => SpecCloudDocsMirror;
  readonly getBotName?: () => string | undefined;
  readonly resolveDocUrl: (projectId: string, token: string) => string;
  readonly resolveName: (projectId: string, openId: string) => Promise<string>;
  readonly resolveThreadReplyAnchor: (projectId: string, task: WorkflowState) => string;
  readonly isProjectMemberOrMaintainer: (projectId: string, openId: string) => boolean;
  readonly syncTaskOutbound: (projectId: string, slug: string) => Promise<void>;
  readonly pruneTerminalAnchors: (projectId: string, slug: string, threadId: string) => void;
  readonly enqueueTaskJob: <T>(
    projectId: string,
    slug: string,
    label: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  readonly track: <T>(promise: Promise<T>) => Promise<T>;
  readonly recordFailure: (
    projectId: string,
    slug: string,
    job: string,
    error: unknown,
  ) => void;
  readonly now: () => Date;
  readonly logger: WorkflowLogger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns terminal workflow closeout (`finishWorkflow` + main-group `Merged` Delivery Card broadcast),
 * non-terminal workflow abandonment (`abandonTaskInternal`), blocked-workflow retry (`retryTaskInternal`),
 * and 2-step `git revert` (`revertMergedTask`), pruning per-workflow maps on terminal transitions.
 */
export class CloseoutLifecycleManager {
  private readonly deps: CloseoutLifecycleDeps;
  private readonly projectMergeMutex: KeyedAsyncMutex;

  public constructor(deps: CloseoutLifecycleDeps) {
    this.deps = deps;
    this.projectMergeMutex = deps.merger.projectMutex ?? new KeyedAsyncMutex();
  }

  private assertAuthorizedProjectMember(
    project: ProjectConfig,
    operatorId: string,
    slug: string,
  ): void {
    const trimmed = operatorId.trim();
    if (!trimmed || !this.deps.isProjectMemberOrMaintainer(project.name, trimmed)) {
      throw new WorkflowError(
        'UNAUTHORIZED_OPERATOR',
        `Operator "${operatorId}" is not a member of project "${project.name}" for workflow "${slug}".`,
      );
    }
  }

  private async isWorkflowLandedOnTarget(params: {
    readonly repoPath: string;
    readonly slug: string;
    readonly workflowTipSha: string;
    readonly targetCheckSha: string;
  }): Promise<boolean> {
    const { repoPath, slug, workflowTipSha, targetCheckSha } = params;
    if (workflowTipSha === targetCheckSha) {
      return true;
    }

    // 1. Standard `--no-ff` merge commit or fast-forward ancestry.
    const ancRes = await runGit(
      repoPath,
      ['merge-base', '--is-ancestor', workflowTipSha, targetCheckSha],
      { allowFailure: true },
    );
    if (ancRes.exitCode === 0) {
      return true;
    }

    // 2. Rebase / cherry-pick equivalence (`git cherry <target> <tip>` has zero `+` unapplied commits).
    const cherryRes = await runGit(
      repoPath,
      ['cherry', targetCheckSha, workflowTipSha],
      { allowFailure: true },
    );
    if (cherryRes.exitCode === 0) {
      const lines = cherryRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length > 0 && !lines.some((line) => line.startsWith('+'))) {
        return true;
      }
    }

    // 3. `--squash` merge equivalence: matching root tree SHA or archived `spec/changes/archive/*-<slug>` on target.
    const [tipTreeRes, targetTreeRes] = await Promise.all([
      runGit(repoPath, ['rev-parse', `${workflowTipSha}^{tree}`], { allowFailure: true }),
      runGit(repoPath, ['rev-parse', `${targetCheckSha}^{tree}`], { allowFailure: true }),
    ]);
    if (
      tipTreeRes.exitCode === 0 &&
      targetTreeRes.exitCode === 0 &&
      tipTreeRes.stdout.trim().length > 0 &&
      tipTreeRes.stdout.trim() === targetTreeRes.stdout.trim()
    ) {
      return true;
    }

    const archiveTree = await runGit(
      repoPath,
      ['ls-tree', '--name-only', `${targetCheckSha}:spec/changes/archive`],
      { allowFailure: true },
    );
    if (archiveTree.exitCode === 0 && archiveTree.stdout) {
      const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const datedArchivePattern = new RegExp(
        `^\\d{4}-\\d{2}-\\d{2}-${escapedSlug}(?:-\\d+)?$`,
      );
      const hasArchivedChange = archiveTree.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .some((name) => name === slug || datedArchivePattern.test(name));
      if (hasArchivedChange) {
        return true;
      }
    }

    return false;
  }

  private async resolveLandedWorkflowCommitSha(params: {
    readonly repoPath: string;
    readonly workflowTipSha: string;
    readonly targetCheckSha: string;
  }): Promise<string> {
    const { repoPath, workflowTipSha, targetCheckSha } = params;
    if (workflowTipSha === targetCheckSha) {
      return workflowTipSha;
    }

    const mergesRes = await runGit(
      repoPath,
      [
        'rev-list',
        '--ancestry-path',
        '--merges',
        '--reverse',
        `${workflowTipSha}..${targetCheckSha}`,
      ],
      { allowFailure: true },
    );
    if (mergesRes.exitCode === 0) {
      const oldestMerge = mergesRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (oldestMerge) {
        return oldestMerge;
      }
    }

    const ancRes = await runGit(
      repoPath,
      ['merge-base', '--is-ancestor', workflowTipSha, targetCheckSha],
      { allowFailure: true },
    );
    if (ancRes.exitCode === 0) {
      return workflowTipSha;
    }

    return targetCheckSha;
  }

  public async finishWorkflow(input: {
    projectId: string;
    slug: string;
    operatorId: string;
    targetBranch?: string;
    commitSha?: string;
    noMerge?: boolean;
    allowGlobalAdmin?: boolean;
  }): Promise<WorkflowState> {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.slug, 'slug');

    return this.deps.enqueueTaskJob(input.projectId, input.slug, 'finish', () =>
      this.projectMergeMutex.runExclusive(input.projectId, async () => {
      const project = this.deps.store.readProjectConfig(input.projectId);
      const task = this.deps.store.readWorkflowState(project.name, input.slug);

      if (input.allowGlobalAdmin) {
        if (!input.operatorId.trim()) {
          throw new WorkflowError(
            'UNAUTHORIZED_OPERATOR',
            `Operator "${input.operatorId}" is not authorized to finish "${task.slug}".`,
          );
        }
      } else {
        this.assertAuthorizedProjectMember(project, input.operatorId, input.slug);
      }

      const isNoMerge = input.noMerge === true;
      if (isNoMerge) {
        if (!isActiveChangeStage(task.stage)) {
          throw new WorkflowError(
            'INVALID_STAGE',
            `Workflow "${input.slug}" is already "${task.stage}" and cannot be finished with --no-merge.`,
          );
        }
      } else if (!isActiveChangeStage(task.stage) && task.stage !== 'finished') {
        throw new WorkflowError(
          'INVALID_STAGE',
          `Workflow "${input.slug}" is already "${task.stage}" and cannot be finished again.`,
        );
      }

      const worktreePath = this.deps.worktreeManager.getWorktreePath(
        project.name,
        input.slug,
      );
      const workflowBranch =
        task.branch?.trim() || this.deps.worktreeManager.getBranchName(input.slug);
      const hasLiveWorktree = await isGitRepository(worktreePath);

      if (hasLiveWorktree) {
        const wtStatus = await runGit(worktreePath, ['status', '--porcelain'], {
          allowFailure: true,
        });
        if (wtStatus.exitCode === 0 && wtStatus.stdout.trim().length > 0) {
          throw new WorkflowError(
            'INVALID_STAGE',
            `Worktree for workflow "${input.slug}" has uncommitted changes. Commit your changes inside the worktree first (or run "specovo-bot finish --abandon" to discard them).`,
          );
        }
      }

      const tasksMdInfo = await readWorkflowTasksMarkdown(
        project.repoPath,
        worktreePath,
        input.slug,
      );
      const hadTasksMd = tasksMdInfo.found;
      const checklist = tasksMdInfo.content
        ? parseTasksMarkdownChecklist(tasksMdInfo.content)
        : [];
      const isZeroCode = checklist.length === 0 && !hadTasksMd;

      const workflowTipSha =
        (hasLiveWorktree ? await getRefSha(worktreePath, 'HEAD') : null) ||
        (await getRefSha(project.repoPath, `refs/heads/${workflowBranch}`)) ||
        task.codeCommitSha?.trim() ||
        undefined;

      if (isNoMerge) {
        this.deps.progressLifecycle.stopTasksPolling(project.name, input.slug);
        await this.deps.orchestrator.stopWorkflowSubagents(project.name, task.threadId);
        await this.deps.herdrLifecycle.stopTaskHerdrController(
          project.name,
          input.slug,
          task.threadId,
        );

        await this.deps.worktreeManager.teardownWorktree({
          project,
          slug: input.slug,
          deleteBranch: false,
          preserveBranch: true,
        });

        await this.deps.orchestrator.detachWorkflowFromThread(
          project.name,
          task.threadId,
          input.slug,
        );
        await this.deps.approvalLifecycle.lockOpenApprovalCards(
          project.name,
          input.slug,
          'Closed — workflow finished',
          { previousTask: task },
        );
        this.deps.approvalLifecycle.dropApprovalSessions(project.name, input.slug, {
          pruneRoundHistory: true,
        });

        const nowIso = this.deps.now().toISOString();
        const finishedTask = this.deps.store.updateWorkflowState(
          project.name,
          input.slug,
          (current) => ({
            ...current,
            stage: 'finished',
            branch: workflowBranch,
            ...(workflowTipSha ? { codeCommitSha: workflowTipSha } : {}),
            updatedAt: nowIso,
          }),
        );

        try {
          await this.deps.progressLifecycle.updateProgressCard(project.name, input.slug, {
            stage: 'finished',
            branch: workflowBranch,
            ...(workflowTipSha ? { codeCommitSha: workflowTipSha } : {}),
            currentAction: undefined,
            reworkRound: undefined,
            pendingAbandonConfirm: false,
            ...(checklist.length > 0 ? { checklist } : {}),
            ...(isZeroCode ? { isZeroCode: true } : {}),
          });
        } catch (err) {
          this.deps.logger.warn('Progress card update failed during finishWorkflow (--no-merge)', {
            projectId: project.name,
            slug: input.slug,
            error: errorMessage(err),
          });
        }

        await this.deps.progressLifecycle.unpinAndPruneTerminalCard(
          project.name,
          input.slug,
          finishedTask.progressMessageId?.trim() || finishedTask.progressCardMessageId?.trim(),
        );
        this.deps.pruneTerminalAnchors(project.name, input.slug, finishedTask.threadId);

        await this.deps.syncTaskOutbound(project.name, input.slug);
        await this.postMergedDeliveryBroadcast({
          project,
          task: finishedTask,
          mode: 'finished',
          branch: workflowBranch,
          ...(workflowTipSha ? { codeCommitSha: workflowTipSha } : {}),
        });

        return finishedTask;
      }

      const resolvedTargetBranch =
        input.targetBranch?.trim() ||
        task.codeTargetBranch?.trim() ||
        (await getSymbolicHeadBranch(project.repoPath)) ||
        undefined;

      const explicitCommitSha = input.commitSha?.trim()
        ? await getRefSha(project.repoPath, input.commitSha.trim())
        : null;
      if (input.commitSha?.trim() && !explicitCommitSha) {
        throw new WorkflowError(
          'INVALID_STAGE',
          `Commit "${input.commitSha.trim()}" was not found in project "${project.name}".`,
        );
      }

      const targetBranchHeadSha = resolvedTargetBranch
        ? await getRefSha(project.repoPath, `refs/heads/${resolvedTargetBranch}`)
        : null;
      if (input.targetBranch?.trim() && !targetBranchHeadSha) {
        throw new WorkflowError(
          'INVALID_STAGE',
          `Target branch "${input.targetBranch.trim()}" does not exist in project "${project.name}". Merge "${workflowBranch}" onto "${input.targetBranch.trim()}" first, or pass --no-merge to close out while preserving "${workflowBranch}".`,
        );
      }

      const fallbackHeadSha =
        explicitCommitSha ||
        targetBranchHeadSha ||
        (await getRefSha(project.repoPath, 'HEAD')) ||
        undefined;

      const targetCheckSha = targetBranchHeadSha || fallbackHeadSha;
      if (
        task.codeBaseSha?.trim() &&
        workflowTipSha &&
        workflowTipSha === task.codeBaseSha.trim() &&
        (task.stage === 'finished' ||
          (targetCheckSha !== undefined && targetCheckSha !== workflowTipSha))
      ) {
        throw new WorkflowError(
          'INVALID_STAGE',
          `Branch "${workflowBranch}" has no new commits beyond base ${workflowTipSha.slice(0, 7)}. Commit your changes and merge "${workflowBranch}" first, or run "specovo-bot finish --no-merge" / "specovo-bot finish --abandon".`,
        );
      }

      let resolvedCommitSha = explicitCommitSha || fallbackHeadSha;
      if (
        (await isGitRepository(project.repoPath)) &&
        workflowTipSha &&
        targetCheckSha
      ) {
        const landed = await this.isWorkflowLandedOnTarget({
          repoPath: project.repoPath,
          slug: input.slug,
          workflowTipSha,
          targetCheckSha,
        });
        if (!landed) {
          const targetLabel = resolvedTargetBranch ?? targetCheckSha.slice(0, 7);
          const branchFlagHint = resolvedTargetBranch ? ` --branch ${resolvedTargetBranch}` : '';
          throw new WorkflowError(
            'INVALID_STAGE',
            `Branch "${workflowBranch}" (${workflowTipSha.slice(0, 7)}) has not been merged into "${targetLabel}" yet. Merge "${workflowBranch}" into "${targetLabel}" first and re-run "specovo-bot finish${branchFlagHint}", or pass "--no-merge" to close out while preserving "${workflowBranch}".`,
          );
        }
        if (!explicitCommitSha) {
          resolvedCommitSha = await this.resolveLandedWorkflowCommitSha({
            repoPath: project.repoPath,
            workflowTipSha,
            targetCheckSha,
          });
        }
      }

      let specDocUrl: string | undefined;
      try {
        const { specRootPath: specRoot } = await resolveSpecTreeRoot(project.repoPath);
        const archivedFolderName = await detectArchivedChangeFolderName(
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
        const mirror = this.deps.getMirror(project.name);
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
        this.deps.recordFailure(project.name, input.slug, 'cloud-docs-archive', error);
      }

      this.deps.progressLifecycle.stopTasksPolling(project.name, input.slug);
      await this.deps.orchestrator.stopWorkflowSubagents(project.name, task.threadId);
      await this.deps.herdrLifecycle.stopTaskHerdrController(
        project.name,
        input.slug,
        task.threadId,
      );

      await this.deps.worktreeManager.teardownWorktree({
        project,
        slug: input.slug,
        deleteBranch: true,
        preserveBranch: !resolvedTargetBranch,
      });

      await this.deps.orchestrator.detachWorkflowFromThread(
        project.name,
        task.threadId,
        input.slug,
      );
      await this.deps.approvalLifecycle.lockOpenApprovalCards(
        project.name,
        input.slug,
        'Closed — workflow merged',
        { previousTask: task },
      );
      this.deps.approvalLifecycle.dropApprovalSessions(project.name, input.slug, {
        pruneRoundHistory: true,
      });

      const nowIso = this.deps.now().toISOString();
      const mergedTask = this.deps.store.updateWorkflowState(
        project.name,
        input.slug,
        (current) => ({
          ...current,
          stage: 'merged',
          ...(resolvedTargetBranch ? { codeTargetBranch: resolvedTargetBranch } : {}),
          ...(resolvedCommitSha ? { codeCommitSha: resolvedCommitSha } : {}),
          mergedAt: nowIso,
          updatedAt: nowIso,
        }),
      );

      try {
        await this.deps.progressLifecycle.updateProgressCard(project.name, input.slug, {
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
        this.deps.logger.warn('Progress card update failed during finishWorkflow', {
          projectId: project.name,
          slug: input.slug,
          error: errorMessage(err),
        });
      }

      await this.deps.progressLifecycle.unpinAndPruneTerminalCard(
        project.name,
        input.slug,
        mergedTask.progressMessageId?.trim() || mergedTask.progressCardMessageId?.trim(),
      );
      this.deps.pruneTerminalAnchors(project.name, input.slug, mergedTask.threadId);

      await this.deps.syncTaskOutbound(project.name, input.slug);
      await this.postMergedDeliveryBroadcast({
        project,
        task: mergedTask,
        ...(resolvedTargetBranch ? { targetBranch: resolvedTargetBranch } : {}),
        ...(resolvedCommitSha ? { codeCommitSha: resolvedCommitSha } : {}),
        ...(specDocUrl ? { specDocUrl } : {}),
      });

      return mergedTask;
      }),
    );
  }

  public async postMergedDeliveryBroadcast(params: {
    readonly project: ProjectConfig;
    readonly task: WorkflowState;
    readonly mode?: 'merged' | 'finished';
    readonly branch?: string;
    readonly targetBranch?: string;
    readonly codeCommitSha?: string;
    readonly specDocUrl?: string;
  }): Promise<void> {
    const { project, task } = params;
    const mode = params.mode ?? 'merged';
    const chatId = project.chatId?.trim();
    if (!chatId) {
      return;
    }
    try {
      const client = this.deps.getClient(project.name);
      const createCard = client?.cardkit?.v1?.card?.create;
      const createMessage = client?.im?.message?.create;
      if (typeof createCard !== 'function' || typeof createMessage !== 'function') {
        this.deps.logger.warn(
          'Skipping main-group Merged Delivery Card broadcast: Feishu client lacks cardkit/im.message.create',
          { projectId: project.name, slug: task.slug },
        );
        return;
      }

      const requesterLabel =
        task.requesterName?.trim() ||
        (await this.deps.resolveName(project.name, task.requesterId));

      const card = buildMergedDeliveryCard({
        slug: task.slug,
        mode,
        ...(task.title ? { title: task.title } : {}),
        ...(params.branch ? { branch: params.branch } : {}),
        ...(params.targetBranch ? { targetBranch: params.targetBranch } : {}),
        ...(params.codeCommitSha ? { codeCommitSha: params.codeCommitSha } : {}),
        ...(requesterLabel ? { requesterLabel } : {}),
        ...(params.specDocUrl ? { specDocUrl: params.specDocUrl } : {}),
      });

      const createRes = await createCard({
        data: {
          type: 'card_json',
          data: JSON.stringify(card),
        },
      });
      if (createRes?.code !== undefined && createRes.code !== 0) {
        this.deps.logger.warn('Failed to create main-group Merged Delivery Card', {
          projectId: project.name,
          slug: task.slug,
          code: createRes.code,
          msg: createRes.msg,
        });
        return;
      }
      const cardId = createRes?.data?.card_id?.trim();
      if (!cardId) {
        this.deps.logger.warn(
          'Main-group Merged Delivery Card creation returned no card_id',
          {
            projectId: project.name,
            slug: task.slug,
          },
        );
        return;
      }

      const sendRes = (await createMessage({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify({
            type: 'card',
            data: { card_id: cardId },
          }),
        },
      })) as { code?: number; msg?: string; data?: { message_id?: string } };
      if (sendRes?.code !== undefined && sendRes.code !== 0) {
        this.deps.logger.warn('Failed to send main-group Merged Delivery Card', {
          projectId: project.name,
          slug: task.slug,
          code: sendRes.code,
          msg: sendRes.msg,
        });
      } else {
        const broadcastMessageId = sendRes?.data?.message_id?.trim();
        if (broadcastMessageId) {
          const distinctTitle =
            task.title?.trim() && task.title.trim() !== task.slug
              ? task.title.trim()
              : '';
          const headingLabel = mode === 'finished' ? 'Finished' : 'Merged';
          const summaryLines: string[] = [
            `### ${headingLabel} · \`${task.slug}\`${distinctTitle ? ` — ${distinctTitle}` : ''}`,
          ];
          if (mode === 'finished' && params.branch) {
            summaryLines.push(`- Branch: \`${params.branch}\``);
          } else if (params.targetBranch) {
            summaryLines.push(`- Target branch: \`${params.targetBranch}\``);
          }
          if (params.codeCommitSha) {
            summaryLines.push(`- Commit: \`${params.codeCommitSha.slice(0, 7)}\``);
          }
          if (requesterLabel) {
            summaryLines.push(`- Requested by: ${requesterLabel}`);
          }
          try {
            this.deps.store.recordProjectBotCardSummary(project.name, broadcastMessageId, {
              markdown: summaryLines.join('\n'),
              senderName: this.deps.getBotName?.()?.trim() || 'SpecOvO',
              kind: 'merged_delivery',
            });
          } catch {
            // Best-effort quote index write must never affect closeout broadcast.
          }
        }
      }
    } catch (error) {
      this.deps.logger.warn('Main-group Merged Delivery Card broadcast failed', {
        projectId: project.name,
        slug: task.slug,
        error: errorMessage(error),
      });
    }
  }

  public async abandonTaskInternal(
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
    const project = this.deps.store.readProjectConfig(projectId);
    const task = this.deps.store.readWorkflowState(projectId, slug);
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
    if (!isActiveChangeStage(task.stage)) {
      throw new WorkflowError(
        'INVALID_STAGE',
        `Workflow "${slug}" cannot be abandoned from "${task.stage}".`,
      );
    }
    this.deps.progressLifecycle.stopTasksPolling(projectId, slug);
    await this.deps.orchestrator.stopWorkflowSubagents(projectId, task.threadId);
    await this.deps.herdrLifecycle.stopTaskHerdrController(
      projectId,
      slug,
      task.threadId,
    );
    if (!options?.callerThreadId || options.callerThreadId !== task.threadId) {
      this.deps.orchestrator.setThreadTurnEventObserver(
        projectId,
        task.threadId,
        undefined,
      );
      await this.deps.streamingCards.interruptThread(projectId, task.threadId);
    }
    await this.deps.worktreeManager.teardownWorktree({
      project,
      slug,
      deleteBranch: true,
    });
    await this.deps.orchestrator.detachWorkflowFromThread(
      projectId,
      task.threadId,
      slug,
    );
    await this.deps.approvalLifecycle.lockOpenApprovalCards(
      projectId,
      slug,
      'Closed — workflow abandoned',
      { previousTask: task },
    );
    this.deps.approvalLifecycle.dropApprovalSessions(projectId, slug, {
      pruneRoundHistory: true,
    });
    this.deps.store.updateWorkflowState(projectId, slug, (current) => ({
      ...current,
      stage: 'abandoned',
      updatedAt: this.deps.now().toISOString(),
    }));
    this.deps.progressLifecycle.stopHeartbeat(projectId, slug);

    const runOutboundEffects = async (): Promise<void> => {
      if (!options?.skipProgressCardUpdate) {
        try {
          await this.deps.progressLifecycle.updateProgressCard(projectId, slug, {
            stage: 'abandoned',
            pendingAbandonConfirm: false,
            currentAction: 'Worktree deleted',
            reworkRound: undefined,
          });
        } catch (err) {
          this.deps.logger.warn('Progress card update failed during abandonTaskInternal', {
            projectId,
            slug,
            error: errorMessage(err),
          });
        }
      }
      await this.deps.progressLifecycle.unpinAndPruneTerminalCard(
        projectId,
        slug,
        task.progressMessageId?.trim() || task.progressCardMessageId?.trim(),
      );
      this.deps.pruneTerminalAnchors(projectId, slug, task.threadId);
      await this.deps.syncTaskOutbound(projectId, slug);
    };

    if (options?.deferOutboundSync) {
      this.deps.track(
        runOutboundEffects().catch((err) => {
          this.deps.logger.warn('Deferred abandon outbound sync failed', {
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

  public async retryTaskInternal(
    projectId: string,
    slug: string,
    operatorId: string,
    guidanceText?: string,
  ): Promise<void> {
    const turnInput = await this.deps.enqueueTaskJob(
      projectId,
      slug,
      'retry',
      async () => {
        const project = this.deps.store.readProjectConfig(projectId);
        const task = this.deps.store.readWorkflowState(projectId, slug);
        const cleanGuidance = guidanceText?.trim();
        this.assertAuthorizedProjectMember(project, operatorId, task.slug);
        if (task.stage !== 'blocked') {
          throw new WorkflowError(
            'INVALID_STAGE',
            `Workflow "${slug}" is not blocked (stage "${task.stage}").`,
          );
        }
        const worktreePath = this.deps.worktreeManager.getWorktreePath(project.name, slug);
        const artifactsDirPath = this.deps.worktreeManager.getArtifactsPath(
          project.name,
          slug,
        );
        const isPostAcceptanceMergeRetry = task.approvalState.gate2?.status === 'approved';
        const fallbackNextStage: WorkflowStage = isPostAcceptanceMergeRetry
          ? 'merging'
          : task.approvalState.gate1?.status === 'approved'
            ? 'coding'
            : 'intake';
        const nextStage: WorkflowStage =
          task.blockedFromStage &&
          task.blockedFromStage !== 'blocked' &&
          isActiveChangeStage(task.blockedFromStage)
            ? task.blockedFromStage
            : fallbackNextStage;
        this.deps.store.updateWorkflowState(projectId, slug, (current) => {
          const next: WorkflowState = {
            ...current,
            stage: nextStage,
            updatedAt: this.deps.now().toISOString(),
          };
          delete next.blockedFromStage;
          return next;
        });
        await this.deps.progressLifecycle.updateProgressCard(projectId, slug, {
          stage: nextStage,
          blockedFromStage: undefined,
          errorSummary: undefined,
          currentAction:
            nextStage === 'merging' || isPostAcceptanceMergeRetry
              ? 'Retrying spec-sync via Orchestrator...'
              : cleanGuidance
                ? 'Retrying with supplemental thread guidance...'
                : 'Retrying workflow execution...',
        });
        await this.deps.syncTaskOutbound(projectId, slug);

        const updatedTask = this.deps.store.readWorkflowState(projectId, slug);
        const anchor = this.deps.resolveThreadReplyAnchor(project.name, updatedTask);
        const herdrController =
          nextStage === 'coding' ||
          nextStage === 'verifying' ||
          nextStage === 'outcome_review'
            ? await this.deps.herdrLifecycle.ensureTaskHerdrController(project, updatedTask)
            : undefined;

        const retryPrompt = [
          `[System Retry Triggered for workflow \`${slug}\`]`,
          ...(cleanGuidance ? [`Guidance: ${cleanGuidance}`] : []),
          nextStage === 'merging'
            ? 'Complete spec-sync and commit it on the worktree branch first, then ask the user in-thread for explicit confirmation before merging onto the target branch and calling `specovo-bot finish` (unless thread instructions or MEMORY.md already requested immediate merge).'
            : nextStage === 'coding'
              ? 'Resume implementation/verification in the existing worktree and submit the acceptance approval card when ready.'
              : 'Resume planning in the existing worktree and submit the plan approval card when ready.',
        ].join('\n');

        return {
          project,
          threadId: updatedTask.threadId,
          replyToMessageId: anchor,
          rootMessageId: anchor,
          senderId: operatorId,
          messageText: retryPrompt,
          origin: 'system' as const,
          initialStatus: 'Retrying workflow...',
          task: updatedTask,
          worktreePath,
          artifactsDirPath,
          ...(herdrController ? { herdrController } : {}),
          includeRoleOverrides: true,
        };
      },
    );

    await this.deps.turnDispatcher.dispatchBoundThreadTurn(turnInput);
  }

  public async revertMergedTask(
    request: PairedRevertRequest,
    options?: { deferOutboundSync?: boolean },
  ): Promise<PairedRevertResult> {
    const project = this.deps.store.readProjectConfig(request.projectId);
    if (!this.deps.isProjectMemberOrMaintainer(project.name, request.operatorId)) {
      return {
        ok: false,
        reason: `Permission denied: Operator "${request.operatorId}" is not a member of "${project.name}".`,
      };
    }
    const task = this.deps.store.getWorkflowState(request.projectId, request.taskSlug);
    if (!task) {
      return { ok: false, reason: `Workflow "${request.taskSlug}" was not found.` };
    }
    if (task.stage !== 'merged') {
      return {
        ok: false,
        reason: `Workflow "${request.taskSlug}" is in stage "${task.stage}" and cannot be reverted.`,
      };
    }
    const commitSha =
      task.codeCommitSha ?? request.codeCommitSha ?? request.specCommitSha;
    if (!commitSha) {
      return {
        ok: false,
        reason: `Workflow "${request.taskSlug}" has no recorded commit SHA to revert.`,
      };
    }
    try {
      const result = await this.deps.merger.revertMergedTask({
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
      this.deps.store.updateWorkflowState(
        request.projectId,
        request.taskSlug,
        (current) => ({
          ...current,
          stage: 'reverted',
          ...(result.codeRevertCommitSha
            ? { revertCodeCommitSha: result.codeRevertCommitSha }
            : {}),
          updatedAt: this.deps.now().toISOString(),
        }),
      );
      const runOutboundEffects = async (): Promise<void> => {
        await this.deps.progressLifecycle.updateProgressCard(
          request.projectId,
          request.taskSlug,
          {
            stage: 'reverted',
            currentAction: undefined,
          },
        );
        this.deps.progressLifecycle.pruneCard(request.projectId, request.taskSlug);
        this.deps.pruneTerminalAnchors(
          request.projectId,
          request.taskSlug,
          task.threadId,
        );
        await this.deps.syncTaskOutbound(request.projectId, request.taskSlug);
      };
      if (options?.deferOutboundSync) {
        this.deps.track(
          runOutboundEffects().catch((err) => {
            this.deps.logger.warn('Deferred revert outbound sync failed', {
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
}

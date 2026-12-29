import crypto from 'node:crypto';
import type { Models } from '@earendil-works/pi-ai';
import type { UserInput } from '@earendil-works/pi-durable';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import {
  ThreadOrchestratorManager,
  buildBlockedWorkflowTurnContextPrefix,
  getSharedNodeImageProcessor,
  prependTextToUserInput,
  userInputToPlainText,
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
import {
  assembleBoundGroupMultimodalInput,
  materializeQueuedThreadFileBlocks,
  mergePendingThreadFileItems,
  parseFeishuMessageContent,
  sealQueuedFilesReceipt,
  sendOrUpdateQueuedFilesReceipt,
  stageStandaloneThreadFileItems,
  type AttachmentSequenceCounter,
  type ParsedFeishuMessageContent,
} from '../feishu/gateway/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  ParsedFeishuAttachmentRef,
  RoutedOrchestratorTurn,
} from '../feishu/types.js';
import {
  RESERVED_WORKFLOW_SLUGS,
  isActiveChangeStage,
  type PendingThreadFileItem,
  type PendingThreadFilesLedger,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import type { BotControlServer } from './bot-control.js';
import { GateWorkflowEngine } from './gate-workflow.js';
import {
  extractThreadPrefixedRootMessageId,
  normalizeFeishuThreadContainerId,
  type AuxStreamingStopHandler,
  type ThreadAliasRegistrar,
} from './thread-messaging.js';
import type {
  ProjectDashboardPort,
  WorkflowLogger,
} from './types.js';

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
  readonly imageProcessor?: ImageProcessor;
  readonly getBotOpenId?: () => string | undefined;
  readonly getBotName?: () => string | undefined;
  readonly worktreeManager?: SingleWorktreeManager;
  readonly merger?: SingleRepoMerger;
  readonly sandbox?: BwrapSandbox;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly useHerdrSupervisor?: boolean;
  readonly herdrSessionName?: string;
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly auxStopHandler?: AuxStreamingStopHandler;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly idleHibernationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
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
  readonly orchestrator: ThreadOrchestratorManager;
  readonly gate: GateWorkflowEngine;
  readonly foldRegistry: StreamingReplyFoldRegistry;
  attachAuxStopHandler(handler: AuxStreamingStopHandler | undefined): void;
  handleRoutedTurn(turn: RoutedOrchestratorTurn): Promise<void>;
  recoverBoundThreadSessionTurn(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly replyToMessageId: string;
    readonly senderId: string;
    readonly senderName?: string;
    readonly wakePrompt: UserInput;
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
  const cleanThreadChars = extractAsciiAlnumTokens(threadId)
    .join('')
    .replace(/-/g, '')
    .slice(-8);
  const threadDigest =
    cleanThreadChars ||
    crypto
      .createHash('sha256')
      .update(threadId || promptText)
      .digest('hex')
      .slice(0, 8);
  const rawStem =
    tokens.length > 0 ? tokens.join('-').slice(0, 40).replace(/-+$/g, '') : '';
  const firstCode = rawStem.charCodeAt(0);
  const startsAlphaNum =
    rawStem.length > 0 &&
    ((firstCode >= 97 && firstCode <= 122) || (firstCode >= 48 && firstCode <= 57));
  const safeStem = startsAlphaNum ? rawStem : `req-${threadDigest}`;

  const isTakenOrReserved = (candidate: string): boolean =>
    RESERVED_WORKFLOW_SLUGS.has(candidate) || existingSlugs.has(candidate);

  if (!isTakenOrReserved(safeStem)) {
    return safeStem;
  }
  const withThread = `${safeStem}-${threadDigest}`;
  if (!isTakenOrReserved(withThread)) {
    return withThread;
  }
  let counter = 2;
  while (isTakenOrReserved(`${withThread}-${counter}`)) {
    counter += 1;
  }
  return `${withThread}-${counter}`;
}

function buildParsedContentForRoutedTurn(
  turn: RoutedOrchestratorTurn,
  botOpenId?: string,
): ParsedFeishuMessageContent {
  if (turn.segments !== undefined) {
    const attachments: ParsedFeishuAttachmentRef[] = [];
    for (const seg of turn.segments) {
      if (seg.kind === 'attachment') {
        attachments.push({
          sourceType: seg.sourceType,
          resourceKey: seg.resourceKey,
          ...(seg.originalName ? { originalName: seg.originalName } : {}),
        });
      }
    }
    return {
      rawText: turn.rawText,
      cleanText: turn.text,
      isBotMention: turn.isBotMention,
      segments: [...turn.segments],
      attachments,
    };
  }
  if (turn.rawContent !== undefined && turn.messageType) {
    return parseFeishuMessageContent(
      {
        messageType: turn.messageType,
        content: turn.rawContent,
      },
      botOpenId,
    );
  }
  const cleanText = turn.text;
  return {
    rawText: turn.rawText,
    cleanText,
    isBotMention: turn.isBotMention,
    segments: cleanText.length > 0 ? [{ kind: 'text', text: cleanText }] : [],
    attachments: [],
  };
}

function findActiveChangeByThread(
  tasks: readonly WorkflowState[],
  threadId: string,
): WorkflowState | undefined {
  return tasks.find((task) => task.threadId === threadId && isActiveChangeStage(task.stage));
}

/**
 * Assembles the SpecOvO single-worktree workflow stack (`ThreadOrchestratorManager`,
 * `GateWorkflowEngine`) over a shared `SpecovoStore`, `SingleWorktreeManager`,
 * `BwrapSandbox`, and `SingleRepoMerger`.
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
    ...(options.imageProcessor ? { imageProcessor: options.imageProcessor } : {}),
    ...(options.idleHibernationMs !== undefined
      ? { idleHibernationMs: options.idleHibernationMs }
      : {}),
    onTaskDevelopmentOverride: async ({
      projectId,
      threadId,
      changeSlug,
      coder,
      reviewer,
    }) => {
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
    getClient: options.getClient,
    ...(options.getBotName ? { getBotName: options.getBotName } : {}),
    ...(options.botControl ? { botControl: options.botControl } : {}),
    foldRegistry,
    ...(options.auxStopHandler ? { auxStopHandler: options.auxStopHandler } : {}),
    useHerdrSupervisor: effectiveUseHerdrSupervisor,
    ...(options.herdrSessionName ? { herdrSessionName: options.herdrSessionName } : {}),
    ...(options.dashboard ? { dashboard: options.dashboard } : {}),
    ...(options.getMirror ? { getMirror: options.getMirror } : {}),
    ...(options.resolveMemberName
      ? { resolveMemberName: options.resolveMemberName }
      : {}),
    ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
    ...(options.progressHeartbeatIntervalMs !== undefined
      ? { progressHeartbeatIntervalMs: options.progressHeartbeatIntervalMs }
      : {}),
    ...(options.cloudDocsDomainOrigin
      ? { cloudDocsDomainOrigin: options.cloudDocsDomainOrigin }
      : {}),
    now: nowFn,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  gateRef = gate;

  // Backfill `specovo-bot stage` and `specovo-bot finish --abandon` on `BotControlServer`
  // via typed `attachWorkflowHandlers` when left unset at construction time.
  options.botControl?.attachWorkflowHandlers(
    {
      setWorkflowStage: async (req) => {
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
      },
      abandonBoundWorkflow: async (req) => {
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
      },
    },
    { preserveExisting: true },
  );

  const pendingFileLocks = new Map<string, Promise<void>>();
  const withPendingFilesLock = async <T>(
    threadKey: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = pendingFileLocks.get(threadKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => current, () => current);
    pendingFileLocks.set(threadKey, chain);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (pendingFileLocks.get(threadKey) === chain) {
        pendingFileLocks.delete(threadKey);
      }
    }
  };

  const handleRoutedTurn = async (turn: RoutedOrchestratorTurn): Promise<void> => {
    const project = options.store.readProjectConfig(turn.projectId);
    const lazyIntake = options.lazyChangeIntake ?? Boolean(options.botControl);

    // `pi-durable` persisted request index (`submissionByRequest`) short-circuits replayed
    // `messageId`s BEFORE downloading attachments or opening a duplicate streaming reply card.
    if (
      turn.messageId?.trim() &&
      (await orchestrator.hasAdmittedThreadRequest(
        project,
        turn.threadId,
        turn.messageId,
      ))
    ) {
      return;
    }

    gate.registerThreadAnchorByThread(project.name, turn.threadId, turn.rootMessageId);
    const inboundCreateTimeMs =
      turn.createTimeMs ??
      (Number.isFinite(Date.parse(turn.timestamp))
        ? Date.parse(turn.timestamp)
        : nowFn().getTime());
    const normalizedContainer = normalizeFeishuThreadContainerId(turn.threadId);
    const inferredFeishuThreadId =
      turn.feishuThreadId ??
      (normalizedContainer.startsWith('omt_') || turn.threadId.startsWith('thread_')
        ? normalizedContainer
        : turn.rootMessageId);
    options.store.advanceThreadCursor(project.name, turn.threadId, {
      lastMessageId: turn.messageId,
      lastCreateTimeMs: inboundCreateTimeMs,
      chatId: turn.chatId,
      ...(inferredFeishuThreadId ? { feishuThreadId: inferredFeishuThreadId } : {}),
    });

    const botOpenId =
      options.getBotOpenId?.()?.trim() ||
      (options.store.hasFeishuConfig()
        ? options.store.readFeishuConfig().botOpenId?.trim()
        : undefined);
    const botName = options.getBotName?.()?.trim() || 'SpecOvO';
    const parsedTurnContent = buildParsedContentForRoutedTurn(turn, botOpenId);

    let task = findActiveChangeByThread(
      options.store.listWorkflows(project.name),
      turn.threadId,
    );

    const hasExplicitQuoteCandidate = Boolean(
      turn.parentMessageId?.trim() &&
        turn.parentMessageId.trim() !== turn.messageId.trim() &&
        (turn.isNewThread || turn.parentMessageId.trim() !== turn.rootMessageId.trim()),
    );
    const normalizedMsgType = turn.messageType?.trim().toLowerCase() ?? '';
    const isFileOnlyTurnType =
      normalizedMsgType === 'file' ||
      (normalizedMsgType === 'post' &&
        parsedTurnContent.attachments.length > 0 &&
        parsedTurnContent.attachments.every((att) => att.sourceType === 'file'));
    const isStandaloneActiveThreadFileTurn =
      !turn.isNewThread &&
      isFileOnlyTurnType &&
      parsedTurnContent.cleanText.trim().length === 0 &&
      !hasExplicitQuoteCandidate &&
      parsedTurnContent.attachments.length > 0;

    const pendingLockKey = `${project.name}::${turn.threadId}`;
    if (isStandaloneActiveThreadFileTurn) {
      await withPendingFilesLock(pendingLockKey, async () => {
        const { attachmentsDir } = options.store.ensureProjectArtifactsDirs(project.name);
        const stagedItems = await stageStandaloneThreadFileItems({
          client: options.getClient(project.name),
          attachmentsDir,
          sourceMessageId: turn.messageId,
          attachments: parsedTurnContent.attachments,
        });
        const existingLedger = options.store.readThreadPendingFiles(
          project.name,
          turn.threadId,
          (msg) => options.logger?.warn(msg),
        );
        const mergedItems = await mergePendingThreadFileItems(
          existingLedger?.items ?? [],
          stagedItems,
        );
        const receipt = await sendOrUpdateQueuedFilesReceipt({
          client: options.getClient(project.name),
          replyAnchorMessageId: turn.messageId,
          ...(existingLedger?.receiptMessageId
            ? { existingReceiptMessageId: existingLedger.receiptMessageId }
            : {}),
          ...(existingLedger?.receiptCardId
            ? { existingReceiptCardId: existingLedger.receiptCardId }
            : {}),
          ...(existingLedger?.receiptSequence !== undefined
            ? { existingReceiptSequence: existingLedger.receiptSequence }
            : {}),
          items: mergedItems,
        });
        if (receipt.receiptMessageId && receipt.receiptCardId) {
          options.store.recordProjectBotCardSummary(
            project.name,
            receipt.receiptMessageId,
            {
              markdown: receipt.markdown,
              senderName: botName,
              kind: 'queued-files-receipt',
            },
          );
        }
        options.store.writeThreadPendingFiles(project.name, turn.threadId, {
          ...(receipt.receiptMessageId
            ? { receiptMessageId: receipt.receiptMessageId }
            : {}),
          ...(receipt.receiptCardId
            ? { receiptCardId: receipt.receiptCardId }
            : {}),
          ...(receipt.receiptSequence !== undefined
            ? { receiptSequence: receipt.receiptSequence }
            : {}),
          items: mergedItems,
        });
      });
      return;
    }

    const consumedPendingLedger: PendingThreadFilesLedger | undefined =
      await withPendingFilesLock(pendingLockKey, async () => {
        const existingLedger = options.store.readThreadPendingFiles(
          project.name,
          turn.threadId,
          (msg) => options.logger?.warn(msg),
        );
        if (!existingLedger || existingLedger.items.length === 0) {
          return undefined;
        }
        return existingLedger;
      });
    const queuedPendingFiles: readonly PendingThreadFileItem[] =
      consumedPendingLedger?.items ?? [];

    const needsMultimodalAssembly =
      parsedTurnContent.attachments.length > 0 ||
      Boolean(turn.hasAttachments) ||
      hasExplicitQuoteCandidate;

    let assembledContent: UserInput = turn.text;
    let assembledPlainText = turn.text;
    if (queuedPendingFiles.length > 0 || needsMultimodalAssembly) {
      const { attachmentsDir } = options.store.ensureProjectArtifactsDirs(project.name);
      const imageProcessor =
        options.imageProcessor ?? (await getSharedNodeImageProcessor());
      const activeModel = orchestrator.resolveActiveOrchestratorModel(
        project,
        turn.threadId,
        task?.slug,
      );
      const counter: AttachmentSequenceCounter = { next: 1 };
      const queuedMaterialized =
        queuedPendingFiles.length > 0
          ? await materializeQueuedThreadFileBlocks({
              items: queuedPendingFiles,
              counter,
              ...(activeModel ? { model: activeModel } : {}),
              imageProcessor,
            })
          : undefined;

      if (needsMultimodalAssembly) {
        const assembled = await assembleBoundGroupMultimodalInput({
          client: options.getClient(project.name),
          attachmentsDir,
          messageId: turn.messageId,
          rootMessageId: turn.rootMessageId,
          ...(turn.parentMessageId ? { parentMessageId: turn.parentMessageId } : {}),
          isExistingThread: !turn.isNewThread,
          parsed: parsedTurnContent,
          ...(activeModel ? { model: activeModel } : {}),
          imageProcessor,
          lookupBotCardSummary: (msgId) =>
            options.store.getProjectBotCardSummary(project.name, msgId),
          ...(options.resolveMemberName
            ? {
                resolveMemberName: (openId: string) =>
                  options.resolveMemberName!(project.name, openId),
              }
            : {}),
          ...(botOpenId ? { botOpenId } : {}),
          botName,
          counterStart: counter.next,
        });
        if (queuedMaterialized) {
          const currentBlocks =
            typeof assembled.content === 'string'
              ? assembled.content.trim().length > 0
                ? [{ type: 'text' as const, text: assembled.content }]
                : []
              : [...assembled.content];
          assembledContent = [...queuedMaterialized.blocks, ...currentBlocks];
          assembledPlainText = [
            queuedMaterialized.plainTextSummary,
            assembled.plainTextSummary || turn.text,
          ]
            .filter((part) => part.trim().length > 0)
            .join('\n\n');
        } else {
          assembledContent = assembled.content;
          assembledPlainText = assembled.plainTextSummary || turn.text;
        }
      } else if (queuedMaterialized) {
        const currentTextBlocks =
          turn.text.trim().length > 0
            ? [{ type: 'text' as const, text: turn.text }]
            : [];
        assembledContent = [...queuedMaterialized.blocks, ...currentTextBlocks];
        assembledPlainText = [queuedMaterialized.plainTextSummary, turn.text]
          .filter((part) => part.trim().length > 0)
          .join('\n\n');
      }
    }

    if (!task && !lazyIntake) {
      const existingSlugs = new Set(options.store.listWorkflowSlugs(project.name));
      const summaryForSlug =
        turn.text.trim() || assembledPlainText.trim() || 'attachment';
      const slug = deriveTaskSlugFromPrompt(summaryForSlug, turn.threadId, existingSlugs);
      task = await gate.startWorkflowIntake({
        projectId: project.name,
        slug,
        threadId: turn.threadId,
        rootMessageId: turn.rootMessageId,
        requesterId: turn.senderId,
        ...(turn.senderName ? { requesterName: turn.senderName } : {}),
        title: summaryForSlug.slice(0, 100),
      });
    } else if (task) {
      gate.registerThreadAnchor(project.name, task.slug, turn.rootMessageId);
    }

    const wasBlockedBeforeTurn = task?.stage === 'blocked';
    let effectiveUserInput: UserInput = assembledContent;
    if (task && wasBlockedBeforeTurn) {
      const blockedErrorSummary = gate
        .getProgressCard(project.name, task.slug)
        ?.getState().errorSummary;
      const blockedPrefix = buildBlockedWorkflowTurnContextPrefix({
        workflowSlug: task.slug,
        ...(blockedErrorSummary ? { errorSummary: blockedErrorSummary } : {}),
      });
      effectiveUserInput = prependTextToUserInput(blockedPrefix, effectiveUserInput);
    }

    const effectiveMessageText =
      typeof effectiveUserInput === 'string'
        ? effectiveUserInput
        : userInputToPlainText(effectiveUserInput);

    if (consumedPendingLedger && consumedPendingLedger.items.length > 0) {
      const consumedKeys = new Set(
        consumedPendingLedger.items.map(
          (item) => `${item.sourceMessageId}:${item.resourceKey}`,
        ),
      );
      await withPendingFilesLock(pendingLockKey, async () => {
        const currentLedger = options.store.readThreadPendingFiles(
          project.name,
          turn.threadId,
          (msg) => options.logger?.warn(msg),
        );
        const remaining = (currentLedger?.items ?? []).filter(
          (item) => !consumedKeys.has(`${item.sourceMessageId}:${item.resourceKey}`),
        );
        if (remaining.length === 0) {
          options.store.clearThreadPendingFiles(project.name, turn.threadId);
        } else {
          options.store.writeThreadPendingFiles(project.name, turn.threadId, {
            ...(currentLedger?.receiptMessageId
              ? { receiptMessageId: currentLedger.receiptMessageId }
              : {}),
            ...(currentLedger?.receiptCardId
              ? { receiptCardId: currentLedger.receiptCardId }
              : {}),
            ...(currentLedger?.receiptSequence !== undefined
              ? { receiptSequence: currentLedger.receiptSequence }
              : {}),
            items: remaining,
          });
        }
      });
    }

    let result: Awaited<ReturnType<typeof gate.dispatchBoundThreadTurn>>;
    try {
      result = await gate.dispatchBoundThreadTurn({
        project,
        threadId: turn.threadId,
        chatId: turn.chatId,
        replyToMessageId: turn.messageId,
        rootMessageId: turn.rootMessageId,
        turnMessageId: turn.messageId,
        envMessageId: turn.messageId,
        senderId: turn.senderId,
        ...(turn.senderName ? { senderName: turn.senderName } : {}),
        messageText: effectiveMessageText,
        ...(typeof effectiveUserInput !== 'string'
          ? { messageContent: effectiveUserInput }
          : {}),
        origin: 'user',
        initialStatus: 'Analyzing request...',
        ...(task ? { task } : {}),
        ensureHerdrIfActive: true,
      });
    } catch (turnError) {
      if (consumedPendingLedger && consumedPendingLedger.items.length > 0) {
        const wasAdmitted = turn.messageId
          ? await orchestrator
              .hasAdmittedThreadRequest(project, turn.threadId, turn.messageId)
              .catch(() => false)
          : false;
        if (!wasAdmitted) {
          await withPendingFilesLock(pendingLockKey, async () => {
            const currentLedger = options.store.readThreadPendingFiles(
              project.name,
              turn.threadId,
              (msg) => options.logger?.warn(msg),
            );
            const restored = await mergePendingThreadFileItems(
              consumedPendingLedger.items,
              currentLedger?.items ?? [],
            );
            options.store.writeThreadPendingFiles(project.name, turn.threadId, {
              ...(currentLedger?.receiptMessageId ?? consumedPendingLedger.receiptMessageId
                ? {
                    receiptMessageId:
                      currentLedger?.receiptMessageId ??
                      consumedPendingLedger.receiptMessageId,
                  }
                : {}),
              ...(currentLedger?.receiptCardId ?? consumedPendingLedger.receiptCardId
                ? {
                    receiptCardId:
                      currentLedger?.receiptCardId ?? consumedPendingLedger.receiptCardId,
                  }
                : {}),
              ...((currentLedger?.receiptSequence ??
                consumedPendingLedger.receiptSequence) !== undefined
                ? {
                    receiptSequence:
                      currentLedger?.receiptSequence ??
                      consumedPendingLedger.receiptSequence,
                  }
                : {}),
              items: restored,
            });
          });
        }
      }
      throw turnError;
    }

    if (consumedPendingLedger?.receiptCardId) {
      await sealQueuedFilesReceipt({
        client: options.getClient(project.name),
        receiptCardId: consumedPendingLedger.receiptCardId,
        ...(consumedPendingLedger.receiptSequence !== undefined
          ? { receiptSequence: consumedPendingLedger.receiptSequence }
          : {}),
        items: consumedPendingLedger.items,
      }).then((sealedRes) => {
        if (sealedRes.sealed && consumedPendingLedger.receiptMessageId) {
          options.store.recordProjectBotCardSummary(
            project.name,
            consumedPendingLedger.receiptMessageId,
            {
              markdown: sealedRes.markdown,
              senderName: botName,
              kind: 'queued-files-receipt',
            },
          );
        }
      });
    }

    if (result.status === 'steered' || result.status === 'interrupted') {
      return;
    }

    // Re-check whether `specovo-bot start <workflow-slug>` promoted this thread during the turn.
    if (!task) {
      task = findActiveChangeByThread(
        options.store.listWorkflows(project.name),
        turn.threadId,
      );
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
    }
  };

  const recoverBoundThreadSessionTurn = async (input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly replyToMessageId: string;
    readonly senderId: string;
    readonly senderName?: string;
    readonly wakePrompt: UserInput;
    readonly initialStatus?: string;
  }): Promise<void> => {
    const project = options.store.readProjectConfig(input.projectId);
    const task = findActiveChangeByThread(
      options.store.listWorkflows(project.name),
      input.threadId,
    );
    const rootMessageId =
      extractThreadPrefixedRootMessageId(input.threadId) ??
      task?.progressCardMessageId ??
      input.replyToMessageId;
    gate.registerThreadAnchorByThread(project.name, input.threadId, rootMessageId);
    if (task) {
      gate.registerThreadAnchor(project.name, task.slug, rootMessageId);
    }

    const wakePromptText =
      typeof input.wakePrompt === 'string'
        ? input.wakePrompt
        : userInputToPlainText(input.wakePrompt);

    await gate.dispatchBoundThreadTurn({
      project,
      threadId: input.threadId,
      chatId: project.chatId,
      replyToMessageId: input.replyToMessageId,
      rootMessageId,
      // Do NOT pass `turnMessageId` (`pi-durable` `requestId`) on synthetic recovery wakes:
      // when `missedMessages` is empty (Variant B), `replyToMessageId` is the pre-crash user
      // `messageId` already admitted in `pi-durable`, which would otherwise collide and drop
      // `[System Recovery Notice]`.
      envMessageId: input.replyToMessageId,
      senderId: input.senderId,
      ...(input.senderName ? { senderName: input.senderName } : {}),
      messageText: wakePromptText,
      ...(typeof input.wakePrompt !== 'string'
        ? { messageContent: input.wakePrompt }
        : {}),
      origin: 'system',
      initialStatus: input.initialStatus ?? 'Recovering session...',
      ...(task ? { task } : {}),
      ensureHerdrIfActive: true,
      includeRoleOverrides: true,
    });
  };

  return {
    store: options.store,
    worktreeManager,
    merger,
    sandbox,
    bashExecutor,
    orchestrator,
    gate,
    foldRegistry,
    attachAuxStopHandler: (handler) => gate.attachAuxStopHandler(handler),
    handleRoutedTurn,
    recoverBoundThreadSessionTurn,
    handleCardAction: (event) => gate.handleCardAction(event),
    dispose: async () => {
      await gate.dispose();
      await orchestrator.closeAll();
    },
  };
}

import fs from 'node:fs';
import type { Models } from '@earendil-works/pi-ai';
import type { SandboxedBashExecutor } from '../agents/index.js';
import type {
  BwrapSandbox,
  SingleRepoMerger,
  SingleWorktreeManager,
} from '../execution/index.js';
import {
  ConfigPanelController,
  ProjectDashboardController,
  STREAMING_CARD_ACTIONS,
  defaultStreamingReplyFoldRegistry,
  handleStreamingReplyFoldAction,
  type ConfigProviderCatalog,
  type StreamingReplyFoldRegistry,
} from '../feishu/cards/index.js';
import {
  FeishuChatMemberNameCache,
  isFeishuOpenId,
  type SpecCloudDocsMirror,
} from '../feishu/docs/index.js';
import type { FeishuSdkClient } from '../feishu/types.js';
import {
  ensureGlobalLarkCliProfile,
  isActiveChangeStage,
  loadSpecovoDotEnv,
  type Config,
  type SpecovoStore,
} from '../storage/index.js';
import {
  BotControlServer,
  createSpecovoWorkflowRuntime,
  FeishuBotSessionManager,
  runStartupCrashAndOfflineRecovery,
  type ProjectDashboardPort,
  type SpecovoWorkflowRuntime,
  type WorkflowLogger,
} from '../workflow/index.js';
import type {
  DaemonContext,
  DaemonLogger,
  SpecovoWorkflowHandlers,
} from './daemon.js';
import { describeError } from './errors.js';
import {
  createConfiguredModels,
  syncConfiguredWorkflowModels,
} from './models-auth.js';

export interface DaemonWorkflowOptions {
  readonly models?: Models;
  readonly env?: NodeJS.ProcessEnv;
  readonly piAuthPath?: string | null;
  readonly dashboard?: ProjectDashboardPort;
  readonly configCatalog?: ConfigProviderCatalog;
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly lazyChangeIntake?: boolean;
  readonly worktreeManager?: SingleWorktreeManager;
  readonly merger?: SingleRepoMerger;
  readonly sandbox?: BwrapSandbox;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly useHerdrSupervisor?: boolean;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly idleHibernationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly cloudDocsDomainOrigin?: string;
  readonly now?: () => Date;
  readonly onRuntimeCreated?: (
    runtime: SpecovoWorkflowRuntime,
    ctx: DaemonContext,
  ) => void | Promise<void>;
}

function createWorkflowLoggerAdapter(logger: DaemonLogger): WorkflowLogger {
  const format = (message: string, details?: Record<string, unknown>): string => {
    if (!details || Object.keys(details).length === 0) {
      return message;
    }
    return `${message} ${JSON.stringify(details)}`;
  };
  return {
    info: (message, details) => logger.info(format(message, details)),
    warn: (message, details) => logger.warn(format(message, details)),
    error: (message, details) => logger.error(format(message, details)),
  };
}

function collectValidProjectOverrideConfigs(ctx: DaemonContext): Config[] {
  const overrides: Config[] = [];
  for (const projectId of ctx.store.listProjectIds()) {
    try {
      const override = ctx.store.readProjectOverrideConfig(projectId);
      if (override) {
        overrides.push(override);
      }
    } catch {
      // Invalid override configs are surfaced by doctor.
    }
  }
  return overrides;
}

function buildWorkflowConfigStatSignature(store: SpecovoStore): string {
  const parts: string[] = [];
  try {
    const stat = fs.statSync(store.paths.configPath);
    parts.push(`global:${stat.mtimeMs}:${stat.size}`);
  } catch {
    parts.push('global:absent');
  }
  for (const projectId of store.listProjectIds()) {
    const overridePath = store.paths.projectOverrideConfigPath(projectId);
    try {
      const stat = fs.statSync(overridePath);
      parts.push(`proj:${projectId}:${stat.mtimeMs}:${stat.size}`);
    } catch {
      // Project has no config.jsonc override.
    }
  }
  return parts.join('|');
}

/**
 * Builds the `SpecovoWorkflowHandlers` factory wiring `src/workflow`
 * (`createSpecovoWorkflowRuntime`: `GateWorkflowEngine`, `ThreadOrchestratorManager`,
 * `SingleWorktreeManager`, `BwrapSandbox`, `SingleRepoMerger`), `FeishuBotSessionManager`,
 * `BotControlServer`, TextFold zoom callbacks, and native Linear-grade CardKit 2.0 panels
 * (`ConfigPanelController`, `ProjectDashboardController`, `ProjectBoardDocSynchronizer`)
 * directly into `SpecovoDaemon`.
 */
export function createDaemonWorkflowHandlers(
  options: DaemonWorkflowOptions = {},
): (ctx: DaemonContext) => Promise<SpecovoWorkflowHandlers> {
  return async (ctx: DaemonContext): Promise<SpecovoWorkflowHandlers> => {
    const getClient = (projectId?: string): FeishuSdkClient => {
      const client = ctx.getProjectClient(projectId) ?? ctx.getProjectClient();
      if (!client) {
        throw new Error(
          `No active Feishu Bot client available${projectId ? ` for project "${projectId}"` : ''}`,
        );
      }
      return client;
    };

    const effectiveEnv =
      options.env !== undefined
        ? loadSpecovoDotEnv(ctx.store.paths.dotEnvPath, options.env)
        : ctx.store.getEffectiveEnv();

    try {
      if (ctx.store.hasFeishuConfig()) {
        const feishuConfig = ctx.store.readFeishuConfig();
        const secretVar = feishuConfig.appSecretEnvVar ?? 'FEISHU_APP_SECRET';
        const appSecret = effectiveEnv[secretVar]?.trim();
        await ensureGlobalLarkCliProfile({
          larkHomeDir: ctx.store.paths.larkHomeDir,
          appId: feishuConfig.appId,
          ...(appSecret ? { appSecret } : {}),
          ...(feishuConfig.domain ? { brand: feishuConfig.domain } : {}),
        });
      }
    } catch (error) {
      ctx.logger.warn(
        `Best-effort global lark-cli profile initialization skipped: ${describeError(error)}`,
      );
    }

    const ownedConfiguredModels = options.models
      ? undefined
      : createConfiguredModels({
          store: ctx.store,
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
        });
    const models = options.models ?? ownedConfiguredModels!;
    let lastSyncedConfigSignature: string | undefined = ownedConfiguredModels
      ? buildWorkflowConfigStatSignature(ctx.store)
      : undefined;

    const refreshConfiguredModels = (force = false): void => {
      if (!ownedConfiguredModels) {
        return;
      }
      const nextSignature = buildWorkflowConfigStatSignature(ctx.store);
      if (!force && nextSignature === lastSyncedConfigSignature) {
        return;
      }
      try {
        syncConfiguredWorkflowModels(
          ownedConfiguredModels,
          ctx.store.readGlobalConfig(),
          collectValidProjectOverrideConfigs(ctx),
        );
        lastSyncedConfigSignature = nextSignature;
      } catch (error) {
        ctx.logger.warn(
          `Failed to refresh workflow model overrides from config.jsonc: ${describeError(error)}`,
        );
      }
    };

    const foldRegistry: StreamingReplyFoldRegistry =
      options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
    let runtimeRef: SpecovoWorkflowRuntime | undefined;

    const resolveLivePanelEnv = (): NodeJS.ProcessEnv =>
      options.env !== undefined
        ? loadSpecovoDotEnv(ctx.store.paths.dotEnvPath, options.env)
        : ctx.store.getEffectiveEnv();

    const configPanel = new ConfigPanelController({
      store: ctx.store,
      getClient,
      ...(options.configCatalog ? { catalog: options.configCatalog } : {}),
      ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
      env: resolveLivePanelEnv,
      onConfigUpdated: () => {
        refreshConfiguredModels(true);
      },
    });

    const dashboardController = new ProjectDashboardController({
      store: ctx.store,
      getClient,
      getBotName: () => ctx.gateway.getBotName?.(),
      onBackgroundError: (projectId, error) => {
        ctx.logger.warn(
          `Background Project Config dispatch failed for "${projectId}": ${describeError(error)}`,
        );
      },
      onOpenProjectConfig: async (projectId, chatId, operatorId, replyToMessageId) => {
        const project = ctx.store.getProject(projectId);
        if (operatorId && chatId && project && chatId !== project.chatId) {
          await configPanel.sendProjectConfigCardDm(projectId, operatorId);
          return;
        }
        await configPanel.sendProjectConfigCardToGroup(
          projectId,
          replyToMessageId,
          operatorId,
        );
      },
      onAbandonTask: async (projectId, taskSlug, operatorId) => {
        if (!runtimeRef) {
          throw new Error('Workflow runtime is not ready yet.');
        }
        await runtimeRef.gate.abandonTask(projectId, taskSlug, operatorId, {
          deferOutboundSync: true,
        });
      },
      onPairedRevert: async (request) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        return runtimeRef.gate.revertMergedTask(request, {
          deferOutboundSync: true,
        });
      },
    });

    const startingWorkflowThreads = new Set<string>();
    const startingWorkflowSlugs = new Set<string>();
    const botControl = new BotControlServer({
      store: ctx.store,
      configPanel,
      dashboard: dashboardController,
      submitApprovalCard: async (input) => {
        if (!runtimeRef) {
          throw new Error('Workflow runtime is not ready yet.');
        }
        return runtimeRef.gate.submitApprovalCard(input);
      },
      bindUnboundGroupProject: async (input) => {
        if (!ctx.gateway.router?.bindUnboundGroupProject) {
          return {
            ok: false,
            reason: 'Project binding is unavailable on this gateway instance.',
          };
        }
        return ctx.gateway.router.bindUnboundGroupProject(input);
      },
      startBoundWorkflow: async (req) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        const threadLockKey = `${req.projectId}:${req.threadId}`;
        if (startingWorkflowThreads.has(threadLockKey)) {
          return {
            ok: false,
            reason:
              'A workflow change is already being initialized for this thread. Wait for it to finish before starting another.',
          };
        }
        const slugLockKey = `${req.projectId}:${req.slug}`;
        if (startingWorkflowSlugs.has(slugLockKey)) {
          return {
            ok: false,
            reason: `Workflow slug "${req.slug}" is already being initialized in project "${req.projectId}". Choose a different semantic slug.`,
          };
        }
        startingWorkflowThreads.add(threadLockKey);
        startingWorkflowSlugs.add(slugLockKey);
        try {
          const activeThreadChange = ctx.store
            .listValidWorkflows(req.projectId)
            .find((change) => change.threadId === req.threadId && isActiveChangeStage(change.stage));
          if (activeThreadChange) {
            return {
              ok: false,
              reason: `This thread already has an active workflow ("${activeThreadChange.slug}", stage: ${activeThreadChange.stage}). Continue that workflow here or start a new top-level thread for a separate workflow.`,
            };
          }
          const project = ctx.store.readProjectConfig(req.projectId);
          await runtimeRef.worktreeManager.assertWorkflowSlugAvailable({
            project,
            slug: req.slug,
            ...(req.baseRef ? { baseRef: req.baseRef } : {}),
          });
          const started = await runtimeRef.gate.startWorkflowIntake({
            projectId: req.projectId,
            slug: req.slug,
            threadId: req.threadId,
            rootMessageId: req.rootMessageId,
            requesterId: req.senderId,
            ...(req.baseRef ? { baseRef: req.baseRef } : {}),
          });
          const worktreePath = runtimeRef.worktreeManager.getWorktreePath(
            req.projectId,
            started.slug,
          );
          runtimeRef.orchestrator.promoteThreadToChange(
            req.projectId,
            req.threadId,
            started.slug,
            worktreePath,
          );
          return {
            ok: true,
            slug: started.slug,
            worktreePath,
            ...(started.branch ? { branch: started.branch } : {}),
            ...(started.codeBaseRef ? { codeBaseRef: started.codeBaseRef } : {}),
            ...(started.codeTargetBranch ? { codeTargetBranch: started.codeTargetBranch } : {}),
          };
        } catch (error) {
          return { ok: false, reason: describeError(error) };
        } finally {
          startingWorkflowThreads.delete(threadLockKey);
          startingWorkflowSlugs.delete(slugLockKey);
        }
      },
      finishBoundWorkflow: async (req) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        try {
          const finished = await runtimeRef.gate.finishWorkflow({
            projectId: req.projectId,
            slug: req.slug,
            operatorId: req.senderId,
            ...(req.targetBranch ? { targetBranch: req.targetBranch } : {}),
            ...(req.commitSha ? { commitSha: req.commitSha } : {}),
            ...(req.noMerge ? { noMerge: true } : {}),
            ...(req.allowGlobalAdmin ? { allowGlobalAdmin: true } : {}),
          });
          const resultStage = finished.stage === 'finished' ? 'finished' : 'merged';
          return {
            ok: true,
            slug: finished.slug,
            stage: resultStage,
            ...(finished.branch ? { branch: finished.branch } : {}),
            ...(finished.codeTargetBranch ? { targetBranch: finished.codeTargetBranch } : {}),
            ...(finished.codeCommitSha ? { commitSha: finished.codeCommitSha } : {}),
          };
        } catch (error) {
          return { ok: false, reason: describeError(error) };
        }
      },
      abandonBoundWorkflow: async (req) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        try {
          await runtimeRef.gate.abandonTask(req.projectId, req.slug, req.senderId, {
            ...(req.callerThreadId ? { callerThreadId: req.callerThreadId } : {}),
            ...(req.allowGlobalAdmin ? { allowGlobalAdmin: true } : {}),
          });
          return {
            ok: true,
            slug: req.slug,
            stage: 'abandoned',
          };
        } catch (error) {
          return { ok: false, reason: describeError(error) };
        }
      },
      logger: createWorkflowLoggerAdapter(ctx.logger),
    });
    await botControl.start();
    let initSucceeded = false;
    try {
    const effectiveDashboard: ProjectDashboardPort = options.dashboard ?? dashboardController;
    const memberNameCache = new FeishuChatMemberNameCache();
    const resolveMemberName =
      options.resolveMemberName ??
      (async (projectId: string, openId: string): Promise<string> => {
        const cleanId = openId.trim();
        if (!cleanId) {
          return openId;
        }
        const fromRoleSync = ctx.gateway.roleSync?.getKnownMemberName?.(projectId, cleanId)?.trim();
        if (fromRoleSync && !isFeishuOpenId(fromRoleSync)) {
          return fromRoleSync;
        }
        const project = ctx.store.getProject(projectId);
        if (!project?.chatId) {
          return cleanId;
        }
        try {
          const resolvedMap = await memberNameCache.resolveForWorkflows({
            chatId: project.chatId,
            tasks: [{ requesterId: cleanId }],
            client: getClient(projectId),
          });
          const fromChat = resolvedMap.get(cleanId)?.trim();
          if (fromChat && !isFeishuOpenId(fromChat)) {
            return fromChat;
          }
        } catch {
          // Best-effort chat member lookup; fall back to openId.
        }
        return cleanId;
      });

    const runtime = createSpecovoWorkflowRuntime({
      store: ctx.store,
      getClient,
      dashboard: effectiveDashboard,
      botControl,
      foldRegistry,
      ...(options.lazyChangeIntake !== undefined
        ? { lazyChangeIntake: options.lazyChangeIntake }
        : {}),
      models,
      getBotOpenId: () => ctx.gateway.getBotOpenId?.(),
      getBotName: () => ctx.gateway.getBotName?.(),
      ...(options.worktreeManager ? { worktreeManager: options.worktreeManager } : {}),
      ...(options.merger ? { merger: options.merger } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      ...(options.bashExecutor ? { bashExecutor: options.bashExecutor } : {}),
      ...(options.useHerdrSupervisor !== undefined
        ? { useHerdrSupervisor: options.useHerdrSupervisor }
        : {}),
      ...(options.getMirror ? { getMirror: options.getMirror } : {}),
      resolveMemberName,
      ...(options.idleHibernationMs !== undefined
        ? { idleHibernationMs: options.idleHibernationMs }
        : {}),
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
        : {}),
      ...(options.progressHeartbeatIntervalMs !== undefined
        ? { progressHeartbeatIntervalMs: options.progressHeartbeatIntervalMs }
        : {}),
      ...(options.cloudDocsDomainOrigin
        ? { cloudDocsDomainOrigin: options.cloudDocsDomainOrigin }
        : {}),
      onThreadAlias: (projectId, aliasId, canonicalThreadId) => {
        ctx.gateway.router?.registerThreadAlias?.(projectId, aliasId, canonicalThreadId);
      },
      ...(options.now ? { now: options.now } : {}),
      logger: createWorkflowLoggerAdapter(ctx.logger),
    });
    runtimeRef = runtime;

    await options.onRuntimeCreated?.(runtime, ctx);

    const botSessions = new FeishuBotSessionManager({
      store: ctx.store,
      models,
      botControl,
      getClient,
      getBotName: () => ctx.gateway.getBotName?.(),
      foldRegistry,
      ...(options.idleHibernationMs !== undefined
        ? { idleTimeoutMs: options.idleHibernationMs }
        : {}),
      registerUnboundThreadAlias: (chatId, aliasId, canonicalThreadId) => {
        ctx.gateway.router?.registerUnboundThreadAlias?.(chatId, aliasId, canonicalThreadId);
      },
      logger: createWorkflowLoggerAdapter(ctx.logger),
    });

    const handlersResult: SpecovoWorkflowHandlers = {
      onOrchestratorTurn: async (turn) => {
        refreshConfiguredModels();
        await runtime.handleRoutedTurn(turn);
      },
      onCardAction: async (_projectId, event) => {
        refreshConfiguredModels();
        const action =
          typeof event.action?.value?.action === 'string'
            ? event.action.value.action
            : '';
        if (action === STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL) {
          return handleStreamingReplyFoldAction(event, foldRegistry);
        }
        if (action.startsWith('cfg.')) {
          return configPanel.handleCardAction(event);
        }
        if (action.startsWith('dash.')) {
          return dashboardController.handleCardAction(event);
        }
        return runtime.handleCardAction(event);
      },
      onDirectMessage: async (dm, dmCtx) => {
        refreshConfiguredModels();
        try {
          await botSessions.handleDirectMessage(dm);
        } catch (error) {
          dmCtx.logger.warn(`Failed to handle DM conversation: ${describeError(error)}`);
        }
      },
      onUnboundGroupTurn: async (turn, unboundCtx) => {
        refreshConfiguredModels();
        try {
          await botSessions.handleUnboundGroupTurn(turn);
        } catch (error) {
          unboundCtx.logger.warn(
            `Failed to handle unbound-group conversation in "${turn.chatId}": ${describeError(error)}`,
          );
        }
      },
      onGlobalAdminClaimed: async (adminOpenId, claimCtx) => {
        try {
          await configPanel.sendGlobalConfigCardDm(adminOpenId);
        } catch (error) {
          claimCtx.logger.warn(
            `Failed to send post-claim Global Config Card to "${adminOpenId}": ${describeError(error)}`,
          );
        }
      },
      onProjectRegistered: async (project, regCtx) => {
        try {
          regCtx.store.ensureProjectMemoryFile(project.name);
          await effectiveDashboard.ensureProjectDashboard(project.name);
        } catch (error) {
          regCtx.logger.warn(
            `Best-effort pinned Project Workflows Dashboard & chat_tab Board Doc creation failed for "${project.name}": ${describeError(error)}`,
          );
        }
      },
      onStarted: async (startedCtx) => {
        if (!startedCtx.getProjectClient()) {
          return;
        }
        for (const projectId of startedCtx.gateway.listActiveProjectIds()) {
          try {
            const project = startedCtx.store.getProject(projectId);
            if (project?.dashboardCardId) {
              await effectiveDashboard.refreshProjectDashboard(projectId);
            }
          } catch (error) {
            startedCtx.logger.warn(
              `Best-effort Dashboard refresh skipped on startup for "${projectId}": ${describeError(error)}`,
            );
          }
        }
        try {
          refreshConfiguredModels();
          await runStartupCrashAndOfflineRecovery({
            store: startedCtx.store,
            runtime,
            botSessions,
            getClient: (projectId) =>
              startedCtx.getProjectClient(projectId) ?? startedCtx.getProjectClient(),
            activeProjectIds: startedCtx.gateway.listActiveProjectIds(),
            router: startedCtx.gateway.router,
            roleSync: startedCtx.gateway.roleSync,
            getBotOpenId: () => startedCtx.gateway.getBotOpenId?.(),
            getBotName: () => startedCtx.gateway.getBotName?.(),
            ...(options.now ? { now: options.now } : {}),
            logger: createWorkflowLoggerAdapter(startedCtx.logger),
          });
        } catch (error) {
          startedCtx.logger.warn(
            `Best-effort startup crash/offline recovery encountered an error: ${describeError(error)}`,
          );
        }
      },
      recoverThreadSession: async (session) => {
        const projectConfig = ctx.store.readProjectConfig(session.projectId);
        const inferredRootId = session.threadId.startsWith('thread_')
          ? session.threadId.slice('thread_'.length)
          : session.task.progressCardMessageId;
        ctx.gateway.router?.seedActiveThread(session.projectId, session.threadId, inferredRootId);
        const anchorId = session.task.progressCardMessageId ?? inferredRootId;
        if (anchorId) {
          runtime.gate.registerThreadAnchor(session.projectId, session.task.slug, anchorId);
        }
        const worktreePath = runtime.worktreeManager.getWorktreePath(
          session.projectId,
          session.task.slug,
        );
        await runtime.orchestrator.recoverThreadSession({
          projectConfig,
          threadId: session.threadId,
          changeSlug: session.task.slug,
          worktreePath,
        });
        return {
          hibernate: async () => {
            await runtime.orchestrator.hibernateThread(session.projectId, session.threadId);
          },
        };
      },
      recoverProgressHeartbeat: async (task) => {
        const card = await runtime.gate.ensureProgressCard(task.project, task.slug);
        if (!card) {
          return undefined;
        }
        card.startHeartbeat();
        return {
          stop: () => {
            card.stopHeartbeat();
          },
        };
      },
      onShutdown: async () => {
        await botSessions.dispose();
        await botControl.close();
        await runtime.dispose();
      },
    };
    initSucceeded = true;
    return handlersResult;
    } finally {
      if (!initSucceeded) {
        await botControl.close().catch(() => undefined);
      }
    }
  };
}

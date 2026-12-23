import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import type {
  LegacySpecBootstrapSkillHook,
  SandboxedBashExecutor,
} from '../agents/index.js';
import type {
  BwrapSandbox,
  DualWorktreeManager,
  SpecFirstMerger,
} from '../execution/index.js';
import {
  ConfigPanelController,
  ProjectDashboardController,
  type ConfigProviderCatalog,
} from '../feishu/cards/index.js';
import type { SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type { DirectMessageEvent } from '../feishu/gateway/index.js';
import type { FeishuSdkClient } from '../feishu/types.js';
import {
  ensureGlobalLarkCliProfile,
  loadSpecovoDotEnv,
  type Config,
} from '../storage/index.js';
import {
  BotControlServer,
  createSpecovoWorkflowRuntime,
  FeishuBotSessionManager,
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
  readonly auditorModel?: ModelRef;
  readonly subagentModel?: ModelRef;
  readonly dashboard?: ProjectDashboardPort;
  readonly configCatalog?: ConfigProviderCatalog;
  readonly lazyChangeIntake?: boolean;
  readonly worktreeManager?: DualWorktreeManager;
  readonly merger?: SpecFirstMerger;
  readonly sandbox?: BwrapSandbox;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly useHerdrSupervisor?: boolean;
  readonly orchestrateLifecycleViaBot?: boolean;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly onProjectInitialized?: (projectId: string) => void | Promise<void>;
  readonly idleHibernationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly remindCooldownMs?: number;
  readonly cloudDocsDomainOrigin?: string;
  readonly preInitBlockMessage?: string;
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

/**
 * Builds the `SpecovoWorkflowHandlers` factory wiring `src/workflow`
 * (`createSpecovoWorkflowRuntime`: `GateWorkflowEngine`, `ProjectOnboardingWorkflow`,
 * `ThreadOrchestratorManager`, `DualWorktreeManager`, `BwrapSandbox`, `SpecFirstMerger`)
 * and native CardKit 2.0 panels (`ConfigPanelController`, `ProjectDashboardController`)
 * directly into `SpecovoDaemon`.
 */
export function createDaemonWorkflowHandlers(
  options: DaemonWorkflowOptions = {},
): (ctx: DaemonContext) => Promise<SpecovoWorkflowHandlers> {
  return async (ctx: DaemonContext): Promise<SpecovoWorkflowHandlers> => {
    const getClient = (projectId?: string): FeishuSdkClient => {
      const client = ctx.getProjectClient(projectId) ?? ctx.getProjectClient();
      if (!client) {
        throw new Error(`No active Feishu Bot client available${projectId ? ` for project "${projectId}"` : ''}`);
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
          env: effectiveEnv,
          ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
        });
    const models = options.models ?? ownedConfiguredModels!;
    const refreshConfiguredModels = (): void => {
      if (!ownedConfiguredModels) {
        return;
      }
      try {
        syncConfiguredWorkflowModels(
          ownedConfiguredModels,
          ctx.store.readGlobalConfig(),
          collectValidProjectOverrideConfigs(ctx),
        );
      } catch (error) {
        ctx.logger.warn(
          `Failed to refresh workflow model overrides from config.jsonc: ${describeError(error)}`,
        );
      }
    };

    let runtimeRef: SpecovoWorkflowRuntime | undefined;

    const configPanel = new ConfigPanelController({
      store: ctx.store,
      getClient,
      ...(options.configCatalog ? { catalog: options.configCatalog } : {}),
      ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
      env: effectiveEnv,
      onConfigUpdated: () => {
        refreshConfiguredModels();
      },
    });

    const dashboardController = new ProjectDashboardController({
      store: ctx.store,
      getClient,
      getBotName: () => ctx.gateway.getBotName?.(),
      onOpenProjectConfig: async (projectId, chatId, operatorId) => {
        const project = ctx.store.getProject(projectId);
        if (operatorId && chatId && project && chatId !== project.chatId) {
          await configPanel.sendProjectConfigCardDm(projectId, operatorId);
          return;
        }
        await configPanel.sendProjectConfigCardToGroup(projectId);
      },
      onSendApprovalCard: async (projectId, taskSlug, operatorId) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        return runtimeRef.gate.sendApprovalCardToMaintainer(projectId, taskSlug, operatorId);
      },
      onAbandonTask: async (projectId, taskSlug, operatorId) => {
        if (!runtimeRef) {
          throw new Error('Workflow runtime is not ready yet.');
        }
        await runtimeRef.gate.abandonTask(projectId, taskSlug, operatorId);
      },
      onPairedRevert: async (request) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        return runtimeRef.gate.revertMergedTask(request);
      },
    });

    const startingWorkflowThreads = new Set<string>();
    const botControl = new BotControlServer({
      store: ctx.store,
      configPanel,
      dashboard: dashboardController,
      sendApprovalCard: async (projectId, slug, operatorId) => {
        if (!runtimeRef) {
          return { ok: false, reason: 'Workflow runtime is not ready yet.' };
        }
        return runtimeRef.gate.sendApprovalCardToMaintainer(projectId, slug, operatorId);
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
            reason: `A workflow change is already being initialized for this thread. Wait for it to finish before starting another.`,
          };
        }
        startingWorkflowThreads.add(threadLockKey);
        try {
          const activeThreadChange = ctx.store
            .listWorkflows(req.projectId)
            .find(
              (change) =>
                change.threadId === req.threadId &&
                change.stage !== 'merged' &&
                change.stage !== 'abandoned' &&
                change.stage !== 'reverted',
            );
          if (activeThreadChange) {
            return {
              ok: false,
              reason: `This thread already has an active workflow ("${activeThreadChange.slug}", stage: ${activeThreadChange.stage}). Continue that workflow here or start a new top-level thread for a separate workflow.`,
            };
          }
          if (ctx.store.listWorkflowSlugs(req.projectId).includes(req.slug)) {
            return {
              ok: false,
              reason: `Workflow slug "${req.slug}" already exists in project "${req.projectId}". Choose a different semantic slug.`,
            };
          }
          const started = await runtimeRef.gate.startWorkflowIntake({
            projectId: req.projectId,
            slug: req.slug,
            threadId: req.threadId,
            rootMessageId: req.rootMessageId,
            requesterId: req.senderId,
            ...(req.baseRef ? { baseRef: req.baseRef } : {}),
          });
          if (started.specWorktreePath) {
            runtimeRef.orchestrator.promoteThreadToChange(
              req.projectId,
              req.threadId,
              started.slug,
              started.specWorktreePath,
            );
          }
          return {
            ok: true,
            slug: started.slug,
            specWorktreePath: started.specWorktreePath ?? '',
            ...(started.codeBaseRef ? { codeBaseRef: started.codeBaseRef } : {}),
            ...(started.codeTargetBranch ? { codeTargetBranch: started.codeTargetBranch } : {}),
          };
        } finally {
          startingWorkflowThreads.delete(threadLockKey);
        }
      },
      logger: createWorkflowLoggerAdapter(ctx.logger),
    });
    await botControl.start();

    const effectiveDashboard: ProjectDashboardPort = options.dashboard ?? dashboardController;

    const runtime = createSpecovoWorkflowRuntime({
      store: ctx.store,
      getClient,
      dashboard: effectiveDashboard,
      botControl,
      ...(options.lazyChangeIntake !== undefined
        ? { lazyChangeIntake: options.lazyChangeIntake }
        : {}),
      models,
      ...(options.auditorModel ? { auditorModel: options.auditorModel } : {}),
      ...(options.subagentModel ? { subagentModel: options.subagentModel } : {}),
      ...(options.worktreeManager ? { worktreeManager: options.worktreeManager } : {}),
      ...(options.merger ? { merger: options.merger } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      ...(options.bashExecutor ? { bashExecutor: options.bashExecutor } : {}),
      ...(options.useHerdrSupervisor !== undefined
        ? { useHerdrSupervisor: options.useHerdrSupervisor }
        : {}),
      orchestrateLifecycleViaBot: options.orchestrateLifecycleViaBot ?? true,
      ...(options.legacyBootstrapSkill
        ? { legacyBootstrapSkill: options.legacyBootstrapSkill }
        : {}),
      ...(options.getMirror ? { getMirror: options.getMirror } : {}),
      ...(options.resolveMemberName ? { resolveMemberName: options.resolveMemberName } : {}),
      ...(options.onProjectInitialized
        ? { onProjectInitialized: options.onProjectInitialized }
        : {}),
      ...(options.idleHibernationMs !== undefined
        ? { idleHibernationMs: options.idleHibernationMs }
        : {}),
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
      ...(options.preInitBlockMessage
        ? { preInitBlockMessage: options.preInitBlockMessage }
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
      registerUnboundThreadAlias: (chatId, aliasId, canonicalThreadId) => {
        ctx.gateway.router?.registerUnboundThreadAlias?.(chatId, aliasId, canonicalThreadId);
      },
      onDeferredOnboardingTurn: async (onboardingTurn) => {
        refreshConfiguredModels();
        await runtime.handleRoutedTurn(onboardingTurn);
      },
      logger: createWorkflowLoggerAdapter(ctx.logger),
    });

    return {
      onOrchestratorTurn: async (turn) => {
        refreshConfiguredModels();
        await runtime.handleRoutedTurn(turn);
      },
      onCardAction: async (_projectId, event) => {
        refreshConfiguredModels();
        const action = typeof event.action?.value?.action === 'string'
          ? event.action.value.action
          : '';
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
            `Best-effort pinned Project Workflows Dashboard creation failed for "${project.name}": ${describeError(error)}`,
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
        await runtime.orchestrator.recoverThreadSession({
          projectConfig,
          threadId: session.threadId,
          changeSlug: session.task.slug,
          ...(session.task.specWorktreePath
            ? { specWorktreePath: session.task.specWorktreePath }
            : {}),
          ...(session.task.codeWorktreePath
            ? { codeWorktreePath: session.task.codeWorktreePath }
            : {}),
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
  };
}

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
import type { SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type { FeishuSdkClient } from '../feishu/types.js';
import {
  ensureGlobalLarkCliProfile,
  loadSpecovoDotEnv,
  type Config,
} from '../storage/index.js';
import {
  createSpecovoWorkflowRuntime,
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

    const runtime = createSpecovoWorkflowRuntime({
      store: ctx.store,
      getClient,
      ...(options.dashboard ? { dashboard: options.dashboard } : {}),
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

    await options.onRuntimeCreated?.(runtime, ctx);

    return {
      onOrchestratorTurn: async (turn) => {
        refreshConfiguredModels();
        await runtime.handleRoutedTurn(turn);
      },
      onCardAction: async (_projectId, event) => {
        refreshConfiguredModels();
        return runtime.handleCardAction(event);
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
        const card = await runtime.gate.ensureProgressCard(task.projectId, task.slug);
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
        await runtime.dispose();
      },
    };
  };
}

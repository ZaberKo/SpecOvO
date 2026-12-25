import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  LiveDoc,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
  type Conversation,
  type ModelRef,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { Type } from 'typebox';
import {
  resolveWorkflowRoleRuntimeOptions,
  withRoleBaseUrlModels,
  withStreamingTurnObserver,
} from '../agents/orchestrator.js';
import {
  buildGlobalAdminDmSystemPrompt,
  buildRecoveryWakePrompt,
  buildUnboundGroupMaintainerSystemPrompt,
  type MissedOfflineFeishuMessage,
} from '../agents/prompts.js';
import { createPiSkillsExtension } from '../agents/skills-extension.js';
import { ensurePlatformSkillsStaged } from '../agents/subagents.js';
import {
  BwrapSandbox,
  type BwrapBuildOptions,
  type BwrapCommandSpec,
} from '../execution/index.js';
import {
  STREAMING_CARD_ACTIONS,
  StreamingReplyCardSession,
  defaultStreamingReplyFoldRegistry,
  type StreamingReplyFoldRegistry,
} from '../feishu/cards/index.js';
import {
  formatToolBlock,
  type DisplayPathRoots,
  type StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import type { DirectMessageEvent } from '../feishu/gateway/router.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  UnboundGroupTurn,
} from '../feishu/types.js';
import {
  encodeDurableSessionKey,
  resolveEffectiveConfigFromLayers,
  resolvePackagedLarkCliBinary,
  type ResolvedWorkflowRoleConfig,
  type SpecovoStore,
} from '../storage/index.js';
import type { BotControlServer, BotTurnTokenPayload } from './bot-control.js';
import {
  createActiveStreamLifecycleCallbacks,
  normalizeFeishuThreadContainerId,
  supportsStreamingCards,
} from './thread-messaging.js';
import type { WorkflowLogger } from './types.js';
import {
  createScopedUnboundMemoryTools,
  migrateAndCleanupUnboundChatSessions,
  type TrackedUnboundSessionEntry,
} from './unbound-session-migration.js';

export {
  createScopedUnboundMemoryTools,
  migrateAndCleanupUnboundChatSessions,
  resolveScopedUnboundMemoryPath,
} from './unbound-session-migration.js';

export interface FeishuBotSessionManagerOptions {
  readonly store: SpecovoStore;
  readonly models: Models;
  readonly botControl: BotControlServer;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly getBotName?: () => string | undefined;
  readonly registerUnboundThreadAlias?: (
    chatId: string,
    aliasId: string,
    canonicalThreadId?: string,
  ) => void;
  /** Optional override for idle eviction timeout in milliseconds (defaults to `workflow.idleTimeoutMinutes * 60_000`; `0` disables). */
  readonly idleTimeoutMs?: number;
  /** Optional TextFold streaming reply registry (defaults to `defaultStreamingReplyFoldRegistry`). */
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  readonly logger?: WorkflowLogger;
}

interface ActiveDurableSession {
  readonly key: string;
  readonly storageDir: string;
  readonly harness: Harness;
  readonly conversation: Conversation;
  cwd: string;
  activeTurns: number;
  idleTimer?: NodeJS.Timeout;
  activeAbortController?: AbortController;
  interruptedByStop: boolean;
  currentTurnEnv: Record<string, string>;
  currentToolStepHandler?: (stepDescription: string) => Promise<void>;
  currentTextSnapshotHandler?: (fullTextSoFar: string) => void;
  currentTurnEventHandler?: StreamingTurnEventHandler;
}

interface ActiveBotStreamingEntry {
  readonly key: string;
  readonly scope: 'dm' | 'unbound_group';
  readonly senderId: string;
  readonly openId?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly streamSession: StreamingReplyCardSession;
}

function extractBotToolResultText(result: ToolExecutionResult): string {
  const parts: string[] = [];
  if (Array.isArray(result.output)) {
    for (const item of result.output) {
      if (
        item &&
        typeof item === 'object' &&
        item.type === 'text' &&
        typeof item.text === 'string'
      ) {
        parts.push(item.text);
      }
    }
  }
  const combined = parts.join('\n').trim();
  if (combined) {
    return combined;
  }
  if (Array.isArray(result.diagnostics) && result.diagnostics.length > 0) {
    return result.diagnostics
      .map((diag) => diag.message)
      .filter((msg) => typeof msg === 'string' && msg.trim().length > 0)
      .join('\n');
  }
  return '';
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function formatBotMention(botName?: string): string {
  const clean = botName?.trim();
  return clean ? `@${clean}` : '@SpecOvO';
}

export function buildNonAdminDmRedirectReply(botName?: string): string {
  const mention = formatBotMention(botName);
  return `Direct messages are reserved for Global Admins. Please mention ${mention} inside your project group to chat, start workflows, or open project panels.`;
}

function resolveOrchestratorModel(
  models: Models,
  roleCfg: ResolvedWorkflowRoleConfig,
): { models: Models; modelRef: ModelRef } {
  const scopedModels = withRoleBaseUrlModels(models, roleCfg);
  const direct = scopedModels.getModel(roleCfg.provider, roleCfg.model);
  if (direct) {
    return {
      models: scopedModels,
      modelRef: { provider: roleCfg.provider, modelId: roleCfg.model },
    };
  }
  const fauxProvider = models.getProviders().find((p) => p.id.startsWith('faux'));
  if (fauxProvider) {
    const firstModel = models.getModels(fauxProvider.id)?.[0];
    if (firstModel) {
      return {
        models,
        modelRef: { provider: fauxProvider.id, modelId: firstModel.id },
      };
    }
  }
  return {
    models: scopedModels,
    modelRef: { provider: roleCfg.provider, modelId: roleCfg.model },
  };
}

class ControlPlaneBwrapSandbox extends BwrapSandbox {
  private readonly hasGlobalLarkHome: boolean;
  private readonly globalLarkHomeDir: string;
  private readonly explicitTurnEnv: Readonly<Record<string, string>>;

  public constructor(params: {
    readonly hasGlobalLarkHome: boolean;
    readonly globalLarkHomeDir: string;
    readonly explicitTurnEnv: Readonly<Record<string, string>>;
  }) {
    super();
    this.hasGlobalLarkHome = params.hasGlobalLarkHome;
    this.globalLarkHomeDir = params.globalLarkHomeDir;
    this.explicitTurnEnv = params.explicitTurnEnv;
  }

  public override async buildCommandSpec(
    options: BwrapBuildOptions,
  ): Promise<BwrapCommandSpec> {
    const spec = await super.buildCommandSpec(options);
    const resolvedSpecovoHome = path.resolve(options.specovoHome);

    if (this.hasGlobalLarkHome) {
      let alreadyMounted = false;
      for (let i = 0; i < spec.args.length - 2; i += 1) {
        if (
          (spec.args[i] === '--bind' || spec.args[i] === '--bind-try') &&
          spec.args[i + 2] === this.globalLarkHomeDir
        ) {
          alreadyMounted = true;
          break;
        }
      }
      if (!alreadyMounted) {
        for (let i = spec.args.length - 2; i >= 0; i -= 1) {
          if (
            spec.args[i] === '--remount-ro' &&
            spec.args[i + 1] === resolvedSpecovoHome
          ) {
            spec.args.splice(
              i,
              0,
              '--bind-try',
              this.globalLarkHomeDir,
              this.globalLarkHomeDir,
            );
            spec.mounts.push({
              kind: 'bind',
              src: this.globalLarkHomeDir,
              dest: this.globalLarkHomeDir,
            });
            break;
          }
        }
      }
      if (this.explicitTurnEnv.HOME === undefined) {
        spec.env.HOME = this.globalLarkHomeDir;
      }
      if (this.explicitTurnEnv.XDG_DATA_HOME === undefined) {
        spec.env.XDG_DATA_HOME = path.join(this.globalLarkHomeDir, '.local', 'share');
      }
      if (this.explicitTurnEnv.XDG_CONFIG_HOME === undefined) {
        spec.env.XDG_CONFIG_HOME = path.join(this.globalLarkHomeDir, '.config');
      }
    } else if (this.explicitTurnEnv.HOME === undefined) {
      spec.env.HOME = '/tmp';
    }

    if (spec.env.LANG === undefined) {
      spec.env.LANG = process.env.LANG ?? 'C.UTF-8';
    }
    const packagedLarkCli = resolvePackagedLarkCliBinary();
    if (packagedLarkCli) {
      const larkCliBinDir = path.dirname(packagedLarkCli);
      const pathEntries = (spec.env.PATH ?? process.env.PATH ?? '')
        .split(path.delimiter)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0 && segment !== larkCliBinDir);
      spec.env.PATH = [larkCliBinDir, ...pathEntries].join(path.delimiter);
    }

    return spec;
  }
}

/**
 * Executes a `specovo-bot` bash command inside the `BwrapSandbox` outer Linux `bwrap` sandbox:
 * - Root filesystem is strictly read-only (`--ro-bind / /`)
 * - Fresh `--tmpfs /tmp` with ONLY the host-signed `SPECOVO_BOT_SOCK` bind-mounted
 * - Entire `SPECOVO_HOME` (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `durable/`, sibling `run/*`, `projects/*`)
 *   plus host `~/.pi`, `$PI_CODING_AGENT_DIR`, and host `lark-cli` credential stores are masked by read-only `tmpfs`
 * - Fails closed if `bwrap` cannot run (never falls back to unsandboxed host `/bin/bash`).
 */
export async function executeScopedControlBash(params: {
  readonly command: string;
  readonly specovoHome: string;
  readonly turnEnv: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const hostHome = os.homedir();
  const resolvedSpecovoHome = path.resolve(params.specovoHome);
  const globalLarkHomeDir = path.join(resolvedSpecovoHome, 'lark-home');
  const hasGlobalLarkHome = await pathExists(globalLarkHomeDir);

  const additionalMaskedPaths = [
    path.join(hostHome, '.pi'),
    path.join(hostHome, '.lark-cli'),
    path.join(hostHome, '.local', 'share', 'lark-cli'),
    path.join(hostHome, '.config', 'lark-cli'),
  ];
  const customPiDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (customPiDir) {
    additionalMaskedPaths.push(path.resolve(customPiDir));
  }

  const sandbox = new ControlPlaneBwrapSandbox({
    hasGlobalLarkHome,
    globalLarkHomeDir,
    explicitTurnEnv: params.turnEnv,
  });

  try {
    const res = await sandbox.executeBash({
      specovoHome: resolvedSpecovoHome,
      callerRole: 'orchestrator',
      command: params.command,
      cwd: '/tmp',
      extraEnv: params.turnEnv,
      additionalMaskedPaths,
      timeoutMs: params.timeoutMs ?? 120_000,
    });
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
    };
  } catch (err) {
    return {
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
    };
  }
}

/**
 * Unified `pi-durable` session manager for `Global Admin` Bot DMs and unbound-group
 * Group `Maintainer` initialization threads.
 */
export class FeishuBotSessionManager {
  private readonly store: SpecovoStore;
  private readonly models: Models;
  private readonly botControl: BotControlServer;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly registerUnboundThreadAlias?: FeishuBotSessionManagerOptions['registerUnboundThreadAlias'];
  private readonly idleTimeoutMsOverride?: number;
  private readonly foldRegistry: StreamingReplyFoldRegistry;
  private readonly logger?: WorkflowLogger;

  private readonly sessions = new Map<string, ActiveDurableSession>();
  private readonly evictedSessionKeys = new Set<string>();
  private readonly pendingStartupUnfinishedKeys = new Set<string>();
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private readonly activeStreamingEntries = new Map<string, ActiveBotStreamingEntry>();
  private readonly unboundSessionsByChat = new Map<
    string,
    Map<string, TrackedUnboundSessionEntry>
  >();
  private readonly unregisterStopHandler: () => void;
  private workflowSkillsDir: string | undefined;

  public constructor(options: FeishuBotSessionManagerOptions) {
    this.store = options.store;
    this.models = options.models;
    this.botControl = options.botControl;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.registerUnboundThreadAlias = options.registerUnboundThreadAlias;
    this.idleTimeoutMsOverride = options.idleTimeoutMs;
    this.foldRegistry = options.foldRegistry ?? defaultStreamingReplyFoldRegistry;
    this.logger = options.logger;
    this.unregisterStopHandler = this.botControl.registerAuxStopHandler((event) =>
      this.tryHandleStreamingStopAction(event),
    );
  }

  public isSessionActiveInMemory(key: string): boolean {
    return this.sessions.has(key);
  }

  private isGlobalAdmin(senderId: string): boolean {
    const clean = senderId.trim();
    if (!clean) {
      return false;
    }
    try {
      return this.store.readFeishuConfig().globalAdmins.some((id) => id.trim() === clean);
    } catch {
      return false;
    }
  }

  private resolveIdleTimeoutMs(): number {
    if (this.idleTimeoutMsOverride !== undefined) {
      return Math.max(0, this.idleTimeoutMsOverride);
    }
    try {
      const effective = resolveEffectiveConfigFromLayers({
        globalConfig: this.store.readGlobalConfig(),
      });
      return Math.max(0, effective.workflow.idleTimeoutMinutes) * 60_000;
    } catch {
      return 30 * 60_000;
    }
  }

  private cancelIdleTimer(session: ActiveDurableSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private armIdleTimer(session: ActiveDurableSession): void {
    this.cancelIdleTimer(session);
    if (session.activeTurns > 0) {
      return;
    }
    const timeoutMs = this.resolveIdleTimeoutMs();
    if (timeoutMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      if (session.idleTimer !== timer) {
        return;
      }
      session.idleTimer = undefined;
      void this.enqueue(session.key, async () => {
        if (
          session.idleTimer === undefined &&
          session.activeTurns === 0 &&
          this.sessions.get(session.key) === session
        ) {
          await this.closeSession(session.key);
        }
      });
    }, timeoutMs);
    timer.unref?.();
    session.idleTimer = timer;
  }

  private async ensureWorkflowSkillsDir(): Promise<string> {
    if (!this.workflowSkillsDir) {
      const staged = await ensurePlatformSkillsStaged(this.store.homeDir);
      this.workflowSkillsDir = staged.workflowSkillsDir;
    }
    return this.workflowSkillsDir;
  }

  private enqueue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    this.sessionQueues.set(key, next);
    return next.finally(() => {
      if (this.sessionQueues.get(key) === next) {
        this.sessionQueues.delete(key);
      }
    });
  }

  private async getOrOpenSession(params: {
    readonly key: string;
    readonly storageDir: string;
    readonly instructions: string;
    readonly initialTurnEnv: Record<string, string>;
    readonly unboundChatId?: string;
  }): Promise<ActiveDurableSession> {
    const cwd = os.tmpdir();
    const existing = this.sessions.get(params.key);
    if (existing) {
      this.cancelIdleTimer(existing);
      existing.cwd = cwd;
      existing.currentTurnEnv = params.initialTurnEnv;
      return existing;
    }

    const existedOnDisk = await isRegularFile(path.join(params.storageDir, 'main.jsonl'));
    await fs.mkdir(params.storageDir, { recursive: true, mode: 0o700 });
    const workflowSkillsDir = await this.ensureWorkflowSkillsDir();

    const effective = resolveEffectiveConfigFromLayers({
      globalConfig: this.store.readGlobalConfig(),
    });
    const orchRole = effective.workflow.orchestrator;
    const runtimeOpts = resolveWorkflowRoleRuntimeOptions(orchRole);
    const { modelRef } = resolveOrchestratorModel(this.models, orchRole);

    const sessionRef: { current?: ActiveDurableSession } = {};

    const bashTool = defineTool({
      name: 'bash',
      description:
        'Execute `specovo-bot` or `lark-cli --as bot` commands inside the bwrap-isolated turn-scoped control environment (`/tmp` is an ephemeral per-command `tmpfs` wiped after each `bash` call).',
      parameters: Type.Object({
        command: Type.String({ minLength: 1 }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 60000 })),
      }),
      execute: async (rawArgs) => {
        const args = rawArgs as { command: string; timeoutMs?: number };
        const res = await executeScopedControlBash({
          command: args.command,
          specovoHome: this.store.homeDir,
          turnEnv: sessionRef.current?.currentTurnEnv ?? params.initialTurnEnv,
          timeoutMs: args.timeoutMs,
        });
        const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
        return {
          output: [{ type: 'text', text: combined || `(exit code ${res.exitCode})` }],
          isError: res.exitCode !== 0,
        };
      },
    });

    const tools: ToolRegistration[] = [
      bashTool,
      ...(params.unboundChatId
        ? createScopedUnboundMemoryTools(this.store, params.unboundChatId)
        : []),
    ];

    const toolStartTimes = new Map<string, number>();
    const buildSessionPathRoots = (): DisplayPathRoots => {
      const resolvedHome = path.resolve(this.store.homeDir);
      const bound = params.unboundChatId
        ? this.store.findProjectByChatId(params.unboundChatId)
        : undefined;
      return {
        specovoHome: resolvedHome,
        skillsDir: path.join(resolvedHome, 'skills'),
        ...(bound
          ? {
              projectDir: this.store.paths.projectDir(bound.name),
              repoPath: bound.repoPath,
            }
          : {}),
      };
    };

    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: 'specovo-feishu-bot-session',
        tools,
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call) => {
              if (call.parent) {
                return undefined;
              }
              toolStartTimes.set(call.id, Date.now());
              const active = sessionRef.current;
              const pathRoots = buildSessionPathRoots();
              if (active?.currentTurnEventHandler) {
                try {
                  await active.currentTurnEventHandler({
                    type: 'tool_start',
                    toolCallId: call.id,
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    pathRoots,
                  });
                } catch {
                  // Never block tool execution due to a UI observer error.
                }
              } else if (active?.currentToolStepHandler) {
                try {
                  const formatted = formatToolBlock({
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    status: 'running',
                    pathRoots,
                  });
                  await active.currentToolStepHandler(formatted.title);
                } catch {
                  // Never block tool execution due to a UI observer error.
                }
              }
              return undefined;
            },
            afterTool: async (call, result) => {
              if (call.parent) {
                return undefined;
              }
              const startedAt = toolStartTimes.get(call.id);
              toolStartTimes.delete(call.id);
              const durationMs =
                startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
              const active = sessionRef.current;
              if (active?.currentTurnEventHandler) {
                try {
                  await active.currentTurnEventHandler({
                    type: 'tool_end',
                    toolCallId: call.id,
                    toolName: call.name,
                    arguments: call.arguments as Record<string, unknown>,
                    outputText: extractBotToolResultText(result),
                    isError: Boolean(result.isError),
                    ...(durationMs !== undefined ? { durationMs } : {}),
                    pathRoots: buildSessionPathRoots(),
                  });
                } catch {
                  // Never alter tool execution result due to a UI observer error.
                }
              }
              return undefined;
            },
          }),
        ],
      }),
    );
    registry.install(
      createPiSkillsExtension({
        getSkillDirs: () => [workflowSkillsDir],
        filterSkill: (skill) => skill.name === 'feishu-control',
        fileReadTool: 'bash',
      }),
    );

    const storage = await openNodeJsonlStorage(params.storageDir, BACKGROUND_CONTEXT);
    const harness = await Harness.open(
      storage,
      {
        models: () => {
          const eff = resolveEffectiveConfigFromLayers({
            globalConfig: this.store.readGlobalConfig(),
          });
          const resolved = resolveOrchestratorModel(
            this.models,
            eff.workflow.orchestrator,
          ).models;
          return withStreamingTurnObserver(
            resolved,
            () => sessionRef.current?.currentTurnEventHandler,
            () => sessionRef.current?.currentTextSnapshotHandler,
          );
        },
        registry,
        settings: () => {
          const eff = resolveEffectiveConfigFromLayers({
            globalConfig: this.store.readGlobalConfig(),
          });
          return resolveWorkflowRoleRuntimeOptions(eff.workflow.orchestrator)
            .harnessSettings;
        },
        env: () => new NodeExecutionEnv({ cwd: sessionRef.current?.cwd ?? cwd }),
      },
      BACKGROUND_CONTEXT,
    );

    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: modelRef,
        ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
        ...(runtimeOpts.compaction ? { compaction: runtimeOpts.compaction } : {}),
        ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
        cwd,
        instructions: params.instructions,
      },
    });
    if (existedOnDisk && !this.evictedSessionKeys.has(params.key)) {
      const preResumeLive = await harness.snapshot(
        LiveDoc,
        conversation.id,
        BACKGROUND_CONTEXT,
      );
      const preResumeInspect = await harness.inspect(BACKGROUND_CONTEXT);
      const hadUnfinishedPiRun =
        preResumeLive?.run !== undefined ||
        preResumeInspect.tasks.length > 0 ||
        preResumeInspect.submissions.length > 0;
      if (hadUnfinishedPiRun) {
        this.pendingStartupUnfinishedKeys.add(params.key);
        await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      }
    }
    this.evictedSessionKeys.delete(params.key);
    harness.resume();
    await conversation.configure(
      {
        cwd,
        model: modelRef,
        ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
        ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
        instructions: params.instructions,
      },
      BACKGROUND_CONTEXT,
    );

    const active: ActiveDurableSession = {
      key: params.key,
      storageDir: params.storageDir,
      harness,
      conversation,
      cwd,
      activeTurns: 0,
      interruptedByStop: false,
      currentTurnEnv: params.initialTurnEnv,
    };
    sessionRef.current = active;
    this.sessions.set(params.key, active);
    return active;
  }

  private async runTurnOnSession(
    session: ActiveDurableSession,
    prompt: string,
    turnEnv: Record<string, string>,
    instructions: string,
    onToolStep?: (stepDescription: string) => Promise<void>,
    onTextSnapshot?: (fullTextSoFar: string) => void,
    onTurnEvent?: StreamingTurnEventHandler,
  ): Promise<{ readonly text: string; readonly interrupted: boolean }> {
    this.cancelIdleTimer(session);
    session.activeTurns += 1;
    session.cwd = os.tmpdir();
    session.currentTurnEnv = turnEnv;
    session.currentToolStepHandler = onToolStep;
    session.currentTextSnapshotHandler = onTextSnapshot;
    session.currentTurnEventHandler = onTurnEvent;
    session.interruptedByStop = false;
    const turnAbortController = new AbortController();
    session.activeAbortController = turnAbortController;

    const effective = resolveEffectiveConfigFromLayers({
      globalConfig: this.store.readGlobalConfig(),
    });
    const orchRole = effective.workflow.orchestrator;
    const runtimeOpts = resolveWorkflowRoleRuntimeOptions(orchRole);
    const { modelRef } = resolveOrchestratorModel(this.models, orchRole);

    try {
      await session.conversation.configure(
        {
          cwd: session.cwd,
          model: modelRef,
          ...(runtimeOpts.thinkingLevel
            ? { thinkingLevel: runtimeOpts.thinkingLevel }
            : {}),
          ...(runtimeOpts.maxTurns !== undefined
            ? { maxTurns: runtimeOpts.maxTurns }
            : {}),
          instructions,
        },
        BACKGROUND_CONTEXT,
      );

      const submitCtx = withAbortSignal(turnAbortController.signal, BACKGROUND_CONTEXT);
      const submission = await session.conversation.submit(
        { type: 'input', content: prompt },
        submitCtx,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (
        session.interruptedByStop ||
        turnAbortController.signal.aborted ||
        (settled.status === 'unanswered' && settled.reason === 'aborted')
      ) {
        return { text: '', interrupted: true };
      }
      if (settled.status !== 'done' || settled.type !== 'input') {
        const reason =
          'reason' in settled &&
          typeof settled.reason === 'string' &&
          settled.reason.trim()
            ? settled.reason.trim()
            : `status=${settled.status}`;
        const detail =
          'detail' in settled && settled.detail !== undefined
            ? typeof settled.detail === 'string'
              ? settled.detail
              : JSON.stringify(settled.detail)
            : '';
        throw new Error(detail ? `${reason}: ${detail}` : reason);
      }
      const entry = await session.conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const message = entry?.model?.[0];
      if (!message) {
        throw new Error('Assistant produced no response entry.');
      }
      const text = contentText(message.content).trim();
      if (
        message.role === 'assistant' &&
        (message.stopReason === 'error' || message.stopReason === 'aborted') &&
        text.length === 0
      ) {
        if (session.interruptedByStop || message.stopReason === 'aborted') {
          return { text: '', interrupted: true };
        }
        const detail =
          typeof message.errorMessage === 'string' &&
          message.errorMessage.trim().length > 0
            ? message.errorMessage.trim()
            : `Model turn ended with stopReason=${message.stopReason}.`;
        throw new Error(detail);
      }
      return { text, interrupted: false };
    } finally {
      if (session.activeAbortController === turnAbortController) {
        session.activeAbortController = undefined;
      }
      session.activeTurns = Math.max(0, session.activeTurns - 1);
      session.currentToolStepHandler = undefined;
      session.currentTextSnapshotHandler = undefined;
      session.currentTurnEventHandler = undefined;
      if (this.sessions.get(session.key) === session) {
        this.armIdleTimer(session);
      }
    }
  }

  public async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const res = await this.tryHandleStreamingStopAction(event);
    if (res) {
      return res;
    }
    return {
      toast: { type: 'info', content: 'Stopped current execution' },
    };
  }

  public async tryHandleStreamingStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse | undefined> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === 'string' ? value.action : '';
    if (action !== STREAMING_CARD_ACTIONS.STOP) {
      return undefined;
    }

    const scope = typeof value.scope === 'string' ? value.scope.trim() : '';
    const rawSessionKey =
      typeof value.sessionKey === 'string' ? value.sessionKey.trim() : '';
    const openMessageId = event.context?.open_message_id?.trim() ?? '';

    let entry: ActiveBotStreamingEntry | undefined = rawSessionKey
      ? this.activeStreamingEntries.get(rawSessionKey)
      : undefined;

    if (!entry && scope === 'dm' && typeof value.openId === 'string' && value.openId.trim()) {
      entry = this.activeStreamingEntries.get(`dm:${value.openId.trim()}`);
    }
    if (
      !entry &&
      scope === 'unbound_group' &&
      typeof value.chatId === 'string' &&
      typeof value.threadId === 'string'
    ) {
      entry = this.activeStreamingEntries.get(
        `unbound:${value.chatId.trim()}:${value.threadId.trim()}`,
      );
    }
    if (!entry && openMessageId) {
      for (const candidate of this.activeStreamingEntries.values()) {
        if (candidate.streamSession.getMessageId() === openMessageId) {
          entry = candidate;
          break;
        }
      }
    }

    if (!entry && scope !== 'dm' && scope !== 'unbound_group') {
      return undefined;
    }

    const operatorId = event.operator?.open_id?.trim() ?? '';
    if (!operatorId) {
      return {
        toast: { type: 'error', content: 'Cannot verify operator identity.' },
      };
    }

    const effectiveScope = entry?.scope ?? (scope as 'dm' | 'unbound_group');
    if (effectiveScope === 'dm') {
      if (!this.isGlobalAdmin(operatorId)) {
        return {
          toast: {
            type: 'error',
            content: 'Permission denied: Only Global Admins may stop DM execution.',
          },
        };
      }
    } else if (effectiveScope === 'unbound_group') {
      const allowed =
        this.isGlobalAdmin(operatorId) ||
        (entry !== undefined && operatorId === entry.senderId);
      if (!allowed) {
        return {
          toast: {
            type: 'error',
            content: 'Permission denied: Only a Group Maintainer may stop initialization.',
          },
        };
      }
    }

    if (entry) {
      this.activeStreamingEntries.delete(entry.key);
      const durableSession = this.sessions.get(entry.key);
      if (durableSession) {
        durableSession.interruptedByStop = true;
        durableSession.activeAbortController?.abort(
          new Error('Interrupted by user stop request'),
        );
        await Promise.race([
          durableSession.conversation
            .abort(BACKGROUND_CONTEXT, { background: true })
            .catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      }
      if (!entry.streamSession.isClosed()) {
        await entry.streamSession.interrupt().catch(() => undefined);
      }
    }

    return {
      toast: { type: 'info', content: 'Stopped current execution' },
    };
  }

  private async deliverStreamingTurn(params: {
    readonly sessionKey: string;
    readonly senderId: string;
    readonly target:
      | { readonly kind: 'dm'; readonly openId: string }
      | {
          readonly kind: 'unbound_thread';
          readonly chatId: string;
          readonly threadId: string;
          readonly replyToMessageId: string;
        };
    readonly runTurn: (
      onToolStep: (stepDescription: string) => Promise<void>,
      onTextSnapshot: (fullTextSoFar: string) => void,
      onTurnEvent: StreamingTurnEventHandler,
    ) => Promise<{ readonly text: string; readonly interrupted?: boolean }>;
  }): Promise<string> {
    const client = this.getClient();
    const canStream = supportsStreamingCards(client);

    if (!canStream) {
      try {
        const { text, interrupted } = await params.runTurn(
          async () => undefined,
          () => undefined,
          async () => undefined,
        );
        if (interrupted) {
          return '';
        }
        const clean = text.trim();
        if (clean) {
          if (params.target.kind === 'dm') {
            await client.im.message.create({
              params: { receive_id_type: 'open_id' },
              data: {
                receive_id: params.target.openId,
                msg_type: 'text',
                content: JSON.stringify({ text: clean }),
              },
            });
          } else {
            const res = (await client.im.message.reply({
              path: { message_id: params.target.replyToMessageId },
              data: {
                msg_type: 'text',
                reply_in_thread: true,
                content: JSON.stringify({ text: clean }),
              },
            })) as { data?: { thread_id?: string } };
            if (res?.data?.thread_id) {
              this.registerUnboundThreadAlias?.(
                params.target.chatId,
                res.data.thread_id,
                params.target.threadId,
              );
            }
          }
        }
        return clean;
      } catch (error) {
        const fallback = `Sorry, I couldn't process that right now (${sanitizeFeishuErrorMessage(error)}).`;
        if (params.target.kind === 'dm') {
          await client.im.message.create({
            params: { receive_id_type: 'open_id' },
            data: {
              receive_id: params.target.openId,
              msg_type: 'text',
              content: JSON.stringify({ text: fallback }),
            },
          });
        } else {
          await client.im.message.reply({
            path: { message_id: params.target.replyToMessageId },
            data: {
              msg_type: 'text',
              reply_in_thread: true,
              content: JSON.stringify({ text: fallback }),
            },
          });
        }
        return fallback;
      }
    }

    const stopActionPayload: Record<string, unknown> =
      params.target.kind === 'dm'
        ? {
            scope: 'dm',
            openId: params.target.openId,
            sessionKey: params.sessionKey,
          }
        : {
            scope: 'unbound_group',
            chatId: params.target.chatId,
            threadId: params.target.threadId,
            sessionKey: params.sessionKey,
          };

    const lifecycleCallbacks = createActiveStreamLifecycleCallbacks({
      activeStreamsPath: this.store.paths.activeStreamsPath,
      key: params.sessionKey,
      scope: params.target.kind === 'dm' ? 'dm' : 'unbound_group',
      ...(params.target.kind === 'dm'
        ? { dmSenderId: params.target.openId }
        : { chatId: params.target.chatId, threadId: params.target.threadId }),
    });

    const streamSession = new StreamingReplyCardSession(client, {
      foldRegistry: this.foldRegistry,
      stopActionPayload,
      ...(lifecycleCallbacks ? { lifecycleCallbacks } : {}),
    });
    const started = await streamSession.start(
      params.target.kind === 'dm'
        ? {
            receiveOpenId: params.target.openId,
            initialStatus: 'Thinking...',
            foldRegistry: this.foldRegistry,
            stopActionPayload,
          }
        : {
            replyToMessageId: params.target.replyToMessageId,
            initialStatus: 'Thinking...',
            foldRegistry: this.foldRegistry,
            stopActionPayload,
          },
    );
    if (params.target.kind === 'dm' && started.messageId) {
      const existingDmCursor = this.store.readDmCursor(params.target.openId);
      if (!existingDmCursor) {
        this.store.advanceDmCursor(params.target.openId, {
          lastMessageId: started.messageId,
          lastCreateTimeMs: Date.now(),
        });
      }
    }
    if (params.target.kind === 'unbound_thread') {
      if (started.threadId) {
        this.registerUnboundThreadAlias?.(
          params.target.chatId,
          started.threadId,
          params.target.threadId,
        );
      }
      if (started.messageId) {
        this.registerUnboundThreadAlias?.(
          params.target.chatId,
          started.messageId,
          params.target.threadId,
        );
      }
    }

    const streamingEntry: ActiveBotStreamingEntry = {
      key: params.sessionKey,
      scope: params.target.kind === 'dm' ? 'dm' : 'unbound_group',
      senderId: params.senderId,
      ...(params.target.kind === 'dm'
        ? { openId: params.target.openId }
        : { chatId: params.target.chatId, threadId: params.target.threadId }),
      streamSession,
    };
    this.activeStreamingEntries.set(params.sessionKey, streamingEntry);

    try {
      const { text, interrupted } = await params.runTurn(
        async (stepDescription: string) => {
          await streamSession.reportToolStep(stepDescription);
        },
        (fullTextSoFar: string) => {
          streamSession.streamTextThrottled(fullTextSoFar);
        },
        async (event) => {
          await streamSession.handleTurnEvent(event);
        },
      );
      if (interrupted || streamSession.isClosed()) {
        if (!streamSession.isClosed()) {
          await streamSession.interrupt().catch(() => undefined);
        }
        return '';
      }
      const finalText = text.trim() || 'Completed.';
      if (!streamSession.hasBlocks()) {
        await streamSession.streamText(finalText);
      }
      await streamSession.complete(finalText);
      return finalText;
    } catch (error) {
      this.logger?.warn('FeishuBotSessionManager streaming turn failed', {
        target: params.target.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      const fallback = `Sorry, I couldn't process that right now (${sanitizeFeishuErrorMessage(error)}).`;
      if (!streamSession.isClosed()) {
        await streamSession.complete(fallback).catch(() => undefined);
      }
      return fallback;
    } finally {
      if (this.activeStreamingEntries.get(params.sessionKey) === streamingEntry) {
        this.activeStreamingEntries.delete(params.sessionKey);
      }
    }
  }

  public async handleDirectMessage(dm: DirectMessageEvent): Promise<string> {
    if (!this.isGlobalAdmin(dm.senderId)) {
      const redirect = buildNonAdminDmRedirectReply(this.getBotName?.());
      const client = this.getClient();
      await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: dm.senderId,
          msg_type: 'text',
          content: JSON.stringify({ text: redirect }),
        },
      });
      return redirect;
    }

    const key = `dm:${dm.senderId}`;
    const dmCreateTimeMs =
      dm.createTimeMs ??
      (Number.isFinite(Date.parse(dm.timestamp))
        ? Date.parse(dm.timestamp)
        : Date.now());
    this.store.advanceDmCursor(dm.senderId, {
      lastMessageId: dm.messageId,
      lastCreateTimeMs: dmCreateTimeMs,
      ...(dm.chatId.trim() ? { chatId: dm.chatId.trim() } : {}),
    });

    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const storageDir = this.store.paths.dmDurableDir(
        encodeDurableSessionKey(dm.senderId, 'openId'),
      );
      const tokenPayload: Omit<BotTurnTokenPayload, 'exp'> = {
        scope: 'dm',
        senderId: dm.senderId,
        chatId: dm.chatId,
        threadId: dm.chatId,
        rootMessageId: dm.messageId,
        messageId: dm.messageId,
      };
      const turnEnv = this.botControl.buildOrchestratorTurnEnv(tokenPayload);
      const instructions = buildGlobalAdminDmSystemPrompt(botMention);

      return this.deliverStreamingTurn({
        sessionKey: key,
        senderId: dm.senderId,
        target: { kind: 'dm', openId: dm.senderId },
        runTurn: async (onToolStep, onTextSnapshot, onTurnEvent) => {
          const session = await this.getOrOpenSession({
            key,
            storageDir,
            instructions,
            initialTurnEnv: turnEnv,
          });
          return this.runTurnOnSession(
            session,
            dm.text,
            turnEnv,
            instructions,
            onToolStep,
            onTextSnapshot,
            onTurnEvent,
          );
        },
      });
    });
  }

  public async handleUnboundGroupTurn(turn: UnboundGroupTurn): Promise<string> {
    const key = `unbound:${turn.chatId}:${turn.threadId}`;
    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const storageDir = this.store.paths.unboundDurableDir(
        encodeDurableSessionKey(`${turn.chatId}:${turn.threadId}`, 'unboundSession'),
      );
      let chatMap = this.unboundSessionsByChat.get(turn.chatId);
      if (!chatMap) {
        chatMap = new Map();
        this.unboundSessionsByChat.set(turn.chatId, chatMap);
      }
      chatMap.set(key, { key, threadId: turn.threadId, storageDir });

      const tokenPayload: Omit<BotTurnTokenPayload, 'exp'> = {
        scope: 'unbound_group',
        senderId: turn.senderId,
        chatId: turn.chatId,
        threadId: turn.threadId,
        rootMessageId: turn.rootMessageId,
        messageId: turn.messageId,
        ...(turn.eventId ? { eventId: turn.eventId } : {}),
      };
      const turnEnv = this.botControl.buildOrchestratorTurnEnv(tokenPayload);
      const instructions = buildUnboundGroupMaintainerSystemPrompt(botMention);

      return this.deliverStreamingTurn({
        sessionKey: key,
        senderId: turn.senderId,
        target: {
          kind: 'unbound_thread',
          chatId: turn.chatId,
          threadId: turn.threadId,
          replyToMessageId: turn.rootMessageId,
        },
        runTurn: async (onToolStep, onTextSnapshot, onTurnEvent) => {
          const session = await this.getOrOpenSession({
            key,
            storageDir,
            instructions,
            initialTurnEnv: turnEnv,
            unboundChatId: turn.chatId,
          });
          const { text: replyText, interrupted } = await this.runTurnOnSession(
            session,
            turn.text || 'hi',
            turnEnv,
            instructions,
            onToolStep,
            onTextSnapshot,
            onTurnEvent,
          );
          if (interrupted) {
            return { text: '', interrupted: true };
          }

          const boundNow = this.store.findProjectByChatId(turn.chatId);
          if (boundNow) {
            await this.cleanupUnboundChatSessions(turn.chatId, boundNow.name);
            try {
              const turnTimeMs = Number.isFinite(Date.parse(turn.timestamp))
                ? Date.parse(turn.timestamp)
                : Date.now();
              const inferredFeishuThreadId = normalizeFeishuThreadContainerId(
                turn.threadId,
              );
              this.store.advanceThreadCursor(boundNow.name, turn.threadId, {
                lastMessageId: turn.messageId,
                lastCreateTimeMs: turnTimeMs,
                chatId: turn.chatId,
                ...(inferredFeishuThreadId
                  ? { feishuThreadId: inferredFeishuThreadId }
                  : {}),
              });
            } catch {
              // Non-fatal cursor initialization after unbound -> bound promotion.
            }
            return {
              text: replyText.trim() || `Initialized project \`${boundNow.name}\`.`,
            };
          }
          return { text: replyText };
        },
      });
    });
  }

  public async cleanupUnboundChatSessions(
    chatId: string,
    boundProjectId?: string,
  ): Promise<void> {
    const cleanChatId = chatId.trim();
    if (!cleanChatId) {
      return;
    }
    const tracked = this.unboundSessionsByChat.get(cleanChatId);
    this.unboundSessionsByChat.delete(cleanChatId);
    await migrateAndCleanupUnboundChatSessions({
      store: this.store,
      chatId: cleanChatId,
      ...(boundProjectId ? { boundProjectId } : {}),
      ...(tracked ? { trackedEntries: tracked.values() } : {}),
      activeSessionKeys: [...this.sessions.keys()],
      getSessionStorageDir: (key) => this.sessions.get(key)?.storageDir,
      closeSession: (key) => this.closeSession(key),
      logger: this.logger,
    });
  }

  public async inspectAndAbortDmStartupState(
    openId: string,
  ): Promise<{ readonly hadUnfinishedRun: boolean }> {
    const cleanOpenId = openId.trim();
    if (!cleanOpenId || !this.isGlobalAdmin(cleanOpenId)) {
      return { hadUnfinishedRun: false };
    }
    const storageDir = this.store.paths.dmDurableDir(
      encodeDurableSessionKey(cleanOpenId, 'openId'),
    );
    if (!(await isRegularFile(path.join(storageDir, 'main.jsonl')))) {
      return { hadUnfinishedRun: false };
    }
    const key = `dm:${cleanOpenId}`;
    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const instructions = buildGlobalAdminDmSystemPrompt(botMention);
      const turnEnv = this.botControl.buildOrchestratorTurnEnv({
        scope: 'dm',
        senderId: cleanOpenId,
        chatId: cleanOpenId,
        threadId: cleanOpenId,
        rootMessageId: cleanOpenId,
        messageId: cleanOpenId,
      });
      const session = await this.getOrOpenSession({
        key,
        storageDir,
        instructions,
        initialTurnEnv: turnEnv,
      });
      const hadUnfinishedRun = this.pendingStartupUnfinishedKeys.delete(key);
      this.armIdleTimer(session);
      return { hadUnfinishedRun };
    });
  }

  public async recoverAdminDmSession(input: {
    readonly openId: string;
    readonly chatId?: string;
    readonly anchorMessageId?: string;
    readonly wasInterruptedMidTurn: boolean;
    readonly orchestratorTurnInterrupted: boolean;
    readonly missedMessages: readonly MissedOfflineFeishuMessage[];
  }): Promise<string> {
    if (!this.isGlobalAdmin(input.openId)) {
      return '';
    }
    const key = `dm:${input.openId}`;
    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const storageDir = this.store.paths.dmDurableDir(
        encodeDurableSessionKey(input.openId, 'openId'),
      );
      const effectiveChatId = input.chatId?.trim() || input.openId;
      const effectiveAnchor =
        input.missedMessages.at(-1)?.messageId ||
        input.anchorMessageId?.trim() ||
        effectiveChatId;
      const turnEnv = this.botControl.buildOrchestratorTurnEnv({
        scope: 'dm',
        senderId: input.openId,
        chatId: effectiveChatId,
        threadId: effectiveChatId,
        rootMessageId: effectiveAnchor,
        messageId: effectiveAnchor,
      });
      const instructions = buildGlobalAdminDmSystemPrompt(botMention);
      const wakePrompt = buildRecoveryWakePrompt({
        scope: 'dm',
        wasInterruptedMidTurn: input.wasInterruptedMidTurn,
        orchestratorTurnInterrupted: input.orchestratorTurnInterrupted,
        missedMessages: input.missedMessages,
      });

      return this.deliverStreamingTurn({
        sessionKey: key,
        senderId: input.openId,
        target: { kind: 'dm', openId: input.openId },
        runTurn: async (onToolStep, onTextSnapshot, onTurnEvent) => {
          const session = await this.getOrOpenSession({
            key,
            storageDir,
            instructions,
            initialTurnEnv: turnEnv,
          });
          this.pendingStartupUnfinishedKeys.delete(key);
          return this.runTurnOnSession(
            session,
            wakePrompt,
            turnEnv,
            instructions,
            onToolStep,
            onTextSnapshot,
            onTurnEvent,
          );
        },
      });
    });
  }

  private async closeSession(key: string): Promise<void> {
    const active = this.sessions.get(key);
    this.sessions.delete(key);
    if (active) {
      this.evictedSessionKeys.add(key);
      this.cancelIdleTimer(active);
      await active.harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  }

  public async dispose(): Promise<void> {
    this.unregisterStopHandler();
    this.pendingStartupUnfinishedKeys.clear();
    const activeEntries = [...this.activeStreamingEntries.values()];
    this.activeStreamingEntries.clear();
    await Promise.allSettled(
      activeEntries.map((e) =>
        e.streamSession.isClosed() ? Promise.resolve() : e.streamSession.interrupt(),
      ),
    );
    const keys = [...this.sessions.keys()];
    await Promise.all(keys.map((key) => this.closeSession(key)));
  }
}

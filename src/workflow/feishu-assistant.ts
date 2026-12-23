import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import { Type } from 'typebox';
import {
  resolveWorkflowRoleRuntimeOptions,
  withRoleBaseUrlModels,
  withStreamingTextObserver,
} from '../agents/orchestrator.js';
import { createPiSkillsExtension } from '../agents/skills-extension.js';
import { ensurePlatformSkillsStaged } from '../agents/subagents.js';
import { StreamingReplyCardSession } from '../feishu/cards/index.js';
import type { DirectMessageEvent } from '../feishu/gateway/router.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import type {
  FeishuSdkClient,
  RoutedOrchestratorTurn,
  UnboundGroupTurn,
} from '../feishu/types.js';
import {
  resolveEffectiveConfigFromLayers,
  type ResolvedWorkflowRoleConfig,
  type SpecovoStore,
} from '../storage/index.js';
import type { BotControlServer, BotTurnTokenPayload } from './bot-control.js';
import type { WorkflowLogger } from './types.js';

const execFileAsync = promisify(execFile);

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
  readonly onDeferredOnboardingTurn?: (turn: RoutedOrchestratorTurn) => Promise<void>;
  readonly logger?: WorkflowLogger;
}

interface ActiveDurableSession {
  readonly storageDir: string;
  readonly harness: Harness;
  readonly conversation: Conversation;
  currentTurnEnv: Record<string, string>;
  currentToolStepHandler?: (stepDescription: string) => Promise<void>;
  currentTextSnapshotHandler?: (fullTextSoFar: string) => void;
}

function supportsStreamingCards(client: FeishuSdkClient): boolean {
  const cardkit = (client as Partial<FeishuSdkClient>).cardkit?.v1;
  return (
    typeof cardkit?.card?.create === 'function' &&
    typeof cardkit?.card?.update === 'function' &&
    typeof cardkit?.card?.settings === 'function' &&
    typeof cardkit?.cardElement?.content === 'function'
  );
}

function formatSafeToolStep(command: string): string {
  const firstLine = command.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const sanitized = sanitizeFeishuErrorMessage(firstLine);
  const clipped = sanitized.length > 72 ? `${sanitized.slice(0, 71)}…` : sanitized;
  return clipped ? `Running: ${clipped}` : 'Running control command…';
}

function encodeSessionKey(raw: string): string {
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function formatBotMention(botName?: string): string {
  const clean = botName?.trim();
  return clean ? `@${clean}` : '@SpecOvO';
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

/**
 * Executes a `specovo-bot` bash command inside an outer Linux `bwrap` sandbox:
 * - Root filesystem is strictly read-only (`--ro-bind / /`)
 * - Fresh `--tmpfs /tmp` with ONLY the host-signed `SPECOVO_BOT_SOCK` bind-mounted
 * - Entire `SPECOVO_HOME` (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `state/`)
 *   and host `~/.pi` (`~/.pi/agent/auth.json`) are masked by read-only `tmpfs`
 * - Fails closed if `bwrap` cannot run (never falls back to unsandboxed host `/bin/bash`).
 */
async function executeScopedControlBash(params: {
  readonly command: string;
  readonly specovoHome: string;
  readonly turnEnv: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const hostHome = os.homedir();
  const piDir = path.join(hostHome, '.pi');
  const resolvedSpecovoHome = path.resolve(params.specovoHome);
  const feishuControlSkillDir = path.join(
    resolvedSpecovoHome,
    'skills',
    'workflow',
    'feishu-control',
  );
  const resolvedSock = params.turnEnv.SPECOVO_BOT_SOCK
    ? path.resolve(params.turnEnv.SPECOVO_BOT_SOCK)
    : undefined;

  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--bind',
    '/proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    resolvedSpecovoHome,
  ];

  // Expose ONLY the read-only `feishu-control` skill inside the masked SPECOVO_HOME
  // BEFORE remounting SPECOVO_HOME read-only, so the session can read its own SKILL.md
  // while `.env`, `auth.json`, `config.jsonc`, `feishu.jsonc`, and `state/` remain completely invisible.
  try {
    await fs.access(feishuControlSkillDir);
    bwrapArgs.push('--ro-bind', feishuControlSkillDir, feishuControlSkillDir);
  } catch {
    // Skill directory absent; nothing to mount.
  }

  bwrapArgs.push('--remount-ro', resolvedSpecovoHome);

  // Also mask host `~/.pi` and host `lark-cli` credential stores when present on disk.
  const hostSecretDirs = [
    piDir,
    path.join(hostHome, '.lark-cli'),
    path.join(hostHome, '.local', 'share', 'lark-cli'),
    path.join(hostHome, '.config', 'lark-cli'),
  ];
  const customPiDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (customPiDir) {
    hostSecretDirs.push(path.resolve(customPiDir));
  }
  const maskedSet = new Set<string>([resolvedSpecovoHome]);
  for (const dir of hostSecretDirs) {
    const resolvedDir = path.resolve(dir);
    if (maskedSet.has(resolvedDir)) {
      continue;
    }
    maskedSet.add(resolvedDir);
    try {
      await fs.access(resolvedDir);
      bwrapArgs.push('--tmpfs', resolvedDir, '--remount-ro', resolvedDir);
    } catch {
      // Absent on host; nothing to mask.
    }
  }

  if (resolvedSock) {
    try {
      await fs.access(resolvedSock);
      bwrapArgs.push('--bind', resolvedSock, resolvedSock);
    } catch {
      // Missing socket will cleanly fail inside specovo-bot.
    }
  }

  bwrapArgs.push('--chdir', '/tmp', '--', '/bin/bash', '-c', params.command);

  const safeEnv: Record<string, string> = {
    HOME: '/tmp',
    LANG: process.env.LANG ?? 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    ...params.turnEnv,
  };
  try {
    const { stdout, stderr } = await execFileAsync('/usr/bin/bwrap', bwrapArgs, {
      cwd: '/tmp',
      env: safeEnv,
      timeout: params.timeoutMs ?? 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? String(err)),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

/**
 * Unified `pi-durable` session manager for Feishu Bot DM and unbound-group threads:
 * - **1 persistent `pi-durable` JSONL session per DM user** (`SPECOVO_HOME/state/dm/<base64url(openId)>/`)
 *   surviving daemon restarts and inheriting `workflow.orchestrator` compaction/retry/stream settings
 *   from `config.jsonc` (zero hardcoded message-count or turn-count caps)
 * - **1 persistent `pi-durable` JSONL session per unbound-group onboarding thread**
 * - **Zero bespoke LLM tools**: uses ONLY `bash` + the progressive-disclosure `feishu-control` skill
 *   calling the private `specovo-bot` CLI (`status`, `card`, `workflow`) over a host-signed Unix socket.
 */
export class FeishuBotSessionManager {
  private readonly store: SpecovoStore;
  private readonly models: Models;
  private readonly botControl: BotControlServer;
  private readonly getClient: (projectId?: string) => FeishuSdkClient;
  private readonly getBotName?: () => string | undefined;
  private readonly registerUnboundThreadAlias?: FeishuBotSessionManagerOptions['registerUnboundThreadAlias'];
  private readonly onDeferredOnboardingTurn?: FeishuBotSessionManagerOptions['onDeferredOnboardingTurn'];
  private readonly logger?: WorkflowLogger;

  private readonly sessions = new Map<string, ActiveDurableSession>();
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private workflowSkillsDir: string | undefined;

  public constructor(options: FeishuBotSessionManagerOptions) {
    this.store = options.store;
    this.models = options.models;
    this.botControl = options.botControl;
    this.getClient = options.getClient;
    this.getBotName = options.getBotName;
    this.registerUnboundThreadAlias = options.registerUnboundThreadAlias;
    this.onDeferredOnboardingTurn = options.onDeferredOnboardingTurn;
    this.logger = options.logger;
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
  }): Promise<ActiveDurableSession> {
    const existing = this.sessions.get(params.key);
    if (existing) {
      existing.currentTurnEnv = params.initialTurnEnv;
      return existing;
    }

    await fs.mkdir(params.storageDir, { recursive: true, mode: 0o700 });
    const cwd = os.tmpdir();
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
        'Execute `specovo-bot` commands (status, card, init, start) inside the bwrap-isolated turn-scoped control environment.',
      parameters: Type.Object({
        command: Type.String({ minLength: 1 }),
        timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 60000 })),
      }),
      execute: async (rawArgs) => {
        const args = rawArgs as { command: string; timeoutMs?: number };
        await sessionRef.current?.currentToolStepHandler?.(formatSafeToolStep(args.command));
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

    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: 'specovo-feishu-bot-session',
        tools: [bashTool],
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
          const resolved = resolveOrchestratorModel(this.models, eff.workflow.orchestrator).models;
          return withStreamingTextObserver(
            resolved,
            () => sessionRef.current?.currentTextSnapshotHandler,
          );
        },
        registry,
        settings: () => {
          const eff = resolveEffectiveConfigFromLayers({
            globalConfig: this.store.readGlobalConfig(),
          });
          return resolveWorkflowRoleRuntimeOptions(eff.workflow.orchestrator).harnessSettings;
        },
        env: () => new NodeExecutionEnv({ cwd }),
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
    harness.resume();
    await conversation.configure(
      {
        model: modelRef,
        ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
        ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
        instructions: params.instructions,
      },
      BACKGROUND_CONTEXT,
    );

    const active: ActiveDurableSession = {
      storageDir: params.storageDir,
      harness,
      conversation,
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
    onToolStep?: (stepDescription: string) => Promise<void>,
    onTextSnapshot?: (fullTextSoFar: string) => void,
  ): Promise<string> {
    session.currentTurnEnv = turnEnv;
    session.currentToolStepHandler = onToolStep;
    session.currentTextSnapshotHandler = onTextSnapshot;

    // Refresh model & runtime options on every turn in case Global Config Card changed them!
    const effective = resolveEffectiveConfigFromLayers({
      globalConfig: this.store.readGlobalConfig(),
    });
    const orchRole = effective.workflow.orchestrator;
    const runtimeOpts = resolveWorkflowRoleRuntimeOptions(orchRole);
    const { modelRef } = resolveOrchestratorModel(this.models, orchRole);

    try {
      await session.conversation.configure(
        {
          model: modelRef,
          ...(runtimeOpts.thinkingLevel ? { thinkingLevel: runtimeOpts.thinkingLevel } : {}),
          ...(runtimeOpts.maxTurns !== undefined ? { maxTurns: runtimeOpts.maxTurns } : {}),
        },
        BACKGROUND_CONTEXT,
      );

      const submission = await session.conversation.submit(
        { type: 'input', content: prompt },
        BACKGROUND_CONTEXT,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      if (settled.status !== 'done' || settled.type !== 'input') {
        const reason =
          'reason' in settled && typeof settled.reason === 'string' && settled.reason.trim()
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
        const detail =
          typeof message.errorMessage === 'string' && message.errorMessage.trim().length > 0
            ? message.errorMessage.trim()
            : `Model turn ended with stopReason=${message.stopReason}.`;
        throw new Error(detail);
      }
      return text;
    } finally {
      session.currentToolStepHandler = undefined;
      session.currentTextSnapshotHandler = undefined;
    }
  }

  /**
   * Executes a DM or unbound-group turn using the exact same CardKit 2.0 Markdown
   * `StreamingReplyCardSession` used by bound project groups (falling back to plain text
   * only when a minimal mock client omits `cardkit.v1`).
   */
  private async deliverStreamingTurn(params: {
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
    ) => Promise<{ readonly text: string }>;
  }): Promise<string> {
    const client = this.getClient();
    const canStream = supportsStreamingCards(client);

    if (!canStream) {
      try {
        const { text } = await params.runTurn(
          async () => undefined,
          () => undefined,
        );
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

    const streamSession = new StreamingReplyCardSession(client);
    const started = await streamSession.start(
      params.target.kind === 'dm'
        ? { receiveOpenId: params.target.openId, initialStatus: 'Thinking...' }
        : { replyToMessageId: params.target.replyToMessageId, initialStatus: 'Thinking...' },
    );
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

    try {
      const { text } = await params.runTurn(
        async (stepDescription: string) => {
          await streamSession.reportToolStep(stepDescription);
        },
        (fullTextSoFar: string) => {
          streamSession.streamTextThrottled(fullTextSoFar);
        },
      );
      const finalText = text.trim() || 'Completed.';
      await streamSession.streamText(finalText);
      await streamSession.complete(finalText);
      return finalText;
    } catch (error) {
      this.logger?.warn('FeishuBotSessionManager streaming turn failed', {
        target: params.target.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      const fallback = `Sorry, I couldn't process that right now (${sanitizeFeishuErrorMessage(error)}).`;
      await streamSession.streamText(fallback).catch(() => undefined);
      await streamSession.complete(fallback).catch(() => undefined);
      return fallback;
    }
  }

  /**
   * Handles all non-`/claim` Bot Direct Messages (`p2p`) inside a persistent per-user
   * `pi-durable` JSONL session (`SPECOVO_HOME/state/dm/<base64url(senderId)>/`),
   * delivering replies via CardKit 2.0 Markdown streaming cards.
   */
  public async handleDirectMessage(dm: DirectMessageEvent): Promise<string> {
    const key = `dm:${dm.senderId}`;
    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const storageDir = path.join(
        this.store.homeDir,
        'state',
        'dm',
        encodeSessionKey(dm.senderId),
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

      const instructions = [
        `You are SpecOvO (${botMention}), a helpful Spec-as-Source AI engineering assistant in Feishu/Lark Direct Messages.`,
        'Always reply concisely and naturally in the user’s language.',
        'Follow the `feishu-control` skill strictly:',
        '- Users interact entirely in natural language (NEVER instruct them to type rigid commands like `/config`, `bind`, or `board`).',
        '- NEVER expose host filesystem paths or internal filenames (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `/home/...`) in replies.',
        '- Use `bash` with `specovo-bot status [--project <project>] [--workflow <slug>]` to inspect projects and workflows this user belongs to, `specovo-bot card config [--project <project>]` to open Global or Project Config Cards, `specovo-bot card dashboard --project <project>` to open a project Dashboard Card, and `specovo-bot card approval --workflow <slug> --project <project>` when a Maintainer asks for an approval card.',
        `- Explain naturally when asked what you can do: right here in DM they can chat with you, check status of their projects/workflows, or open Global/Project Config & Dashboard cards; in a new Feishu group they can add ${botMention} and give a project name (to create a new repo) or a remote Git URL (to connect an existing repo); in a bound project group they can mention ${botMention} to ask questions, open Project Config/Dashboard cards, or start new feature/bug workflows.`,
      ].join('\n');

      return this.deliverStreamingTurn({
        target: { kind: 'dm', openId: dm.senderId },
        runTurn: async (onToolStep, onTextSnapshot) => {
          const session = await this.getOrOpenSession({
            key,
            storageDir,
            instructions,
            initialTurnEnv: turnEnv,
          });
          const text = await this.runTurnOnSession(
            session,
            dm.text,
            turnEnv,
            onToolStep,
            onTextSnapshot,
          );
          return { text };
        },
      });
    });
  }

  /**
   * Handles natural-language conversation with a `globalAdmin` in an unbound Feishu group
   * inside a persistent per-thread `pi-durable` session, invoking `specovo-bot init` and
   * delivering replies via CardKit 2.0 Markdown streaming cards.
   */
  public async handleUnboundGroupTurn(turn: UnboundGroupTurn): Promise<string> {
    const key = `unbound:${turn.chatId}:${turn.threadId}`;
    return this.enqueue(key, async () => {
      const botMention = formatBotMention(this.getBotName?.());
      const storageDir = path.join(
        this.store.homeDir,
        'state',
        'unbound',
        encodeSessionKey(`${turn.chatId}:${turn.threadId}`),
      );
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

      const instructions = [
        `You are SpecOvO (${botMention}) helping a Global Admin initialize this unbound Feishu group with a project repository.`,
        'Always reply concisely and naturally in the user’s language.',
        'Follow the `feishu-control` skill strictly:',
        '- NEVER ask users to memorize rigid CLI syntax and NEVER reveal server filesystem paths.',
        '- Explain clearly when needed: to create a brand-new repository, they just give a short project name (e.g. `demo-calc`); to connect an existing remote repository, they paste its remote Git URL (`https://...`, `ssh://...`, `git@...`).',
        '- Once they provide a project name or remote Git URL, immediately run `specovo-bot init <project> [--repo <git-url>] [--branch <branch>]` via `bash`.',
        '- If `specovo-bot init` succeeds, Day-0 Spec onboarding has already started in this thread — reply with a single concise confirmation sentence.',
      ].join('\n');

      const resultText = await this.deliverStreamingTurn({
        target: {
          kind: 'unbound_thread',
          chatId: turn.chatId,
          threadId: turn.threadId,
          replyToMessageId: turn.rootMessageId,
        },
        runTurn: async (onToolStep, onTextSnapshot) => {
          const session = await this.getOrOpenSession({
            key,
            storageDir,
            instructions,
            initialTurnEnv: turnEnv,
          });
          const replyText = await this.runTurnOnSession(
            session,
            turn.text || 'hi',
            turnEnv,
            onToolStep,
            onTextSnapshot,
          );

          const boundNow = this.store.findProjectByChatId(turn.chatId);
          if (boundNow) {
            await this.closeSession(key);
            return {
              text:
                replyText.trim() ||
                `Initialized project \`${boundNow.id}\` (branch: \`${boundNow.baseBranch}\`).`,
            };
          }
          return { text: replyText };
        },
      });

      // Run Day-0 onboarding sequentially AFTER Card #1 completes cleanly (zero nested streaming race / zero socket timeout).
      const pendingOnboarding = this.botControl.takePendingOnboardingTurn(turn.chatId);
      if (pendingOnboarding && this.onDeferredOnboardingTurn) {
        await this.onDeferredOnboardingTurn(pendingOnboarding);
      }

      return resultText;
    });
  }

  private async closeSession(key: string): Promise<void> {
    const active = this.sessions.get(key);
    this.sessions.delete(key);
    if (active) {
      await active.harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  }

  public async dispose(): Promise<void> {
    const keys = [...this.sessions.keys()];
    await Promise.all(keys.map((key) => this.closeSession(key)));
  }
}

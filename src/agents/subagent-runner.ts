import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai';
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type HarnessSettings,
  type ModelRef,
  type Storage,
} from '@earendil-works/pi-durable';
import { createFitImagesExtension } from '@earendil-works/pi-durable/images/fit';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  DEFAULT_WORKFLOW_WEB_ENABLED,
  type ResolvedWorkflowRoleConfig,
  type ResolvedWorkflowWebConfig,
} from '../storage/index.js';
import { SUBAGENT_VISIBLE_SKILL_NAMES } from '../storage/curated-skills.js';
import { createSpecovoPaths } from '../storage/paths.js';
import type {
  DisplayPathRoots,
  StreamingTurnEventHandler,
} from '../storage/turn-events.js';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import {
  abortHalfOpenDurableRunIfPresent,
  createToolStreamingHook,
  emitTurnEventSafe,
  submitAndCommitTurnWithSteerDrain,
  withStreamingTurnObserver,
} from './durable-turn.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { getSharedNodeImageProcessor } from './images.js';
import {
  SendMessageParametersSchema,
  formatSubagentTaskPrompt,
} from './mailbox-registry.js';
import { buildGenericSubagentSystemPrompt } from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import { ensurePlatformSkillsStaged } from './subagents.js';
import { createWebAccessExtension } from './web-access.js';
import {
  AgentRuntimeError,
  generateShortAgentId,
  isValidShortAgentId,
  type DurableConversationRef,
  type MailboxDelivery,
  type NestedSubagentEventMeta,
  type OrchestratorThinkingLevel,
  type ResolvedDevelopmentRoles,
  type SandboxedBashExecutor,
  type SubagentStatus,
  type WorkflowCompactionSettings,
} from './types.js';

/** Tool-only allowlist (11 skills: `coding-harnesses`, `herdr`, `doc-reader`, and 8 curated `lark-*` skills) exposed to `Subagent`. */
const SUBAGENT_ALLOWED_SKILL_SET: ReadonlySet<string> = new Set(SUBAGENT_VISIBLE_SKILL_NAMES);

export interface GenericSubagentOptions {
  /** 6-char agent ID (`^[a-z0-9]{6}$`); generated automatically if omitted. */
  readonly id?: string;
  /** 6-char parent ID (`^[a-z0-9]{6}$`); generated automatically if omitted. */
  readonly parentId?: string;
  /** Short one-line title for this subagent task. */
  readonly description?: string;
  /** When `true`, resumes the existing persistent conversation instead of wrapping `task` in `<subagent_context>`. */
  readonly isResume?: boolean;
  /** Persistent JSONL storage directory (`projects/<project>/durable/<base64url(threadId)>/subagents/<id>/`). */
  readonly durableDir?: string;
  /** Optional in-memory storage instance (reused across resumes when `durableDir` is omitted). */
  readonly storage?: MemoryStorage;
  /** Orchestrator toolCallId (`subagent_spawn` or `send_message`) for nested StreamingReplyCard grouping. */
  readonly parentToolCallId?: string;
  readonly projectId: string;
  readonly chatId?: string;
  readonly task: string;
  readonly mode?: 'sync' | 'async';
  /** Prompt-level reconnaissance hint; does NOT cripple `write`/`edit` tools inside the project sandbox. */
  readonly readOnly?: boolean;
  readonly label?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
  readonly cwd: string;
  readonly repoPath?: string;
  readonly readableRoots?: readonly string[];
  readonly writableRoots?: readonly string[];
  readonly readOnlyPaths?: readonly string[];
  readonly maskedRoots?: readonly string[];
  readonly bashExecutor: SandboxedBashExecutor;
  readonly imageProcessor?: ImageProcessor;
  readonly specovoHome?: string;
  readonly workflowSkillsDirPath?: string;
  readonly subagentSkillsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly webConfig?: ResolvedWorkflowWebConfig;
  readonly resolveWebConfig?: () => ResolvedWorkflowWebConfig;
  readonly activeRoleConfig?: Pick<
    ResolvedWorkflowRoleConfig,
    'provider' | 'model' | 'apiKeyEnvVar'
  >;
  readonly resolveEffectiveEnv?: () => NodeJS.ProcessEnv;
  readonly artifactsDirPath?: string;
  readonly changeSlug?: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly authorConversationId?: DurableConversationRef;
  readonly maxTurns?: number;
  /** Invoked when `Subagent` calls `send_message({ id: parentId, message })`. */
  readonly onSendMessage?: (delivery: MailboxDelivery) => void | Promise<void>;
  /** Live observer getter forwarding nested `thinking_*`, `tool_*`, `text_*`, and `subagent_*` events. */
  readonly getTurnEventObserver?: () => StreamingTurnEventHandler | undefined;
  readonly signal?: AbortSignal;
  readonly context?: Context;
  readonly now?: () => number;
}

export interface GenericSubagentResult {
  readonly subagentId: string;
  readonly parentId: string;
  readonly description: string;
  readonly subagentConversationId: string;
  readonly status: SubagentStatus;
  readonly blankInitialTranscriptVerified: boolean;
  readonly answerText: string;
  readonly transcriptEntryCount: number;
  readonly elapsedMs: number;
  readonly label?: string;
  readonly mode: 'sync' | 'async';
  readonly readOnly: boolean;
}

export interface GenericSubagentHandle {
  readonly subagentId: string;
  readonly parentId: string;
  readonly description: string;
  readonly subagentConversationId: string;
  readonly changeSlug: string;
  readonly durableDir?: string;
  readonly storage?: MemoryStorage;
  readonly label?: string;
  readonly mode: 'sync' | 'async';
  readonly readOnly: boolean;
  isRunning(): boolean;
  isFinishing(): boolean;
  /** Steers a running `Subagent` via `whenBusy: 'steer', whenIdle: 'reject'`. */
  steer(content: string): Promise<boolean>;
  /** Aborts an active run cleanly into `interrupted` state (never disposes Herdr). */
  interrupt(): Promise<void>;
  /** Aborts an active run cleanly into `stopped` state. */
  stop(): Promise<void>;
  cancel(): Promise<void>;
  readonly result: Promise<GenericSubagentResult>;
}

/**
 * Launches (or resumes) a persistent 6-char ID `@earendil-works/pi-durable` `Subagent`
 * modeled on `@zaberchann/pi-subagents` (`maxDepth = 1`).
 */
export async function startGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentHandle> {
  const mode: 'sync' | 'async' = options.mode ?? 'async';
  const effectiveReadOnly = options.readOnly ?? false;
  const isResume = options.isResume === true;
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const changeSlug = options.changeSlug ?? 'generic';
  const activeWorktree = options.worktreePath;

  const subagentId =
    options.id && isValidShortAgentId(options.id) ? options.id : generateShortAgentId();
  let parentId =
    options.parentId && isValidShortAgentId(options.parentId)
      ? options.parentId
      : generateShortAgentId();
  while (parentId === subagentId) {
    parentId = generateShortAgentId();
  }
  const normalizedDescription = (options.description ?? options.label ?? 'Subagent task')
    .trim()
    .replace(/\s+/g, ' ');

  if (
    options.authorConversationId !== undefined &&
    subagentId === String(options.authorConversationId)
  ) {
    throw new AgentRuntimeError(
      'SELF_AUDIT_FORBIDDEN',
      'Subagent ID must never reuse Orchestrator ID',
    );
  }

  const resolvedHome = options.specovoHome ? path.resolve(options.specovoHome) : undefined;
  const specovoPaths = resolvedHome ? createSpecovoPaths(resolvedHome) : undefined;
  const stagedDirs = resolvedHome ? ensurePlatformSkillsStaged(resolvedHome) : undefined;
  const resolvedWorkflowSkillsDir = options.workflowSkillsDirPath ?? stagedDirs?.workflowSkillsDir;
  const resolvedSubagentSkillsDir = options.subagentSkillsDirPath ?? stagedDirs?.subagentSkillsDir;
  const resolvedDevelopmentSkillsDir =
    options.developmentSkillsDirPath ?? stagedDirs?.developmentSkillsDir;

  const sandboxRoots = buildProjectSandboxRoots({
    specovoHome: resolvedHome,
    projectId: options.projectId,
    repoPath: options.repoPath,
    worktreePath: activeWorktree,
    artifactsDirPath: options.artifactsDirPath,
    skillDirs: [resolvedWorkflowSkillsDir, resolvedSubagentSkillsDir],
    extraReadableRoots: options.readableRoots,
    extraWritableRoots: options.writableRoots,
    extraReadOnlyPaths: options.readOnlyPaths,
    maskedRoots: options.maskedRoots,
    cwd: options.cwd,
  });

  const buildDisplayPathRoots = (): DisplayPathRoots => ({
    ...(specovoPaths
      ? {
          specovoHome: specovoPaths.homeDir,
          skillsDir: specovoPaths.skillsDir,
          projectDir: specovoPaths.projectDir(options.projectId),
        }
      : {}),
    ...(options.repoPath ? { repoPath: path.resolve(options.repoPath) } : {}),
    ...(activeWorktree ? { worktreePath: path.resolve(activeWorktree) } : {}),
  });

  const eventMeta: NestedSubagentEventMeta = {
    subagentId,
    subagentDescription: normalizedDescription,
    ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
  };

  const abortController = new AbortController();
  let cancelMode: 'interrupted' | 'stopped' | undefined;
  const onExternalAbort = (): void => {
    if (!cancelMode) {
      cancelMode = 'stopped';
    }
    if (!abortController.signal.aborted) {
      abortController.abort(options.signal?.reason);
    }
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let running = true;
  let finishing = false;
  let harnessClosed = false;
  let lastSentParentMessage = '';

  const buildBashEnv = (): Readonly<Record<string, string>> | undefined => {
    const herdrEnv = options.herdrController?.getClientEnv();
    if (!herdrEnv && !options.extraBashEnv) {
      return undefined;
    }
    const merged: Record<string, string> = {
      ...(herdrEnv ? { HERDR_ENV: '1', ...herdrEnv } : {}),
      ...(options.extraBashEnv ?? {}),
    };
    // Subagent must never receive Orchestrator's turn-signed `specovo-bot` control credentials.
    delete merged.SPECOVO_BOT_SOCK;
    delete merged.SPECOVO_BOT_TOKEN;
    return merged;
  };

  const unifiedBashTool = createUnifiedBwrapBashTool({
    bashExecutor: options.bashExecutor,
    getExecutionTarget: async () => {
      if (
        options.herdrController &&
        typeof options.herdrController.ensureStarted === 'function' &&
        (typeof options.herdrController.isDisposed !== 'function' ||
          !options.herdrController.isDisposed()) &&
        (!options.herdrController.isDaemonRunning() ||
          (typeof options.herdrController.getWorkspaceBinding === 'function' &&
            !options.herdrController.getWorkspaceBinding().workspaceId))
      ) {
        await options.herdrController.ensureStarted(abortController.signal).catch(() => undefined);
      }
      return {
        projectId: options.projectId,
        callerRole: 'subagent_internal',
        cwd: options.cwd,
        changeSlug: options.changeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        env: buildBashEnv(),
      };
    },
  });

  const sendMessageTool = defineTool({
    name: 'send_message',
    description:
      'Send a non-blocking message to your parent agent. Use this to relay a question, blocker, or intermediate update without ending your session.',
    parameters: SendMessageParametersSchema,
    replay: 'unsafe',
    async execute(rawArgs) {
      assert.ok(
        Value.Check(SendMessageParametersSchema, rawArgs),
        'Invalid send_message arguments',
      );
      const args = rawArgs as Static<typeof SendMessageParametersSchema>;
      if (args.id !== parentId) {
        return {
          output: [
            {
              type: 'text',
              text: `Cannot message ${args.id}. Messages can only be exchanged with your parent (${parentId}).`,
            },
          ],
          isError: true,
        };
      }
      if (!args.message.trim()) {
        return {
          output: [{ type: 'text', text: 'Provide a non-empty message.' }],
          isError: true,
        };
      }
      const delivery: MailboxDelivery = {
        id: crypto.randomUUID(),
        from: subagentId,
        to: parentId,
        kind: 'message',
        description: normalizedDescription,
        content: `Message from ${subagentId}:\n${args.message}`,
        createdAt: nowFn(),
        ...(options.changeSlug ? { changeSlug: options.changeSlug } : {}),
      };
      lastSentParentMessage = args.message.trim();
      await options.onSendMessage?.(delivery);
      return {
        output: [{ type: 'text', text: `Message sent to ${parentId}.` }],
        details: {
          id: delivery.id,
          from: subagentId,
          to: parentId,
          description: normalizedDescription,
        },
      };
    },
  });

  const imageProcessor = options.imageProcessor ?? (await getSharedNodeImageProcessor());

  const GenericSubagentExtension = defineExtension({
    name: 'specovo-generic-subagent',
    tools: [
      createReadTool({ images: imageProcessor }),
      createWriteTool(),
      createEditTool(),
      unifiedBashTool,
      sendMessageTool,
    ],
    hooks: [
      createToolStreamingHook({
        getObserver: () => options.getTurnEventObserver?.(),
        getPathRoots: buildDisplayPathRoots,
        getEventMeta: () => eventMeta,
      }),
    ],
  });

  const resolveSubagentWebConfig = (): ResolvedWorkflowWebConfig => {
    if (options.resolveWebConfig) {
      return options.resolveWebConfig();
    }
    return options.webConfig ?? { enabled: DEFAULT_WORKFLOW_WEB_ENABLED };
  };
  const initialWebConfig = resolveSubagentWebConfig();
  const webAccessExtension = createWebAccessExtension({
    ...(resolvedHome ? { specovoHome: resolvedHome } : {}),
    projectId: options.projectId,
    resolveWebConfig: resolveSubagentWebConfig,
    getModels: () => options.models,
    getActiveRoleConfig: () =>
      options.activeRoleConfig ?? {
        provider: options.model.provider,
        model: options.model.modelId,
      },
    ...(options.resolveEffectiveEnv
      ? { resolveEffectiveEnv: options.resolveEffectiveEnv }
      : {}),
  });
  const webAccessTools = webAccessExtension.tools ?? [];

  const registry = createRegistry();
  registry.install(GenericSubagentExtension);
  registry.install(createFitImagesExtension(imageProcessor));
  registry.install(webAccessExtension);
  registry.install(
    createPiSkillsExtension({
      getSkillDirs: () => [resolvedWorkflowSkillsDir, resolvedSubagentSkillsDir],
      filterSkill: (skill) => SUBAGENT_ALLOWED_SKILL_SET.has(skill.name),
    }),
  );

  const effectiveHarnessSettings: HarnessSettings | undefined =
    options.harnessSettings || options.compaction
      ? {
          ...(options.harnessSettings ?? {}),
          ...(options.compaction && !options.harnessSettings?.compaction
            ? { compaction: options.compaction }
            : {}),
        }
      : undefined;

  let storage: Storage;
  let memoryStorageRef: MemoryStorage | undefined;
  const resolvedDurableDir = options.durableDir ? path.resolve(options.durableDir) : undefined;
  if (resolvedDurableDir) {
    await fs.mkdir(resolvedDurableDir, { recursive: true });
    storage = await openNodeJsonlStorage(resolvedDurableDir, BACKGROUND_CONTEXT);
  } else {
    memoryStorageRef = options.storage ?? new MemoryStorage();
    storage = memoryStorageRef;
  }

  const observedModels = withStreamingTurnObserver(
    options.models,
    () => options.getTurnEventObserver?.(),
    undefined,
    () => eventMeta,
  );

  const projectScratchDirPath = specovoPaths?.projectScratchTmpDir(options.projectId);
  const projectArtifactsDirPath = specovoPaths?.artifactsRootDir(options.projectId);
  const resolvedThreadDurableDirPath =
    resolvedDurableDir && path.basename(path.dirname(resolvedDurableDir)) === 'subagents'
      ? path.dirname(path.dirname(resolvedDurableDir))
      : specovoPaths && options.threadId && options.threadId.trim().length > 0
        ? specovoPaths.threadDurableDir(options.projectId, options.threadId)
        : undefined;
  const systemInstructions = buildGenericSubagentSystemPrompt({
    projectId: options.projectId,
    ...(options.threadId ? { threadId: options.threadId } : {}),
    subagentId,
    parentId,
    ...(options.chatId ? { chatId: options.chatId } : {}),
    ...(specovoPaths
      ? {
          projectDurableDirPath: specovoPaths.durableDir(options.projectId),
          projectStateDirPath: specovoPaths.stateDir(options.projectId),
          projectArtifactsDirPath,
        }
      : {}),
    ...(resolvedThreadDurableDirPath
      ? { threadDurableDirPath: resolvedThreadDurableDirPath }
      : {}),
    mode,
    readOnly: effectiveReadOnly,
    changeSlug: options.changeSlug,
    worktreePath: activeWorktree,
    artifactsDirPath: options.artifactsDirPath,
    developmentSkillsDirPath: resolvedDevelopmentSkillsDir,
    ...(options.effectiveDevelopment
      ? { effectiveDevelopment: options.effectiveDevelopment }
      : {}),
    webEnabled: initialWebConfig.enabled,
    herdrEnabled: Boolean(options.herdrController),
    ...(options.herdrController &&
    typeof options.herdrController.getWorkspaceBinding === 'function'
      ? { herdrBinding: options.herdrController.getWorkspaceBinding() }
      : {}),
    label: options.label ?? normalizedDescription,
  });

  const harness = await Harness.open(
    storage,
    {
      models: observedModels,
      registry,
      ...(effectiveHarnessSettings ? { settings: effectiveHarnessSettings } : {}),
      env: ({ cwd }) =>
        new SandboxedDurableExecutionEnv({
          envId: `subagent:${options.projectId}:${subagentId}`,
          cwd: cwd ?? options.cwd,
          projectId: options.projectId,
          callerRole: 'subagent_internal',
          changeSlug: options.changeSlug,
          specovoHome: resolvedHome,
          ...(projectScratchDirPath ? { scratchDirPath: projectScratchDirPath } : {}),
          maskedRoots: sandboxRoots.maskedRoots,
          readableRoots: sandboxRoots.readableRoots,
          writableRoots: sandboxRoots.writableRoots,
          readOnlyPaths: sandboxRoots.readOnlyPaths,
          readOnlyMode: false,
          worktreePath: activeWorktree,
          bashExecutor: options.bashExecutor,
        }),
    },
    BACKGROUND_CONTEXT,
  );

  let conversation: Conversation;
  let blankInitialTranscriptVerified = false;
  try {
    conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: options.model,
        ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
        ...(options.compaction ? { compaction: options.compaction } : {}),
        modelTools: initialWebConfig.enabled ? null : { remove: webAccessTools },
        cwd: options.cwd,
        maxTurns: options.maxTurns ?? (mode === 'async' ? 32 : 16),
        instructions: systemInstructions,
      },
    });

    if (isResume) {
      await abortHalfOpenDurableRunIfPresent(harness, conversation, BACKGROUND_CONTEXT);
    }
    harness.resume();

    if (isResume) {
      const liveWebEnabled = resolveSubagentWebConfig().enabled;
      await conversation.configure(
        {
          model: options.model,
          thinkingLevel: options.thinkingLevel ?? null,
          compaction: options.compaction ?? null,
          cwd: options.cwd,
          maxTurns: options.maxTurns ?? (mode === 'async' ? 32 : 16),
          instructions: systemInstructions,
          modelTools: liveWebEnabled ? null : { remove: webAccessTools },
        },
        BACKGROUND_CONTEXT,
      );
    } else {
      const initialContext = await conversation.context(BACKGROUND_CONTEXT);
      assert.equal(
        initialContext.entries.length,
        0,
        'Generic Subagent must start with a blank transcript (zero parent history)',
      );
      blankInitialTranscriptVerified = true;
    }
  } catch (err) {
    running = false;
    finishing = true;
    harnessClosed = true;
    options.signal?.removeEventListener('abort', onExternalAbort);
    await harness.close(BACKGROUND_CONTEXT);
    throw err;
  }

  emitTurnEventSafe(options.getTurnEventObserver?.(), {
    type: 'subagent_start',
    subagentId,
    subagentDescription: normalizedDescription,
    ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
    isResume,
  });

  const pendingSteeredSubmissions: Array<Awaited<ReturnType<Conversation['submit']>>> = [];
  let acceptingSteers = false;

  const steer = async (content: string): Promise<boolean> => {
    if (!running || finishing || harnessClosed || !acceptingSteers) {
      return false;
    }
    try {
      const steeredSub = await conversation.submit(
        {
          type: 'input',
          content,
          whenBusy: 'steer',
          whenIdle: 'reject',
        },
        BACKGROUND_CONTEXT,
      );
      pendingSteeredSubmissions.push(steeredSub);
      return true;
    } catch {
      return false;
    }
  };

  const abortWithMode = async (targetMode: 'interrupted' | 'stopped'): Promise<void> => {
    if (!cancelMode || (cancelMode === 'interrupted' && targetMode === 'stopped')) {
      cancelMode = targetMode;
    }
    if (!harnessClosed) {
      try {
        await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      } catch {
        // Ignore concurrent close race.
      }
    }
    if (!abortController.signal.aborted) {
      abortController.abort(
        new AgentRuntimeError(
          'SUBAGENT_CANCELLED',
          targetMode === 'interrupted'
            ? 'Generic Subagent interrupted'
            : 'Generic Subagent stopped',
        ),
      );
    }
  };

  const onAbortConversation = (): void => {
    if (!harnessClosed) {
      void conversation.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => undefined);
    }
  };
  abortController.signal.addEventListener('abort', onAbortConversation, { once: true });

  const baseCtx = options.context ?? BACKGROUND_CONTEXT;
  const submitCtx = withAbortSignal(abortController.signal, baseCtx);
  const promptContent = isResume
    ? options.task
    : formatSubagentTaskPrompt({
        id: subagentId,
        parentId,
        task: options.task,
      });

  const runPromise = (async (): Promise<GenericSubagentResult> => {
    let finalStatus: SubagentStatus = 'idle';
    let finalPreview = '';
    try {
      const outcome = await submitAndCommitTurnWithSteerDrain({
        conversation,
        content: promptContent,
        submitContext: submitCtx,
        waitContext: baseCtx,
        commitContext: BACKGROUND_CONTEXT,
        pendingSteeredSubmissions,
        setAcceptingSteers: (accepting) => {
          acceptingSteers = accepting;
        },
        isInterrupted: () => cancelMode !== undefined || abortController.signal.aborted,
        label: 'Generic Subagent',
      });

      if (outcome.status === 'interrupted') {
        finalStatus = cancelMode ?? 'stopped';
        finalPreview =
          finalStatus === 'interrupted' ? 'Interrupted by user.' : 'Stopped by request.';
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', finalPreview);
      }

      const finalContext = await conversation.context(BACKGROUND_CONTEXT);
      finalStatus = 'idle';
      finalPreview = outcome.replyText.trim() ? outcome.replyText : lastSentParentMessage;

      return {
        subagentId,
        parentId,
        description: normalizedDescription,
        subagentConversationId: subagentId,
        status: 'idle',
        blankInitialTranscriptVerified,
        answerText: outcome.replyText,
        transcriptEntryCount: finalContext.entries.length,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        ...(options.label ? { label: options.label } : {}),
        mode,
        readOnly: effectiveReadOnly,
      };
    } catch (err) {
      if (cancelMode) {
        finalStatus = cancelMode;
        finalPreview =
          finalStatus === 'interrupted' ? 'Interrupted by user.' : 'Stopped by request.';
      } else if (err instanceof AgentRuntimeError && err.code === 'SUBAGENT_CANCELLED') {
        finalStatus = 'stopped';
        finalPreview = err.message;
      } else {
        finalStatus = 'failed';
        finalPreview = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      acceptingSteers = false;
      pendingSteeredSubmissions.length = 0;
      finishing = true;
      running = false;
      harnessClosed = true;
      options.signal?.removeEventListener('abort', onExternalAbort);
      abortController.signal.removeEventListener('abort', onAbortConversation);
      await harness.close(BACKGROUND_CONTEXT);
      emitTurnEventSafe(options.getTurnEventObserver?.(), {
        type: 'subagent_end',
        subagentId,
        subagentDescription: normalizedDescription,
        ...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
        status: finalStatus,
        ...(finalPreview ? { resultPreview: finalPreview } : {}),
        durationMs: Math.max(0, nowFn() - startedAt),
      });
    }
  })();

  const interrupt = async (): Promise<void> => {
    await abortWithMode('interrupted');
    await runPromise.catch(() => undefined);
  };

  const stop = async (): Promise<void> => {
    await abortWithMode('stopped');
    await runPromise.catch(() => undefined);
  };

  return {
    subagentId,
    parentId,
    description: normalizedDescription,
    subagentConversationId: subagentId,
    changeSlug,
    ...(resolvedDurableDir ? { durableDir: resolvedDurableDir } : {}),
    ...(memoryStorageRef ? { storage: memoryStorageRef } : {}),
    ...(options.label ? { label: options.label } : {}),
    mode,
    readOnly: effectiveReadOnly,
    isRunning: () => running,
    isFinishing: () => finishing,
    steer,
    interrupt,
    stop,
    cancel: stop,
    result: runPromise,
  };
}

/**
 * Convenience wrapper running a `Subagent` and awaiting its result.
 */
export async function runGenericSubagent(
  options: GenericSubagentOptions,
): Promise<GenericSubagentResult> {
  const handle = await startGenericSubagent({
    ...options,
    mode: options.mode ?? 'sync',
    readOnly: options.readOnly ?? false,
  });
  return handle.result;
}

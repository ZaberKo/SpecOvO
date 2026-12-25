import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import {
  contentText,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessageEventStream,
  type Context as AiContext,
  type Model,
  type Models,
  type ModelsApiStreamOptions,
} from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  LiveDoc,
  MemoryStorage,
  ToolTask,
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  hook,
  type Conversation,
  type HarnessSettings,
  type ModelRef,
  type Storage,
  type TaskId,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-durable/tools';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type {
  DisplayPathRoots,
  StreamingTurnEvent,
  StreamingTurnEventHandler,
} from '../feishu/cards/streaming-card.js';
import {
  SUBAGENT_VISIBLE_SKILL_NAMES,
  emitCuratedSkillsSync,
} from '../storage/curated-skills.js';
import {
  SandboxedDurableExecutionEnv,
  buildProjectSandboxRoots,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import {
  buildGenericSubagentSystemPrompt,
  type InterruptedSubagentSummary,
} from './prompts.js';
import { createPiSkillsExtension } from './skills-extension.js';
import {
  AgentRuntimeError,
  generateShortAgentId,
  isValidShortAgentId,
  type DurableConversationRef,
  type MailboxDelivery,
  type NestedSubagentEventMeta,
  type OrchestratorThinkingLevel,
  type ProgressHeartbeatEvent,
  type ResolvedDevelopmentRoles,
  type SandboxedBashExecutor,
  type SubagentInterruptionSource,
  type SubagentLifecycleTurnEvent,
  type SubagentRecord,
  type SubagentRegistryFile,
  type SubagentStatus,
  type WorkflowCompactionSettings,
  type WorktreeLifecyclePort,
} from './types.js';

const emittedHomesCache = new Set<string>();
/** Tool-only allowlist (10 skills: `coding-harnesses`, `herdr`, and 8 curated `lark-*` skills) exposed to `Subagent`. */
const SUBAGENT_ALLOWED_SKILL_SET: ReadonlySet<string> = new Set(SUBAGENT_VISIBLE_SKILL_NAMES);

export interface StagedPlatformSkillDirs {
  readonly workflowSkillsDir: string;
  readonly subagentSkillsDir: string;
  readonly developmentSkillsDir: string;
}

/**
 * Ensures all 3 actor-isolated skill namespaces (`skills/{workflow,subagent,development}/`)
 * are populated under `SPECOVO_HOME` before opening `pi-durable` sessions.
 */
export function ensurePlatformSkillsStaged(specovoHome: string): StagedPlatformSkillDirs {
  const resolvedHome = path.resolve(specovoHome);
  const skillsDir = path.join(resolvedHome, 'skills');
  const workflowSkillsDir = path.join(skillsDir, 'workflow');
  const subagentSkillsDir = path.join(skillsDir, 'subagent');
  const developmentSkillsDir = path.join(skillsDir, 'development');
  const workflowSentinel = path.join(workflowSkillsDir, 'spec-grill', 'SKILL.md');
  const subagentSentinel = path.join(subagentSkillsDir, 'coding-harnesses', 'SKILL.md');
  const developmentApplySentinel = path.join(developmentSkillsDir, 'spec-apply', 'SKILL.md');
  const developmentVerifySentinel = path.join(developmentSkillsDir, 'spec-verify', 'SKILL.md');

  if (
    !emittedHomesCache.has(resolvedHome) ||
    !fsSync.existsSync(workflowSentinel) ||
    !fsSync.existsSync(subagentSentinel) ||
    !fsSync.existsSync(developmentApplySentinel) ||
    !fsSync.existsSync(developmentVerifySentinel)
  ) {
    emitCuratedSkillsSync({
      homeDir: resolvedHome,
      skillsDir,
      workflowSkillsDir,
      subagentSkillsDir,
      developmentSkillsDir,
    });
    emittedHomesCache.add(resolvedHome);
  }

  return {
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  };
}

/**
 * Ensures `SPECOVO_HOME/skills/{workflow,subagent,development}/` are populated and
 * returns `workflowSkillsDir`.
 */
export function ensureWorkflowSkillsStaged(specovoHome: string): string {
  return ensurePlatformSkillsStaged(specovoHome).workflowSkillsDir;
}

/**
 * @deprecated Retained for backward-compatible type exports during Wave-2 integration.
 */
export const SubagentReplyPayloadSchema = Type.Object(
  {
    questionId: Type.String({ minLength: 1 }),
    replyText: Type.String({ minLength: 1 }),
    answeredBy: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/** @deprecated Retained for backward-compatible type exports during Wave-2 integration. */
export type SubagentReplyPayload = Static<typeof SubagentReplyPayloadSchema>;

/** @deprecated Retained for backward-compatible type exports during Wave-2 integration. */
export const SubagentReplySignal = defineSignal({
  name: 'specovo.subagent.bot_reply',
  version: 1,
  schema: SubagentReplyPayloadSchema,
});

/** @deprecated Retained for backward-compatible type exports during Wave-2 integration. */
export interface PendingSubagentQuestion {
  readonly questionId: string;
  readonly projectId: string;
  readonly changeSlug: string;
  readonly threadId: string;
  readonly question: string;
  readonly contextSummary?: string;
  readonly sessionName?: string;
  readonly askedAt: number;
  readonly toolTaskId?: TaskId;
}

export function extractToolResultText(result: ToolExecutionResult): string {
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

let nextStreamObserverSeq = 0;

function emitTurnEventSafe(
  onTurnEvent: StreamingTurnEventHandler | undefined,
  event: StreamingTurnEvent | SubagentLifecycleTurnEvent,
): void {
  if (!onTurnEvent) {
    return;
  }
  try {
    const res = onTurnEvent(event as StreamingTurnEvent);
    if (res && typeof (res as Promise<void>).catch === 'function') {
      void (res as Promise<void>).catch(() => undefined);
    }
  } catch {
    // Never fail agent execution due to a UI observer error.
  }
}

function teeStreamForTurnEvents(
  source: AssistantMessageEventStream,
  onTurnEvent?: StreamingTurnEventHandler,
  onTextSnapshot?: (fullTextSoFar: string) => void,
  eventMeta?: NestedSubagentEventMeta,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const streamId = `stream_${++nextStreamObserverSeq}`;
  const thinkingStartedAt = new Map<number, number>();
  const thinkingFrozenDurationMs = new Map<number, number>();
  const freezeThinkingDurations = (): void => {
    const now = Date.now();
    for (const [idx, startedAt] of thinkingStartedAt) {
      if (!thinkingFrozenDurationMs.has(idx)) {
        thinkingFrozenDurationMs.set(idx, Math.max(0, now - startedAt));
      }
    }
  };
  const emitTagged = (event: StreamingTurnEvent): void => {
    if (!onTurnEvent) {
      return;
    }
    const payload = eventMeta
      ? ({ ...event, ...eventMeta } as StreamingTurnEvent)
      : event;
    emitTurnEventSafe(onTurnEvent, payload);
  };

  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === 'thinking_start') {
          thinkingStartedAt.set(event.contentIndex, Date.now());
          thinkingFrozenDurationMs.delete(event.contentIndex);
          emitTagged({
            type: 'thinking_start',
            streamId,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'thinking_delta') {
          const block = event.partial.content[event.contentIndex];
          const fullThinking =
            block && block.type === 'thinking' ? block.thinking : undefined;
          emitTagged({
            type: 'thinking_delta',
            streamId,
            delta: event.delta,
            ...(fullThinking !== undefined ? { fullThinking } : {}),
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'thinking_end') {
          const startedAt = thinkingStartedAt.get(event.contentIndex);
          const frozenDurationMs = thinkingFrozenDurationMs.get(event.contentIndex);
          thinkingStartedAt.delete(event.contentIndex);
          thinkingFrozenDurationMs.delete(event.contentIndex);
          const durationMs =
            frozenDurationMs ??
            (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
          emitTagged({
            type: 'thinking_end',
            streamId,
            content: event.content,
            ...(durationMs !== undefined ? { durationMs } : {}),
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'text_start') {
          freezeThinkingDurations();
          emitTagged({
            type: 'text_start',
            streamId,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'text_delta') {
          freezeThinkingDurations();
          const block = event.partial.content[event.contentIndex];
          const fullText = block && block.type === 'text' ? block.text : undefined;
          emitTagged({
            type: 'text_delta',
            streamId,
            delta: event.delta,
            ...(fullText !== undefined ? { fullText } : {}),
            contentIndex: event.contentIndex,
          });
          if (onTextSnapshot) {
            const partialText = contentText(event.partial.content);
            if (partialText.trim().length > 0) {
              try {
                onTextSnapshot(partialText);
              } catch {
                // Never fail LLM streaming due to a UI callback error.
              }
            }
          }
        } else if (event.type === 'text_end') {
          emitTagged({
            type: 'text_end',
            streamId,
            content: event.content,
            contentIndex: event.contentIndex,
          });
        } else if (event.type === 'toolcall_start' || event.type === 'toolcall_delta') {
          freezeThinkingDurations();
        }
        out.push(event);
      }
      const finalMsg = await source.result().catch(() => undefined);
      out.end(finalMsg);
    } catch {
      out.end();
    }
  })();
  return out;
}

/**
 * Wraps a `Models` registry so live assistant `thinking_*` and `text_*` events across ALL
 * rounds of a multi-round turn flow incrementally into `getOnTurnEvent()` (optionally tagged
 * with nested subagent metadata via `getEventMeta`).
 */
export function withStreamingTurnObserver(
  baseModels: Models,
  getOnTurnEvent: () => StreamingTurnEventHandler | undefined,
  getOnTextSnapshot?: () => ((fullTextSoFar: string) => void) | undefined,
  getEventMeta?: () => NestedSubagentEventMeta | undefined,
): Models {
  return Object.assign(Object.create(Object.getPrototypeOf(baseModels) as object), baseModels, {
    stream<TApi extends Api>(
      model: Model<TApi>,
      context: AiContext,
      options?: ModelsApiStreamOptions<TApi>,
    ) {
      const source = baseModels.stream(model, context, options);
      const turnHandler = getOnTurnEvent();
      const textHandler = getOnTextSnapshot?.();
      const meta = getEventMeta?.();
      return turnHandler || textHandler
        ? teeStreamForTurnEvents(source, turnHandler, textHandler, meta)
        : source;
    },
    streamSimple(
      model: Model<Api>,
      context: Parameters<Models['streamSimple']>[1],
      options?: Parameters<Models['streamSimple']>[2],
    ) {
      const source = baseModels.streamSimple(model, context, options);
      const turnHandler = getOnTurnEvent();
      const textHandler = getOnTextSnapshot?.();
      const meta = getEventMeta?.();
      return turnHandler || textHandler
        ? teeStreamForTurnEvents(source, turnHandler, textHandler, meta)
        : source;
    },
  });
}

/**
 * Wraps a `Models` registry so live assistant `text_delta` snapshots across all rounds
 * flow incrementally into `getOnTextSnapshot()`.
 */
export function withStreamingTextObserver(
  baseModels: Models,
  getOnTextSnapshot: () => ((fullTextSoFar: string) => void) | undefined,
): Models {
  return withStreamingTurnObserver(baseModels, () => undefined, getOnTextSnapshot);
}

/**
 * Wraps the first user prompt of every newly spawned `Subagent` in the standard
 * `@zaberchann/pi-subagents` `<subagent_context>` + `<task>` envelope.
 */
export function formatSubagentTaskPrompt(input: {
  readonly id: string;
  readonly parentId: string;
  readonly task: string;
}): string {
  return [
    '<subagent_context>',
    `ID: ${input.id}`,
    `Parent ID: ${input.parentId}`,
    'You are a subagent. Your final response is automatically sent to your parent.',
    '</subagent_context>',
    '<task>',
    input.task,
    '</task>',
  ].join('\n');
}

/**
 * Non-blocking per-thread Mailbox modeled on `@zaberchann/pi-subagents`.
 */
export class ThreadMailbox {
  readonly pending: MailboxDelivery[];
  private readonly claimed = new Set<string>();

  public constructor(initialPending: MailboxDelivery[] = []) {
    this.pending = [...initialPending];
  }

  public push(delivery: MailboxDelivery): void {
    this.pending.push(delivery);
  }

  public take(
    to: string,
    accept: (d: MailboxDelivery) => boolean = () => true,
  ): MailboxDelivery | undefined {
    const next = this.pending.find(
      (d) => d.to === to && !this.claimed.has(d.id) && accept(d),
    );
    if (next) {
      this.claimed.add(next.id);
    }
    return next;
  }

  public release(to: string): void {
    for (const d of this.pending) {
      if (d.to === to) {
        this.claimed.delete(d.id);
      }
    }
  }

  public acknowledge(deliveryId: string): boolean {
    const idx = this.pending.findIndex((d) => d.id === deliveryId);
    this.claimed.delete(deliveryId);
    if (idx >= 0) {
      this.pending.splice(idx, 1);
      return true;
    }
    return false;
  }

  public removeForAgent(agentId: string): number {
    let removed = 0;
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      const item = this.pending[i]!;
      if (item.from === agentId || item.to === agentId) {
        this.claimed.delete(item.id);
        this.pending.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  public clearAll(): void {
    this.pending.length = 0;
    this.claimed.clear();
  }

  public hasPendingFor(to: string): boolean {
    return this.pending.some((d) => d.to === to);
  }

  public drainFor(to: string): MailboxDelivery[] {
    const matched: MailboxDelivery[] = [];
    for (let i = 0; i < this.pending.length; ) {
      const item = this.pending[i]!;
      if (item.to === to && !this.claimed.has(item.id)) {
        matched.push(item);
        this.pending.splice(i, 1);
      } else {
        i += 1;
      }
    }
    return matched;
  }
}

export function resolveSubagentsDir(threadDurableDir: string): string {
  return path.join(path.resolve(threadDurableDir), 'subagents');
}

export function resolveSubagentRegistryPath(threadDurableDir: string): string {
  return path.join(resolveSubagentsDir(threadDurableDir), 'registry.json');
}

export function resolveSubagentDurableDir(threadDurableDir: string, subagentId: string): string {
  return path.join(resolveSubagentsDir(threadDurableDir), subagentId);
}

/**
 * Loads `projects/<project>/durable/<base64url(threadId)>/subagents/registry.json` if present,
 * normalizing any stale `running` subagents (e.g. after daemon restart) to `interrupted`
 * and re-anchoring `durableDir` to the current live `threadDurableDir`.
 */
export function loadSubagentRegistry(
  threadDurableDir: string | undefined,
  preferredRootId?: string,
): SubagentRegistryFile {
  const fallbackRootId =
    preferredRootId && isValidShortAgentId(preferredRootId)
      ? preferredRootId
      : generateShortAgentId();

  if (!threadDurableDir) {
    return {
      version: 1,
      rootId: fallbackRootId,
      lastCreated: 0,
      agents: [],
      pending: [],
    };
  }

  const registryPath = resolveSubagentRegistryPath(threadDurableDir);
  if (!fsSync.existsSync(registryPath)) {
    return {
      version: 1,
      rootId: fallbackRootId,
      lastCreated: 0,
      agents: [],
      pending: [],
    };
  }

  try {
    const raw = fsSync.readFileSync(registryPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SubagentRegistryFile>;
    const rootId =
      typeof parsed.rootId === 'string' && isValidShortAgentId(parsed.rootId)
        ? parsed.rootId
        : fallbackRootId;
    let lastCreated =
      typeof parsed.lastCreated === 'number' && Number.isFinite(parsed.lastCreated)
        ? parsed.lastCreated
        : 0;
    const stoppedIds = new Set<string>();
    const agents: SubagentRecord[] = [];
    if (Array.isArray(parsed.agents)) {
      let legacyOrder = 0;
      for (const candidate of parsed.agents) {
        if (!candidate || typeof candidate !== 'object' || !isValidShortAgentId(candidate.id)) {
          continue;
        }
        const creationOrder =
          typeof candidate.creationOrder === 'number' && Number.isFinite(candidate.creationOrder)
            ? candidate.creationOrder
            : ++legacyOrder;
        lastCreated = Math.max(lastCreated, creationOrder);
        // Any subagent persisted as `running` before a restart is now `interrupted` and resumable.
        const wasRunningBeforeCrash = candidate.status === 'running';
        const status: SubagentStatus = wasRunningBeforeCrash
          ? 'interrupted'
          : candidate.status === 'idle' ||
              candidate.status === 'failed' ||
              candidate.status === 'interrupted' ||
              candidate.status === 'stopped'
            ? candidate.status
            : 'interrupted';
        const interruptedBy: SubagentInterruptionSource | undefined = wasRunningBeforeCrash
          ? 'crash_recovery'
          : status === 'interrupted' &&
              (candidate.interruptedBy === 'user_stop' ||
                candidate.interruptedBy === 'daemon_shutdown' ||
                candidate.interruptedBy === 'crash_recovery')
            ? candidate.interruptedBy
            : undefined;
        if (status === 'stopped') {
          stoppedIds.add(candidate.id);
        }
        agents.push({
          id: candidate.id,
          parentId:
            typeof candidate.parentId === 'string' && isValidShortAgentId(candidate.parentId)
              ? candidate.parentId
              : rootId,
          description:
            typeof candidate.description === 'string' && candidate.description.trim()
              ? candidate.description.trim()
              : 'Subagent task',
          status,
          ...(interruptedBy ? { interruptedBy } : {}),
          durableDir: resolveSubagentDurableDir(threadDurableDir, candidate.id),
          cwd: typeof candidate.cwd === 'string' ? candidate.cwd : '',
          ...(typeof candidate.changeSlug === 'string'
            ? { changeSlug: candidate.changeSlug }
            : {}),
          startedAt: typeof candidate.startedAt === 'number' ? candidate.startedAt : Date.now(),
          ...(typeof candidate.endedAt === 'number' ? { endedAt: candidate.endedAt } : {}),
          ...(typeof candidate.result === 'string' ? { result: candidate.result } : {}),
          creationOrder,
        });
      }
    }

    const pending: MailboxDelivery[] = Array.isArray(parsed.pending)
      ? parsed.pending.filter(
          (d): d is MailboxDelivery =>
            Boolean(
              d &&
                typeof d === 'object' &&
                typeof d.id === 'string' &&
                typeof d.from === 'string' &&
                typeof d.to === 'string' &&
                typeof d.content === 'string' &&
                !stoppedIds.has(d.to) &&
                !stoppedIds.has(d.from),
            ),
        )
      : [];

    return {
      version: 1,
      rootId,
      lastCreated,
      agents,
      pending,
    };
  } catch {
    return {
      version: 1,
      rootId: fallbackRootId,
      lastCreated: 0,
      agents: [],
      pending: [],
    };
  }
}

export function saveSubagentRegistry(
  threadDurableDir: string | undefined,
  state: SubagentRegistryFile,
): void {
  if (!threadDurableDir) {
    return;
  }
  const dir = resolveSubagentsDir(threadDurableDir);
  fsSync.mkdirSync(dir, { recursive: true });
  const target = resolveSubagentRegistryPath(threadDurableDir);
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fsSync.renameSync(tmp, target);
}

export const SendMessageParametersSchema = Type.Object(
  {
    id: Type.String({
      pattern: '^[a-z0-9]{6}$',
      description: 'Six-character agent ID.',
    }),
    message: Type.String({
      pattern: '\\S',
      description: 'Message to deliver.',
    }),
  },
  { additionalProperties: false },
);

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
  readonly specovoHome?: string;
  readonly workflowSkillsDirPath?: string;
  readonly subagentSkillsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly artifactsDirPath?: string;
  readonly changeSlug?: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly baseBranch?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly approvedSpecCommitSha?: string;
  /** @deprecated Pre-sync guard is retired; ignored. */
  readonly worktreePort?: WorktreeLifecyclePort;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly authorConversationId?: DurableConversationRef;
  readonly maxTurns?: number;
  /** @deprecated Heartbeats are retired in favor of Mailbox deliveries. */
  readonly heartbeatIntervalMs?: number;
  /** @deprecated `report_progress` is retired. */
  readonly onProgressReport?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  /** @deprecated Heartbeats are retired. */
  readonly onHeartbeat?: (event: ProgressHeartbeatEvent) => void | Promise<void>;
  /** @deprecated `ask_bot` is retired; upward messages flow through `onSendMessage`. */
  readonly onAskBot?: (question: PendingSubagentQuestion) => void | Promise<void>;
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
  latestHeartbeat(): ProgressHeartbeatEvent | undefined;
  pendingQuestion(): PendingSubagentQuestion | undefined;
  /** Steers a running `Subagent` via `whenBusy: 'steer', whenIdle: 'reject'`. */
  steer(content: string): Promise<boolean>;
  /** Aborts an active run cleanly into `interrupted` state (never disposes Herdr). */
  interrupt(): Promise<void>;
  /** Aborts an active run cleanly into `stopped` state. */
  stop(): Promise<void>;
  /** @deprecated Backward-compat shim forwarding into `steer`. */
  deliverBotReply(input: {
    readonly replyText: string;
    readonly answeredBy: string;
    readonly questionId?: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  /** @deprecated Backward-compat shim forwarding into `steer`. */
  steerSubagent(input: {
    readonly guidance: string;
    readonly steeredBy: string;
    readonly updatedSpecCommitSha?: string;
  }): Promise<boolean>;
  cancel(): Promise<void>;
  readonly result: Promise<GenericSubagentResult>;
}

/**
 * Launches (or resumes) a persistent 6-char ID `@earendil-works/pi-durable` `Subagent`
 * modeled on `@zaberchann/pi-subagents` (`maxDepth = 1`):
 * - Strictly 5 registered tools: `read`, `write`, `edit`, project-scoped `bwrap` `bash`,
 *   and symmetric `send_message({ id, message })` addressing `Parent ID`.
 * - Persistent `openNodeJsonlStorage` under `projects/<project>/durable/<base64url(threadId)>/subagents/<id>/`
 *   (or `MemoryStorage` fallback when `durableDir` is omitted).
 * - First prompt wrapped in `<subagent_context>...</subagent_context>\n<task>...</task>`.
 * - Live nested `thinking_*` / `tool_*` / `text_*` / `subagent_*` event forwarding via `getTurnEventObserver`.
 * - Non-blocking `steer`, clean non-destructive `interrupt()`, and permanent `stop()`.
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
  const threadId = options.threadId ?? 'thread';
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
  const normalizedDescription = (
    options.description ??
    options.label ??
    'Subagent task'
  )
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

  const stagedDirs = options.specovoHome
    ? ensurePlatformSkillsStaged(options.specovoHome)
    : undefined;
  const resolvedWorkflowSkillsDir = options.workflowSkillsDirPath ?? stagedDirs?.workflowSkillsDir;
  const resolvedSubagentSkillsDir = options.subagentSkillsDirPath ?? stagedDirs?.subagentSkillsDir;
  const resolvedDevelopmentSkillsDir =
    options.developmentSkillsDirPath ?? stagedDirs?.developmentSkillsDir;

  const sandboxRoots = buildProjectSandboxRoots({
    specovoHome: options.specovoHome,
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

  const resolvedHome = options.specovoHome ? path.resolve(options.specovoHome) : undefined;
  const buildDisplayPathRoots = (): DisplayPathRoots => ({
    ...(resolvedHome ? { specovoHome: resolvedHome, skillsDir: path.join(resolvedHome, 'skills') } : {}),
    ...(resolvedHome ? { projectDir: path.join(resolvedHome, 'projects', options.projectId) } : {}),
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
    getExecutionTarget: () => ({
      projectId: options.projectId,
      callerRole: 'subagent_internal',
      cwd: options.cwd,
      changeSlug: options.changeSlug,
      ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
      env: buildBashEnv(),
    }),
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

  const toolStartTimes = new Map<string, number>();

  const GenericSubagentExtension = defineExtension({
    name: 'specovo-generic-subagent',
    tools: [
      createReadTool(),
      createWriteTool(),
      createEditTool(),
      unifiedBashTool,
      sendMessageTool,
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call) => {
          if (call.parent) {
            return undefined;
          }
          toolStartTimes.set(call.id, Date.now());
          const observer = options.getTurnEventObserver?.();
          if (observer) {
            emitTurnEventSafe(observer, {
              type: 'tool_start',
              toolCallId: call.id,
              toolName: call.name,
              arguments: call.arguments as Record<string, unknown>,
              pathRoots: buildDisplayPathRoots(),
              ...eventMeta,
            } as StreamingTurnEvent);
          }
          return undefined;
        },
        afterTool: async (call, result) => {
          if (call.parent) {
            return undefined;
          }
          const toolStartedAt = toolStartTimes.get(call.id);
          toolStartTimes.delete(call.id);
          const durationMs =
            toolStartedAt !== undefined ? Math.max(0, Date.now() - toolStartedAt) : undefined;
          const observer = options.getTurnEventObserver?.();
          if (observer) {
            emitTurnEventSafe(observer, {
              type: 'tool_end',
              toolCallId: call.id,
              toolName: call.name,
              arguments: call.arguments as Record<string, unknown>,
              outputText: extractToolResultText(result),
              isError: Boolean(result.isError),
              ...(durationMs !== undefined ? { durationMs } : {}),
              pathRoots: buildDisplayPathRoots(),
              ...eventMeta,
            } as StreamingTurnEvent);
          }
          return undefined;
        },
      }),
    ],
  });

  const registry = createRegistry();
  registry.install(GenericSubagentExtension);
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

  const systemInstructions = buildGenericSubagentSystemPrompt({
    projectId: options.projectId,
    ...(options.chatId ? { chatId: options.chatId } : {}),
    ...(resolvedHome
      ? {
          projectScratchDirPath: path.join(
            resolvedHome,
            'projects',
            options.projectId,
            'artifacts',
            'tmp',
          ),
        }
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
          specovoHome: options.specovoHome,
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
        cwd: options.cwd,
        maxTurns: options.maxTurns ?? (mode === 'async' ? 32 : 16),
        instructions: systemInstructions,
      },
    });

    if (isResume) {
      const preResumeLive = await harness.snapshot(
        LiveDoc,
        conversation.id,
        BACKGROUND_CONTEXT,
      );
      const preResumeInspect = await harness.inspect(BACKGROUND_CONTEXT);
      if (
        preResumeLive?.run !== undefined ||
        preResumeInspect.tasks.length > 0 ||
        preResumeInspect.submissions.length > 0
      ) {
        await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      }
    }
    harness.resume();

    if (isResume) {
      await conversation.configure(
        {
          model: options.model,
          thinkingLevel: options.thinkingLevel ?? null,
          compaction: options.compaction ?? null,
          cwd: options.cwd,
          maxTurns: options.maxTurns ?? (mode === 'async' ? 32 : 16),
          instructions: systemInstructions,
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
      acceptingSteers = true;
      const submission = await conversation.submit(
        { type: 'input', content: promptContent },
        submitCtx,
      );
      // Wait on `baseCtx` so `conversation.abort()` commits the clean aborted transcript
      // before `harness.close()` executes, allowing seamless subsequent resumption.
      let settled = await submission.wait(baseCtx);
      while (
        cancelMode === undefined &&
        !abortController.signal.aborted &&
        !(settled.status === 'unanswered' && settled.reason === 'aborted') &&
        pendingSteeredSubmissions.length > 0
      ) {
        const nextSteered = pendingSteeredSubmissions.shift()!;
        settled = await nextSteered.wait(baseCtx);
      }
      acceptingSteers = false;

      if (
        cancelMode !== undefined ||
        abortController.signal.aborted ||
        (settled.status === 'unanswered' && settled.reason === 'aborted')
      ) {
        finalStatus = cancelMode ?? 'stopped';
        finalPreview =
          finalStatus === 'interrupted' ? 'Interrupted by user.' : 'Stopped by request.';
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', finalPreview);
      }
      if (settled.status !== 'done' || settled.type !== 'input') {
        finalStatus = 'failed';
        const errMsg = `Generic Subagent did not produce an answer (settled=${JSON.stringify(settled)})`;
        finalPreview = errMsg;
        throw new Error(errMsg);
      }

      const entry = await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        BACKGROUND_CONTEXT,
      );
      const answerMessage = entry?.model?.[0];
      const answerText = answerMessage ? contentText(answerMessage.content).trim() : '';
      const finalContext = await conversation.context(BACKGROUND_CONTEXT);
      finalStatus = 'idle';
      finalPreview = answerText.slice(0, 240);

      return {
        subagentId,
        parentId,
        description: normalizedDescription,
        subagentConversationId: subagentId,
        status: 'idle',
        blankInitialTranscriptVerified,
        answerText,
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
    latestHeartbeat: () => undefined,
    pendingQuestion: () => undefined,
    steer,
    interrupt,
    stop,
    deliverBotReply: async (input) => steer(`Message from ${parentId}:\n${input.replyText}`),
    steerSubagent: async (input) => steer(`Message from ${parentId}:\n${input.guidance}`),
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

export interface SubagentRuntimeLaunchContext {
  readonly projectId: string;
  readonly chatId?: string;
  readonly repoPath?: string;
  readonly cwd: string;
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly changeSlug?: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly thinkingLevel?: OrchestratorThinkingLevel;
  readonly compaction?: WorkflowCompactionSettings;
  readonly harnessSettings?: HarnessSettings;
  readonly maxTurns?: number;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly specovoHome?: string;
  readonly workflowSkillsDirPath?: string;
  readonly subagentSkillsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly getTurnEventObserver: () => StreamingTurnEventHandler | undefined;
  readonly deliverToOrchestrator: (
    delivery: MailboxDelivery,
    record: SubagentRecord,
    acknowledge: () => void,
    rawResult?: string,
  ) => Promise<'delivered' | 'queued'>;
  readonly onStateChanged?: () => void;
}

interface ActiveSubagentRun {
  readonly handle: GenericSubagentHandle;
  cancelMode?: 'interrupted' | 'stopped';
  finishing: boolean;
  done: Promise<void>;
}

function notDirectSubagentError(id: string): Error {
  return new Error(
    `Not a direct subagent: ${id}. Call subagent_status without an ID to list your direct subagents.`,
  );
}

/**
 * Owns the persistent 6-char ID subagent tree and symmetric Mailbox for one Feishu thread
 * (`maxDepth = 1`), modeled on `@zaberchann/pi-subagents/src/manager.ts`.
 */
export class ThreadSubagentController {
  public readonly projectId: string;
  public readonly threadId: string;
  public readonly durableDir?: string;
  public readonly rootId: string;
  public readonly mailbox: ThreadMailbox;

  private lastCreated: number;
  private readonly agents = new Map<string, SubagentRecord>();
  private readonly runs = new Map<string, ActiveSubagentRun>();
  private readonly memoryStorages = new Map<string, MemoryStorage>();
  private activeWakeCallbacks = 0;
  private readonly nowFn: () => number;

  public constructor(options: {
    readonly projectId: string;
    readonly threadId: string;
    readonly durableDir?: string;
    readonly preferredRootId?: string;
    readonly now?: () => number;
  }) {
    this.projectId = options.projectId;
    this.threadId = options.threadId;
    this.durableDir = options.durableDir ? path.resolve(options.durableDir) : undefined;
    this.nowFn = options.now ?? Date.now;

    const restored = loadSubagentRegistry(this.durableDir, options.preferredRootId);
    this.rootId = restored.rootId;
    this.lastCreated = restored.lastCreated;
    for (const agent of restored.agents) {
      this.agents.set(agent.id, agent);
    }
    this.mailbox = new ThreadMailbox(restored.pending);
    this.persist();
  }

  private persist(): void {
    saveSubagentRegistry(this.durableDir, {
      version: 1,
      rootId: this.rootId,
      lastCreated: this.lastCreated,
      agents: [...this.agents.values()].sort((a, b) => a.creationOrder - b.creationOrder),
      pending: [...this.mailbox.pending],
    });
  }

  public status(id?: string): SubagentRecord[] {
    const children = [...this.agents.values()]
      .filter((a) => a.parentId === this.rootId && (!id || a.id === id))
      .sort((a, b) => a.creationOrder - b.creationOrder)
      .map((a) => ({ ...a }));
    if (id && children.length === 0) {
      throw notDirectSubagentError(id);
    }
    return children;
  }

  public hasRunning(): boolean {
    return this.runs.size > 0;
  }

  public hasPendingDeliveries(): boolean {
    return this.mailbox.hasPendingFor(this.rootId);
  }

  public pendingDeliveriesCount(): number {
    return this.mailbox.pending.filter((d) => d.to === this.rootId).length;
  }

  public getStartupInterruptedSubagents(): InterruptedSubagentSummary[] {
    return [...this.agents.values()]
      .filter(
        (a) =>
          a.parentId === this.rootId &&
          a.status === 'interrupted' &&
          (a.interruptedBy === 'crash_recovery' || a.interruptedBy === 'daemon_shutdown'),
      )
      .sort((a, b) => a.creationOrder - b.creationOrder)
      .map((a) => ({
        id: a.id,
        description: a.description,
        ...(a.result && a.result !== 'Interrupted by user.'
          ? { lastResultPreview: a.result.slice(0, 240) }
          : {}),
      }));
  }

  public consumeStartupInterruptedSubagents(): InterruptedSubagentSummary[] {
    const summaries = this.getStartupInterruptedSubagents();
    if (summaries.length === 0) {
      return [];
    }
    let changed = false;
    for (const agent of this.agents.values()) {
      if (
        agent.status === 'interrupted' &&
        (agent.interruptedBy === 'crash_recovery' || agent.interruptedBy === 'daemon_shutdown')
      ) {
        delete agent.interruptedBy;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
    }
    return summaries;
  }

  public hasActiveWakeCallbacks(): boolean {
    return this.activeWakeCallbacks > 0;
  }

  public drainPendingForOrchestrator(): MailboxDelivery[] {
    const drained = this.mailbox.drainFor(this.rootId);
    if (drained.length > 0) {
      this.persist();
    }
    return drained;
  }

  public async spawn(input: {
    readonly description: string;
    readonly task: string;
    readonly parentToolCallId?: string;
    readonly runtime: SubagentRuntimeLaunchContext;
  }): Promise<SubagentRecord> {
    if (!input.description.trim() || !input.task.trim()) {
      throw new Error('Provide a task and a short description.');
    }

    let id = generateShortAgentId();
    while (this.agents.has(id) || id === this.rootId) {
      id = generateShortAgentId();
    }

    const description = input.description.trim().replace(/\s+/g, ' ');
    const subagentDurableDir = this.durableDir
      ? resolveSubagentDurableDir(this.durableDir, id)
      : undefined;

    const record: SubagentRecord = {
      id,
      parentId: this.rootId,
      description,
      status: 'running',
      ...(subagentDurableDir ? { durableDir: subagentDurableDir } : {}),
      cwd: input.runtime.cwd,
      ...(input.runtime.changeSlug ? { changeSlug: input.runtime.changeSlug } : {}),
      startedAt: this.nowFn(),
      creationOrder: ++this.lastCreated,
    };

    this.agents.set(id, record);
    this.persist();

    await this.launchRun({
      record,
      prompt: input.task,
      isResume: false,
      parentToolCallId: input.parentToolCallId,
      runtime: input.runtime,
    });

    return { ...record };
  }

  public async sendToChild(input: {
    readonly id: string;
    readonly message: string;
    readonly parentToolCallId?: string;
    readonly runtime: SubagentRuntimeLaunchContext;
  }): Promise<{ readonly record: SubagentRecord; readonly mode: 'steered' | 'resumed' }> {
    const record = this.agents.get(input.id);
    if (!record || record.parentId !== this.rootId) {
      throw notDirectSubagentError(input.id);
    }
    if (!input.message.trim()) {
      throw new Error('Provide a non-empty message.');
    }
    const ensureNotStopped = (): void => {
      if (this.agents.get(input.id)?.status === 'stopped') {
        throw new Error('Cannot message a stopped subagent.');
      }
    };
    ensureNotStopped();

    // If the child is in its shutdown window, wait for it to finish cleanly before resuming.
    const existingRun = this.runs.get(input.id);
    if (existingRun?.finishing) {
      await existingRun.done;
    }

    ensureNotStopped();

    const wireMessage = `Message from ${this.rootId}:\n${input.message}`;
    const liveRun = this.runs.get(input.id);
    if (liveRun && !liveRun.cancelMode) {
      const steered = await liveRun.handle.steer(wireMessage);
      if (steered) {
        return { record: { ...record }, mode: 'steered' };
      }
      // Race: run settled right before steer landed; wait for shutdown and fall through to resume.
      await liveRun.done;
      ensureNotStopped();
    }

    // Resume existing persistent conversation (`idle`, `failed`, or `interrupted`).
    record.status = 'running';
    delete record.interruptedBy;
    record.startedAt = this.nowFn();
    record.endedAt = undefined;
    record.result = undefined;
    record.cwd = input.runtime.cwd;
    if (input.runtime.changeSlug) {
      record.changeSlug = input.runtime.changeSlug;
    }
    this.persist();

    await this.launchRun({
      record,
      prompt: wireMessage,
      isResume: true,
      parentToolCallId: input.parentToolCallId,
      runtime: input.runtime,
    });

    return { record: { ...record }, mode: 'resumed' };
  }

  private async launchRun(input: {
    readonly record: SubagentRecord;
    readonly prompt: string;
    readonly isResume: boolean;
    readonly parentToolCallId?: string;
    readonly runtime: SubagentRuntimeLaunchContext;
  }): Promise<void> {
    const { record, prompt, isResume, parentToolCallId, runtime } = input;
    const subagentDurableDir = this.durableDir
      ? resolveSubagentDurableDir(this.durableDir, record.id)
      : undefined;
    if (subagentDurableDir) {
      record.durableDir = subagentDurableDir;
    }

    const existingMemStorage = !subagentDurableDir
      ? (this.memoryStorages.get(record.id) ?? new MemoryStorage())
      : undefined;
    if (existingMemStorage) {
      this.memoryStorages.set(record.id, existingMemStorage);
    }

    const handle = await startGenericSubagent({
      id: record.id,
      parentId: this.rootId,
      description: record.description,
      isResume,
      ...(subagentDurableDir ? { durableDir: subagentDurableDir } : {}),
      ...(existingMemStorage ? { storage: existingMemStorage } : {}),
      ...(parentToolCallId ? { parentToolCallId } : {}),
      projectId: runtime.projectId,
      ...(runtime.chatId ? { chatId: runtime.chatId } : {}),
      repoPath: runtime.repoPath,
      threadId: this.threadId,
      task: prompt,
      mode: 'async',
      readOnly: false,
      label: record.description,
      models: runtime.models,
      model: runtime.model,
      ...(runtime.thinkingLevel ? { thinkingLevel: runtime.thinkingLevel } : {}),
      ...(runtime.compaction ? { compaction: runtime.compaction } : {}),
      ...(runtime.harnessSettings ? { harnessSettings: runtime.harnessSettings } : {}),
      ...(runtime.maxTurns !== undefined ? { maxTurns: runtime.maxTurns } : {}),
      cwd: runtime.cwd,
      worktreePath: runtime.worktreePath,
      bashExecutor: runtime.bashExecutor,
      specovoHome: runtime.specovoHome,
      workflowSkillsDirPath: runtime.workflowSkillsDirPath,
      subagentSkillsDirPath: runtime.subagentSkillsDirPath,
      developmentSkillsDirPath: runtime.developmentSkillsDirPath,
      effectiveDevelopment: runtime.effectiveDevelopment,
      artifactsDirPath: runtime.artifactsDirPath,
      changeSlug: runtime.changeSlug ?? record.changeSlug,
      herdrController: runtime.herdrController,
      extraBashEnv: runtime.extraBashEnv,
      getTurnEventObserver: runtime.getTurnEventObserver,
      onSendMessage: async (delivery) => {
        await this.enqueueAndDeliverToParent(delivery, record, runtime);
      },
      now: this.nowFn,
    });

    const activeRun: ActiveSubagentRun = {
      handle,
      finishing: false,
      done: Promise.resolve(),
    };
    this.runs.set(record.id, activeRun);
    runtime.onStateChanged?.();

    activeRun.done = handle.result
      .then(
        async (res) => {
          activeRun.finishing = true;
          if (activeRun.cancelMode) {
            record.status = activeRun.cancelMode;
            record.endedAt = this.nowFn();
            record.result =
              activeRun.cancelMode === 'stopped'
                ? 'Stopped by request.'
                : 'Interrupted by user.';
            this.persist();
            this.runs.delete(record.id);
            return;
          }

          const answer = res.answerText.trim() || 'No final response was returned.';
          record.status = 'idle';
          delete record.interruptedBy;
          record.result = answer;
          record.endedAt = this.nowFn();
          this.persist();
          this.runs.delete(record.id);

          const delivery: MailboxDelivery = {
            id: crypto.randomUUID(),
            from: record.id,
            to: this.rootId,
            kind: 'completion',
            description: record.description,
            content: [`Subagent ${record.id} finished.`, record.description, answer].join('\n'),
            createdAt: this.nowFn(),
            ...(record.changeSlug ? { changeSlug: record.changeSlug } : {}),
          };
          await this.enqueueAndDeliverToParent(delivery, record, runtime, answer);
        },
        async (err: unknown) => {
          activeRun.finishing = true;
          if (activeRun.cancelMode) {
            record.status = activeRun.cancelMode;
            record.endedAt = this.nowFn();
            record.result =
              activeRun.cancelMode === 'stopped'
                ? 'Stopped by request.'
                : 'Interrupted by user.';
            this.persist();
            this.runs.delete(record.id);
            return;
          }

          const errMsg = err instanceof Error ? err.message : String(err);
          record.status = 'failed';
          delete record.interruptedBy;
          record.result = errMsg;
          record.endedAt = this.nowFn();
          this.persist();
          this.runs.delete(record.id);

          const delivery: MailboxDelivery = {
            id: crypto.randomUUID(),
            from: record.id,
            to: this.rootId,
            kind: 'completion',
            description: record.description,
            content: [`Subagent ${record.id} failed.`, record.description, errMsg].join('\n'),
            createdAt: this.nowFn(),
            ...(record.changeSlug ? { changeSlug: record.changeSlug } : {}),
          };
          await this.enqueueAndDeliverToParent(delivery, record, runtime, errMsg);
        },
      )
      .finally(() => {
        this.runs.delete(record.id);
        runtime.onStateChanged?.();
      });
  }

  private async enqueueAndDeliverToParent(
    delivery: MailboxDelivery,
    record: SubagentRecord,
    runtime: SubagentRuntimeLaunchContext,
    rawResult?: string,
  ): Promise<void> {
    if (record.status === 'stopped') {
      return;
    }
    this.mailbox.push(delivery);
    this.mailbox.take(this.rootId, (d) => d.id === delivery.id);
    this.persist();
    let acknowledged = false;
    const acknowledge = (): void => {
      if (acknowledged) {
        return;
      }
      acknowledged = true;
      this.mailbox.acknowledge(delivery.id);
      this.persist();
    };
    this.activeWakeCallbacks += 1;
    runtime.onStateChanged?.();
    try {
      const outcome = await runtime.deliverToOrchestrator(
        delivery,
        record,
        acknowledge,
        rawResult,
      );
      if (outcome === 'delivered') {
        acknowledge();
      } else if (!acknowledged) {
        this.mailbox.release(this.rootId);
      }
    } catch {
      if (!acknowledged) {
        this.mailbox.release(this.rootId);
      }
    } finally {
      this.activeWakeCallbacks = Math.max(0, this.activeWakeCallbacks - 1);
      runtime.onStateChanged?.();
    }
  }

  /**
   * Aborts all currently running subagents into `interrupted` state (never `stopped`,
   * never disposes Herdr, preserves JSONL history) so a subsequent `send_message` resumes them.
   */
  public async interruptAllRunning(
    source: SubagentInterruptionSource = 'user_stop',
  ): Promise<string[]> {
    const entries = [...this.runs.entries()];
    const interruptedIds: string[] = [];
    for (const [id, run] of entries) {
      interruptedIds.push(id);
      if (!run.cancelMode) {
        run.cancelMode = 'interrupted';
      }
    }
    await Promise.allSettled([
      ...entries.map(([, run]) => run.handle.interrupt()),
      ...entries.map(([, run]) => run.done),
    ]);
    for (const id of interruptedIds) {
      const rec = this.agents.get(id);
      if (rec) {
        if (rec.status === 'running') {
          rec.status = 'interrupted';
          rec.endedAt = this.nowFn();
        }
        if (rec.status === 'interrupted') {
          rec.interruptedBy = source;
        }
      }
    }
    this.persist();
    return interruptedIds;
  }

  /**
   * Permanently stops all subagents for this workflow (`status = 'stopped'`) and clears
   * pending mailbox deliveries while preserving JSONL conversation history on disk.
   */
  public async stopAll(): Promise<void> {
    const entries = [...this.runs.entries()];
    for (const [, run] of entries) {
      run.cancelMode = 'stopped';
    }
    await Promise.allSettled([
      ...entries.map(([, run]) => run.handle.stop()),
      ...entries.map(([, run]) => run.done),
    ]);
    const now = this.nowFn();
    for (const agent of this.agents.values()) {
      delete agent.interruptedBy;
      if (agent.status !== 'stopped') {
        agent.status = 'stopped';
        agent.endedAt = agent.endedAt ?? now;
      }
    }
    this.mailbox.clearAll();
    this.persist();
  }
}

/**
 * Extracts and `JSON.parse`s the last fenced ```` ```json ... ``` ```` block from a
 * `Reviewer` harness verification report (or falls back to raw JSON object/array text).
 */
export function extractLastJsonFence(text: string): unknown | undefined {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return undefined;
  }
  const matches = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i]?.[1]?.trim();
    if (!candidate) {
      continue;
    }
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try earlier fence if the last block was malformed.
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

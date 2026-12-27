import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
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
  LiveDoc,
  ToolTask,
  hook,
  type Conversation,
  type Harness,
  type ToolExecutionResult,
  type UserInput,
} from '@earendil-works/pi-durable';
import {
  formatToolBlock,
  type DisplayPathRoots,
  type StreamingTurnEvent,
  type StreamingTurnEventHandler,
} from '../storage/turn-events.js';
import type {
  NestedSubagentEventMeta,
  SubagentLifecycleTurnEvent,
} from './types.js';

export type {
  DisplayPathRoots,
  StreamingTurnEvent,
  StreamingTurnEventHandler,
};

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

export function emitTurnEventSafe(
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

let nextStreamObserverSeq = 0;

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

export interface CreateToolStreamingHookOptions {
  readonly getObserver: () => StreamingTurnEventHandler | undefined;
  readonly getPathRoots: () => DisplayPathRoots;
  readonly getOnToolStep?: () => ((stepDescription: string) => void | Promise<void>) | undefined;
  readonly getEventMeta?: () => NestedSubagentEventMeta | undefined;
}

/**
 * Creates the shared `pi-durable` `ToolTask` hook forwarding `tool_start` and `tool_end`
 * events with duration tracking, `DisplayPathRoots` normalization, and optional fallback
 * `onToolStep` title updates.
 */
export function createToolStreamingHook(options: CreateToolStreamingHookOptions) {
  const toolStartTimes = new Map<string, number>();

  return hook(ToolTask, {
    beforeTool: async (call) => {
      if (call.parent) {
        return undefined;
      }
      toolStartTimes.set(call.id, Date.now());
      const pathRoots = options.getPathRoots();
      const observer = options.getObserver();
      const eventMeta = options.getEventMeta?.();
      if (observer) {
        try {
          await observer({
            type: 'tool_start',
            toolCallId: call.id,
            toolName: call.name,
            arguments: call.arguments as Record<string, unknown>,
            pathRoots,
            ...(eventMeta ?? {}),
          });
        } catch {
          // Never block tool execution due to a UI observer error.
        }
      } else {
        const onToolStep = options.getOnToolStep?.();
        if (onToolStep) {
          try {
            const formatted = formatToolBlock({
              toolName: call.name,
              arguments: call.arguments as Record<string, unknown>,
              status: 'running',
              pathRoots,
            });
            await onToolStep(formatted.title);
          } catch {
            // Never block tool execution due to a UI observer error.
          }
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
      const observer = options.getObserver();
      if (observer) {
        const eventMeta = options.getEventMeta?.();
        try {
          await observer({
            type: 'tool_end',
            toolCallId: call.id,
            toolName: call.name,
            arguments: call.arguments as Record<string, unknown>,
            outputText: extractToolResultText(result),
            isError: Boolean(result.isError),
            ...(durationMs !== undefined ? { durationMs } : {}),
            pathRoots: options.getPathRoots(),
            ...(eventMeta ?? {}),
          });
        } catch {
          // Never alter tool execution result due to a UI observer error.
        }
      }
      return undefined;
    },
  });
}

/**
 * Inspects a newly opened `pi-durable` `Harness` + `Conversation` before `harness.resume()`
 * and aborts any half-open crashed run in the background so resuming never replays stale tool calls.
 * Returns `true` when an unfinished run was detected and aborted.
 */
export async function abortHalfOpenDurableRunIfPresent(
  harness: Harness,
  conversation: Conversation,
  context: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const preResumeLive = await harness.snapshot(LiveDoc, conversation.id, context);
  const preResumeInspect = await harness.inspect(context);
  const hadUnfinishedRun =
    preResumeLive?.run !== undefined ||
    preResumeInspect.tasks.length > 0 ||
    preResumeInspect.submissions.length > 0;
  if (hadUnfinishedRun) {
    await conversation.abort(context, { background: true });
  }
  return hadUnfinishedRun;
}

/**
 * Prepends leading text (e.g. Mailbox deliveries or `[System Context ...]` headers) onto
 * a `pi-durable` `UserInput` without ever flattening or dropping `ImageContent` blocks.
 */
export function prependTextToUserInput(
  prefixText: string,
  input: UserInput,
): UserInput {
  const trimmedPrefix = prefixText.trim();
  if (!trimmedPrefix) {
    return input;
  }
  if (typeof input === 'string') {
    return input.length > 0 ? `${trimmedPrefix}\n\n${input}` : trimmedPrefix;
  }
  return [{ type: 'text', text: trimmedPrefix }, ...input];
}

/**
 * Extracts a plain-text representation from a `pi-durable` `UserInput` (`string` or multimodal block array).
 */
export function userInputToPlainText(input: UserInput): string {
  if (typeof input === 'string') {
    return input;
  }
  const parts: string[] = [];
  for (const block of input) {
    if (block.type === 'text' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export interface SubmitAndCommitTurnOptions {
  readonly conversation: Conversation;
  readonly content: UserInput;
  readonly requestId?: string;
  readonly entry?: Extract<Parameters<Conversation['submit']>[0], { type: 'input' }>['entry'];
  readonly submitContext: Context;
  readonly waitContext?: Context;
  readonly commitContext?: Context;
  readonly pendingSteeredSubmissions: Array<Awaited<ReturnType<Conversation['submit']>>>;
  readonly setAcceptingSteers: (accepting: boolean) => void;
  readonly isInterrupted: () => boolean;
  readonly label?: string;
}

export type SubmitAndCommitTurnOutcome =
  | {
      readonly status: 'interrupted';
      readonly replyText: '';
    }
  | {
      readonly status: 'answered';
      readonly replyText: string;
      readonly assistantEntry: Awaited<ReturnType<Conversation['commit']>>;
    };

/**
 * Submits a user/task turn to a `pi-durable` `Conversation`, drains any `whenBusy: 'steer'`
 * continuation submissions that landed mid-turn, commits `AssistantEntry`, and propagates
 * upstream LLM errors (`message.stopReason === 'error'` when reply text is empty) instead of
 * returning silent empty replies.
 */
export async function submitAndCommitTurnWithSteerDrain(
  options: SubmitAndCommitTurnOptions,
): Promise<SubmitAndCommitTurnOutcome> {
  const waitCtx = options.waitContext ?? BACKGROUND_CONTEXT;
  const commitCtx = options.commitContext ?? BACKGROUND_CONTEXT;
  const label = options.label ?? 'Agent turn';

  let settled: Awaited<ReturnType<Awaited<ReturnType<Conversation['submit']>>['wait']>>;
  options.setAcceptingSteers(true);
  try {
    const submission = await options.conversation.submit(
      {
        type: 'input',
        content: options.content,
        ...(options.requestId ? { requestId: options.requestId } : {}),
        ...(options.entry ? { entry: options.entry } : {}),
      },
      options.submitContext,
    );
    settled = await submission.wait(waitCtx);
    while (
      !options.isInterrupted() &&
      !(settled.status === 'unanswered' && settled.reason === 'aborted') &&
      options.pendingSteeredSubmissions.length > 0
    ) {
      const nextSteered = options.pendingSteeredSubmissions.shift()!;
      settled = await nextSteered.wait(waitCtx);
    }
  } finally {
    options.setAcceptingSteers(false);
  }

  if (
    options.isInterrupted() ||
    (settled.status === 'unanswered' && settled.reason === 'aborted')
  ) {
    return { status: 'interrupted', replyText: '' };
  }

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
    throw new Error(
      detail ? `${label} failed (${reason}: ${detail})` : `${label} failed (${reason})`,
    );
  }

  const assistantEntry = await options.conversation.commit(
    (tx) => tx.entry(AssistantEntry, settled.answer),
    commitCtx,
  );
  const message = assistantEntry?.model?.[0];
  const replyText = message ? contentText(message.content).trim() : '';

  if (
    message &&
    message.role === 'assistant' &&
    (message.stopReason === 'error' || message.stopReason === 'aborted') &&
    replyText.length === 0
  ) {
    if (options.isInterrupted() || message.stopReason === 'aborted') {
      return { status: 'interrupted', replyText: '' };
    }
    const detail =
      typeof message.errorMessage === 'string' && message.errorMessage.trim().length > 0
        ? message.errorMessage.trim()
        : `${label} ended with stopReason=${message.stopReason}.`;
    throw new Error(detail);
  }

  return {
    status: 'answered',
    replyText,
    assistantEntry,
  };
}

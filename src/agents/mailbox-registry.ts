import fsSync from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { atomicWriteFileSync } from '../storage/jsonc.js';
import {
  generateShortAgentId,
  isValidShortAgentId,
  type MailboxDelivery,
  type SubagentInterruptionSource,
  type SubagentRecord,
  type SubagentRegistryFile,
  type SubagentStatus,
} from './types.js';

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

  public releaseDelivery(deliveryId: string): void {
    this.claimed.delete(deliveryId);
  }

  public hasUnclaimedPendingFor(to: string): boolean {
    return this.pending.some((d) => d.to === to && !this.claimed.has(d.id));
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

/**
 * Atomically persists `subagents/registry.json` via `fsync`-backed `atomicWriteFileSync`.
 */
export function saveSubagentRegistry(
  threadDurableDir: string | undefined,
  state: SubagentRegistryFile,
): void {
  if (!threadDurableDir) {
    return;
  }
  const target = resolveSubagentRegistryPath(threadDurableDir);
  atomicWriteFileSync(target, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import type { Models } from '@earendil-works/pi-ai';
import {
  MemoryStorage,
  type HarnessSettings,
  type ModelRef,
} from '@earendil-works/pi-durable';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';
import type {
  ResolvedWorkflowRoleConfig,
  ResolvedWorkflowWebConfig,
} from '../storage/index.js';
import {
  emitCuratedSkillsSync,
  resolveBundledDocReaderLibRoot,
} from '../storage/curated-skills.js';
import type { StreamingTurnEventHandler } from '../storage/turn-events.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import {
  ThreadMailbox,
  loadSubagentRegistry,
  resolveSubagentDurableDir,
  saveSubagentRegistry,
} from './mailbox-registry.js';
import type { InterruptedSubagentSummary } from './prompts.js';
import {
  startGenericSubagent,
  type GenericSubagentHandle,
} from './subagent-runner.js';
import {
  generateShortAgentId,
  type MailboxDelivery,
  type OrchestratorThinkingLevel,
  type ResolvedDevelopmentRoles,
  type SandboxedBashExecutor,
  type SubagentInterruptionSource,
  type SubagentRecord,
  type WorkflowCompactionSettings,
} from './types.js';

export * from './durable-turn.js';
export * from './mailbox-registry.js';
export * from './subagent-runner.js';

const emittedHomesCache = new Set<string>();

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
  const docReaderSentinel = path.join(workflowSkillsDir, 'doc-reader', 'SKILL.md');
  const docReaderLibSentinel = path.join(workflowSkillsDir, 'doc-reader', 'lib', 'unpdf.mjs');
  const builtDocReaderLibExists = Boolean(resolveBundledDocReaderLibRoot());
  const subagentSentinel = path.join(subagentSkillsDir, 'coding-harnesses', 'SKILL.md');
  const developmentApplySentinel = path.join(developmentSkillsDir, 'spec-apply', 'SKILL.md');
  const developmentVerifySentinel = path.join(developmentSkillsDir, 'spec-verify', 'SKILL.md');

  if (
    !emittedHomesCache.has(resolvedHome) ||
    !fsSync.existsSync(workflowSentinel) ||
    !fsSync.existsSync(docReaderSentinel) ||
    (builtDocReaderLibExists && !fsSync.existsSync(docReaderLibSentinel)) ||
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
  readonly herdrController?: TaskHerdrSessionController;
  readonly extraBashEnv?: Readonly<Record<string, string>>;
  readonly getTurnEventObserver: () => StreamingTurnEventHandler | undefined;
  readonly deliverToOrchestrator: (
    delivery: MailboxDelivery,
    record: SubagentRecord,
    acknowledge: () => void,
    rawResult?: string,
    options?: { readonly waitForWakeTurn?: boolean },
  ) => Promise<'delivered' | 'scheduled' | 'queued'>;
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

  public noteScheduledWakeCallbackSettled(): void {
    this.activeWakeCallbacks = Math.max(0, this.activeWakeCallbacks - 1);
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
      ...(runtime.imageProcessor ? { imageProcessor: runtime.imageProcessor } : {}),
      specovoHome: runtime.specovoHome,
      workflowSkillsDirPath: runtime.workflowSkillsDirPath,
      subagentSkillsDirPath: runtime.subagentSkillsDirPath,
      developmentSkillsDirPath: runtime.developmentSkillsDirPath,
      effectiveDevelopment: runtime.effectiveDevelopment,
      ...(runtime.webConfig ? { webConfig: runtime.webConfig } : {}),
      ...(runtime.resolveWebConfig ? { resolveWebConfig: runtime.resolveWebConfig } : {}),
      ...(runtime.activeRoleConfig ? { activeRoleConfig: runtime.activeRoleConfig } : {}),
      ...(runtime.resolveEffectiveEnv
        ? { resolveEffectiveEnv: runtime.resolveEffectiveEnv }
        : {}),
      artifactsDirPath: runtime.artifactsDirPath,
      changeSlug: runtime.changeSlug ?? record.changeSlug,
      herdrController: runtime.herdrController,
      extraBashEnv: runtime.extraBashEnv,
      getTurnEventObserver: runtime.getTurnEventObserver,
      onSendMessage: async (delivery) => {
        await this.enqueueAndDeliverToParent(delivery, record, runtime, undefined, {
          waitForWakeTurn: false,
        });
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
    options?: { readonly waitForWakeTurn?: boolean },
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
    const waitForWakeTurn = options?.waitForWakeTurn !== false;

    const finalizeOutcome = (outcome: 'delivered' | 'scheduled' | 'queued'): void => {
      if (outcome === 'delivered') {
        acknowledge();
      } else if (outcome === 'queued' && !acknowledged) {
        this.mailbox.releaseDelivery(delivery.id);
      }
    };

    try {
      const outcome = await runtime.deliverToOrchestrator(
        delivery,
        record,
        acknowledge,
        rawResult,
        { waitForWakeTurn },
      );
      if (outcome === 'scheduled') {
        // Wake turn is running asynchronously and owns its own activeWakeCallbacks lifetime.
        return;
      }
      finalizeOutcome(outcome);
    } catch {
      if (!acknowledged) {
        this.mailbox.releaseDelivery(delivery.id);
      }
    } finally {
      // Only decrement synchronously when not handed off to a background `'scheduled'` wake.
      // (`deliverToOrchestrator` handles cleanup via the wrapped callback when `'scheduled'`.)
    }
    this.activeWakeCallbacks = Math.max(0, this.activeWakeCallbacks - 1);
    runtime.onStateChanged?.();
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
 * structured verification report (or falls back to raw JSON object/array text).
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

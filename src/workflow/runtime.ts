import crypto from 'node:crypto';
import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import {
  ThreadOrchestratorManager,
  inspectGate1PackageReadiness,
  readProposalDigest,
  type LegacySpecBootstrapSkillHook,
  type SandboxedBashExecutor,
} from '../agents/index.js';
import {
  BwrapSandbox,
  DualWorktreeManager,
  SpecFirstMerger,
} from '../execution/index.js';
import type { SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuSdkClient,
  RoutedOrchestratorTurn,
} from '../feishu/types.js';
import type { SpecovoStore, TaskState } from '../storage/index.js';
import { GateWorkflowEngine } from './gate-workflow.js';
import { ProjectOnboardingWorkflow } from './onboarding-workflow.js';
import {
  streamOrchestratorTurnInThread,
  type ThreadAliasRegistrar,
} from './thread-messaging.js';
import type {
  ControlBaseProvisionerPort,
  GateBitableSyncPort,
  WorkflowLogger,
} from './types.js';
import { WorkflowWorktreePort } from './worktree-port.js';

export interface CreateSpecovoWorkflowRuntimeOptions {
  readonly store: SpecovoStore;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly provisioner: ControlBaseProvisionerPort;
  readonly models: Models;
  readonly auditorModel?: ModelRef;
  readonly subagentModel?: ModelRef;
  readonly worktreeManager?: DualWorktreeManager;
  readonly merger?: SpecFirstMerger;
  readonly sandbox?: BwrapSandbox;
  readonly bashExecutor?: SandboxedBashExecutor;
  readonly useHerdrSupervisor?: boolean;
  readonly orchestrateLifecycleViaBot?: boolean;
  readonly enableOrchestratorSpecSync?: boolean;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly bitableSync?: GateBitableSyncPort;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly onProjectInitialized?: (projectId: string) => void | Promise<void>;
  readonly idleHibernationMs?: number;
  readonly safetyMaxRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly remindCooldownMs?: number;
  readonly cloudDocsDomainOrigin?: string;
  readonly preInitBlockMessage?: string;
  readonly onThreadAlias?: ThreadAliasRegistrar;
  readonly now?: () => Date;
  readonly logger?: WorkflowLogger;
}

export interface SpecovoWorkflowRuntime {
  readonly store: SpecovoStore;
  readonly worktreeManager: DualWorktreeManager;
  readonly merger: SpecFirstMerger;
  readonly sandbox: BwrapSandbox;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort: WorkflowWorktreePort;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly gate: GateWorkflowEngine;
  readonly onboarding: ProjectOnboardingWorkflow;
  handleRoutedTurn(turn: RoutedOrchestratorTurn): Promise<void>;
  handleCardAction(event: FeishuCardActionTriggerEvent): Promise<FeishuCardActionResponse>;
  dispose(): Promise<void>;
}

function extractAsciiAlnumTokens(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const lower = input.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    const isAlphaNum =
      (code >= 97 && code <= 122) || // a-z
      (code >= 48 && code <= 57); // 0-9
    const isHyphenInsideToken = code === 45 && current.length > 0;
    if (isAlphaNum || isHyphenInsideToken) {
      current += lower[i]!;
    } else if (current.length > 0) {
      const trimmed = current.replace(/-+$/g, '');
      if (trimmed.length >= 2 || /^[0-9]+$/.test(trimmed)) {
        tokens.push(trimmed);
      }
      current = '';
    }
  }
  if (current.length > 0) {
    const trimmed = current.replace(/-+$/g, '');
    if (trimmed.length >= 2 || /^[0-9]+$/.test(trimmed)) {
      tokens.push(trimmed);
    }
  }
  return tokens;
}

/**
 * Derives a deterministic, filesystem-safe ASCII `kebab-case` task slug for initial
 * thread intake without ASCII-stripping regexes that collapse Chinese requests into
 * colliding generic `"task"` slugs: uses readable identifier tokens when present and
 * falls back cleanly to a deterministic thread-scoped `req-<8hex>` stem for pure CJK prompts.
 */
export function deriveTaskSlugFromPrompt(
  promptText: string,
  threadId: string,
  existingSlugs: ReadonlySet<string>,
): string {
  const tokens = extractAsciiAlnumTokens(promptText).slice(0, 5);
  const cleanThreadChars = extractAsciiAlnumTokens(threadId).join('').replace(/-/g, '').slice(-8);
  const threadDigest =
    cleanThreadChars ||
    crypto
      .createHash('sha256')
      .update(threadId || promptText)
      .digest('hex')
      .slice(0, 8);
  const rawStem = tokens.length > 0 ? tokens.join('-').slice(0, 40).replace(/-+$/g, '') : '';
  const firstCode = rawStem.charCodeAt(0);
  const startsAlphaNum =
    rawStem.length > 0 &&
    ((firstCode >= 97 && firstCode <= 122) || (firstCode >= 48 && firstCode <= 57));
  const safeStem = startsAlphaNum ? rawStem : `req-${threadDigest}`;

  if (!existingSlugs.has(safeStem)) {
    return safeStem;
  }
  const withThread = `${safeStem}-${threadDigest}`;
  if (!existingSlugs.has(withThread)) {
    return withThread;
  }
  let counter = 2;
  while (existingSlugs.has(`${withThread}-${counter}`)) {
    counter += 1;
  }
  return `${withThread}-${counter}`;
}

function findActiveTaskByThread(tasks: readonly TaskState[], threadId: string): TaskState | undefined {
  return tasks.find(
    (task) =>
      task.threadId === threadId &&
      task.stage !== 'merged' &&
      task.stage !== 'abandoned' &&
      task.stage !== 'reverted',
  );
}

/**
 * Assembles the complete Phase-5 SpecOvO workflow stack (`WorkflowWorktreePort`,
 * `ThreadOrchestratorManager`, `GateWorkflowEngine`, and `ProjectOnboardingWorkflow`)
 * over a shared `SpecovoStore`, `DualWorktreeManager`, `BwrapSandbox`, and `SpecFirstMerger`.
 */
export function createSpecovoWorkflowRuntime(
  options: CreateSpecovoWorkflowRuntimeOptions,
): SpecovoWorkflowRuntime {
  const nowFn = options.now ?? (() => new Date());
  const worktreeManager = options.worktreeManager ?? new DualWorktreeManager({ store: options.store });
  const merger =
    options.merger ?? new SpecFirstMerger({ store: options.store, worktreeManager });
  const sandbox = options.sandbox ?? new BwrapSandbox();
  const hasInjectedBashExecutor = options.bashExecutor !== undefined;
  const bashExecutor =
    options.bashExecutor ?? sandbox.createStoreBackedBashExecutor(options.store);
  const effectiveUseHerdrSupervisor =
    options.useHerdrSupervisor ?? !hasInjectedBashExecutor;
  const effectiveOrchestrateLifecycleViaBot =
    options.orchestrateLifecycleViaBot ?? Boolean(effectiveUseHerdrSupervisor);
  const worktreePort = new WorkflowWorktreePort({
    store: options.store,
    worktreeManager,
  });

  let gateRef: GateWorkflowEngine | undefined;

  const orchestrator = new ThreadOrchestratorManager({
    specovoHome: options.store.homeDir,
    models: options.models,
    globalConfig: () => options.store.readGlobalConfig(),
    projectOverrideConfig: (projectId) => options.store.readProjectOverrideConfig(projectId),
    taskDevelopmentOverrides: (projectId, changeSlug) => {
      try {
        if (!options.store.listTaskSlugs(projectId).includes(changeSlug)) {
          return undefined;
        }
        const t = options.store.readTaskState(projectId, changeSlug);
        return {
          ...(t.coder ? { coder: t.coder } : {}),
          ...(t.reviewer ? { reviewer: t.reviewer } : {}),
        };
      } catch {
        return undefined;
      }
    },
    globalAdmins: () => options.store.readFeishuConfig().globalAdmins,
    bashExecutor,
    worktreePort,
    ...(options.legacyBootstrapSkill ? { legacyBootstrapSkill: options.legacyBootstrapSkill } : {}),
    ...(options.idleHibernationMs !== undefined
      ? { idleHibernationMs: options.idleHibernationMs }
      : {}),
    onTaskDevelopmentOverride: async ({ projectId, threadId, changeSlug, coder, reviewer }) => {
      try {
        const matched =
          changeSlug && options.store.listTaskSlugs(projectId).includes(changeSlug)
            ? options.store.readTaskState(projectId, changeSlug)
            : findActiveTaskByThread(options.store.listTasks(projectId), threadId);
        if (!matched) {
          return;
        }
        options.store.updateTaskState(projectId, matched.slug, (current) => ({
          ...current,
          ...(coder ? { coder: { ...(current.coder ?? {}), ...coder } } : {}),
          ...(reviewer ? { reviewer: { ...(current.reviewer ?? {}), ...reviewer } } : {}),
          updatedAt: nowFn().toISOString(),
        }));
        await gateRef?.syncTaskToBitable(projectId, matched.slug);
      } catch {
        // Non-fatal if task state is not registered yet.
      }
    },
    onSubagentProgress: (event) => {
      gateRef?.handleSubagentProgressReport(event);
    },
    onSubagentAskBot: async (question) => {
      await gateRef?.handleSubagentAskBot(question);
    },
    now: () => nowFn().getTime(),
  });

  const gate = new GateWorkflowEngine({
    store: options.store,
    worktreeManager,
    merger,
    orchestrator,
    worktreePort,
    getClient: options.getClient,
    models: options.models,
    ...(options.auditorModel ? { auditorModel: options.auditorModel } : {}),
    ...(options.subagentModel ? { subagentModel: options.subagentModel } : {}),
    bashExecutor,
    useHerdrSupervisor: effectiveUseHerdrSupervisor,
    orchestrateLifecycleViaBot: effectiveOrchestrateLifecycleViaBot,
    ...(options.enableOrchestratorSpecSync !== undefined
      ? { enableOrchestratorSpecSync: options.enableOrchestratorSpecSync }
      : {}),
    ...(options.bitableSync ? { bitableSync: options.bitableSync } : {}),
    ...(options.getMirror ? { getMirror: options.getMirror } : {}),
    ...(options.resolveMemberName ? { resolveMemberName: options.resolveMemberName } : {}),
    ...(options.onProjectInitialized ? { onProjectInitialized: options.onProjectInitialized } : {}),
    ...(options.safetyMaxRounds !== undefined ? { safetyMaxRounds: options.safetyMaxRounds } : {}),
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
    now: nowFn,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  gateRef = gate;

  const onboarding = new ProjectOnboardingWorkflow({
    store: options.store,
    worktreeManager,
    orchestrator,
    gate,
    provisioner: options.provisioner,
    worktreePort,
    getClient: options.getClient,
    ...(options.legacyBootstrapSkill ? { legacyBootstrapSkill: options.legacyBootstrapSkill } : {}),
    ...(options.preInitBlockMessage ? { preInitBlockMessage: options.preInitBlockMessage } : {}),
    ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
    now: nowFn,
    ...(options.logger ? { logger: options.logger } : {}),
  });

  orchestrator.setApprovedSpecCommitRecorder(({ projectId, changeSlug, commitSha }) => {
    try {
      options.store.updateTaskState(projectId, changeSlug, (current) => ({
        ...current,
        latestApprovedSpecCommitSha: commitSha,
        updatedAt: nowFn().toISOString(),
      }));
    } catch {
      // Task may not be registered yet during early pre-Gate-1 intake.
    }
  });

  const handleRoutedTurn = async (turn: RoutedOrchestratorTurn): Promise<void> => {
    const project = options.store.readProjectConfig(turn.projectId);
    if (!project.initialized || turn.isInitialization) {
      await onboarding.handleRoutedTurn(turn);
      return;
    }

    let task = findActiveTaskByThread(options.store.listTasks(project.id), turn.threadId);
    if (!task) {
      const existingSlugs = new Set(options.store.listTaskSlugs(project.id));
      const slug = deriveTaskSlugFromPrompt(turn.text, turn.threadId, existingSlugs);
      task = await gate.startTaskIntake({
        projectId: project.id,
        slug,
        threadId: turn.threadId,
        rootMessageId: turn.rootMessageId,
        requesterId: turn.senderId,
        ...(turn.senderName ? { requesterName: turn.senderName } : {}),
        title: turn.text.slice(0, 100),
      });
    } else {
      gate.registerThreadAnchor(project.id, task.slug, turn.rootMessageId);
    }

    const wasBlockedBeforeTurn = task.stage === 'blocked';
    const proposalDigestBefore = task.specWorktreePath
      ? await readProposalDigest(task.specWorktreePath, task.slug)
      : undefined;
    const readinessBefore = task.specWorktreePath
      ? await inspectGate1PackageReadiness(task.specWorktreePath, task.slug)
      : undefined;
    const effectiveMessageText = wasBlockedBeforeTurn
      ? `[System Notice: Task "${task.slug}" is currently BLOCKED. If the sender is the requester or a Project Maintainer supplying recovery guidance, acknowledge it concisely — SpecOvO will automatically retry execution with their supplemental guidance.]\n\n${turn.text}`
      : turn.text;

    const result = await streamOrchestratorTurnInThread({
      client: options.getClient(project.id),
      replyToMessageId: turn.messageId,
      projectId: project.id,
      canonicalThreadId: turn.threadId,
      initialStatus: wasBlockedBeforeTurn
        ? 'Processing recovery guidance...'
        : 'Analyzing request...',
      ...(options.onThreadAlias ? { onThreadAlias: options.onThreadAlias } : {}),
      runTurn: (onToolStep) => {
        const sandboxStage =
          task.stage === 'merging'
            ? ('post_gate_2_sync' as const)
            : task.codeWorktreePath
              ? ('post_gate_1' as const)
              : ('pre_gate_1' as const);
        const approvedSpecSha =
          task.latestApprovedSpecCommitSha ?? task.gate1ApprovedSpecCommitSha;
        return orchestrator.handleThreadMessage({
          projectConfig: project,
          threadId: turn.threadId,
          senderId: turn.senderId,
          ...(turn.senderName ? { senderName: turn.senderName } : {}),
          messageText: effectiveMessageText,
          messageId: turn.messageId,
          changeSlug: task.slug,
          ...(task.specWorktreePath ? { specWorktreePath: task.specWorktreePath } : {}),
          ...(task.codeWorktreePath ? { codeWorktreePath: task.codeWorktreePath } : {}),
          sandboxStage,
          ...(approvedSpecSha ? { approvedSpecCommitSha: approvedSpecSha } : {}),
          onToolStep,
        });
      },
    });

    if (result.steeredSubagent) {
      const progress = gate.getProgressCard(project.id, task.slug);
      await progress?.updateProgress({
        currentAction:
          'Live steer delivered; Coder applying incremental updates in existing Code worktree',
      });
      await gate.syncTaskToBitable(project.id, task.slug);
      return;
    }

    if (wasBlockedBeforeTurn) {
      await gate.tryContextualThreadRetry(project.id, task.slug, turn.senderId, turn.text);
      return;
    }

    // Post-turn canonical disk readiness check: if Orchestrator authored or completed a valid,
    // converged change package during this turn (with zero open questions), automatically
    // submit Gate 1 for Maintainer review without requiring a bespoke submission tool.
    if (
      result.interviewQuestionCount === 0 &&
      !result.spawnedAsyncSubagentId &&
      !orchestrator.getActiveBackgroundSubagent(project.id, turn.threadId)
    ) {
      const latestTask = options.store.readTaskState(project.id, task.slug);
      if (
        latestTask.specWorktreePath &&
        latestTask.stage === 'intake'
      ) {
        const proposalDigestAfter = await readProposalDigest(
          latestTask.specWorktreePath,
          latestTask.slug,
        );
        const readiness = await inspectGate1PackageReadiness(
          latestTask.specWorktreePath,
          latestTask.slug,
        );
        if (
          readiness.ready &&
          proposalDigestAfter !== undefined &&
          (proposalDigestAfter !== proposalDigestBefore || !readinessBefore?.ready)
        ) {
          await gate.submitGate1ForReview(project.id, latestTask.slug);
        }
      }
    }
  };

  return {
    store: options.store,
    worktreeManager,
    merger,
    sandbox,
    bashExecutor,
    worktreePort,
    orchestrator,
    gate,
    onboarding,
    handleRoutedTurn,
    handleCardAction: (event) => gate.handleCardAction(event),
    dispose: async () => {
      await gate.dispose();
      await orchestrator.closeAll();
    },
  };
}

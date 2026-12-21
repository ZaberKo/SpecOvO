import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from '@earendil-works/chord/context';
import { contentText, type Models } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  Harness,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  section,
  type Conversation,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { openNodeJsonlStorage } from '@earendil-works/pi-durable/storage/jsonl/node';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-durable/tools';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import {
  checkPreSyncSpecImmutability,
  getRefSha,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import { emitCuratedSkillsSync } from '../storage/curated-skills.js';
import {
  SandboxedDurableExecutionEnv,
  createSearchChatLogTool,
  createUnifiedBwrapBashTool,
} from './durable-env.js';
import {
  archiveConvergedRootGrillToChange,
  inspectGate1PackageReadiness,
} from './gate1-readiness.js';
import { createDefaultLegacySpecBootstrapSkill } from './legacy-bootstrap-skill.js';
import {
  buildOrchestratorSystemPrompt,
  countInterviewQuestions,
  inspectConclusionFirstReply,
  type ConclusionFirstInspection,
} from './prompts.js';
import type {
  PendingSubagentQuestion,
  SpecApplyExecutionHandle,
} from './spec-apply-runner.js';
import { runExploreSubagent } from './subagents.js';
import {
  AgentRuntimeError,
  isMaintainer,
  resolveThreadDurableDirectory,
  type ChatLogSearchPort,
  type ChatLogSearchQuery,
  type GlobalAgentConfig,
  type LegacyRepoModuleSummary,
  type LegacySpecBootstrapSkillHook,
  type ProgressHeartbeatEvent,
  type ProjectAgentConfig,
  type ProvisionedProjectWorkspace,
  type SandboxCeilingStage,
  type SandboxedBashExecutor,
  type TaskLifecycleStage,
  type WorktreeLifecyclePort,
} from './types.js';

export type LegacyRepoModuleSummaryJson = {
  modules: string[];
  detectedStack: string[];
  entrypoints: string[];
  candidateCapabilities?: string[];
  verificationCommands?: string[];
  competingDependencies?: string[];
  ambiguitySignals?: string[];
};

export type LiveThreadProgressJson = {
  stage: 'coding' | 'verifying' | 'outcome_review' | 'blocked';
  action: string;
  elapsedMs: number;
  reworkRound: number;
  maxReworkRounds: number;
  updatedAt: number;
};

export type PendingSubagentQuestionJson = {
  questionId: string;
  question: string;
  contextSummary?: string;
  sessionName?: string;
  askedAt: number;
};

export type DurableThreadWorkflowState = {
  projectId: string;
  threadId: string;
  requesterId: string;
  stage: TaskLifecycleStage;
  sandboxStage: SandboxCeilingStage;
  changeSlug: string | null;
  specWorktreePath: string | null;
  codeWorktreePath: string | null;
  onboardingMode: 'empty_repo_grill' | 'legacy_bootstrap' | null;
  legacyProbeSummary: LegacyRepoModuleSummaryJson | null;
  workspaceProvisioned: boolean;
  gate1Approved: boolean;
  turnCount: number;
  liveProgress?: LiveThreadProgressJson | null;
  pendingSubagentQuestion?: PendingSubagentQuestionJson | null;
};

export const ThreadWorkflowDoc = defineDoc<DurableThreadWorkflowState>({
  kind: 'specovo.thread.workflow',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({
    projectId: '',
    threadId: '',
    requesterId: '',
    stage: 'intake',
    sandboxStage: 'pre_gate_1',
    changeSlug: null,
    specWorktreePath: null,
    codeWorktreePath: null,
    onboardingMode: null,
    legacyProbeSummary: null,
    workspaceProvisioned: false,
    gate1Approved: false,
    turnCount: 0,
    liveProgress: null,
    pendingSubagentQuestion: null,
  }),
  checkpointWhen: () => true,
});

function cloneWorkflowDocState(doc: DurableThreadWorkflowState): DurableThreadWorkflowState {
  return {
    projectId: doc.projectId,
    threadId: doc.threadId,
    requesterId: doc.requesterId,
    stage: doc.stage,
    sandboxStage: doc.sandboxStage,
    changeSlug: doc.changeSlug,
    specWorktreePath: doc.specWorktreePath,
    codeWorktreePath: doc.codeWorktreePath,
    onboardingMode: doc.onboardingMode,
    legacyProbeSummary: doc.legacyProbeSummary
      ? {
          modules: [...doc.legacyProbeSummary.modules],
          detectedStack: [...doc.legacyProbeSummary.detectedStack],
          entrypoints: [...doc.legacyProbeSummary.entrypoints],
          ...(doc.legacyProbeSummary.candidateCapabilities
            ? { candidateCapabilities: [...doc.legacyProbeSummary.candidateCapabilities] }
            : {}),
          ...(doc.legacyProbeSummary.verificationCommands
            ? { verificationCommands: [...doc.legacyProbeSummary.verificationCommands] }
            : {}),
          ...(doc.legacyProbeSummary.competingDependencies
            ? { competingDependencies: [...doc.legacyProbeSummary.competingDependencies] }
            : {}),
          ...(doc.legacyProbeSummary.ambiguitySignals
            ? { ambiguitySignals: [...doc.legacyProbeSummary.ambiguitySignals] }
            : {}),
        }
      : null,
    workspaceProvisioned: doc.workspaceProvisioned,
    gate1Approved: doc.gate1Approved,
    turnCount: doc.turnCount,
    liveProgress: doc.liveProgress ? { ...doc.liveProgress } : null,
    pendingSubagentQuestion: doc.pendingSubagentQuestion
      ? { ...doc.pendingSubagentQuestion }
      : null,
  };
}

function toJsonProbeSummary(summary: LegacyRepoModuleSummary): LegacyRepoModuleSummaryJson {
  return {
    modules: [...summary.modules],
    detectedStack: [...summary.detectedStack],
    entrypoints: [...summary.entrypoints],
    ...(summary.candidateCapabilities
      ? { candidateCapabilities: [...summary.candidateCapabilities] }
      : {}),
    ...(summary.verificationCommands
      ? { verificationCommands: [...summary.verificationCommands] }
      : {}),
    ...(summary.competingDependencies
      ? { competingDependencies: [...summary.competingDependencies] }
      : {}),
    ...(summary.ambiguitySignals ? { ambiguitySignals: [...summary.ambiguitySignals] } : {}),
  };
}

const RecordCommentResolutionsToolSchema = Type.Object(
  {
    resolutions: Type.Array(
      Type.Object(
        {
          commentId: Type.String({ minLength: 1 }),
          resolutionSummary: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

interface ActiveOrchestratorSession {
  readonly key: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly durableDir: string;
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly searchQueries: ChatLogSearchQuery[];
  currentSystemPrompt: string;
  currentSandboxStage: SandboxCeilingStage;
  currentSpecWorktreePath?: string;
  currentCodeWorktreePath?: string;
  currentChangeSlug?: string;
  currentApprovedSpecCommitSha?: string;
  currentTargetRepoPath: string;
  currentProjectConfig: ProjectAgentConfig;
  currentTurnSenderId?: string;
  currentTurnSenderIsAuthorized: boolean;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  turnSubmittedGate1: boolean;
  turnRepliedSubagent: boolean;
  turnSteeredSubagent: boolean;
  turnDeniedUnauthorizedEdit: boolean;
  turnRecordedCommentResolutions: Map<string, string>;
  lastActiveAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface Gate1ReviewToolSubmissionInput {
  readonly projectId: string;
  readonly threadId: string;
  readonly changeSlug: string;
  readonly specWorktreePath: string;
  readonly summary?: string;
}

export interface Gate1ReviewToolSubmissionOutcome {
  readonly reviewDocUrl?: string;
  readonly riskTier?: 'green' | 'yellow' | 'red';
  readonly round?: number;
}

export type Gate1ReviewSubmitter = (
  input: Gate1ReviewToolSubmissionInput,
) => Promise<Gate1ReviewToolSubmissionOutcome>;

export type ApprovedSpecCommitRecorder = (input: {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly commitSha: string;
}) => void | Promise<void>;

export interface ThreadOrchestratorManagerOptions {
  readonly specovoHome: string;
  readonly models: Models | (() => Models);
  readonly globalConfig: GlobalAgentConfig | (() => GlobalAgentConfig);
  readonly chatLogPort: ChatLogSearchPort;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort: WorktreeLifecyclePort;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly onSubmitGate1Review?: Gate1ReviewSubmitter;
  readonly onApprovedSpecCommit?: ApprovedSpecCommitRecorder;
  readonly idleHibernationMs?: number;
  readonly includeRecentBotInvocations?: boolean;
  readonly maxRecentBotInvocations?: number;
  readonly now?: () => number;
}

export interface HandleThreadMessageInput {
  readonly projectConfig: ProjectAgentConfig;
  readonly threadId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly messageText: string;
  readonly messageId?: string;
  readonly changeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly sandboxStage?: SandboxCeilingStage;
  readonly approvedSpecCommitSha?: string;
  readonly allowBatchQuestions?: boolean;
  readonly onToolStep?: (stepDescription: string) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly context?: Context;
}

export interface OrchestratorTurnResult {
  readonly status: 'answered' | 'blocked_uninitialized' | 'unauthorized_mid_task_edit';
  readonly replyText: string;
  readonly conversationId?: string;
  readonly durableDir?: string;
  readonly wokeFromHibernation: boolean;
  readonly provisionedWorkspace?: ProvisionedProjectWorkspace;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly repliedSubagent?: boolean;
  readonly steeredSubagent?: boolean;
  readonly updatedSpecCommitSha?: string;
  readonly recordedCommentResolutions?: Readonly<Record<string, string>>;
  readonly conclusionFirst: ConclusionFirstInspection;
  readonly interviewQuestionCount: number;
  readonly chatLogQueriesExecuted: readonly ChatLogSearchQuery[];
  readonly gate1Submitted?: boolean;
  readonly workflowState?: Readonly<DurableThreadWorkflowState>;
}

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`, supporting
 * idle disk hibernation, wake-on-event recovery, agentic `chat-log/` search,
 * Maintainer-only Day-0 / Legacy Spec Bootstrap onboarding, non-blocking Q&A,
 * and `Bot`-buffered incremental `changes/<slug>/` revision steering.
 */
export class ThreadOrchestratorManager {
  private readonly options: ThreadOrchestratorManagerOptions;
  private readonly activeSessions = new Map<string, ActiveOrchestratorSession>();
  private readonly sessionOpenLocks = new Map<string, Promise<ActiveOrchestratorSession>>();
  private readonly backgroundRuns = new Map<string, SpecApplyExecutionHandle>();
  private readonly hibernatedThreads = new Set<string>();
  private readonly nowFn: () => number;
  private readonly legacyBootstrapSkill: LegacySpecBootstrapSkillHook;
  private gate1Submitter?: Gate1ReviewSubmitter;
  private approvedSpecCommitRecorder?: ApprovedSpecCommitRecorder;

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.legacyBootstrapSkill =
      options.legacyBootstrapSkill ?? createDefaultLegacySpecBootstrapSkill();
    this.gate1Submitter = options.onSubmitGate1Review;
    this.approvedSpecCommitRecorder = options.onApprovedSpecCommit;
  }

  public setGate1ReviewSubmitter(submitter: Gate1ReviewSubmitter | undefined): void {
    this.gate1Submitter = submitter;
  }

  public setApprovedSpecCommitRecorder(
    recorder: ApprovedSpecCommitRecorder | undefined,
  ): void {
    this.approvedSpecCommitRecorder = recorder;
  }

  private sessionKey(projectId: string, threadId: string): string {
    return `${projectId}::${threadId}`;
  }

  private getGlobalConfig(): GlobalAgentConfig {
    return typeof this.options.globalConfig === 'function'
      ? this.options.globalConfig()
      : this.options.globalConfig;
  }

  private getModels(): Models {
    return typeof this.options.models === 'function'
      ? this.options.models()
      : this.options.models;
  }

  private resolveOrchestratorModelRef(): ModelRef {
    const cfg = this.getGlobalConfig().orchestrator;
    const modelId = cfg.modelId ?? cfg.model;
    if (!modelId || modelId.trim().length === 0) {
      throw new AgentRuntimeError(
        'INVALID_IDENTIFIER',
        'orchestrator.model (or orchestrator.modelId) must be configured in config.jsonc',
      );
    }
    return {
      provider: cfg.provider,
      modelId: modelId.trim(),
    };
  }

  public isThreadActiveInMemory(projectId: string, threadId: string): boolean {
    return this.activeSessions.has(this.sessionKey(projectId, threadId));
  }

  public isThreadHibernated(projectId: string, threadId: string): boolean {
    const key = this.sessionKey(projectId, threadId);
    return !this.activeSessions.has(key) && this.hibernatedThreads.has(key);
  }

  public attachBackgroundSpecApply(
    projectId: string,
    threadId: string,
    handle: SpecApplyExecutionHandle,
  ): void {
    const key = this.sessionKey(projectId, threadId);
    this.backgroundRuns.set(key, handle);
    void handle.result
      .finally(() => {
        if (this.backgroundRuns.get(key) === handle) {
          this.backgroundRuns.delete(key);
        }
      })
      .catch(() => {
        // Result errors are handled by caller awaiting handle.result.
      });
  }

  public getActiveBackgroundRun(
    projectId: string,
    threadId: string,
  ): SpecApplyExecutionHandle | undefined {
    const handle = this.backgroundRuns.get(this.sessionKey(projectId, threadId));
    return handle?.isRunning() ? handle : undefined;
  }

  /**
   * Centrally records a `report_progress` update from `Execution Subagent` into `Orchestrator`'s
   * durable `ThreadWorkflowDoc` and passive transcript (`type: "write"`) without burning an
   * extra `Orchestrator` LLM turn.
   */
  public async recordSubagentProgress(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    event: ProgressHeartbeatEvent,
  ): Promise<void> {
    const { session } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      undefined,
      undefined,
      event.changeSlug,
    );
    await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.liveProgress = {
        stage: event.stage,
        action: event.action,
        elapsedMs: event.elapsedMs,
        reworkRound: event.reworkRound ?? 1,
        maxReworkRounds: event.maxReworkRounds,
        updatedAt: event.timestamp,
      };
    }, BACKGROUND_CONTEXT);
    await session.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'specovo.subagent.progress',
          data: {
            changeSlug: event.changeSlug,
            stage: event.stage,
            action: event.action,
            reworkRound: event.reworkRound ?? 1,
            maxReworkRounds: event.maxReworkRounds,
            elapsedMs: event.elapsedMs,
          },
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
  }

  /**
   * Centrally records a live `ask_bot` question parked by `Execution Subagent` into
   * `Orchestrator`'s durable `ThreadWorkflowDoc` and passive transcript.
   */
  public async recordSubagentQuestion(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    question: PendingSubagentQuestion,
  ): Promise<void> {
    const { session } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      undefined,
      undefined,
      question.changeSlug,
    );
    await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.pendingSubagentQuestion = {
        questionId: question.questionId,
        question: question.question,
        ...(question.contextSummary ? { contextSummary: question.contextSummary } : {}),
        ...(question.sessionName ? { sessionName: question.sessionName } : {}),
        askedAt: question.askedAt,
      };
    }, BACKGROUND_CONTEXT);
    await session.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'specovo.subagent.ask_bot',
          data: {
            questionId: question.questionId,
            changeSlug: question.changeSlug,
            question: question.question,
            ...(question.contextSummary ? { contextSummary: question.contextSummary } : {}),
            ...(question.sessionName ? { sessionName: question.sessionName } : {}),
          },
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
  }

  private armIdleHibernationTimer(session: ActiveOrchestratorSession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    const idleMs = this.options.idleHibernationMs;
    if (idleMs !== undefined && idleMs > 0) {
      const timer = setTimeout(() => {
        void this.hibernateThread(session.projectId, session.threadId);
      }, idleMs);
      timer.unref?.();
      session.idleTimer = timer;
    }
  }

  /**
   * Hibernates an idle thread's `Orchestrator` session to disk under
   * `projects/<id>/durable/`, freeing in-memory `Harness` resources.
   */
  public async hibernateThread(projectId: string, threadId: string): Promise<boolean> {
    const key = this.sessionKey(projectId, threadId);
    const existing = this.activeSessions.get(key);
    if (!existing) {
      return false;
    }
    if (existing.idleTimer !== undefined) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
    }
    this.activeSessions.delete(key);
    this.hibernatedThreads.add(key);
    await existing.harness.close(BACKGROUND_CONTEXT);
    return true;
  }

  public async closeAll(): Promise<void> {
    const runningHandles = [...this.backgroundRuns.values()];
    this.backgroundRuns.clear();
    await Promise.allSettled(runningHandles.map((h) => h.cancel()));

    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      if (s.idleTimer !== undefined) {
        clearTimeout(s.idleTimer);
      }
    }
    await Promise.allSettled(sessions.map((s) => s.harness.close(BACKGROUND_CONTEXT)));
  }

  /**
   * Re-opens and wakes a persisted `pi-durable` thread session from disk on daemon
   * startup without dispatching a new LLM prompt turn.
   */
  public async recoverThreadSession(input: {
    readonly projectConfig: ProjectAgentConfig;
    readonly threadId: string;
    readonly changeSlug?: string;
    readonly specWorktreePath?: string;
    readonly codeWorktreePath?: string;
  }): Promise<{
    readonly conversationId: string;
    readonly durableDir: string;
    readonly wokeFromHibernation: boolean;
    readonly workflowState?: Readonly<DurableThreadWorkflowState>;
  }> {
    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      input.projectConfig,
      input.threadId,
      input.specWorktreePath,
      input.codeWorktreePath,
      input.changeSlug,
    );
    const workflowState = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );
    this.armIdleHibernationTimer(session);
    return {
      conversationId: String(session.conversation.id),
      durableDir: session.durableDir,
      wokeFromHibernation,
      ...(workflowState ? { workflowState } : {}),
    };
  }

  private async acquireOrWakeSession(
    projectConfig: ProjectAgentConfig,
    threadId: string,
    specWorktreePath?: string,
    codeWorktreePath?: string,
    changeSlug?: string,
  ): Promise<{ session: ActiveOrchestratorSession; wokeFromHibernation: boolean }> {
    const key = this.sessionKey(projectConfig.id, threadId);
    const inMemory = this.activeSessions.get(key);
    if (inMemory) {
      if (specWorktreePath) inMemory.currentSpecWorktreePath = specWorktreePath;
      if (codeWorktreePath) inMemory.currentCodeWorktreePath = codeWorktreePath;
      if (changeSlug) inMemory.currentChangeSlug = changeSlug;
      inMemory.currentTargetRepoPath = projectConfig.repoPath;
      inMemory.currentProjectConfig = projectConfig;
      inMemory.lastActiveAt = this.nowFn();
      return { session: inMemory, wokeFromHibernation: false };
    }

    const pendingLock = this.sessionOpenLocks.get(key);
    if (pendingLock) {
      const opened = await pendingLock;
      return { session: opened, wokeFromHibernation: true };
    }

    const durableDir = resolveThreadDurableDirectory(
      this.options.specovoHome,
      projectConfig.id,
      threadId,
    );

    let existedOnDisk = this.hibernatedThreads.has(key);
    if (!existedOnDisk) {
      try {
        const stat = await fs.stat(path.join(durableDir, 'main.jsonl'));
        existedOnDisk = stat.isFile();
      } catch {
        existedOnDisk = false;
      }
    }

    const openPromise = (async (): Promise<ActiveOrchestratorSession> => {
      await fs.mkdir(durableDir, { recursive: true });
      const resolvedHome = path.resolve(this.options.specovoHome);
      const workflowSkillsDir = path.join(resolvedHome, 'skills', 'workflow');
      emitCuratedSkillsSync({
        homeDir: resolvedHome,
        skillsDir: path.join(resolvedHome, 'skills'),
        workflowSkillsDir,
        cliSkillsDir: path.join(resolvedHome, 'skills', 'cli'),
      });
      const searchQueries: ChatLogSearchQuery[] = [];

      const sessionBox: { ref?: ActiveOrchestratorSession } = {};
      const optionsRef = this.options;
      const modelRefFn = (): ModelRef => this.resolveOrchestratorModelRef();
      const getGate1Submitter = (): Gate1ReviewSubmitter | undefined => this.gate1Submitter;

      const getActiveRunFn = (): SpecApplyExecutionHandle | undefined =>
        this.getActiveBackgroundRun(projectConfig.id, threadId);

      const commitBotSpecRevisionIfDirty = async (
        active: ActiveOrchestratorSession,
        reasonLabel: string,
      ): Promise<string | undefined> => {
        const specWorktree = active.currentSpecWorktreePath;
        const slug = active.currentChangeSlug;
        if (!specWorktree || !slug || !(await isGitRepository(specWorktree))) {
          return undefined;
        }
        await checkPreSyncSpecImmutability({
          specWorktreePath: specWorktree,
          baseBranch: active.currentProjectConfig.baseBranch,
          restoreOnViolation: true,
        });
        const changeRel = `changes/${slug}`;
        const statusRes = await runGit(specWorktree, ['status', '--porcelain', '--', changeRel], {
          allowFailure: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          await runGit(specWorktree, ['add', '-A', '--', changeRel]);
          const stagedRes = await runGit(
            specWorktree,
            ['diff', '--cached', '--name-only', '--', changeRel],
            { allowFailure: true },
          );
          if (stagedRes.exitCode === 0 && stagedRes.stdout.trim().length > 0) {
            await runGit(specWorktree, [
              'commit',
              '-m',
              `plan(${slug}): ${reasonLabel}`,
            ]);
          }
        }
        const headSha = (await getRefSha(specWorktree, 'HEAD')) ?? undefined;
        if (headSha) {
          active.currentApprovedSpecCommitSha = headSha;
          await this.approvedSpecCommitRecorder?.({
            projectId: active.currentProjectConfig.id,
            changeSlug: slug,
            commitSha: headSha,
          });
        }
        return headSha;
      };

      const searchChatLogTool = createSearchChatLogTool(
        this.options.chatLogPort,
        projectConfig.id,
        {
          queriesExecuted: searchQueries,
          onQuery: async (query) => {
            const label = query.keyword
              ? `Searching group chat history for "${query.keyword.slice(0, 48)}"...`
              : 'Searching group chat history...';
            await sessionBox.ref?.currentOnToolStep?.(label);
          },
        },
      );

      const unifiedBashTool = createUnifiedBwrapBashTool({
        bashExecutor: this.options.bashExecutor,
        onStep: async () => {
          await sessionBox.ref?.currentOnToolStep?.('Running sandboxed bash inspection...');
        },
        getExecutionTarget: () => {
          const active = sessionBox.ref;
          return {
            projectId: projectConfig.id,
            stage: active?.currentSandboxStage ?? 'pre_gate_1',
            callerRole: 'orchestrator',
            cwd: active?.currentSpecWorktreePath ?? projectConfig.repoPath,
            changeSlug: active?.currentChangeSlug,
            specWorktreePath: active?.currentSpecWorktreePath,
            codeWorktreePath: active?.currentCodeWorktreePath,
          };
        },
      });

      const delegateExploreTool = defineTool({
        name: 'delegate_explore_subagent',
        description:
          'Spawn a stateless, blank-context read-only Explore Subagent (enforced via kernel-level bwrap --ro-bind mounts) to inspect Target Code Repo or Spec Repo files.',
        parameters: Type.Object(
          {
            question: Type.String({
              minLength: 1,
              description: 'Focused read-only exploration question for the Explore Subagent.',
            }),
          },
          { additionalProperties: false },
        ),
        replay: 'safe',
        async execute(rawArgs, _api, toolContext) {
          const { question } = rawArgs as { question: string };
          const active = sessionBox.ref;
          const activeProj = active?.currentProjectConfig ?? projectConfig;
          await active?.currentOnToolStep?.('Delegating read-only Explore Subagent...');
          const roots = [
            activeProj.repoPath,
            active?.currentSpecWorktreePath,
            active?.currentCodeWorktreePath,
            '/tmp',
          ].filter((p): p is string => Boolean(p));

          const exploreResult = await runExploreSubagent({
            projectId: activeProj.id,
            prompt: question,
            models:
              typeof optionsRef.models === 'function' ? optionsRef.models() : optionsRef.models,
            model: modelRefFn(),
            cwd: activeProj.repoPath,
            readableRoots: roots,
            bashExecutor: optionsRef.bashExecutor,
            changeSlug: active?.currentChangeSlug,
            specWorktreePath: active?.currentSpecWorktreePath,
            codeWorktreePath: active?.currentCodeWorktreePath,
            authorConversationId: active?.conversation.id,
            context: toolContext,
          });
          return {
            output: [{ type: 'text', text: exploreResult.answerText }],
            details: { subagentConversationId: exploreResult.subagentConversationId },
          };
        },
      });

      const replySubagentTool = defineTool({
        name: 'reply_subagent',
        description:
          'Deliver the task requester or Project Maintainer execution clarification back to a parked Execution Subagent (`ask_bot`) so it wakes and relays the answer into the live Herdr Coder session without rolling back code or altering approved Spec rules.',
        parameters: Type.Object(
          {
            replyText: Type.String({
              minLength: 1,
              description: 'Clarification text to deliver to Execution Subagent and live Coder.',
            }),
            questionId: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Optional pending questionId from ask_bot.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs, api, toolContext) {
          const args = rawArgs as { replyText: string; questionId?: string };
          const active = sessionBox.ref;
          if (!active) {
            return { output: [{ type: 'text', text: 'Orchestrator session is not active.' }] };
          }
          if (!active.currentTurnSenderIsAuthorized) {
            active.turnDeniedUnauthorizedEdit = true;
            return {
              output: [
                {
                  type: 'text',
                  text: 'Permission denied: only the task requester or a Project Maintainer may answer Execution Subagent clarifications.',
                },
              ],
            };
          }
          const bgRun = getActiveRunFn();
          if (!bgRun) {
            return {
              output: [{ type: 'text', text: 'No active Execution Subagent is currently running.' }],
            };
          }
          const updatedSpecSha = await commitBotSpecRevisionIfDirty(
            active,
            'revise change package from thread reply clarification',
          );
          const delivered = await bgRun.deliverBotReply({
            replyText: args.replyText,
            answeredBy: active.currentTurnSenderId ?? 'user',
            ...(args.questionId ? { questionId: args.questionId } : {}),
            ...(updatedSpecSha ? { updatedSpecCommitSha: updatedSpecSha } : {}),
          });
          if (!delivered) {
            return {
              output: [
                {
                  type: 'text',
                  text: 'Execution Subagent does not have a matching parked ask_bot question; use steer_subagent if sending proactive mid-run guidance.',
                },
              ],
            };
          }
          active.turnRepliedSubagent = true;
          await api.commit(async (tx) => {
            const doc = await tx.doc(ThreadWorkflowDoc, active.conversation.id);
            doc.pendingSubagentQuestion = null;
          }, toolContext);
          return {
            output: [
              {
                type: 'text',
                text: 'Delivered clarification signal to Execution Subagent; live Herdr Coder session resumed.',
              },
            ],
          };
        },
      });

      const steerSubagentTool = defineTool({
        name: 'steer_subagent',
        description:
          'Steer the running Execution Subagent (and its live Herdr Coder session) with incremental guidance or newly committed changes/<slug>/ requirement updates without killing the session or rolling back Code worktree.',
        parameters: Type.Object(
          {
            guidance: Type.String({
              minLength: 1,
              description:
                'Concise incremental guidance for Execution Subagent / live Coder (if requirements changed, update changes/<slug>/ files FIRST before calling steer_subagent).',
            }),
          },
          { additionalProperties: false },
        ),
        replay: 'unsafe',
        async execute(rawArgs) {
          const { guidance } = rawArgs as { guidance: string };
          const active = sessionBox.ref;
          if (!active) {
            return { output: [{ type: 'text', text: 'Orchestrator session is not active.' }] };
          }
          if (!active.currentTurnSenderIsAuthorized) {
            active.turnDeniedUnauthorizedEdit = true;
            return {
              output: [
                {
                  type: 'text',
                  text: 'Permission denied: only the task requester or a Project Maintainer may steer Execution Subagent or modify requirements.',
                },
              ],
            };
          }
          const bgRun = getActiveRunFn();
          if (!bgRun) {
            return {
              output: [{ type: 'text', text: 'No active Execution Subagent is currently running.' }],
            };
          }
          const updatedSpecSha = await commitBotSpecRevisionIfDirty(
            active,
            'revise change package from live thread steer',
          );
          const ok = await bgRun.steerSubagent({
            guidance,
            steeredBy: active.currentTurnSenderId ?? 'user',
            ...(updatedSpecSha ? { updatedSpecCommitSha: updatedSpecSha } : {}),
          });
          if (ok) {
            active.turnSteeredSubagent = true;
          }
          return {
            output: [
              {
                type: 'text',
                text: ok
                  ? 'Committed any changes/<slug>/ Spec revision and delivered live steering guidance to Execution Subagent.'
                  : 'Could not steer Execution Subagent (run already finishing).',
              },
            ],
          };
        },
      });

      const recordCommentResolutionsTool = defineTool({
        name: 'record_comment_resolutions',
        description:
          'Record structured per-comment resolution summaries (`{ commentId, resolutionSummary }`) after applying inline Cloud Doc review comments to changes/<slug>/.',
        parameters: RecordCommentResolutionsToolSchema,
        replay: 'safe',
        async execute(rawArgs) {
          if (!Value.Check(RecordCommentResolutionsToolSchema, rawArgs)) {
            throw new AgentRuntimeError(
              'INVALID_AUDIT_VERDICT',
              'Invalid record_comment_resolutions payload',
            );
          }
          const active = sessionBox.ref;
          if (active) {
            for (const item of rawArgs.resolutions) {
              active.turnRecordedCommentResolutions.set(
                item.commentId.trim(),
                item.resolutionSummary.trim(),
              );
            }
          }
          return {
            output: [
              {
                type: 'text',
                text: `Recorded ${rawArgs.resolutions.length} comment resolution(s).`,
              },
            ],
          };
        },
      });

      const submitGate1ReviewTool = defineTool({
        name: 'submit_gate1_review',
        description:
          'Validate the authored Spec change package under changes/<slug>/, archive converged grill.md, run the independent Gate-1 pre-approval auditor, publish the single-page folded Feishu review Cloud Doc, and dispatch Maintainer DM approval cards.',
        parameters: Type.Object(
          {
            slug: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  'Target change slug under changes/<slug>/ (defaults to the active thread change slug).',
              }),
            ),
            summary: Type.Optional(
              Type.String({
                description: 'Optional 1-sentence summary of the submitted change package.',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        replay: 'safe',
        async execute(rawArgs) {
          const parsedArgs = rawArgs as { slug?: string; summary?: string };
          const active = sessionBox.ref;
          if (!active) {
            return {
              output: [
                {
                  type: 'text',
                  text: 'Cannot submit Gate-1 review: Orchestrator session is not initialized.',
                },
              ],
            };
          }
          if (active.currentSandboxStage !== 'pre_gate_1') {
            return {
              output: [
                {
                  type: 'text',
                  text: `Cannot submit Gate-1 review while task is in sandbox stage "${active.currentSandboxStage}".`,
                },
              ],
            };
          }
          const activeSlug = (active.currentChangeSlug || '').trim();
          const requestedSlug = (parsedArgs.slug?.trim() || '').trim();
          if (activeSlug && requestedSlug && requestedSlug !== activeSlug) {
            return {
              output: [
                {
                  type: 'text',
                  text: `Gate-1 submission blocked: requested slug "${requestedSlug}" does not match this thread's active change slug "${activeSlug}". Write the change package under changes/${activeSlug}/ and call submit_gate1_review again.`,
                },
              ],
            };
          }
          const targetSlug = activeSlug || requestedSlug;
          const specWorktree = active.currentSpecWorktreePath;
          if (!targetSlug || !specWorktree) {
            return {
              output: [
                {
                  type: 'text',
                  text: 'Cannot submit Gate-1 review: active changeSlug or Spec worktree path is not available.',
                },
              ],
            };
          }

          await active.currentOnToolStep?.(`Validating change package "${targetSlug}" for Gate-1 review...`);
          const readiness = await inspectGate1PackageReadiness(specWorktree, targetSlug);
          if (!readiness.ready) {
            return {
              output: [
                {
                  type: 'text',
                  text: `Gate-1 submission blocked: ${readiness.reason ?? 'incomplete change package'} Complete the required files under changes/${targetSlug}/ and call submit_gate1_review again.`,
                },
              ],
            };
          }

          await archiveConvergedRootGrillToChange(specWorktree, targetSlug);
          const submitter = getGate1Submitter();
          if (!submitter) {
            active.turnSubmittedGate1 = true;
            return {
              output: [
                {
                  type: 'text',
                  text: `Validated change package "${targetSlug}" for Gate-1 review.`,
                },
              ],
            };
          }

          await active.currentOnToolStep?.(
            `Running Gate-1 pre-review auditor & publishing review Cloud Doc for "${targetSlug}"...`,
          );
          const submitted = await submitter({
            projectId: projectConfig.id,
            threadId,
            changeSlug: targetSlug,
            specWorktreePath: specWorktree,
            ...(parsedArgs.summary ? { summary: parsedArgs.summary } : {}),
          });
          active.turnSubmittedGate1 = true;
          const docNote = submitted.reviewDocUrl ? ` Review Doc: ${submitted.reviewDocUrl}` : '';
          const tierNote = submitted.riskTier ? ` (tier=${submitted.riskTier}, round=${submitted.round ?? 1})` : '';
          return {
            output: [
              {
                type: 'text',
                text: `Submitted "${targetSlug}" for Gate-1 Maintainer approval${tierNote}.${docNote}`,
              },
            ],
          };
        },
      });

      const OrchestratorExtension = defineExtension({
        name: 'specovo-orchestrator',
        sections: [
          section(
            'specovo_orchestrator_contract',
            () => sessionBox.ref?.currentSystemPrompt ?? '',
            { tag: true },
          ),
        ],
        tools: [
          searchChatLogTool,
          createReadTool(),
          createWriteTool(),
          createEditTool(),
          unifiedBashTool,
          delegateExploreTool,
          submitGate1ReviewTool,
          replySubagentTool,
          steerSubagentTool,
          recordCommentResolutionsTool,
        ],
      });

      const registry = createRegistry();
      registry.install(OrchestratorExtension);

      const storage = await openNodeJsonlStorage(durableDir, BACKGROUND_CONTEXT);
      const harness = await Harness.open(
        storage,
        {
          models: () => this.getModels(),
          registry,
          env: ({ cwd }) =>
            new SandboxedDurableExecutionEnv(() => {
              const active = sessionBox.ref;
              const readableRoots = [
                projectConfig.repoPath,
                workflowSkillsDir,
                active?.currentSpecWorktreePath,
                active?.currentCodeWorktreePath,
                '/tmp',
              ].filter((p): p is string => Boolean(p));
              const writableRoots =
                active && !active.currentTurnSenderIsAuthorized
                  ? []
                  : active?.currentSandboxStage === 'post_gate_2_sync'
                    ? [active.currentSpecWorktreePath, active.currentCodeWorktreePath].filter(
                        (p): p is string => Boolean(p),
                      )
                    : [active?.currentSpecWorktreePath].filter((p): p is string => Boolean(p));

              return {
                envId: `orchestrator:${projectConfig.id}:${threadId}`,
                cwd: active?.currentSpecWorktreePath ?? cwd ?? projectConfig.repoPath,
                projectId: projectConfig.id,
                stage: active?.currentSandboxStage ?? 'pre_gate_1',
                callerRole: 'orchestrator',
                changeSlug: active?.currentChangeSlug,
                readableRoots,
                writableRoots,
                specWorktreePath: active?.currentSpecWorktreePath,
                codeWorktreePath: active?.currentCodeWorktreePath,
                bashExecutor: this.options.bashExecutor,
              };
            }),
        },
        BACKGROUND_CONTEXT,
      );

      const modelRef = this.resolveOrchestratorModelRef();
      const thinkingLevel = this.getGlobalConfig().orchestrator.thinkingLevel;

      const conversation = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: modelRef,
          ...(thinkingLevel ? { thinkingLevel } : {}),
          cwd: specWorktreePath ?? projectConfig.repoPath,
        },
      });
      harness.resume();

      const existingDoc = await harness.snapshot(
        ThreadWorkflowDoc,
        conversation.id,
        BACKGROUND_CONTEXT,
      );

      const sessionObj: ActiveOrchestratorSession = {
        key,
        projectId: projectConfig.id,
        threadId,
        durableDir,
        harness,
        conversation,
        searchQueries,
        currentSystemPrompt: '',
        currentSandboxStage: existingDoc?.sandboxStage ?? 'pre_gate_1',
        currentSpecWorktreePath:
          specWorktreePath ?? existingDoc?.specWorktreePath ?? undefined,
        currentCodeWorktreePath:
          codeWorktreePath ?? existingDoc?.codeWorktreePath ?? undefined,
        currentChangeSlug: changeSlug ?? existingDoc?.changeSlug ?? undefined,
        currentTargetRepoPath: projectConfig.repoPath,
        currentProjectConfig: projectConfig,
        currentTurnSenderIsAuthorized: true,
        turnSubmittedGate1: false,
        turnRepliedSubagent: false,
        turnSteeredSubagent: false,
        turnDeniedUnauthorizedEdit: false,
        turnRecordedCommentResolutions: new Map(),
        lastActiveAt: this.nowFn(),
      };

      sessionBox.ref = sessionObj;
      this.hibernatedThreads.delete(key);
      this.activeSessions.set(key, sessionObj);
      return sessionObj;
    })();

    this.sessionOpenLocks.set(key, openPromise);
    try {
      const opened = await openPromise;
      return { session: opened, wokeFromHibernation: existedOnDisk };
    } finally {
      this.sessionOpenLocks.delete(key);
    }
  }

  /**
   * Handles an incoming `@Bot` thread intake or in-thread follow-up reply.
   */
  public async handleThreadMessage(
    input: HandleThreadMessageInput,
  ): Promise<OrchestratorTurnResult> {
    const { projectConfig, threadId, senderId, messageText } = input;
    const senderIsMaintainer = isMaintainer(projectConfig, senderId);

    // 1. Pre-initialization regular Member @Bot polite blocker (zero session creation).
    if (!projectConfig.initialized && !senderIsMaintainer) {
      const politeReply =
        'This project awaits initial Spec setup by a Project Maintainer before accepting member requests.';
      return {
        status: 'blocked_uninitialized',
        replyText: politeReply,
        wokeFromHibernation: false,
        conclusionFirst: inspectConclusionFirstReply(politeReply),
        interviewQuestionCount: 0,
        chatLogQueriesExecuted: [],
      };
    }

    // 2. Check active background spec-apply Subagent for progress Q&A, ask_bot reply, or live steering.
    const activeRun = this.getActiveBackgroundRun(projectConfig.id, threadId);
    let activeRunStatusNote: string | undefined;

    const { session, wokeFromHibernation } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      input.specWorktreePath,
      input.codeWorktreePath,
      input.changeSlug,
    );
    session.currentOnToolStep = input.onToolStep;
    session.turnSubmittedGate1 = false;
    session.turnRepliedSubagent = false;
    session.turnSteeredSubagent = false;
    session.turnDeniedUnauthorizedEdit = false;
    session.turnRecordedCommentResolutions = new Map();
    session.currentTurnSenderId = senderId;
    if (input.approvedSpecCommitSha) {
      session.currentApprovedSpecCommitSha = input.approvedSpecCommitSha;
    }

    const resolvedSandboxStage: SandboxCeilingStage =
      input.sandboxStage ??
      (!projectConfig.initialized
        ? 'pre_gate_1'
        : session.currentCodeWorktreePath
          ? 'post_gate_1'
          : 'pre_gate_1');
    session.currentSandboxStage = resolvedSandboxStage;

    // Before Orchestrator executes a post_gate_1 turn, verify and scrub only baseline living
    // `spec/` paths (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/archive/**`) without
    // passing `approvedGate1CommitSha`—preserving Orchestrator's own uncommitted `grill.md` and
    // `changes/<slug>/` drafts across multi-turn mid-run clarifications (while external CLIs are
    // scrubbed against `approvedGate1CommitSha` immediately upon CLI completion).
    if (
      resolvedSandboxStage === 'post_gate_1' &&
      session.currentSpecWorktreePath &&
      (await isGitRepository(session.currentSpecWorktreePath))
    ) {
      await checkPreSyncSpecImmutability({
        specWorktreePath: session.currentSpecWorktreePath,
        baseBranch: projectConfig.baseBranch,
        restoreOnViolation: true,
      });
    }

    try {
      const priorQueriesLen = session.searchQueries.length;

      let currentWorkflow = await session.harness.snapshot(
        ThreadWorkflowDoc,
        session.conversation.id,
        BACKGROUND_CONTEXT,
      );

      const effectiveRequester = currentWorkflow?.requesterId || senderId;
      const senderAuthorizedForTaskEdits =
        senderIsMaintainer || senderId === effectiveRequester;
      session.currentTurnSenderIsAuthorized = senderAuthorizedForTaskEdits;

      if (activeRun && activeRun.isRunning()) {
        const hb = activeRun.latestHeartbeat();
        const lp = currentWorkflow?.liveProgress;
        const useDocProgress = Boolean(lp && (!hb || lp.updatedAt >= hb.timestamp));
        const pendingQ = activeRun.pendingQuestion();
        const statusParts: string[] = [];
        if (useDocProgress && lp) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${lp.stage}, action="${lp.action}", round=${lp.reworkRound}/${lp.maxReworkRounds}, elapsedMs=${lp.elapsedMs}.`,
          );
        } else if (hb) {
          statusParts.push(
            `[Live Background Subagent Status]: stage=${hb.stage}, action="${hb.action}", round=${hb.reworkRound ?? 1}/${hb.maxReworkRounds}, elapsedMs=${hb.elapsedMs}.`,
          );
        } else {
          statusParts.push(
            `[Live Background Subagent Status]: change="${activeRun.changeSlug}" is actively running.`,
          );
        }
        if (pendingQ) {
          statusParts.push(
            `[Parked ask_bot Question Awaiting reply_subagent (questionId=${pendingQ.questionId})]: "${pendingQ.question}"`,
          );
        }
        statusParts.push(
          senderAuthorizedForTaskEdits
            ? '[Sender Authorization]: Authorized task requester / Maintainer (may answer via reply_subagent, or update changes/<slug>/ and guide live Coder via steer_subagent without killing or rolling back Code worktree).'
            : '[Sender Authorization]: Read-only group Member (may ask progress questions ONLY; do NOT modify files or call reply_subagent / steer_subagent).',
        );
        activeRunStatusNote = statusParts.join('\n');
      }

    // 3. First-time Maintainer onboarding provisioning & empty-repo vs Legacy Spec Bootstrap branching.
    let provisionedWorkspace: ProvisionedProjectWorkspace | undefined;
    let onboardingMode: 'empty_repo_grill' | 'legacy_bootstrap' | null =
      currentWorkflow?.onboardingMode ?? null;
    let legacyProbeSummary: LegacyRepoModuleSummaryJson | null =
      currentWorkflow?.legacyProbeSummary ?? null;

    if (!projectConfig.initialized && senderIsMaintainer && !currentWorkflow?.workspaceProvisioned) {
      if (this.options.worktreePort.provisionInitialWorkspace) {
        provisionedWorkspace = await this.options.worktreePort.provisionInitialWorkspace(
          projectConfig.id,
        );
        if (provisionedWorkspace.specWorktreePath && !session.currentSpecWorktreePath) {
          session.currentSpecWorktreePath = provisionedWorkspace.specWorktreePath;
        }
      }

      const repoEmpty = this.options.worktreePort.isTargetRepoEmpty
        ? await this.options.worktreePort.isTargetRepoEmpty(projectConfig.repoPath)
        : true;

      if (repoEmpty) {
        onboardingMode = 'empty_repo_grill';
      } else {
        onboardingMode = 'legacy_bootstrap';
        await session.currentOnToolStep?.('Probing pre-existing repository modules...');
        const probed = await this.legacyBootstrapSkill.probeRepository(
          projectConfig.repoPath,
          this.options.bashExecutor,
          projectConfig.id,
        );
        legacyProbeSummary = toJsonProbeSummary(probed);
      }
    }

    // Commit durable workflow state update in pi-durable BEFORE running the turn.
    const committedWorkflow = await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.projectId = projectConfig.id;
      doc.threadId = threadId;
      if (!doc.requesterId) {
        doc.requesterId = senderId;
      }
      if (input.changeSlug) {
        doc.changeSlug = input.changeSlug;
      }
      if (session.currentSpecWorktreePath) {
        doc.specWorktreePath = session.currentSpecWorktreePath;
      }
      if (session.currentCodeWorktreePath) {
        doc.codeWorktreePath = session.currentCodeWorktreePath;
      }
      doc.sandboxStage = resolvedSandboxStage;
      if (resolvedSandboxStage !== 'pre_gate_1') {
        doc.gate1Approved = true;
      }
      if (!projectConfig.initialized) {
        doc.stage = 'initializing';
        doc.sandboxStage = 'pre_gate_1';
      }
      if (onboardingMode !== null) {
        doc.onboardingMode = onboardingMode;
      }
      if (legacyProbeSummary !== null) {
        doc.legacyProbeSummary = legacyProbeSummary;
      }
      if (provisionedWorkspace || !projectConfig.initialized) {
        doc.workspaceProvisioned = true;
      }
      doc.turnCount += 1;
      return cloneWorkflowDocState(doc);
    }, BACKGROUND_CONTEXT);
    currentWorkflow = committedWorkflow;

    // 4. If Legacy Spec Bootstrap Skill provides a custom handleInterviewTurn hook, invoke it and persist entries durably.
    if (
      !projectConfig.initialized &&
      onboardingMode === 'legacy_bootstrap' &&
      this.legacyBootstrapSkill.handleInterviewTurn &&
      legacyProbeSummary !== null
    ) {
      const hookTurn = await this.legacyBootstrapSkill.handleInterviewTurn({
        projectId: projectConfig.id,
        threadId,
        maintainerId: senderId,
        repoPath: projectConfig.repoPath,
        specWorktreePath: session.currentSpecWorktreePath,
        messageText,
        probeSummary: legacyProbeSummary,
      });

      if (hookTurn.updatedGrillMarkdown && session.currentSpecWorktreePath) {
        const grillPath = path.join(session.currentSpecWorktreePath, 'grill.md');
        await fs.mkdir(path.dirname(grillPath), { recursive: true });
        await fs.writeFile(grillPath, hookTurn.updatedGrillMarkdown, 'utf8');
      }

      await session.conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'specovo.legacy-bootstrap.turn',
            data: {
              maintainerId: senderId,
              messageText,
              replyText: hookTurn.replyText,
              converged: hookTurn.converged,
            },
          },
        },
        BACKGROUND_CONTEXT,
      );

      this.armIdleHibernationTimer(session);
      const qCount = countInterviewQuestions(hookTurn.replyText);
      if (!input.allowBatchQuestions && qCount > 1) {
        throw new AgentRuntimeError(
          'INVALID_AUDIT_VERDICT',
          `Legacy Spec Bootstrap Skill reply emitted ${qCount} structured question blocks in one turn; must ask strictly 1 question at a time`,
        );
      }

      return {
        status: 'answered',
        replyText: hookTurn.replyText,
        conversationId: String(session.conversation.id),
        durableDir: session.durableDir,
        wokeFromHibernation,
        provisionedWorkspace,
        onboardingMode,
        conclusionFirst: inspectConclusionFirstReply(hookTurn.replyText),
        interviewQuestionCount: qCount,
        chatLogQueriesExecuted: [],
        workflowState: committedWorkflow,
      };
    }

    // 5. Build refreshed system prompt (zero raw group chat flooding; optional compact @Bot summary).
    const recentBotInvocations =
      this.options.includeRecentBotInvocations &&
      this.options.chatLogPort.listRecentBotInvocations
        ? await this.options.chatLogPort.listRecentBotInvocations(
            projectConfig.id,
            this.options.maxRecentBotInvocations ?? 5,
          )
        : undefined;

    const legacyCustomSection =
      onboardingMode === 'legacy_bootstrap' &&
      legacyProbeSummary !== null &&
      this.legacyBootstrapSkill.buildSystemPromptSection
        ? this.legacyBootstrapSkill.buildSystemPromptSection(legacyProbeSummary)
        : undefined;

    const liveHb = activeRun?.latestHeartbeat();
    const docLp = committedWorkflow.liveProgress;
    const preferDocLp = Boolean(docLp && (!liveHb || docLp.updatedAt >= liveHb.timestamp));
    const liveProgressForPrompt =
      preferDocLp && docLp
        ? {
            stage: docLp.stage,
            action: docLp.action,
            reworkRound: docLp.reworkRound,
            maxReworkRounds: docLp.maxReworkRounds,
            elapsedMs: docLp.elapsedMs,
          }
        : liveHb
          ? {
              stage: liveHb.stage,
              action: liveHb.action,
              reworkRound: liveHb.reworkRound,
              maxReworkRounds: liveHb.maxReworkRounds,
              elapsedMs: liveHb.elapsedMs,
            }
          : undefined;
    const pendingQ = activeRun?.pendingQuestion() ?? committedWorkflow.pendingSubagentQuestion ?? undefined;

    const workflowSkillsDirPath = path.join(
      path.resolve(this.options.specovoHome),
      'skills',
      'workflow',
    );
    session.currentSystemPrompt = buildOrchestratorSystemPrompt({
      projectId: projectConfig.id,
      threadId,
      baseBranch: projectConfig.baseBranch,
      initialized: projectConfig.initialized,
      workflowSkillsDirPath,
      onboardingMode: onboardingMode ?? undefined,
      legacyProbeSummary: legacyProbeSummary ?? undefined,
      legacyCustomSection,
      activeChangeSlug: committedWorkflow.changeSlug ?? undefined,
      specWorktreePath: session.currentSpecWorktreePath,
      ...(liveProgressForPrompt ? { liveProgress: liveProgressForPrompt } : {}),
      ...(pendingQ
        ? {
            pendingSubagentQuestion: {
              questionId: pendingQ.questionId,
              question: pendingQ.question,
              ...(pendingQ.contextSummary ? { contextSummary: pendingQ.contextSummary } : {}),
              ...(pendingQ.sessionName ? { sessionName: pendingQ.sessionName } : {}),
            },
          }
        : {}),
      recentBotInvocations,
      maxRecentInvocations: this.options.maxRecentBotInvocations ?? 5,
    });

    await session.conversation.configure(
      {
        model: this.resolveOrchestratorModelRef(),
        cwd: session.currentSpecWorktreePath ?? projectConfig.repoPath,
      },
      BACKGROUND_CONTEXT,
    );

    const effectiveContent = activeRunStatusNote
      ? `${activeRunStatusNote}\n\n${messageText}`
      : messageText;

    const baseCtx = input.context ?? BACKGROUND_CONTEXT;
    const turnCtx = input.signal ? withAbortSignal(input.signal, baseCtx) : baseCtx;

    const submission = await session.conversation.submit(
      {
        type: 'input',
        content: effectiveContent,
        ...(input.messageId ? { requestId: input.messageId } : {}),
        entry: {
          kind: 'specovo.feishu.message',
          data: {
            senderId,
            senderName: input.senderName ?? senderId,
            threadId,
          },
        },
      },
      turnCtx,
    );

    const settled = await submission.wait(turnCtx);
    if (settled.status !== 'done' || settled.type !== 'input') {
      this.armIdleHibernationTimer(session);
      throw new Error(
        `Orchestrator turn settled without answer (settled=${JSON.stringify(settled)})`,
      );
    }

    const assistantEntry = await session.conversation.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      BACKGROUND_CONTEXT,
    );
    const assistantMsg = assistantEntry?.model?.[0];
    const replyText = assistantMsg ? contentText(assistantMsg.content).trim() : '';
    assert.ok(replyText.length >= 0);

    const turnSearchQueries = session.searchQueries.slice(priorQueriesLen);
    const latestWorkflow = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );

    const recordedResolutionsObj =
      session.turnRecordedCommentResolutions.size > 0
        ? Object.fromEntries(session.turnRecordedCommentResolutions.entries())
        : undefined;

    if (
      resolvedSandboxStage === 'post_gate_1' &&
      session.currentSpecWorktreePath &&
      session.currentChangeSlug &&
      (await isGitRepository(session.currentSpecWorktreePath))
    ) {
      await checkPreSyncSpecImmutability({
        specWorktreePath: session.currentSpecWorktreePath,
        baseBranch: projectConfig.baseBranch,
        restoreOnViolation: true,
      });
      const postTurnHead = (await getRefSha(session.currentSpecWorktreePath, 'HEAD')) ?? undefined;
      if (postTurnHead && postTurnHead !== session.currentApprovedSpecCommitSha) {
        session.currentApprovedSpecCommitSha = postTurnHead;
        await this.approvedSpecCommitRecorder?.({
          projectId: projectConfig.id,
          changeSlug: session.currentChangeSlug,
          commitSha: postTurnHead,
        });
      }
    }

    this.armIdleHibernationTimer(session);

      return {
        status: session.turnDeniedUnauthorizedEdit ? 'unauthorized_mid_task_edit' : 'answered',
        replyText,
        conversationId: String(session.conversation.id),
        durableDir: session.durableDir,
        wokeFromHibernation,
        provisionedWorkspace,
        onboardingMode: onboardingMode ?? undefined,
        ...(session.turnRepliedSubagent ? { repliedSubagent: true } : {}),
        ...(session.turnSteeredSubagent ? { steeredSubagent: true } : {}),
        ...(recordedResolutionsObj ? { recordedCommentResolutions: recordedResolutionsObj } : {}),
        conclusionFirst: inspectConclusionFirstReply(replyText),
        interviewQuestionCount: countInterviewQuestions(replyText),
        chatLogQueriesExecuted: turnSearchQueries,
        gate1Submitted: session.turnSubmittedGate1,
        workflowState: latestWorkflow,
      };
    } finally {
      session.currentOnToolStep = undefined;
    }
  }
}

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
import type { SpecApplyExecutionHandle } from './spec-apply-runner.js';
import { runResearchSubagent } from './subagents.js';
import {
  AgentRuntimeError,
  isMaintainer,
  resolveThreadDurableDirectory,
  type ChatLogSearchPort,
  type ChatLogSearchQuery,
  type GlobalAgentConfig,
  type LegacyRepoModuleSummary,
  type LegacySpecBootstrapSkillHook,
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
  }),
  checkpointWhen: () => true,
});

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

export type InFlightMessageIntent = 'casual_qa' | 'requirement_change';

const CASUAL_QA_PATTERN =
  /^(?:which|what|where|who|when|how|why|is|are|can\s+you\s+(?:tell|explain|show|check)|status\b|progress\b)/i;

const REQUIREMENT_CHANGE_PATTERN =
  /\b(?:also\s+(?:add|include|support|remove|change)|instead\s+of|change\s+(?:the\s+)?(?:requirement|format|export|column|field|schema|pagination|api|behavior|spec|rule)|add\s+(?:a\s+|an\s+|the\s+)?[a-z0-9_-]+|remove\s+(?:the\s+)?[a-z0-9_-]+|drop\s+(?:the\s+)?[a-z0-9_-]+|switch\s+(?:to|from)|revise\s+requirement|actually,?\s+(?:make|use|let's|we\s+need))\b/i;

/**
 * Deterministically distinguishes a casual read-only progress/clarification question
 * from a mid-flight requirement modification while a background `Subagent` is running.
 */
export function classifyInFlightThreadMessage(text: string): InFlightMessageIntent {
  const trimmed = text.trim();
  if (REQUIREMENT_CHANGE_PATTERN.test(trimmed)) {
    return 'requirement_change';
  }
  if (trimmed.endsWith('?') || CASUAL_QA_PATTERN.test(trimmed)) {
    return 'casual_qa';
  }
  return 'requirement_change';
}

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
  currentTargetRepoPath: string;
  currentOnToolStep?: (stepDescription: string) => void | Promise<void>;
  turnSubmittedGate1: boolean;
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

export interface ThreadOrchestratorManagerOptions {
  readonly specovoHome: string;
  readonly models: Models | (() => Models);
  readonly globalConfig: GlobalAgentConfig | (() => GlobalAgentConfig);
  readonly chatLogPort: ChatLogSearchPort;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly worktreePort: WorktreeLifecyclePort;
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly onSubmitGate1Review?: Gate1ReviewSubmitter;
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
  readonly intentOverride?: InFlightMessageIntent;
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
  readonly cancelledSubagent: boolean;
  readonly rolledBackCodeWorktree: boolean;
  readonly conclusionFirst: ConclusionFirstInspection;
  readonly interviewQuestionCount: number;
  readonly chatLogQueriesExecuted: readonly ChatLogSearchQuery[];
  readonly gate1Submitted?: boolean;
  readonly workflowState?: Readonly<DurableThreadWorkflowState>;
}

export interface PauseAndReviseInput {
  readonly projectConfig: ProjectAgentConfig;
  readonly threadId: string;
  readonly operatorId: string;
  readonly changeSlug?: string;
}

export interface PauseAndReviseResult {
  readonly authorized: boolean;
  readonly cancelledSubagent: boolean;
  readonly rolledBackCodeWorktree: boolean;
  readonly stage?: TaskLifecycleStage;
  readonly message: string;
}

/**
 * Manages 1:1 persistent per-thread `@earendil-works/pi-durable` `Orchestrator`
 * sessions stored under `<SPECOVO_HOME>/projects/<id>/durable/`, supporting
 * idle disk hibernation, wake-on-event recovery, agentic `chat-log/` search,
 * Maintainer-only Day-0 / Legacy Spec Bootstrap onboarding, non-blocking Q&A,
 * and transactional mid-task `Subagent` cancellation + `Code worktree` rollback.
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

  public constructor(options: ThreadOrchestratorManagerOptions) {
    this.options = options;
    this.nowFn = options.now ?? Date.now;
    this.legacyBootstrapSkill =
      options.legacyBootstrapSkill ?? createDefaultLegacySpecBootstrapSkill();
    this.gate1Submitter = options.onSubmitGate1Review;
  }

  public setGate1ReviewSubmitter(submitter: Gate1ReviewSubmitter | undefined): void {
    this.gate1Submitter = submitter;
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
      const searchQueries: ChatLogSearchQuery[] = [];

      const sessionBox: { ref?: ActiveOrchestratorSession } = {};
      const optionsRef = this.options;
      const modelRefFn = (): ModelRef => this.resolveOrchestratorModelRef();
      const getGate1Submitter = (): Gate1ReviewSubmitter | undefined => this.gate1Submitter;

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
            cwd: active?.currentSpecWorktreePath ?? projectConfig.repoPath,
            changeSlug: active?.currentChangeSlug,
            specWorktreePath: active?.currentSpecWorktreePath,
            codeWorktreePath: active?.currentCodeWorktreePath,
          };
        },
      });

      const delegateResearchTool = defineTool({
        name: 'delegate_research_subagent',
        description:
          'Spawn a stateless, blank-context read-only Research Subagent to inspect Target Code Repo or Spec Repo files.',
        parameters: Type.Object(
          {
            question: Type.String({
              minLength: 1,
              description: 'Focused read-only research question for the Subagent.',
            }),
          },
          { additionalProperties: false },
        ),
        replay: 'safe',
        async execute(rawArgs, _api, toolContext) {
          const { question } = rawArgs as { question: string };
          const active = sessionBox.ref;
          await active?.currentOnToolStep?.('Delegating read-only Research Subagent...');
          const roots = [
            projectConfig.repoPath,
            active?.currentSpecWorktreePath,
            '/tmp',
          ].filter((p): p is string => Boolean(p));

          const researchResult = await runResearchSubagent({
            projectId: projectConfig.id,
            prompt: question,
            models:
              typeof optionsRef.models === 'function' ? optionsRef.models() : optionsRef.models,
            model: modelRefFn(),
            cwd: projectConfig.repoPath,
            readableRoots: roots,
            bashExecutor: optionsRef.bashExecutor,
            specWorktreePath: active?.currentSpecWorktreePath,
            authorConversationId: active?.conversation.id,
            context: toolContext,
          });
          return {
            output: [{ type: 'text', text: researchResult.answerText }],
            details: { subagentConversationId: researchResult.subagentConversationId },
          };
        },
      });

      const submitGate1ReviewTool = defineTool({
        name: 'submit_gate1_review',
        description:
          'Validate the authored Spec change package under spec/changes/<slug>/, archive converged spec/grill.md, run the independent Gate-1 pre-approval auditor, publish the single-page folded Feishu review Cloud Doc, and dispatch Maintainer DM approval cards.',
        parameters: Type.Object(
          {
            slug: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  'Target change slug under spec/changes/<slug>/ (defaults to the active thread change slug).',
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
                  text: `Gate-1 submission blocked: requested slug "${requestedSlug}" does not match this thread's active change slug "${activeSlug}". Write the change package under spec/changes/${activeSlug}/ and call submit_gate1_review again.`,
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
                  text: `Gate-1 submission blocked: ${readiness.reason ?? 'incomplete change package'} Complete the required files under spec/changes/${targetSlug}/ and call submit_gate1_review again.`,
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
          delegateResearchTool,
          submitGate1ReviewTool,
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
          env: ({ cwd }) => {
            const active = sessionBox.ref;
            const readableRoots = [
              projectConfig.repoPath,
              active?.currentSpecWorktreePath,
              active?.currentCodeWorktreePath,
              '/tmp',
            ].filter((p): p is string => Boolean(p));
            const writableRoots =
              active?.currentSandboxStage === 'post_gate_2_sync'
                ? [active.currentSpecWorktreePath, active.currentCodeWorktreePath].filter(
                    (p): p is string => Boolean(p),
                  )
                : [active?.currentSpecWorktreePath].filter((p): p is string => Boolean(p));

            return new SandboxedDurableExecutionEnv({
              envId: `orchestrator:${projectConfig.id}:${threadId}`,
              cwd: cwd ?? active?.currentSpecWorktreePath ?? projectConfig.repoPath,
              projectId: projectConfig.id,
              stage: active?.currentSandboxStage ?? 'pre_gate_1',
              changeSlug: active?.currentChangeSlug,
              readableRoots,
              writableRoots,
              specWorktreePath: active?.currentSpecWorktreePath,
              codeWorktreePath: active?.currentCodeWorktreePath,
              bashExecutor: this.options.bashExecutor,
            });
          },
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
        turnSubmittedGate1: false,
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
        cancelledSubagent: false,
        rolledBackCodeWorktree: false,
        conclusionFirst: inspectConclusionFirstReply(politeReply),
        interviewQuestionCount: 0,
        chatLogQueriesExecuted: [],
      };
    }

    // 2. Check active background spec-apply Subagent for Q&A vs transactional cancellation.
    const activeRun = this.getActiveBackgroundRun(projectConfig.id, threadId);
    let cancelledSubagent = false;
    let rolledBackCodeWorktree = false;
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

    try {
      const priorQueriesLen = session.searchQueries.length;

    let currentWorkflow = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );

    if (activeRun && activeRun.isRunning()) {
      const intent =
        input.intentOverride ?? classifyInFlightThreadMessage(messageText);

      if (intent === 'casual_qa') {
        const hb = activeRun.latestHeartbeat();
        activeRunStatusNote = hb
          ? `[Live Background Subagent Status — DO NOT INTERRUPT]: stage=${hb.stage}, action="${hb.action}", round=${hb.reworkRound ?? 1}/${hb.maxReworkRounds}, elapsedMs=${hb.elapsedMs}.`
          : `[Live Background Subagent Status — DO NOT INTERRUPT]: change="${activeRun.changeSlug}" is actively running.`;
      } else {
        const effectiveRequester = currentWorkflow?.requesterId || senderId;
        if (!senderIsMaintainer && senderId !== effectiveRequester) {
          const deniedText =
            'Only the task requester or a Project Maintainer may modify requirements while execution is running.';
          this.armIdleHibernationTimer(session);
          return {
            status: 'unauthorized_mid_task_edit',
            replyText: deniedText,
            conversationId: String(session.conversation.id),
            durableDir: session.durableDir,
            wokeFromHibernation,
            cancelledSubagent: false,
            rolledBackCodeWorktree: false,
            conclusionFirst: inspectConclusionFirstReply(deniedText),
            interviewQuestionCount: 0,
            chatLogQueriesExecuted: [],
            workflowState: currentWorkflow,
          };
        }

        const slugToRollback =
          input.changeSlug ?? currentWorkflow?.changeSlug ?? activeRun.changeSlug;
        await activeRun.cancel();
        this.backgroundRuns.delete(this.sessionKey(projectConfig.id, threadId));
        cancelledSubagent = true;

        await this.options.worktreePort.rollbackCodeWorktree(
          projectConfig.id,
          slugToRollback,
        );
        rolledBackCodeWorktree = true;
        session.currentSandboxStage = 'pre_gate_1';
      }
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
      if (session.currentCodeWorktreePath && !rolledBackCodeWorktree) {
        doc.codeWorktreePath = session.currentCodeWorktreePath;
      }
      if (rolledBackCodeWorktree) {
        doc.codeWorktreePath = null;
        doc.stage = 'intake';
        doc.sandboxStage = 'pre_gate_1';
        doc.gate1Approved = false;
      } else if (!projectConfig.initialized) {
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
      return { ...doc };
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
        const grillPath = path.join(session.currentSpecWorktreePath, 'spec', 'grill.md');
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
          `Legacy Spec Bootstrap Skill reply asked ${qCount} questions in one turn; must ask strictly 1 question at a time`,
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
        cancelledSubagent,
        rolledBackCodeWorktree,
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

    session.currentSystemPrompt = buildOrchestratorSystemPrompt({
      projectId: projectConfig.id,
      threadId,
      baseBranch: projectConfig.baseBranch,
      initialized: projectConfig.initialized,
      onboardingMode: onboardingMode ?? undefined,
      legacyProbeSummary: legacyProbeSummary ?? undefined,
      legacyCustomSection,
      activeChangeSlug: committedWorkflow.changeSlug ?? undefined,
      specWorktreePath: session.currentSpecWorktreePath,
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

    const effectiveContent = cancelledSubagent
      ? `[System Notice: Active background Subagent was cancelled and Code worktree was rolled back due to mid-execution requirement change. Update the Spec delta under spec/changes/ and route back through Gate-1 approval.]\n\n${messageText}`
      : activeRunStatusNote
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
        `Orchestrator turn settled without answer (status=${settled.status})`,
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

    this.armIdleHibernationTimer(session);

      return {
        status: 'answered',
        replyText,
        conversationId: String(session.conversation.id),
        durableDir: session.durableDir,
        wokeFromHibernation,
        provisionedWorkspace,
        onboardingMode: onboardingMode ?? undefined,
        cancelledSubagent,
        rolledBackCodeWorktree,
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

  /**
   * Handles `[ Pause & Revise Requirement ]` card button action:
   * allows only the task requester or a Project Maintainer, immediately cancels
   * any running `Subagent` via `pi-durable`, rolls back `Code worktree`, and
   * preserves durable `Spec` context in-thread for requirement edits.
   */
  public async handlePauseAndRevise(
    input: PauseAndReviseInput,
  ): Promise<PauseAndReviseResult> {
    const { projectConfig, threadId, operatorId } = input;
    const { session } = await this.acquireOrWakeSession(
      projectConfig,
      threadId,
      undefined,
      undefined,
      input.changeSlug,
    );

    const existingDoc = await session.harness.snapshot(
      ThreadWorkflowDoc,
      session.conversation.id,
      BACKGROUND_CONTEXT,
    );

    const requesterId = existingDoc?.requesterId ?? '';
    const authorized =
      isMaintainer(projectConfig, operatorId) ||
      (requesterId.length > 0 && requesterId === operatorId);

    if (!authorized) {
      this.armIdleHibernationTimer(session);
      return {
        authorized: false,
        cancelledSubagent: false,
        rolledBackCodeWorktree: false,
        stage: existingDoc?.stage,
        message:
          'Permission denied: only the task requester or a Project Maintainer can pause and revise requirements.',
      };
    }

    let cancelledSubagent = false;
    const activeRun = this.getActiveBackgroundRun(projectConfig.id, threadId);
    if (activeRun) {
      await activeRun.cancel();
      this.backgroundRuns.delete(this.sessionKey(projectConfig.id, threadId));
      cancelledSubagent = true;
    }

    const targetSlug =
      input.changeSlug ?? existingDoc?.changeSlug ?? activeRun?.changeSlug;
    let rolledBackCodeWorktree = false;
    if (targetSlug) {
      await this.options.worktreePort.rollbackCodeWorktree(projectConfig.id, targetSlug);
      rolledBackCodeWorktree = true;
    }

    session.currentSandboxStage = 'pre_gate_1';
    session.currentCodeWorktreePath = undefined;

    const updated = await session.conversation.commit(async (tx) => {
      const doc = await tx.doc(ThreadWorkflowDoc, session.conversation.id);
      doc.stage = 'paused';
      doc.sandboxStage = 'pre_gate_1';
      doc.codeWorktreePath = null;
      doc.gate1Approved = false;
      if (targetSlug) {
        doc.changeSlug = targetSlug;
      }
      return { ...doc };
    }, BACKGROUND_CONTEXT);

    await session.conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'specovo.thread.paused',
          data: {
            operatorId,
            changeSlug: targetSlug ?? null,
            cancelledSubagent,
            rolledBackCodeWorktree,
          },
        },
      },
      BACKGROUND_CONTEXT,
    );

    this.armIdleHibernationTimer(session);

    return {
      authorized: true,
      cancelledSubagent,
      rolledBackCodeWorktree,
      stage: updated.stage,
      message:
        'Execution paused and Code worktree rolled back cleanly. Reply in this thread to revise the Spec and re-submit Gate 1.',
    };
  }
}

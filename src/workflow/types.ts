import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import type {
  SandboxedBashExecutor,
  ThreadOrchestratorManager,
  WorktreeLifecyclePort,
} from '../agents/index.js';
import type { SingleRepoMerger, SingleWorktreeManager } from '../execution/index.js';
import type { StreamingReplyFoldRegistry } from '../feishu/cards/index.js';
import type {
  ApprovalPhase,
  QuoteSourceMatch,
  ReviewSubmission,
  SpecCloudDocsMirror,
} from '../feishu/docs/index.js';
import type { FeishuSdkClient, GateKind } from '../feishu/types.js';
import type { ProjectConfig, SpecovoStore, WorkflowState } from '../storage/index.js';
import type { BotControlServer } from './bot-control.js';

/**
 * Port wiring the workflow engine to the project's pinned CardKit 2.0
 * **Project Workflows Dashboard Card** & top `chat_tab` **Project Board Cloud Doc**
 * so project initialization and workflow lifecycle transitions keep both synced.
 */
export interface ProjectDashboardPort {
  ensureProjectDashboard(
    projectId: string,
  ): Promise<{ cardId?: string; messageId?: string; boardDocUrl?: string } | void>;
  refreshProjectDashboard(projectId: string): Promise<void>;
}

/**
 * Request payload for `Maintainer`-only single-repository `git revert`.
 */
export interface PairedRevertRequest {
  readonly projectId: string;
  readonly taskSlug: string;
  readonly operatorId: string;
  readonly specCommitSha?: string;
  readonly codeCommitSha?: string;
}

export interface PairedRevertResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly revertSpecCommitSha?: string;
  readonly revertCodeCommitSha?: string;
}

export interface WorkflowLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

export const SILENT_WORKFLOW_LOGGER: WorkflowLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * A single unresolved Cloud Doc inline comment paired with its verbatim `quote`,
 * aggregated `reply_list` feedback, and canonical Git source mapping.
 */
export interface RevisionCommentInput {
  readonly commentId: string;
  readonly isWhole: boolean;
  readonly quote?: string;
  readonly feedback: string;
  readonly sourceMatches: readonly QuoteSourceMatch[];
}

export type SpecRevisionReason = 'gate1_request_changes' | 'gate2_request_changes';

export interface SpecRevisionRequest {
  readonly project: ProjectConfig;
  readonly task: WorkflowState;
  readonly reason: SpecRevisionReason;
  readonly operatorId: string;
  readonly specWorktreePath: string;
  /** Absolute path of `<worktree>/spec/changes/<slug>/`. */
  readonly changeDir: string;
  /** Token of the active review Cloud Doc receiving inline comments. */
  readonly docToken?: string;
  readonly comments: readonly RevisionCommentInput[];
  readonly remark?: string;
  readonly nextRound: number;
}

export interface SpecRevisionCommentResolution {
  readonly commentId: string;
  readonly resolutionSummary: string;
}

export interface SpecRevisionResult {
  readonly resolutions: readonly SpecRevisionCommentResolution[];
  readonly summary?: string;
}

/**
 * Pluggable author that applies batch inline-comment feedback to the canonical
 * `proposal.md` / `specs/**` files inside the workflow worktree.
 */
export interface SpecRevisionAuthor {
  reviseChangePackage(request: SpecRevisionRequest): Promise<SpecRevisionResult>;
}

export type GateDecisionKind = 'approved' | 'changes_requested' | 'rejected';

export interface GateDecisionEvent {
  readonly projectId: string;
  readonly slug: string;
  readonly gate: GateKind;
  readonly phase: ApprovalPhase;
  readonly round: number;
  readonly decision: GateDecisionKind;
  readonly operatorId: string;
  readonly operatorName: string;
  readonly remark?: string;
  readonly checkedDecisionIds?: readonly string[];
  readonly isRedOverride?: boolean;
  readonly source: 'thread_card' | 'dm_card';
}

export interface ApprovalCardSubmissionInput {
  readonly projectId: string;
  readonly slug: string;
  readonly phase: ApprovalPhase;
  readonly submission: ReviewSubmission;
  readonly replyToMessageId?: string;
  readonly threadId?: string;
}

export interface ApprovalCardSubmissionResult {
  readonly projectId: string;
  readonly slug: string;
  readonly phase: ApprovalPhase;
  readonly gate: GateKind;
  readonly round: number;
  readonly riskTier: 'green' | 'yellow' | 'red';
  readonly reviewDocToken: string;
  readonly reviewDocUrl: string;
  readonly approvalSessionId: string;
  readonly approvalCardId: string;
  readonly approvalCardMessageId?: string;
}

export interface GateSubmissionResult {
  readonly projectId: string;
  readonly slug: string;
  readonly gate: GateKind;
  readonly phase: ApprovalPhase;
  readonly round: number;
  readonly riskTier: 'green' | 'yellow' | 'red';
  readonly reviewDocId: string;
  readonly reviewDocUrl: string;
  readonly approvalSessionId: string;
  readonly approvalCardId: string;
  readonly approvalCardMessageId?: string;
  readonly dispatchedMaintainers: readonly string[];
}

export interface WorkflowJobFailure {
  readonly projectId: string;
  readonly slug: string;
  readonly job: string;
  readonly message: string;
  readonly at: string;
}

export interface GateWorkflowEngineOptions {
  readonly store: SpecovoStore;
  readonly worktreeManager: SingleWorktreeManager;
  readonly merger: SingleRepoMerger;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly worktreePort: WorktreeLifecyclePort;
  /** Single global Feishu Bot client (projectId accepted for call-site compatibility). */
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly models: Models;
  /** Optional `BotControlServer` so Orchestrator wake turns can call `specovo-bot`. */
  readonly botControl?: BotControlServer;
  /** Optional TextFold fold registry for streaming wake turns. */
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  /** Optional model override recorded on the `spec-apply` `Subagent` (defaults to effective `workflow.subagent`). */
  readonly subagentModel?: ModelRef;
  /** `bwrap`-wrapped `bash` executor; defaults to `BwrapSandbox.createStoreBackedBashExecutor(store)`. */
  readonly bashExecutor?: SandboxedBashExecutor;
  /** Runs the generic `pi-durable` `Subagent` driving task-scoped `Herdr` panes. */
  readonly useHerdrSupervisor?: boolean;
  /** Optional named host `Herdr` session override (defaults to `'specovo'`; useful for test isolation). */
  readonly herdrSessionName?: string;
  /**
   * When true (default), `Orchestrator` drives the full post-approval lifecycle
   * (`spec-apply` -> `spec-verify` -> `specovo-bot card approval` -> `spec-sync`).
   */
  readonly orchestrateLifecycleViaBot?: boolean;
  readonly revisionAuthor?: SpecRevisionAuthor;
  readonly dashboard?: ProjectDashboardPort;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly onThreadAlias?: (
    projectId: string,
    aliasId: string,
    canonicalThreadId: string,
  ) => void;
  readonly safetyMaxRounds?: number;
  readonly heartbeatIntervalMs?: number;
  readonly progressHeartbeatIntervalMs?: number;
  readonly remindCooldownMs?: number;
  readonly cloudDocsDomainOrigin?: string;
  readonly now?: () => Date;
  readonly logger?: WorkflowLogger;
}

export interface TaskIntakeInput {
  readonly projectId: string;
  readonly slug: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly requesterId: string;
  readonly requesterName?: string;
  readonly title?: string;
  readonly baseRef?: string;
  readonly plannedCapabilities?: readonly string[];
}

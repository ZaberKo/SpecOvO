import type { Models } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';
import type {
  LegacySpecBootstrapSkillHook,
  SandboxedBashExecutor,
  ThreadOrchestratorManager,
  WorktreeLifecyclePort,
} from '../agents/index.js';
import type { DualWorktreeManager, SpecFirstMerger } from '../execution/index.js';
import type { DmCardApprovalSyncInput } from '../feishu/bitable/index.js';
import type { QuoteSourceMatch, SpecCloudDocsMirror } from '../feishu/docs/index.js';
import type { FeishuSdkClient, GateKind } from '../feishu/types.js';
import type { ProjectConfig, SpecovoStore, TaskState } from '../storage/index.js';

/**
 * Narrow subset of `BitableSyncEngine` used by the workflow to keep `Changes Flow Table`
 * rows in lock-step with DM-card decisions and task lifecycle transitions.
 */
export interface GateBitableSyncPort {
  syncApprovalFromDmCard(input: DmCardApprovalSyncInput): Promise<void>;
  syncTaskOutbound(projectId: string, slug: string): Promise<void>;
  syncProjectConfigOutbound?(projectId: string): Promise<void>;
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
  readonly task: TaskState;
  readonly reason: SpecRevisionReason;
  readonly operatorId: string;
  readonly specWorktreePath: string;
  /** Absolute path of `changes/<slug>/` inside the task's `Spec worktree`. */
  readonly changeDir: string;
  /** Token of the active Gate-1 or Gate-2 review Cloud Doc receiving inline comments. */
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
 * `proposal.md` / `specs/**` files inside the task's `Spec worktree`.
 * The default implementation drives the thread's persistent `Orchestrator`.
 */
export interface SpecRevisionAuthor {
  reviseChangePackage(request: SpecRevisionRequest): Promise<SpecRevisionResult>;
}

export type GateDecisionKind = 'approved' | 'changes_requested' | 'rejected';

export interface GateDecisionEvent {
  readonly projectId: string;
  readonly slug: string;
  readonly gate: GateKind;
  readonly round: number;
  readonly decision: GateDecisionKind;
  readonly operatorId: string;
  readonly operatorName: string;
  readonly remark?: string;
  readonly checkedDecisionIds?: readonly string[];
  readonly isRedOverride?: boolean;
  readonly source: 'dm_card' | 'bitable';
}

export interface GateSubmissionResult {
  readonly projectId: string;
  readonly slug: string;
  readonly gate: GateKind;
  readonly round: number;
  readonly riskTier: 'green' | 'yellow' | 'red';
  readonly reviewDocId: string;
  readonly reviewDocUrl: string;
  readonly approvalSessionId: string;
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
  readonly worktreeManager: DualWorktreeManager;
  readonly merger: SpecFirstMerger;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly worktreePort: WorktreeLifecyclePort;
  /** Single global Feishu Bot client (projectId accepted for call-site compatibility). */
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly models: Models;
  /** Optional model override used by the independent fresh-context pre-approval review `Subagent` (defaults to effective `workflow.subagent`). */
  readonly auditorModel?: ModelRef;
  /** Optional model override recorded on the `spec-apply` `Subagent` (defaults to effective `workflow.subagent`). */
  readonly subagentModel?: ModelRef;
  /** `bwrap`-wrapped `bash` executor; defaults to `BwrapSandbox.createStoreBackedBashExecutor(store)`. */
  readonly bashExecutor?: SandboxedBashExecutor;
  /** Runs the generic `pi-durable` `Subagent` driving task-scoped `Herdr` panes. */
  readonly useHerdrSupervisor?: boolean;
  /**
   * When true, `Orchestrator` (`Bot`) orchestrates the full post-Gate-1 (`spec-apply` ->
   * async `Subagent` -> `spec-verify` -> Gate 2) and post-Gate-2 semantic `spec-sync` lifecycle.
   */
  readonly orchestrateLifecycleViaBot?: boolean;
  /**
   * Optional flag enabling `Orchestrator` semantic `spec-sync` in `post_gate_2_sync`
   * independently of `orchestrateLifecycleViaBot`.
   */
  readonly enableOrchestratorSpecSync?: boolean;
  readonly revisionAuthor?: SpecRevisionAuthor;
  readonly bitableSync?: GateBitableSyncPort;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly onProjectInitialized?: (projectId: string) => void | Promise<void>;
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
  readonly plannedCapabilities?: readonly string[];
}

export interface OnboardingMentionInput {
  readonly projectId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly text: string;
}

export type OnboardingTurnStatus =
  | 'already_initialized'
  | 'blocked_member'
  | 'initialization_in_progress_elsewhere'
  | 'interviewing';

export interface OnboardingTurnResult {
  readonly status: OnboardingTurnStatus;
  readonly replyText: string;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly provisionedWorkspace: boolean;
  readonly interviewQuestionCount: number;
}

export interface ControlBaseProvisionerPort {
  ensureProjectControlBase(projectId: string): Promise<{
    appToken: string;
    url: string;
    changesFlowTableId: string;
    projectConfigTableId: string;
  }>;
}

export interface ProjectOnboardingWorkflowOptions {
  readonly store: SpecovoStore;
  readonly worktreeManager: DualWorktreeManager;
  readonly orchestrator: ThreadOrchestratorManager;
  readonly gate: import('./gate-workflow.js').GateWorkflowEngine;
  readonly provisioner: ControlBaseProvisionerPort;
  readonly worktreePort?: import('./worktree-port.js').WorkflowWorktreePort;
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  /** Informational only: the hook itself is installed on `ThreadOrchestratorManager`. */
  readonly legacyBootstrapSkill?: LegacySpecBootstrapSkillHook;
  readonly preInitBlockMessage?: string;
  readonly onThreadAlias?: (
    projectId: string,
    aliasId: string,
    canonicalThreadId: string,
  ) => void;
  readonly now?: () => Date;
  readonly logger?: WorkflowLogger;
}

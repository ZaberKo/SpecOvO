import type { Models } from '@earendil-works/pi-ai';
import type { ThreadOrchestratorManager } from '../agents/index.js';
import type { SingleRepoMerger, SingleWorktreeManager } from '../execution/index.js';
import type { StreamingReplyFoldRegistry } from '../feishu/cards/index.js';
import type {
  ApprovalPhase,
  ReviewSubmission,
  SpecCloudDocsMirror,
} from '../feishu/docs/index.js';
import type { FeishuSdkClient, GateKind } from '../feishu/types.js';
import type { SpecovoStore } from '../storage/index.js';
import type { BotControlServer } from './bot-control.js';
import type { AuxStreamingStopHandler } from './thread-messaging.js';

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
  /** Single global Feishu Bot client (projectId accepted for call-site compatibility). */
  readonly getClient: (projectId?: string) => FeishuSdkClient;
  readonly models?: Models;
  /** Optional `BotControlServer` so Orchestrator wake turns can call `specovo-bot`. */
  readonly botControl?: BotControlServer;
  /** Optional TextFold fold registry for streaming wake turns. */
  readonly foldRegistry?: StreamingReplyFoldRegistry;
  /** Optional auxiliary `stream.stop` handler for DM / unbound-group streaming cards. */
  readonly auxStopHandler?: AuxStreamingStopHandler;
  /** Runs the generic `pi-durable` `Subagent` driving task-scoped `Herdr` panes. */
  readonly useHerdrSupervisor?: boolean;
  /** Optional named host `Herdr` session override (defaults to `'specovo'`; useful for test isolation). */
  readonly herdrSessionName?: string;
  readonly dashboard?: ProjectDashboardPort;
  readonly getMirror?: (projectId: string) => SpecCloudDocsMirror;
  readonly resolveMemberName?: (projectId: string, openId: string) => string | Promise<string>;
  readonly onThreadAlias?: (
    projectId: string,
    aliasId: string,
    canonicalThreadId: string,
  ) => void;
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

/**
 * Core types, interfaces, and structured error classes for the SpecOvO
 * execution layer (dual Git worktrees, outer bwrap sandbox, pre-sync guard,
 * and Spec-first serialized merge / paired revert).
 */

import type {
  GateApprovalRecord,
  ProjectConfig,
  RiskTier as StorageRiskTier,
  SpecovoStore,
  TaskApprovalState,
  WorkflowStage,
  WorkflowState,
} from '../storage/index.js';

export type ChangeLifecycleStage = WorkflowStage;

export type SandboxCeilingStage = 'read_only' | 'pre_gate_1' | 'post_gate_1' | 'post_gate_2_sync';

export type RiskTier = StorageRiskTier;

export interface GateDecisionRecord extends Partial<GateApprovalRecord> {
  approved?: boolean;
  approvedAt?: string;
  overrideReason?: string;
}

/**
 * Structural approval state representation compatible with `TaskApprovalState` from `src/storage`.
 */
export interface ExecutionApprovalState extends Partial<TaskApprovalState> {
  status?: 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'gate1_approved' | 'gate2_approved';
  gate?: 'gate1' | 'gate2' | 1 | 2;
  approvedBy?: string;
  approvedAt?: string;
  gate1?: GateApprovalRecord;
  gate2?: GateApprovalRecord;
  gate1ApprovedBy?: string;
  gate1ApprovedAt?: string;
  gate2ApprovedBy?: string;
  gate2ApprovedAt?: string;
}

/**
 * Structural representation of Tier-2 `ProjectConfig` (`projects/<project>/project.jsonc`) needed by execution.
 */
export type ExecutionProjectConfig = Pick<ProjectConfig, 'name' | 'repoPath'> & {
  maintainers: readonly string[];
  members?: readonly string[];
  appId?: string;
  appSecretEnvVar?: string;
  chatId?: string;
  initialized?: boolean;
};

/**
 * Structural representation of Tier-3 `WorkflowState` (`projects/<project>/state/<slug>.jsonc`) needed by execution.
 */
export type ExecutionChangeState = Pick<WorkflowState, 'slug' | 'project' | 'stage'> & {
  threadId?: string;
  requesterId?: string;
  codeBaseRef?: string;
  codeBaseSha?: string;
  codeTargetBranch?: string;
  specBranch?: string;
  codeBranch?: string;
  specWorktreePath?: string;
  codeWorktreePath?: string;
  riskTier?: RiskTier;
  flaggedDecisions?: readonly string[];
  checkedDecisions?: readonly string[];
  approvalState?: ExecutionApprovalState | 'pending' | 'approved' | 'rejected' | 'gate1_approved' | 'gate2_approved';
  gate1ApprovedBy?: string;
  gate2ApprovedBy?: string;
  gate1ApprovedSpecCommitSha?: string;
  latestApprovedSpecCommitSha?: string;
  specCommitSha?: string;
  codeCommitSha?: string;
};

export type { SpecovoStore };

export interface CapabilityOverlapNotice {
  siblingSlug: string;
  overlappingCapabilities: string[];
  siblingWorktreePath: string;
}

export interface SpecWorktreeProvisionResult {
  slug: string;
  branch: string;
  worktreePath: string;
  specRepoPath: string;
  baseBranch: string;
  baseCommitSha: string;
  overlaps: CapabilityOverlapNotice[];
}

export interface CodeWorktreeProvisionResult {
  slug: string;
  branch: string;
  worktreePath: string;
  targetRepoPath: string;
  baseRef: string;
  baseCommitSha: string;
  targetBranch?: string;
  approvedBy: string;
}

export interface PreSyncGuardResult {
  clean: boolean;
  violatedPaths: string[];
  restoredPaths: string[];
}

export type BwrapMountKind =
  | 'ro-bind'
  | 'ro-bind-try'
  | 'bind'
  | 'dev'
  | 'tmpfs'
  | 'remount-ro';

export interface BwrapMountEntry {
  kind: BwrapMountKind;
  src?: string;
  dest: string;
}

export interface BwrapCommandSpec {
  binary: string;
  args: string[];
  mounts: BwrapMountEntry[];
  cwd: string;
  stage: SandboxCeilingStage;
  env: Record<string, string>;
}

export interface PathAccessEvaluation {
  candidatePath: string;
  visible: boolean;
  writable: boolean;
  matchedMountDest: string;
  effectiveKind: BwrapMountKind | 'masked-child';
}

export type SandboxCallerRole = 'orchestrator' | 'subagent_internal' | 'subagent_cli';

export interface BwrapBuildOptions {
  specovoHome: string;
  project: ExecutionProjectConfig;
  task: ExecutionChangeState;
  stage: SandboxCeilingStage;
  command: string;
  cwd?: string;
  maintainerId?: string;
  callerRole?: SandboxCallerRole;
  /**
   * When true for `callerRole === 'orchestrator'` (verified `Maintainer` or pre-init `Global Admin` turn),
   * grants writable `--bind` mounts on `projects/<project>/MEMORY.md` and `Target Code Repo`
   * while keeping `Spec Repo` primary checkout, `.env`, `auth.json`, configs, and `state/` strictly isolated.
   * Defaults to `false` (fail-closed).
   */
  projectWriteAuthorized?: boolean;
  globalAppSecretEnvVar?: string;
  extraEnv?: Readonly<Record<string, string>>;
  additionalMaskedPaths?: readonly string[];
  bwrapBinary?: string;
  bashBinary?: string;
}

export interface BwrapExecOptions extends BwrapBuildOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  callerRole?: SandboxCallerRole;
  enforcePreSyncGuard?: boolean;
  throwOnPreSyncViolation?: boolean;
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface BwrapExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  namespaceBlockedByHostSeccomp: boolean;
  preSyncGuard?: PreSyncGuardResult;
}

export interface SpecRuleContradiction {
  capabilityPath: string;
  requirementHeading: string;
  reason: string;
  baselineSummary: string;
  deltaSummary: string;
}

export interface SpecSyncOptions {
  specWorktreePath: string;
  slug: string;
  baseBranch: string;
  mergeBaseSha?: string;
  now?: Date;
  requireAllTasksChecked?: boolean;
  commitMessage?: string;
}

export interface SpecSyncResult {
  syncedCapabilities: string[];
  removedCapabilities: string[];
  updatedOverview: boolean;
  updatedConstitution: boolean;
  archiveRelativePath: string;
  commitSha?: string;
  contradictions: SpecRuleContradiction[];
}

export interface PostSpecSyncIntegrityOptions {
  specWorktreePath: string;
  slug: string;
  requireAllTasksChecked?: boolean;
}

export interface PostSpecSyncIntegrityResult {
  archiveRelativePath: string;
  syncedCapabilities: string[];
  removedCapabilities: string[];
}

export interface CodeReconciliationContext {
  project: ExecutionProjectConfig;
  task: ExecutionChangeState;
  specWorktreePath: string;
  codeWorktreePath: string;
  targetBranch: string;
  previousMergeBaseSha: string;
  latestBaseSha: string;
  baseBranchAdvanced: boolean;
  hasGitConflicts: boolean;
  conflictedFiles: string[];
  archiveRelativePath?: string;
}

export interface CodeReconciliationResult {
  resolved: boolean;
  verifiedByReviewer: boolean;
  summary?: string;
}

export type CodeReconciliationCallback = (
  context: CodeReconciliationContext,
) => Promise<CodeReconciliationResult>;

export interface MergedCommitsRecord {
  projectId: string;
  slug: string;
  specCommitSha: string;
  codeCommitSha?: string;
  archiveRelativePath: string;
}

export interface MergeAcceptedTaskOptions {
  project: ExecutionProjectConfig;
  task: ExecutionChangeState;
  maintainerId: string;
  reconcileCode?: CodeReconciliationCallback;
  onMerged?: (record: MergedCommitsRecord) => Promise<void> | void;
  now?: Date;
  requireAllTasksChecked?: boolean;
  cleanupWorktreesOnMerge?: boolean;
}

export interface PairedMergeResult {
  status: 'merged' | 'paused_for_arbitration';
  specCommitSha?: string;
  codeCommitSha?: string;
  archiveRelativePath?: string;
  reconciledCode: boolean;
  contradictions?: SpecRuleContradiction[];
}

export interface RevertMergedTaskOptions {
  project: ExecutionProjectConfig;
  task: Pick<
    ExecutionChangeState,
    'slug' | 'project' | 'codeTargetBranch' | 'codeBranch' | 'specCommitSha' | 'codeCommitSha'
  >;
  maintainerId: string;
  onReverted?: (result: {
    projectId: string;
    slug: string;
    specRevertCommitSha: string;
    codeRevertCommitSha?: string;
  }) => Promise<void> | void;
}

export interface PairedRevertResult {
  status: 'reverted' | 'aborted_on_conflict';
  specRevertCommitSha?: string;
  codeRevertCommitSha?: string;
  conflictRepo?: 'spec' | 'code';
  conflictDetails?: string;
}

export type ExecutionErrorCode =
  | 'INVALID_IDENTIFIER'
  | 'INVALID_BRANCH_REF'
  | 'PATH_BOUNDARY_VIOLATION'
  | 'UNTRUSTED_BINARY'
  | 'UNAUTHORIZED_MAINTAINER'
  | 'GATE1_NOT_APPROVED'
  | 'GATE2_NOT_APPROVED'
  | 'STAGE_CEILING_DENIED'
  | 'PRE_SYNC_SPEC_MUTATION'
  | 'PRIMARY_CHECKOUT_DIRTY'
  | 'PRIMARY_BRANCH_MISMATCH'
  | 'WORKTREE_ERROR'
  | 'SPEC_SYNC_INVALID'
  | 'CODE_RECONCILIATION_FAILED'
  | 'PAIRED_MERGE_FAILED'
  | 'GIT_COMMAND_FAILED'
  | 'SANDBOX_EXECUTION_FAILED';

export class ExecutionError extends Error {
  public readonly code: ExecutionErrorCode;

  public constructor(code: ExecutionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExecutionError';
    this.code = code;
  }
}

export class ExecutionSecurityError extends ExecutionError {
  public constructor(
    code: 'INVALID_IDENTIFIER' | 'INVALID_BRANCH_REF' | 'PATH_BOUNDARY_VIOLATION' | 'UNTRUSTED_BINARY',
    message: string,
  ) {
    super(code, message);
    this.name = 'ExecutionSecurityError';
  }
}

export class GateAuthorizationError extends ExecutionError {
  public constructor(
    code: 'UNAUTHORIZED_MAINTAINER' | 'GATE1_NOT_APPROVED' | 'GATE2_NOT_APPROVED' | 'STAGE_CEILING_DENIED',
    message: string,
  ) {
    super(code, message);
    this.name = 'GateAuthorizationError';
  }
}

export class PreSyncViolationError extends ExecutionError {
  public readonly violatedPaths: readonly string[];
  public readonly restoredPaths: readonly string[];

  public constructor(message: string, violatedPaths: readonly string[], restoredPaths: readonly string[]) {
    super('PRE_SYNC_SPEC_MUTATION', message);
    this.name = 'PreSyncViolationError';
    this.violatedPaths = violatedPaths;
    this.restoredPaths = restoredPaths;
  }
}

export class WorktreeError extends ExecutionError {
  public constructor(
    code: 'PRIMARY_CHECKOUT_DIRTY' | 'PRIMARY_BRANCH_MISMATCH' | 'WORKTREE_ERROR',
    message: string,
    options?: ErrorOptions,
  ) {
    super(code, message, options);
    this.name = 'WorktreeError';
  }
}

export class GitExecutionError extends ExecutionError {
  public readonly args: readonly string[];
  public readonly exitCode: number | null;
  public readonly stderr: string;

  public constructor(message: string, args: readonly string[], exitCode: number | null, stderr: string) {
    super('GIT_COMMAND_FAILED', message);
    this.name = 'GitExecutionError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

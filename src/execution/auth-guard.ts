import {
  type ExecutionApprovalState,
  type ExecutionProjectConfig,
  type ExecutionChangeState,
  GateAuthorizationError,
  type SandboxCeilingStage,
} from './types.js';

/**
 * Checks whether `operatorId` is a verified Project Maintainer in `project.maintainers`.
 * Fails closed on empty, missing, or unknown operator IDs.
 */
export function isVerifiedMaintainer(
  project: ExecutionProjectConfig,
  operatorId: string | undefined | null,
): operatorId is string {
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0) {
    return false;
  }
  return Array.isArray(project.maintainers) && project.maintainers.includes(operatorId);
}

/**
 * Enforces deterministic backend TypeScript verification that `operatorId` is
 * registered in `project.maintainers`.
 */
export function assertVerifiedMaintainer(
  project: ExecutionProjectConfig,
  operatorId: string | undefined | null,
  actionDescription: string,
): string {
  if (!isVerifiedMaintainer(project, operatorId)) {
    throw new GateAuthorizationError(
      'UNAUTHORIZED_MAINTAINER',
      `Operator "${operatorId ?? '<anonymous>'}" is not a verified Project Maintainer for project "${project.name}" (${actionDescription}).`,
    );
  }
  return operatorId;
}

function asObjectApprovalState(
  approvalState: ExecutionChangeState['approvalState'],
): ExecutionApprovalState | null {
  if (approvalState && typeof approvalState === 'object') {
    return approvalState;
  }
  return null;
}

function enforceYellowChecklistComplete(task: ExecutionChangeState, remark?: string): void {
  if (task.riskTier !== 'yellow') {
    return;
  }
  const flagged = task.flaggedDecisions ?? [];
  if (flagged.length === 0) {
    return;
  }
  // Allow explicit confirmation remark if supplied alongside checkedDecisions, otherwise require all flagged decisions checked.
  if (typeof remark === 'string' && remark.trim().length > 0) {
    return;
  }
  if (Array.isArray(task.checkedDecisions)) {
    const checkedSet = new Set(task.checkedDecisions);
    const missing = flagged.filter((item) => !checkedSet.has(item));
    if (missing.length > 0) {
      throw new GateAuthorizationError(
        'GATE1_NOT_APPROVED',
        `Task "${task.slug}" has unconfirmed yellow risk decisions (${missing.length} remaining).`,
      );
    }
  }
}

/**
 * Deterministically verifies that a Project Maintainer has approved Gate 1 for `task`
 * before provisioning `Code worktree` or unlocking `post_gate_1` writable code mounts.
 */
export function resolveVerifiedGate1Approver(
  project: ExecutionProjectConfig,
  task: ExecutionChangeState,
  explicitMaintainerId?: string,
): string {
  if (task.project !== project.name) {
    throw new GateAuthorizationError(
      'GATE1_NOT_APPROVED',
      `Task "${task.slug}" belongs to project "${task.project}", not "${project.name}".`,
    );
  }

  if (task.stage === 'initializing' || task.stage === 'intake') {
    throw new GateAuthorizationError(
      'GATE1_NOT_APPROVED',
      `Task "${task.slug}" is still in "${task.stage}" stage before Gate-1 approval.`,
    );
  }

  const obj = asObjectApprovalState(task.approvalState);
  let candidateApprover: string | undefined;
  let approvalRemark: string | undefined;

  if (obj?.gate1) {
    const g1 = obj.gate1;
    if (g1.status === 'rejected' || g1.status === 'changes_requested' || g1.status === 'pending') {
      throw new GateAuthorizationError(
        'GATE1_NOT_APPROVED',
        `Task "${task.slug}" Gate-1 status is "${g1.status}".`,
      );
    }
    if (g1.status === 'approved' || g1.approved === true) {
      candidateApprover = g1.approvedBy;
      approvalRemark = g1.remark ?? g1.overrideReason;
    }
  }

  if (!candidateApprover && obj?.gate1ApprovedBy) {
    candidateApprover = obj.gate1ApprovedBy;
  }

  if (!candidateApprover && task.gate1ApprovedBy) {
    candidateApprover = task.gate1ApprovedBy;
  }

  if (!candidateApprover && obj) {
    const isApprovedStatus =
      obj.status === 'approved' ||
      obj.status === 'gate1_approved' ||
      obj.status === 'gate2_approved';
    if (isApprovedStatus && obj.approvedBy) {
      candidateApprover = obj.approvedBy;
    }
  }

  if (
    !candidateApprover &&
    (task.approvalState === 'approved' ||
      task.approvalState === 'gate1_approved' ||
      task.approvalState === 'gate2_approved') &&
    explicitMaintainerId
  ) {
    candidateApprover = explicitMaintainerId;
  }

  if (!isVerifiedMaintainer(project, candidateApprover)) {
    throw new GateAuthorizationError(
      'GATE1_NOT_APPROVED',
      `Task "${task.slug}" lacks a verified Project Maintainer Gate-1 approval record.`,
    );
  }

  enforceYellowChecklistComplete(task, approvalRemark);
  return candidateApprover;
}

/**
 * Deterministically verifies that a Project Maintainer has approved Gate 2 for `task`
 * before unlocking `post_gate_2_sync` or running paired base-branch merge.
 */
export function resolveVerifiedGate2Approver(
  project: ExecutionProjectConfig,
  task: ExecutionChangeState,
  explicitMaintainerId?: string,
): string {
  if (task.project !== project.name) {
    throw new GateAuthorizationError(
      'GATE2_NOT_APPROVED',
      `Task "${task.slug}" belongs to project "${task.project}", not "${project.name}".`,
    );
  }

  if (
    task.stage === 'initializing' ||
    task.stage === 'intake' ||
    task.stage === 'plan_review'
  ) {
    throw new GateAuthorizationError(
      'GATE2_NOT_APPROVED',
      `Task "${task.slug}" cannot unlock Gate-2 sync from "${task.stage}" stage.`,
    );
  }

  const obj = asObjectApprovalState(task.approvalState);
  if (obj?.gate2) {
    const g2 = obj.gate2;
    if (g2.status === 'rejected' || g2.status === 'changes_requested' || g2.status === 'pending') {
      throw new GateAuthorizationError(
        'GATE2_NOT_APPROVED',
        `Task "${task.slug}" Gate-2 status is "${g2.status}".`,
      );
    }
  }

  const candidateApprover =
    explicitMaintainerId ??
    obj?.gate2?.approvedBy ??
    obj?.gate2ApprovedBy ??
    task.gate2ApprovedBy ??
    (obj?.status === 'gate2_approved' || (task.stage === 'merging' && obj?.status === 'approved')
      ? obj?.approvedBy
      : undefined);

  if (!isVerifiedMaintainer(project, candidateApprover)) {
    throw new GateAuthorizationError(
      'GATE2_NOT_APPROVED',
      `Task "${task.slug}" lacks a verified Project Maintainer Gate-2 approval record.`,
    );
  }

  return candidateApprover;
}

const POST_GATE_1_ALLOWED_STAGES = new Set<string>([
  'coding',
  'verifying',
  'outcome_review',
  'merging',
  'blocked',
]);

/**
 * Enforces deterministic stage ceiling locks (`pre_gate_1`, `post_gate_1`, `post_gate_2_sync`)
 * in backend TypeScript before constructing `bwrap` mounts or running stage transitions.
 */
export function assertStageCeilingAuthorized(
  project: ExecutionProjectConfig,
  task: ExecutionChangeState,
  requestedStage: SandboxCeilingStage,
  explicitMaintainerId?: string,
): { stage: SandboxCeilingStage; approvedBy?: string } {
  if (task.project !== project.name) {
    throw new GateAuthorizationError(
      'STAGE_CEILING_DENIED',
      `Task "${task.slug}" project mismatch ("${task.project}" !== "${project.name}").`,
    );
  }

  if (task.stage === 'abandoned' || task.stage === 'reverted' || task.stage === 'merged') {
    throw new GateAuthorizationError(
      'STAGE_CEILING_DENIED',
      `Task "${task.slug}" is in terminal stage "${task.stage}" and cannot mount writable sandboxes.`,
    );
  }

  if (requestedStage === 'read_only') {
    return { stage: 'read_only' };
  }

  if (requestedStage === 'pre_gate_1') {
    return { stage: 'pre_gate_1' };
  }

  if (requestedStage === 'post_gate_1') {
    if (!POST_GATE_1_ALLOWED_STAGES.has(task.stage)) {
      throw new GateAuthorizationError(
        'STAGE_CEILING_DENIED',
        `Sandbox ceiling "post_gate_1" denied while task "${task.slug}" is in stage "${task.stage}".`,
      );
    }
    const approvedBy = resolveVerifiedGate1Approver(project, task, explicitMaintainerId);
    return { stage: 'post_gate_1', approvedBy };
  }

  if (requestedStage === 'post_gate_2_sync') {
    if (task.stage !== 'merging') {
      throw new GateAuthorizationError(
        'STAGE_CEILING_DENIED',
        `Sandbox ceiling "post_gate_2_sync" denied while task "${task.slug}" is in stage "${task.stage}" (must be "merging").`,
      );
    }
    const approvedBy = resolveVerifiedGate2Approver(project, task, explicitMaintainerId);
    return { stage: 'post_gate_2_sync', approvedBy };
  }

  throw new GateAuthorizationError(
    'STAGE_CEILING_DENIED',
    `Unknown sandbox ceiling stage "${String(requestedStage)}".`,
  );
}

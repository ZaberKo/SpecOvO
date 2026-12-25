import {
  type ExecutionApprovalState,
  type ExecutionProjectConfig,
  type ExecutionChangeState,
  GateAuthorizationError,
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
 * Checks whether `operatorId` is an authorized member of the bound project group
 * (`Maintainer` or `Member`). Fails closed on empty, missing, or outsider IDs.
 */
export function isProjectMemberOrMaintainer(
  project: ExecutionProjectConfig,
  operatorId: string | undefined | null,
): operatorId is string {
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0) {
    return false;
  }
  return (
    isVerifiedMaintainer(project, operatorId) ||
    (Array.isArray(project.members) && project.members.includes(operatorId))
  );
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

/**
 * Enforces deterministic backend TypeScript verification that `operatorId` is
 * a member (`Maintainer` or `Member`) of `project`.
 */
export function assertProjectMemberOrMaintainer(
  project: ExecutionProjectConfig,
  operatorId: string | undefined | null,
  actionDescription: string,
): string {
  if (!isProjectMemberOrMaintainer(project, operatorId)) {
    throw new GateAuthorizationError(
      'UNAUTHORIZED_MAINTAINER',
      `Operator "${operatorId ?? '<anonymous>'}" is not a member of project "${project.name}" (${actionDescription}).`,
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

/**
 * Deterministically verifies that an authorized project group member (`Maintainer` or `Member`)
 * has approved Gate 2 for `task` before running single-repository base-branch merge.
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

  if (!isProjectMemberOrMaintainer(project, candidateApprover)) {
    throw new GateAuthorizationError(
      'GATE2_NOT_APPROVED',
      `Task "${task.slug}" lacks a verified project member Gate-2 approval record.`,
    );
  }

  return candidateApprover;
}

import {
  type ExecutionProjectConfig,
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

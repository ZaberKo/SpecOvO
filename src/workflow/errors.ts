/**
 * Structured error types raised by the end-to-end SpecOvO workflow layer
 * (Gate-1 / Gate-2 state machine, batch revisions, and first-time onboarding).
 */

export type WorkflowErrorCode =
  | 'UNAUTHORIZED_MAINTAINER'
  | 'UNAUTHORIZED_OPERATOR'
  | 'UNKNOWN_TASK'
  | 'INVALID_STAGE'
  | 'INVALID_CHANGE_PACKAGE'
  | 'MISSING_REVIEW_DOC'
  | 'MISSING_WORKTREE'
  | 'PROJECT_ALREADY_INITIALIZED'
  | 'PROJECT_NOT_INITIALIZED'
  | 'INITIALIZATION_CONTEXT_MISSING';

export class WorkflowError extends Error {
  public readonly code: WorkflowErrorCode;

  public constructor(code: WorkflowErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkflowError';
    this.code = code;
  }
}

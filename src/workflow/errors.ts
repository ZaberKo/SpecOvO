/**
 * Structured error types raised by the end-to-end SpecOvO workflow layer
 * (Gate-1 / Gate-2 state machine, stage transitions, and change-package layout).
 */

export type WorkflowErrorCode =
  | 'UNAUTHORIZED_MAINTAINER'
  | 'UNAUTHORIZED_OPERATOR'
  | 'WORKFLOW_NOT_FOUND'
  | 'INVALID_STAGE'
  | 'INVALID_CHANGE_PACKAGE';

export class WorkflowError extends Error {
  public readonly code: WorkflowErrorCode;

  public constructor(code: WorkflowErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkflowError';
    this.code = code;
  }
}

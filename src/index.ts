/**
 * SpecOvO public API.
 *
 * Each capability module is exposed as a namespace to keep identically named
 * exports (e.g. `RiskTier`, `ChangeLifecycleStage`) from colliding across modules.
 * The service entrypoints are additionally re-exported at the top level.
 */
export * as storage from './storage/index.js';
export * as execution from './execution/index.js';
export * as feishu from './cli/feishu-namespace.js';
export * as agents from './agents/index.js';
export * as workflow from './workflow/index.js';
export * as cli from './cli/index.js';

export {
  SpecovoDaemon,
  createDaemonWorkflowHandlers,
  runSpecovoCli,
  runDoctor,
  collectStatus,
  type SpecovoDaemonOptions,
  type DaemonWorkflowOptions,
  type SpecovoWorkflowHandlers,
  type SpecovoWorkflowHandlersInput,
  type DaemonContext,
  type SpecovoCliDeps,
  type DoctorReport,
  type StatusReport,
} from './cli/index.js';
export {
  GateWorkflowEngine,
  createSpecovoWorkflowRuntime,
  type CreateSpecovoWorkflowRuntimeOptions,
  type SpecovoWorkflowRuntime,
} from './workflow/index.js';
export {
  SingleWorktreeManager,
  SingleRepoMerger,
  BwrapSandbox,
} from './execution/index.js';
export { ProjectBoardDocSynchronizer } from './feishu/docs/index.js';
export {
  ApprovalCardsController,
  StreamingReplyCardSession,
  StreamingReplyFoldRegistry,
  fold,
  foldMarkdown,
} from './feishu/cards/index.js';
export { SpecovoStore } from './storage/index.js';

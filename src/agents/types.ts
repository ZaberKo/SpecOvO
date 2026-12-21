import assert from 'node:assert/strict';
import path from 'node:path';
import type { ConversationId } from '@earendil-works/pi-durable';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

/**
 * Strict 3-layer containment hierarchy under the SpecOvO service.
 * Neither a `Work`+`er` role nor a peer supervisory role exists.
 */
export const AGENT_CONTAINMENT_HIERARCHY = [
  'SpecOvO Service',
  'Orchestrator',
  'Subagent',
  'Coder / Reviewer',
] as const;

export type InternalAgentRole = 'orchestrator' | 'subagent';
export type ExternalCliSlot = 'coder' | 'reviewer';

export const ALLOWED_CLI_ENGINES = ['codex', 'claude', 'agy'] as const;
export type AllowedCliEngine = (typeof ALLOWED_CLI_ENGINES)[number];

export type TaskLifecycleStage =
  | 'initializing'
  | 'intake'
  | 'plan_review'
  | 'coding'
  | 'verifying'
  | 'outcome_review'
  | 'merging'
  | 'merged'
  | 'abandoned'
  | 'reverted'
  | 'blocked';

export type SandboxCeilingStage = 'read_only' | 'pre_gate_1' | 'post_gate_1' | 'post_gate_2_sync';

export type AuditGateKind = 'gate_1' | 'gate_2';
export type RiskTier = 'green' | 'yellow' | 'red';
export type AuditRecommendation = 'Recommend Accept' | 'Recommend Reject';

export type AuditChecklistCategory =
  | 'global_update_or_dependency'
  | 'plan_ai_assumption'
  | 'post_gate_1_spec_delta'
  | 'coding_implicit_decision'
  | 'not_verified_boundary';

export const AuditChecklistItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    category: Type.Union([
      Type.Literal('global_update_or_dependency'),
      Type.Literal('plan_ai_assumption'),
      Type.Literal('post_gate_1_spec_delta'),
      Type.Literal('coding_implicit_decision'),
      Type.Literal('not_verified_boundary'),
    ]),
    headline: Type.String({ minLength: 1 }),
    rationale: Type.String({ minLength: 1 }),
    sourcePath: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export type AuditChecklistItem = Static<typeof AuditChecklistItemSchema>;

export const PreApprovalAuditVerdictSchema = Type.Object(
  {
    gate: Type.Union([Type.Literal('gate_1'), Type.Literal('gate_2')]),
    riskTier: Type.Union([
      Type.Literal('green'),
      Type.Literal('yellow'),
      Type.Literal('red'),
    ]),
    recommendation: Type.Union([
      Type.Literal('Recommend Accept'),
      Type.Literal('Recommend Reject'),
    ]),
    summary: Type.String({ minLength: 1 }),
    checklistItems: Type.Array(AuditChecklistItemSchema),
    blockingReasons: Type.Array(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export type PreApprovalAuditVerdict = Static<typeof PreApprovalAuditVerdictSchema>;

export const CliPresetInputSchema = Type.Object(
  {
    engine: Type.Optional(
      Type.Union([
        Type.Literal('codex'),
        Type.Literal('claude'),
        Type.Literal('agy'),
      ]),
    ),
    cli: Type.Optional(
      Type.Union([
        Type.Literal('codex'),
        Type.Literal('claude'),
        Type.Literal('agy'),
      ]),
    ),
    binary: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(Type.String({ minLength: 1 })),
    flags: Type.Optional(Type.Array(Type.String())),
    args: Type.Optional(Type.Array(Type.String())),
    description: Type.Optional(Type.String()),
    envVars: Type.Optional(Type.Array(Type.String())),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
  },
  { additionalProperties: true },
);

export type CliPresetInput = {
  readonly engine?: AllowedCliEngine;
  readonly cli?: AllowedCliEngine;
  readonly binary?: string;
  readonly model?: string;
  readonly flags?: readonly string[];
  readonly args?: readonly string[];
  readonly description?: string;
  readonly envVars?: readonly string[];
  readonly timeoutMs?: number;
};

export interface NormalizedCliPreset {
  readonly engine: AllowedCliEngine;
  readonly binary?: string;
  readonly model?: string;
  readonly flags: readonly string[];
  readonly timeoutMs?: number;
}

export type CliPreset = CliPresetInput;

export interface OrchestratorModelConfig {
  readonly provider: string;
  readonly modelId?: string;
  readonly model?: string;
  readonly maxReworkRounds?: number;
  readonly thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

export interface GlobalAgentConfig {
  readonly globalAdmins?: readonly string[];
  readonly orchestrator: OrchestratorModelConfig;
  readonly agents: Readonly<Record<string, CliPresetInput>>;
}

export interface ProjectSlotDefaults {
  readonly coder: string;
  readonly reviewer: string;
}

export interface ProjectAgentConfig {
  readonly id: string;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly initialized: boolean;
  readonly appSecretEnvVar?: string;
  readonly maintainers: readonly string[];
  readonly members?: readonly string[];
  readonly defaults?: ProjectSlotDefaults;
  readonly coder?: string;
  readonly reviewer?: string;
  readonly controlBaseToken?: string;
  readonly cloudDocsRootToken?: string;
}

export interface TaskAgentState {
  readonly slug: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly requesterId: string;
  readonly stage: TaskLifecycleStage;
  readonly coder?: string;
  readonly reviewer?: string;
  readonly specBranch?: string;
  readonly codeBranch?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly revisionRound?: number;
  readonly riskTier?: RiskTier;
  readonly flaggedDecisions?: readonly string[];
  readonly checkedDecisions?: readonly string[];
  readonly gate1ApprovedBy?: string;
  readonly gate2ApprovedBy?: string;
  readonly gate1ApprovedSpecCommitSha?: string;
  readonly latestApprovedSpecCommitSha?: string;
  readonly approvalState?:
    | {
        readonly status?: string;
        readonly approvedBy?: string;
        readonly gate1ApprovedBy?: string;
        readonly gate2ApprovedBy?: string;
        readonly gate1?: {
          readonly status?: string;
          readonly approved?: boolean;
          readonly approvedBy?: string;
          readonly remark?: string;
          readonly overrideReason?: string;
        };
        readonly gate2?: {
          readonly status?: string;
          readonly approved?: boolean;
          readonly approvedBy?: string;
          readonly remark?: string;
          readonly overrideReason?: string;
        };
      }
    | string;
}

export interface ResolvedExecutionSlot {
  readonly slot: ExternalCliSlot;
  readonly presetKey: string;
  readonly source: 'task_override' | 'project_default';
  readonly preset: NormalizedCliPreset;
}

export type DurableConversationRef = ConversationId | string;

export interface ResolvedExecutionSlots {
  readonly coder: ResolvedExecutionSlot;
  readonly reviewer: ResolvedExecutionSlot;
}

export interface ChatLogEntry {
  readonly messageId: string;
  readonly threadId?: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly isBotMention: boolean;
  readonly text: string;
  readonly timestamp: string;
}

export interface ChatLogSearchQuery {
  readonly keyword?: string;
  readonly regex?: string;
  readonly senderId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly onlyBotMentions?: boolean;
  readonly limit?: number;
}

export interface RecentBotInvocationSummary {
  readonly threadId: string;
  readonly senderName: string;
  readonly summary: string;
  readonly timestamp: string;
  readonly stage?: TaskLifecycleStage;
}

export interface ChatLogSearchPort {
  search(
    projectId: string,
    query: ChatLogSearchQuery,
  ): Promise<readonly ChatLogEntry[]> | readonly ChatLogEntry[];
  listRecentBotInvocations?(
    projectId: string,
    limit?: number,
  ): Promise<readonly RecentBotInvocationSummary[]> | readonly RecentBotInvocationSummary[];
}

export interface PreSyncSpecGuardReport {
  readonly clean: boolean;
  readonly violatedPaths: readonly string[];
  readonly restoredPaths?: readonly string[];
}

export interface SandboxedBashRequest {
  readonly command: string;
  readonly cwd: string;
  readonly stage: SandboxCeilingStage;
  readonly callerRole?: 'orchestrator' | 'subagent_cli';
  readonly projectId: string;
  readonly changeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface SandboxedBashResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly cancelled?: boolean;
  readonly preSyncGuard?: PreSyncSpecGuardReport;
}

export type SandboxedBashExecutor = (
  request: SandboxedBashRequest,
) => Promise<SandboxedBashResult>;

export interface ProvisionedProjectWorkspace {
  readonly specRepoPath: string;
  readonly specWorktreePath?: string;
  readonly controlBaseToken?: string;
  readonly cloudDocsRootToken?: string;
}

export interface WorktreeLifecyclePort {
  verifyBaselineSpecImmutable?(
    projectId: string,
    changeSlug: string,
    specWorktreePath: string,
  ): Promise<PreSyncSpecGuardReport>;
  provisionInitialWorkspace?(projectId: string): Promise<ProvisionedProjectWorkspace>;
  isTargetRepoEmpty?(repoPath: string): Promise<boolean>;
}

export interface LegacyRepoModuleSummary {
  readonly modules: readonly string[];
  readonly detectedStack: readonly string[];
  readonly entrypoints: readonly string[];
  readonly candidateCapabilities?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly competingDependencies?: readonly string[];
  readonly ambiguitySignals?: readonly string[];
}

export interface LegacySpecBootstrapTurnInput {
  readonly projectId: string;
  readonly threadId: string;
  readonly maintainerId: string;
  readonly repoPath: string;
  readonly specWorktreePath?: string;
  readonly messageText: string;
  readonly probeSummary: LegacyRepoModuleSummary;
}

export interface LegacySpecBootstrapTurnResult {
  readonly replyText: string;
  readonly converged: boolean;
  readonly updatedGrillMarkdown?: string;
}

/**
 * Legacy Spec Bootstrap Skill (`spec-bootstrap`) contract for pre-existing codebases.
 * SpecOvO ships `DefaultLegacySpecBootstrapSkill` by default and accepts custom overrides.
 */
export interface LegacySpecBootstrapSkillHook {
  probeRepository(
    repoPath: string,
    bash: SandboxedBashExecutor,
    projectId: string,
  ): Promise<LegacyRepoModuleSummary>;
  buildSystemPromptSection?(probeSummary: LegacyRepoModuleSummary): string;
  handleInterviewTurn?(
    input: LegacySpecBootstrapTurnInput,
  ): Promise<LegacySpecBootstrapTurnResult>;
}

export interface ReviewerFinding {
  readonly severity: 'must_fix' | 'note';
  readonly section: 'spec_and_ledger' | 'code_and_test_quality';
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
}

export interface CodingImplicitDecision {
  readonly headline: string;
  readonly rationale: string;
  readonly file?: string;
}

export type VerificationSurface = 'cli' | 'api' | 'ui' | 'storage' | 'library' | 'other';

export interface VerifiedScenarioProof {
  readonly scenario: string;
  readonly capability?: string;
  readonly surface: VerificationSurface;
  readonly command?: string;
  readonly observedResult: string;
  readonly ioSample?: string;
  readonly artifactPaths?: readonly string[];
  readonly verified: boolean;
}

export type BlastRadiusProofLevel =
  | 'live_app'
  | 'executed_code'
  | 'trace_walkthrough'
  | 'unproven';

export interface BlastRadiusProof {
  readonly safetyFact: string;
  readonly proofLevel: BlastRadiusProofLevel;
  readonly commandOrTest?: string;
  readonly result: string;
}

export interface ReviewerRunReport {
  readonly sessionId: string;
  readonly presetKey: string;
  readonly engine: AllowedCliEngine;
  readonly round: number;
  readonly passed: boolean;
  readonly mustFix: readonly ReviewerFinding[];
  readonly notes: readonly ReviewerFinding[];
  readonly notVerifiedBoundaries: readonly string[];
  readonly implicitDecisions: readonly CodingImplicitDecision[];
  readonly scenarioProofs?: readonly VerifiedScenarioProof[];
  readonly blastRadius?: BlastRadiusProof;
  readonly rawOutput: string;
}

export interface ProgressHeartbeatEvent {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly threadId: string;
  readonly stage: 'coding' | 'verifying' | 'outcome_review' | 'blocked';
  readonly action: string;
  readonly elapsedMs: number;
  readonly reworkRound?: number;
  readonly maxReworkRounds: number;
  readonly timestamp: number;
}

export interface PostGate1SpecDeltaItem {
  readonly filePath: string;
  readonly summary: string;
}

export type AgentErrorCode =
  | 'INVALID_IDENTIFIER'
  | 'PATH_BOUNDARY_VIOLATION'
  | 'UNKNOWN_AGENT_PRESET'
  | 'DISALLOWED_CLI_ENGINE'
  | 'UNSAFE_CLI_ARGUMENT'
  | 'UNAUTHORIZED_ROLE'
  | 'GATE1_LOCK_REQUIRED'
  | 'SPEC_LOCK_VIOLATION'
  | 'SELF_AUDIT_FORBIDDEN'
  | 'INVALID_AUDIT_VERDICT'
  | 'SUBAGENT_CANCELLED';

export class AgentRuntimeError extends Error {
  public readonly code: AgentErrorCode;

  public constructor(code: AgentErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentRuntimeError';
    this.code = code;
  }
}

const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export function assertSafeSegment(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    !SAFE_SEGMENT_PATTERN.test(value)
  ) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: expected safe identifier without path traversal sequences`,
    );
  }
  return value;
}

/**
 * Encodes an arbitrary Feishu `thread_id` (such as `omt_123` or opaque IDs)
 * into a deterministic filesystem-safe directory basename and verifies
 * boundary containment under `durableRootDir` using trailing `path.sep`.
 */
export function resolveThreadDurableDirectory(
  specovoHome: string,
  projectId: string,
  threadId: string,
): string {
  const safeProjectId = assertSafeSegment(projectId, 'projectId');
  if (typeof threadId !== 'string' || threadId.trim().length === 0 || threadId.includes('\0')) {
    throw new AgentRuntimeError('INVALID_IDENTIFIER', 'threadId must be a non-empty string');
  }

  const encodedThread = Buffer.from(threadId.trim(), 'utf8').toString('base64url');
  assert.ok(encodedThread.length > 0, 'Encoded thread directory segment must be non-empty');

  const resolvedHome = path.resolve(specovoHome);
  const durableRoot = assertWithinDirectoryBoundary(
    resolvedHome,
    path.join(resolvedHome, 'projects', safeProjectId, 'durable'),
  );
  return assertWithinDirectoryBoundary(durableRoot, path.join(durableRoot, encodedThread));
}

/**
 * Enforces directory containment with trailing `path.sep` so partial prefix
 * matches (e.g. `/sandbox-malicious` vs `/sandbox`) cannot bypass checks.
 */
export function assertWithinDirectoryBoundary(
  boundaryDir: string,
  candidatePath: string,
  allowExactBoundary = false,
): string {
  if (
    typeof boundaryDir !== 'string' ||
    typeof candidatePath !== 'string' ||
    boundaryDir.includes('\0') ||
    candidatePath.includes('\0')
  ) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      'Directory paths must be non-empty strings without null bytes',
    );
  }
  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (allowExactBoundary && resolvedCandidate === resolvedBoundary) {
    return resolvedCandidate;
  }
  const prefix = resolvedBoundary.endsWith(path.sep)
    ? resolvedBoundary
    : `${resolvedBoundary}${path.sep}`;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      `Path "${resolvedCandidate}" escapes allowed boundary "${resolvedBoundary}"`,
    );
  }
  return resolvedCandidate;
}

/**
 * POSIX single-quote shell escaping with strict null-byte rejection.
 */
export function shellQuote(arg: string): string {
  if (typeof arg !== 'string' || arg.includes('\0')) {
    throw new AgentRuntimeError(
      'UNSAFE_CLI_ARGUMENT',
      'Shell argument must be a string without null bytes',
    );
  }
  if (arg.length === 0) {
    return "''";
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Validates a `PreApprovalAuditVerdict` against both its TypeBox JSON Schema
 * and tier consistency invariants (`green` / `yellow` / `red`) using `node:assert`.
 */
export function validatePreApprovalAuditVerdict(
  candidate: unknown,
): PreApprovalAuditVerdict {
  if (!Value.Check(PreApprovalAuditVerdictSchema, candidate)) {
    const errors = [...Value.Errors(PreApprovalAuditVerdictSchema, candidate)]
      .map((err) => `${err.instancePath || '/'}: ${err.message}`)
      .join('; ');
    throw new AgentRuntimeError(
      'INVALID_AUDIT_VERDICT',
      `Invalid pre-approval audit verdict payload: ${errors}`,
    );
  }

  const verdict = candidate as PreApprovalAuditVerdict;
  if (verdict.riskTier === 'green') {
    if (
      verdict.recommendation !== 'Recommend Accept' ||
      verdict.checklistItems.length > 0 ||
      verdict.blockingReasons.length > 0
    ) {
      throw new AgentRuntimeError(
        'INVALID_AUDIT_VERDICT',
        'Green audit verdict must have "Recommend Accept", zero checklist items, and zero blocking reasons',
      );
    }
  } else if (verdict.riskTier === 'yellow') {
    if (
      verdict.recommendation !== 'Recommend Accept' ||
      verdict.checklistItems.length === 0 ||
      verdict.blockingReasons.length > 0
    ) {
      throw new AgentRuntimeError(
        'INVALID_AUDIT_VERDICT',
        'Yellow audit verdict must have "Recommend Accept", at least one checklist item, and zero blocking reasons',
      );
    }
  } else {
    assert.equal(verdict.riskTier, 'red');
    if (
      verdict.recommendation !== 'Recommend Reject' ||
      verdict.blockingReasons.length === 0
    ) {
      throw new AgentRuntimeError(
        'INVALID_AUDIT_VERDICT',
        'Red audit verdict must have "Recommend Reject" and at least one blocking reason',
      );
    }
  }

  return verdict;
}

export function isMaintainer(project: ProjectAgentConfig, operatorId: string): boolean {
  return typeof operatorId === 'string' && operatorId.length > 0 && project.maintainers.includes(operatorId);
}

export function isTaskGate1Approved(
  project: ProjectAgentConfig,
  task: TaskAgentState,
): boolean {
  if (task.gate1ApprovedBy && isMaintainer(project, task.gate1ApprovedBy)) {
    return true;
  }
  const approval = task.approvalState;
  if (typeof approval === 'object' && approval !== null) {
    if (approval.gate1ApprovedBy && isMaintainer(project, approval.gate1ApprovedBy)) {
      return true;
    }
    if (
      approval.gate1?.approved === true &&
      approval.gate1.approvedBy &&
      isMaintainer(project, approval.gate1.approvedBy)
    ) {
      return true;
    }
    if (
      approval.gate1?.status === 'approved' &&
      approval.gate1.approvedBy &&
      isMaintainer(project, approval.gate1.approvedBy)
    ) {
      return true;
    }
    if (
      (approval.status === 'gate1_approved' || approval.status === 'approved') &&
      approval.approvedBy &&
      isMaintainer(project, approval.approvedBy)
    ) {
      return true;
    }
  }
  return false;
}

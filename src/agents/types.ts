import path from 'node:path';
import type { ConversationId } from '@earendil-works/pi-durable';
import crypto from 'node:crypto';
import {
  PathSecurityError,
  assertPathWithinBoundary,
  assertSafeIdentifier,
  createSpecovoPaths,
  type CodingHarness,
  type Config,
  type DevelopmentPermission,
  type DevelopmentRoleConfig,
  type ResolvedDevelopmentRoleConfig,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
  type RuntimeDevelopmentOverrides,
  type ThinkingLevel,
  type WorkflowCompactionSettings,
  type WorkflowRetryPolicy,
  type WorkflowRoleConfig,
  type WorkflowStreamOptions,
} from '../storage/index.js';

export type {
  CodingHarness,
  Config,
  DevelopmentPermission,
  DevelopmentRoleConfig,
  ResolvedDevelopmentRoleConfig,
  ResolvedEffectiveConfig,
  ResolvedWorkflowRoleConfig,
  RuntimeDevelopmentOverrides,
  ThinkingLevel,
  WorkflowCompactionSettings,
  WorkflowRetryPolicy,
  WorkflowRoleConfig,
  WorkflowStreamOptions,
};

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

export type ExternalCliSlot = 'coder' | 'reviewer';

export const ALLOWED_CODING_HARNESSES = ['claude', 'codex', 'agy', 'pi'] as const;
export type AllowedCodingHarness = (typeof ALLOWED_CODING_HARNESSES)[number];

export type ChangeLifecycleStage =
  | 'initializing'
  | 'intake'
  | 'plan_review'
  | 'coding'
  | 'verifying'
  | 'outcome_review'
  | 'merging'
  | 'merged'
  | 'finished'
  | 'abandoned'
  | 'reverted'
  | 'blocked';

export type SandboxCallerRole = 'orchestrator' | 'subagent_internal' | 'subagent_cli';
export type RiskTier = 'green' | 'yellow' | 'red';
export type OrchestratorThinkingLevel = ThinkingLevel;
export type GlobalAgentConfig = Config;

export interface ProjectAgentConfig {
  readonly name: string;
  readonly repoPath: string;
  readonly chatId?: string;
  readonly initialized: boolean;
  readonly maintainers: readonly string[];
  readonly members?: readonly string[];
  readonly cloudDocsRootToken?: string;
  readonly dashboardCardId?: string;
  readonly dashboardMessageId?: string;
}

export interface TaskAgentState {
  readonly slug: string;
  readonly project: string;
  readonly threadId: string;
  readonly requesterId: string;
  readonly stage: ChangeLifecycleStage;
  readonly coder?: DevelopmentRoleConfig;
  readonly reviewer?: DevelopmentRoleConfig;
  readonly branch?: string;
  readonly codeBaseRef?: string;
  readonly codeBaseSha?: string;
  readonly codeTargetBranch?: string;
  readonly worktreePath?: string;
  readonly revisionRound?: number;
  readonly reworkRound?: number;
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

export interface ResolvedDevelopmentRoles {
  readonly coder: ResolvedDevelopmentRoleConfig;
  readonly reviewer: ResolvedDevelopmentRoleConfig;
}

export type DurableConversationRef = ConversationId | string;

export const SHORT_AGENT_ID_PATTERN = /^[a-z0-9]{6}$/;

const SHORT_AGENT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Generates a random 6-character lowercase alphanumeric agent ID (`^[a-z0-9]{6}$`)
 * matching `@zaberchann/pi-subagents`.
 */
export function generateShortAgentId(): string {
  return Array.from({ length: 6 }, () => {
    const idx = crypto.randomInt(SHORT_AGENT_ID_ALPHABET.length);
    return SHORT_AGENT_ID_ALPHABET[idx]!;
  }).join('');
}

export function isValidShortAgentId(value: string): boolean {
  return typeof value === 'string' && SHORT_AGENT_ID_PATTERN.test(value);
}

export type SubagentStatus = 'running' | 'idle' | 'failed' | 'interrupted' | 'stopped';

export type SubagentInterruptionSource = 'user_stop' | 'daemon_shutdown' | 'crash_recovery';

export interface SubagentRecord {
  id: string;
  parentId: string;
  description: string;
  status: SubagentStatus;
  interruptedBy?: SubagentInterruptionSource;
  durableDir?: string;
  cwd: string;
  changeSlug?: string;
  startedAt: number;
  endedAt?: number;
  result?: string;
  creationOrder: number;
}

export type MailboxDeliveryKind = 'message' | 'completion';

export interface MailboxDelivery {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: MailboxDeliveryKind;
  readonly description: string;
  readonly content: string;
  readonly createdAt: number;
  readonly changeSlug?: string;
}

export interface SubagentRegistryFile {
  readonly version: 1;
  readonly rootId: string;
  readonly lastCreated: number;
  readonly agents: SubagentRecord[];
  readonly pending: MailboxDelivery[];
}

export interface NestedSubagentEventMeta {
  readonly subagentId: string;
  readonly subagentDescription?: string;
  readonly parentToolCallId?: string;
}

export type SubagentLifecycleTurnEvent =
  | {
      readonly type: 'subagent_start';
      readonly subagentId: string;
      readonly subagentDescription: string;
      readonly parentToolCallId?: string;
      readonly isResume?: boolean;
    }
  | {
      readonly type: 'subagent_end';
      readonly subagentId: string;
      readonly subagentDescription: string;
      readonly parentToolCallId?: string;
      readonly status: SubagentStatus;
      readonly resultPreview?: string;
      readonly durationMs?: number;
    };

export interface MailboxWakeEvent {
  readonly projectId: string;
  readonly threadId: string;
  readonly rootId: string;
  readonly changeSlug?: string;
  readonly delivery: MailboxDelivery;
  readonly subagentStatus: SubagentStatus;
  readonly elapsedMs: number;
  /**
   * Claims explicit ownership of acknowledging `delivery.id` so the caller does not
   * auto-acknowledge when `onMailboxDelivery` resolves before queued turn execution settles.
   */
  readonly deferAcknowledge?: () => void;
  /**
   * Marks `delivery.id` durably consumed in `subagents/registry.json` once the wake turn
   * has actually processed (or cleanly discarded) the delivery.
   */
  readonly acknowledge?: () => void;
}

export interface AsyncSubagentCompletionEvent {
  readonly projectId: string;
  readonly threadId: string;
  readonly changeSlug?: string;
  readonly subagentId: string;
  readonly label?: string;
  readonly description?: string;
  readonly deliveryId?: string;
  readonly deliveryKind?: MailboxDeliveryKind;
  readonly deliveryContent?: string;
  readonly status: 'completed' | 'cancelled' | 'error';
  readonly answerText: string;
  readonly errorMessage?: string;
  readonly transcriptEntryCount?: number;
  readonly elapsedMs: number;
}

export interface SandboxedBashRequest {
  readonly command: string;
  readonly cwd: string;
  readonly callerRole?: SandboxCallerRole;
  readonly projectId: string;
  readonly changeSlug?: string;
  readonly worktreePath?: string;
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
}

export type SandboxedBashExecutor = (
  request: SandboxedBashRequest,
) => Promise<SandboxedBashResult>;

export interface ProgressHeartbeatEvent {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly threadId: string;
  readonly stage: 'coding' | 'verifying' | 'outcome_review' | 'blocked';
  readonly action: string;
  readonly elapsedMs: number;
  readonly reworkRound?: number;
  readonly timestamp: number;
}

export type AgentErrorCode =
  | 'INVALID_IDENTIFIER'
  | 'PATH_BOUNDARY_VIOLATION'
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

/**
 * Validates a safe single-segment identifier (`^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$` without `..`),
 * delegating traversal and identifier checks to `src/storage/paths.ts`.
 */
export function assertSafeSegment(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: expected safe identifier without path traversal sequences`,
    );
  }
  try {
    assertSafeIdentifier(value.replace(/:/g, '_'), label);
    return value;
  } catch (err) {
    throw new AgentRuntimeError(
      'INVALID_IDENTIFIER',
      `Invalid ${label}: expected safe identifier without path traversal sequences`,
      err instanceof Error ? { cause: err } : undefined,
    );
  }
}

/**
 * Formats a concise human-readable summary of a resolved `coder` or `reviewer` harness
 * configuration (`pi / openai-codex/gpt-5 / high (permission=auto)`) for prompt injection.
 */
export function formatDevelopmentRoleSummary(role: ResolvedDevelopmentRoleConfig): string {
  const segments: string[] = [role.harness];
  if (role.model) {
    segments.push(role.model);
  }
  if (role.thinkingLevel) {
    segments.push(role.thinkingLevel);
  }
  const metaParts: string[] = [`permission=${role.permission}`];
  if (role.args.length > 0) {
    metaParts.push(`args=${JSON.stringify(role.args)}`);
  }
  return `${segments.join(' / ')} (${metaParts.join(', ')})`;
}

/**
 * Encodes an arbitrary Feishu `thread_id` (such as `omt_123` or opaque IDs)
 * into a deterministic filesystem-safe directory basename and verifies
 * boundary containment under `projects/<projectId>/durable/` via `createSpecovoPaths`.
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
  try {
    return createSpecovoPaths(path.resolve(specovoHome)).threadDurableDir(safeProjectId, threadId);
  } catch (err) {
    const code: AgentErrorCode =
      err instanceof PathSecurityError && err.message.includes('boundary')
        ? 'PATH_BOUNDARY_VIOLATION'
        : 'INVALID_IDENTIFIER';
    throw new AgentRuntimeError(
      code,
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? { cause: err } : undefined,
    );
  }
}

/**
 * Enforces directory containment with trailing `path.sep` via `assertPathWithinBoundary`.
 */
export function assertWithinDirectoryBoundary(
  boundaryDir: string,
  candidatePath: string,
  allowExactBoundary = false,
): string {
  try {
    return assertPathWithinBoundary(boundaryDir, candidatePath, {
      allowEqual: allowExactBoundary,
    });
  } catch (err) {
    throw new AgentRuntimeError(
      'PATH_BOUNDARY_VIOLATION',
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? { cause: err } : undefined,
    );
  }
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

import {
  isActiveChangeStage,
  TERMINAL_TASK_STAGES,
  type DevelopmentRoleConfig,
  type WorkflowStage,
  type WorkflowState,
} from "../../storage/schemas.js";
import {
  resolveActiveReviewDocToken,
  type CardKitV2TagColor,
  type RiskTier,
} from "../types.js";
import { escapeCardMarkdownText, sanitizeCardUrl } from "./schema-guard.js";

export const TERMINAL_WORKFLOW_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>(
  TERMINAL_TASK_STAGES,
);

export const APPROVAL_WORKFLOW_STAGES: ReadonlySet<WorkflowStage> = new Set<WorkflowStage>([
  "plan_review",
  "outcome_review",
]);

export function isTerminalWorkflowStage(stage: WorkflowStage): boolean {
  return !isActiveChangeStage(stage);
}

export function isApprovalWorkflowStage(stage: WorkflowStage): boolean {
  return APPROVAL_WORKFLOW_STAGES.has(stage);
}

interface WorkflowStageMeta {
  readonly label: string;
  readonly dashboardColor: CardKitV2TagColor;
  readonly progressBadge: string;
  readonly progressPillColor: CardKitV2TagColor;
  readonly defaultStatus: string;
}

const WORKFLOW_STAGE_META: Readonly<Record<WorkflowStage, WorkflowStageMeta>> = {
  initializing: {
    label: "Init",
    dashboardColor: "neutral",
    progressBadge: "Initializing Baseline Spec",
    progressPillColor: "blue",
    defaultStatus: "Preparing project specification workspace",
  },
  intake: {
    label: "Grill",
    dashboardColor: "blue",
    progressBadge: "Grill",
    progressPillColor: "blue",
    defaultStatus: "Aligning requirements inside workflow worktree",
  },
  plan_review: {
    label: "Plan Review",
    dashboardColor: "yellow",
    progressBadge: "Plan Review",
    progressPillColor: "yellow",
    defaultStatus: "Approval Card posted in-thread — awaiting team sign-off",
  },
  coding: {
    label: "Apply",
    dashboardColor: "blue",
    progressBadge: "Apply",
    progressPillColor: "blue",
    defaultStatus: "Running Coder inside sandboxed workflow worktree",
  },
  verifying: {
    label: "Verify",
    dashboardColor: "indigo",
    progressBadge: "Verify",
    progressPillColor: "indigo",
    defaultStatus: "Running fresh-session Reviewer verification",
  },
  outcome_review: {
    label: "Acceptance",
    dashboardColor: "orange",
    progressBadge: "Acceptance",
    progressPillColor: "orange",
    defaultStatus: "Acceptance Card posted in-thread — awaiting team sign-off",
  },
  merging: {
    label: "Sync",
    dashboardColor: "turquoise",
    progressBadge: "Sync",
    progressPillColor: "turquoise",
    defaultStatus: "Syncing specification and merging into target branch",
  },
  merged: {
    label: "Merged",
    dashboardColor: "green",
    progressBadge: "Merged",
    progressPillColor: "green",
    defaultStatus: "Specification synced and changes merged cleanly into target branch",
  },
  abandoned: {
    label: "Abandoned",
    dashboardColor: "neutral",
    progressBadge: "Abandoned & Closed",
    progressPillColor: "neutral",
    defaultStatus: "Workflow closed and worktree deleted",
  },
  reverted: {
    label: "Reverted",
    dashboardColor: "neutral",
    progressBadge: "Reverted",
    progressPillColor: "neutral",
    defaultStatus: "Merged commit reverted cleanly via Project Board",
  },
  blocked: {
    label: "Blocked",
    dashboardColor: "red",
    progressBadge: "Blocked — Action Required",
    progressPillColor: "red",
    defaultStatus: "Execution halted; tap Retry or reply in-thread with guidance",
  },
};

export function getWorkflowStageLabel(stage: WorkflowStage): string {
  return WORKFLOW_STAGE_META[stage].label;
}

export function getWorkflowStageBadge(stage: WorkflowStage): {
  readonly label: string;
  readonly color: CardKitV2TagColor;
} {
  const meta = WORKFLOW_STAGE_META[stage];
  return {
    label: meta.label,
    color: meta.dashboardColor,
  };
}

export function getProgressStagePresentation(stage: WorkflowStage): {
  readonly badge: string;
  readonly pillLabel: string;
  readonly pillColor: CardKitV2TagColor;
  readonly defaultStatus: string;
} {
  const meta = WORKFLOW_STAGE_META[stage];
  return {
    badge: meta.progressBadge,
    pillLabel: meta.label,
    pillColor: meta.progressPillColor,
    defaultStatus: meta.defaultStatus,
  };
}

export function getRiskTierBadge(
  riskTier: RiskTier | undefined,
): { readonly label: string; readonly color: CardKitV2TagColor; readonly emojiPrefix: string } | undefined {
  switch (riskTier) {
    case "green":
      return { label: "Routine", color: "green", emojiPrefix: "🟢 " };
    case "yellow":
      return { label: "Confirm", color: "yellow", emojiPrefix: "🟡 " };
    case "red":
      return { label: "Blocking", color: "red", emojiPrefix: "🔴 " };
    default:
      return undefined;
  }
}

export function riskTierEmojiPrefix(riskTier: RiskTier | undefined): string {
  return getRiskTierBadge(riskTier)?.emojiPrefix ?? "";
}

export function formatUtcMinuteTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 16);
  }
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

export function formatRoleOverrideTag(
  roleName: "Coder" | "Reviewer",
  override?: DevelopmentRoleConfig,
  options?: { readonly includePermissionAndArgs?: boolean },
): string | undefined {
  if (!override) {
    return undefined;
  }
  const includeDetails = options?.includePermissionAndArgs ?? true;
  const parts: string[] = [];
  if (override.harness) parts.push(override.harness);
  if (override.model) parts.push(override.model);
  if (override.thinkingLevel) parts.push(override.thinkingLevel);
  if (includeDetails) {
    if (override.permission) parts.push(`perm=${override.permission}`);
    if (override.args && override.args.length > 0) parts.push(`+${override.args.length}args`);
  }
  return parts.length > 0 ? `${roleName}=${parts.join("/")}` : undefined;
}

export function resolveWorkflowBranches(
  task: Pick<WorkflowState, "slug" | "branch" | "codeBranch" | "codeBaseRef" | "codeTargetBranch">,
): { readonly branch: string; readonly base?: string } {
  const branch = task.branch?.trim() || task.codeBranch?.trim() || `specovo/${task.slug}`;
  const base = task.codeBaseRef?.trim() || task.codeTargetBranch?.trim() || undefined;
  return {
    branch,
    ...(base ? { base } : {}),
  };
}

export function formatPlainBranchSummary(
  task: Pick<WorkflowState, "slug" | "branch" | "codeBranch" | "codeBaseRef" | "codeTargetBranch">,
): string {
  const { branch, base } = resolveWorkflowBranches(task);
  return base ? `${branch} (base: ${base})` : branch;
}

export function formatMarkdownBranchSummary(
  task: Pick<WorkflowState, "slug" | "branch" | "codeBranch" | "codeBaseRef" | "codeTargetBranch">,
): string {
  const { branch, base } = resolveWorkflowBranches(task);
  return base
    ? `\`${escapeCardMarkdownText(branch)}\` ← \`${escapeCardMarkdownText(base)}\``
    : `\`${escapeCardMarkdownText(branch)}\``;
}

export function resolveWorkflowReviewDocUrl(
  task: Parameters<typeof resolveActiveReviewDocToken>[0],
  webOrigin: string,
  options?: { readonly sanitizeForCard?: boolean },
): string | undefined {
  const token = resolveActiveReviewDocToken(task);
  if (!token) {
    return undefined;
  }
  const rawUrl = `${webOrigin.replace(/\/+$/, "")}/docx/${encodeURIComponent(token)}`;
  return options?.sanitizeForCard === false ? rawUrl : sanitizeCardUrl(rawUrl);
}

export function sortWorkflowsLatestFirst<T extends Pick<WorkflowState, "updatedAt" | "slug">>(
  tasks: readonly T[],
): T[] {
  return [...tasks].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug),
  );
}

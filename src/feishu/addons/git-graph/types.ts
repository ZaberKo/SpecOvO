export const GIT_GRAPH_DATA_MARKER = 'SPECOVO_GIT_GRAPH_DATA_V1';

export type GitGraphBranchKind = 'local' | 'remote' | 'workflow';

export interface GitGraphBranchInfo {
  name: string;
  kind: GitGraphBranchKind;
  headSha: string;
  isDefault: boolean;
  isCurrentHead: boolean;
  upstream?: string;
  aheadOfUpstream?: number;
  behindUpstream?: number;
  aheadOfDefault?: number;
  behindDefault?: number;
  workflowSlug?: string;
}

export interface GitGraphTagInfo {
  name: string;
  sha: string;
}

export type GitGraphFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'U';

export interface GitGraphFileChange {
  path: string;
  status: GitGraphFileStatus;
  additions?: number;
  deletions?: number;
}

export interface GitGraphCommitNode {
  sha: string;
  shortSha: string;
  parents: string[];
  subject: string;
  authorName: string;
  timestamp: string;
  refs: string[];
  workflowSlug?: string;
  files?: GitGraphFileChange[];
}

export interface GitGraphTaskChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export type GitGraphMergeStatus =
  | 'fast_forward'
  | 'clean'
  | 'conflict'
  | 'up_to_date'
  | 'unknown';

export interface GitGraphMergeReadiness {
  targetBranch: string;
  aheadCount: number;
  behindCount: number;
  status: GitGraphMergeStatus;
  conflictFiles: string[];
  overlappingSlugs: string[];
  overlappingFiles: string[];
}

export type GitGraphWorkflowStage =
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

export type GitGraphRiskTier = 'green' | 'yellow' | 'red';

export interface GitGraphWorkflowItem {
  slug: string;
  title: string;
  stage: GitGraphWorkflowStage;
  stageLabel: string;
  isActive: boolean;
  riskTier?: GitGraphRiskTier;
  requester: string;
  updatedAt: string;
  branch?: string;
  baseRef?: string;
  baseSha?: string;
  targetBranch?: string;
  headSha?: string;
  commitSha?: string;
  revertCommitSha?: string;
  spanCommitShas: string[];
  dirtyFileCount?: number;
  dirtyFiles?: GitGraphFileChange[];
  tasksDone?: number;
  tasksTotal?: number;
  tasksChecklist?: GitGraphTaskChecklistItem[];
  coderLabel?: string;
  reviewerLabel?: string;
  reviewDocUrl?: string;
  revisionRound?: number;
  mergeReadiness?: GitGraphMergeReadiness;
}

export interface GitGraphSnapshot {
  version: 1;
  project: string;
  defaultBranch: string;
  emptyRepo: boolean;
  truncatedHistory: boolean;
  syncedAt: string;
  contentHash: string;
  branches: GitGraphBranchInfo[];
  tags: GitGraphTagInfo[];
  commits: GitGraphCommitNode[];
  workflows: GitGraphWorkflowItem[];
}

export type UiLocale = 'zh-CN' | 'en-US';
export type ThemePreference = 'auto' | 'light' | 'dark';
export type ViewMode = 'topology' | 'board' | 'branches';
export type FilterMode = 'all' | 'active' | 'branches' | 'workflows';

const VALID_BRANCH_KINDS = new Set<string>(['local', 'remote', 'workflow']);
const VALID_FILE_STATUSES = new Set<string>(['A', 'M', 'D', 'R', 'C', 'U']);
const VALID_MERGE_STATUSES = new Set<string>([
  'fast_forward',
  'clean',
  'conflict',
  'up_to_date',
  'unknown',
]);
const VALID_WORKFLOW_STAGES = new Set<string>([
  'initializing',
  'intake',
  'plan_review',
  'coding',
  'verifying',
  'outcome_review',
  'merging',
  'merged',
  'abandoned',
  'reverted',
  'blocked',
]);
const WORKFLOW_STAGE_ALIASES: Record<string, GitGraphWorkflowStage> = {
  grilling: 'intake',
  planning: 'intake',
  accepting: 'outcome_review',
  syncing: 'merging',
};
const VALID_RISK_TIERS = new Set<string>(['green', 'yellow', 'red']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function parseFileChanges(value: unknown): GitGraphFileChange[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: GitGraphFileChange[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const filePath = asString(raw.path);
    const rawStatus = asString(raw.status, 'M');
    if (!filePath) continue;
    const status = (VALID_FILE_STATUSES.has(rawStatus) ? rawStatus : 'M') as GitGraphFileStatus;
    out.push({
      path: filePath,
      status,
      additions: asOptionalNumber(raw.additions),
      deletions: asOptionalNumber(raw.deletions),
    });
  }
  return out;
}

function parseChecklist(value: unknown): GitGraphTaskChecklistItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: GitGraphTaskChecklistItem[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const text = asString(raw.text);
    if (!text) continue;
    out.push({
      id: asString(raw.id, String(out.length + 1)),
      text,
      done: Boolean(raw.done),
    });
  }
  return out;
}

function parseMergeReadiness(value: unknown): GitGraphMergeReadiness | undefined {
  if (!isRecord(value)) return undefined;
  const targetBranch = asString(value.targetBranch);
  if (!targetBranch) return undefined;
  const rawStatus = asString(value.status, 'unknown');
  const status = (VALID_MERGE_STATUSES.has(rawStatus) ? rawStatus : 'unknown') as GitGraphMergeStatus;
  return {
    targetBranch,
    aheadCount: asOptionalNumber(value.aheadCount) ?? 0,
    behindCount: asOptionalNumber(value.behindCount) ?? 0,
    status,
    conflictFiles: asStringArray(value.conflictFiles),
    overlappingSlugs: asStringArray(value.overlappingSlugs),
    overlappingFiles: asStringArray(value.overlappingFiles),
  };
}

/**
 * Validates and normalizes an untrusted JSON payload into a strongly typed `GitGraphSnapshot`.
 * Returns `null` if the payload does not match the v1 contract.
 */
export function parseGitGraphSnapshot(raw: unknown): GitGraphSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;
  const project = asString(raw.project);
  if (!project) return null;

  const branches: GitGraphBranchInfo[] = [];
  if (Array.isArray(raw.branches)) {
    for (const item of raw.branches) {
      if (!isRecord(item)) continue;
      const name = asString(item.name);
      const headSha = asString(item.headSha);
      if (!name || !headSha) continue;
      const rawKind = asString(item.kind, 'local');
      const kind = (VALID_BRANCH_KINDS.has(rawKind) ? rawKind : 'local') as GitGraphBranchKind;
      branches.push({
        name,
        kind,
        headSha,
        isDefault: Boolean(item.isDefault),
        isCurrentHead: Boolean(item.isCurrentHead),
        upstream: asOptionalString(item.upstream),
        aheadOfUpstream: asOptionalNumber(item.aheadOfUpstream),
        behindUpstream: asOptionalNumber(item.behindUpstream),
        aheadOfDefault: asOptionalNumber(item.aheadOfDefault),
        behindDefault: asOptionalNumber(item.behindDefault),
        workflowSlug: asOptionalString(item.workflowSlug),
      });
    }
  }

  const tags: GitGraphTagInfo[] = [];
  if (Array.isArray(raw.tags)) {
    for (const item of raw.tags) {
      if (!isRecord(item)) continue;
      const name = asString(item.name);
      const sha = asString(item.sha);
      if (!name || !sha) continue;
      tags.push({ name, sha });
    }
  }

  const commits: GitGraphCommitNode[] = [];
  if (Array.isArray(raw.commits)) {
    for (const item of raw.commits) {
      if (!isRecord(item)) continue;
      const sha = asString(item.sha);
      if (!sha) continue;
      commits.push({
        sha,
        shortSha: asString(item.shortSha, sha.slice(0, 7)),
        parents: asStringArray(item.parents),
        subject: asString(item.subject),
        authorName: asString(item.authorName),
        timestamp: asString(item.timestamp),
        refs: asStringArray(item.refs),
        workflowSlug: asOptionalString(item.workflowSlug),
        files: parseFileChanges(item.files),
      });
    }
  }

  const workflows: GitGraphWorkflowItem[] = [];
  if (Array.isArray(raw.workflows)) {
    for (const item of raw.workflows) {
      if (!isRecord(item)) continue;
      const slug = asString(item.slug);
      if (!slug) continue;
      const rawStage = asString(item.stage, 'intake');
      const stage: GitGraphWorkflowStage = VALID_WORKFLOW_STAGES.has(rawStage)
        ? (rawStage as GitGraphWorkflowStage)
        : (WORKFLOW_STAGE_ALIASES[rawStage] ?? 'intake');
      const rawRisk = asOptionalString(item.riskTier);
      const riskTier = rawRisk && VALID_RISK_TIERS.has(rawRisk)
        ? (rawRisk as GitGraphRiskTier)
        : undefined;
      workflows.push({
        slug,
        title: asString(item.title, slug),
        stage,
        stageLabel: asString(item.stageLabel, stage),
        isActive: Boolean(item.isActive),
        riskTier,
        requester: asString(item.requester),
        updatedAt: asString(item.updatedAt),
        branch: asOptionalString(item.branch),
        baseRef: asOptionalString(item.baseRef),
        baseSha: asOptionalString(item.baseSha),
        targetBranch: asOptionalString(item.targetBranch),
        headSha: asOptionalString(item.headSha),
        commitSha: asOptionalString(item.commitSha),
        revertCommitSha: asOptionalString(item.revertCommitSha),
        spanCommitShas: asStringArray(item.spanCommitShas),
        dirtyFileCount: asOptionalNumber(item.dirtyFileCount),
        dirtyFiles: parseFileChanges(item.dirtyFiles),
        tasksDone: asOptionalNumber(item.tasksDone),
        tasksTotal: asOptionalNumber(item.tasksTotal),
        tasksChecklist: parseChecklist(item.tasksChecklist),
        coderLabel: asOptionalString(item.coderLabel),
        reviewerLabel: asOptionalString(item.reviewerLabel),
        reviewDocUrl: asOptionalString(item.reviewDocUrl),
        revisionRound: asOptionalNumber(item.revisionRound),
        mergeReadiness: parseMergeReadiness(item.mergeReadiness),
      });
    }
  }

  return {
    version: 1,
    project,
    defaultBranch: asString(raw.defaultBranch, 'main'),
    emptyRepo: Boolean(raw.emptyRepo),
    truncatedHistory: Boolean(raw.truncatedHistory),
    syncedAt: asString(raw.syncedAt),
    contentHash: asString(raw.contentHash),
    branches,
    tags,
    commits,
    workflows,
  };
}

/**
 * Extracts and validates a `GitGraphSnapshot` from a Feishu `SPECOVO_GIT_GRAPH_DATA_V1\n<json>`
 * code/text block payload.
 */
export function extractSnapshotFromBlockText(text: string): GitGraphSnapshot | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith(GIT_GRAPH_DATA_MARKER)) return null;
  const newlineIdx = trimmed.indexOf('\n');
  const jsonPart = newlineIdx >= 0
    ? trimmed.slice(newlineIdx + 1).trim()
    : trimmed.slice(GIT_GRAPH_DATA_MARKER.length).trim();
  if (!jsonPart) return null;
  try {
    const parsed: unknown = JSON.parse(jsonPart);
    return parseGitGraphSnapshot(parsed);
  } catch {
    return null;
  }
}

/**
 * Strictly allowlists `https:` and `http:` URLs for external Review Cloud Doc links,
 * rejecting `javascript:`, `data:`, `vbscript:`, `file:`, and malformed URLs.
 */
export function isSafeExternalUrl(rawUrl: string | undefined): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const candidate = rawUrl.trim();
  if (!candidate || /[\u0000-\u001F\u007F]/.test(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

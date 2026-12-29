import type {
  FilterMode,
  GitGraphBranchInfo,
  GitGraphCommitNode,
  GitGraphMergeStatus,
  GitGraphSnapshot,
  GitGraphTagInfo,
  GitGraphWorkflowItem,
  GitGraphWorkflowStage,
} from './types.js';

export type GraphRowKind = 'worktree' | 'capsule' | 'commit';

export type MatrixReadinessStatus = GitGraphMergeStatus | 'diverged' | 'behind';

export interface GraphRow {
  id: string;
  kind: GraphRowKind;
  lane: number;
  colorIndex: number;
  isTrunk: boolean;
  isVirtualTip?: boolean;
  isExpanded?: boolean;
  capsuleParentSlug?: string;
  capsuleMemberLast?: boolean;
  commit?: GitGraphCommitNode;
  workflow?: GitGraphWorkflowItem;
  constituentCommits?: GitGraphCommitNode[];
  branches: GitGraphBranchInfo[];
  tags: GitGraphTagInfo[];
  parentRowIds: string[];
  danglingParent?: boolean;
}

export type GraphEdgeKind = 'trunk' | 'branch' | 'merge' | 'worktree' | 'dashed';

export interface GraphEdge {
  id: string;
  fromRowId: string;
  toRowId: string;
  fromRow: number;
  fromLane: number;
  toRow: number;
  toLane: number;
  colorIndex: number;
  kind: GraphEdgeKind;
}

export interface GraphLayoutResult {
  rows: GraphRow[];
  edges: GraphEdge[];
  laneCount: number;
  lineageByRowId: Map<string, Set<string>>;
  rowIndexById: Map<string, number>;
  counts: {
    all: number;
    active: number;
    branches: number;
    workflows: number;
  };
}

export interface LayoutOptions {
  filterMode: FilterMode;
  searchQuery: string;
  expandedCapsules: ReadonlySet<string>;
}

export interface BoardGroups {
  needsDecision: GitGraphWorkflowItem[];
  active: GitGraphWorkflowItem[];
  history: GitGraphWorkflowItem[];
}

export interface MacroKpiSummary {
  needsAction: number;
  hasUrgentNeedsAction: boolean;
  active: number;
  merged: number;
  branches: number;
}

export interface BranchRemoteSyncInfo {
  remoteName: string;
  ahead: number;
  behind: number;
  synced: boolean;
}

export interface BranchMatrixRow {
  id: string;
  name: string;
  kind: 'workflow' | 'local' | 'remote';
  headSha: string;
  shortSha: string;
  isDefault: boolean;
  isCurrentHead: boolean;
  baseRef?: string;
  baseSha?: string;
  targetBranch?: string;
  aheadCount?: number;
  behindCount?: number;
  mergeStatus?: MatrixReadinessStatus;
  conflictFiles: string[];
  overlappingSlugs: string[];
  overlappingFiles: string[];
  dirtyFileCount?: number;
  updatedAt?: string;
  latestSubject?: string;
  upstream?: string;
  aheadOfUpstream?: number;
  behindUpstream?: number;
  aheadOfDefault?: number;
  behindDefault?: number;
  remoteSync?: BranchRemoteSyncInfo;
  workflow?: GitGraphWorkflowItem;
  branch?: GitGraphBranchInfo;
}

interface InternalNode {
  id: string;
  kind: GraphRowKind;
  commit?: GitGraphCommitNode;
  workflow?: GitGraphWorkflowItem;
  constituentCommits?: GitGraphCommitNode[];
  isVirtualTip?: boolean;
  isExpanded?: boolean;
  capsuleParentSlug?: string;
  capsuleMemberLast?: boolean;
  hideDuplicateRefs?: boolean;
  primarySha?: string;
  parentShas: string[];
  explicitParentRowIds?: string[];
  isTrunk: boolean;
  timestampMs: number;
}

const CLEAN_ACTIVE_LANE_PALETTE = [2, 6, 4] as const;

export function isNeedsDecisionStage(stage: GitGraphWorkflowStage): boolean {
  return stage === 'plan_review' || stage === 'outcome_review' || stage === 'blocked';
}

export function isHistoryStage(stage: GitGraphWorkflowStage): boolean {
  return (
    stage === 'merged' ||
    stage === 'finished' ||
    stage === 'abandoned' ||
    stage === 'reverted'
  );
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sortByUpdatedDesc(a: GitGraphWorkflowItem, b: GitGraphWorkflowItem): number {
  return parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
}

function workflowMatchesQuery(wf: GitGraphWorkflowItem, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const fields: string[] = [
    wf.slug,
    wf.title,
    wf.stage,
    wf.stageLabel,
    wf.requester,
    wf.branch ?? '',
    wf.baseRef ?? '',
    wf.targetBranch ?? '',
    wf.commitSha ?? '',
    wf.revertCommitSha ?? '',
    wf.headSha ?? '',
    wf.coderLabel ?? '',
    wf.reviewerLabel ?? '',
  ];
  if (wf.mergeReadiness) {
    fields.push(
      wf.mergeReadiness.targetBranch,
      wf.mergeReadiness.status,
      ...wf.mergeReadiness.conflictFiles,
      ...wf.mergeReadiness.overlappingFiles,
      ...wf.mergeReadiness.overlappingSlugs,
    );
  }
  return fields.some((value) => value.toLowerCase().includes(q));
}

/**
 * Groups workflows into Linear-grade Board sections (`Needs Decision`, `Active`, `History`),
 * respecting the current instant search query.
 */
export function groupWorkflowsForBoard(
  snapshot: GitGraphSnapshot,
  searchQuery: string,
): BoardGroups {
  const trimmed = searchQuery.trim();
  const needsDecision: GitGraphWorkflowItem[] = [];
  const active: GitGraphWorkflowItem[] = [];
  const history: GitGraphWorkflowItem[] = [];

  for (const wf of snapshot.workflows) {
    if (!workflowMatchesQuery(wf, trimmed)) continue;
    if (isHistoryStage(wf.stage)) {
      history.push(wf);
    } else if (isNeedsDecisionStage(wf.stage)) {
      needsDecision.push(wf);
    } else {
      active.push(wf);
    }
  }

  needsDecision.sort((a, b) => {
    const aUrgent = a.stage === 'blocked' || a.mergeReadiness?.status === 'conflict' ? 0 : 1;
    const bUrgent = b.stage === 'blocked' || b.mergeReadiness?.status === 'conflict' ? 0 : 1;
    return aUrgent !== bUrgent ? aUrgent - bUrgent : sortByUpdatedDesc(a, b);
  });
  active.sort(sortByUpdatedDesc);
  history.sort(sortByUpdatedDesc);

  return { needsDecision, active, history };
}

export interface DeduplicatedBranchesResult {
  branches: GitGraphBranchInfo[];
  remoteSyncByBranchName: Map<string, BranchRemoteSyncInfo>;
}

/**
 * Folds redundant remote tracking mirrors (`origin/<X>`) into their local counterpart `<X>`
 * so duplicate rows never inflate branch counts or clutter the Branches table.
 * Remote-only branches (`origin/<Y>` without a local `<Y>`) are preserved as standalone entries.
 */
export function deduplicateTrackingBranches(
  branches: readonly GitGraphBranchInfo[],
): DeduplicatedBranchesResult {
  const localByName = new Map<string, GitGraphBranchInfo>();
  const localByUpstream = new Map<string, GitGraphBranchInfo>();

  for (const branch of branches) {
    if (branch.kind !== 'remote') {
      localByName.set(branch.name, branch);
      if (branch.upstream) {
        localByUpstream.set(branch.upstream, branch);
      }
    }
  }

  const remoteSyncByBranchName = new Map<string, BranchRemoteSyncInfo>();
  const foldedRemoteNames = new Set<string>();

  for (const branch of branches) {
    if (branch.kind !== 'remote') continue;
    let counterpart = localByUpstream.get(branch.name);
    if (!counterpart && branch.name.startsWith('origin/')) {
      const bare = branch.name.slice('origin/'.length);
      counterpart = localByName.get(bare);
    }
    if (!counterpart) continue;

    foldedRemoteNames.add(branch.name);
    const hasUpstreamCounts =
      typeof counterpart.aheadOfUpstream === 'number' ||
      typeof counterpart.behindUpstream === 'number';
    const ahead = hasUpstreamCounts ? (counterpart.aheadOfUpstream ?? 0) : 0;
    const behind = hasUpstreamCounts ? (counterpart.behindUpstream ?? 0) : 0;
    const synced = hasUpstreamCounts
      ? ahead === 0 && behind === 0 && counterpart.headSha === branch.headSha
      : counterpart.headSha === branch.headSha;

    remoteSyncByBranchName.set(counterpart.name, {
      remoteName: branch.name,
      ahead,
      behind,
      synced,
    });
  }

  // Also capture upstream sync info when a local branch tracks an upstream not listed separately
  for (const branch of branches) {
    if (branch.kind === 'remote' || !branch.upstream) continue;
    if (remoteSyncByBranchName.has(branch.name)) continue;
    if (
      typeof branch.aheadOfUpstream === 'number' ||
      typeof branch.behindUpstream === 'number'
    ) {
      const ahead = branch.aheadOfUpstream ?? 0;
      const behind = branch.behindUpstream ?? 0;
      remoteSyncByBranchName.set(branch.name, {
        remoteName: branch.upstream,
        ahead,
        behind,
        synced: ahead === 0 && behind === 0,
      });
    }
  }

  return {
    branches: branches.filter((b) => !foldedRemoteNames.has(b.name)),
    remoteSyncByBranchName,
  };
}

/**
 * Computes the 4 top-bar macro KPI counters (`Needs Action`, `Active`, `Merged`, `Branches`),
 * using deduplicated branches so identical `origin/<X>` tracking mirrors never inflate counts.
 */
export function computeMacroKpiSummary(snapshot: GitGraphSnapshot): MacroKpiSummary {
  let needsAction = 0;
  let hasUrgentNeedsAction = false;
  let active = 0;
  let merged = 0;

  for (const wf of snapshot.workflows) {
    if (wf.stage === 'merged') {
      merged += 1;
    } else if (isHistoryStage(wf.stage)) {
      // Reverted / abandoned stay in History without inflating Active or Merged
    } else if (isNeedsDecisionStage(wf.stage)) {
      needsAction += 1;
      if (wf.stage === 'blocked' || wf.mergeReadiness?.status === 'conflict') {
        hasUrgentNeedsAction = true;
      }
    } else {
      active += 1;
    }
  }

  const { branches: dedupedBranches } = deduplicateTrackingBranches(snapshot.branches);
  const coveredBranchNames = new Set(dedupedBranches.map((b) => b.name));
  let unbranchedActiveWorkflows = 0;
  for (const wf of snapshot.workflows) {
    if (!wf.isActive || isHistoryStage(wf.stage)) continue;
    const wfBranch = wf.branch ?? `specovo/${wf.slug}`;
    if (!coveredBranchNames.has(wfBranch)) {
      unbranchedActiveWorkflows += 1;
    }
  }

  return {
    needsAction,
    hasUrgentNeedsAction,
    active,
    merged,
    branches: dedupedBranches.length + unbranchedActiveWorkflows,
  };
}

function pickFromPalette(key: string, palette: readonly number[]): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return palette[Math.abs(h) % palette.length]!;
}

/**
 * Semantic lane color palette index (`--lane-0` .. `--lane-7`):
 * - 0: Indigo — Default trunk
 * - 1: Emerald — Merged workflow capsules & merged span commits
 * - 2: Blue — Clean active worktree (primary)
 * - 3: Amber — Review-stage active worktree (`plan_review` / `outcome_review` / `accepting`)
 * - 4: Violet — Verifying / clean active worktree (secondary)
 * - 5: Rose — STRICTLY reserved for `conflict` or `blocked` active worktrees
 * - 6: Teal/Cyan — Non-workflow branches (`dev`, `origin/*`) & clean worktree (tertiary)
 * - 7: Slate — Reverted / abandoned workflow spans
 */
function resolveSemanticLaneColor(row: GraphRow): number {
  if (row.isTrunk) return 0;

  const wf = row.workflow;
  if (wf) {
    if (wf.stage === 'blocked' || wf.mergeReadiness?.status === 'conflict') {
      return 5;
    }
    if (wf.stage === 'merged') {
      return 1;
    }
    if (wf.stage === 'finished') {
      return 6;
    }
    if (wf.stage === 'reverted' || wf.stage === 'abandoned') {
      return 7;
    }
    if (wf.stage === 'plan_review' || wf.stage === 'outcome_review') {
      return 3;
    }
    if (wf.stage === 'verifying') {
      return 4;
    }
    return pickFromPalette(wf.slug, CLEAN_ACTIVE_LANE_PALETTE);
  }

  // Non-workflow branches (e.g. `dev`, `origin/*`) use calm teal/cyan
  return 6;
}

export function deriveBranchDivergenceStatus(
  ahead: number | undefined,
  behind: number | undefined,
): MatrixReadinessStatus | undefined {
  if (typeof ahead !== 'number' && typeof behind !== 'number') return undefined;
  const a = ahead ?? 0;
  const b = behind ?? 0;
  if (a === 0 && b === 0) return 'up_to_date';
  if (a > 0 && b === 0) return 'fast_forward';
  if (a > 0 && b > 0) return 'diverged';
  return 'behind';
}

function computeTrunkShas(
  snapshot: GitGraphSnapshot,
  commitBySha: Map<string, GitGraphCommitNode>,
): Set<string> {
  const trunk = new Set<string>();
  const defaultBranch =
    snapshot.branches.find((b) => b.isDefault) ??
    snapshot.branches.find((b) => b.name === snapshot.defaultBranch) ??
    snapshot.branches.find((b) => b.kind === 'local');

  let cursor = defaultBranch?.headSha;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const commit = commitBySha.get(cursor);
    if (!commit) break;
    trunk.add(cursor);
    cursor = commit.parents[0];
  }
  return trunk;
}

function matchesSearchQuery(
  query: string,
  row: GraphRow,
): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const haystacks: string[] = [];

  if (row.commit) {
    haystacks.push(
      row.commit.sha,
      row.commit.shortSha,
      row.commit.subject,
      row.commit.authorName,
      ...row.commit.refs,
    );
    if (row.commit.workflowSlug) haystacks.push(row.commit.workflowSlug);
    if (row.commit.files) {
      for (const f of row.commit.files) haystacks.push(f.path);
    }
  }
  if (row.workflow) {
    haystacks.push(
      row.workflow.slug,
      row.workflow.title,
      row.workflow.stage,
      row.workflow.stageLabel,
      row.workflow.requester,
    );
    if (row.workflow.branch) haystacks.push(row.workflow.branch);
    if (row.workflow.baseRef) haystacks.push(row.workflow.baseRef);
    if (row.workflow.targetBranch) haystacks.push(row.workflow.targetBranch);
    if (row.workflow.dirtyFiles) {
      for (const f of row.workflow.dirtyFiles) haystacks.push(f.path);
    }
    if (row.workflow.mergeReadiness) {
      haystacks.push(
        row.workflow.mergeReadiness.targetBranch,
        row.workflow.mergeReadiness.status,
        ...row.workflow.mergeReadiness.conflictFiles,
        ...row.workflow.mergeReadiness.overlappingFiles,
        ...row.workflow.mergeReadiness.overlappingSlugs,
      );
    }
  }
  if (row.constituentCommits) {
    for (const c of row.constituentCommits) {
      haystacks.push(c.sha, c.shortSha, c.subject, c.authorName);
      if (c.files) {
        for (const f of c.files) haystacks.push(f.path);
      }
    }
  }
  for (const b of row.branches) haystacks.push(b.name);
  for (const t of row.tags) haystacks.push(t.name);

  return haystacks.some((h) => h.toLowerCase().includes(q));
}

/**
 * Computes the deterministic multi-lane macro topological Git DAG layout:
 * - Lane 0 reserved for the default branch first-parent trunk
 * - 1 clean macro branch node per active workflow (tucking intermediate AI micro-commits
 *   inside the node by default so the branch connects directly to its fork base commit)
 * - 1 clean macro workflow capsule per merged/reverted `[baseSha .. commitSha]` workflow
 *   on trunk (expandable in-place to inspect constituent commits)
 * - Non-workflow branch tips (`main`, `dev`, `origin/*`, tags) remain clean anchor nodes
 */
export function computeGraphLayout(
  snapshot: GitGraphSnapshot,
  options: LayoutOptions,
): GraphLayoutResult {
  const commitBySha = new Map<string, GitGraphCommitNode>();
  const commitOrderIndex = new Map<string, number>();
  snapshot.commits.forEach((c, idx) => {
    commitBySha.set(c.sha, c);
    commitOrderIndex.set(c.sha, idx);
  });

  const branchesBySha = new Map<string, GitGraphBranchInfo[]>();
  for (const branch of snapshot.branches) {
    const list = branchesBySha.get(branch.headSha) ?? [];
    list.push(branch);
    branchesBySha.set(branch.headSha, list);
  }

  const tagsBySha = new Map<string, GitGraphTagInfo[]>();
  for (const tag of snapshot.tags) {
    const list = tagsBySha.get(tag.sha) ?? [];
    list.push(tag);
    tagsBySha.set(tag.sha, list);
  }

  const trunkShas = computeTrunkShas(snapshot, commitBySha);

  const activeWorkflows = snapshot.workflows.filter(
    (w) => w.isActive && !isHistoryStage(w.stage),
  );
  const activeWorktreeByHeadSha = new Map<string, GitGraphWorkflowItem>();
  const activeBaseShas = new Set<string>();
  for (const wf of activeWorkflows) {
    if (wf.baseSha) activeBaseShas.add(wf.baseSha);
    if (wf.headSha && wf.headSha !== wf.baseSha && !activeWorktreeByHeadSha.has(wf.headSha)) {
      activeWorktreeByHeadSha.set(wf.headSha, wf);
    }
  }

  // External branch tips (non-workflow branches) that should never be hidden inside a capsule
  const protectedExternalTipShas = new Set<string>();
  for (const branch of snapshot.branches) {
    if (branch.kind !== 'workflow') {
      protectedExternalTipShas.add(branch.headSha);
    }
  }

  // Track which commits are referenced as parents by commits outside a candidate span
  const childrenBySha = new Map<string, string[]>();
  for (const commit of snapshot.commits) {
    for (const p of commit.parents) {
      const list = childrenBySha.get(p) ?? [];
      list.push(commit.sha);
      childrenBySha.set(p, list);
    }
  }

  // Collapse intermediate AI coding micro-commits inside active workflow macro nodes
  const activeMacroByHeadSha = new Map<string, {
    workflow: GitGraphWorkflowItem;
    headSha: string;
    memberShas: Set<string>;
    constituentCommits: GitGraphCommitNode[];
    externalParents: string[];
  }>();
  const collapsedActiveMemberShaToHead = new Map<string, string>();

  for (const wf of activeWorkflows) {
    if (!wf.headSha || wf.headSha === wf.baseSha || !commitBySha.has(wf.headSha)) continue;
    if (activeWorktreeByHeadSha.get(wf.headSha)?.slug !== wf.slug) continue;

    const candidateSet = new Set<string>([wf.headSha]);
    for (const sha of wf.spanCommitShas) {
      if (commitBySha.has(sha) && sha !== wf.baseSha) {
        candidateSet.add(sha);
      }
    }
    const validSpanShas = Array.from(candidateSet).sort(
      (a, b) => (commitOrderIndex.get(a) ?? 0) - (commitOrderIndex.get(b) ?? 0),
    );

    const collapsibleMembers = new Set<string>([wf.headSha]);
    for (const sha of validSpanShas) {
      if (sha === wf.headSha) continue;
      const hasExternalChild = (childrenBySha.get(sha) ?? []).some((ch) => !candidateSet.has(ch));
      if (
        protectedExternalTipShas.has(sha) ||
        activeBaseShas.has(sha) ||
        hasExternalChild ||
        trunkShas.has(sha) ||
        collapsedActiveMemberShaToHead.has(sha)
      ) {
        continue;
      }
      collapsibleMembers.add(sha);
    }

    const constituentCommits = validSpanShas
      .filter((sha) => collapsibleMembers.has(sha))
      .map((sha) => commitBySha.get(sha)!)
      .filter(Boolean);

    const externalParentSet = new Set<string>();
    const externalParents: string[] = [];
    for (const c of constituentCommits) {
      for (const p of c.parents) {
        if (!collapsibleMembers.has(p) && !externalParentSet.has(p)) {
          externalParentSet.add(p);
          externalParents.push(p);
        }
      }
    }
    if (externalParents.length === 0 && wf.baseSha && commitBySha.has(wf.baseSha)) {
      externalParents.push(wf.baseSha);
    }

    activeMacroByHeadSha.set(wf.headSha, {
      workflow: wf,
      headSha: wf.headSha,
      memberShas: collapsibleMembers,
      constituentCommits,
      externalParents,
    });
    for (const sha of collapsibleMembers) {
      if (sha !== wf.headSha) {
        collapsedActiveMemberShaToHead.set(sha, wf.headSha);
      }
    }
  }

  // Build macro workflow capsules for terminal (merged/reverted) workflows
  const capsuleByHeadSha = new Map<string, {
    workflow: GitGraphWorkflowItem;
    headSha: string;
    memberShas: Set<string>;
    constituentCommits: GitGraphCommitNode[];
    externalParents: string[];
  }>();
  const collapsedMemberShaToCapsuleHead = new Map<string, string>();

  for (const wf of snapshot.workflows) {
    if (wf.isActive) continue;
    if (wf.stage !== 'merged' && wf.stage !== 'reverted') continue;

    const rawSpan = [...wf.spanCommitShas];
    if (wf.revertCommitSha && !rawSpan.includes(wf.revertCommitSha)) {
      rawSpan.unshift(wf.revertCommitSha);
    }
    if (wf.commitSha && !rawSpan.includes(wf.commitSha)) {
      rawSpan.push(wf.commitSha);
    }
    const validSpanShas = rawSpan.filter((sha) => commitBySha.has(sha));
    if (validSpanShas.length === 0) continue;

    validSpanShas.sort(
      (a, b) => (commitOrderIndex.get(a) ?? 0) - (commitOrderIndex.get(b) ?? 0),
    );
    const headSha = validSpanShas[0]!;
    if (capsuleByHeadSha.has(headSha) || collapsedMemberShaToCapsuleHead.has(headSha)) continue;

    const spanSet = new Set(validSpanShas);
    const collapsibleMembers = new Set<string>([headSha]);

    for (let i = 1; i < validSpanShas.length; i += 1) {
      const sha = validSpanShas[i]!;
      const hasExternalChild = (childrenBySha.get(sha) ?? []).some((ch) => !spanSet.has(ch));
      if (
        protectedExternalTipShas.has(sha) ||
        activeBaseShas.has(sha) ||
        hasExternalChild ||
        collapsedMemberShaToCapsuleHead.has(sha)
      ) {
        continue;
      }
      collapsibleMembers.add(sha);
    }

    const constituentCommits = validSpanShas
      .filter((sha) => collapsibleMembers.has(sha))
      .map((sha) => commitBySha.get(sha)!)
      .filter(Boolean);

    const externalParentSet = new Set<string>();
    const externalParents: string[] = [];
    for (const c of constituentCommits) {
      for (const p of c.parents) {
        if (!collapsibleMembers.has(p) && !externalParentSet.has(p)) {
          externalParentSet.add(p);
          externalParents.push(p);
        }
      }
    }

    capsuleByHeadSha.set(headSha, {
      workflow: wf,
      headSha,
      memberShas: collapsibleMembers,
      constituentCommits,
      externalParents,
    });
    for (const sha of collapsibleMembers) {
      if (sha !== headSha) {
        collapsedMemberShaToCapsuleHead.set(sha, headSha);
      }
    }
  }

  // Construct ordered internal nodes
  const nodes: InternalNode[] = [];
  const rowIdBySha = new Map<string, string>();
  const attachedWorktreeSlugs = new Set<string>();

  // 1. Virtual tip rows for active workflows without a unique head commit ahead of baseSha
  for (const wf of activeWorkflows) {
    const hasUniqueCommitTip =
      Boolean(wf.headSha) &&
      wf.headSha !== wf.baseSha &&
      commitBySha.has(wf.headSha!) &&
      activeWorktreeByHeadSha.get(wf.headSha!)?.slug === wf.slug;

    if (!hasUniqueCommitTip) {
      attachedWorktreeSlugs.add(wf.slug);
      const anchorSha = wf.headSha && commitBySha.has(wf.headSha)
        ? wf.headSha
        : wf.baseSha && commitBySha.has(wf.baseSha)
          ? wf.baseSha
          : undefined;
      nodes.push({
        id: `worktree:${wf.slug}`,
        kind: 'worktree',
        workflow: wf,
        isVirtualTip: true,
        parentShas: anchorSha ? [anchorSha] : [],
        isTrunk: false,
        timestampMs: parseTimestampMs(wf.updatedAt),
      });
    }
  }

  // 2. Walk topological commits in order
  for (const commit of snapshot.commits) {
    if (
      collapsedMemberShaToCapsuleHead.has(commit.sha) ||
      collapsedActiveMemberShaToHead.has(commit.sha)
    ) {
      continue;
    }

    const capsule = capsuleByHeadSha.get(commit.sha);
    if (capsule) {
      const isExpanded =
        capsule.constituentCommits.length >= 1 &&
        options.expandedCapsules.has(capsule.workflow.slug);
      const capsuleId = `capsule:${capsule.workflow.slug}`;
      const isTrunk = capsule.constituentCommits.some((c) => trunkShas.has(c.sha));
      rowIdBySha.set(commit.sha, capsuleId);

      if (!isExpanded) {
        for (const memberSha of capsule.memberShas) {
          rowIdBySha.set(memberSha, capsuleId);
        }
        nodes.push({
          id: capsuleId,
          kind: 'capsule',
          commit,
          workflow: capsule.workflow,
          constituentCommits: capsule.constituentCommits,
          isExpanded: false,
          primarySha: commit.sha,
          parentShas: capsule.externalParents,
          isTrunk,
          timestampMs: parseTimestampMs(commit.timestamp),
        });
      } else {
        const firstChildId = `commit:${commit.sha}`;
        nodes.push({
          id: capsuleId,
          kind: 'capsule',
          commit,
          workflow: capsule.workflow,
          constituentCommits: capsule.constituentCommits,
          isExpanded: true,
          primarySha: commit.sha,
          parentShas: [],
          explicitParentRowIds: [firstChildId],
          isTrunk,
          timestampMs: parseTimestampMs(commit.timestamp),
        });
        const expandedMembers = capsule.constituentCommits;
        expandedMembers.forEach((member, memberIdx) => {
          const memberId = `commit:${member.sha}`;
          if (member.sha !== commit.sha) {
            rowIdBySha.set(member.sha, memberId);
          }
          nodes.push({
            id: memberId,
            kind: 'commit',
            commit: member,
            workflow: capsule.workflow,
            capsuleParentSlug: capsule.workflow.slug,
            capsuleMemberLast: memberIdx === expandedMembers.length - 1,
            hideDuplicateRefs: member.sha === commit.sha,
            primarySha: member.sha,
            parentShas: member.parents,
            isTrunk: trunkShas.has(member.sha),
            timestampMs: parseTimestampMs(member.timestamp),
          });
        });
      }
      continue;
    }

    const activeMacro = activeMacroByHeadSha.get(commit.sha);
    if (activeMacro && !attachedWorktreeSlugs.has(activeMacro.workflow.slug)) {
      const wf = activeMacro.workflow;
      attachedWorktreeSlugs.add(wf.slug);
      const id = `worktree:${wf.slug}`;
      const isExpanded =
        activeMacro.constituentCommits.length > 1 &&
        options.expandedCapsules.has(wf.slug);
      rowIdBySha.set(commit.sha, id);

      if (!isExpanded) {
        for (const memberSha of activeMacro.memberShas) {
          rowIdBySha.set(memberSha, id);
        }
        nodes.push({
          id,
          kind: 'worktree',
          commit,
          workflow: wf,
          constituentCommits: activeMacro.constituentCommits,
          isVirtualTip: false,
          isExpanded: false,
          primarySha: commit.sha,
          parentShas: activeMacro.externalParents,
          isTrunk: false,
          timestampMs: parseTimestampMs(commit.timestamp),
        });
      } else {
        const firstChildId = `commit:${commit.sha}`;
        nodes.push({
          id,
          kind: 'worktree',
          commit,
          workflow: wf,
          constituentCommits: activeMacro.constituentCommits,
          isVirtualTip: false,
          isExpanded: true,
          primarySha: commit.sha,
          parentShas: [],
          explicitParentRowIds: [firstChildId],
          isTrunk: false,
          timestampMs: parseTimestampMs(commit.timestamp),
        });
        const expandedMembers = activeMacro.constituentCommits;
        expandedMembers.forEach((member, memberIdx) => {
          const memberId = `commit:${member.sha}`;
          if (member.sha !== commit.sha) {
            rowIdBySha.set(member.sha, memberId);
          }
          nodes.push({
            id: memberId,
            kind: 'commit',
            commit: member,
            workflow: wf,
            capsuleParentSlug: wf.slug,
            capsuleMemberLast: memberIdx === expandedMembers.length - 1,
            hideDuplicateRefs: member.sha === commit.sha,
            primarySha: member.sha,
            parentShas: member.parents,
            isTrunk: false,
            timestampMs: parseTimestampMs(member.timestamp),
          });
        });
      }
      continue;
    }

    const id = `commit:${commit.sha}`;
    rowIdBySha.set(commit.sha, id);
    const linkedWf = commit.workflowSlug
      ? snapshot.workflows.find((w) => w.slug === commit.workflowSlug)
      : undefined;
    nodes.push({
      id,
      kind: 'commit',
      commit,
      workflow: linkedWf,
      primarySha: commit.sha,
      parentShas: commit.parents,
      isTrunk: trunkShas.has(commit.sha),
      timestampMs: parseTimestampMs(commit.timestamp),
    });
  }

  // Build parent row IDs for every node
  const nodeParentRowIds = new Map<string, string[]>();
  const nodeDanglingParent = new Map<string, boolean>();
  for (const node of nodes) {
    if (node.explicitParentRowIds) {
      nodeParentRowIds.set(node.id, [...node.explicitParentRowIds]);
      nodeDanglingParent.set(node.id, false);
      continue;
    }
    const parents: string[] = [];
    let dangling = false;
    for (const pSha of node.parentShas) {
      const targetId = rowIdBySha.get(pSha);
      if (targetId && targetId !== node.id) {
        if (!parents.includes(targetId)) parents.push(targetId);
      } else if (!targetId) {
        dangling = true;
      }
    }
    nodeParentRowIds.set(node.id, parents);
    nodeDanglingParent.set(node.id, dangling);
  }

  const rawRows: GraphRow[] = nodes.map((node) => {
    const sha = node.primarySha;
    return {
      id: node.id,
      kind: node.kind,
      lane: 0,
      colorIndex: 0,
      isTrunk: node.isTrunk,
      isVirtualTip: node.isVirtualTip,
      isExpanded: node.isExpanded,
      capsuleParentSlug: node.capsuleParentSlug,
      capsuleMemberLast: node.capsuleMemberLast,
      commit: node.commit,
      workflow: node.workflow,
      constituentCommits: node.constituentCommits,
      branches: sha && !node.hideDuplicateRefs ? (branchesBySha.get(sha) ?? []) : [],
      tags: sha && !node.hideDuplicateRefs ? (tagsBySha.get(sha) ?? []) : [],
      parentRowIds: nodeParentRowIds.get(node.id) ?? [],
      danglingParent: nodeDanglingParent.get(node.id) ?? false,
    };
  });

  const activeCount = activeWorkflows.length;
  const branchCount = deduplicateTrackingBranches(snapshot.branches).branches.length;
  const workflowCount = snapshot.workflows.length;

  let filteredRows = rawRows;
  if (options.filterMode === 'active') {
    const activeSlugs = new Set(activeWorkflows.map((w) => w.slug));
    const activeAnchorRowIds = new Set<string>();
    for (const wf of activeWorkflows) {
      if (wf.baseSha) {
        const baseRowId = rowIdBySha.get(wf.baseSha);
        if (baseRowId) activeAnchorRowIds.add(baseRowId);
      }
    }
    filteredRows = rawRows.filter(
      (r) =>
        r.kind === 'worktree' ||
        (r.commit?.workflowSlug && activeSlugs.has(r.commit.workflowSlug)) ||
        activeAnchorRowIds.has(r.id),
    );
  } else if (options.filterMode === 'branches') {
    filteredRows = rawRows.filter(
      (r) => r.kind === 'worktree' || r.branches.length > 0 || r.tags.length > 0,
    );
  } else if (options.filterMode === 'workflows') {
    filteredRows = rawRows.filter(
      (r) => r.kind === 'worktree' || r.kind === 'capsule' || Boolean(r.workflow),
    );
  }

  const trimmedQuery = options.searchQuery.trim();
  if (trimmedQuery.length > 0) {
    filteredRows = filteredRows.filter((row) => matchesSearchQuery(trimmedQuery, row));
  }

  const visibleRowIds = new Set(filteredRows.map((r) => r.id));
  for (const row of filteredRows) {
    row.parentRowIds = row.parentRowIds.filter((pid) => visibleRowIds.has(pid));
  }

  // Deterministic multi-lane assignment (Lane 0 = trunk; parallel lanes 1..L = branches/worktrees)
  const activeLanes: (string | null)[] = [null];
  const laneColorBySlot: number[] = [0];
  let maxLane = 0;

  const findFreeLane = (startFrom: number): number => {
    for (let i = startFrom; i < activeLanes.length; i += 1) {
      if (activeLanes[i] === null) return i;
    }
    activeLanes.push(null);
    laneColorBySlot.push(0);
    return activeLanes.length - 1;
  };

  const rowIndexById = new Map<string, number>();
  filteredRows.forEach((row, idx) => rowIndexById.set(row.id, idx));

  const rowById = new Map<string, GraphRow>();
  for (const row of filteredRows) rowById.set(row.id, row);

  for (const row of filteredRows) {
    let assignedLane: number;
    let colorIndex: number;

    if (row.isTrunk) {
      assignedLane = 0;
      colorIndex = 0;
      for (let i = 1; i < activeLanes.length; i += 1) {
        if (activeLanes[i] === row.id) {
          activeLanes[i] = null;
        }
      }
    } else {
      const matchingLanes: number[] = [];
      for (let i = 1; i < activeLanes.length; i += 1) {
        if (activeLanes[i] === row.id) matchingLanes.push(i);
      }

      if (matchingLanes.length > 0) {
        assignedLane = matchingLanes[0]!;
        colorIndex = resolveSemanticLaneColor(row);
        laneColorBySlot[assignedLane] = colorIndex;
        for (let k = 1; k < matchingLanes.length; k += 1) {
          activeLanes[matchingLanes[k]!] = null;
        }
      } else {
        assignedLane = findFreeLane(1);
        colorIndex = resolveSemanticLaneColor(row);
        laneColorBySlot[assignedLane] = colorIndex;
      }
    }

    row.lane = assignedLane;
    row.colorIndex = colorIndex;
    if (assignedLane > maxLane) maxLane = assignedLane;

    const firstParentId = row.parentRowIds[0];
    if (assignedLane === 0) {
      activeLanes[0] = firstParentId ?? null;
    } else if (firstParentId) {
      const parentRow = rowById.get(firstParentId);
      if (parentRow) {
        const alreadyTrackedOnSideLane =
          !parentRow.isTrunk &&
          activeLanes.some((id, idx) => idx > 0 && idx !== assignedLane && id === firstParentId);
        activeLanes[assignedLane] = alreadyTrackedOnSideLane ? null : firstParentId;
      } else {
        activeLanes[assignedLane] = null;
      }
    } else {
      activeLanes[assignedLane] = null;
    }

    for (let pIdx = 1; pIdx < row.parentRowIds.length; pIdx += 1) {
      const secondaryParentId = row.parentRowIds[pIdx]!;
      const secondaryRow = rowById.get(secondaryParentId);
      if (!secondaryRow || secondaryRow.isTrunk) continue;
      const alreadyTracked = activeLanes.includes(secondaryParentId);
      if (!alreadyTracked) {
        const slot = findFreeLane(1);
        activeLanes[slot] = secondaryParentId;
        laneColorBySlot[slot] = resolveSemanticLaneColor(secondaryRow);
        if (slot > maxLane) maxLane = slot;
      }
    }
  }

  const edges: GraphEdge[] = [];
  for (let i = 0; i < filteredRows.length; i += 1) {
    const row = filteredRows[i]!;
    row.parentRowIds.forEach((parentId, pIdx) => {
      const toRowIdx = rowIndexById.get(parentId);
      if (toRowIdx === undefined) return;
      const targetRow = filteredRows[toRowIdx]!;

      let kind: GraphEdgeKind;
      if (row.isVirtualTip) {
        kind = 'dashed';
      } else if (row.kind === 'worktree') {
        kind = 'worktree';
      } else if (pIdx > 0) {
        kind = 'merge';
      } else if (row.lane === 0 && targetRow.lane === 0) {
        kind = 'trunk';
      } else {
        kind = 'branch';
      }

      const edgeColor =
        row.lane !== 0
          ? row.colorIndex
          : targetRow.lane !== 0
            ? targetRow.colorIndex
            : 0;

      edges.push({
        id: `${row.id}->${parentId}`,
        fromRowId: row.id,
        toRowId: parentId,
        fromRow: i,
        fromLane: row.lane,
        toRow: toRowIdx,
        toLane: targetRow.lane,
        colorIndex: edgeColor,
        kind,
      });
    });
  }

  const lineageByRowId = new Map<string, Set<string>>();
  for (const row of filteredRows) {
    const lineage = new Set<string>([row.id]);
    const queue: string[] = [row.id];
    let steps = 0;

    while (queue.length > 0 && steps < 40) {
      steps += 1;
      const currentId = queue.shift()!;
      const current = rowById.get(currentId);
      if (!current) continue;
      for (const pid of current.parentRowIds) {
        if (lineage.has(pid)) continue;
        lineage.add(pid);
        const parentRow = rowById.get(pid);
        if (parentRow && (row.isTrunk || !parentRow.isTrunk)) {
          queue.push(pid);
        }
      }
    }

    if (row.workflow?.slug) {
      for (const other of filteredRows) {
        if (other.workflow?.slug === row.workflow.slug || other.capsuleParentSlug === row.workflow.slug) {
          lineage.add(other.id);
        }
      }
    }

    lineageByRowId.set(row.id, lineage);
  }

  return {
    rows: filteredRows,
    edges,
    laneCount: Math.max(1, maxLane + 1),
    lineageByRowId,
    rowIndexById,
    counts: {
      all: rawRows.length,
      active: activeCount,
      branches: branchCount,
      workflows: workflowCount,
    },
  };
}

/**
 * Builds the scannable comparison matrix for the `Branches` view,
 * listing active workflow branches first, then default/local branches, then remote branches.
 */
export function buildBranchMatrix(
  snapshot: GitGraphSnapshot,
  searchQuery: string,
): BranchMatrixRow[] {
  const commitBySha = new Map<string, GitGraphCommitNode>();
  for (const c of snapshot.commits) commitBySha.set(c.sha, c);

  const workflowByBranch = new Map<string, GitGraphWorkflowItem>();
  const workflowBySlug = new Map<string, GitGraphWorkflowItem>();
  for (const wf of snapshot.workflows) {
    workflowBySlug.set(wf.slug, wf);
    if (wf.branch) workflowByBranch.set(wf.branch, wf);
  }

  const rows: BranchMatrixRow[] = [];
  const coveredBranchNames = new Set<string>();

  for (const wf of snapshot.workflows) {
    if (!wf.isActive || isHistoryStage(wf.stage)) continue;
    const branchObj = wf.branch
      ? snapshot.branches.find((b) => b.name === wf.branch)
      : undefined;
    if (branchObj) coveredBranchNames.add(branchObj.name);
    const headSha = wf.headSha ?? branchObj?.headSha ?? wf.baseSha ?? '';
    const commit = headSha ? commitBySha.get(headSha) : undefined;
    rows.push({
      id: `matrix:wf:${wf.slug}`,
      name: wf.branch ?? `specovo/${wf.slug}`,
      kind: 'workflow',
      headSha,
      shortSha: commit?.shortSha ?? headSha.slice(0, 7),
      isDefault: false,
      isCurrentHead: Boolean(branchObj?.isCurrentHead),
      baseRef: wf.baseRef,
      baseSha: wf.baseSha,
      targetBranch: wf.mergeReadiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snapshot.defaultBranch,
      aheadCount: wf.mergeReadiness?.aheadCount,
      behindCount: wf.mergeReadiness?.behindCount,
      mergeStatus: wf.mergeReadiness?.status ?? 'unknown',
      conflictFiles: wf.mergeReadiness?.conflictFiles ?? [],
      overlappingSlugs: wf.mergeReadiness?.overlappingSlugs ?? [],
      overlappingFiles: wf.mergeReadiness?.overlappingFiles ?? [],
      dirtyFileCount: wf.dirtyFileCount,
      updatedAt: wf.updatedAt,
      latestSubject: commit?.subject ?? wf.title,
      workflow: wf,
      branch: branchObj,
    });
  }

  const { branches: dedupedBranches, remoteSyncByBranchName } = deduplicateTrackingBranches(
    snapshot.branches,
  );

  const sortedBranches = [...dedupedBranches]
    .filter((b) => !coveredBranchNames.has(b.name))
    .sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      const order: Record<string, number> = { local: 0, workflow: 1, remote: 2 };
      const diff = (order[a.kind] ?? 3) - (order[b.kind] ?? 3);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

  for (const branch of sortedBranches) {
    const commit = commitBySha.get(branch.headSha);
    const wf =
      (branch.workflowSlug ? workflowBySlug.get(branch.workflowSlug) : undefined) ??
      workflowByBranch.get(branch.name);
    const remoteSync = remoteSyncByBranchName.get(branch.name);

    const hasDefaultDivergence =
      !branch.isDefault &&
      (typeof branch.aheadOfDefault === 'number' || typeof branch.behindDefault === 'number');

    const aheadCount = branch.isDefault
      ? (remoteSync?.ahead ?? branch.aheadOfUpstream)
      : hasDefaultDivergence
        ? branch.aheadOfDefault
        : branch.aheadOfUpstream;
    const behindCount = branch.isDefault
      ? (remoteSync?.behind ?? branch.behindUpstream)
      : hasDefaultDivergence
        ? branch.behindDefault
        : branch.behindUpstream;

    const derivedStatus = deriveBranchDivergenceStatus(aheadCount, behindCount);
    const mergeStatus: MatrixReadinessStatus | undefined = branch.isDefault
      ? (remoteSync?.synced ? 'up_to_date' : derivedStatus)
      : wf?.mergeReadiness?.status ?? derivedStatus;

    const targetBranch = branch.isDefault
      ? (remoteSync?.remoteName ?? branch.upstream)
      : hasDefaultDivergence
        ? snapshot.defaultBranch
        : branch.kind === 'remote'
          ? snapshot.defaultBranch
          : branch.upstream ?? snapshot.defaultBranch;

    rows.push({
      id: `matrix:br:${branch.name}`,
      name: branch.name,
      kind: branch.kind,
      headSha: branch.headSha,
      shortSha: commit?.shortSha ?? branch.headSha.slice(0, 7),
      isDefault: branch.isDefault,
      isCurrentHead: branch.isCurrentHead,
      baseRef: wf?.baseRef,
      baseSha: wf?.baseSha,
      targetBranch,
      aheadCount,
      behindCount,
      mergeStatus,
      conflictFiles: wf?.mergeReadiness?.conflictFiles ?? [],
      overlappingSlugs: wf?.mergeReadiness?.overlappingSlugs ?? [],
      overlappingFiles: wf?.mergeReadiness?.overlappingFiles ?? [],
      dirtyFileCount: wf?.dirtyFileCount,
      updatedAt: commit?.timestamp ?? wf?.updatedAt,
      latestSubject: commit?.subject,
      upstream: remoteSync?.remoteName ?? branch.upstream,
      aheadOfUpstream: remoteSync?.ahead ?? branch.aheadOfUpstream,
      behindUpstream: remoteSync?.behind ?? branch.behindUpstream,
      aheadOfDefault: branch.aheadOfDefault,
      behindDefault: branch.behindDefault,
      remoteSync,
      workflow: wf,
      branch,
    });
  }

  const q = searchQuery.trim().toLowerCase();
  if (!q) return rows;

  return rows.filter((r) => {
    const haystacks = [
      r.name,
      r.kind,
      r.headSha,
      r.shortSha,
      r.baseRef ?? '',
      r.targetBranch ?? '',
      r.latestSubject ?? '',
      r.workflow?.slug ?? '',
      r.workflow?.title ?? '',
      r.workflow?.stageLabel ?? '',
      ...r.conflictFiles,
      ...r.overlappingFiles,
      ...r.overlappingSlugs,
    ];
    return haystacks.some((h) => h.toLowerCase().includes(q));
  });
}

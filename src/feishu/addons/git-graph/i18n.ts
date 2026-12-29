import type { MatrixReadinessStatus } from './layout.js';
import type {
  GitGraphBranchInfo,
  GitGraphCommitNode,
  GitGraphWorkflowItem,
  GitGraphWorkflowStage,
  UiLocale,
} from './types.js';

export type SelectedItem =
  | { kind: 'workflow'; slug: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'branch'; name: string };

export interface CopyStrings {
  synced: string;
  kpiNeedsAction: string;
  kpiActive: string;
  kpiMerged: string;
  kpiJumpNeedsAction: string;
  kpiJumpActive: string;
  kpiJumpMerged: string;
  tabTopology: string;
  tabBoard: string;
  tabBranches: string;
  searchLabel: string;
  searchPlaceholder: string;
  clearSearch: string;
  dagHeading: string;
  boardNeedsDecision: string;
  boardActive: string;
  boardHistory: string;
  boardActiveEmpty: string;
  boardHistoryEmpty: string;
  commitsCount: (n: number) => string;
  dirtyFiles: (n: number) => string;
  fastForward: string;
  fastForwardShort: string;
  cleanMerge: string;
  upToDate: string;
  syncedStatus: string;
  diverged: string;
  behind: string;
  noCommitsYet: string;
  noCommitsYetShort: string;
  waitingForImplCommits: (base: string) => string;
  behindTargetBy: (target: string, n: number) => string;
  aheadSummary: (n: number) => string;
  behindSummary: (n: number) => string;
  conflictFiles: (n: number) => string;
  conflictShort: (n: number) => string;
  statusUnknown: string;
  overlapWith: (slugs: string[]) => string;
  vsDefaultBranch: (branch: string) => string;
  vsUpstreamLabel: string;
  defaultBranchLabel: string;
  defaultBadge: string;
  originSyncedBadge: string;
  remoteOnly: string;
  vsOriginSync: (ahead: number, behind: number) => string;
  mergedIntoTitle: (target: string) => string;
  syncedWithRemoteTitle: (remote: string) => string;
  emptyRepoTitle: string;
  emptyRepoBody: string;
  waitingHostTitle: string;
  waitingHostBody: string;
  emptyFilterTitle: string;
  emptyFilterBody: string;
  truncatedHistoryNotice: string;
  matrixCaption: string;
  colBranch: string;
  colTargetBase: string;
  colStatusDivergence: string;
  colUpdated: string;
  closeDrawer: string;
  mergeDecisionHeading: string;
  copyMergePrompt: string;
  copied: string;
  selectToCopy: string;
  conflictListHeading: string;
  overlapListHeading: string;
  commitsHeading: string;
  dirtyFilesHeading: string;
  changedFilesHeading: string;
  metadataHeading: string;
  requesterLabel: string;
  stageLabel: string;
  coderReviewerLabel: string;
  baseTargetLabel: string;
  targetBranchLabel: string;
  authorLabel: string;
  commitShaLabel: string;
  copySha: string;
  themeAuto: string;
  themeLight: string;
  themeDark: string;
  fullscreenEnter: string;
  fullscreenExit: string;
  expandCapsule: string;
  collapseCapsule: string;
  noFilesRecorded: string;
  tasksDetailSummary: (done: number, total: number) => string;
}

export const I18N: Record<UiLocale, CopyStrings> = {
  'en-US': {
    synced: 'Synced',
    kpiNeedsAction: 'Needs Action',
    kpiActive: 'Active',
    kpiMerged: 'Merged',
    kpiJumpNeedsAction: 'Jump to Needs Decision on Workflows',
    kpiJumpActive: 'Jump to Active workflows',
    kpiJumpMerged: 'Jump to History on Workflows',
    tabTopology: 'Topology',
    tabBoard: 'Workflows',
    tabBranches: 'Branches',
    searchLabel: 'Filter workflows, branches, commits, or files',
    searchPlaceholder: 'Search workflows…',
    clearSearch: 'Clear search',
    dagHeading: 'Workflow & Branch Topology',
    boardNeedsDecision: 'Needs Decision',
    boardActive: 'Active',
    boardHistory: 'History',
    boardActiveEmpty: 'No active workflows in progress.',
    boardHistoryEmpty: 'No merged, finished, abandoned, or reverted workflows yet.',
    commitsCount: (n) => (n === 1 ? '1 commit' : `${n} commits`),
    dirtyFiles: (n) => `${n} dirty`,
    fastForward: 'Fast-Forward Ready',
    fastForwardShort: 'Fast-Forward',
    cleanMerge: 'Clean Merge',
    upToDate: 'Up to Date',
    syncedStatus: 'Synced',
    diverged: 'Diverged',
    behind: 'Behind',
    noCommitsYet: 'No commits yet',
    noCommitsYetShort: 'No commits yet',
    waitingForImplCommits: (base) => `Branched from ${base} · Waiting for implementation commits`,
    behindTargetBy: (target, n) => `Behind ${target} by ${n}`,
    aheadSummary: (n) => `+${n} ahead`,
    behindSummary: (n) => `-${n} behind`,
    conflictFiles: (n) => (n === 1 ? '1 Conflict File' : `${n} Conflict Files`),
    conflictShort: (n) => (n === 1 ? '1 Conflict' : `${n} Conflicts`),
    statusUnknown: 'Precheck pending',
    overlapWith: (slugs) => `Overlaps ${slugs.join(', ')}`,
    vsDefaultBranch: (branch) => `vs ${branch}`,
    vsUpstreamLabel: 'Upstream sync',
    defaultBranchLabel: 'Default branch',
    defaultBadge: 'default',
    originSyncedBadge: 'origin synced',
    remoteOnly: 'Remote only',
    vsOriginSync: (ahead, behind) => `↑${ahead} / ↓${behind} vs origin`,
    mergedIntoTitle: (target) => `Merged into ${target}`,
    syncedWithRemoteTitle: (remote) => `Synced with ${remote}`,
    emptyRepoTitle: 'Repository has no commits yet',
    emptyRepoBody:
      'Make your first commit or start a SpecOvO workflow in Feishu to populate the Project Board.',
    waitingHostTitle: 'Waiting for Project Board sync',
    waitingHostBody:
      'SpecOvO will populate the Project Board automatically once workflow state is synchronized.',
    emptyFilterTitle: 'No matching workflows, branches, or commits',
    emptyFilterBody: 'Try clearing the search query to see all workflows, branches, and commits.',
    truncatedHistoryNotice:
      'Showing recent history alongside all active workflows and branches within Feishu Cloud Docs payload limits.',
    matrixCaption: 'Branch divergence and merge-readiness matrix',
    colBranch: 'Branch',
    colTargetBase: 'Target / Base',
    colStatusDivergence: 'Status & Divergence',
    colUpdated: 'Updated',
    closeDrawer: 'Close details',
    mergeDecisionHeading: 'Merge Decision & Readiness',
    copyMergePrompt: 'Copy Merge Instruction',
    copied: 'Copied',
    selectToCopy: 'Selected',
    conflictListHeading: 'Conflicting files against target branch',
    overlapListHeading: 'Overlapping files with active sibling workflows',
    commitsHeading: 'Constituent Commits',
    dirtyFilesHeading: 'Uncommitted Working Tree Changes',
    changedFilesHeading: 'Changed Files',
    metadataHeading: 'Overview',
    requesterLabel: 'Owner',
    stageLabel: 'Stage',
    coderReviewerLabel: 'Coder / Reviewer',
    baseTargetLabel: 'Base → Target',
    targetBranchLabel: 'Target Branch',
    authorLabel: 'Author',
    commitShaLabel: 'Commit SHA',
    copySha: 'Copy SHA',
    themeAuto: 'Theme: Auto',
    themeLight: 'Theme: Light',
    themeDark: 'Theme: Dark',
    fullscreenEnter: 'Enter fullscreen',
    fullscreenExit: 'Exit fullscreen',
    expandCapsule: 'Expand workflow commits',
    collapseCapsule: 'Collapse workflow commits',
    noFilesRecorded: 'No changed files recorded for this item.',
    tasksDetailSummary: (done, total) => `Task breakdown (${done}/${total})`,
  },
  'zh-CN': {
    synced: '已同步',
    kpiNeedsAction: '待决策',
    kpiActive: '进行中',
    kpiMerged: '已合入',
    kpiJumpNeedsAction: '跳转到工作流中的待决策项',
    kpiJumpActive: '跳转到工作流中的进行中任务',
    kpiJumpMerged: '跳转到工作流中的历史归档',
    tabTopology: '拓扑图',
    tabBoard: '工作流',
    tabBranches: '分支',
    searchLabel: '搜索工作流、分支、提交或文件路径',
    searchPlaceholder: '搜索工作流、分支…',
    clearSearch: '清空搜索',
    dagHeading: '工作流与分支拓扑',
    boardNeedsDecision: '待决策',
    boardActive: '进行中',
    boardHistory: '历史归档',
    boardActiveEmpty: '当前没有进行中的工作流。',
    boardHistoryEmpty: '暂无已合入、已结项、已废弃或已回滚的工作流。',
    commitsCount: (n) => `${n} 个提交`,
    dirtyFiles: (n) => `${n} 未提交`,
    fastForward: '可快进合并',
    fastForwardShort: '可快进',
    cleanMerge: '无冲突可合并',
    upToDate: '已同步最新',
    syncedStatus: '已同步',
    diverged: '已分叉',
    behind: '落后目标',
    noCommitsYet: '暂无代码提交',
    noCommitsYetShort: '暂无提交',
    waitingForImplCommits: (base) => `基于 ${base} 切出 · 当前尚无代码提交`,
    behindTargetBy: (target, n) => `落后 ${target} ${n} 个提交`,
    aheadSummary: (n) => `领先 +${n}`,
    behindSummary: (n) => `落后 -${n}`,
    conflictFiles: (n) => `${n} 个冲突文件`,
    conflictShort: (n) => `${n} 个冲突`,
    statusUnknown: '待预检',
    overlapWith: (slugs) => `与 ${slugs.join(', ')} 重叠`,
    vsDefaultBranch: (branch) => `对比 ${branch}`,
    vsUpstreamLabel: '上游同步',
    defaultBranchLabel: '默认主干',
    defaultBadge: '默认',
    originSyncedBadge: '已同步远端',
    remoteOnly: '仅远端',
    vsOriginSync: (ahead, behind) => `相对远端 ↑${ahead} / ↓${behind}`,
    mergedIntoTitle: (target) => `已合并到 ${target}`,
    syncedWithRemoteTitle: (remote) => `已与 ${remote} 同步`,
    emptyRepoTitle: '当前仓库暂无提交记录',
    emptyRepoBody: '完成首次提交或在飞书群中启动 SpecOvO 工作流后，此处将自动呈现项目看板。',
    waitingHostTitle: '等待项目看板同步',
    waitingHostBody: 'SpecOvO 完成状态同步后，此处将自动呈现最新项目进度与分支拓扑。',
    emptyFilterTitle: '没有匹配的工作流、分支或提交',
    emptyFilterBody: '请尝试清空搜索关键词以查看全部工作流、分支和提交。',
    truncatedHistoryNotice: '为满足飞书文档块体积限制，已优先保留全部活跃工作流、分支与近期提交。',
    matrixCaption: '全部分支与工作流合并就绪度对比矩阵',
    colBranch: '分支',
    colTargetBase: '目标 / 基准',
    colStatusDivergence: '状态与差异',
    colUpdated: '更新时间',
    closeDrawer: '关闭详情',
    mergeDecisionHeading: '合并决策与冲突预检',
    copyMergePrompt: '复制合并指令',
    copied: '已复制',
    selectToCopy: '已选中',
    conflictListHeading: '与目标分支冲突的文件',
    overlapListHeading: '与其他活跃工作流重叠修改的文件',
    commitsHeading: '包含的提交',
    dirtyFilesHeading: '工作区未提交变更',
    changedFilesHeading: '变更文件列表',
    metadataHeading: '概览',
    requesterLabel: '负责人',
    stageLabel: '阶段',
    coderReviewerLabel: '编码 / 评审',
    baseTargetLabel: '基准 → 目标',
    targetBranchLabel: '目标分支',
    authorLabel: '作者',
    commitShaLabel: '提交 SHA',
    copySha: '复制 SHA',
    themeAuto: '主题：自动',
    themeLight: '主题：浅色',
    themeDark: '主题：深色',
    fullscreenEnter: '进入全屏',
    fullscreenExit: '退出全屏',
    expandCapsule: '展开工作流提交',
    collapseCapsule: '收起工作流提交',
    noFilesRecorded: '暂无文件变更记录。',
    tasksDetailSummary: (done, total) => `任务明细 (${done}/${total})`,
  },
};

export const MERGE_READY_STAGES = new Set<GitGraphWorkflowStage>([
  'coding',
  'verifying',
  'outcome_review',
  'merging',
]);

const ZH_STAGE_BY_RAW_LABEL: Record<string, string> = {
  init: '初始化',
  initializing: '初始化',
  intake: '初始化',
  grill: '需求对齐',
  grilling: '需求对齐',
  plan: '方案规划',
  planning: '方案规划',
  'plan review': '方案待审',
  plan_review: '方案待审',
  apply: '编码实现',
  coding: '编码实现',
  verify: '独立验证',
  verifying: '独立验证',
  acceptance: '待验收',
  accepting: '待验收',
  outcome_review: '待验收',
  sync: '同步归档',
  syncing: '同步归档',
  merging: '同步归档',
  merged: '已合入',
  finished: '已结项',
  abandoned: '已废弃',
  reverted: '已回滚',
  blocked: '已阻塞',
};

const ZH_STAGE_BY_ENUM: Record<GitGraphWorkflowStage, string> = {
  initializing: '初始化',
  intake: '需求对齐',
  plan_review: '方案待审',
  coding: '编码实现',
  verifying: '独立验证',
  outcome_review: '待验收',
  merging: '同步归档',
  merged: '已合入',
  finished: '已结项',
  abandoned: '已废弃',
  reverted: '已回滚',
  blocked: '已阻塞',
};

export function localizedStageLabel(
  stage: GitGraphWorkflowStage,
  fallbackLabel: string | undefined,
  locale: UiLocale,
): string {
  if (locale !== 'zh-CN') {
    return fallbackLabel || stage;
  }
  const normalizedFallback = fallbackLabel?.trim().toLowerCase();
  if (normalizedFallback && ZH_STAGE_BY_RAW_LABEL[normalizedFallback]) {
    return ZH_STAGE_BY_RAW_LABEL[normalizedFallback]!;
  }
  return ZH_STAGE_BY_ENUM[stage] ?? (fallbackLabel || stage);
}

export type PillTone =
  | 'indigo'
  | 'blue'
  | 'violet'
  | 'amber'
  | 'orange'
  | 'emerald'
  | 'rose'
  | 'slate';

export function stagePillTone(stage: GitGraphWorkflowStage): PillTone {
  switch (stage) {
    case 'initializing':
    case 'intake':
      return 'indigo';
    case 'plan_review':
      return 'amber';
    case 'coding':
    case 'merging':
    case 'finished':
      return 'blue';
    case 'verifying':
      return 'violet';
    case 'outcome_review':
      return 'orange';
    case 'merged':
      return 'emerald';
    case 'blocked':
      return 'rose';
    case 'reverted':
    case 'abandoned':
    default:
      return 'slate';
  }
}

export function pillToneClass(tone: PillTone): string {
  return `pill pill-${tone}`;
}

export function mergeReadinessBadge(
  status: MatrixReadinessStatus | undefined,
  conflictCount: number,
  t: CopyStrings,
  compact = false,
): { label: string; tone: PillTone } {
  switch (status) {
    case 'fast_forward':
      return { label: compact ? t.fastForwardShort : t.fastForward, tone: 'emerald' };
    case 'clean':
      return { label: t.cleanMerge, tone: 'emerald' };
    case 'conflict':
      return {
        label: compact
          ? t.conflictShort(Math.max(1, conflictCount))
          : t.conflictFiles(Math.max(1, conflictCount)),
        tone: 'rose',
      };
    case 'up_to_date':
      return { label: t.upToDate, tone: 'slate' };
    case 'diverged':
      return { label: t.diverged, tone: 'amber' };
    case 'behind':
      return { label: t.behind, tone: 'slate' };
    default:
      return { label: t.statusUnknown, tone: 'slate' };
  }
}

export interface ReadinessPillItem {
  label: string;
  tone?: PillTone;
  mono?: boolean;
  icon?: 'alert-triangle' | 'check-circle';
}

export function buildWorkflowReadinessPills(
  wf: GitGraphWorkflowItem,
  targetBranch: string,
  t: CopyStrings,
  includeIcons = true,
): ReadinessPillItem[] {
  const readiness = wf.mergeReadiness;
  const hasConflict = readiness?.status === 'conflict';
  const ahead = readiness?.aheadCount ?? 0;
  const behind = readiness?.behindCount ?? 0;

  if (ahead === 0 && !hasConflict) {
    if (behind > 0) {
      return [{ label: t.behindTargetBy(targetBranch, behind), tone: 'amber' }];
    }
    return [{ label: t.noCommitsYet, tone: 'slate' }];
  }

  const pills: ReadinessPillItem[] = [];
  if (readiness) {
    pills.push({ label: `+${ahead} / -${behind}`, mono: true });
    const badge = mergeReadinessBadge(readiness.status, readiness.conflictFiles.length, t);
    pills.push({
      label: badge.label,
      tone: badge.tone,
      icon: includeIcons
        ? readiness.status === 'conflict'
          ? 'alert-triangle'
          : 'check-circle'
        : undefined,
    });
    if (readiness.overlappingSlugs.length > 0) {
      pills.push({ label: t.overlapWith(readiness.overlappingSlugs), tone: 'amber' });
    }
  }
  return pills;
}

export interface DedupedRowBranchChip {
  branch: GitGraphBranchInfo;
  syncedRemoteName?: string;
}

export function dedupeRowBranchChips(
  branches: readonly GitGraphBranchInfo[],
): DedupedRowBranchChip[] {
  const localByName = new Map<string, GitGraphBranchInfo>();
  const localByUpstream = new Map<string, GitGraphBranchInfo>();
  for (const b of branches) {
    if (b.kind !== 'remote') {
      localByName.set(b.name, b);
      if (b.upstream) localByUpstream.set(b.upstream, b);
    }
  }

  const syncedRemoteByLocal = new Map<string, string>();
  const hiddenRemotes = new Set<string>();
  for (const b of branches) {
    if (b.kind !== 'remote') continue;
    let local = localByUpstream.get(b.name);
    if (!local && b.name.startsWith('origin/')) {
      local = localByName.get(b.name.slice('origin/'.length));
    }
    if (local) {
      hiddenRemotes.add(b.name);
      syncedRemoteByLocal.set(local.name, b.name);
    }
  }

  return branches
    .filter((b) => !hiddenRemotes.has(b.name))
    .map((branch) => ({
      branch,
      syncedRemoteName: syncedRemoteByLocal.get(branch.name),
    }));
}

export function hasWorkflowAuthoredCommits(
  wf: GitGraphWorkflowItem,
  rowCommit?: GitGraphCommitNode,
): boolean {
  if ((wf.mergeReadiness?.aheadCount ?? 0) > 0) return true;
  if (wf.spanCommitShas.length > 0 && wf.headSha && wf.headSha !== wf.baseSha) return true;
  if (rowCommit && wf.headSha && wf.headSha !== wf.baseSha) return true;
  return false;
}

export function formatRelativeTime(iso: string | undefined, locale: UiLocale): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));

  if (diffSec < 45) return locale === 'zh-CN' ? '刚刚' : 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return locale === 'zh-CN' ? `${mins} 分钟前` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === 'zh-CN' ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return locale === 'zh-CN' ? `${days} 天前` : `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return locale === 'zh-CN' ? `${months} 个月前` : `${months}mo ago`;
  const years = Math.floor(months / 12);
  return locale === 'zh-CN' ? `${years} 年前` : `${years}y ago`;
}

export function formatUtcTime(iso: string | undefined): string {
  if (!iso) return '--:-- UTC';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '--:-- UTC';
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} UTC`;
}

/**
 * Copies plain text to clipboard, falling back cleanly to a detached `<textarea>` +
 * `document.execCommand('copy')` when the Async Clipboard API is unavailable inside a
 * sandboxed iframe. Returns `true` if copy succeeded, `false` if manual selection is needed.
 */
export async function copyTextToClipboard(
  text: string,
  fallbackSelectEl?: HTMLElement | null,
): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    textarea.remove();
    if (ok) return true;
  } catch {
    // Fall through to text selection feedback
  }

  if (fallbackSelectEl && typeof window.getSelection === 'function') {
    try {
      const range = document.createRange();
      range.selectNodeContents(fallbackSelectEl);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } catch {
      // Ignore selection error
    }
  }

  return false;
}

import { initializeHostBridge, type HostBridge } from './blockit-bridge.js';
import {
  copyTextToClipboard,
  el,
  formatRelativeTime,
  formatUtcTime,
  icon,
  ownerChip,
  svgEl,
} from './dom.js';
import {
  buildBranchMatrix,
  computeGraphLayout,
  computeMacroKpiSummary,
  deriveBranchDivergenceStatus,
  groupWorkflowsForBoard,
  isNeedsDecisionStage,
  type BranchMatrixRow,
  type GraphLayoutResult,
  type GraphRow,
  type MatrixReadinessStatus,
} from './layout.js';
import {
  isSafeExternalUrl,
  type FilterMode,
  type GitGraphBranchInfo,
  type GitGraphCommitNode,
  type GitGraphFileChange,
  type GitGraphSnapshot,
  type GitGraphWorkflowItem,
  type GitGraphWorkflowStage,
  type ThemePreference,
  type UiLocale,
  type ViewMode,
} from './types.js';

const MACRO_ROW_HEIGHT = 64;
const COMPACT_ROW_HEIGHT = 42;
const LANE_SPACING = 18;
const RAIL_PAD_LEFT = 18;
const RAIL_PAD_RIGHT = 16;
const INLINE_STYLES_SCRIPT_ID = 'specovo-git-graph-css';

/**
 * Self-healing stylesheet recovery for hosts (such as Feishu Cloud Docs `<html5-block>`)
 * that strip, rewrite, or isolate `<head><style>` during HTML hydration.
 * Checks whether `.app-shell` already has its stylesheet-defined `display: flex`, and if not,
 * hydrates CSS from `#specovo-git-graph-css` via both Constructable Stylesheets
 * (`adoptedStyleSheets`) and a fallback `<style>` node using safe `textContent` assignment.
 */
export function ensureStylesApplied(appRoot: HTMLElement): boolean {
  if (window.getComputedStyle(appRoot).display === 'flex') {
    return true;
  }

  const rootNode = appRoot.getRootNode();
  const cssScript =
    document.getElementById(INLINE_STYLES_SCRIPT_ID) ??
    (rootNode instanceof ShadowRoot ? rootNode.getElementById(INLINE_STYLES_SCRIPT_ID) : null);
  const rawJson = cssScript?.textContent?.trim();
  if (!rawJson) {
    return false;
  }

  let cssText: string;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== 'string' || parsed.length === 0) {
      return false;
    }
    cssText = parsed;
  } catch {
    return false;
  }

  if (
    typeof CSSStyleSheet !== 'undefined' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
    rootNode &&
    'adoptedStyleSheets' in rootNode
  ) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      const target = rootNode as Document | ShadowRoot;
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
    } catch {
      // Fall through to <style> element fallback below
    }
  }

  const container: ParentNode | null =
    appRoot.parentElement ?? (rootNode instanceof ShadowRoot ? rootNode : document.body);
  if (container && !container.querySelector('style[data-specovo-fallback-styles="1"]')) {
    const styleEl = document.createElement('style');
    styleEl.setAttribute('data-specovo-fallback-styles', '1');
    styleEl.textContent = cssText;
    container.appendChild(styleEl);
  }

  return window.getComputedStyle(appRoot).display === 'flex';
}

type SelectedItem =
  | { kind: 'workflow'; slug: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'branch'; name: string };

interface CopyStrings {
  synced: string;
  kpiNeedsAction: string;
  kpiActive: string;
  kpiMerged: string;
  kpiBranches: string;
  tabTopology: string;
  tabBoard: string;
  tabBranches: string;
  filterAll: string;
  filterActive: string;
  filterBranches: string;
  filterWorkflows: string;
  searchLabel: string;
  searchPlaceholder: string;
  clearSearch: string;
  dagHeading: string;
  legendTrunk: string;
  legendActive: string;
  legendCapsule: string;
  legendBranch: string;
  boardNeedsDecision: string;
  boardActive: string;
  boardHistory: string;
  boardActiveEmpty: string;
  boardHistoryEmpty: string;
  reviewDoc: string;
  commitsCount: (n: number) => string;
  dirtyFiles: (n: number) => string;
  fastForward: string;
  cleanMerge: string;
  upToDate: string;
  diverged: string;
  behind: string;
  conflictFiles: (n: number) => string;
  statusUnknown: string;
  overlapWith: (slugs: string[]) => string;
  vsDefaultBranch: (branch: string) => string;
  vsUpstreamLabel: string;
  emptyRepoTitle: string;
  emptyRepoBody: string;
  waitingHostTitle: string;
  waitingHostBody: string;
  emptyFilterTitle: string;
  emptyFilterBody: string;
  truncatedHistoryNotice: string;
  matrixCaption: string;
  colBranch: string;
  colRoute: string;
  colAheadBehind: string;
  colReadiness: string;
  colUpdated: string;
  colAction: string;
  inspect: string;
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

const I18N: Record<UiLocale, CopyStrings> = {
  'en-US': {
    synced: 'Synced',
    kpiNeedsAction: 'Needs Action',
    kpiActive: 'Active',
    kpiMerged: 'Merged',
    kpiBranches: 'Branches',
    tabTopology: 'Topology',
    tabBoard: 'Board',
    tabBranches: 'Branches',
    filterAll: 'All',
    filterActive: 'Active',
    filterBranches: 'Branches',
    filterWorkflows: 'Workflows',
    searchLabel: 'Filter workflows, branches, commits, or files',
    searchPlaceholder: 'Filter workflows, branches…',
    clearSearch: 'Clear search',
    dagHeading: 'Macro Workflow & Branch Topology',
    legendTrunk: 'Trunk',
    legendActive: 'Active workflow',
    legendCapsule: 'Merged capsule',
    legendBranch: 'Branch',
    boardNeedsDecision: 'Needs Decision',
    boardActive: 'Active',
    boardHistory: 'History',
    boardActiveEmpty: 'No active workflows in progress.',
    boardHistoryEmpty: 'No merged, abandoned, or reverted workflows yet.',
    reviewDoc: 'Review Doc',
    commitsCount: (n) => (n === 1 ? '1 commit' : `${n} commits`),
    dirtyFiles: (n) => `${n} dirty`,
    fastForward: 'Fast-Forward Ready',
    cleanMerge: 'Clean Merge',
    upToDate: 'Up to Date',
    diverged: 'Diverged',
    behind: 'Behind',
    conflictFiles: (n) => (n === 1 ? '1 Conflict File' : `${n} Conflict Files`),
    statusUnknown: 'Precheck pending',
    overlapWith: (slugs) => `Overlaps with ${slugs.join(', ')}`,
    vsDefaultBranch: (branch) => `vs ${branch}`,
    vsUpstreamLabel: 'Upstream sync',
    emptyRepoTitle: 'Repository has no commits yet',
    emptyRepoBody: 'Make your first commit or start a SpecOvO workflow in Feishu to populate the Project Board.',
    waitingHostTitle: 'Waiting for Project Board sync',
    waitingHostBody: 'SpecOvO will populate the Project Board automatically once workflow state is synchronized.',
    emptyFilterTitle: 'No matching workflows, branches, or commits',
    emptyFilterBody: 'Try clearing the search query or switching back to the All filter.',
    truncatedHistoryNotice: 'Showing recent history alongside all active workflows and branches within Feishu Cloud Docs payload limits.',
    matrixCaption: 'Branch divergence and merge-readiness matrix',
    colBranch: 'Branch',
    colRoute: 'Route',
    colAheadBehind: 'Divergence',
    colReadiness: 'Merge Readiness & Overlaps',
    colUpdated: 'Updated',
    colAction: 'Inspect',
    inspect: 'Inspect',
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
    kpiMerged: '已合并',
    kpiBranches: '分支',
    tabTopology: '拓扑图',
    tabBoard: '看板',
    tabBranches: '分支矩阵',
    filterAll: '全部',
    filterActive: '进行中',
    filterBranches: '分支',
    filterWorkflows: '工作流',
    searchLabel: '搜索工作流、分支、提交或文件路径',
    searchPlaceholder: '搜索工作流、分支或文件…',
    clearSearch: '清空搜索',
    dagHeading: '宏观工作流与分支拓扑',
    legendTrunk: '主干',
    legendActive: '活跃工作流',
    legendCapsule: '已合并胶囊',
    legendBranch: '分支',
    boardNeedsDecision: '待决策',
    boardActive: '进行中',
    boardHistory: '历史归档',
    boardActiveEmpty: '当前没有进行中的工作流。',
    boardHistoryEmpty: '暂无已合并、已放弃或已回滚的工作流。',
    reviewDoc: '评审文档',
    commitsCount: (n) => `${n} 个提交`,
    dirtyFiles: (n) => `${n} 未提交`,
    fastForward: '可快进合并',
    cleanMerge: '无冲突可合并',
    upToDate: '已同步最新',
    diverged: '已分叉',
    behind: '落后主干',
    conflictFiles: (n) => `${n} 个冲突文件`,
    statusUnknown: '待预检',
    overlapWith: (slugs) => `与 ${slugs.join(', ')} 重叠`,
    vsDefaultBranch: (branch) => `相对 ${branch}`,
    vsUpstreamLabel: '上游同步',
    emptyRepoTitle: '当前仓库暂无提交记录',
    emptyRepoBody: '完成首次提交或在飞书群中启动 SpecOvO 工作流后，此处将自动呈现项目看板。',
    waitingHostTitle: '等待项目看板同步',
    waitingHostBody: 'SpecOvO 完成状态同步后，此处将自动呈现最新项目进度与分支拓扑。',
    emptyFilterTitle: '没有匹配的工作流、分支或提交',
    emptyFilterBody: '请尝试清空搜索关键词，或切换回“全部”过滤条件。',
    truncatedHistoryNotice: '为满足飞书文档块体积限制，已优先保留全部活跃工作流、分支与近期提交。',
    matrixCaption: '全部分支与工作流合并就绪度对比矩阵',
    colBranch: '分支',
    colRoute: '路径',
    colAheadBehind: '领先 / 落后',
    colReadiness: '合并就绪度与重叠',
    colUpdated: '更新时间',
    colAction: '详情',
    inspect: '查看',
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

function stagePillClass(stage: GitGraphWorkflowStage): string {
  switch (stage) {
    case 'initializing':
    case 'intake':
      return 'pill-indigo';
    case 'plan_review':
      return 'pill-amber';
    case 'coding':
    case 'merging':
      return 'pill-blue';
    case 'verifying':
      return 'pill-violet';
    case 'outcome_review':
      return 'pill-orange';
    case 'merged':
      return 'pill-emerald';
    case 'blocked':
      return 'pill-rose';
    case 'reverted':
    case 'abandoned':
    default:
      return 'pill-slate';
  }
}

function mergeReadinessBadge(
  status: MatrixReadinessStatus | undefined,
  conflictCount: number,
  t: CopyStrings,
): { label: string; className: string } {
  switch (status) {
    case 'fast_forward':
      return { label: t.fastForward, className: 'pill-emerald' };
    case 'clean':
      return { label: t.cleanMerge, className: 'pill-emerald' };
    case 'conflict':
      return { label: t.conflictFiles(Math.max(1, conflictCount)), className: 'pill-rose' };
    case 'up_to_date':
      return { label: t.upToDate, className: 'pill-slate' };
    case 'diverged':
      return { label: t.diverged, className: 'pill-amber' };
    case 'behind':
      return { label: t.behind, className: 'pill-slate' };
    default:
      return { label: t.statusUnknown, className: 'pill-slate' };
  }
}

function laneStrokeColor(colorIndex: number): string {
  const safe = Math.max(0, Math.min(7, colorIndex));
  return `var(--lane-${safe})`;
}

function rowHeightForKind(kind: GraphRow['kind']): number {
  return kind === 'worktree' || kind === 'capsule' ? MACRO_ROW_HEIGHT : COMPACT_ROW_HEIGHT;
}

export class GitGraphApp {
  private readonly root: HTMLElement;
  private bridge: HostBridge | null = null;
  private snapshot: GitGraphSnapshot | null = null;
  private currentLayout: GraphLayoutResult | null = null;

  private viewMode: ViewMode = 'topology';
  private filterMode: FilterMode = 'all';
  private searchQuery = '';
  private readonly expandedCapsules = new Set<string>();
  private selectedItem: SelectedItem | null = null;

  private themePreference: ThemePreference = 'auto';
  private hostDarkMode = false;
  private locale: UiLocale = 'en-US';
  private isFullscreen = false;
  private isSyncPulsing = false;
  private syncPulseTimer: number | null = null;

  // Persistent DOM anchors (preserved across live updates)
  private readonly liveRegion: HTMLElement;
  private readonly topbarHost: HTMLElement;
  private readonly mainHost: HTMLElement;
  private readonly drawerDialog: HTMLDialogElement;
  private searchInputEl: HTMLInputElement | null = null;
  private dagStageEl: HTMLElement | null = null;
  private dagRowEls = new Map<string, HTMLElement>();
  private dagEdgeEls: SVGElement[] = [];
  private dagNodeEls = new Map<string, SVGElement>();
  private lastTriggerEl: HTMLElement | null = null;
  private lastTriggerSelector: string | null = null;
  private resizeObserver: ResizeObserver | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.liveRegion = el('div', {
      className: 'visually-hidden',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    this.topbarHost = el('header', { className: 'topbar' });
    this.mainHost = el('main', { className: 'main-content' });
    this.drawerDialog = el('dialog', {
      className: 'detail-drawer',
      closedby: 'any',
      'aria-labelledby': 'drawer-title',
    });

    this.setupDialogBehavior();
    this.setupGlobalKeyboard();

    this.root.replaceChildren(
      this.liveRegion,
      this.topbarHost,
      this.mainHost,
      this.drawerDialog,
    );
  }

  async mount(): Promise<void> {
    ensureStylesApplied(this.root);
    this.applyTheme();
    this.bridge = await initializeHostBridge({
      onSnapshot: (snapshot, source) => {
        this.snapshot = snapshot;
        if (source === 'live') {
          this.triggerSyncPulse();
        }
        this.renderAll(source === 'live');
      },
      onWaiting: () => {
        if (!this.snapshot) {
          this.renderAll(false);
        }
      },
      onDarkMode: (isDark) => {
        this.hostDarkMode = isDark;
        this.applyTheme();
      },
      onLocale: (locale) => {
        this.locale = locale;
        document.documentElement.lang = locale === 'zh-CN' ? 'zh-CN' : 'en';
        this.renderAll(false);
      },
      getUiState: () => ({
        drawerOpen: this.drawerDialog.open,
        expandedCapsules: Array.from(this.expandedCapsules),
      }),
    });

    if (this.bridge.mode === 'html5-block') {
      document.documentElement.dataset.embedMode = 'html5-block';
      this.root.dataset.embedMode = 'html5-block';
      this.renderTopbar();
    }

    if (typeof ResizeObserver !== 'undefined' && this.bridge.mode === 'feishu') {
      let rafId = 0;
      this.resizeObserver = new ResizeObserver(() => {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          const height = document.documentElement.scrollHeight;
          this.bridge?.updateHeight(height);
        });
      });
      this.resizeObserver.observe(this.root);
    }
  }

  private get t(): CopyStrings {
    return I18N[this.locale];
  }

  private announce(message: string): void {
    this.liveRegion.textContent = '';
    requestAnimationFrame(() => {
      this.liveRegion.textContent = message;
    });
  }

  private triggerSyncPulse(): void {
    this.isSyncPulsing = true;
    if (this.syncPulseTimer !== null) window.clearTimeout(this.syncPulseTimer);
    this.syncPulseTimer = window.setTimeout(() => {
      this.isSyncPulsing = false;
      this.syncPulseTimer = null;
      const badge = this.topbarHost.querySelector('.sync-badge');
      badge?.classList.remove('is-pulsing');
    }, 1600);
  }

  private applyTheme(): void {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    let resolvedScheme: 'light dark' | 'light' | 'dark' = 'light dark';

    if (this.themePreference === 'light') {
      resolvedScheme = 'light';
      document.documentElement.dataset.theme = 'light';
      this.root.dataset.theme = 'light';
    } else if (this.themePreference === 'dark') {
      resolvedScheme = 'dark';
      document.documentElement.dataset.theme = 'dark';
      this.root.dataset.theme = 'dark';
    } else {
      resolvedScheme = this.hostDarkMode ? 'dark' : 'light';
      document.documentElement.dataset.theme = this.hostDarkMode ? 'dark' : 'light';
      this.root.dataset.theme = this.hostDarkMode ? 'dark' : 'light';
    }

    if (meta) {
      meta.content = resolvedScheme;
    }
  }

  private cycleTheme(): void {
    const order: ThemePreference[] = ['auto', 'light', 'dark'];
    const idx = order.indexOf(this.themePreference);
    this.themePreference = order[(idx + 1) % order.length]!;
    this.applyTheme();
    this.renderTopbar();
  }

  private setViewMode(mode: ViewMode): void {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    this.renderTopbar();
    this.renderMain();
  }

  private renderReviewDocLink(
    url: string | undefined,
    extraClass?: string,
  ): HTMLAnchorElement | null {
    if (!isSafeExternalUrl(url)) return null;
    const t = this.t;
    const cls = extraClass ? `inline-doc-btn ${extraClass}` : 'inline-doc-btn';
    return el(
      'a',
      {
        className: cls,
        href: url,
        target: '_blank',
        rel: 'noopener noreferrer',
        on: {
          click: (e) => {
            e.stopPropagation();
            if (this.bridge?.mode === 'feishu') {
              e.preventDefault();
              void this.bridge.openExternalUrl(url);
            }
          },
        },
      },
      t.reviewDoc,
      icon('external-link', 11),
    );
  }

  private setupDialogBehavior(): void {
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = (e: PointerEvent): boolean => {
        const rect = this.drawerDialog.getBoundingClientRect();
        return (
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom
        );
      };
      let pressedOutside = false;
      this.drawerDialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e);
      });
      this.drawerDialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e) && this.drawerDialog.open) {
          this.drawerDialog.close();
        }
        pressedOutside = false;
      });
    }

    this.drawerDialog.addEventListener('close', () => {
      this.drawerDialog.returnValue = '';
      this.selectedItem = null;
      this.updateSelectedRowStyles();
      const trigger = this.lastTriggerEl;
      const selector = this.lastTriggerSelector;
      this.lastTriggerEl = null;
      this.lastTriggerSelector = null;
      if (trigger && trigger.isConnected) {
        trigger.focus();
      } else if (selector) {
        const rebound = this.root.querySelector<HTMLElement>(selector);
        rebound?.focus();
      }
    });
  }

  private setupGlobalKeyboard(): void {
    document.addEventListener('keydown', (event) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);

      if (event.key === '/' && !isEditable && !this.drawerDialog.open) {
        event.preventDefault();
        this.searchInputEl?.focus();
        this.searchInputEl?.select();
        return;
      }

      if (event.key === 'Escape' && !this.drawerDialog.open && this.searchQuery.length > 0) {
        event.preventDefault();
        this.searchQuery = '';
        if (this.searchInputEl) this.searchInputEl.value = '';
        this.updateSearchAdornments();
        this.renderMain();
        return;
      }

      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        !isEditable &&
        !this.drawerDialog.open &&
        this.viewMode === 'topology'
      ) {
        const rows = Array.from(this.dagRowEls.values());
        if (rows.length === 0) return;
        const activeIdx = rows.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        const nextIdx =
          activeIdx < 0
            ? 0
            : event.key === 'ArrowDown'
              ? Math.min(rows.length - 1, activeIdx + 1)
              : Math.max(0, activeIdx - 1);
        rows[nextIdx]?.focus();
      }
    });
  }

  private renderAll(preserveSearchFocus: boolean): void {
    const searchWasFocused = preserveSearchFocus && document.activeElement === this.searchInputEl;
    const selStart = this.searchInputEl?.selectionStart ?? null;
    const selEnd = this.searchInputEl?.selectionEnd ?? null;

    this.renderTopbar();
    this.renderMain();

    if (this.drawerDialog.open && this.selectedItem) {
      this.renderDrawerContents(this.selectedItem);
    }

    if (searchWasFocused && this.searchInputEl) {
      this.searchInputEl.focus();
      if (selStart !== null && selEnd !== null) {
        this.searchInputEl.setSelectionRange(selStart, selEnd);
      }
    }
  }

  private renderTopbar(): void {
    const snap = this.snapshot;
    const t = this.t;
    const kpi = snap
      ? computeMacroKpiSummary(snap)
      : { needsAction: 0, hasUrgentNeedsAction: false, active: 0, merged: 0, branches: 0 };

    const brand = el(
      'div',
      { className: 'topbar-brand' },
      el('span', { className: 'brand-mark' }, icon('folder-git', 14)),
      el('h1', { className: 'project-title', text: snap?.project ?? 'SpecOvO' }),
      snap?.defaultBranch
        ? el(
            'span',
            { className: 'default-branch-pill mono' },
            icon('git-branch', 11),
            snap.defaultBranch,
          )
        : null,
      snap
        ? el(
            'span',
            {
              className: `sync-badge${this.isSyncPulsing ? ' is-pulsing' : ''}`,
              title: formatRelativeTime(snap.syncedAt, this.locale),
            },
            el('span', { className: 'sync-dot', 'aria-hidden': 'true' }),
            el('span', { className: 'tabular', text: `${t.synced} ${formatUtcTime(snap.syncedAt)}` }),
          )
        : null,
    );

    const needsActionTone =
      kpi.needsAction > 0
        ? kpi.hasUrgentNeedsAction
          ? 'is-rose'
          : 'is-amber'
        : 'is-neutral';

    const kpiBar = el(
      'div',
      { className: 'kpi-bar', role: 'group', 'aria-label': 'Project summary' },
      el(
        'button',
        {
          type: 'button',
          className: `kpi-pill ${needsActionTone}`,
          dataset: { kpi: 'needs-action' },
          on: { click: () => this.setViewMode('board') },
        },
        el('span', { className: 'kpi-label', text: t.kpiNeedsAction }),
        el('span', { className: 'kpi-value tabular', text: String(kpi.needsAction) }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: `kpi-pill ${kpi.active > 0 ? 'is-blue' : 'is-neutral'}`,
          dataset: { kpi: 'active' },
          on: { click: () => this.setViewMode('board') },
        },
        el('span', { className: 'kpi-label', text: t.kpiActive }),
        el('span', { className: 'kpi-value tabular', text: String(kpi.active) }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: `kpi-pill ${kpi.merged > 0 ? 'is-emerald' : 'is-neutral'}`,
          dataset: { kpi: 'merged' },
          on: { click: () => this.setViewMode('board') },
        },
        el('span', { className: 'kpi-label', text: t.kpiMerged }),
        el('span', { className: 'kpi-value tabular', text: String(kpi.merged) }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'kpi-pill is-neutral',
          dataset: { kpi: 'branches' },
          on: { click: () => this.setViewMode('branches') },
        },
        el('span', { className: 'kpi-label', text: t.kpiBranches }),
        el('span', { className: 'kpi-value tabular', text: String(kpi.branches) }),
      ),
    );

    const localeBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': this.locale === 'zh-CN' ? 'Switch to English' : '切换为中文',
        on: {
          click: () => {
            this.locale = this.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
            document.documentElement.lang = this.locale === 'zh-CN' ? 'zh-CN' : 'en';
            this.renderAll(false);
          },
        },
      },
      icon('globe', 13),
      this.locale === 'zh-CN' ? '中' : 'EN',
    );

    const themeIcon =
      this.themePreference === 'light'
        ? 'sun'
        : this.themePreference === 'dark'
          ? 'moon'
          : 'monitor';
    const themeLabel =
      this.themePreference === 'light'
        ? t.themeLight
        : this.themePreference === 'dark'
          ? t.themeDark
          : t.themeAuto;

    const themeBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': themeLabel,
        title: themeLabel,
        dataset: { themePreference: this.themePreference },
        on: { click: () => this.cycleTheme() },
      },
      icon(themeIcon, 14),
    );

    const utilities = el('div', { className: 'topbar-utilities' }, localeBtn, themeBtn);

    const isHtml5BlockMode =
      this.bridge?.mode === 'html5-block' ||
      (!this.bridge &&
        (document.documentElement.dataset.embedMode === 'html5-block' ||
          this.root.dataset.embedMode === 'html5-block'));
    if (!isHtml5BlockMode) {
      utilities.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'icon-btn',
            dataset: { action: 'toggle-fullscreen' },
            'aria-label': this.isFullscreen ? t.fullscreenExit : t.fullscreenEnter,
            title: this.isFullscreen ? t.fullscreenExit : t.fullscreenEnter,
            on: {
              click: async () => {
                const next = !this.isFullscreen;
                const entered = (await this.bridge?.toggleFullscreen(next)) ?? false;
                this.isFullscreen = entered;
                this.renderTopbar();
              },
            },
          },
          icon(this.isFullscreen ? 'minimize' : 'maximize', 14),
        ),
      );
    }

    const primaryRow = el(
      'div',
      { className: 'topbar-row-primary' },
      brand,
      el('div', { className: 'topbar-right-cluster' }, kpiBar, utilities),
    );

    // Row 2: 3 primary segmented view tabs + search input
    const tabDefs: ReadonlyArray<{
      mode: ViewMode;
      id: string;
      label: string;
      iconName: 'git-branch' | 'kanban' | 'table';
      count?: number;
    }> = [
      { mode: 'topology', id: 'tab-topology', label: t.tabTopology, iconName: 'git-branch' },
      {
        mode: 'board',
        id: 'tab-board',
        label: t.tabBoard,
        iconName: 'kanban',
        count: snap?.workflows.length,
      },
      {
        mode: 'branches',
        id: 'tab-branches',
        label: t.tabBranches,
        iconName: 'table',
        count: snap?.branches.length,
      },
    ];

    const tabOrder: ViewMode[] = ['topology', 'board', 'branches'];
    const tabButtons = tabDefs.map((tab) => {
      const selected = this.viewMode === tab.mode;
      return el(
        'button',
        {
          id: tab.id,
          type: 'button',
          role: 'tab',
          className: 'view-tab-btn',
          tabIndex: selected ? 0 : -1,
          'aria-selected': String(selected),
          dataset: { viewTab: tab.mode },
          on: {
            click: () => this.setViewMode(tab.mode),
            keydown: (e) => {
              const idx = tabOrder.indexOf(tab.mode);
              let nextMode: ViewMode | null = null;
              if (e.key === 'ArrowRight') nextMode = tabOrder[(idx + 1) % tabOrder.length]!;
              else if (e.key === 'ArrowLeft')
                nextMode = tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length]!;
              else if (e.key === 'Home') nextMode = tabOrder[0]!;
              else if (e.key === 'End') nextMode = tabOrder[tabOrder.length - 1]!;
              if (nextMode) {
                e.preventDefault();
                this.setViewMode(nextMode);
                this.topbarHost
                  .querySelector<HTMLElement>(`button[data-view-tab="${nextMode}"]`)
                  ?.focus();
              }
            },
          },
        },
        icon(tab.iconName, 13),
        el('span', { text: tab.label }),
        typeof tab.count === 'number'
          ? el('span', { className: 'tab-count tabular', text: String(tab.count) })
          : null,
      );
    });

    const viewTabs = el(
      'div',
      { className: 'view-tablist', role: 'tablist', 'aria-label': 'Project Board views' },
      ...tabButtons,
    );

    const searchId = 'git-graph-search';
    const searchInput = el('input', {
      id: searchId,
      type: 'search',
      className: 'search-input',
      value: this.searchQuery,
      placeholder: t.searchPlaceholder,
      on: {
        input: (e) => {
          this.searchQuery = (e.currentTarget as HTMLInputElement).value;
          this.renderMain();
          this.updateSearchAdornments();
        },
      },
    });
    this.searchInputEl = searchInput;

    const searchBox = el(
      'div',
      { className: 'search-box' },
      el('label', { className: 'visually-hidden', htmlFor: searchId, text: t.searchLabel }),
      icon('search', 13, 'search-icon'),
      searchInput,
      el('kbd', {
        className: 'search-kbd',
        text: '/',
        style: { display: this.searchQuery ? 'none' : '' },
      }),
      el(
        'button',
        {
          type: 'button',
          className: 'search-clear-btn',
          'aria-label': t.clearSearch,
          style: { display: this.searchQuery ? '' : 'none' },
          on: {
            click: () => {
              this.searchQuery = '';
              searchInput.value = '';
              this.updateSearchAdornments();
              this.renderMain();
              searchInput.focus();
            },
          },
        },
        icon('x', 13),
      ),
    );

    const secondaryRow = el('div', { className: 'topbar-row-secondary' }, viewTabs, searchBox);
    this.topbarHost.replaceChildren(primaryRow, secondaryRow);
  }

  private updateSearchAdornments(): void {
    const kbd = this.topbarHost.querySelector<HTMLElement>('.search-kbd');
    const clearBtn = this.topbarHost.querySelector<HTMLElement>('.search-clear-btn');
    if (kbd) kbd.style.display = this.searchQuery ? 'none' : '';
    if (clearBtn) clearBtn.style.display = this.searchQuery ? '' : 'none';
  }

  private renderMain(): void {
    const snap = this.snapshot;
    if (!snap) {
      this.mainHost.replaceChildren(
        el(
          'section',
          { className: 'surface-panel' },
          el(
            'div',
            { className: 'empty-state' },
            icon('folder-git', 28),
            el('h2', { className: 'empty-state-title', text: this.t.waitingHostTitle }),
            el('p', { className: 'empty-state-body', text: this.t.waitingHostBody }),
          ),
        ),
      );
      return;
    }

    if (snap.emptyRepo && snap.commits.length === 0 && snap.workflows.length === 0) {
      this.mainHost.replaceChildren(
        el(
          'section',
          { className: 'surface-panel' },
          el(
            'div',
            { className: 'empty-state' },
            icon('folder-git', 28),
            el('h2', { className: 'empty-state-title', text: this.t.emptyRepoTitle }),
            el('p', { className: 'empty-state-body', text: this.t.emptyRepoBody }),
          ),
        ),
      );
      return;
    }

    let panel: HTMLElement;
    if (this.viewMode === 'board') {
      panel = el(
        'div',
        { role: 'tabpanel', 'aria-labelledby': 'tab-board', className: 'view-panel' },
        this.renderBoardView(snap),
      );
    } else if (this.viewMode === 'branches') {
      panel = el(
        'div',
        { role: 'tabpanel', 'aria-labelledby': 'tab-branches', className: 'view-panel' },
        this.renderBranchesMatrix(snap),
      );
    } else {
      panel = el(
        'div',
        { role: 'tabpanel', 'aria-labelledby': 'tab-topology', className: 'view-panel' },
        this.renderTopologyPanel(snap),
      );
    }

    this.mainHost.replaceChildren(panel);
  }

  // =========================================================================
  // View 1: Topology (Macro Branch & Workflow Graph)
  // =========================================================================

  private renderTopologyPanel(snap: GitGraphSnapshot): HTMLElement {
    const t = this.t;
    const allCounts = computeGraphLayout(snap, {
      filterMode: 'all',
      searchQuery: '',
      expandedCapsules: this.expandedCapsules,
    }).counts;

    const layout = computeGraphLayout(snap, {
      filterMode: this.filterMode,
      searchQuery: this.searchQuery,
      expandedCapsules: this.expandedCapsules,
    });
    this.currentLayout = layout;
    this.dagRowEls = new Map();
    this.dagEdgeEls = [];
    this.dagNodeEls = new Map();

    const filterGroup = el(
      'div',
      { className: 'filter-pills', role: 'group', 'aria-label': 'Topology filter' },
      ...([
        ['all', t.filterAll, allCounts.all],
        ['active', t.filterActive, allCounts.active],
        ['branches', t.filterBranches, allCounts.branches],
        ['workflows', t.filterWorkflows, allCounts.workflows],
      ] as const).map(([mode, label, count]) =>
        el(
          'button',
          {
            type: 'button',
            className: 'filter-pill-btn',
            'aria-pressed': String(this.filterMode === mode),
            dataset: { filterMode: mode },
            on: {
              click: () => {
                this.filterMode = mode;
                this.renderMain();
              },
            },
          },
          label,
          el('span', { className: 'seg-count tabular', text: String(count) }),
        ),
      ),
    );

    const header = el(
      'div',
      { className: 'dag-panel-header' },
      el(
        'div',
        { className: 'dag-header-left' },
        el('span', { className: 'dag-header-title', text: `${t.dagHeading}` }),
        filterGroup,
      ),
      el(
        'div',
        { className: 'dag-legend', 'aria-hidden': 'true' },
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot trunk' }), t.legendTrunk),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot worktree' }), t.legendActive),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot branch' }), t.legendBranch),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot capsule' }), t.legendCapsule),
      ),
    );

    if (layout.rows.length === 0) {
      return el(
        'section',
        { className: 'surface-panel dag-panel' },
        header,
        el(
          'div',
          { className: 'empty-state' },
          icon('search', 26),
          el('h2', { className: 'empty-state-title', text: t.emptyFilterTitle }),
          el('p', { className: 'empty-state-body', text: t.emptyFilterBody }),
        ),
      );
    }

    // Compute exact deterministic Y positions matching per-row macro/compact heights
    const rowTops: number[] = [];
    const rowHeights: number[] = [];
    let totalHeight = 0;
    for (const row of layout.rows) {
      rowTops.push(totalHeight);
      const h = rowHeightForKind(row.kind);
      rowHeights.push(h);
      totalHeight += h;
    }

    const railWidth = RAIL_PAD_LEFT + Math.max(1, layout.laneCount) * LANE_SPACING + RAIL_PAD_RIGHT;
    const laneX = (lane: number): number => RAIL_PAD_LEFT + lane * LANE_SPACING;
    const rowCenterY = (idx: number): number => (rowTops[idx] ?? 0) + (rowHeights[idx] ?? COMPACT_ROW_HEIGHT) / 2;

    const svg = svgEl('svg', {
      class: 'dag-svg',
      width: railWidth,
      height: totalHeight,
      viewBox: `0 0 ${railWidth} ${totalHeight}`,
      'aria-hidden': 'true',
    });

    for (const edge of layout.edges) {
      const x1 = laneX(edge.fromLane);
      const y1 = rowCenterY(edge.fromRow);
      const x2 = laneX(edge.toLane);
      const y2 = rowCenterY(edge.toRow);

      let d: string;
      if (x1 === x2) {
        d = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else {
        const dy = y2 - y1;
        const elbow = Math.min(COMPACT_ROW_HEIGHT * 0.9, Math.max(16, dy));
        if (edge.fromLane < edge.toLane) {
          const midY = y1 + elbow;
          d = `M ${x1} ${y1} C ${x1} ${y1 + elbow * 0.55}, ${x2} ${y1 + elbow * 0.45}, ${x2} ${midY} L ${x2} ${y2}`;
        } else {
          const elbowStartY = y2 - elbow;
          d = `M ${x1} ${y1} L ${x1} ${elbowStartY} C ${x1} ${y2 - elbow * 0.45}, ${x2} ${y2 - elbow * 0.55}, ${x2} ${y2}`;
        }
      }

      const path = svgEl('path', {
        d,
        class: `dag-edge${edge.kind === 'dashed' ? ' is-dashed' : ''}`,
        fill: 'none',
        stroke: laneStrokeColor(edge.colorIndex),
        'stroke-width': 2,
        'stroke-linecap': 'round',
        'data-from': edge.fromRowId,
        'data-to': edge.toRowId,
      });
      this.dagEdgeEls.push(path);
      svg.appendChild(path);
    }

    layout.rows.forEach((row, idx) => {
      const cx = laneX(row.lane);
      const cy = rowCenterY(idx);
      const stroke = laneStrokeColor(row.colorIndex);
      const g = svgEl('g', {
        class: 'dag-node-group',
        'data-row-id': row.id,
      });

      if (row.kind === 'worktree') {
        g.appendChild(
          svgEl('circle', {
            cx,
            cy,
            r: 7.5,
            fill: 'var(--bg-elevated)',
            stroke,
            'stroke-width': 2.25,
          }),
        );
        g.appendChild(
          svgEl('circle', {
            cx,
            cy,
            r: 3.4,
            fill:
              row.workflow?.mergeReadiness?.status === 'conflict' ||
              row.workflow?.stage === 'blocked'
                ? 'var(--sem-rose-fg)'
                : stroke,
          }),
        );
      } else if (row.kind === 'capsule') {
        g.appendChild(
          svgEl('rect', {
            x: cx - 6.5,
            y: cy - 5.5,
            width: 13,
            height: 11,
            rx: 3.5,
            fill: stroke,
            stroke: 'var(--bg-elevated)',
            'stroke-width': 1.5,
          }),
        );
      } else {
        const isMerge = (row.commit?.parents.length ?? 0) > 1;
        g.appendChild(
          svgEl('circle', {
            cx,
            cy,
            r: isMerge ? 5 : 4,
            fill: isMerge ? 'var(--bg-elevated)' : stroke,
            stroke,
            'stroke-width': isMerge ? 2.1 : 1.5,
          }),
        );
      }

      this.dagNodeEls.set(row.id, g);
      svg.appendChild(g);
    });

    const rowNodes = layout.rows.map((row) => this.renderDagRow(row));
    const stage = el(
      'div',
      { className: 'dag-stage' },
      el('div', { className: 'dag-rail-wrap' }, svg),
      el('div', { className: 'dag-rows', role: 'list', 'aria-label': t.dagHeading }, ...rowNodes),
    );
    this.dagStageEl = stage;

    const footer = snap.truncatedHistory
      ? el(
          'div',
          { className: 'truncated-banner' },
          icon('clock', 13),
          t.truncatedHistoryNotice,
        )
      : null;

    return el('section', { className: 'surface-panel dag-panel' }, header, stage, footer);
  }

  private renderDagRow(row: GraphRow): HTMLElement {
    const t = this.t;
    const isMacro = row.kind === 'worktree' || row.kind === 'capsule';
    const classes = ['dag-row', isMacro ? 'is-macro' : 'is-compact'];
    if (row.kind === 'capsule') classes.push('is-capsule');
    if (row.kind === 'worktree') classes.push('is-worktree');
    if (row.capsuleParentSlug) {
      classes.push('is-capsule-member');
      if (row.capsuleMemberLast) classes.push('is-capsule-member-last');
    }
    if (this.isRowSelected(row)) classes.push('is-selected');

    const selectRow = (triggerEl: HTMLElement): void => {
      if ((row.kind === 'worktree' || row.kind === 'capsule') && row.workflow) {
        this.openDrawer({ kind: 'workflow', slug: row.workflow.slug }, triggerEl);
      } else if (row.commit) {
        this.openDrawer({ kind: 'commit', sha: row.commit.sha }, triggerEl);
      }
    };

    const rowChildren: HTMLElement[] = [];

    if (row.kind === 'worktree' && row.workflow) {
      const wf = row.workflow;
      const readiness = wf.mergeReadiness;
      const targetBranch =
        readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? this.snapshot?.defaultBranch ?? 'main';
      const branchLabel = wf.branch ?? `specovo/${wf.slug}`;
      const badge = mergeReadinessBadge(
        readiness?.status,
        readiness?.conflictFiles.length ?? 0,
        t,
      );
      const shortSha =
        row.commit?.shortSha ?? (wf.headSha ? wf.headSha.slice(0, 7) : undefined);

      const topLine = el(
        'div',
        { className: 'dag-macro-top' },
        el(
          'div',
          { className: 'dag-macro-title-group' },
          el('span', {
            className: `pill ${stagePillClass(wf.stage)}`,
            text: wf.stageLabel || wf.stage,
          }),
          el('span', { className: 'dag-subject', text: wf.title || wf.slug }),
        ),
        el(
          'div',
          { className: 'dag-row-right' },
          ownerChip(wf.requester, true),
          shortSha ? el('span', { className: 'dag-sha mono', text: shortSha }) : null,
          el('span', {
            className: 'dag-time tabular',
            text: formatRelativeTime(wf.updatedAt, this.locale),
          }),
          this.renderReviewDocLink(wf.reviewDocUrl, 'is-compact'),
        ),
      );

      const spanCount = row.constituentCommits?.length ?? 0;
      const expanded = Boolean(row.isExpanded);
      const bottomLine = el(
        'div',
        { className: 'dag-macro-sub' },
        el(
          'span',
          { className: 'branch-chip is-workflow mono' },
          icon('git-branch', 11),
          `${branchLabel} ← ${targetBranch}`,
        ),
        readiness
          ? el('span', {
              className: 'pill mono',
              text: `+${readiness.aheadCount} / -${readiness.behindCount}`,
            })
          : null,
        el(
          'span',
          { className: `pill ${badge.className}` },
          icon(readiness?.status === 'conflict' ? 'alert-triangle' : 'check-circle', 11),
          badge.label,
        ),
        readiness && readiness.overlappingSlugs.length > 0
          ? el('span', {
              className: 'pill pill-amber',
              text: t.overlapWith(readiness.overlappingSlugs),
            })
          : null,
        spanCount > 1
          ? el(
              'button',
              {
                type: 'button',
                className: 'capsule-toggle-btn is-subtle',
                'aria-expanded': String(expanded),
                'aria-label': `${expanded ? t.collapseCapsule : t.expandCapsule}: ${wf.slug}`,
                dataset: { capsuleSlug: wf.slug },
                on: {
                  click: (e) => {
                    e.stopPropagation();
                    if (this.expandedCapsules.has(wf.slug)) {
                      this.expandedCapsules.delete(wf.slug);
                    } else {
                      this.expandedCapsules.add(wf.slug);
                    }
                    this.renderMain();
                  },
                },
              },
              icon(expanded ? 'chevron-down' : 'chevron-right', 12),
              el('span', { className: 'tabular', text: t.commitsCount(spanCount) }),
            )
          : null,
      );

      rowChildren.push(topLine, bottomLine);
    } else if (row.kind === 'capsule' && row.workflow) {
      const wf = row.workflow;
      const expanded = Boolean(row.isExpanded);
      const count = row.constituentCommits?.length ?? wf.spanCommitShas.length;
      const shortSha =
        row.commit?.shortSha ??
        (wf.revertCommitSha ?? wf.commitSha)?.slice(0, 7);

      const topLine = el(
        'div',
        { className: 'dag-macro-top' },
        el(
          'div',
          { className: 'dag-macro-title-group' },
          el('span', {
            className: `pill ${stagePillClass(wf.stage)}`,
            text: wf.stageLabel || wf.stage,
          }),
          el('span', { className: 'dag-subject', text: wf.title || wf.slug }),
        ),
        el(
          'div',
          { className: 'dag-row-right' },
          ownerChip(wf.requester, true),
          shortSha ? el('span', { className: 'dag-sha mono', text: shortSha }) : null,
          el('span', {
            className: 'dag-time tabular',
            text: formatRelativeTime(row.commit?.timestamp ?? wf.updatedAt, this.locale),
          }),
          this.renderReviewDocLink(wf.reviewDocUrl, 'is-compact'),
        ),
      );

      const bottomLine = el(
        'div',
        { className: 'dag-macro-sub' },
        count > 1
          ? el(
              'button',
              {
                type: 'button',
                className: 'capsule-toggle-btn',
                'aria-expanded': String(expanded),
                'aria-label': `${expanded ? t.collapseCapsule : t.expandCapsule}: ${wf.slug}`,
                dataset: { capsuleSlug: wf.slug },
                on: {
                  click: (e) => {
                    e.stopPropagation();
                    if (this.expandedCapsules.has(wf.slug)) {
                      this.expandedCapsules.delete(wf.slug);
                    } else {
                      this.expandedCapsules.add(wf.slug);
                    }
                    this.renderMain();
                  },
                },
              },
              icon(expanded ? 'chevron-down' : 'chevron-right', 12),
              el('span', { className: 'tabular', text: t.commitsCount(count) }),
            )
          : el('span', { className: 'pill pill-slate tabular', text: t.commitsCount(Math.max(1, count)) }),
        el('span', { className: 'mono sub-slug', text: wf.slug }),
        wf.targetBranch
          ? el('span', { className: 'branch-chip is-default mono', text: wf.targetBranch })
          : null,
      );

      rowChildren.push(topLine, bottomLine);
    } else {
      const leftParts: (Node | null)[] = [];
      for (const b of row.branches) {
        const chipClass = b.isDefault
          ? 'branch-chip is-default mono'
          : b.kind === 'remote'
            ? 'branch-chip is-remote mono'
            : b.kind === 'workflow'
              ? 'branch-chip is-workflow mono'
              : 'branch-chip mono';
        leftParts.push(
          el('span', { className: chipClass }, icon('git-branch', 11), b.name),
        );
      }
      for (const tag of row.tags) {
        leftParts.push(
          el('span', { className: 'branch-chip is-tag mono' }, icon('tag', 11), tag.name),
        );
      }
      leftParts.push(
        el('span', {
          className: 'dag-subject',
          text: row.commit?.subject ?? '',
        }),
      );

      const rightParts: (Node | null)[] = [];
      const author = row.commit?.authorName ?? row.workflow?.requester ?? '';
      if (author) {
        rightParts.push(el('span', { className: 'dag-author', text: author }));
      }
      if (row.commit?.shortSha) {
        rightParts.push(el('span', { className: 'dag-sha mono', text: row.commit.shortSha }));
      }
      const timeIso = row.commit?.timestamp ?? row.workflow?.updatedAt;
      if (timeIso) {
        rightParts.push(
          el('span', {
            className: 'dag-time tabular',
            text: formatRelativeTime(timeIso, this.locale),
          }),
        );
      }

      rowChildren.push(
        el('div', { className: 'dag-row-left' }, ...leftParts),
        el('div', { className: 'dag-row-right' }, ...rightParts),
      );
    }

    const rowEl = el(
      'div',
      {
        className: classes.join(' '),
        role: 'listitem',
        tabIndex: 0,
        dataset: {
          rowId: row.id,
          rowKind: row.kind,
          workflowSlug: row.workflow?.slug,
          capsuleStage: row.capsuleParentSlug ? row.workflow?.stage : undefined,
        },
        on: {
          click: (e) => {
            if ((e.target as HTMLElement | null)?.closest('a, button')) return;
            selectRow(e.currentTarget as HTMLElement);
          },
          keydown: (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              selectRow(e.currentTarget as HTMLElement);
            } else if (e.key === ' ') {
              e.preventDefault();
            }
          },
          keyup: (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === ' ') {
              selectRow(e.currentTarget as HTMLElement);
            }
          },
          mouseenter: () => this.applyLineageHighlight(row.id),
          mouseleave: () => this.applyLineageHighlight(null),
          focus: () => this.applyLineageHighlight(row.id),
          blur: () => this.applyLineageHighlight(null),
        },
      },
      ...rowChildren,
    );

    this.dagRowEls.set(row.id, rowEl);
    return rowEl;
  }

  private applyLineageHighlight(rowId: string | null): void {
    const stage = this.dagStageEl;
    const layout = this.currentLayout;
    if (!stage || !layout) return;

    const lineage = rowId ? layout.lineageByRowId.get(rowId) : undefined;
    if (!lineage) {
      stage.classList.remove('has-highlight');
      for (const elNode of this.dagRowEls.values()) elNode.classList.remove('is-highlighted');
      for (const edge of this.dagEdgeEls) edge.classList.remove('is-highlighted');
      for (const node of this.dagNodeEls.values()) node.classList.remove('is-highlighted');
      return;
    }

    stage.classList.add('has-highlight');
    for (const [id, elNode] of this.dagRowEls.entries()) {
      elNode.classList.toggle('is-highlighted', lineage.has(id));
    }
    for (const [id, svgNode] of this.dagNodeEls.entries()) {
      svgNode.classList.toggle('is-highlighted', lineage.has(id));
    }
    for (const edgeEl of this.dagEdgeEls) {
      const from = edgeEl.getAttribute('data-from') ?? '';
      const to = edgeEl.getAttribute('data-to') ?? '';
      edgeEl.classList.toggle('is-highlighted', lineage.has(from) && lineage.has(to));
    }
  }

  // =========================================================================
  // View 2: Board (Unified Project Workflows View)
  // =========================================================================

  private renderBoardView(snap: GitGraphSnapshot): HTMLElement {
    const t = this.t;
    const groups = groupWorkflowsForBoard(snap, this.searchQuery);
    const totalMatches =
      groups.needsDecision.length + groups.active.length + groups.history.length;

    if (totalMatches === 0 && this.searchQuery.trim().length > 0) {
      return el(
        'section',
        { className: 'surface-panel' },
        el(
          'div',
          { className: 'empty-state' },
          icon('search', 26),
          el('h2', { className: 'empty-state-title', text: t.emptyFilterTitle }),
          el('p', { className: 'empty-state-body', text: t.emptyFilterBody }),
        ),
      );
    }

    const sections: HTMLElement[] = [];

    // 1. Needs Decision — OMITTED completely when 0!
    if (groups.needsDecision.length > 0) {
      sections.push(
        el(
          'section',
          {
            className: 'board-section',
            'aria-labelledby': 'board-needs-decision-heading',
            dataset: { boardSection: 'needs-decision' },
          },
          el(
            'div',
            { className: 'board-section-header' },
            el(
              'h2',
              { id: 'board-needs-decision-heading', className: 'section-heading' },
              t.boardNeedsDecision,
              el('span', {
                className: 'section-count-badge is-attention tabular',
                text: String(groups.needsDecision.length),
              }),
            ),
          ),
          el(
            'div',
            { className: 'decision-grid' },
            ...groups.needsDecision.map((wf) => this.renderDecisionCard(snap, wf)),
          ),
        ),
      );
    }

    // 2. Active — clean structured Linear rows (or quiet empty state)
    sections.push(
      el(
        'section',
        {
          className: 'board-section',
          'aria-labelledby': 'board-active-heading',
          dataset: { boardSection: 'active' },
        },
        el(
          'div',
          { className: 'board-section-header' },
          el(
            'h2',
            { id: 'board-active-heading', className: 'section-heading' },
            t.boardActive,
            el('span', {
              className: 'section-count-badge tabular',
              text: String(groups.active.length),
            }),
          ),
        ),
        groups.active.length > 0
          ? el(
              'div',
              { className: 'surface-panel board-list', role: 'list' },
              ...groups.active.map((wf) => this.renderActiveBoardRow(snap, wf)),
            )
          : el('div', { className: 'quiet-empty-row', text: t.boardActiveEmpty }),
      ),
    );

    // 3. History — compact archive rows (Merged, Reverted, muted Abandoned)
    sections.push(
      el(
        'section',
        {
          className: 'board-section',
          'aria-labelledby': 'board-history-heading',
          dataset: { boardSection: 'history' },
        },
        el(
          'div',
          { className: 'board-section-header' },
          el(
            'h2',
            { id: 'board-history-heading', className: 'section-heading' },
            t.boardHistory,
            el('span', {
              className: 'section-count-badge tabular',
              text: String(groups.history.length),
            }),
          ),
        ),
        groups.history.length > 0
          ? el(
              'div',
              { className: 'surface-panel board-list', role: 'list' },
              ...groups.history.map((wf) => this.renderHistoryBoardRow(wf)),
            )
          : el('div', { className: 'quiet-empty-row', text: t.boardHistoryEmpty }),
      ),
    );

    return el('div', { className: 'board-view' }, ...sections);
  }

  private renderDecisionCard(snap: GitGraphSnapshot, wf: GitGraphWorkflowItem): HTMLElement {
    const t = this.t;
    const readiness = wf.mergeReadiness;
    const targetBranch = readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snap.defaultBranch;
    const branchLabel = wf.branch ?? `specovo/${wf.slug}`;
    const badge = mergeReadinessBadge(
      readiness?.status,
      readiness?.conflictFiles.length ?? 0,
      t,
    );
    const isUrgent = wf.stage === 'blocked' || readiness?.status === 'conflict';

    const open = (trigger: HTMLElement): void => {
      this.openDrawer({ kind: 'workflow', slug: wf.slug }, trigger);
    };

    return el(
      'div',
      {
        className: `decision-card${isUrgent ? ' is-urgent' : ''}`,
        role: 'button',
        tabIndex: 0,
        dataset: { boardWorkflowSlug: wf.slug, workflowSlug: wf.slug },
        on: {
          click: (e) => {
            if ((e.target as HTMLElement | null)?.closest('a, button')) return;
            open(e.currentTarget as HTMLElement);
          },
          keydown: (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open(e.currentTarget as HTMLElement);
            }
          },
        },
      },
      el(
        'div',
        { className: 'decision-card-top' },
        el(
          'div',
          { className: 'decision-card-title-wrap' },
          el('span', {
            className: `pill ${stagePillClass(wf.stage)}`,
            text: wf.stageLabel || wf.stage,
          }),
          el('span', { className: 'decision-card-title', text: wf.title || wf.slug }),
          el('span', { className: 'mono sub-slug', text: wf.slug }),
        ),
        this.renderReviewDocLink(wf.reviewDocUrl, 'is-prominent'),
      ),
      el(
        'div',
        { className: 'decision-card-meta' },
        el(
          'span',
          { className: 'branch-chip is-workflow mono' },
          icon('git-branch', 11),
          `${branchLabel} ← ${targetBranch}`,
        ),
        readiness
          ? el('span', {
              className: 'pill mono',
              text: `+${readiness.aheadCount} / -${readiness.behindCount}`,
            })
          : null,
        readiness
          ? el(
              'span',
              { className: `pill ${badge.className}` },
              icon(readiness.status === 'conflict' ? 'alert-triangle' : 'check-circle', 11),
              badge.label,
            )
          : null,
        readiness && readiness.overlappingSlugs.length > 0
          ? el('span', {
              className: 'pill pill-amber',
              text: t.overlapWith(readiness.overlappingSlugs),
            })
          : null,
      ),
      el(
        'div',
        { className: 'decision-card-footer' },
        ownerChip(wf.requester),
        el('span', {
          className: 'dag-time tabular',
          text: formatRelativeTime(wf.updatedAt, this.locale),
        }),
      ),
    );
  }

  private renderActiveBoardRow(snap: GitGraphSnapshot, wf: GitGraphWorkflowItem): HTMLElement {
    const t = this.t;
    const readiness = wf.mergeReadiness;
    const targetBranch = readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snap.defaultBranch;
    const branchLabel = wf.branch ?? `specovo/${wf.slug}`;
    const badge = mergeReadinessBadge(
      readiness?.status,
      readiness?.conflictFiles.length ?? 0,
      t,
    );

    const open = (trigger: HTMLElement): void => {
      this.openDrawer({ kind: 'workflow', slug: wf.slug }, trigger);
    };

    return el(
      'div',
      {
        className: 'board-row is-active-row',
        role: 'listitem',
        tabIndex: 0,
        dataset: { boardWorkflowSlug: wf.slug, workflowSlug: wf.slug },
        on: {
          click: (e) => {
            if ((e.target as HTMLElement | null)?.closest('a, button')) return;
            open(e.currentTarget as HTMLElement);
          },
          keydown: (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open(e.currentTarget as HTMLElement);
            }
          },
        },
      },
      el(
        'div',
        { className: 'board-row-top' },
        el(
          'div',
          { className: 'board-row-title-line' },
          el('span', {
            className: `pill ${stagePillClass(wf.stage)}`,
            text: wf.stageLabel || wf.stage,
          }),
          el('span', { className: 'board-row-title', text: wf.title || wf.slug }),
          el('span', { className: 'mono sub-slug', text: wf.slug }),
        ),
        el(
          'div',
          { className: 'board-row-right' },
          ownerChip(wf.requester, true),
          el('span', {
            className: 'dag-time tabular',
            text: formatRelativeTime(wf.updatedAt, this.locale),
          }),
          this.renderReviewDocLink(wf.reviewDocUrl, 'is-compact'),
        ),
      ),
      el(
        'div',
        { className: 'board-row-sub-line' },
        el(
          'span',
          { className: 'branch-chip is-workflow mono' },
          icon('git-branch', 11),
          `${branchLabel} ← ${targetBranch}`,
        ),
        readiness
          ? el('span', {
              className: 'pill mono',
              text: `+${readiness.aheadCount} / -${readiness.behindCount}`,
            })
          : null,
        readiness
          ? el('span', { className: `pill ${badge.className}`, text: badge.label })
          : null,
        readiness && readiness.overlappingSlugs.length > 0
          ? el('span', {
              className: 'pill pill-amber',
              text: t.overlapWith(readiness.overlappingSlugs),
            })
          : null,
      ),
    );
  }

  private renderHistoryBoardRow(wf: GitGraphWorkflowItem): HTMLElement {
    const isAbandoned = wf.stage === 'abandoned';
    const shortSha = (wf.revertCommitSha ?? wf.commitSha)?.slice(0, 7);

    const open = (trigger: HTMLElement): void => {
      this.openDrawer({ kind: 'workflow', slug: wf.slug }, trigger);
    };

    return el(
      'div',
      {
        className: `board-row is-history${isAbandoned ? ' is-abandoned' : ''}`,
        role: 'listitem',
        tabIndex: 0,
        dataset: { boardWorkflowSlug: wf.slug, workflowSlug: wf.slug, stage: wf.stage },
        on: {
          click: (e) => {
            if ((e.target as HTMLElement | null)?.closest('a, button')) return;
            open(e.currentTarget as HTMLElement);
          },
          keydown: (e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              open(e.currentTarget as HTMLElement);
            }
          },
        },
      },
      el(
        'div',
        { className: 'board-row-title-line' },
        el('span', {
          className: `pill ${stagePillClass(wf.stage)}`,
          text: wf.stageLabel || wf.stage,
        }),
        el('span', { className: 'board-row-title', text: wf.title || wf.slug }),
        el('span', { className: 'mono sub-slug', text: wf.slug }),
      ),
      el(
        'div',
        { className: 'board-row-right' },
        ownerChip(wf.requester, true),
        shortSha ? el('span', { className: 'dag-sha mono', text: shortSha }) : null,
        el('span', {
          className: 'dag-time tabular',
          text: formatRelativeTime(wf.updatedAt, this.locale),
        }),
        this.renderReviewDocLink(wf.reviewDocUrl, 'is-compact'),
      ),
    );
  }

  // =========================================================================
  // View 3: Branches (Branch Divergence & Conflict Matrix)
  // =========================================================================

  private renderBranchesMatrix(snap: GitGraphSnapshot): HTMLElement {
    const t = this.t;
    const rows = buildBranchMatrix(snap, this.searchQuery);

    if (rows.length === 0) {
      return el(
        'section',
        { className: 'surface-panel' },
        el(
          'div',
          { className: 'empty-state' },
          icon('table', 26),
          el('h2', { className: 'empty-state-title', text: t.emptyFilterTitle }),
          el('p', { className: 'empty-state-body', text: t.emptyFilterBody }),
        ),
      );
    }

    const tbodyRows = rows.map((row) => this.renderMatrixRow(row));
    const table = el(
      'table',
      { className: 'matrix-table' },
      el('caption', { id: 'matrix-caption', text: `${t.matrixCaption} (${rows.length})` }),
      el(
        'thead',
        null,
        el(
          'tr',
          null,
          el('th', { scope: 'col', text: t.colBranch }),
          el('th', { scope: 'col', text: t.colRoute }),
          el('th', { scope: 'col', text: t.colAheadBehind }),
          el('th', { scope: 'col', text: t.colReadiness }),
          el('th', { scope: 'col', text: t.colUpdated }),
          el('th', { scope: 'col', text: t.colAction }),
        ),
      ),
      el('tbody', null, ...tbodyRows),
    );

    return el(
      'div',
      {
        className: 'table-wrapper',
        tabIndex: 0,
        role: 'region',
        'aria-labelledby': 'matrix-caption',
      },
      table,
    );
  }

  private renderMatrixRow(row: BranchMatrixRow): HTMLElement {
    const t = this.t;
    const badge = mergeReadinessBadge(row.mergeStatus, row.conflictFiles.length, t);
    const branchChipClass = row.isDefault
      ? 'branch-chip is-default mono'
      : row.kind === 'remote'
        ? 'branch-chip is-remote mono'
        : row.kind === 'workflow'
          ? 'branch-chip is-workflow mono'
          : 'branch-chip mono';

    const routeText =
      row.baseRef && row.targetBranch
        ? `${row.baseRef} → ${row.targetBranch}`
        : row.targetBranch
          ? `→ ${row.targetBranch}`
          : '—';

    const divergenceText =
      typeof row.aheadCount === 'number' || typeof row.behindCount === 'number'
        ? `+${row.aheadCount ?? 0} / -${row.behindCount ?? 0}`
        : '—';

    return el(
      'tr',
      { dataset: { matrixRowId: row.id } },
      el(
        'th',
        { scope: 'row' },
        el(
          'div',
          { className: 'drawer-badges' },
          el('span', { className: branchChipClass }, icon('git-branch', 11), row.name),
          row.workflow
            ? el('span', {
                className: `pill ${stagePillClass(row.workflow.stage)}`,
                text: row.workflow.stageLabel || row.workflow.stage,
              })
            : null,
        ),
      ),
      el('td', { dataset: { label: t.colRoute }, className: 'mono', text: routeText }),
      el('td', { dataset: { label: t.colAheadBehind }, className: 'mono', text: divergenceText }),
      el(
        'td',
        { dataset: { label: t.colReadiness } },
        el(
          'div',
          { className: 'drawer-badges' },
          row.mergeStatus
            ? el('span', { className: `pill ${badge.className}`, text: badge.label })
            : el('span', { text: '—' }),
          row.overlappingSlugs.length > 0
            ? el('span', {
                className: 'pill pill-amber',
                text: t.overlapWith(row.overlappingSlugs),
              })
            : null,
          !row.isDefault &&
          row.upstream &&
          (typeof row.aheadOfDefault === 'number' || typeof row.behindDefault === 'number') &&
          ((row.aheadOfUpstream ?? 0) > 0 || (row.behindUpstream ?? 0) > 0)
            ? el('span', {
                className: 'pill mono',
                text: `↑${row.aheadOfUpstream ?? 0} ↓${row.behindUpstream ?? 0} ${row.upstream}`,
              })
            : null,
        ),
      ),
      el('td', {
        dataset: { label: t.colUpdated },
        className: 'tabular',
        text: formatRelativeTime(row.updatedAt, this.locale) || '—',
      }),
      el(
        'td',
        { dataset: { label: t.colAction } },
        el(
          'button',
          {
            type: 'button',
            className: 'matrix-inspect-btn',
            on: {
              click: (e) => {
                const trigger = e.currentTarget as HTMLElement;
                if (row.workflow) {
                  this.openDrawer({ kind: 'workflow', slug: row.workflow.slug }, trigger);
                } else if (row.branch) {
                  this.openDrawer({ kind: 'branch', name: row.branch.name }, trigger);
                } else if (row.headSha) {
                  this.openDrawer({ kind: 'commit', sha: row.headSha }, trigger);
                }
              },
            },
          },
          t.inspect,
        ),
      ),
    );
  }

  // =========================================================================
  // Selection & Slide-Over <dialog> Inspection Drawer
  // =========================================================================

  private isRowSelected(row: GraphRow): boolean {
    if (!this.selectedItem) return false;
    if (this.selectedItem.kind === 'workflow') {
      return row.workflow?.slug === this.selectedItem.slug;
    }
    if (this.selectedItem.kind === 'commit') {
      return row.commit?.sha === this.selectedItem.sha;
    }
    if (this.selectedItem.kind === 'branch') {
      const branchName = this.selectedItem.name;
      return row.branches.some((b) => b.name === branchName);
    }
    return false;
  }

  private updateSelectedRowStyles(): void {
    const layout = this.currentLayout;
    if (!layout) return;
    for (const row of layout.rows) {
      const node = this.dagRowEls.get(row.id);
      if (node) {
        node.classList.toggle('is-selected', this.isRowSelected(row));
      }
    }
  }

  private computeTriggerSelector(trigger: HTMLElement): string | null {
    const esc = (val: string): string =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(val)
        : val.replace(/["\\]/g, '\\$&');
    const rowId = trigger.dataset.rowId;
    if (rowId) return `.dag-row[data-row-id="${esc(rowId)}"]`;
    const boardSlug = trigger.dataset.boardWorkflowSlug;
    if (boardSlug) return `[data-board-workflow-slug="${esc(boardSlug)}"]`;
    const matrixRow = trigger.closest<HTMLElement>('[data-matrix-row-id]');
    if (matrixRow?.dataset.matrixRowId) {
      return `[data-matrix-row-id="${esc(matrixRow.dataset.matrixRowId)}"] .matrix-inspect-btn`;
    }
    return null;
  }

  private openDrawer(item: SelectedItem, trigger: HTMLElement): void {
    this.selectedItem = item;
    this.lastTriggerEl = trigger;
    this.lastTriggerSelector = this.computeTriggerSelector(trigger);
    this.renderDrawerContents(item);
    this.updateSelectedRowStyles();
    if (!this.drawerDialog.open) {
      this.drawerDialog.showModal();
    }
  }

  private renderDrawerContents(item: SelectedItem): void {
    const snap = this.snapshot;
    if (!snap) return;

    if (item.kind === 'workflow') {
      const wf = snap.workflows.find((w) => w.slug === item.slug);
      if (wf) {
        this.renderWorkflowDrawer(snap, wf);
        return;
      }
    } else if (item.kind === 'branch') {
      const branch = snap.branches.find((b) => b.name === item.name);
      if (branch) {
        this.renderBranchDrawer(snap, branch);
        return;
      }
    } else if (item.kind === 'commit') {
      const commit = snap.commits.find((c) => c.sha === item.sha);
      if (commit) {
        this.renderCommitDrawer(snap, commit);
        return;
      }
    }

    this.drawerDialog.close();
  }

  private buildDrawerHeader(
    title: string,
    badges: (Node | null)[],
    reviewDocUrl?: string,
  ): HTMLElement {
    const t = this.t;
    const actions: (Node | null)[] = [
      this.renderReviewDocLink(reviewDocUrl),
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn',
          'aria-label': t.closeDrawer,
          on: { click: () => this.drawerDialog.close() },
        },
        icon('x', 15),
      ),
    ];

    return el(
      'div',
      { className: 'drawer-header' },
      el(
        'div',
        { className: 'drawer-title-col' },
        el('h1', { id: 'drawer-title', className: 'drawer-title', text: title }),
        el('div', { className: 'drawer-badges' }, ...badges),
      ),
      el('div', { className: 'drawer-header-actions' }, ...actions),
    );
  }

  private renderWorkflowDrawer(snap: GitGraphSnapshot, wf: GitGraphWorkflowItem): void {
    const t = this.t;
    const badges: (Node | null)[] = [
      el('span', { className: `pill ${stagePillClass(wf.stage)}`, text: wf.stageLabel || wf.stage }),
      el('span', { className: 'branch-chip mono', text: wf.slug }),
      wf.branch
        ? el('span', { className: 'branch-chip is-workflow mono' }, icon('git-branch', 11), wf.branch)
        : null,
    ];
    if (wf.riskTier) {
      const tierClass =
        wf.riskTier === 'red'
          ? 'pill-rose'
          : wf.riskTier === 'yellow'
            ? 'pill-amber'
            : 'pill-emerald';
      badges.push(el('span', { className: `pill ${tierClass}`, text: wf.riskTier.toUpperCase() }));
    }
    if (wf.dirtyFileCount && wf.dirtyFileCount > 0) {
      badges.push(
        el('span', { className: 'pill pill-amber', text: t.dirtyFiles(wf.dirtyFileCount) }),
      );
    }

    const bodySections: (Node | null)[] = [];

    // 1. Merge Decision & Readiness Card (macro decision signals first)
    const readiness = wf.mergeReadiness;
    const targetBranch = readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snap.defaultBranch;
    const baseRef = wf.baseRef ?? snap.defaultBranch;
    const baseShort = wf.baseSha ? `@${wf.baseSha.slice(0, 7)}` : '';

    if (readiness || wf.isActive || isNeedsDecisionStage(wf.stage)) {
      const badge = mergeReadinessBadge(
        readiness?.status,
        readiness?.conflictFiles.length ?? 0,
        t,
      );
      const cardClass =
        readiness?.status === 'conflict' || wf.stage === 'blocked'
          ? 'readiness-card is-conflict'
          : readiness?.status === 'clean' || readiness?.status === 'fast_forward'
            ? 'readiness-card is-clean'
            : 'readiness-card';

      const mergeCommand = `@SpecOvO merge ${wf.slug} into ${targetBranch}`;
      const codeEl = el('code', { className: 'mono', text: mergeCommand });
      const copyBtn = el(
        'button',
        {
          type: 'button',
          className: 'primary-action-btn',
          dataset: { action: 'copy-merge-instruction' },
          on: {
            click: async () => {
              const copied = await copyTextToClipboard(mergeCommand, codeEl);
              const feedback = copied ? t.copied : t.selectToCopy;
              copyBtn.replaceChildren(icon('check', 13), feedback);
              this.announce(`${feedback}: ${mergeCommand}`);
              window.setTimeout(() => {
                if (copyBtn.isConnected) {
                  copyBtn.replaceChildren(icon('copy', 13), t.copyMergePrompt);
                }
              }, 1800);
            },
          },
        },
        icon('copy', 13),
        t.copyMergePrompt,
      );

      bodySections.push(
        el(
          'section',
          { className: 'drawer-section' },
          el('h2', { className: 'drawer-section-title', text: t.mergeDecisionHeading }),
          el(
            'div',
            { className: cardClass },
            el(
              'div',
              { className: 'readiness-route' },
              el('span', { className: 'mono', text: `${baseRef}${baseShort} → ${targetBranch}` }),
              el(
                'div',
                { className: 'drawer-badges' },
                readiness
                  ? el('span', {
                      className: 'pill mono',
                      text: `+${readiness.aheadCount} / -${readiness.behindCount}`,
                    })
                  : null,
                el('span', { className: `pill ${badge.className}`, text: badge.label }),
              ),
            ),
            readiness && readiness.conflictFiles.length > 0
              ? el(
                  'div',
                  { className: 'readiness-files-box' },
                  el(
                    'div',
                    { className: 'readiness-files-title conflict' },
                    icon('alert-triangle', 13),
                    t.conflictListHeading,
                  ),
                  el(
                    'ul',
                    { className: 'file-path-list mono' },
                    ...readiness.conflictFiles.map((f) => el('li', { text: f })),
                  ),
                )
              : null,
            readiness && readiness.overlappingFiles.length > 0
              ? el(
                  'div',
                  { className: 'readiness-files-box' },
                  el(
                    'div',
                    { className: 'readiness-files-title overlap' },
                    icon('layers', 13),
                    `${t.overlapListHeading} (${readiness.overlappingSlugs.join(', ')})`,
                  ),
                  el(
                    'ul',
                    { className: 'file-path-list mono' },
                    ...readiness.overlappingFiles.map((f) => el('li', { text: f })),
                  ),
                )
              : null,
            el('div', { className: 'copy-prompt-row' }, codeEl, copyBtn),
          ),
        ),
      );
    }

    // 2. Overview metadata
    bodySections.push(
      el(
        'section',
        { className: 'drawer-section' },
        el('h2', { className: 'drawer-section-title', text: t.metadataHeading }),
        el(
          'div',
          { className: 'meta-kv-grid' },
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.requesterLabel }),
            el('div', { className: 'meta-kv-val' }, ownerChip(wf.requester) ?? '—'),
          ),
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.stageLabel }),
            el('span', {
              className: 'meta-kv-val',
              text: `${wf.stageLabel || wf.stage}${wf.revisionRound ? ` · R${wf.revisionRound}` : ''}`,
            }),
          ),
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.baseTargetLabel }),
            el('span', { className: 'meta-kv-val mono', text: `${baseRef} → ${targetBranch}` }),
          ),
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.coderReviewerLabel }),
            el('span', {
              className: 'meta-kv-val mono',
              text:
                wf.coderLabel || wf.reviewerLabel
                  ? `${wf.coderLabel ?? '—'} / ${wf.reviewerLabel ?? '—'}`
                  : '—',
            }),
          ),
        ),
      ),
    );

    // 3. Constituent Commits
    const commitBySha = new Map(snap.commits.map((c) => [c.sha, c]));
    const spanCommits: GitGraphCommitNode[] = [];
    const seen = new Set<string>();
    const candidateShas = [
      ...wf.spanCommitShas,
      ...(wf.headSha ? [wf.headSha] : []),
      ...(wf.commitSha ? [wf.commitSha] : []),
      ...(wf.revertCommitSha ? [wf.revertCommitSha] : []),
    ];
    for (const sha of candidateShas) {
      if (seen.has(sha)) continue;
      const found = commitBySha.get(sha);
      if (found) {
        seen.add(sha);
        spanCommits.push(found);
      }
    }
    if (spanCommits.length > 0) {
      bodySections.push(this.renderCommitListSection(t.commitsHeading, spanCommits));
    }

    // 4. Dirty & Changed Files Diffstat
    if (wf.dirtyFiles && wf.dirtyFiles.length > 0) {
      bodySections.push(this.renderDiffstatSection(t.dirtyFilesHeading, wf.dirtyFiles));
    }

    const aggregatedFiles = this.aggregateCommitFiles(spanCommits);
    if (aggregatedFiles.length > 0) {
      bodySections.push(this.renderDiffstatSection(t.changedFilesHeading, aggregatedFiles));
    }

    // 5. Optional collapsible tasks breakdown tucked neatly at the bottom of the drawer
    if (wf.tasksChecklist && wf.tasksChecklist.length > 0) {
      const doneCount = wf.tasksDone ?? wf.tasksChecklist.filter((i) => i.done).length;
      const totalCount = wf.tasksTotal ?? wf.tasksChecklist.length;
      bodySections.push(
        el(
          'details',
          { className: 'drawer-details-disclosure' },
          el('summary', {
            className: 'drawer-details-summary tabular',
            text: t.tasksDetailSummary(doneCount, totalCount),
          }),
          el(
            'ul',
            { className: 'checklist-list' },
            ...wf.tasksChecklist.map((item) => {
              const trimmedText = item.text.trim();
              const escapedId = item.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const prefixRe = new RegExp(`^${escapedId}(?:[.:)\\-]\\s*|\\s+)`);
              const displayText = prefixRe.test(trimmedText)
                ? trimmedText.replace(prefixRe, '')
                : trimmedText;
              return el(
                'li',
                { className: `checklist-item${item.done ? ' is-done' : ''}` },
                el(
                  'span',
                  { className: `checklist-mark ${item.done ? 'done' : 'todo'}`, 'aria-hidden': 'true' },
                  item.done ? icon('check', 11) : null,
                ),
                el('span', { className: 'mono', text: item.id }),
                el('span', { text: displayText }),
              );
            }),
          ),
        ),
      );
    }

    this.drawerDialog.replaceChildren(
      this.buildDrawerHeader(wf.title || wf.slug, badges, wf.reviewDocUrl),
      el('div', { className: 'drawer-body' }, ...bodySections),
    );
  }

  private renderBranchDrawer(snap: GitGraphSnapshot, branch: GitGraphBranchInfo): void {
    const t = this.t;
    const headCommit = snap.commits.find((c) => c.sha === branch.headSha);
    const hasDefaultDiv =
      !branch.isDefault &&
      (typeof branch.aheadOfDefault === 'number' || typeof branch.behindDefault === 'number');
    const defaultStatus = hasDefaultDiv
      ? deriveBranchDivergenceStatus(branch.aheadOfDefault, branch.behindDefault)
      : undefined;
    const defaultBadge = defaultStatus ? mergeReadinessBadge(defaultStatus, 0, t) : null;

    const badges: (Node | null)[] = [
      el('span', { className: `branch-chip${branch.isDefault ? ' is-default' : ''} mono` }, icon('git-branch', 11), branch.name),
      el('span', { className: 'pill', text: branch.kind }),
      defaultBadge ? el('span', { className: `pill ${defaultBadge.className}`, text: defaultBadge.label }) : null,
      branch.upstream
        ? el('span', { className: 'pill mono', text: `↑${branch.aheadOfUpstream ?? 0} ↓${branch.behindUpstream ?? 0} ${branch.upstream}` })
        : null,
    ];

    const bodySections: (Node | null)[] = [];
    if (hasDefaultDiv || branch.upstream) {
      bodySections.push(
        el(
          'section',
          { className: 'drawer-section' },
          el('h2', { className: 'drawer-section-title', text: t.metadataHeading }),
          el(
            'div',
            { className: 'meta-kv-grid' },
            hasDefaultDiv
              ? el(
                  'div',
                  { className: 'meta-kv' },
                  el('span', { className: 'meta-kv-label', text: t.vsDefaultBranch(snap.defaultBranch) }),
                  el('span', {
                    className: 'meta-kv-val mono',
                    text: `+${branch.aheadOfDefault ?? 0} / -${branch.behindDefault ?? 0}`,
                  }),
                )
              : null,
            branch.upstream
              ? el(
                  'div',
                  { className: 'meta-kv' },
                  el('span', { className: 'meta-kv-label', text: t.vsUpstreamLabel }),
                  el('span', {
                    className: 'meta-kv-val mono',
                    text: `${branch.upstream} (↑${branch.aheadOfUpstream ?? 0} ↓${branch.behindUpstream ?? 0})`,
                  }),
                )
              : null,
          ),
        ),
      );
    }

    if (headCommit) {
      bodySections.push(this.renderCommitListSection(t.commitsHeading, [headCommit]));
      if (headCommit.files && headCommit.files.length > 0) {
        bodySections.push(this.renderDiffstatSection(t.changedFilesHeading, headCommit.files));
      }
    }

    this.drawerDialog.replaceChildren(
      this.buildDrawerHeader(branch.name, badges),
      el('div', { className: 'drawer-body' }, ...bodySections),
    );
  }

  private renderCommitDrawer(snap: GitGraphSnapshot, commit: GitGraphCommitNode): void {
    const t = this.t;
    const wf = commit.workflowSlug
      ? snap.workflows.find((w) => w.slug === commit.workflowSlug)
      : undefined;
    const badges: (Node | null)[] = [
      el('span', { className: 'dag-sha mono', text: commit.shortSha }),
      ...commit.refs.map((ref) => el('span', { className: 'branch-chip mono', text: ref })),
    ];

    const shaCopyBtn = this.makeShaCopyButton(commit.sha, commit.shortSha);
    const bodySections: (Node | null)[] = [
      el(
        'section',
        { className: 'drawer-section' },
        el('h2', { className: 'drawer-section-title', text: t.metadataHeading }),
        el(
          'div',
          { className: 'meta-kv-grid' },
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.authorLabel }),
            el('div', { className: 'meta-kv-val' }, ownerChip(commit.authorName) ?? '—'),
          ),
          el(
            'div',
            { className: 'meta-kv' },
            el('span', { className: 'meta-kv-label', text: t.commitShaLabel }),
            shaCopyBtn,
          ),
        ),
      ),
      commit.files && commit.files.length > 0
        ? this.renderDiffstatSection(t.changedFilesHeading, commit.files)
        : el('p', { className: 'empty-state-body', text: t.noFilesRecorded }),
    ];

    this.drawerDialog.replaceChildren(
      this.buildDrawerHeader(commit.subject, badges, wf?.reviewDocUrl),
      el('div', { className: 'drawer-body' }, ...bodySections),
    );
  }

  private makeShaCopyButton(fullSha: string, shortSha: string): HTMLElement {
    const t = this.t;
    const shaLabel = el('span', { text: shortSha });
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'sha-copy-btn mono',
        'aria-label': `${t.copySha} ${shortSha}`,
        on: {
          click: async () => {
            const copied = await copyTextToClipboard(fullSha, shaLabel);
            const feedback = copied ? t.copied : t.selectToCopy;
            btn.replaceChildren(icon('check', 11), feedback);
            this.announce(`${feedback}: ${shortSha}`);
            window.setTimeout(() => {
              if (btn.isConnected) {
                btn.replaceChildren(icon('copy', 11), shaLabel);
              }
            }, 1500);
          },
        },
      },
      icon('copy', 11),
      shaLabel,
    );
    return btn;
  }

  private renderCommitListSection(heading: string, commits: GitGraphCommitNode[]): HTMLElement {
    return el(
      'section',
      { className: 'drawer-section' },
      el('h2', { className: 'drawer-section-title tabular', text: `${heading} (${commits.length})` }),
      el(
        'ul',
        { className: 'commit-list' },
        ...commits.map((c) =>
          el(
            'li',
            { className: 'commit-card' },
            el(
              'div',
              { className: 'commit-card-top' },
              el('span', { className: 'commit-card-subject', text: c.subject }),
              this.makeShaCopyButton(c.sha, c.shortSha),
            ),
            el(
              'div',
              { className: 'commit-card-meta' },
              el('span', { text: c.authorName }),
              el('span', { text: '·' }),
              el('span', { className: 'tabular', text: formatRelativeTime(c.timestamp, this.locale) }),
            ),
          ),
        ),
      ),
    );
  }

  private renderDiffstatSection(heading: string, files: GitGraphFileChange[]): HTMLElement {
    return el(
      'section',
      { className: 'drawer-section' },
      el('h2', { className: 'drawer-section-title tabular', text: `${heading} (${files.length})` }),
      el(
        'ul',
        { className: 'diff-list' },
        ...files.map((file) => {
          const adds = file.additions ?? 0;
          const dels = file.deletions ?? 0;
          const total = adds + dels;
          const addPct = total > 0 ? Math.round((adds / total) * 100) : 0;
          const delPct = total > 0 ? 100 - addPct : 0;

          return el(
            'li',
            { className: 'diff-row' },
            el(
              'div',
              { className: 'diff-left' },
              el('span', { className: `diff-status ${file.status} mono`, text: file.status }),
              el('span', { className: 'diff-path mono', text: file.path, title: file.path }),
            ),
            total > 0
              ? el(
                  'div',
                  { className: 'diff-stat mono' },
                  adds > 0 ? el('span', { className: 'diff-add', text: `+${adds}` }) : null,
                  dels > 0 ? el('span', { className: 'diff-del', text: `-${dels}` }) : null,
                  el(
                    'span',
                    { className: 'diff-bar', 'aria-hidden': 'true' },
                    addPct > 0 ? el('span', { className: 'diff-bar-add', style: { width: `${addPct}%` } }) : null,
                    delPct > 0 ? el('span', { className: 'diff-bar-del', style: { width: `${delPct}%` } }) : null,
                  ),
                )
              : null,
          );
        }),
      ),
    );
  }

  private aggregateCommitFiles(commits: GitGraphCommitNode[]): GitGraphFileChange[] {
    const byPath = new Map<string, GitGraphFileChange>();
    for (const c of commits) {
      if (!c.files) continue;
      for (const f of c.files) {
        const prev = byPath.get(f.path);
        if (!prev) {
          byPath.set(f.path, { ...f });
        } else {
          byPath.set(f.path, {
            path: f.path,
            status: prev.status,
            additions: (prev.additions ?? 0) + (f.additions ?? 0),
            deletions: (prev.deletions ?? 0) + (f.deletions ?? 0),
          });
        }
      }
    }
    return Array.from(byPath.values());
  }
}

const rootEl = document.getElementById('app');
if (rootEl) {
  ensureStylesApplied(rootEl);
  const app = new GitGraphApp(rootEl);
  void app.mount();
}

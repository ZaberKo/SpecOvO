import { initializeHostBridge, type HostBridge } from './blockit-bridge.js';
import { clear, copyTextToClipboard, el, formatRelativeTime, icon, svgEl } from './dom.js';
import {
  buildBranchMatrix,
  computeGraphLayout,
  deriveBranchDivergenceStatus,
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

const ROW_HEIGHT = 44;
const LANE_SPACING = 18;
const RAIL_PAD_LEFT = 18;
const RAIL_PAD_RIGHT = 16;

type SelectedItem =
  | { kind: 'workflow'; slug: string }
  | { kind: 'commit'; sha: string }
  | { kind: 'branch'; name: string };

interface CopyStrings {
  synced: string;
  graphView: string;
  matrixView: string;
  filterAll: string;
  filterActive: string;
  filterBranches: string;
  filterWorkflows: string;
  searchLabel: string;
  searchPlaceholder: string;
  clearSearch: string;
  activeWorktreesHeading: string;
  dagHeading: string;
  legendTrunk: string;
  legendWorktree: string;
  legendCapsule: string;
  legendBranch: string;
  reviewDoc: string;
  commitsCount: (n: number) => string;
  dirtyFiles: (n: number) => string;
  fastForward: string;
  mergeable: string;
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
  colTasks: string;
  colUpdated: string;
  colAction: string;
  inspect: string;
  closeDrawer: string;
  mergeDecisionHeading: string;
  copyMergePrompt: string;
  copied: string;
  conflictListHeading: string;
  overlapListHeading: string;
  tasksHeading: string;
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
}

const I18N: Record<UiLocale, CopyStrings> = {
  'en-US': {
    synced: 'Synced',
    graphView: 'Graph',
    matrixView: 'Branches & Matrix',
    filterAll: 'All',
    filterActive: 'Active Worktrees',
    filterBranches: 'Branches',
    filterWorkflows: 'Workflows',
    searchLabel: 'Filter branches, workflows, commits, or files',
    searchPlaceholder: 'Filter branches, commits…',
    clearSearch: 'Clear search',
    activeWorktreesHeading: 'Active Worktrees · Merge Readiness',
    dagHeading: 'Topological Git Graph',
    legendTrunk: 'Default trunk',
    legendWorktree: 'Active worktree',
    legendCapsule: 'Workflow capsule',
    legendBranch: 'Branch',
    reviewDoc: 'Review Doc',
    commitsCount: (n) => (n === 1 ? '1 commit' : `${n} commits`),
    dirtyFiles: (n) => `${n} dirty`,
    fastForward: 'Fast-Forward Ready',
    mergeable: 'Mergeable',
    upToDate: 'Up to Date',
    diverged: 'Diverged',
    behind: 'Behind',
    conflictFiles: (n) => (n === 1 ? 'Conflict · 1 file' : `Conflict · ${n} files`),
    statusUnknown: 'Precheck pending',
    overlapWith: (slugs) => `Overlap · ${slugs.join(', ')}`,
    vsDefaultBranch: (branch) => `vs ${branch}`,
    vsUpstreamLabel: 'Upstream sync',
    emptyRepoTitle: 'Repository has no commits yet',
    emptyRepoBody: 'Make your first commit or start a SpecOvO workflow in Feishu to populate the interactive Git Graph.',
    waitingHostTitle: 'Waiting for Project Board Git Graph sync',
    waitingHostBody: 'SpecOvO will populate the live Git Graph automatically once the Project Board data block is synchronized.',
    emptyFilterTitle: 'No matching branches, workflows, or commits',
    emptyFilterBody: 'Try clearing the search query or switching back to the All filter.',
    truncatedHistoryNotice: 'Showing the most recent commits and all active branches/worktrees to stay within Feishu Docs payload limits.',
    matrixCaption: 'Branches and active workflow worktrees comparison matrix',
    colBranch: 'Branch / Worktree',
    colRoute: 'Base → Target',
    colAheadBehind: 'Divergence',
    colReadiness: 'Merge Readiness',
    colTasks: 'Tasks',
    colUpdated: 'Updated',
    colAction: 'Inspect',
    inspect: 'Inspect',
    closeDrawer: 'Close details',
    mergeDecisionHeading: 'Merge Decision & Readiness',
    copyMergePrompt: 'Copy Merge Instruction',
    copied: 'Copied',
    conflictListHeading: 'Conflicting files against target branch',
    overlapListHeading: 'Overlapping files with active sibling worktrees',
    tasksHeading: 'tasks.md Checklist',
    commitsHeading: 'Constituent Commits',
    dirtyFilesHeading: 'Uncommitted Working Tree Changes',
    changedFilesHeading: 'Changed Files',
    metadataHeading: 'Details',
    requesterLabel: 'Requester',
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
  },
  'zh-CN': {
    synced: '已同步',
    graphView: '拓扑图',
    matrixView: '分支与矩阵',
    filterAll: '全部',
    filterActive: '活跃工作树',
    filterBranches: '分支',
    filterWorkflows: '工作流',
    searchLabel: '搜索分支、工作流、提交或文件路径',
    searchPlaceholder: '搜索分支、工作流或提交…',
    clearSearch: '清空搜索',
    activeWorktreesHeading: '活跃工作树 · 合并就绪度',
    dagHeading: 'Git 拓扑提交图',
    legendTrunk: '主干分支',
    legendWorktree: '活跃工作树',
    legendCapsule: '工作流胶囊',
    legendBranch: '分支',
    reviewDoc: '评审文档',
    commitsCount: (n) => `${n} 个提交`,
    dirtyFiles: (n) => `${n} 未提交`,
    fastForward: '可快进合并',
    mergeable: '可无冲突合并',
    upToDate: '已同步最新',
    diverged: '已分叉',
    behind: '落后主干',
    conflictFiles: (n) => `冲突 · ${n} 个文件`,
    statusUnknown: '待预检',
    overlapWith: (slugs) => `重叠 · ${slugs.join(', ')}`,
    vsDefaultBranch: (branch) => `相对 ${branch}`,
    vsUpstreamLabel: '上游同步',
    emptyRepoTitle: '当前仓库暂无提交记录',
    emptyRepoBody: '完成首次提交或在飞书群中启动 SpecOvO 工作流后，此处将自动呈现交互式 Git 拓扑图。',
    waitingHostTitle: '正在等待项目看板 Git 拓扑数据同步',
    waitingHostBody: 'SpecOvO 完成项目看板数据块同步后，此处将自动呈现最新分支与工作树状态。',
    emptyFilterTitle: '没有匹配的分支、工作流或提交',
    emptyFilterBody: '请尝试清空搜索关键词，或切换回“全部”视图。',
    truncatedHistoryNotice: '为满足飞书文档块体积限制，已优先保留全部分支、活跃工作树与近期提交历史。',
    matrixCaption: '全部分支与活跃工作树合并状态对比矩阵',
    colBranch: '分支 / 工作树',
    colRoute: '基准 → 目标',
    colAheadBehind: '领先 / 落后',
    colReadiness: '合并就绪度',
    colTasks: '任务进度',
    colUpdated: '更新时间',
    colAction: '详情',
    inspect: '查看',
    closeDrawer: '关闭详情',
    mergeDecisionHeading: '合并决策与冲突预检',
    copyMergePrompt: '复制合并指令',
    copied: '已复制',
    conflictListHeading: '与目标分支冲突的文件',
    overlapListHeading: '与其他活跃工作树重叠修改的文件',
    tasksHeading: 'tasks.md 任务清单',
    commitsHeading: '包含的提交',
    dirtyFilesHeading: '工作区未提交变更',
    changedFilesHeading: '变更文件列表',
    metadataHeading: '基础信息',
    requesterLabel: '发起人',
    stageLabel: '当前阶段',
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
      return { label: t.mergeable, className: 'pill-emerald' };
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

export class GitGraphApp {
  private readonly root: HTMLElement;
  private bridge: HostBridge | null = null;
  private snapshot: GitGraphSnapshot | null = null;
  private currentLayout: GraphLayoutResult | null = null;

  private viewMode: ViewMode = 'graph';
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

    if (typeof ResizeObserver !== 'undefined') {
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
    } else if (this.themePreference === 'dark') {
      resolvedScheme = 'dark';
      document.documentElement.dataset.theme = 'dark';
    } else {
      // Auto mode follows Feishu host dark mode signal
      resolvedScheme = this.hostDarkMode ? 'dark' : 'light';
      document.documentElement.dataset.theme = this.hostDarkMode ? 'dark' : 'light';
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

  private setupDialogBehavior(): void {
    // Fallback light-dismiss for browsers without native `closedby="any"` support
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
        this.renderMain();
        return;
      }

      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        !isEditable &&
        !this.drawerDialog.open &&
        this.viewMode === 'graph'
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
    const layoutCounts = snap
      ? computeGraphLayout(snap, {
          filterMode: 'all',
          searchQuery: '',
          expandedCapsules: this.expandedCapsules,
        }).counts
      : { all: 0, active: 0, branches: 0, workflows: 0 };

    const brand = el(
      'div',
      { className: 'topbar-brand' },
      el('span', { className: 'brand-mark' }, icon('folder-git', 14)),
      el('h1', { className: 'project-title', text: snap?.project ?? 'SpecOvO' }),
      snap?.defaultBranch
        ? el(
            'span',
            { className: 'default-branch-pill mono' },
            icon('git-branch', 12),
            snap.defaultBranch,
          )
        : null,
      snap
        ? el(
            'span',
            { className: `sync-badge${this.isSyncPulsing ? ' is-pulsing' : ''}` },
            el('span', { className: 'sync-dot', 'aria-hidden': 'true' }),
            `${t.synced} · ${formatRelativeTime(snap.syncedAt, this.locale)}`,
          )
        : null,
    );

    const viewSwitch = el(
      'div',
      { className: 'segmented-group', role: 'group', 'aria-label': 'View mode' },
      el(
        'button',
        {
          type: 'button',
          className: 'seg-btn',
          'aria-pressed': String(this.viewMode === 'graph'),
          on: {
            click: () => {
              if (this.viewMode !== 'graph') {
                this.viewMode = 'graph';
                this.renderTopbar();
                this.renderMain();
              }
            },
          },
        },
        icon('git-branch', 13),
        t.graphView,
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'seg-btn',
          'aria-pressed': String(this.viewMode === 'matrix'),
          on: {
            click: () => {
              if (this.viewMode !== 'matrix') {
                this.viewMode = 'matrix';
                this.renderTopbar();
                this.renderMain();
              }
            },
          },
        },
        icon('table', 13),
        t.matrixView,
      ),
    );

    const filterGroup =
      this.viewMode === 'graph'
        ? el(
            'div',
            { className: 'segmented-group', role: 'group', 'aria-label': 'Graph filter' },
            ...([
              ['all', t.filterAll, layoutCounts.all],
              ['active', t.filterActive, layoutCounts.active],
              ['branches', t.filterBranches, layoutCounts.branches],
              ['workflows', t.filterWorkflows, layoutCounts.workflows],
            ] as const).map(([mode, label, count]) =>
              el(
                'button',
                {
                  type: 'button',
                  className: 'seg-btn',
                  'aria-pressed': String(this.filterMode === mode),
                  on: {
                    click: () => {
                      this.filterMode = mode;
                      this.renderTopbar();
                      this.renderMain();
                    },
                  },
                },
                label,
                el('span', { className: 'seg-count tabular', text: String(count) }),
              ),
            ),
          )
        : null;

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

    const fsBtn = el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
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
    );

    const controls = el(
      'div',
      { className: 'topbar-controls' },
      viewSwitch,
      filterGroup,
      searchBox,
      localeBtn,
      themeBtn,
      fsBtn,
    );

    this.topbarHost.replaceChildren(brand, controls);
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
          { className: 'dag-panel' },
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
          { className: 'dag-panel' },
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

    const sections: HTMLElement[] = [];

    const activeWorkflows = snap.workflows.filter((w) => w.isActive);
    if (activeWorkflows.length > 0 && this.viewMode === 'graph') {
      sections.push(this.renderActiveWorktreeStrip(activeWorkflows));
    }

    if (this.viewMode === 'matrix') {
      sections.push(this.renderBranchMatrix(snap));
    } else {
      sections.push(this.renderDagPanel(snap));
    }

    this.mainHost.replaceChildren(...sections);
  }

  private renderActiveWorktreeStrip(activeWorkflows: GitGraphWorkflowItem[]): HTMLElement {
    const t = this.t;
    const cards = activeWorkflows.map((wf) => {
      const readiness = wf.mergeReadiness;
      const badge = mergeReadinessBadge(
        readiness?.status,
        readiness?.conflictFiles.length ?? 0,
        t,
      );
      const baseRef = wf.baseRef ?? this.snapshot?.defaultBranch ?? 'main';
      const baseShort = wf.baseSha ? `@${wf.baseSha.slice(0, 7)}` : '';
      const targetBranch = readiness?.targetBranch ?? wf.targetBranch ?? baseRef;
      const hasProgress = typeof wf.tasksTotal === 'number' && wf.tasksTotal > 0;
      const pct = hasProgress
        ? Math.min(100, Math.round(((wf.tasksDone ?? 0) / wf.tasksTotal!) * 100))
        : 0;

      const card = el(
        'button',
        {
          type: 'button',
          className: 'worktree-card',
          dataset: {
            workflowSlug: wf.slug,
            readiness: readiness?.status ?? 'unknown',
          },
          on: {
            click: (e) => {
              this.openDrawer({ kind: 'workflow', slug: wf.slug }, e.currentTarget as HTMLElement);
            },
            mouseenter: () => this.applyLineageHighlight(`worktree:${wf.slug}`),
            mouseleave: () => this.applyLineageHighlight(null),
            focus: () => this.applyLineageHighlight(`worktree:${wf.slug}`),
            blur: () => this.applyLineageHighlight(null),
          },
        },
        el(
          'div',
          { className: 'wt-card-top' },
          el(
            'div',
            { className: 'wt-card-title-group' },
            el('span', { className: 'wt-card-title', text: wf.title || wf.slug }),
            el('span', { className: 'wt-card-slug mono', text: wf.slug }),
          ),
          el('span', {
            className: `pill ${stagePillClass(wf.stage)}`,
            text: wf.stageLabel || wf.stage,
          }),
        ),
        el(
          'div',
          { className: 'wt-card-meta' },
          el('span', {
            className: 'mono',
            text: `${baseRef}${baseShort} → ${targetBranch}`,
          }),
          readiness
            ? el('span', {
                className: 'pill mono',
                text: `+${readiness.aheadCount} / -${readiness.behindCount}`,
              })
            : null,
          wf.dirtyFileCount && wf.dirtyFileCount > 0
            ? el('span', {
                className: 'pill pill-amber',
                text: t.dirtyFiles(wf.dirtyFileCount),
              })
            : null,
        ),
        el(
          'div',
          { className: 'wt-card-footer' },
          el(
            'div',
            { className: 'drawer-badges' },
            el(
              'span',
              { className: `pill ${badge.className}` },
              icon(
                readiness?.status === 'conflict' ? 'alert-triangle' : 'check-circle',
                11,
              ),
              badge.label,
            ),
            readiness && readiness.overlappingSlugs.length > 0
              ? el('span', {
                  className: 'pill pill-amber',
                  text: t.overlapWith(readiness.overlappingSlugs),
                })
              : null,
          ),
          hasProgress
            ? el(
                'span',
                { className: 'mini-progress tabular' },
                el(
                  'span',
                  { className: 'mini-progress-track', 'aria-hidden': 'true' },
                  el('span', {
                    className: 'mini-progress-fill',
                    style: { width: `${pct}%` },
                  }),
                ),
                `${wf.tasksDone ?? 0}/${wf.tasksTotal}`,
              )
            : null,
        ),
      );
      return card;
    });

    return el(
      'section',
      { className: 'worktree-strip', 'aria-labelledby': 'active-worktrees-heading' },
      el(
        'div',
        { className: 'section-heading-row' },
        el('h2', {
          id: 'active-worktrees-heading',
          className: 'section-heading',
          text: `${t.activeWorktreesHeading} (${activeWorkflows.length})`,
        }),
      ),
      el('div', { className: 'worktree-grid' }, ...cards),
    );
  }

  private renderDagPanel(snap: GitGraphSnapshot): HTMLElement {
    const t = this.t;
    const layout = computeGraphLayout(snap, {
      filterMode: this.filterMode,
      searchQuery: this.searchQuery,
      expandedCapsules: this.expandedCapsules,
    });
    this.currentLayout = layout;
    this.dagRowEls = new Map();
    this.dagEdgeEls = [];
    this.dagNodeEls = new Map();

    const header = el(
      'div',
      { className: 'dag-panel-header' },
      el('span', { text: `${t.dagHeading} · ${layout.rows.length}` }),
      el(
        'div',
        { className: 'dag-legend', 'aria-hidden': 'true' },
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot trunk' }), t.legendTrunk),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot worktree' }), t.legendWorktree),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot branch' }), t.legendBranch),
        el('span', { className: 'legend-item' }, el('span', { className: 'legend-dot capsule' }), t.legendCapsule),
      ),
    );

    if (layout.rows.length === 0) {
      return el(
        'section',
        { className: 'dag-panel' },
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

    const railWidth = RAIL_PAD_LEFT + Math.max(1, layout.laneCount) * LANE_SPACING + RAIL_PAD_RIGHT;
    const svgHeight = layout.rows.length * ROW_HEIGHT;
    const laneX = (lane: number): number => RAIL_PAD_LEFT + lane * LANE_SPACING;
    const rowY = (idx: number): number => idx * ROW_HEIGHT + ROW_HEIGHT / 2;

    const svg = svgEl('svg', {
      class: 'dag-svg',
      width: railWidth,
      height: svgHeight,
      viewBox: `0 0 ${railWidth} ${svgHeight}`,
      'aria-hidden': 'true',
    });

    // Draw smooth cubic Bezier edges first
    for (const edge of layout.edges) {
      const x1 = laneX(edge.fromLane);
      const y1 = rowY(edge.fromRow);
      const x2 = laneX(edge.toLane);
      const y2 = rowY(edge.toRow);

      let d: string;
      if (x1 === x2) {
        d = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else {
        const dy = y2 - y1;
        const elbow = Math.min(ROW_HEIGHT * 0.85, dy);
        if (edge.fromLane < edge.toLane) {
          // Fork/merge out to a side lane: smooth elbow immediately below fromRow, then vertical rail
          const midY = y1 + elbow;
          d = `M ${x1} ${y1} C ${x1} ${y1 + elbow * 0.55}, ${x2} ${y1 + elbow * 0.45}, ${x2} ${midY} L ${x2} ${y2}`;
        } else {
          // Side branch returning to parent lane: vertical rail down to target row, then smooth elbow in
          const elbowStartY = y2 - elbow;
          d = `M ${x1} ${y1} L ${x1} ${elbowStartY} C ${x1} ${y2 - elbow * 0.45}, ${x2} ${y2 - elbow * 0.55}, ${x2} ${y2}`;
        }
      }

      const path = svgEl('path', {
        d,
        class: `dag-edge${edge.kind === 'dashed' ? ' is-dashed' : ''}`,
        stroke: laneStrokeColor(edge.colorIndex),
        'data-from': edge.fromRowId,
        'data-to': edge.toRowId,
      });
      this.dagEdgeEls.push(path);
      svg.appendChild(path);
    }

    // Draw commit / worktree / capsule nodes on top of edges
    layout.rows.forEach((row, idx) => {
      const cx = laneX(row.lane);
      const cy = rowY(idx);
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
            r: 7,
            fill: 'var(--bg-elevated)',
            stroke,
            'stroke-width': 2.2,
          }),
        );
        g.appendChild(
          svgEl('circle', {
            cx,
            cy,
            r: 3.2,
            fill:
              row.workflow?.mergeReadiness?.status === 'conflict'
                ? 'var(--sem-rose-fg)'
                : stroke,
          }),
        );
      } else if (row.kind === 'capsule') {
        g.appendChild(
          svgEl('rect', {
            x: cx - 6,
            y: cy - 5,
            width: 12,
            height: 10,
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
            r: isMerge ? 5.2 : 4.2,
            fill: isMerge ? 'var(--bg-elevated)' : stroke,
            stroke,
            'stroke-width': isMerge ? 2.2 : 1.5,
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

    return el('section', { className: 'dag-panel' }, header, stage, footer);
  }

  private renderDagRow(row: GraphRow): HTMLElement {
    const t = this.t;
    const classes = ['dag-row'];
    if (row.kind === 'capsule') classes.push('is-capsule');
    if (row.kind === 'worktree') classes.push('is-worktree');
    if (row.capsuleParentSlug) {
      classes.push('is-capsule-member');
      if (row.capsuleMemberLast) classes.push('is-capsule-member-last');
    }
    if (this.isRowSelected(row)) classes.push('is-selected');

    const leftParts: (Node | null)[] = [];

    if (row.kind === 'capsule' && row.workflow) {
      const expanded = Boolean(row.isExpanded);
      const count = row.constituentCommits?.length ?? row.workflow.spanCommitShas.length;
      leftParts.push(
        el(
          'button',
          {
            type: 'button',
            className: 'capsule-toggle-btn',
            'aria-expanded': String(expanded),
            'aria-label': `${expanded ? t.collapseCapsule : t.expandCapsule}: ${row.workflow.slug}`,
            dataset: { capsuleSlug: row.workflow.slug },
            on: {
              click: (e) => {
                e.stopPropagation();
                if (this.expandedCapsules.has(row.workflow!.slug)) {
                  this.expandedCapsules.delete(row.workflow!.slug);
                } else {
                  this.expandedCapsules.add(row.workflow!.slug);
                }
                this.renderMain();
              },
            },
          },
          icon(expanded ? 'chevron-down' : 'chevron-right', 13),
          el('span', { className: 'tabular', text: t.commitsCount(count) }),
        ),
      );
      leftParts.push(
        el('span', {
          className: `pill ${stagePillClass(row.workflow.stage)}`,
          text: row.workflow.stageLabel || row.workflow.stage,
        }),
      );
      leftParts.push(
        el('span', {
          className: 'dag-subject',
          text: row.workflow.title || row.workflow.slug,
        }),
      );
      leftParts.push(
        el('span', { className: 'wt-card-slug mono', text: row.workflow.slug }),
      );
    } else if (row.kind === 'worktree' && row.workflow) {
      const wf = row.workflow;
      leftParts.push(
        el('span', {
          className: `pill ${stagePillClass(wf.stage)}`,
          text: wf.stageLabel || wf.stage,
        }),
      );
      if (wf.branch) {
        leftParts.push(
          el('span', { className: 'branch-chip is-workflow mono' }, icon('git-branch', 11), wf.branch),
        );
      }
      leftParts.push(
        el('span', {
          className: 'dag-subject',
          text: row.commit?.subject || wf.title || wf.slug,
        }),
      );
      if (wf.mergeReadiness) {
        const badge = mergeReadinessBadge(
          wf.mergeReadiness.status,
          wf.mergeReadiness.conflictFiles.length,
          t,
        );
        leftParts.push(el('span', { className: `pill ${badge.className}`, text: badge.label }));
      }
    } else {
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
    }

    const rightParts: (Node | null)[] = [];

    if (row.kind === 'capsule' && row.workflow && isSafeExternalUrl(row.workflow.reviewDocUrl)) {
      const safeUrl = row.workflow.reviewDocUrl;
      rightParts.push(
        el(
          'button',
          {
            type: 'button',
            className: 'inline-doc-btn',
            on: {
              click: (e) => {
                e.stopPropagation();
                void this.bridge?.openExternalUrl(safeUrl);
              },
            },
          },
          t.reviewDoc,
          icon('external-link', 11),
        ),
      );
    }

    const author = row.commit?.authorName ?? row.workflow?.requester ?? '';
    if (author) {
      rightParts.push(el('span', { className: 'dag-author', text: author }));
    }

    const shortSha =
      row.commit?.shortSha ??
      (row.workflow?.headSha ? row.workflow.headSha.slice(0, 7) : undefined);
    if (shortSha) {
      rightParts.push(el('span', { className: 'dag-sha mono', text: shortSha }));
    }

    const timeIso = row.commit?.timestamp ?? row.workflow?.updatedAt;
    if (timeIso) {
      rightParts.push(
        el('span', { className: 'dag-time tabular', text: formatRelativeTime(timeIso, this.locale) }),
      );
    }

    const selectRow = (triggerEl: HTMLElement): void => {
      if ((row.kind === 'worktree' || row.kind === 'capsule') && row.workflow) {
        this.openDrawer({ kind: 'workflow', slug: row.workflow.slug }, triggerEl);
      } else if (row.commit) {
        this.openDrawer({ kind: 'commit', sha: row.commit.sha }, triggerEl);
      }
    };

    const rowEl = el(
      'div',
      {
        className: classes.join(' '),
        role: 'listitem',
        tabIndex: 0,
        dataset: {
          rowId: row.id,
          rowKind: row.kind,
          capsuleStage: row.capsuleParentSlug ? row.workflow?.stage : undefined,
        },
        on: {
          click: (e) => selectRow(e.currentTarget as HTMLElement),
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
      el('div', { className: 'dag-row-left' }, ...leftParts),
      el('div', { className: 'dag-row-right' }, ...rightParts),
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

  private renderBranchMatrix(snap: GitGraphSnapshot): HTMLElement {
    const t = this.t;
    const rows = buildBranchMatrix(snap, this.searchQuery);

    if (rows.length === 0) {
      return el(
        'section',
        { className: 'dag-panel' },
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
          el('th', { scope: 'col', text: t.colTasks }),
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

    const tasksCell =
      typeof row.tasksTotal === 'number' && row.tasksTotal > 0
        ? el('span', { className: 'mono', text: `${row.tasksDone ?? 0}/${row.tasksTotal}` })
        : el('span', { text: '—' });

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
          row.dirtyFileCount && row.dirtyFileCount > 0
            ? el('span', { className: 'pill pill-amber', text: t.dirtyFiles(row.dirtyFileCount) })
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
      el('td', { dataset: { label: t.colTasks } }, tasksCell),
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
    const wfSlug = trigger.dataset.workflowSlug;
    if (wfSlug) return `.worktree-card[data-workflow-slug="${esc(wfSlug)}"]`;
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

    // Fallback if selected item disappeared after live snapshot
    this.drawerDialog.close();
  }

  private buildDrawerHeader(
    title: string,
    badges: (Node | null)[],
    reviewDocUrl?: string,
  ): HTMLElement {
    const t = this.t;
    const actions: (Node | null)[] = [];
    if (isSafeExternalUrl(reviewDocUrl)) {
      actions.push(
        el(
          'button',
          {
            type: 'button',
            className: 'inline-doc-btn',
            on: {
              click: () => {
                void this.bridge?.openExternalUrl(reviewDocUrl);
              },
            },
          },
          t.reviewDoc,
          icon('external-link', 12),
        ),
      );
    }

    actions.push(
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
    );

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

    const bodySections: (Node | null)[] = [];

    // 1. Merge Decision & Readiness Card
    const readiness = wf.mergeReadiness;
    const targetBranch = readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snap.defaultBranch;
    const baseRef = wf.baseRef ?? snap.defaultBranch;
    const baseShort = wf.baseSha ? `@${wf.baseSha.slice(0, 7)}` : '';

    if (readiness || wf.isActive) {
      const badge = mergeReadinessBadge(
        readiness?.status,
        readiness?.conflictFiles.length ?? 0,
        t,
      );
      const cardClass =
        readiness?.status === 'conflict'
          ? 'readiness-card is-conflict'
          : readiness?.status === 'clean' || readiness?.status === 'fast_forward'
            ? 'readiness-card is-clean'
            : 'readiness-card';

      const mergeCommand = `@SpecOvO merge ${wf.slug} into ${targetBranch}`;
      const copyBtn = el(
        'button',
        {
          type: 'button',
          className: 'primary-action-btn',
          dataset: { action: 'copy-merge-instruction' },
          on: {
            click: async () => {
              await copyTextToClipboard(mergeCommand);
              copyBtn.replaceChildren(icon('check', 13), t.copied);
              this.announce(`${t.copied}: ${mergeCommand}`);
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
            el(
              'div',
              { className: 'copy-prompt-row' },
              el('code', { className: 'mono', text: mergeCommand }),
              copyBtn,
            ),
          ),
        ),
      );
    }

    // 2. Metadata grid
    bodySections.push(
      el(
        'section',
        { className: 'drawer-section' },
        el('h2', { className: 'drawer-section-title', text: t.metadataHeading }),
        el(
          'div',
          { className: 'meta-kv-grid' },
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.requesterLabel }), el('span', { className: 'meta-kv-val', text: wf.requester || '—' })),
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.stageLabel }), el('span', { className: 'meta-kv-val', text: `${wf.stageLabel || wf.stage}${wf.revisionRound ? ` · R${wf.revisionRound}` : ''}` })),
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.baseTargetLabel }), el('span', { className: 'meta-kv-val mono', text: `${baseRef} → ${targetBranch}` })),
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.coderReviewerLabel }), el('span', { className: 'meta-kv-val mono', text: wf.coderLabel || wf.reviewerLabel ? `${wf.coderLabel ?? '—'} / ${wf.reviewerLabel ?? '—'}` : '—' })),
        ),
      ),
    );

    // 3. tasks.md Progress Checklist
    if (wf.tasksChecklist && wf.tasksChecklist.length > 0) {
      const doneCount = wf.tasksDone ?? wf.tasksChecklist.filter((i) => i.done).length;
      const totalCount = wf.tasksTotal ?? wf.tasksChecklist.length;
      bodySections.push(
        el(
          'section',
          { className: 'drawer-section' },
          el('h2', {
            className: 'drawer-section-title tabular',
            text: `${t.tasksHeading} (${doneCount}/${totalCount})`,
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

    // 4. Constituent Commits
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

    // 5. Dirty files & changed files diffstat
    if (wf.dirtyFiles && wf.dirtyFiles.length > 0) {
      bodySections.push(this.renderDiffstatSection(t.dirtyFilesHeading, wf.dirtyFiles));
    }

    const aggregatedFiles = this.aggregateCommitFiles(spanCommits);
    if (aggregatedFiles.length > 0) {
      bodySections.push(this.renderDiffstatSection(t.changedFilesHeading, aggregatedFiles));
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
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.authorLabel }), el('span', { className: 'meta-kv-val', text: commit.authorName || '—' })),
          el('div', { className: 'meta-kv' }, el('span', { className: 'meta-kv-label', text: t.commitShaLabel }), shaCopyBtn),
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
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'sha-copy-btn mono',
        'aria-label': `${t.copySha} ${shortSha}`,
        on: {
          click: async () => {
            await copyTextToClipboard(fullSha);
            btn.replaceChildren(icon('check', 11), t.copied);
            this.announce(`${t.copied}: ${shortSha}`);
            window.setTimeout(() => {
              if (btn.isConnected) {
                btn.replaceChildren(icon('copy', 11), shortSha);
              }
            }, 1500);
          },
        },
      },
      icon('copy', 11),
      shortSha,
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
  const app = new GitGraphApp(rootEl);
  void app.mount();
}

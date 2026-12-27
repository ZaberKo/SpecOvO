<script lang="ts">
  import type { CopyStrings } from '../i18n.js';
  import { formatRelativeTime, formatUtcTime } from '../i18n.js';
  import type { MacroKpiSummary } from '../layout.js';
  import type { GitGraphSnapshot, ThemePreference, UiLocale, ViewMode } from '../types.js';
  import Icon, { type IconName } from './Icon.svelte';

  interface Props {
    snapshot: GitGraphSnapshot | null;
    kpi: MacroKpiSummary;
    viewMode: ViewMode;
    searchQuery: string;
    locale: UiLocale;
    themePreference: ThemePreference;
    isHtml5BlockMode: boolean;
    isFullscreen: boolean;
    isSyncPulsing: boolean;
    t: CopyStrings;
    searchInputEl?: HTMLInputElement | null;
    onSelectView: (mode: ViewMode) => void;
    onSearchChange: (q: string) => void;
    onJumpSection: (section: 'needs-decision' | 'active' | 'history') => void;
    onToggleLocale: () => void;
    onCycleTheme: () => void;
    onToggleFullscreen: () => void;
  }

  let {
    snapshot,
    kpi,
    viewMode,
    searchQuery,
    locale,
    themePreference,
    isHtml5BlockMode,
    isFullscreen,
    isSyncPulsing,
    t,
    searchInputEl = $bindable<HTMLInputElement | null>(null),
    onSelectView,
    onSearchChange,
    onJumpSection,
    onToggleLocale,
    onCycleTheme,
    onToggleFullscreen,
  }: Props = $props();

  const tabOrder: ViewMode[] = ['topology', 'board', 'branches'];

  const tabDefs = $derived<
    Array<{
      mode: ViewMode;
      id: string;
      label: string;
      iconName: IconName;
      count?: number;
      selected: boolean;
    }>
  >([
    {
      mode: 'topology',
      id: 'tab-topology',
      label: t.tabTopology,
      iconName: 'git-branch',
      selected: viewMode === 'topology',
    },
    {
      mode: 'board',
      id: 'tab-board',
      label: t.tabBoard,
      iconName: 'kanban',
      count: snapshot?.workflows.length,
      selected: viewMode === 'board',
    },
    {
      mode: 'branches',
      id: 'tab-branches',
      label: t.tabBranches,
      iconName: 'table',
      count: snapshot ? kpi.branches : undefined,
      selected: viewMode === 'branches',
    },
  ]);

  const themeIcon = $derived<IconName>(
    themePreference === 'light' ? 'sun' : themePreference === 'dark' ? 'moon' : 'monitor',
  );
  const themeLabel = $derived(
    themePreference === 'light'
      ? t.themeLight
      : themePreference === 'dark'
        ? t.themeDark
        : t.themeAuto,
  );

  let tablistEl: HTMLElement | null = $state(null);

  function handleTabKeydown(event: KeyboardEvent, currentMode: ViewMode): void {
    const idx = tabOrder.indexOf(currentMode);
    let nextMode: ViewMode | null = null;
    if (event.key === 'ArrowRight') nextMode = tabOrder[(idx + 1) % tabOrder.length]!;
    else if (event.key === 'ArrowLeft')
      nextMode = tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length]!;
    else if (event.key === 'Home') nextMode = tabOrder[0]!;
    else if (event.key === 'End') nextMode = tabOrder[tabOrder.length - 1]!;
    if (nextMode) {
      event.preventDefault();
      onSelectView(nextMode);
      tablistEl?.querySelector<HTMLElement>(`button[data-view-tab="${nextMode}"]`)?.focus();
    }
  }
</script>

<header class="topbar shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] select-none">
  <!-- Row 1: Brand + KPI jump pills. In html5-block mode, pr-[124px] reserves a dedicated
       safe zone for Feishu Cloud Docs' top-right floating [ Fullscreen ] hover button. -->
  <div
    class={[
      'topbar-row-primary flex items-center justify-between gap-2 min-h-[44px] py-1.5 pl-3.5',
      isHtml5BlockMode ? 'pr-[124px]' : 'pr-3.5',
    ]}
  >
    <div class="topbar-brand flex items-center gap-2 min-w-0">
      <span class="brand-mark inline-flex items-center justify-center w-6 h-6 rounded-md border border-[var(--sem-indigo-bd)] bg-[var(--sem-indigo-bg)] text-[var(--sem-indigo-fg)] shrink-0">
        <Icon name="folder-git" size={14} />
      </span>
      <h1 class="project-title m-0 text-[14px] font-semibold tracking-tight text-[var(--ink-primary)] truncate">
        {snapshot?.project ?? 'SpecOvO'}
      </h1>
      {#if snapshot?.defaultBranch}
        <span class="default-branch-pill mono hidden @[540px]/board:inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)] shrink-0">
          <Icon name="git-branch" size={11} />
          {snapshot.defaultBranch}
        </span>
      {/if}
      {#if snapshot}
        <span
          class={[
            'sync-badge hidden @[660px]/board:inline-flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)] shrink-0',
            isSyncPulsing && 'is-pulsing',
          ]}
          title={formatRelativeTime(snapshot.syncedAt, locale)}
        >
          <span class="sync-dot w-1.5 h-1.5 rounded-full bg-[var(--lane-1)]" aria-hidden="true"></span>
          <span class="tabular">{t.synced} {formatUtcTime(snapshot.syncedAt)}</span>
        </span>
      {/if}
    </div>

    <div class="topbar-right-cluster flex items-center gap-1.5 shrink-0">
      <div class="kpi-bar flex items-center gap-1.5" role="group" aria-label="Project summary">
        {#if kpi.needsAction > 0}
          <button
            type="button"
            class={[
              'kpi-pill inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[11.5px] font-medium cursor-pointer transition-colors hover:brightness-95',
              kpi.hasUrgentNeedsAction
                ? 'bg-[var(--sem-rose-bg)] text-[var(--sem-rose-fg)] border-[var(--sem-rose-bd)]'
                : 'bg-[var(--sem-amber-bg)] text-[var(--sem-amber-fg)] border-[var(--sem-amber-bd)]',
            ]}
            title={t.kpiJumpNeedsAction}
            data-kpi="needs-action"
            onclick={() => onJumpSection('needs-decision')}
          >
            <span class="kpi-label">{t.kpiNeedsAction}</span>
            <span class="kpi-value tabular font-semibold">{kpi.needsAction}</span>
          </button>
        {/if}

        <button
          type="button"
          class={[
            'kpi-pill inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[11.5px] font-medium cursor-pointer transition-colors',
            kpi.active > 0
              ? 'bg-[var(--sem-blue-bg)] text-[var(--sem-blue-fg)] border-[var(--sem-blue-bd)] hover:brightness-95'
              : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] border-[var(--border-hairline)] hover:bg-[var(--bg-hover)]',
          ]}
          title={t.kpiJumpActive}
          data-kpi="active"
          onclick={() => onJumpSection('active')}
        >
          <span class="kpi-label">{t.kpiActive}</span>
          <span class="kpi-value tabular font-semibold">{kpi.active}</span>
        </button>

        <button
          type="button"
          class={[
            'kpi-pill inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[11.5px] font-medium cursor-pointer transition-colors',
            kpi.merged > 0
              ? 'bg-[var(--sem-emerald-bg)] text-[var(--sem-emerald-fg)] border-[var(--sem-emerald-bd)] hover:brightness-95'
              : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] border-[var(--border-hairline)] hover:bg-[var(--bg-hover)]',
          ]}
          title={t.kpiJumpMerged}
          data-kpi="merged"
          onclick={() => onJumpSection('history')}
        >
          <span class="kpi-label">{t.kpiMerged}</span>
          <span class="kpi-value tabular font-semibold">{kpi.merged}</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Row 2 (>= 44px from top): View tabs + Search + [中/EN] & Theme utilities,
       100% below Feishu's floating top-right [ Fullscreen ] hover button! -->
  <div class="topbar-row-secondary flex items-center justify-between gap-2 px-3.5 h-[40px] border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
    <div
      bind:this={tablistEl}
      class="view-tablist flex items-center gap-1 h-full"
      role="tablist"
      aria-label="Project Board views"
    >
      {#each tabDefs as tab (tab.mode)}
        <button
          id={tab.id}
          type="button"
          role="tab"
          tabindex={tab.selected ? 0 : -1}
          aria-selected={String(tab.selected)}
          data-view-tab={tab.mode}
          class={[
            'view-tab-btn relative inline-flex items-center gap-1.5 h-full px-2.5 text-[12.5px] font-medium cursor-pointer whitespace-nowrap transition-colors border-b-2',
            tab.selected
              ? 'text-[var(--ink-primary)] border-[var(--focus-ring)]'
              : 'text-[var(--ink-secondary)] border-transparent hover:text-[var(--ink-primary)]',
          ]}
          onclick={() => onSelectView(tab.mode)}
          onkeydown={(e) => handleTabKeydown(e, tab.mode)}
        >
          <Icon name={tab.iconName} size={13} />
          <span>{tab.label}</span>
          {#if typeof tab.count === 'number'}
            <span class="tab-count tabular inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[var(--bg-pill)] text-[11px] font-medium text-[var(--ink-secondary)]">
              {tab.count}
            </span>
          {/if}
        </button>
      {/each}
    </div>

    <div class="flex items-center gap-1.5 min-w-0 shrink">
      <div class="search-box relative flex items-center w-[170px] @[700px]/board:w-[210px] @[1040px]/board:w-[260px]">
        <label class="sr-only" for="git-graph-search">{t.searchLabel}</label>
        <span class="pointer-events-none absolute left-2 text-[var(--ink-muted)] flex items-center">
          <Icon name="search" size={13} />
        </span>
        <input
          bind:this={searchInputEl}
          id="git-graph-search"
          type="search"
          value={searchQuery}
          placeholder={t.searchPlaceholder}
          class="search-input w-full h-7 pl-7 pr-7 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--focus-ring)] focus:bg-[var(--bg-canvas)] focus:outline-none"
          oninput={(e) => onSearchChange(e.currentTarget.value)}
        />
        {#if !searchQuery}
          <kbd class="search-kbd pointer-events-none absolute right-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[10px] font-mono text-[var(--ink-muted)]">
            /
          </kbd>
        {:else}
          <button
            type="button"
            class="search-clear-btn absolute right-1 inline-flex items-center justify-center w-6 h-6 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            aria-label={t.clearSearch}
            onclick={() => {
              onSearchChange('');
              searchInputEl?.focus();
            }}
          >
            <Icon name="x" size={12} />
          </button>
        {/if}
      </div>

      <div class="topbar-utilities flex items-center gap-1 shrink-0">
        <button
          type="button"
          class="icon-btn min-w-[46px] px-2"
          data-action="toggle-locale"
          title={locale === 'zh-CN' ? 'Switch to English' : '切换为中文'}
          aria-label={locale === 'zh-CN' ? 'Switch to English' : '切换为中文'}
          onclick={onToggleLocale}
        >
          <Icon name="globe" size={13} />
          <span>{locale === 'zh-CN' ? '中' : 'EN'}</span>
        </button>

        <button
          type="button"
          class="icon-btn w-7"
          data-action="toggle-theme"
          data-theme-preference={themePreference}
          title={themeLabel}
          aria-label={themeLabel}
          onclick={onCycleTheme}
        >
          <Icon name={themeIcon} size={14} />
        </button>

        {#if !isHtml5BlockMode}
          <button
            type="button"
            class="icon-btn w-7"
            data-action="toggle-fullscreen"
            title={isFullscreen ? t.fullscreenExit : t.fullscreenEnter}
            aria-label={isFullscreen ? t.fullscreenExit : t.fullscreenEnter}
            onclick={onToggleFullscreen}
          >
            <Icon name={isFullscreen ? 'minimize' : 'maximize'} size={14} />
          </button>
        {/if}
      </div>
    </div>
  </div>
</header>

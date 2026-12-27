<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    detectPreferredLocale,
    initializeHostBridge,
    type HostBridge,
    type HostBridgeMode,
  } from './blockit-bridge.js';
  import BranchesTable from './components/BranchesTable.svelte';
  import Icon from './components/Icon.svelte';
  import InspectorDrawer from './components/InspectorDrawer.svelte';
  import Topbar from './components/Topbar.svelte';
  import TopologyView from './components/TopologyView.svelte';
  import WorkflowsView from './components/WorkflowsView.svelte';
  import { I18N, type SelectedItem } from './i18n.js';
  import { computeMacroKpiSummary } from './layout.js';
  import type {
    GitGraphSnapshot,
    ThemePreference,
    UiLocale,
    ViewMode,
  } from './types.js';

  let snapshot = $state<GitGraphSnapshot | null>(null);
  let viewMode = $state<ViewMode>('topology');
  let searchQuery = $state('');
  let expandedCapsules = $state<Set<string>>(new Set());
  let selectedItem = $state<SelectedItem | null>(null);
  let themePreference = $state<ThemePreference>('auto');
  let hostDarkMode = $state(false);
  let locale = $state<UiLocale>(detectPreferredLocale());
  let bridgeMode = $state<HostBridgeMode>(
    document.documentElement.dataset.embedMode === 'html5-block' ? 'html5-block' : 'standalone',
  );
  let isFullscreen = $state(false);
  let isSyncPulsing = $state(false);
  let liveAnnouncement = $state('');

  let rootEl: HTMLElement | null = $state(null);
  let mainEl: HTMLElement | null = $state(null);
  let searchInputEl: HTMLInputElement | null = $state(null);
  let dialogEl: HTMLDialogElement | null = $state(null);

  let bridge: HostBridge | null = null;
  let syncPulseTimer: number | null = null;
  let lastTriggerEl: HTMLElement | null = null;
  let lastTriggerSelector: string | null = null;

  const t = $derived(I18N[locale]);
  const isHtml5BlockMode = $derived(bridgeMode === 'html5-block');
  const kpi = $derived(
    snapshot
      ? computeMacroKpiSummary(snapshot)
      : { needsAction: 0, hasUrgentNeedsAction: false, active: 0, merged: 0, branches: 0 },
  );

  // Reflect theme preference & resolved dark mode on <html>, #app, and <meta name="color-scheme">
  $effect(() => {
    const resolvedTheme =
      themePreference === 'light'
        ? 'light'
        : themePreference === 'dark'
          ? 'dark'
          : hostDarkMode
            ? 'dark'
            : 'light';

    document.documentElement.dataset.theme = resolvedTheme;
    const appContainer = document.getElementById('app');
    if (appContainer) {
      appContainer.dataset.theme = resolvedTheme;
    }
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = themePreference === 'auto' ? 'light dark' : resolvedTheme;
    }
  });

  // Reflect active UI locale on <html lang>
  $effect(() => {
    document.documentElement.lang = locale === 'zh-CN' ? 'zh-CN' : 'en';
  });

  function announce(msg: string): void {
    liveAnnouncement = '';
    requestAnimationFrame(() => {
      liveAnnouncement = msg;
    });
  }

  function triggerSyncPulse(): void {
    isSyncPulsing = true;
    if (syncPulseTimer !== null) window.clearTimeout(syncPulseTimer);
    syncPulseTimer = window.setTimeout(() => {
      isSyncPulsing = false;
      syncPulseTimer = null;
    }, 1600);
  }

  function isSameSelectedItem(a: SelectedItem | null, b: SelectedItem): boolean {
    if (!a || a.kind !== b.kind) return false;
    if (a.kind === 'workflow' && b.kind === 'workflow') return a.slug === b.slug;
    if (a.kind === 'commit' && b.kind === 'commit') return a.sha === b.sha;
    if (a.kind === 'branch' && b.kind === 'branch') return a.name === b.name;
    return false;
  }

  function computeTriggerSelector(trigger: HTMLElement): string | null {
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
      return `tr[data-matrix-row-id="${esc(matrixRow.dataset.matrixRowId)}"]`;
    }
    return null;
  }

  function handleSelectItem(item: SelectedItem, trigger: HTMLElement): void {
    if (dialogEl?.open && isSameSelectedItem(selectedItem, item)) {
      dialogEl.close();
      return;
    }
    selectedItem = item;
    lastTriggerEl = trigger;
    lastTriggerSelector = computeTriggerSelector(trigger);
    requestAnimationFrame(() => {
      if (trigger.isConnected) {
        trigger.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function handleDrawerClose(): void {
    selectedItem = null;
    const trigger = lastTriggerEl;
    const selector = lastTriggerSelector;
    lastTriggerEl = null;
    lastTriggerSelector = null;
    requestAnimationFrame(() => {
      if (trigger && trigger.isConnected) {
        trigger.focus();
      } else if (selector && rootEl) {
        rootEl.querySelector<HTMLElement>(selector)?.focus();
      }
    });
  }

  function handleToggleCapsule(slug: string): void {
    const next = new Set(expandedCapsules);
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    expandedCapsules = next;
  }

  async function handleJumpSection(section: 'needs-decision' | 'active' | 'history'): Promise<void> {
    viewMode = 'board';
    await tick();
    requestAnimationFrame(() => {
      const target =
        mainEl?.querySelector<HTMLElement>(`[data-board-section="${section}"]`) ??
        mainEl?.querySelector<HTMLElement>('.board-view');
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.classList.remove('is-jump-highlight');
      void target.offsetWidth;
      target.classList.add('is-jump-highlight');
      window.setTimeout(() => {
        target.classList.remove('is-jump-highlight');
      }, 1200);
    });
  }

  function handleToggleLocale(): void {
    locale = locale === 'zh-CN' ? 'en-US' : 'zh-CN';
  }

  function handleCycleTheme(): void {
    const order: ThemePreference[] = ['auto', 'light', 'dark'];
    const idx = order.indexOf(themePreference);
    themePreference = order[(idx + 1) % order.length]!;
  }

  async function handleToggleFullscreen(): Promise<void> {
    const entered = (await bridge?.toggleFullscreen(!isFullscreen)) ?? false;
    isFullscreen = entered;
  }

  function handleOpenExternalUrl(url: string, event: MouseEvent): void {
    if (bridge?.mode === 'feishu') {
      event.preventDefault();
      void bridge.openExternalUrl(url);
    }
  }

  onMount(() => {
    let resizeObserver: ResizeObserver | null = null;
    let destroyed = false;

    const handleGlobalKeydown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);

      if (event.key === 'Escape' && dialogEl?.open) {
        event.preventDefault();
        dialogEl.close();
        return;
      }

      if (event.key === '/' && !isEditable && !dialogEl?.open) {
        event.preventDefault();
        searchInputEl?.focus();
        searchInputEl?.select();
        return;
      }

      if (event.key === 'Escape' && !dialogEl?.open && searchQuery.length > 0) {
        event.preventDefault();
        searchQuery = '';
        return;
      }

      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
        !isEditable &&
        !dialogEl?.open &&
        viewMode === 'topology' &&
        mainEl
      ) {
        const rows = Array.from(mainEl.querySelectorAll<HTMLElement>('.dag-row'));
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
    };

    document.addEventListener('keydown', handleGlobalKeydown);

    void initializeHostBridge({
      onSnapshot: (nextSnap, source) => {
        if (destroyed) return;
        snapshot = nextSnap;
        if (source === 'live') {
          triggerSyncPulse();
        }
      },
      onWaiting: () => {},
      onDarkMode: (isDark) => {
        if (destroyed) return;
        hostDarkMode = isDark;
      },
      onLocale: (nextLocale) => {
        if (destroyed) return;
        locale = nextLocale;
      },
      getUiState: () => ({
        drawerOpen: Boolean(dialogEl?.open),
        expandedCapsules: Array.from(expandedCapsules),
      }),
    }).then((initialized) => {
      if (destroyed) {
        initialized.destroy();
        return;
      }
      bridge = initialized;
      bridgeMode = initialized.mode;
      if (initialized.mode === 'html5-block') {
        document.documentElement.dataset.embedMode = 'html5-block';
        const appContainer = document.getElementById('app');
        if (appContainer) appContainer.dataset.embedMode = 'html5-block';
      }

      if (typeof ResizeObserver !== 'undefined' && initialized.mode === 'feishu' && rootEl) {
        let rafId = 0;
        resizeObserver = new ResizeObserver(() => {
          if (rafId) cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            initialized.updateHeight(document.documentElement.scrollHeight);
          });
        });
        resizeObserver.observe(rootEl);
      }
    });

    return () => {
      destroyed = true;
      document.removeEventListener('keydown', handleGlobalKeydown);
      resizeObserver?.disconnect();
      if (syncPulseTimer !== null) window.clearTimeout(syncPulseTimer);
      bridge?.destroy();
    };
  });
</script>

<div
  bind:this={rootEl}
  class="@container/board flex flex-col h-screen w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
>
  <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {liveAnnouncement}
  </div>

  <Topbar
    {snapshot}
    {kpi}
    {viewMode}
    {searchQuery}
    {locale}
    {themePreference}
    {isHtml5BlockMode}
    {isFullscreen}
    {isSyncPulsing}
    {t}
    bind:searchInputEl
    onSelectView={(mode) => (viewMode = mode)}
    onSearchChange={(q) => (searchQuery = q)}
    onJumpSection={(section) => void handleJumpSection(section)}
    onToggleLocale={handleToggleLocale}
    onCycleTheme={handleCycleTheme}
    onToggleFullscreen={() => void handleToggleFullscreen()}
  />

  <div
    class={[
      'workspace-split flex-1 min-h-0 flex flex-col @[960px]/board:flex-row overflow-hidden',
      Boolean(selectedItem) && 'has-drawer-open',
    ]}
  >
    <main
      bind:this={mainEl}
      class="main-content flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden bg-[var(--bg-canvas)]"
    >
      {#if !snapshot}
        <div class="empty-state flex flex-col items-center justify-center text-center py-16 px-6 gap-2 text-[var(--ink-muted)]">
          <Icon name="folder-git" size={28} />
          <h2 class="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{t.waitingHostTitle}</h2>
          <p class="m-0 text-[12.5px] max-w-[380px]">{t.waitingHostBody}</p>
        </div>
      {:else if snapshot.emptyRepo && snapshot.commits.length === 0 && snapshot.workflows.length === 0}
        <div class="empty-state flex flex-col items-center justify-center text-center py-16 px-6 gap-2 text-[var(--ink-muted)]">
          <Icon name="folder-git" size={28} />
          <h2 class="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{t.emptyRepoTitle}</h2>
          <p class="m-0 text-[12.5px] max-w-[380px]">{t.emptyRepoBody}</p>
        </div>
      {:else if viewMode === 'board'}
        <div role="tabpanel" aria-labelledby="tab-board" class="view-panel w-full">
          <WorkflowsView
            {snapshot}
            {searchQuery}
            {selectedItem}
            {locale}
            {t}
            onSelectItem={handleSelectItem}
            onOpenExternalUrl={handleOpenExternalUrl}
          />
        </div>
      {:else if viewMode === 'branches'}
        <div role="tabpanel" aria-labelledby="tab-branches" class="view-panel w-full">
          <BranchesTable
            {snapshot}
            {searchQuery}
            {selectedItem}
            {locale}
            {t}
            onSelectItem={handleSelectItem}
          />
        </div>
      {:else}
        <div role="tabpanel" aria-labelledby="tab-topology" class="view-panel w-full">
          <TopologyView
            {snapshot}
            {searchQuery}
            {expandedCapsules}
            {selectedItem}
            {locale}
            {t}
            onSelectItem={handleSelectItem}
            onToggleCapsule={handleToggleCapsule}
            onOpenExternalUrl={handleOpenExternalUrl}
          />
        </div>
      {/if}
    </main>

    <InspectorDrawer
      {snapshot}
      {selectedItem}
      {locale}
      {t}
      bind:dialogEl
      onClose={handleDrawerClose}
      onAnnounce={announce}
      onOpenExternalUrl={handleOpenExternalUrl}
    />
  </div>
</div>

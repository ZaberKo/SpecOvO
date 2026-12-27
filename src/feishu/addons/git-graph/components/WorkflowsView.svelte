<script lang="ts">
  import type { CopyStrings, ReadinessPillItem, SelectedItem } from '../i18n.js';
  import {
    buildWorkflowReadinessPills,
    formatRelativeTime,
    localizedStageLabel,
    pillToneClass,
    stagePillTone,
  } from '../i18n.js';
  import { groupWorkflowsForBoard } from '../layout.js';
  import {
    isSafeExternalUrl,
    type GitGraphSnapshot,
    type GitGraphWorkflowItem,
    type UiLocale,
  } from '../types.js';
  import Icon from './Icon.svelte';
  import OwnerChip from './OwnerChip.svelte';

  interface Props {
    snapshot: GitGraphSnapshot;
    searchQuery: string;
    selectedItem: SelectedItem | null;
    locale: UiLocale;
    t: CopyStrings;
    onSelectItem: (item: SelectedItem, trigger: HTMLElement) => void;
    onOpenExternalUrl?: (url: string, event: MouseEvent) => void;
  }

  let {
    snapshot,
    searchQuery,
    selectedItem,
    locale,
    t,
    onSelectItem,
    onOpenExternalUrl,
  }: Props = $props();

  interface WorkflowRowVM {
    wf: GitGraphWorkflowItem;
    selected: boolean;
    stageClass: string;
    stageText: string;
    targetBranch: string;
    branchLabel: string;
    isUrgent: boolean;
    abandoned: boolean;
    shortSha?: string;
    relTime: string;
    reviewDocUrl?: string;
    readinessPills: ReadinessPillItem[];
  }

  function toVM(wf: GitGraphWorkflowItem): WorkflowRowVM {
    const targetBranch =
      wf.mergeReadiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snapshot.defaultBranch;
    return {
      wf,
      selected: selectedItem?.kind === 'workflow' && selectedItem.slug === wf.slug,
      stageClass: pillToneClass(stagePillTone(wf.stage)),
      stageText: localizedStageLabel(wf.stage, wf.stageLabel, locale),
      targetBranch,
      branchLabel: wf.branch ?? `specovo/${wf.slug}`,
      isUrgent: wf.stage === 'blocked' || wf.mergeReadiness?.status === 'conflict',
      abandoned: wf.stage === 'abandoned',
      shortSha: (wf.revertCommitSha ?? wf.commitSha)?.slice(0, 7),
      relTime: formatRelativeTime(wf.updatedAt, locale),
      reviewDocUrl: isSafeExternalUrl(wf.reviewDocUrl) ? wf.reviewDocUrl : undefined,
      readinessPills: buildWorkflowReadinessPills(wf, targetBranch, t, true),
    };
  }

  const groups = $derived.by(() => {
    const raw = groupWorkflowsForBoard(snapshot, searchQuery);
    return {
      needsDecision: raw.needsDecision.map(toVM),
      active: raw.active.map(toVM),
      history: raw.history.map(toVM),
    };
  });

  const totalMatches = $derived(
    groups.needsDecision.length + groups.active.length + groups.history.length,
  );

  function handleCardKeydown(event: KeyboardEvent, wf: GitGraphWorkflowItem): void {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectItem({ kind: 'workflow', slug: wf.slug }, event.currentTarget as HTMLElement);
    }
  }
</script>

{#snippet reviewLink(url: string)}
  <a
    class="inline-doc-btn is-compact"
    href={url}
    target="_blank"
    rel="noopener noreferrer"
    onclick={(e) => {
      e.stopPropagation();
      onOpenExternalUrl?.(url, e);
    }}
  >
    <span>{t.reviewDoc}</span>
    <Icon name="external-link" size={11} />
  </a>
{/snippet}

{#snippet readinessRow(item: WorkflowRowVM)}
  <div class="flex items-center gap-1.5 flex-wrap">
    <span class="branch-chip is-workflow mono">
      <Icon name="git-branch" size={11} />
      <span>{item.branchLabel} ← {item.targetBranch}</span>
    </span>
    {#each item.readinessPills as p, i (i)}
      <span class={p.tone ? pillToneClass(p.tone) : p.mono ? 'pill mono' : 'pill'}>
        {#if p.icon}
          <Icon name={p.icon} size={11} />
        {/if}
        <span>{p.label}</span>
      </span>
    {/each}
  </div>
{/snippet}

{#if totalMatches === 0 && searchQuery.trim().length > 0}
  <section class="w-full bg-[var(--bg-canvas)]">
    <div class="empty-state flex flex-col items-center justify-center text-center py-14 px-6 gap-2 text-[var(--ink-muted)]">
      <Icon name="search" size={26} />
      <h2 class="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{t.emptyFilterTitle}</h2>
      <p class="m-0 text-[12.5px] max-w-[380px]">{t.emptyFilterBody}</p>
    </div>
  </section>
{:else}
  <div class="board-view w-full py-3 space-y-5">
    {#if groups.needsDecision.length > 0}
      <section
        class="board-section px-3.5"
        aria-labelledby="board-needs-decision-heading"
        data-board-section="needs-decision"
      >
        <div class="flex items-center justify-between mb-2">
          <h2
            id="board-needs-decision-heading"
            class="m-0 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]"
          >
            <span>{t.boardNeedsDecision}</span>
            <span class="tabular inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-[var(--sem-rose-bg)] text-[var(--sem-rose-fg)] border border-[var(--sem-rose-bd)] text-[11px]">
              {groups.needsDecision.length}
            </span>
          </h2>
        </div>

        <div class="decision-grid grid grid-cols-1 @[760px]/board:grid-cols-2 gap-2.5">
          {#each groups.needsDecision as item (item.wf.slug)}
            <div
              role="button"
              tabindex="0"
              data-board-workflow-slug={item.wf.slug}
              data-workflow-slug={item.wf.slug}
              class={[
                'decision-card flex flex-col gap-2 p-3 rounded-lg border cursor-pointer transition-colors',
                item.selected
                  ? 'is-selected border-[var(--focus-ring)] bg-[var(--sem-indigo-bg)]'
                  : item.isUrgent
                    ? 'is-urgent border-[var(--sem-rose-bd)] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)]'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)]',
              ]}
              onclick={(e) => {
                if ((e.target as HTMLElement | null)?.closest('a, button')) return;
                onSelectItem({ kind: 'workflow', slug: item.wf.slug }, e.currentTarget);
              }}
              onkeydown={(e) => handleCardKeydown(e, item.wf)}
            >
              <div class="flex items-start justify-between gap-2 min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                  <span class={item.stageClass}>{item.stageText}</span>
                  <span class="font-semibold text-[13px] text-[var(--ink-primary)] truncate">
                    {item.wf.title || item.wf.slug}
                  </span>
                  {#if item.wf.title && item.wf.title !== item.wf.slug}
                    <span class="mono text-[11px] text-[var(--ink-muted)]">{item.wf.slug}</span>
                  {/if}
                </div>
                {#if item.reviewDocUrl}
                  {@render reviewLink(item.reviewDocUrl)}
                {/if}
              </div>

              {@render readinessRow(item)}

              <div class="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-hairline)]">
                <OwnerChip name={item.wf.requester} />
                <span class="dag-time tabular text-[11.5px] text-[var(--ink-muted)]">{item.relTime}</span>
              </div>
            </div>
          {/each}
        </div>
      </section>
    {/if}

    <section class="board-section" aria-labelledby="board-active-heading" data-board-section="active">
      <div class="flex items-center justify-between px-3.5 mb-1.5">
        <h2
          id="board-active-heading"
          class="m-0 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]"
        >
          <span>{t.boardActive}</span>
          <span class="tabular inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-[var(--bg-pill)] text-[var(--ink-secondary)] text-[11px]">
            {groups.active.length}
          </span>
        </h2>
      </div>

      {#if groups.active.length > 0}
        <div
          class="board-list w-full border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)] bg-[var(--bg-canvas)]"
          role="list"
        >
          {#each groups.active as item (item.wf.slug)}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <div
              role="listitem"
              tabindex="0"
              data-board-workflow-slug={item.wf.slug}
              data-workflow-slug={item.wf.slug}
              class={[
                'board-row flex flex-col gap-1.5 px-3.5 py-2.5 cursor-pointer transition-colors',
                item.selected ? 'is-selected bg-[var(--sem-indigo-bg)]' : 'hover:bg-[var(--bg-hover)]',
              ]}
              onclick={(e) => {
                if ((e.target as HTMLElement | null)?.closest('a, button')) return;
                onSelectItem({ kind: 'workflow', slug: item.wf.slug }, e.currentTarget);
              }}
              onkeydown={(e) => handleCardKeydown(e, item.wf)}
            >
              <div class="flex items-center justify-between gap-2 min-w-0">
                <div class="flex items-center gap-2 min-w-0">
                  <span class={item.stageClass}>{item.stageText}</span>
                  <span class="font-semibold text-[13px] text-[var(--ink-primary)] truncate">
                    {item.wf.title || item.wf.slug}
                  </span>
                  {#if item.wf.title && item.wf.title !== item.wf.slug}
                    <span class="mono text-[11px] text-[var(--ink-muted)] hidden @[680px]/board:inline shrink-0">
                      {item.wf.slug}
                    </span>
                  {/if}
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <OwnerChip name={item.wf.requester} compact={true} />
                  <span class="dag-time tabular text-[11.5px] text-[var(--ink-muted)] whitespace-nowrap">
                    {item.relTime}
                  </span>
                  {#if item.reviewDocUrl}
                    {@render reviewLink(item.reviewDocUrl)}
                  {/if}
                </div>
              </div>
              {@render readinessRow(item)}
            </div>
          {/each}
        </div>
      {:else}
        <div class="px-3.5 py-3 border-y border-[var(--border-hairline)] text-[12px] text-[var(--ink-muted)] bg-[var(--bg-subtle)]">
          {t.boardActiveEmpty}
        </div>
      {/if}
    </section>

    <section class="board-section" aria-labelledby="board-history-heading" data-board-section="history">
      <div class="flex items-center justify-between px-3.5 mb-1.5">
        <h2
          id="board-history-heading"
          class="m-0 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]"
        >
          <span>{t.boardHistory}</span>
          <span class="tabular inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-[var(--bg-pill)] text-[var(--ink-secondary)] text-[11px]">
            {groups.history.length}
          </span>
        </h2>
      </div>

      {#if groups.history.length > 0}
        <div
          class="board-list w-full border-y border-[var(--border-hairline)] divide-y divide-[var(--border-hairline)] bg-[var(--bg-canvas)]"
          role="list"
        >
          {#each groups.history as item (item.wf.slug)}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <div
              role="listitem"
              tabindex="0"
              data-board-workflow-slug={item.wf.slug}
              data-workflow-slug={item.wf.slug}
              class={[
                'board-row flex items-center justify-between gap-2 px-3.5 py-2 cursor-pointer transition-colors',
                item.abandoned && 'is-abandoned opacity-65',
                item.selected ? 'is-selected bg-[var(--sem-indigo-bg)]' : 'hover:bg-[var(--bg-hover)]',
              ]}
              onclick={(e) => {
                if ((e.target as HTMLElement | null)?.closest('a, button')) return;
                onSelectItem({ kind: 'workflow', slug: item.wf.slug }, e.currentTarget);
              }}
              onkeydown={(e) => handleCardKeydown(e, item.wf)}
            >
              <div class="flex items-center gap-2 min-w-0">
                <span class={item.stageClass}>{item.stageText}</span>
                <span class="font-medium text-[12.5px] text-[var(--ink-primary)] truncate">
                  {item.wf.title || item.wf.slug}
                </span>
                {#if item.wf.title && item.wf.title !== item.wf.slug}
                  <span class="mono text-[11px] text-[var(--ink-muted)] hidden @[680px]/board:inline shrink-0">
                    {item.wf.slug}
                  </span>
                {/if}
              </div>

              <div class="flex items-center gap-2 shrink-0">
                <OwnerChip name={item.wf.requester} compact={true} />
                {#if item.shortSha}
                  <span class="dag-sha">{item.shortSha}</span>
                {/if}
                <span class="dag-time tabular text-[11.5px] text-[var(--ink-muted)] whitespace-nowrap">
                  {item.relTime}
                </span>
                {#if item.reviewDocUrl}
                  {@render reviewLink(item.reviewDocUrl)}
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="px-3.5 py-3 border-y border-[var(--border-hairline)] text-[12px] text-[var(--ink-muted)] bg-[var(--bg-subtle)]">
          {t.boardHistoryEmpty}
        </div>
      {/if}
    </section>
  </div>
{/if}

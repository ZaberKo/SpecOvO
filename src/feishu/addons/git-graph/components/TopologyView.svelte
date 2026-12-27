<script lang="ts">
  import type { CopyStrings, DedupedRowBranchChip, ReadinessPillItem, SelectedItem } from '../i18n.js';
  import {
    buildWorkflowReadinessPills,
    dedupeRowBranchChips,
    formatRelativeTime,
    hasWorkflowAuthoredCommits,
    localizedStageLabel,
    pillToneClass,
    stagePillTone,
  } from '../i18n.js';
  import { computeGraphLayout, type GraphEdge, type GraphRow } from '../layout.js';
  import { isSafeExternalUrl, type GitGraphSnapshot, type UiLocale } from '../types.js';
  import Icon from './Icon.svelte';
  import OwnerChip from './OwnerChip.svelte';

  const MACRO_ROW_HEIGHT = 64;
  const COMPACT_ROW_HEIGHT = 42;
  const LANE_SPACING = 18;
  const RAIL_PAD_LEFT = 18;
  const RAIL_PAD_RIGHT = 16;

  interface Props {
    snapshot: GitGraphSnapshot;
    searchQuery: string;
    expandedCapsules: ReadonlySet<string>;
    selectedItem: SelectedItem | null;
    locale: UiLocale;
    t: CopyStrings;
    onSelectItem: (item: SelectedItem, trigger: HTMLElement) => void;
    onToggleCapsule: (slug: string) => void;
    onOpenExternalUrl?: (url: string, event: MouseEvent) => void;
  }

  let {
    snapshot,
    searchQuery,
    expandedCapsules,
    selectedItem,
    locale,
    t,
    onSelectItem,
    onToggleCapsule,
    onOpenExternalUrl,
  }: Props = $props();

  let hoveredRowId = $state<string | null>(null);

  const layout = $derived(
    computeGraphLayout(snapshot, {
      filterMode: 'all',
      searchQuery,
      expandedCapsules,
    }),
  );

  const activeLineage = $derived(
    hoveredRowId ? layout.lineageByRowId.get(hoveredRowId) ?? null : null,
  );

  function laneX(lane: number): number {
    return RAIL_PAD_LEFT + lane * LANE_SPACING;
  }

  function laneStrokeColor(colorIndex: number): string {
    return `var(--lane-${Math.max(0, Math.min(7, colorIndex))})`;
  }

  function branchChipVariant(isDefault: boolean, kind: string): string {
    if (isDefault) return 'is-default';
    if (kind === 'remote') return 'is-remote';
    if (kind === 'workflow') return 'is-workflow';
    return 'is-local';
  }

  interface RenderedRow {
    row: GraphRow;
    isMacro: boolean;
    cx: number;
    cy: number;
    stroke: string;
    isMerge: boolean;
    worktreeDotFill: string;
    selected: boolean;
    highlighted: boolean;
    // Worktree/capsule/commit precomputed fields
    stageClass: string;
    stageText: string;
    title: string;
    requester: string;
    shortSha?: string;
    relTime: string;
    reviewDocUrl?: string;
    targetBranch: string;
    branchLabel: string;
    readinessPills: ReadinessPillItem[];
    spanCount: number;
    branchChips: DedupedRowBranchChip[];
    author: string;
  }

  interface RenderedEdge {
    edge: GraphEdge;
    pathD: string;
    stroke: string;
    highlighted: boolean;
  }

  const viewModel = $derived.by(() => {
    const rowTops: number[] = [];
    const rowHeights: number[] = [];
    let totalHeight = 0;
    for (const row of layout.rows) {
      rowTops.push(totalHeight);
      const h = row.kind === 'worktree' || row.kind === 'capsule' ? MACRO_ROW_HEIGHT : COMPACT_ROW_HEIGHT;
      rowHeights.push(h);
      totalHeight += h;
    }
    const railWidth = RAIL_PAD_LEFT + Math.max(1, layout.laneCount) * LANE_SPACING + RAIL_PAD_RIGHT;
    const rowCenterY = (idx: number): number =>
      (rowTops[idx] ?? 0) + (rowHeights[idx] ?? COMPACT_ROW_HEIGHT) / 2;

    const edges: RenderedEdge[] = layout.edges.map((edge) => {
      const x1 = laneX(edge.fromLane);
      const y1 = rowCenterY(edge.fromRow);
      const x2 = laneX(edge.toLane);
      const y2 = rowCenterY(edge.toRow);
      let pathD: string;
      if (x1 === x2) {
        pathD = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else {
        const dy = y2 - y1;
        const elbow = Math.min(COMPACT_ROW_HEIGHT * 0.9, Math.max(16, dy));
        pathD =
          edge.fromLane < edge.toLane
            ? `M ${x1} ${y1} C ${x1} ${y1 + elbow * 0.55}, ${x2} ${y1 + elbow * 0.45}, ${x2} ${y1 + elbow} L ${x2} ${y2}`
            : `M ${x1} ${y1} L ${x1} ${y2 - elbow} C ${x1} ${y2 - elbow * 0.45}, ${x2} ${y2 - elbow * 0.55}, ${x2} ${y2}`;
      }
      return {
        edge,
        pathD,
        stroke: laneStrokeColor(edge.colorIndex),
        highlighted:
          activeLineage !== null &&
          activeLineage.has(edge.fromRowId) &&
          activeLineage.has(edge.toRowId),
      };
    });

    const rows: RenderedRow[] = layout.rows.map((row, idx) => {
      const wf = row.workflow;
      const isMacro = row.kind === 'worktree' || row.kind === 'capsule';
      const stroke = laneStrokeColor(row.colorIndex);
      const targetBranch =
        wf?.mergeReadiness?.targetBranch ??
        wf?.targetBranch ??
        wf?.baseRef ??
        snapshot.defaultBranch ??
        'main';
      const selected =
        selectedItem !== null &&
        ((selectedItem.kind === 'workflow' && wf?.slug === selectedItem.slug) ||
          (selectedItem.kind === 'commit' && row.commit?.sha === selectedItem.sha) ||
          (selectedItem.kind === 'branch' && row.branches.some((b) => b.name === selectedItem.name)));

      let shortSha: string | undefined;
      if (row.kind === 'worktree' && wf) {
        shortSha = hasWorkflowAuthoredCommits(wf, row.commit)
          ? (row.commit?.shortSha ?? wf.headSha?.slice(0, 7))
          : undefined;
      } else if (row.kind === 'capsule' && wf) {
        shortSha = row.commit?.shortSha ?? (wf.revertCommitSha ?? wf.commitSha)?.slice(0, 7);
      } else {
        shortSha = row.commit?.shortSha;
      }

      const branchChips =
        row.kind === 'capsule'
          ? dedupeRowBranchChips(row.branches.filter((b) => b.kind !== 'workflow'))
          : row.kind === 'commit'
            ? dedupeRowBranchChips(row.branches)
            : [];

      const timeIso =
        row.kind === 'worktree'
          ? wf?.updatedAt
          : row.commit?.timestamp ?? wf?.updatedAt;

      return {
        row,
        isMacro,
        cx: laneX(row.lane),
        cy: rowCenterY(idx),
        stroke,
        isMerge: (row.commit?.parents.length ?? 0) > 1,
        worktreeDotFill:
          wf?.mergeReadiness?.status === 'conflict' || wf?.stage === 'blocked'
            ? 'var(--sem-rose-fg)'
            : stroke,
        selected,
        highlighted: activeLineage !== null && activeLineage.has(row.id),
        stageClass: wf ? pillToneClass(stagePillTone(wf.stage)) : 'pill',
        stageText: wf ? localizedStageLabel(wf.stage, wf.stageLabel, locale) : '',
        title: isMacro && wf ? wf.title || wf.slug : row.commit?.subject ?? '',
        requester: wf?.requester ?? '',
        shortSha,
        relTime: formatRelativeTime(timeIso, locale),
        reviewDocUrl: wf && isSafeExternalUrl(wf.reviewDocUrl) ? wf.reviewDocUrl : undefined,
        targetBranch,
        branchLabel: wf ? (wf.branch ?? `specovo/${wf.slug}`) : '',
        readinessPills:
          row.kind === 'worktree' && wf
            ? buildWorkflowReadinessPills(wf, targetBranch, t, true)
            : [],
        spanCount:
          row.kind === 'capsule' && wf
            ? (row.constituentCommits?.length ?? wf.spanCommitShas.length)
            : (row.constituentCommits?.length ?? 0),
        branchChips,
        author: row.commit?.authorName ?? wf?.requester ?? '',
      };
    });

    return { totalHeight, railWidth, edges, rows };
  });

  function handleSelectRow(row: GraphRow, triggerEl: HTMLElement): void {
    if ((row.kind === 'worktree' || row.kind === 'capsule') && row.workflow) {
      onSelectItem({ kind: 'workflow', slug: row.workflow.slug }, triggerEl);
    } else if (row.commit) {
      onSelectItem({ kind: 'commit', sha: row.commit.sha }, triggerEl);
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

{#snippet branchChipsList(chips: DedupedRowBranchChip[])}
  {#each chips as { branch, syncedRemoteName } (branch.name)}
    <span
      class={`branch-chip mono shrink-0 ${branchChipVariant(branch.isDefault, branch.kind)}`}
      data-branch-chip={branch.name}
      title={syncedRemoteName
        ? `${branch.name} · ${t.syncedWithRemoteTitle(syncedRemoteName)}`
        : branch.name}
    >
      <Icon name="git-branch" size={11} />
      <span>{branch.name}</span>
      {#if syncedRemoteName}
        <span
          class="branch-sync-dot w-1.5 h-1.5 rounded-full bg-[var(--lane-1)]"
          aria-hidden="true"
          title={t.syncedWithRemoteTitle(syncedRemoteName)}
        ></span>
      {/if}
    </span>
  {/each}
{/snippet}

<section class="dag-panel w-full bg-[var(--bg-canvas)]">
  {#if viewModel.rows.length === 0}
    <div class="empty-state flex flex-col items-center justify-center text-center py-14 px-6 gap-2 text-[var(--ink-muted)]">
      <Icon name="search" size={26} />
      <h2 class="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{t.emptyFilterTitle}</h2>
      <p class="m-0 text-[12.5px] max-w-[380px]">{t.emptyFilterBody}</p>
    </div>
  {:else}
    <div class={['dag-stage flex w-full min-w-0', activeLineage !== null && 'has-highlight']}>
      <div
        class="dag-rail-wrap shrink-0 border-r border-[var(--border-hairline)] bg-[var(--bg-canvas)]"
        style={`width: ${viewModel.railWidth}px;`}
      >
        <svg
          class="dag-svg block"
          width={viewModel.railWidth}
          height={viewModel.totalHeight}
          viewBox={`0 0 ${viewModel.railWidth} ${viewModel.totalHeight}`}
          aria-hidden="true"
        >
          {#each viewModel.edges as item (item.edge.id)}
            <path
              d={item.pathD}
              class={[
                'dag-edge',
                item.edge.kind === 'dashed' && 'is-dashed',
                item.highlighted && 'is-highlighted',
              ]}
              fill="none"
              stroke={item.stroke}
              stroke-width="2"
              stroke-linecap="round"
              data-from={item.edge.fromRowId}
              data-to={item.edge.toRowId}
            />
          {/each}

          {#each viewModel.rows as item (item.row.id)}
            <g
              class={['dag-node-group', item.highlighted && 'is-highlighted']}
              data-row-id={item.row.id}
            >
              {#if item.row.kind === 'worktree'}
                <circle
                  cx={item.cx}
                  cy={item.cy}
                  r="7.5"
                  fill="var(--bg-elevated)"
                  stroke={item.stroke}
                  stroke-width="2.25"
                />
                <circle cx={item.cx} cy={item.cy} r="3.4" fill={item.worktreeDotFill} />
              {:else if item.row.kind === 'capsule'}
                <rect
                  x={item.cx - 6.5}
                  y={item.cy - 5.5}
                  width="13"
                  height="11"
                  rx="3.5"
                  fill={item.stroke}
                  stroke="var(--bg-elevated)"
                  stroke-width="1.5"
                />
              {:else}
                <circle
                  cx={item.cx}
                  cy={item.cy}
                  r={item.isMerge ? 5 : 4}
                  fill={item.isMerge ? 'var(--bg-elevated)' : item.stroke}
                  stroke={item.stroke}
                  stroke-width={item.isMerge ? 2.1 : 1.5}
                />
              {/if}
            </g>
          {/each}
        </svg>
      </div>

      <div class="dag-rows flex-1 min-w-0" role="list" aria-label={t.dagHeading}>
        {#each viewModel.rows as item (item.row.id)}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <div
            role="listitem"
            tabindex="0"
            data-row-id={item.row.id}
            data-row-kind={item.row.kind}
            data-workflow-slug={item.row.workflow?.slug}
            data-capsule-stage={item.row.capsuleParentSlug ? item.row.workflow?.stage : undefined}
            class={[
              'dag-row box-border w-full min-w-0 border-b border-[var(--border-hairline)] cursor-pointer transition-colors',
              item.isMacro
                ? 'is-macro h-[64px] px-3.5 py-2 flex flex-col justify-center gap-1.5'
                : 'is-compact h-[42px] px-3.5 flex items-center justify-between gap-2.5',
              item.selected ? 'is-selected bg-[var(--sem-indigo-bg)]' : 'hover:bg-[var(--bg-hover)]',
              item.row.kind === 'capsule' && 'is-capsule',
              item.row.kind === 'worktree' && 'is-worktree',
              Boolean(item.row.capsuleParentSlug) && 'is-capsule-member',
              Boolean(item.row.capsuleMemberLast) && 'is-capsule-member-last',
              item.highlighted && 'is-highlighted',
            ]}
            onclick={(e) => {
              if ((e.target as HTMLElement | null)?.closest('a, button')) return;
              handleSelectRow(item.row, e.currentTarget);
            }}
            onkeydown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSelectRow(item.row, e.currentTarget);
              } else if (e.key === ' ') {
                e.preventDefault();
              }
            }}
            onkeyup={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === ' ') {
                handleSelectRow(item.row, e.currentTarget);
              }
            }}
            onmouseenter={() => (hoveredRowId = item.row.id)}
            onmouseleave={() => (hoveredRowId = null)}
            onfocus={() => (hoveredRowId = item.row.id)}
            onblur={() => (hoveredRowId = null)}
          >
            {#if item.row.kind === 'worktree' && item.row.workflow}
              <div class="dag-macro-top flex items-center justify-between gap-2 min-w-0">
                <div class="flex items-center gap-2 min-w-0">
                  <span class={item.stageClass}>{item.stageText}</span>
                  <span class="dag-subject font-semibold text-[13px] text-[var(--ink-primary)] truncate">
                    {item.title}
                  </span>
                </div>
                <div class="dag-row-right flex items-center gap-2 shrink-0">
                  <OwnerChip name={item.requester} compact={true} />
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

              <div class="dag-macro-sub flex items-center gap-1.5 min-w-0 overflow-hidden">
                <span
                  class="branch-chip is-workflow mono truncate max-w-[260px]"
                  title={`${item.branchLabel} ← ${item.targetBranch}`}
                >
                  <Icon name="git-branch" size={11} />
                  <span class="truncate">{item.branchLabel} ← {item.targetBranch}</span>
                </span>
                {#each item.readinessPills as p, i (i)}
                  <span class={p.tone ? pillToneClass(p.tone) : p.mono ? 'pill mono' : 'pill'}>
                    {#if p.icon}
                      <Icon name={p.icon} size={11} />
                    {/if}
                    <span>{p.label}</span>
                  </span>
                {/each}
                {#if item.spanCount > 1}
                  <button
                    type="button"
                    class="capsule-toggle-btn inline-flex items-center gap-1 h-[20px] px-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer shrink-0"
                    aria-expanded={String(Boolean(item.row.isExpanded))}
                    aria-label={`${item.row.isExpanded ? t.collapseCapsule : t.expandCapsule}: ${item.row.workflow.slug}`}
                    data-capsule-slug={item.row.workflow.slug}
                    onclick={(e) => {
                      e.stopPropagation();
                      onToggleCapsule(item.row.workflow!.slug);
                    }}
                  >
                    <Icon name={item.row.isExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                    <span class="tabular">{t.commitsCount(item.spanCount)}</span>
                  </button>
                {/if}
              </div>
            {:else if item.row.kind === 'capsule' && item.row.workflow}
              <div class="dag-macro-top flex items-center justify-between gap-2 min-w-0">
                <div class="flex items-center gap-2 min-w-0">
                  <span class={item.stageClass}>{item.stageText}</span>
                  <span class="dag-subject font-semibold text-[13px] text-[var(--ink-primary)] truncate">
                    {item.title}
                  </span>
                </div>
                <div class="dag-row-right flex items-center gap-2 shrink-0">
                  <OwnerChip name={item.requester} compact={true} />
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

              <div class="dag-macro-sub flex items-center gap-1.5 min-w-0 overflow-hidden">
                {#if item.spanCount >= 1}
                  <button
                    type="button"
                    class="capsule-toggle-btn inline-flex items-center gap-1 h-[22px] px-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                    aria-expanded={String(Boolean(item.row.isExpanded))}
                    aria-label={`${item.row.isExpanded ? t.collapseCapsule : t.expandCapsule}: ${item.row.workflow.slug}`}
                    data-capsule-slug={item.row.workflow.slug}
                    onclick={(e) => {
                      e.stopPropagation();
                      onToggleCapsule(item.row.workflow!.slug);
                    }}
                  >
                    <Icon name={item.row.isExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                    <span class="tabular">{t.commitsCount(item.spanCount)}</span>
                  </button>
                {/if}
                {@render branchChipsList(item.branchChips)}
                {#each item.row.tags as tag (tag.name)}
                  <span class="branch-chip is-tag mono shrink-0">
                    <Icon name="tag" size={11} />
                    <span>{tag.name}</span>
                  </span>
                {/each}
                <span class="sub-slug mono text-[11px] text-[var(--ink-muted)] truncate">
                  {item.row.workflow.slug}
                </span>
                {#if item.row.workflow.targetBranch}
                  <span
                    class="capsule-target mono text-[11px] text-[var(--ink-muted)] shrink-0"
                    title={t.mergedIntoTitle(item.row.workflow.targetBranch)}
                  >
                    → {item.row.workflow.targetBranch}
                  </span>
                {/if}
              </div>
            {:else}
              <div class="dag-row-left flex items-center gap-1.5 min-w-0 flex-1">
                {@render branchChipsList(item.branchChips)}
                {#each item.row.tags as tag (tag.name)}
                  <span class="branch-chip is-tag mono shrink-0">
                    <Icon name="tag" size={11} />
                    <span>{tag.name}</span>
                  </span>
                {/each}
                <span class="dag-subject text-[12.5px] text-[var(--ink-primary)] truncate">
                  {item.title}
                </span>
              </div>

              <div class="dag-row-right flex items-center gap-2 shrink-0">
                {#if item.author}
                  <span class="dag-author hidden @[680px]/board:inline text-[11.5px] text-[var(--ink-muted)] truncate max-w-[110px]">
                    {item.author}
                  </span>
                {/if}
                {#if item.shortSha}
                  <span class="dag-sha">{item.shortSha}</span>
                {/if}
                {#if item.relTime}
                  <span class="dag-time tabular text-[11.5px] text-[var(--ink-muted)] whitespace-nowrap">
                    {item.relTime}
                  </span>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </div>

    {#if snapshot.truncatedHistory}
      <div class="truncated-banner flex items-center gap-2 px-3.5 py-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[11.5px] text-[var(--ink-muted)]">
        <Icon name="clock" size={13} />
        <span>{t.truncatedHistoryNotice}</span>
      </div>
    {/if}
  {/if}
</section>

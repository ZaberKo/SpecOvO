<script lang="ts">
  import type { CopyStrings, SelectedItem } from '../i18n.js';
  import {
    formatRelativeTime,
    localizedStageLabel,
    mergeReadinessBadge,
    pillToneClass,
    stagePillTone,
  } from '../i18n.js';
  import { buildBranchMatrix, type BranchMatrixRow } from '../layout.js';
  import type { GitGraphSnapshot, UiLocale } from '../types.js';
  import Icon from './Icon.svelte';

  interface Props {
    snapshot: GitGraphSnapshot;
    searchQuery: string;
    selectedItem: SelectedItem | null;
    locale: UiLocale;
    t: CopyStrings;
    onSelectItem: (item: SelectedItem, trigger: HTMLElement) => void;
  }

  let { snapshot, searchQuery, selectedItem, locale, t, onSelectItem }: Props = $props();

  interface MatrixRowVM {
    row: BranchMatrixRow;
    selected: boolean;
    chipVariant: string;
    targetText: string;
    divText?: string;
    statusPills: Array<{ label: string; className: string }>;
    stagePill?: { label: string; className: string };
    relTime: string;
  }

  const rows = $derived.by<MatrixRowVM[]>(() => {
    return buildBranchMatrix(snapshot, searchQuery).map((row) => {
      const ahead = row.aheadCount ?? 0;
      const behind = row.behindCount ?? 0;
      const target = row.targetBranch ?? snapshot.defaultBranch;
      const selected =
        selectedItem !== null &&
        ((Boolean(row.workflow) &&
          selectedItem.kind === 'workflow' &&
          selectedItem.slug === row.workflow?.slug) ||
          (Boolean(row.branch) &&
            selectedItem.kind === 'branch' &&
            selectedItem.name === row.branch?.name) ||
          (!row.workflow &&
            !row.branch &&
            selectedItem.kind === 'commit' &&
            selectedItem.sha === row.headSha));

      const chipVariant = row.isDefault
        ? 'is-default'
        : row.kind === 'remote'
          ? 'is-remote'
          : row.kind === 'workflow'
            ? 'is-workflow'
            : 'is-local';

      const targetText = row.isDefault
        ? t.defaultBranchLabel
        : row.kind === 'workflow'
          ? row.baseRef && row.targetBranch && row.baseRef !== row.targetBranch
            ? `${row.baseRef} → ${row.targetBranch}`
            : row.targetBranch
              ? `→ ${row.targetBranch}`
              : '—'
          : row.kind === 'remote'
            ? t.vsDefaultBranch(snapshot.defaultBranch)
            : t.vsDefaultBranch(target);

      let divText: string | undefined;
      const statusPills: Array<{ label: string; className: string }> = [];

      if (row.isDefault) {
        if (row.remoteSync) {
          statusPills.push(
            row.remoteSync.synced
              ? { label: t.syncedStatus, className: 'pill pill-emerald' }
              : {
                  label: t.vsOriginSync(row.remoteSync.ahead, row.remoteSync.behind),
                  className: 'pill pill-amber mono',
                },
          );
        } else {
          statusPills.push({ label: t.syncedStatus, className: 'pill pill-slate' });
        }
      } else if (row.kind === 'workflow') {
        if (ahead === 0 && behind === 0 && row.mergeStatus !== 'conflict') {
          statusPills.push({ label: t.noCommitsYetShort, className: 'pill pill-slate' });
        } else if (ahead === 0 && behind > 0 && row.mergeStatus !== 'conflict') {
          statusPills.push({ label: t.behindTargetBy(target, behind), className: 'pill pill-amber' });
        } else {
          divText =
            behind > 0
              ? `${t.aheadSummary(ahead)} · ${t.behindSummary(behind)}`
              : t.aheadSummary(ahead);
          if (row.mergeStatus) {
            const badge = mergeReadinessBadge(row.mergeStatus, row.conflictFiles.length, t, true);
            statusPills.push({ label: badge.label, className: pillToneClass(badge.tone) });
          }
          if (row.overlappingSlugs.length > 0) {
            statusPills.push({
              label: t.overlapWith(row.overlappingSlugs),
              className: 'pill pill-amber',
            });
          }
        }
      } else {
        if (ahead === 0 && behind === 0) {
          statusPills.push({ label: t.syncedStatus, className: 'pill pill-slate' });
        } else if (ahead === 0 && behind > 0) {
          statusPills.push({ label: t.behindTargetBy(target, behind), className: 'pill pill-amber' });
        } else {
          divText =
            behind > 0
              ? `${t.aheadSummary(ahead)} · ${t.behindSummary(behind)}`
              : t.aheadSummary(ahead);
          if (row.mergeStatus) {
            const badge = mergeReadinessBadge(row.mergeStatus, row.conflictFiles.length, t, true);
            statusPills.push({ label: badge.label, className: pillToneClass(badge.tone) });
          }
        }
        if (row.remoteSync && !row.remoteSync.synced) {
          statusPills.push({
            label: t.vsOriginSync(row.remoteSync.ahead, row.remoteSync.behind),
            className: 'pill mono',
          });
        }
      }

      return {
        row,
        selected,
        chipVariant,
        targetText,
        divText,
        statusPills,
        stagePill: row.workflow
          ? {
              label: localizedStageLabel(row.workflow.stage, row.workflow.stageLabel, locale),
              className: pillToneClass(stagePillTone(row.workflow.stage)),
            }
          : undefined,
        relTime: formatRelativeTime(row.updatedAt, locale) || '—',
      };
    });
  });

  function inspectRow(row: BranchMatrixRow, trigger: HTMLElement): void {
    if (row.workflow) {
      onSelectItem({ kind: 'workflow', slug: row.workflow.slug }, trigger);
    } else if (row.branch) {
      onSelectItem({ kind: 'branch', name: row.branch.name }, trigger);
    } else if (row.headSha) {
      onSelectItem({ kind: 'commit', sha: row.headSha }, trigger);
    }
  }
</script>

{#if rows.length === 0}
  <section class="w-full bg-[var(--bg-canvas)]">
    <div class="empty-state flex flex-col items-center justify-center text-center py-14 px-6 gap-2 text-[var(--ink-muted)]">
      <Icon name="table" size={26} />
      <h2 class="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{t.emptyFilterTitle}</h2>
      <p class="m-0 text-[12.5px] max-w-[380px]">{t.emptyFilterBody}</p>
    </div>
  </section>
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="table-wrapper w-full overflow-x-auto bg-[var(--bg-canvas)]"
    tabindex="0"
    role="region"
    aria-labelledby="matrix-caption"
  >
    <table class="matrix-table table-fixed w-full border-collapse text-left">
      <caption id="matrix-caption" class="sr-only">
        {t.matrixCaption} ({rows.length})
      </caption>
      <colgroup>
        <col class="w-[41%]" />
        <col class="w-[18%]" />
        <col class="w-[29%]" />
        <col class="w-[12%]" />
      </colgroup>
      <thead class="sticky top-0 z-10 bg-[var(--bg-subtle)] border-b border-[var(--border-hairline)]">
        <tr class="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
          <th scope="col" class="py-2 pl-3.5 pr-2 truncate">{t.colBranch}</th>
          <th scope="col" class="py-2 px-2 truncate">{t.colTargetBase}</th>
          <th scope="col" class="py-2 px-2 truncate">{t.colStatusDivergence}</th>
          <th scope="col" class="py-2 pl-2 pr-3.5 text-right truncate">{t.colUpdated}</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-[var(--border-hairline)]">
        {#each rows as item (item.row.id)}
          <tr
            tabindex="0"
            data-matrix-row-id={item.row.id}
            data-workflow-slug={item.row.workflow?.slug}
            data-branch-name={item.row.branch?.name}
            class={[
              'matrix-row cursor-pointer transition-colors',
              item.selected ? 'is-selected bg-[var(--sem-indigo-bg)]' : 'hover:bg-[var(--bg-hover)]',
            ]}
            onclick={(e) => {
              if ((e.target as HTMLElement | null)?.closest('a, button')) return;
              inspectRow(item.row, e.currentTarget);
            }}
            onkeydown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                inspectRow(item.row, e.currentTarget);
              }
            }}
          >
            <th scope="row" class="py-2.5 pl-3.5 pr-2 font-normal align-middle min-w-0">
              <div class="flex flex-col gap-1 min-w-0">
                <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span class={`branch-chip mono min-w-0 max-w-full ${item.chipVariant}`} title={item.row.name}>
                    <Icon name="git-branch" size={11} />
                    <span class="truncate">{item.row.name}</span>
                  </span>

                  {#if item.row.isDefault}
                    <span class="pill pill-indigo">{t.defaultBadge}</span>
                    {#if item.row.remoteSync?.synced}
                      <span class="pill pill-emerald">{t.originSyncedBadge}</span>
                    {/if}
                  {:else if item.stagePill}
                    <span class={item.stagePill.className}>{item.stagePill.label}</span>
                  {:else if item.row.kind === 'remote'}
                    <span class="pill pill-slate">{t.remoteOnly}</span>
                  {/if}
                </div>

                {#if item.row.workflow && item.row.workflow.title && item.row.workflow.title !== item.row.workflow.slug}
                  <span
                    class="text-[11.5px] text-[var(--ink-secondary)] truncate"
                    title={item.row.workflow.title}
                  >
                    {item.row.workflow.title}
                  </span>
                {/if}
              </div>
            </th>

            <td
              data-label={t.colTargetBase}
              class={[
                'py-2.5 px-2 align-middle text-[12px] truncate',
                item.row.isDefault ? 'text-[var(--ink-muted)]' : 'mono text-[var(--ink-secondary)]',
              ]}
              title={item.targetText}
            >
              {item.targetText}
            </td>

            <td data-label={t.colStatusDivergence} class="py-2.5 px-2 align-middle min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                {#if item.divText}
                  <span class="mono text-[11.5px] text-[var(--ink-secondary)] whitespace-nowrap">
                    {item.divText}
                  </span>
                {/if}
                {#each item.statusPills as p, i (i)}
                  <span class={p.className}>{p.label}</span>
                {/each}
              </div>
            </td>

            <td
              data-label={t.colUpdated}
              class="py-2.5 pl-2 pr-3.5 align-middle text-right tabular text-[11.5px] text-[var(--ink-muted)] whitespace-nowrap"
            >
              <div class="inline-flex items-center justify-end gap-1">
                <span>{item.relTime}</span>
                <Icon name="chevron-right" size={13} class="text-[var(--ink-muted)]" />
              </div>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/if}

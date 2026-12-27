<script lang="ts">
  import type { CopyStrings, SelectedItem } from '../i18n.js';
  import {
    buildWorkflowReadinessPills,
    copyTextToClipboard,
    formatRelativeTime,
    localizedStageLabel,
    MERGE_READY_STAGES,
    mergeReadinessBadge,
    pillToneClass,
    stagePillTone,
  } from '../i18n.js';
  import { deriveBranchDivergenceStatus, isNeedsDecisionStage } from '../layout.js';
  import {
    isSafeExternalUrl,
    type GitGraphCommitNode,
    type GitGraphFileChange,
    type GitGraphSnapshot,
    type GitGraphWorkflowItem,
    type UiLocale,
  } from '../types.js';
  import Icon from './Icon.svelte';
  import OwnerChip from './OwnerChip.svelte';

  interface Props {
    snapshot: GitGraphSnapshot | null;
    selectedItem: SelectedItem | null;
    locale: UiLocale;
    t: CopyStrings;
    dialogEl?: HTMLDialogElement | null;
    onClose: () => void;
    onAnnounce: (msg: string) => void;
    onOpenExternalUrl?: (url: string, event: MouseEvent) => void;
  }

  let {
    snapshot,
    selectedItem,
    locale,
    t,
    dialogEl = $bindable<HTMLDialogElement | null>(null),
    onClose,
    onAnnounce,
    onOpenExternalUrl,
  }: Props = $props();

  let copiedKey = $state<string | null>(null);
  let copiedFeedback = $state('');
  let copyTimer: number | null = null;
  let mergeCodeEl: HTMLElement | null = $state(null);

  function triggerCopyFeedback(key: string, feedback: string): void {
    copiedKey = key;
    copiedFeedback = feedback;
    if (copyTimer !== null) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copiedKey = null;
      copiedFeedback = '';
      copyTimer = null;
    }, 1600);
  }

  async function handleCopyText(
    key: string,
    text: string,
    announceLabel: string,
    fallbackEl?: HTMLElement | null,
  ): Promise<void> {
    const ok = await copyTextToClipboard(text, fallbackEl);
    const feedback = ok ? t.copied : t.selectToCopy;
    triggerCopyFeedback(key, feedback);
    onAnnounce(`${feedback}: ${announceLabel}`);
  }

  function collectWorkflowCommits(
    snap: GitGraphSnapshot,
    wf: GitGraphWorkflowItem,
  ): GitGraphCommitNode[] {
    const commitBySha = new Map(snap.commits.map((c) => [c.sha, c]));
    const out: GitGraphCommitNode[] = [];
    const seen = new Set<string>();
    const includeHeadSha = Boolean(wf.headSha) && wf.headSha !== wf.baseSha;
    const candidateShas = [
      ...wf.spanCommitShas,
      ...(includeHeadSha && wf.headSha ? [wf.headSha] : []),
      ...(wf.commitSha ? [wf.commitSha] : []),
      ...(wf.revertCommitSha ? [wf.revertCommitSha] : []),
    ];
    for (const sha of candidateShas) {
      if (seen.has(sha)) continue;
      const found = commitBySha.get(sha);
      if (found) {
        seen.add(sha);
        out.push(found);
      }
    }
    return out;
  }

  function aggregateCommitFiles(commits: GitGraphCommitNode[]): GitGraphFileChange[] {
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

  function formatChecklistText(id: string, rawText: string): string {
    const trimmed = rawText.trim();
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRe = new RegExp(`^${escapedId}(?:[.:)\\-]\\s*|\\s+)`);
    return prefixRe.test(trimmed) ? trimmed.replace(prefixRe, '') : trimmed;
  }

  function diffStatusColor(status: GitGraphFileChange['status']): string {
    if (status === 'A') return 'bg-[var(--sem-emerald-bg)] text-[var(--sem-emerald-fg)] border-[var(--sem-emerald-bd)]';
    if (status === 'D') return 'bg-[var(--sem-rose-bg)] text-[var(--sem-rose-fg)] border-[var(--sem-rose-bd)]';
    if (status === 'R' || status === 'C') return 'bg-[var(--sem-violet-bg)] text-[var(--sem-violet-fg)] border-[var(--sem-violet-bd)]';
    return 'bg-[var(--sem-amber-bg)] text-[var(--sem-amber-fg)] border-[var(--sem-amber-bd)]';
  }

  const wfVM = $derived.by(() => {
    if (!snapshot || selectedItem?.kind !== 'workflow') return null;
    const wf = snapshot.workflows.find((w) => w.slug === selectedItem.slug);
    if (!wf) return null;
    const displayStage = localizedStageLabel(wf.stage, wf.stageLabel, locale);
    const readiness = wf.mergeReadiness;
    const targetBranch =
      readiness?.targetBranch ?? wf.targetBranch ?? wf.baseRef ?? snapshot.defaultBranch;
    const baseRef = wf.baseRef ?? snapshot.defaultBranch;
    const baseShort = wf.baseSha ? `@${wf.baseSha.slice(0, 7)}` : '';
    const ahead = readiness?.aheadCount ?? 0;
    const hasConflict = readiness?.status === 'conflict';
    const spanCommits = collectWorkflowCommits(snapshot, wf);
    const aggregatedFiles = aggregateCommitFiles(spanCommits);
    const doneCount = wf.tasksDone ?? wf.tasksChecklist?.filter((i) => i.done).length ?? 0;
    const totalCount = wf.tasksTotal ?? wf.tasksChecklist?.length ?? 0;
    return {
      wf,
      displayStage,
      stageClass: pillToneClass(stagePillTone(wf.stage)),
      riskClass: wf.riskTier
        ? pillToneClass(
            wf.riskTier === 'red' ? 'rose' : wf.riskTier === 'yellow' ? 'amber' : 'emerald',
          )
        : '',
      readiness,
      targetBranch,
      baseRef,
      showReadiness: Boolean(readiness || wf.isActive || isNeedsDecisionStage(wf.stage)),
      readinessCardClass:
        hasConflict || wf.stage === 'blocked'
          ? 'border-[var(--sem-rose-bd)] bg-[var(--sem-rose-bg)]'
          : ahead > 0 && (readiness?.status === 'clean' || readiness?.status === 'fast_forward')
            ? 'border-[var(--sem-emerald-bd)] bg-[var(--sem-emerald-bg)]'
            : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]',
      routeLabel:
        baseRef === targetBranch
          ? `→ ${targetBranch}${baseShort}`
          : `${baseRef}${baseShort} → ${targetBranch}`,
      readinessPills: buildWorkflowReadinessPills(wf, targetBranch, t, false),
      canShowMergeAction: wf.isActive && ahead > 0 && MERGE_READY_STAGES.has(wf.stage),
      mergeCommand: `@SpecOvO merge ${wf.slug} into ${targetBranch}`,
      reviewDocUrl: isSafeExternalUrl(wf.reviewDocUrl) ? wf.reviewDocUrl : undefined,
      spanCommits,
      aggregatedFiles,
      doneCount,
      totalCount,
    };
  });

  const branchVM = $derived.by(() => {
    if (!snapshot || selectedItem?.kind !== 'branch') return null;
    const branch = snapshot.branches.find((b) => b.name === selectedItem.name);
    if (!branch) return null;
    const headCommit = snapshot.commits.find((c) => c.sha === branch.headSha);
    const hasDefaultDiv =
      !branch.isDefault &&
      (typeof branch.aheadOfDefault === 'number' || typeof branch.behindDefault === 'number');
    const defaultStatus = hasDefaultDiv
      ? deriveBranchDivergenceStatus(branch.aheadOfDefault, branch.behindDefault)
      : undefined;
    const defaultBadge = defaultStatus ? mergeReadinessBadge(defaultStatus, 0, t) : null;
    return { branch, headCommit, hasDefaultDiv, defaultBadge };
  });

  const commitVM = $derived.by(() => {
    if (!snapshot || selectedItem?.kind !== 'commit') return null;
    const commit = snapshot.commits.find((c) => c.sha === selectedItem.sha);
    if (!commit) return null;
    const linkedWf = commit.workflowSlug
      ? snapshot.workflows.find((w) => w.slug === commit.workflowSlug)
      : undefined;
    return {
      commit,
      reviewDocUrl: isSafeExternalUrl(linkedWf?.reviewDocUrl)
        ? linkedWf!.reviewDocUrl
        : undefined,
    };
  });

  const hasValidTarget = $derived(Boolean(wfVM || branchVM || commitVM));

  $effect(() => {
    const el = dialogEl;
    if (!el) return;
    if (selectedItem && hasValidTarget) {
      if (!el.open) el.show();
    } else if (el.open) {
      el.close();
    }
  });
</script>

{#snippet shaButton(fullSha: string, shortSha: string)}
  <button
    type="button"
    class="inline-flex items-center gap-1 h-6 px-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] mono text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer shrink-0"
    aria-label={`${t.copySha} ${shortSha}`}
    onclick={() => void handleCopyText(`sha:${fullSha}`, fullSha, shortSha)}
  >
    <Icon name={copiedKey === `sha:${fullSha}` ? 'check' : 'copy'} size={11} />
    <span>{copiedKey === `sha:${fullSha}` ? copiedFeedback : shortSha}</span>
  </button>
{/snippet}

{#snippet commitListSection(heading: string, commits: GitGraphCommitNode[])}
  <section class="space-y-2">
    <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)] tabular">
      {heading} ({commits.length})
    </h2>
    <ul class="m-0 p-0 list-none space-y-1.5">
      {#each commits as c (c.sha)}
        <li class="p-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] space-y-1">
          <div class="flex items-start justify-between gap-2">
            <span class="text-[12px] font-medium text-[var(--ink-primary)] break-words">
              {c.subject}
            </span>
            {@render shaButton(c.sha, c.shortSha)}
          </div>
          <div class="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
            <span>{c.authorName}</span>
            <span>·</span>
            <span class="tabular">{formatRelativeTime(c.timestamp, locale)}</span>
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/snippet}

{#snippet diffstatSection(heading: string, files: GitGraphFileChange[])}
  <section class="space-y-2">
    <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)] tabular">
      {heading} ({files.length})
    </h2>
    <ul class="m-0 p-0 list-none divide-y divide-[var(--border-hairline)] rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
      {#each files as file (file.path)}
        <li class="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11.5px]">
          <div class="flex items-center gap-1.5 min-w-0">
            <span
              class={`mono inline-flex items-center justify-center w-4 h-4 rounded border text-[10px] font-semibold shrink-0 ${diffStatusColor(file.status)}`}
            >
              {file.status}
            </span>
            <span class="mono truncate text-[var(--ink-primary)]" title={file.path}>
              {file.path}
            </span>
          </div>
          {#if (file.additions ?? 0) + (file.deletions ?? 0) > 0}
            <div class="mono flex items-center gap-1.5 shrink-0 text-[11px]">
              {#if (file.additions ?? 0) > 0}
                <span class="text-[var(--sem-emerald-fg)]">+{file.additions}</span>
              {/if}
              {#if (file.deletions ?? 0) > 0}
                <span class="text-[var(--sem-rose-fg)]">-{file.deletions}</span>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/snippet}

{#snippet headerActions(reviewDocUrl?: string)}
  <div class="flex items-center gap-1.5 shrink-0">
    {#if reviewDocUrl}
      <a
        class="inline-doc-btn h-7 px-2.5"
        href={reviewDocUrl}
        target="_blank"
        rel="noopener noreferrer"
        onclick={(e) => {
          e.stopPropagation();
          onOpenExternalUrl?.(reviewDocUrl, e);
        }}
      >
        <span>{t.reviewDoc}</span>
        <Icon name="external-link" size={11} />
      </a>
    {/if}
    <button
      type="button"
      class="icon-btn w-7"
      aria-label={t.closeDrawer}
      onclick={() => dialogEl?.close()}
    >
      <Icon name="x" size={15} />
    </button>
  </div>
{/snippet}

<dialog
  bind:this={dialogEl}
  class="detail-drawer"
  aria-labelledby="drawer-title"
  onclose={() => {
    if (dialogEl) dialogEl.returnValue = '';
    onClose();
  }}
>
  {#if wfVM}
    <div class="drawer-header flex items-start justify-between gap-2 px-4 py-3 border-b border-[var(--border-hairline)] shrink-0">
      <div class="min-w-0 flex-1 space-y-1.5">
        <h1 id="drawer-title" class="m-0 text-[14px] font-semibold leading-snug text-[var(--ink-primary)] break-words">
          {wfVM.wf.title || wfVM.wf.slug}
        </h1>
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class={wfVM.stageClass}>{wfVM.displayStage}</span>
          <span class="branch-chip mono">{wfVM.wf.slug}</span>
          {#if wfVM.wf.branch}
            <span class="branch-chip is-workflow mono">
              <Icon name="git-branch" size={11} />
              <span>{wfVM.wf.branch}</span>
            </span>
          {/if}
          {#if wfVM.wf.riskTier}
            <span class={wfVM.riskClass}>{wfVM.wf.riskTier.toUpperCase()}</span>
          {/if}
          {#if wfVM.wf.dirtyFileCount && wfVM.wf.dirtyFileCount > 0}
            <span class="pill pill-amber">{t.dirtyFiles(wfVM.wf.dirtyFileCount)}</span>
          {/if}
        </div>
      </div>
      {@render headerActions(wfVM.reviewDocUrl)}
    </div>

    <div class="drawer-body flex-1 overflow-y-auto px-4 py-3 space-y-4">
      {#if wfVM.showReadiness}
        <section class="space-y-2">
          <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
            {t.mergeDecisionHeading}
          </h2>
          <div class={`p-3 rounded-lg border space-y-2.5 ${wfVM.readinessCardClass}`}>
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <span class="mono text-[12px] font-medium text-[var(--ink-primary)]">
                {wfVM.routeLabel}
              </span>
              <div class="flex items-center gap-1.5 flex-wrap">
                {#each wfVM.readinessPills as p, i (i)}
                  <span class={p.tone ? pillToneClass(p.tone) : p.mono ? 'pill mono' : 'pill'}>
                    {p.label}
                  </span>
                {/each}
              </div>
            </div>

            {#if wfVM.readiness && wfVM.readiness.conflictFiles.length > 0}
              <div class="space-y-1">
                <div class="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--sem-rose-fg)]">
                  <Icon name="alert-triangle" size={13} />
                  <span>{t.conflictListHeading}</span>
                </div>
                <ul class="m-0 pl-4 space-y-0.5 mono text-[11.5px] text-[var(--ink-primary)]">
                  {#each wfVM.readiness.conflictFiles as f (f)}
                    <li class="break-all">{f}</li>
                  {/each}
                </ul>
              </div>
            {/if}

            {#if wfVM.readiness && wfVM.readiness.overlappingFiles.length > 0}
              <div class="space-y-1">
                <div class="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--sem-amber-fg)]">
                  <Icon name="layers" size={13} />
                  <span>
                    {t.overlapListHeading} ({wfVM.readiness.overlappingSlugs.join(', ')})
                  </span>
                </div>
                <ul class="m-0 pl-4 space-y-0.5 mono text-[11.5px] text-[var(--ink-primary)]">
                  {#each wfVM.readiness.overlappingFiles as f (f)}
                    <li class="break-all">{f}</li>
                  {/each}
                </ul>
              </div>
            {/if}

            {#if wfVM.canShowMergeAction}
              <div class="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-[var(--border-hairline)]">
                <code
                  bind:this={mergeCodeEl}
                  class="mono text-[11.5px] px-2 py-1 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--ink-primary)] break-all"
                >
                  {wfVM.mergeCommand}
                </code>
                <button
                  type="button"
                  data-action="copy-merge-instruction"
                  class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-[var(--focus-ring)] text-white text-[11.5px] font-medium hover:brightness-110 cursor-pointer shrink-0"
                  onclick={() =>
                    void handleCopyText('merge', wfVM.mergeCommand, wfVM.mergeCommand, mergeCodeEl)}
                >
                  <Icon name={copiedKey === 'merge' ? 'check' : 'copy'} size={13} />
                  <span>{copiedKey === 'merge' ? copiedFeedback : t.copyMergePrompt}</span>
                </button>
              </div>
            {:else}
              <p class="m-0 text-[12px] text-[var(--ink-secondary)]">
                {t.waitingForImplCommits(wfVM.baseRef)}
              </p>
            {/if}
          </div>
        </section>
      {/if}

      <section class="space-y-2">
        <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
          {t.metadataHeading}
        </h2>
        <div class="grid grid-cols-2 gap-2">
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.requesterLabel}</div>
            <div class="text-[12px] font-medium">
              {#if wfVM.wf.requester}
                <OwnerChip name={wfVM.wf.requester} />
              {:else}
                —
              {/if}
            </div>
          </div>
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.stageLabel}</div>
            <div class="text-[12px] font-medium text-[var(--ink-primary)]">
              {wfVM.displayStage}{wfVM.wf.revisionRound ? ` · R${wfVM.wf.revisionRound}` : ''}
            </div>
          </div>
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">
              {wfVM.baseRef === wfVM.targetBranch ? t.targetBranchLabel : t.baseTargetLabel}
            </div>
            <div class="mono text-[11.5px] text-[var(--ink-primary)] truncate">
              {wfVM.baseRef === wfVM.targetBranch
                ? wfVM.targetBranch
                : `${wfVM.baseRef} → ${wfVM.targetBranch}`}
            </div>
          </div>
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.coderReviewerLabel}</div>
            <div class="mono text-[11.5px] text-[var(--ink-primary)] truncate">
              {wfVM.wf.coderLabel || wfVM.wf.reviewerLabel
                ? `${wfVM.wf.coderLabel ?? '—'} / ${wfVM.wf.reviewerLabel ?? '—'}`
                : '—'}
            </div>
          </div>
        </div>
      </section>

      {#if wfVM.spanCommits.length > 0}
        {@render commitListSection(t.commitsHeading, wfVM.spanCommits)}
      {/if}
      {#if wfVM.wf.dirtyFiles && wfVM.wf.dirtyFiles.length > 0}
        {@render diffstatSection(t.dirtyFilesHeading, wfVM.wf.dirtyFiles)}
      {/if}
      {#if wfVM.aggregatedFiles.length > 0}
        {@render diffstatSection(t.changedFilesHeading, wfVM.aggregatedFiles)}
      {/if}

      {#if wfVM.wf.tasksChecklist && wfVM.wf.tasksChecklist.length > 0}
        <details class="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
          <summary class="px-3 py-2 text-[12px] font-medium text-[var(--ink-secondary)] cursor-pointer tabular">
            {t.tasksDetailSummary(wfVM.doneCount, wfVM.totalCount)}
          </summary>
          <ul class="m-0 px-3 pb-2.5 pt-1 list-none space-y-1.5 border-t border-[var(--border-hairline)]">
            {#each wfVM.wf.tasksChecklist as item (item.id)}
              <li
                class={[
                  'flex items-start gap-2 text-[12px]',
                  item.done ? 'text-[var(--ink-muted)]' : 'text-[var(--ink-primary)]',
                ]}
              >
                <span
                  class={[
                    'mt-0.5 inline-flex items-center justify-center w-4 h-4 rounded border shrink-0',
                    item.done
                      ? 'bg-[var(--sem-emerald-bg)] border-[var(--sem-emerald-bd)] text-[var(--sem-emerald-fg)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-canvas)]',
                  ]}
                  aria-hidden="true"
                >
                  {#if item.done}
                    <Icon name="check" size={10} />
                  {/if}
                </span>
                <span class="mono text-[11px] text-[var(--ink-muted)] shrink-0">{item.id}</span>
                <span>{formatChecklistText(item.id, item.text)}</span>
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    </div>
  {:else if branchVM && snapshot}
    <div class="drawer-header flex items-start justify-between gap-2 px-4 py-3 border-b border-[var(--border-hairline)] shrink-0">
      <div class="min-w-0 flex-1 space-y-1.5">
        <h1 id="drawer-title" class="m-0 text-[14px] font-semibold leading-snug text-[var(--ink-primary)] break-all">
          {branchVM.branch.name}
        </h1>
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class={['branch-chip mono', branchVM.branch.isDefault && 'is-default']}>
            <Icon name="git-branch" size={11} />
            <span>{branchVM.branch.name}</span>
          </span>
          <span class="pill">{branchVM.branch.kind}</span>
          {#if branchVM.defaultBadge}
            <span class={pillToneClass(branchVM.defaultBadge.tone)}>{branchVM.defaultBadge.label}</span>
          {/if}
          {#if branchVM.branch.upstream}
            <span class="pill mono">
              ↑{branchVM.branch.aheadOfUpstream ?? 0} ↓{branchVM.branch.behindUpstream ?? 0} {branchVM.branch.upstream}
            </span>
          {/if}
        </div>
      </div>
      {@render headerActions(undefined)}
    </div>

    <div class="drawer-body flex-1 overflow-y-auto px-4 py-3 space-y-4">
      {#if branchVM.hasDefaultDiv || branchVM.branch.upstream}
        <section class="space-y-2">
          <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
            {t.metadataHeading}
          </h2>
          <div class="grid grid-cols-2 gap-2">
            {#if branchVM.hasDefaultDiv}
              <div class="kv-box">
                <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">
                  {t.vsDefaultBranch(snapshot.defaultBranch)}
                </div>
                <div class="mono text-[12px] text-[var(--ink-primary)]">
                  +{branchVM.branch.aheadOfDefault ?? 0} / -{branchVM.branch.behindDefault ?? 0}
                </div>
              </div>
            {/if}
            {#if branchVM.branch.upstream}
              <div class="kv-box">
                <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.vsUpstreamLabel}</div>
                <div class="mono text-[12px] text-[var(--ink-primary)] truncate">
                  {branchVM.branch.upstream} (↑{branchVM.branch.aheadOfUpstream ?? 0} ↓{branchVM.branch.behindUpstream ?? 0})
                </div>
              </div>
            {/if}
          </div>
        </section>
      {/if}

      {#if branchVM.headCommit}
        {@render commitListSection(t.commitsHeading, [branchVM.headCommit])}
        {#if branchVM.headCommit.files && branchVM.headCommit.files.length > 0}
          {@render diffstatSection(t.changedFilesHeading, branchVM.headCommit.files)}
        {/if}
      {/if}
    </div>
  {:else if commitVM}
    <div class="drawer-header flex items-start justify-between gap-2 px-4 py-3 border-b border-[var(--border-hairline)] shrink-0">
      <div class="min-w-0 flex-1 space-y-1.5">
        <h1 id="drawer-title" class="m-0 text-[14px] font-semibold leading-snug text-[var(--ink-primary)] break-words">
          {commitVM.commit.subject}
        </h1>
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class="dag-sha">{commitVM.commit.shortSha}</span>
          {#each commitVM.commit.refs as ref (ref)}
            <span class="branch-chip mono">{ref}</span>
          {/each}
        </div>
      </div>
      {@render headerActions(commitVM.reviewDocUrl)}
    </div>

    <div class="drawer-body flex-1 overflow-y-auto px-4 py-3 space-y-4">
      <section class="space-y-2">
        <h2 class="m-0 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
          {t.metadataHeading}
        </h2>
        <div class="grid grid-cols-2 gap-2">
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.authorLabel}</div>
            <div class="text-[12px] font-medium">
              {#if commitVM.commit.authorName}
                <OwnerChip name={commitVM.commit.authorName} />
              {:else}
                —
              {/if}
            </div>
          </div>
          <div class="kv-box">
            <div class="text-[10.5px] text-[var(--ink-muted)] mb-0.5">{t.commitShaLabel}</div>
            {@render shaButton(commitVM.commit.sha, commitVM.commit.shortSha)}
          </div>
        </div>
      </section>

      {#if commitVM.commit.files && commitVM.commit.files.length > 0}
        {@render diffstatSection(t.changedFilesHeading, commitVM.commit.files)}
      {:else}
        <p class="m-0 text-[12px] text-[var(--ink-muted)]">{t.noFilesRecorded}</p>
      {/if}
    </div>
  {/if}
</dialog>

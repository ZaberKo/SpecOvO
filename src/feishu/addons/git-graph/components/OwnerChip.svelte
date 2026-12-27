<script lang="ts">
  interface Props {
    name?: string;
    compact?: boolean;
  }

  let { name, compact = false }: Props = $props();

  const AVATAR_TONES = [
    'bg-[var(--sem-indigo-bg)] text-[var(--sem-indigo-fg)] border-[var(--sem-indigo-bd)]',
    'bg-[var(--sem-blue-bg)] text-[var(--sem-blue-fg)] border-[var(--sem-blue-bd)]',
    'bg-[var(--sem-violet-bg)] text-[var(--sem-violet-fg)] border-[var(--sem-violet-bd)]',
    'bg-[var(--sem-emerald-bg)] text-[var(--sem-emerald-fg)] border-[var(--sem-emerald-bd)]',
    'bg-[var(--sem-amber-bg)] text-[var(--sem-amber-fg)] border-[var(--sem-amber-bd)]',
    'bg-[var(--sem-slate-bg)] text-[var(--sem-slate-fg)] border-[var(--sem-slate-bd)]',
  ] as const;

  function computeInitials(displayName: string): string {
    const trimmed = displayName.trim();
    if (!trimmed) return '?';
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const first = Array.from(words[0]!)[0] ?? '';
      const last = Array.from(words[words.length - 1]!)[0] ?? '';
      return `${first}${last}`.toUpperCase();
    }
    const chars = Array.from(trimmed);
    return chars.length === 1
      ? chars[0]!.toUpperCase()
      : `${chars[0]!}${chars[1]!}`.toUpperCase();
  }

  function toneClass(seed: string): string {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i += 1) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return AVATAR_TONES[Math.abs(h) % AVATAR_TONES.length]!;
  }

  const clean = $derived(name?.trim() ?? '');
  const initials = $derived(clean ? computeInitials(clean) : '');
  const tone = $derived(clean ? toneClass(clean) : '');
</script>

{#if clean}
  <span
    class={[
      'owner-chip inline-flex items-center gap-1.5 min-w-0 max-w-[140px] text-[12px] text-[var(--ink-secondary)]',
      compact && 'is-compact',
    ]}
    title={clean}
  >
    <span
      class={[
        'owner-avatar inline-flex items-center justify-center shrink-0 rounded-full border text-[9px] font-semibold tracking-tight select-none',
        compact ? 'w-[18px] h-[18px]' : 'w-5 h-5',
        tone,
      ]}
      aria-hidden="true"
    >
      {initials}
    </span>
    <span class="owner-name truncate">{clean}</span>
  </span>
{/if}

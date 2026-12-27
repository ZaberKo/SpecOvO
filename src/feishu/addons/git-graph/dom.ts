import type { UiLocale } from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type DomChild = Node | string | number | null | undefined | false;

export interface DomAttrs {
  className?: string;
  id?: string;
  text?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  title?: string;
  htmlFor?: string;
  role?: string;
  tabIndex?: number;
  disabled?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  scope?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-expanded'?: string;
  'aria-pressed'?: string;
  'aria-selected'?: string;
  'aria-current'?: string;
  'aria-controls'?: string;
  'aria-live'?: string;
  'aria-atomic'?: string;
  'aria-hidden'?: string;
  closedby?: string;
  dataset?: Record<string, string | undefined>;
  style?: Partial<Record<string, string>>;
  on?: Partial<{
    [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void;
  }>;
}

/**
 * Strictly safe DOM element factory using `document.createElement`, `textContent`,
 * `setAttribute`, and `appendChild` with zero raw HTML string parsing.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: DomAttrs | null,
  ...children: DomChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    if (attrs.className) node.className = attrs.className;
    if (attrs.id) node.id = attrs.id;
    if (attrs.text !== undefined) node.textContent = attrs.text;
    if (attrs.title) node.title = attrs.title;
    if (attrs.role) node.setAttribute('role', attrs.role);
    if (attrs.tabIndex !== undefined) node.tabIndex = attrs.tabIndex;
    if (attrs.type !== undefined) node.setAttribute('type', attrs.type);
    if (attrs.value !== undefined && 'value' in node) {
      (node as HTMLInputElement).value = attrs.value;
    }
    if (attrs.placeholder !== undefined) node.setAttribute('placeholder', attrs.placeholder);
    if (attrs.htmlFor !== undefined) node.setAttribute('for', attrs.htmlFor);
    if (attrs.disabled) node.setAttribute('disabled', '');
    if (attrs.href !== undefined) node.setAttribute('href', attrs.href);
    if (attrs.target !== undefined) node.setAttribute('target', attrs.target);
    if (attrs.rel !== undefined) node.setAttribute('rel', attrs.rel);
    if (attrs.scope !== undefined) node.setAttribute('scope', attrs.scope);
    if (attrs.closedby !== undefined) node.setAttribute('closedby', attrs.closedby);

    const ariaKeys = [
      'aria-label',
      'aria-labelledby',
      'aria-describedby',
      'aria-expanded',
      'aria-pressed',
      'aria-selected',
      'aria-current',
      'aria-controls',
      'aria-live',
      'aria-atomic',
      'aria-hidden',
    ] as const;
    for (const key of ariaKeys) {
      const val = attrs[key];
      if (val !== undefined) node.setAttribute(key, val);
    }

    if (attrs.dataset) {
      for (const [k, v] of Object.entries(attrs.dataset)) {
        if (v !== undefined) node.dataset[k] = v;
      }
    }

    if (attrs.style) {
      for (const [prop, val] of Object.entries(attrs.style)) {
        if (val !== undefined) {
          node.style.setProperty(prop, val);
        }
      }
    }

    if (attrs.on) {
      for (const [eventName, handler] of Object.entries(attrs.on)) {
        if (handler) {
          node.addEventListener(eventName, handler as EventListener);
        }
      }
    }
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }

  return node;
}

/**
 * Strictly safe SVG element factory via `document.createElementNS`.
 */
export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number | undefined>,
  ...children: SVGElement[]
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined) node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    node.appendChild(child);
  }
  return node;
}

export function clear(node: Element): void {
  node.replaceChildren();
}

export type IconName =
  | 'git-branch'
  | 'git-commit'
  | 'git-merge'
  | 'tag'
  | 'search'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'maximize'
  | 'minimize'
  | 'external-link'
  | 'copy'
  | 'check'
  | 'alert-triangle'
  | 'check-circle'
  | 'x-circle'
  | 'chevron-right'
  | 'chevron-down'
  | 'x'
  | 'file-code'
  | 'layers'
  | 'table'
  | 'kanban'
  | 'clock'
  | 'folder-git'
  | 'globe';

interface IconShape {
  tag: 'path' | 'circle' | 'line' | 'rect' | 'polyline';
  attrs: Record<string, string | number>;
}

const ICON_SHAPES: Record<IconName, IconShape[]> = {
  'git-branch': [
    { tag: 'line', attrs: { x1: 6, y1: 3, x2: 6, y2: 15 } },
    { tag: 'circle', attrs: { cx: 18, cy: 6, r: 3 } },
    { tag: 'circle', attrs: { cx: 6, cy: 18, r: 3 } },
    { tag: 'path', attrs: { d: 'M18 9a9 9 0 0 1-9 9' } },
  ],
  'git-commit': [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 3 } },
    { tag: 'line', attrs: { x1: 3, y1: 12, x2: 9, y2: 12 } },
    { tag: 'line', attrs: { x1: 15, y1: 12, x2: 21, y2: 12 } },
  ],
  'git-merge': [
    { tag: 'circle', attrs: { cx: 18, cy: 18, r: 3 } },
    { tag: 'circle', attrs: { cx: 6, cy: 6, r: 3 } },
    { tag: 'path', attrs: { d: 'M6 21V9a9 9 0 0 0 9 9' } },
  ],
  tag: [
    { tag: 'path', attrs: { d: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z' } },
    { tag: 'circle', attrs: { cx: 7, cy: 7, r: 1.5 } },
  ],
  search: [
    { tag: 'circle', attrs: { cx: 11, cy: 11, r: 7 } },
    { tag: 'line', attrs: { x1: 20, y1: 20, x2: 16.65, y2: 16.65 } },
  ],
  sun: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 4 } },
    { tag: 'path', attrs: { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41' } },
  ],
  moon: [
    { tag: 'path', attrs: { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' } },
  ],
  monitor: [
    { tag: 'rect', attrs: { x: 2, y: 3, width: 20, height: 14, rx: 2 } },
    { tag: 'line', attrs: { x1: 8, y1: 21, x2: 16, y2: 21 } },
    { tag: 'line', attrs: { x1: 12, y1: 17, x2: 12, y2: 21 } },
  ],
  maximize: [
    { tag: 'polyline', attrs: { points: '15 3 21 3 21 9' } },
    { tag: 'polyline', attrs: { points: '9 21 3 21 3 15' } },
    { tag: 'line', attrs: { x1: 21, y1: 3, x2: 14, y2: 10 } },
    { tag: 'line', attrs: { x1: 3, y1: 21, x2: 10, y2: 14 } },
  ],
  minimize: [
    { tag: 'polyline', attrs: { points: '4 14 10 14 10 20' } },
    { tag: 'polyline', attrs: { points: '20 10 14 10 14 4' } },
    { tag: 'line', attrs: { x1: 14, y1: 10, x2: 21, y2: 3 } },
    { tag: 'line', attrs: { x1: 3, y1: 21, x2: 10, y2: 14 } },
  ],
  'external-link': [
    { tag: 'path', attrs: { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' } },
    { tag: 'polyline', attrs: { points: '15 3 21 3 21 9' } },
    { tag: 'line', attrs: { x1: 10, y1: 14, x2: 21, y2: 3 } },
  ],
  copy: [
    { tag: 'rect', attrs: { x: 9, y: 9, width: 13, height: 13, rx: 2 } },
    { tag: 'path', attrs: { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' } },
  ],
  check: [
    { tag: 'polyline', attrs: { points: '20 6 9 17 4 12' } },
  ],
  'alert-triangle': [
    { tag: 'path', attrs: { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' } },
    { tag: 'line', attrs: { x1: 12, y1: 9, x2: 12, y2: 13 } },
    { tag: 'line', attrs: { x1: 12, y1: 17, x2: 12.01, y2: 17 } },
  ],
  'check-circle': [
    { tag: 'path', attrs: { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' } },
    { tag: 'polyline', attrs: { points: '22 4 12 14.01 9 11.01' } },
  ],
  'x-circle': [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 10 } },
    { tag: 'line', attrs: { x1: 15, y1: 9, x2: 9, y2: 15 } },
    { tag: 'line', attrs: { x1: 9, y1: 9, x2: 15, y2: 15 } },
  ],
  'chevron-right': [
    { tag: 'polyline', attrs: { points: '9 18 15 12 9 6' } },
  ],
  'chevron-down': [
    { tag: 'polyline', attrs: { points: '6 9 12 15 18 9' } },
  ],
  x: [
    { tag: 'line', attrs: { x1: 18, y1: 6, x2: 6, y2: 18 } },
    { tag: 'line', attrs: { x1: 6, y1: 6, x2: 18, y2: 18 } },
  ],
  'file-code': [
    { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' } },
    { tag: 'polyline', attrs: { points: '14 2 14 8 20 8' } },
    { tag: 'polyline', attrs: { points: '10 13 8 15 10 17' } },
    { tag: 'polyline', attrs: { points: '14 13 16 15 14 17' } },
  ],
  layers: [
    { tag: 'path', attrs: { d: 'M12 2L2 7l10 5 10-5-10-5z' } },
    { tag: 'path', attrs: { d: 'M2 17l10 5 10-5' } },
    { tag: 'path', attrs: { d: 'M2 12l10 5 10-5' } },
  ],
  table: [
    { tag: 'rect', attrs: { x: 3, y: 3, width: 18, height: 18, rx: 2 } },
    { tag: 'line', attrs: { x1: 3, y1: 9, x2: 21, y2: 9 } },
    { tag: 'line', attrs: { x1: 9, y1: 3, x2: 9, y2: 21 } },
  ],
  kanban: [
    { tag: 'rect', attrs: { x: 3, y: 4, width: 18, height: 16, rx: 2 } },
    { tag: 'line', attrs: { x1: 9, y1: 4, x2: 9, y2: 20 } },
    { tag: 'line', attrs: { x1: 15, y1: 4, x2: 15, y2: 20 } },
  ],
  clock: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 9 } },
    { tag: 'polyline', attrs: { points: '12 7 12 12 15 14' } },
  ],
  'folder-git': [
    { tag: 'path', attrs: { d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2z' } },
    { tag: 'circle', attrs: { cx: 12, cy: 13, r: 2 } },
    { tag: 'line', attrs: { x1: 8, y1: 13, x2: 10, y2: 13 } },
    { tag: 'line', attrs: { x1: 14, y1: 13, x2: 16, y2: 13 } },
  ],
  globe: [
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 9 } },
    { tag: 'line', attrs: { x1: 3, y1: 12, x2: 21, y2: 12 } },
    { tag: 'path', attrs: { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' } },
  ],
};

/**
 * Renders a crisp decorative stroke SVG icon using `createElementNS`.
 */
export function icon(name: IconName, size = 14, className?: string): SVGSVGElement {
  const safeSize = Number.isFinite(size) && size > 0 ? Math.round(size) : 14;
  const shapes = ICON_SHAPES[name];
  const children = shapes.map((s) => svgEl(s.tag, s.attrs));
  return svgEl(
    'svg',
    {
      width: safeSize,
      height: safeSize,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.85,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      class: className ? `icon ${className}` : 'icon',
    },
    ...children,
  );
}

const AVATAR_TONES = ['indigo', 'blue', 'violet', 'emerald', 'amber', 'slate'] as const;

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
  if (chars.length === 1) return chars[0]!.toUpperCase();
  return `${chars[0]!}${chars[1]!}`.toUpperCase();
}

function hashTone(seed: string): (typeof AVATAR_TONES)[number] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_TONES[Math.abs(h) % AVATAR_TONES.length]!;
}

/**
 * Renders a compact Linear-grade owner chip with deterministic initials avatar + display name.
 */
export function ownerChip(displayName: string | undefined, compact = false): HTMLElement | null {
  const clean = displayName?.trim();
  if (!clean) return null;
  const tone = hashTone(clean);
  return el(
    'span',
    { className: `owner-chip${compact ? ' is-compact' : ''}`, title: clean },
    el('span', {
      className: `owner-avatar tone-${tone}`,
      'aria-hidden': 'true',
      text: computeInitials(clean),
    }),
    el('span', { className: 'owner-name', text: clean }),
  );
}

/**
 * Formats an ISO timestamp into a compact relative time label in `en-US` or `zh-CN`.
 */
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

/**
 * Formats an ISO timestamp as `HH:mm UTC` for the header sync status badge.
 */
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

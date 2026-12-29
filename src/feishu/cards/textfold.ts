/**
 * Authentic TextFold deterministic Markdown AST block folder.
 *
 * Ported from `textfold/plugins/textfold/hooks/fold.ts`: folds a structured
 * Markdown reply to fewer words directly from its own sentences — zero secondary
 * LLM call, nothing rewritten, preserving inline code, CJK sentence stops,
 * balanced bold/code spans, headings, tables, and short code blocks.
 */

export const TEXTFOLD_LEVELS = ["Full", "Brief", "Points", "Outline", "Gist"] as const;
export const LEVELS = TEXTFOLD_LEVELS;

export type TextFoldLevelName = (typeof TEXTFOLD_LEVELS)[number];
export type TextFoldLevelNumber = 1 | 2 | 3 | 4 | 5;

export type TextFoldBlockKind =
  | "heading"
  | "code"
  | "list"
  | "table"
  | "quote"
  | "para"
  | "rule"
  | "art";

export interface TextFoldBlock {
  kind: TextFoldBlockKind;
  lines: string[];
}

export interface TextFoldResult {
  text: string;
  total: number;
  shown: number;
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const DELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

// A row of a drawing, as Pi draws a mermaid block before the fold sees it:
// one inline code span, then a hard break.
const ART_ROW = /^(`+).*\1 {2}$/;

const ABBREV = /\b(?:e\.g|i\.e|etc|vs|cf|al|approx|Dr|Mr|Ms|Fig|Eq|No)\.$/i;

/**
 * A GFM table starts at a row with a pipe followed by its delimiter row,
 * with or without leading pipes, and may come straight after a paragraph.
 */
function tableAt(lines: string[], i: number): boolean {
  return (
    (lines[i] ?? "").includes("|") &&
    (lines[i + 1] ?? "").includes("|") &&
    DELIM.test(lines[i + 1] ?? "")
  );
}

/**
 * Parse a Markdown string into structural blocks:
 * headings, fenced code blocks, lists, tables, blockquotes, paragraphs, rules, and ASCII/mermaid art.
 */
export function blocks(md: string): TextFoldBlock[] {
  const out: TextFoldBlock[] = [];
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1] ?? "```";
      const buf = [line];
      i += 1;
      while (i < lines.length) {
        const l = lines[i] ?? "";
        buf.push(l);
        i += 1;
        if (l.trim().startsWith(mark)) {
          break;
        }
      }
      out.push({ kind: "code", lines: buf });
      continue;
    }
    if (HEADING.test(line)) {
      out.push({ kind: "heading", lines: [line] });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ kind: "rule", lines: [line] });
      i += 1;
      continue;
    }
    const kind: TextFoldBlockKind =
      /^\s*\|/.test(line) || tableAt(lines, i)
        ? "table"
        : /^\s*>/.test(line)
          ? "quote"
          : ITEM.test(line)
            ? "list"
            : "para";
    const buf = [line];
    i += 1;
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (!l.trim() || FENCE.test(l) || HEADING.test(l)) {
        break;
      }
      if (kind === "para" && (ITEM.test(l) || tableAt(lines, i))) {
        break;
      }
      buf.push(l);
      i += 1;
    }
    const art =
      kind === "para" &&
      buf.length > 1 &&
      buf.slice(0, -1).every((l) => ART_ROW.test(l));
    out.push({ kind: art ? "art" : kind, lines: buf });
  }
  return out;
}

/**
 * Scans inline backtick code spans using CommonMark `N`-backtick delimiter matching,
 * returning any trailing unclosed backtick delimiter (if present) plus the count of
 * `**` bold delimiters appearing strictly outside inline code spans.
 */
export function scanInlineMarkdownBalance(s: string): {
  readonly unclosedCodeDelim: string | null;
  readonly boldDelimsOutsideCode: number;
} {
  let boldDelimsOutsideCode = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      let ticks = 1;
      while (i + ticks < s.length && s[i + ticks] === "`") {
        ticks += 1;
      }
      const delim = "`".repeat(ticks);
      let searchFrom = i + ticks;
      let matchedClose = -1;
      while (searchFrom < s.length) {
        const idx = s.indexOf(delim, searchFrom);
        if (idx === -1) {
          break;
        }
        if (s[idx - 1] !== "`" && s[idx + ticks] !== "`") {
          matchedClose = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (matchedClose !== -1) {
        i = matchedClose + ticks;
        continue;
      }
      return { unclosedCodeDelim: delim, boldDelimsOutsideCode };
    }
    if (s[i] === "*" && s[i + 1] === "*") {
      boldDelimsOutsideCode += 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return { unclosedCodeDelim: null, boldDelimsOutsideCode };
}

/**
 * Closes any bold (`**`) or inline code (`N`-backtick) span that a sentence cut left open.
 */
function balance(s: string): string {
  const { unclosedCodeDelim, boldDelimsOutsideCode } = scanInlineMarkdownBalance(s);
  let out = s;
  if (unclosedCodeDelim) {
    out += unclosedCodeDelim;
  }
  if (boldDelimsOutsideCode % 2 === 1) {
    out += "**";
  }
  return out;
}

function cut(text: string, at: number): { head: string; more: boolean; rest: string } {
  const rest = text.slice(at).trim();
  return {
    head: balance(text.slice(0, at).trim()),
    more: rest.length > 0,
    rest,
  };
}

/**
 * Extract the text's first sentence and whether more follows it.
 * Single- and multi-backtick inline code spans are never cut; Chinese/Japanese stops (`。！？`)
 * end a sentence without requiring a trailing space; decimals (`3.5`), identifiers (`a.b`),
 * ellipses, and common abbreviations (`e.g.`, `i.e.`, `etc.`) are preserved.
 */
export function firstSentence(text: string): { head: string; more: boolean; rest: string } {
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") {
        ticks += 1;
      }
      const delim = "`".repeat(ticks);
      let searchFrom = i + ticks;
      let matchedClose = -1;
      while (searchFrom < text.length) {
        const idx = text.indexOf(delim, searchFrom);
        if (idx === -1) {
          break;
        }
        if (text[idx - 1] !== "`" && text[idx + ticks] !== "`") {
          matchedClose = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (matchedClose !== -1) {
        i = matchedClose + ticks;
        continue;
      }
      break;
    }
    if ("。！？".includes(c)) {
      return cut(text, i + 1);
    }
    if (!".!?".includes(c)) {
      i += 1;
      continue;
    }
    const after = /^([*_)"'”’\]]*)(\s+|$)/.exec(text.slice(i + 1));
    if (!after) {
      i += 1;
      continue;
    }
    if (ABBREV.test(text.slice(0, i + 1))) {
      i += 1;
      continue;
    }
    return cut(text, i + 1 + (after[1] ?? "").length);
  }
  return { head: text.trim(), more: false, rest: "" };
}

function sentences(text: string, n: number): { text: string; more: boolean } {
  let rest = text.trim();
  const out: string[] = [];
  let more = false;
  for (let k = 0; k < n && rest; k += 1) {
    const s = firstSentence(rest);
    out.push(s.head);
    rest = s.rest;
    more = s.more;
  }
  return { text: out.join(" "), more };
}

function items(b: TextFoldBlock): Array<{ indent: number; marker: string; text: string }> {
  const out: Array<{ indent: number; marker: string; text: string }> = [];
  for (const line of b.lines) {
    const m = ITEM.exec(line);
    if (m) {
      out.push({
        indent: (m[1] ?? "").length,
        marker: m[2] ?? "-",
        text: line.slice(m[0].length),
      });
    } else if (out.length) {
      out[out.length - 1]!.text += ` ${line.trim()}`;
    }
  }
  return out;
}

/**
 * Count prose words (excluding fenced code blocks): CJK characters + Latin words.
 */
export function words(md: string): number {
  const plain = md.replace(/```[\s\S]*?```/g, " ");
  const cjk = (plain.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const latin = (
    plain
      .replace(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g, " ")
      .match(/[A-Za-z0-9][\w'’-]*/g) ?? []
  ).length;
  return cjk + latin;
}

/** Below this many weighted reading words a reply is read whole without fold controls. */
export const MIN_WORDS = 80;
/** A fold must hide at least this fraction of reading effort to justify showing fold controls. */
export const MIN_HIDDEN = 0.25;

/**
 * Words weighted by reading effort: a Chinese/Japanese character counts as ~1/1.6 of an English word.
 */
export function readingWords(md: string): number {
  const plain = md.replace(/```[\s\S]*?```/g, " ");
  const cjk = (plain.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  return words(md) - cjk + cjk / 1.6;
}

/**
 * Whether a reply is worth showing folded: long enough (`>= MIN_WORDS`) and
 * folding hides at least `MIN_HIDDEN` (25%) of reading effort.
 */
export function worthFolding(md: string, folded: string): boolean {
  const all = readingWords(md);
  return all >= MIN_WORDS && 1 - readingWords(folded) / all >= MIN_HIDDEN;
}

const MORE = " …";

/**
 * Fold a Markdown document to the requested detail level:
 * - `1`: Full (as written)
 * - `2`: Brief (up to 2 sentences per paragraph/quote, 1st sentence per list item including nested, tables & <=6-line code kept)
 * - `3`: Points (1st sentence per paragraph/quote, top-level list items' 1st sentence, tables & <=6-line code kept)
 * - `4`: Outline (headings + 1st sentence under each heading; falls back to Points if reply has no headings)
 * - `5`: Gist (the reply's single leading sentence)
 */
export function fold(md: string, level: number): TextFoldResult {
  const total = words(md);
  if (level <= 1) {
    return { text: md, total, shown: total };
  }
  const bs = blocks(md);
  let effectiveLevel = level;
  if (effectiveLevel === 4 && !bs.some((b) => b.kind === "heading")) {
    effectiveLevel = 3;
  }
  const out: string[] = [];
  let underHeading = true;
  let first = true;

  for (const b of bs) {
    if (effectiveLevel === 5 && !first) {
      break;
    }
    switch (b.kind) {
      case "rule":
        break;
      case "art":
        if (effectiveLevel <= 3) {
          out.push(b.lines.join("\n"));
        }
        break;
      case "heading":
        if (effectiveLevel <= 4) {
          out.push(b.lines[0] ?? "");
        }
        underHeading = true;
        break;
      case "code":
      case "table":
        if (effectiveLevel > 3) {
          break;
        }
        if (b.kind === "table" || b.lines.length <= 8) {
          out.push(b.lines.join("\n"));
        } else {
          out.push(`\`⋯ ${Math.max(0, b.lines.length - 2)} lines of code\``);
        }
        break;
      case "list": {
        const its = items(b).filter((it) => effectiveLevel === 2 || it.indent === 0);
        if (effectiveLevel <= 3) {
          out.push(
            its
              .map((it) => {
                const s = firstSentence(it.text);
                return `${" ".repeat(it.indent)}${it.marker} ${s.head}${s.more ? MORE : ""}`;
              })
              .join("\n"),
          );
        } else if (underHeading || (effectiveLevel === 5 && first)) {
          const it = its[0];
          if (it) {
            const s = firstSentence(it.text);
            out.push(s.head + (s.more || its.length > 1 ? MORE : ""));
          }
          underHeading = false;
          first = false;
        }
        break;
      }
      case "quote":
      case "para": {
        const raw = b.lines
          .map((l) => (b.kind === "quote" ? l.replace(/^\s*>\s?/, "") : l).trim())
          .join(" ");
        if (effectiveLevel >= 4 && !underHeading) {
          break;
        }
        const s = sentences(raw, effectiveLevel === 2 ? 2 : 1);
        out.push((b.kind === "quote" ? "> " : "") + s.text + (s.more ? MORE : ""));
        underHeading = false;
        first = false;
        break;
      }
    }
  }

  const text = out.join("\n\n");
  return { text, total, shown: words(text) };
}

/** Alias of `fold` exported for top-level consumers (`specovo.foldMarkdown`). */
export const foldMarkdown = fold;

/**
 * Convenience predicate matching `fold.ts`: checks whether folding a Markdown reply
 * to `Points` (level 3) hides at least 25% of reading effort on an >=80-word reply.
 */
export function isMarkdownFoldable(md: string): boolean {
  return worthFolding(md, fold(md, 3).text);
}

/**
 * Normalize a numeric or named TextFold level (including stringified Feishu callback values)
 * into a canonical level number `1..5` (`Full=1, Brief=2, Points=3, Outline=4, Gist=5`).
 */
export function normalizeTextFoldLevel(
  input: unknown,
  fallback: TextFoldLevelNumber = 1,
): TextFoldLevelNumber {
  if (typeof input === "number" && Number.isFinite(input)) {
    const rounded = Math.round(input);
    if (rounded >= 1 && rounded <= 5) {
      return rounded as TextFoldLevelNumber;
    }
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    const numeric = Number(trimmed);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 5) {
      return numeric as TextFoldLevelNumber;
    }
    const lower = trimmed.toLowerCase();
    if (lower === "full") return 1;
    if (lower === "brief") return 2;
    if (lower === "points") return 3;
    if (lower === "outline") return 4;
    if (lower === "gist") return 5;
  }
  return fallback;
}

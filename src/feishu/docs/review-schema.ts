import { findMatchingBacktickClose } from "../cards/schema-guard.js";
import { firstSentence, scanInlineMarkdownBalance } from "../cards/textfold.js";
import type { GateKind } from "../types.js";

export type ApprovalPhase = "plan" | "acceptance";

export const RESOLVED_FEISHU_IMG_SCHEME = "feishu-img://";

export interface ReviewScreenshotRef {
  /** Local filesystem path under `$SPECOVO_ARTIFACTS_DIR`, `<worktree>`, or `/tmp` before upload. */
  readonly filePath?: string;
  /** Optional human-readable alt/caption from `![caption](path)`. */
  readonly caption?: string;
  /** Resolved Feishu `img_key` returned by `im.v1.image.create` (`image_type: "message"`). */
  readonly imgKey?: string;
}

export interface ReviewFoldItem {
  /** 1-indexed item number (`1..N`). */
  readonly index: number;
  /** Multi-sentence prose of this item (with image tags and fenced code blocks extracted). */
  readonly markdown: string;
  /** Standalone 1st sentence extracted deterministically via `firstSentence(markdown)`. */
  readonly point: string;
  /** 2nd sentence extracted deterministically via `firstSentence(restAfterPoint)` when present. */
  readonly secondSentence: string;
  /** Remaining prose following `point`. */
  readonly restAfterPoint: string;
  /** True when additional prose, fenced code, or screenshots exist beyond `Points`. */
  readonly hasMoreFromPoints: boolean;
  /** True when additional prose, fenced code, or screenshots exist beyond `Brief`. */
  readonly hasMoreFromBrief: boolean;
  /** Optional fenced code blocks (` ```lang ... ``` `) attached to this item. */
  readonly codeBlocks?: readonly string[];
  /** Optional verification screenshots attached to this item. */
  readonly screenshots?: readonly ReviewScreenshotRef[];
}

export interface ReviewSubmission {
  readonly title: string;
  readonly goal: string;
  readonly blockingFindings?: readonly string[];
  readonly items: readonly ReviewFoldItem[];
}

export interface ParseReviewMarkdownOptions {
  /**
   * Set `true` only when re-hydrating persisted `review-<phase>-r<round>.md` artifacts
   * written by SpecOvO after uploading screenshots to `feishu-img://<img_key>`.
   */
  readonly allowResolvedImageKeys?: boolean;
}

export function approvalPhaseToGateKind(phase: ApprovalPhase): GateKind {
  return phase === "plan" ? "gate_1" : "gate_2";
}

export function gateKindToApprovalPhase(gate: GateKind): ApprovalPhase {
  return gate === "gate_1" ? "plan" : "acceptance";
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const ORDERED_ITEM_RE = /^(\d+)[.)]\s+(.*)$/;
const H1_TITLE_RE = /^#\s+(.+)$/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, " ")
      .replace(/\\\\/g, "\\")
      .trim();
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "[]") {
    return [];
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    return inner
      .split(",")
      .map((part) => unquoteYamlScalar(part))
      .filter((s) => s.length > 0);
  }
  const scalar = unquoteYamlScalar(trimmed);
  return scalar ? [scalar] : [];
}

interface ExtractedFrontmatter {
  readonly title?: string;
  readonly goal?: string;
  readonly blockingFindings: string[];
  readonly bodyLines: string[];
}

function extractOptionalFrontmatter(lines: readonly string[]): ExtractedFrontmatter {
  const blockingFindings: string[] = [];

  if ((lines[0] ?? "").trim() !== "---") {
    return {
      blockingFindings,
      bodyLines: [...lines],
    };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? "").trim() === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return {
      blockingFindings,
      bodyLines: [...lines],
    };
  }

  let title: string | undefined;
  let goal: string | undefined;
  let activeList: "blocking" | "ignore" | null = null;

  for (let i = 1; i < endIdx; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const listBullet = /^-\s+(.+)$/.exec(trimmed);
    if (listBullet && activeList) {
      if (activeList === "blocking") {
        const val = unquoteYamlScalar(listBullet[1] ?? "");
        if (val) {
          blockingFindings.push(val);
        }
      }
      continue;
    }

    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) {
      continue;
    }
    const key = (kv[1] ?? "").trim();
    const rest = (kv[2] ?? "").trim();
    activeList = null;

    if (key === "title") {
      const val = unquoteYamlScalar(rest);
      if (val) title = val;
    } else if (key === "goal") {
      const val = unquoteYamlScalar(rest);
      if (val) goal = val;
    } else if (
      key === "outOfScope" ||
      key === "out_of_scope" ||
      key === "removedOrBreaking" ||
      key === "removed_or_breaking" ||
      key === "breaking" ||
      key === "revisionDeltas" ||
      key === "revision_deltas" ||
      key === "revision"
    ) {
      if (!rest) {
        activeList = "ignore";
      }
    } else if (key === "blocking" || key === "blockingFindings" || key === "blocking_findings") {
      if (rest) {
        blockingFindings.push(...parseInlineYamlArray(rest));
      } else {
        activeList = "blocking";
      }
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(goal ? { goal } : {}),
    blockingFindings,
    bodyLines: lines.slice(endIdx + 1),
  };
}

function splitSemicolonList(raw: string): string[] {
  return raw
    .split(/\s*[;；]\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractImagesFromLineOutsideCode(
  line: string,
  allowResolvedImageKeys: boolean,
): {
  readonly cleanedLine: string;
  readonly screenshots: ReviewScreenshotRef[];
} {
  const screenshots: ReviewScreenshotRef[] = [];
  let out = "";
  let i = 0;

  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === "`") {
        ticks += 1;
      }
      const closeIdx = findMatchingBacktickClose(line, i, ticks);
      if (closeIdx !== -1) {
        out += line.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    if (line[i] === "!" && line[i + 1] === "[") {
      const altClose = line.indexOf("](", i + 2);
      if (altClose !== -1) {
        const targetClose = line.indexOf(")", altClose + 2);
        if (targetClose !== -1) {
          const rawCaption = line.slice(i + 2, altClose).trim();
          const rawTarget = line.slice(altClose + 2, targetClose).trim();
          if (!rawTarget) {
            throw new Error("Invalid review Markdown: image tag ![...] has an empty path.");
          }
          if (rawTarget.startsWith(RESOLVED_FEISHU_IMG_SCHEME)) {
            if (!allowResolvedImageKeys) {
              throw new Error(
                "Invalid review Markdown: feishu-img:// URIs are reserved for internal snapshot hydration.",
              );
            }
            const imgKey = rawTarget.slice(RESOLVED_FEISHU_IMG_SCHEME.length).trim();
            if (!imgKey) {
              throw new Error("Invalid review Markdown: empty feishu-img:// key.");
            }
            screenshots.push({
              imgKey,
              ...(rawCaption ? { caption: rawCaption } : {}),
            });
          } else if (/^(?:https?:|data:|javascript:|file:)/i.test(rawTarget)) {
            throw new Error(
              `Invalid screenshot path "${rawTarget}": screenshots must be local files under $SPECOVO_ARTIFACTS_DIR or the workflow worktree.`,
            );
          } else {
            screenshots.push({
              filePath: rawTarget,
              ...(rawCaption ? { caption: rawCaption } : {}),
            });
          }
          i = targetClose + 1;
          continue;
        }
      }
    }

    out += line[i]!;
    i += 1;
  }

  return {
    cleanedLine: out,
    screenshots,
  };
}

function balanceInlineSpans(s: string): string {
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

function joinClauseRemainder(left: string, right: string): string {
  const a = left.trim();
  const b = right.trim();
  if (!a) return b;
  if (!b) return a;
  const endsCjkPunct = /[。！？；]$/.test(a);
  const startsCjk = /^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff“‘「『（《]/.test(b);
  return endsCjkPunct && startsCjk ? `${a}${b}` : `${a} ${b}`;
}

const HTML_ENTITY_AT_END_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);$/;

/**
 * Splits a compound clause at its first top-level semicolon (`；`, or ASCII `;` followed by whitespace
 * that is not terminating an HTML character entity) outside inline code spans (including multi-backtick spans),
 * parentheses `()`/`（）`, brackets `[]`, and quotes `""`/`“”` when both halves meet the minimum clause lengths.
 */
function splitAtTopLevelSemicolon(
  text: string,
  minHeadChars: number,
  minRestChars: number,
): { readonly head: string; readonly rest: string } | null {
  let parenDepth = 0;
  let inAsciiDoubleQuote = false;
  let curlyQuoteDepth = 0;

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
      } else {
        // Unclosed backtick run extends to end of text
        break;
      }
      continue;
    }
    if (c === '"' && text[i - 1] !== "\\") {
      inAsciiDoubleQuote = !inAsciiDoubleQuote;
      i += 1;
      continue;
    }
    if (inAsciiDoubleQuote) {
      i += 1;
      continue;
    }
    if (c === "“" || c === "「" || c === "『") {
      curlyQuoteDepth += 1;
      i += 1;
      continue;
    }
    if (c === "”" || c === "」" || c === "』") {
      curlyQuoteDepth = Math.max(0, curlyQuoteDepth - 1);
      i += 1;
      continue;
    }
    if (curlyQuoteDepth > 0) {
      i += 1;
      continue;
    }
    if (c === "(" || c === "（" || c === "[") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (c === ")" || c === "）" || c === "]") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (parenDepth > 0) {
      i += 1;
      continue;
    }

    const isCjkSemi = c === "；";
    const isAsciiSemiBoundary =
      c === ";" &&
      /^\s/.test(text.slice(i + 1)) &&
      !HTML_ENTITY_AT_END_RE.test(text.slice(0, i + 1));
    if (!isCjkSemi && !isAsciiSemiBoundary) {
      i += 1;
      continue;
    }

    const rawHead = text.slice(0, i + 1).trim();
    const rawRest = text.slice(i + 1).trim();
    if (rawHead.length >= minHeadChars && rawRest.length >= minRestChars) {
      return {
        head: balanceInlineSpans(rawHead),
        rest: rawRest,
      };
    }
    i += 1;
  }

  return null;
}

export function buildReviewFoldItem(params: {
  readonly index: number;
  readonly rawLines: readonly string[];
  readonly allowResolvedImageKeys: boolean;
}): ReviewFoldItem {
  const codeBlocks: string[] = [];
  const screenshots: ReviewScreenshotRef[] = [];
  const proseParagraphs: string[] = [];
  let currentParaLines: string[] = [];

  const flushParagraph = (): void => {
    if (currentParaLines.length === 0) {
      return;
    }
    const joined = currentParaLines.join(" ").replace(/\s+/g, " ").trim();
    if (joined) {
      proseParagraphs.push(joined);
    }
    currentParaLines = [];
  };

  let i = 0;
  while (i < params.rawLines.length) {
    const rawLine = params.rawLines[i] ?? "";
    const trimmed = rawLine.trim();
    const fence = FENCE_OPEN_RE.exec(trimmed);
    if (fence) {
      flushParagraph();
      const mark = fence[1] ?? "```";
      const fenceLines = [trimmed];
      i += 1;
      while (i < params.rawLines.length) {
        const inner = (params.rawLines[i] ?? "").replace(/^\s{0,4}/, "");
        fenceLines.push(inner);
        i += 1;
        if (inner.trim().startsWith(mark)) {
          break;
        }
      }
      codeBlocks.push(fenceLines.join("\n"));
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      i += 1;
      continue;
    }

    const { cleanedLine, screenshots: lineShots } = extractImagesFromLineOutsideCode(
      trimmed,
      params.allowResolvedImageKeys,
    );
    if (lineShots.length > 0) {
      screenshots.push(...lineShots);
    }
    const cleanedTrimmed = cleanedLine.trim();
    if (cleanedTrimmed) {
      currentParaLines.push(cleanedTrimmed);
    }
    i += 1;
  }
  flushParagraph();

  const markdown = proseParagraphs
    .join("\n\n")
    .replace(/^[🔴🟡🟢]\s*/u, "")
    .trim();
  if (!markdown) {
    throw new Error(
      `Invalid review Markdown: numbered item ${params.index} must contain a lead point sentence.`,
    );
  }

  const firstParagraph = proseParagraphs[0]!.replace(/^[🔴🟡🟢]\s*/u, "").trim();
  let s1 = firstSentence(firstParagraph);
  if (s1.head.length > 36) {
    const semi1 = splitAtTopLevelSemicolon(s1.head, 14, 12);
    if (semi1) {
      s1 = {
        head: semi1.head,
        more: true,
        rest: joinClauseRemainder(semi1.rest, s1.rest),
      };
    }
  }
  const point = s1.head.trim();
  if (!point) {
    throw new Error(
      `Invalid review Markdown: numbered item ${params.index} is missing its lead point sentence.`,
    );
  }

  const remainingParagraphs = proseParagraphs.slice(1);
  const restParts: string[] = [];
  if (s1.rest) {
    restParts.push(s1.rest);
  }
  if (remainingParagraphs.length > 0) {
    restParts.push(remainingParagraphs.join("\n\n"));
  }
  const restAfterPoint = restParts.join("\n\n").trim();

  const s2Source = s1.rest || remainingParagraphs[0] || "";
  let s2 = s2Source ? firstSentence(s2Source) : { head: "", more: false, rest: "" };
  const hasRemainingParagraphsAfterS2 =
    s1.rest ? remainingParagraphs.length > 0 : remainingParagraphs.length > 1;
  if (!s2.more && !hasRemainingParagraphsAfterS2 && s2.head) {
    const semi2 = splitAtTopLevelSemicolon(s2.head, 12, 12);
    if (semi2) {
      s2 = {
        head: semi2.head,
        more: true,
        rest: semi2.rest,
      };
    }
  }
  const secondSentence = s2.head.trim();

  const hasMoreFromPoints = Boolean(
    restAfterPoint.length > 0 || codeBlocks.length > 0 || screenshots.length > 0,
  );
  const hasMoreFromBrief = Boolean(
    s2.more ||
      hasRemainingParagraphsAfterS2 ||
      codeBlocks.length > 0 ||
      screenshots.length > 0,
  );

  return {
    index: params.index,
    markdown,
    point,
    secondSentence,
    restAfterPoint,
    hasMoreFromPoints,
    hasMoreFromBrief,
    ...(codeBlocks.length > 0 ? { codeBlocks } : {}),
    ...(screenshots.length > 0 ? { screenshots } : {}),
  };
}

/**
 * Parses and validates a point-first TextFold review Markdown document
 * (`specovo-bot card approval --phase <plan|acceptance> --file <review.md>`).
 * Rejects legacy JSON review schemas with zero backward-compatibility shims.
 */
export function parseReviewMarkdown(
  rawMarkdown: string,
  options?: ParseReviewMarkdownOptions,
): ReviewSubmission {
  if (typeof rawMarkdown !== "string") {
    throw new Error(
      "Invalid review Markdown: JSON review payloads are retired. Provide a point-first Markdown (.md) string.",
    );
  }
  const normalized = rawMarkdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    throw new Error("Invalid review Markdown: file is empty.");
  }
  if (normalized.startsWith("{") || normalized.startsWith("[")) {
    throw new Error(
      "Invalid review Markdown: JSON review payloads are retired. Write point-first Markdown (.md) with '# <Title>', an opening goal paragraph, and numbered '1..N' items.",
    );
  }

  const allowResolvedImageKeys = Boolean(options?.allowResolvedImageKeys);
  const fm = extractOptionalFrontmatter(normalized.split("\n"));

  let title = fm.title?.trim() ?? "";
  const blockingFindings = [...fm.blockingFindings];
  const goalParagraphs: string[] = [];
  if (fm.goal?.trim()) {
    goalParagraphs.push(fm.goal.trim());
  }

  const rawItemLineGroups: string[][] = [];
  let inLeadFence = false;
  let leadFenceMark = "```";
  let currentLeadPara: string[] = [];

  const tryConsumeMetadataLine = (candidate: string): boolean => {
    if (
      /^(?:>\s*)?(?:[-*]\s+)?(?:\*\*)?(?:out\s+of\s+scope|不在范围内|removed\s*\/\s*breaking|removed|breaking|移除\/破坏性变更|破坏性变更|revision(?:\s+delta)?(?:\s*\([^)]*\))?|本轮修改|修订说明)(?:\*\*)?\s*[:：]\s*(.+)$/i.test(
        candidate,
      )
    ) {
      return true;
    }
    const blockMatch =
      /^(?:>\s*)?(?:[-*]\s+)?(?:\*\*)?(?:blocking(?:\s+findings)?|阻塞项)(?:\*\*)?\s*[:：]\s*(.+)$/i.exec(
        candidate,
      );
    if (blockMatch?.[1]) {
      blockingFindings.push(...splitSemicolonList(blockMatch[1]));
      return true;
    }
    return false;
  };

  const flushLeadPara = (): void => {
    if (currentLeadPara.length === 0) {
      return;
    }
    const joined = currentLeadPara.join(" ").replace(/\s+/g, " ").trim();
    currentLeadPara = [];
    if (!joined) {
      return;
    }
    if (tryConsumeMetadataLine(joined)) {
      return;
    }
    goalParagraphs.push(joined);
  };

  let idx = 0;
  let inOrderedItems = false;
  let inItemFence = false;
  let itemFenceMark = "```";

  while (idx < fm.bodyLines.length) {
    const line = fm.bodyLines[idx] ?? "";
    const trimmed = line.trim();

    if (!inOrderedItems) {
      const fence = FENCE_OPEN_RE.exec(trimmed);
      if (fence) {
        if (!inLeadFence) {
          inLeadFence = true;
          leadFenceMark = fence[1] ?? "```";
        } else if (trimmed.startsWith(leadFenceMark)) {
          inLeadFence = false;
        }
        idx += 1;
        continue;
      }
      if (inLeadFence) {
        idx += 1;
        continue;
      }

      if (!title) {
        const h1 = H1_TITLE_RE.exec(trimmed);
        if (h1?.[1]?.trim()) {
          title = h1[1].trim();
          idx += 1;
          continue;
        }
      } else if (H1_TITLE_RE.test(trimmed)) {
        idx += 1;
        continue;
      }

      const itemStart = !/^\s{2,}/.test(line) ? ORDERED_ITEM_RE.exec(trimmed) : null;
      if (itemStart) {
        flushLeadPara();
        inOrderedItems = true;
        rawItemLineGroups.push([itemStart[2] ?? ""]);
        idx += 1;
        continue;
      }

      if (!trimmed || /^---+$/.test(trimmed)) {
        flushLeadPara();
        idx += 1;
        continue;
      }

      if (/^#{2,6}\s+/.test(trimmed)) {
        flushLeadPara();
        idx += 1;
        continue;
      }

      if (tryConsumeMetadataLine(trimmed)) {
        flushLeadPara();
        idx += 1;
        continue;
      }

      currentLeadPara.push(trimmed);
      idx += 1;
      continue;
    }

    // Inside `1..N` ordered items section
    const fence = FENCE_OPEN_RE.exec(trimmed);
    if (fence) {
      if (!inItemFence) {
        inItemFence = true;
        itemFenceMark = fence[1] ?? "```";
      } else if (trimmed.startsWith(itemFenceMark)) {
        inItemFence = false;
      }
      rawItemLineGroups[rawItemLineGroups.length - 1]!.push(line);
      idx += 1;
      continue;
    }

    if (inItemFence) {
      rawItemLineGroups[rawItemLineGroups.length - 1]!.push(line);
      idx += 1;
      continue;
    }

    const isTopLevelUnindented = !/^\s{2,}/.test(line);
    const nextTopItem = isTopLevelUnindented ? ORDERED_ITEM_RE.exec(trimmed) : null;
    if (nextTopItem) {
      rawItemLineGroups.push([nextTopItem[2] ?? ""]);
      idx += 1;
      continue;
    }

    if (isTopLevelUnindented && trimmed && tryConsumeMetadataLine(trimmed)) {
      idx += 1;
      continue;
    }

    rawItemLineGroups[rawItemLineGroups.length - 1]!.push(line);
    idx += 1;
  }

  if (!inOrderedItems) {
    flushLeadPara();
  }

  if (!title) {
    throw new Error(
      "Invalid review Markdown: missing '# <Title>' heading (or frontmatter 'title').",
    );
  }
  const goal = goalParagraphs.join(" ").trim();
  if (!goal) {
    throw new Error(
      "Invalid review Markdown: missing opening goal paragraph before numbered '1..N' items.",
    );
  }
  if (rawItemLineGroups.length === 0) {
    throw new Error(
      "Invalid review Markdown: expected at least one numbered item ('1. <Point sentence>. <Reason>. <Details>').",
    );
  }

  const items = rawItemLineGroups.map((group, i) =>
    buildReviewFoldItem({
      index: i + 1,
      rawLines: group,
      allowResolvedImageKeys,
    }),
  );

  return {
    title,
    goal,
    ...(blockingFindings.length > 0 ? { blockingFindings } : {}),
    items,
  };
}

/**
 * Validates raw review Markdown input (rejecting legacy JSON objects immediately).
 */
export function validateReviewMarkdown(
  raw: unknown,
  options?: ParseReviewMarkdownOptions,
): ReviewSubmission {
  if (typeof raw !== "string") {
    throw new Error(
      "Invalid review Markdown: JSON review payloads are retired. Provide a point-first Markdown (.md) document.",
    );
  }
  return parseReviewMarkdown(raw, options);
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function isAmbiguousBodyGoal(goal: string): boolean {
  if (goal.includes("\n")) {
    return true;
  }
  return (
    /^(?:#|---|>|[-*]\s+|\d+[.)]\s+|```|~~~)/.test(goal) ||
    /^(?:\*\*)?(?:out\s+of\s+scope|不在范围内|removed|breaking|移除\/破坏性变更|破坏性变更|revision|本轮修改|修订说明|blocking|阻塞项)(?:\*\*)?\s*[:：]/i.test(
      goal,
    )
  );
}

/**
 * Serializes a `ReviewSubmission` back into canonical point-first Markdown for
 * `projects/<project>/artifacts/<slug>/review-<phase>-r<round>.md` persistence and
 * stateless post-restart re-hydration (encoding uploaded `imgKey`s as `feishu-img://<imgKey>`).
 */
export function serializeReviewMarkdown(submission: ReviewSubmission): string {
  const cleanGoal = submission.goal.trim();
  const putGoalInFrontmatter = isAmbiguousBodyGoal(cleanGoal);
  const lines: string[] = ["---", `title: ${yamlQuote(submission.title.trim())}`];
  if (putGoalInFrontmatter) {
    lines.push(`goal: ${yamlQuote(cleanGoal)}`);
  }

  const writeList = (key: string, values?: readonly string[]): void => {
    if (!values || values.length === 0) {
      return;
    }
    lines.push(`${key}:`);
    for (const v of values) {
      const clean = v.trim();
      if (clean) {
        lines.push(`  - ${yamlQuote(clean)}`);
      }
    }
  };

  writeList("blocking", submission.blockingFindings);
  if (putGoalInFrontmatter) {
    lines.push("---", "");
  } else {
    lines.push("---", "", cleanGoal, "");
  }

  submission.items.forEach((item, idx) => {
    const paragraphs = item.markdown.split(/\n{2,}/);
    lines.push(`${idx + 1}. ${(paragraphs[0] ?? "").trim()}`);
    for (const extraPara of paragraphs.slice(1)) {
      const clean = extraPara.trim();
      if (clean) {
        lines.push("", `   ${clean}`);
      }
    }
    for (const code of item.codeBlocks ?? []) {
      lines.push(
        "",
        ...code.split("\n").map((cl) => `   ${cl}`),
      );
    }
    for (const shot of item.screenshots ?? []) {
      const caption = (shot.caption ?? "").replace(/[\[\]]/g, "").trim();
      const target = shot.imgKey
        ? `${RESOLVED_FEISHU_IMG_SCHEME}${shot.imgKey}`
        : (shot.filePath ?? "");
      if (target) {
        lines.push("", `   ![${caption}](${target})`);
      }
    }
  });

  lines.push("");
  return lines.join("\n");
}

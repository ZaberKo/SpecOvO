import type {
  ReviewDecisionItem,
  ReviewItemTier,
  RevisionDeltaEntry,
  SinglePageReviewDocInput,
} from "./review-schema.js";

export interface CanonicalSpecFileContent {
  /** Canonical path relative to `spec/` or change root, e.g. `proposal.md` or `specs/auth/session.md`. */
  relativePath: string;
  content: string;
}

export interface QuoteSourceMatch {
  relativePath: string;
  startLine: number;
  endLine: number;
  matchedExcerpt: string;
}

function normalizeWhitespaceForMatch(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Map a Maintainer's inline Cloud Doc selection `quote` back to the exact canonical
 * Git `proposal.md` / `specs/<domain>/<capability>.md` file and line range.
 */
export function mapCommentQuoteToCanonicalFiles(
  quote: string,
  files: readonly CanonicalSpecFileContent[],
): QuoteSourceMatch[] {
  const trimmedQuote = quote.trim();
  if (!trimmedQuote) {
    return [];
  }

  const matches: QuoteSourceMatch[] = [];
  const normalizedQuote = normalizeWhitespaceForMatch(trimmedQuote);

  for (const file of files) {
    const exactIdx = file.content.indexOf(trimmedQuote);
    if (exactIdx !== -1) {
      const before = file.content.slice(0, exactIdx);
      const startLine = before.split("\n").length;
      const lineSpan = trimmedQuote.split("\n").length;
      matches.push({
        relativePath: file.relativePath,
        startLine,
        endLine: startLine + lineSpan - 1,
        matchedExcerpt: trimmedQuote,
      });
      continue;
    }

    const lines = file.content.split(/\r?\n/);
    for (let start = 0; start < lines.length; start += 1) {
      let windowText = "";
      for (let end = start; end < Math.min(lines.length, start + 30); end += 1) {
        windowText = windowText ? `${windowText} ${lines[end] ?? ""}` : (lines[end] ?? "");
        const normalizedWindow = normalizeWhitespaceForMatch(windowText);
        if (normalizedWindow.includes(normalizedQuote)) {
          matches.push({
            relativePath: file.relativePath,
            startLine: start + 1,
            endLine: end + 1,
            matchedExcerpt: lines.slice(start, end + 1).join("\n").trim(),
          });
          start = end;
          break;
        }
      }
    }
  }

  return matches;
}

export interface Gate1ChangeFilesInput {
  taskSlug: string;
  revisionRound: number;
  proposalMarkdown: string;
  /** Delta spec files relative to `changes/<slug>/`, e.g. `specs/auth/session.md`. */
  deltaSpecFiles: readonly CanonicalSpecFileContent[];
  /** Optional risk-tier and conclusion-first headline overrides produced by the pre-review auditor. */
  itemclassifications?: Record<
    string,
    {
      tier?: ReviewItemTier;
      decisionHeadline?: string;
      rationale?: string;
      tradeOffBullets?: string[];
      touchedInCurrentRound?: boolean;
    }
  >;
  revisionDeltas?: RevisionDeltaEntry[];
}

function extractMarkdownH2Section(markdown: string, headingName: string): string {
  const lines = markdown.split(/\r?\n/);
  const targetLower = headingName.toLowerCase();
  let capturing = false;
  const collected: string[] = [];

  for (const line of lines) {
    const h2 = /^##\s+(.+)$/.exec(line.trim());
    if (h2) {
      if (capturing) {
        break;
      }
      if ((h2[1] ?? "").trim().toLowerCase() === targetLower) {
        capturing = true;
      }
      continue;
    }
    if (capturing) {
      collected.push(line);
    }
  }
  return collected.join("\n").trim();
}

function extractBulletsOrLines(section: string): string[] {
  if (!section) {
    return [];
  }
  return section
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function firstSentenceSummary(text: string, fallback: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return fallback;
  }
  const match = /^(.+?[.!?])(?:\s|$)/.exec(collapsed);
  return match?.[1]?.trim() ?? collapsed;
}

/**
 * Deterministically inline canonical `proposal.md` (`Why`, `Out of Scope`, `Global Updates`)
 * and all delta `specs/<domain>/<capability>.md` clauses (`ADDED`/`MODIFIED`/`REMOVED`) into
 * a unified `SinglePageReviewDocInput` while preserving 100% verbatim L3 clauses.
 */
export function buildGate1ReviewInputFromChangeFiles(
  input: Gate1ChangeFilesInput,
): SinglePageReviewDocInput {
  const titleMatch = /^#\s+(?:Change Proposal:\s*)?(.+)$/m.exec(input.proposalMarkdown);
  const title = titleMatch?.[1]?.trim() || input.taskSlug;

  const whySection = extractMarkdownH2Section(input.proposalMarkdown, "Why");
  const outOfScopeSection = extractMarkdownH2Section(input.proposalMarkdown, "Out of Scope");
  const globalUpdatesSection = extractMarkdownH2Section(
    input.proposalMarkdown,
    "Global Updates",
  );

  const goalSummary = firstSentenceSummary(whySection, `Deliver change ${input.taskSlug}.`);
  const outOfScope = extractBulletsOrLines(outOfScopeSection);
  const removedOrBreaking: string[] = [];
  const items: ReviewDecisionItem[] = [];

  if (globalUpdatesSection) {
    const itemId = "proposal_global_updates";
    const override = input.itemclassifications?.[itemId];
    items.push({
      id: itemId,
      tier: override?.tier ?? "yellow",
      sourcePath: "proposal.md",
      decisionHeadline:
        override?.decisionHeadline ??
        "Apply global OVERVIEW/CONSTITUTION updates defined in proposal.md",
      rationale:
        override?.rationale ??
        "Global Updates modify project-wide OVERVIEW.md or CONSTITUTION.md governance rules and require explicit Maintainer confirmation.",
      ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
      verbatimContent: `## Global Updates\n\n${globalUpdatesSection}`,
      ...(override?.touchedInCurrentRound !== undefined
        ? { touchedInCurrentRound: override.touchedInCurrentRound }
        : {}),
    });
  }

  for (const specFile of input.deltaSpecFiles) {
    const lines = specFile.content.split(/\r?\n/);
    let currentDeltaOp = "UPDATED";
    let currentReqTitle: string | null = null;
    let currentReqLines: string[] = [];
    let reqIdx = 0;

    const flushRequirement = () => {
      if (!currentReqTitle) {
        return;
      }
      const verbatimBlock = currentReqLines.join("\n").trim();
      if (currentDeltaOp === "REMOVED") {
        removedOrBreaking.push(`${currentReqTitle} (${specFile.relativePath})`);
      }
      reqIdx += 1;
      const itemId = `${specFile.relativePath}#req_${reqIdx}`;
      const override =
        input.itemclassifications?.[itemId] ?? input.itemclassifications?.[currentReqTitle];

      const requirementBodyLines = currentReqLines
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("-") && !l.startsWith("#"));
      const autoHeadline = firstSentenceSummary(
        requirementBodyLines[0] ?? "",
        `${currentDeltaOp}: ${currentReqTitle} in ${specFile.relativePath}`,
      );
      const concreteHeadline =
        autoHeadline.length >= 12
          ? autoHeadline
          : `${currentDeltaOp} requirement "${currentReqTitle}" in ${specFile.relativePath}`;

      items.push({
        id: itemId,
        tier: override?.tier ?? (currentDeltaOp === "REMOVED" ? "yellow" : "green"),
        sourcePath: specFile.relativePath,
        decisionHeadline: override?.decisionHeadline ?? concreteHeadline,
        rationale:
          override?.rationale ??
          `${currentDeltaOp} requirement "${currentReqTitle}" in ${specFile.relativePath}.`,
        ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
        verbatimContent: verbatimBlock,
        ...(override?.touchedInCurrentRound !== undefined
          ? { touchedInCurrentRound: override.touchedInCurrentRound }
          : {}),
      });

      currentReqTitle = null;
      currentReqLines = [];
    };

    for (const line of lines) {
      const h2Delta = /^##\s+(ADDED|MODIFIED|REMOVED)\s+Requirements/i.exec(line.trim());
      if (h2Delta) {
        flushRequirement();
        currentDeltaOp = (h2Delta[1] ?? "UPDATED").toUpperCase();
        continue;
      }

      const h3Req = /^###\s+(?:Requirement:\s*)?(.+)$/.exec(line.trim());
      if (h3Req) {
        flushRequirement();
        currentReqTitle = (h3Req[1] ?? "").trim();
        currentReqLines = [line];
        continue;
      }

      if (currentReqTitle !== null) {
        currentReqLines.push(line);
      }
    }
    flushRequirement();

    if (reqIdx === 0 && specFile.content.trim().length > 0) {
      const itemId = `${specFile.relativePath}#full`;
      const override = input.itemclassifications?.[itemId];
      items.push({
        id: itemId,
        tier: override?.tier ?? "green",
        sourcePath: specFile.relativePath,
        decisionHeadline:
          override?.decisionHeadline ??
          `Define capability requirements in ${specFile.relativePath}`,
        rationale:
          override?.rationale ?? `Inlined specification clauses from ${specFile.relativePath}.`,
        ...(override?.tradeOffBullets ? { tradeOffBullets: override.tradeOffBullets } : {}),
        verbatimContent: specFile.content.trim(),
        ...(override?.touchedInCurrentRound !== undefined
          ? { touchedInCurrentRound: override.touchedInCurrentRound }
          : {}),
      });
    }
  }

  return {
    gate: "gate_1",
    taskSlug: input.taskSlug,
    title,
    revisionRound: input.revisionRound,
    goalSummary,
    outOfScope,
    removedOrBreaking,
    ...(input.revisionDeltas ? { revisionDeltas: input.revisionDeltas } : {}),
    items,
  };
}

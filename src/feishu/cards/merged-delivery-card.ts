import type { CardKitV2Card } from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
} from "./schema-guard.js";

export interface MergedDeliveryCardInput {
  readonly slug: string;
  readonly mode?: "merged" | "finished";
  readonly title?: string;
  readonly branch?: string;
  readonly targetBranch?: string;
  readonly codeCommitSha?: string;
  readonly requesterLabel?: string;
  readonly specDocUrl?: string;
}

/**
 * Builds the headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * delivery broadcast card (`Merged` on target-branch merge, or `Finished` on `--no-merge`
 * branch-preserving closeout) posted to main group chat upon `specovo-bot finish`.
 */
export function buildMergedDeliveryCard(
  params: MergedDeliveryCardInput,
): CardKitV2Card {
  const isFinishedMode = params.mode === "finished";
  const badgeLabel = isFinishedMode ? "Finished" : "Merged";
  const badgeColor = isFinishedMode ? "turquoise" : "green";
  const safeSlug = escapeCardMarkdownText(params.slug);
  const cleanTitle = params.title?.trim();
  const titleMarkdown =
    cleanTitle && cleanTitle !== params.slug
      ? `**${escapeCardMarkdownText(cleanTitle)}** \`${safeSlug}\``
      : `**\`${safeSlug}\`**`;

  const metaParts: string[] = [];
  const primaryRef = isFinishedMode
    ? params.branch?.trim() || `specovo/${params.slug}`
    : params.targetBranch?.trim();
  if (primaryRef) {
    metaParts.push(`\`${escapeCardMarkdownText(primaryRef)}\``);
  }
  if (params.codeCommitSha?.trim()) {
    metaParts.push(`\`${escapeCardMarkdownText(params.codeCommitSha.trim().slice(0, 7))}\``);
  }
  if (params.requesterLabel?.trim()) {
    metaParts.push(escapeCardMarkdownText(params.requesterLabel.trim()));
  }
  const safeSpecUrl = sanitizeCardUrl(params.specDocUrl);
  if (safeSpecUrl) {
    metaParts.push(`[Synced Spec](${safeSpecUrl})`);
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `${badgeLabel}: ${cleanTitle || params.slug}`,
      },
    },
    body: {
      vertical_spacing: "small",
      elements: [
        {
          tag: "column_set",
          element_id: "mrg_row_top",
          flex_mode: "none",
          horizontal_spacing: "small",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              vertical_align: "center",
              elements: [
                {
                  tag: "markdown",
                  element_id: "mrg_title",
                  content: titleMarkdown,
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              vertical_align: "center",
              horizontal_align: "right",
              elements: [
                {
                  tag: "markdown",
                  element_id: "mrg_badge",
                  text_align: "right",
                  content: formatMarkdownTextTag(badgeLabel, badgeColor),
                },
              ],
            },
          ],
        },
        ...(metaParts.length > 0
          ? [
              {
                tag: "markdown" as const,
                element_id: "mrg_meta",
                text_size: "notation" as const,
                content: metaParts.join(" · "),
              },
            ]
          : []),
      ],
    },
  };

  assertValidCardV2Schema(card);
  return card;
}

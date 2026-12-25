import type { CardKitV2Card } from "../types.js";
import {
  assertValidCardV2Schema,
  escapeCardMarkdownText,
  formatMarkdownTextTag,
  sanitizeCardUrl,
} from "./schema-guard.js";

export interface MergedDeliveryCardInput {
  readonly slug: string;
  readonly title?: string;
  readonly targetBranch?: string;
  readonly codeCommitSha?: string;
  readonly requesterLabel?: string;
  readonly specDocUrl?: string;
  readonly reviewDocUrl?: string;
}

/**
 * Builds the headerless pure-white Linear-grade CardKit JSON 2.0 (`"schema": "2.0"`)
 * Merged Delivery broadcast card posted to main group chat upon `specovo-bot finish`.
 */
export function buildMergedDeliveryCard(
  params: MergedDeliveryCardInput,
): CardKitV2Card {
  const safeSlug = escapeCardMarkdownText(params.slug);
  const cleanTitle = params.title?.trim();
  const titleMarkdown =
    cleanTitle && cleanTitle !== params.slug
      ? `**${escapeCardMarkdownText(cleanTitle)}** \`${safeSlug}\``
      : `**${safeSlug}** \`${safeSlug}\``;

  const metaParts: string[] = [];
  if (params.targetBranch?.trim()) {
    metaParts.push(`\`${escapeCardMarkdownText(params.targetBranch.trim())}\``);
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
  const safeReviewUrl = sanitizeCardUrl(params.reviewDocUrl);
  if (safeReviewUrl) {
    metaParts.push(`[Review Doc](${safeReviewUrl})`);
  }

  const card: CardKitV2Card = {
    schema: "2.0",
    config: {
      width_mode: "fill",
      update_multi: true,
      summary: {
        content: `Merged: ${cleanTitle || params.slug}`,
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
                  content: formatMarkdownTextTag("Merged", "green"),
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

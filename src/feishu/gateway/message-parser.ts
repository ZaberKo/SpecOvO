import type { FeishuIncomingMessageEvent } from "../types.js";

export function formatBotMention(botName?: string): string {
  const trimmed = botName?.trim();
  return trimmed ? `@${trimmed}` : "@<bot-name>";
}

export function buildPreInitBlockReply(botName?: string): string {
  return `This project is awaiting initial Spec setup by a Project Maintainer. Once baseline specifications are initialized and approved, team members can submit requests by mentioning ${formatBotMention(botName)}.`;
}

export function buildUnboundRepoPathPrompt(botName?: string): string {
  const mention = formatBotMention(botName);
  return `To bind this Feishu/Lark group to a project, simply tell ${mention} a project name (to create a new repository) or a remote Git URL (https://..., ssh://..., or git@...).`;
}

export const DEFAULT_PRE_INIT_BLOCK_REPLY = buildPreInitBlockReply();

export const DEFAULT_UNBOUND_NON_MAINTAINER_REPLY =
  "Initializing a new SpecOvO project group requires a Feishu Group Owner or Group Admin.";

export const DEFAULT_UNBOUND_NON_ADMIN_REPLY = DEFAULT_UNBOUND_NON_MAINTAINER_REPLY;

export const DEFAULT_UNBOUND_REPO_PATH_PROMPT = buildUnboundRepoPathPrompt();

export interface ParsedFeishuMessageContent {
  rawText: string;
  cleanText: string;
  isBotMention: boolean;
}

export function extractPostPlainText(parsed: Record<string, unknown>): string {
  const blocks: unknown[] = [];
  if (Array.isArray(parsed.content)) {
    blocks.push(...parsed.content);
  } else {
    for (const localeVal of Object.values(parsed)) {
      if (
        localeVal &&
        typeof localeVal === "object" &&
        Array.isArray((localeVal as { content?: unknown }).content)
      ) {
        blocks.push(...((localeVal as { content: unknown[] }).content));
        break;
      }
    }
  }
  const parts: string[] = [];
  for (const paragraph of blocks) {
    if (!Array.isArray(paragraph)) {
      continue;
    }
    const lineParts: string[] = [];
    for (const node of paragraph) {
      if (!node || typeof node !== "object") {
        continue;
      }
      const record = node as Record<string, unknown>;
      if (typeof record.text === "string") {
        lineParts.push(record.text);
      } else if (record.tag === "at" && typeof record.user_name === "string") {
        lineParts.push(`@${record.user_name}`);
      }
    }
    if (lineParts.length > 0) {
      parts.push(lineParts.join(""));
    }
  }
  return parts.join("\n").trim();
}

export function parseFeishuMessageContent(
  input: {
    readonly messageType?: string;
    readonly content?: string;
    readonly mentions?: ReadonlyArray<{
      readonly key?: string;
      readonly id?: string | { readonly open_id?: string };
      readonly name?: string;
    }>;
  },
  botOpenId?: string,
): ParsedFeishuMessageContent {
  let rawText = "";
  const rawContent = input.content ?? "";
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (typeof parsed.text === "string") {
      rawText = parsed.text;
    } else if (input.messageType === "post") {
      rawText = extractPostPlainText(parsed);
    }
  } catch {
    rawText = rawContent;
  }

  // Strip ASCII NUL bytes while preserving normal whitespace/newlines.
  rawText = rawText.replace(/\0/g, "").trim();

  const mentions = input.mentions ?? [];
  const normalizedBotId = botOpenId?.trim();
  const matchedMentionKeys = new Set<string>();
  let isBotMention = false;

  for (const mention of mentions) {
    const mentionOpenId =
      typeof mention.id === "string"
        ? mention.id.trim()
        : mention.id?.open_id?.trim();
    const matchesConfiguredBot =
      normalizedBotId !== undefined && normalizedBotId.length > 0
        ? mentionOpenId === normalizedBotId
        : Boolean(
            mentionOpenId?.includes("bot") ||
              mention.name?.toLowerCase().includes("bot") ||
              mention.name?.toLowerCase().includes("specovo"),
          );

    if (matchesConfiguredBot) {
      isBotMention = true;
      if (mention.key) {
        matchedMentionKeys.add(mention.key);
      }
    }
  }

  // Support plain `@Bot` prefix when `botOpenId` is unset in deterministic fixtures.
  if (!isBotMention && !normalizedBotId && /(?:^|\s)@bot\b/i.test(rawText)) {
    isBotMention = true;
  }

  let cleanText = rawText;
  for (const key of matchedMentionKeys) {
    cleanText = cleanText.split(key).join(" ");
  }
  if (isBotMention) {
    cleanText = cleanText.replace(/^\s*@bot\b[:\s,]*/i, "");
  }
  cleanText = cleanText.replace(/[ \t]{2,}/g, " ").trim();

  return {
    rawText,
    cleanText,
    isBotMention,
  };
}

export function parseIncomingFeishuMessage(
  event: FeishuIncomingMessageEvent,
  botOpenId?: string,
): ParsedFeishuMessageContent {
  return parseFeishuMessageContent(
    {
      messageType: event.message.message_type,
      content: event.message.content,
      mentions: event.message.mentions,
    },
    botOpenId,
  );
}

export function parseFeishuCreateTimeMs(
  createTime?: string,
  fallbackIso?: string,
  fallbackNowMs: number = Date.now(),
): number {
  if (createTime) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.floor(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
    }
  }
  if (fallbackIso) {
    const parsed = Date.parse(fallbackIso);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return Math.max(0, Math.floor(fallbackNowMs));
}

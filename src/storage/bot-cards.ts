import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';

export const DEFAULT_BOT_CARDS_MAX_ENTRIES = 500;

export interface BotCardSummaryEntry {
  readonly markdown: string;
  readonly senderName?: string;
  readonly kind?: string;
  readonly updatedAt: string;
}

export interface RecordBotCardSummaryInput {
  readonly markdown: string;
  readonly senderName?: string;
  readonly kind?: string;
  readonly updatedAt?: string;
}

export interface RecordBotCardSummaryOptions {
  readonly maxEntries?: number;
}

export interface BotCardsStateFile {
  readonly version: 1;
  readonly cards: Record<string, BotCardSummaryEntry>;
}

function normalizeBotCardSummaryEntry(raw: unknown): BotCardSummaryEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.markdown !== 'string' || obj.markdown.trim().length === 0) {
    return undefined;
  }
  if (typeof obj.updatedAt !== 'string' || obj.updatedAt.trim().length === 0) {
    return undefined;
  }
  const senderName =
    typeof obj.senderName === 'string' && obj.senderName.trim().length > 0
      ? obj.senderName.trim()
      : undefined;
  const kind =
    typeof obj.kind === 'string' && obj.kind.trim().length > 0
      ? obj.kind.trim()
      : undefined;

  return {
    markdown: obj.markdown,
    ...(senderName ? { senderName } : {}),
    ...(kind ? { kind } : {}),
    updatedAt: obj.updatedAt.trim(),
  };
}

/**
 * Reads the per-project CardKit 2.0 bot-card summary index (`projects/<project>/state/bot-cards.json`),
 * failing safe on missing, malformed, or partially corrupt files.
 */
export function readBotCardSummariesAtPath(
  botCardsPath: string,
  onCorrupt?: (message: string) => void,
): Record<string, BotCardSummaryEntry> {
  if (!fs.existsSync(botCardsPath)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(botCardsPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      onCorrupt?.(`Invalid bot-cards state format at "${botCardsPath}"`);
      return {};
    }
    const obj = parsed as { version?: unknown; cards?: unknown };
    if (
      obj.version !== 1 ||
      !obj.cards ||
      typeof obj.cards !== 'object' ||
      Array.isArray(obj.cards)
    ) {
      onCorrupt?.(`Invalid bot-cards state schema at "${botCardsPath}"`);
      return {};
    }

    const salvaged: Record<string, BotCardSummaryEntry> = {};
    let skipped = 0;
    for (const [messageId, entry] of Object.entries(obj.cards as Record<string, unknown>)) {
      const trimmedId = messageId.trim();
      const normalized = trimmedId ? normalizeBotCardSummaryEntry(entry) : undefined;
      if (normalized) {
        salvaged[trimmedId] = normalized;
      } else {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      onCorrupt?.(`Skipped ${skipped} malformed bot-card summary entry(ies) at "${botCardsPath}"`);
    }
    return salvaged;
  } catch (error) {
    onCorrupt?.(
      `Corrupt bot-cards state at "${botCardsPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

/**
 * Atomically records a SpecOvO CardKit 2.0 `messageId -> Markdown summary` entry into
 * `projects/<project>/state/bot-cards.json` (`0600`), retaining a bounded ring of the latest
 * `maxEntries` entries (default `500`).
 */
export function recordBotCardSummaryAtPath(
  botCardsPath: string,
  messageId: string,
  entry: RecordBotCardSummaryInput,
  options: RecordBotCardSummaryOptions = {},
): BotCardSummaryEntry | undefined {
  const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
  const markdown = typeof entry.markdown === 'string' ? entry.markdown.trim() : '';
  if (!trimmedId || !markdown) {
    return undefined;
  }

  const maxEntries =
    options.maxEntries !== undefined &&
    Number.isFinite(options.maxEntries) &&
    options.maxEntries >= 1
      ? Math.floor(options.maxEntries)
      : DEFAULT_BOT_CARDS_MAX_ENTRIES;

  const senderName = entry.senderName?.trim();
  const kind = entry.kind?.trim();
  const updatedAt = entry.updatedAt?.trim() || new Date().toISOString();

  const normalized: BotCardSummaryEntry = {
    markdown,
    ...(senderName ? { senderName } : {}),
    ...(kind ? { kind } : {}),
    updatedAt,
  };

  const existing = readBotCardSummariesAtPath(botCardsPath);
  delete existing[trimmedId];
  existing[trimmedId] = normalized;

  const pairs = Object.entries(existing);
  const boundedPairs =
    pairs.length > maxEntries ? pairs.slice(pairs.length - maxEntries) : pairs;
  const boundedCards: Record<string, BotCardSummaryEntry> = {};
  for (const [id, value] of boundedPairs) {
    boundedCards[id] = value;
  }

  const payload: BotCardsStateFile = {
    version: 1,
    cards: boundedCards,
  };

  fs.mkdirSync(path.dirname(botCardsPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(botCardsPath, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
  });
  return normalized;
}

/**
 * Looks up a persisted CardKit 2.0 bot-card Markdown summary by `messageId`,
 * failing safe (`undefined`) when absent or corrupt.
 */
export function getBotCardSummaryAtPath(
  botCardsPath: string,
  messageId: string,
  onCorrupt?: (message: string) => void,
): BotCardSummaryEntry | undefined {
  const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
  if (!trimmedId) {
    return undefined;
  }
  const cards = readBotCardSummariesAtPath(botCardsPath, onCorrupt);
  return cards[trimmedId];
}

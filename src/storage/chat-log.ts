import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {
  SchemaValidationError,
  StorageError,
} from './errors.js';
import type { SpecovoPaths } from './paths.js';
import { ISO_DATE_PATTERN } from './paths.js';
import {
  ChatLogEntrySchema,
  validateWithSchema,
  type ChatLogEntry,
  type ChatLogEntryInput,
} from './schemas.js';

export interface ChatLogQueryOptions {
  readonly keyword?: string;
  readonly regex?: string | RegExp;
  readonly caseSensitive?: boolean;
  readonly from?: string | Date;
  readonly to?: string | Date;
  readonly since?: string | Date;
  readonly until?: string | Date;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly threadId?: string;
  readonly onlyBotMentions?: boolean;
  readonly limit?: number;
  readonly threadSummaryLimit?: number;
}

export interface BotThreadSummary {
  readonly threadId: string;
  readonly firstMessageId: string;
  readonly initiatorId: string;
  readonly initiatorName: string;
  readonly initialPrompt: string;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly messageCount: number;
  readonly botMentionCount: number;
}

export interface ChatLogSearchResult {
  readonly entries: ChatLogEntry[];
  readonly recentBotThreads: BotThreadSummary[];
}

const MAX_REGEX_PATTERN_LENGTH = 512;

function parseIsoTimestampToDate(timestamp: string, fieldName = '/timestamp'): Date {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw new SchemaValidationError('ChatLogEntry', [
      {
        path: fieldName,
        keyword: 'format',
        message: `Invalid ISO-8601 timestamp "${timestamp}"`,
      },
    ]);
  }
  return parsed;
}

function toUtcDatePrefix(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function normalizeAndValidateEntry(entry: ChatLogEntryInput): {
  validated: ChatLogEntry;
  dateStr: string;
} {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    const validated = validateWithSchema(ChatLogEntrySchema, entry, 'ChatLogEntry');
    return {
      validated,
      dateStr: toUtcDatePrefix(parseIsoTimestampToDate(validated.timestamp)),
    };
  }

  const candidate: Record<string, unknown> = {
    ...entry,
    senderName:
      entry.senderName !== undefined
        ? entry.senderName
        : typeof entry.senderId === 'string'
          ? entry.senderId
          : '',
  };
  if (entry.threadId === null || entry.threadId === undefined) {
    delete candidate.threadId;
  }

  const validated = validateWithSchema(ChatLogEntrySchema, candidate, 'ChatLogEntry');
  const parsedDate = parseIsoTimestampToDate(validated.timestamp);
  return {
    validated,
    dateStr: toUtcDatePrefix(parsedDate),
  };
}

/**
 * Appends a validated group chat message record into
 * `projects/<project-id>/chat-log/YYYY-MM-DD.jsonl` (strictly append-only).
 */
export function appendChatLogEntrySync(
  paths: SpecovoPaths,
  projectId: string,
  entry: ChatLogEntryInput,
): string {
  const { validated, dateStr } = normalizeAndValidateEntry(entry);
  const chatDir = paths.chatLogDir(projectId);
  fs.mkdirSync(chatDir, { recursive: true, mode: 0o700 });

  const filePath = paths.chatLogFilePath(projectId, dateStr);
  const line = `${JSON.stringify(validated)}\n`;
  fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600, flag: 'a' });
  return filePath;
}

export async function appendChatLogEntry(
  paths: SpecovoPaths,
  projectId: string,
  entry: ChatLogEntryInput,
): Promise<string> {
  const { validated, dateStr } = normalizeAndValidateEntry(entry);
  const chatDir = paths.chatLogDir(projectId);
  await fsp.mkdir(chatDir, { recursive: true, mode: 0o700 });

  const filePath = paths.chatLogFilePath(projectId, dateStr);
  const line = `${JSON.stringify(validated)}\n`;
  await fsp.appendFile(filePath, line, { encoding: 'utf8', mode: 0o600, flag: 'a' });
  return filePath;
}

function compileSearchRegex(
  regexOption: string | RegExp | undefined,
  caseSensitive: boolean,
): RegExp | undefined {
  if (regexOption === undefined) {
    return undefined;
  }
  if (regexOption instanceof RegExp) {
    if (regexOption.source.length > MAX_REGEX_PATTERN_LENGTH) {
      throw new StorageError(
        `Chat-log regex pattern exceeds max length (${MAX_REGEX_PATTERN_LENGTH})`,
      );
    }
    const cleanFlags = regexOption.flags.replace(/[gy]/g, '');
    return new RegExp(regexOption.source, cleanFlags);
  }
  if (regexOption.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new StorageError(
      `Chat-log regex pattern exceeds max length (${MAX_REGEX_PATTERN_LENGTH})`,
    );
  }
  try {
    return new RegExp(regexOption, caseSensitive ? '' : 'i');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new StorageError(`Invalid chat-log search regex "${regexOption}": ${reason}`);
  }
}

function parseBoundaryDate(
  bound: string | Date | undefined,
  label: string,
): Date | undefined {
  if (bound === undefined) {
    return undefined;
  }
  const parsed = bound instanceof Date ? bound : new Date(bound);
  if (Number.isNaN(parsed.getTime())) {
    throw new StorageError(`Invalid chat-log ${label} timestamp "${String(bound)}"`);
  }
  return parsed;
}

export function summarizeBotThreads(
  entries: readonly ChatLogEntry[],
  limit = 20,
): BotThreadSummary[] {
  interface MutableSummary {
    threadId: string;
    firstMessageId: string;
    initiatorId: string;
    initiatorName: string;
    initialPrompt: string;
    startedAt: string;
    startedAtMs: number;
    lastActivityAt: string;
    lastActivityAtMs: number;
    messageCount: number;
    botMentionCount: number;
    hasBotMention: boolean;
  }

  const byThread = new Map<string, MutableSummary>();

  for (const entry of entries) {
    const hasExplicitThread =
      typeof entry.threadId === 'string' && entry.threadId.trim().length > 0;
    if (!hasExplicitThread && !entry.isBotMention) {
      continue;
    }

    const effectiveThreadId = hasExplicitThread
      ? entry.threadId!.trim()
      : entry.messageId;
    const entryMs = new Date(entry.timestamp).getTime();

    const existing = byThread.get(effectiveThreadId);
    if (!existing) {
      byThread.set(effectiveThreadId, {
        threadId: effectiveThreadId,
        firstMessageId: entry.messageId,
        initiatorId: entry.senderId,
        initiatorName: entry.senderName,
        initialPrompt: entry.text,
        startedAt: entry.timestamp,
        startedAtMs: entryMs,
        lastActivityAt: entry.timestamp,
        lastActivityAtMs: entryMs,
        messageCount: 1,
        botMentionCount: entry.isBotMention ? 1 : 0,
        hasBotMention: entry.isBotMention,
      });
      continue;
    }

    existing.messageCount += 1;
    if (entry.isBotMention) {
      existing.botMentionCount += 1;
      if (!existing.hasBotMention) {
        existing.hasBotMention = true;
        existing.initialPrompt = entry.text;
        existing.initiatorId = entry.senderId;
        existing.initiatorName = entry.senderName;
        existing.firstMessageId = entry.messageId;
      }
    }
    if (entryMs < existing.startedAtMs) {
      existing.startedAtMs = entryMs;
      existing.startedAt = entry.timestamp;
    }
    if (entryMs >= existing.lastActivityAtMs) {
      existing.lastActivityAtMs = entryMs;
      existing.lastActivityAt = entry.timestamp;
    }
  }

  const botThreads = [...byThread.values()]
    .filter((summary) => summary.hasBotMention)
    .sort((a, b) => b.lastActivityAtMs - a.lastActivityAtMs)
    .slice(0, Math.max(0, limit))
    .map(
      ({
        threadId,
        firstMessageId,
        initiatorId,
        initiatorName,
        initialPrompt,
        startedAt,
        lastActivityAt,
        messageCount,
        botMentionCount,
      }): BotThreadSummary => ({
        threadId,
        firstMessageId,
        initiatorId,
        initiatorName,
        initialPrompt,
        startedAt,
        lastActivityAt,
        messageCount,
        botMentionCount,
      }),
    );

  return botThreads;
}

function filterAndFormatChatLogEntries(
  allWindowEntries: ChatLogEntry[],
  options: ChatLogQueryOptions,
  fromDate: Date | undefined,
  toDate: Date | undefined,
  compiledRegex: RegExp | undefined,
): ChatLogSearchResult {
  const caseSensitive = options.caseSensitive ?? false;
  const normalizedKeyword =
    options.keyword !== undefined && options.keyword.length > 0
      ? caseSensitive
        ? options.keyword
        : options.keyword.toLowerCase()
      : undefined;
  const normalizedSenderName =
    options.senderName !== undefined && options.senderName.length > 0
      ? options.senderName.toLowerCase()
      : undefined;
  const fromMs = fromDate?.getTime();
  const toMs = toDate?.getTime();

  // Sort all candidate entries chronologically first.
  const chronologicalAll = [...allWindowEntries].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );

  // Apply time-window constraint before building thread summaries too.
  const timeWindowEntries = chronologicalAll.filter((entry) => {
    const ts = new Date(entry.timestamp).getTime();
    if (fromMs !== undefined && ts < fromMs) {
      return false;
    }
    if (toMs !== undefined && ts > toMs) {
      return false;
    }
    return true;
  });

  const matched = timeWindowEntries.filter((entry) => {
    if (options.onlyBotMentions === true && !entry.isBotMention) {
      return false;
    }
    if (options.senderId !== undefined && entry.senderId !== options.senderId) {
      return false;
    }
    if (
      normalizedSenderName !== undefined &&
      !entry.senderName.toLowerCase().includes(normalizedSenderName)
    ) {
      return false;
    }
    if (options.threadId !== undefined && entry.threadId !== options.threadId) {
      return false;
    }
    if (normalizedKeyword !== undefined) {
      const haystackText = caseSensitive ? entry.text : entry.text.toLowerCase();
      const haystackSender = caseSensitive
        ? entry.senderName
        : entry.senderName.toLowerCase();
      if (
        !haystackText.includes(normalizedKeyword) &&
        !haystackSender.includes(normalizedKeyword)
      ) {
        return false;
      }
    }
    if (compiledRegex !== undefined && !compiledRegex.test(entry.text)) {
      return false;
    }
    return true;
  });

  const entries =
    options.limit !== undefined && options.limit >= 0 && matched.length > options.limit
      ? matched.slice(matched.length - options.limit)
      : matched;

  const recentBotThreads = summarizeBotThreads(
    timeWindowEntries,
    options.threadSummaryLimit ?? 20,
  );

  return {
    entries,
    recentBotThreads,
  };
}

function selectMatchingDailyDates(
  fileNames: readonly string[],
  fromDate: Date | undefined,
  toDate: Date | undefined,
): string[] {
  const fromPrefix = fromDate ? toUtcDatePrefix(fromDate) : undefined;
  const toPrefix = toDate ? toUtcDatePrefix(toDate) : undefined;

  const dates: string[] = [];
  for (const name of fileNames) {
    if (!name.endsWith('.jsonl')) {
      continue;
    }
    const datePart = name.slice(0, -'.jsonl'.length);
    if (!ISO_DATE_PATTERN.test(datePart)) {
      continue;
    }
    if (fromPrefix !== undefined && datePart < fromPrefix) {
      continue;
    }
    if (toPrefix !== undefined && datePart > toPrefix) {
      continue;
    }
    dates.push(datePart);
  }
  dates.sort();
  return dates;
}

function parseJsonlContent(content: string, sourcePath: string): ChatLogEntry[] {
  const lines = content.split('\n');
  const entries: ChatLogEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new StorageError(
        `Corrupted chat-log JSONL line ${i + 1} in ${sourcePath}: ${reason}`,
      );
    }
    const validated = validateWithSchema(
      ChatLogEntrySchema,
      parsed,
      'ChatLogEntry',
      `${sourcePath}:${i + 1}`,
    );
    parseIsoTimestampToDate(validated.timestamp);
    entries.push(validated);
  }

  return entries;
}

export function queryChatLogSync(
  paths: SpecovoPaths,
  projectId: string,
  options: ChatLogQueryOptions = {},
): ChatLogSearchResult {
  const fromDate = parseBoundaryDate(options.from ?? options.since, 'from');
  const toDate = parseBoundaryDate(options.to ?? options.until, 'to');
  const compiledRegex = compileSearchRegex(
    options.regex,
    options.caseSensitive ?? false,
  );

  const chatDir = paths.chatLogDir(projectId);
  if (!fs.existsSync(chatDir)) {
    return { entries: [], recentBotThreads: [] };
  }

  const dates = selectMatchingDailyDates(fs.readdirSync(chatDir), fromDate, toDate);
  const allEntries: ChatLogEntry[] = [];

  for (const dateStr of dates) {
    const filePath = paths.chatLogFilePath(projectId, dateStr);
    const content = fs.readFileSync(filePath, 'utf8');
    allEntries.push(...parseJsonlContent(content, filePath));
  }

  return filterAndFormatChatLogEntries(
    allEntries,
    options,
    fromDate,
    toDate,
    compiledRegex,
  );
}

export async function queryChatLog(
  paths: SpecovoPaths,
  projectId: string,
  options: ChatLogQueryOptions = {},
): Promise<ChatLogSearchResult> {
  const fromDate = parseBoundaryDate(options.from ?? options.since, 'from');
  const toDate = parseBoundaryDate(options.to ?? options.until, 'to');
  const compiledRegex = compileSearchRegex(
    options.regex,
    options.caseSensitive ?? false,
  );

  const chatDir = paths.chatLogDir(projectId);
  let dirEntries: string[];
  try {
    dirEntries = await fsp.readdir(chatDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries: [], recentBotThreads: [] };
    }
    throw error;
  }

  const dates = selectMatchingDailyDates(dirEntries, fromDate, toDate);
  const allEntries: ChatLogEntry[] = [];

  for (const dateStr of dates) {
    const filePath = paths.chatLogFilePath(projectId, dateStr);
    const content = await fsp.readFile(filePath, 'utf8');
    allEntries.push(...parseJsonlContent(content, filePath));
  }

  return filterAndFormatChatLogEntries(
    allEntries,
    options,
    fromDate,
    toDate,
    compiledRegex,
  );
}

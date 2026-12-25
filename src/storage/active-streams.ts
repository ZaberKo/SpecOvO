import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';
import {
  ActiveStreamEntrySchema,
  ActiveStreamsLedgerSchema,
  validateWithSchema,
  type ActiveStreamEntry,
  type ActiveStreamsLedger,
} from './schemas.js';

export function readActiveStreamsAtPath(
  activeStreamsPath: string,
  onCorrupt?: (message: string) => void,
): ActiveStreamEntry[] {
  if (!fs.existsSync(activeStreamsPath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(activeStreamsPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { streams?: unknown }).streams)
    ) {
      try {
        const validated = validateWithSchema(
          ActiveStreamsLedgerSchema,
          parsed,
          'ActiveStreamsLedger',
          activeStreamsPath,
        );
        return [...validated.streams];
      } catch (err) {
        onCorrupt?.(
          `Partially malformed active-streams ledger at "${activeStreamsPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
        const rawStreams = (parsed as { streams: unknown[] }).streams;
        const salvaged: ActiveStreamEntry[] = [];
        for (const item of rawStreams) {
          try {
            salvaged.push(
              validateWithSchema(
                ActiveStreamEntrySchema,
                item,
                'ActiveStreamEntry',
                activeStreamsPath,
              ),
            );
          } catch {
            // Skip malformed individual stream entry while preserving valid sibling entries.
          }
        }
        return salvaged;
      }
    }
    onCorrupt?.(`Invalid active-streams ledger format at "${activeStreamsPath}"`);
    return [];
  } catch (error) {
    onCorrupt?.(
      `Corrupt active-streams ledger at "${activeStreamsPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

export function writeActiveStreamsAtPath(
  activeStreamsPath: string,
  streams: readonly ActiveStreamEntry[],
): ActiveStreamsLedger {
  const payload: ActiveStreamsLedger = {
    version: 1,
    streams: [...streams],
  };
  const validated = validateWithSchema(
    ActiveStreamsLedgerSchema,
    payload,
    'ActiveStreamsLedger',
    activeStreamsPath,
  );
  fs.mkdirSync(path.dirname(activeStreamsPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(activeStreamsPath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
  return validated;
}

export function upsertActiveStreamAtPath(
  activeStreamsPath: string,
  entry: ActiveStreamEntry,
): void {
  const validated = validateWithSchema(
    ActiveStreamEntrySchema,
    entry,
    'ActiveStreamEntry',
    activeStreamsPath,
  );
  const current = readActiveStreamsAtPath(activeStreamsPath);
  const filtered = current.filter(
    (item) => item.key !== validated.key && item.cardId !== validated.cardId,
  );
  filtered.push(validated);
  writeActiveStreamsAtPath(activeStreamsPath, filtered);
}

export function removeActiveStreamAtPath(
  activeStreamsPath: string,
  filter: { readonly key?: string; readonly cardId?: string },
): void {
  if (!fs.existsSync(activeStreamsPath)) {
    return;
  }
  if (!filter.key && !filter.cardId) {
    return;
  }
  const current = readActiveStreamsAtPath(activeStreamsPath);
  const remaining = current.filter((item) => {
    if (filter.key && item.key === filter.key) {
      return false;
    }
    if (filter.cardId && item.cardId === filter.cardId) {
      return false;
    }
    return true;
  });
  if (remaining.length === current.length) {
    return;
  }
  writeActiveStreamsAtPath(activeStreamsPath, remaining);
}

export function clearActiveStreamsAtPath(activeStreamsPath: string): void {
  if (!fs.existsSync(activeStreamsPath)) {
    return;
  }
  writeActiveStreamsAtPath(activeStreamsPath, []);
}

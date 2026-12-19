import { createHash } from "node:crypto";
import type { BitableCellValue, BitableRecordFields } from "./types.js";

/**
 * Produces a deterministic, key-sorted canonical JSON string for SHA-256 fingerprinting.
 */
export function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryVal]) => entryVal !== undefined)
      .sort(([keyA], [keyB]) => (keyA < keyB ? -1 : keyA > keyB ? 1 : 0));
    return `{${entries
      .map(([key, entryVal]) => `${JSON.stringify(key)}:${canonicalizeValue(entryVal)}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Computes a SHA-256 hex digest of any structured payload using canonical key ordering.
 */
export function computeContentHash(value: unknown): string {
  return createHash("sha256").update(canonicalizeValue(value), "utf8").digest("hex");
}

/**
 * Normalizes Feishu Bitable cell values into a canonical comparable structure so
 * minor SDK wrapper differences (e.g., `undefined` vs `""` or rich-text segment arrays)
 * hash identically between outbound pushes and inbound webhook echoes.
 */
export function normalizeCellValueForHash(cell: BitableCellValue): unknown {
  if (cell === null || cell === undefined || cell === "") {
    return "";
  }
  if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
    return cell;
  }
  if (Array.isArray(cell)) {
    if (cell.length === 0) {
      return "";
    }
    const joinedText = cell
      .map((segment) => {
        if (typeof segment === "object" && segment !== null) {
          if (typeof segment.text === "string" && typeof segment.link === "string") {
            return `${segment.text}|${segment.link}`;
          }
          if (typeof segment.text === "string") {
            return segment.text;
          }
          if (typeof segment.name === "string") {
            return segment.name;
          }
          if (typeof segment.id === "string") {
            return segment.id;
          }
        }
        return String(segment);
      })
      .join("");
    return joinedText;
  }
  if (typeof cell === "object" && "text" in cell && "link" in cell) {
    if (!cell.text && !cell.link) {
      return "";
    }
    return `${cell.text}|${cell.link}`;
  }
  return cell;
}

/**
 * Computes a canonical SHA-256 fingerprint for a Bitable record's `fields` dictionary.
 */
export function computeRecordFieldsHash(fields: BitableRecordFields): string {
  const normalized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(fields)) {
    const norm = normalizeCellValueForHash(rawValue);
    if (norm !== "") {
      normalized[key] = norm;
    }
  }
  return computeContentHash(normalized);
}

/**
 * Computes a canonical SHA-256 fingerprint for an ordered table of Bitable rows.
 */
export function computeTableRowsHash(rows: readonly BitableRecordFields[]): string {
  return computeContentHash(rows.map((row) => computeRecordFieldsHash(row)));
}

/**
 * Tracks outbound remote pushes, inbound-originated local writes, and processed event IDs
 * to prevent `.jsonc` <-> Feishu Base infinite echo loops in both directions.
 */
export class SyncFingerprintRegistry {
  private readonly remoteRecordHashes = new Map<string, string>();
  private readonly remoteRecordRevisions = new Map<string, number>();
  private readonly remoteTableHashes = new Map<string, string>();
  private readonly localTargetHashes = new Map<string, string>();
  private readonly processedEventIds = new Set<string>();
  private readonly maxEventIdHistory: number;

  constructor(options?: { maxEventIdHistory?: number }) {
    this.maxEventIdHistory = options?.maxEventIdHistory ?? 2048;
  }

  private static recordKey(appToken: string, tableId: string, recordId: string): string {
    return `${appToken}:${tableId}:${recordId}`;
  }

  private static tableKey(appToken: string, tableId: string): string {
    return `${appToken}:${tableId}`;
  }

  /**
   * Marks an `eventId` as seen; returns `true` if already processed (duplicate delivery).
   */
  public markEventProcessed(eventId: string | undefined): boolean {
    if (!eventId) {
      return false;
    }
    if (this.processedEventIds.has(eventId)) {
      return true;
    }
    if (this.processedEventIds.size >= this.maxEventIdHistory) {
      const oldest = this.processedEventIds.values().next().value;
      if (oldest !== undefined) {
        this.processedEventIds.delete(oldest);
      }
    }
    this.processedEventIds.add(eventId);
    return false;
  }

  /**
   * Records the fingerprint and optional revision of a record pushed outbound to Feishu Base.
   */
  public recordRemotePush(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
    revision?: number,
  ): string {
    const hash = computeRecordFieldsHash(fields);
    const key = SyncFingerprintRegistry.recordKey(appToken, tableId, recordId);
    this.remoteRecordHashes.set(key, hash);
    if (revision !== undefined) {
      this.remoteRecordRevisions.set(key, revision);
    }
    return hash;
  }

  /**
   * Clears tracked fingerprint when a record is intentionally deleted by outbound sync.
   */
  public clearRemoteRecord(appToken: string, tableId: string, recordId: string): void {
    const key = SyncFingerprintRegistry.recordKey(appToken, tableId, recordId);
    this.remoteRecordHashes.delete(key);
    this.remoteRecordRevisions.delete(key);
  }

  /**
   * Records the aggregate fingerprint of an entire ordered sheet (e.g. `Global Agent Config`).
   */
  public recordRemoteTableSnapshot(
    appToken: string,
    tableId: string,
    rows: readonly BitableRecordFields[],
  ): string {
    const hash = computeTableRowsHash(rows);
    this.remoteTableHashes.set(SyncFingerprintRegistry.tableKey(appToken, tableId), hash);
    return hash;
  }

  /**
   * Returns `true` if the incoming Feishu record event matches the exact content hash
   * (or <= pushed revision with matching fields) of our most recent outbound push.
   */
  public isInboundRecordEcho(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
    revision?: number,
  ): boolean {
    const key = SyncFingerprintRegistry.recordKey(appToken, tableId, recordId);
    const expectedHash = this.remoteRecordHashes.get(key);
    if (!expectedHash) {
      return false;
    }
    const incomingHash = computeRecordFieldsHash(fields);
    if (incomingHash !== expectedHash) {
      return false;
    }
    if (revision !== undefined) {
      const pushedRev = this.remoteRecordRevisions.get(key);
      if (pushedRev !== undefined && revision < pushedRev) {
        return true;
      }
    }
    return true;
  }

  /**
   * Returns `true` if an entire sheet's ordered rows match our last pushed table snapshot.
   */
  public isInboundTableEcho(
    appToken: string,
    tableId: string,
    rows: readonly BitableRecordFields[],
  ): boolean {
    const expectedHash = this.remoteTableHashes.get(
      SyncFingerprintRegistry.tableKey(appToken, tableId),
    );
    if (!expectedHash) {
      return false;
    }
    return computeTableRowsHash(rows) === expectedHash;
  }

  /**
   * Records the canonical hash of a local `.jsonc` target so `fs.watch` knows whether
   * an on-disk file actually changed relative to the last synced state.
   */
  public recordLocalStateHash(targetKey: string, payload: unknown): string {
    const hash = computeContentHash(payload);
    this.localTargetHashes.set(targetKey, hash);
    return hash;
  }

  /**
   * Returns `true` if `payload` hashes identically to the last synced state for `targetKey`.
   */
  public matchesLocalStateHash(targetKey: string, payload: unknown): boolean {
    const previous = this.localTargetHashes.get(targetKey);
    if (!previous) {
      return false;
    }
    return computeContentHash(payload) === previous;
  }

  public getLastRemoteRecordHash(
    appToken: string,
    tableId: string,
    recordId: string,
  ): string | undefined {
    return this.remoteRecordHashes.get(
      SyncFingerprintRegistry.recordKey(appToken, tableId, recordId),
    );
  }
}

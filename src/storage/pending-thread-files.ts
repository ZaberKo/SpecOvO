import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';

export interface PendingThreadFileItem {
  readonly sourceMessageId: string;
  readonly resourceKey: string;
  readonly originalName?: string;
  readonly ok: boolean;
  readonly finalPath?: string;
  readonly fileSize?: number;
  readonly contentSha256?: string;
  readonly mime?: string;
  readonly isRasterImage?: boolean;
  readonly error?: string;
  readonly queuedAt: string;
}

export interface PendingThreadFilesLedger {
  readonly version: 1;
  readonly receiptMessageId?: string;
  readonly receiptCardId?: string;
  readonly receiptSequence?: number;
  readonly items: readonly PendingThreadFileItem[];
  readonly updatedAt: string;
}

function isValidPendingThreadFileItem(raw: unknown): raw is PendingThreadFileItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.sourceMessageId !== 'string' ||
    obj.sourceMessageId.trim().length === 0 ||
    typeof obj.resourceKey !== 'string' ||
    obj.resourceKey.trim().length === 0 ||
    typeof obj.ok !== 'boolean' ||
    typeof obj.queuedAt !== 'string'
  ) {
    return false;
  }
  if (obj.originalName !== undefined && typeof obj.originalName !== 'string') {
    return false;
  }
  if (obj.finalPath !== undefined && typeof obj.finalPath !== 'string') {
    return false;
  }
  if (
    obj.fileSize !== undefined &&
    (typeof obj.fileSize !== 'number' || !Number.isFinite(obj.fileSize) || obj.fileSize < 0)
  ) {
    return false;
  }
  if (obj.contentSha256 !== undefined && typeof obj.contentSha256 !== 'string') {
    return false;
  }
  if (obj.mime !== undefined && typeof obj.mime !== 'string') {
    return false;
  }
  if (obj.isRasterImage !== undefined && typeof obj.isRasterImage !== 'boolean') {
    return false;
  }
  if (obj.error !== undefined && typeof obj.error !== 'string') {
    return false;
  }
  return true;
}

export function readPendingThreadFilesAtPath(
  filePath: string,
  onCorrupt?: (message: string) => void,
): PendingThreadFilesLedger | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.items)) {
      throw new Error('Expected version=1 and items array');
    }
    const items: PendingThreadFileItem[] = [];
    for (const entry of obj.items) {
      if (!isValidPendingThreadFileItem(entry)) {
        throw new Error('Invalid PendingThreadFileItem entry');
      }
      items.push(entry);
    }
    if (items.length === 0) {
      return undefined;
    }
    const receiptMessageId =
      typeof obj.receiptMessageId === 'string' && obj.receiptMessageId.trim().length > 0
        ? obj.receiptMessageId.trim()
        : undefined;
    const receiptCardId =
      typeof obj.receiptCardId === 'string' && obj.receiptCardId.trim().length > 0
        ? obj.receiptCardId.trim()
        : undefined;
    const receiptSequence =
      typeof obj.receiptSequence === 'number' &&
      Number.isFinite(obj.receiptSequence) &&
      obj.receiptSequence >= 1
        ? Math.floor(obj.receiptSequence)
        : undefined;
    const updatedAt =
      typeof obj.updatedAt === 'string' && obj.updatedAt.trim().length > 0
        ? obj.updatedAt.trim()
        : new Date().toISOString();
    return {
      version: 1,
      ...(receiptMessageId ? { receiptMessageId } : {}),
      ...(receiptCardId ? { receiptCardId } : {}),
      ...(receiptSequence !== undefined ? { receiptSequence } : {}),
      items,
      updatedAt,
    };
  } catch (error) {
    onCorrupt?.(
      `Corrupt or invalid pending thread files ledger at "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export function writePendingThreadFilesAtPath(
  filePath: string,
  input: {
    readonly receiptMessageId?: string;
    readonly receiptCardId?: string;
    readonly receiptSequence?: number;
    readonly items: readonly PendingThreadFileItem[];
    readonly updatedAt?: string;
  },
): PendingThreadFilesLedger | undefined {
  if (input.items.length === 0) {
    clearPendingThreadFilesAtPath(filePath);
    return undefined;
  }
  const receiptMessageId = input.receiptMessageId?.trim() || undefined;
  const receiptCardId = input.receiptCardId?.trim() || undefined;
  const receiptSequence =
    typeof input.receiptSequence === 'number' &&
    Number.isFinite(input.receiptSequence) &&
    input.receiptSequence >= 1
      ? Math.floor(input.receiptSequence)
      : undefined;
  const payload: PendingThreadFilesLedger = {
    version: 1,
    ...(receiptMessageId ? { receiptMessageId } : {}),
    ...(receiptCardId ? { receiptCardId } : {}),
    ...(receiptSequence !== undefined ? { receiptSequence } : {}),
    items: [...input.items],
    updatedAt: input.updatedAt?.trim() || new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return payload;
}

export function clearPendingThreadFilesAtPath(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Best-effort cleanup.
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';
import {
  SessionFeishuCursorSchema,
  validateWithSchema,
  type SessionFeishuCursor,
} from './schemas.js';

export function readSessionCursorAtPath(
  cursorPath: string,
  onCorrupt?: (message: string) => void,
): SessionFeishuCursor | undefined {
  if (!fs.existsSync(cursorPath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(cursorPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return validateWithSchema(
      SessionFeishuCursorSchema,
      parsed,
      'SessionFeishuCursor',
      cursorPath,
    );
  } catch (error) {
    onCorrupt?.(
      `Corrupt or invalid session cursor at "${cursorPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export function writeSessionCursorAtPath(
  cursorPath: string,
  cursor: Omit<SessionFeishuCursor, 'updatedAt'> & { readonly updatedAt?: string },
): SessionFeishuCursor {
  const payload: SessionFeishuCursor = {
    lastMessageId: cursor.lastMessageId.trim(),
    lastCreateTimeMs: Math.max(0, Math.floor(cursor.lastCreateTimeMs)),
    ...(cursor.chatId?.trim() ? { chatId: cursor.chatId.trim() } : {}),
    ...(cursor.feishuThreadId?.trim() ? { feishuThreadId: cursor.feishuThreadId.trim() } : {}),
    updatedAt: cursor.updatedAt?.trim() || new Date().toISOString(),
  };
  const validated = validateWithSchema(
    SessionFeishuCursorSchema,
    payload,
    'SessionFeishuCursor',
    cursorPath,
  );
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(cursorPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  return validated;
}

export function advanceSessionCursorAtPath(
  cursorPath: string,
  patch: {
    readonly lastMessageId: string;
    readonly lastCreateTimeMs: number;
    readonly chatId?: string;
    readonly feishuThreadId?: string;
    readonly updatedAt?: string;
  },
): SessionFeishuCursor {
  const existing = readSessionCursorAtPath(cursorPath);
  const incomingTime = Math.max(0, Math.floor(patch.lastCreateTimeMs));
  const shouldAdvanceMessage =
    !existing || incomingTime >= existing.lastCreateTimeMs || !existing.lastMessageId;
  const nextMessageId = shouldAdvanceMessage
    ? patch.lastMessageId.trim()
    : existing.lastMessageId;
  const nextCreateTimeMs = existing
    ? Math.max(existing.lastCreateTimeMs, incomingTime)
    : incomingTime;
  const nextChatId = patch.chatId?.trim() || existing?.chatId;
  const incomingThreadId = patch.feishuThreadId?.trim();
  const nextFeishuThreadId =
    existing?.feishuThreadId?.startsWith('omt_') &&
    incomingThreadId &&
    !incomingThreadId.startsWith('omt_')
      ? existing.feishuThreadId
      : incomingThreadId || existing?.feishuThreadId;
  return writeSessionCursorAtPath(cursorPath, {
    lastMessageId: nextMessageId,
    lastCreateTimeMs: nextCreateTimeMs,
    ...(nextChatId ? { chatId: nextChatId } : {}),
    ...(nextFeishuThreadId ? { feishuThreadId: nextFeishuThreadId } : {}),
    ...(patch.updatedAt ? { updatedAt: patch.updatedAt } : {}),
  });
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import { resolveThreadDurableDirectory } from '../agents/types.js';
import {
  assertPathWithinBoundary,
  atomicWriteFileSync,
  decodeDurableSessionKey,
  type SpecovoStore,
} from '../storage/index.js';
import type { WorkflowLogger } from './types.js';

export interface TrackedUnboundSessionEntry {
  readonly key: string;
  readonly threadId: string;
  readonly storageDir: string;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves and strictly validates `MEMORY.md` inside the project bound to `chatId`
 * right after `specovo-bot init` binds an initialization group thread.
 */
export function resolveScopedUnboundMemoryPath(
  store: SpecovoStore,
  chatId: string,
  rawPath: string,
): { ok: true; projectId: string; memoryPath: string } | { ok: false; error: string } {
  const bound = store.findProjectByChatId(chatId);
  if (!bound) {
    return {
      ok: false,
      error:
        'Project MEMORY.md is not available yet. Run `specovo-bot init <project> [--repo <git-url>]` first.',
    };
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return {
      ok: false,
      error:
        'Invalid path: use "MEMORY.md" to access the newly initialized project memory file.',
    };
  }

  const memoryPath = assertPathWithinBoundary(
    store.paths.projectDir(bound.name),
    store.paths.projectMemoryPath(bound.name),
  );
  const isAllowed =
    trimmed === 'MEMORY.md' ||
    trimmed === './MEMORY.md' ||
    (path.isAbsolute(trimmed) && path.resolve(trimmed) === path.resolve(memoryPath));

  if (!isAllowed) {
    return {
      ok: false,
      error:
        'Access denied: file tools in an initialization thread are strictly scoped to the newly initialized project\'s `MEMORY.md` (use path "MEMORY.md").',
    };
  }

  store.ensureProjectMemoryFile(bound.name);
  return { ok: true, projectId: bound.name, memoryPath };
}

/**
 * Builds the 3 strictly `MEMORY.md`-scoped `read` / `write` / `edit` tools exposed only to
 * unbound-group `Maintainer` initialization sessions once `specovo-bot init` binds the group.
 */
export function createScopedUnboundMemoryTools(
  store: SpecovoStore,
  chatId: string,
): ToolRegistration[] {
  const scopedReadTool = defineTool({
    name: 'read',
    description:
      'Read the newly initialized project\'s shared MEMORY.md right after `specovo-bot init` binds this group (pass path "MEMORY.md").',
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      offset: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    execute: async (rawArgs) => {
      const args = rawArgs as { path: string; offset?: number; limit?: number };
      const resolved = resolveScopedUnboundMemoryPath(store, chatId, args.path);
      if (!resolved.ok) {
        return { output: [{ type: 'text', text: resolved.error }], isError: true };
      }
      const content = await fs.readFile(resolved.memoryPath, 'utf8');
      const lines = content.split('\n');
      const start = args.offset ? Math.max(0, args.offset - 1) : 0;
      const end = args.limit ? start + args.limit : lines.length;
      return {
        output: [{ type: 'text', text: lines.slice(start, end).join('\n') }],
        isError: false,
      };
    },
  });

  const scopedWriteTool = defineTool({
    name: 'write',
    description:
      'Write or update the newly initialized project\'s shared MEMORY.md right after `specovo-bot init` binds this group (pass path "MEMORY.md").',
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      content: Type.String(),
    }),
    execute: async (rawArgs) => {
      const args = rawArgs as { path: string; content: string };
      const resolved = resolveScopedUnboundMemoryPath(store, chatId, args.path);
      if (!resolved.ok) {
        return { output: [{ type: 'text', text: resolved.error }], isError: true };
      }
      atomicWriteFileSync(resolved.memoryPath, args.content, { mode: 0o600 });
      return {
        output: [{ type: 'text', text: 'Updated MEMORY.md.' }],
        isError: false,
      };
    },
  });

  const scopedEditTool = defineTool({
    name: 'edit',
    description:
      'Edit the newly initialized project\'s shared MEMORY.md right after `specovo-bot init` binds this group (pass path "MEMORY.md").',
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      edits: Type.Optional(
        Type.Array(
          Type.Object({
            oldText: Type.String({ minLength: 1 }),
            newText: Type.String(),
          }),
          { minItems: 1 },
        ),
      ),
      oldText: Type.Optional(Type.String({ minLength: 1 })),
      newText: Type.Optional(Type.String()),
    }),
    execute: async (rawArgs) => {
      const args = rawArgs as {
        path: string;
        edits?: Array<{ oldText: string; newText: string }>;
        oldText?: string;
        newText?: string;
      };
      const resolved = resolveScopedUnboundMemoryPath(store, chatId, args.path);
      if (!resolved.ok) {
        return { output: [{ type: 'text', text: resolved.error }], isError: true };
      }
      const editList =
        args.edits && args.edits.length > 0
          ? args.edits
          : args.oldText !== undefined && args.newText !== undefined
            ? [{ oldText: args.oldText, newText: args.newText }]
            : [];
      if (editList.length === 0) {
        return {
          output: [
            {
              type: 'text',
              text: 'Missing edits (provide `edits` or `oldText` + `newText`).',
            },
          ],
          isError: true,
        };
      }
      let updated = await fs.readFile(resolved.memoryPath, 'utf8');
      for (const item of editList) {
        const idx = updated.indexOf(item.oldText);
        if (idx === -1) {
          return {
            output: [{ type: 'text', text: 'Target text not found in MEMORY.md.' }],
            isError: true,
          };
        }
        updated =
          updated.slice(0, idx) +
          item.newText +
          updated.slice(idx + item.oldText.length);
      }
      atomicWriteFileSync(resolved.memoryPath, updated, { mode: 0o600 });
      return {
        output: [{ type: 'text', text: 'Edited MEMORY.md.' }],
        isError: false,
      };
    },
  });

  return [scopedReadTool, scopedWriteTool, scopedEditTool];
}

/**
 * Closes all active in-memory unbound `Harness` handles for `chatId` (flushing JSONL to disk),
 * migrates any unbound thread durable session(s) into `projects/<boundProjectId>/durable/<base64url(threadId)>/`
 * when `boundProjectId` is provided, and cleans up the temporary `SPECOVO_HOME/durable/unbound/` directories.
 */
export async function migrateAndCleanupUnboundChatSessions(params: {
  readonly store: SpecovoStore;
  readonly chatId: string;
  readonly boundProjectId?: string;
  readonly trackedEntries?: Iterable<TrackedUnboundSessionEntry>;
  readonly activeSessionKeys: readonly string[];
  readonly getSessionStorageDir: (key: string) => string | undefined;
  readonly closeSession: (key: string) => Promise<void>;
  readonly logger?: WorkflowLogger;
}): Promise<void> {
  const cleanChatId = params.chatId.trim();
  if (!cleanChatId) {
    return;
  }
  const cleanProjectId = params.boundProjectId?.trim() || undefined;
  const unboundRoot = path.join(params.store.paths.globalDurableDir, 'unbound');

  const dirsToProcess = new Map<string, string | undefined>();
  const closedKeys = new Set<string>();
  if (params.trackedEntries) {
    for (const entry of params.trackedEntries) {
      await params.closeSession(entry.key);
      closedKeys.add(entry.key);
      const safeDir = assertPathWithinBoundary(unboundRoot, entry.storageDir);
      dirsToProcess.set(safeDir, entry.threadId.trim() || undefined);
    }
  }

  const keyPrefix = `unbound:${cleanChatId}:`;
  for (const key of params.activeSessionKeys) {
    if (key.startsWith(keyPrefix) && !closedKeys.has(key)) {
      const storageDir = params.getSessionStorageDir(key);
      await params.closeSession(key);
      closedKeys.add(key);
      if (storageDir) {
        const safeDir = assertPathWithinBoundary(unboundRoot, storageDir);
        const threadId = key.slice(keyPrefix.length).trim() || undefined;
        if (!dirsToProcess.has(safeDir)) {
          dirsToProcess.set(safeDir, threadId);
        }
      }
    }
  }

  try {
    const entries = await fs.readdir(unboundRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const decoded = decodeDurableSessionKey(entry.name);
      if (decoded && decoded.startsWith(`${cleanChatId}:`)) {
        const fullDir = assertPathWithinBoundary(
          unboundRoot,
          path.join(unboundRoot, entry.name),
        );
        const threadId = decoded.slice(cleanChatId.length + 1).trim() || undefined;
        if (!dirsToProcess.has(fullDir) || (!dirsToProcess.get(fullDir) && threadId)) {
          dirsToProcess.set(fullDir, threadId);
        }
      }
    }
  } catch {
    // Unbound root may not exist yet.
  }

  for (const [safeDir, threadId] of dirsToProcess.entries()) {
    if (cleanProjectId && threadId) {
      try {
        const targetBoundDir = resolveThreadDurableDirectory(
          params.store.homeDir,
          cleanProjectId,
          threadId,
        );
        const hasUnboundMain = await isRegularFile(path.join(safeDir, 'main.jsonl'));
        const hasTargetMain = await isRegularFile(path.join(targetBoundDir, 'main.jsonl'));
        if (hasUnboundMain && !hasTargetMain) {
          await fs.mkdir(path.dirname(targetBoundDir), {
            recursive: true,
            mode: 0o700,
          });
          try {
            await fs.rename(safeDir, targetBoundDir);
          } catch (renameErr) {
            const code = (renameErr as NodeJS.ErrnoException)?.code;
            if (code === 'EXDEV' || code === 'EEXIST' || code === 'ENOTEMPTY') {
              await fs.mkdir(targetBoundDir, { recursive: true, mode: 0o700 });
              await fs.cp(safeDir, targetBoundDir, {
                recursive: true,
                force: true,
              });
            } else {
              throw renameErr;
            }
          }
        }
      } catch (error) {
        params.logger?.warn('Failed to migrate unbound durable session to bound project', {
          chatId: cleanChatId,
          projectId: cleanProjectId,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      await fs.rm(safeDir, { recursive: true, force: true });
    } catch (error) {
      params.logger?.warn(
        'Failed to clean temporary unbound durable session directory',
        {
          chatId: cleanChatId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}

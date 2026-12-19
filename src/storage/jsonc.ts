import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { JsoncParseError } from './errors.js';

export interface SerializeJsoncOptions {
  readonly schemaRef?: string;
  readonly headerComments?: readonly string[];
  readonly indent?: number;
}

export interface AtomicWriteOptions {
  readonly mode?: number;
}

/**
 * Strips single-line (`// ...`) and block (`/* ... *\/`) comments (as well as
 * optional trailing commas before `}` or `]`) from `.jsonc` text using a
 * string-aware character state machine.
 *
 * Never mutates `/`, `//`, `/*`, or `,` sequences inside quoted JSON string
 * literals (e.g. `"https://open.feishu.cn/*"`), and preserves exact line and
 * column offsets for downstream `JSON.parse` diagnostics.
 */
export function stripJsoncComments(input: string, sourcePath?: string): string {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const length = text.length;
  const chars: string[] = new Array<string>(length);

  let i = 0;
  let line = 1;
  let column = 1;

  while (i < length) {
    const ch = text[i]!;

    // Track quoted JSON string literals cleanly, respecting escape sequences.
    if (ch === '"') {
      chars[i] = ch;
      i += 1;
      column += 1;

      while (i < length) {
        const strCh = text[i]!;
        chars[i] = strCh;
        if (strCh === '\\') {
          i += 1;
          column += 1;
          if (i < length) {
            const escaped = text[i]!;
            chars[i] = escaped;
            if (escaped === '\n') {
              line += 1;
              column = 1;
            } else {
              column += 1;
            }
            i += 1;
          }
          continue;
        }
        if (strCh === '"') {
          i += 1;
          column += 1;
          break;
        }
        if (strCh === '\n') {
          line += 1;
          column = 1;
        } else {
          column += 1;
        }
        i += 1;
      }
      continue;
    }

    // Single-line `//` comment outside string literal.
    if (ch === '/' && i + 1 < length && text[i + 1] === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      column += 2;
      while (i < length) {
        const commentCh = text[i]!;
        if (commentCh === '\n') {
          chars[i] = '\n';
          i += 1;
          line += 1;
          column = 1;
          break;
        }
        if (commentCh === '\r') {
          chars[i] = '\r';
          i += 1;
          column += 1;
          continue;
        }
        chars[i] = ' ';
        i += 1;
        column += 1;
      }
      continue;
    }

    // Block `/* ... */` comment outside string literal.
    if (ch === '/' && i + 1 < length && text[i + 1] === '*') {
      const startLine = line;
      const startColumn = column;
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      column += 2;
      let closed = false;

      while (i < length) {
        const blockCh = text[i]!;
        if (blockCh === '*' && i + 1 < length && text[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          column += 2;
          closed = true;
          break;
        }
        if (blockCh === '\n') {
          chars[i] = '\n';
          line += 1;
          column = 1;
        } else if (blockCh === '\r') {
          chars[i] = '\r';
          column += 1;
        } else {
          chars[i] = ' ';
          column += 1;
        }
        i += 1;
      }

      if (!closed) {
        throw new JsoncParseError('Unterminated block comment in JSONC payload', {
          sourcePath,
          line: startLine,
          column: startColumn,
        });
      }
      continue;
    }

    chars[i] = ch;
    if (ch === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    i += 1;
  }

  // Second lightweight string-aware pass: strip trailing commas before `}` or `]`.
  let j = 0;
  while (j < length) {
    const ch = chars[j]!;
    if (ch === '"') {
      j += 1;
      while (j < length) {
        const strCh = chars[j]!;
        if (strCh === '\\') {
          j += 2;
          continue;
        }
        if (strCh === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      continue;
    }
    if (ch === ',') {
      let lookahead = j + 1;
      while (lookahead < length) {
        const next = chars[lookahead]!;
        if (next === ' ' || next === '\t' || next === '\r' || next === '\n') {
          lookahead += 1;
          continue;
        }
        break;
      }
      if (lookahead < length && (chars[lookahead] === '}' || chars[lookahead] === ']')) {
        chars[j] = ' ';
      }
    }
    j += 1;
  }

  return chars.join('');
}

function resolveLineColumnFromOffset(
  text: string,
  offset: number,
): { line: number; column: number } {
  let line = 1;
  let column = 1;
  const clamped = Math.max(0, Math.min(offset, text.length));
  for (let idx = 0; idx < clamped; idx += 1) {
    if (text[idx] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

export function parseJsonc<T = unknown>(content: string, sourcePath?: string): T {
  const stripped = stripJsoncComments(content, sourcePath);
  try {
    return JSON.parse(stripped) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const posMatch = /position\s+(\d+)/i.exec(reason);
    const loc =
      posMatch?.[1] !== undefined
        ? resolveLineColumnFromOffset(stripped, Number.parseInt(posMatch[1], 10))
        : undefined;
    throw new JsoncParseError(`Invalid JSONC syntax: ${reason}`, {
      sourcePath,
      ...(loc ? { line: loc.line, column: loc.column } : {}),
      cause: error,
    });
  }
}

export function serializeJsonc(
  value: unknown,
  options: SerializeJsoncOptions = {},
): string {
  const indent = options.indent ?? 2;
  let payload = value;

  if (
    options.schemaRef !== undefined &&
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const record = payload as Record<string, unknown>;
    const rest: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      if (key !== '$schema') {
        rest[key] = val;
      }
    }
    payload = {
      $schema: options.schemaRef,
      ...rest,
    };
  }

  const body = JSON.stringify(payload, null, indent);
  const headerLines =
    options.headerComments && options.headerComments.length > 0
      ? options.headerComments.map((comment) => `// ${comment}`).join('\n') + '\n'
      : '';

  return `${headerLines}${body}\n`;
}

function buildSameDirTempPath(targetPath: string): string {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const suffix = `${process.pid}-${crypto.randomUUID()}`;
  return path.join(dir, `.${base}.tmp-${suffix}`);
}

/**
 * Atomically persists `content` to `filePath` by writing + `fsync`ing a unique
 * temporary file in the exact same directory followed by POSIX `rename`.
 * If any step fails before `rename`, the temporary file is cleaned up and any
 * existing file at `filePath` remains completely untouched.
 */
export function atomicWriteFileSync(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tempPath = buildSameDirTempPath(resolved);
  const mode = options.mode ?? 0o600;
  let fd: number | undefined;

  try {
    fd = fs.openSync(tempPath, 'wx', mode);
    fs.writeFileSync(fd, content, { encoding: 'utf8' });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, resolved);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore secondary close error during cleanup.
      }
    }
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore secondary unlink error during cleanup.
    }
    throw error;
  }
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const tempPath = buildSameDirTempPath(resolved);
  const mode = options.mode ?? 0o600;
  let handle: fsp.FileHandle | undefined;

  try {
    handle = await fsp.open(tempPath, 'wx', mode);
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fsp.rename(tempPath, resolved);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore secondary close error during cleanup.
      }
    }
    try {
      await fsp.unlink(tempPath);
    } catch {
      // Ignore ENOENT or secondary unlink error during cleanup.
    }
    throw error;
  }
}

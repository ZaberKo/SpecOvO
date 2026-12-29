import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeFeishuErrorMessage } from '../../feishu/safe-error.js';
import { assertPathWithinBoundary } from '../../storage/paths.js';
import type { BotControlExecResult, BotTurnTokenPayload } from './protocol.js';

const TURN_TOKEN_TTL_MS = 12 * 60 * 60_000;
const SUN_PATH_SAFE_MAX_BYTES = 100;

export function resolveInternalSpecovoBotBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..', 'scripts');
}

export async function pruneDeadPidBotSockets(runDir: string): Promise<void> {
  let entries: Array<{ name: string }>;
  try {
    entries = await fs.readdir(runDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = /^bot-(\d+)-[0-9a-f]+\.sock$/.exec(entry.name);
    if (!match) {
      continue;
    }
    const recordedPid = Number.parseInt(match[1]!, 10);
    if (!Number.isInteger(recordedPid) || recordedPid <= 0 || recordedPid === process.pid) {
      continue;
    }
    let processAlive = true;
    try {
      process.kill(recordedPid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') {
        processAlive = false;
      }
    }
    if (processAlive) {
      continue;
    }
    try {
      const candidate = assertPathWithinBoundary(runDir, path.join(runDir, entry.name));
      await fs.unlink(candidate);
    } catch {
      // Best-effort cleanup of stale socket file from crashed daemon.
    }
  }
}

export class BotControlSocketTransport {
  private readonly runDir: string;
  private readonly secretKey: Buffer = crypto.randomBytes(32);
  private readonly socketPath: string;
  private readonly fallbackSocketDir: string | undefined;
  private server: net.Server | undefined;

  public constructor(runDir: string) {
    this.runDir = runDir;
    const suffix = crypto.randomBytes(6).toString('hex');
    const primaryRunSock = path.join(runDir, `bot-${process.pid}-${suffix}.sock`);
    if (Buffer.byteLength(primaryRunSock, 'utf8') <= SUN_PATH_SAFE_MAX_BYTES) {
      this.socketPath = primaryRunSock;
      this.fallbackSocketDir = undefined;
    } else {
      const fallbackDir = path.join(os.tmpdir(), `spv-run-${process.pid}-${suffix}`);
      this.fallbackSocketDir = fallbackDir;
      this.socketPath = path.join(fallbackDir, 'b.sock');
    }
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public async start(
    onRawLine: (line: string) => Promise<BotControlExecResult>,
  ): Promise<string> {
    if (this.server) {
      return this.socketPath;
    }

    await fs.mkdir(this.runDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.runDir, 0o700).catch(() => undefined);
    await pruneDeadPidBotSockets(this.runDir);
    if (this.fallbackSocketDir) {
      await fs.mkdir(this.fallbackSocketDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.fallbackSocketDir, 0o700).catch(() => undefined);
    }

    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      let closed = false;
      socket.on('data', (chunk) => {
        if (closed) {
          return;
        }
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        const lineLength = nl === -1 ? buffer.length : nl;
        if (lineLength > 65_536) {
          closed = true;
          buffer = '';
          socket.end(`${JSON.stringify({ ok: false, stderr: 'Request too large.' })}\n`);
          return;
        }
        if (nl === -1) {
          return;
        }
        const line = buffer.slice(0, nl);
        buffer = '';
        void onRawLine(line)
          .then((res) => {
            socket.end(`${JSON.stringify(res)}\n`);
          })
          .catch((err) => {
            socket.end(
              `${JSON.stringify({
                ok: false,
                stderr: sanitizeFeishuErrorMessage(err),
              })}\n`,
            );
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    await fs.chmod(this.socketPath, 0o600);
    this.server = server;
    return this.socketPath;
  }

  public async close(): Promise<void> {
    const active = this.server;
    this.server = undefined;
    if (!active) {
      return;
    }
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
    });
    await fs.unlink(this.socketPath).catch(() => undefined);
    if (this.fallbackSocketDir) {
      await fs.rmdir(this.fallbackSocketDir).catch(() => undefined);
    }
  }

  public signTurnToken(payload: Omit<BotTurnTokenPayload, 'exp'>): string {
    const full: BotTurnTokenPayload = {
      ...payload,
      exp: Date.now() + TURN_TOKEN_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.secretKey)
      .update(encoded)
      .digest('hex');
    return `${encoded}.${sig}`;
  }

  public verifyTurnToken(token: string): BotTurnTokenPayload | undefined {
    const dot = token.indexOf('.');
    if (dot <= 0 || dot >= token.length - 1) {
      return undefined;
    }
    const encoded = token.slice(0, dot);
    const sigHex = token.slice(dot + 1);
    const expectedHex = crypto
      .createHmac('sha256', this.secretKey)
      .update(encoded)
      .digest('hex');
    if (sigHex.length !== expectedHex.length) {
      return undefined;
    }
    const a = Buffer.from(sigHex, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    if (!crypto.timingSafeEqual(a, b)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as BotTurnTokenPayload;
      if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
        return undefined;
      }
      if (!parsed.senderId || !parsed.chatId || !parsed.scope) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  public buildOrchestratorTurnEnv(
    payload: Omit<BotTurnTokenPayload, 'exp'>,
    basePath?: string,
  ): Record<string, string> {
    const binDir = resolveInternalSpecovoBotBinDir();
    const currentPath = basePath ?? process.env.PATH ?? '';
    const entries = currentPath
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    const nextPath = entries.includes(binDir)
      ? entries.join(path.delimiter)
      : [binDir, ...entries].join(path.delimiter);
    return {
      SPECOVO_BOT_SOCK: this.socketPath,
      SPECOVO_BOT_TOKEN: this.signTurnToken(payload),
      PATH: nextPath,
    };
  }
}

#!/usr/bin/env node
import net from 'node:net';

interface ControlSocketResponse {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
}

async function main(): Promise<void> {
  const socketPath = process.env.SPECOVO_BOT_SOCK?.trim();
  const token = process.env.SPECOVO_BOT_TOKEN?.trim();
  if (!socketPath || !token) {
    process.stderr.write(
      'specovo-bot is an internal Orchestrator control helper and cannot be run outside an active SpecOvO turn.\n',
    );
    process.exit(1);
  }

  const argv = process.argv.slice(2);
  const payload = `${JSON.stringify({ token, argv })}\n`;

  const response = await new Promise<ControlSocketResponse>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let raw = '';
    socket.setEncoding('utf8');
    socket.setTimeout(120_000, () => {
      socket.destroy();
      reject(new Error('Timed out waiting for SpecOvO control socket response.'));
    });
    socket.on('connect', () => {
      socket.write(payload);
    });
    socket.on('data', (chunk) => {
      raw += chunk;
      const nl = raw.indexOf('\n');
      if (nl !== -1) {
        const line = raw.slice(0, nl);
        socket.end();
        try {
          resolve(JSON.parse(line) as ControlSocketResponse);
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on('end', () => {
      if (!raw.trim()) {
        reject(new Error('SpecOvO control socket closed without a response.'));
        return;
      }
      if (!raw.includes('\n')) {
        try {
          resolve(JSON.parse(raw.trim()) as ControlSocketResponse);
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on('error', reject);
  });

  if (response.stdout) {
    process.stdout.write(
      response.stdout.endsWith('\n') ? response.stdout : `${response.stdout}\n`,
    );
  }
  if (response.stderr) {
    process.stderr.write(
      response.stderr.endsWith('\n') ? response.stderr : `${response.stderr}\n`,
    );
  }
  process.exit(response.ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

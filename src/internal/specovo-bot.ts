#!/usr/bin/env node
import net from 'node:net';
import {
  formatSpecovoBotUsage,
  isHelpFlag,
  parseStageArgs,
  peekTurnTokenScope,
  type ControlSocketResponse,
} from '../workflow/bot-control/protocol.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (
    isHelpFlag(argv[0]) ||
    argv.includes('--help') ||
    argv.includes('-h')
  ) {
    const scope = peekTurnTokenScope(process.env.SPECOVO_BOT_TOKEN);
    process.stdout.write(`${formatSpecovoBotUsage(scope)}\n`);
    process.exit(0);
  }

  const socketPath = process.env.SPECOVO_BOT_SOCK?.trim();
  const token = process.env.SPECOVO_BOT_TOKEN?.trim();
  if (!socketPath || !token) {
    process.stderr.write(
      'specovo-bot is an internal Orchestrator control helper and cannot be run outside an active SpecOvO turn.\n',
    );
    process.exit(1);
  }

  let requestObj: Record<string, unknown> = { token, argv };
  if (argv[0] === 'stage') {
    const parsedStage = parseStageArgs(argv.slice(1));
    if (!parsedStage.ok) {
      process.stderr.write(`${parsedStage.error}\n`);
      process.exit(1);
    }
    requestObj = {
      token,
      argv,
      command: 'stage',
      stage: parsedStage.stage,
      ...(parsedStage.note !== undefined ? { note: parsedStage.note } : {}),
      ...(parsedStage.workflow !== undefined ? { workflow: parsedStage.workflow } : {}),
    };
  }

  const payload = `${JSON.stringify(requestObj)}\n`;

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

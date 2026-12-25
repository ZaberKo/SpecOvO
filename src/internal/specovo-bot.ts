#!/usr/bin/env node
import net from 'node:net';

interface ControlSocketResponse {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
}

const VALID_STAGE_VERBS = ['grill', 'plan', 'apply', 'verify', 'sync'] as const;
type StageVerb = (typeof VALID_STAGE_VERBS)[number];

const SPECOVO_BOT_USAGE = [
  'Usage: specovo-bot <command> [options]',
  '',
  'Commands:',
  '  status [--project <project>] [--workflow <slug>]',
  '      Inspect accessible projects, current repo branch, active workflows, recent history, or a single workflow.',
  '  card config [--project <project>]',
  '      Send Global Config Card (Global Admin DM without --project) or Project Config Card (in-thread in bound groups).',
  '  card dashboard [--project <project>]',
  '      Ensure and refresh the single pinned Project Board in main chat + chat_tab Board Doc (or send Project Dashboard Card in Global Admin DM).',
  '  card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]',
  '      Validate ReviewSubmission JSON, publish the single-page folded Review Cloud Doc, supersede any prior pending card, and post a new in-thread Approval Card.',
  '  init <project> [--repo <git-url>]',
  '      Initialize/connect a project repository for this unbound group (Group Owner / Group Admin only).',
  '  start <workflow-slug> [--base <ref>]',
  '      Start a new workflow in this bound group thread with a semantic ASCII kebab-case slug and optional Git base ref (branch, tag, or commit; defaults to current HEAD).',
  '  stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
  '      Explicitly transition the active workflow stage, refresh tasks.md progress, and update the in-thread Workflow Card + Project Board.',
  '  finish [--branch <target-branch>]',
  '      Finalize an approved, merged workflow in this bound group thread (auto-detecting target branch and commit SHA from Git): sync Cloud Docs spec mirror, tear down worktree, detach thread, Unpin Workflow Card, refresh Project Board, and broadcast Merged delivery.',
  '  finish --abandon [<workflow-slug>] [--project <project>]',
  '      Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, another thread in this project by <workflow-slug>, or with --project <project> in Global Admin DM): stop subagents/Herdr, delete worktree, detach thread, Unpin Workflow Card as Abandoned, and refresh Project Board.',
].join('\n');

function isValidStageVerb(value: string): value is StageVerb {
  return (VALID_STAGE_VERBS as readonly string[]).includes(value);
}

function parseStageArgs(
  args: readonly string[],
): { ok: true; stage: StageVerb; note?: string } | { ok: false; error: string } {
  let stage: StageVerb | undefined;
  let note: string | undefined;

  for (let i = 0; i < args.length; ) {
    const token = args[i]!;
    if (token === '--note') {
      const val = args[i + 1]?.trim();
      if (!val) {
        return { ok: false, error: 'Missing value for --note' };
      }
      note = val;
      i += 2;
      continue;
    }
    if (token.startsWith('--note=')) {
      const val = token.slice('--note='.length).trim();
      if (!val) {
        return { ok: false, error: 'Missing value for --note=' };
      }
      note = val;
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      return {
        ok: false,
        error: `Unsupported option "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
      };
    }
    if (!stage) {
      const normalized = token.trim().toLowerCase();
      if (!isValidStageVerb(normalized)) {
        return {
          ok: false,
          error: `Invalid stage "${token}". Expected one of: ${VALID_STAGE_VERBS.join(', ')}. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
        };
      }
      stage = normalized;
      i += 1;
      continue;
    }
    return {
      ok: false,
      error: `Unexpected extra argument "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
    };
  }

  if (!stage) {
    return {
      ok: false,
      error:
        'Missing <stage>. Expected one of: grill, plan, apply, verify, sync. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
    };
  }

  return {
    ok: true,
    stage,
    ...(note !== undefined ? { note } : {}),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (
    argv[0] === '--help' ||
    argv[0] === '-h' ||
    argv[0] === 'help' ||
    argv.includes('--help') ||
    argv.includes('-h')
  ) {
    process.stdout.write(`${SPECOVO_BOT_USAGE}\n`);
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

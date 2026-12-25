import {
  HERDR_INTEGRATION_TARGETS,
  parseHerdrIntegrationStatus,
} from '../../storage/binaries.js';
import {
  CODING_HARNESS_VALUES,
  type CodingHarness,
  type Config,
} from '../../storage/schemas.js';
import type { HostProbe } from '../host-probe.js';
import { CheckCollector, firstLine, type DiagnosticStatus } from './types.js';

const HARNESS_PRELOGIN_HINTS: Readonly<Record<CodingHarness, string>> = {
  claude: 'Install Claude Code and sign in ahead of time (`claude auth status` / `claude login`).',
  codex: 'Install OpenAI Codex CLI and sign in ahead of time (`codex login` or `OPENAI_API_KEY`).',
  agy: 'Install Antigravity (`agy`) CLI and ensure the host user is signed in ahead of time.',
  pi: 'Install `pi` coding agent and sign in ahead of time (`pi` -> `/login` or `specovo login`).',
};

export async function checkDevelopmentHarnesses(
  probe: HostProbe,
  globalConfig: Config | undefined,
  referencedHarnesses: ReadonlyMap<CodingHarness, ReadonlySet<string>>,
  out: CheckCollector,
): Promise<void> {
  if (!globalConfig) {
    out.add({
      id: 'agents.cli',
      category: 'agents',
      title: 'Development coding harnesses',
      status: 'skip',
      message: 'Skipped because config.jsonc is invalid or missing',
    });
    return;
  }

  const resolvedPaths = new Map<CodingHarness, string | undefined>();
  for (const harness of CODING_HARNESS_VALUES) {
    resolvedPaths.set(harness, await probe.resolveExecutable(harness));
  }
  const anyInstalled = [...resolvedPaths.values()].some((p) => p !== undefined);

  for (const harness of CODING_HARNESS_VALUES) {
    const resolved = resolvedPaths.get(harness);
    const sources = [...(referencedHarnesses.get(harness) ?? [])].sort();
    const isReferenced = sources.length > 0 || !anyInstalled;
    const preLoginHint = HARNESS_PRELOGIN_HINTS[harness];
    const status: DiagnosticStatus = resolved ? 'pass' : isReferenced ? 'fail' : 'skip';

    out.add({
      id: `agents.${harness}`,
      category: 'agents',
      title: `${harness} coding harness`,
      status,
      message: resolved
        ? `${harness} resolved at ${resolved}${sources.length > 0 ? ` (used by: ${sources.join(', ')})` : ''} — ensure pre-authenticated before tasks run`
        : isReferenced
          ? `\`${harness}\` is not on PATH and is required by: ${sources.join(', ') || 'development config'}`
          : `\`${harness}\` is not on PATH (optional; not referenced by active defaults)`,
      details: {
        harness,
        referencedBy: sources,
        preLoginHint,
        ...(resolved ? { path: resolved } : {}),
      },
      ...(resolved ? {} : isReferenced ? { hint: preLoginHint } : {}),
    });
  }
}

export async function checkHerdrIntegrations(
  probe: HostProbe,
  herdrPath: string | undefined,
  globalConfig: Config | undefined,
  referencedHarnesses: ReadonlyMap<CodingHarness, ReadonlySet<string>>,
  out: CheckCollector,
): Promise<void> {
  if (!herdrPath || !globalConfig) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'skip',
      message: !herdrPath
        ? 'Skipped because herdr is unavailable'
        : 'Skipped because config.jsonc is invalid or missing',
    });
    return;
  }

  const activeHarnesses = CODING_HARNESS_VALUES.filter(
    (h) => (referencedHarnesses.get(h)?.size ?? 0) > 0,
  );
  if (activeHarnesses.length === 0) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'skip',
      message: 'No active coding harnesses referenced in configuration',
    });
    return;
  }

  const statusRes = await probe.runCommand(herdrPath, ['integration', 'status']);
  if (statusRes.exitCode !== 0) {
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'warn',
      message: `Unable to query \`herdr integration status\`: ${firstLine(statusRes.stderr) || statusRes.spawnError || 'non-zero exit'}`,
      hint: `Run \`herdr integration status\` to verify session-restore hooks for ${activeHarnesses.map((h) => HERDR_INTEGRATION_TARGETS[h]).join(', ')}.`,
    });
    return;
  }

  const parsed = parseHerdrIntegrationStatus(statusRes.stdout);
  const missingTargets: string[] = [];
  const installedTargets: string[] = [];
  for (const harness of activeHarnesses) {
    const target = HERDR_INTEGRATION_TARGETS[harness];
    const state = parsed.get(target);
    if (state === 'not_installed' || state === 'outdated') {
      if (!missingTargets.includes(target)) {
        missingTargets.push(target);
      }
    } else {
      if (!installedTargets.includes(target)) {
        installedTargets.push(target);
      }
    }
  }

  if (missingTargets.length > 0) {
    const commands = missingTargets.map((t) => `herdr integration install ${t}`).join(' && ');
    out.add({
      id: 'agents.herdr_integrations',
      category: 'agents',
      title: 'Herdr session-restore integrations',
      status: 'warn',
      message: `Herdr session-restore hook not installed/up-to-date for: ${missingTargets.join(', ')}`,
      hint: `Run \`${commands}\` so Herdr can auto-restore interrupted Coder sessions into idle state across restarts and reboots.`,
      details: {
        missingTargets,
        installedTargets,
      },
    });
    return;
  }

  out.add({
    id: 'agents.herdr_integrations',
    category: 'agents',
    title: 'Herdr session-restore integrations',
    status: 'pass',
    message: `Herdr session-restore hooks ready for configured harness(es): ${installedTargets.join(', ')}`,
    details: {
      installedTargets,
    },
  });
}

import type { Models } from '@earendil-works/pi-ai';
import { resolveSpecovoHome } from '../storage/paths.js';
import type { CodingHarness, Config } from '../storage/schemas.js';
import { loadSpecovoDotEnv } from '../storage/secrets.js';
import { SpecovoStore } from '../storage/store.js';
import {
  checkDevelopmentHarnesses,
  checkHerdrIntegrations,
} from './doctor/agent-checks.js';
import {
  addHarnessReference,
  checkCuratedSkills,
  checkFeishuConfigAndSecret,
  checkGlobalConfig,
  checkHomeDirectory,
  checkPrivateSecretFile,
  checkProjects,
  checkSchemaFiles,
  checkWorkflowRoleModelAndSecret,
} from './doctor/config-checks.js';
import {
  checkBash,
  checkBwrap,
  checkGit,
  checkHerdr,
  checkLarkCli,
  checkNodeRuntime,
  classifyBwrapNamespaceFailure,
  isSupportedGitVersion,
  parseGitVersion,
  USER_NAMESPACE_SYSCTL_PATHS,
  type BwrapNamespaceFailureCause,
  type ParsedGitVersion,
} from './doctor/host-checks.js';
import {
  CheckCollector,
  summarizeChecks,
  type DiagnosticCategory,
  type DiagnosticCheck,
  type DiagnosticDetailValue,
  type DiagnosticStatus,
  type DoctorOptions,
  type DoctorReport,
  type DoctorSummary,
} from './doctor/types.js';
import { describeError } from './errors.js';
import { NodeHostProbe } from './host-probe.js';
import { createConfiguredModels } from './models-auth.js';

export {
  classifyBwrapNamespaceFailure,
  isSupportedGitVersion,
  parseGitVersion,
  summarizeChecks,
  USER_NAMESPACE_SYSCTL_PATHS,
  type BwrapNamespaceFailureCause,
  type DiagnosticCategory,
  type DiagnosticCheck,
  type DiagnosticDetailValue,
  type DiagnosticStatus,
  type DoctorOptions,
  type DoctorReport,
  type DoctorSummary,
  type ParsedGitVersion,
};

/**
 * `specovo doctor`: read-only host readiness diagnostics. Never writes to
 * `SPECOVO_HOME`, never contacts Feishu, and never prints secret values.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const baseEnv = options.env ?? process.env;
  const probe = options.probe ?? new NodeHostProbe({ env: baseEnv });
  const now = options.now ?? (() => new Date());
  const out = new CheckCollector();

  await checkNodeRuntime(probe, options, out);
  const gitPath = await checkGit(probe, out);
  await checkBash(probe, out);
  await checkBwrap(probe, options, out);
  const herdrPath = await checkHerdr(probe, out);
  await checkLarkCli(probe, out);

  let specovoHome: string;
  try {
    specovoHome = resolveSpecovoHome(options.homeDir, baseEnv);
  } catch (error) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: describeError(error),
    });
    const checks = out.checks;
    return {
      ok: false,
      specovoHome: options.homeDir ?? baseEnv.SPECOVO_HOME ?? '',
      generatedAt: now().toISOString(),
      summary: summarizeChecks(checks),
      checks,
    };
  }

  const homeUsable = await checkHomeDirectory(probe, specovoHome, out);
  let globalConfig: Config | undefined;
  const referencedHarnesses = new Map<CodingHarness, Set<string>>();

  if (homeUsable) {
    const store = new SpecovoStore({ homeDir: specovoHome, env: baseEnv });
    const effectiveEnv = loadSpecovoDotEnv(store.paths.dotEnvPath, baseEnv);

    await checkPrivateSecretFile(
      probe,
      store.paths.dotEnvPath,
      'secrets.dotenv',
      'Local secrets file (.env)',
      out,
    );
    await checkPrivateSecretFile(
      probe,
      store.paths.authPath,
      'secrets.auth',
      'OAuth credentials file (auth.json)',
      out,
    );

    checkFeishuConfigAndSecret(store, effectiveEnv, out);
    const globalResult = checkGlobalConfig(store, out);
    globalConfig = globalResult.config;
    checkSchemaFiles(store, out);
    checkCuratedSkills(store, out);

    let models: Models | undefined;
    if (globalConfig && globalResult.effective) {
      addHarnessReference(
        referencedHarnesses,
        globalResult.effective.development.coder.harness,
        'global:coder',
      );
      addHarnessReference(
        referencedHarnesses,
        globalResult.effective.development.reviewer.harness,
        'global:reviewer',
      );

      models = createConfiguredModels({
        store,
        env: effectiveEnv,
        ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
      });

      await checkWorkflowRoleModelAndSecret({
        models,
        roleLabel: 'Orchestrator',
        modelCheckId: 'config.orchestrator.model',
        secretCheckId: 'secrets.orchestrator',
        roleConfig: globalResult.effective.workflow.orchestrator,
        effectiveEnv,
        out,
      });
      await checkWorkflowRoleModelAndSecret({
        models,
        roleLabel: 'Subagent',
        modelCheckId: 'config.subagent.model',
        secretCheckId: 'secrets.subagent',
        roleConfig: globalResult.effective.workflow.subagent,
        effectiveEnv,
        out,
      });
    }

    await checkProjects(
      probe,
      store,
      globalConfig,
      models,
      gitPath,
      effectiveEnv,
      referencedHarnesses,
      out,
    );
  } else {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'skip',
      message: 'Skipped because SPECOVO_HOME is unavailable',
    });
  }

  await checkDevelopmentHarnesses(probe, globalConfig, referencedHarnesses, out);
  await checkHerdrIntegrations(probe, herdrPath, globalConfig, referencedHarnesses, out);

  const checks = out.checks;
  const summary = summarizeChecks(checks);
  return {
    ok: summary.fail === 0,
    specovoHome,
    generatedAt: now().toISOString(),
    summary,
    checks,
  };
}

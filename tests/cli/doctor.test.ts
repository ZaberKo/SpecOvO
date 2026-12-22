import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveOrchestratorRuntimeOptions } from '../../src/agents/orchestrator.js';
import {
  classifyBwrapNamespaceFailure,
  runDoctor,
  USER_NAMESPACE_SYSCTL_PATHS,
  type DiagnosticCheck,
  type DoctorReport,
} from '../../src/cli/doctor.js';
import { runInit } from '../../src/cli/init.js';
import {
  createConfiguredModels,
  syncConfiguredOrchestratorModels,
} from '../../src/cli/models-auth.js';
import { assessNodeRuntime } from '../../src/cli/node-runtime.js';
import { runSpecovoCli } from '../../src/cli/run-cli.js';
import { resolveFeishuWebOrigin } from '../../src/feishu/types.js';
import {
  APP_SECRET_ENV,
  buildProjectConfig,
  buildTaskState,
  DEFAULT_FAKE_BINARIES,
  FAKE_SECRET_VALUE,
  FakeHostProbe,
  initGitRepo,
  MemoryStream,
  PROJECT_ID,
  seedHealthyHome,
} from './helpers.js';

function check(report: DoctorReport, id: string): DiagnosticCheck {
  const found = report.checks.find((c) => c.id === id);
  if (!found) {
    throw new Error(`Missing check ${id}; got ${report.checks.map((c) => c.id).join(', ')}`);
  }
  return found;
}

describe('specovo doctor', () => {
  it('reports a fully healthy host and SPECOVO_HOME without leaking secret values', async () => {
    const seeded = seedHealthyHome('doctor-healthy', {
      tasks: [buildTaskState({ slug: 'fix-export', stage: 'coding', coder: 'cc-opus' })],
    });
    const probe = new FakeHostProbe();
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe });

    const failures = report.checks.filter((c) => c.status === 'fail' || c.status === 'warn');
    expect(failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);
    for (const id of [
      'runtime.node',
      'binary.git',
      'binary.bwrap',
      'sandbox.userns',
      'binary.herdr',
      'binary.lark-cli',
      'home.directory',
      'config.global',
      'config.schemas',
      'config.skills',
      'secrets.orchestrator',
      `config.project.${PROJECT_ID}`,
      `secrets.feishu.${PROJECT_ID}`,
      `repo.${PROJECT_ID}`,
      `config.tasks.${PROJECT_ID}`,
      'config.isolation',
      'agents.claude',
      'agents.codex',
    ]) {
      expect(check(report, id).status).toBe('pass');
    }
    expect(check(report, 'agents.claude').details?.presets).toEqual(['cc', 'cc-opus']);
    expect(check(report, `config.tasks.${PROJECT_ID}`).message).toContain('1 task state file(s) valid');
    const skillsCheck = check(report, 'config.skills');
    expect(skillsCheck.message).toContain('13 bundled platform skills (6 workflow + 7 cli)');
    expect(skillsCheck.details?.workflowSkills).toEqual([
      'workflow/spec-bootstrap',
      'workflow/spec-grill',
      'workflow/spec-plan',
      'workflow/spec-apply',
      'workflow/spec-verify',
      'workflow/spec-sync',
    ]);
    expect(skillsCheck.details?.cliSkills).toEqual([
      'cli/live-verify',
      'cli/create-verification-skill',
      'cli/maintain-verification-skill',
      'cli/blast-radius',
      'cli/benchmark-checklist',
      'cli/tdd',
      'cli/fix-root-causes-and-clean',
    ]);
    expect(Array.isArray(skillsCheck.details?.extractedOfficialSkills)).toBe(true);

    // The real git binary verified the configured baseBranch in the fixture repository.
    expect(
      probe.commands.some(
        (cmd) => cmd.binary === '/usr/bin/git' && cmd.args.includes('refs/heads/develop'),
      ),
    ).toBe(true);
    // The user-namespace probe runs bwrap with fixed arguments and no shell.
    expect(probe.commands).toContainEqual({
      binary: '/usr/bin/bwrap',
      args: ['--unshare-user', '--ro-bind', '/', '/', '--dev', '/dev', '--', '/usr/bin/true'],
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(FAKE_SECRET_VALUE);
    expect(serialized).not.toContain('orchestrator-key-never-printed');
  });

  it('flags invalid project.jsonc syntax and schema-invalid task files', async () => {
    const seeded = seedHealthyHome('doctor-invalid');
    const projectPath = seeded.store.paths.projectConfigPath(PROJECT_ID);
    fs.writeFileSync(projectPath, '{\n  // broken\n  "id": "proj-alpha",\n  "repoPath": \n}\n');
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });

    const projectCheck = check(report, `config.project.${PROJECT_ID}`);
    expect(projectCheck.status).toBe('fail');
    expect(projectCheck.message).toContain('Invalid JSONC syntax');
    expect(report.ok).toBe(false);

    // Repair the project and corrupt one task file against the TypeBox schema instead.
    seeded.store.writeProjectConfig(buildProjectConfig(seeded.repo));
    fs.mkdirSync(seeded.store.paths.stateDir(PROJECT_ID), { recursive: true });
    fs.writeFileSync(
      seeded.store.paths.taskStatePath(PROJECT_ID, 'bad-task'),
      JSON.stringify({ slug: 'bad-task', projectId: PROJECT_ID, stage: 'not-a-stage' }),
    );
    const second = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    expect(check(second, `config.project.${PROJECT_ID}`).status).toBe('pass');
    const tasksCheck = check(second, `config.tasks.${PROJECT_ID}`);
    expect(tasksCheck.status).toBe('fail');
    expect(tasksCheck.message).toContain('bad-task.jsonc');
    expect(tasksCheck.message).toContain('TaskState schema validation failed');
    expect(tasksCheck.message).toContain('/threadId');
  });

  it('fails on an invalid config.jsonc and skips CLI preset checks', async () => {
    const seeded = seedHealthyHome('doctor-bad-global');
    fs.writeFileSync(
      seeded.store.paths.configPath,
      JSON.stringify({ globalAdmins: [], orchestrator: { provider: 'x', model: 'y' }, agents: { cc: { cli: 'vim' } } }),
    );
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const globalCheck = check(report, 'config.global');
    expect(globalCheck.status).toBe('fail');
    expect(globalCheck.message).toContain('GlobalConfig schema validation failed');
    expect(globalCheck.message).toContain('/agents/cc/cli');
    expect(check(report, 'agents.cli').status).toBe('skip');
  });

  it('reports a missing Feishu appSecret environment variable by name only', async () => {
    const seeded = seedHealthyHome('doctor-secret');
    const env = { ...seeded.env };
    delete env[APP_SECRET_ENV];
    const report = await runDoctor({ homeDir: seeded.home, env, probe: new FakeHostProbe() });
    const secretCheck = check(report, `secrets.feishu.${PROJECT_ID}`);
    expect(secretCheck.status).toBe('fail');
    expect(secretCheck.message).toContain(APP_SECRET_ENV);
    expect(secretCheck.hint).toContain('never store appSecret');
    expect(report.ok).toBe(false);

    const blank = await runDoctor({
      homeDir: seeded.home,
      env: { ...seeded.env, [APP_SECRET_ENV]: '   ' },
      probe: new FakeHostProbe(),
    });
    expect(check(blank, `secrets.feishu.${PROJECT_ID}`).status).toBe('fail');
  });

  it('reports missing git, missing herdr, and missing registered coding CLI binaries', async () => {
    const seeded = seedHealthyHome('doctor-binaries');
    const { codex: _codex, git: _git, herdr: _herdr, ...remaining } = DEFAULT_FAKE_BINARIES;
    const report = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({ binaries: remaining }),
    });
    expect(check(report, 'binary.git').status).toBe('fail');
    expect(check(report, 'binary.herdr').status).toBe('fail');
    expect(check(report, 'binary.herdr').hint).toContain('herdr.dev/install.sh');
    expect(check(report, `repo.${PROJECT_ID}`).status).toBe('skip');
    const codexCheck = check(report, 'agents.codex');
    expect(codexCheck.status).toBe('fail');
    expect(codexCheck.message).toContain('presets: codex');
    expect(check(report, 'agents.claude').status).toBe('pass');
    expect(report.ok).toBe(false);
  });

  it('distinguishes host max_user_namespaces from container seccomp bwrap failures', async () => {
    const seeded = seedHealthyHome('doctor-bwrap');
    const blockedProbe = {
      exitCode: 1,
      stdout: '',
      stderr: 'bwrap: Creating new namespace failed: Function not implemented\n',
    };

    const hostDisabled = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({
        sysctl: { [USER_NAMESPACE_SYSCTL_PATHS.maxUserNamespaces]: '0\n' },
        bwrapProbe: { exitCode: 1, stdout: '', stderr: 'bwrap: No permissions to creating new namespace' },
      }),
    });
    const hostCheck = check(hostDisabled, 'sandbox.userns');
    expect(hostCheck.status).toBe('fail');
    expect(hostCheck.details?.cause).toBe('host_max_user_namespaces_zero');
    expect(hostCheck.hint).toContain('max_user_namespaces');

    const container = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({
        sysctl: { [USER_NAMESPACE_SYSCTL_PATHS.maxUserNamespaces]: '63000\n' },
        bwrapProbe: blockedProbe,
      }),
    });
    const containerCheck = check(container, 'sandbox.userns');
    expect(containerCheck.details?.cause).toBe('container_seccomp_blocked');
    expect(containerCheck.message).toContain('container seccomp');

    const missing = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({ bwrapInstalled: false }),
    });
    expect(check(missing, 'binary.bwrap').status).toBe('fail');
    expect(check(missing, 'sandbox.userns').status).toBe('skip');

    expect(
      classifyBwrapNamespaceFailure({ unprivilegedUsernsClone: 0, stderr: blockedProbe.stderr, exitCode: 1 }),
    ).toBe('host_unprivileged_userns_clone_disabled');
    expect(
      classifyBwrapNamespaceFailure({ apparmorRestrictUserns: 1, stderr: 'bwrap: setting up uid map: Permission denied', exitCode: 1 }),
    ).toBe('host_apparmor_userns_restricted');
    expect(classifyBwrapNamespaceFailure({ stderr: 'bwrap: something else', exitCode: 1 })).toBe('unknown');
  });

  it('never executes the lark-cli npm shim and fails when the native binary is absent', async () => {
    const seeded = seedHealthyHome('doctor-lark');
    const shimOnly = new FakeHostProbe({
      larkNativeInstalled: false,
      binaries: { ...DEFAULT_FAKE_BINARIES, 'lark-cli': '/repo/node_modules/.bin/lark-cli' },
      realPaths: { '/repo/node_modules/.bin/lark-cli': '/repo/node_modules/@larksuite/cli/scripts/run.js' },
    });
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: shimOnly });
    const larkCheck = check(report, 'binary.lark-cli');
    expect(larkCheck.status).toBe('fail');
    expect(larkCheck.message).toContain('native binary');
    expect(shimOnly.commands.some((cmd) => cmd.binary.includes('lark-cli'))).toBe(false);

    const globalInstall = new FakeHostProbe({
      larkPackageDir: null,
      binaries: { ...DEFAULT_FAKE_BINARIES, 'lark-cli': '/usr/local/bin/lark-cli' },
    });
    const second = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: globalInstall });
    expect(check(second, 'binary.lark-cli').status).toBe('pass');
  });

  it('enforces the Node.js 26 production floor with an explicit Node 24 development fallback', async () => {
    const seeded = seedHealthyHome('doctor-node');
    const strict = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({ nodeVersion: '24.14.0' }),
    });
    expect(check(strict, 'runtime.node').status).toBe('fail');
    expect(check(strict, 'runtime.node').message).toContain('--allow-node24');
    expect(strict.ok).toBe(false);

    const tolerated = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({ nodeVersion: '24.14.0' }),
      allowNode24: true,
    });
    expect(check(tolerated, 'runtime.node').status).toBe('warn');
    expect(tolerated.ok).toBe(true);

    expect(assessNodeRuntime('26.0.0').verdict).toBe('supported');
    expect(assessNodeRuntime('v27.2.1').verdict).toBe('supported');
    expect(assessNodeRuntime('25.9.0', { allowNode24: true }).verdict).toBe('dev_fallback');
    expect(assessNodeRuntime('22.11.0', { allowNode24: true }).verdict).toBe('unsupported');
    expect(assessNodeRuntime('garbage').verdict).toBe('unsupported');
  });

  it('verifies baseBranch existence and cross-project repository/Bot isolation', async () => {
    const seeded = seedHealthyHome('doctor-isolation');
    seeded.store.writeProjectConfig(buildProjectConfig(seeded.repo, { baseBranch: 'release/2026' }));
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const repoCheck = check(report, `repo.${PROJECT_ID}`);
    expect(repoCheck.status).toBe('fail');
    expect(repoCheck.message).toContain('release/2026');

    seeded.store.writeProjectConfig(buildProjectConfig(seeded.repo));
    const nestedRepo = path.join(seeded.repo, 'packages', 'nested');
    initGitRepo(nestedRepo);
    seeded.store.writeProjectConfig(
      buildProjectConfig(nestedRepo, { id: 'proj-beta', appId: 'cli_alpha_app', chatId: 'oc_beta_group' }),
    );
    const second = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const isolation = check(second, 'config.isolation');
    expect(isolation.status).toBe('fail');
    expect(isolation.message).toContain('repoPath of "proj-alpha" and "proj-beta" overlap');
    expect(isolation.message).toContain('share Feishu appId');
  });

  it('fails when SPECOVO_HOME is missing or group-writable', async () => {
    const seeded = seedHealthyHome('doctor-home');
    const missing = await runDoctor({
      homeDir: path.join(seeded.root, 'does-not-exist'),
      env: seeded.env,
      probe: new FakeHostProbe(),
    });
    expect(check(missing, 'home.directory').status).toBe('fail');
    expect(check(missing, 'config.global').status).toBe('skip');

    fs.chmodSync(seeded.home, 0o775);
    const loose = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    expect(check(loose, 'home.directory').status).toBe('fail');
    expect(check(loose, 'home.directory').message).toContain('group/world writable');
    fs.chmodSync(seeded.home, 0o700);
  });

  it('exposes doctor through runSpecovoCli with JSON output and exit codes', async () => {
    const seeded = seedHealthyHome('doctor-cli');
    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const healthyExit = await runSpecovoCli(['doctor', '--home', seeded.home, '--json'], {
      env: seeded.env,
      probe: new FakeHostProbe(),
      stdout,
      stderr,
    });
    expect(healthyExit).toBe(0);
    const parsed = JSON.parse(stdout.text) as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.specovoHome).toBe(seeded.home);

    const human = new MemoryStream();
    const failingExit = await runSpecovoCli(['doctor', '--home', seeded.home], {
      env: seeded.env,
      probe: new FakeHostProbe({ nodeVersion: '24.14.0' }),
      stdout: human,
      stderr,
    });
    expect(failingExit).toBe(1);
    expect(human.text).toContain('[FAIL] Node.js runtime');
    expect(human.text).toContain('Not ready');

    const usage = new MemoryStream();
    expect(await runSpecovoCli(['doctor', '--bogus'], { stdout: usage, stderr: usage })).toBe(2);
    expect(usage.text).toContain('Usage: specovo');
    expect(await runSpecovoCli(['status', '--allow-node24'], { stdout: usage, stderr: usage })).toBe(2);
  });

  it('bridges custom orchestrator.apiKeyEnvVar and local ~/.pi/agent/auth.json into pi-ai Models and doctor', async () => {
    const seeded = seedHealthyHome('doctor-models-auth');
    seeded.store.writeGlobalConfig({
      ...seeded.store.readGlobalConfig(),
      orchestrator: {
        provider: 'google',
        model: 'gemini-2.5-pro',
        apiKeyEnvVar: 'SPECOVO_CUSTOM_GEMINI_KEY',
        maxReworkRounds: 3,
      },
    });
    const customEnv: NodeJS.ProcessEnv = {
      ...seeded.env,
      SPECOVO_CUSTOM_GEMINI_KEY: 'custom-gemini-secret-never-logged',
    };
    delete customEnv.GEMINI_API_KEY;
    delete customEnv.GOOGLE_API_KEY;

    const models = createConfiguredModels({
      store: seeded.store,
      env: customEnv,
      piAuthPath: null,
    });
    const resolvedAuth = await models.getAuth('google');
    expect(resolvedAuth?.auth.apiKey).toBe('custom-gemini-secret-never-logged');

    const reportWithCustomEnv = await runDoctor({
      homeDir: seeded.home,
      env: customEnv,
      probe: new FakeHostProbe(),
      piAuthPath: null,
    });
    expect(check(reportWithCustomEnv, 'secrets.orchestrator').status).toBe('pass');
    expect(JSON.stringify(reportWithCustomEnv)).not.toContain('custom-gemini-secret-never-logged');

    // Also verify fallback to ~/.pi/agent/auth.json when orchestrator.apiKeyEnvVar is omitted.
    const piAuthPath = path.join(seeded.root, 'pi-auth.json');
    fs.writeFileSync(
      piAuthPath,
      JSON.stringify({
        anthropic: {
          type: 'api_key',
          key: 'pi-stored-anthropic-key-never-logged',
        },
      }),
      { mode: 0o600 },
    );
    seeded.store.writeGlobalConfig({
      globalAdmins: ['ou_admin_1'],
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        maxReworkRounds: 3,
      },
      agents: seeded.store.readGlobalConfig().agents,
    });
    const envWithoutProviderKeys: NodeJS.ProcessEnv = {
      PATH: seeded.env.PATH,
      HOME: seeded.root,
      [APP_SECRET_ENV]: FAKE_SECRET_VALUE,
    };

    const piModels = createConfiguredModels({
      store: seeded.store,
      env: envWithoutProviderKeys,
      piAuthPath,
    });
    const piResolved = await piModels.getAuth('anthropic');
    expect(piResolved?.auth.apiKey).toBe('pi-stored-anthropic-key-never-logged');

    const piDoctorReport = await runDoctor({
      homeDir: seeded.home,
      env: envWithoutProviderKeys,
      probe: new FakeHostProbe(),
      piAuthPath,
    });
    expect(check(piDoctorReport, 'secrets.orchestrator').status).toBe('pass');
    expect(JSON.stringify(piDoctorReport)).not.toContain('pi-stored-anthropic-key-never-logged');
  });

  it('wires orchestrator.baseUrl (built-in proxy & custom OpenAI-compatible), thinkingLevel, parameters, and doctor model/envVars/unused-CLI checks', async () => {
    const seeded = seedHealthyHome('doctor-baseurl-and-init');

    // 1. Built-in provider proxy override (`anthropic` + custom `baseUrl` + gateway alias model)
    seeded.store.writeGlobalConfig({
      ...seeded.store.readGlobalConfig(),
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-proxy-alias',
        apiKeyEnvVar: 'ANTHROPIC_API_KEY',
        baseUrl: 'https://proxy.example.com/',
        thinkingLevel: 'high',
        maxReworkRounds: 3,
        parameters: {
          timeoutMs: 45_000,
          maxRetries: 2,
          cacheRetention: 'long',
          maxTurns: 40,
        },
      },
      agents: {
        cc: {
          cli: 'claude',
          model: 'claude-sonnet-4-6',
          args: [],
          envVars: ['SPECOVO_REQUIRED_CLI_VAR'],
        },
        codex: { cli: 'codex', args: [] },
        agy: { cli: 'agy', args: [] },
      },
    });

    const models = createConfiguredModels({
      store: seeded.store,
      env: seeded.env,
      piAuthPath: null,
    });
    const proxyProvider = models.getProvider('anthropic');
    expect(proxyProvider?.baseUrl).toBe('https://proxy.example.com');
    const aliasedModel = models.getModel('anthropic', 'claude-sonnet-proxy-alias');
    expect(aliasedModel?.baseUrl).toBe('https://proxy.example.com');
    expect(aliasedModel?.api).toBe('anthropic-messages');

    // Verify runtime options mapping for `thinkingLevel` & `parameters`
    const runtimeOpts = resolveOrchestratorRuntimeOptions(
      seeded.store.readGlobalConfig().orchestrator,
    );
    expect(runtimeOpts.thinkingLevel).toBe('high');
    expect(runtimeOpts.maxTurns).toBe(40);
    expect(runtimeOpts.harnessSettings?.stream).toEqual({
      timeoutMs: 45_000,
      maxRetries: 2,
      cacheRetention: 'long',
    });

    // 2. Custom OpenAI-compatible provider (e.g., local keyless Ollama) + clean hot-reload restoration
    syncConfiguredOrchestratorModels(models, {
      ...seeded.store.readGlobalConfig(),
      orchestrator: {
        provider: 'ollama',
        model: 'qwen3-coder:32b',
        baseUrl: 'http://127.0.0.1:11434/v1',
        parameters: { contextWindow: 65_536, maxTokens: 8_192 },
      },
    });
    expect(models.getProvider('anthropic')?.baseUrl).toBe('https://api.anthropic.com');
    const ollamaModel = models.getModel('ollama', 'qwen3-coder:32b');
    expect(ollamaModel?.api).toBe('openai-completions');
    expect(ollamaModel?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(ollamaModel?.contextWindow).toBe(65_536);
    const ollamaAuth = await models.getAuth('ollama');
    expect(ollamaAuth?.source).toBe('keyless');

    // 3. Doctor distinguishes referenced vs unused missing CLIs, validates preset `envVars`, and fails unknown models
    const { codex: _omitCodex, agy: _omitAgy, ...onlyClaudeBinaries } = DEFAULT_FAKE_BINARIES;
    const probeOnlyClaude = new FakeHostProbe({
      binaries: onlyClaudeBinaries,
    });
    const project = seeded.store.readProjectConfig(PROJECT_ID);
    seeded.store.writeProjectConfig({
      ...project,
      defaults: { coder: 'cc', reviewer: 'cc' },
    });

    const missingEnvReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: probeOnlyClaude,
      piAuthPath: null,
    });
    expect(check(missingEnvReport, 'config.orchestrator.model').status).toBe('pass');
    expect(check(missingEnvReport, 'agents.claude').status).toBe('pass');
    expect(check(missingEnvReport, 'agents.codex').status).toBe('warn');
    expect(check(missingEnvReport, 'agents.agy').status).toBe('warn');
    expect(check(missingEnvReport, 'secrets.agent.cc').status).toBe('fail');
    expect(missingEnvReport.ok).toBe(false);

    const healthyOnlyClaudeReport = await runDoctor({
      homeDir: seeded.home,
      env: { ...seeded.env, SPECOVO_REQUIRED_CLI_VAR: 'enabled' },
      probe: probeOnlyClaude,
      piAuthPath: null,
    });
    expect(check(healthyOnlyClaudeReport, 'secrets.agent.cc').status).toBe('pass');
    expect(healthyOnlyClaudeReport.ok).toBe(true);

    // Unknown model without baseUrl fails doctor immediately
    seeded.store.writeGlobalConfig({
      ...seeded.store.readGlobalConfig(),
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-does-not-exist',
        apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      },
    });
    const badModelReport = await runDoctor({
      homeDir: seeded.home,
      env: { ...seeded.env, SPECOVO_REQUIRED_CLI_VAR: 'enabled' },
      probe: probeOnlyClaude,
      piAuthPath: null,
    });
    expect(check(badModelReport, 'config.orchestrator.model').status).toBe('fail');
    expect(badModelReport.ok).toBe(false);
  });

  it('supports idempotent specovo init (home + optional project scaffold) and resolves Feishu/Lark web origins', async () => {
    const seeded = seedHealthyHome('doctor-init-parent');
    const freshHome = path.join(seeded.root, 'fresh-init-home');
    const out1 = new MemoryStream();
    const err1 = new MemoryStream();
    const code1 = await runSpecovoCli(
      [
        'init',
        '--home',
        freshHome,
        '--project',
        'demo-app',
        '--repo',
        '/srv/repos/demo-app',
        '--domain',
        'lark',
        '--json',
      ],
      { stdout: out1, stderr: err1 },
    );
    expect(code1).toBe(0);
    const first = JSON.parse(out1.text) as Awaited<ReturnType<typeof runInit>>;
    expect(first.configCreated).toBe(true);
    expect(first.projectCreated).toBe(true);
    expect(first.projectAppSecretEnvVar).toBe('SPECOVO_FEISHU_APP_SECRET_DEMO_APP');
    expect(fs.existsSync(first.configPath)).toBe(true);
    expect(fs.existsSync(first.projectPath!)).toBe(true);

    // Re-running init preserves existing config.jsonc and project.jsonc
    const second = await runInit({ homeDir: freshHome, projectId: 'demo-app' });
    expect(second.configCreated).toBe(false);
    expect(second.projectCreated).toBe(false);

    // Verify Feishu vs Lark vs custom enterprise domain web origin resolution
    expect(resolveFeishuWebOrigin({ domain: 'feishu' })).toBe('https://feishu.cn');
    expect(resolveFeishuWebOrigin({ domain: 'lark' })).toBe('https://larksuite.com');
    expect(
      resolveFeishuWebOrigin({ domain: 'feishu', feishuDomain: 'acme.feishu.cn' }),
    ).toBe('https://acme.feishu.cn');
    expect(
      resolveFeishuWebOrigin({ domain: 'lark', feishuDomain: 'https://corp.larksuite.com/' }),
    ).toBe('https://corp.larksuite.com');
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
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
import { runLogin, type LoginReport } from '../../src/cli/login.js';
import {
  createConfiguredModels,
  syncConfiguredWorkflowModels,
} from '../../src/cli/models-auth.js';
import { assessNodeRuntime } from '../../src/cli/node-runtime.js';
import { runSpecovoCli } from '../../src/cli/run-cli.js';
import { type SetupReport } from '../../src/cli/setup.js';
import { resolveFeishuWebOrigin } from '../../src/feishu/types.js';
import { SpecovoStore } from '../../src/storage/store.js';
import {
  APP_SECRET_ENV,
  buildProjectConfig,
  buildTaskState,
  DEFAULT_FAKE_BINARIES,
  FAKE_SECRET_VALUE,
  FakeHostProbe,
  initGitRepo,
  makeTempRoot,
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

describe('specovo doctor, postinstall, setup, login, and init', () => {
  it('reports a fully healthy host and SPECOVO_HOME (orchestrator + subagent + 4 harnesses + 3 skill namespaces) without leaking secrets', async () => {
    const seeded = seedHealthyHome('doctor-healthy', {
      tasks: [
        buildTaskState({
          slug: 'fix-export',
          stage: 'coding',
          coder: { harness: 'pi', model: 'openai-codex/gpt-5', thinkingLevel: 'high' },
        }),
      ],
    });
    seeded.store.upsertDotEnv({ EXTRA_DOTENV_SECRET: 'dotenv-secret-never-printed' });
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
      'secrets.dotenv',
      'config.feishu',
      'secrets.feishu',
      'config.global',
      'config.schemas',
      'config.skills',
      'config.orchestrator.model',
      'secrets.orchestrator',
      'config.subagent.model',
      'secrets.subagent',
      `config.project.${PROJECT_ID}`,
      `repo.${PROJECT_ID}`,
      `config.tasks.${PROJECT_ID}`,
      'config.isolation',
      'agents.claude',
      'agents.codex',
      'agents.agy',
      'agents.pi',
    ]) {
      expect(check(report, id).status).toBe('pass');
    }

    expect(check(report, `config.tasks.${PROJECT_ID}`).message).toContain('1 task state file(s) valid');
    const skillsCheck = check(report, 'config.skills');
    expect(skillsCheck.message).toContain(
      '14 bundled platform skills (6 workflow + 1 subagent + 7 development)',
    );
    expect(skillsCheck.details?.workflowSkills).toEqual([
      'workflow/spec-bootstrap',
      'workflow/spec-grill',
      'workflow/spec-plan',
      'workflow/spec-apply',
      'workflow/spec-verify',
      'workflow/spec-sync',
    ]);
    expect(skillsCheck.details?.subagentSkills).toEqual(['subagent/coding-harnesses']);
    expect(skillsCheck.details?.developmentSkills).toEqual([
      'development/live-verify',
      'development/create-verification-skill',
      'development/maintain-verification-skill',
      'development/blast-radius',
      'development/benchmark-checklist',
      'development/tdd',
      'development/fix-root-causes-and-clean',
    ]);
    expect(skillsCheck.details?.harnessReferences).toEqual([
      'subagent/coding-harnesses/references/claude.md',
      'subagent/coding-harnesses/references/codex.md',
      'subagent/coding-harnesses/references/agy.md',
      'subagent/coding-harnesses/references/pi.md',
    ]);

    expect(
      probe.commands.some(
        (cmd) => cmd.binary === '/usr/bin/git' && cmd.args.includes('refs/heads/develop'),
      ),
    ).toBe(true);
    expect(probe.commands).toContainEqual({
      binary: '/usr/bin/bwrap',
      args: ['--unshare-user', '--ro-bind', '/', '/', '--dev', '/dev', '--', '/usr/bin/true'],
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(FAKE_SECRET_VALUE);
    expect(serialized).not.toContain('orchestrator-key-never-printed');
    expect(serialized).not.toContain('dotenv-secret-never-printed');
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

  it('fails on invalid config.jsonc (unknown harness or legacy maxReworkRounds) and skips harness checks', async () => {
    const seeded = seedHealthyHome('doctor-bad-global');
    fs.writeFileSync(
      seeded.store.paths.configPath,
      JSON.stringify({
        workflow: { orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6', maxReworkRounds: 3 } },
        development: { coder: { harness: 'vim' } },
      }),
    );
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const globalCheck = check(report, 'config.global');
    expect(globalCheck.status).toBe('fail');
    expect(globalCheck.message).toContain('Config schema validation failed');
    expect(check(report, 'agents.cli').status).toBe('skip');
  });

  it('validates global feishu.jsonc appSecret via process.env / 0600 .env and flags unsafe .env permissions', async () => {
    const seeded = seedHealthyHome('doctor-secret');
    const envWithoutSecret = { ...seeded.env };
    delete envWithoutSecret[APP_SECRET_ENV];

    const missingReport = await runDoctor({
      homeDir: seeded.home,
      env: envWithoutSecret,
      probe: new FakeHostProbe(),
    });
    const secretCheck = check(missingReport, 'secrets.feishu');
    expect(secretCheck.status).toBe('fail');
    expect(secretCheck.message).toContain(APP_SECRET_ENV);
    expect(secretCheck.hint).toContain('never store raw appSecret');
    expect(missingReport.ok).toBe(false);

    // Persisting FEISHU_APP_SECRET into 0600 ~/.specovo/.env satisfies doctor even when absent from process.env!
    seeded.store.upsertDotEnv({ [APP_SECRET_ENV]: 'saved-in-dotenv-secret' });
    const dotEnvReport = await runDoctor({
      homeDir: seeded.home,
      env: envWithoutSecret,
      probe: new FakeHostProbe(),
    });
    expect(check(dotEnvReport, 'secrets.dotenv').status).toBe('pass');
    expect(check(dotEnvReport, 'secrets.feishu').status).toBe('pass');
    expect(JSON.stringify(dotEnvReport)).not.toContain('saved-in-dotenv-secret');

    // Loosening .env permissions to 0644 fails `secrets.dotenv` immediately!
    fs.chmodSync(seeded.store.paths.dotEnvPath, 0o644);
    const looseDotEnvReport = await runDoctor({
      homeDir: seeded.home,
      env: envWithoutSecret,
      probe: new FakeHostProbe(),
    });
    expect(check(looseDotEnvReport, 'secrets.dotenv').status).toBe('fail');
    fs.chmodSync(seeded.store.paths.dotEnvPath, 0o600);
  });

  it('reports missing git, missing herdr, and missing referenced coding harnesses while skipping unreferenced ones', async () => {
    const seeded = seedHealthyHome('doctor-binaries');
    const { codex: _codex, agy: _agy, pi: _pi, git: _git, herdr: _herdr, ...remaining } = DEFAULT_FAKE_BINARIES;
    const report = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe({ binaries: remaining }),
    });
    expect(check(report, 'binary.git').status).toBe('fail');
    expect(check(report, 'binary.herdr').status).toBe('fail');
    expect(check(report, 'binary.herdr').hint).toContain('herdr.dev');
    expect(check(report, `repo.${PROJECT_ID}`).status).toBe('skip');
    // `codex` is referenced by global reviewer -> fail; `agy` & `pi` are unreferenced -> skip; `claude` is installed -> pass!
    const codexCheck = check(report, 'agents.codex');
    expect(codexCheck.status).toBe('fail');
    expect(codexCheck.hint).toContain('codex login');
    expect(check(report, 'agents.claude').status).toBe('pass');
    expect(check(report, 'agents.agy').status).toBe('skip');
    expect(check(report, 'agents.pi').status).toBe('skip');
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

  it('verifies baseBranch existence and cross-project repository/group chatId isolation', async () => {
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
      buildProjectConfig(nestedRepo, { id: 'proj-beta', chatId: 'oc_alpha_group' }),
    );
    const second = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const isolation = check(second, 'config.isolation');
    expect(isolation.status).toBe('fail');
    expect(isolation.message).toContain('repoPath of "proj-alpha" and "proj-beta" overlap');
    expect(isolation.message).toContain('share Feishu chatId oc_alpha_group');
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

  it('bridges apiKeyEnvVar (.env & process.env), 0600 ~/.specovo/auth.json (specovo login), and ~/.pi/agent/auth.json across orchestrator & subagent', async () => {
    const seeded = seedHealthyHome('doctor-models-auth');
    seeded.store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: 'google',
          model: 'gemini-2.5-pro',
          apiKeyEnvVar: 'SPECOVO_CUSTOM_GEMINI_KEY',
        },
        subagent: {
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
        },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    });
    seeded.store.upsertDotEnv({
      SPECOVO_CUSTOM_GEMINI_KEY: 'custom-gemini-secret-in-dotenv',
    });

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

    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: seeded.env.PATH,
      HOME: seeded.root,
      [APP_SECRET_ENV]: FAKE_SECRET_VALUE,
    };

    const models = createConfiguredModels({
      store: seeded.store,
      env: cleanEnv,
      piAuthPath,
    });
    expect((await models.getAuth('google'))?.auth.apiKey).toBe('custom-gemini-secret-in-dotenv');
    expect((await models.getAuth('anthropic'))?.auth.apiKey).toBe('pi-stored-anthropic-key-never-logged');

    const report = await runDoctor({
      homeDir: seeded.home,
      env: cleanEnv,
      probe: new FakeHostProbe(),
      piAuthPath,
    });
    expect(check(report, 'secrets.orchestrator').status).toBe('pass');
    expect(check(report, 'secrets.subagent').status).toBe('pass');
    expect(JSON.stringify(report)).not.toContain('custom-gemini-secret-in-dotenv');
    expect(JSON.stringify(report)).not.toContain('pi-stored-anthropic-key-never-logged');

    // `specovo login` writes primary 0600 ~/.specovo/auth.json which takes precedence over ~/.pi/agent/auth.json!
    const customLoginModels = createModels({
      credentials: new (await import('../../src/cli/models-auth.js')).SpecovoCredentialStore({
        store: seeded.store,
        env: cleanEnv,
        piAuthPath,
      }),
    });
    customLoginModels.setProvider({
      id: 'anthropic',
      name: 'Anthropic',
      auth: {
        oauth: {
          name: 'Claude Pro/Max',
          login: async (interaction) => {
            const code = await interaction.prompt({ type: 'manual_code', message: 'Paste OAuth code' });
            return {
              type: 'oauth',
              access: `oauth-access-${code}`,
              refresh: `oauth-refresh-${code}`,
              expires: Date.now() + 3_600_000,
            };
          },
          refresh: async (cred) => cred,
          toAuth: async (cred) => ({ apiKey: cred.access }),
        },
      },
      getModels: () => [],
      stream: () => {
        throw new Error('unused');
      },
      streamSimple: () => {
        throw new Error('unused');
      },
    });

    const loginOut = new MemoryStream();
    const loginErr = new MemoryStream();
    const loginExit = await runSpecovoCli(['login', 'anthropic', '--home', seeded.home, '--json'], {
      env: cleanEnv,
      models: customLoginModels,
      piAuthPath,
      prompter: { ask: async () => 'code123' },
      stdout: loginOut,
      stderr: loginErr,
    });
    expect(loginExit).toBe(0);
    const loginReport = JSON.parse(loginOut.text) as LoginReport;
    expect(loginReport.mode).toBe('login');
    expect(loginReport.credentialType).toBe('oauth');
    expect(fs.existsSync(seeded.store.paths.authPath)).toBe(true);
    expect(fs.statSync(seeded.store.paths.authPath).mode & 0o777).toBe(0o600);
    expect((await customLoginModels.getAuth('anthropic'))?.auth.apiKey).toBe('oauth-access-code123');

    // `specovo login --logout anthropic` removes the stored entry cleanly.
    const logoutReport = await runLogin({
      homeDir: seeded.home,
      env: cleanEnv,
      providerId: 'anthropic',
      logout: true,
      models: customLoginModels,
      piAuthPath,
    });
    expect(logoutReport.mode).toBe('logout');
    const savedAfterLogout = JSON.parse(fs.readFileSync(seeded.store.paths.authPath, 'utf8')) as Record<string, unknown>;
    expect(savedAfterLogout.anthropic).toBeUndefined();

    // `google-ai-ultra` rejects with clear `pi` harness guidance!
    await expect(
      runLogin({
        homeDir: seeded.home,
        env: cleanEnv,
        providerId: 'google-ai-ultra',
        models: customLoginModels,
      }),
    ).rejects.toThrow(/pi.*coding harness/i);
  });

  it('wires workflow.{orchestrator,subagent}.baseUrl (built-in proxy & custom OpenAI-compatible), runtime options, and project override doctor checks', async () => {
    const seeded = seedHealthyHome('doctor-baseurl');

    seeded.store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-proxy-alias',
          apiKeyEnvVar: 'ANTHROPIC_API_KEY',
          baseUrl: 'https://proxy.example.com/',
          thinkingLevel: 'high',
          maxTurns: 40,
          stream: {
            timeoutMs: 45_000,
            maxRetries: 2,
            cacheRetention: 'long',
          },
          compaction: {
            enabled: true,
            reserveTokens: 24_000,
          },
        },
        subagent: {
          provider: 'ollama',
          model: 'qwen3-coder:32b',
          baseUrl: 'http://127.0.0.1:11434/v1',
          thinkingLevel: 'low',
          parameters: { contextWindow: 65_536, maxTokens: 8_192 },
        },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    });

    const models = createConfiguredModels({
      store: seeded.store,
      env: seeded.env,
      piAuthPath: null,
    });
    expect(models.getProvider('anthropic')?.baseUrl).toBe('https://proxy.example.com');
    const aliasedModel = models.getModel('anthropic', 'claude-sonnet-proxy-alias');
    expect(aliasedModel?.baseUrl).toBe('https://proxy.example.com');
    expect(aliasedModel?.api).toBe('anthropic-messages');

    const ollamaModel = models.getModel('ollama', 'qwen3-coder:32b');
    expect(ollamaModel?.api).toBe('openai-completions');
    expect(ollamaModel?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(ollamaModel?.contextWindow).toBe(65_536);
    expect((await models.getAuth('ollama'))?.source).toBe('keyless');

    const effective = seeded.store.resolveEffectiveConfig();
    const runtimeOpts = resolveOrchestratorRuntimeOptions(effective.workflow.orchestrator);
    expect(runtimeOpts.thinkingLevel).toBe('high');
    expect(runtimeOpts.maxTurns).toBe(40);
    expect(runtimeOpts.compaction).toEqual({ enabled: true, reserveTokens: 24_000 });
    expect(runtimeOpts.harnessSettings?.stream).toEqual({
      timeoutMs: 45_000,
      maxRetries: 2,
      cacheRetention: 'long',
    });

    // Hot-reload restoration restores built-in `anthropic` baseUrl when override is cleared!
    syncConfiguredWorkflowModels(models, {
      workflow: {
        orchestrator: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    });
    expect(models.getProvider('anthropic')?.baseUrl).toBe('https://api.anthropic.com');
    expect(models.getProvider('ollama')).toBeUndefined();

    // Unknown model without baseUrl fails doctor immediately on `config.subagent.model`!
    seeded.store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          apiKeyEnvVar: 'ANTHROPIC_API_KEY',
        },
        subagent: {
          model: 'claude-does-not-exist',
        },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    });
    const badSubagentReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe(),
      piAuthPath: null,
    });
    expect(check(badSubagentReport, 'config.orchestrator.model').status).toBe('pass');
    expect(check(badSubagentReport, 'config.subagent.model').status).toBe('fail');
    expect(badSubagentReport.ok).toBe(false);
  });

  it('executes non-TTY scripts/postinstall.mjs, interactive/flag specovo setup, and decoupled specovo init', async () => {
    const root = makeTempRoot('postinstall-setup-init');
    const postinstallHome = path.join(root, 'postinstall-home');
    const postinstallScript = path.resolve(process.cwd(), 'scripts', 'postinstall.mjs');

    // 1. Non-TTY `postinstall` runs with stdin closed (`stdio: ['ignore', ...]`) and exits 0 without hanging!
    execFileSync(process.execPath, [postinstallScript], {
      env: {
        ...process.env,
        SPECOVO_HOME: postinstallHome,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    expect(fs.statSync(postinstallHome).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(postinstallHome, 'feishu.jsonc'))).toBe(true);
    expect(fs.existsSync(path.join(postinstallHome, 'config.jsonc'))).toBe(true);
    expect(
      fs.existsSync(
        path.join(postinstallHome, 'skills', 'subagent', 'coding-harnesses', 'references', 'pi.md'),
      ),
    ).toBe(true);

    // 2. `specovo setup` writes `feishu.jsonc`, `config.jsonc`, and `0600` `.env` without echoing secrets!
    const setupOut = new MemoryStream();
    const setupErr = new MemoryStream();
    const setupCode = await runSpecovoCli(
      [
        'setup',
        '--home',
        postinstallHome,
        '--app-id',
        'cli_setup_bot',
        '--app-secret',
        'setup-super-secret-value',
        '--domain',
        'lark',
        '--feishu-domain',
        'https://corp.larksuite.com',
        '--global-admin',
        'ou_admin_a,ou_admin_b',
        '--provider',
        'anthropic',
        '--model',
        'claude-sonnet-4-6',
        '--api-key-env',
        'ANTHROPIC_API_KEY',
        '--api-key',
        'setup-anthropic-secret-value',
        '--coder',
        'pi',
        '--non-interactive',
        '--json',
      ],
      {
        env: { PATH: process.env.PATH, HOME: root },
        larkCliBinary: null,
        stdout: setupOut,
        stderr: setupErr,
      },
    );
    expect(setupCode).toBe(0);
    expect(setupOut.text).not.toContain('setup-super-secret-value');
    expect(setupOut.text).not.toContain('setup-anthropic-secret-value');
    const setupReport = JSON.parse(setupOut.text) as SetupReport;
    expect(setupReport.appSecretConfigured).toBe(true);
    expect(setupReport.apiKeyConfigured).toBe(true);
    expect(setupReport.coderHarness).toBe('pi');

    const store = new SpecovoStore({ homeDir: postinstallHome, env: {} });
    expect(store.readFeishuConfig()).toMatchObject({
      appId: 'cli_setup_bot',
      domain: 'lark',
      feishuDomain: 'https://corp.larksuite.com',
      globalAdmins: ['ou_admin_a', 'ou_admin_b'],
    });
    expect(fs.statSync(store.paths.dotEnvPath).mode & 0o777).toBe(0o600);
    expect(store.readDotEnv()).toEqual({
      FEISHU_APP_SECRET: 'setup-super-secret-value',
      ANTHROPIC_API_KEY: 'setup-anthropic-secret-value',
    });

    // 3. `specovo init` registers decoupled `projects/<id>/project.jsonc` + `--with-config` `projects/<id>/config.jsonc`!
    const demoRepo = path.join(root, 'demo-app');
    initGitRepo(demoRepo, 'main');
    const initOut = new MemoryStream();
    const initCode = await runSpecovoCli(
      [
        'init',
        '--home',
        postinstallHome,
        '--repo',
        demoRepo,
        '--chat-id',
        'oc_demo_chat',
        '--with-config',
        '--reviewer',
        'codex',
        '--json',
      ],
      { stdout: initOut, stderr: new MemoryStream() },
    );
    expect(initCode).toBe(0);
    const initReport = JSON.parse(initOut.text) as Awaited<ReturnType<typeof runInit>>;
    expect(initReport.projectCreated).toBe(true);
    expect(initReport.projectOverrideConfigCreated).toBe(true);
    expect(store.readProjectConfig('demo-app')).toMatchObject({
      id: 'demo-app',
      repoPath: demoRepo,
      baseBranch: 'main',
      chatId: 'oc_demo_chat',
      initialized: false,
    });
    expect(store.readProjectOverrideConfig('demo-app')?.development?.reviewer?.harness).toBe('codex');

    // Doctor passes 100% using ONLY `.env` (zero secrets in passed `env`)!
    const doctorAfterSetup = await runDoctor({
      homeDir: postinstallHome,
      env: { PATH: process.env.PATH, HOME: root },
      probe: new FakeHostProbe(),
      piAuthPath: null,
    });
    expect(doctorAfterSetup.ok).toBe(true);

    // Re-running init without update flags preserves existing files
    const secondInit = await runInit({ homeDir: postinstallHome, projectId: 'demo-app' });
    expect(secondInit.projectCreated).toBe(false);
    expect(secondInit.projectUpdated).toBe(false);

    expect(resolveFeishuWebOrigin({ domain: 'feishu' })).toBe('https://feishu.cn');
    expect(resolveFeishuWebOrigin({ domain: 'lark' })).toBe('https://larksuite.com');
    expect(resolveFeishuWebOrigin({ domain: 'feishu', feishuDomain: 'acme.feishu.cn' })).toBe(
      'https://acme.feishu.cn',
    );
  });
});

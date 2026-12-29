import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { describe, expect, it } from 'vitest';
import {
  resolveOrchestratorRuntimeOptions,
  withRoleBaseUrlModels,
} from '../../src/agents/orchestrator.js';
import {
  classifyBwrapNamespaceFailure,
  isSupportedGitVersion,
  parseGitVersion,
  runDoctor,
  USER_NAMESPACE_SYSCTL_PATHS,
  type DiagnosticCheck,
  type DoctorReport,
} from '../../src/cli/doctor.js';
import { runInit } from '../../src/cli/init.js';
import { NodeHostProbe } from '../../src/cli/host-probe.js';
import { deriveTaskSlugFromPrompt } from '../../src/workflow/runtime.js';
import { runLogin, type LoginReport } from '../../src/cli/login.js';
import {
  createConfiguredModels,
  syncConfiguredWorkflowModels,
} from '../../src/cli/models-auth.js';
import { assessNodeRuntime } from '../../src/cli/node-runtime.js';
import { runSpecovoCli } from '../../src/cli/run-cli.js';
import { formatSetupReport, runSetup, type SetupReport } from '../../src/cli/setup.js';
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
      '15 bundled platform skills (8 workflow + 1 subagent + 6 development)',
    );
    expect(skillsCheck.details?.workflowSkills).toEqual([
      'workflow/spec-bootstrap',
      'workflow/spec-grill',
      'workflow/spec-plan',
      'workflow/spec-apply',
      'workflow/spec-verify',
      'workflow/spec-sync',
      'workflow/feishu-control',
      'workflow/doc-reader',
    ]);
    expect(skillsCheck.details?.subagentSkills).toEqual(['subagent/coding-harnesses']);
    expect(skillsCheck.details?.developmentSkills).toEqual([
      'development/spec-apply',
      'development/spec-verify',
      'development/blast-radius',
      'development/benchmark-checklist',
      'development/tdd',
      'development/fix-root-causes-and-clean',
    ]);
    expect(skillsCheck.details?.harnessReferences).toBeUndefined();

    expect(
      probe.commands.some(
        (cmd) => cmd.binary === '/usr/bin/git' && cmd.args.includes('--is-inside-work-tree'),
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
      seeded.store.paths.workflowStatePath(PROJECT_ID, 'bad-task'),
      JSON.stringify({ slug: 'bad-task', projectId: PROJECT_ID, stage: 'not-a-stage' }),
    );
    const second = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    expect(check(second, `config.project.${PROJECT_ID}`).status).toBe('pass');
    const tasksCheck = check(second, `config.tasks.${PROJECT_ID}`);
    expect(tasksCheck.status).toBe('fail');
    expect(tasksCheck.message).toContain('bad-task.jsonc');
    expect(tasksCheck.message).toContain('WorkflowState schema validation failed');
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

  it('enforces Git >= 2.30 (for git worktree repair) and validates single-repo <repo>/spec/ health without standalone projects/<project>/spec/ checks', async () => {
    expect(isSupportedGitVersion(parseGitVersion('git version 2.29.3')!)).toBe(false);
    expect(isSupportedGitVersion(parseGitVersion('git version 2.30.0')!)).toBe(true);
    expect(isSupportedGitVersion(parseGitVersion('git version 2.43.0 (Apple Git-146)')!)).toBe(true);
    expect(isSupportedGitVersion(parseGitVersion('git version 3.0.0')!)).toBe(true);

    const seeded = seedHealthyHome('doctor-git-and-spec');

    // Git 2.29.x fails `binary.git` with clear >= 2.30 diagnostic
    class OldGitProbe extends FakeHostProbe {
      public override async runCommand(
        absoluteBinary: string,
        args: readonly string[],
        options?: { readonly cwd?: string; readonly timeoutMs?: number },
      ) {
        if (absoluteBinary === '/usr/bin/git' && args[0] === '--version') {
          return { exitCode: 0, stdout: 'git version 2.29.3\n', stderr: '' };
        }
        return super.runCommand(absoluteBinary, args, options);
      }
    }
    const oldGitReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new OldGitProbe(),
    });
    const oldGitCheck = check(oldGitReport, 'binary.git');
    expect(oldGitCheck.status).toBe('fail');
    expect(oldGitCheck.message).toContain('>= 2.30');
    expect(oldGitCheck.message).toContain('git worktree repair');

    // Healthy `<repo>/spec/{OVERVIEW.md,CONSTITUTION.md}` passes with `inRepoSpecPresent: true`
    const inRepoSpecDir = path.join(seeded.repo, 'spec');
    fs.mkdirSync(inRepoSpecDir, { recursive: true });
    fs.writeFileSync(path.join(inRepoSpecDir, 'OVERVIEW.md'), '# Overview\n', 'utf8');
    fs.writeFileSync(path.join(inRepoSpecDir, 'CONSTITUTION.md'), '# Constitution\n', 'utf8');

    const healthySpecReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe(),
    });
    const healthyRepoCheck = check(healthySpecReport, `repo.${PROJECT_ID}`);
    expect(healthyRepoCheck.status).toBe('pass');
    expect(healthyRepoCheck.message).toContain('healthy in-repo spec/');
    expect(healthyRepoCheck.details?.inRepoSpecPresent).toBe(true);
    expect(healthyRepoCheck.details?.hasOverview).toBe(true);
    expect(healthyRepoCheck.details?.hasConstitution).toBe(true);
    expect(fs.existsSync(path.join(seeded.store.paths.projectDir(PROJECT_ID), 'spec'))).toBe(false);

    // Partial `<repo>/spec/` missing CONSTITUTION.md reports a `warn`
    fs.unlinkSync(path.join(inRepoSpecDir, 'CONSTITUTION.md'));
    const partialSpecReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe(),
    });
    const partialRepoCheck = check(partialSpecReport, `repo.${PROJECT_ID}`);
    expect(partialRepoCheck.status).toBe('warn');
    expect(partialRepoCheck.message).toContain('spec/CONSTITUTION.md');

    // Non-directory `<repo>/spec` file fails `repo.<project>`
    fs.unlinkSync(path.join(inRepoSpecDir, 'OVERVIEW.md'));
    fs.rmdirSync(inRepoSpecDir);
    fs.writeFileSync(inRepoSpecDir, 'not a dir\n', 'utf8');
    const brokenSpecReport = await runDoctor({
      homeDir: seeded.home,
      env: seeded.env,
      probe: new FakeHostProbe(),
    });
    const brokenRepoCheck = check(brokenSpecReport, `repo.${PROJECT_ID}`);
    expect(brokenRepoCheck.status).toBe('fail');
    expect(brokenRepoCheck.message).toContain('not a directory');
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

  it('verifies git worktree validity and cross-project repository/group chatId isolation', async () => {
    const seeded = seedHealthyHome('doctor-isolation');
    const nonGitDir = path.join(seeded.root, 'not-a-git-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });
    seeded.store.writeProjectConfig(buildProjectConfig(nonGitDir));
    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe: new FakeHostProbe() });
    const repoCheck = check(report, `repo.${PROJECT_ID}`);
    expect(repoCheck.status).toBe('fail');
    expect(repoCheck.message).toContain('not a Git working tree');

    seeded.store.writeProjectConfig(buildProjectConfig(seeded.repo));
    const nestedRepo = path.join(seeded.repo, 'packages', 'nested');
    initGitRepo(nestedRepo);
    seeded.store.writeProjectConfig(
      buildProjectConfig(nestedRepo, { name: 'proj-beta', chatId: 'oc_alpha_group' }),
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
        path.join(postinstallHome, 'skills', 'subagent', 'coding-harnesses', 'SKILL.md'),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(postinstallHome, 'skills', 'subagent', 'coding-harnesses', 'references'),
      ),
    ).toBe(false);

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
      name: 'demo-app',
      repoPath: demoRepo,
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

    // Re-running setup with a different Feishu appId clears stale cached botOpenId
    store.updateFeishuConfig((cur) => ({ ...cur, botOpenId: 'ou_old_bot' }));
    await runSpecovoCli(
      [
        'setup',
        '--home',
        postinstallHome,
        '--non-interactive',
        '--app-id',
        'cli_switched_app',
      ],
      { stdout: new MemoryStream(), stderr: new MemoryStream() },
    );
    expect(store.readFeishuConfig().appId).toBe('cli_switched_app');
    expect(store.readFeishuConfig().botOpenId).toBeUndefined();

    expect(resolveFeishuWebOrigin({ domain: 'feishu' })).toBe('https://feishu.cn');
    expect(resolveFeishuWebOrigin({ domain: 'lark' })).toBe('https://larksuite.com');
    expect(resolveFeishuWebOrigin({ domain: 'feishu', feishuDomain: 'acme.feishu.cn' })).toBe(
      'https://acme.feishu.cn',
    );
  }, 20_000);

  it('masks secret inputs with asterisks (*) in createReadlineSetupPrompter without echoing raw secret bytes', async () => {
    const { PassThrough } = await import('node:stream');
    const { createReadlineSetupPrompter } = await import('../../src/cli/setup.js');
    const prevTerm = process.env.TERM;
    process.env.TERM = 'xterm-256color';
    const fakeTtyIn = new PassThrough() as InstanceType<typeof PassThrough> & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => typeof fakeTtyIn;
    };
    fakeTtyIn.isTTY = true;
    fakeTtyIn.setRawMode = () => fakeTtyIn;
    const out = new MemoryStream();
    const prompter = createReadlineSetupPrompter(fakeTtyIn, out);

    try {
      const answerPromise = prompter.ask('Secret: ', { secret: true });
      fakeTtyIn.write('s3cr');
      fakeTtyIn.write('\x7f'); // backspace deletes 'r'
      fakeTtyIn.write('et\r');
      const answer = await answerPromise;
      expect(answer).toBe('s3cet');
      expect(out.text).not.toContain('s3cr');
      expect(out.text).not.toContain('s3cet');
      expect(out.text).toContain('Secret: *****');
    } finally {
      prompter.close?.();
      if (prevTerm === undefined) {
        delete process.env.TERM;
      } else {
        process.env.TERM = prevTerm;
      }
    }
  });

  it('supports interactive search, Tab autocomplete, arrow navigation, and custom fallback in createReadlineSetupPrompter.select', async () => {
    const { PassThrough } = await import('node:stream');
    const { createReadlineSetupPrompter, filterSelectOptions } = await import('../../src/cli/setup.js');

    const ranked = filterSelectOptions(
      [
        { value: 'anthropic', label: 'anthropic', description: 'Anthropic' },
        { value: 'deepseek', label: 'deepseek', description: 'DeepSeek' },
        { value: 'openai', label: 'openai', description: 'OpenAI' },
      ],
      'deep',
      true,
    );
    expect(ranked[0]?.value).toBe('deepseek');
    expect(ranked[ranked.length - 1]?.value).toBe('deep');

    const prevTerm = process.env.TERM;
    process.env.TERM = 'xterm-256color';
    const fakeTtyIn = new PassThrough() as InstanceType<typeof PassThrough> & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => typeof fakeTtyIn;
    };
    fakeTtyIn.isTTY = true;
    fakeTtyIn.setRawMode = () => fakeTtyIn;
    const out = new MemoryStream();
    const prompter = createReadlineSetupPrompter(fakeTtyIn, out);

    try {
      const providerPick = prompter.select!({
        title: 'Provider',
        options: [
          { value: 'anthropic', label: 'anthropic', description: 'Anthropic' },
          { value: 'deepseek', label: 'deepseek', description: 'DeepSeek', badge: '[authenticated]' },
          { value: 'openai', label: 'openai', description: 'OpenAI' },
        ],
        allowCustom: true,
      });
      fakeTtyIn.write('deep\t\r');
      expect(await providerPick).toBe('deepseek');

      const modelPick = prompter.select!({
        title: 'Model (deepseek)',
        options: [
          { value: 'deepseek-flash', label: 'deepseek-flash', description: 'DeepSeek V4.1 Flash' },
          { value: 'deepseek-v4-pro', label: 'deepseek-v4-pro', description: 'DeepSeek V4 Pro' },
        ],
        initialValue: 'deepseek-v4-pro',
      });
      fakeTtyIn.write('\x1b[A\r'); // ArrowUp from deepseek-v4-pro -> deepseek-flash
      expect(await modelPick).toBe('deepseek-flash');
    } finally {
      prompter.close?.();
      if (prevTerm === undefined) {
        delete process.env.TERM;
      } else {
        process.env.TERM = prevTerm;
      }
    }
  });

  it('isolates baseUrl, apiKeyEnvVar, and wire api across roles and projects sharing the same provider via live 127.0.0.1 HTTP probes', async () => {
    const startMockLlmServer = (label: string) => {
      const hits: Array<{
        url: string;
        authorization?: string;
        xApiKey?: string;
      }> = [];
      const server = http.createServer((req, res) => {
        hits.push({
          url: req.url ?? '',
          authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        });
        req.resume();
        req.on('end', () => {
          if ((req.url ?? '').includes('/messages')) {
            // Anthropic Messages SSE response
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(
              `event: message_start\ndata: ${JSON.stringify({
                type: 'message_start',
                message: {
                  id: `msg_${label}`,
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-6',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 5, output_tokens: 1 },
                },
              })}\n\n`,
            );
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              })}\n\n`,
            );
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: `anthropic-${label}` },
              })}\n\n`,
            );
            res.write(
              `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            );
            res.write(
              `event: message_delta\ndata: ${JSON.stringify({
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: 3 },
              })}\n\n`,
            );
            res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
            return;
          }

          // OpenAI Chat Completions SSE response
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${label}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'vllm-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: `openai-${label}` }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${label}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'vllm-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
        });
      });

      return new Promise<{
        url: string;
        hits: typeof hits;
        close: () => Promise<void>;
      }>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const port = (server.address() as AddressInfo).port;
          resolve({
            url: `http://127.0.0.1:${port}`,
            hits,
            close: () => new Promise<void>((done) => server.close(() => done())),
          });
        });
      });
    };

    const serverA = await startMockLlmServer('serverA');
    const serverB = await startMockLlmServer('serverB');
    try {
      const seeded = seedHealthyHome('doctor-multi-baseurl-isolation');
      const betaRepo = path.join(seeded.root, 'beta-repo');
      initGitRepo(betaRepo);
      seeded.store.writeProjectConfig(
        buildProjectConfig(betaRepo, { name: 'proj-beta', chatId: 'oc_beta_group' }),
      );

      // Scenario A: Global / proj-alpha uses built-in `anthropic` WITHOUT `baseUrl`, while `proj-beta`
      // overrides `anthropic` to `serverB.url` with its own `PROJ_BETA_KEY`.
      seeded.store.writeGlobalConfig({
        workflow: {
          orchestrator: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
          },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      });
      seeded.store.writeProjectOverrideConfig('proj-beta', {
        workflow: {
          orchestrator: {
            baseUrl: serverB.url,
            apiKeyEnvVar: 'PROJ_BETA_KEY',
          },
        },
      });

      const testEnv: NodeJS.ProcessEnv = {
        ...seeded.env,
        ANTHROPIC_API_KEY: 'ambient-global-anthropic-key',
        PROJ_BETA_KEY: 'proj-beta-scoped-key',
        ORCH_KEY: 'orch-scoped-key',
        SUB_KEY: 'sub-scoped-key',
        ORCH_VLLM_KEY: 'orch-vllm-secret',
        SUB_VLLM_KEY: 'sub-vllm-secret',
      };
      const sharedModels = createConfiguredModels({
        store: seeded.store,
        env: testEnv,
        piAuthPath: null,
      });
      syncConfiguredWorkflowModels(
        sharedModels,
        seeded.store.readGlobalConfig(),
        [seeded.store.readProjectOverrideConfig('proj-beta')!],
      );

      // Un-overridden `proj-alpha` MUST retain native `https://api.anthropic.com` and ambient key!
      const alphaEff = seeded.store.resolveEffectiveConfig(PROJECT_ID);
      const alphaModels = withRoleBaseUrlModels(sharedModels, alphaEff.workflow.orchestrator, testEnv);
      expect(alphaModels.getModel('anthropic', 'claude-sonnet-4-6')?.baseUrl).toBe(
        'https://api.anthropic.com',
      );
      expect((await alphaModels.getAuth('anthropic'))?.auth.apiKey).toBe(
        'ambient-global-anthropic-key',
      );

      // `proj-beta` hits `serverB` with `proj-beta-scoped-key`!
      const betaEff = seeded.store.resolveEffectiveConfig('proj-beta');
      const betaModels = withRoleBaseUrlModels(sharedModels, betaEff.workflow.orchestrator, testEnv);
      const betaModel = betaModels.getModel('anthropic', 'claude-sonnet-4-6')!;
      expect(betaModel.baseUrl).toBe(serverB.url);
      const betaReply = await betaModels.completeSimple(betaModel, {
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
      });
      expect(betaReply.content).toEqual([{ type: 'text', text: 'anthropic-serverB' }]);
      expect(serverB.hits).toHaveLength(1);
      expect(serverB.hits[0]?.xApiKey).toBe('proj-beta-scoped-key');
      expect(serverA.hits).toHaveLength(0);

      // Scenario B: Same built-in provider (`anthropic`) with two distinct `baseUrl`s (`serverA` vs `serverB`)
      // and two distinct `apiKeyEnvVar`s (`ORCH_KEY` vs `SUB_KEY`) across `orchestrator` and `subagent`!
      serverA.hits.length = 0;
      serverB.hits.length = 0;
      seeded.store.writeGlobalConfig({
        workflow: {
          orchestrator: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            baseUrl: serverA.url,
            apiKeyEnvVar: 'ORCH_KEY',
          },
          subagent: {
            model: 'claude-haiku-4-5',
            baseUrl: serverB.url,
            apiKeyEnvVar: 'SUB_KEY',
          },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      });
      syncConfiguredWorkflowModels(sharedModels, seeded.store.readGlobalConfig());

      const sameBuiltinEff = seeded.store.resolveEffectiveConfig();
      const orchBuiltinModels = withRoleBaseUrlModels(
        sharedModels,
        sameBuiltinEff.workflow.orchestrator,
        testEnv,
      );
      const subBuiltinModels = withRoleBaseUrlModels(
        sharedModels,
        sameBuiltinEff.workflow.subagent,
        testEnv,
      );

      const orchBuiltinReply = await orchBuiltinModels.completeSimple(
        orchBuiltinModels.getModel('anthropic', 'claude-sonnet-4-6')!,
        { messages: [{ role: 'user', content: 'from orch', timestamp: Date.now() }] },
      );
      const subBuiltinReply = await subBuiltinModels.completeSimple(
        subBuiltinModels.getModel('anthropic', 'claude-haiku-4-5')!,
        { messages: [{ role: 'user', content: 'from sub', timestamp: Date.now() }] },
      );

      expect(orchBuiltinReply.content).toEqual([{ type: 'text', text: 'anthropic-serverA' }]);
      expect(subBuiltinReply.content).toEqual([{ type: 'text', text: 'anthropic-serverB' }]);
      expect(serverA.hits).toHaveLength(1);
      expect(serverA.hits[0]?.xApiKey).toBe('orch-scoped-key');
      expect(serverB.hits).toHaveLength(1);
      expect(serverB.hits[0]?.xApiKey).toBe('sub-scoped-key');

      // Scenario C: Same custom provider (`vllm`) with distinct `baseUrl`s, distinct `apiKeyEnvVar`s,
      // AND distinct wire protocols (`openai-completions` vs `anthropic-messages`)!
      serverA.hits.length = 0;
      serverB.hits.length = 0;
      seeded.store.writeGlobalConfig({
        workflow: {
          orchestrator: {
            provider: 'vllm',
            model: 'vllm-orch-model',
            baseUrl: `${serverA.url}/v1`,
            apiKeyEnvVar: 'ORCH_VLLM_KEY',
            parameters: { api: 'openai-completions' },
          },
          subagent: {
            provider: 'vllm',
            model: 'vllm-sub-model',
            baseUrl: serverB.url,
            apiKeyEnvVar: 'SUB_VLLM_KEY',
            parameters: { api: 'anthropic-messages' },
          },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      });
      syncConfiguredWorkflowModels(sharedModels, seeded.store.readGlobalConfig());

      const customEff = seeded.store.resolveEffectiveConfig();
      const orchCustomModels = withRoleBaseUrlModels(
        sharedModels,
        customEff.workflow.orchestrator,
        testEnv,
      );
      const subCustomModels = withRoleBaseUrlModels(
        sharedModels,
        customEff.workflow.subagent,
        testEnv,
      );

      const orchCustomReply = await orchCustomModels.completeSimple(
        orchCustomModels.getModel('vllm', 'vllm-orch-model')!,
        { messages: [{ role: 'user', content: 'orch vllm', timestamp: Date.now() }] },
      );
      const subCustomReply = await subCustomModels.completeSimple(
        subCustomModels.getModel('vllm', 'vllm-sub-model')!,
        { messages: [{ role: 'user', content: 'sub vllm', timestamp: Date.now() }] },
      );

      expect(orchCustomReply.content).toEqual([{ type: 'text', text: 'openai-serverA' }]);
      expect(subCustomReply.content).toEqual([{ type: 'text', text: 'anthropic-serverB' }]);
      expect(serverA.hits).toHaveLength(1);
      expect(serverA.hits[0]?.authorization).toBe('Bearer orch-vllm-secret');
      expect(serverB.hits).toHaveLength(1);
      expect(serverB.hits[0]?.xApiKey).toBe('sub-vllm-secret');
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });

  it('checks herdr integration status for configured harnesses in doctor and surfaces install hint in setup report', async () => {
    const seeded = seedHealthyHome('doctor-herdr-integration', {
      projectOverride: {
        development: {
          coder: { harness: 'agy' },
        },
      },
    });
    const probe = new FakeHostProbe({
      herdrIntegrationStatusStdout: [
        'claude: not installed (/home/test/.claude/hooks/herdr-agent-state.sh)',
        'codex: installed (/home/test/.codex/herdr-agent-state.sh)',
        'pi: installed (/home/test/.pi/agent/extensions/herdr-agent-state.ts)',
        'antigravity-cli: outdated (/home/test/.gemini/config/hooks/herdr-agent-state.sh)',
      ].join('\n'),
    });

    const report = await runDoctor({ homeDir: seeded.home, env: seeded.env, probe });
    expect(report.ok).toBe(true);
    const integrationCheck = check(report, 'agents.herdr_integrations');
    expect(integrationCheck.status).toBe('warn');
    expect(integrationCheck.hint).toContain('herdr integration install claude');
    expect(integrationCheck.hint).toContain('herdr integration install antigravity-cli');

    const setupHome = path.join(makeTempRoot('setup-herdr-hint'), 'specovo-home');
    const setupRes = await runSetup({
      homeDir: setupHome,
      nonInteractive: true,
      appId: 'cli_setup_hint',
      appSecret: 'sec_setup_hint',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-ant-test',
      coderHarness: 'agy',
      larkCliBinary: null,
      herdrBinary: null,
    });
    expect(setupRes.herdrIntegrationTarget).toBe('antigravity-cli');
    expect(setupRes.herdrIntegrationInstalled).toBe(false);
    expect(formatSetupReport(setupRes)).toContain('herdr integration install antigravity-cli');
  });

  it('clears stale provider/harness fields on setup & init switches, probes ~/.local/bin/herdr, and filters RESERVED_WORKFLOW_SLUGS', async () => {
    const tempRoot = makeTempRoot('setup-init-switch-cleanup');
    const homeDir = path.join(tempRoot, 'specovo-home');
    const repoDir = path.join(tempRoot, 'demo-repo');
    initGitRepo(repoDir);

    const store = new SpecovoStore({ homeDir });
    await store.initialize();
    store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: 'openai',
          model: 'gpt-5',
          baseUrl: 'https://custom-openai.example.com/v1',
          apiKeyEnvVar: 'CUSTOM_OPENAI_KEY',
          parameters: { temperature: 0.2 },
        },
      },
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'high',
          permission: 'auto',
          args: ['--permission-mode', 'acceptEdits'],
        },
      },
    });

    await runSetup({
      homeDir,
      nonInteractive: true,
      appId: 'cli_switch_1',
      appSecret: 'sec_switch_1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-ant-new',
      coderHarness: 'codex',
      larkCliBinary: null,
      herdrBinary: null,
    });

    const switchedGlobal = store.readGlobalConfig();
    expect(switchedGlobal.workflow?.orchestrator?.provider).toBe('anthropic');
    expect(switchedGlobal.workflow?.orchestrator?.baseUrl).toBeUndefined();
    expect(switchedGlobal.workflow?.orchestrator?.parameters).toBeUndefined();
    expect(switchedGlobal.workflow?.orchestrator?.apiKeyEnvVar).toBe('ANTHROPIC_API_KEY');
    expect(switchedGlobal.development?.coder?.harness).toBe('codex');
    expect(switchedGlobal.development?.coder?.model).toBeUndefined();
    expect(switchedGlobal.development?.coder?.args).toBeUndefined();
    expect(switchedGlobal.development?.coder?.thinkingLevel).toBeUndefined();

    // Project override config clears CLI-specific fields when switching coder/reviewer harness
    await runInit({
      homeDir,
      projectId: 'demo-proj',
      repoPath: repoDir,
      chatId: 'oc_demo_proj',
      withOverrideConfig: true,
      coderHarness: 'claude',
    });
    store.updateProjectOverrideConfig('demo-proj', (curr) => ({
      ...curr,
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'high',
          permission: 'bypass',
          args: ['--add-dir', '/extra'],
        },
      },
    }));

    await runInit({
      homeDir,
      projectId: 'demo-proj',
      coderHarness: 'pi',
    });
    const switchedOverride = store.readProjectOverrideConfig('demo-proj');
    expect(switchedOverride?.development?.coder?.harness).toBe('pi');
    expect(switchedOverride?.development?.coder?.permission).toBe('bypass');
    expect(switchedOverride?.development?.coder?.model).toBeUndefined();
    expect(switchedOverride?.development?.coder?.thinkingLevel).toBeUndefined();
    expect(switchedOverride?.development?.coder?.args).toBeUndefined();

    // NodeHostProbe resolves ~/.local/bin/herdr when includeUserLocalBins is true even with empty PATH
    const fakeHome = path.join(tempRoot, 'fake-user-home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const fakeHerdr = path.join(localBin, 'herdr');
    fs.writeFileSync(fakeHerdr, '#!/bin/sh\necho "herdr 0.9.9"\n', { mode: 0o755 });
    const hostProbe = new NodeHostProbe({ env: { PATH: '', HOME: fakeHome } });
    expect(await hostProbe.resolveExecutable('herdr')).toBeUndefined();
    expect(await hostProbe.resolveExecutable('herdr', { includeUserLocalBins: true })).toBe(
      fakeHerdr,
    );

    // RESERVED_WORKFLOW_SLUGS are excluded from listWorkflowSlugs and deriveTaskSlugFromPrompt
    const stateDir = store.paths.stateDir('demo-proj');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'tmp.jsonc'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'attachments.jsonc'), '{}\n', 'utf8');
    expect(store.listWorkflowSlugs('demo-proj')).toEqual([]);
    expect(deriveTaskSlugFromPrompt('tmp', 'omt_abcd1234', new Set())).not.toBe('tmp');
    expect(deriveTaskSlugFromPrompt('attachments', 'omt_abcd1234', new Set())).not.toBe(
      'attachments',
    );
  });
});

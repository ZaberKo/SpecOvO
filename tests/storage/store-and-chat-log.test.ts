import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  ensureProjectLarkCliProfile,
  GLOBAL_CONFIG_SCHEMA_REF,
  MissingSecretEnvError,
  PathSecurityError,
  PROJECT_CONFIG_SCHEMA_REF,
  resolvePackagedLarkCliBinary,
  resolveSpecovoHome,
  SchemaValidationError,
  SecretIsolationError,
  SpecovoStore,
  TASK_STATE_SCHEMA_REF,
  UnknownPresetError,
  type GlobalConfig,
  type ProjectConfig,
  type TaskState,
} from '../../src/storage/index.js';

function cleanDirectoryRecursive(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      cleanDirectoryRecursive(fullPath);
    } else {
      fs.unlinkSync(fullPath);
    }
  }
  fs.rmdirSync(dirPath);
}

describe('SpecovoStore 3-tier local state, slot inheritance, secret isolation, and per-project lark-cli profile', () => {
  let sandboxRoot: string;
  let specovoHome: string;
  let targetRepoDir: string;

  beforeEach(() => {
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'specovo-store-test-'));
    specovoHome = path.join(sandboxRoot, 'specovo-home');
    targetRepoDir = path.join(sandboxRoot, 'target-order-repo');
    fs.mkdirSync(targetRepoDir, { recursive: true });
    fs.writeFileSync(path.join(targetRepoDir, 'README.md'), '# Order Service\n', 'utf8');
  });

  afterEach(() => {
    cleanDirectoryRecursive(sandboxRoot);
  });

  it('resolves SPECOVO_HOME defaulting to ~/.specovo/ or custom env override, creates lark-home (0700) without chat-log/, and writes zero files in target repo', async () => {
    // Default when SPECOVO_HOME is unset
    expect(resolveSpecovoHome(undefined, {})).toBe(path.join(os.homedir(), '.specovo'));

    // Tilde expansion
    expect(resolveSpecovoHome(undefined, { SPECOVO_HOME: '~/.specovo-dev' })).toBe(
      path.join(os.homedir(), '.specovo-dev'),
    );

    // Custom SPECOVO_HOME path
    expect(resolveSpecovoHome(undefined, { SPECOVO_HOME: '/var/lib/specovo' })).toBe(
      '/var/lib/specovo',
    );

    const store = new SpecovoStore({
      env: {
        SPECOVO_HOME: specovoHome,
        FEISHU_SECRET_ORDER: 'super_secret_feishu_val',
        ANTHROPIC_API_KEY: 'anth_runtime_only_secret',
      },
    });

    const globalCfg = await store.initialize();
    expect(store.homeDir).toBe(specovoHome);
    expect(store.specovoHome).toBe(specovoHome);
    expect(globalCfg.$schema).toBe(GLOBAL_CONFIG_SCHEMA_REF);
    expect(fs.existsSync(store.paths.configPath)).toBe(true);
    expect(fs.existsSync(store.paths.configSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.projectSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.taskSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.projectsDir)).toBe(true);

    store.writeProjectConfig({
      id: 'order-svc',
      repoPath: targetRepoDir,
      baseBranch: 'develop',
      appId: 'cli_order_bot',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      chatId: 'oc_order_group',
      maintainers: ['ou_owner_1'],
      members: ['ou_member_1'],
      initialized: false,
      defaults: {
        coder: 'cc',
        reviewer: 'codex',
      },
    });

    store.writeTaskState({
      slug: 'bootstrap-auth',
      projectId: 'order-svc',
      threadId: 'omt_101',
      requesterId: 'ou_owner_1',
      stage: 'intake',
      specBranch: 'specovo/spec/bootstrap-auth',
      specWorktreePath: store.paths.specWorktreeDir('order-svc', 'bootstrap-auth'),
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    });

    // Flattened layout assertions: `projects/<id>/spec`, `projects/<id>/state/<slug>.jsonc`, `projects/<id>/lark-home`, and `skills/`
    expect(fs.existsSync(store.paths.skillsDir)).toBe(true);
    expect(store.paths.specRepoDir('order-svc')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'spec'),
    );
    expect(store.paths.taskStatePath('order-svc', 'bootstrap-auth')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'state', 'bootstrap-auth.jsonc'),
    );
    expect(fs.existsSync(store.paths.taskStatePath('order-svc', 'bootstrap-auth'))).toBe(true);

    // Per-project `lark-home` created with mode 0700, and retired `chat-log/` is NEVER created
    const larkHome = store.paths.larkHomeDir('order-svc');
    expect(larkHome).toBe(path.join(specovoHome, 'projects', 'order-svc', 'lark-home'));
    expect(fs.existsSync(larkHome)).toBe(true);
    expect(fs.statSync(larkHome).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(store.paths.projectDir('order-svc'), 'chat-log'))).toBe(false);

    // Update project roles helper (FeishuProjectStoreAdapter compatibility)
    store.updateProjectRoles('order-svc', {
      maintainers: ['ou_owner_1', 'ou_admin_2'],
      members: ['ou_member_1'],
    });
    expect(store.getProject('order-svc')?.maintainers).toEqual(['ou_owner_1', 'ou_admin_2']);
    expect(store.getProject('nonexistent')).toBeUndefined();

    // Zero Target-Repository Pollution check: targetRepoDir has ONLY README.md!
    expect(fs.readdirSync(targetRepoDir)).toEqual(['README.md']);
  });

  it('rejects invalid schema payloads before disk mutation leaving existing .jsonc files untouched', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    const customRawJsonc = `// Preserved user comment
{
  "$schema": "./schemas/config.schema.json",
  /* Block comment with URL https://open.feishu.cn */
  "globalAdmins": ["ou_global_admin"],
  "orchestrator": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "baseUrl": "https://open.feishu.cn"
  },
  "agents": {
    "cc": {
      "cli": "claude",
      "model": "claude-sonnet-4-6"
    },
    "codex": {
      "cli": "codex"
    }
  }
}
`;
    fs.writeFileSync(store.paths.configPath, customRawJsonc, 'utf8');
    expect(store.readGlobalConfig().orchestrator.baseUrl).toBe('https://open.feishu.cn');

    const badGlobal = {
      globalAdmins: ['ou_global_admin'],
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
      agents: {
        bad: {
          cli: 'unsupported-cli' as unknown as 'codex',
        },
      },
    } satisfies GlobalConfig;

    expect(() => store.writeGlobalConfig(badGlobal)).toThrowError(SchemaValidationError);
    expect(fs.readFileSync(store.paths.configPath, 'utf8')).toBe(customRawJsonc);
  });

  it('resolves 3-tier Coder/Reviewer slot inheritance locally and rejects dangling preset references', () => {
    const store = new SpecovoStore({ homeDir: specovoHome, env: {} });
    store.initializeSync({
      globalAdmins: ['ou_admin'],
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
      agents: {
        cc: {
          cli: 'claude',
          model: 'claude-sonnet-4-6',
          args: ['--effort', 'medium'],
        },
        'cc-opus': {
          cli: 'claude',
          model: 'claude-opus-4-6',
          args: ['--effort', 'high'],
        },
        codex: {
          cli: 'codex',
          model: 'gpt-5.4',
          args: [],
        },
      },
    });

    store.writeProjectConfig('order-svc', {
      id: 'order-svc',
      repoPath: targetRepoDir,
      baseBranch: 'main',
      appId: 'cli_order',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      chatId: 'oc_order',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      defaults: {
        coder: 'cc',
        reviewer: 'codex',
      },
    });

    store.writeTaskState('order-svc', 'fix-auth', {
      slug: 'fix-auth',
      projectId: 'order-svc',
      threadId: 'omt_fix_auth',
      requesterId: 'ou_u1',
      stage: 'coding',
      coder: 'cc-opus',
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: {
          status: 'approved',
          approved: true,
          approvedBy: 'ou_m1',
          approvedAt: '2026-12-19T11:00:00.000Z',
        },
      },
      createdAt: '2026-12-19T10:30:00.000Z',
      updatedAt: '2026-12-19T11:00:00.000Z',
    });

    const resolved = store.resolveExecutionSlots('order-svc', 'fix-auth');
    expect(resolved.coder.key).toBe('cc-opus');
    expect(resolved.coder.source).toBe('task');
    expect(resolved.coder.preset.model).toBe('claude-opus-4-6');
    expect(resolved.reviewer.key).toBe('codex');
    expect(resolved.reviewer.source).toBe('project');
    expect(resolved.reviewer.preset.cli).toBe('codex');

    expect(store.readProjectConfig('order-svc').$schema).toBe(PROJECT_CONFIG_SCHEMA_REF);
    expect(store.readTaskState('order-svc', 'fix-auth').$schema).toBe(
      TASK_STATE_SCHEMA_REF,
    );

    expect(() =>
      store.writeProjectConfig({
        id: 'billing-svc',
        repoPath: targetRepoDir,
        baseBranch: 'main',
        appId: 'cli_billing',
        appSecretEnvVar: 'FEISHU_SECRET_BILLING',
        chatId: 'oc_billing',
        maintainers: ['ou_m1'],
        members: [],
        initialized: false,
        defaults: {
          coder: 'unknown-agent',
          reviewer: 'codex',
        },
      }),
    ).toThrowError(UnknownPresetError);

    try {
      store.writeTaskState({
        slug: 'bad-preset-task',
        projectId: 'order-svc',
        threadId: 'omt_bad',
        requesterId: 'ou_u1',
        stage: 'intake',
        reviewer: 'unknown-agent',
        revisionRound: 0,
        flaggedDecisions: [],
        checkedDecisions: [],
        approvalState: {},
        createdAt: '2026-12-19T12:00:00.000Z',
        updatedAt: '2026-12-19T12:00:00.000Z',
      });
      expect.unreachable('Expected UnknownPresetError');
    } catch (error) {
      expect(error).toBeInstanceOf(UnknownPresetError);
      const presetErr = error as UnknownPresetError;
      expect(presetErr.presetKey).toBe('unknown-agent');
      expect(presetErr.allowedPresets).toEqual(['cc', 'cc-opus', 'codex']);
      expect(presetErr.message).toContain('unknown-agent');
      expect(presetErr.message).toContain('cc, cc-opus, codex');
    }

    const manualDangling = fs
      .readFileSync(store.paths.taskStatePath('order-svc', 'fix-auth'), 'utf8')
      .replace('"cc-opus"', '"unknown-agent"');
    fs.writeFileSync(
      store.paths.taskStatePath('order-svc', 'fix-auth'),
      manualDangling,
      'utf8',
    );
    expect(() => store.resolveExecutionSlots('order-svc', 'fix-auth')).toThrowError(
      UnknownPresetError,
    );
  });

  it('enforces environment-only credentials isolation and rejects raw secrets in .jsonc payloads', () => {
    const rawAppSecret = 'feishu_raw_secret_value_xyz987';
    const rawLlmApiKey = 'sk-ant-api03-supersecretvalue1234567890';

    const store = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        FEISHU_APP_SECRET_ORDER: rawAppSecret,
        ANTHROPIC_API_KEY: rawLlmApiKey,
      },
    });
    store.initializeSync();

    store.writeProjectConfig({
      id: 'order-svc',
      repoPath: targetRepoDir,
      baseBranch: 'main',
      appId: 'cli_a1b2c3',
      appSecretEnvVar: 'FEISHU_APP_SECRET_ORDER',
      chatId: 'oc_123',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      defaults: {
        coder: 'cc',
        reviewer: 'codex',
      },
    });

    expect(store.getProjectBotCredentials('order-svc')).toEqual({
      appId: 'cli_a1b2c3',
      appSecret: rawAppSecret,
    });
    expect(store.getOrchestratorApiKey()).toBe(rawLlmApiKey);

    const serializedGlobal = fs.readFileSync(store.paths.configPath, 'utf8');
    const serializedProject = fs.readFileSync(
      store.paths.projectConfigPath('order-svc'),
      'utf8',
    );
    expect(serializedGlobal).not.toContain(rawLlmApiKey);
    expect(serializedGlobal).not.toContain(rawAppSecret);
    expect(serializedProject).not.toContain(rawAppSecret);
    expect(serializedProject).not.toContain(rawLlmApiKey);
    expect(serializedProject).toContain('"appSecretEnvVar": "FEISHU_APP_SECRET_ORDER"');

    expect(() =>
      store.writeProjectConfig({
        id: 'order-svc',
        repoPath: targetRepoDir,
        baseBranch: 'main',
        appId: 'cli_a1b2c3',
        appSecretEnvVar: 'FEISHU_APP_SECRET_ORDER',
        appSecret: rawAppSecret,
        chatId: 'oc_123',
        maintainers: ['ou_m1'],
        members: [],
        initialized: true,
        defaults: { coder: 'cc', reviewer: 'codex' },
      } as unknown as ProjectConfig),
    ).toThrowError(SecretIsolationError);

    expect(() =>
      store.writeProjectConfig({
        id: 'order-svc',
        repoPath: targetRepoDir,
        baseBranch: 'main',
        appId: 'cli_a1b2c3',
        appSecretEnvVar: rawLlmApiKey,
        chatId: 'oc_123',
        maintainers: ['ou_m1'],
        members: [],
        initialized: true,
        defaults: { coder: 'cc', reviewer: 'codex' },
      }),
    ).toThrowError(SecretIsolationError);

    const storeWithoutSecrets = new SpecovoStore({
      homeDir: specovoHome,
      env: { OTHER_SECRET: 'do-not-leak-me' },
    });
    try {
      storeWithoutSecrets.getProjectBotCredentials('order-svc');
      expect.unreachable('Expected MissingSecretEnvError');
    } catch (error) {
      expect(error).toBeInstanceOf(MissingSecretEnvError);
      expect((error as MissingSecretEnvError).envVarName).toBe(
        'FEISHU_APP_SECRET_ORDER',
      );
      expect((error as Error).message).not.toContain('do-not-leak-me');
    }
  });

  it('provisions isolated per-project lark-cli profiles with 0700 home, SHA-256 stamp no-op caching, and zero raw secrets in stamp', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    const larkHome = store.paths.larkHomeDir('order-svc');

    // 1. Offline / missing appSecret fallback returns configured: false without throwing
    const offlineResult = await ensureProjectLarkCliProfile({
      larkHomeDir: larkHome,
      projectId: 'order-svc',
      appId: 'cli_offline',
    });
    expect(offlineResult.configured).toBe(false);
    expect(offlineResult.larkHomeDir).toBe(larkHome);
    expect(fs.statSync(larkHome).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(larkHome, '.lark-cli'))).toBe(true);
    expect(fs.statSync(path.join(larkHome, '.lark-cli')).mode & 0o777).toBe(0o700);

    // 2. Deterministic stub binary verifies stdin secret, isolated env, default-as bot, and stamp caching
    const stubLog = path.join(sandboxRoot, 'lark-stub.log');
    const stubBin = path.join(sandboxRoot, 'fake-lark-cli');
    fs.writeFileSync(
      stubBin,
      `#!/bin/sh
if [ "$1" = "config" ] && [ "$2" = "init" ]; then
  read -r SECRET_LINE
  printf 'INIT|HOME=%s|XDG_DATA=%s|ARGS=%s|SECRET_LEN=%s\\n' "$HOME" "$XDG_DATA_HOME" "$*" "\${#SECRET_LINE}" >> "${stubLog}"
  mkdir -p "$HOME/.lark-cli"
  printf '{"apps":[{"appId":"cli_stub"}]}\\n' > "$HOME/.lark-cli/config.json"
  # Simulate non-zero online verification exit code after writing config.json
  exit 3
fi
if [ "$1" = "config" ] && [ "$2" = "default-as" ]; then
  printf 'DEFAULT_AS|%s\\n' "$3" >> "${stubLog}"
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    const stubLarkHome = store.paths.larkHomeDir('stub-proj');
    const rawSecret = 'super-secret-lark-app-key-999';
    const first = await ensureProjectLarkCliProfile({
      larkHomeDir: stubLarkHome,
      projectId: 'stub-proj',
      appId: 'cli_stub',
      appSecret: rawSecret,
      brand: 'feishu',
      larkCliBinary: stubBin,
    });
    expect(first).toEqual({
      configured: true,
      larkHomeDir: stubLarkHome,
      binaryPath: stubBin,
    });

    const stampPath = path.join(stubLarkHome, '.specovo-profile-stamp');
    expect(fs.existsSync(stampPath)).toBe(true);
    expect(fs.statSync(stampPath).mode & 0o777).toBe(0o600);
    const stampContent = fs.readFileSync(stampPath, 'utf8').trim();
    expect(stampContent).toMatch(/^[0-9a-f]{64}$/);
    expect(stampContent).not.toContain(rawSecret);

    const logAfterFirst = fs.readFileSync(stubLog, 'utf8').trim().split('\n');
    expect(logAfterFirst).toHaveLength(2);
    expect(logAfterFirst[0]).toContain(`HOME=${stubLarkHome}`);
    expect(logAfterFirst[0]).toContain(`XDG_DATA=${path.join(stubLarkHome, '.local', 'share')}`);
    expect(logAfterFirst[0]).toContain('ARGS=config init --app-id cli_stub --app-secret-stdin --brand feishu');
    expect(logAfterFirst[0]).toContain(`SECRET_LEN=${rawSecret.length}`);
    expect(logAfterFirst[1]).toBe('DEFAULT_AS|bot');

    // Second call with identical credentials is an instant no-op (zero extra binary spawns)
    const second = await ensureProjectLarkCliProfile({
      larkHomeDir: stubLarkHome,
      projectId: 'stub-proj',
      appId: 'cli_stub',
      appSecret: rawSecret,
      brand: 'feishu',
      larkCliBinary: stubBin,
    });
    expect(second.configured).toBe(true);
    expect(fs.readFileSync(stubLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // Changing secret invalidates stamp and re-initializes cleanly
    const rotated = await ensureProjectLarkCliProfile({
      larkHomeDir: stubLarkHome,
      projectId: 'stub-proj',
      appId: 'cli_stub',
      appSecret: 'rotated-secret-value-456',
      brand: 'feishu',
      larkCliBinary: stubBin,
    });
    expect(rotated.configured).toBe(true);
    expect(fs.readFileSync(stubLog, 'utf8').trim().split('\n')).toHaveLength(4);

    // 3. Real packaged `@larksuite/cli/bin/lark-cli` binary integration check (when installed on host)
    const realLarkBin = resolvePackagedLarkCliBinary();
    if (realLarkBin) {
      const realHome = store.paths.larkHomeDir('real-lark-proj');
      const realRes = await ensureProjectLarkCliProfile({
        larkHomeDir: realHome,
        projectId: 'real-lark-proj',
        appId: 'cli_real_test_offline',
        appSecret: 'offline-test-secret-never-stored-plain',
        brand: 'feishu',
        larkCliBinary: realLarkBin,
      });
      expect(realRes.configured).toBe(true);
      const configJson = JSON.parse(
        fs.readFileSync(path.join(realHome, '.lark-cli', 'config.json'), 'utf8'),
      ) as { apps?: Array<{ appId?: string; defaultAs?: string }> };
      expect(configJson.apps?.[0]?.appId).toBe('cli_real_test_offline');
      expect(configJson.apps?.[0]?.defaultAs).toBe('bot');
      expect(
        fs.readFileSync(path.join(realHome, '.lark-cli', 'config.json'), 'utf8'),
      ).not.toContain('offline-test-secret-never-stored-plain');
    }
  });

  it('enforces strict path traversal, partial-prefix boundary, and target-repo isolation guards', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    for (const badId of ['../escape', '..', 'a/b', 'a\\b', '.hidden', '']) {
      expect(() => assertSafeIdentifier(badId, 'projectId')).toThrowError(
        PathSecurityError,
      );
      expect(() => store.paths.projectDir(badId)).toThrowError(PathSecurityError);
    }

    const siblingMalicious = `${specovoHome}-malicious/config.jsonc`;
    expect(() => assertPathWithinBoundary(specovoHome, siblingMalicious)).toThrowError(
      PathSecurityError,
    );

    expect(() => assertTargetRepoIsolated(specovoHome, specovoHome)).toThrowError(
      PathSecurityError,
    );
    expect(() =>
      assertTargetRepoIsolated(specovoHome, path.join(specovoHome, 'projects', 'p1')),
    ).toThrowError(PathSecurityError);
    expect(() =>
      assertTargetRepoIsolated(path.join(targetRepoDir, '.specovo'), targetRepoDir),
    ).toThrowError(PathSecurityError);

    store.writeProjectConfig({
      id: 'order-svc',
      repoPath: targetRepoDir,
      baseBranch: 'main',
      appId: 'cli_order',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      chatId: 'oc_order',
      maintainers: ['ou_m1'],
      members: [],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });

    expect(() =>
      store.writeTaskState({
        slug: 'pollute-attempt',
        projectId: 'order-svc',
        threadId: 'omt_1',
        requesterId: 'ou_m1',
        stage: 'coding',
        codeWorktreePath: path.join(targetRepoDir, '.worktrees', 'pollute-attempt'),
        revisionRound: 1,
        flaggedDecisions: [],
        checkedDecisions: [],
        approvalState: {},
        createdAt: '2026-12-19T12:00:00.000Z',
        updatedAt: '2026-12-19T12:00:00.000Z',
      } satisfies TaskState),
    ).toThrowError(PathSecurityError);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  ensureGlobalLarkCliProfile,
  FEISHU_CONFIG_SCHEMA_REF,
  GLOBAL_CONFIG_SCHEMA_REF,
  MissingSecretEnvError,
  PathSecurityError,
  PROJECT_CONFIG_SCHEMA_REF,
  PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
  resolvePackagedLarkCliBinary,
  resolveSpecovoHome,
  SchemaValidationError,
  SecretIsolationError,
  SpecovoStore,
  TASK_STATE_SCHEMA_REF,
  type Config,
  type ProjectConfig,
  type WorkflowState,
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

describe('SpecovoStore decoupled files, 0600 .env loader, symmetric config.jsonc inheritance, and global lark-home', () => {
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

  it('initializes decoupled SPECOVO_HOME (feishu.jsonc, config.jsonc, 4 schemas, global lark-home, projects/) and writes zero files in target repo', async () => {
    expect(resolveSpecovoHome(undefined, {})).toBe(path.join(os.homedir(), '.specovo'));
    expect(resolveSpecovoHome(undefined, { SPECOVO_HOME: '~/.specovo-dev' })).toBe(
      path.join(os.homedir(), '.specovo-dev'),
    );
    expect(resolveSpecovoHome(undefined, { SPECOVO_HOME: '/var/lib/specovo' })).toBe(
      '/var/lib/specovo',
    );

    const store = new SpecovoStore({
      env: {
        SPECOVO_HOME: specovoHome,
      },
    });

    const globalCfg = await store.initialize();
    expect(store.homeDir).toBe(specovoHome);
    expect(globalCfg.$schema).toBe(GLOBAL_CONFIG_SCHEMA_REF);
    expect(store.readFeishuConfig().$schema).toBe(FEISHU_CONFIG_SCHEMA_REF);
    expect(fs.existsSync(store.paths.feishuConfigPath)).toBe(true);
    expect(fs.existsSync(store.paths.configPath)).toBe(true);
    expect(fs.existsSync(store.paths.feishuSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.configSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.projectSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.taskSchemaPath)).toBe(true);
    expect(fs.existsSync(store.paths.projectsDir)).toBe(true);
    expect(store.paths.globalDurableDir).toBe(path.join(specovoHome, 'durable'));
    expect(fs.existsSync(store.paths.globalDurableDir)).toBe(true);
    expect(store.paths.dmDurableDir('_b64-user_1')).toBe(
      path.join(specovoHome, 'durable', 'dm', '_b64-user_1'),
    );
    expect(store.paths.unboundDurableDir('-chat_thread-key')).toBe(
      path.join(specovoHome, 'durable', 'unbound', '-chat_thread-key'),
    );

    // Flattened single worktree & sibling artifacts paths
    expect(store.paths.worktreeDir('order-svc', 'bootstrap-auth')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'worktrees', 'bootstrap-auth'),
    );
    expect(store.paths.taskWorktreeRootDir('order-svc', 'bootstrap-auth')).toBe(
      store.paths.worktreeDir('order-svc', 'bootstrap-auth'),
    );
    expect(store.paths.codeWorktreeDir('order-svc', 'bootstrap-auth')).toBe(
      store.paths.worktreeDir('order-svc', 'bootstrap-auth'),
    );
    expect(store.paths.artifactsRootDir('order-svc')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'artifacts'),
    );
    expect(store.paths.workflowArtifactsDir('order-svc', 'bootstrap-auth')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'artifacts', 'bootstrap-auth'),
    );
    expect(store.paths.taskArtifactsDir('order-svc', 'bootstrap-auth')).toBe(
      store.paths.workflowArtifactsDir('order-svc', 'bootstrap-auth'),
    );

    // Global lark-home is created at SPECOVO_HOME/lark-home with mode 0700 (not per-project)
    expect(store.paths.larkHomeDir).toBe(path.join(specovoHome, 'lark-home'));
    expect(fs.existsSync(store.paths.larkHomeDir)).toBe(true);
    expect(fs.statSync(store.paths.larkHomeDir).mode & 0o777).toBe(0o700);

    store.writeProjectConfig({
      name: 'order-svc',
      repoPath: targetRepoDir,
      chatId: 'oc_order_group',
      maintainers: ['ou_owner_1'],
      members: ['ou_member_1'],
      initialized: false,
    });
    const memPath = store.ensureProjectMemoryFile('order-svc');
    expect(memPath).toBe(path.join(specovoHome, 'projects', 'order-svc', 'MEMORY.md'));
    expect(store.readProjectMemory('order-svc')).toContain('# Project Memory');
    expect(fs.statSync(memPath).mode & 0o777).toBe(0o600);

    store.writeWorkflowState({
      slug: 'bootstrap-auth',
      project: 'order-svc',
      threadId: 'omt_101',
      requesterId: 'ou_owner_1',
      stage: 'intake',
      branch: 'specovo/bootstrap-auth',
      codeBaseRef: 'dev',
      codeTargetBranch: 'dev',
      revisionRound: 0,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
    });

    expect(store.findProjectByChatId('oc_order_group')?.name).toBe('order-svc');
    expect(store.findProjectByChatId('oc_unknown')).toBeUndefined();
    expect(
      fs.existsSync(path.join(store.paths.projectDir('order-svc'), 'lark-home')),
    ).toBe(false);
    expect(store.readProjectConfig('order-svc').$schema).toBe(PROJECT_CONFIG_SCHEMA_REF);
    expect(store.readWorkflowState('order-svc', 'bootstrap-auth').$schema).toBe(
      TASK_STATE_SCHEMA_REF,
    );
    expect(fs.readdirSync(targetRepoDir)).toEqual(['README.md']);
  });

  it('merges symmetric global -> project -> task workflow & development configs field-by-field while preserving user comments in config.jsonc across Feishu roster/token updates', () => {
    const store = new SpecovoStore({ homeDir: specovoHome, env: {} });
    store.initializeSync({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'medium',
          compaction: {
            enabled: true,
            reserveTokens: 24000,
          },
        },
        subagent: {
          model: 'claude-haiku-4-5',
          thinkingLevel: 'low',
        },
      },
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          permission: 'auto',
        },
      },
    });

    store.writeProjectConfig('api', {
      name: 'api',
      repoPath: targetRepoDir,
      chatId: 'oc_api',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
    });

    // Write per-project config.jsonc containing user comments
    const projectConfigWithComments = `// team comment: high reasoning for API project
{
  "$schema": "${PROJECT_OVERRIDE_CONFIG_SCHEMA_REF}",
  "workflow": {
    "orchestrator": {
      "model": "claude-opus-4-6"
    }
  },
  "development": {
    "coder": {
      "thinkingLevel": "high"
    }
  }
}
`;
    fs.writeFileSync(
      store.paths.projectOverrideConfigPath('api'),
      projectConfigWithComments,
      'utf8',
    );

    // Simulate Feishu group role sync and pinned Dashboard card ID persistence on `project.jsonc` & `feishu.jsonc`
    store.updateProjectRoles('api', {
      maintainers: ['ou_m1', 'ou_m2'],
      members: ['ou_u1', 'ou_u2'],
    });
    store.updateProjectConfig('api', (cur) => ({
      ...cur,
      dashboardCardId: 'card_dash_api',
      dashboardMessageId: 'om_dash_api',
    }));
    store.updateFeishuConfig((cur) => ({
      ...cur,
      globalAdmins: ['ou_admin_1'],
    }));

    // User comment in `projects/api/config.jsonc` MUST remain 100% untouched!
    expect(fs.readFileSync(store.paths.projectOverrideConfigPath('api'), 'utf8')).toBe(
      projectConfigWithComments,
    );

    // Task override sets coder to `pi` + `openai-codex/gpt-5`
    store.writeWorkflowState('api', 'add-auth', {
      slug: 'add-auth',
      project: 'api',
      threadId: 'omt_add_auth',
      requesterId: 'ou_u1',
      stage: 'coding',
      coder: {
        harness: 'pi',
        model: 'openai-codex/gpt-5',
      },
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {
        gate1: { status: 'approved', approvedBy: 'ou_m1' },
      },
      createdAt: '2026-12-22T10:00:00.000Z',
      updatedAt: '2026-12-22T10:00:00.000Z',
    });

    const effective = store.resolveEffectiveConfig('api', 'add-auth');
    expect(effective.workflow.orchestrator).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      thinkingLevel: 'medium',
      compaction: {
        enabled: true,
        reserveTokens: 24000,
      },
    });
    expect(effective.workflow.subagent).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      thinkingLevel: 'low',
      compaction: {
        enabled: true,
        reserveTokens: 24000,
      },
    });
    expect(effective.development.coder).toEqual({
      harness: 'pi',
      model: 'openai-codex/gpt-5',
      thinkingLevel: 'high',
      permission: 'auto',
      args: [],
    });
    // Reviewer inherits from effective default coder (`claude/claude-sonnet-4-6`, `high`, `auto`), NOT task.coder (`pi`)
    expect(effective.development.reviewer).toEqual({
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      thinkingLevel: 'high',
      permission: 'auto',
      args: [],
    });

    // Cross-harness safety: when reviewer switches harness to `codex` without specifying `model`,
    // it does NOT inherit `claude-sonnet-4-6`, while inheriting `thinkingLevel` and `permission`!
    const withCodexReviewer = store.resolveEffectiveConfig('api', 'add-auth', {
      reviewer: { harness: 'codex' },
    });
    expect(withCodexReviewer.development.reviewer).toEqual({
      harness: 'codex',
      thinkingLevel: 'high',
      permission: 'auto',
      args: [],
    });

    // Clearing project overrides removes keys cleanly so project inherits global defaults again
    store.writeProjectOverrideConfig('api', {
      development: { coder: {} },
    });
    const afterClear = store.resolveEffectiveConfig('api');
    expect(afterClear.workflow.orchestrator.model).toBe('claude-sonnet-4-6');
    expect(afterClear.development.coder.thinkingLevel).toBeUndefined();
    expect(afterClear.idleTimeoutMinutes).toBe(30);
    expect(afterClear.herdrIdleTimeoutMinutes).toBe(15);
    expect(afterClear.workflow.idleTimeoutMinutes).toBe(30);
    expect(afterClear.development.herdrIdleTimeoutMinutes).toBe(15);

    // Project overrides `workflow.idleTimeoutMinutes` and `development.herdrIdleTimeoutMinutes` (including 0 to disable)
    store.writeProjectOverrideConfig('api', {
      workflow: { idleTimeoutMinutes: 60 },
      development: { herdrIdleTimeoutMinutes: 0 },
    });
    const withProjectTimeouts = store.resolveEffectiveConfig('api');
    expect(withProjectTimeouts.idleTimeoutMinutes).toBe(60);
    expect(withProjectTimeouts.herdrIdleTimeoutMinutes).toBe(0);
    expect(withProjectTimeouts.workflow.idleTimeoutMinutes).toBe(60);
    expect(withProjectTimeouts.development.herdrIdleTimeoutMinutes).toBe(0);
  });

  it('preserves distinct global workflow.subagent.provider and development.reviewer.harness under sparse per-project partial overrides', () => {
    const store = new SpecovoStore({ homeDir: specovoHome, env: {} });
    store.initializeSync({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
        subagent: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          baseUrl: 'https://api.openai.com/v1',
          apiKeyEnvVar: 'OPENAI_API_KEY',
        },
      },
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          permission: 'auto',
        },
        reviewer: {
          harness: 'codex',
        },
      },
    });

    store.writeProjectConfig('order-svc', {
      name: 'order-svc',
      repoPath: targetRepoDir,
      chatId: 'oc_order_svc',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
    });

    // Sparse project override sets ONLY subagent.model and reviewer.model (omitting provider & harness)
    store.writeProjectOverrideConfig('order-svc', {
      workflow: {
        subagent: {
          model: 'gpt-5',
        },
      },
      development: {
        reviewer: {
          model: 'gpt-5-codex',
        },
      },
    });

    const effective = store.resolveEffectiveConfig('order-svc');
    expect(effective.workflow.subagent).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnvVar: 'OPENAI_API_KEY',
    });
    expect(effective.development.reviewer).toEqual({
      harness: 'codex',
      model: 'gpt-5-codex',
      permission: 'auto',
      args: [],
    });

    // Also verify implicit global subagent/reviewer bindings stay tied to global parent credentials
    // when a project switches project.workflow.orchestrator.provider / project.development.coder.harness
    store.writeGlobalConfig({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          baseUrl: 'https://proxy.corp.internal/v1',
          apiKeyEnvVar: 'CORP_ANTHROPIC_KEY',
        },
        subagent: {
          model: 'claude-haiku-4-5',
        },
      },
      development: {
        coder: {
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          args: ['--mcp-strict'],
        },
        reviewer: {
          model: 'claude-opus-4-6',
        },
      },
    });
    store.writeProjectOverrideConfig('order-svc', {
      workflow: {
        orchestrator: {
          provider: 'openai',
          model: 'gpt-5',
          apiKeyEnvVar: 'OPENAI_API_KEY',
        },
      },
      development: {
        coder: {
          harness: 'codex',
          model: 'gpt-5-codex',
        },
      },
    });

    const switchedParentEffective = store.resolveEffectiveConfig('order-svc');
    expect(switchedParentEffective.workflow.orchestrator).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      apiKeyEnvVar: 'OPENAI_API_KEY',
    });
    expect(switchedParentEffective.workflow.subagent).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      baseUrl: 'https://proxy.corp.internal/v1',
      apiKeyEnvVar: 'CORP_ANTHROPIC_KEY',
    });
    expect(switchedParentEffective.development.reviewer).toEqual({
      harness: 'claude',
      model: 'claude-opus-4-6',
      permission: 'auto',
      args: ['--mcp-strict'],
    });
  });

  it('rejects invalid schema payloads before disk mutation leaving existing .jsonc files untouched', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    const customRawJsonc = `// Preserved user comment
{
  "$schema": "./schemas/config.schema.json",
  "workflow": {
    "orchestrator": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-6",
      "baseUrl": "https://open.feishu.cn"
    }
  },
  "development": {
    "coder": {
      "harness": "claude"
    }
  }
}
`;
    fs.writeFileSync(store.paths.configPath, customRawJsonc, 'utf8');
    expect(store.readGlobalConfig().workflow?.orchestrator?.baseUrl).toBe(
      'https://open.feishu.cn',
    );

    const badGlobal = {
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      },
      development: {
        coder: {
          harness: 'unsupported-cli' as unknown as 'codex',
        },
      },
    } satisfies Config;

    expect(() => store.writeGlobalConfig(badGlobal)).toThrowError(SchemaValidationError);
    expect(fs.readFileSync(store.paths.configPath, 'utf8')).toBe(customRawJsonc);
  });

  it('stores local secrets in 0600 ~/.specovo/.env, auto-loads them underneath process.env, and rejects raw secrets in .jsonc files', () => {
    const dotEnvSecret = 'dotenv_feishu_secret_123';
    const overrideEnvSecret = 'process_env_wins_456';
    const rawLlmApiKey = 'sk-ant-api03-supersecretvalue1234567890';

    const store = new SpecovoStore({
      homeDir: specovoHome,
      env: {},
    });
    store.initializeSync({
      initialFeishuConfig: {
        appId: 'cli_global_abc',
        appSecretEnvVar: 'FEISHU_APP_SECRET',
        domain: 'feishu',
        globalAdmins: ['ou_admin_1'],
      },
      initialConfig: {
        workflow: {
          orchestrator: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            apiKeyEnvVar: 'ANTHROPIC_API_KEY',
          },
        },
        development: {
          coder: {
            harness: 'claude',
          },
        },
      },
    });

    expect(store.isGlobalBotConfigured()).toBe(false);

    store.upsertDotEnv({
      FEISHU_APP_SECRET: dotEnvSecret,
      ANTHROPIC_API_KEY: rawLlmApiKey,
    });

    expect(fs.existsSync(store.paths.dotEnvPath)).toBe(true);
    expect(fs.statSync(store.paths.dotEnvPath).mode & 0o777).toBe(0o600);
    expect(store.isGlobalBotConfigured()).toBe(true);
    expect(store.getGlobalBotCredentials()).toEqual({
      appId: 'cli_global_abc',
      appSecret: dotEnvSecret,
      appSecretEnvVar: 'FEISHU_APP_SECRET',
    });
    expect(store.getWorkflowRoleApiKey('orchestrator')).toBe(rawLlmApiKey);
    expect(store.getWorkflowRoleApiKey('subagent')).toBe(rawLlmApiKey);

    // Explicit process.env takes precedence over ~/.specovo/.env
    const storeWithProcessOverride = new SpecovoStore({
      homeDir: specovoHome,
      env: {
        FEISHU_APP_SECRET: overrideEnvSecret,
      },
    });
    expect(storeWithProcessOverride.getGlobalBotCredentials().appSecret).toBe(
      overrideEnvSecret,
    );
    expect(storeWithProcessOverride.getWorkflowRoleApiKey('orchestrator')).toBe(
      rawLlmApiKey,
    );

    // Raw secrets are strictly absent from all .jsonc files and rejected on write
    const serializedFeishu = fs.readFileSync(store.paths.feishuConfigPath, 'utf8');
    const serializedConfig = fs.readFileSync(store.paths.configPath, 'utf8');
    expect(serializedFeishu).not.toContain(dotEnvSecret);
    expect(serializedConfig).not.toContain(rawLlmApiKey);

    expect(() =>
      store.writeFeishuConfig({
        appId: 'cli_global_abc',
        appSecret: dotEnvSecret,
        globalAdmins: [],
      } as unknown as Parameters<typeof store.writeFeishuConfig>[0]),
    ).toThrowError(SecretIsolationError);

    expect(() =>
      store.writeGlobalConfig({
        workflow: {
          orchestrator: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            apiKeyEnvVar: rawLlmApiKey,
          },
        },
        development: { coder: { harness: 'claude' } },
      }),
    ).toThrowError(SecretIsolationError);

    // Unsetting secret in .env triggers MissingSecretEnvError without leaking other env values
    store.upsertDotEnv({ FEISHU_APP_SECRET: null });
    const storeNoSecret = new SpecovoStore({
      homeDir: specovoHome,
      env: { OTHER_SECRET: 'do-not-leak-me' },
    });
    try {
      storeNoSecret.getGlobalBotCredentials();
      expect.unreachable('Expected MissingSecretEnvError');
    } catch (error) {
      expect(error).toBeInstanceOf(MissingSecretEnvError);
      expect((error as MissingSecretEnvError).envVarName).toBe('FEISHU_APP_SECRET');
      expect((error as Error).message).not.toContain('do-not-leak-me');
    }
  });

  it('provisions single global SPECOVO_HOME/lark-home profile with 0700 home, SHA-256 stamp no-op caching, and zero raw secrets in stamp', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    const larkHome = store.paths.larkHomeDir;

    const offlineResult = await ensureGlobalLarkCliProfile({
      larkHomeDir: larkHome,
      appId: 'cli_offline',
    });
    expect(offlineResult.configured).toBe(false);
    expect(offlineResult.larkHomeDir).toBe(larkHome);
    expect(fs.statSync(larkHome).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(larkHome, '.lark-cli'))).toBe(true);
    expect(fs.statSync(path.join(larkHome, '.lark-cli')).mode & 0o777).toBe(0o700);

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

    const stubLarkHome = path.join(sandboxRoot, 'stub-lark-home');
    const rawSecret = 'super-secret-lark-app-key-999';
    const first = await ensureGlobalLarkCliProfile({
      larkHomeDir: stubLarkHome,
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

    const second = await ensureGlobalLarkCliProfile({
      larkHomeDir: stubLarkHome,
      appId: 'cli_stub',
      appSecret: rawSecret,
      brand: 'feishu',
      larkCliBinary: stubBin,
    });
    expect(second.configured).toBe(true);
    expect(fs.readFileSync(stubLog, 'utf8').trim().split('\n')).toHaveLength(2);

    const rotated = await ensureGlobalLarkCliProfile({
      larkHomeDir: stubLarkHome,
      appId: 'cli_stub',
      appSecret: 'rotated-secret-value-456',
      brand: 'feishu',
      larkCliBinary: stubBin,
    });
    expect(rotated.configured).toBe(true);
    expect(fs.readFileSync(stubLog, 'utf8').trim().split('\n')).toHaveLength(4);

    const realLarkBin = resolvePackagedLarkCliBinary();
    if (realLarkBin) {
      const realHome = path.join(sandboxRoot, 'real-lark-home');
      const realRes = await ensureGlobalLarkCliProfile({
        larkHomeDir: realHome,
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
    for (const badDurable of ['../escape', '..', '.', 'a/b', 'a\\b', '']) {
      expect(() => store.paths.dmDurableDir(badDurable)).toThrowError(PathSecurityError);
      expect(() => store.paths.unboundDurableDir(badDurable)).toThrowError(PathSecurityError);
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
      name: 'order-svc',
      repoPath: targetRepoDir,
      chatId: 'oc_order',
      maintainers: ['ou_m1'],
      members: [],
      initialized: true,
    });

    // Legacy hardcoded worktree/dual-repo keys on disk are gracefully stripped on load and never written back!
    const stateFile = store.paths.workflowStatePath('order-svc', 'migrated-task');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          slug: 'migrated-task',
          project: 'order-svc',
          threadId: 'omt_1',
          requesterId: 'ou_m1',
          stage: 'coding',
          specBranch: 'specovo/spec/migrated-task',
          specWorktreePath: '/old-server/.specovo/projects/order-svc/worktrees/migrated-task/spec',
          codeWorktreePath: '/old-server/.specovo/projects/order-svc/worktrees/migrated-task/code',
          specCommitSha: 'deadbeef1',
          revertSpecCommitSha: 'deadbeef2',
          revisionRound: 1,
          flaggedDecisions: [],
          checkedDecisions: [],
          approvalState: {},
          createdAt: '2026-12-19T12:00:00.000Z',
          updatedAt: '2026-12-19T12:00:00.000Z',
        },
        null,
        2,
      ),
      'utf8',
    );
    const loadedMigrated = store.readWorkflowState('order-svc', 'migrated-task');
    expect('specWorktreePath' in loadedMigrated).toBe(false);
    expect('codeWorktreePath' in loadedMigrated).toBe(false);
    expect('specBranch' in loadedMigrated).toBe(false);
    expect('specCommitSha' in loadedMigrated).toBe(false);
    expect('revertSpecCommitSha' in loadedMigrated).toBe(false);

    store.updateWorkflowState('order-svc', 'migrated-task', (cur) => ({
      ...cur,
      branch: 'specovo/migrated-task',
    }));
    const persistedRaw = fs.readFileSync(stateFile, 'utf8');
    expect(persistedRaw).not.toContain('specWorktreePath');
    expect(persistedRaw).not.toContain('codeWorktreePath');
    expect(persistedRaw).not.toContain('/old-server');
    expect(persistedRaw).toContain('specovo/migrated-task');
  });

  it('strips obsolete legacy Bitable keys cleanly on load and persists dashboardCardId / dashboardMessageId', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    // Write pre-upgrade feishu.jsonc with obsolete Bitable tokens
    fs.writeFileSync(
      store.paths.feishuConfigPath,
      JSON.stringify(
        {
          $schema: './schemas/feishu.schema.json',
          appId: 'cli_legacy_upgrade',
          appSecretEnvVar: 'FEISHU_APP_SECRET',
          domain: 'feishu',
          globalAdmins: ['ou_admin_1'],
          globalConfigBaseToken: 'bascn_obsolete',
          globalConfigTableId: 'tbl_obsolete',
        },
        null,
        2,
      ),
      'utf8',
    );
    const loadedFeishu = store.readFeishuConfig();
    expect(loadedFeishu.appId).toBe('cli_legacy_upgrade');
    expect('globalConfigBaseToken' in loadedFeishu).toBe(false);
    expect('globalConfigTableId' in loadedFeishu).toBe(false);

    store.updateFeishuConfig((curr) => ({ ...curr, globalAdmins: [...curr.globalAdmins, 'ou_admin_2'] }));
    const savedFeishuRaw = fs.readFileSync(store.paths.feishuConfigPath, 'utf8');
    expect(savedFeishuRaw).not.toContain('globalConfigBaseToken');
    expect(savedFeishuRaw).not.toContain('globalConfigTableId');

    // Write clean project.jsonc with dashboardCardId / dashboardMessageId (rejecting legacy id/baseBranch)
    store.writeProjectConfig({
      name: 'legacy-proj',
      repoPath: targetRepoDir,
      chatId: 'oc_legacy_chat',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      dashboardCardId: 'card_dash_1',
      dashboardMessageId: 'om_dash_1',
    });
    const loadedProject = store.readProjectConfig('legacy-proj');
    expect(loadedProject.name).toBe('legacy-proj');
    expect(loadedProject.dashboardCardId).toBe('card_dash_1');
    expect(loadedProject.dashboardMessageId).toBe('om_dash_1');

    store.updateProjectConfig('legacy-proj', (curr) => ({ ...curr, cloudDocsRootToken: 'fld_root' }));
    const savedProjectRaw = fs.readFileSync(store.paths.projectConfigPath('legacy-proj'), 'utf8');
    expect(savedProjectRaw).toContain('card_dash_1');
    expect(savedProjectRaw).toContain('om_dash_1');
    expect(savedProjectRaw).toContain('fld_root');

    // Clean workflow state with codeBaseRef / codeTargetBranch
    store.writeWorkflowState({
      slug: 'old-task',
      project: 'legacy-proj',
      threadId: 'omt_old',
      requesterId: 'ou_u1',
      stage: 'merged',
      codeBaseRef: 'dev',
      codeTargetBranch: 'dev',
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:00.000Z',
    });
    const loadedTask = store.readWorkflowState('legacy-proj', 'old-task');
    expect(loadedTask.slug).toBe('old-task');
    expect(loadedTask.codeBaseRef).toBe('dev');
  });

  it('provisions 0700 unified projects/<project>/artifacts/{,attachments,tmp}, reserves workflow slugs "tmp" and "attachments", and persists bounded 0600 state/bot-cards.json summaries', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    await store.initialize();

    store.writeProjectConfig({
      name: 'scratch-proj',
      repoPath: targetRepoDir,
      chatId: 'oc_scratch_chat',
      maintainers: ['ou_m1'],
      members: [],
      initialized: true,
    });

    const artifactsDir = store.paths.artifactsRootDir('scratch-proj');
    const attachmentsDir = store.paths.projectAttachmentsDir('scratch-proj');
    const scratchDir = store.paths.projectScratchTmpDir('scratch-proj');
    expect(artifactsDir).toBe(path.join(specovoHome, 'projects', 'scratch-proj', 'artifacts'));
    expect(attachmentsDir).toBe(path.join(artifactsDir, 'attachments'));
    expect(scratchDir).toBe(path.join(artifactsDir, 'tmp'));

    for (const dir of [artifactsDir, attachmentsDir, scratchDir]) {
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }

    // Reserved slugs "tmp" and "attachments" must be rejected across workflow paths
    for (const reserved of ['tmp', 'attachments'] as const) {
      expect(() => store.paths.workflowArtifactsDir('scratch-proj', reserved)).toThrow(
        PathSecurityError,
      );
      expect(() => store.paths.worktreeDir('scratch-proj', reserved)).toThrow(PathSecurityError);
      expect(() => store.paths.workflowStatePath('scratch-proj', reserved)).toThrow(
        PathSecurityError,
      );
    }

    // Automatic pruning is completely removed from SpecovoStore
    expect('pruneStaleProjectScratchDirs' in store).toBe(false);

    // Per-project CardKit 2.0 bot-cards.json index persists atomically with 0600 permissions,
    // enforces a bounded ring of latest entries, and fails safe on missing/corrupt files.
    const botCardsPath = store.paths.botCardsStatePath('scratch-proj');
    expect(botCardsPath).toBe(
      path.join(specovoHome, 'projects', 'scratch-proj', 'state', 'bot-cards.json'),
    );
    expect(store.getProjectBotCardSummary('scratch-proj', 'om_missing')).toBeUndefined();

    const rec1 = store.recordProjectBotCardSummary(
      'scratch-proj',
      'om_reply_1',
      {
        markdown: 'Implemented unified artifacts directory.',
        senderName: 'SpecOvO',
        kind: 'streaming_reply',
        updatedAt: '2026-12-27T10:00:00.000Z',
      },
      { maxEntries: 3 },
    );
    expect(rec1?.markdown).toBe('Implemented unified artifacts directory.');
    expect(fs.statSync(botCardsPath).mode & 0o777).toBe(0o600);

    store.recordProjectBotCardSummary(
      'scratch-proj',
      'om_appr_1',
      { markdown: 'Plan Review: Add multimodal input', kind: 'approval' },
      { maxEntries: 3 },
    );
    store.recordProjectBotCardSummary(
      'scratch-proj',
      'om_prog_1',
      { markdown: 'Workflow Apply stage active', kind: 'workflow_progress' },
      { maxEntries: 3 },
    );
    // Refresh om_reply_1 so it moves to the newest slot before recording a 4th entry
    store.recordProjectBotCardSummary(
      'scratch-proj',
      'om_reply_1',
      { markdown: 'Updated reply summary', senderName: 'SpecOvO', kind: 'streaming_reply' },
      { maxEntries: 3 },
    );
    store.recordProjectBotCardSummary(
      'scratch-proj',
      'om_merged_1',
      { markdown: 'Merged to main', kind: 'merged_delivery' },
      { maxEntries: 3 },
    );

    // Fresh store instance reads persisted summaries; oldest unrefreshed entry (`om_appr_1`) evicted
    const reopened = new SpecovoStore({ homeDir: specovoHome });
    expect(reopened.getProjectBotCardSummary('scratch-proj', 'om_appr_1')).toBeUndefined();
    expect(reopened.getProjectBotCardSummary('scratch-proj', 'om_prog_1')?.markdown).toBe(
      'Workflow Apply stage active',
    );
    expect(reopened.getProjectBotCardSummary('scratch-proj', 'om_reply_1')).toMatchObject({
      markdown: 'Updated reply summary',
      senderName: 'SpecOvO',
      kind: 'streaming_reply',
    });
    expect(reopened.getProjectBotCardSummary('scratch-proj', 'om_merged_1')?.markdown).toBe(
      'Merged to main',
    );

    // Corrupt file fails safe without throwing
    fs.writeFileSync(botCardsPath, '{ broken json', 'utf8');
    const corruptWarnings: string[] = [];
    expect(
      reopened.getProjectBotCardSummary('scratch-proj', 'om_reply_1', (msg) =>
        corruptWarnings.push(msg),
      ),
    ).toBeUndefined();
    expect(corruptWarnings.length).toBeGreaterThan(0);

    // Subsequent record recovers cleanly over corrupt file
    reopened.recordProjectBotCardSummary('scratch-proj', 'om_recovered', {
      markdown: 'Recovered cleanly',
    });
    expect(reopened.getProjectBotCardSummary('scratch-proj', 'om_recovered')?.markdown).toBe(
      'Recovered cleanly',
    );
  });
});

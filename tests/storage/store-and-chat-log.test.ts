import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  GLOBAL_CONFIG_SCHEMA_REF,
  MissingSecretEnvError,
  PathSecurityError,
  PROJECT_CONFIG_SCHEMA_REF,
  resolveSpecovoHome,
  SchemaValidationError,
  SecretIsolationError,
  SpecovoStore,
  StorageError,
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

describe('SpecovoStore 3-tier local state, slot inheritance, secret isolation, and chat-log search', () => {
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

  it('resolves SPECOVO_HOME defaulting to ~/.specovo/ or custom env override and creates zero files in target repo', async () => {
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

    // Flattened layout assertions: `projects/<id>/spec`, `projects/<id>/state/<slug>.jsonc`, and `skills/`
    expect(fs.existsSync(store.paths.skillsDir)).toBe(true);
    expect(store.paths.specRepoDir('order-svc')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'spec'),
    );
    expect(store.paths.taskStatePath('order-svc', 'bootstrap-auth')).toBe(
      path.join(specovoHome, 'projects', 'order-svc', 'state', 'bootstrap-auth.jsonc'),
    );
    expect(fs.existsSync(store.paths.taskStatePath('order-svc', 'bootstrap-auth'))).toBe(true);

    // Zero Target-Repository Pollution check: targetRepoDir has ONLY README.md!
    expect(fs.readdirSync(targetRepoDir)).toEqual(['README.md']);
  });

  it('rejects invalid schema payloads before disk mutation leaving existing .jsonc files untouched', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    // Write valid comment-annotated config.jsonc on disk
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

    // Attempt to overwrite config.jsonc with an unknown CLI engine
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

    // Existing file on disk MUST remain byte-for-byte untouched!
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

    // Task overrides coder -> "cc-opus", omits reviewer -> inherits "codex"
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

    // Verify $schema pointers in persisted project.jsonc and task.jsonc
    expect(store.readProjectConfig('order-svc').$schema).toBe(PROJECT_CONFIG_SCHEMA_REF);
    expect(store.readTaskState('order-svc', 'fix-auth').$schema).toBe(
      TASK_STATE_SCHEMA_REF,
    );

    // Dangling preset reference rejected on writeProjectConfig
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

    // Even if a user manually edits task.jsonc on disk to a dangling preset,
    // resolveExecutionSlots catches and rejects it naming the allowed keys.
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

    // Resolve credentials from startup env
    expect(store.getProjectBotCredentials('order-svc')).toEqual({
      appId: 'cli_a1b2c3',
      appSecret: rawAppSecret,
    });
    expect(store.getOrchestratorApiKey()).toBe(rawLlmApiKey);

    // Verify zero raw secret values ever touch disk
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

    // Reject payloads attempting to embed forbidden secret keys or raw secret values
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

    // Reject stuffing a raw secret into appSecretEnvVar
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

    // Missing secret env throws MissingSecretEnvError without leaking other env values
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

  it('appends group chat logs into daily YYYY-MM-DD.jsonl files and queries by keyword, regex, time window, sender, and onlyBotMentions', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    store.writeProjectConfig({
      id: 'order-svc',
      repoPath: targetRepoDir,
      baseBranch: 'main',
      appId: 'cli_order',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      chatId: 'oc_order',
      maintainers: ['ou_alice'],
      members: ['ou_bob', 'ou_carol'],
      initialized: true,
      defaults: { coder: 'cc', reviewer: 'codex' },
    });

    // Day 1: main-group casual discussion + first @Bot thread
    store.appendChatLogSync('order-svc', {
      messageId: 'om_1',
      senderId: 'ou_bob',
      senderName: 'Bob',
      isBotMention: false,
      text: 'The CSV export drops UTF-8 BOM headers for Excel users.',
      timestamp: '2026-12-18T09:15:00.000Z',
    });
    store.appendChatLogSync('order-svc', {
      messageId: 'om_2',
      threadId: 'omt_csv',
      senderId: 'ou_bob',
      senderName: 'Bob',
      isBotMention: true,
      text: '@Bot fix CSV export UTF-8 BOM issue discussed earlier',
      timestamp: '2026-12-18T09:20:00.000Z',
    });
    await store.appendChatLog('order-svc', {
      messageId: 'om_3',
      threadId: 'omt_csv',
      senderId: 'ou_alice',
      senderName: 'Alice',
      isBotMention: false,
      text: 'Make sure timestamps stay in ISO-8601 UTC.',
      timestamp: '2026-12-18T09:25:00.000Z',
    });

    // Day 2: second @Bot thread + main-group chatter
    await store.appendChatLog('order-svc', {
      messageId: 'om_4',
      threadId: 'omt_refund',
      senderId: 'ou_carol',
      senderName: 'Carol',
      isBotMention: true,
      text: '@Bot add batch refund endpoint with idempotency key',
      timestamp: '2026-12-19T14:00:00.000Z',
    });
    await store.appendChatLog('order-svc', {
      messageId: 'om_5',
      senderId: 'ou_alice',
      isBotMention: false,
      text: 'Lunch anyone?',
      timestamp: '2026-12-19T15:00:00.000Z',
    });

    // Verify daily .jsonl files exist
    expect(fs.existsSync(store.paths.chatLogFilePath('order-svc', '2026-12-18'))).toBe(
      true,
    );
    expect(fs.existsSync(store.paths.chatLogFilePath('order-svc', '2026-12-19'))).toBe(
      true,
    );

    // Link a task to omt_refund to test listRecentBotInvocations stage enrichment
    store.writeTaskState({
      slug: 'batch-refund',
      projectId: 'order-svc',
      threadId: 'omt_refund',
      requesterId: 'ou_carol',
      stage: 'plan_review',
      revisionRound: 1,
      flaggedDecisions: [],
      checkedDecisions: [],
      approvalState: {},
      createdAt: '2026-12-19T14:00:00.000Z',
      updatedAt: '2026-12-19T14:10:00.000Z',
    });

    // Query 1: keyword search across days ("csv")
    const csvQuery = store.queryChatLogSync('order-svc', { keyword: 'csv' });
    expect(csvQuery.entries.map((e) => e.messageId)).toEqual(['om_1', 'om_2']);
    expect(csvQuery.recentBotThreads).toHaveLength(2);
    expect(csvQuery.recentBotThreads[0]?.threadId).toBe('omt_refund');
    expect(csvQuery.recentBotThreads[1]?.threadId).toBe('omt_csv');
    expect(csvQuery.recentBotThreads[1]?.messageCount).toBe(2);

    // Query 2: onlyBotMentions: true
    const botMentions = await store.queryChatLog('order-svc', {
      onlyBotMentions: true,
    });
    expect(botMentions.entries.map((e) => e.messageId)).toEqual(['om_2', 'om_4']);

    // Query 3: regex + time-window (`since`/`until`) + sender filter
    const regexQuery = store.queryChatLogSync('order-svc', {
      regex: 'ISO-\\d{4}',
      since: '2026-12-18T09:21:00.000Z',
      until: '2026-12-18T10:00:00.000Z',
      senderId: 'ou_alice',
    });
    expect(regexQuery.entries.map((e) => e.messageId)).toEqual(['om_3']);

    // Query 4: ChatLogSearchPort compatibility (`search` + `listRecentBotInvocations`)
    expect(store.search('order-svc', { keyword: 'refund' }).map((e) => e.messageId)).toEqual([
      'om_4',
    ]);
    const invocations = store.listRecentBotInvocations('order-svc');
    expect(invocations[0]).toEqual({
      threadId: 'omt_refund',
      senderName: 'Carol',
      summary: '@Bot add batch refund endpoint with idempotency key',
      timestamp: '2026-12-19T14:00:00.000Z',
      stage: 'plan_review',
    });

    // Update project roles helper (FeishuProjectStoreAdapter compatibility)
    store.updateProjectRoles('order-svc', {
      maintainers: ['ou_alice', 'ou_bob'],
      members: ['ou_carol'],
    });
    expect(store.getProject('order-svc')?.maintainers).toEqual(['ou_alice', 'ou_bob']);
    expect(store.getProject('nonexistent')).toBeUndefined();

    // Reject invalid regex syntax cleanly
    expect(() =>
      store.queryChatLogSync('order-svc', { regex: '[unclosed-group' }),
    ).toThrowError(StorageError);
  });

  it('enforces strict path traversal, partial-prefix boundary, and target-repo isolation guards', () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();

    // Traversal sequences and hidden dot-segments rejected
    for (const badId of ['../escape', '..', 'a/b', 'a\\b', '.hidden', '']) {
      expect(() => assertSafeIdentifier(badId, 'projectId')).toThrowError(
        PathSecurityError,
      );
      expect(() => store.paths.projectDir(badId)).toThrowError(PathSecurityError);
    }

    // Partial-prefix sibling directory bypass (`/tmp/foo-evil` vs `/tmp/foo`) rejected!
    const siblingMalicious = `${specovoHome}-malicious/config.jsonc`;
    expect(() => assertPathWithinBoundary(specovoHome, siblingMalicious)).toThrowError(
      PathSecurityError,
    );

    // Target repo overlapping SPECOVO_HOME rejected in both directions
    expect(() => assertTargetRepoIsolated(specovoHome, specovoHome)).toThrowError(
      PathSecurityError,
    );
    expect(() =>
      assertTargetRepoIsolated(specovoHome, path.join(specovoHome, 'projects', 'p1')),
    ).toThrowError(PathSecurityError);
    expect(() =>
      assertTargetRepoIsolated(path.join(targetRepoDir, '.specovo'), targetRepoDir),
    ).toThrowError(PathSecurityError);

    // Task worktree path pointing inside targetRepoDir (outside SPECOVO_HOME) rejected!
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

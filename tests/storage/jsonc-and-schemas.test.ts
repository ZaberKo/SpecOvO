import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertGlobalBaselineConfig,
  atomicWriteFile,
  atomicWriteFileSync,
  buildJsonSchemaDocument,
  ConfigSchema,
  createSpecovoPaths,
  emitJsonSchemasSync,
  FeishuConfigSchema,
  JsoncParseError,
  parseJsonc,
  ProjectConfigSchema,
  SchemaValidationError,
  SessionFeishuCursorSchema,
  SpecovoStore,
  serializeJsonc,
  stripJsoncComments,
  WORKFLOW_STAGES,
  WorkflowStateSchema,
  validateWithSchema,
  type Config,
  type FeishuConfig,
  type ProjectConfig,
  type WorkflowState,
} from '../../src/storage/index.js';

describe('JSONC parser, serializer, TypeBox + node:assert validator, and atomic persistence', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'specovo-jsonc-test-'));
  });

  afterEach(() => {
    const cleanDir = (dirPath: string): void => {
      if (!fs.existsSync(dirPath)) return;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          cleanDir(full);
        } else {
          fs.unlinkSync(full);
        }
      }
      fs.rmdirSync(dirPath);
    };
    cleanDir(tempDir);
  });

  it('strips // and /* */ comments and trailing commas without corrupting URLs or comment-like tokens inside strings', () => {
    const rawJsonc = `\uFEFF// Leading single-line comment with https://ignored.example.com
{
  /* Multi-line block comment
   * mentioning /* nested markers and // slashes
   */
  "$schema": "./schemas/config.schema.json",
  "workflow": {
    "orchestrator": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-6",
      "apiKeyEnvVar": "ANTHROPIC_API_KEY",
      "baseUrl": "https://open.feishu.cn/open-apis/*v1*//keep-me?list=[1, ]",
    },
    "subagent": {
      "thinkingLevel": "low",
      "maxTurns": 20,
      "compaction": {
        "enabled": true,
        "reserveTokens": 24000,
      },
    },
  },
  "development": {
    "coder": {
      "harness": "claude",
      "model": "claude-sonnet-4-6",
      "permission": "auto",
      "args": ["--append-system-prompt", "Keep // and /* literal */ and \\"//escaped\\" intact\\\\"], // trailing comma
    },
  },
}
`;

    const parsed = parseJsonc<Config>(rawJsonc, 'config.jsonc');
    const validated = validateWithSchema(ConfigSchema, parsed, 'Config');
    assertGlobalBaselineConfig(validated, 'config.jsonc');

    expect(validated.workflow?.orchestrator?.baseUrl).toBe(
      'https://open.feishu.cn/open-apis/*v1*//keep-me?list=[1, ]',
    );
    expect(validated.workflow?.subagent?.compaction?.reserveTokens).toBe(24000);
    expect(validated.development?.coder?.args).toEqual([
      '--append-system-prompt',
      'Keep // and /* literal */ and "//escaped" intact\\',
    ]);
  });

  it('preserves line numbers when comments are stripped and rejects unterminated block comments', () => {
    const withUnterminatedBlock = `{\n  "a": 1,\n  /* unterminated block comment\n  "b": 2\n}`;
    expect(() => stripJsoncComments(withUnterminatedBlock, 'broken.jsonc')).toThrowError(
      JsoncParseError,
    );

    try {
      stripJsoncComments(withUnterminatedBlock, 'broken.jsonc');
    } catch (err) {
      expect(err).toBeInstanceOf(JsoncParseError);
      const parseErr = err as JsoncParseError;
      expect(parseErr.sourcePath).toBe('broken.jsonc');
      expect(parseErr.line).toBe(3);
      expect(parseErr.column).toBe(3);
    }

    expect(() => parseJsonc('{ "a": [1, , 2] }', 'bad-array.jsonc')).toThrowError(
      JsoncParseError,
    );
  });

  it('serializes JSONC with $schema first and header comments cleanly', () => {
    const serialized = serializeJsonc(
      {
        id: 'order-svc',
        $schema: 'old-ref',
      },
      {
        schemaRef: '../../schemas/project.schema.json',
        headerComments: ['Line 1', 'Line 2'],
      },
    );

    expect(
      serialized.startsWith(
        '// Line 1\n// Line 2\n{\n  "$schema": "../../schemas/project.schema.json"',
      ),
    ).toBe(true);
    expect(parseJsonc(serialized)).toEqual({
      $schema: '../../schemas/project.schema.json',
      id: 'order-svc',
    });
  });

  it('emits pure JSON Schema Draft 2020-12 files for feishu, config, project, and task without ~kind metadata', () => {
    const paths = createSpecovoPaths(tempDir);
    const emitted = emitJsonSchemasSync(paths);

    for (const schemaPath of [
      emitted.feishuSchemaPath,
      emitted.configSchemaPath,
      emitted.projectSchemaPath,
      emitted.taskSchemaPath,
    ]) {
      expect(fs.existsSync(schemaPath)).toBe(true);
      const raw = fs.readFileSync(schemaPath, 'utf8');
      expect(raw).not.toContain('"~kind"');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      expect(parsed.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(parsed.type).toBe('object');
      expect(parsed.additionalProperties).toBe(false);
    }

    const taskSchemaDoc = buildJsonSchemaDocument(WorkflowStateSchema);
    expect(taskSchemaDoc.$id).toBe('https://specovo.internal/schemas/task.schema.json');
  });

  it('validates feishu.jsonc, symmetric config.jsonc (rejecting unknown harness & maxReworkRounds), decoupled project.jsonc, and task.jsonc', () => {
    // 1. FeishuConfigSchema
    const validFeishu: FeishuConfig = {
      appId: 'cli_global_bot',
      appSecretEnvVar: 'FEISHU_APP_SECRET',
      domain: 'feishu',
      globalAdmins: ['ou_global_admin_1'],
    };
    expect(
      validateWithSchema(FeishuConfigSchema, validFeishu, 'FeishuConfig').appId,
    ).toBe('cli_global_bot');

    // 2. Reject unknown harness in symmetric ConfigSchema (claude | codex | agy | pi only)
    const invalidHarnessCfg = {
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      },
      development: {
        coder: {
          harness: 'unknown-cli',
        },
      },
    };
    expect(() =>
      validateWithSchema(ConfigSchema, invalidHarnessCfg, 'Config'),
    ).toThrowError(SchemaValidationError);

    // 3. Reject legacy `maxReworkRounds` or legacy `agents`/`orchestrator` keys
    expect(() =>
      validateWithSchema(
        ConfigSchema,
        {
          workflow: {
            orchestrator: {
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              maxReworkRounds: 3,
            },
          },
        },
        'Config',
      ),
    ).toThrowError(SchemaValidationError);

    expect(() =>
      validateWithSchema(
        ConfigSchema,
        {
          agents: { cc: { cli: 'claude' } },
        },
        'Config',
      ),
    ).toThrowError(SchemaValidationError);

    // 4. Both global config and partial project override config validate against the exact same ConfigSchema!
    const projectOverrideOnly: Config = {
      workflow: {
        idleTimeoutMinutes: 60,
      },
      development: {
        herdrIdleTimeoutMinutes: 0,
        coder: {
          harness: 'pi',
          model: 'openai-codex/gpt-5',
          thinkingLevel: 'high',
        },
      },
    };
    const validatedOverride = validateWithSchema(ConfigSchema, projectOverrideOnly, 'Config');
    expect(validatedOverride.workflow?.idleTimeoutMinutes).toBe(60);
    expect(validatedOverride.development?.herdrIdleTimeoutMinutes).toBe(0);
    expect(validatedOverride.development?.coder?.harness).toBe('pi');
    // Negative idle timeouts are rejected by ConfigSchema
    expect(() =>
      validateWithSchema(
        ConfigSchema,
        { workflow: { idleTimeoutMinutes: -1 } },
        'Config',
      ),
    ).toThrowError(SchemaValidationError);
    expect(() =>
      validateWithSchema(
        ConfigSchema,
        { development: { herdrIdleTimeoutMinutes: -5 } },
        'Config',
      ),
    ).toThrowError(SchemaValidationError);
    // While assertGlobalBaselineConfig rejects incomplete global config missing workflow.orchestrator
    expect(() => assertGlobalBaselineConfig(projectOverrideOnly)).toThrowError(
      SchemaValidationError,
    );

    // 5. Decoupled ProjectConfigSchema rejects legacy per-project appId/appSecretEnvVar/defaults
    const missingNameProject = {
      repoPath: '/srv/repos/order-svc',
      chatId: 'oc_chat_1',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
    };
    try {
      validateWithSchema(
        ProjectConfigSchema,
        missingNameProject,
        'ProjectConfig',
      );
      expect.unreachable('Should have failed ProjectConfig validation');
    } catch (error) {
      const validationErr = error as SchemaValidationError;
      expect(validationErr.issues.map((i) => i.path)).toContain('/name');
    }

    expect(() =>
      validateWithSchema(
        ProjectConfigSchema,
        {
          name: 'order-svc',
          repoPath: '/srv/repos/order-svc',
          appId: 'cli_legacy_mode_b',
          chatId: 'oc_chat_1',
          maintainers: ['ou_m1'],
          members: ['ou_u1'],
          initialized: true,
        },
        'ProjectConfig',
      ),
    ).toThrowError(SchemaValidationError);

    const validProject: ProjectConfig = {
      name: 'order-svc',
      repoPath: '/srv/repos/order-svc',
      chatId: 'oc_chat_1',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      boardDocToken: 'doxcnBoard123',
      boardChatTabId: 'tab_board_1',
    };
    const validatedProject = validateWithSchema(
      ProjectConfigSchema,
      validProject,
      'ProjectConfig',
    );
    expect(validatedProject.name).toBe('order-svc');
    expect(validatedProject.boardDocToken).toBe('doxcnBoard123');
    expect(validatedProject.boardChatTabId).toBe('tab_board_1');

    // Reject obsolete id / baseBranch fields (zero legacy compat shims)
    expect(() =>
      validateWithSchema(
        ProjectConfigSchema,
        { ...validProject, id: 'order-svc', baseBranch: 'main' },
        'ProjectConfig',
      ),
    ).toThrowError(SchemaValidationError);

    // 6. WorkflowStateSchema supports structured coder/reviewer partial overrides, single-repo branch/card/doc fields, and rejects hardcoded worktree paths
    expect(WORKFLOW_STAGES).toHaveLength(12);
    expect(WORKFLOW_STAGES).toContain('finished');
    for (const stage of WORKFLOW_STAGES) {
      const taskCandidate: WorkflowState = {
        slug: 'add-csv-export',
        project: 'order-svc',
        branch: 'specovo/add-csv-export',
        codeBaseRef: 'dev',
        codeBaseSha: 'deadbeef',
        codeTargetBranch: 'dev',
        approvalCardId: 'card_approval_1',
        approvalCardMessageId: 'om_approval_1',
        planDocToken: 'doxcnPlan1',
        acceptanceDocToken: 'doxcnAcc1',
        threadId: 'omt_thread_1',
        requesterId: 'ou_u1',
        stage,
        coder: {
          harness: 'pi',
          model: 'openai-codex/gpt-5',
          thinkingLevel: 'high',
        },
        reviewer: {
          harness: 'codex',
        },
        revisionRound: 1,
        riskTier: 'yellow',
        flaggedDecisions: ['30s export timeout default'],
        checkedDecisions: [],
        approvalState: {
          gate1: {
            status: 'pending',
          },
        },
        createdAt: '2026-12-19T12:00:00.000Z',
        updatedAt: '2026-12-19T12:05:00.000Z',
      };
      const validatedTask = validateWithSchema(
        WorkflowStateSchema,
        taskCandidate,
        'WorkflowState',
      );
      expect(validatedTask.stage).toBe(stage);
      expect(validatedTask.coder?.harness).toBe('pi');
      expect(validatedTask.branch).toBe('specovo/add-csv-export');
    }

    // Legacy hardcoded worktree paths & dual-repo spec commit fields are disallowed in WorkflowStateSchema
    for (const legacyField of [
      { specWorktreePath: '/tmp/wt/spec' },
      { codeWorktreePath: '/tmp/wt/code' },
      { specBranch: 'specovo/spec/add-csv-export' },
      { specCommitSha: 'abcdef1234' },
      { revertSpecCommitSha: '1234abcdef' },
    ]) {
      expect(() =>
        validateWithSchema(
          WorkflowStateSchema,
          {
            slug: 'add-csv-export',
            project: 'order-svc',
            threadId: 'omt_thread_1',
            requesterId: 'ou_u1',
            stage: 'intake',
            revisionRound: 0,
            flaggedDecisions: [],
            checkedDecisions: [],
            approvalState: {},
            createdAt: '2026-12-19T12:00:00.000Z',
            updatedAt: '2026-12-19T12:05:00.000Z',
            ...legacyField,
          },
          'WorkflowState',
        ),
      ).toThrowError(SchemaValidationError);
    }
  });

  it('writes files atomically via same-directory temp file + rename and leaves existing file intact on failure', async () => {
    const targetFile = path.join(tempDir, 'nested', 'state.jsonc');

    atomicWriteFileSync(targetFile, '{"version": 1}\n');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"version": 1}\n');

    await atomicWriteFile(targetFile, '{"version": 2}\n');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"version": 2}\n');

    const nestedEntries = fs.readdirSync(path.dirname(targetFile));
    expect(nestedEntries).toEqual(['state.jsonc']);

    const stat = fs.statSync(targetFile);
    expect(stat.mode & 0o777).toBe(0o600);

    const conflictDirTarget = path.join(tempDir, 'dir-conflict');
    fs.mkdirSync(conflictDirTarget);
    expect(() => atomicWriteFileSync(conflictDirTarget, '{"bad": true}\n')).toThrow();
    const rootEntries = fs.readdirSync(tempDir);
    expect(rootEntries.some((name) => name.includes('.tmp-'))).toBe(false);
  });

  it('persists co-located 0600 cursor.json and run/active-streams.json without message bodies and fails safe on corruption', () => {
    const store = new SpecovoStore({ homeDir: tempDir });

    const threadCursor = store.advanceThreadCursor('alpha', 'thread_om_root_1', {
      lastMessageId: 'om_101',
      lastCreateTimeMs: 1_766_650_000_000,
      feishuThreadId: 'omt_thread_1',
    });
    expect(threadCursor.lastMessageId).toBe('om_101');
    expect(threadCursor.feishuThreadId).toBe('omt_thread_1');
    const threadCursorPath = store.paths.threadCursorPath('alpha', 'thread_om_root_1');
    expect(fs.statSync(threadCursorPath).mode & 0o777).toBe(0o600);

    // Reject extra fields such as message body text in SessionFeishuCursorSchema
    expect(() =>
      validateWithSchema(
        SessionFeishuCursorSchema,
        {
          lastMessageId: 'om_101',
          lastCreateTimeMs: 1_766_650_000_000,
          updatedAt: new Date().toISOString(),
          text: 'forbidden body storage',
        },
        'SessionFeishuCursor',
      ),
    ).toThrowError(SchemaValidationError);

    // Out-of-order older timestamp does not regress cursor watermark while preserving feishuThreadId
    const nonRegressed = store.advanceThreadCursor('alpha', 'thread_om_root_1', {
      lastMessageId: 'om_100',
      lastCreateTimeMs: 1_766_649_000_000,
    });
    expect(nonRegressed.lastMessageId).toBe('om_101');
    expect(nonRegressed.lastCreateTimeMs).toBe(1_766_650_000_000);
    expect(nonRegressed.feishuThreadId).toBe('omt_thread_1');

    // DM cursor co-locates inside durable/dm/<base64url(openId)>/cursor.json
    const dmCursor = store.advanceDmCursor('ou_admin_1', {
      lastMessageId: 'om_dm_1',
      lastCreateTimeMs: 1_766_650_100_000,
      chatId: 'oc_p2p_admin_1',
    });
    expect(dmCursor.chatId).toBe('oc_p2p_admin_1');
    expect(store.readDmCursor('ou_admin_1')?.lastMessageId).toBe('om_dm_1');

    // Corrupt cursor fails safe (undefined + warning callback)
    fs.writeFileSync(threadCursorPath, '{truncated-json', { mode: 0o600 });
    const warnings: string[] = [];
    expect(store.readThreadCursor('alpha', 'thread_om_root_1', (w) => warnings.push(w))).toBeUndefined();
    expect(warnings).toHaveLength(1);

    // Active-streams ledger upsert, 0600 permissions, partial salvage, and removal
    store.upsertActiveStream({
      key: 'bound_group:alpha:omt_thread_1',
      scope: 'bound_group',
      projectId: 'alpha',
      threadId: 'omt_thread_1',
      cardId: 'card_live_1',
      messageId: 'om_reply_1',
      lastSequence: 4,
      startedAt: '2026-12-25T10:00:00.000Z',
      updatedAt: '2026-12-25T10:00:05.000Z',
    });
    expect(fs.statSync(store.paths.activeStreamsPath).mode & 0o777).toBe(0o600);
    expect(store.readActiveStreams()).toHaveLength(1);

    store.removeActiveStream({ cardId: 'card_live_1' });
    expect(store.readActiveStreams()).toEqual([]);

    // Truncated active-streams.json fails safe with []
    fs.writeFileSync(store.paths.activeStreamsPath, '{"version":1,"streams":[{broken', { mode: 0o600 });
    const streamWarnings: string[] = [];
    expect(store.readActiveStreams((w) => streamWarnings.push(w))).toEqual([]);
    expect(streamWarnings).toHaveLength(1);
  });
});

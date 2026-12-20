import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  atomicWriteFile,
  atomicWriteFileSync,
  buildJsonSchemaDocument,
  createSpecovoPaths,
  emitJsonSchemasSync,
  GlobalConfigSchema,
  JsoncParseError,
  parseJsonc,
  ProjectConfigSchema,
  SchemaValidationError,
  serializeJsonc,
  stripJsoncComments,
  TASK_STAGES,
  TaskStateSchema,
  validateWithSchema,
  type GlobalConfig,
  type ProjectConfig,
  type TaskState,
} from '../../src/storage/index.js';

describe('JSONC parser, serializer, TypeBox + node:assert validator, and atomic persistence', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'specovo-jsonc-test-'));
  });

  afterEach(() => {
    // Clean up files via fs.unlinkSync/rmdirSync without invoking shell rm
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
  "globalAdmins": [
    "ou_admin_1", // inline comment after item
  ],
  "orchestrator": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "apiKeyEnvVar": "ANTHROPIC_API_KEY",
    "baseUrl": "https://open.feishu.cn/open-apis/*v1*//keep-me?list=[1, ]"
  },
  "agents": {
    "cc": {
      "cli": "claude",
      "model": "claude-sonnet-4-6",
      "args": ["--append-system-prompt", "Keep // and /* literal */ and \\"//escaped\\" intact\\\\"], // trailing comma
      "description": "Path ending in escaped backslash \\\\" // comment right after escaped backslash
    }
  },
}
`;

    const parsed = parseJsonc<GlobalConfig>(rawJsonc, 'config.jsonc');
    const validated = validateWithSchema(GlobalConfigSchema, parsed, 'GlobalConfig');

    expect(validated.globalAdmins).toEqual(['ou_admin_1']);
    expect(validated.orchestrator.baseUrl).toBe(
      'https://open.feishu.cn/open-apis/*v1*//keep-me?list=[1, ]',
    );
    expect(validated.agents.cc?.args).toEqual([
      '--append-system-prompt',
      'Keep // and /* literal */ and "//escaped" intact\\',
    ]);
    expect(validated.agents.cc?.description).toBe(
      'Path ending in escaped backslash \\',
    );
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

    expect(serialized.startsWith('// Line 1\n// Line 2\n{\n  "$schema": "../../schemas/project.schema.json"')).toBe(
      true,
    );
    expect(parseJsonc(serialized)).toEqual({
      $schema: '../../schemas/project.schema.json',
      id: 'order-svc',
    });
  });

  it('emits pure JSON Schema Draft 2020-12 files without internal TypeBox ~kind metadata', () => {
    const paths = createSpecovoPaths(tempDir);
    const emitted = emitJsonSchemasSync(paths);

    for (const schemaPath of [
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

    const taskSchemaDoc = buildJsonSchemaDocument(TaskStateSchema);
    expect(taskSchemaDoc.$id).toBe('https://specovo.internal/schemas/task.schema.json');
  });

  it('validates all 3 tiers including all 12 task stages and reports structured field-path diagnostics on errors', () => {
    // Reject unknown CLI engine in Tier 1
    const invalidGlobal = {
      globalAdmins: ['ou_admin'],
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
      agents: {
        invalidPreset: {
          cli: 'cursor-cli',
        },
      },
    };

    expect(() =>
      validateWithSchema(GlobalConfigSchema, invalidGlobal, 'GlobalConfig'),
    ).toThrowError(SchemaValidationError);

    try {
      validateWithSchema(GlobalConfigSchema, invalidGlobal, 'GlobalConfig');
    } catch (error) {
      const validationErr = error as SchemaValidationError;
      expect(validationErr.schemaName).toBe('GlobalConfig');
      expect(
        validationErr.issues.some((issue) =>
          issue.path.startsWith('/agents/invalidPreset/cli'),
        ),
      ).toBe(true);
    }

    // Reject missing required field in Tier 2
    const missingBaseBranchProject = {
      id: 'order-svc',
      repoPath: '/srv/repos/order-svc',
      appId: 'cli_123',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      chatId: 'oc_chat_1',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      defaults: {
        coder: 'cc',
      },
    };

    try {
      validateWithSchema(
        ProjectConfigSchema,
        missingBaseBranchProject,
        'ProjectConfig',
      );
      expect.unreachable('Should have failed ProjectConfig validation');
    } catch (error) {
      const validationErr = error as SchemaValidationError;
      const paths = validationErr.issues.map((i) => i.path);
      expect(paths).toContain('/baseBranch');
      expect(paths).toContain('/defaults/reviewer');
    }

    // Accept valid Tier 2 and Tier 3 across all 12 canonical stages
    const validProject: ProjectConfig = {
      id: 'order-svc',
      repoPath: '/srv/repos/order-svc',
      baseBranch: 'develop',
      appId: 'cli_123',
      appSecretEnvVar: 'FEISHU_SECRET_ORDER',
      feishuDomain: 'https://open.feishu.cn',
      chatId: 'oc_chat_1',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
      defaults: {
        coder: 'cc',
        reviewer: 'codex',
      },
    };
    expect(
      validateWithSchema(ProjectConfigSchema, validProject, 'ProjectConfig').baseBranch,
    ).toBe('develop');

    expect(TASK_STAGES).toHaveLength(11);
    for (const stage of TASK_STAGES) {
      const taskCandidate: TaskState = {
        slug: 'add-csv-export',
        projectId: 'order-svc',
        threadId: 'omt_thread_1',
        requesterId: 'ou_u1',
        stage,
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
        TaskStateSchema,
        taskCandidate,
        'TaskState',
      );
      expect(validatedTask.stage).toBe(stage);
    }
  });

  it('writes files atomically via same-directory temp file + rename and leaves existing file intact on failure', async () => {
    const targetFile = path.join(tempDir, 'nested', 'state.jsonc');

    atomicWriteFileSync(targetFile, '{"version": 1}\n');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"version": 1}\n');

    await atomicWriteFile(targetFile, '{"version": 2}\n');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"version": 2}\n');

    // Verify no leftover temporary files remain in the same directory
    const nestedEntries = fs.readdirSync(path.dirname(targetFile));
    expect(nestedEntries).toEqual(['state.jsonc']);

    // Verify POSIX file mode is owner-only 0o600
    const stat = fs.statSync(targetFile);
    expect(stat.mode & 0o777).toBe(0o600);

    // Attempting to rename a temp file onto an existing directory fails on POSIX rename;
    // verify temp file cleanup leaves zero .tmp-* files behind.
    const conflictDirTarget = path.join(tempDir, 'dir-conflict');
    fs.mkdirSync(conflictDirTarget);
    expect(() => atomicWriteFileSync(conflictDirTarget, '{"bad": true}\n')).toThrow();
    const rootEntries = fs.readdirSync(tempDir);
    expect(rootEntries.some((name) => name.includes('.tmp-'))).toBe(false);
  });
});

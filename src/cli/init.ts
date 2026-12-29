import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_CONFIG_SCHEMA_REF,
  PROJECT_OVERRIDE_CONFIG_SCHEMA_REF,
  SpecovoStore,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  type CodingHarness,
  type Config,
} from '../storage/index.js';
import { atomicWriteFileSync } from '../storage/jsonc.js';
import { sanitizeTerminalText } from './format.js';

export interface RunInitOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly projectId?: string;
  readonly repoPath?: string;
  readonly chatId?: string;
  readonly withOverrideConfig?: boolean;
  readonly coderHarness?: CodingHarness;
  readonly reviewerHarness?: CodingHarness;
}

export interface InitReport {
  readonly specovoHome: string;
  readonly feishuConfigPath: string;
  readonly feishuConfigCreated: boolean;
  readonly configPath: string;
  readonly configCreated: boolean;
  readonly schemasEmitted: readonly string[];
  readonly projectPath?: string;
  readonly projectCreated?: boolean;
  readonly projectUpdated?: boolean;
  readonly projectOverrideConfigPath?: string;
  readonly projectOverrideConfigCreated?: boolean;
}

function deriveProjectIdFromRepoPath(repoPath: string): string {
  const base = path.basename(path.resolve(repoPath));
  const sanitized = base
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 128);
  return assertSafeIdentifier(sanitized || 'project', 'projectId');
}

function renderProjectBindingTemplateJsonc(params: {
  readonly projectName: string;
  readonly repoPath: string;
  readonly chatId: string;
}): string {
  const lines = [
    '// SpecOvO Per-Project Repository & Feishu Group Binding',
    '// Per-project workflow/development overrides live in ./config.jsonc (same schema as ~/.specovo/config.jsonc).',
    '{',
    `  "$schema": ${JSON.stringify(PROJECT_CONFIG_SCHEMA_REF)},`,
    `  "name": ${JSON.stringify(params.projectName)},`,
    '  // Absolute path to the local Git repository on this Linux host',
    `  "repoPath": ${JSON.stringify(params.repoPath)},`,
    '  // Bound Feishu/Lark group chat ID (oc_...) routed by the global Feishu Bot',
    `  "chatId": ${JSON.stringify(params.chatId)},`,
    '  // Synced automatically from the Feishu group roster (Owner + Group Admins = Maintainers)',
    '  "maintainers": [],',
    '  "members": [],',
    '  // Set to true once the project has been initialized via SpecOvO',
    '  "initialized": false',
    '}',
    '',
  ];
  return lines.join('\n');
}

function renderEmptyProjectOverrideTemplateJsonc(): string {
  return [
    '// Optional per-project overrides over ~/.specovo/config.jsonc (100% identical ConfigSchema).',
    '// Any omitted field inherits from ~/.specovo/config.jsonc; user chat overrides take highest priority.',
    '{',
    `  "$schema": ${JSON.stringify(PROJECT_OVERRIDE_CONFIG_SCHEMA_REF)}`,
    '  // "workflow": {',
    '  //   "orchestrator": { "model": "claude-opus-4-6" },',
    '  //   "subagent": { "model": "claude-haiku-4-5", "thinkingLevel": "low" }',
    '  // },',
    '  // "development": {',
    '  //   "coder": { "harness": "claude", "permission": "auto" },',
    '  //   "reviewer": { "harness": "codex" }',
    '  // }',
    '}',
    '',
  ].join('\n');
}

/**
 * `specovo init`: idempotent non-blocking bootstrap of `SPECOVO_HOME`
 * (`feishu.jsonc`, `config.jsonc`, `schemas/*.schema.json`, `skills/`), plus
 * local registration or update of `projects/<id>/project.jsonc` and optional
 * `projects/<id>/config.jsonc` overrides.
 */
export async function runInit(options: RunInitOptions = {}): Promise<InitReport> {
  const store = new SpecovoStore({
    homeDir: options.homeDir,
    env: options.env,
  });

  const feishuExistedBefore = fs.existsSync(store.paths.feishuConfigPath);
  const configExistedBefore = fs.existsSync(store.paths.configPath);
  await store.initialize();

  const schemasEmitted = [
    store.paths.feishuSchemaPath,
    store.paths.configSchemaPath,
    store.paths.projectSchemaPath,
    store.paths.taskSchemaPath,
  ];

  const rawProjectId = options.projectId?.trim();
  const rawRepoPath = options.repoPath?.trim();
  if (!rawProjectId && !rawRepoPath) {
    return {
      specovoHome: store.homeDir,
      feishuConfigPath: store.paths.feishuConfigPath,
      feishuConfigCreated: !feishuExistedBefore,
      configPath: store.paths.configPath,
      configCreated: !configExistedBefore,
      schemasEmitted,
    };
  }

  const resolvedRepoPath = rawRepoPath ? path.resolve(rawRepoPath) : undefined;
  if (resolvedRepoPath) {
    assertTargetRepoIsolated(store.homeDir, resolvedRepoPath);
  }

  const projectId = rawProjectId
    ? assertSafeIdentifier(rawProjectId, 'projectId')
    : deriveProjectIdFromRepoPath(resolvedRepoPath!);

  const projectConfigPath = store.paths.projectConfigPath(projectId);
  const projectExistedBefore = fs.existsSync(projectConfigPath);
  let projectUpdated = false;

  if (!projectExistedBefore) {
    const repoForTemplate = resolvedRepoPath ?? '/path/to/your/repo';
    assertTargetRepoIsolated(store.homeDir, repoForTemplate);
    const template = renderProjectBindingTemplateJsonc({
      projectName: projectId,
      repoPath: repoForTemplate,
      chatId: options.chatId?.trim() || 'oc_replace_me',
    });
    atomicWriteFileSync(projectConfigPath, template, { mode: 0o600 });
    store.ensureProjectMemoryFile(projectId);
    // Validate written file immediately against ProjectConfigSchema.
    store.readProjectConfig(projectId);
  } else if (
    resolvedRepoPath !== undefined ||
    options.chatId !== undefined
  ) {
    store.updateProjectConfig(projectId, (current) => ({
      ...current,
      ...(resolvedRepoPath ? { repoPath: resolvedRepoPath } : {}),
      ...(options.chatId?.trim() ? { chatId: options.chatId.trim() } : {}),
    }));
    store.ensureProjectMemoryFile(projectId);
    projectUpdated = true;
  }

  let projectOverrideConfigPath: string | undefined;
  let projectOverrideConfigCreated: boolean | undefined;
  const wantsOverride =
    Boolean(options.withOverrideConfig) ||
    options.coderHarness !== undefined ||
    options.reviewerHarness !== undefined;

  if (wantsOverride) {
    projectOverrideConfigPath = store.paths.projectOverrideConfigPath(projectId);
    const overrideExisted = fs.existsSync(projectOverrideConfigPath);
    projectOverrideConfigCreated = !overrideExisted;

    if (options.coderHarness !== undefined || options.reviewerHarness !== undefined) {
      store.updateProjectOverrideConfig(projectId, (current: Config) => {
        const prevCoder = current.development?.coder;
        const coderChanged = Boolean(
          options.coderHarness && prevCoder?.harness && prevCoder.harness !== options.coderHarness,
        );
        const {
          model: prevCoderModel,
          args: prevCoderArgs,
          thinkingLevel: prevCoderThinking,
          ...restCoder
        } = prevCoder ?? {};

        const prevReviewer = current.development?.reviewer;
        const reviewerChanged = Boolean(
          options.reviewerHarness &&
            prevReviewer?.harness &&
            prevReviewer.harness !== options.reviewerHarness,
        );
        const {
          model: prevRevModel,
          args: prevRevArgs,
          thinkingLevel: prevRevThinking,
          ...restReviewer
        } = prevReviewer ?? {};

        return {
          ...current,
          development: {
            ...current.development,
            ...(options.coderHarness
              ? {
                  coder: {
                    ...restCoder,
                    ...(!coderChanged && prevCoderModel ? { model: prevCoderModel } : {}),
                    ...(!coderChanged && prevCoderArgs ? { args: prevCoderArgs } : {}),
                    ...(!coderChanged && prevCoderThinking
                      ? { thinkingLevel: prevCoderThinking }
                      : {}),
                    harness: options.coderHarness,
                  },
                }
              : {}),
            ...(options.reviewerHarness
              ? {
                  reviewer: {
                    ...restReviewer,
                    ...(!reviewerChanged && prevRevModel ? { model: prevRevModel } : {}),
                    ...(!reviewerChanged && prevRevArgs ? { args: prevRevArgs } : {}),
                    ...(!reviewerChanged && prevRevThinking
                      ? { thinkingLevel: prevRevThinking }
                      : {}),
                    harness: options.reviewerHarness,
                  },
                }
              : {}),
          },
        };
      });
    } else if (!overrideExisted) {
      atomicWriteFileSync(projectOverrideConfigPath, renderEmptyProjectOverrideTemplateJsonc(), {
        mode: 0o600,
      });
      store.readProjectOverrideConfig(projectId);
    }
  }

  return {
    specovoHome: store.homeDir,
    feishuConfigPath: store.paths.feishuConfigPath,
    feishuConfigCreated: !feishuExistedBefore,
    configPath: store.paths.configPath,
    configCreated: !configExistedBefore,
    schemasEmitted,
    projectPath: projectConfigPath,
    projectCreated: !projectExistedBefore,
    projectUpdated,
    ...(projectOverrideConfigPath ? { projectOverrideConfigPath } : {}),
    ...(projectOverrideConfigCreated !== undefined ? { projectOverrideConfigCreated } : {}),
  };
}

export function formatInitReport(report: InitReport): string {
  const s = sanitizeTerminalText;
  const lines: string[] = [
    `SpecOvO initialized at ${s(report.specovoHome)}`,
    `  feishu.jsonc : ${s(report.feishuConfigPath)} (${report.feishuConfigCreated ? 'created' : 'preserved existing'})`,
    `  config.jsonc : ${s(report.configPath)} (${report.configCreated ? 'created' : 'preserved existing'})`,
    `  schemas      : ${report.schemasEmitted.length} JSON Schema file(s) synced`,
  ];
  if (report.projectPath) {
    const stateLabel = report.projectCreated
      ? 'created'
      : report.projectUpdated
        ? 'updated'
        : 'preserved existing';
    lines.push(`  project.jsonc: ${s(report.projectPath)} (${stateLabel})`);
  }
  if (report.projectOverrideConfigPath) {
    lines.push(
      `  project cfg  : ${s(report.projectOverrideConfigPath)} (${report.projectOverrideConfigCreated ? 'created' : 'updated/preserved'})`,
    );
  }
  lines.push('');
  lines.push('Next steps:');
  lines.push('  1. Run `specovo setup` if the global Feishu Bot and ~/.specovo/.env are not configured yet.');
  if (report.projectPath) {
    lines.push(
      `  2. Ensure repoPath and chatId are set in ${s(report.projectPath)} (or bind directly from Feishu by mentioning the bot).`,
    );
  } else {
    lines.push(
      '  2. Mention `@<bot-name>` in an unbound Feishu/Lark group (as Group Owner or Group Admin) to initialize a new or remote repository in natural language, or run `pnpm specovo init --project <id> --repo /abs/path/to/repo --chat-id oc_...`.',
    );
  }
  lines.push('  3. Run `specovo doctor` to verify readiness, then `specovo start`.');
  return `${lines.join('\n')}\n`;
}

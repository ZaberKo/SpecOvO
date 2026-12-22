import fs from 'node:fs';
import {
  PROJECT_CONFIG_SCHEMA_REF,
  SpecovoStore,
  assertSafeIdentifier,
  type FeishuDomainKind,
} from '../storage/index.js';
import { atomicWriteFileSync } from '../storage/jsonc.js';

export interface RunInitOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly projectId?: string;
  readonly repoPath?: string;
  readonly baseBranch?: string;
  readonly appId?: string;
  readonly chatId?: string;
  readonly domain?: FeishuDomainKind;
}

export interface InitReport {
  readonly specovoHome: string;
  readonly configPath: string;
  readonly configCreated: boolean;
  readonly schemasEmitted: readonly string[];
  readonly projectPath?: string;
  readonly projectCreated?: boolean;
  readonly projectAppSecretEnvVar?: string;
}

function toSecretEnvVarName(projectId: string): string {
  const normalized = projectId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `SPECOVO_FEISHU_APP_SECRET_${normalized || 'PROJECT'}`;
}

function renderProjectTemplateJsonc(params: {
  readonly projectId: string;
  readonly repoPath: string;
  readonly baseBranch: string;
  readonly appId: string;
  readonly appSecretEnvVar: string;
  readonly chatId: string;
  readonly domain: FeishuDomainKind;
  readonly defaultCoder: string;
  readonly defaultReviewer: string;
}): string {
  const lines = [
    '{',
    `  "$schema": ${JSON.stringify(PROJECT_CONFIG_SCHEMA_REF)},`,
    `  "id": ${JSON.stringify(params.projectId)},`,
    `  "name": ${JSON.stringify(params.projectId)},`,
    '  // Absolute path to the local Git repository on this Linux host',
    `  "repoPath": ${JSON.stringify(params.repoPath)},`,
    `  "baseBranch": ${JSON.stringify(params.baseBranch)},`,
    '  // Dedicated Feishu/Lark Self-Build App credentials (Mode B: 1 Bot per project)',
    `  "appId": ${JSON.stringify(params.appId)},`,
    '  // Name of the environment variable holding App Secret (never store raw secrets here)',
    `  "appSecretEnvVar": ${JSON.stringify(params.appSecretEnvVar)},`,
    `  "domain": ${JSON.stringify(params.domain)},`,
    '  // Optional custom enterprise web domain for Cloud Docs / Bitable links, e.g. "https://acme.feishu.cn"',
    '  // "feishuDomain": "https://your-org.feishu.cn",',
    '  // Bound Feishu/Lark group chat ID (oc_...)',
    `  "chatId": ${JSON.stringify(params.chatId)},`,
    '  // Synced automatically from the Feishu group roster on startup (Owner + Group Admins = Maintainers)',
    '  "maintainers": [],',
    '  "members": [],',
    '  // Automatically flips to true after a Maintainer completes first-time @Bot initialization',
    '  "initialized": false,',
    '  "defaults": {',
    `    "coder": ${JSON.stringify(params.defaultCoder)},`,
    `    "reviewer": ${JSON.stringify(params.defaultReviewer)}`,
    '  }',
    '}',
    '',
  ];
  return lines.join('\n');
}

/**
 * `specovo init`: idempotent non-blocking bootstrap of `SPECOVO_HOME`
 * (`config.jsonc`, `schemas/*.schema.json`, `skills/`), plus optional scaffold
 * of `projects/<id>/project.jsonc` without overwriting existing configs.
 */
export async function runInit(options: RunInitOptions = {}): Promise<InitReport> {
  const store = new SpecovoStore({
    homeDir: options.homeDir,
    env: options.env,
  });

  const configExistedBefore = fs.existsSync(store.paths.configPath);
  await store.initialize();
  const globalConfig = store.readGlobalConfig();

  const schemasEmitted = [
    store.paths.configSchemaPath,
    store.paths.projectSchemaPath,
    store.paths.taskSchemaPath,
  ];

  if (!options.projectId) {
    return {
      specovoHome: store.homeDir,
      configPath: store.paths.configPath,
      configCreated: !configExistedBefore,
      schemasEmitted,
    };
  }

  const projectId = assertSafeIdentifier(options.projectId.trim(), 'projectId');
  const projectConfigPath = store.paths.projectConfigPath(projectId);
  const projectExistedBefore = fs.existsSync(projectConfigPath);
  const appSecretEnvVar = toSecretEnvVarName(projectId);

  if (!projectExistedBefore) {
    const presetKeys = Object.keys(globalConfig.agents);
    const defaultCoder = globalConfig.agents.cc ? 'cc' : (presetKeys[0] ?? 'cc');
    const defaultReviewer = globalConfig.agents.codex
      ? 'codex'
      : globalConfig.agents.cc
        ? 'cc'
        : defaultCoder;

    const template = renderProjectTemplateJsonc({
      projectId,
      repoPath: options.repoPath?.trim() || '/path/to/your/repo',
      baseBranch: options.baseBranch?.trim() || 'main',
      appId: options.appId?.trim() || 'cli_replace_me',
      appSecretEnvVar,
      chatId: options.chatId?.trim() || 'oc_replace_me',
      domain: options.domain ?? 'feishu',
      defaultCoder,
      defaultReviewer,
    });
    atomicWriteFileSync(projectConfigPath, template, { mode: 0o644 });
  }

  return {
    specovoHome: store.homeDir,
    configPath: store.paths.configPath,
    configCreated: !configExistedBefore,
    schemasEmitted,
    projectPath: projectConfigPath,
    projectCreated: !projectExistedBefore,
    projectAppSecretEnvVar: appSecretEnvVar,
  };
}

export function formatInitReport(report: InitReport): string {
  const lines: string[] = [
    `SpecOvO initialized at ${report.specovoHome}`,
    `  config.jsonc : ${report.configPath} (${report.configCreated ? 'created' : 'preserved existing'})`,
    `  schemas      : ${report.schemasEmitted.length} JSON Schema file(s) synced`,
  ];
  if (report.projectPath) {
    lines.push(
      `  project.jsonc: ${report.projectPath} (${report.projectCreated ? 'created' : 'preserved existing'})`,
    );
  }
  lines.push('');
  lines.push('Next steps:');
  lines.push(`  1. Edit ${report.configPath} (orchestrator model/provider & coding CLI presets).`);
  if (report.projectPath) {
    lines.push(
      `  2. Fill in repoPath, appId, and chatId in ${report.projectPath}, then export ${report.projectAppSecretEnvVar}.`,
    );
  } else {
    lines.push(
      '  2. Run `specovo init --project <id> --repo /abs/path/to/repo` to scaffold a project binding.',
    );
  }
  lines.push('  3. Run `specovo doctor` to verify readiness, then `specovo start`.');
  return `${lines.join('\n')}\n`;
}

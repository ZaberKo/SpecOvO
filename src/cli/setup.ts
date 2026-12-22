import readline from 'node:readline';
import { Writable } from 'node:stream';
import {
  CODING_HARNESS_VALUES,
  DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
  ENV_VAR_NAME_PATTERN,
  SpecovoStore,
  ensureGlobalLarkCliProfile,
  type CodingHarness,
  type FeishuDomainKind,
} from '../storage/index.js';
import { sanitizeTerminalText } from './format.js';
import { createConfiguredModels } from './models-auth.js';

export interface SetupPrompter {
  ask(question: string, options?: { readonly secret?: boolean }): Promise<string>;
  close?(): void;
}

export interface RunSetupOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: { write(chunk: string): unknown };
  readonly prompter?: SetupPrompter;
  readonly nonInteractive?: boolean;
  readonly appId?: string;
  readonly appSecret?: string;
  readonly appSecretEnvVar?: string;
  readonly domain?: FeishuDomainKind;
  readonly feishuDomain?: string;
  readonly globalAdmins?: readonly string[];
  readonly provider?: string;
  readonly model?: string;
  readonly apiKeyEnvVar?: string;
  readonly apiKey?: string;
  readonly coderHarness?: CodingHarness;
  readonly larkCliBinary?: string | null;
}

export interface SetupReport {
  readonly specovoHome: string;
  readonly feishuConfigPath: string;
  readonly configPath: string;
  readonly dotEnvPath: string;
  readonly larkHomeDir: string;
  readonly appId: string;
  readonly appSecretEnvVar: string;
  readonly appSecretConfigured: boolean;
  readonly domain: FeishuDomainKind;
  readonly feishuDomain?: string;
  readonly globalAdmins: readonly string[];
  readonly orchestratorProvider: string;
  readonly orchestratorModel: string;
  readonly apiKeyEnvVar?: string;
  readonly apiKeyConfigured: boolean;
  readonly coderHarness: CodingHarness;
  readonly larkProfileConfigured: boolean;
}

export function createReadlineSetupPrompter(
  stdin: NodeJS.ReadableStream = process.stdin,
  stdout: { write(chunk: string): unknown } = process.stdout,
): SetupPrompter {
  let maskPrompt: string | undefined;
  let rl: readline.Interface | undefined;
  const mutableOutput = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (maskPrompt === undefined) {
        stdout.write(text);
      } else if (text !== '\r\n' && text !== '\n' && text !== '\r') {
        const maskedLen = rl?.line.length ?? 0;
        stdout.write(`\r\x1b[2K${maskPrompt}${'*'.repeat(maskedLen)}`);
      }
      callback();
    },
  });

  const isTty = Boolean((stdin as { isTTY?: boolean }).isTTY);
  rl = readline.createInterface({
    input: stdin,
    output: mutableOutput,
    terminal: isTty,
  });

  return {
    ask(question: string, options?: { readonly secret?: boolean }): Promise<string> {
      return new Promise((resolve, reject) => {
        const maskSecret = Boolean(options?.secret && isTty);
        const onClose = () => {
          maskPrompt = undefined;
          reject(new Error('Interactive setup cancelled (EOF on input)'));
        };
        rl!.once('close', onClose);
        if (maskSecret) {
          stdout.write(question);
          maskPrompt = question;
        }
        rl!.question(maskSecret ? '' : question, (answer) => {
          rl!.off('close', onClose);
          if (maskSecret) {
            maskPrompt = undefined;
            stdout.write('\n');
          }
          resolve(answer);
        });
      });
    },
    close(): void {
      rl!.close();
    },
  };
}

function parseAdminList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];
}

function inferDefaultApiKeyEnvVar(provider: string): string | undefined {
  switch (provider.trim().toLowerCase()) {
    case 'anthropic':
      return 'ANTHROPIC_API_KEY';
    case 'openai':
      return 'OPENAI_API_KEY';
    case 'google':
    case 'gemini':
      return 'GEMINI_API_KEY';
    case 'deepseek':
      return 'DEEPSEEK_API_KEY';
    case 'openrouter':
      return 'OPENROUTER_API_KEY';
    case 'xai':
      return 'XAI_API_KEY';
    default:
      return undefined;
  }
}

function isCodingHarness(value: string): value is CodingHarness {
  return (CODING_HARNESS_VALUES as readonly string[]).includes(value);
}

/**
 * Interactive (or flag-driven) global SpecOvO setup wizard (`specovo setup` / `pnpm setup`).
 *
 * Writes non-secret metadata to `~/.specovo/feishu.jsonc` and `~/.specovo/config.jsonc`
 * while persisting raw secrets (`FEISHU_APP_SECRET`, optional provider API keys)
 * exclusively to `0600` `~/.specovo/.env`.
 */
export async function runSetup(options: RunSetupOptions = {}): Promise<SetupReport> {
  const store = new SpecovoStore({
    homeDir: options.homeDir,
    env: options.env,
  });
  await store.initialize();

  const currentFeishu = store.readFeishuConfig();
  const currentConfig = store.readGlobalConfig();
  const effectiveEnvBefore = store.getEffectiveEnv();

  const interactive = !options.nonInteractive;
  const out = options.stdout ?? process.stdout;
  const ownedPrompter =
    interactive && !options.prompter
      ? createReadlineSetupPrompter(options.stdin, out)
      : undefined;
  const prompter = options.prompter ?? ownedPrompter;

  try {
    const writeInfo = (line: string): void => {
      if (prompter) {
        out.write(`${line}\n`);
      }
    };

    const promptWithDefault = async (
      label: string,
      fallback: string,
      explicit?: string,
    ): Promise<string> => {
      if (explicit !== undefined) {
        return explicit.trim();
      }
      if (!prompter) {
        return fallback;
      }
      const suffix = fallback ? ` [${fallback}]` : '';
      const raw = (await prompter.ask(`${label}${suffix}: `)).trim();
      return raw.length > 0 ? raw : fallback;
    };

    writeInfo(`SpecOvO Global Setup (${sanitizeTerminalText(store.homeDir)})`);
    writeInfo('Secrets are saved locally in .env (chmod 0600) and are never synced to Feishu.');

    writeInfo('\n[1/3] Feishu / Lark Bot');
    const appId = await promptWithDefault(
      '  App ID (cli_...)',
      currentFeishu.appId,
      options.appId,
    );
    if (!appId) {
      throw new Error('Feishu Bot App ID is required (pass --app-id <cli_...> or enter interactively)');
    }

    const appSecretEnvVar = (
      options.appSecretEnvVar ??
      currentFeishu.appSecretEnvVar ??
      DEFAULT_FEISHU_APP_SECRET_ENV_VAR
    ).trim();
    if (!ENV_VAR_NAME_PATTERN.test(appSecretEnvVar)) {
      throw new Error(
        `Invalid appSecretEnvVar "${appSecretEnvVar}": must match ${ENV_VAR_NAME_PATTERN.source}`,
      );
    }

    const existingAppSecret = effectiveEnvBefore[appSecretEnvVar]?.trim() ?? '';
    let enteredAppSecret: string | undefined;
    if (options.appSecret !== undefined) {
      enteredAppSecret = options.appSecret.trim();
    } else if (prompter) {
      const secretPrompt = existingAppSecret
        ? '  App Secret (masked; Enter to keep existing): '
        : '  App Secret (masked): ';
      const raw = (await prompter.ask(secretPrompt, { secret: true })).trim();
      if (raw.length > 0) {
        enteredAppSecret = raw;
      }
    }

    const rawDomain = (
      await promptWithDefault(
        '  Platform (feishu | lark)',
        currentFeishu.domain ?? 'feishu',
        options.domain,
      )
    ).toLowerCase();
    if (rawDomain !== 'feishu' && rawDomain !== 'lark') {
      throw new Error(`Invalid Feishu domain "${rawDomain}": expected "feishu" or "lark"`);
    }
    const domain: FeishuDomainKind = rawDomain;

    const feishuDomainInput = await promptWithDefault(
      '  Custom enterprise domain (optional, e.g. https://acme.feishu.cn; Enter to skip)',
      currentFeishu.feishuDomain ?? '',
      options.feishuDomain,
    );
    const feishuDomain = feishuDomainInput.length > 0 ? feishuDomainInput : undefined;

    let globalAdmins: string[];
    if (options.globalAdmins !== undefined) {
      globalAdmins = [...new Set(options.globalAdmins.map((a) => a.trim()).filter(Boolean))];
    } else if (prompter) {
      writeInfo(
        '  Global Admins can bind new repos in Feishu (`@Bot bind`) and edit the global config board.',
      );
      const existingAdmins = currentFeishu.globalAdmins.join(', ');
      const rawAdmins = await promptWithDefault(
        '  Global Admin open_id(s) (comma-separated ou_...; optional, Enter to skip for now)',
        existingAdmins,
      );
      globalAdmins = parseAdminList(rawAdmins);
    } else {
      globalAdmins = [...currentFeishu.globalAdmins];
    }

    writeInfo('\n[2/3] Workflow Model (Bot Orchestrator; Subagent inherits by default)');
    const currentOrch = currentConfig.workflow?.orchestrator;
    const orchestratorProvider = await promptWithDefault(
      '  Provider (e.g. anthropic, openai, openai-codex, deepseek, openrouter)',
      currentOrch?.provider ?? 'anthropic',
      options.provider,
    );

    const catalogModels = createConfiguredModels({ store, env: options.env });
    const providerCatalogModels = catalogModels.getModels(orchestratorProvider);
    const catalogDefaultModel =
      providerCatalogModels.find((m) => m.id === 'claude-sonnet-4-6')?.id ??
      providerCatalogModels.find((m) => m.id === 'gpt-5')?.id ??
      providerCatalogModels[providerCatalogModels.length - 1]?.id ??
      'claude-sonnet-4-6';
    const defaultModelForProvider =
      orchestratorProvider === (currentOrch?.provider ?? 'anthropic') &&
      currentOrch?.model &&
      (providerCatalogModels.length === 0 ||
        providerCatalogModels.some((m) => m.id === currentOrch.model))
        ? currentOrch.model
        : catalogDefaultModel;
    const modelHint =
      providerCatalogModels.length > 0 && providerCatalogModels.length <= 6
        ? ` (${providerCatalogModels.map((m) => m.id).join(', ')})`
        : '';
    const orchestratorModel = await promptWithDefault(
      `  Model${modelHint}`,
      defaultModelForProvider,
      options.model,
    );

    const existingAuthCheck = await catalogModels.checkAuth(orchestratorProvider).catch(() => null);
    const providerChanged = orchestratorProvider !== currentOrch?.provider;
    const preservedCurrentKeyEnv = !providerChanged ? currentOrch?.apiKeyEnvVar : undefined;
    const suggestedKeyEnv =
      preservedCurrentKeyEnv ?? inferDefaultApiKeyEnvVar(orchestratorProvider) ?? '';
    let apiKeyEnvVar: string | undefined;
    let enteredApiKey: string | undefined;

    if (options.apiKeyEnvVar !== undefined) {
      const trimmed = options.apiKeyEnvVar.trim();
      apiKeyEnvVar = trimmed.length > 0 ? trimmed : undefined;
    } else if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
      apiKeyEnvVar = suggestedKeyEnv || 'SPECOVO_WORKFLOW_API_KEY';
    } else if (prompter && existingAuthCheck) {
      writeInfo(
        `  ✓ Using existing ${sanitizeTerminalText(orchestratorProvider)} authentication (${sanitizeTerminalText(existingAuthCheck.source ?? existingAuthCheck.type)}).`,
      );
      apiKeyEnvVar = preservedCurrentKeyEnv;
    } else {
      apiKeyEnvVar = preservedCurrentKeyEnv;
    }

    if (apiKeyEnvVar !== undefined && !ENV_VAR_NAME_PATTERN.test(apiKeyEnvVar)) {
      throw new Error(
        `Invalid apiKeyEnvVar "${apiKeyEnvVar}": must match ${ENV_VAR_NAME_PATTERN.source}`,
      );
    }

    if (options.apiKey !== undefined) {
      const trimmedKey = options.apiKey.trim();
      if (trimmedKey.length > 0) {
        enteredApiKey = trimmedKey;
      }
    } else if (prompter && !existingAuthCheck) {
      const targetKeyEnv = apiKeyEnvVar ?? (suggestedKeyEnv || 'SPECOVO_WORKFLOW_API_KEY');
      const hasExistingKey = Boolean(effectiveEnvBefore[targetKeyEnv]?.trim());
      const hint = hasExistingKey
        ? 'masked; Enter to keep existing'
        : 'masked; Enter to skip and use `pnpm specovo login`';
      const rawKey = (
        await prompter.ask(`  API Key for ${orchestratorProvider} (${hint}): `, { secret: true })
      ).trim();
      if (rawKey.length > 0) {
        enteredApiKey = rawKey;
        apiKeyEnvVar = targetKeyEnv;
      }
    }

    writeInfo('\n[3/3] Coding Harness (Default Coder CLI; Reviewer inherits by default)');
    const rawHarness = (
      await promptWithDefault(
        '  Harness (claude | codex | agy | pi)',
        currentConfig.development?.coder?.harness ?? 'claude',
        options.coderHarness,
      )
    ).toLowerCase();
    if (!isCodingHarness(rawHarness)) {
      throw new Error(
        `Invalid coding harness "${rawHarness}": expected one of ${CODING_HARNESS_VALUES.join(', ')}`,
      );
    }
    const coderHarness: CodingHarness = rawHarness;

    // 1. Persist non-secret Bot metadata to `~/.specovo/feishu.jsonc` (clearing cached `botOpenId` if `appId` changed).
    const {
      feishuDomain: _prevFeishuDomain,
      botOpenId: prevBotOpenId,
      ...restFeishu
    } = currentFeishu;
    store.writeFeishuConfig({
      ...restFeishu,
      appId,
      appSecretEnvVar,
      domain,
      ...(feishuDomain ? { feishuDomain } : {}),
      ...(prevBotOpenId && appId === currentFeishu.appId ? { botOpenId: prevBotOpenId } : {}),
      globalAdmins,
    });

    // 2. Persist non-secret workflow/development defaults to `~/.specovo/config.jsonc`.
    const { apiKeyEnvVar: _prevApiKeyEnvVar, ...restOrch } = currentConfig.workflow?.orchestrator ?? {};
    store.writeGlobalConfig({
      ...currentConfig,
      workflow: {
        ...currentConfig.workflow,
        orchestrator: {
          ...restOrch,
          provider: orchestratorProvider,
          model: orchestratorModel,
          ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
        },
      },
      development: {
        ...currentConfig.development,
        coder: {
          permission: 'auto',
          ...currentConfig.development?.coder,
          harness: coderHarness,
        },
      },
    });

    // 3. Persist raw secrets exclusively to `0600` `~/.specovo/.env`.
    const dotEnvUpdates: Record<string, string> = {};
    if (enteredAppSecret) {
      dotEnvUpdates[appSecretEnvVar] = enteredAppSecret;
    }
    if (enteredApiKey && apiKeyEnvVar) {
      dotEnvUpdates[apiKeyEnvVar] = enteredApiKey;
    }
    if (Object.keys(dotEnvUpdates).length > 0) {
      store.upsertDotEnv(dotEnvUpdates);
    }

    const effectiveEnvAfter = store.getEffectiveEnv();
    const resolvedAppSecret = effectiveEnvAfter[appSecretEnvVar]?.trim();
    const appSecretConfigured = Boolean(resolvedAppSecret);
    const keyEnvForCheck = apiKeyEnvVar ?? inferDefaultApiKeyEnvVar(orchestratorProvider);
    const apiKeyConfigured = Boolean(keyEnvForCheck && effectiveEnvAfter[keyEnvForCheck]?.trim());

    let larkProfileConfigured = false;
    if (options.larkCliBinary !== null && appSecretConfigured) {
      try {
        const profile = await ensureGlobalLarkCliProfile({
          larkHomeDir: store.paths.larkHomeDir,
          appId,
          appSecret: resolvedAppSecret,
          brand: domain,
          ...(options.larkCliBinary ? { larkCliBinary: options.larkCliBinary } : {}),
        });
        larkProfileConfigured = profile.configured;
      } catch {
        // Best-effort offline/test safety: `specovo doctor` inspects lark-cli availability.
      }
    }

    return {
      specovoHome: store.homeDir,
      feishuConfigPath: store.paths.feishuConfigPath,
      configPath: store.paths.configPath,
      dotEnvPath: store.paths.dotEnvPath,
      larkHomeDir: store.paths.larkHomeDir,
      appId,
      appSecretEnvVar,
      appSecretConfigured,
      domain,
      ...(feishuDomain ? { feishuDomain } : {}),
      globalAdmins,
      orchestratorProvider,
      orchestratorModel,
      ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
      apiKeyConfigured,
      coderHarness,
      larkProfileConfigured,
    };
  } finally {
    ownedPrompter?.close?.();
  }
}

export function formatSetupReport(report: SetupReport): string {
  const s = sanitizeTerminalText;
  const lines: string[] = [
    `SpecOvO global setup saved under ${s(report.specovoHome)}`,
    `  feishu.jsonc : ${s(report.feishuConfigPath)} (appId=${s(report.appId)}, domain=${report.domain}, globalAdmins=${report.globalAdmins.length})`,
    `  config.jsonc : ${s(report.configPath)} (orchestrator=${s(report.orchestratorProvider)}/${s(report.orchestratorModel)}, coder=${report.coderHarness})`,
    `  .env (0600)  : ${s(report.dotEnvPath)} (${s(report.appSecretEnvVar)}=${report.appSecretConfigured ? 'set' : 'missing'}${report.apiKeyEnvVar ? `, ${s(report.apiKeyEnvVar)}=${report.apiKeyConfigured ? 'set' : 'not set'}` : ''})`,
    '',
    'Next steps:',
    '  1. Optional OAuth model login: `pnpm specovo login` (for Claude / OpenAI / GitHub Copilot plans).',
    '  2. Pre-authenticate your local coding harnesses (`claude`, `codex`, `agy`, `pi`).',
    '  3. Run `pnpm specovo doctor`, then `pnpm specovo start` (bind repos in Feishu via `@Bot bind /path/to/repo` or locally via `pnpm specovo init`).',
  ];
  return `${lines.join('\n')}\n`;
}

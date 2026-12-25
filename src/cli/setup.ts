import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import {
  HERDR_INTEGRATION_TARGETS,
  parseHerdrIntegrationStatus,
  resolveHerdrBinary,
} from '../agents/herdr-runtime.js';
import {
  CODING_HARNESS_VALUES,
  DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
  DEFAULT_REPOS_DIR_NAME,
  ENV_VAR_NAME_PATTERN,
  SpecovoStore,
  ensureGlobalLarkCliProfile,
  resolveReposDir,
  type CodingHarness,
  type FeishuDomainKind,
} from '../storage/index.js';
import { sanitizeTerminalText } from './format.js';
import { createConfiguredModels } from './models-auth.js';

const execFileAsync = promisify(execFile);

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
}

export interface SelectPromptOptions {
  readonly title: string;
  readonly options: readonly SelectOption[];
  readonly initialValue?: string;
  readonly allowCustom?: boolean;
  readonly searchable?: boolean;
  readonly placeholder?: string;
  readonly maxVisible?: number;
}

export interface SetupPrompter {
  ask(question: string, options?: { readonly secret?: boolean }): Promise<string>;
  select?(options: SelectPromptOptions): Promise<string>;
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
  readonly reposDir?: string;
  readonly globalAdmins?: readonly string[];
  readonly provider?: string;
  readonly model?: string;
  readonly apiKeyEnvVar?: string;
  readonly apiKey?: string;
  readonly coderHarness?: CodingHarness;
  readonly larkCliBinary?: string | null;
  readonly herdrBinary?: string | null;
  readonly installHerdrIntegration?: boolean;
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
  readonly reposDir: string;
  readonly globalAdmins: readonly string[];
  readonly orchestratorProvider: string;
  readonly orchestratorModel: string;
  readonly apiKeyEnvVar?: string;
  readonly apiKeyConfigured: boolean;
  readonly workflowAuthenticated: boolean;
  readonly coderHarness: CodingHarness;
  readonly larkProfileConfigured: boolean;
  readonly herdrIntegrationTarget: string;
  readonly herdrIntegrationInstalled: boolean;
}

const KEYPRESS_INITIALIZED = new WeakSet<NodeJS.ReadableStream>();

const POPULAR_PROVIDER_ORDER = [
  'anthropic',
  'openai',
  'openai-codex',
  'deepseek',
  'google',
  'openrouter',
  'github-copilot',
  'kimi-coding',
  'xai',
  'zai',
] as const;

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

export function filterSelectOptions(
  options: readonly SelectOption[],
  rawQuery: string,
  allowCustom = false,
): SelectOption[] {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return [...options];
  }
  const scored: Array<{ option: SelectOption; score: number; index: number }> = [];
  let hasExactValue = false;
  options.forEach((option, index) => {
    const val = option.value.toLowerCase();
    const label = option.label.toLowerCase();
    const desc = (option.description ?? '').toLowerCase();
    const badge = (option.badge ?? '').toLowerCase();
    if (val === query) {
      hasExactValue = true;
      scored.push({ option, score: 0, index });
    } else if (val.startsWith(query)) {
      scored.push({ option, score: 1, index });
    } else if (label.startsWith(query)) {
      scored.push({ option, score: 2, index });
    } else if (
      val.includes(query) ||
      label.includes(query) ||
      desc.includes(query) ||
      badge.includes(query)
    ) {
      scored.push({ option, score: 3, index });
    } else if (isSubsequence(query, val) || isSubsequence(query, label)) {
      scored.push({ option, score: 4, index });
    }
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  const result = scored.map((entry) => entry.option);
  if (allowCustom && !hasExactValue) {
    const trimmed = rawQuery.trim();
    result.push({
      value: trimmed,
      label: trimmed,
      description: 'use custom value',
    });
  }
  return result;
}

function truncateTerminalLine(line: string, maxCols: number): string {
  if (line.length <= maxCols) {
    return line;
  }
  return `${line.slice(0, Math.max(1, maxCols - 1))}…`;
}

function formatContextWindow(tokens: number | undefined): string | undefined {
  if (!tokens || tokens <= 0) {
    return undefined;
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M ctx`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k ctx`;
  }
  return `${tokens} ctx`;
}

function isBinaryOnPath(binaryName: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathVal = env.PATH ?? '';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    try {
      fs.accessSync(path.join(dir, binaryName), fs.constants.X_OK);
      return true;
    } catch {
      // Try next PATH entry.
    }
  }
  return false;
}

export function createReadlineSetupPrompter(
  stdin: NodeJS.ReadableStream = process.stdin,
  stdout: { write(chunk: string): unknown; columns?: number } = process.stdout,
): SetupPrompter {
  const ttyStdin = stdin as NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    isRaw?: boolean;
  };
  const isTty = Boolean(ttyStdin.isTTY);
  const canUseRawSelect = Boolean(isTty && typeof ttyStdin.setRawMode === 'function');
  let activeCleanup: (() => void) | undefined;

  const ask = (question: string, options?: { readonly secret?: boolean }): Promise<string> => {
    return new Promise((resolve, reject) => {
      let maskPrompt: string | undefined;
      let rl: readline.Interface | undefined;
      let settled = false;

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

      rl = readline.createInterface({
        input: stdin,
        output: mutableOutput,
        terminal: isTty,
      });

      const finish = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        activeCleanup = undefined;
        fn();
      };

      const maskSecret = Boolean(options?.secret && isTty);
      const onClose = () => {
        finish(() => {
          maskPrompt = undefined;
          reject(new Error('Interactive setup cancelled (EOF on input)'));
        });
      };
      activeCleanup = () => {
        rl?.close();
      };
      rl.once('close', onClose);
      if (maskSecret) {
        stdout.write(question);
        maskPrompt = question;
      }
      rl.question(maskSecret ? '' : question, (answer) => {
        rl!.off('close', onClose);
        rl!.close();
        if (maskSecret) {
          maskPrompt = undefined;
          stdout.write('\n');
        }
        finish(() => resolve(answer));
      });
    });
  };

  const select = async (selectOpts: SelectPromptOptions): Promise<string> => {
    const items = selectOpts.options;
    if (items.length === 0) {
      if (selectOpts.allowCustom) {
        const suffix = selectOpts.initialValue ? ` [${selectOpts.initialValue}]` : '';
        const raw = (await ask(`${selectOpts.title}${suffix}: `)).trim();
        return raw.length > 0 ? raw : (selectOpts.initialValue ?? '');
      }
      throw new Error(`No selectable options available for "${selectOpts.title}"`);
    }

    if (!canUseRawSelect) {
      stdout.write(`${selectOpts.title}:\n`);
      items.forEach((opt, idx) => {
        const desc = opt.description ? ` — ${opt.description}` : '';
        const badge = opt.badge ? ` ${opt.badge}` : '';
        stdout.write(`  ${idx + 1}) ${opt.label}${desc}${badge}\n`);
      });
      const fallbackSuffix = selectOpts.initialValue ? ` [${selectOpts.initialValue}]` : '';
      const raw = (await ask(`  Select number or ID${fallbackSuffix}: `)).trim();
      if (!raw && selectOpts.initialValue) {
        return selectOpts.initialValue;
      }
      const asNum = Number.parseInt(raw, 10);
      if (!Number.isNaN(asNum) && asNum >= 1 && asNum <= items.length) {
        return items[asNum - 1]!.value;
      }
      const exact = items.find((opt) => opt.value.toLowerCase() === raw.toLowerCase());
      if (exact) {
        return exact.value;
      }
      if (selectOpts.allowCustom && raw.length > 0) {
        return raw;
      }
      throw new Error(`Invalid selection "${raw}"`);
    }

    return new Promise<string>((resolve, reject) => {
      if (!KEYPRESS_INITIALIZED.has(stdin)) {
        readline.emitKeypressEvents(stdin);
        KEYPRESS_INITIALIZED.add(stdin);
      }

      const maxVisible = Math.max(3, selectOpts.maxVisible ?? 10);
      const isSearchable =
        selectOpts.searchable ?? (items.length > 6 || Boolean(selectOpts.allowCustom));
      let query = '';
      let filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
      let selectedIndex = Math.max(
        0,
        selectOpts.initialValue
          ? filtered.findIndex((opt) => opt.value === selectOpts.initialValue)
          : 0,
      );
      let renderedLineCount = 0;
      let settled = false;

      const clearMenu = () => {
        if (renderedLineCount > 1) {
          stdout.write(`\x1b[${renderedLineCount - 1}A`);
        }
        stdout.write('\r\x1b[J');
        renderedLineCount = 0;
      };

      const render = () => {
        clearMenu();
        const cols = Math.max(40, (stdout.columns ?? 80) - 2);
        const lines: string[] = [];

        const controlsHint = isSearchable
          ? '(type to search, ↑/↓ move, Tab complete, Enter select)'
          : '(↑/↓ move, Enter select)';
        lines.push(truncateTerminalLine(`${selectOpts.title} ${controlsHint}`, cols));

        if (isSearchable) {
          if (query.length > 0) {
            lines.push(truncateTerminalLine(`  > ${query}`, cols));
          } else {
            const ph = truncateTerminalLine(
              selectOpts.placeholder ?? 'filter...',
              Math.max(10, cols - 4),
            );
            lines.push(`  > \x1b[2m${ph}\x1b[22m`);
          }
        }

        if (filtered.length === 0) {
          lines.push('    (no matching entries)');
        } else {
          if (selectedIndex >= filtered.length) {
            selectedIndex = filtered.length - 1;
          }
          if (selectedIndex < 0) {
            selectedIndex = 0;
          }
          let windowStart = 0;
          if (filtered.length > maxVisible) {
            windowStart = Math.max(
              0,
              Math.min(
                selectedIndex - Math.floor(maxVisible / 2),
                filtered.length - maxVisible,
              ),
            );
          }
          const windowEnd = Math.min(filtered.length, windowStart + maxVisible);
          if (windowStart > 0) {
            lines.push(`    ↑ ${windowStart} more above`);
          }
          for (let i = windowStart; i < windowEnd; i += 1) {
            const opt = filtered[i]!;
            const prefix = i === selectedIndex ? '  ❯ ' : '    ';
            const desc = opt.description ? ` — ${opt.description}` : '';
            const badge = opt.badge ? ` ${opt.badge}` : '';
            lines.push(truncateTerminalLine(`${prefix}${opt.label}${desc}${badge}`, cols));
          }
          const remainingBelow = filtered.length - windowEnd;
          if (remainingBelow > 0) {
            lines.push(`    ↓ ${remainingBelow} more below`);
          }
        }

        stdout.write(lines.join('\n'));
        renderedLineCount = lines.length;
      };

      const prevRaw = Boolean(ttyStdin.isRaw);
      const cleanup = () => {
        stdin.off('keypress', onKeypress);
        stdin.off('end', onEnd);
        try {
          ttyStdin.setRawMode?.(prevRaw);
        } catch {
          // Ignore raw mode restore errors on closed TTY.
        }
        stdin.pause();
        activeCleanup = undefined;
      };

      const finishResolve = (chosen: SelectOption) => {
        if (settled) {
          return;
        }
        settled = true;
        clearMenu();
        cleanup();
        const desc = chosen.description ? ` (${chosen.description})` : '';
        stdout.write(`${selectOpts.title}: ${chosen.label}${desc}\n`);
        resolve(chosen.value);
      };

      const finishReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearMenu();
        cleanup();
        reject(err);
      };

      const onEnd = () => {
        finishReject(new Error('Interactive setup cancelled (EOF on input)'));
      };

      const onKeypress = (
        str: string | undefined,
        key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean } | undefined,
      ) => {
        if (settled) {
          return;
        }
        const keyName = key?.name;
        if (key?.ctrl && keyName === 'c') {
          finishReject(new Error('Interactive setup cancelled'));
          return;
        }
        if (keyName === 'escape') {
          if (query.length > 0) {
            query = '';
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          } else {
            finishReject(new Error('Interactive setup cancelled'));
          }
          return;
        }
        if (keyName === 'return' || keyName === 'enter') {
          const chosen = filtered[selectedIndex];
          if (chosen) {
            finishResolve(chosen);
          } else if (selectOpts.allowCustom && query.trim().length > 0) {
            const val = query.trim();
            finishResolve({ value: val, label: val });
          }
          return;
        }
        if (keyName === 'up' || (key?.ctrl && keyName === 'p')) {
          if (filtered.length > 0) {
            selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length;
            render();
          }
          return;
        }
        if (keyName === 'down' || (key?.ctrl && keyName === 'n')) {
          if (filtered.length > 0) {
            selectedIndex = (selectedIndex + 1) % filtered.length;
            render();
          }
          return;
        }
        if (!isSearchable) {
          return;
        }
        if (keyName === 'tab') {
          const current = filtered[selectedIndex];
          if (current) {
            query = current.value;
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (keyName === 'backspace') {
          if (query.length > 0) {
            query = query.slice(0, -1);
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (key?.ctrl && (keyName === 'u' || keyName === 'w')) {
          if (query.length > 0) {
            query = '';
            filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
            selectedIndex = 0;
            render();
          }
          return;
        }
        if (str && !key?.ctrl && !key?.meta && str >= ' ' && str !== '\x7f') {
          query += str;
          filtered = filterSelectOptions(items, query, selectOpts.allowCustom);
          selectedIndex = 0;
          render();
        }
      };

      activeCleanup = () => finishReject(new Error('Interactive setup cancelled'));
      ttyStdin.setRawMode?.(true);
      stdin.resume();
      stdin.on('keypress', onKeypress);
      stdin.once('end', onEnd);
      render();
    });
  };

  return {
    ask,
    select,
    close(): void {
      activeCleanup?.();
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

    const selectOrFallback = async (
      selectOpts: SelectPromptOptions,
      explicit: string | undefined,
      fallback: string,
    ): Promise<string> => {
      if (explicit !== undefined) {
        return explicit.trim();
      }
      if (!prompter) {
        return fallback;
      }
      if (prompter.select) {
        return (await prompter.select(selectOpts)).trim();
      }
      return promptWithDefault(selectOpts.title, fallback);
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
      await selectOrFallback(
        {
          title: '  Platform',
          options: [
            { value: 'feishu', label: 'feishu', description: 'Feishu China (open.feishu.cn)' },
            { value: 'lark', label: 'lark', description: 'Lark International (open.larksuite.com)' },
          ],
          initialValue: currentFeishu.domain ?? 'feishu',
          placeholder: 'feishu or lark',
        },
        options.domain,
        currentFeishu.domain ?? 'feishu',
      )
    ).toLowerCase();
    if (rawDomain !== 'feishu' && rawDomain !== 'lark') {
      throw new Error(`Invalid Feishu domain "${rawDomain}": expected "feishu" or "lark"`);
    }
    const domain: FeishuDomainKind = rawDomain;

    const feishuDomainInput = await promptWithDefault(
      '  Enterprise domain (optional, e.g. https://acme.feishu.cn — Enter to skip)',
      currentFeishu.feishuDomain ?? '',
      options.feishuDomain,
    );
    const feishuDomain = feishuDomainInput.length > 0 ? feishuDomainInput : undefined;

    let globalAdmins: string[];
    if (options.globalAdmins !== undefined) {
      globalAdmins = [...new Set(options.globalAdmins.map((a) => a.trim()).filter(Boolean))];
    } else if (prompter) {
      const existingAdmins = currentFeishu.globalAdmins.join(', ');
      const rawAdmins = await promptWithDefault(
        '  Admin Feishu/Lark open_id(s) (optional, Enter to skip — can be set later in Feishu/Lark)',
        existingAdmins,
      );
      globalAdmins = parseAdminList(rawAdmins);
    } else {
      globalAdmins = [...currentFeishu.globalAdmins];
    }

    const defaultReposDisplay = currentFeishu.reposDir ?? `~/${DEFAULT_REPOS_DIR_NAME}`;
    const rawReposDir = await promptWithDefault(
      '  Workspace root directory (where Feishu/Lark project initialization creates/clones repos)',
      defaultReposDisplay,
      options.reposDir,
    );
    const resolvedReposDir = resolveReposDir(rawReposDir, store.homeDir);

    writeInfo('\n[2/3] Workflow Model (Bot Orchestrator; Subagent inherits by default)');
    const currentOrch = currentConfig.workflow?.orchestrator;
    const catalogModels = createConfiguredModels({ store, env: options.env });

    let orchestratorProvider: string;
    if (options.provider !== undefined) {
      orchestratorProvider = options.provider.trim();
    } else if (!prompter) {
      orchestratorProvider = currentOrch?.provider ?? 'anthropic';
    } else {
      const providers = catalogModels.getProviders();
      const authChecks = await Promise.all(
        providers.map(async (p) => ({
          provider: p,
          auth: await catalogModels.checkAuth(p.id).catch(() => null),
        })),
      );
      authChecks.sort((a, b) => {
        const aAuth = a.auth ? 0 : 1;
        const bAuth = b.auth ? 0 : 1;
        if (aAuth !== bAuth) {
          return aAuth - bAuth;
        }
        const aPop = POPULAR_PROVIDER_ORDER.indexOf(
          a.provider.id as (typeof POPULAR_PROVIDER_ORDER)[number],
        );
        const bPop = POPULAR_PROVIDER_ORDER.indexOf(
          b.provider.id as (typeof POPULAR_PROVIDER_ORDER)[number],
        );
        if (aPop !== -1 || bPop !== -1) {
          return (aPop === -1 ? 999 : aPop) - (bPop === -1 ? 999 : bPop);
        }
        return a.provider.id.localeCompare(b.provider.id);
      });

      const providerSelectOptions: SelectOption[] = authChecks.map(({ provider, auth }) => {
        const modes = [
          ...(provider.auth.oauth ? ['oauth'] : []),
          ...(provider.auth.apiKey ? ['api_key'] : []),
        ].join('/');
        const badge = auth
          ? `[authenticated: ${auth.type === 'oauth' ? 'OAuth' : auth.source ?? 'key'}]`
          : modes
            ? `[${modes}]`
            : undefined;
        return {
          value: provider.id,
          label: provider.id,
          description: provider.name !== provider.id ? provider.name : undefined,
          ...(badge ? { badge } : {}),
        };
      });

      const firstAuthenticatedId = authChecks.find((entry) => Boolean(entry.auth))?.provider.id;
      const initialProvider =
        currentOrch?.provider &&
        (currentOrch.provider !== 'anthropic' || !firstAuthenticatedId)
          ? currentOrch.provider
          : (firstAuthenticatedId ?? currentOrch?.provider ?? 'anthropic');

      orchestratorProvider = await selectOrFallback(
        {
          title: '  Provider',
          options: providerSelectOptions,
          initialValue: initialProvider,
          allowCustom: true,
          placeholder: 'type provider name (e.g. deepseek, openai, anthropic)...',
          maxVisible: 10,
        },
        options.provider,
        initialProvider,
      );
    }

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

    let orchestratorModel: string;
    if (options.model !== undefined) {
      orchestratorModel = options.model.trim();
    } else if (!prompter) {
      orchestratorModel = defaultModelForProvider;
    } else if (providerCatalogModels.length > 0) {
      const modelOptions: SelectOption[] = providerCatalogModels.map((m) => {
        const metaParts: string[] = [];
        const ctx = formatContextWindow(m.contextWindow);
        if (ctx) {
          metaParts.push(ctx);
        }
        if (m.reasoning) {
          metaParts.push('reasoning');
        }
        if (m.input?.includes('image')) {
          metaParts.push('vision');
        }
        return {
          value: m.id,
          label: m.id,
          description: m.name && m.name !== m.id ? m.name : undefined,
          ...(metaParts.length > 0 ? { badge: `[${metaParts.join(', ')}]` } : {}),
        };
      });
      orchestratorModel = await selectOrFallback(
        {
          title: `  Model (${orchestratorProvider})`,
          options: modelOptions,
          initialValue: defaultModelForProvider,
          allowCustom: true,
          placeholder: 'type to filter models...',
          maxVisible: 12,
        },
        options.model,
        defaultModelForProvider,
      );
    } else {
      orchestratorModel = await promptWithDefault(
        `  Model (${orchestratorProvider})`,
        defaultModelForProvider,
        options.model,
      );
    }

    const existingAuthCheck = await catalogModels.checkAuth(orchestratorProvider).catch(() => null);
    const providerChanged = orchestratorProvider !== currentOrch?.provider;
    const preservedCurrentKeyEnv = !providerChanged ? currentOrch?.apiKeyEnvVar : undefined;
    const suggestedKeyEnv =
      preservedCurrentKeyEnv ?? inferDefaultApiKeyEnvVar(orchestratorProvider) ?? '';
    let apiKeyEnvVar: string | undefined;
    let enteredApiKey: string | undefined;
    let oauthLoggedInDuringSetup = false;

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
      const providerMeta = catalogModels.getProvider(orchestratorProvider);
      const supportsOAuth = Boolean(providerMeta?.auth.oauth);
      let authMethod: 'oauth' | 'api_key' | 'skip' = 'api_key';

      if (supportsOAuth) {
        const oauthLabel = providerMeta?.auth.oauth?.loginLabel ?? `OAuth (${orchestratorProvider})`;
        const methodChoice = await selectOrFallback(
          {
            title: `  Authentication (${orchestratorProvider})`,
            options: [
              {
                value: 'oauth',
                label: 'Sign in with OAuth now',
                description: oauthLabel,
              },
              {
                value: 'api_key',
                label: 'Enter API key',
                description: 'saved locally to 0600 .env',
              },
              {
                value: 'skip',
                label: 'Skip for now',
                description: 'configure later via `pnpm specovo login` or .env',
              },
            ],
            initialValue: 'oauth',
            searchable: false,
          },
          undefined,
          'oauth',
        );
        authMethod =
          methodChoice === 'oauth' || methodChoice === 'api_key' || methodChoice === 'skip'
            ? methodChoice
            : 'skip';
      }

      if (authMethod === 'oauth') {
        const { runLogin } = await import('./login.js');
        await runLogin({
          homeDir: store.homeDir,
          env: options.env,
          providerId: orchestratorProvider,
          authType: 'oauth',
          prompter,
          stdout: out,
        });
        oauthLoggedInDuringSetup = true;
        writeInfo(`  ✓ Signed in to ${sanitizeTerminalText(orchestratorProvider)} via OAuth.`);
      } else if (authMethod === 'api_key') {
        const targetKeyEnv = apiKeyEnvVar ?? (suggestedKeyEnv || 'SPECOVO_WORKFLOW_API_KEY');
        const hasExistingKey = Boolean(effectiveEnvBefore[targetKeyEnv]?.trim());
        const hint = hasExistingKey
          ? 'masked; Enter to keep existing'
          : 'masked; Enter to skip';
        const rawKey = (
          await prompter.ask(`  API Key for ${orchestratorProvider} (${hint}): `, { secret: true })
        ).trim();
        if (rawKey.length > 0) {
          enteredApiKey = rawKey;
          apiKeyEnvVar = targetKeyEnv;
        }
      }
    }

    writeInfo('\n[3/3] Coding Harness (Default Coder CLI; Reviewer inherits by default)');
    const harnessDescriptions: Record<CodingHarness, string> = {
      claude: 'Anthropic Claude Code CLI',
      codex: 'OpenAI Codex CLI',
      agy: 'Antigravity CLI',
      pi: 'pi-coding-agent CLI',
    };
    const harnessOptions: SelectOption[] = CODING_HARNESS_VALUES.map((h) => ({
      value: h,
      label: h,
      description: harnessDescriptions[h],
      badge: isBinaryOnPath(h, options.env ?? process.env) ? '[installed]' : '[not on PATH]',
    }));
    const rawHarness = (
      await selectOrFallback(
        {
          title: '  Harness',
          options: harnessOptions,
          initialValue: currentConfig.development?.coder?.harness ?? 'claude',
          placeholder: 'claude, codex, agy, or pi',
        },
        options.coderHarness,
        currentConfig.development?.coder?.harness ?? 'claude',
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
      reposDir: resolvedReposDir,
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
    const workflowAuthenticated = Boolean(
      existingAuthCheck || oauthLoggedInDuringSetup || apiKeyConfigured,
    );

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

    const herdrIntegrationTarget = HERDR_INTEGRATION_TARGETS[coderHarness];
    let herdrIntegrationInstalled = false;
    if (options.herdrBinary !== null) {
      try {
        const resolvedHerdr = resolveHerdrBinary(
          options.herdrBinary ?? undefined,
          effectiveEnvAfter,
        );
        const checkStatus = async (): Promise<boolean> => {
          const { stdout } = await execFileAsync(resolvedHerdr, ['integration', 'status'], {
            env: effectiveEnvAfter,
            timeout: 5_000,
          });
          return parseHerdrIntegrationStatus(stdout).get(herdrIntegrationTarget) === 'installed';
        };
        herdrIntegrationInstalled = await checkStatus().catch(() => false);
        const shouldInstall =
          options.installHerdrIntegration === true ||
          (options.installHerdrIntegration === undefined &&
            interactive &&
            !options.prompter &&
            !herdrIntegrationInstalled);
        if (shouldInstall && !herdrIntegrationInstalled) {
          await execFileAsync(
            resolvedHerdr,
            ['integration', 'install', herdrIntegrationTarget],
            {
              env: effectiveEnvAfter,
              timeout: 8_000,
            },
          ).catch(() => undefined);
          herdrIntegrationInstalled = await checkStatus().catch(() => false);
        }
      } catch {
        // Best-effort: `specovo doctor` reports actionable `herdr integration install` hints.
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
      reposDir: resolvedReposDir,
      globalAdmins,
      orchestratorProvider,
      orchestratorModel,
      ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
      apiKeyConfigured,
      workflowAuthenticated,
      coderHarness,
      larkProfileConfigured,
      herdrIntegrationTarget,
      herdrIntegrationInstalled,
    };
  } finally {
    ownedPrompter?.close?.();
  }
}

export function formatSetupReport(report: SetupReport): string {
  const s = sanitizeTerminalText;
  const nextSteps: string[] = [];
  if (!report.workflowAuthenticated) {
    nextSteps.push(
      `Authenticate \`${s(report.orchestratorProvider)}\`: run \`pnpm specovo login ${s(report.orchestratorProvider)}\` or add its API key to \`${s(report.dotEnvPath)}\`.`,
    );
  }
  nextSteps.push(
    `Ensure your coding harness (\`${report.coderHarness}\`) is signed in on this host.`,
  );
  if (!report.herdrIntegrationInstalled) {
    nextSteps.push(
      `Enable Herdr session auto-restore for \`${report.coderHarness}\`: run \`herdr integration install ${s(report.herdrIntegrationTarget)}\`.`,
    );
  }
  nextSteps.push(
    'Run `pnpm specovo doctor`, then `pnpm specovo start` (chat naturally with the bot in DM or mention `@<bot-name>` in a Feishu/Lark group with a project name or Git URL, or locally run `pnpm specovo init --repo /path/to/repo`).',
  );

  const lines: string[] = [
    `SpecOvO global setup saved under ${s(report.specovoHome)}`,
    `  feishu.jsonc : ${s(report.feishuConfigPath)} (appId=${s(report.appId)}, domain=${report.domain}, reposDir=${s(report.reposDir)}, globalAdmins=${report.globalAdmins.length})`,
    `  config.jsonc : ${s(report.configPath)} (orchestrator=${s(report.orchestratorProvider)}/${s(report.orchestratorModel)}, coder=${report.coderHarness})`,
    `  .env (0600)  : ${s(report.dotEnvPath)} (${s(report.appSecretEnvVar)}=${report.appSecretConfigured ? 'set' : 'missing'}${report.apiKeyEnvVar ? `, ${s(report.apiKeyEnvVar)}=${report.apiKeyConfigured ? 'set' : 'not set'}` : ''})`,
    '',
    'Next steps:',
    ...nextSteps.map((step, idx) => `  ${idx + 1}. ${step}`),
  ];
  return `${lines.join('\n')}\n`;
}

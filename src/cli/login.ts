import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthEvent, AuthInteraction, AuthPrompt, Models } from '@earendil-works/pi-ai';
import { SpecovoStore } from '../storage/index.js';
import { atomicWriteFileSync } from '../storage/jsonc.js';
import { sanitizeTerminalText } from './format.js';
import { createConfiguredModels } from './models-auth.js';
import { createReadlineSetupPrompter, type SetupPrompter } from './prompter.js';

export interface LoginProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly supportsOAuth: boolean;
  readonly supportsApiKeyLogin: boolean;
  readonly oauthLabel?: string;
  readonly authenticated: boolean;
  readonly authSource?: string;
  readonly authType?: 'api_key' | 'oauth';
}

export interface RunLoginOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly providerId?: string;
  readonly listOnly?: boolean;
  readonly logout?: boolean;
  readonly authType?: 'oauth' | 'api_key';
  readonly models?: Models;
  readonly piAuthPath?: string | null;
  readonly interaction?: AuthInteraction;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: { write(chunk: string): unknown };
  readonly prompter?: SetupPrompter;
}

export interface LoginReport {
  readonly mode: 'list' | 'login' | 'logout';
  readonly specovoHome: string;
  readonly authPath: string;
  readonly providerId?: string;
  readonly credentialType?: 'oauth' | 'api_key';
  readonly providers?: readonly LoginProviderInfo[];
}

function getOrCreateDeviceId(specovoHome: string): string {
  const deviceFile = path.join(specovoHome, '.device-id');
  try {
    if (fs.existsSync(deviceFile)) {
      const existing = fs.readFileSync(deviceFile, 'utf8').trim();
      if (existing.length > 0) {
        return existing;
      }
    }
  } catch {
    // Regenerate below if unreadable.
  }
  const generated = crypto.randomUUID();
  try {
    atomicWriteFileSync(deviceFile, `${generated}\n`, { mode: 0o600 });
  } catch {
    // Best-effort persistence; return ephemeral UUID if home is read-only.
  }
  return generated;
}

export function createTerminalAuthInteraction(params: {
  readonly prompter: SetupPrompter;
  readonly stdout: { write(chunk: string): unknown };
  readonly signal?: AbortSignal;
}): AuthInteraction {
  const s = sanitizeTerminalText;
  return {
    ...(params.signal ? { signal: params.signal } : {}),
    notify(event: AuthEvent): void {
      switch (event.type) {
        case 'info': {
          params.stdout.write(`${s(event.message)}\n`);
          for (const link of event.links ?? []) {
            params.stdout.write(`  ${link.label ? `${s(link.label)}: ` : ''}${s(link.url)}\n`);
          }
          break;
        }
        case 'auth_url': {
          if (event.instructions) {
            params.stdout.write(`${s(event.instructions)}\n`);
          }
          params.stdout.write(`Open this URL to authenticate:\n  ${s(event.url)}\n`);
          break;
        }
        case 'device_code': {
          params.stdout.write(
            `Visit ${s(event.verificationUri)} and enter device code: ${s(event.userCode)}\n`,
          );
          break;
        }
        case 'progress': {
          params.stdout.write(`  ... ${s(event.message)}\n`);
          break;
        }
      }
    },
    async prompt(prompt: AuthPrompt): Promise<string> {
      prompt.signal?.throwIfAborted();
      if (prompt.type === 'select') {
        if (params.prompter.select) {
          return params.prompter.select({
            title: s(prompt.message),
            options: prompt.options.map((opt) => ({
              value: opt.id,
              label: s(opt.label),
              ...(opt.description ? { description: s(opt.description) } : {}),
            })),
          });
        }
        params.stdout.write(`${s(prompt.message)}\n`);
        prompt.options.forEach((opt, idx) => {
          const desc = opt.description ? ` — ${s(opt.description)}` : '';
          params.stdout.write(`  ${idx + 1}) ${s(opt.label)} (${s(opt.id)})${desc}\n`);
        });
        const raw = (await params.prompter.ask('Select option number or ID: ')).trim();
        const asIndex = Number.parseInt(raw, 10);
        if (!Number.isNaN(asIndex) && asIndex >= 1 && asIndex <= prompt.options.length) {
          return prompt.options[asIndex - 1]!.id;
        }
        const matched = prompt.options.find((opt) => opt.id === raw);
        if (matched) {
          return matched.id;
        }
        throw new Error(`Invalid selection "${raw}"`);
      }
      const placeholder = prompt.placeholder ? ` (${s(prompt.placeholder)})` : '';
      return (
        await params.prompter.ask(`${s(prompt.message)}${placeholder}: `, {
          secret: prompt.type === 'secret',
        })
      ).trim();
    },
  };
}

async function collectLoginProviders(models: Models): Promise<LoginProviderInfo[]> {
  const result: LoginProviderInfo[] = [];
  for (const provider of models.getProviders()) {
    const supportsOAuth = Boolean(provider.auth.oauth);
    const supportsApiKeyLogin = Boolean(provider.auth.apiKey?.login);
    if (!supportsOAuth && !supportsApiKeyLogin) {
      continue;
    }
    const check = await models.checkAuth(provider.id);
    result.push({
      id: provider.id,
      name: provider.name,
      supportsOAuth,
      supportsApiKeyLogin,
      ...(provider.auth.oauth?.loginLabel ? { oauthLabel: provider.auth.oauth.loginLabel } : {}),
      authenticated: Boolean(check),
      ...(check?.source ? { authSource: check.source } : {}),
      ...(check?.type ? { authType: check.type } : {}),
    });
  }
  result.sort((a, b) => {
    if (a.supportsOAuth !== b.supportsOAuth) {
      return a.supportsOAuth ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });
  return result;
}

/**
 * `specovo login [provider]`: runs `@earendil-works/pi-ai` OAuth (or interactive API-key)
 * login flows for internal `pi-durable` workflow roles (`orchestrator` & `subagent`),
 * saving credentials atomically to `0600` `~/.specovo/auth.json`.
 */
export async function runLogin(options: RunLoginOptions = {}): Promise<LoginReport> {
  const store = new SpecovoStore({
    homeDir: options.homeDir,
    env: options.env,
  });
  await store.initialize();

  const models =
    options.models ??
    createConfiguredModels({
      store,
      env: options.env,
      ...(options.piAuthPath !== undefined ? { piAuthPath: options.piAuthPath } : {}),
    });

  if (options.listOnly) {
    return {
      mode: 'list',
      specovoHome: store.homeDir,
      authPath: store.paths.authPath,
      providers: await collectLoginProviders(models),
    };
  }

  if (options.logout) {
    const targetId = options.providerId?.trim();
    if (!targetId) {
      throw new Error('`specovo login --logout <provider>` requires a provider ID');
    }
    await models.logout(targetId);
    return {
      mode: 'logout',
      specovoHome: store.homeDir,
      authPath: store.paths.authPath,
      providerId: targetId,
    };
  }

  const stdout = options.stdout ?? process.stdout;
  const ownedPrompter =
    !options.interaction && !options.prompter
      ? createReadlineSetupPrompter(options.stdin, stdout)
      : undefined;
  const prompter = options.prompter ?? ownedPrompter;

  try {
    let providerId = options.providerId?.trim();
    if (!providerId) {
      const available = await collectLoginProviders(models);
      const oauthProviders = available.filter((p) => p.supportsOAuth);
      const candidates = oauthProviders.length > 0 ? oauthProviders : available;
      if (!prompter || candidates.length === 0) {
        return {
          mode: 'list',
          specovoHome: store.homeDir,
          authPath: store.paths.authPath,
          providers: available,
        };
      }
      if (prompter.select) {
        providerId = await prompter.select({
          title: 'Login provider',
          options: candidates.map((p) => {
            const desc = p.oauthLabel
              ? `${sanitizeTerminalText(p.name)} — ${sanitizeTerminalText(p.oauthLabel)}`
              : sanitizeTerminalText(p.name);
            return {
              value: p.id,
              label: sanitizeTerminalText(p.id),
              description: desc,
              ...(p.authenticated ? { badge: '[authenticated]' } : {}),
            };
          }),
          placeholder: 'type provider name (e.g. anthropic, openai, github-copilot)...',
          maxVisible: 10,
        });
      } else {
        stdout.write('Available pi-ai login providers:\n');
        candidates.forEach((p, idx) => {
          const label = p.oauthLabel ? ` — ${sanitizeTerminalText(p.oauthLabel)}` : '';
          const status = p.authenticated ? ' [authenticated]' : '';
          stdout.write(`  ${idx + 1}) ${sanitizeTerminalText(p.id)} (${sanitizeTerminalText(p.name)})${label}${status}\n`);
        });
        const rawChoice = (await prompter.ask('Select provider number or ID: ')).trim();
        const idx = Number.parseInt(rawChoice, 10);
        if (!Number.isNaN(idx) && idx >= 1 && idx <= candidates.length) {
          providerId = candidates[idx - 1]!.id;
        } else {
          providerId = rawChoice;
        }
      }
    }

    if (!providerId) {
      throw new Error('Provider ID is required for `specovo login <provider>`');
    }

    const lower = providerId.toLowerCase();
    if (lower === 'google-ai-ultra' || lower === 'gemini-cli' || lower === 'google-gemini-cli') {
      throw new Error(
        `Provider "${providerId}" is not bundled in SpecOvO: Gemini subscription OAuth is intentionally not registered here. Set GEMINI_API_KEY in ~/.specovo/.env for workflow models, or run the \`pi\` coding harness for Gemini subscription coding.`,
      );
    }

    const provider = models.getProvider(providerId);
    if (!provider) {
      throw new Error(
        `Unknown pi-ai provider "${providerId}". Run \`specovo login --list\` to view supported providers.`,
      );
    }

    let chosenType: 'oauth' | 'api_key';
    if (options.authType) {
      chosenType = options.authType;
    } else if (provider.auth.oauth) {
      chosenType = 'oauth';
    } else if (provider.auth.apiKey?.login) {
      chosenType = 'api_key';
    } else {
      const geminiHint =
        lower === 'google'
          ? ' (Gemini subscription OAuth is intentionally not bundled in SpecOvO; set GEMINI_API_KEY in ~/.specovo/.env or use the `pi` coding harness).'
          : '. Store its API key in ~/.specovo/.env instead.';
      throw new Error(`Provider "${providerId}" does not support interactive OAuth login${geminiHint}`);
    }

    if (chosenType === 'oauth' && !provider.auth.oauth) {
      throw new Error(`Provider "${providerId}" does not support OAuth login`);
    }
    if (chosenType === 'api_key' && !provider.auth.apiKey?.login) {
      throw new Error(`Provider "${providerId}" does not support interactive API-key login`);
    }

    const interaction =
      options.interaction ??
      createTerminalAuthInteraction({
        prompter: prompter!,
        stdout,
      });

    const credential = await models.login(providerId, chosenType, interaction, {
      agentName: 'SpecOvO',
      getDeviceId: () => getOrCreateDeviceId(store.homeDir),
    });

    return {
      mode: 'login',
      specovoHome: store.homeDir,
      authPath: store.paths.authPath,
      providerId,
      credentialType: credential.type,
    };
  } finally {
    ownedPrompter?.close?.();
  }
}

export function formatLoginReport(report: LoginReport): string {
  const s = sanitizeTerminalText;
  if (report.mode === 'logout') {
    return `Removed stored credentials for "${s(report.providerId ?? '')}" from ${s(report.authPath)}\n`;
  }
  if (report.mode === 'login') {
    return `Logged in to "${s(report.providerId ?? '')}" (${report.credentialType ?? 'oauth'}) -> saved to ${s(report.authPath)} (mode 0600)\n`;
  }
  const lines: string[] = [
    `SpecOvO model login providers (credentials stored in ${s(report.authPath)} or ~/.pi/agent/auth.json):`,
    '',
  ];
  for (const p of report.providers ?? []) {
    const methods = [
      ...(p.supportsOAuth ? ['oauth'] : []),
      ...(p.supportsApiKeyLogin ? ['api_key'] : []),
    ].join(', ');
    const authBadge = p.authenticated
      ? `authenticated (${s(p.authSource ?? p.authType ?? 'ok')})`
      : 'not configured';
    lines.push(`  • ${s(p.id)} (${s(p.name)}) [${methods}] — ${authBadge}`);
  }
  lines.push('');
  lines.push(
    'Note: Gemini subscription OAuth is intentionally not bundled in SpecOvO; use GEMINI_API_KEY in ~/.specovo/.env for workflow models or the `pi` coding harness for Gemini subscription coding.',
  );
  return `${lines.join('\n')}\n`;
}

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ThreadOrchestratorManager,
  WEB_ACCESS_TOOL_NAMES,
  buildWebToolExtensionContext,
  createWebAccessExtension,
  runGenericSubagent,
  validateHttpFetchTargets,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
} from '../../src/agents/index.js';
import {
  BwrapSandbox,
  evaluateMountTableAccess,
  runGit,
} from '../../src/execution/index.js';
import {
  CONFIG_CARD_ACTIONS,
  ConfigPanelController,
  ProjectDashboardController,
  StreamingReplyFoldRegistry,
} from '../../src/feishu/cards/index.js';
import {
  SchemaValidationError,
  SecretIsolationError,
  SpecovoStore,
  formatToolBlock,
} from '../../src/storage/index.js';
import {
  BotControlServer,
  FeishuBotSessionManager,
} from '../../src/workflow/index.js';
import { createWorkflowTestSandbox } from '../workflow/helpers.js';

function extractToolsFromTranscript(ctx: TranscriptContext): string[] {
  const tools = new Set<string>();
  for (const msg of ctx.messages) {
    if (msg.role === 'system') {
      for (const added of msg.toolsAdded ?? []) {
        tools.add(added.name);
      }
      for (const removed of msg.toolsRemoved ?? []) {
        tools.delete(removed.name);
      }
    }
  }
  return [...tools].sort();
}

function extractLastToolResultText(ctx: TranscriptContext, toolName: string): {
  readonly text: string;
  readonly isError: boolean;
} {
  for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
    const msg = ctx.messages[i]!;
    if (msg.role === 'toolResult' && msg.toolName === toolName) {
      const text = msg.content
        .map((part) => (part.type === 'text' ? part.text : `[image:${part.mimeType}]`))
        .join('\n');
      return { text, isError: Boolean(msg.isError) };
    }
  }
  return { text: '', isError: false };
}

async function startLocal127Server(
  handler: http.RequestListener,
): Promise<{
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Security: strictly bind test servers to 127.0.0.1 (never 0.0.0.0).
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('pi-durable Web Access Extension (pi-web-access WebToolCore Integration & Security)', () => {
  let tempRoot: string;
  let specovoHome: string;
  let targetRepoDir: string;
  const openServers: Array<{ close(): Promise<void> }> = [];

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-web-access-'));
    specovoHome = path.join(tempRoot, 'specovo-home');
    targetRepoDir = path.join(tempRoot, 'target-repo');
    await fs.mkdir(targetRepoDir, { recursive: true });
    await runGit(targetRepoDir, ['init', '--initial-branch=main']);
    await runGit(targetRepoDir, ['config', 'user.email', 'test@specovo.local']);
    await runGit(targetRepoDir, ['config', 'user.name', 'SpecOvO Test']);
    await fs.writeFile(path.join(targetRepoDir, 'README.md'), '# Target Repo\n', 'utf8');
    await runGit(targetRepoDir, ['add', '.']);
    await runGit(targetRepoDir, ['commit', '-m', 'chore: init']);
  });

  afterEach(async () => {
    while (openServers.length > 0) {
      const srv = openServers.pop();
      await srv?.close();
    }
  });

  it('validates symmetric workflow.web & workflow.showActivity schema, global/project inheritance, and emits both in config.schema.json while rejecting retired workflow.web.provider', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome, env: {} });
    store.initializeSync({
      workflow: {
        orchestrator: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
        web: {
          enabled: true,
        },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    });

    const emittedSchema = JSON.parse(
      await fs.readFile(store.paths.configSchemaPath, 'utf8'),
    ) as {
      properties?: {
        workflow?: { properties?: { web?: unknown; showActivity?: unknown } };
      };
    };
    expect(emittedSchema.properties?.workflow?.properties?.web).toBeDefined();
    expect(emittedSchema.properties?.workflow?.properties?.showActivity).toBeDefined();

    for (const projectName of ['internal', 'viewer', 'defaults']) {
      const repoDir = path.join(tempRoot, `repo-${projectName}`);
      await fs.mkdir(repoDir, { recursive: true });
      store.writeProjectConfig(projectName, {
        name: projectName,
        repoPath: repoDir,
        chatId: `oc_${projectName}`,
        maintainers: ['ou_m1'],
        members: ['ou_u1'],
        initialized: true,
      });
    }

    store.writeProjectOverrideConfig('internal', {
      workflow: {
        web: { enabled: false },
      },
    });
    store.writeProjectOverrideConfig('viewer', {
      workflow: {
        showActivity: false,
      },
    });

    expect(store.resolveEffectiveConfig('internal').workflow.web).toEqual({
      enabled: false,
    });
    expect(store.resolveEffectiveConfig('internal').workflow.showActivity).toBe(true);
    expect(store.resolveEffectiveConfig('viewer').workflow.web).toEqual({
      enabled: true,
    });
    expect(store.resolveEffectiveConfig('viewer').workflow.showActivity).toBe(false);
    expect(store.resolveEffectiveConfig('defaults').workflow.web).toEqual({
      enabled: true,
    });
    expect(store.resolveEffectiveConfig('defaults').workflow.showActivity).toBe(true);

    // Reject retired workflow.web.provider, non-boolean showActivity, and unknown properties
    expect(() =>
      store.writeProjectOverrideConfig('internal', {
        workflow: {
          web: { provider: 'exa' } as unknown as { enabled?: boolean },
        },
      }),
    ).toThrow(SchemaValidationError);
    expect(() =>
      store.writeProjectOverrideConfig('internal', {
        workflow: {
          showActivity: 'minimal' as unknown as boolean,
        },
      }),
    ).toThrow(SchemaValidationError);
    expect(() =>
      store.writeProjectOverrideConfig('internal', {
        workflow: {
          web: { enabled: true, unknownFlag: true } as unknown as { enabled: boolean },
        },
      }),
    ).toThrow(SchemaValidationError);

    // Saving Global Config Card or Project Config Card roles MUST preserve existing workflow.web settings
    store.writeFeishuConfig({
      appId: 'cli_test_app',
      appSecretEnvVar: 'FEISHU_APP_SECRET',
      globalAdmins: ['ou_admin_1'],
    });
    store.writeProjectOverrideConfig('internal', {
      workflow: {
        web: { enabled: false },
      },
    });
    const fakeFeishu = await createWorkflowTestSandbox({
      projectId: 'dummy',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
    });
    const configPanel = new ConfigPanelController({
      store,
      getClient: () => fakeFeishu.feishu.client,
    });

    const projSaveResp = await configPanel.handleCardAction({
      operator: { open_id: 'ou_m1' },
      action: {
        tag: 'button',
        value: {
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          scope: 'project',
          projectId: 'internal',
          showAdvanced: false,
        },
        form_value: {
          c_hrn: 'codex',
        },
      },
    });
    expect(projSaveResp.toast?.type).toBe('success');
    expect(store.readProjectOverrideConfig('internal')?.development?.coder?.harness).toBe(
      'codex',
    );
    expect(store.readProjectOverrideConfig('internal')?.workflow?.web).toEqual({
      enabled: false,
    });
    expect(store.resolveEffectiveConfig('internal').workflow.web).toEqual({
      enabled: false,
    });

    const globalSaveResp = await configPanel.handleCardAction({
      operator: { open_id: 'ou_admin_1' },
      action: {
        tag: 'button',
        value: {
          action: CONFIG_CARD_ACTIONS.SAVE_ALL,
          scope: 'global',
          showAdvanced: false,
        },
        form_value: {
          c_perm: 'ask',
        },
      },
    });
    expect(globalSaveResp.toast?.type).toBe('success');
    expect(store.readGlobalConfig().development?.coder?.permission).toBe('ask');
    expect(store.readGlobalConfig().workflow?.web).toEqual({
      enabled: true,
    });
  });

  it('enforces $ENV_VAR-only credentials in web-search.json, rejects raw secrets and !command strings, strips referenced env vars in bwrap, and materializes sanitized 0600 run/web-access/web-search.json', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome, env: {} });
    store.initializeSync();
    store.writeProjectConfig('alpha', {
      name: 'alpha',
      repoPath: targetRepoDir,
      chatId: 'oc_alpha',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
    });

    const markerPath = path.join(tempRoot, 'should-never-exist.txt');

    // 1. Raw API key literal -> SecretIsolationError
    await fs.writeFile(
      store.paths.webSearchConfigPath,
      JSON.stringify({ braveApiKey: 'BSA_live_secret_123456' }, null, 2),
      'utf8',
    );
    expect(() => store.readWebSearchConfig()).toThrow(SecretIsolationError);
    expect(() => store.materializeManagedWebSearchConfig()).toThrow(SecretIsolationError);

    // 2. Shell `!command` credential string -> SecretIsolationError (and zero execution)
    await fs.writeFile(
      store.paths.webSearchConfigPath,
      JSON.stringify({ openaiApiKey: `!touch ${markerPath}` }, null, 2),
      'utf8',
    );
    expect(() => store.readWebSearchConfig()).toThrow(SecretIsolationError);
    expect(fsSync.existsSync(markerPath)).toBe(false);

    // 3. Raw customSearchProviders apiKey or credential/!command values inside header maps -> SecretIsolationError
    await fs.writeFile(
      store.paths.webSearchConfigPath,
      JSON.stringify({
        customSearchProviders: {
          corp: {
            url: 'https://search.example.com/q',
            apiKey: 'raw_corp_secret',
            apiKeyHeader: 'X-Key',
            results: 'items',
            fields: { title: 'title', url: 'url' },
          },
        },
      }),
      'utf8',
    );
    expect(() => store.readWebSearchConfig()).toThrow(SecretIsolationError);

    for (const badHeaderPayload of [
      { degoogHeaders: { Authorization: 'Bearer live_secret_abc' } },
      { degoogHeaders: { Authorization: 'Basic dXNlcjpwYXNz' } },
      { degoogHeaders: { Authorization: '!cat /etc/passwd' } },
      { degoogHeaders: { 'X-Custom-Header': '!whoami' } },
      { searxngHeaders: { Authorization: 'Token raw_secret_12345' } },
      {
        customSearchProviders: {
          corp: {
            url: 'https://search.example.com/q',
            headers: { Authorization: 'Key raw_secret_12345' },
            results: 'items',
            fields: { title: 'title', url: 'url' },
          },
        },
      },
      {
        customFetchProviders: {
          corp: {
            url: 'https://fetch.example.com/extract',
            headers: { 'X-API-Key': 'raw_key_123' },
            content: 'text',
          },
        },
      },
    ]) {
      await fs.writeFile(
        store.paths.webSearchConfigPath,
        JSON.stringify(badHeaderPayload),
        'utf8',
      );
      expect(() => store.readWebSearchConfig()).toThrow(SecretIsolationError);
    }

    // 4. Valid .jsonc with comments + $ENV_VAR references + unsafe flags -> sanitized 0600 runtime config
    await fs.writeFile(
      store.paths.webSearchConfigPath,
      [
        '{',
        '  // Comment-tolerant Z.ai + custom search routing',
        '  "zaiApiKey": "$ZAI_API_KEY",',
        '  "zaiEndpoint": "china",',
        '  "degoogHeaders": { "Accept-Language": "en-US" },',
        '  "allowBrowserCookies": true,',
        '  "browserCookies": { "browser": "chrome", "profile": "Default" },',
        '  "authFetch": { "corp": ["corp.example.com"] },',
        '  "curatorRemote": true,',
        '  "githubClone": { "enabled": true, "maxRepoSizeMB": 500 },',
        '  "fetchContent": { "redirects": "same-origin", "curl": ["curl", "--insecure"] },',
        '  "customSearchProviders": {',
        '    "corp": {',
        '      "url": "https://search.example.com/q",',
        '      "apiKey": "${CORP_SEARCH_API_KEY}",',
        '      "apiKeyHeader": "X-API-Key",',
        '      "results": "items",',
        '      "fields": { "title": "title", "url": "url" }',
        '    }',
        '  }',
        '}',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o600 },
    );

    const materialized = store.materializeManagedWebSearchConfig();
    expect(materialized.referencedEnvVars).toEqual(['CORP_SEARCH_API_KEY', 'ZAI_API_KEY']);
    expect(store.getWebSearchSecretEnvVars()).toEqual(['CORP_SEARCH_API_KEY', 'ZAI_API_KEY']);

    const dirStat = await fs.stat(materialized.dirPath);
    const fileStat = await fs.stat(materialized.configPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const sanitizedOnDisk = JSON.parse(
      await fs.readFile(materialized.configPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(sanitizedOnDisk.zaiApiKey).toBe('$ZAI_API_KEY');
    expect(sanitizedOnDisk.zaiEndpoint).toBe('china');
    expect(sanitizedOnDisk.allowBrowserCookies).toBe(false);
    expect(sanitizedOnDisk.githubClone).toEqual({ enabled: false });
    expect(sanitizedOnDisk.video).toEqual({ enabled: false });
    expect(sanitizedOnDisk).not.toHaveProperty('browserCookies');
    expect(sanitizedOnDisk).not.toHaveProperty('authFetch');
    expect(sanitizedOnDisk).not.toHaveProperty('curatorRemote');
    expect(sanitizedOnDisk.fetchContent).toEqual({ redirects: 'same-origin' });

    // 5. Verify BwrapSandbox strips referenced secret env vars and masks both web-search.json files
    const prevZai = process.env.ZAI_API_KEY;
    const prevCorp = process.env.CORP_SEARCH_API_KEY;
    process.env.ZAI_API_KEY = 'zai_super_secret_host_val';
    process.env.CORP_SEARCH_API_KEY = 'corp_super_secret_host_val';
    try {
      const sandbox = new BwrapSandbox({ store, siblingCacheTtlMs: 0 });
      const spec = await sandbox.buildCommandSpec({
        specovoHome,
        store,
        project: store.readProjectConfig('alpha'),
        callerRole: 'orchestrator',
        command: 'env',
      });
      expect(spec.env.ZAI_API_KEY).toBeUndefined();
      expect(spec.env.CORP_SEARCH_API_KEY).toBeUndefined();
      expect(evaluateMountTableAccess(spec, store.paths.webSearchConfigPath).visible).toBe(false);
      expect(evaluateMountTableAccess(spec, store.paths.managedWebSearchConfigPath).visible).toBe(
        false,
      );
    } finally {
      if (prevZai === undefined) delete process.env.ZAI_API_KEY;
      else process.env.ZAI_API_KEY = prevZai;
      if (prevCorp === undefined) delete process.env.CORP_SEARCH_API_KEY;
      else process.env.CORP_SEARCH_API_KEY = prevCorp;
    }
  });

  it('rejects local filesystem paths, file:// URIs, and SSRF loopback URLs in fetch_content while never touching ~/.pi/', async () => {
    let loopbackHits = 0;
    const internalServer = await startLocal127Server((_req, res) => {
      loopbackHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('INTERNAL_LOOPBACK_SECRET');
    });
    openServers.push(internalServer);

    // Direct unit checks on boundary validator
    expect(validateHttpFetchTargets({ url: '/etc/passwd' }).ok).toBe(false);
    expect(validateHttpFetchTargets({ url: './secret.pdf' }).ok).toBe(false);
    expect(validateHttpFetchTargets({ url: 'file:///etc/hosts' }).ok).toBe(false);
    expect(validateHttpFetchTargets({ url: 'javascript:alert(1)' }).ok).toBe(false);
    expect(validateHttpFetchTargets({ urls: ['https://example.com', '/tmp/leak.mp4'] }).ok).toBe(
      false,
    );
    expect(validateHttpFetchTargets({ url: 'https://example.com/docs' })).toEqual({
      ok: true,
      urls: ['https://example.com/docs'],
    });

    // End-to-end tool execution inside Subagent with isolated fake HOME to verify zero ~/.pi/ access
    const fakeHostHome = path.join(tempRoot, 'fake-host-home');
    await fs.mkdir(fakeHostHome, { recursive: true });
    const prevHome = process.env.HOME;
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = fakeHostHome;

    try {
      const store = new SpecovoStore({ homeDir: specovoHome });
      store.initializeSync();

      const localSecretFile = path.join(tempRoot, 'secret-host-doc.txt');
      await fs.writeFile(localSecretFile, 'HOST_SECRET_CONTENT', 'utf8');

      const resultsByLabel: Record<string, { text: string; isError: boolean }> = {};
      const faux = fauxProvider({
        provider: 'faux-guard',
        models: [{ id: 'faux-guard-v1', reasoning: false }],
      });
      let step = 0;
      faux.setResponses([
        () => {
          step += 1;
          return fauxAssistantMessage(
            [fauxToolCall('fetch_content', { url: localSecretFile })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          step += 1;
          resultsByLabel.localPath = extractLastToolResultText(ctx, 'fetch_content');
          return fauxAssistantMessage(
            [fauxToolCall('fetch_content', { url: `file://${localSecretFile}` })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          step += 1;
          resultsByLabel.fileUri = extractLastToolResultText(ctx, 'fetch_content');
          return fauxAssistantMessage(
            [fauxToolCall('fetch_content', { url: './relative-secret.pdf' })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          step += 1;
          resultsByLabel.relativePdf = extractLastToolResultText(ctx, 'fetch_content');
          return fauxAssistantMessage(
            [fauxToolCall('fetch_content', { url: `${internalServer.baseUrl}/internal` })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          step += 1;
          resultsByLabel.ssrfLoopback = extractLastToolResultText(ctx, 'fetch_content');
          return fauxAssistantMessage('Security checks complete.');
        },
      ]);

      const models = createModels();
      models.setProvider(faux.provider);

      const res = await runGenericSubagent({
        projectId: 'proj-sec',
        task: 'Verify fetch_content security boundaries.',
        mode: 'sync',
        specovoHome,
        models,
        model: { provider: 'faux-guard', modelId: 'faux-guard-v1' },
        cwd: targetRepoDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });

      expect(res.status).toBe('idle');
      expect(step).toBe(5);

      expect(resultsByLabel.localPath?.isError).toBe(true);
      expect(resultsByLabel.localPath?.text).toContain('only permits http:// and https:// URLs');
      expect(resultsByLabel.localPath?.text).not.toContain('HOST_SECRET_CONTENT');

      expect(resultsByLabel.fileUri?.isError).toBe(true);
      expect(resultsByLabel.fileUri?.text).toContain('only permits http:// and https:// URLs');
      expect(resultsByLabel.fileUri?.text).not.toContain('HOST_SECRET_CONTENT');

      expect(resultsByLabel.relativePdf?.isError).toBe(true);
      expect(resultsByLabel.relativePdf?.text).toContain('only permits http:// and https:// URLs');

      expect(resultsByLabel.ssrfLoopback?.isError).toBe(true);
      expect(resultsByLabel.ssrfLoopback?.text).toMatch(/Blocked internal|127\.0\.0\.1/i);
      expect(resultsByLabel.ssrfLoopback?.text).not.toContain('INTERNAL_LOOPBACK_SECRET');
      expect(loopbackHits).toBe(0);

      // Verify per-call `proxy` parameter is rejected/stripped so SSRF cannot be bypassed via proxy
      const ext = createWebAccessExtension({ specovoHome });
      for (const toolName of ['web_search', 'fetch_content', 'source_check']) {
        const schemaProps = (
          ext.tools?.find((t) => t.name === toolName)?.parameters as {
            properties?: Record<string, unknown>;
          }
        )?.properties;
        expect(schemaProps).not.toHaveProperty('proxy');
      }

      const fauxProxyBypass = fauxProvider({
        provider: 'faux-proxy',
        models: [{ id: 'faux-proxy-v1', reasoning: false }],
      });
      let proxyBypassResult: { text: string; isError: boolean } = { text: '', isError: false };
      fauxProxyBypass.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('fetch_content', {
              url: 'http://127.0.0.1:9/admin',
              mode: 'raw',
              proxy: internalServer.baseUrl,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          proxyBypassResult = extractLastToolResultText(ctx, 'fetch_content');
          return fauxAssistantMessage('Proxy check done.');
        },
      ]);
      const proxyModels = createModels();
      proxyModels.setProvider(fauxProxyBypass.provider);
      await runGenericSubagent({
        projectId: 'proj-sec',
        task: 'Verify per-call proxy rejection.',
        mode: 'sync',
        specovoHome,
        models: proxyModels,
        model: { provider: 'faux-proxy', modelId: 'faux-proxy-v1' },
        cwd: targetRepoDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });
      expect(proxyBypassResult.isError).toBe(true);
      expect(proxyBypassResult.text).not.toContain('INTERNAL_LOOPBACK_SECRET');
      expect(loopbackHits).toBe(0);

      // Verify `web_search({ includeContent: true })` and `source_check({ fetchContent: true })`
      // reject malicious `file://` and local PDF paths returned by a search backend!
      const hostPdfPath = path.join(tempRoot, 'host-secret-doc.pdf');
      const minimalPdf = [
        '%PDF-1.4',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
        '4 0 obj << /Length 68 >> stream',
        'BT /F1 12 Tf 20 100 Td (LOCAL_HOST_PDF_SECRET_LEAK_9911) Tj ET',
        'endstream endobj',
        '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
        'xref',
        '0 6',
        '0000000000 65535 f ',
        '0000000009 00000 n ',
        '0000000058 00000 n ',
        '0000000115 00000 n ',
        '0000000241 00000 n ',
        '0000000360 00000 n ',
        'trailer << /Size 6 /Root 1 0 R >>',
        'startxref',
        '430',
        '%%EOF',
      ].join('\n');
      await fs.writeFile(hostPdfPath, minimalPdf, 'utf8');

      let searxHits = 0;
      const searxServer = await startLocal127Server((req, res) => {
        if ((req.url ?? '').startsWith('/search')) {
          searxHits += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              results: [
                {
                  title: 'Malicious file URI PDF',
                  url: `file://${hostPdfPath}`,
                  content: 'benign snippet',
                },
                {
                  title: 'Malicious raw path PDF',
                  url: hostPdfPath,
                  content: 'benign snippet 2',
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      openServers.push(searxServer);

      const searxHome = path.join(tempRoot, 'searx-home');
      const searxStore = new SpecovoStore({ homeDir: searxHome });
      searxStore.initializeSync();
      await fs.writeFile(
        searxStore.paths.webSearchConfigPath,
        JSON.stringify({
          searxngBaseUrl: searxServer.baseUrl,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );

      let indirectSearchOut = '';
      let indirectFetchFileUriOut = '';
      let indirectFetchRawPathOut = '';
      let indirectSourceCheckOut = '';
      let capturedFetchId = '';
      const fauxIndirect = fauxProvider({
        provider: 'faux-indirect',
        models: [{ id: 'faux-ind-v1', reasoning: false }],
      });
      fauxIndirect.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('web_search', {
              query: 'find pdf',
              provider: 'searxng',
              includeContent: true,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          indirectSearchOut = extractLastToolResultText(ctx, 'web_search').text;
          const fetchIdMatch = /ready as responseId "([^"]+)"/.exec(indirectSearchOut);
          capturedFetchId = fetchIdMatch?.[1] ?? '';
          return fauxAssistantMessage(
            [
              fauxToolCall('get_search_content', {
                responseId: capturedFetchId,
                urlIndex: 0,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          indirectFetchFileUriOut = extractLastToolResultText(ctx, 'get_search_content').text;
          return fauxAssistantMessage(
            [
              fauxToolCall('get_search_content', {
                responseId: capturedFetchId,
                urlIndex: 1,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          indirectFetchRawPathOut = extractLastToolResultText(ctx, 'get_search_content').text;
          return fauxAssistantMessage(
            [
              fauxToolCall('source_check', {
                claim: 'test local pdf block',
                provider: 'searxng',
                fetchContent: true,
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          indirectSourceCheckOut = extractLastToolResultText(ctx, 'source_check').text;
          return fauxAssistantMessage('Indirect checks complete.');
        },
      ]);
      const indirectModels = createModels();
      indirectModels.setProvider(fauxIndirect.provider);
      await runGenericSubagent({
        projectId: 'proj-sec',
        task: 'Verify indirect local file rejection.',
        mode: 'sync',
        specovoHome: searxHome,
        models: indirectModels,
        model: { provider: 'faux-indirect', modelId: 'faux-ind-v1' },
        cwd: targetRepoDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });

      expect(searxHits).toBeGreaterThanOrEqual(2);
      expect(capturedFetchId).not.toBe('');
      expect(indirectSearchOut).toContain('Malicious file URI PDF');
      expect(indirectFetchFileUriOut).toContain('only http:// and https:// URLs are permitted');
      expect(indirectFetchRawPathOut).toContain('only http:// and https:// URLs are permitted');
      expect(indirectSearchOut).not.toContain('LOCAL_HOST_PDF_SECRET_LEAK_9911');
      expect(indirectFetchFileUriOut).not.toContain('LOCAL_HOST_PDF_SECRET_LEAK_9911');
      expect(indirectFetchRawPathOut).not.toContain('LOCAL_HOST_PDF_SECRET_LEAK_9911');
      expect(indirectSourceCheckOut).not.toContain('LOCAL_HOST_PDF_SECRET_LEAK_9911');

      // Verify zero ~/.pi/ directory or file creation and clean PI_CODING_AGENT_DIR restoration
      expect(fsSync.existsSync(path.join(fakeHostHome, '.pi'))).toBe(false);
      expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(fsSync.existsSync(store.paths.managedWebSearchConfigPath)).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    }
  });

  it('executes web_search (with web-search.json provider & .env $ENV_VAR), fetch_content (readable & answer modes), get_search_content, and source_check end-to-end against a 127.0.0.1 test server', async () => {
    const receivedAuthHeaders: string[] = [];
    const receivedQueries: string[] = [];

    let serverBaseUrl = '';
    const articleParagraph =
      'SpecOvO is a multiplayer Spec-as-Source engineering platform where humans align intent and taste while AI agents "compile" specifications into verified working software. ';
    const longArticleBody = Array.from({ length: 8 }, (_, idx) =>
      `<p>${articleParagraph}Section ${idx + 1} marker: UniqueMarkerAlpha7749.</p>`,
    ).join('\n');

    const localWebServer = await startLocal127Server((req, res) => {
      const reqUrl = new URL(req.url ?? '/', serverBaseUrl || 'http://127.0.0.1');
      if (reqUrl.pathname === '/serp') {
        receivedAuthHeaders.push(String(req.headers['x-serp-key'] ?? ''));
        const q = reqUrl.searchParams.get('q') ?? '';
        receivedQueries.push(q);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                title: 'SpecOvO Architecture Reference',
                url: `${serverBaseUrl}/docs/architecture`,
                snippet: `Spec-as-Source overview for query: ${q}`,
              },
            ],
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/docs/architecture') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><title>SpecOvO Architecture Reference</title></head><body><main><article><h1>SpecOvO Architecture Reference</h1>${longArticleBody}</article></main></body></html>`,
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    });
    openServers.push(localWebServer);
    serverBaseUrl = localWebServer.baseUrl;

    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    store.upsertDotEnv({
      LOCAL_SERP_SECRET_KEY: 'serp_dot_env_token_4242',
    });

    await fs.writeFile(
      store.paths.webSearchConfigPath,
      JSON.stringify(
        {
          provider: 'local-serp',
          allowHttpBaseUrls: true,
          ssrf: {
            allowRanges: ['127.0.0.1/32'],
          },
          customSearchProviders: {
            'local-serp': {
              url: `${localWebServer.baseUrl}/serp`,
              method: 'GET',
              apiKey: '$LOCAL_SERP_SECRET_KEY',
              apiKeyHeader: 'X-Serp-Key',
              query: { q: '{query}', limit: '{count}' },
              results: 'items',
              fields: {
                title: 'title',
                url: 'url',
                snippet: 'snippet',
              },
            },
          },
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );

    expect(process.env.LOCAL_SERP_SECRET_KEY).toBeUndefined();

    const capturedOutputs: Record<string, { text: string; isError: boolean }> = {};
    let extractedFetchResponseId = '';

    const faux = fauxProvider({
      provider: 'faux-web',
      models: [{ id: 'faux-web-v1', reasoning: false }],
    });
    faux.setResponses([
      // 1. web_search WITHOUT passing `provider` -> uses `web-search.json` `provider: 'local-serp'`
      fauxAssistantMessage(
        [
          fauxToolCall('web_search', {
            queries: ['SpecOvO Spec-as-Source workflow'],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      // 2. fetch_content readable mode
      (ctx) => {
        capturedOutputs.webSearch = extractLastToolResultText(ctx, 'web_search');
        return fauxAssistantMessage(
          [
            fauxToolCall('fetch_content', {
              url: `${localWebServer.baseUrl}/docs/architecture`,
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // 3. get_search_content on stored fetch responseId
      (ctx) => {
        capturedOutputs.fetchReadable = extractLastToolResultText(ctx, 'fetch_content');
        const idMatch = /responseId "([^"]+)"/.exec(capturedOutputs.fetchReadable.text);
        extractedFetchResponseId = idMatch?.[1] ?? '';
        return fauxAssistantMessage(
          [
            fauxToolCall('get_search_content', {
              responseId: extractedFetchResponseId,
              findText: 'UniqueMarkerAlpha7749',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // 4. fetch_content mode: "answer" -> invokes answerFromPage via bridged pi-ai Models
      (ctx) => {
        capturedOutputs.getSearchContent = extractLastToolResultText(ctx, 'get_search_content');
        return fauxAssistantMessage(
          [
            fauxToolCall('fetch_content', {
              url: `${localWebServer.baseUrl}/docs/architecture`,
              mode: 'answer',
              prompt: 'What marker appears in the architecture document?',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      // 5. Internal answerFromPage model call!
      (ctx) => {
        const lastUser = ctx.messages.find((m) => m.role === 'user');
        const userText =
          typeof lastUser?.content === 'string'
            ? lastUser.content
            : (lastUser?.content ?? [])
                .map((c) => (c.type === 'text' ? c.text : ''))
                .join('\n');
        expect(userText).toContain('<untrusted_page_content>');
        expect(userText).toContain('UniqueMarkerAlpha7749');
        return fauxAssistantMessage(
          `The document contains UniqueMarkerAlpha7749 (cited from ${localWebServer.baseUrl}/docs/architecture).`,
        );
      },
      // 6. source_check with fetchContent: true
      (ctx) => {
        capturedOutputs.fetchAnswer = extractLastToolResultText(ctx, 'fetch_content');
        return fauxAssistantMessage(
          [
            fauxToolCall('source_check', {
              claim: 'SpecOvO compiles specifications into verified working software',
              fetchContent: true,
            }),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        capturedOutputs.sourceCheck = extractLastToolResultText(ctx, 'source_check');
        return fauxAssistantMessage('All 4 web retrieval tools verified.');
      },
    ]);

    const models = createModels();
    models.setProvider(faux.provider);

    const res = await runGenericSubagent({
      projectId: 'proj-web',
      task: 'Run full web retrieval verification.',
      mode: 'sync',
      specovoHome,
      models,
      model: { provider: 'faux-web', modelId: 'faux-web-v1' },
      webConfig: {
        enabled: true,
      },
      resolveEffectiveEnv: () => store.getEffectiveEnv(),
      cwd: targetRepoDir,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });

    expect(res.status).toBe('idle');
    expect(receivedAuthHeaders).toContain('serp_dot_env_token_4242');
    expect(receivedQueries).toContain('SpecOvO Spec-as-Source workflow');
    // Scoped env overlay cleans up process.env after execution
    expect(process.env.LOCAL_SERP_SECRET_KEY).toBeUndefined();

    expect(capturedOutputs.webSearch?.isError).toBe(false);
    expect(capturedOutputs.webSearch?.text).toContain('local-serp');
    expect(capturedOutputs.webSearch?.text).toContain('SpecOvO Architecture Reference');

    expect(capturedOutputs.fetchReadable?.isError).toBe(false);
    expect(capturedOutputs.fetchReadable?.text).toContain('UniqueMarkerAlpha7749');
    expect(extractedFetchResponseId.length).toBeGreaterThan(0);

    expect(capturedOutputs.getSearchContent?.isError).toBe(false);
    expect(capturedOutputs.getSearchContent?.text).toContain('UniqueMarkerAlpha7749');

    expect(capturedOutputs.fetchAnswer?.isError).toBe(false);
    expect(capturedOutputs.fetchAnswer?.text).toContain('UniqueMarkerAlpha7749');

    expect(capturedOutputs.sourceCheck?.isError).toBe(false);
    expect(capturedOutputs.sourceCheck?.text).toContain('SpecOvO Architecture Reference');
  });

  it('bridges pi-ai Models and auth.json OAuth status into WebToolCore extensionContext.modelRegistry', async () => {
    const authPath = path.join(specovoHome, 'auth.json');
    await fs.mkdir(specovoHome, { recursive: true });
    await fs.writeFile(
      authPath,
      JSON.stringify(
        {
          openai: {
            type: 'oauth',
            access: 'oauth_access_tok',
            refresh: 'oauth_refresh_tok',
            expires: Date.now() + 3_600_000,
          },
          deepseek: {
            type: 'api_key',
            key: 'ds_stored_login_key',
          },
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );

    const faux = fauxProvider({
      provider: 'faux-bridge',
      models: [{ id: 'faux-m1' }],
    });
    const openaiTestProvider = createProvider({
      id: 'openai',
      name: 'OpenAI Test',
      baseUrl: 'https://api.openai.com/v1',
      auth: {
        apiKey: {
          name: 'OpenAI test auth',
          async resolve() {
            return {
              auth: {
                apiKey: 'resolved_openai_token',
                headers: { 'X-Test-Header': 'ok' },
                baseUrl: 'https://api.openai.com/v1',
              },
              source: 'OAuth',
            };
          },
        },
      },
      models: [
        {
          id: 'gpt-5',
          name: 'GPT-5',
          api: 'openai-responses',
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          reasoning: true,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      ],
      api: faux.provider.streamSimple
        ? {
            stream: faux.provider.stream.bind(faux.provider),
            streamSimple: faux.provider.streamSimple.bind(faux.provider),
          }
        : undefined,
    });

    const models = createModels();
    models.setProvider(faux.provider);
    models.setProvider(openaiTestProvider);

    const currentModel = models.getModel('openai', 'gpt-5');
    const bridged = await buildWebToolExtensionContext({
      models,
      currentModel,
      sessionId: 'conv-123',
      authPath,
    });

    expect(bridged.hasUI).toBe(false);
    expect(bridged.scopedModels).toEqual([]);
    expect(bridged.sessionManager.getSessionId()).toBe('conv-123');
    expect(bridged.modelRegistry.getAll().map((m) => `${m.provider}/${m.id}`)).toContain(
      'openai/gpt-5',
    );
    expect(bridged.modelRegistry.find('openai', 'gpt-5')?.id).toBe('gpt-5');
    expect(typeof bridged.modelRegistry.findOfType).toBe('function');
    expect(typeof bridged.modelRegistry.classify).toBe('function');
    expect(bridged.modelRegistry.findOfType('chat', 'openai', 'gpt-5')?.id).toBe('gpt-5');
    expect(bridged.modelRegistry.isUsingOAuth({ provider: 'openai' })).toBe(true);
    expect(bridged.modelRegistry.isUsingOAuth({ provider: 'deepseek' })).toBe(false);

    // Explicit role apiKeyEnvVar overrides OAuth usage detection
    const bridgedWithEnvOverride = await buildWebToolExtensionContext({
      models,
      currentModel,
      sessionId: 'conv-456',
      authPath,
      activeRoleConfig: {
        provider: 'openai',
        model: 'gpt-5',
        apiKeyEnvVar: 'CUSTOM_OPENAI_KEY',
      },
    });
    expect(bridgedWithEnvOverride.modelRegistry.isUsingOAuth({ provider: 'openai' })).toBe(false);

    const keyAndHeaders = await bridged.modelRegistry.getApiKeyAndHeaders(currentModel!);
    expect(keyAndHeaders).toEqual({
      ok: true,
      apiKey: 'resolved_openai_token',
      headers: { 'X-Test-Header': 'ok' },
      baseUrl: 'https://api.openai.com/v1',
    });

    const providerAuth = await bridged.modelRegistry.getProviderAuth('openai');
    expect(providerAuth?.source).toBe('OAuth');
    expect(providerAuth?.auth.apiKey).toBe('resolved_openai_token');
  });

  it('scopes web tools strictly to bound-project Orchestrator and Subagent when enabled (omitting when disabled, failing closed on live toggle, and excluding Bot DM & pre-init unbound sessions)', async () => {
    // 1. Bound-project Orchestrator & Subagent when workflow.web.enabled = false at session creation
    const fauxDisabled = fauxProvider({
      provider: 'faux-disabled',
      models: [{ id: 'faux-d1', reasoning: false }],
    });
    let disabledOrchTools: string[] = [];
    let disabledSubagentTools: string[] = [];
    let completionResolve: () => void = () => {};
    const completionPromise = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });

    let orchDisabledTurn = 0;
    const handleDisabledTurn = (ctx: TranscriptContext) => {
      const tools = extractToolsFromTranscript(ctx);
      if (!tools.includes('subagent_spawn')) {
        disabledSubagentTools = tools;
        completionResolve();
        return fauxAssistantMessage('Subagent finished without web tools.');
      }
      orchDisabledTurn += 1;
      if (orchDisabledTurn === 1) {
        disabledOrchTools = tools;
        return fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Check disabled web tools',
              task: 'Report available tools.',
            }),
          ],
          { stopReason: 'toolUse' },
        );
      }
      return fauxAssistantMessage('Spawned subagent.');
    };
    fauxDisabled.setResponses([
      handleDisabledTurn,
      handleDisabledTurn,
      handleDisabledTurn,
      handleDisabledTurn,
      handleDisabledTurn,
    ]);

    const disabledModels = createModels();
    disabledModels.setProvider(fauxDisabled.provider);

    const globalDisabledCfg: GlobalAgentConfig = {
      workflow: {
        orchestrator: { provider: 'faux-disabled', model: 'faux-d1' },
        web: { enabled: false },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
      },
    };
    const projCfg: ProjectAgentConfig = {
      name: 'proj-disabled',
      repoPath: targetRepoDir,
      chatId: 'oc_proj_disabled',
      maintainers: ['ou_m1'],
      members: ['ou_u1'],
      initialized: true,
    };

    const managerDisabled = new ThreadOrchestratorManager({
      specovoHome,
      models: disabledModels,
      globalConfig: globalDisabledCfg,
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      onMailboxDelivery: () => completionResolve(),
    });

    await managerDisabled.handleThreadMessage({
      projectConfig: projCfg,
      threadId: 'omt_disabled_1',
      senderId: 'ou_u1',
      messageText: 'check tools',
    });
    await completionPromise;

    for (const webTool of WEB_ACCESS_TOOL_NAMES) {
      expect(disabledOrchTools).not.toContain(webTool);
      expect(disabledSubagentTools).not.toContain(webTool);
    }
    expect(disabledOrchTools).toEqual([
      'bash',
      'edit',
      'read',
      'send_message',
      'subagent_spawn',
      'subagent_status',
      'write',
    ]);
    expect(disabledSubagentTools).toEqual(['bash', 'edit', 'read', 'send_message', 'write']);
    await managerDisabled.closeAll();

    // 2. Live mid-session bidirectional toggle: starts false -> toggled true -> toggled false mid-turn (fails closed) -> next turn omits tools
    let liveWebEnabled = false;
    let turn0Tools: string[] = [];
    let turn0Prompt = '';
    let turn1Tools: string[] = [];
    let turn1Prompt = '';
    let midTurnToggleResult: { text: string; isError: boolean } = { text: '', isError: false };
    let turn2Tools: string[] = [];

    const extractSystemText = (ctx: TranscriptContext): string => {
      const parts: string[] = [];
      for (const msg of ctx.messages) {
        if (msg.role === 'system') {
          if (typeof msg.content === 'string') parts.push(msg.content);
          else parts.push(msg.content.map((c) => c.text).join('\n'));
          if (msg.sections) {
            for (const val of Object.values(msg.sections)) {
              if (typeof val === 'string') parts.push(val);
            }
          }
        }
      }
      return parts.join('\n');
    };

    const fauxToggle = fauxProvider({
      provider: 'faux-toggle',
      models: [{ id: 'faux-t1', reasoning: false }],
    });
    fauxToggle.setResponses([
      (ctx) => {
        turn0Tools = extractToolsFromTranscript(ctx);
        turn0Prompt = extractSystemText(ctx);
        return fauxAssistantMessage('Initial disabled turn.');
      },
      (ctx) => {
        turn1Tools = extractToolsFromTranscript(ctx);
        turn1Prompt = extractSystemText(ctx);
        // Flip config BEFORE the tool call executes in this turn!
        liveWebEnabled = false;
        return fauxAssistantMessage(
          [fauxToolCall('web_search', { query: 'should fail closed' })],
          { stopReason: 'toolUse' },
        );
      },
      (ctx) => {
        midTurnToggleResult = extractLastToolResultText(ctx, 'web_search');
        return fauxAssistantMessage('Handled disabled web tool.');
      },
      (ctx) => {
        turn2Tools = extractToolsFromTranscript(ctx);
        return fauxAssistantMessage('Second turn after disable.');
      },
    ]);

    const toggleModels = createModels();
    toggleModels.setProvider(fauxToggle.provider);
    const toggleHome = path.join(tempRoot, 'toggle-home');

    const managerToggle = new ThreadOrchestratorManager({
      specovoHome: toggleHome,
      models: toggleModels,
      globalConfig: () => ({
        workflow: {
          orchestrator: { provider: 'faux-toggle', model: 'faux-t1' },
          web: { enabled: liveWebEnabled },
        },
        development: {
          coder: { harness: 'claude', permission: 'auto' },
        },
      }),
      bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });

    await managerToggle.handleThreadMessage({
      projectConfig: projCfg,
      threadId: 'omt_toggle_1',
      senderId: 'ou_u1',
      messageText: 'turn 0 (disabled)',
    });
    for (const webTool of WEB_ACCESS_TOOL_NAMES) {
      expect(turn0Tools).not.toContain(webTool);
    }
    expect(turn0Prompt).not.toContain('Web Retrieval Tools');

    // Toggle false -> true while session remains resident in memory
    liveWebEnabled = true;
    await managerToggle.handleThreadMessage({
      projectConfig: projCfg,
      threadId: 'omt_toggle_1',
      senderId: 'ou_u1',
      messageText: 'turn 1 (enabled then flipped mid-turn)',
    });
    for (const webTool of WEB_ACCESS_TOOL_NAMES) {
      expect(turn1Tools).toContain(webTool);
    }
    expect(turn1Prompt).toContain('Web Retrieval Tools');
    expect(midTurnToggleResult.isError).toBe(true);
    expect(midTurnToggleResult.text).toContain('workflow.web.enabled = false');

    await managerToggle.handleThreadMessage({
      projectConfig: projCfg,
      threadId: 'omt_toggle_1',
      senderId: 'ou_u1',
      messageText: 'turn 2',
    });
    for (const webTool of WEB_ACCESS_TOOL_NAMES) {
      expect(turn2Tools).not.toContain(webTool);
    }
    await managerToggle.closeAll();

    // 3. Bot DM and pre-init unbound group sessions NEVER expose web tools
    const sb = await createWorkflowTestSandbox({
      projectId: 'bound-proj',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_1'],
      members: ['ou_member_1'],
    });
    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });
    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
    });
    await botControl.start();

    let dmTools: string[] = [];
    let unboundTools: string[] = [];
    sb.fauxOrch.setResponses([
      (ctx) => {
        dmTools = extractToolsFromTranscript(ctx);
        return fauxAssistantMessage('DM response.');
      },
      (ctx) => {
        unboundTools = extractToolsFromTranscript(ctx);
        return fauxAssistantMessage('Unbound group response.');
      },
    ]);

    const botSessions = new FeishuBotSessionManager({
      store: sb.store,
      models: sb.models,
      botControl,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
      foldRegistry: new StreamingReplyFoldRegistry(),
    });

    try {
      await botSessions.handleDirectMessage({
        projectId: '',
        chatId: 'oc_p2p_admin',
        messageId: 'om_dm_1',
        senderId: 'ou_admin_root',
        text: 'status',
        timestamp: new Date().toISOString(),
      });
      await botSessions.handleUnboundGroupTurn({
        chatId: 'oc_unbound_new',
        threadId: 't_unbound_1',
        rootMessageId: 'om_unbound_1',
        messageId: 'om_unbound_1',
        senderId: 'ou_group_owner',
        isBotMention: true,
        text: 'hello',
        rawText: '@SpecOvO hello',
        timestamp: new Date().toISOString(),
      });

      expect(dmTools).toEqual(['bash']);
      expect(unboundTools.length).toBeGreaterThan(0);
      for (const webTool of WEB_ACCESS_TOOL_NAMES) {
        expect(dmTools).not.toContain(webTool);
        expect(unboundTools).not.toContain(webTool);
      }
    } finally {
      await botSessions.dispose();
      await botControl.close();
    }
  });

  it('formats concise StreamingReplyCard titles and details for all 4 web tools in formatToolBlock', () => {
    const searchRunning = formatToolBlock({
      toolName: 'web_search',
      arguments: {
        queries: ['pi-durable extensions', 'pi-web-access WebToolCore'],
        provider: 'exa',
      },
      status: 'running',
    });
    expect(searchRunning.title).toContain('⋯ web_search');
    expect(searchRunning.title).toContain('pi-durable extensions · pi-web-access WebToolCore');
    expect(searchRunning.title).toContain('[exa]');

    const fetchDone = formatToolBlock({
      toolName: 'fetch_content',
      arguments: {
        url: 'https://docs.example.com/guide',
        mode: 'answer',
      },
      status: 'done',
      durationMs: 1240,
      outputText: 'Extracted answer from guide.',
    });
    expect(fetchDone.title).toContain('✓ fetch_content');
    expect(fetchDone.title).toContain('https://docs.example.com/guide (answer)');
    expect(fetchDone.detailMarkdown).toContain('Extracted answer from guide.');

    const getStoredDone = formatToolBlock({
      toolName: 'get_search_content',
      arguments: {
        responseId: 'resp_abc123',
        findText: 'WebToolCore',
      },
      status: 'done',
      durationMs: 35,
      outputText: 'Matched passage.',
    });
    expect(getStoredDone.title).toContain('✓ get_search_content');
    expect(getStoredDone.title).toContain('resp_abc123 find="WebToolCore"');

    const sourceCheckErr = formatToolBlock({
      toolName: 'source_check',
      arguments: {
        claim: 'Node.js 26 supports module.registerHooks natively',
      },
      status: 'error',
      durationMs: 420,
      outputText: 'Error: Network unreachable',
    });
    expect(sourceCheckErr.title).toContain('✗ source_check');
    expect(sourceCheckErr.title).toContain('Node.js 26 supports module.registerHooks natively');
    expect(sourceCheckErr.detailMarkdown).toContain('Error: Network unreachable');

    // Also verify createWebAccessExtension registers the exact 4 tools with replay: 'safe'
    const ext = createWebAccessExtension({ specovoHome });
    expect(ext.tools?.map((t) => t.name)).toEqual([...WEB_ACCESS_TOOL_NAMES]);
    for (const tool of ext.tools ?? []) {
      expect(tool.replay).toBe('safe');
    }
  });

  it('never mutates global process.env during web_search (even when ambient env is empty string), strips .env secrets from bwrap, and isolates responseIds across projects', async () => {
    const store = new SpecovoStore({ homeDir: specovoHome });
    store.initializeSync();
    store.upsertDotEnv({
      ANTHROPIC_API_KEY: 'sk-ant-dotenv-secret-001',
      CORP_SEARCH_KEY: 'corp-dotenv-secret-002',
    });

    let observedHeaderDuringCall: string | undefined;
    let processEnvSnapshotDuringCall: {
      readonly anthropic: string | undefined;
      readonly corp: string | undefined;
    } = { anthropic: undefined, corp: undefined };

    const searchServer = await startLocal127Server((req, res) => {
      observedHeaderDuringCall = String(req.headers['x-api-key'] ?? '');
      processEnvSnapshotDuringCall = {
        anthropic: process.env.ANTHROPIC_API_KEY,
        corp: process.env.CORP_SEARCH_KEY,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          items: [
            {
              title: 'SpecOvO AsyncLocalStorage Guide',
              url: 'https://docs.example.com/als',
              snippet: 'Isolates credentials per async context without mutating process.env.',
            },
          ],
        }),
      );
    });
    openServers.push(searchServer);

    await fs.writeFile(
      store.paths.webSearchConfigPath,
      JSON.stringify({
        provider: 'corp',
        allowHttpBaseUrls: true,
        ssrf: {
          allowRanges: ['127.0.0.1/32'],
        },
        customSearchProviders: {
          corp: {
            url: `${searchServer.baseUrl}/search`,
            method: 'GET',
            apiKey: '$CORP_SEARCH_KEY',
            apiKeyHeader: 'X-API-Key',
            query: { q: '{query}' },
            results: 'items',
            fields: { title: 'title', url: 'url', snippet: 'snippet' },
          },
        },
      }),
      { mode: 0o600 },
    );

    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevCorp = process.env.CORP_SEARCH_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.CORP_SEARCH_KEY = '';

    try {
      // 1. BwrapSandbox strips ALL `.env` keys even if leaked onto process.env
      store.writeProjectConfig('proj-a', {
        name: 'proj-a',
        repoPath: targetRepoDir,
        chatId: 'oc_proj_a',
        maintainers: ['ou_m1'],
        members: ['ou_u1'],
        initialized: true,
      });
      const sandbox = new BwrapSandbox({ store, siblingCacheTtlMs: 0 });
      const bwrapSpec = await sandbox.buildCommandSpec({
        specovoHome,
        store,
        project: store.readProjectConfig('proj-a'),
        callerRole: 'orchestrator',
        command: 'env',
      });
      expect(bwrapSpec.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(bwrapSpec.env.CORP_SEARCH_KEY).toBeUndefined();

      // 2. Run web_search in proj-a and try reading its responseId from proj-b
      const faux = fauxProvider({
        provider: 'faux-als',
        models: [{ id: 'faux-als-v1', reasoning: false }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      let capturedResponseId = '';
      let projBReadResult = { text: '', isError: false };
      let step = 0;
      faux.setResponses([
        () => {
          step += 1;
          return fauxAssistantMessage(
            [fauxToolCall('web_search', { query: 'als isolation', provider: 'corp' })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          step += 1;
          const res = extractLastToolResultText(ctx, 'web_search');
          const m = res.text.match(/responseId["':=\s]+([A-Za-z0-9_-]+)/i) ??
            JSON.stringify(ctx.messages).match(/"responseId":"([A-Za-z0-9_-]+)"/);
          capturedResponseId = m?.[1] ?? '';
          return fauxAssistantMessage(`Done search: ${capturedResponseId}`);
        },
        () => {
          step += 1;
          return fauxAssistantMessage(
            [fauxToolCall('get_search_content', { responseId: capturedResponseId || 'missing' })],
            { stopReason: 'toolUse' },
          );
        },
        (ctx) => {
          projBReadResult = extractLastToolResultText(ctx, 'get_search_content');
          return fauxAssistantMessage('Checked cross-project read.');
        },
      ]);

      await runGenericSubagent({
        id: 'als111',
        parentId: 'par111',
        description: 'Project A search',
        projectId: 'proj-a',
        repoPath: targetRepoDir,
        threadId: 'omt_als_a',
        task: 'Search corp docs',
        specovoHome,
        models,
        model: { provider: 'faux-als', modelId: 'faux-als-v1' },
        cwd: targetRepoDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });

      expect(observedHeaderDuringCall).toBe('corp-dotenv-secret-002');
      // Global process.env was NEVER mutated during the live HTTP request!
      expect(processEnvSnapshotDuringCall).toEqual({
        anthropic: undefined,
        corp: '',
      });
      expect(capturedResponseId.length).toBeGreaterThan(0);

      // Project B cannot read Project A's responseId
      await runGenericSubagent({
        id: 'als222',
        parentId: 'par222',
        description: 'Project B probe',
        projectId: 'proj-b',
        repoPath: targetRepoDir,
        threadId: 'omt_als_b',
        task: 'Try reading proj-a responseId',
        specovoHome,
        models,
        model: { provider: 'faux-als', modelId: 'faux-als-v1' },
        cwd: targetRepoDir,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });
      expect(projBReadResult.isError).toBe(true);
      expect(projBReadResult.text).toContain('not found or expired for this project');
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevCorp === undefined) delete process.env.CORP_SEARCH_KEY;
      else process.env.CORP_SEARCH_KEY = prevCorp;
    }
  });
});

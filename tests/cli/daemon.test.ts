import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ThreadOrchestratorManager,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
} from '../../src/agents/index.js';
import { createFeishuStoreAdapter } from '../../src/cli/store-adapters.js';
import {
  NodeRuntimeUnsupportedError,
  SpecovoDaemon,
  type DaemonLogger,
  type SignalTarget,
  type SpecovoDaemonOptions,
} from '../../src/cli/daemon.js';
import { runSpecovoCli } from '../../src/cli/run-cli.js';
import {
  DaemonAlreadyRunningError,
  readDaemonStatus,
  resolveDaemonRuntimePaths,
} from '../../src/cli/runtime-files.js';
import { collectStatus } from '../../src/cli/status.js';
import type { FeishuWsClientLike, MultiProjectFeishuGateway } from '../../src/feishu/gateway/gateway.js';
import type { FeishuSdkClient } from '../../src/feishu/types.js';
import { SpecovoStore } from '../../src/storage/store.js';
import {
  APP_SECRET_ENV,
  buildFeishuConfig,
  buildGlobalConfig,
  buildProjectConfig,
  buildTaskState,
  FAKE_SECRET_VALUE,
  initGitRepo,
  makeTempRoot,
  MemoryStream,
  PROJECT_ID,
  seedHealthyHome,
  type SeededHome,
} from './helpers.js';

class FakeWsClient implements FeishuWsClientLike {
  public started = 0;
  public closed: Array<{ force?: boolean } | undefined> = [];

  public constructor(public readonly appId: string) {}

  public async start(): Promise<void> {
    this.started += 1;
  }

  public close(params?: { force?: boolean }): void {
    this.closed.push(params);
  }
}

class SilentLogger implements DaemonLogger {
  public readonly lines: string[] = [];
  public info(message: string): void {
    this.lines.push(`INFO ${message}`);
  }
  public warn(message: string): void {
    this.lines.push(`WARN ${message}`);
  }
  public error(message: string): void {
    this.lines.push(`ERROR ${message}`);
  }
}

function fakeSdkClient(): FeishuSdkClient {
  return {
    request: async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info') {
        return { code: 0, bot: { open_id: 'ou_global_bot' } };
      }
      throw new Error('offline test client');
    },
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_reply' } }),
        reply: async () => ({ code: 0, data: { message_id: 'om_reply' } }),
      },
      chat: {
        get: async () => ({ code: 0, data: { owner_id: 'ou_admin_1', user_manager_id_list: [] } }),
      },
      chatMembers: {
        get: async () => ({
          code: 0,
          data: { items: [{ member_id: 'ou_admin_1', name: 'Global Admin' }], has_more: false },
        }),
      },
    },
    cardkit: {},
    docx: {},
    drive: {},
  } as unknown as FeishuSdkClient;
}

interface Harness {
  readonly signals: EventEmitter & SignalTarget;
  readonly wsClients: FakeWsClient[];
  readonly logger: SilentLogger;
  options(overrides?: Partial<SpecovoDaemonOptions>): SpecovoDaemonOptions;
}

function createHarness(seeded: SeededHome): Harness {
  const signals = new EventEmitter() as EventEmitter & SignalTarget;
  const wsClients: FakeWsClient[] = [];
  const logger = new SilentLogger();
  return {
    signals,
    wsClients,
    logger,
    options(overrides = {}) {
      return {
        homeDir: seeded.home,
        env: seeded.env,
        logger,
        signals,
        allowNode24: true,
        gatewayOverrides: {
          syncRolesOnStart: false,
          createSdkClient: () => fakeSdkClient(),
          createWsClient: ({ appId }) => {
            const client = new FakeWsClient(appId);
            wsClients.push(client);
            return client;
          },
        },
        ...overrides,
      };
    },
  };
}

function writeDurableSession(seeded: SeededHome, threadId: string): string {
  const dir = path.join(
    seeded.store.paths.durableDir(PROJECT_ID),
    Buffer.from(threadId, 'utf8').toString('base64url'),
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.jsonl'), '{"type":"header"}\n');
  return dir;
}

describe('SpecovoDaemon', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts the single global WSClient and runtime files, then shuts down cleanly on SIGTERM', async () => {
    const seeded = seedHealthyHome('daemon-start');
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();

    expect(daemon.state).toBe('running');
    expect(harness.wsClients).toHaveLength(1);
    expect(harness.wsClients[0]!.appId).toBe('cli_global_app');
    expect(harness.wsClients[0]!.started).toBe(1);
    expect(harness.signals.listenerCount('SIGINT')).toBe(1);
    expect(harness.signals.listenerCount('SIGTERM')).toBe(1);

    const runtimePaths = resolveDaemonRuntimePaths(seeded.home);
    expect(fs.existsSync(runtimePaths.lockPath)).toBe(true);
    const running = readDaemonStatus(runtimePaths);
    expect(running).toMatchObject({
      state: 'running',
      pid: process.pid,
      projects: [{ id: PROJECT_ID, gateway: 'connected' }],
    });
    expect(fs.existsSync(seeded.store.paths.feishuSchemaPath)).toBe(true);
    expect(fs.existsSync(seeded.store.paths.taskSchemaPath)).toBe(true);
    expect(collectStatus({ homeDir: seeded.home, env: seeded.env }).daemon.state).toBe('running');

    harness.signals.emit('SIGTERM', 'SIGTERM');
    const summary = await daemon.waitUntilStopped();

    expect(summary).toEqual({ reason: 'signal SIGTERM', errors: [] });
    expect(daemon.state).toBe('stopped');
    expect(harness.wsClients[0]!.closed).toEqual([{ force: true }]);
    expect(harness.signals.listenerCount('SIGINT')).toBe(0);
    expect(harness.signals.listenerCount('SIGTERM')).toBe(0);
    expect(fs.existsSync(runtimePaths.lockPath)).toBe(false);
    expect(readDaemonStatus(runtimePaths)).toMatchObject({
      state: 'stopped',
      stopReason: 'signal SIGTERM',
      projects: [{ id: PROJECT_ID, gateway: 'stopped' }],
    });
    expect(collectStatus({ homeDir: seeded.home, env: seeded.env }).daemon.state).toBe('stopped');

    // stop() stays idempotent after a signal-driven shutdown.
    await expect(daemon.stop()).resolves.toEqual(summary);
    expect(harness.wsClients[0]!.closed).toHaveLength(1);
  }, 20_000);

  it('connects the global WSClient with zero registered projects and updates daemon status on live Global Admin @Bot registration', async () => {
    const root = makeTempRoot('daemon-zero-projects');
    const home = path.join(root, 'specovo-home');
    const reposRoot = path.join(root, 'repos');
    const newRepo = path.join(reposRoot, 'billing-svc');

    const store = new SpecovoStore({ homeDir: home, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    store.initializeSync(buildGlobalConfig(), { ...buildFeishuConfig(), reposDir: reposRoot });
    // Store secrets exclusively in 0600 ~/.specovo/.env (zero process.env secrets)!
    store.upsertDotEnv({
      [APP_SECRET_ENV]: FAKE_SECRET_VALUE,
      ANTHROPIC_API_KEY: 'dotenv-anthropic-secret',
    });
    expect(fs.statSync(store.paths.dotEnvPath).mode & 0o777).toBe(0o600);

    const seeded: SeededHome = {
      root,
      home,
      repo: newRepo,
      store,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    };
    const harness = createHarness(seeded);
    const registeredTurns: string[] = [];
    const daemon = new SpecovoDaemon(
      harness.options({
        handlers: {
          onOrchestratorTurn: (turn) => {
            registeredTurns.push(`${turn.projectId}:${turn.chatId}:${turn.isInitialization}`);
          },
          onUnboundGroupTurn: async (turn, ctx) => {
            await ctx.gateway.router?.bindUnboundGroupProject?.({
              chatId: turn.chatId,
              messageId: turn.messageId,
              rootMessageId: turn.rootMessageId,
              threadId: turn.threadId,
              ...(turn.eventId ? { eventId: turn.eventId } : {}),
              senderId: turn.senderId,
              target: 'billing-svc',
              originalText: turn.text,
              rawText: turn.rawText,
              timestamp: turn.timestamp,
            });
          },
        },
      }),
    );
    await daemon.start();

    expect(harness.wsClients).toHaveLength(1);
    expect(harness.wsClients[0]!.started).toBe(1);
    expect(readDaemonStatus(resolveDaemonRuntimePaths(home))).toMatchObject({
      state: 'running',
      projects: [],
    });

    const gateway = daemon.getGateway() as unknown as MultiProjectFeishuGateway;
    const outcome = await gateway.router.handleIncomingEvent({
      event_id: 'evt_bind_billing',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_1' } },
      message: {
        message_id: 'om_bind_1',
        chat_id: 'oc_billing_group',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 帮我绑定 billing-svc 项目` }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_global_bot' }, name: 'SpecOvO' }],
      },
    });

    expect(outcome.kind).toBe('routed_unbound_group');
    expect(store.readProjectConfig('billing-svc')).toMatchObject({
      name: 'billing-svc',
      repoPath: newRepo,
      chatId: 'oc_billing_group',
      initialized: true,
    });
    expect(registeredTurns).toEqual(['billing-svc:oc_billing_group:false']);
    expect(readDaemonStatus(resolveDaemonRuntimePaths(home))).toMatchObject({
      state: 'running',
      projects: [{ id: 'billing-svc', gateway: 'connected' }],
    });

    await daemon.stop();
  });

  it('recovers durable sessions and heartbeats of active tasks only and hibernates them on SIGINT', async () => {
    const seeded = seedHealthyHome('daemon-recovery', {
      tasks: [
        buildTaskState({ slug: 'fix-export', stage: 'coding', progressCardMessageId: 'om_progress_1' }),
        buildTaskState({ slug: 'add-audit', stage: 'plan_review' }),
        buildTaskState({ slug: 'old-merged', stage: 'merged', progressCardMessageId: 'om_progress_2' }),
      ],
    });
    const activeDir = writeDurableSession(seeded, 'omt_fix-export');
    writeDurableSession(seeded, 'omt_add-audit');
    writeDurableSession(seeded, 'omt_old-merged');
    fs.mkdirSync(path.join(seeded.store.paths.durableDir(PROJECT_ID), 'not base64!'), { recursive: true });
    fs.mkdirSync(path.join(seeded.store.paths.durableDir(PROJECT_ID), Buffer.from('omt_empty').toString('base64url')));

    const events: string[] = [];
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(
      harness.options({
        handlers: (ctx) => {
          expect(ctx.specovoHome).toBe(seeded.home);
          return {
            recoverThreadSession: (session) => {
              events.push(`recover:${session.task.slug}:${session.threadId}`);
              if (session.task.slug === 'fix-export') {
                expect(session.durableDir).toBe(activeDir);
              }
              return { hibernate: () => void events.push(`hibernate:${session.task.slug}`) };
            },
            recoverProgressHeartbeat: (task, heartbeatCtx) => {
              expect(heartbeatCtx.getProjectClient(PROJECT_ID)).toBeDefined();
              events.push(`heartbeat:${task.slug}`);
              return { stop: () => void events.push(`heartbeat-stop:${task.slug}`) };
            },
            onShutdown: () => void events.push('workflow-shutdown'),
          };
        },
      }),
    );
    await daemon.start();

    expect(daemon.getRecoveredSessions()).toEqual([
      { projectId: PROJECT_ID, threadId: 'omt_add-audit', slug: 'add-audit', outcome: 'resumed' },
      { projectId: PROJECT_ID, threadId: 'omt_fix-export', slug: 'fix-export', outcome: 'resumed' },
    ]);
    expect(daemon.getRecoveredHeartbeats()).toEqual([
      { projectId: PROJECT_ID, slug: 'fix-export', outcome: 'resumed' },
    ]);

    harness.signals.emit('SIGINT', 'SIGINT');
    await daemon.waitUntilStopped();

    expect(events).toEqual([
      'recover:add-audit:omt_add-audit',
      'recover:fix-export:omt_fix-export',
      'heartbeat:fix-export',
      'heartbeat-stop:fix-export',
      'hibernate:add-audit',
      'hibernate:fix-export',
      'workflow-shutdown',
    ]);
    expect(harness.wsClients[0]!.closed).toEqual([{ force: true }]);
  });

  it('records sessions as hibernated and heartbeats as pending when no workflow is wired', async () => {
    const seeded = seedHealthyHome('daemon-unwired', {
      tasks: [buildTaskState({ slug: 'fix-export', stage: 'verifying', progressCardMessageId: 'om_progress_1' })],
    });
    writeDurableSession(seeded, 'omt_fix-export');
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();
    const status = readDaemonStatus(resolveDaemonRuntimePaths(seeded.home));
    expect(status).toMatchObject({
      recoveredSessions: [{ slug: 'fix-export', outcome: 'hibernated' }],
      heartbeats: [{ slug: 'fix-export', outcome: 'pending' }],
    });
    await daemon.stop();
  });

  it('resumes a real pi-durable Orchestrator conversation after a daemon restart', async () => {
    const seeded = seedHealthyHome('daemon-durable', {
      tasks: [buildTaskState({ slug: 'fix-export', stage: 'plan_review', threadId: 'omt_export_thread_1' })],
    });
    const worktree = seeded.store.paths.worktreeDir(PROJECT_ID, 'fix-export');
    fs.mkdirSync(worktree, { recursive: true });

    const faux = fauxProvider({ provider: 'faux-test', models: [{ id: 'faux-orchestrator-v1' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const globalAgentConfig: GlobalAgentConfig = {
      workflow: {
        orchestrator: { provider: 'faux-test', model: 'faux-orchestrator-v1' },
      },
      development: {
        coder: { harness: 'claude', permission: 'auto' },
        reviewer: { harness: 'codex' },
      },
    };
    const createManager = (): ThreadOrchestratorManager =>
      new ThreadOrchestratorManager({
        specovoHome: seeded.home,
        models,
        globalConfig: globalAgentConfig,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      });
    const projectAgentConfig = (): ProjectAgentConfig => seeded.store.readProjectConfig(PROJECT_ID);

    const seenHistories: string[] = [];
    faux.setResponses([
      fauxAssistantMessage('Captured the CSV export requirement.\n\n- Next: confirm quoting rules.'),
      (ctx) => {
        seenHistories.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage('Resumed after restart with full history.\n\n- Plan review continues.');
      },
    ]);

    const firstManager = createManager();
    const firstTurn = await firstManager.handleThreadMessage({
      projectConfig: projectAgentConfig(),
      threadId: 'omt_export_thread_1',
      senderId: 'ou_member_1',
      messageText: 'Please fix the CSV export leading-zero bug',
      changeSlug: 'fix-export',
      worktreePath: worktree,
    });
    expect(firstTurn.status).toBe('answered');
    await firstManager.closeAll();

    const harness = createHarness(seeded);
    const secondManager = createManager();
    const resumed: Array<{ woke: boolean; turnCount?: number }> = [];
    const daemon = new SpecovoDaemon(
      harness.options({
        handlers: {
          recoverThreadSession: async (session) => {
            expect(session.durableDir).toBe(firstTurn.durableDir);
            const turn = await secondManager.handleThreadMessage({
              projectConfig: projectAgentConfig(),
              threadId: session.threadId,
              senderId: 'ou_maint_1',
              messageText: 'Service restarted; continue the plan review.',
            });
            resumed.push({ woke: turn.wokeFromHibernation, turnCount: turn.workflowState?.turnCount });
            return {
              hibernate: async () => {
                await secondManager.hibernateThread(session.projectId, session.threadId);
              },
            };
          },
          onShutdown: () => secondManager.closeAll(),
        },
      }),
    );
    await daemon.start();

    expect(resumed).toEqual([{ woke: true, turnCount: 2 }]);
    expect(seenHistories[0]).toContain('Please fix the CSV export leading-zero bug');
    expect(secondManager.isThreadActiveInMemory(PROJECT_ID, 'omt_export_thread_1')).toBe(true);

    harness.signals.emit('SIGTERM', 'SIGTERM');
    const summary = await daemon.waitUntilStopped();
    expect(summary.errors).toEqual([]);
    expect(secondManager.isThreadActiveInMemory(PROJECT_ID, 'omt_export_thread_1')).toBe(false);
    expect(secondManager.isThreadHibernated(PROJECT_ID, 'omt_export_thread_1')).toBe(true);
  });

  it('shares one global WSClient across healthy projects and flags duplicate chatId conflicts', async () => {
    const seeded = seedHealthyHome('daemon-isolation');
    const betaRepo = path.join(seeded.root, 'beta-repo');
    const gammaRepo = path.join(seeded.root, 'gamma-repo');
    initGitRepo(betaRepo);
    initGitRepo(gammaRepo);
    seeded.store.writeProjectConfig(
      buildProjectConfig(betaRepo, {
        name: 'proj-beta',
        chatId: 'oc_beta_group',
      }),
    );
    // `proj-gamma` duplicates `oc_alpha_group` -> isolated failure!
    seeded.store.writeProjectConfig(
      buildProjectConfig(gammaRepo, {
        name: 'proj-gamma',
        chatId: 'oc_alpha_group',
      }),
    );
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();

    // Only ONE global WSClient is opened for the global Bot!
    expect(harness.wsClients).toHaveLength(1);
    const status = readDaemonStatus(resolveDaemonRuntimePaths(seeded.home));
    expect(status).not.toBe('corrupt');
    if (status === undefined || status === 'corrupt') throw new Error('missing status');
    expect(status.projects).toEqual([
      { id: PROJECT_ID, gateway: 'connected' },
      { id: 'proj-beta', gateway: 'connected' },
      {
        id: 'proj-gamma',
        gateway: 'failed',
        error: expect.stringContaining('Duplicate Feishu chatId "oc_alpha_group"'),
      },
    ]);
    expect(JSON.stringify(status)).not.toContain(seeded.env[APP_SECRET_ENV]!);

    await daemon.stop('test complete');
  });

  it('refuses a second daemon while the lock owner is alive and reclaims a stale lock after a crash', async () => {
    const seeded = seedHealthyHome('daemon-lock');
    const first = createHarness(seeded);
    const daemon = new SpecovoDaemon(first.options());
    await daemon.start();

    const second = createHarness(seeded);
    const competitor = new SpecovoDaemon(second.options({ pid: 999_001 }));
    await expect(competitor.start()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
    expect(competitor.state).toBe('idle');
    expect(second.wsClients).toHaveLength(0);
    await daemon.stop();

    const runtimePaths = resolveDaemonRuntimePaths(seeded.home);
    fs.writeFileSync(
      runtimePaths.lockPath,
      JSON.stringify({ pid: 999_002, hostname: 'host', acquiredAt: '2026-12-19T10:00:00.000Z' }),
    );
    const third = createHarness(seeded);
    const restarted = new SpecovoDaemon(third.options({ isAlive: (pid) => pid !== 999_002 }));
    await restarted.start();
    expect(JSON.parse(fs.readFileSync(runtimePaths.lockPath, 'utf8')).pid).toBe(process.pid);
    await restarted.stop();
  });

  it('refuses to start on an unsupported Node.js runtime without touching SPECOVO_HOME', async () => {
    const seeded = seedHealthyHome('daemon-node');
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options({ nodeVersion: '24.14.0', allowNode24: false }));
    await expect(daemon.start()).rejects.toBeInstanceOf(NodeRuntimeUnsupportedError);
    expect(fs.existsSync(resolveDaemonRuntimePaths(seeded.home).runDir)).toBe(false);

    const tolerated = new SpecovoDaemon(harness.options({ nodeVersion: '24.14.0', allowNode24: true }));
    await tolerated.start();
    expect(harness.logger.lines.some((line) => line.includes('development fallback'))).toBe(true);
    await tolerated.stop();
  });

  it('runs `specovo start`, auto-launches interactive setup when unconfigured in a TTY, and fails closed in non-TTY', async () => {
    const seeded = seedHealthyHome('daemon-cli');
    const harness = createHarness(seeded);
    const forced: string[] = [];
    const stderr = new MemoryStream();
    const options = harness.options({ onForcedExit: (signal) => void forced.push(signal) });
    const { homeDir: _home, env: _env, allowNode24: _allow, ...daemonOptions } = options;

    const exitPromise = runSpecovoCli(['start', '--home', seeded.home, '--allow-node24'], {
      env: seeded.env,
      stderr,
      stdout: new MemoryStream(),
      daemonOptions,
    });
    await vi.waitFor(() => {
      expect(harness.signals.listenerCount('SIGTERM')).toBe(1);
    });
    harness.signals.emit('SIGTERM', 'SIGTERM');
    harness.signals.emit('SIGTERM', 'SIGTERM');
    await expect(exitPromise).resolves.toBe(0);
    expect(forced).toEqual(['SIGTERM']);
    expect(harness.wsClients[0]!.closed).toEqual([{ force: true }]);

    // Unconfigured non-TTY `specovo start` fails closed with setup hint.
    const unconfiguredHome = path.join(makeTempRoot('daemon-unconfigured-nontty'), 'home');
    const unconfiguredErr = new MemoryStream();
    const unconfiguredCode = await runSpecovoCli(['start', '--home', unconfiguredHome, '--allow-node24'], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      isInteractiveTty: false,
      stdout: new MemoryStream(),
      stderr: unconfiguredErr,
    });
    expect(unconfiguredCode).toBe(1);
    expect(unconfiguredErr.text).toContain('specovo setup');

    // Unconfigured interactive TTY `specovo start` auto-triggers `specovo setup` wizard before booting!
    const ttyRoot = makeTempRoot('daemon-unconfigured-tty');
    const ttyHome = path.join(ttyRoot, 'home');
    const ttyReposDir = path.join(ttyRoot, 'repos');
    const ttyAnswers = [
      'cli_tty_wizard_app',
      'tty-wizard-feishu-secret',
      'feishu',
      '',
      'ou_tty_admin',
      ttyReposDir,
      'anthropic',
      'claude-sonnet-4-6',
      'api_key',
      'tty-wizard-anthropic-key',
      'pi',
    ];
    let promptIdx = 0;
    const ttyOut = new MemoryStream();
    const ttyErr = new MemoryStream();
    const ttySignals = new EventEmitter() as EventEmitter & SignalTarget;
    const ttyWs: FakeWsClient[] = [];
    const ttyStartPromise = runSpecovoCli(['start', '--home', ttyHome, '--allow-node24'], {
      env: { PATH: process.env.PATH, HOME: ttyRoot },
      isInteractiveTty: true,
      larkCliBinary: null,
      prompter: {
        ask: async () => ttyAnswers[promptIdx++] ?? '',
      },
      stdout: ttyOut,
      stderr: ttyErr,
      daemonOptions: {
        signals: ttySignals,
        gatewayOverrides: {
          syncRolesOnStart: false,
          createSdkClient: () => fakeSdkClient(),
          createWsClient: ({ appId }) => {
            const client = new FakeWsClient(appId);
            ttyWs.push(client);
            return client;
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(ttySignals.listenerCount('SIGTERM')).toBe(1);
    });
    expect(ttyWs).toHaveLength(1);
    expect(ttyWs[0]!.appId).toBe('cli_tty_wizard_app');
    const ttyStore = new SpecovoStore({ homeDir: ttyHome, env: {} });
    expect(ttyStore.readFeishuConfig().appId).toBe('cli_tty_wizard_app');
    expect(ttyStore.readFeishuConfig().reposDir).toBe(ttyReposDir);
    expect(ttyStore.readGlobalConfig().development?.coder?.harness).toBe('pi');
    expect(ttyStore.readDotEnv().FEISHU_APP_SECRET).toBe('tty-wizard-feishu-secret');
    expect(ttyStore.readDotEnv().ANTHROPIC_API_KEY).toBe('tty-wizard-anthropic-key');
    expect(ttyOut.text).not.toContain('tty-wizard-feishu-secret');
    expect(ttyOut.text).not.toContain('tty-wizard-anthropic-key');

    ttySignals.emit('SIGTERM', 'SIGTERM');
    await expect(ttyStartPromise).resolves.toBe(0);
  });

  it('issues a 128-bit hex one-time /claim token when globalAdmins is empty, enforces 15-min TTL & 5-attempt lockout, and persists claimed admin + notifies handler', async () => {
    const {
      ADMIN_CLAIM_MAX_ATTEMPTS,
      ADMIN_CLAIM_TTL_MS,
      AdminClaimTokenManager,
      parseAdminClaimCommand,
    } = await import('../../src/cli/admin-claim.js');

    // 1. Unit tests: token format (32 lowercase hex chars, 128-bit), TTL expiration, and 5-attempt lockout
    let fakeNow = 1_700_000_000_000;
    const mgr = new AdminClaimTokenManager({ now: () => fakeNow });
    expect(mgr.issueIfNeeded(['ou_existing'])).toBeUndefined();

    const expiredToken = mgr.issueIfNeeded([]);
    expect(expiredToken).toMatch(/^[0-9a-f]{32}$/);
    fakeNow += ADMIN_CLAIM_TTL_MS;
    expect(mgr.verifyAndConsume(expiredToken!)).toEqual({ ok: false, reason: 'expired' });
    expect(mgr.isActive()).toBe(false);

    const lockedToken = mgr.issueIfNeeded([]);
    expect(lockedToken).toMatch(/^[0-9a-f]{32}$/);
    for (let i = 0; i < ADMIN_CLAIM_MAX_ATTEMPTS - 1; i += 1) {
      expect(mgr.verifyAndConsume('0'.repeat(32))).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(mgr.verifyAndConsume('0'.repeat(32))).toEqual({ ok: false, reason: 'locked' });
    // Even the genuine token fails closed after lockout!
    expect(mgr.verifyAndConsume(lockedToken!)).toEqual({ ok: false, reason: 'inactive' });

    expect(parseAdminClaimCommand('/claim abc')).toEqual({ isClaimCommand: true, token: 'abc' });
    expect(parseAdminClaimCommand('hi')).toEqual({ isClaimCommand: false });

    // 2. End-to-end SpecovoDaemon DM pairing flow
    const root = makeTempRoot('daemon-admin-claim');
    const home = path.join(root, 'specovo-home');
    const store = new SpecovoStore({ homeDir: home, env: { PATH: process.env.PATH, HOME: root } });
    store.initializeSync(buildGlobalConfig(), {
      ...buildFeishuConfig(),
      globalAdmins: [],
    });
    store.upsertDotEnv({
      [APP_SECRET_ENV]: FAKE_SECRET_VALUE,
      ANTHROPIC_API_KEY: 'dotenv-anthropic-secret',
    });

    const sentDms: Array<{ to: string; text: string }> = [];
    const dmSdkClient = {
      im: {
        chat: { get: async () => ({ data: { owner_id: '' } }) },
        chatMembers: { get: async () => ({ data: { items: [], has_more: false } }) },
        message: {
          create: async (req: { data: { receive_id: string; content: string } }) => {
            sentDms.push({
              to: req.data.receive_id,
              text: (JSON.parse(req.data.content) as { text: string }).text,
            });
            return { data: { message_id: `om_dm_${sentDms.length}` } };
          },
          reply: async () => ({ data: { message_id: 'om_reply' } }),
        },
      },
      request: async () => ({ bot: { open_id: 'ou_global_bot' } }),
    } as unknown as FeishuSdkClient;

    const seeded: SeededHome = {
      root,
      home,
      repo: path.join(root, 'unused'),
      store,
      env: { PATH: process.env.PATH, HOME: root },
    };
    const harness = createHarness(seeded);
    const claimedAdmins: string[] = [];
    const daemon = new SpecovoDaemon(
      harness.options({
        handlers: {
          onGlobalAdminClaimed: (openId) => {
            claimedAdmins.push(openId);
          },
        },
        gatewayOverrides: {
          syncRolesOnStart: false,
          createSdkClient: () => dmSdkClient,
          createWsClient: ({ appId }) => {
            const client = new FakeWsClient(appId);
            harness.wsClients.push(client);
            return client;
          },
        },
      }),
    );
    await daemon.start();

    const claimLogLine = harness.logger.lines.find((line) => line.includes('/claim '));
    expect(claimLogLine).toBeDefined();
    const tokenMatch = /\/claim ([0-9a-f]{32})/.exec(claimLogLine!);
    expect(tokenMatch).not.toBeNull();
    const issuedToken = tokenMatch![1]!;

    const gateway = daemon.getGateway() as unknown as MultiProjectFeishuGateway;

    // Plain DM ("hi") before claim guides operator to host startup log without leaking token!
    await gateway.router.handleIncomingEvent({
      event_id: 'evt_dm_hi',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_first_owner' } },
      message: {
        message_id: 'om_dm_hi',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'hi' }),
      },
    });
    expect(sentDms[0]?.text).toContain('/claim <token>');
    expect(sentDms[0]?.text).not.toContain(issuedToken);

    // Wrong token fails closed without updating feishu.jsonc
    await gateway.router.handleIncomingEvent({
      event_id: 'evt_dm_bad_claim',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_attacker' } },
      message: {
        message_id: 'om_dm_bad',
        chat_id: 'oc_p2p_2',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: `/claim ${'f'.repeat(32)}` }),
      },
    });
    expect(sentDms[1]?.text).toContain('Invalid claim token');
    expect(store.readFeishuConfig().globalAdmins).toEqual([]);

    // Genuine `/claim <32-hex-token>` succeeds, persists `globalAdmins`, invokes `onGlobalAdminClaimed`, and sends `/config` instructions!
    await gateway.router.handleIncomingEvent({
      event_id: 'evt_dm_good_claim',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_first_owner' } },
      message: {
        message_id: 'om_dm_good',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: `/claim ${issuedToken}` }),
      },
    });
    expect(store.readFeishuConfig().globalAdmins).toEqual(['ou_first_owner']);
    expect(claimedAdmins).toEqual(['ou_first_owner']);
    expect(sentDms[2]?.text).toContain('ou_first_owner');
    expect(sentDms[2]?.text).toContain('Global Config');
    expect(sentDms[2]?.text).not.toContain('/config');

    // Subsequent `/claim` attempt is permanently closed!
    await gateway.router.handleIncomingEvent({
      event_id: 'evt_dm_replay_claim',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_attacker' } },
      message: {
        message_id: 'om_dm_replay',
        chat_id: 'oc_p2p_2',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: `/claim ${issuedToken}` }),
      },
    });
    expect(sentDms[3]?.text).toContain('permanently closed');
    expect(store.readFeishuConfig().globalAdmins).toEqual(['ou_first_owner']);

    await daemon.stop();
  });

  it('repairs migrated Git worktree pointers automatically on daemon startup (git worktree repair)', async () => {
    const { SingleWorktreeManager } = await import('../../src/execution/worktree-manager.js');
    const { runGit } = await import('../../src/execution/git.js');

    const seeded = seedHealthyHome('daemon-repair');
    const manager = new SingleWorktreeManager({ store: seeded.store });
    const project = seeded.store.readProjectConfig(PROJECT_ID);
    const prov = await manager.provisionWorktree({ project, slug: 'migrated-wf' });

    // Simulate a server migration by rewriting `.git` inside the worktree to a stale host path!
    const worktreeGitFile = path.join(prov.worktreePath, '.git');
    fs.writeFileSync(
      worktreeGitFile,
      'gitdir: /stale-old-server/repos/proj-alpha/.git/worktrees/migrated-wf\n',
      'utf8',
    );

    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();

    // Startup self-healing repaired the pointer so `git status` succeeds cleanly inside the worktree!
    const repairedGitFile = fs.readFileSync(worktreeGitFile, 'utf8');
    expect(repairedGitFile).not.toContain('/stale-old-server/');
    const gitStatus = await runGit(prov.worktreePath, ['status', '--porcelain']);
    expect(gitStatus.exitCode).toBe(0);

    await daemon.stop();
  });

  it('seeds persisted bound and unbound durable sub-thread aliases on daemon startup so unmentioned replies route after restart', async () => {
    const seeded = seedHealthyHome('daemon-thread-alias-recovery');

    // Persist a bound-project durable thread with ZERO `state/*.jsonc` workflows
    writeDurableSession(seeded, 'thread_om_bound_1');
    expect(seeded.store.listWorkflowSlugs(PROJECT_ID)).toEqual([]);

    // Persist an unbound-group durable thread under `SPECOVO_HOME/durable/unbound/<base64url(chatId:threadId)>/main.jsonl`
    const unboundDir = seeded.store.paths.unboundDurableDir(
      Buffer.from('oc_unbound_group:thread_om_root_1', 'utf8').toString('base64url'),
    );
    fs.mkdirSync(unboundDir, { recursive: true });
    fs.writeFileSync(path.join(unboundDir, 'main.jsonl'), '{"type":"header"}\n');

    const routedBound: Array<{ projectId: string; threadId: string; rootMessageId: string }> = [];
    const routedUnbound: Array<{ chatId: string; threadId: string; rootMessageId: string }> = [];

    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(
      harness.options({
        handlers: {
          onOrchestratorTurn: (turn) => {
            routedBound.push({
              projectId: turn.projectId,
              threadId: turn.threadId,
              rootMessageId: turn.rootMessageId,
            });
          },
          onUnboundGroupTurn: (turn) => {
            routedUnbound.push({
              chatId: turn.chatId,
              threadId: turn.threadId,
              rootMessageId: turn.rootMessageId,
            });
          },
        },
      }),
    );
    await daemon.start();

    const gateway = daemon.getGateway() as unknown as MultiProjectFeishuGateway;

    // Upfront startup seeding populated `om_bound_1` -> `thread_om_bound_1` in memory!
    expect(gateway.router.isManagedThread(PROJECT_ID, 'thread_om_bound_1')).toBe(true);
    expect(gateway.router.isManagedThread(PROJECT_ID, 'om_bound_1')).toBe(true);

    // (a) Unmentioned reply inside persisted unbound sub-thread routes as `routed_unbound_group`
    const unboundOutcome = await gateway.router.handleIncomingEvent({
      event_id: 'evt_daemon_unbound_restart_1',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_admin_1' } },
      message: {
        message_id: 'om_unbound_followup_1',
        root_id: 'om_root_1',
        thread_id: 'omt_feishu_1',
        chat_id: 'oc_unbound_group',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'create project demo-svc' }),
      },
    });
    expect(unboundOutcome.kind).toBe('routed_unbound_group');
    expect(routedUnbound).toEqual([
      { chatId: 'oc_unbound_group', threadId: 'thread_om_root_1', rootMessageId: 'om_root_1' },
    ]);

    // (b) Unmentioned reply inside persisted bound sub-thread (zero state/*.jsonc) routes as `routed_to_orchestrator`
    const boundOutcome = await gateway.router.handleIncomingEvent({
      event_id: 'evt_daemon_bound_restart_1',
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_maint_1' } },
      message: {
        message_id: 'om_bound_followup_1',
        root_id: 'om_bound_1',
        thread_id: 'omt_bound_1',
        chat_id: 'oc_alpha_group',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'continue our earlier spec discussion' }),
      },
    });
    expect(boundOutcome.kind).toBe('routed_to_orchestrator');
    expect(routedBound).toEqual([
      { projectId: PROJECT_ID, threadId: 'thread_om_bound_1', rootMessageId: 'om_bound_1' },
    ]);

    await daemon.stop();
  });

  it('ensures 0700 projects/<project>/artifacts/{,attachments,tmp} on daemon startup without auto-pruning > 48h files', async () => {
    const seeded = seedHealthyHome('daemon-artifacts-no-prune-');
    const harness = createHarness(seeded);
    const bootNow = new Date('2026-12-27T10:00:00.000Z');
    const oldEpochSec = (bootNow.getTime() - 48 * 60 * 60 * 1000) / 1000;

    const { artifactsDir, attachmentsDir, tmpDir } =
      seeded.store.ensureProjectArtifactsDirs(PROJECT_ID);
    const oldScratchFile = path.join(tmpDir, 'old-probe.txt');
    const oldAttachmentFile = path.join(attachmentsDir, 'img-a1b2c3d4.png');
    fs.writeFileSync(oldScratchFile, 'keep-old-probe\n', 'utf8');
    fs.writeFileSync(oldAttachmentFile, 'PNG_BYTES', 'utf8');
    fs.utimesSync(oldScratchFile, oldEpochSec, oldEpochSec);
    fs.utimesSync(oldAttachmentFile, oldEpochSec, oldEpochSec);

    const wfArtifactsDir = seeded.store.paths.workflowArtifactsDir(PROJECT_ID, 'feat-alpha');
    const wfProofFile = path.join(wfArtifactsDir, 'review-plan-r1.md');
    fs.mkdirSync(wfArtifactsDir, { recursive: true });
    fs.writeFileSync(wfProofFile, '# Alpha Plan\n\nGoal.\n\n1. First point.\n', 'utf8');
    fs.utimesSync(wfProofFile, oldEpochSec, oldEpochSec);

    const daemon = new SpecovoDaemon(
      harness.options({
        now: () => bootNow,
      }),
    );
    await daemon.start();

    expect(fs.statSync(artifactsDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(attachmentsDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(oldScratchFile)).toBe(true);
    expect(fs.existsSync(oldAttachmentFile)).toBe(true);
    expect(fs.existsSync(wfProofFile)).toBe(true);
    expect(harness.logger.lines.some((line) => line.includes('Pruned'))).toBe(false);

    await daemon.stop();
  });

  it('stat-gates refreshConfiguredModels in workflow-bridge across unchanged turns and re-exports prompter helpers cleanly', async () => {
    const cli = await import('../../src/cli/index.js');
    const setupMod = await import('../../src/cli/setup.js');
    const prompterMod = await import('../../src/cli/prompter.js');

    expect(cli.filterSelectOptions).toBe(prompterMod.filterSelectOptions);
    expect(setupMod.createReadlineSetupPrompter).toBe(prompterMod.createReadlineSetupPrompter);

    const seeded = seedHealthyHome('daemon-stat-gate-');
    const harness = createHarness(seeded);
    const { SingleWorktreeManager } = await import('../../src/execution/worktree-manager.js');
    const customWtManager = new SingleWorktreeManager({ store: seeded.store });
    const repairSpy = vi.spyOn(customWtManager, 'repairProjectWorktrees');

    const handlersFactory = cli.createDaemonWorkflowHandlers({
      env: seeded.env,
      piAuthPath: null,
      worktreeManager: customWtManager,
      useHerdrSupervisor: false,
    });

    const ctx = {
      specovoHome: seeded.home,
      store: seeded.store,
      gateway: {
        stopAll: () => {},
        startProject: async () => undefined,
        getClient: () => fakeSdkClient(),
        listActiveProjectIds: () => [PROJECT_ID],
      },
      logger: harness.logger,
      getProjectClient: () => fakeSdkClient(),
    };

    const handlers = await handlersFactory(ctx);
    // `createDaemonWorkflowHandlers` no longer duplicates startup `repairProjectWorktrees` (`SpecovoDaemon.start()` owns it).
    expect(repairSpy).not.toHaveBeenCalled();

    const readGlobalSpy = vi.spyOn(seeded.store, 'readGlobalConfig');

    // Repeated card actions with unchanged config.jsonc `(mtimeMs, size)` skip re-reading/re-parsing `config.jsonc`!
    await handlers.onCardAction?.(
      PROJECT_ID,
      {
        operator: { open_id: 'ou_maint_1' },
        action: { tag: 'button', value: { action: 'stream.set_fold_level', cardId: 'missing' } },
      } as never,
      ctx,
    );
    await handlers.onCardAction?.(
      PROJECT_ID,
      {
        operator: { open_id: 'ou_maint_1' },
        action: { tag: 'button', value: { action: 'stream.set_fold_level', cardId: 'missing' } },
      } as never,
      ctx,
    );
    expect(readGlobalSpy).toHaveBeenCalledTimes(0);

    // Updating `config.jsonc` on disk changes `(mtimeMs, size)`, triggering `syncConfiguredWorkflowModels` on the next event!
    seeded.store.updateGlobalConfig((current) => ({
      ...current,
      workflow: {
        ...current.workflow,
        idleTimeoutMinutes: 45,
      },
    }));
    readGlobalSpy.mockClear();

    await handlers.onCardAction?.(
      PROJECT_ID,
      {
        operator: { open_id: 'ou_maint_1' },
        action: { tag: 'button', value: { action: 'stream.set_fold_level', cardId: 'missing' } },
      } as never,
      ctx,
    );
    expect(readGlobalSpy).toHaveBeenCalledTimes(1);

    // Subsequent event with unchanged config is skipped again!
    await handlers.onCardAction?.(
      PROJECT_ID,
      {
        operator: { open_id: 'ou_maint_1' },
        action: { tag: 'button', value: { action: 'stream.set_fold_level', cardId: 'missing' } },
      } as never,
      ctx,
    );
    expect(readGlobalSpy).toHaveBeenCalledTimes(1);

    await handlers.onShutdown?.(ctx);
  });

  it('checks persisted project and unbound thread main.jsonl journals via createFeishuStoreAdapter.hasPersistedThread', () => {
    const seeded = seedHealthyHome('store-adapter-persisted-thread');
    const adapter = createFeishuStoreAdapter(seeded.store);
    expect(typeof adapter.hasPersistedThread).toBe('function');

    expect(
      adapter.hasPersistedThread!({
        scope: 'project',
        projectId: PROJECT_ID,
        threadId: 'omt_thread_abc',
      }),
    ).toBe(false);
    writeDurableSession(seeded, 'omt_thread_abc');
    expect(
      adapter.hasPersistedThread!({
        scope: 'project',
        projectId: PROJECT_ID,
        threadId: 'omt_thread_abc',
      }),
    ).toBe(true);

    expect(
      adapter.hasPersistedThread!({
        scope: 'unbound',
        chatId: 'oc_unbound_1',
        threadId: 'omt_unbound_1',
      }),
    ).toBe(false);
    const unboundDir = seeded.store.paths.unboundDurableDir(
      Buffer.from('oc_unbound_1:omt_unbound_1', 'utf8').toString('base64url'),
    );
    fs.mkdirSync(unboundDir, { recursive: true });
    fs.writeFileSync(path.join(unboundDir, 'main.jsonl'), '{"type":"header"}\n');
    expect(
      adapter.hasPersistedThread!({
        scope: 'unbound',
        chatId: 'oc_unbound_1',
        threadId: 'omt_unbound_1',
      }),
    ).toBe(true);
    expect(
      adapter.hasPersistedThread!({
        scope: 'project',
        projectId: '../escape',
        threadId: 'omt_thread_abc',
      }),
    ).toBe(false);
  });

  it('projects terminal WSClient reconnect exhaustion into daemon-status.json on heartbeat when self-heal fails', async () => {
    const seeded = seedHealthyHome('daemon-ws-failed-status');
    const runtimePaths = resolveDaemonRuntimePaths(seeded.home);
    let failReconnect = false;

    class ExhaustibleWsClient extends FakeWsClient {
      public state: 'connected' | 'failed' = 'connected';
      public override async start(): Promise<void> {
        await super.start();
        if (failReconnect) {
          throw new Error('simulated WebSocket auth failure on reconnect');
        }
      }
      public getConnectionStatus(): { state: string; lastError?: string } {
        return {
          state: this.state,
          ...(this.state === 'failed' ? { lastError: 'system_busy' } : {}),
        };
      }
    }

    const wsInstances: ExhaustibleWsClient[] = [];
    const harness = createHarness(seeded);
    const baseOpts = harness.options({ statusRefreshMs: 35 });
    const daemon = new SpecovoDaemon({
      ...baseOpts,
      gatewayOverrides: {
        ...baseOpts.gatewayOverrides,
        createWsClient: ({ appId }) => {
          const client = new ExhaustibleWsClient(appId);
          wsInstances.push(client);
          return client;
        },
      },
    });

    await daemon.start();
    try {
      expect(wsInstances).toHaveLength(1);
      expect(readDaemonStatus(runtimePaths)).toMatchObject({
        state: 'running',
        projects: [{ id: PROJECT_ID, gateway: 'connected' }],
      });

      // Simulate SDK exhausting internal auto-reconnect and subsequent watchdog self-heal failing
      failReconnect = true;
      wsInstances[0]!.state = 'failed';
      const gw = daemon.getGateway() as unknown as MultiProjectFeishuGateway;
      await gw.checkWsWatchdogAndHeal();

      await vi.waitFor(
        () => {
          const snap = readDaemonStatus(runtimePaths);
          expect(snap).not.toBe('corrupt');
          expect(snap).toMatchObject({
            state: 'running',
            lastError: expect.stringContaining('simulated WebSocket auth failure on reconnect'),
            projects: [
              {
                id: PROJECT_ID,
                gateway: 'failed',
                error: expect.stringContaining('simulated WebSocket auth failure on reconnect'),
              },
            ],
          });
        },
        { timeout: 2_000, interval: 25 },
      );
    } finally {
      await daemon.stop('test cleanup');
    }
  });
});

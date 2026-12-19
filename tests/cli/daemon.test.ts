import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ThreadOrchestratorManager,
  type ChatLogSearchPort,
  type GlobalAgentConfig,
  type ProjectAgentConfig,
  type WorktreeLifecyclePort,
} from '../../src/agents/index.js';
import {
  NodeRuntimeUnsupportedError,
  SpecovoDaemon,
  type DaemonLogger,
  type DaemonSyncEngine,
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
import { InMemoryBitableApiClient } from '../../src/feishu/bitable/lark-client.js';
import type { FeishuWsClientLike } from '../../src/feishu/gateway/gateway.js';
import type { FeishuSdkClient } from '../../src/feishu/types.js';
import {
  APP_SECRET_ENV,
  buildProjectConfig,
  buildTaskState,
  initGitRepo,
  MemoryStream,
  PROJECT_ID,
  seedHealthyHome,
  type SeededHome,
} from './helpers.js';

class FakeWsClient implements FeishuWsClientLike {
  public started = 0;
  public closed: Array<{ force?: boolean } | undefined> = [];

  public constructor(public readonly projectId: string) {}

  public async start(): Promise<void> {
    this.started += 1;
  }

  public close(params?: { force?: boolean }): void {
    this.closed.push(params);
  }
}

class FakeSyncEngine implements DaemonSyncEngine {
  public started = 0;
  public stopped = 0;

  public constructor(private readonly failStart = false) {}

  public async start(): Promise<void> {
    this.started += 1;
    if (this.failStart) {
      throw new Error('Feishu Base unreachable');
    }
  }

  public async stop(): Promise<void> {
    this.stopped += 1;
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
    request: async () => {
      throw new Error('offline test client');
    },
    im: {},
    cardkit: {},
    docx: {},
    drive: {},
  } as unknown as FeishuSdkClient;
}

interface Harness {
  readonly signals: EventEmitter & SignalTarget;
  readonly wsClients: FakeWsClient[];
  readonly logger: SilentLogger;
  readonly syncEngine: FakeSyncEngine;
  options(overrides?: Partial<SpecovoDaemonOptions>): SpecovoDaemonOptions;
}

function createHarness(seeded: SeededHome, syncEngine = new FakeSyncEngine()): Harness {
  const signals = new EventEmitter() as EventEmitter & SignalTarget;
  const wsClients: FakeWsClient[] = [];
  const logger = new SilentLogger();
  return {
    signals,
    wsClients,
    logger,
    syncEngine,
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
          createWsClient: ({ projectId }) => {
            const client = new FakeWsClient(projectId);
            wsClients.push(client);
            return client;
          },
        },
        bitable: {
          createApi: () => new InMemoryBitableApiClient(),
          createEngine: () => syncEngine,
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

  it('starts WSClients, Bitable sync, and runtime files, then shuts down cleanly on SIGTERM', async () => {
    const seeded = seedHealthyHome('daemon-start');
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();

    expect(daemon.state).toBe('running');
    expect(harness.wsClients).toHaveLength(1);
    expect(harness.wsClients[0]!.started).toBe(1);
    expect(harness.syncEngine.started).toBe(1);
    expect(harness.signals.listenerCount('SIGINT')).toBe(1);
    expect(harness.signals.listenerCount('SIGTERM')).toBe(1);

    const runtimePaths = resolveDaemonRuntimePaths(seeded.home);
    expect(fs.existsSync(runtimePaths.lockPath)).toBe(true);
    const running = readDaemonStatus(runtimePaths);
    expect(running).toMatchObject({
      state: 'running',
      pid: process.pid,
      bitableSync: 'running',
      projects: [{ id: PROJECT_ID, gateway: 'connected' }],
    });
    expect(fs.existsSync(seeded.store.paths.taskSchemaPath)).toBe(true);
    expect(collectStatus({ homeDir: seeded.home, env: seeded.env }).daemon.state).toBe('running');

    harness.signals.emit('SIGTERM', 'SIGTERM');
    const summary = await daemon.waitUntilStopped();

    expect(summary).toEqual({ reason: 'signal SIGTERM', errors: [] });
    expect(daemon.state).toBe('stopped');
    expect(harness.wsClients[0]!.closed).toEqual([{ force: true }]);
    expect(harness.syncEngine.stopped).toBe(1);
    expect(harness.signals.listenerCount('SIGINT')).toBe(0);
    expect(harness.signals.listenerCount('SIGTERM')).toBe(0);
    expect(fs.existsSync(runtimePaths.lockPath)).toBe(false);
    expect(readDaemonStatus(runtimePaths)).toMatchObject({
      state: 'stopped',
      stopReason: 'signal SIGTERM',
      bitableSync: 'stopped',
      projects: [{ id: PROJECT_ID, gateway: 'stopped' }],
    });
    expect(collectStatus({ homeDir: seeded.home, env: seeded.env }).daemon.state).toBe('stopped');

    // stop() stays idempotent after a signal-driven shutdown.
    await expect(daemon.stop()).resolves.toEqual(summary);
    expect(harness.wsClients[0]!.closed).toHaveLength(1);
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
    // A thread directory without main.jsonl is not a durable session.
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
      // Shutdown order: WSClients -> heartbeats -> durable hibernation -> workflow hook -> Bitable.
      'heartbeat-stop:fix-export',
      'hibernate:add-audit',
      'hibernate:fix-export',
      'workflow-shutdown',
    ]);
    expect(harness.wsClients[0]!.closed).toEqual([{ force: true }]);
    expect(harness.syncEngine.stopped).toBe(1);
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
    const specWorktree = seeded.store.paths.specWorktreeDir(PROJECT_ID, 'fix-export');
    fs.mkdirSync(path.join(specWorktree, 'spec'), { recursive: true });

    const faux = fauxProvider({ provider: 'faux-test', models: [{ id: 'faux-orchestrator-v1' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const globalAgentConfig: GlobalAgentConfig = {
      globalAdmins: ['ou_admin_1'],
      orchestrator: { provider: 'faux-test', model: 'faux-orchestrator-v1', maxReworkRounds: 3 },
      agents: { cc: { cli: 'claude', args: [] }, codex: { cli: 'codex', args: [] } },
    };
    const chatLogPort: ChatLogSearchPort = {
      search: () => [],
      listRecentBotInvocations: () => [],
    };
    const worktreePort: WorktreeLifecyclePort = {
      rollbackCodeWorktree: async () => undefined,
      provisionInitialWorkspace: async () => {
        throw new Error('not used');
      },
      isTargetRepoEmpty: async () => false,
    };
    const createManager = (): ThreadOrchestratorManager =>
      new ThreadOrchestratorManager({
        specovoHome: seeded.home,
        models,
        globalConfig: globalAgentConfig,
        chatLogPort,
        bashExecutor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        worktreePort,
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

    // Pre-restart service lifetime: the Orchestrator persists the thread under projects/<id>/durable/.
    const firstManager = createManager();
    const firstTurn = await firstManager.handleThreadMessage({
      projectConfig: projectAgentConfig(),
      threadId: 'omt_export_thread_1',
      senderId: 'ou_member_1',
      messageText: 'Please fix the CSV export leading-zero bug',
      changeSlug: 'fix-export',
      specWorktreePath: specWorktree,
    });
    expect(firstTurn.status).toBe('answered');
    await firstManager.closeAll();

    // Restarted daemon: discovery must find the exact durable directory and wake it.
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

  it('isolates a project with a missing appSecret and degrades when Bitable sync fails', async () => {
    const seeded = seedHealthyHome('daemon-isolation');
    const betaRepo = path.join(seeded.root, 'beta-repo');
    initGitRepo(betaRepo);
    seeded.store.writeProjectConfig(
      buildProjectConfig(betaRepo, {
        id: 'proj-beta',
        appId: 'cli_beta_app',
        chatId: 'oc_beta_group',
        appSecretEnvVar: 'PROJ_BETA_APP_SECRET',
      }),
    );
    const failingEngine = new FakeSyncEngine(true);
    const harness = createHarness(seeded, failingEngine);
    const daemon = new SpecovoDaemon(harness.options());
    await daemon.start();

    expect(harness.wsClients.map((c) => c.projectId)).toEqual([PROJECT_ID]);
    const status = readDaemonStatus(resolveDaemonRuntimePaths(seeded.home));
    expect(status).not.toBe('corrupt');
    if (status === undefined || status === 'corrupt') throw new Error('missing status');
    expect(status.projects).toEqual([
      { id: PROJECT_ID, gateway: 'connected' },
      {
        id: 'proj-beta',
        gateway: 'failed',
        error: 'Required secret environment variable "PROJ_BETA_APP_SECRET" is not set or is empty',
      },
    ]);
    expect(status.bitableSync).toBe('failed');
    expect(failingEngine.stopped).toBe(1);
    expect(JSON.stringify(status)).not.toContain(seeded.env[APP_SECRET_ENV]!);

    await daemon.stop('test complete');
    expect(failingEngine.stopped).toBe(1);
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

    // Simulate a crashed daemon that left its lock behind.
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

  it('closes real BitableSyncEngine fs.watch watchers on shutdown', async () => {
    const seeded = seedHealthyHome('daemon-bitable');
    const watchSpy = vi.spyOn(fs, 'watch');
    const harness = createHarness(seeded);
    const daemon = new SpecovoDaemon(
      harness.options({ bitable: { createApi: () => new InMemoryBitableApiClient(), debounceMs: 5 } }),
    );
    await daemon.start();
    expect(readDaemonStatus(resolveDaemonRuntimePaths(seeded.home))).toMatchObject({ bitableSync: 'running' });
    expect(watchSpy).toHaveBeenCalled();
    const watchers = watchSpy.mock.results.map((result) => result.value as fs.FSWatcher);
    const closeSpies = watchers.map((watcher) => vi.spyOn(watcher, 'close'));

    await daemon.stop();
    for (const closeSpy of closeSpies) {
      expect(closeSpy).toHaveBeenCalled();
    }
    expect(daemon.getSyncEngine()).toBeUndefined();
  });

  it('runs `specovo start` until a signal and forces exit on a repeated signal', async () => {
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

    const refused = new MemoryStream();
    const exitCode = await runSpecovoCli(['start', '--home', seeded.home], {
      env: seeded.env,
      stderr: refused,
      daemonOptions: { ...daemonOptions, nodeVersion: '24.14.0' },
    });
    expect(exitCode).toBe(1);
    expect(refused.text).toContain('--allow-node24');
  });
});

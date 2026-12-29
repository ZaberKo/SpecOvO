import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFile } from '../storage/jsonc.js';
import {
  AMBIENT_HERDR_ENV_VARS,
  DEFAULT_HERDR_IDLE_TIMEOUT_MS,
  GLOBAL_SPECOVO_HERDR_SESSION,
  assertValidHerdrSessionName,
  buildHerdrServerConfigToml,
  parseHerdrAgentStatus,
  resolveHerdrBinary,
  resolveHostHerdrConfigDir,
  type HerdrAgentSnapshot,
} from './herdr-naming.js';
import { ensurePlatformSkillsStaged } from './subagents.js';
import { AgentRuntimeError } from './types.js';

const execFileAsync = promisify(execFile);

const HERDR_SHELL_WRAPPER_CONTENT = '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n';

export interface HerdrRawPaneRecord {
  readonly pane_id: string;
  readonly tab_id?: string;
  readonly workspace_id?: string;
  readonly agent_status?: string;
}

export interface HerdrSessionParticipant {
  readonly sessionName: string;
  readonly customSocketPath?: string;
  readonly specovoHome: string;
  readonly herdrBinary: string;
  readonly herdrConfigDir: string;
  readonly configPath: string;
  readonly socketPath: string;
  readonly projectArtifactsRootPath: string;
  readonly projectAttachmentsDirPath: string;
  readonly artifactsDirPath: string;
  readonly scratchDirPath: string;
  readonly startupTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly idleCheckIntervalMs: number;
  readonly nowFn: () => number;
  isDisposed(): boolean;
  buildExecEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv;
  runHerdrCommand(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly omitSessionFlag?: boolean;
    },
  ): Promise<{ stdout: string; stderr: string }>;
  isSessionServerResponding(signal?: AbortSignal): Promise<boolean>;
  listSessionsRaw(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]>;
  listPanesRaw(signal?: AbortSignal, workspaceId?: string): Promise<HerdrRawPaneRecord[]>;
  resetWorkflowHandleCache(): void;
  onSharedSessionIdleReclaimed(): void;
}

const SHARED_HERDR_SUPERVISORS = new Map<string, SharedHerdrDaemonSupervisor>();

/**
 * Process-global supervisor for a shared named `Herdr` session (`herdr --session specovo` or
 * an isolated test session/socket), encapsulating daemon lifecycle, shared idle-policy aggregation,
 * and `ETXTBSY`-safe atomic `shell.sh`/`herdr.toml` initialization.
 */
export class SharedHerdrDaemonSupervisor {
  public readonly key: string;
  public readonly sessionName: string;
  public readonly customSocketPath?: string;
  public readonly herdrBinary: string;
  public readonly herdrConfigDir: string;

  private serverProcess: ChildProcess | null = null;
  private stderrLogPath: string | null = null;
  private running = false;
  private startPromise: Promise<void> | null = null;
  private activeCommandCount = 0;
  private idleSinceMs: number | null = null;
  private idleMonitorTimer: ReturnType<typeof setInterval> | null = null;
  private idleCheckInProgress = false;
  private lastEffectiveIdleTimeoutMs = DEFAULT_HERDR_IDLE_TIMEOUT_MS;
  private lastEffectiveCheckIntervalMs = 30_000;
  private readonly lastPaneSeqs = new Map<string, number | undefined>();
  private readonly participants = new Set<HerdrSessionParticipant>();

  private constructor(params: {
    readonly key: string;
    readonly sessionName: string;
    readonly customSocketPath?: string;
    readonly herdrBinary: string;
    readonly herdrConfigDir: string;
  }) {
    this.key = params.key;
    this.sessionName = params.sessionName;
    if (params.customSocketPath) {
      this.customSocketPath = params.customSocketPath;
    }
    this.herdrBinary = params.herdrBinary;
    this.herdrConfigDir = params.herdrConfigDir;
  }

  public static buildKey(params: {
    readonly sessionName: string;
    readonly customSocketPath?: string;
    readonly herdrConfigDir: string;
  }): string {
    return params.customSocketPath
      ? `socket:${params.customSocketPath}`
      : `session:${params.herdrConfigDir}::${params.sessionName}`;
  }

  public static getOrCreate(params: {
    readonly sessionName: string;
    readonly customSocketPath?: string;
    readonly herdrBinary: string;
    readonly herdrConfigDir: string;
  }): SharedHerdrDaemonSupervisor {
    const key = SharedHerdrDaemonSupervisor.buildKey(params);
    const existing = SHARED_HERDR_SUPERVISORS.get(key);
    if (existing) {
      return existing;
    }
    const created = new SharedHerdrDaemonSupervisor({ ...params, key });
    SHARED_HERDR_SUPERVISORS.set(key, created);
    return created;
  }

  public static async stopGlobalSession(
    sessionName: string = GLOBAL_SPECOVO_HERDR_SESSION,
    options?: {
      readonly herdrBinary?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly deleteSession?: boolean;
    },
  ): Promise<void> {
    const safeName = assertValidHerdrSessionName(sessionName);
    const env = options?.env ?? process.env;
    const herdrBin = resolveHerdrBinary(options?.herdrBinary, env);
    const herdrConfigDir = resolveHostHerdrConfigDir(env);
    const key = SharedHerdrDaemonSupervisor.buildKey({
      sessionName: safeName,
      herdrConfigDir,
    });
    const entry = SHARED_HERDR_SUPERVISORS.get(key);

    entry?.stopIdleMonitor();

    const cleanEnv = { ...env };
    for (const k of AMBIENT_HERDR_ENV_VARS) {
      delete cleanEnv[k];
    }

    await execFileAsync(herdrBin, ['session', 'stop', safeName], {
      env: cleanEnv,
      timeout: 5_000,
    }).catch(async () => {
      await execFileAsync(herdrBin, ['--session', safeName, 'server', 'stop'], {
        env: cleanEnv,
        timeout: 3_000,
      }).catch(() => undefined);
    });

    if (entry) {
      await entry.terminateManagedProcess();
      entry.running = false;
      entry.startPromise = null;
      entry.idleSinceMs = null;
      entry.lastPaneSeqs.clear();
      for (const participant of [...entry.participants]) {
        participant.resetWorkflowHandleCache();
      }
      SHARED_HERDR_SUPERVISORS.delete(key);
    }

    if (options?.deleteSession) {
      await execFileAsync(herdrBin, ['session', 'delete', safeName], {
        env: cleanEnv,
        timeout: 5_000,
      }).catch(() => undefined);
    }
  }

  public isDaemonRunning(): boolean {
    if (!this.running) {
      return false;
    }
    if (this.serverProcess && this.serverProcess.exitCode !== null) {
      this.running = false;
      this.serverProcess = null;
      this.startPromise = null;
      return false;
    }
    return true;
  }

  public readServerStderrTail(): string {
    if (!this.stderrLogPath) {
      return '';
    }
    try {
      return fsSync.readFileSync(this.stderrLogPath, 'utf8').slice(-4096).trim();
    } catch {
      return '';
    }
  }

  public async withActivityTracking<T>(fn: () => Promise<T>): Promise<T> {
    this.activeCommandCount += 1;
    this.idleSinceMs = null;
    try {
      return await fn();
    } finally {
      this.activeCommandCount = Math.max(0, this.activeCommandCount - 1);
      if (this.activeCommandCount === 0 && this.running) {
        this.idleSinceMs = null;
      }
    }
  }

  public detachParticipant(participant: HerdrSessionParticipant): void {
    this.participants.delete(participant);
    if (this.running) {
      this.reconcileIdleMonitor(participant.nowFn);
    }
  }

  public async ensureServerStarted(
    driver: HerdrSessionParticipant,
    signal?: AbortSignal,
  ): Promise<void> {
    this.participants.add(driver);

    if (this.startPromise && this.serverProcess && this.serverProcess.exitCode !== null) {
      this.startPromise = null;
      this.serverProcess = null;
      this.running = false;
      for (const p of this.participants) {
        p.resetWorkflowHandleCache();
      }
    }

    if (!this.startPromise) {
      this.startPromise = this.startOrAttachSharedServer(driver, signal).catch((err) => {
        this.startPromise = null;
        this.running = false;
        throw err;
      });
    }

    await this.startPromise;

    if (!(await driver.isSessionServerResponding(signal))) {
      this.running = false;
      this.startPromise = null;
      this.serverProcess = null;
      for (const p of this.participants) {
        p.resetWorkflowHandleCache();
      }
      this.startPromise = this.startOrAttachSharedServer(driver, signal).catch((err) => {
        this.startPromise = null;
        this.running = false;
        throw err;
      });
      await this.startPromise;
    }

    this.idleSinceMs = driver.nowFn();
    this.reconcileIdleMonitor(driver.nowFn);
  }

  private async startOrAttachSharedServer(
    driver: HerdrSessionParticipant,
    signal?: AbortSignal,
  ): Promise<void> {
    await fs.mkdir(driver.projectArtifactsRootPath, { recursive: true, mode: 0o700 });
    await fs.mkdir(driver.projectAttachmentsDirPath, { recursive: true, mode: 0o700 });
    await fs.mkdir(driver.artifactsDirPath, { recursive: true });
    await fs.mkdir(driver.scratchDirPath, { recursive: true, mode: 0o700 });
    ensurePlatformSkillsStaged(driver.specovoHome);

    const sessionConfigDir = path.dirname(driver.configPath);
    await fs.mkdir(sessionConfigDir, { recursive: true });
    const shellWrapperPath = path.join(sessionConfigDir, 'shell.sh');

    // Check whether the session server is ALREADY responding BEFORE writing `shell.sh` /
    // `herdr.toml` so concurrent workflow starts never overwrite a live `shell.sh` (`ETXTBSY`).
    if (await driver.isSessionServerResponding(signal)) {
      if (!fsSync.existsSync(shellWrapperPath)) {
        await atomicWriteFile(shellWrapperPath, HERDR_SHELL_WRAPPER_CONTENT, { mode: 0o755 });
      }
      if (!fsSync.existsSync(driver.configPath)) {
        await atomicWriteFile(
          driver.configPath,
          buildHerdrServerConfigToml(shellWrapperPath),
          { mode: 0o600 },
        );
      }
      this.running = true;
      return;
    }

    // Write `shell.sh` and `herdr.toml` via atomic temp-file + fsync + close + rename so
    // concurrent cold-starts never expose an open writable file descriptor to `execve()` (`ETXTBSY`).
    await atomicWriteFile(shellWrapperPath, HERDR_SHELL_WRAPPER_CONTENT, { mode: 0o755 });
    await atomicWriteFile(
      driver.configPath,
      buildHerdrServerConfigToml(shellWrapperPath),
      { mode: 0o600 },
    );

    const stderrLogPath = path.join(sessionConfigDir, 'server-stderr.log');
    const stderrFd = fsSync.openSync(stderrLogPath, 'w');
    this.stderrLogPath = stderrLogPath;

    const serverEnv = driver.buildExecEnv({
      HERDR_CONFIG_PATH: driver.configPath,
      SHELL: '/bin/bash',
    });
    const serverArgs = driver.customSocketPath
      ? ['server']
      : ['--session', this.sessionName, 'server'];

    let child: ChildProcess;
    try {
      child = spawn(this.herdrBinary, serverArgs, {
        cwd: os.tmpdir(),
        env: serverEnv,
        detached: true,
        stdio: ['ignore', 'ignore', stderrFd],
      });
    } finally {
      fsSync.closeSync(stderrFd);
    }

    child.unref();
    this.serverProcess = child;

    child.once('exit', () => {
      if (this.serverProcess === child) {
        this.serverProcess = null;
        this.running = false;
        this.startPromise = null;
        this.stopIdleMonitor();
        for (const p of [...this.participants]) {
          p.resetWorkflowHandleCache();
        }
      }
    });

    const deadline = Date.now() + driver.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new AgentRuntimeError('SUBAGENT_CANCELLED', 'Herdr startup aborted');
      }
      if (child.exitCode !== null) {
        // Another concurrent process may have raced us and won the session socket; re-check status.
        if (await driver.isSessionServerResponding(signal)) {
          this.serverProcess = null;
          this.running = true;
          return;
        }
        throw new Error(
          `Herdr server (--session ${this.sessionName}) exited prematurely with code ${String(child.exitCode)}: ${this.readServerStderrTail()}`,
        );
      }
      if (await driver.isSessionServerResponding(signal)) {
        this.running = true;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }

    throw new Error(
      `Timed out waiting for Herdr session "${this.sessionName}" (${driver.socketPath}): ${this.readServerStderrTail()}`,
    );
  }

  private resolveSharedIdlePolicy(): { timeoutMs: number; checkIntervalMs: number } {
    const activeParticipants = [...this.participants].filter((p) => !p.isDisposed());
    if (activeParticipants.length === 0) {
      return {
        timeoutMs: this.lastEffectiveIdleTimeoutMs,
        checkIntervalMs: this.lastEffectiveCheckIntervalMs,
      };
    }
    let maxTimeout = 0;
    let minInterval = Number.POSITIVE_INFINITY;
    for (const p of activeParticipants) {
      if (p.idleTimeoutMs <= 0) {
        return { timeoutMs: 0, checkIntervalMs: 0 };
      }
      if (p.idleTimeoutMs > maxTimeout) {
        maxTimeout = p.idleTimeoutMs;
      }
      if (p.idleCheckIntervalMs > 0 && p.idleCheckIntervalMs < minInterval) {
        minInterval = p.idleCheckIntervalMs;
      }
    }
    const interval = Number.isFinite(minInterval)
      ? minInterval
      : Math.max(25, Math.min(Math.floor(maxTimeout / 2), 30_000));
    this.lastEffectiveIdleTimeoutMs = maxTimeout;
    this.lastEffectiveCheckIntervalMs = interval;
    return { timeoutMs: maxTimeout, checkIntervalMs: interval };
  }

  public stopIdleMonitor(): void {
    if (this.idleMonitorTimer !== null) {
      clearInterval(this.idleMonitorTimer);
      this.idleMonitorTimer = null;
    }
  }

  public reconcileIdleMonitor(nowFn: () => number = Date.now): void {
    this.stopIdleMonitor();
    if (!this.running) {
      this.idleSinceMs = null;
      return;
    }
    const { timeoutMs, checkIntervalMs } = this.resolveSharedIdlePolicy();
    if (timeoutMs <= 0 || checkIntervalMs <= 0) {
      this.idleSinceMs = null;
      return;
    }
    if (this.idleSinceMs === null) {
      this.idleSinceMs = nowFn();
    }
    const timer = setInterval(() => {
      void this.checkIdleAndReclaim().catch(() => undefined);
    }, checkIntervalMs);
    timer.unref?.();
    this.idleMonitorTimer = timer;
  }

  public async checkIdleAndReclaim(
    preferredDriver?: HerdrSessionParticipant,
  ): Promise<boolean> {
    const { timeoutMs } = this.resolveSharedIdlePolicy();
    if (this.idleCheckInProgress || timeoutMs <= 0 || !this.running) {
      return false;
    }
    if (this.activeCommandCount > 0) {
      this.idleSinceMs = null;
      return false;
    }
    const driver =
      (preferredDriver && !preferredDriver.isDisposed() ? preferredDriver : undefined) ??
      [...this.participants].find((p) => !p.isDisposed()) ??
      preferredDriver;
    if (!driver) {
      return false;
    }

    this.idleCheckInProgress = true;
    try {
      const [agentSnapshots, paneRecords] = await Promise.all([
        driver.listSessionsRaw(),
        driver.listPanesRaw(),
      ]);
      if (!this.running || this.activeCommandCount > 0) {
        this.idleSinceMs = null;
        return false;
      }

      let hasActivePane = false;
      let stateChanged = false;
      const seenKeys = new Set<string>();

      for (const snap of agentSnapshots) {
        const key = snap.paneId || snap.name;
        seenKeys.add(key);
        if (snap.status === 'working' || snap.status === 'blocked') {
          hasActivePane = true;
        }
        const prevSeq = this.lastPaneSeqs.get(key);
        if (
          prevSeq !== undefined &&
          snap.stateChangeSeq !== undefined &&
          prevSeq !== snap.stateChangeSeq
        ) {
          stateChanged = true;
        }
        this.lastPaneSeqs.set(key, snap.stateChangeSeq);
      }

      for (const pane of paneRecords) {
        const status = parseHerdrAgentStatus(pane.agent_status);
        if (status === 'working' || status === 'blocked') {
          hasActivePane = true;
        }
      }

      for (const existingKey of [...this.lastPaneSeqs.keys()]) {
        if (!seenKeys.has(existingKey)) {
          this.lastPaneSeqs.delete(existingKey);
        }
      }

      if (hasActivePane) {
        this.idleSinceMs = null;
        return false;
      }

      const now = driver.nowFn();
      if (stateChanged || this.idleSinceMs === null) {
        this.idleSinceMs = now;
        return false;
      }

      if (now - this.idleSinceMs >= timeoutMs) {
        if (this.activeCommandCount > 0 || !this.running) {
          return false;
        }
        await this.stopForIdleReclaim(driver);
        return true;
      }

      return false;
    } catch {
      // Transient IPC hiccup during idle poll: keep session alive and retry on next interval.
      return false;
    } finally {
      this.idleCheckInProgress = false;
    }
  }

  private async terminateManagedProcess(): Promise<void> {
    const proc = this.serverProcess;
    this.serverProcess = null;
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            proc.kill('SIGKILL');
          }
          resolve();
        }, 1_500);
        proc.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.kill('SIGTERM');
      });
    }
  }

  private async stopForIdleReclaim(driver: HerdrSessionParticipant): Promise<void> {
    if (!this.running) {
      return;
    }
    this.stopIdleMonitor();
    this.lastPaneSeqs.clear();
    this.idleSinceMs = null;

    if (driver.customSocketPath) {
      await driver
        .runHerdrCommand(['server', 'stop'], {
          timeoutMs: 3_000,
          omitSessionFlag: true,
        })
        .catch(() => undefined);
    } else {
      await driver
        .runHerdrCommand(['session', 'stop', this.sessionName], {
          timeoutMs: 4_000,
          omitSessionFlag: true,
        })
        .catch(async () => {
          await driver
            .runHerdrCommand(['server', 'stop'], { timeoutMs: 3_000 })
            .catch(() => undefined);
        });
    }

    this.startPromise = null;
    this.running = false;
    await this.terminateManagedProcess();

    for (const participant of [...this.participants]) {
      participant.resetWorkflowHandleCache();
      if (!participant.isDisposed()) {
        participant.onSharedSessionIdleReclaimed();
      }
    }
  }
}

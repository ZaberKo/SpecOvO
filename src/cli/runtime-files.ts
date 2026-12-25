import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { assertPathWithinBoundary } from '../storage/paths.js';
import { atomicWriteFileSync } from '../storage/jsonc.js';
import {
  ActiveStreamEntrySchema,
  ActiveStreamsLedgerSchema,
  ActiveStreamScopeSchema,
  type ActiveStreamEntry,
  type ActiveStreamsLedger,
  type ActiveStreamScope,
} from '../storage/schemas.js';
import {
  clearActiveStreamsAtPath,
  readActiveStreamsAtPath,
  removeActiveStreamAtPath,
  upsertActiveStreamAtPath,
  writeActiveStreamsAtPath,
} from '../storage/store.js';

export {
  ActiveStreamEntrySchema,
  ActiveStreamsLedgerSchema,
  ActiveStreamScopeSchema,
  type ActiveStreamEntry,
  type ActiveStreamsLedger,
  type ActiveStreamScope,
};

export const DAEMON_RUN_DIR_NAME = 'run';
export const DAEMON_LOCK_FILE_NAME = 'daemon.lock';
export const DAEMON_STATUS_FILE_NAME = 'daemon-status.json';
export const DAEMON_ACTIVE_STREAMS_FILE_NAME = 'active-streams.json';

export interface DaemonRuntimePaths {
  readonly runDir: string;
  readonly lockPath: string;
  readonly statusPath: string;
  readonly activeStreamsPath: string;
}

export function resolveDaemonRuntimePaths(specovoHome: string): DaemonRuntimePaths {
  const home = path.resolve(specovoHome);
  const runDir = assertPathWithinBoundary(home, path.join(home, DAEMON_RUN_DIR_NAME));
  return {
    runDir,
    lockPath: assertPathWithinBoundary(runDir, path.join(runDir, DAEMON_LOCK_FILE_NAME)),
    statusPath: assertPathWithinBoundary(runDir, path.join(runDir, DAEMON_STATUS_FILE_NAME)),
    activeStreamsPath: assertPathWithinBoundary(
      runDir,
      path.join(runDir, DAEMON_ACTIVE_STREAMS_FILE_NAME),
    ),
  };
}

export const DaemonLockRecordSchema = Type.Object(
  {
    pid: Type.Integer({ minimum: 1 }),
    hostname: Type.String(),
    acquiredAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type DaemonLockRecord = Static<typeof DaemonLockRecordSchema>;

export const DaemonLifecycleStateSchema = Type.Union([
  Type.Literal('starting'),
  Type.Literal('running'),
  Type.Literal('stopping'),
  Type.Literal('stopped'),
  Type.Literal('failed'),
]);
export type DaemonLifecycleState = Static<typeof DaemonLifecycleStateSchema>;

export const DaemonProjectRuntimeSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    gateway: Type.Union([
      Type.Literal('connected'),
      Type.Literal('failed'),
      Type.Literal('stopped'),
    ]),
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type DaemonProjectRuntime = Static<typeof DaemonProjectRuntimeSchema>;

export const RecoveredSessionRuntimeSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    threadId: Type.String({ minLength: 1 }),
    slug: Type.Optional(Type.String()),
    outcome: Type.Union([
      Type.Literal('resumed'),
      Type.Literal('hibernated'),
      Type.Literal('failed'),
    ]),
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type RecoveredSessionRuntime = Static<typeof RecoveredSessionRuntimeSchema>;

export const RecoveredHeartbeatRuntimeSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    slug: Type.String({ minLength: 1 }),
    outcome: Type.Union([
      Type.Literal('resumed'),
      Type.Literal('pending'),
      Type.Literal('failed'),
    ]),
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type RecoveredHeartbeatRuntime = Static<typeof RecoveredHeartbeatRuntimeSchema>;

export const DaemonRuntimeStatusSchema = Type.Object(
  {
    pid: Type.Integer({ minimum: 1 }),
    state: DaemonLifecycleStateSchema,
    nodeVersion: Type.String(),
    startedAt: Type.String({ minLength: 1 }),
    updatedAt: Type.String({ minLength: 1 }),
    stoppedAt: Type.Optional(Type.String()),
    stopReason: Type.Optional(Type.String()),
    projects: Type.Array(DaemonProjectRuntimeSchema),
    recoveredSessions: Type.Array(RecoveredSessionRuntimeSchema),
    heartbeats: Type.Array(RecoveredHeartbeatRuntimeSchema),
    lastError: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type DaemonRuntimeStatus = Static<typeof DaemonRuntimeStatusSchema>;

export class DaemonAlreadyRunningError extends Error {
  public readonly pid: number;

  public constructor(pid: number, lockPath: string) {
    super(`A SpecOvO daemon (pid ${pid}) already holds the runtime lock "${lockPath}"`);
    this.name = 'DaemonAlreadyRunningError';
    this.pid = pid;
  }
}

export type ProcessLivenessCheck = (pid: number) => boolean;

/**
 * Signal-0 liveness probe: `EPERM` still means the process exists.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function readDaemonLock(paths: DaemonRuntimePaths): DaemonLockRecord | 'corrupt' | undefined {
  if (!fs.existsSync(paths.lockPath)) {
    return undefined;
  }
  const parsed = readJsonFile(paths.lockPath);
  return Value.Check(DaemonLockRecordSchema, parsed) ? parsed : 'corrupt';
}

export function readDaemonStatus(
  paths: DaemonRuntimePaths,
): DaemonRuntimeStatus | 'corrupt' | undefined {
  if (!fs.existsSync(paths.statusPath)) {
    return undefined;
  }
  const parsed = readJsonFile(paths.statusPath);
  return Value.Check(DaemonRuntimeStatusSchema, parsed) ? parsed : 'corrupt';
}

export function writeDaemonStatus(paths: DaemonRuntimePaths, status: DaemonRuntimeStatus): void {
  fs.mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(paths.statusPath, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
}

export function readActiveStreams(
  paths: DaemonRuntimePaths,
  onCorrupt?: (message: string) => void,
): ActiveStreamEntry[] {
  return readActiveStreamsAtPath(paths.activeStreamsPath, onCorrupt);
}

export function writeActiveStreams(
  paths: DaemonRuntimePaths,
  streams: readonly ActiveStreamEntry[],
): ActiveStreamsLedger {
  return writeActiveStreamsAtPath(paths.activeStreamsPath, streams);
}

export function upsertActiveStream(paths: DaemonRuntimePaths, entry: ActiveStreamEntry): void {
  upsertActiveStreamAtPath(paths.activeStreamsPath, entry);
}

export function removeActiveStream(
  paths: DaemonRuntimePaths,
  filter: { readonly key?: string; readonly cardId?: string },
): void {
  removeActiveStreamAtPath(paths.activeStreamsPath, filter);
}

export function clearActiveStreams(paths: DaemonRuntimePaths): void {
  clearActiveStreamsAtPath(paths.activeStreamsPath);
}

/**
 * Exclusive PID lock guarding a single daemon per `SPECOVO_HOME`. Stale locks
 * left by crashed daemons (dead PID or corrupt record) are reclaimed.
 */
export class DaemonPidLock {
  private held = false;

  public constructor(
    private readonly paths: DaemonRuntimePaths,
    private readonly pid: number = process.pid,
    private readonly isAlive: ProcessLivenessCheck = isProcessAlive,
  ) {}

  public get isHeld(): boolean {
    return this.held;
  }

  public acquire(now: Date = new Date()): DaemonLockRecord {
    fs.mkdirSync(this.paths.runDir, { recursive: true, mode: 0o700 });
    const record: DaemonLockRecord = {
      pid: this.pid,
      hostname: os.hostname(),
      acquiredAt: now.toISOString(),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(this.paths.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${JSON.stringify(record)}\n`);
        } finally {
          fs.closeSync(fd);
        }
        this.held = true;
        return record;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        const existing = readDaemonLock(this.paths);
        if (existing !== undefined && existing !== 'corrupt' && this.isAlive(existing.pid)) {
          throw new DaemonAlreadyRunningError(existing.pid, this.paths.lockPath);
        }
        // Stale lock from a crashed daemon: reclaim it and retry exactly once.
        fs.unlinkSync(this.paths.lockPath);
      }
    }
    throw new Error(`Unable to acquire daemon lock "${this.paths.lockPath}"`);
  }

  public release(): void {
    if (!this.held) {
      return;
    }
    this.held = false;
    const existing = readDaemonLock(this.paths);
    if (existing !== undefined && existing !== 'corrupt' && existing.pid !== this.pid) {
      // Another daemon reclaimed the lock; never release a lock we do not own.
      return;
    }
    try {
      fs.unlinkSync(this.paths.lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

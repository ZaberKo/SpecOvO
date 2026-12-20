import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";
import type { SpecovoStore } from "../../storage/index.js";
import {
  SyncFingerprintRegistry,
  computeRecordFieldsHash,
  computeTableRowsHash,
} from "./fingerprint.js";
import {
  BitableGlobalConfigSchema,
  BitableProjectConfigSchema,
  BitableTaskStateSchema,
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  PROJECT_CONFIG_TABLE_NAME,
  RISK_TIER_LABELS,
  applyRowToProjectConfig,
  diffChangedFieldNames,
  evaluateChangesFlowRowEdit,
  formatTypeboxErrors,
  globalConfigToRows,
  projectConfigToRow,
  readCellString,
  resolveActiveGateKey,
  rowsToGlobalConfig,
  taskStateToRow,
} from "./mappers.js";
import {
  verifyChangesFlowOperator,
  verifyGlobalBaseOperator,
  verifyProjectConfigOperator,
} from "./permissions.js";
import { BitableProvisioner } from "./provisioner.js";
import { normalizeBitableStore } from "./store-adapter.js";
import type {
  BitableApiClient,
  BitableGateKey,
  BitableGlobalConfig,
  BitableInboundEvent,
  BitableInboundEventAction,
  BitableNotification,
  BitableNotifier,
  BitableProjectConfig,
  BitableRecord,
  BitableRecordFields,
  BitableRiskTier,
  BitableStateStore,
  BitableSyncCallbacks,
  BitableTaskState,
  DmCardApprovalSyncInput,
  DriveBitableRecordChangedEvent,
  InboundEventResult,
  ProjectBaseBinding,
} from "./types.js";

export interface BitableSyncEngineOptions {
  store: SpecovoStore | BitableStateStore;
  api: BitableApiClient;
  provisioner?: BitableProvisioner;
  notifier?: BitableNotifier;
  callbacks?: BitableSyncCallbacks;
  debounceMs?: number;
  onWatchError?: (error: Error, filePath: string) => void;
}

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isTemporaryOrHiddenFilename(filename: string): boolean {
  const base = path.basename(filename);
  return (
    base.startsWith(".") ||
    base.endsWith(".tmp") ||
    base.endsWith("~") ||
    base.includes(".tmp-")
  );
}

/**
 * Strictly verifies that `candidatePath` resolves inside `rootDir` (with trailing `path.sep`)
 * to prevent partial-prefix directory traversal bypasses.
 */
function assertInsideDirectoryBoundary(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(
      `Security boundary violation: path "${resolvedCandidate}" escapes SPECOVO_HOME "${resolvedRoot}"`,
    );
  }
  return resolvedCandidate;
}

/**
 * Owns Task 6.2: Deterministic TypeScript bidirectional `.jsonc` <-> Feishu Base
 * synchronization engine with zero LLM involvement:
 * - Startup reconciliation & debounced `fs.watch` across Tier 1, Tier 2, and Tier 3 `.jsonc` files
 * - Automatic propagation of Tier-1 `agents` preset keys into all project `Coder`/`Reviewer` dropdowns
 * - Dual-Lock Layer-2 backend TypeScript operator ID verification + immediate unauthorized cell reversion
 * - Pinned row 1 (`orchestrator`) protection in `SpecOvO Global Config`
 * - Anti-rubber-stamp mandatory non-empty confirmation remark guard for `🟡` and `🔴` Bitable approvals
 * - Content-hash & revision fingerprinting suppressing outbound-to-inbound and inbound-to-outbound echo loops
 * - Bidirectional DM-card <-> `Changes Flow Table` approval sync and `Maintainer`-only paired `git revert`
 */
export class BitableSyncEngine {
  private readonly store: BitableStateStore;
  private readonly api: BitableApiClient;
  public readonly provisioner: BitableProvisioner;
  public readonly fingerprints: SyncFingerprintRegistry;
  private readonly notifier?: BitableNotifier;
  private readonly callbacks: BitableSyncCallbacks;
  private readonly debounceMs: number;
  private readonly onWatchError?: (error: Error, filePath: string) => void;

  private readonly taskRecordIds = new Map<string, string>();
  private readonly projectConfigRecordIds = new Map<string, string>();
  private readonly inFlightCreateHashes = new Set<string>();

  private lastPropagatedAgentKeysSignature = "";
  private lastGlobalAdminsSignature = "";

  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private watching = false;
  private operationChain: Promise<void> = Promise.resolve();

  constructor(options: BitableSyncEngineOptions) {
    const normalizedStore = normalizeBitableStore(options.store);
    this.store = normalizedStore;
    this.api = options.api;
    this.provisioner =
      options.provisioner ??
      new BitableProvisioner({
        store: normalizedStore,
        api: options.api,
      });
    this.fingerprints = new SyncFingerprintRegistry();
    this.notifier = options.notifier;
    this.callbacks = options.callbacks ?? {};
    this.debounceMs = options.debounceMs ?? 60;
    this.onWatchError = options.onWatchError;
  }

  private static localGlobalTargetKey(): string {
    return "global:config";
  }

  private static localProjectTargetKey(projectId: string): string {
    return `project:${projectId}:config`;
  }

  private static localTaskTargetKey(projectId: string, slug: string): string {
    return `project:${projectId}:task:${slug}`;
  }

  private static taskMapKey(projectId: string, slug: string): string {
    return `${projectId}:${slug}`;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const resultPromise = this.operationChain.then(fn, fn);
    this.operationChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  /**
   * Boots the sync engine: provisions/attaches all 3 tiers of Feishu Bases, runs full
   * startup reconciliation from local `.jsonc` truth, and starts debounced `fs.watch`.
   */
  public async start(): Promise<void> {
    await this.reconcileAll();
    this.startWatching();
  }

  /**
   * Cleanly closes all `fs.FSWatcher` instances and pending debounce timers.
   */
  public async stop(): Promise<void> {
    this.stopWatching();
    await this.operationChain;
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }

  /**
   * Performs full startup / on-demand reconciliation from local `.jsonc` truth to Feishu Base.
   */
  public async reconcileAll(): Promise<void> {
    await this.enqueue(async () => {
      await this.provisioner.ensureAllBases();
      await this.pushGlobalConfigInternal();
      const projectIds = await this.store.listProjectIds();
      for (const projectId of projectIds) {
        await this.pushProjectInternal(projectId);
        const taskSlugs = await this.store.listTaskSlugs(projectId);
        await this.reconcileProjectTasksInternal(projectId, taskSlugs);
      }
    });
  }

  public async syncGlobalConfigOutbound(): Promise<void> {
    await this.enqueue(async () => {
      await this.pushGlobalConfigInternal();
    });
  }

  public async syncProjectConfigOutbound(projectId: string): Promise<void> {
    await this.enqueue(async () => {
      await this.pushProjectInternal(projectId);
    });
  }

  public async syncTaskOutbound(projectId: string, slug: string): Promise<void> {
    await this.enqueue(async () => {
      await this.pushSingleTaskInternal(projectId, slug);
    });
  }

  /**
   * Refreshes Dual-Lock Layer-1 Feishu Base permissions when Feishu group role events fire.
   */
  public async handleGroupRoleChanged(
    projectId: string,
    updatedRoles?: { maintainers: string[]; members: string[] },
  ): Promise<void> {
    await this.enqueue(async () => {
      await this.provisioner.refreshProjectPermissionsOnRoleChange(
        projectId,
        updatedRoles,
      );
      if (updatedRoles) {
        const updatedProject = await this.store.readProjectConfig(projectId);
        this.fingerprints.recordLocalStateHash(
          BitableSyncEngine.localProjectTargetKey(projectId),
          updatedProject,
        );
      }
    });
  }

  /**
   * Bidirectional DM-card -> `Changes Flow Table` approval sync:
   * Validates `Maintainer` authority and tier-specific anti-rubber-stamp prerequisites,
   * persists the decision atomically to `tasks/<slug>.jsonc`, and updates `Changes Flow Table`
   * in-place with echo-loop suppression.
   */
  public async syncApprovalFromDmCard(
    input: DmCardApprovalSyncInput,
  ): Promise<void> {
    await this.enqueue(async () => {
      const project = await this.store.readProjectConfig(input.projectId);
      const auth = verifyProjectConfigOperator(input.maintainerId, project);
      if (!auth.allowed) {
        throw new Error(auth.reason);
      }

      const currentTask = await this.store.readTaskState(
        input.projectId,
        input.taskSlug,
      );
      const gateKey: BitableGateKey =
        input.gate ?? resolveActiveGateKey(currentTask);
      const riskTier: BitableRiskTier = currentTask.riskTier ?? "green";
      const flagged = currentTask.flaggedDecisions;
      const checked = input.checkedDecisions ?? currentTask.checkedDecisions;
      const checkedSet = new Set(checked);
      const remark = (input.remark ?? "").trim();

      if (input.decision === "approved") {
        if (riskTier === "yellow") {
          const missing = flagged.filter((item) => !checkedSet.has(item));
          if (missing.length > 0) {
            throw new Error(
              `Cannot approve 🟡 task "${input.taskSlug}" via DM card until all flagged checker items are confirmed (unconfirmed: ${missing.length})`,
            );
          }
        } else if (riskTier === "red" && remark.length === 0) {
          throw new Error(
            `Overriding 🔴 task "${input.taskSlug}" to approve requires a non-empty override reason`,
          );
        }
      }

      const nowIso = new Date().toISOString();
      const prevGate = currentTask.approvalState[gateKey];
      const nextGateRecord = {
        ...(prevGate ?? {}),
        status: input.decision,
        approvedBy: input.maintainerId,
        ...(input.maintainerName ? { approvedByName: input.maintainerName } : {}),
        decidedAt: nowIso,
        remark: remark || prevGate?.remark || "",
      };

      const nextTask: BitableTaskState = {
        ...currentTask,
        checkedDecisions:
          input.decision === "approved" && flagged.length > 0
            ? [...flagged]
            : [...checked],
        approvalState: {
          ...currentTask.approvalState,
          [gateKey]: nextGateRecord,
        },
        updatedAt: nowIso,
      };

      assert(
        Value.Check(BitableTaskStateSchema, nextTask),
        `Invalid TaskState during DM card sync: ${formatTypeboxErrors(BitableTaskStateSchema, nextTask)}`,
      );

      await this.writeTaskAndRecordLocalHash(
        input.projectId,
        input.taskSlug,
        nextTask,
      );
      const persistedTask = await this.store.readTaskState(
        input.projectId,
        input.taskSlug,
      );
      await this.pushTaskRowDirect(input.projectId, persistedTask);
    });
  }

  /**
   * Processes an inbound Feishu Base record-edit, record-create, or record-delete event
   * across Tier-1 `SpecOvO Global Config`, Tier-2 `Project Config Table`, and Tier-3 `Changes Flow Table`.
   */
  public async handleInboundEvent(
    event: BitableInboundEvent,
  ): Promise<InboundEventResult> {
    if (this.fingerprints.markEventProcessed(event.eventId)) {
      return { status: "suppressed_echo", reason: "Duplicate eventId suppressed" };
    }

    if (event.fields) {
      const inFlightKey = `${event.appToken}:${event.tableId}:${computeRecordFieldsHash(event.fields)}`;
      if (this.inFlightCreateHashes.has(inFlightKey)) {
        return {
          status: "suppressed_echo",
          reason: "In-flight outbound record creation echo suppressed",
        };
      }
      if (
        event.recordId &&
        this.fingerprints.isInboundRecordEcho(
          event.appToken,
          event.tableId,
          event.recordId,
          event.fields,
          event.revision,
        )
      ) {
        return {
          status: "suppressed_echo",
          reason: "Outbound record push hash fingerprint matched",
        };
      }
    }

    return this.enqueue(async () => {
      if (
        event.recordId &&
        event.fields &&
        this.fingerprints.isInboundRecordEcho(
          event.appToken,
          event.tableId,
          event.recordId,
          event.fields,
          event.revision,
        )
      ) {
        return {
          status: "suppressed_echo",
          reason: "Outbound record push hash fingerprint matched",
        };
      }

      const globalBinding = this.provisioner.getGlobalBinding();
      if (
        globalBinding &&
        event.appToken === globalBinding.appToken &&
        event.tableId === globalBinding.globalAgentConfigTableId
      ) {
        return this.handleGlobalConfigInbound(
          event,
          globalBinding.appToken,
          globalBinding.globalAgentConfigTableId,
        );
      }

      const matchingProjectBinding = this.provisioner
        .listProjectBindings()
        .find((binding) => binding.appToken === event.appToken);

      if (!matchingProjectBinding) {
        return {
          status: "ignored_unknown_target",
          reason: `Unregistered Base appToken "${event.appToken}"`,
        };
      }

      if (event.tableId === matchingProjectBinding.projectConfigTableId) {
        return this.handleProjectConfigInbound(event, matchingProjectBinding);
      }

      if (event.tableId === matchingProjectBinding.changesFlowTableId) {
        return this.handleChangesFlowInbound(event, matchingProjectBinding);
      }

      return {
        status: "ignored_unknown_target",
        reason: `Unregistered tableId "${event.tableId}" in Base "${event.appToken}"`,
      };
    });
  }

  private candidateTablesForApp(appToken: string): string[] {
    const globalBinding = this.provisioner.getGlobalBinding();
    if (globalBinding && globalBinding.appToken === appToken) {
      return [globalBinding.globalAgentConfigTableId];
    }
    const projectBinding = this.provisioner
      .listProjectBindings()
      .find((b) => b.appToken === appToken);
    if (projectBinding) {
      return [projectBinding.changesFlowTableId, projectBinding.projectConfigTableId];
    }
    return [];
  }

  private inferKnownTableForRecord(appToken: string, recordId: string): string | undefined {
    const projectBinding = this.provisioner
      .listProjectBindings()
      .find((b) => b.appToken === appToken);
    if (!projectBinding) {
      const globalBinding = this.provisioner.getGlobalBinding();
      return globalBinding?.appToken === appToken
        ? globalBinding.globalAgentConfigTableId
        : undefined;
    }
    if (this.projectConfigRecordIds.get(projectBinding.projectId) === recordId) {
      return projectBinding.projectConfigTableId;
    }
    for (const [key, trackedId] of this.taskRecordIds.entries()) {
      if (key.startsWith(`${projectBinding.projectId}:`) && trackedId === recordId) {
        return projectBinding.changesFlowTableId;
      }
    }
    return undefined;
  }

  private static decodeDriveFieldValue(rawValue: string | undefined): unknown {
    if (rawValue === undefined) {
      return "";
    }
    const trimmed = rawValue.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return rawValue;
      }
    }
    return rawValue;
  }

  /**
   * Translates a raw Feishu `drive.file.bitable_record_changed_v1` WebSocket event
   * (emitted when a subscribed Base is edited in Feishu web/mobile UI) into normalized
   * `BitableInboundEvent`s and processes each record action through `handleInboundEvent`.
   */
  public async handleDriveBitableRecordChanged(
    rawEvent: DriveBitableRecordChangedEvent,
  ): Promise<InboundEventResult[]> {
    const appToken = rawEvent.file_token?.trim() ?? "";
    if (!appToken) {
      return [{ status: "ignored_unknown_target", reason: "Missing file_token in drive event" }];
    }
    const candidateTables = rawEvent.table_id?.trim()
      ? [rawEvent.table_id.trim()]
      : this.candidateTablesForApp(appToken);
    if (candidateTables.length === 0) {
      return [
        {
          status: "ignored_unknown_target",
          reason: `Unregistered Base appToken "${appToken}"`,
        },
      ];
    }

    const operatorId = rawEvent.operator_id?.open_id?.trim() ?? "";
    const actions = rawEvent.action_list ?? [];
    const results: InboundEventResult[] = [];

    for (let idx = 0; idx < actions.length; idx += 1) {
      const item = actions[idx]!;
      const recordId = item.record_id?.trim() ?? "";
      if (!recordId) {
        continue;
      }
      const normalizedAction: BitableInboundEventAction =
        item.action === "record_deleted"
          ? "record_deleted"
          : item.action === "record_added" || item.action === "record_created"
            ? "record_created"
            : "record_edited";

      const actionEventId = rawEvent.event_id
        ? `${rawEvent.event_id}:${idx}:${recordId}`
        : undefined;

      if (normalizedAction === "record_deleted") {
        const deletedTableId =
          rawEvent.table_id?.trim() ??
          this.inferKnownTableForRecord(appToken, recordId) ??
          candidateTables[0]!;
        results.push(
          await this.handleInboundEvent({
            ...(actionEventId ? { eventId: actionEventId } : {}),
            action: "record_deleted",
            appToken,
            tableId: deletedTableId,
            recordId,
            operatorId,
            ...(rawEvent.revision !== undefined ? { revision: rawEvent.revision } : {}),
          }),
        );
        continue;
      }

      let matchedTableId: string | undefined;
      let matchedRecord: BitableRecord | undefined;

      for (const tblId of candidateTables) {
        const records = await this.api.listRecords(appToken, tblId);
        const found = records.find((r) => r.recordId === recordId);
        if (found) {
          matchedTableId = tblId;
          matchedRecord = found;
          break;
        }
      }

      const targetTableId =
        matchedTableId ??
        this.inferKnownTableForRecord(appToken, recordId) ??
        candidateTables[0]!;
      const mergedFields: BitableRecordFields = matchedRecord ? { ...matchedRecord.fields } : {};

      if (item.after_value && item.after_value.length > 0) {
        const schemaFields = await this.api.listFields(appToken, targetTableId);
        const fieldIdToName = new Map<string, string>();
        for (const f of schemaFields) {
          if (f.fieldId) {
            fieldIdToName.set(f.fieldId, f.fieldName);
          }
          fieldIdToName.set(f.fieldName, f.fieldName);
        }
        for (const afterEntry of item.after_value) {
          const fieldName = fieldIdToName.get(afterEntry.field_id);
          if (fieldName) {
            mergedFields[fieldName] = BitableSyncEngine.decodeDriveFieldValue(
              afterEntry.field_value,
            ) as BitableRecordFields[string];
          }
        }
      }

      const effectiveRevision = rawEvent.revision ?? matchedRecord?.revision;
      results.push(
        await this.handleInboundEvent({
          ...(actionEventId ? { eventId: actionEventId } : {}),
          action: normalizedAction,
          appToken,
          tableId: targetTableId,
          recordId,
          operatorId,
          fields: mergedFields,
          ...(effectiveRevision !== undefined ? { revision: effectiveRevision } : {}),
        }),
      );
    }

    return results;
  }

  // ---------------------------------------------------------------------------
  // Debounced `fs.watch` Lifecycle
  // ---------------------------------------------------------------------------

  public startWatching(): void {
    if (this.watching) {
      return;
    }
    const homeDir = path.resolve(this.store.specovoHome);
    if (!fs.existsSync(homeDir)) {
      fs.mkdirSync(homeDir, { recursive: true });
    }
    this.watching = true;
    this.attachDirectoryWatchers(homeDir);
  }

  public stopWatching(): void {
    this.watching = false;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore already-closed watcher errors on shutdown
      }
    }
    this.watchers.clear();
  }

  private attachDirectoryWatchers(homeDir: string): void {
    if (!this.watching) {
      return;
    }

    this.ensureWatcher(homeDir, (_eventType, filename) => {
      if (!filename) {
        return;
      }
      const name = String(filename);
      if (isTemporaryOrHiddenFilename(name)) {
        return;
      }
      if (name === "config.jsonc") {
        this.scheduleDebouncedFileSync(path.join(homeDir, "config.jsonc"), () =>
          this.handleWatchedGlobalConfigChange(),
        );
      } else if (name === "projects") {
        this.scanProjectsDirectoryWatchers(homeDir);
      }
    });

    this.scanProjectsDirectoryWatchers(homeDir);
  }

  private scanProjectsDirectoryWatchers(homeDir: string): void {
    if (!this.watching) {
      return;
    }
    const projectsRoot = assertInsideDirectoryBoundary(
      homeDir,
      path.join(homeDir, "projects"),
    );
    if (!fs.existsSync(projectsRoot)) {
      return;
    }

    this.ensureWatcher(projectsRoot, (_eventType, filename) => {
      if (!filename) {
        return;
      }
      const projectId = String(filename);
      if (isTemporaryOrHiddenFilename(projectId) || !SAFE_SEGMENT_REGEX.test(projectId)) {
        return;
      }
      const projectDir = assertInsideDirectoryBoundary(
        projectsRoot,
        path.join(projectsRoot, projectId),
      );
      if (fs.existsSync(projectDir)) {
        this.attachSingleProjectWatchers(homeDir, projectId, projectDir);
        this.scheduleDebouncedFileSync(
          path.join(projectDir, "project.jsonc"),
          () => this.handleWatchedProjectConfigChange(projectId),
        );
      }
    });

    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SAFE_SEGMENT_REGEX.test(entry.name)) {
        continue;
      }
      const projectDir = assertInsideDirectoryBoundary(
        projectsRoot,
        path.join(projectsRoot, entry.name),
      );
      this.attachSingleProjectWatchers(homeDir, entry.name, projectDir);
    }
  }

  private attachSingleProjectWatchers(
    homeDir: string,
    projectId: string,
    projectDir: string,
  ): void {
    if (!this.watching || !SAFE_SEGMENT_REGEX.test(projectId)) {
      return;
    }
    assertInsideDirectoryBoundary(homeDir, projectDir);

    this.ensureWatcher(projectDir, (_eventType, filename) => {
      if (!filename) {
        return;
      }
      const name = String(filename);
      if (isTemporaryOrHiddenFilename(name)) {
        return;
      }
      if (name === "project.jsonc") {
        this.scheduleDebouncedFileSync(
          path.join(projectDir, "project.jsonc"),
          () => this.handleWatchedProjectConfigChange(projectId),
        );
      } else if (name === "state") {
        this.attachProjectTasksWatcher(homeDir, projectId, projectDir);
      }
    });

    this.attachProjectTasksWatcher(homeDir, projectId, projectDir);
  }

  private attachProjectTasksWatcher(
    homeDir: string,
    projectId: string,
    projectDir: string,
  ): void {
    if (!this.watching) {
      return;
    }
    const stateDir = assertInsideDirectoryBoundary(
      homeDir,
      path.join(projectDir, "state"),
    );
    if (!fs.existsSync(stateDir)) {
      return;
    }

    this.ensureWatcher(stateDir, (_eventType, filename) => {
      if (!filename) {
        return;
      }
      const name = String(filename);
      if (isTemporaryOrHiddenFilename(name) || !name.endsWith(".jsonc")) {
        return;
      }
      const slug = name.slice(0, -".jsonc".length);
      if (!SAFE_SEGMENT_REGEX.test(slug)) {
        return;
      }
      const taskFilePath = assertInsideDirectoryBoundary(
        stateDir,
        path.join(stateDir, name),
      );
      this.scheduleDebouncedFileSync(taskFilePath, () =>
        this.handleWatchedTaskFileChange(projectId, slug, taskFilePath),
      );
    });
  }

  private ensureWatcher(
    dirPath: string,
    listener: (eventType: fs.WatchEventType, filename: string | Buffer | null) => void,
  ): void {
    const resolved = path.resolve(dirPath);
    if (this.watchers.has(resolved) || !fs.existsSync(resolved)) {
      return;
    }
    try {
      const watcher = fs.watch(resolved, listener);
      watcher.on("error", (err) => {
        this.onWatchError?.(
          err instanceof Error ? err : new Error(String(err)),
          resolved,
        );
      });
      this.watchers.set(resolved, watcher);
    } catch (err) {
      this.onWatchError?.(
        err instanceof Error ? err : new Error(String(err)),
        resolved,
      );
    }
  }

  private scheduleDebouncedFileSync(
    filePath: string,
    task: () => Promise<void>,
  ): void {
    if (!this.watching) {
      return;
    }
    const existing = this.debounceTimers.get(filePath);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath);
      if (!this.watching) {
        return;
      }
      void this.enqueue(async () => {
        try {
          await task();
        } catch (err) {
          this.onWatchError?.(
            err instanceof Error ? err : new Error(String(err)),
            filePath,
          );
        }
      });
    }, this.debounceMs);
    this.debounceTimers.set(filePath, timer);
  }

  private async handleWatchedGlobalConfigChange(): Promise<void> {
    const configPath = assertInsideDirectoryBoundary(
      this.store.specovoHome,
      path.join(this.store.specovoHome, "config.jsonc"),
    );
    if (!fs.existsSync(configPath)) {
      return;
    }
    const config = await this.store.readGlobalConfig();
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localGlobalTargetKey(),
        config,
      )
    ) {
      return;
    }
    await this.pushGlobalConfigInternal(config);
  }

  private async handleWatchedProjectConfigChange(projectId: string): Promise<void> {
    const projectFile = assertInsideDirectoryBoundary(
      this.store.specovoHome,
      path.join(this.store.specovoHome, "projects", projectId, "project.jsonc"),
    );
    if (!fs.existsSync(projectFile)) {
      return;
    }
    const project = await this.store.readProjectConfig(projectId);
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localProjectTargetKey(projectId),
        project,
      )
    ) {
      return;
    }
    await this.pushProjectInternal(projectId, project);
  }

  private async handleWatchedTaskFileChange(
    projectId: string,
    slug: string,
    taskFilePath: string,
  ): Promise<void> {
    if (!fs.existsSync(taskFilePath)) {
      const remainingSlugs = await this.store.listTaskSlugs(projectId);
      await this.reconcileProjectTasksInternal(projectId, remainingSlugs);
      return;
    }
    const task = await this.store.readTaskState(projectId, slug);
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localTaskTargetKey(projectId, slug),
        task,
      )
    ) {
      return;
    }
    await this.pushSingleTaskInternal(projectId, slug, task);
  }

  // ---------------------------------------------------------------------------
  // Local Write + Hash Helpers
  // ---------------------------------------------------------------------------

  private async writeGlobalAndRecordLocalHash(
    config: BitableGlobalConfig,
  ): Promise<BitableGlobalConfig> {
    const key = BitableSyncEngine.localGlobalTargetKey();
    this.fingerprints.recordLocalStateHash(key, config);
    await this.store.writeGlobalConfig(config);
    const persisted = await this.store.readGlobalConfig();
    this.fingerprints.recordLocalStateHash(key, persisted);
    return persisted;
  }

  private async writeProjectAndRecordLocalHash(
    projectId: string,
    project: BitableProjectConfig,
  ): Promise<BitableProjectConfig> {
    const key = BitableSyncEngine.localProjectTargetKey(projectId);
    this.fingerprints.recordLocalStateHash(key, project);
    await this.store.writeProjectConfig(projectId, project);
    const persisted = await this.store.readProjectConfig(projectId);
    this.fingerprints.recordLocalStateHash(key, persisted);
    return persisted;
  }

  private async writeTaskAndRecordLocalHash(
    projectId: string,
    slug: string,
    task: BitableTaskState,
  ): Promise<BitableTaskState> {
    const key = BitableSyncEngine.localTaskTargetKey(projectId, slug);
    this.fingerprints.recordLocalStateHash(key, task);
    await this.store.writeTaskState(projectId, slug, task);
    const persisted = await this.store.readTaskState(projectId, slug);
    this.fingerprints.recordLocalStateHash(key, persisted);
    return persisted;
  }

  // ---------------------------------------------------------------------------
  // Outbound Sync Helpers (`.jsonc` -> Feishu Base)
  // ---------------------------------------------------------------------------

  private async createRecordTracked(
    appToken: string,
    tableId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    const inFlightKey = `${appToken}:${tableId}:${computeRecordFieldsHash(fields)}`;
    this.inFlightCreateHashes.add(inFlightKey);
    try {
      const created = await this.api.createRecord(appToken, tableId, fields);
      this.fingerprints.recordRemotePush(
        appToken,
        tableId,
        created.recordId,
        fields,
        created.revision,
      );
      return created;
    } finally {
      this.inFlightCreateHashes.delete(inFlightKey);
    }
  }

  private async updateRecordTracked(
    appToken: string,
    tableId: string,
    recordId: string,
    fields: BitableRecordFields,
  ): Promise<BitableRecord> {
    this.fingerprints.recordRemotePush(appToken, tableId, recordId, fields);
    const updated = await this.api.updateRecord(
      appToken,
      tableId,
      recordId,
      fields,
    );
    this.fingerprints.recordRemotePush(
      appToken,
      tableId,
      updated.recordId,
      fields,
      updated.revision,
    );
    return updated;
  }

  private async pushGlobalConfigInternal(
    preloaded?: BitableGlobalConfig,
  ): Promise<void> {
    let binding = this.provisioner.getGlobalBinding();
    if (!binding) {
      binding = await this.provisioner.ensureGlobalConfigBase();
      preloaded = undefined;
    }

    const config = preloaded ?? (await this.store.readGlobalConfig());
    if (!Value.Check(BitableGlobalConfigSchema, config)) {
      throw new Error(
        `Local config.jsonc failed typebox validation: ${formatTypeboxErrors(BitableGlobalConfigSchema, config)}`,
      );
    }

    const desiredRows = globalConfigToRows(config);
    await this.reconcileOrderedTableRows(
      binding.appToken,
      binding.globalAgentConfigTableId,
      desiredRows,
    );

    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localGlobalTargetKey(),
      config,
    );

    const adminsSig = [...config.globalAdmins].sort().join("\0");
    if (this.lastGlobalAdminsSignature !== adminsSig) {
      this.lastGlobalAdminsSignature = adminsSig;
      await this.provisioner.refreshGlobalBasePermissions();
    }

    const agentKeys = Object.keys(config.agents);
    const agentKeysSig = agentKeys.join("\0");
    if (this.lastPropagatedAgentKeysSignature !== agentKeysSig) {
      this.lastPropagatedAgentKeysSignature = agentKeysSig;
      await this.provisioner.propagateAgentPresetDropdowns(agentKeys);
    }
  }

  private async reconcileOrderedTableRows(
    appToken: string,
    tableId: string,
    desiredRows: readonly BitableRecordFields[],
  ): Promise<void> {
    const existingRecords = await this.api.listRecords(appToken, tableId);
    const sharedCount = Math.min(existingRecords.length, desiredRows.length);

    for (let idx = 0; idx < sharedCount; idx += 1) {
      const existing = existingRecords[idx]!;
      const desired = desiredRows[idx]!;
      if (
        computeRecordFieldsHash(existing.fields) !==
        computeRecordFieldsHash(desired)
      ) {
        await this.updateRecordTracked(
          appToken,
          tableId,
          existing.recordId,
          desired,
        );
      } else {
        this.fingerprints.recordRemotePush(
          appToken,
          tableId,
          existing.recordId,
          desired,
          existing.revision,
        );
      }
    }

    for (let idx = sharedCount; idx < desiredRows.length; idx += 1) {
      await this.createRecordTracked(appToken, tableId, desiredRows[idx]!);
    }

    for (let idx = existingRecords.length - 1; idx >= desiredRows.length; idx -= 1) {
      const extra = existingRecords[idx]!;
      this.fingerprints.clearRemoteRecord(appToken, tableId, extra.recordId);
      await this.api.deleteRecord(appToken, tableId, extra.recordId);
    }

    this.fingerprints.recordRemoteTableSnapshot(appToken, tableId, desiredRows);
  }

  private async pushProjectInternal(
    projectId: string,
    preloaded?: BitableProjectConfig,
  ): Promise<void> {
    let binding = this.provisioner.getProjectBinding(projectId);
    if (!binding) {
      binding = await this.provisioner.ensureProjectControlBase(projectId);
      preloaded = undefined;
    }

    const globalConfig = await this.store.readGlobalConfig();
    const project = preloaded ?? (await this.store.readProjectConfig(projectId));
    if (!Value.Check(BitableProjectConfigSchema, project)) {
      throw new Error(
        `Local projects/${projectId}/project.jsonc failed typebox validation: ${formatTypeboxErrors(BitableProjectConfigSchema, project)}`,
      );
    }
    const allowedAgents = new Set(Object.keys(globalConfig.agents));
    if (!allowedAgents.has(project.defaults.coder)) {
      throw new Error(
        `Project "${projectId}" defaults.coder references unknown preset "${project.defaults.coder}"`,
      );
    }
    if (!allowedAgents.has(project.defaults.reviewer)) {
      throw new Error(
        `Project "${projectId}" defaults.reviewer references unknown preset "${project.defaults.reviewer}"`,
      );
    }

    const desiredRow = projectConfigToRow(project);
    const existingRecords = await this.api.listRecords(
      binding.appToken,
      binding.projectConfigTableId,
    );

    if (existingRecords.length === 0) {
      const created = await this.createRecordTracked(
        binding.appToken,
        binding.projectConfigTableId,
        desiredRow,
      );
      this.projectConfigRecordIds.set(projectId, created.recordId);
    } else {
      const primary = existingRecords[0]!;
      this.projectConfigRecordIds.set(projectId, primary.recordId);
      if (
        computeRecordFieldsHash(primary.fields) !==
        computeRecordFieldsHash(desiredRow)
      ) {
        await this.updateRecordTracked(
          binding.appToken,
          binding.projectConfigTableId,
          primary.recordId,
          desiredRow,
        );
      } else {
        this.fingerprints.recordRemotePush(
          binding.appToken,
          binding.projectConfigTableId,
          primary.recordId,
          desiredRow,
          primary.revision,
        );
      }
      for (let idx = 1; idx < existingRecords.length; idx += 1) {
        const extra = existingRecords[idx]!;
        this.fingerprints.clearRemoteRecord(
          binding.appToken,
          binding.projectConfigTableId,
          extra.recordId,
        );
        await this.api.deleteRecord(
          binding.appToken,
          binding.projectConfigTableId,
          extra.recordId,
        );
      }
    }

    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localProjectTargetKey(projectId),
      project,
    );
  }

  private async reconcileProjectTasksInternal(
    projectId: string,
    slugs: readonly string[],
  ): Promise<void> {
    let binding = this.provisioner.getProjectBinding(projectId);
    if (!binding) {
      binding = await this.provisioner.ensureProjectControlBase(projectId);
    }

    const existingRecords = await this.api.listRecords(
      binding.appToken,
      binding.changesFlowTableId,
    );
    const existingBySlug = new Map<string, BitableRecord>();
    const duplicateOrOrphanIds: string[] = [];

    for (const rec of existingRecords) {
      const recSlug = readCellString(rec.fields[CHANGES_FLOW_FIELDS.changeSlug]);
      if (!recSlug || existingBySlug.has(recSlug)) {
        duplicateOrOrphanIds.push(rec.recordId);
      } else {
        existingBySlug.set(recSlug, rec);
      }
    }

    const activeSlugSet = new Set(slugs);
    for (const [recSlug, rec] of existingBySlug.entries()) {
      if (!activeSlugSet.has(recSlug)) {
        duplicateOrOrphanIds.push(rec.recordId);
        existingBySlug.delete(recSlug);
      }
    }

    for (const orphanId of duplicateOrOrphanIds) {
      this.fingerprints.clearRemoteRecord(
        binding.appToken,
        binding.changesFlowTableId,
        orphanId,
      );
      await this.api.deleteRecord(
        binding.appToken,
        binding.changesFlowTableId,
        orphanId,
      );
    }

    for (const slug of slugs) {
      const task = await this.store.readTaskState(projectId, slug);
      await this.pushTaskWithExistingMap(projectId, binding, task, existingBySlug);
    }
  }

  private async pushSingleTaskInternal(
    projectId: string,
    slug: string,
    preloaded?: BitableTaskState,
  ): Promise<void> {
    const task = preloaded ?? (await this.store.readTaskState(projectId, slug));
    await this.pushTaskRowDirect(projectId, task);
    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localTaskTargetKey(projectId, slug),
      task,
    );
  }

  private async pushTaskRowDirect(
    projectId: string,
    task: BitableTaskState,
  ): Promise<void> {
    const taskSlug = task.slug;
    if (!Value.Check(BitableTaskStateSchema, task)) {
      throw new Error(
        `Local tasks/${taskSlug}.jsonc failed typebox validation: ${formatTypeboxErrors(BitableTaskStateSchema, task)}`,
      );
    }
    let binding = this.provisioner.getProjectBinding(projectId);
    if (!binding) {
      binding = await this.provisioner.ensureProjectControlBase(projectId);
    }

    const existingRecords = await this.api.listRecords(
      binding.appToken,
      binding.changesFlowTableId,
    );
    const existingBySlug = new Map<string, BitableRecord>();
    for (const rec of existingRecords) {
      const recSlug = readCellString(rec.fields[CHANGES_FLOW_FIELDS.changeSlug]);
      if (recSlug && !existingBySlug.has(recSlug)) {
        existingBySlug.set(recSlug, rec);
      }
    }
    await this.pushTaskWithExistingMap(projectId, binding, task, existingBySlug);
  }

  private async pushTaskWithExistingMap(
    projectId: string,
    binding: ProjectBaseBinding,
    task: BitableTaskState,
    existingBySlug: ReadonlyMap<string, BitableRecord>,
  ): Promise<void> {
    const globalConfig = await this.store.readGlobalConfig();
    const allowedAgents = new Set(Object.keys(globalConfig.agents));
    if (task.coder !== undefined && !allowedAgents.has(task.coder)) {
      throw new Error(
        `Task "${task.slug}" coder override references unknown preset "${task.coder}"`,
      );
    }
    if (task.reviewer !== undefined && !allowedAgents.has(task.reviewer)) {
      throw new Error(
        `Task "${task.slug}" reviewer override references unknown preset "${task.reviewer}"`,
      );
    }

    const desiredRow = taskStateToRow(task);
    const mapKey = BitableSyncEngine.taskMapKey(projectId, task.slug);
    const existing = existingBySlug.get(task.slug);

    if (!existing) {
      const created = await this.createRecordTracked(
        binding.appToken,
        binding.changesFlowTableId,
        desiredRow,
      );
      this.taskRecordIds.set(mapKey, created.recordId);
    } else {
      this.taskRecordIds.set(mapKey, existing.recordId);
      if (
        computeRecordFieldsHash(existing.fields) !==
        computeRecordFieldsHash(desiredRow)
      ) {
        await this.updateRecordTracked(
          binding.appToken,
          binding.changesFlowTableId,
          existing.recordId,
          desiredRow,
        );
      } else {
        this.fingerprints.recordRemotePush(
          binding.appToken,
          binding.changesFlowTableId,
          existing.recordId,
          desiredRow,
          existing.revision,
        );
      }
    }

    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localTaskTargetKey(projectId, task.slug),
      task,
    );
  }

  // ---------------------------------------------------------------------------
  // Inbound Sync Handlers (Feishu Base -> Local `.jsonc`)
  // ---------------------------------------------------------------------------

  private async notify(notification: BitableNotification): Promise<void> {
    if (this.notifier) {
      await this.notifier(notification);
    }
  }

  private async handleGlobalConfigInbound(
    event: BitableInboundEvent,
    appToken: string,
    tableId: string,
  ): Promise<InboundEventResult> {
    const currentGlobal = await this.store.readGlobalConfig();

    // 1. Dual-Lock Layer 2: Verify `operatorId` is in `config.jsonc` `globalAdmins`
    const opCheck = verifyGlobalBaseOperator(event.operatorId, currentGlobal);
    if (!opCheck.allowed) {
      await this.reconcileOrderedTableRows(
        appToken,
        tableId,
        globalConfigToRows(currentGlobal),
      );
      await this.notify({
        recipientId: event.operatorId || "unknown",
        kind: "permission_denied",
        title: "Unauthorized Global Config Edit Reverted",
        message: opCheck.reason,
      });
      return {
        status: "rejected_permission",
        reason: opCheck.reason,
      };
    }

    // 2. Materialize effective table rows after applying `event` onto remote snapshot
    const effectiveRows = await this.materializeEffectiveTableRows(
      appToken,
      tableId,
      event,
    );

    if (this.fingerprints.isInboundTableEcho(appToken, tableId, effectiveRows)) {
      return {
        status: "suppressed_echo",
        reason: "Table snapshot matches last outbound push",
      };
    }

    // 3. Parse & validate rows (including pinned row 1 `orchestrator` guard + `typebox`)
    const parsed = rowsToGlobalConfig(effectiveRows, currentGlobal);
    if (!parsed.ok) {
      await this.reconcileOrderedTableRows(
        appToken,
        tableId,
        globalConfigToRows(currentGlobal),
      );
      if (parsed.kind === "pinned_row_violation") {
        await this.notify({
          recipientId: event.operatorId,
          kind: "pinned_row_protected",
          title: "Pinned Orchestrator Row Restored",
          message: parsed.error,
        });
        return {
          status: "rejected_pinned_row",
          reason: parsed.error,
        };
      }
      await this.notify({
        recipientId: event.operatorId,
        kind: "validation_error",
        title: "Invalid Global Agent Config Reverted",
        message: parsed.error,
      });
      return {
        status: "rejected_validation",
        reason: parsed.error,
      };
    }

    // 4. Verify referential integrity if any presets were removed
    if (parsed.removedPresets.length > 0) {
      const danglingRefError = await this.checkDanglingPresetReferences(
        new Set(Object.keys(parsed.config.agents)),
      );
      if (danglingRefError) {
        await this.reconcileOrderedTableRows(
          appToken,
          tableId,
          globalConfigToRows(currentGlobal),
        );
        await this.notify({
          recipientId: event.operatorId,
          kind: "validation_error",
          title: "Cannot Delete Referenced Agent Preset",
          message: danglingRefError,
        });
        return {
          status: "rejected_validation",
          reason: danglingRefError,
        };
      }
    }

    // 5. Persist atomically to `config.jsonc` with inbound->outbound hash pre-recording
    const persistedGlobal = await this.writeGlobalAndRecordLocalHash(
      parsed.config,
    );

    const canonicalRows = globalConfigToRows(persistedGlobal);
    if (computeTableRowsHash(effectiveRows) !== computeTableRowsHash(canonicalRows)) {
      await this.reconcileOrderedTableRows(appToken, tableId, canonicalRows);
    } else {
      const liveRecords = await this.api.listRecords(appToken, tableId);
      for (let idx = 0; idx < liveRecords.length && idx < canonicalRows.length; idx += 1) {
        this.fingerprints.recordRemotePush(
          appToken,
          tableId,
          liveRecords[idx]!.recordId,
          canonicalRows[idx]!,
          liveRecords[idx]!.revision,
        );
      }
      this.fingerprints.recordRemoteTableSnapshot(appToken, tableId, canonicalRows);
    }

    // 6. Refresh `Coder` and `Reviewer` dropdown options across every project Base
    const nextAgentKeys = Object.keys(persistedGlobal.agents);
    const nextAgentSig = nextAgentKeys.join("\0");
    if (this.lastPropagatedAgentKeysSignature !== nextAgentSig) {
      this.lastPropagatedAgentKeysSignature = nextAgentSig;
      await this.provisioner.propagateAgentPresetDropdowns(nextAgentKeys);
    }

    await this.callbacks.onGlobalConfigUpdated?.(persistedGlobal);
    return { status: "applied" };
  }

  private async handleProjectConfigInbound(
    event: BitableInboundEvent,
    binding: ProjectBaseBinding,
  ): Promise<InboundEventResult> {
    const currentProject = await this.store.readProjectConfig(binding.projectId);

    // 1. Dual-Lock Layer 2: Only Project Maintainers may edit `Project Config Table`
    const opCheck = verifyProjectConfigOperator(event.operatorId, currentProject);
    if (!opCheck.allowed) {
      await this.pushProjectInternal(binding.projectId, currentProject);
      await this.notify({
        recipientId: event.operatorId || "unknown",
        kind: "permission_denied",
        projectId: binding.projectId,
        title: "Unauthorized Project Config Edit Reverted",
        message: opCheck.reason,
      });
      return {
        status: "rejected_permission",
        reason: opCheck.reason,
      };
    }

    if (event.action === "record_created" || event.action === "record_deleted") {
      const reason = `${PROJECT_CONFIG_TABLE_NAME} has a fixed 1:1 row for project "${binding.projectId}"; row creation and deletion are prohibited`;
      await this.pushProjectInternal(binding.projectId, currentProject);
      await this.notify({
        recipientId: event.operatorId,
        kind: "validation_error",
        projectId: binding.projectId,
        title: "Project Config Row Restored",
        message: reason,
      });
      return {
        status: "rejected_validation",
        reason,
      };
    }

    const effectiveFields = await this.resolveSingleRecordIncomingFields(
      binding.appToken,
      binding.projectConfigTableId,
      event,
      projectConfigToRow(currentProject),
    );

    const globalConfig = await this.store.readGlobalConfig();
    const allowedAgentKeys = new Set(Object.keys(globalConfig.agents));
    const applied = applyRowToProjectConfig(
      effectiveFields,
      currentProject,
      allowedAgentKeys,
    );

    if (!applied.ok) {
      await this.pushProjectInternal(binding.projectId, currentProject);
      await this.notify({
        recipientId: event.operatorId,
        kind: "validation_error",
        projectId: binding.projectId,
        title: "Invalid Project Config Value Reverted",
        message: applied.error,
      });
      return {
        status: "rejected_validation",
        reason: applied.error,
      };
    }

    const persistedProject = await this.writeProjectAndRecordLocalHash(
      binding.projectId,
      applied.project,
    );
    await this.pushProjectInternal(binding.projectId, persistedProject);

    await this.callbacks.onProjectConfigUpdated?.(
      binding.projectId,
      persistedProject,
    );
    return { status: "applied" };
  }

  private async handleChangesFlowInbound(
    event: BitableInboundEvent,
    binding: ProjectBaseBinding,
  ): Promise<InboundEventResult> {
    const project = await this.store.readProjectConfig(binding.projectId);
    const taskSlugs = await this.store.listTaskSlugs(binding.projectId);

    if (event.action === "record_created" || event.action === "record_deleted") {
      const baseOpCheck = verifyChangesFlowOperator({
        operatorId: event.operatorId,
        projectConfig: project,
      });
      await this.reconcileProjectTasksInternal(binding.projectId, taskSlugs);
      if (!baseOpCheck.allowed || baseOpCheck.role !== "maintainer") {
        const reason = baseOpCheck.allowed
          ? `Project Member "${event.operatorId}" cannot add or delete rows in ${CHANGES_FLOW_TABLE_NAME}`
          : baseOpCheck.reason;
        await this.notify({
          recipientId: event.operatorId || "unknown",
          kind: "permission_denied",
          projectId: binding.projectId,
          title: "Unauthorized Changes Flow Mutation Reverted",
          message: reason,
        });
        return {
          status: "rejected_permission",
          reason,
        };
      }

      const reason = `Rows in ${CHANGES_FLOW_TABLE_NAME} are managed 1:1 from @Bot task threads and cannot be manually created or deleted`;
      await this.notify({
        recipientId: event.operatorId,
        kind: "validation_error",
        projectId: binding.projectId,
        title: "Changes Flow Table Restored",
        message: reason,
      });
      return {
        status: "rejected_validation",
        reason,
      };
    }

    const currentTask = await this.locateTargetTaskForInboundEvent(
      binding,
      taskSlugs,
      event,
    );
    if (!currentTask) {
      await this.reconcileProjectTasksInternal(binding.projectId, taskSlugs);
      const reason = `Unknown task record "${event.recordId ?? ""}" in ${CHANGES_FLOW_TABLE_NAME}`;
      return {
        status: "rejected_validation",
        reason,
      };
    }

    const canonicalRow = taskStateToRow(currentTask);
    const effectiveFields = await this.resolveSingleRecordIncomingFields(
      binding.appToken,
      binding.changesFlowTableId,
      event,
      canonicalRow,
    );
    const changedFields = diffChangedFieldNames(canonicalRow, effectiveFields);

    // 1. Dual-Lock Layer 2: Verify `operatorId`, own-row match, and allowed columns
    const opCheck = verifyChangesFlowOperator({
      operatorId: event.operatorId,
      projectConfig: project,
      task: currentTask,
      changedFields,
    });
    if (!opCheck.allowed) {
      await this.pushTaskRowDirect(binding.projectId, currentTask);
      await this.notify({
        recipientId: event.operatorId || "unknown",
        kind: "permission_denied",
        projectId: binding.projectId,
        taskSlug: currentTask.slug,
        title: "Unauthorized Task Edit Reverted",
        message: opCheck.reason,
      });
      return {
        status: "rejected_permission",
        reason: opCheck.reason,
      };
    }

    if (changedFields.length === 0) {
      return { status: "suppressed_echo", reason: "No effective field changes" };
    }

    const globalConfig = await this.store.readGlobalConfig();
    const allowedAgentKeys = new Set(Object.keys(globalConfig.agents));

    // 2. Evaluate row edit (display-column lock, anti-rubber-stamp `🟡`/`🔴` guard, `typebox`)
    const evaluation = evaluateChangesFlowRowEdit({
      incomingFields: effectiveFields,
      currentTask,
      operatorId: event.operatorId,
      operatorRole: opCheck.role === "maintainer" ? "maintainer" : "member",
      allowedAgentKeys,
    });

    if (!evaluation.ok) {
      await this.pushTaskRowDirect(binding.projectId, currentTask);

      if (evaluation.kind === "permission_denied") {
        await this.notify({
          recipientId: event.operatorId,
          kind: "permission_denied",
          projectId: binding.projectId,
          taskSlug: currentTask.slug,
          title: "Unauthorized Task Edit Reverted",
          message: evaluation.error,
        });
        return {
          status: "rejected_permission",
          reason: evaluation.error,
        };
      }

      if (evaluation.kind === "anti_rubber_stamp_blocked") {
        const tierLabel = evaluation.riskTier
          ? RISK_TIER_LABELS[evaluation.riskTier]
          : "🟡 Decision / Risk Confirmation Required";
        const bulletList = (evaluation.unconfirmedChecklistItems ?? [])
          .map((item, idx) => `${idx + 1}. ${item}`)
          .join("\n");
        await this.notify({
          recipientId: event.operatorId,
          kind: "anti_rubber_stamp_prompt",
          projectId: binding.projectId,
          taskSlug: currentTask.slug,
          title: `Confirmation Required Before Approving (${tierLabel})`,
          message: `Approval for "${currentTask.slug}" was reverted to Pending because "${CHANGES_FLOW_FIELDS.approvalRemark}" was empty. Please either tick all checker items on your DM approval card or enter an explicit confirmation remark in ${CHANGES_FLOW_TABLE_NAME}:\n${bulletList}`,
          unconfirmedChecklistItems: evaluation.unconfirmedChecklistItems,
        });
        return {
          status: "rejected_anti_rubber_stamp",
          reason: evaluation.error,
        };
      }

      await this.notify({
        recipientId: event.operatorId,
        kind: "validation_error",
        projectId: binding.projectId,
        taskSlug: currentTask.slug,
        title: "Invalid Task Control Edit Reverted",
        message: evaluation.error,
      });
      return {
        status: "rejected_validation",
        reason: evaluation.error,
      };
    }

    // 3. Handle `Maintainer`-only `One-Click Revert` paired `git revert` hook
    let finalTask = evaluation.nextTask;
    if (evaluation.triggerPairedRevert) {
      if (!this.callbacks.onPairedRevertRequested) {
        const reason = `Paired git revert handler is not registered for project "${binding.projectId}"`;
        await this.pushTaskRowDirect(binding.projectId, currentTask);
        await this.notify({
          recipientId: event.operatorId,
          kind: "revert_conflict",
          projectId: binding.projectId,
          taskSlug: currentTask.slug,
          title: "Paired Git Revert Unavailable",
          message: reason,
        });
        return {
          status: "rejected_revert_failed",
          reason,
        };
      }

      const revertResult = await this.callbacks.onPairedRevertRequested({
        projectId: binding.projectId,
        taskSlug: currentTask.slug,
        operatorId: event.operatorId,
        specCommitSha: currentTask.specCommitSha!,
        ...(currentTask.codeCommitSha ? { codeCommitSha: currentTask.codeCommitSha } : {}),
      });

      if (!revertResult.ok) {
        await this.pushTaskRowDirect(binding.projectId, currentTask);
        await this.notify({
          recipientId: event.operatorId,
          kind: "revert_conflict",
          projectId: binding.projectId,
          taskSlug: currentTask.slug,
          title: "Paired Git Revert Aborted Safely",
          message: revertResult.reason,
        });
        return {
          status: "rejected_revert_failed",
          reason: revertResult.reason,
        };
      }

      finalTask = {
        ...finalTask,
        stage: "reverted",
        ...(revertResult.revertSpecCommitSha
          ? { revertSpecCommitSha: revertResult.revertSpecCommitSha }
          : {}),
        ...(revertResult.revertCodeCommitSha
          ? { revertCodeCommitSha: revertResult.revertCodeCommitSha }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      await this.notify({
        recipientId: event.operatorId,
        kind: "revert_completed",
        projectId: binding.projectId,
        taskSlug: currentTask.slug,
        title: "Paired Git Revert Completed",
        message: `Task "${currentTask.slug}" was cleanly reverted across both Spec and Target Code base branches.`,
      });
    }

    // 4. Persist updated task `.jsonc` atomically and sync canonical row back to Base
    const persistedTask = await this.writeTaskAndRecordLocalHash(
      binding.projectId,
      finalTask.slug,
      finalTask,
    );
    await this.pushTaskRowDirect(binding.projectId, persistedTask);

    // 5. Invoke registered lifecycle hooks (locking sibling Maintainer DM cards, etc.)
    if (evaluation.approvalDecision) {
      await this.callbacks.onApprovalDecision?.({
        source: "bitable",
        projectId: binding.projectId,
        taskSlug: persistedTask.slug,
        gate: evaluation.approvalDecision.gate,
        operatorId: event.operatorId,
        decision: evaluation.approvalDecision.decision,
        remark: evaluation.approvalDecision.remark,
        riskTier: evaluation.approvalDecision.riskTier,
        checkedDecisions: evaluation.approvalDecision.checkedDecisions,
      });
    }

    if (evaluation.lifecycleAction) {
      await this.callbacks.onTaskLifecycleAction?.({
        source: "bitable",
        projectId: binding.projectId,
        taskSlug: persistedTask.slug,
        operatorId: event.operatorId,
        action: evaluation.lifecycleAction,
      });
    }

    return { status: "applied" };
  }

  private async materializeEffectiveTableRows(
    appToken: string,
    tableId: string,
    event: BitableInboundEvent,
  ): Promise<BitableRecordFields[]> {
    const liveRecords = await this.api.listRecords(appToken, tableId);
    const cloned = liveRecords.map((rec) => ({
      recordId: rec.recordId,
      fields: { ...rec.fields },
    }));

    if (event.action === "record_deleted" && event.recordId) {
      return cloned
        .filter((rec) => rec.recordId !== event.recordId)
        .map((rec) => rec.fields);
    }

    if (event.action === "record_edited" && event.recordId && event.fields) {
      const target = cloned.find((rec) => rec.recordId === event.recordId);
      if (target) {
        target.fields = { ...target.fields, ...event.fields };
      }
      return cloned.map((rec) => rec.fields);
    }

    if (event.action === "record_created" && event.fields) {
      const alreadyPresent =
        event.recordId !== undefined &&
        cloned.some((rec) => rec.recordId === event.recordId);
      if (!alreadyPresent) {
        cloned.push({
          recordId: event.recordId ?? "synthetic_created",
          fields: { ...event.fields },
        });
      }
    }

    return cloned.map((rec) => rec.fields);
  }

  private async resolveSingleRecordIncomingFields(
    appToken: string,
    tableId: string,
    event: BitableInboundEvent,
    fallbackCanonical: BitableRecordFields,
  ): Promise<BitableRecordFields> {
    let baseFields = fallbackCanonical;
    if (event.recordId) {
      const liveRecords = await this.api.listRecords(appToken, tableId);
      const found = liveRecords.find((rec) => rec.recordId === event.recordId);
      if (found) {
        baseFields = { ...fallbackCanonical, ...found.fields };
      }
    }
    return event.fields ? { ...baseFields, ...event.fields } : baseFields;
  }

  private async locateTargetTaskForInboundEvent(
    binding: ProjectBaseBinding,
    taskSlugs: readonly string[],
    event: BitableInboundEvent,
  ): Promise<BitableTaskState | null> {
    if (event.recordId) {
      for (const slug of taskSlugs) {
        const mappedId = this.taskRecordIds.get(
          BitableSyncEngine.taskMapKey(binding.projectId, slug),
        );
        if (mappedId === event.recordId) {
          return this.store.readTaskState(binding.projectId, slug);
        }
      }
      if (event.beforeFields) {
        const beforeSlug = readCellString(
          event.beforeFields[CHANGES_FLOW_FIELDS.changeSlug],
        );
        if (beforeSlug && taskSlugs.includes(beforeSlug)) {
          return this.store.readTaskState(binding.projectId, beforeSlug);
        }
      }
      const liveRecords = await this.api.listRecords(
        binding.appToken,
        binding.changesFlowTableId,
      );
      const rec = liveRecords.find((item) => item.recordId === event.recordId);
      if (rec) {
        const recSlug = readCellString(
          rec.fields[CHANGES_FLOW_FIELDS.changeSlug],
        );
        if (recSlug && taskSlugs.includes(recSlug)) {
          return this.store.readTaskState(binding.projectId, recSlug);
        }
      }
    }

    if (event.fields) {
      const incomingSlug = readCellString(
        event.fields[CHANGES_FLOW_FIELDS.changeSlug],
      );
      if (incomingSlug && taskSlugs.includes(incomingSlug)) {
        return this.store.readTaskState(binding.projectId, incomingSlug);
      }
    }

    return null;
  }

  private async checkDanglingPresetReferences(
    nextAllowedAgents: ReadonlySet<string>,
  ): Promise<string | null> {
    const projectIds = await this.store.listProjectIds();
    for (const projectId of projectIds) {
      const project = await this.store.readProjectConfig(projectId);
      if (!nextAllowedAgents.has(project.defaults.coder)) {
        return `Preset "${project.defaults.coder}" is still referenced by projects/${projectId}/project.jsonc defaults.coder`;
      }
      if (!nextAllowedAgents.has(project.defaults.reviewer)) {
        return `Preset "${project.defaults.reviewer}" is still referenced by projects/${projectId}/project.jsonc defaults.reviewer`;
      }
      const taskSlugs = await this.store.listTaskSlugs(projectId);
      for (const slug of taskSlugs) {
        const task = await this.store.readTaskState(projectId, slug);
        if (task.coder && !nextAllowedAgents.has(task.coder)) {
          return `Preset "${task.coder}" is still referenced by projects/${projectId}/tasks/${slug}.jsonc coder`;
        }
        if (task.reviewer && !nextAllowedAgents.has(task.reviewer)) {
          return `Preset "${task.reviewer}" is still referenced by projects/${projectId}/tasks/${slug}.jsonc reviewer`;
        }
      }
    }
    return null;
  }
}

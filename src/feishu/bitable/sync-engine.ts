import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";
import {
  assertGlobalBaselineConfig,
  resolveEffectiveConfigFromLayers,
  type SpecovoStore,
} from "../../storage/index.js";
import {
  SyncFingerprintRegistry,
  computeRecordFieldsHash,
  computeTableRowsHash,
} from "./fingerprint.js";
import {
  BitableConfigSchema,
  BitableFeishuConfigSchema,
  BitableProjectConfigSchema,
  BitableTaskStateSchema,
  CHANGES_FLOW_FIELDS,
  CHANGES_FLOW_TABLE_NAME,
  RISK_TIER_LABELS,
  configToRoleRows,
  diffChangedFieldNames,
  evaluateChangesFlowRowEdit,
  formatTypeboxErrors,
  readCellString,
  resolveActiveGateKey,
  roleRowsToConfig,
  taskStateToRow,
} from "./mappers.js";
import {
  verifyChangesFlowOperator,
  verifyGlobalBaseOperator,
  verifyProjectConfigOperator,
} from "./permissions.js";
import { BitableProvisioner } from "./provisioner.js";
import { normalizeBitableStore } from "./store-adapter.js";
import {
  BitableFieldType,
  type BitableApiClient,
  type BitableConfig,
  type BitableFeishuConfig,
  type BitableFieldSchema,
  type BitableGateKey,
  type BitableInboundEvent,
  type BitableInboundEventAction,
  type BitableNotification,
  type BitableNotifier,
  type BitableProjectConfig,
  type BitableRecord,
  type BitableRecordFields,
  type BitableRiskTier,
  type BitableStateStore,
  type BitableSyncCallbacks,
  type BitableTaskState,
  type DmCardApprovalSyncInput,
  type DriveBitableRecordChangedEvent,
  type InboundEventResult,
  type ProjectBaseBinding,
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
    base === "auth.json" ||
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

function computeRolesSignature(roles: {
  readonly maintainers: readonly string[];
  readonly members: readonly string[];
}): string {
  const maint = [...new Set(roles.maintainers.map((id) => id.trim()))].sort().join(",");
  const mem = [...new Set(roles.members.map((id) => id.trim()))].sort().join(",");
  return `${maint}|${mem}`;
}

/**
 * Deterministic TypeScript bidirectional `.jsonc` <-> Feishu Base synchronization engine
 * with zero LLM involvement:
 * - Startup reconciliation & debounced `fs.watch` across `feishu.jsonc`, `config.jsonc`,
 *   `projects/<id>/config.jsonc`, `projects/<id>/project.jsonc`, and `projects/<id>/state/*.jsonc`
 *   (keeping `.env` and `auth.json` completely invisible to Feishu)
 * - Symmetric 4-pinned-row role config sync (`orchestrator`, `subagent`, `coder`, `reviewer`)
 *   for both `SpecOvO Global Config` and per-project `Project Config Table` (blank cells inherit global)
 * - Compact per-task `Coder` / `Reviewer` override sync (`Changes Flow Table` <-> `state/<slug>.jsonc`)
 * - Dual-Lock Layer-2 backend TypeScript operator ID verification + immediate unauthorized cell reversion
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
  private readonly projectConfigRecordIds = new Map<string, Set<string>>();
  private readonly inFlightCreateHashes = new Set<string>();

  private lastGlobalAdminsSignature = "";
  private readonly lastProjectRolesSignatures = new Map<string, string>();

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

  private static localFeishuTargetKey(): string {
    return "global:feishu";
  }

  private static localGlobalTargetKey(): string {
    return "global:config";
  }

  private static localProjectOverrideTargetKey(projectId: string): string {
    return `project:${projectId}:override-config`;
  }

  private static localProjectBindingTargetKey(projectId: string): string {
    return `project:${projectId}:binding`;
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

      const feishuConfig = await this.store.readFeishuConfig();
      this.fingerprints.recordLocalStateHash(
        BitableSyncEngine.localFeishuTargetKey(),
        feishuConfig,
      );
      this.lastGlobalAdminsSignature = [...new Set(feishuConfig.globalAdmins.map((a) => a.trim()))]
        .sort()
        .join("\0");

      await this.pushGlobalConfigInternal();

      const projectIds = await this.store.listProjectIds();
      for (const projectId of projectIds) {
        const projectBindingCfg = await this.store.readProjectConfig(projectId);
        this.fingerprints.recordLocalStateHash(
          BitableSyncEngine.localProjectBindingTargetKey(projectId),
          projectBindingCfg,
        );
        this.lastProjectRolesSignatures.set(
          projectId,
          computeRolesSignature(projectBindingCfg),
        );

        await this.pushProjectOverrideConfigInternal(projectId);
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
      await this.pushProjectOverrideConfigInternal(projectId);
    });
  }

  public async syncTaskOutbound(projectId: string, slug: string): Promise<void> {
    await this.enqueue(async () => {
      await this.pushSingleTaskInternal(projectId, slug);
    });
  }

  /**
   * Refreshes Dual-Lock Layer-1 Feishu Base permissions when Feishu group role events fire.
   * Mutates ONLY `projects/<id>/project.jsonc`, leaving `projects/<id>/config.jsonc` untouched.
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
      const updatedProject = await this.store.readProjectConfig(projectId);
      this.fingerprints.recordLocalStateHash(
        BitableSyncEngine.localProjectBindingTargetKey(projectId),
        updatedProject,
      );
      this.lastProjectRolesSignatures.set(
        projectId,
        computeRolesSignature(updatedProject),
      );
    });
  }

  /**
   * Bidirectional DM-card -> `Changes Flow Table` approval sync:
   * Validates `Maintainer` authority and tier-specific anti-rubber-stamp prerequisites,
   * persists the decision atomically to `state/<slug>.jsonc`, and updates `Changes Flow Table`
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
    if (this.projectConfigRecordIds.get(projectBinding.projectId)?.has(recordId)) {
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
    if (rawValue === undefined || rawValue === "" || rawValue === "null") {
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
   * Translates Feishu `SingleSelect` / `MultiSelect` option IDs (`"opt..."`) emitted inside
   * `drive.file.bitable_record_changed_v1` `action_list[].after_value` payloads back into
   * canonical option display names using the live table field schema.
   */
  private static resolveDriveSelectOptionValue(
    field: BitableFieldSchema,
    decoded: unknown,
  ): unknown {
    if (decoded === null || decoded === undefined || decoded === "") {
      return "";
    }
    if (
      field.type !== BitableFieldType.SingleSelect &&
      field.type !== BitableFieldType.MultiSelect
    ) {
      return decoded;
    }
    const optionIdToName = new Map<string, string>();
    for (const opt of field.options ?? []) {
      if (opt.id) {
        optionIdToName.set(opt.id, opt.name);
      }
    }
    if (typeof decoded === "string") {
      return optionIdToName.get(decoded) ?? decoded;
    }
    if (Array.isArray(decoded)) {
      return decoded.map((entry) =>
        typeof entry === "string" ? (optionIdToName.get(entry) ?? entry) : entry,
      );
    }
    return decoded;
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
        const fieldByIdOrName = new Map<string, BitableFieldSchema>();
        for (const f of schemaFields) {
          if (f.fieldId) {
            fieldByIdOrName.set(f.fieldId, f);
          }
          fieldByIdOrName.set(f.fieldName, f);
        }
        for (const afterEntry of item.after_value) {
          const schemaField = fieldByIdOrName.get(afterEntry.field_id);
          if (schemaField) {
            const decoded = BitableSyncEngine.decodeDriveFieldValue(
              afterEntry.field_value,
            );
            mergedFields[schemaField.fieldName] =
              BitableSyncEngine.resolveDriveSelectOptionValue(
                schemaField,
                decoded,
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
  // Debounced `fs.watch` Lifecycle (`.env` & `auth.json` strictly ignored)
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
      if (name === "feishu.jsonc") {
        this.scheduleDebouncedFileSync(path.join(homeDir, "feishu.jsonc"), () =>
          this.handleWatchedFeishuConfigChange(),
        );
      } else if (name === "config.jsonc") {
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
        const projectFile = path.join(projectDir, "project.jsonc");
        if (fs.existsSync(projectFile)) {
          this.scheduleDebouncedFileSync(projectFile, () =>
            this.handleWatchedProjectBindingChange(projectId),
          );
        }
        const overrideFile = path.join(projectDir, "config.jsonc");
        if (fs.existsSync(overrideFile)) {
          this.scheduleDebouncedFileSync(overrideFile, () =>
            this.handleWatchedProjectOverrideConfigChange(projectId),
          );
        }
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
      if (name === "config.jsonc") {
        this.scheduleDebouncedFileSync(
          path.join(projectDir, "config.jsonc"),
          () => this.handleWatchedProjectOverrideConfigChange(projectId),
        );
      } else if (name === "project.jsonc") {
        this.scheduleDebouncedFileSync(
          path.join(projectDir, "project.jsonc"),
          () => this.handleWatchedProjectBindingChange(projectId),
        );
      } else if (name === "state") {
        this.attachProjectTasksWatcher(homeDir, projectId, projectDir, true);
      }
    });

    this.attachProjectTasksWatcher(homeDir, projectId, projectDir, false);
  }

  private attachProjectTasksWatcher(
    homeDir: string,
    projectId: string,
    projectDir: string,
    scheduleExisting: boolean,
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

    const hadWatcher = this.watchers.has(path.resolve(stateDir));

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

    if (scheduleExisting && !hadWatcher) {
      for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
        if (!entry.isFile() || isTemporaryOrHiddenFilename(entry.name) || !entry.name.endsWith(".jsonc")) {
          continue;
        }
        const slug = entry.name.slice(0, -".jsonc".length);
        if (!SAFE_SEGMENT_REGEX.test(slug)) {
          continue;
        }
        const taskFilePath = assertInsideDirectoryBoundary(
          stateDir,
          path.join(stateDir, entry.name),
        );
        this.scheduleDebouncedFileSync(taskFilePath, () =>
          this.handleWatchedTaskFileChange(projectId, slug, taskFilePath),
        );
      }
    }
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

  private async handleWatchedFeishuConfigChange(): Promise<void> {
    const feishuPath = assertInsideDirectoryBoundary(
      this.store.specovoHome,
      path.join(this.store.specovoHome, "feishu.jsonc"),
    );
    if (!fs.existsSync(feishuPath)) {
      return;
    }
    const feishuConfig: BitableFeishuConfig = await this.store.readFeishuConfig();
    if (!Value.Check(BitableFeishuConfigSchema, feishuConfig)) {
      throw new Error(
        `Local feishu.jsonc failed typebox validation: ${formatTypeboxErrors(BitableFeishuConfigSchema, feishuConfig)}`,
      );
    }
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localFeishuTargetKey(),
        feishuConfig,
      )
    ) {
      return;
    }
    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localFeishuTargetKey(),
      feishuConfig,
    );

    const adminsSig = [...new Set(feishuConfig.globalAdmins.map((a) => a.trim()))]
      .sort()
      .join("\0");
    if (this.lastGlobalAdminsSignature !== adminsSig) {
      this.lastGlobalAdminsSignature = adminsSig;
      await this.provisioner.refreshGlobalBasePermissions();
    }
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

  private async handleWatchedProjectOverrideConfigChange(projectId: string): Promise<void> {
    const projectFile = assertInsideDirectoryBoundary(
      this.store.specovoHome,
      path.join(this.store.specovoHome, "projects", projectId, "project.jsonc"),
    );
    if (!fs.existsSync(projectFile)) {
      return;
    }
    const overrideConfig = await this.store.readProjectOverrideConfig(projectId);
    const hashTarget = overrideConfig ?? null;
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localProjectOverrideTargetKey(projectId),
        hashTarget,
      )
    ) {
      return;
    }
    await this.pushProjectOverrideConfigInternal(projectId, overrideConfig);
  }

  private async handleWatchedProjectBindingChange(projectId: string): Promise<void> {
    const projectFile = assertInsideDirectoryBoundary(
      this.store.specovoHome,
      path.join(this.store.specovoHome, "projects", projectId, "project.jsonc"),
    );
    if (!fs.existsSync(projectFile)) {
      return;
    }
    const project: BitableProjectConfig = await this.store.readProjectConfig(projectId);
    if (!Value.Check(BitableProjectConfigSchema, project)) {
      throw new Error(
        `Local projects/${projectId}/project.jsonc failed typebox validation: ${formatTypeboxErrors(BitableProjectConfigSchema, project)}`,
      );
    }
    if (
      this.fingerprints.matchesLocalStateHash(
        BitableSyncEngine.localProjectBindingTargetKey(projectId),
        project,
      )
    ) {
      return;
    }
    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localProjectBindingTargetKey(projectId),
      project,
    );

    const existingBinding = this.provisioner.getProjectBinding(projectId);
    const nextRolesSig = computeRolesSignature(project);

    if (!existingBinding) {
      await this.provisioner.ensureProjectControlBase(projectId);
      const persistedAfterEnsure = await this.store.readProjectConfig(projectId);
      this.fingerprints.recordLocalStateHash(
        BitableSyncEngine.localProjectBindingTargetKey(projectId),
        persistedAfterEnsure,
      );
      this.lastProjectRolesSignatures.set(projectId, nextRolesSig);
      await this.pushProjectOverrideConfigInternal(projectId);
      const taskSlugs = await this.store.listTaskSlugs(projectId);
      await this.reconcileProjectTasksInternal(projectId, taskSlugs);
      return;
    }

    if (this.lastProjectRolesSignatures.get(projectId) !== nextRolesSig) {
      this.lastProjectRolesSignatures.set(projectId, nextRolesSig);
      await this.provisioner.refreshProjectPermissionsOnRoleChange(projectId);
    }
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
    config: BitableConfig,
  ): Promise<BitableConfig> {
    const key = BitableSyncEngine.localGlobalTargetKey();
    this.fingerprints.recordLocalStateHash(key, config);
    await this.store.writeGlobalConfig(config);
    const persisted = await this.store.readGlobalConfig();
    this.fingerprints.recordLocalStateHash(key, persisted);
    return persisted;
  }

  private async writeProjectOverrideAndRecordLocalHash(
    projectId: string,
    config: BitableConfig,
  ): Promise<BitableConfig> {
    const key = BitableSyncEngine.localProjectOverrideTargetKey(projectId);
    this.fingerprints.recordLocalStateHash(key, config);
    await this.store.writeProjectOverrideConfig(projectId, config);
    const persisted = await this.store.readProjectOverrideConfig(projectId);
    const resolved = persisted ?? config;
    this.fingerprints.recordLocalStateHash(key, persisted ?? null);
    return resolved;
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
    preloaded?: BitableConfig,
  ): Promise<void> {
    let binding = this.provisioner.getGlobalBinding();
    if (!binding) {
      binding = await this.provisioner.ensureGlobalConfigBase();
      const feishuConfig = await this.store.readFeishuConfig();
      this.fingerprints.recordLocalStateHash(
        BitableSyncEngine.localFeishuTargetKey(),
        feishuConfig,
      );
      this.lastGlobalAdminsSignature = [...new Set(feishuConfig.globalAdmins.map((a) => a.trim()))]
        .sort()
        .join("\0");
    }

    const config = preloaded ?? (await this.store.readGlobalConfig());
    if (!Value.Check(BitableConfigSchema, config)) {
      throw new Error(
        `Local config.jsonc failed typebox validation: ${formatTypeboxErrors(BitableConfigSchema, config)}`,
      );
    }
    assertGlobalBaselineConfig(config);

    await this.provisioner.refreshConfigModelOptions(
      binding.appToken,
      binding.globalAgentConfigTableId,
      [config],
    );

    const desiredRows = configToRoleRows(config);
    await this.reconcileOrderedTableRows(
      binding.appToken,
      binding.globalAgentConfigTableId,
      desiredRows,
    );

    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localGlobalTargetKey(),
      config,
    );
  }

  private async reconcileOrderedTableRows(
    appToken: string,
    tableId: string,
    desiredRows: readonly BitableRecordFields[],
  ): Promise<string[]> {
    const existingRecords = await this.api.listRecords(appToken, tableId);
    const sharedCount = Math.min(existingRecords.length, desiredRows.length);
    const activeRecordIds: string[] = [];

    for (let idx = 0; idx < sharedCount; idx += 1) {
      const existing = existingRecords[idx]!;
      const desired = desiredRows[idx]!;
      if (
        computeRecordFieldsHash(existing.fields) !==
        computeRecordFieldsHash(desired)
      ) {
        const updated = await this.updateRecordTracked(
          appToken,
          tableId,
          existing.recordId,
          desired,
        );
        activeRecordIds.push(updated.recordId);
      } else {
        this.fingerprints.recordRemotePush(
          appToken,
          tableId,
          existing.recordId,
          desired,
          existing.revision,
        );
        activeRecordIds.push(existing.recordId);
      }
    }

    for (let idx = sharedCount; idx < desiredRows.length; idx += 1) {
      const created = await this.createRecordTracked(
        appToken,
        tableId,
        desiredRows[idx]!,
      );
      activeRecordIds.push(created.recordId);
    }

    for (let idx = existingRecords.length - 1; idx >= desiredRows.length; idx -= 1) {
      const extra = existingRecords[idx]!;
      this.fingerprints.clearRemoteRecord(appToken, tableId, extra.recordId);
      await this.api.deleteRecord(appToken, tableId, extra.recordId);
    }

    this.fingerprints.recordRemoteTableSnapshot(appToken, tableId, desiredRows);
    return activeRecordIds;
  }

  private async pushProjectOverrideConfigInternal(
    projectId: string,
    preloaded?: BitableConfig | null,
  ): Promise<void> {
    let binding = this.provisioner.getProjectBinding(projectId);
    if (!binding) {
      binding = await this.provisioner.ensureProjectControlBase(projectId);
      const persistedBinding = await this.store.readProjectConfig(projectId);
      this.fingerprints.recordLocalStateHash(
        BitableSyncEngine.localProjectBindingTargetKey(projectId),
        persistedBinding,
      );
      this.lastProjectRolesSignatures.set(
        projectId,
        computeRolesSignature(persistedBinding),
      );
    }

    const globalConfig = await this.store.readGlobalConfig();
    const overrideConfig =
      preloaded === null
        ? undefined
        : preloaded !== undefined
          ? preloaded
          : await this.store.readProjectOverrideConfig(projectId);

    await this.provisioner.refreshConfigModelOptions(
      binding.appToken,
      binding.projectConfigTableId,
      [overrideConfig, globalConfig],
    );

    if (overrideConfig !== undefined) {
      if (!Value.Check(BitableConfigSchema, overrideConfig)) {
        throw new Error(
          `Local projects/${projectId}/config.jsonc failed typebox validation: ${formatTypeboxErrors(BitableConfigSchema, overrideConfig)}`,
        );
      }
      resolveEffectiveConfigFromLayers({
        globalConfig,
        projectOverrideConfig: overrideConfig,
      });
    }

    const desiredRows = configToRoleRows(overrideConfig);
    const recordIds = await this.reconcileOrderedTableRows(
      binding.appToken,
      binding.projectConfigTableId,
      desiredRows,
    );
    this.projectConfigRecordIds.set(projectId, new Set(recordIds));

    this.fingerprints.recordLocalStateHash(
      BitableSyncEngine.localProjectOverrideTargetKey(projectId),
      overrideConfig ?? null,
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
        `Local state/${taskSlug}.jsonc failed typebox validation: ${formatTypeboxErrors(BitableTaskStateSchema, task)}`,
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
    const taskSlug = task.slug;
    if (!Value.Check(BitableTaskStateSchema, task)) {
      throw new Error(
        `Local state/${taskSlug}.jsonc failed typebox validation: ${formatTypeboxErrors(BitableTaskStateSchema, task)}`,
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
    const feishuConfig = await this.store.readFeishuConfig();
    const currentGlobal = await this.store.readGlobalConfig();

    // 1. Dual-Lock Layer 2: Verify `operatorId` is in `feishu.jsonc` `globalAdmins`
    const opCheck = verifyGlobalBaseOperator(event.operatorId, feishuConfig);
    if (!opCheck.allowed) {
      await this.reconcileOrderedTableRows(
        appToken,
        tableId,
        configToRoleRows(currentGlobal),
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

    // 3. Parse & validate 4 pinned role rows against `ConfigSchema` + `assertGlobalBaselineConfig`
    const parsed = roleRowsToConfig(effectiveRows, {
      isGlobal: true,
      baseConfig: currentGlobal,
    });
    if (!parsed.ok) {
      await this.reconcileOrderedTableRows(
        appToken,
        tableId,
        configToRoleRows(currentGlobal),
      );
      if (parsed.kind === "pinned_row_violation") {
        await this.notify({
          recipientId: event.operatorId,
          kind: "pinned_row_protected",
          title: "Pinned Global Config Rows Restored",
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
        title: "Invalid Global Config Reverted",
        message: parsed.error,
      });
      return {
        status: "rejected_validation",
        reason: parsed.error,
      };
    }

    // 4. Cross-check against existing per-project overrides so global provider edits cannot break a project
    const projectIds = await this.store.listProjectIds();
    for (const projectId of projectIds) {
      const projectOverride = await this.store.readProjectOverrideConfig(projectId);
      if (projectOverride) {
        try {
          resolveEffectiveConfigFromLayers({
            globalConfig: parsed.config,
            projectOverrideConfig: projectOverride,
          });
        } catch (err) {
          const reason = `Global config change conflicts with projects/${projectId}/config.jsonc: ${err instanceof Error ? err.message : String(err)}`;
          await this.reconcileOrderedTableRows(
            appToken,
            tableId,
            configToRoleRows(currentGlobal),
          );
          await this.notify({
            recipientId: event.operatorId,
            kind: "validation_error",
            title: "Incompatible Global Config Change Reverted",
            message: reason,
          });
          return {
            status: "rejected_validation",
            reason,
          };
        }
      }
    }

    // 5. Persist atomically to `config.jsonc` (leaving `feishu.jsonc` untouched)
    const persistedGlobal = await this.writeGlobalAndRecordLocalHash(
      parsed.config,
    );

    await this.provisioner.refreshConfigModelOptions(
      appToken,
      tableId,
      [persistedGlobal],
    );

    const canonicalRows = configToRoleRows(persistedGlobal);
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

    await this.callbacks.onGlobalConfigUpdated?.(persistedGlobal);
    return { status: "applied" };
  }

  private async handleProjectConfigInbound(
    event: BitableInboundEvent,
    binding: ProjectBaseBinding,
  ): Promise<InboundEventResult> {
    const currentProject = await this.store.readProjectConfig(binding.projectId);
    const currentOverride = await this.store.readProjectOverrideConfig(binding.projectId);

    // 1. Dual-Lock Layer 2: Only Project Maintainers may edit `Project Config Table`
    const opCheck = verifyProjectConfigOperator(event.operatorId, currentProject);
    if (!opCheck.allowed) {
      await this.pushProjectOverrideConfigInternal(
        binding.projectId,
        currentOverride ?? null,
      );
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

    // 2. Materialize effective 4-row table snapshot after applying `event`
    const effectiveRows = await this.materializeEffectiveTableRows(
      binding.appToken,
      binding.projectConfigTableId,
      event,
    );

    if (
      this.fingerprints.isInboundTableEcho(
        binding.appToken,
        binding.projectConfigTableId,
        effectiveRows,
      )
    ) {
      return {
        status: "suppressed_echo",
        reason: "Project Config Table snapshot matches last outbound push",
      };
    }

    const globalConfig = await this.store.readGlobalConfig();

    // 3. Parse & validate 4 pinned role rows against `ConfigSchema` + `resolveEffectiveConfigFromLayers`
    const parsed = roleRowsToConfig(effectiveRows, {
      isGlobal: false,
      baseConfig: currentOverride,
      globalConfig,
    });

    if (!parsed.ok) {
      await this.pushProjectOverrideConfigInternal(
        binding.projectId,
        currentOverride ?? null,
      );
      if (parsed.kind === "pinned_row_violation") {
        await this.notify({
          recipientId: event.operatorId,
          kind: "pinned_row_protected",
          projectId: binding.projectId,
          title: "Pinned Project Config Rows Restored",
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
        projectId: binding.projectId,
        title: "Invalid Project Config Value Reverted",
        message: parsed.error,
      });
      return {
        status: "rejected_validation",
        reason: parsed.error,
      };
    }

    // 4. Persist atomically to `projects/<id>/config.jsonc` (leaving `project.jsonc` untouched!)
    const persistedOverride = await this.writeProjectOverrideAndRecordLocalHash(
      binding.projectId,
      parsed.config,
    );

    await this.provisioner.refreshConfigModelOptions(
      binding.appToken,
      binding.projectConfigTableId,
      [persistedOverride, globalConfig],
    );

    const canonicalRows = configToRoleRows(persistedOverride);
    if (computeTableRowsHash(effectiveRows) !== computeTableRowsHash(canonicalRows)) {
      const recordIds = await this.reconcileOrderedTableRows(
        binding.appToken,
        binding.projectConfigTableId,
        canonicalRows,
      );
      this.projectConfigRecordIds.set(binding.projectId, new Set(recordIds));
    } else {
      const liveRecords = await this.api.listRecords(
        binding.appToken,
        binding.projectConfigTableId,
      );
      const trackedIds = new Set<string>();
      for (let idx = 0; idx < liveRecords.length && idx < canonicalRows.length; idx += 1) {
        const rec = liveRecords[idx]!;
        trackedIds.add(rec.recordId);
        this.fingerprints.recordRemotePush(
          binding.appToken,
          binding.projectConfigTableId,
          rec.recordId,
          canonicalRows[idx]!,
          rec.revision,
        );
      }
      this.projectConfigRecordIds.set(binding.projectId, trackedIds);
      this.fingerprints.recordRemoteTableSnapshot(
        binding.appToken,
        binding.projectConfigTableId,
        canonicalRows,
      );
    }

    await this.callbacks.onProjectOverrideConfigUpdated?.(
      binding.projectId,
      persistedOverride,
    );
    await this.callbacks.onProjectConfigUpdated?.(
      binding.projectId,
      persistedOverride,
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

    // 2. Evaluate row edit (display-column lock, compact Coder/Reviewer overrides, anti-rubber-stamp `🟡`/`🔴` guard, `typebox`)
    const evaluation = evaluateChangesFlowRowEdit({
      incomingFields: effectiveFields,
      currentTask,
      operatorId: event.operatorId,
      operatorRole: opCheck.role === "maintainer" ? "maintainer" : "member",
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
}

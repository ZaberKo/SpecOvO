import * as Lark from "@larksuiteoapi/node-sdk";
import { assertTargetRepoIsolated } from "../../storage/paths.js";
import {
  DEFAULT_FEISHU_APP_SECRET_ENV_VAR,
  resolveGlobalBotCredentials,
  resolveSecretFromEnv,
} from "../../storage/secrets.js";
import {
  handleStreamingReplyFoldAction,
  STREAMING_CARD_ACTIONS,
} from "../cards/streaming-card.js";
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuDomainKind,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  ProjectRoleRoster,
  RoutedOrchestratorTurn,
  UnboundGroupTurn,
} from "../types.js";
import {
  GroupRoleSynchronizer,
  type FeishuChatEventPayload,
  type RoleSyncUpdateListener,
} from "./role-sync.js";
import {
  doRepoPathsOverlap,
  FeishuThreadRouter,
  type DirectMessageEvent,
} from "./router.js";

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: Lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
}

export interface GlobalGatewayConnection {
  appId: string;
  botOpenId?: string;
  botName?: string;
  domain?: FeishuDomainKind;
  feishuDomain?: string;
  client: FeishuSdkClient;
  wsClient: FeishuWsClientLike;
  eventDispatcher: Lark.EventDispatcher;
}

export interface ProjectGatewayConnection extends GlobalGatewayConnection {
  projectId: string;
  chatId: string;
}

export interface GlobalFeishuGatewayOptions {
  store: FeishuProjectStoreAdapter;
  onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  onCardAction?: (
    projectId: string,
    event: FeishuCardActionTriggerEvent,
  ) => FeishuCardActionResponse | undefined | Promise<FeishuCardActionResponse | undefined>;
  onRolesUpdated?: RoleSyncUpdateListener;
  onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  onUnboundGroupTurn?: (turn: UnboundGroupTurn) => void | Promise<void>;
  onProjectRegistered?: (project: FeishuProjectBinding) => void | Promise<void>;
  onMessageOutcome?: (outcome: { kind: string }, event: FeishuIncomingMessageEvent) => void;
  onError?: (projectId: string, error: unknown) => void;
  env?: NodeJS.ProcessEnv;
  syncRolesOnStart?: boolean;
  watchdogIntervalMs?: number;
  onReconnected?: () => void | Promise<void>;
  preInitBlockMessage?: string;
  unboundNonAdminReplyMessage?: string;
  createSdkClient?: (params: {
    projectId?: string;
    appId: string;
    appSecret: string;
    domain?: FeishuDomainKind;
  }) => FeishuSdkClient;
  createWsClient?: (params: {
    projectId?: string;
    appId: string;
    appSecret: string;
    domain?: FeishuDomainKind;
  }) => FeishuWsClientLike;
  createEventDispatcher?: (projectId?: string) => Lark.EventDispatcher;
}

export type MultiProjectFeishuGatewayOptions = GlobalFeishuGatewayOptions;

const SILENT_LARK_CLIENT_LOGGER: Lark.Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

function resolveLarkDomain(domain?: FeishuDomainKind): Lark.Domain {
  return domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
}

/**
 * Resolve Feishu Bot `appSecret` strictly from process / `.env` environment variables.
 * Never logs or echoes raw secret values.
 */
export function resolveEnvAppSecret(
  config: { readonly appSecretEnvVar?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envVar = config.appSecretEnvVar?.trim() || DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
  return resolveSecretFromEnv(envVar, env);
}

function validateProjectBindingFields(
  project: FeishuProjectBinding,
  specovoHome?: string,
): void {
  if (!project.chatId?.trim()) {
    throw new Error(
      `Project "${project.name}" requires a non-empty Feishu chatId in project.jsonc`,
    );
  }
  if (!project.repoPath?.trim()) {
    throw new Error(
      `Project "${project.name}" requires a non-empty repoPath in project.jsonc`,
    );
  }
  if (specovoHome) {
    assertTargetRepoIsolated(specovoHome, project.repoPath);
  }
}

function validateProjectPairIsolation(
  projectA: FeishuProjectBinding,
  projectB: FeishuProjectBinding,
): void {
  if (projectA.name === projectB.name) {
    return;
  }
  if (projectA.chatId.trim() === projectB.chatId.trim()) {
    throw new Error(
      `Duplicate Feishu chatId "${projectA.chatId.trim()}" across projects "${projectA.name}" and "${projectB.name}": each Feishu group must bind 1:1 to a single project`,
    );
  }
  if (doRepoPathsOverlap(projectA.repoPath, projectB.repoPath)) {
    throw new Error(
      `Overlapping repoPath across projects "${projectA.name}" (${projectA.repoPath}) and "${projectB.name}" (${projectB.repoPath})`,
    );
  }
}

/**
 * Single Global Feishu Bot gateway connecting ONE `WSClient` and OpenAPI `Client`
 * (`~/.specovo/feishu.jsonc` + `~/.specovo/.env` / `process.env`) and routing events
 * 1:1 across bound per-project Feishu groups (`projects/<id>/project.jsonc` `chatId`)
 * as well as `globalAdmins`-authorized repository registration in unbound groups.
 */
export class GlobalFeishuGateway {
  public readonly roleSync: GroupRoleSynchronizer;
  public readonly router: FeishuThreadRouter;

  private readonly store: FeishuProjectStoreAdapter;
  private readonly onCardAction?: GlobalFeishuGatewayOptions["onCardAction"];
  private readonly onMessageOutcome?: GlobalFeishuGatewayOptions["onMessageOutcome"];
  private readonly onError?: (projectId: string, error: unknown) => void;
  private readonly explicitEnv?: NodeJS.ProcessEnv;
  private readonly syncRolesOnStart: boolean;
  private readonly watchdogIntervalMs: number;
  private readonly onReconnected?: () => void | Promise<void>;
  private readonly createSdkClientFactory: NonNullable<
    GlobalFeishuGatewayOptions["createSdkClient"]
  >;
  private readonly createWsClientFactory: NonNullable<
    GlobalFeishuGatewayOptions["createWsClient"]
  >;
  private readonly createEventDispatcherFactory: NonNullable<
    GlobalFeishuGatewayOptions["createEventDispatcher"]
  >;

  private globalConnection?: GlobalGatewayConnection;
  private globalConnectPromise?: Promise<GlobalGatewayConnection>;
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private reconnecting = false;
  private reconnectBackoffMs = 1_000;
  private nextReconnectAllowedAtMs = 0;
  private lastWsTerminalError?: string;
  private stopped = false;
  private readonly activeProjectIds = new Set<string>();

  constructor(options: GlobalFeishuGatewayOptions) {
    this.store = options.store;
    this.onCardAction = options.onCardAction;
    this.onMessageOutcome = options.onMessageOutcome;
    this.onError = options.onError;
    this.explicitEnv = options.env;
    this.syncRolesOnStart = options.syncRolesOnStart ?? true;
    this.watchdogIntervalMs =
      options.watchdogIntervalMs !== undefined
        ? Math.max(0, Math.floor(options.watchdogIntervalMs))
        : 15_000;
    this.onReconnected = options.onReconnected;

    this.createSdkClientFactory =
      options.createSdkClient ??
      (({ appId, appSecret, domain }) =>
        new Lark.Client({
          appId,
          appSecret,
          appType: Lark.AppType.SelfBuild,
          domain: resolveLarkDomain(domain),
          logger: SILENT_LARK_CLIENT_LOGGER,
          loggerLevel: Lark.LoggerLevel.error,
        }));

    this.createWsClientFactory =
      options.createWsClient ??
      (({ appId, appSecret, domain }) =>
        new Lark.WSClient({
          appId,
          appSecret,
          domain: resolveLarkDomain(domain),
          loggerLevel: Lark.LoggerLevel.warn,
          handshakeTimeoutMs: 15_000,
          wsConfig: {
            pingTimeout: 15,
          },
        }));

    this.createEventDispatcherFactory =
      options.createEventDispatcher ??
      (() =>
        new Lark.EventDispatcher({
          loggerLevel: Lark.LoggerLevel.warn,
        }));

    this.roleSync = new GroupRoleSynchronizer({
      store: this.store,
      getClient: () => this.globalConnection?.client,
      getBotOpenId: () => this.globalConnection?.botOpenId,
      onRolesUpdated: options.onRolesUpdated,
    });

    this.router = new FeishuThreadRouter({
      store: this.store,
      roleSync: this.roleSync,
      getClient: () => this.globalConnection?.client,
      getBotOpenId: () => this.globalConnection?.botOpenId,
      getBotName: () => this.globalConnection?.botName,
      onOrchestratorTurn: options.onOrchestratorTurn,
      onDirectMessage: options.onDirectMessage,
      onUnboundGroupTurn: options.onUnboundGroupTurn,
      onProjectRegistered: async (project) => {
        this.activeProjectIds.add(project.name);
        await options.onProjectRegistered?.(project);
      },
      preInitBlockMessage: options.preInitBlockMessage,
      unboundNonAdminReplyMessage: options.unboundNonAdminReplyMessage,
    });
  }

  /**
   * Connect the single global Feishu `WSClient` + `Client`, validate `chatId` uniqueness
   * and non-overlapping `repoPath` across all registered projects, and sync group roles.
   */
  async startAll(): Promise<GlobalGatewayConnection> {
    const feishuConfig = await this.store.readFeishuConfig();
    // Fail closed prior to opening WSClient if appId or secret env var is missing.
    resolveGlobalBotCredentials(feishuConfig, this.resolveEffectiveEnv());

    const projects = await this.store.listProjects();
    for (let i = 0; i < projects.length; i += 1) {
      const current = projects[i]!;
      validateProjectBindingFields(current, this.store.homeDir);
      for (let j = i + 1; j < projects.length; j += 1) {
        validateProjectPairIsolation(current, projects[j]!);
      }
    }

    this.stopped = false;
    const conn = await this.ensureGlobalConnectionStarted();
    this.ensureWatchdogStarted();

    for (const project of projects) {
      this.activeProjectIds.add(project.name);
      if (this.syncRolesOnStart) {
        await this.roleSync.syncProjectRoles(project.name);
      }
    }

    return conn;
  }

  /**
   * Alias for `startAll()`.
   */
  async start(): Promise<GlobalGatewayConnection> {
    return this.startAll();
  }

  /**
   * Ensure the single global Feishu `WSClient` is connected, validate `projectId`'s
   * `chatId` uniqueness and non-overlapping `repoPath` against all other projects,
   * and synchronize group roles for `projectId`.
   */
  async registerProject(projectId: string): Promise<ProjectGatewayConnection> {
    const feishuConfig = await this.store.readFeishuConfig();
    resolveGlobalBotCredentials(feishuConfig, this.resolveEffectiveEnv());

    const project = await this.store.getProject(projectId);
    if (!project) {
      throw new Error(`Cannot register Feishu project: project "${projectId}" not found`);
    }
    validateProjectBindingFields(project, this.store.homeDir);

    const allProjects = await this.store.listProjects();
    for (const other of allProjects) {
      if (other.name !== project.name && this.activeProjectIds.has(other.name)) {
        validateProjectPairIsolation(project, other);
      }
    }

    this.stopped = false;
    const conn = await this.ensureGlobalConnectionStarted();
    this.ensureWatchdogStarted();
    this.activeProjectIds.add(project.name);

    if (this.syncRolesOnStart) {
      await this.roleSync.syncProjectRoles(project.name);
    }

    return {
      ...conn,
      projectId: project.name,
      chatId: project.chatId.trim(),
    };
  }

  /**
   * Compatibility alias for `registerProject(projectId)`.
   */
  async startProject(projectId: string): Promise<ProjectGatewayConnection> {
    return this.registerProject(projectId);
  }

  /**
   * Unregister a single project from active tracking without closing the shared global `WSClient`.
   */
  stopProject(projectId: string): void {
    this.activeProjectIds.delete(projectId);
  }

  /**
   * Close the single global `WSClient` long connection cleanly (e.g. on `SIGINT` / `SIGTERM`).
   */
  stopAll(): void {
    this.stopped = true;
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    this.reconnecting = false;
    this.lastWsTerminalError = undefined;
    this.activeProjectIds.clear();
    this.globalConnectPromise = undefined;
    const existing = this.globalConnection;
    if (!existing) {
      return;
    }
    this.globalConnection = undefined;
    try {
      existing.wsClient.close({ force: true });
    } catch (error) {
      this.reportError("global", error);
    }
  }

  public getGatewayHealth(): {
    readonly state: "connected" | "failed" | "stopped";
    readonly error?: string;
  } {
    if (this.stopped) {
      return { state: "stopped" };
    }
    const conn = this.globalConnection;
    if (!conn) {
      if (this.lastWsTerminalError) {
        return { state: "failed", error: this.lastWsTerminalError };
      }
      return { state: "stopped" };
    }
    const status = this.inspectWsClientTerminalFailure(conn.wsClient);
    if (status.failed) {
      return {
        state: "failed",
        ...(status.error || this.lastWsTerminalError
          ? { error: status.error ?? this.lastWsTerminalError }
          : {}),
      };
    }
    return { state: "connected" };
  }

  private inspectWsClientTerminalFailure(wsClient: FeishuWsClientLike): {
    readonly failed: boolean;
    readonly error?: string;
  } {
    const raw = wsClient as unknown as {
      getConnectionStatus?: () => { state?: string; lastError?: unknown };
      terminalError?: boolean;
    };
    if (typeof raw.getConnectionStatus === "function") {
      try {
        const status = raw.getConnectionStatus();
        if (status?.state === "failed") {
          const errStr =
            status.lastError instanceof Error
              ? status.lastError.message
              : status.lastError !== undefined
                ? String(status.lastError)
                : "Feishu WSClient entered terminal failed state";
          return { failed: true, error: errStr };
        }
      } catch {
        // Ignore status inspection errors on mock clients.
      }
    }
    if (raw.terminalError === true) {
      return { failed: true, error: "Feishu WSClient stopped reconnecting (terminalError=true)" };
    }
    return { failed: false };
  }

  private ensureWatchdogStarted(): void {
    if (this.watchdogTimer !== undefined || this.watchdogIntervalMs <= 0 || this.stopped) {
      return;
    }
    const timer = setInterval(() => {
      void this.checkWsWatchdogAndHeal().catch((err) => {
        this.reportError("global", err);
      });
    }, this.watchdogIntervalMs);
    timer.unref?.();
    this.watchdogTimer = timer;
  }

  public async checkWsWatchdogAndHeal(): Promise<boolean> {
    if (this.stopped || this.reconnecting) {
      return false;
    }
    const conn = this.globalConnection;
    if (conn) {
      const check = this.inspectWsClientTerminalFailure(conn.wsClient);
      if (!check.failed) {
        this.lastWsTerminalError = undefined;
        this.reconnectBackoffMs = 1_000;
        return false;
      }
      this.lastWsTerminalError = check.error ?? "Feishu WSClient disconnected";
      this.reportError("global", new Error(this.lastWsTerminalError));
      this.globalConnection = undefined;
      try {
        conn.wsClient.close({ force: true });
      } catch {
        // Best-effort close on dead WSClient before recreating.
      }
    } else if (!this.lastWsTerminalError) {
      return false;
    }

    const now = Date.now();
    if (now < this.nextReconnectAllowedAtMs) {
      return false;
    }

    this.reconnecting = true;
    try {
      await this.ensureGlobalConnectionStarted();
      this.lastWsTerminalError = undefined;
      this.reconnectBackoffMs = 1_000;
      this.nextReconnectAllowedAtMs = 0;
      await this.onReconnected?.();
      return true;
    } catch (err) {
      this.lastWsTerminalError = err instanceof Error ? err.message : String(err);
      this.nextReconnectAllowedAtMs = Date.now() + this.reconnectBackoffMs;
      this.reconnectBackoffMs = Math.min(30_000, this.reconnectBackoffMs * 2);
      this.reportError("global", err);
      return false;
    } finally {
      this.reconnecting = false;
    }
  }

  /**
   * Alias for `stopAll()`.
   */
  stop(): void {
    this.stopAll();
  }

  getClient(_projectId?: string): FeishuSdkClient | undefined {
    return this.globalConnection?.client;
  }

  getGlobalConnection(): GlobalGatewayConnection | undefined {
    return this.globalConnection;
  }

  getConnection(_projectId?: string): GlobalGatewayConnection | undefined {
    return this.globalConnection;
  }

  getBotName(): string | undefined {
    return this.globalConnection?.botName;
  }

  listActiveProjectIds(): string[] {
    return [...this.activeProjectIds];
  }

  async syncRoles(projectId: string): Promise<ProjectRoleRoster> {
    return this.roleSync.syncProjectRoles(projectId);
  }

  private resolveEffectiveEnv(): NodeJS.ProcessEnv {
    return this.explicitEnv ?? this.store.getEffectiveEnv?.() ?? process.env;
  }

  private async ensureGlobalConnectionStarted(): Promise<GlobalGatewayConnection> {
    if (this.globalConnection) {
      return this.globalConnection;
    }
    if (this.globalConnectPromise) {
      return this.globalConnectPromise;
    }

    const connectTask = (async (): Promise<GlobalGatewayConnection> => {
      const feishuConfig = await this.store.readFeishuConfig();
      const credentials = resolveGlobalBotCredentials(feishuConfig, this.resolveEffectiveEnv());

      const client = this.createSdkClientFactory({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain: feishuConfig.domain,
      });
      const wsClient = this.createWsClientFactory({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain: feishuConfig.domain,
      });
      const eventDispatcher = this.createEventDispatcherFactory();

      const fetchedIdentity = await this.tryFetchBotIdentity(client);
      const botOpenId = feishuConfig.botOpenId?.trim() || fetchedIdentity.botOpenId;
      const botName = fetchedIdentity.botName;

      const connection: GlobalGatewayConnection = {
        appId: credentials.appId,
        ...(botOpenId ? { botOpenId } : {}),
        ...(botName ? { botName } : {}),
        ...(feishuConfig.domain ? { domain: feishuConfig.domain } : {}),
        ...(feishuConfig.feishuDomain ? { feishuDomain: feishuConfig.feishuDomain } : {}),
        client,
        wsClient,
        eventDispatcher,
      };

      this.registerDispatcherHandlers(eventDispatcher);
      this.globalConnection = connection;

      try {
        await wsClient.start({ eventDispatcher });
      } catch (err) {
        this.globalConnection = undefined;
        throw err;
      }

      return connection;
    })();

    this.globalConnectPromise = connectTask;
    try {
      return await connectTask;
    } finally {
      this.globalConnectPromise = undefined;
    }
  }

  private registerDispatcherHandlers(dispatcher: Lark.EventDispatcher): void {
    const dispatchChatRoleEvent = async (
      eventType:
        | "im.chat.updated_v1"
        | "im.chat.member.user.added_v1"
        | "im.chat.member.user.deleted_v1"
        | "im.chat.member.user.withdrawn_v1"
        | "im.chat.managers.updated",
      payload: FeishuChatEventPayload,
    ): Promise<void> => {
      const chatId = payload?.chat_id?.trim();
      if (!chatId) {
        return;
      }
      let matchedProjectId = "global";
      try {
        const project = await this.findProjectByChatId(chatId);
        if (!project) {
          return;
        }
        matchedProjectId = project.name;
        await this.roleSync.handleChatEvent(project.name, eventType, payload);
      } catch (error) {
        this.reportError(matchedProjectId, error);
      }
    };

    dispatcher.register<{
      "card.action.trigger"?: (
        data: FeishuCardActionTriggerEvent,
      ) => Promise<FeishuCardActionResponse | undefined>;
      "im.chat.managers.updated"?: (data: FeishuChatEventPayload) => Promise<void>;
    }>({
      "im.message.receive_v1": async (raw) => {
        const event = raw as unknown as FeishuIncomingMessageEvent;
        try {
          const outcome = await this.router.handleIncomingEvent(event);
          this.onMessageOutcome?.(outcome, event);
        } catch (error) {
          const chatId = event?.message?.chat_id?.trim() ?? "";
          const project = chatId ? await this.safeFindProjectByChatId(chatId) : undefined;
          this.reportError(project?.name ?? "global", error);
        }
      },
      "im.chat.updated_v1": async (raw) => {
        await dispatchChatRoleEvent(
          "im.chat.updated_v1",
          raw as unknown as FeishuChatEventPayload,
        );
      },
      "im.chat.member.user.added_v1": async (raw) => {
        await dispatchChatRoleEvent(
          "im.chat.member.user.added_v1",
          raw as unknown as FeishuChatEventPayload,
        );
      },
      "im.chat.member.user.deleted_v1": async (raw) => {
        await dispatchChatRoleEvent(
          "im.chat.member.user.deleted_v1",
          raw as unknown as FeishuChatEventPayload,
        );
      },
      "im.chat.member.user.withdrawn_v1": async (raw) => {
        await dispatchChatRoleEvent(
          "im.chat.member.user.withdrawn_v1",
          raw as unknown as FeishuChatEventPayload,
        );
      },
      "im.chat.managers.updated": async (raw) => {
        await dispatchChatRoleEvent("im.chat.managers.updated", raw);
      },
      "card.action.trigger": async (event) => {
        const actionKind =
          typeof event.action?.value?.action === "string"
            ? event.action.value.action
            : "";
        if (!this.onCardAction) {
          if (actionKind === STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL) {
            return handleStreamingReplyFoldAction(event);
          }
          return undefined;
        }
        let resolvedProjectId = "";
        try {
          resolvedProjectId = await this.resolveCardActionProjectId(event);
          const response = await this.onCardAction(resolvedProjectId, event);
          if (
            response === undefined &&
            actionKind === STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL
          ) {
            return handleStreamingReplyFoldAction(event);
          }
          return response;
        } catch (error) {
          this.reportError(resolvedProjectId || "global", error);
          return {
            toast: {
              type: "error",
              content: "Card action could not be processed. Please try again.",
            },
          };
        }
      },
    });
  }

  private async findProjectByChatId(chatId: string): Promise<FeishuProjectBinding | undefined> {
    const trimmed = chatId.trim();
    if (!trimmed) {
      return undefined;
    }
    if (this.store.findProjectByChatId) {
      return await this.store.findProjectByChatId(trimmed);
    }
    const projects = await this.store.listProjects();
    return projects.find((project) => project.chatId.trim() === trimmed);
  }

  private async safeFindProjectByChatId(chatId: string): Promise<FeishuProjectBinding | undefined> {
    try {
      return await this.findProjectByChatId(chatId);
    } catch {
      return undefined;
    }
  }

  private async resolveCardActionProjectId(event: FeishuCardActionTriggerEvent): Promise<string> {
    const rawValueProjectId = event.action?.value?.projectId;
    if (typeof rawValueProjectId === "string" && rawValueProjectId.trim().length > 0) {
      return rawValueProjectId.trim();
    }
    const openChatId = event.context?.open_chat_id?.trim();
    if (openChatId) {
      const project = await this.findProjectByChatId(openChatId);
      if (project) {
        return project.name;
      }
    }
    return "";
  }

  private async tryFetchBotIdentity(
    client: FeishuSdkClient,
  ): Promise<{ botOpenId?: string; botName?: string }> {
    try {
      const response = await client.request<{
        code?: number;
        bot?: { open_id?: string; app_name?: string };
        data?: { bot?: { open_id?: string; app_name?: string } };
      }>({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      });
      if (response?.code === 0) {
        const botObj = response.bot ?? response.data?.bot;
        const botOpenId = botObj?.open_id?.trim() || undefined;
        const botName = botObj?.app_name?.trim() || undefined;
        return {
          ...(botOpenId ? { botOpenId } : {}),
          ...(botName ? { botName } : {}),
        };
      }
    } catch {
      // Optional probe: tests or restricted bot scopes may omit `/bot/v3/info`.
    }
    return {};
  }

  private reportError(projectId: string, error: unknown): void {
    if (this.onError) {
      this.onError(projectId, error);
    }
  }
}

export { GlobalFeishuGateway as MultiProjectFeishuGateway };

import * as Lark from "@larksuiteoapi/node-sdk";
import { resolveSecretFromEnv } from "../../storage/secrets.js";
import type {
  FeishuBitableRecordChangedEvent,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuDomainKind,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  ProjectRoleRoster,
  RoutedOrchestratorTurn,
} from "../types.js";
import {
  GroupRoleSynchronizer,
  type FeishuChatEventPayload,
  type RoleSyncUpdateListener,
} from "./role-sync.js";
import {
  FeishuThreadRouter,
  type DirectMessageEvent,
} from "./router.js";

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: Lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
}

export interface ProjectGatewayConnection {
  projectId: string;
  appId: string;
  chatId: string;
  botOpenId?: string;
  client: FeishuSdkClient;
  wsClient: FeishuWsClientLike;
  eventDispatcher: Lark.EventDispatcher;
}

export interface MultiProjectFeishuGatewayOptions {
  store: FeishuProjectStoreAdapter;
  onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  onCardAction?: (
    projectId: string,
    event: FeishuCardActionTriggerEvent,
  ) => FeishuCardActionResponse | undefined | Promise<FeishuCardActionResponse | undefined>;
  onRolesUpdated?: RoleSyncUpdateListener;
  onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  onBitableRecordChanged?: (
    projectId: string,
    event: FeishuBitableRecordChangedEvent,
  ) => void | Promise<void>;
  onError?: (projectId: string, error: unknown) => void;
  env?: NodeJS.ProcessEnv;
  syncRolesOnStart?: boolean;
  preInitBlockMessage?: string;
  createSdkClient?: (params: {
    projectId: string;
    appId: string;
    appSecret: string;
    domain?: FeishuDomainKind;
  }) => FeishuSdkClient;
  createWsClient?: (params: {
    projectId: string;
    appId: string;
    appSecret: string;
    domain?: FeishuDomainKind;
  }) => FeishuWsClientLike;
  createEventDispatcher?: (projectId: string) => Lark.EventDispatcher;
}

function resolveLarkDomain(domain?: FeishuDomainKind): Lark.Domain {
  return domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
}

/**
 * Resolve Feishu Bot `appSecret` strictly from process environment variables.
 * Never logs or echoes raw secret values.
 */
export function resolveEnvAppSecret(
  project: Pick<FeishuProjectBinding, "id" | "appSecretEnvVar">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveSecretFromEnv(project.appSecretEnvVar?.trim() ?? "", env);
}

/**
 * Multi-project Feishu Bot gateway (`Mode B` 1:1 Target-Repo-to-Bot-and-Group topology).
 * Manages one dedicated `WSClient` long connection per configured project without any public HTTP server.
 */
export class MultiProjectFeishuGateway {
  public readonly roleSync: GroupRoleSynchronizer;
  public readonly router: FeishuThreadRouter;

  private readonly store: FeishuProjectStoreAdapter;
  private readonly onCardAction?: MultiProjectFeishuGatewayOptions["onCardAction"];
  private readonly onBitableRecordChanged?: MultiProjectFeishuGatewayOptions["onBitableRecordChanged"];
  private readonly onError?: (projectId: string, error: unknown) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly syncRolesOnStart: boolean;
  private readonly createSdkClientFactory: NonNullable<
    MultiProjectFeishuGatewayOptions["createSdkClient"]
  >;
  private readonly createWsClientFactory: NonNullable<
    MultiProjectFeishuGatewayOptions["createWsClient"]
  >;
  private readonly createEventDispatcherFactory: NonNullable<
    MultiProjectFeishuGatewayOptions["createEventDispatcher"]
  >;

  private readonly connections = new Map<string, ProjectGatewayConnection>();

  constructor(options: MultiProjectFeishuGatewayOptions) {
    this.store = options.store;
    this.onCardAction = options.onCardAction;
    this.onBitableRecordChanged = options.onBitableRecordChanged;
    this.onError = options.onError;
    this.env = options.env ?? process.env;
    this.syncRolesOnStart = options.syncRolesOnStart ?? true;

    this.createSdkClientFactory =
      options.createSdkClient ??
      (({ appId, appSecret, domain }) =>
        new Lark.Client({
          appId,
          appSecret,
          appType: Lark.AppType.SelfBuild,
          domain: resolveLarkDomain(domain),
          loggerLevel: Lark.LoggerLevel.warn,
        }));

    this.createWsClientFactory =
      options.createWsClient ??
      (({ appId, appSecret, domain }) =>
        new Lark.WSClient({
          appId,
          appSecret,
          domain: resolveLarkDomain(domain),
          loggerLevel: Lark.LoggerLevel.warn,
        }));

    this.createEventDispatcherFactory =
      options.createEventDispatcher ??
      (() =>
        new Lark.EventDispatcher({
          loggerLevel: Lark.LoggerLevel.warn,
        }));

    this.roleSync = new GroupRoleSynchronizer({
      store: this.store as FeishuProjectStoreAdapter,
      getClient: (projectId) => this.connections.get(projectId)?.client,
      onRolesUpdated: options.onRolesUpdated,
    });

    this.router = new FeishuThreadRouter({
      store: this.store,
      roleSync: this.roleSync,
      getClient: (projectId) => this.connections.get(projectId)?.client,
      onOrchestratorTurn: options.onOrchestratorTurn,
      onDirectMessage: options.onDirectMessage,
      preInitBlockMessage: options.preInitBlockMessage,
    });
  }

  /**
   * Start dedicated `WSClient` bridges for every configured project in `store.listProjects()`.
   */
  async startAll(): Promise<void> {
    const projects = await this.store.listProjects();
    for (const project of projects) {
      await this.startProject(project.id);
    }
  }

  /**
   * Start or restart a single project's dedicated Feishu `WSClient` connection.
   */
  async startProject(projectId: string): Promise<ProjectGatewayConnection> {
    if (this.connections.has(projectId)) {
      this.stopProject(projectId);
    }

    const project = await this.store.getProject(projectId);
    if (!project) {
      throw new Error(`Cannot start Feishu gateway: project "${projectId}" not found`);
    }

    if (!project.appId?.trim() || !project.chatId?.trim()) {
      throw new Error(
        `Project "${projectId}" requires non-empty Feishu appId and chatId in project.jsonc`,
      );
    }

    // Reject duplicate `appId` or `chatId` across projects to enforce strict Mode B 1:1 isolation.
    for (const [otherId, conn] of this.connections.entries()) {
      if (otherId !== projectId && conn.appId === project.appId.trim()) {
        throw new Error(
          `Mode B violation: Feishu appId "${project.appId}" is already bound to project "${otherId}"`,
        );
      }
      if (otherId !== projectId && conn.chatId === project.chatId.trim()) {
        throw new Error(
          `Mode B violation: Feishu chatId "${project.chatId}" is already bound to project "${otherId}"`,
        );
      }
    }

    const appSecret = resolveEnvAppSecret(project, this.env);
    const client = this.createSdkClientFactory({
      projectId,
      appId: project.appId.trim(),
      appSecret,
      domain: project.domain,
    });
    const wsClient = this.createWsClientFactory({
      projectId,
      appId: project.appId.trim(),
      appSecret,
      domain: project.domain,
    });
    const eventDispatcher = this.createEventDispatcherFactory(projectId);

    let botOpenId = project.botOpenId?.trim();
    if (!botOpenId) {
      botOpenId = await this.tryFetchBotOpenId(client);
    }

    const connection: ProjectGatewayConnection = {
      projectId,
      appId: project.appId.trim(),
      chatId: project.chatId.trim(),
      ...(botOpenId ? { botOpenId } : {}),
      client,
      wsClient,
      eventDispatcher,
    };
    this.connections.set(projectId, connection);

    this.registerDispatcherHandlers(projectId, eventDispatcher);

    if (this.syncRolesOnStart) {
      await this.roleSync.syncProjectRoles(projectId);
    }

    await wsClient.start({ eventDispatcher });
    return connection;
  }

  /**
   * Close a single project's `WSClient` long connection cleanly.
   */
  stopProject(projectId: string): void {
    const existing = this.connections.get(projectId);
    if (!existing) {
      return;
    }
    this.connections.delete(projectId);
    try {
      existing.wsClient.close({ force: true });
    } catch (error) {
      this.reportError(projectId, error);
    }
  }

  /**
   * Tear down all active `WSClient` long connections (e.g. on `SIGINT` / `SIGTERM`).
   */
  stopAll(): void {
    for (const projectId of [...this.connections.keys()]) {
      this.stopProject(projectId);
    }
  }

  getClient(projectId: string): FeishuSdkClient | undefined {
    return this.connections.get(projectId)?.client;
  }

  getConnection(projectId: string): ProjectGatewayConnection | undefined {
    return this.connections.get(projectId);
  }

  listActiveProjectIds(): string[] {
    return [...this.connections.keys()];
  }

  async syncRoles(projectId: string): Promise<ProjectRoleRoster> {
    return this.roleSync.syncProjectRoles(projectId);
  }

  private registerDispatcherHandlers(
    projectId: string,
    dispatcher: Lark.EventDispatcher,
  ): void {
    dispatcher.register<{
      "card.action.trigger"?: (
        data: FeishuCardActionTriggerEvent,
      ) => Promise<FeishuCardActionResponse | undefined>;
      "im.chat.managers.updated"?: (data: FeishuChatEventPayload) => Promise<void>;
    }>({
      "im.message.receive_v1": async (raw) => {
        try {
          await this.router.handleIncomingMessage(
            projectId,
            raw as unknown as FeishuIncomingMessageEvent,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "im.chat.updated_v1": async (raw) => {
        try {
          await this.roleSync.handleChatEvent(
            projectId,
            "im.chat.updated_v1",
            raw as unknown as FeishuChatEventPayload,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "im.chat.member.user.added_v1": async (raw) => {
        try {
          await this.roleSync.handleChatEvent(
            projectId,
            "im.chat.member.user.added_v1",
            raw as unknown as FeishuChatEventPayload,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "im.chat.member.user.deleted_v1": async (raw) => {
        try {
          await this.roleSync.handleChatEvent(
            projectId,
            "im.chat.member.user.deleted_v1",
            raw as unknown as FeishuChatEventPayload,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "im.chat.member.user.withdrawn_v1": async (raw) => {
        try {
          await this.roleSync.handleChatEvent(
            projectId,
            "im.chat.member.user.withdrawn_v1",
            raw as unknown as FeishuChatEventPayload,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "im.chat.managers.updated": async (raw) => {
        try {
          await this.roleSync.handleChatEvent(projectId, "im.chat.managers.updated", raw);
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "drive.file.bitable_record_changed_v1": async (raw) => {
        if (!this.onBitableRecordChanged) {
          return;
        }
        try {
          await this.onBitableRecordChanged(
            projectId,
            raw as unknown as FeishuBitableRecordChangedEvent,
          );
        } catch (error) {
          this.reportError(projectId, error);
        }
      },
      "card.action.trigger": async (event) => {
        if (!this.onCardAction) {
          return undefined;
        }
        try {
          return await this.onCardAction(projectId, event);
        } catch (error) {
          this.reportError(projectId, error);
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

  private async tryFetchBotOpenId(client: FeishuSdkClient): Promise<string | undefined> {
    try {
      const response = await client.request<{
        code?: number;
        bot?: { open_id?: string };
        data?: { bot?: { open_id?: string } };
      }>({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      });
      if (response?.code === 0) {
        return (response.bot?.open_id ?? response.data?.bot?.open_id)?.trim() || undefined;
      }
    } catch {
      // Optional probe: tests or restricted bot scopes may omit `/bot/v3/info`.
    }
    return undefined;
  }

  private reportError(projectId: string, error: unknown): void {
    if (this.onError) {
      this.onError(projectId, error);
    }
  }
}

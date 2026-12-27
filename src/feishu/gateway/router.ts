import * as fs from "node:fs";
import * as path from "node:path";
import {
  createSpecovoPaths,
  encodeDurableSessionKey,
  type SpecovoPaths,
} from "../../storage/paths.js";
import { STREAMING_CARD_ACTIONS } from "../cards/streaming-card.js";
import { isGlobalAdmin } from "../rbac.js";
import type {
  FeishuBotConfig,
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  MessageRouteOutcome,
  ProjectRole,
  RoutedOrchestratorTurn,
  UnboundGroupTurn,
} from "../types.js";
import {
  buildPreInitBlockReply,
  buildUnboundRepoPathPrompt,
  DEFAULT_PRE_INIT_BLOCK_REPLY,
  DEFAULT_UNBOUND_NON_ADMIN_REPLY,
  DEFAULT_UNBOUND_NON_MAINTAINER_REPLY,
  DEFAULT_UNBOUND_REPO_PATH_PROMPT,
  extractInteractiveCardText,
  extractPostPlainText,
  formatBotMention,
  isValidFeishuResourceKey,
  parseFeishuCreateTimeMs,
  parseFeishuMessageContent,
  parseIncomingFeishuMessage,
  sanitizeFeishuOriginalName,
  type ParsedFeishuMessageContent,
} from "./message-parser.js";
import {
  doRepoPathsOverlap,
  normalizeRepoComparisonPath,
  provisionManagedProjectRepository,
  validateUnboundBindTarget,
  type BindUnboundGroupProjectInput,
  type BindUnboundGroupProjectResult,
  type ParsedUnboundBindArgs,
} from "./project-binder.js";
import type { GroupRoleSynchronizer } from "./role-sync.js";

export {
  buildPreInitBlockReply,
  buildUnboundRepoPathPrompt,
  DEFAULT_PRE_INIT_BLOCK_REPLY,
  DEFAULT_UNBOUND_NON_ADMIN_REPLY,
  DEFAULT_UNBOUND_NON_MAINTAINER_REPLY,
  DEFAULT_UNBOUND_REPO_PATH_PROMPT,
  doRepoPathsOverlap,
  extractInteractiveCardText,
  extractPostPlainText,
  formatBotMention,
  isValidFeishuResourceKey,
  normalizeRepoComparisonPath,
  parseFeishuCreateTimeMs,
  parseFeishuMessageContent,
  parseIncomingFeishuMessage,
  sanitizeFeishuOriginalName,
  validateUnboundBindTarget,
  type BindUnboundGroupProjectInput,
  type BindUnboundGroupProjectResult,
  type ParsedFeishuMessageContent,
  type ParsedUnboundBindArgs,
};

export interface DirectMessageEvent {
  projectId: string;
  chatId: string;
  messageId: string;
  createTimeMs?: number;
  senderId: string;
  text: string;
  timestamp: string;
}

export interface StreamingStopRequest {
  readonly scope: "bound_group" | "dm" | "unbound_group";
  readonly operatorId: string;
  readonly projectId?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly openId?: string;
  readonly event: FeishuCardActionTriggerEvent;
}

export interface FeishuThreadRouterOptions {
  store: FeishuProjectStoreAdapter;
  roleSync: GroupRoleSynchronizer;
  getClient: (projectId?: string) => FeishuSdkClient | undefined;
  getBotOpenId?: () => string | undefined | Promise<string | undefined>;
  getBotName?: () => string | undefined | Promise<string | undefined>;
  onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  onUnboundGroupTurn?: (turn: UnboundGroupTurn) => void | Promise<void>;
  onProjectRegistered?: (project: FeishuProjectBinding) => void | Promise<void>;
  onStreamingStop?: (
    request: StreamingStopRequest,
  ) => FeishuCardActionResponse | void | Promise<FeishuCardActionResponse | void>;
  /** @deprecated Unused legacy option retained for `GatewayFactoryOverrides` compatibility. */
  preInitBlockMessage?: string;
  unboundNonAdminReplyMessage?: string;
  dedupMaxEntries?: number;
}

/**
 * Unified `@Bot` sub-thread (`thread_id`) intake, multi-group dispatcher & unbound-group
 * repository registration router.
 */
export class FeishuThreadRouter {
  private readonly store: FeishuProjectStoreAdapter;
  private readonly roleSync: GroupRoleSynchronizer;
  private readonly getClient: (projectId?: string) => FeishuSdkClient | undefined;
  private readonly getBotOpenId?: () => string | undefined | Promise<string | undefined>;
  private readonly getBotName?: () => string | undefined | Promise<string | undefined>;
  private readonly onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  private readonly onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  private readonly onUnboundGroupTurn?: (turn: UnboundGroupTurn) => void | Promise<void>;
  private readonly onProjectRegistered?: (project: FeishuProjectBinding) => void | Promise<void>;
  private readonly onStreamingStop?: FeishuThreadRouterOptions["onStreamingStop"];
  private readonly unboundNonAdminReplyMessage: string;
  private readonly dedupMaxEntries: number;

  private readonly seenMessageIds = new Set<string>();
  /** projectId -> Map<aliasId (thread_id or root message_id), canonicalThreadId> */
  private readonly projectThreadAliases = new Map<string, Map<string, string>>();
  /** projectId -> Map<canonicalThreadId, rootMessageId> */
  private readonly projectThreadRoots = new Map<string, Map<string, string>>();
  /** chatId -> Map<aliasId (thread_id or root message_id), canonicalThreadId> for unbound-group natural chats */
  private readonly unboundThreadAliases = new Map<string, Map<string, string>>();
  /** chatId -> Map<canonicalThreadId, rootMessageId> for unbound-group natural chats */
  private readonly unboundThreadRoots = new Map<string, Map<string, string>>();

  constructor(options: FeishuThreadRouterOptions) {
    this.store = options.store;
    this.roleSync = options.roleSync;
    this.getClient = options.getClient;
    this.getBotOpenId = options.getBotOpenId;
    this.getBotName = options.getBotName;
    this.onOrchestratorTurn = options.onOrchestratorTurn;
    this.onDirectMessage = options.onDirectMessage;
    this.onUnboundGroupTurn = options.onUnboundGroupTurn;
    this.onProjectRegistered = options.onProjectRegistered;
    this.onStreamingStop = options.onStreamingStop;
    this.unboundNonAdminReplyMessage =
      options.unboundNonAdminReplyMessage ?? DEFAULT_UNBOUND_NON_ADMIN_REPLY;
    this.dedupMaxEntries = options.dedupMaxEntries ?? 5_000;
  }

  seedActiveThread(projectId: string, threadId: string, rootMessageId?: string): void {
    this.seedThreadInMaps(this.getAliasMap(projectId), this.getRootMap(projectId), threadId, rootMessageId);
  }

  seedUnboundThread(chatId: string, threadId: string, rootMessageId?: string): void {
    const cleanChatId = chatId.trim();
    if (!cleanChatId) {
      return;
    }
    this.seedThreadInMaps(
      this.getUnboundAliasMap(cleanChatId),
      this.getUnboundRootMap(cleanChatId),
      threadId,
      rootMessageId,
    );
  }

  private seedThreadInMaps(
    aliases: Map<string, string>,
    roots: Map<string, string>,
    threadId: string,
    rootMessageId?: string,
  ): void {
    const cleanThreadId = threadId.trim();
    if (!cleanThreadId) {
      return;
    }
    aliases.set(cleanThreadId, cleanThreadId);
    const cleanRootId = rootMessageId?.trim();
    if (cleanRootId) {
      aliases.set(cleanRootId, cleanThreadId);
      roots.set(cleanThreadId, cleanRootId);
    } else if (cleanThreadId.startsWith("thread_") && cleanThreadId.length > "thread_".length) {
      const inferredRootId = cleanThreadId.slice("thread_".length);
      aliases.set(inferredRootId, cleanThreadId);
      if (!roots.has(cleanThreadId)) {
        roots.set(cleanThreadId, inferredRootId);
      }
    } else if (!roots.has(cleanThreadId)) {
      roots.set(cleanThreadId, cleanThreadId);
    }
  }

  registerThreadAlias(projectId: string, aliasId: string, canonicalThreadId: string): void {
    const cleanAlias = aliasId.trim();
    const cleanCanonical = canonicalThreadId.trim();
    if (!cleanAlias || !cleanCanonical) {
      return;
    }
    this.getAliasMap(projectId).set(cleanAlias, cleanCanonical);
  }

  registerUnboundThreadAlias(chatId: string, aliasId: string, canonicalThreadId?: string): void {
    const cleanChat = chatId.trim();
    const cleanAlias = aliasId.trim();
    const cleanCanonical = (canonicalThreadId ?? aliasId).trim();
    if (!cleanChat || !cleanAlias || !cleanCanonical) {
      return;
    }
    this.getUnboundAliasMap(cleanChat).set(cleanAlias, cleanCanonical);
  }

  isManagedThread(projectId: string, threadOrRootId: string): boolean {
    return this.getAliasMap(projectId).has(threadOrRootId.trim());
  }

  resolveCanonicalThreadId(projectId: string, threadOrAliasId: string): string | undefined {
    const clean = threadOrAliasId.trim();
    if (!clean) {
      return undefined;
    }
    return this.getAliasMap(projectId).get(clean) ?? clean;
  }

  /**
   * Routes `STREAMING_CARD_ACTIONS.STOP` (`stream.stop`) callbacks with live RBAC verification.
   */
  async handleStreamingStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse> {
    const value = event.action?.value ?? {};
    const action = typeof value.action === "string" ? value.action : "";
    if (action !== STREAMING_CARD_ACTIONS.STOP) {
      return {
        toast: { type: "warning", content: "Unrecognized streaming card action." },
      };
    }

    const operatorId = event.operator?.open_id?.trim() ?? "";
    if (!operatorId) {
      return {
        toast: { type: "error", content: "Cannot verify operator identity." },
      };
    }

    const rawScope = typeof value.scope === "string" ? value.scope.trim() : "";
    const rawProjectId = typeof value.projectId === "string" ? value.projectId.trim() : "";
    const rawChatId =
      (typeof value.chatId === "string" ? value.chatId.trim() : "") ||
      event.context?.open_chat_id?.trim() ||
      "";
    const rawThreadId = typeof value.threadId === "string" ? value.threadId.trim() : "";
    const rawOpenId = typeof value.openId === "string" ? value.openId.trim() : "";

    let scope: "bound_group" | "dm" | "unbound_group";
    let projectId = rawProjectId;
    if (rawScope === "dm" || rawScope === "unbound_group" || rawScope === "bound_group") {
      scope = rawScope;
    } else if (projectId) {
      scope = "bound_group";
    } else if (rawChatId) {
      const bound = await this.findProjectByChatId(rawChatId);
      if (bound) {
        projectId = bound.name;
        scope = "bound_group";
      } else {
        scope = "unbound_group";
      }
    } else {
      scope = "dm";
    }

    if (scope === "bound_group") {
      if (!projectId && rawChatId) {
        projectId = (await this.findProjectByChatId(rawChatId))?.name ?? "";
      }
      if (!projectId) {
        return {
          toast: { type: "error", content: "Unknown project for streaming stop request." },
        };
      }
      const role = await this.roleSync.resolveUserRole(projectId, operatorId);
      if (!role) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only project group members may stop execution.",
          },
        };
      }
      const canonicalThreadId = rawThreadId
        ? this.resolveCanonicalThreadId(projectId, rawThreadId)
        : undefined;
      const customRes = await this.onStreamingStop?.({
        scope: "bound_group",
        operatorId,
        projectId,
        ...(rawChatId ? { chatId: rawChatId } : {}),
        ...(canonicalThreadId ? { threadId: canonicalThreadId } : {}),
        event,
      });
      return customRes ?? { toast: { type: "info", content: "Stopped current execution" } };
    }

    if (scope === "dm") {
      const feishuConfig = await this.safeReadFeishuConfig();
      if (!isGlobalAdmin(feishuConfig, operatorId)) {
        return {
          toast: {
            type: "error",
            content: "Permission denied: Only Global Admins may stop DM execution.",
          },
        };
      }
      const customRes = await this.onStreamingStop?.({
        scope: "dm",
        operatorId,
        ...(rawOpenId ? { openId: rawOpenId } : {}),
        ...(rawChatId ? { chatId: rawChatId } : {}),
        event,
      });
      return customRes ?? { toast: { type: "info", content: "Stopped current execution" } };
    }

    const isMaintainer = rawChatId
      ? await this.roleSync.isChatMaintainerLive(rawChatId, operatorId)
      : false;
    if (!isMaintainer) {
      return {
        toast: {
          type: "error",
          content: "Permission denied: Only a Group Maintainer may stop initialization.",
        },
      };
    }
    const unboundCanonical =
      rawChatId && rawThreadId
        ? this.getUnboundAliasMap(rawChatId).get(rawThreadId) ?? rawThreadId
        : rawThreadId || undefined;
    const customRes = await this.onStreamingStop?.({
      scope: "unbound_group",
      operatorId,
      ...(rawChatId ? { chatId: rawChatId } : {}),
      ...(unboundCanonical ? { threadId: unboundCanonical } : {}),
      event,
    });
    return customRes ?? { toast: { type: "info", content: "Stopped current execution" } };
  }

  async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse | undefined> {
    const action = typeof event.action?.value?.action === "string" ? event.action.value.action : "";
    if (action === STREAMING_CARD_ACTIONS.STOP) {
      return this.handleStreamingStopAction(event);
    }
    return undefined;
  }

  async handleIncomingEvent(event: FeishuIncomingMessageEvent): Promise<MessageRouteOutcome> {
    const messageId = event.message?.message_id?.trim() ?? "";
    if (!messageId) {
      return { kind: "ignored_duplicate", messageId: "" };
    }

    const feishuConfig = await this.store.readFeishuConfig();
    const botOpenId = await this.resolveBotOpenId(feishuConfig);
    const senderId = event.sender?.sender_id?.open_id?.trim() ?? "";
    const senderType = event.sender?.sender_type?.trim().toLowerCase() ?? "";
    if (
      !senderId ||
      senderType === "app" ||
      senderType === "bot" ||
      (botOpenId && senderId === botOpenId)
    ) {
      return { kind: "ignored_self_or_bot", messageId };
    }

    const chatId = event.message.chat_id?.trim() ?? "";
    const createTimeMs = parseFeishuCreateTimeMs(event.message.create_time);
    const timestamp = new Date(createTimeMs).toISOString();

    if (event.message.chat_type === "p2p") {
      if (this.checkAndRecordDedup("p2p", event.event_id, messageId)) {
        return { kind: "ignored_duplicate", messageId };
      }
      const parsed = parseIncomingFeishuMessage(event, botOpenId);
      if (this.onDirectMessage) {
        await this.onDirectMessage({
          projectId: "",
          chatId,
          messageId,
          createTimeMs,
          senderId,
          text: parsed.cleanText || parsed.rawText,
          timestamp,
        });
        return { kind: "routed_dm", messageId, chatId, senderId };
      }
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const boundProject = await this.findProjectByChatId(chatId);
    if (boundProject) {
      return this.handleIncomingMessage(boundProject.name, event);
    }

    if (this.checkAndRecordDedup(`unbound:${chatId}`, event.event_id, messageId)) {
      return { kind: "ignored_duplicate", messageId };
    }

    const parsed = parseIncomingFeishuMessage(event, botOpenId);
    const rawThreadId = event.message.thread_id?.trim() || undefined;
    const rawRootId = event.message.root_id?.trim() || undefined;
    const unboundAliases = this.getUnboundAliasMap(chatId);
    let existingUnboundThreadId =
      (rawThreadId ? unboundAliases.get(rawThreadId) : undefined) ??
      (rawRootId ? unboundAliases.get(rawRootId) : undefined);

    if (!existingUnboundThreadId && (rawThreadId || rawRootId)) {
      const recoveredThreadId = this.findPersistedUnboundThread(chatId, rawThreadId, rawRootId);
      if (recoveredThreadId) {
        this.seedUnboundThread(chatId, recoveredThreadId, rawRootId);
        if (rawThreadId) {
          this.registerUnboundThreadAlias(chatId, rawThreadId, recoveredThreadId);
        }
        existingUnboundThreadId = recoveredThreadId;
      }
    }

    if (!existingUnboundThreadId && !parsed.isBotMention) {
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const replyTargetId = rawRootId ?? messageId;

    const isMaintainer = await this.roleSync.isChatMaintainerLive(chatId, senderId);
    if (!isMaintainer) {
      const replyRes = await this.sendThreadTextReply(
        undefined,
        replyTargetId,
        this.unboundNonAdminReplyMessage,
      );
      return {
        kind: "denied_unbound_non_admin",
        messageId,
        chatId,
        senderId,
        ...(replyRes?.replyMessageId ? { replyMessageId: replyRes.replyMessageId } : {}),
      };
    }

    const { canonicalThreadId, rootMessageId } = this.resolveOrBindThread(
      unboundAliases,
      this.getUnboundRootMap(chatId),
      existingUnboundThreadId,
      rawThreadId,
      rawRootId,
      messageId,
    );

    const turn: UnboundGroupTurn = {
      chatId,
      threadId: canonicalThreadId,
      rootMessageId,
      messageId,
      ...(event.event_id ? { eventId: event.event_id } : {}),
      senderId,
      isBotMention: parsed.isBotMention,
      text: parsed.cleanText,
      rawText: parsed.rawText,
      timestamp,
    };

    if (this.onUnboundGroupTurn) {
      await this.onUnboundGroupTurn(turn);
      return { kind: "routed_unbound_group", turn };
    }

    const botName = await this.getBotName?.();
    const replyRes = await this.sendThreadTextReply(
      undefined,
      replyTargetId,
      buildUnboundRepoPathPrompt(botName),
    );
    return {
      kind: "prompted_unbound_repo_path",
      messageId,
      chatId,
      senderId,
      reason: "Unbound group requires a project name or Git URL",
      ...(replyRes?.replyMessageId ? { replyMessageId: replyRes.replyMessageId } : {}),
    };
  }

  async handleIncomingMessage(
    projectId: string,
    event: FeishuIncomingMessageEvent,
  ): Promise<MessageRouteOutcome> {
    const messageId = event.message?.message_id?.trim() ?? "";
    if (!messageId) {
      return { kind: "ignored_duplicate", messageId: "" };
    }

    if (this.checkAndRecordDedup(projectId, event.event_id, messageId)) {
      return { kind: "ignored_duplicate", messageId };
    }

    const project = await this.store.getProject(projectId);
    if (!project) {
      throw new Error(`Unknown Feishu project "${projectId}"`);
    }

    const feishuConfig = await this.safeReadFeishuConfig();
    const botOpenId = await this.resolveBotOpenId(feishuConfig);

    const senderId = event.sender?.sender_id?.open_id?.trim() ?? "";
    const senderType = event.sender?.sender_type?.trim().toLowerCase() ?? "";
    if (
      !senderId ||
      senderType === "app" ||
      senderType === "bot" ||
      (botOpenId && senderId === botOpenId)
    ) {
      return { kind: "ignored_self_or_bot", messageId };
    }

    const parsed = parseIncomingFeishuMessage(event, botOpenId);
    const createTimeMs = parseFeishuCreateTimeMs(event.message.create_time);
    const timestamp = new Date(createTimeMs).toISOString();
    const chatId = event.message.chat_id?.trim() ?? "";

    if (event.message.chat_type === "p2p" && chatId !== project.chatId.trim()) {
      if (this.onDirectMessage) {
        await this.onDirectMessage({
          projectId,
          chatId,
          messageId,
          createTimeMs,
          senderId,
          text: parsed.cleanText || parsed.rawText,
          timestamp,
        });
      }
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    if (chatId !== project.chatId.trim()) {
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const aliases = this.getAliasMap(projectId);
    const roots = this.getRootMap(projectId);
    const rawThreadId = event.message.thread_id?.trim() || undefined;
    const rawRootId = event.message.root_id?.trim() || undefined;

    let existingCanonicalThreadId =
      (rawThreadId ? aliases.get(rawThreadId) : undefined) ??
      (rawRootId ? aliases.get(rawRootId) : undefined);

    if (!existingCanonicalThreadId && (rawThreadId || rawRootId)) {
      const recoveredThreadId = this.findPersistedProjectThread(projectId, rawThreadId, rawRootId);
      if (recoveredThreadId) {
        this.seedActiveThread(projectId, recoveredThreadId, rawRootId);
        if (rawThreadId) {
          this.registerThreadAlias(projectId, rawThreadId, recoveredThreadId);
        }
        existingCanonicalThreadId = recoveredThreadId;
      }
    }

    const senderName = this.roleSync.getKnownMemberName(projectId, senderId);

    if (!existingCanonicalThreadId && !parsed.isBotMention) {
      return { kind: "logged_main_group_chatter", messageId };
    }

    const senderRole: ProjectRole | null = await this.roleSync.resolveUserRole(projectId, senderId);
    if (!senderRole) {
      return { kind: "ignored_non_member", messageId, senderId };
    }

    const rawParentId = event.message.parent_id?.trim() || undefined;
    const messageType = event.message.message_type?.trim() || undefined;
    const normalizedMessageType = messageType?.toLowerCase() ?? "";
    const effectiveThreadRootId =
      rawRootId ?? (existingCanonicalThreadId ? roots.get(existingCanonicalThreadId) : undefined);
    const isExplicitQuote = Boolean(
      rawParentId &&
        rawParentId !== messageId &&
        (!existingCanonicalThreadId || rawParentId !== effectiveThreadRootId),
    );
    const hasDeliverableContent =
      parsed.cleanText.trim().length > 0 ||
      parsed.attachments.length > 0 ||
      isExplicitQuote;

    if (
      normalizedMessageType === "audio" ||
      (normalizedMessageType === "file" && parsed.attachments.length === 0) ||
      !hasDeliverableContent
    ) {
      return { kind: "ignored_unsupported_or_empty", messageId };
    }

    const { canonicalThreadId, rootMessageId } = this.resolveOrBindThread(
      aliases,
      roots,
      existingCanonicalThreadId,
      rawThreadId,
      rawRootId,
      messageId,
    );

    const turn: RoutedOrchestratorTurn = {
      projectId,
      chatId,
      threadId: canonicalThreadId,
      ...(rawThreadId ? { feishuThreadId: rawThreadId } : {}),
      rootMessageId,
      ...(rawParentId ? { parentMessageId: rawParentId } : {}),
      messageId,
      ...(messageType ? { messageType } : {}),
      ...(event.message.content !== undefined ? { rawContent: event.message.content } : {}),
      createTimeMs,
      senderId,
      ...(senderName ? { senderName } : {}),
      senderRole,
      isBotMention: parsed.isBotMention,
      isInitialization: false,
      isNewThread: !existingCanonicalThreadId,
      text: parsed.cleanText,
      rawText: parsed.rawText,
      segments: parsed.segments,
      hasAttachments: parsed.attachments.length > 0,
      timestamp,
    };

    await this.onOrchestratorTurn(turn);
    return { kind: "routed_to_orchestrator", turn };
  }

  async bindUnboundGroupProject(
    input: BindUnboundGroupProjectInput,
  ): Promise<BindUnboundGroupProjectResult> {
    const feishuConfig = this.store.readFeishuConfig
      ? await this.store.readFeishuConfig()
      : undefined;
    const isMaintainer = await this.roleSync.isChatMaintainerLive(input.chatId, input.senderId);
    if (!feishuConfig || !isMaintainer) {
      return {
        ok: false,
        reason: `Permission denied: ${DEFAULT_UNBOUND_NON_MAINTAINER_REPLY}`,
      };
    }

    const alreadyBound = await this.findProjectByChatId(input.chatId);
    if (alreadyBound) {
      return {
        ok: false,
        reason: `This group is already bound to project "${alreadyBound.name}".`,
      };
    }

    const parsedArgs = validateUnboundBindTarget({
      target: input.target,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    });
    if (!parsedArgs.ok) {
      return { ok: false, reason: parsedArgs.reason };
    }

    const existingProjects = await this.store.listProjects();
    const provisioned = await provisionManagedProjectRepository({
      parsedArgs,
      feishuConfig,
      existingProjects,
      specovoHome: this.store.homeDir,
    });
    if (!provisioned.ok) {
      return provisioned;
    }

    const projectId = parsedArgs.projectId;
    if (!this.store.writeProjectConfig) {
      throw new Error("FeishuProjectStoreAdapter does not implement writeProjectConfig");
    }

    const initialBinding: FeishuProjectBinding = {
      name: projectId,
      repoPath: provisioned.repoPath,
      chatId: input.chatId,
      maintainers: [input.senderId],
      members: [],
      initialized: true,
    };

    const createdProject = await this.store.writeProjectConfig(initialBinding);

    if (this.getClient(projectId)) {
      await this.roleSync.syncProjectRoles(projectId, {
        fallbackMaintainers: [input.senderId],
      });
    }

    const latestProject = (await this.store.getProject(projectId)) ?? createdProject;
    await this.onProjectRegistered?.(latestProject);

    const priorUnboundAliases = this.unboundThreadAliases.get(input.chatId);
    const priorUnboundRoots = this.unboundThreadRoots.get(input.chatId);
    this.unboundThreadAliases.delete(input.chatId);
    this.unboundThreadRoots.delete(input.chatId);

    this.checkAndRecordDedup(projectId, input.eventId, input.messageId);

    const rootMessageId = input.rootMessageId?.trim() || input.messageId;
    const canonicalThreadId = input.threadId?.trim() || `thread_${rootMessageId}`;
    const aliases = this.getAliasMap(projectId);
    const roots = this.getRootMap(projectId);
    if (priorUnboundAliases) {
      for (const [aliasKey, mappedThreadId] of priorUnboundAliases.entries()) {
        aliases.set(aliasKey, mappedThreadId);
      }
    }
    if (priorUnboundRoots) {
      for (const [threadKey, rootId] of priorUnboundRoots.entries()) {
        roots.set(threadKey, rootId);
      }
    }
    aliases.set(canonicalThreadId, canonicalThreadId);
    aliases.set(rootMessageId, canonicalThreadId);
    aliases.set(input.messageId, canonicalThreadId);
    roots.set(canonicalThreadId, rootMessageId);

    const senderName = this.roleSync.getKnownMemberName(projectId, input.senderId);
    const text = input.originalText?.trim() || input.target;
    const resolvedTimestamp = input.timestamp ?? new Date().toISOString();
    const turn: RoutedOrchestratorTurn = {
      projectId,
      chatId: input.chatId,
      threadId: canonicalThreadId,
      ...(input.threadId?.trim().startsWith("omt_")
        ? { feishuThreadId: input.threadId.trim() }
        : {}),
      rootMessageId,
      messageId: input.messageId,
      createTimeMs: parseFeishuCreateTimeMs(undefined, resolvedTimestamp),
      senderId: input.senderId,
      ...(senderName ? { senderName } : {}),
      senderRole: "Maintainer",
      isBotMention: true,
      isInitialization: false,
      isNewThread: false,
      text,
      rawText: input.rawText ?? text,
      timestamp: resolvedTimestamp,
    };

    if (!input.deferOnboardingTurn) {
      await this.onOrchestratorTurn(turn);
    }
    return {
      ok: true,
      projectId,
      repoPath: provisioned.repoPath,
      ...(provisioned.currentBranch ? { currentBranch: provisioned.currentBranch } : {}),
      turn,
    };
  }

  private resolveOrBindThread(
    aliases: Map<string, string>,
    roots: Map<string, string>,
    existingCanonicalThreadId: string | undefined,
    rawThreadId: string | undefined,
    rawRootId: string | undefined,
    messageId: string,
  ): { canonicalThreadId: string; rootMessageId: string } {
    if (existingCanonicalThreadId) {
      const rootMessageId =
        roots.get(existingCanonicalThreadId) ?? rawRootId ?? existingCanonicalThreadId;
      if (rawThreadId) {
        aliases.set(rawThreadId, existingCanonicalThreadId);
      }
      if (rawRootId) {
        aliases.set(rawRootId, existingCanonicalThreadId);
      }
      return { canonicalThreadId: existingCanonicalThreadId, rootMessageId };
    }
    const rootMessageId = rawRootId ?? messageId;
    const canonicalThreadId = rawThreadId ?? `thread_${rootMessageId}`;
    aliases.set(canonicalThreadId, canonicalThreadId);
    aliases.set(rootMessageId, canonicalThreadId);
    aliases.set(messageId, canonicalThreadId);
    roots.set(canonicalThreadId, rootMessageId);
    return { canonicalThreadId, rootMessageId };
  }

  private getUnboundAliasMap(chatId: string): Map<string, string> {
    let map = this.unboundThreadAliases.get(chatId);
    if (!map) {
      map = new Map();
      this.unboundThreadAliases.set(chatId, map);
    }
    return map;
  }

  private getUnboundRootMap(chatId: string): Map<string, string> {
    let map = this.unboundThreadRoots.get(chatId);
    if (!map) {
      map = new Map();
      this.unboundThreadRoots.set(chatId, map);
    }
    return map;
  }

  private getAliasMap(projectId: string): Map<string, string> {
    let map = this.projectThreadAliases.get(projectId);
    if (!map) {
      map = new Map<string, string>();
      this.projectThreadAliases.set(projectId, map);
    }
    return map;
  }

  private getRootMap(projectId: string): Map<string, string> {
    let map = this.projectThreadRoots.get(projectId);
    if (!map) {
      map = new Map<string, string>();
      this.projectThreadRoots.set(projectId, map);
    }
    return map;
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

  private async safeReadFeishuConfig(): Promise<FeishuBotConfig | undefined> {
    try {
      return await this.store.readFeishuConfig();
    } catch {
      return undefined;
    }
  }

  private async resolveBotOpenId(feishuConfig?: FeishuBotConfig): Promise<string | undefined> {
    const fromCallback = (await this.getBotOpenId?.())?.trim();
    if (fromCallback) {
      return fromCallback;
    }
    return feishuConfig?.botOpenId?.trim() || undefined;
  }

  private async sendThreadTextReply(
    projectId: string | undefined,
    replyToMessageId: string,
    text: string,
  ): Promise<{ replyMessageId?: string; threadId?: string } | undefined> {
    const client = this.getClient(projectId ?? "");
    if (!client) {
      return undefined;
    }

    const response = (await client.im.message.reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: "text",
        reply_in_thread: true,
        content: JSON.stringify({ text }),
      },
    })) as {
      code?: number;
      msg?: string;
      data?: {
        message_id?: string;
        thread_id?: string;
      };
    };

    if (response.code !== undefined && response.code !== 0) {
      const scope = projectId ? `project "${projectId}"` : "unbound group";
      throw new Error(
        `Failed to send thread reply for ${scope}: ${response.msg ?? String(response.code)}`,
      );
    }

    return {
      ...(response.data?.message_id ? { replyMessageId: response.data.message_id } : {}),
      ...(response.data?.thread_id ? { threadId: response.data.thread_id } : {}),
    };
  }

  private resolveStorePaths(): SpecovoPaths | undefined {
    if (this.store.paths) {
      return this.store.paths;
    }
    const homeDir = this.store.homeDir?.trim();
    if (!homeDir) {
      return undefined;
    }
    try {
      return createSpecovoPaths(homeDir);
    } catch {
      return undefined;
    }
  }

  private buildThreadLookupCandidates(rawThreadId?: string, rawRootId?: string): string[] {
    const candidates: string[] = [];
    for (const candidate of [
      rawThreadId,
      rawRootId ? `thread_${rawRootId}` : undefined,
      rawRootId,
    ]) {
      if (candidate && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
    return candidates;
  }

  private findPersistedUnboundThread(
    chatId: string,
    rawThreadId?: string,
    rawRootId?: string,
  ): string | undefined {
    const candidates = this.buildThreadLookupCandidates(rawThreadId, rawRootId);
    if (this.store.hasPersistedThread) {
      for (const candidate of candidates) {
        if (
          this.store.hasPersistedThread({
            scope: "unbound",
            chatId,
            threadId: candidate,
          })
        ) {
          return candidate;
        }
      }
      return undefined;
    }

    const paths = this.resolveStorePaths();
    if (!paths) {
      return undefined;
    }
    for (const candidate of candidates) {
      try {
        const encodedKey = encodeDurableSessionKey(`${chatId}:${candidate}`, "unboundThreadKey");
        const mainJsonl = path.join(paths.unboundDurableDir(encodedKey), "main.jsonl");
        if (fs.existsSync(mainJsonl)) {
          return candidate;
        }
      } catch {
        // Ignore invalid durable keys or boundary errors and continue probing.
      }
    }
    return undefined;
  }

  private findPersistedProjectThread(
    projectId: string,
    rawThreadId?: string,
    rawRootId?: string,
  ): string | undefined {
    const candidates = this.buildThreadLookupCandidates(rawThreadId, rawRootId);
    if (this.store.hasPersistedThread) {
      for (const candidate of candidates) {
        if (
          this.store.hasPersistedThread({
            scope: "project",
            projectId,
            threadId: candidate,
          })
        ) {
          return candidate;
        }
      }
      return undefined;
    }

    const paths = this.resolveStorePaths();
    if (!paths) {
      return undefined;
    }
    for (const candidate of candidates) {
      try {
        const mainJsonl = path.join(paths.threadDurableDir(projectId, candidate), "main.jsonl");
        if (fs.existsSync(mainJsonl)) {
          return candidate;
        }
      } catch {
        // Ignore invalid durable keys or boundary errors and continue probing.
      }
    }
    return undefined;
  }

  hasProcessedMessage(scopeKey: string, messageId: string): boolean {
    const cleanMsg = messageId.trim();
    if (!cleanMsg) {
      return false;
    }
    return (
      this.seenMessageIds.has(`${scopeKey}:${cleanMsg}`) ||
      this.seenMessageIds.has(`${scopeKey}:msg:${cleanMsg}`)
    );
  }

  recordProcessedMessage(scopeKey: string, messageId: string): void {
    const cleanMsg = messageId.trim();
    if (!cleanMsg) {
      return;
    }
    this.recordDedup(`${scopeKey}:${cleanMsg}`);
    this.recordDedup(`${scopeKey}:msg:${cleanMsg}`);
  }

  private checkAndRecordDedup(
    scopeKey: string,
    eventId: string | undefined,
    messageId: string,
  ): boolean {
    const dedupKey = `${scopeKey}:${eventId?.trim() || messageId}`;
    const msgDedupKey = `${scopeKey}:msg:${messageId}`;
    if (this.seenMessageIds.has(dedupKey) || this.seenMessageIds.has(msgDedupKey)) {
      return true;
    }
    this.recordDedup(dedupKey);
    this.recordDedup(msgDedupKey);
    return false;
  }

  private recordDedup(key: string): void {
    if (this.seenMessageIds.size >= this.dedupMaxEntries) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) {
        this.seenMessageIds.delete(oldest);
      }
    }
    this.seenMessageIds.add(key);
  }
}

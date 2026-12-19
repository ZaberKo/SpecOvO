import type {
  ChatLogEntry,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  MessageRouteOutcome,
  ProjectRole,
  RoutedOrchestratorTurn,
} from "../types.js";
import type { GroupRoleSynchronizer } from "./role-sync.js";

export const DEFAULT_PRE_INIT_BLOCK_REPLY =
  "This project is awaiting initial Spec setup by a Project Maintainer. Once baseline specifications are initialized and approved, team members can submit requests via @Bot.";

export interface DirectMessageEvent {
  projectId: string;
  chatId: string;
  messageId: string;
  senderId: string;
  text: string;
  timestamp: string;
}

export interface FeishuThreadRouterOptions {
  store: FeishuProjectStoreAdapter;
  roleSync: GroupRoleSynchronizer;
  getClient: (projectId: string) => FeishuSdkClient | undefined;
  onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  preInitBlockMessage?: string;
  dedupMaxEntries?: number;
}

interface ParsedMessageContent {
  rawText: string;
  cleanText: string;
  isBotMention: boolean;
}

function extractPostPlainText(parsed: Record<string, unknown>): string {
  const blocks: unknown[] = [];
  if (Array.isArray(parsed.content)) {
    blocks.push(...parsed.content);
  } else {
    for (const localeVal of Object.values(parsed)) {
      if (
        localeVal &&
        typeof localeVal === "object" &&
        Array.isArray((localeVal as { content?: unknown }).content)
      ) {
        blocks.push(...((localeVal as { content: unknown[] }).content));
        break;
      }
    }
  }
  const parts: string[] = [];
  for (const paragraph of blocks) {
    if (!Array.isArray(paragraph)) {
      continue;
    }
    const lineParts: string[] = [];
    for (const node of paragraph) {
      if (!node || typeof node !== "object") {
        continue;
      }
      const record = node as Record<string, unknown>;
      if (typeof record.text === "string") {
        lineParts.push(record.text);
      } else if (record.tag === "at" && typeof record.user_name === "string") {
        lineParts.push(`@${record.user_name}`);
      }
    }
    if (lineParts.length > 0) {
      parts.push(lineParts.join(""));
    }
  }
  return parts.join("\n").trim();
}

function parseIncomingMessage(
  event: FeishuIncomingMessageEvent,
  botOpenId?: string,
): ParsedMessageContent {
  let rawText = "";
  try {
    const parsed = JSON.parse(event.message.content) as Record<string, unknown>;
    if (typeof parsed.text === "string") {
      rawText = parsed.text;
    } else if (event.message.message_type === "post") {
      rawText = extractPostPlainText(parsed);
    }
  } catch {
    rawText = event.message.content ?? "";
  }

  // Strip ASCII NUL bytes while preserving normal whitespace/newlines.
  rawText = rawText.replace(/\0/g, "").trim();

  const mentions = event.message.mentions ?? [];
  const normalizedBotId = botOpenId?.trim();
  const matchedMentionKeys = new Set<string>();
  let isBotMention = false;

  for (const mention of mentions) {
    const mentionOpenId = mention.id?.open_id?.trim();
    const matchesConfiguredBot =
      normalizedBotId !== undefined && normalizedBotId.length > 0
        ? mentionOpenId === normalizedBotId
        : Boolean(
            mentionOpenId?.includes("bot") ||
              mention.name?.toLowerCase().includes("bot") ||
              mention.name?.toLowerCase().includes("specovo"),
          );

    if (matchesConfiguredBot) {
      isBotMention = true;
      if (mention.key) {
        matchedMentionKeys.add(mention.key);
      }
    }
  }

  // Support plain `@Bot` prefix when `botOpenId` is unset in deterministic fixtures.
  if (!isBotMention && !normalizedBotId && /(?:^|\s)@bot\b/i.test(rawText)) {
    isBotMention = true;
  }

  let cleanText = rawText;
  for (const key of matchedMentionKeys) {
    cleanText = cleanText.split(key).join(" ");
  }
  if (isBotMention) {
    cleanText = cleanText.replace(/^\s*@bot\b[:\s,]*/i, "");
  }
  cleanText = cleanText.replace(/[ \t]{2,}/g, " ").trim();

  return {
    rawText,
    cleanText,
    isBotMention,
  };
}

function toIsoTimestamp(createTime?: string): string {
  if (createTime) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Unified `@Bot` sub-thread (`thread_id`) intake & follow-up router.
 * - Logs all bound group messages passively to `chat-log/`.
 * - Opens/routes `@Bot` sub-threads to persistent per-thread `Orchestrator` sessions.
 * - Routes subsequent replies inside active `thread_id`s without requiring `@Bot`.
 * - Politely blocks regular `Member` `@Bot` requests when `initialized === false`.
 */
export class FeishuThreadRouter {
  private readonly store: FeishuProjectStoreAdapter;
  private readonly roleSync: GroupRoleSynchronizer;
  private readonly getClient: (projectId: string) => FeishuSdkClient | undefined;
  private readonly onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  private readonly onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  private readonly preInitBlockMessage: string;
  private readonly dedupMaxEntries: number;

  private readonly seenMessageIds = new Set<string>();
  /** projectId -> Map<aliasId (thread_id or root message_id), canonicalThreadId> */
  private readonly projectThreadAliases = new Map<string, Map<string, string>>();
  /** projectId -> Map<canonicalThreadId, rootMessageId> */
  private readonly projectThreadRoots = new Map<string, Map<string, string>>();

  constructor(options: FeishuThreadRouterOptions) {
    this.store = options.store;
    this.roleSync = options.roleSync;
    this.getClient = options.getClient;
    this.onOrchestratorTurn = options.onOrchestratorTurn;
    this.onDirectMessage = options.onDirectMessage;
    this.preInitBlockMessage = options.preInitBlockMessage ?? DEFAULT_PRE_INIT_BLOCK_REPLY;
    this.dedupMaxEntries = options.dedupMaxEntries ?? 5_000;
  }

  /**
   * Seed existing active task `threadId`s (e.g. on service restart) so in-thread replies
   * resume durable `Orchestrator` sessions seamlessly without requiring `@Bot`.
   */
  seedActiveThread(projectId: string, threadId: string, rootMessageId?: string): void {
    const cleanThreadId = threadId.trim();
    if (!cleanThreadId) {
      return;
    }
    const aliases = this.getAliasMap(projectId);
    const roots = this.getRootMap(projectId);
    aliases.set(cleanThreadId, cleanThreadId);
    if (rootMessageId?.trim()) {
      aliases.set(rootMessageId.trim(), cleanThreadId);
      roots.set(cleanThreadId, rootMessageId.trim());
    } else if (!roots.has(cleanThreadId)) {
      roots.set(cleanThreadId, cleanThreadId);
    }
  }

  /**
   * Bind a Feishu-assigned `thread_id` returned by `im.message.reply` (`reply_in_thread: true`)
   * back to the canonical thread session opened by `rootMessageId`.
   */
  registerThreadAlias(projectId: string, aliasId: string, canonicalThreadId: string): void {
    const cleanAlias = aliasId.trim();
    const cleanCanonical = canonicalThreadId.trim();
    if (!cleanAlias || !cleanCanonical) {
      return;
    }
    this.getAliasMap(projectId).set(cleanAlias, cleanCanonical);
  }

  isManagedThread(projectId: string, threadOrRootId: string): boolean {
    return this.getAliasMap(projectId).has(threadOrRootId.trim());
  }

  /**
   * Handle an incoming Feishu `im.message.receive_v1` event for a specific project bot.
   */
  async handleIncomingMessage(
    projectId: string,
    event: FeishuIncomingMessageEvent,
  ): Promise<MessageRouteOutcome> {
    const messageId = event.message?.message_id?.trim() ?? "";
    if (!messageId) {
      return { kind: "ignored_duplicate", messageId: "" };
    }

    const dedupKey = `${projectId}:${event.event_id?.trim() || messageId}`;
    const msgDedupKey = `${projectId}:msg:${messageId}`;
    if (this.seenMessageIds.has(dedupKey) || this.seenMessageIds.has(msgDedupKey)) {
      return { kind: "ignored_duplicate", messageId };
    }
    this.recordDedup(dedupKey);
    this.recordDedup(msgDedupKey);

    const project = await this.store.getProject(projectId);
    if (!project) {
      throw new Error(`Unknown Feishu project "${projectId}"`);
    }

    const senderId = event.sender?.sender_id?.open_id?.trim() ?? "";
    if (
      !senderId ||
      event.sender?.sender_type === "app" ||
      (project.botOpenId && senderId === project.botOpenId.trim())
    ) {
      return { kind: "ignored_self_or_bot", messageId };
    }

    const parsed = parseIncomingMessage(event, project.botOpenId);
    const timestamp = toIsoTimestamp(event.message.create_time);
    const chatId = event.message.chat_id?.trim() ?? "";

    // Route P2P direct messages (e.g. Global Machine Admin DM shortcut) separately from project group chat.
    if (event.message.chat_type === "p2p" && chatId !== project.chatId) {
      if (this.onDirectMessage) {
        await this.onDirectMessage({
          projectId,
          chatId,
          messageId,
          senderId,
          text: parsed.cleanText || parsed.rawText,
          timestamp,
        });
      }
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    // Strict 1:1 Mode B group isolation: ignore events from any group other than `project.chatId`.
    if (chatId !== project.chatId) {
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const aliases = this.getAliasMap(projectId);
    const roots = this.getRootMap(projectId);
    const rawThreadId = event.message.thread_id?.trim() || undefined;
    const rawRootId = event.message.root_id?.trim() || undefined;

    const existingCanonicalThreadId =
      (rawThreadId ? aliases.get(rawThreadId) : undefined) ??
      (rawRootId ? aliases.get(rawRootId) : undefined);

    const senderName = this.roleSync.getKnownMemberName(projectId, senderId);
    const logThreadId = existingCanonicalThreadId ?? rawThreadId ?? rawRootId;

    // 1. Always append every human group message to `projects/<id>/chat-log/YYYY-MM-DD.jsonl`.
    const logEntry: ChatLogEntry = {
      messageId,
      ...(logThreadId ? { threadId: logThreadId } : {}),
      senderId,
      ...(senderName ? { senderName } : {}),
      isBotMention: parsed.isBotMention,
      text: parsed.rawText,
      timestamp,
    };
    await this.store.appendChatLog(projectId, logEntry);

    // 2. If this message is neither inside an active SpecOvO thread nor mentions `@Bot`,
    //    keep it as passive `chat-log/` history and do NOT trigger `Orchestrator`.
    if (!existingCanonicalThreadId && !parsed.isBotMention) {
      return { kind: "logged_main_group_chatter", messageId };
    }

    // 3. Verify sender's live group role (`Maintainer` vs `Member`). Fail-closed for unknown senders.
    const senderRole: ProjectRole | null = await this.roleSync.resolveUserRole(projectId, senderId);
    if (!senderRole) {
      return { kind: "ignored_non_member", messageId, senderId };
    }

    // 4. Pre-initialization gate (`initialized === false`): strictly restrict `@Bot` and init threads to `Maintainer`s.
    if (!project.initialized && senderRole !== "Maintainer") {
      if (parsed.isBotMention) {
        const replyTargetId = rawRootId ?? messageId;
        const replyRes = await this.sendPreInitBlockerReply(projectId, replyTargetId);
        return {
          kind: "blocked_pre_init_member",
          messageId,
          threadId: replyRes?.threadId ?? rawThreadId ?? replyTargetId,
          ...(replyRes?.replyMessageId ? { replyMessageId: replyRes.replyMessageId } : {}),
        };
      }
      return { kind: "logged_main_group_chatter", messageId };
    }

    // 5. Establish or reuse canonical sub-thread (`thread_id`) and link any new Feishu `thread_id`/`root_id` aliases.
    let canonicalThreadId: string;
    let rootMessageId: string;

    if (existingCanonicalThreadId) {
      canonicalThreadId = existingCanonicalThreadId;
      rootMessageId = roots.get(canonicalThreadId) ?? rawRootId ?? canonicalThreadId;
      if (rawThreadId) {
        aliases.set(rawThreadId, canonicalThreadId);
      }
      if (rawRootId) {
        aliases.set(rawRootId, canonicalThreadId);
      }
    } else {
      // New `@Bot` intake opening a dedicated sub-thread.
      rootMessageId = rawRootId ?? messageId;
      canonicalThreadId = rawThreadId ?? `thread_${rootMessageId}`;
      aliases.set(canonicalThreadId, canonicalThreadId);
      aliases.set(rootMessageId, canonicalThreadId);
      aliases.set(messageId, canonicalThreadId);
      roots.set(canonicalThreadId, rootMessageId);
    }

    const turn: RoutedOrchestratorTurn = {
      projectId,
      chatId,
      threadId: canonicalThreadId,
      rootMessageId,
      messageId,
      senderId,
      ...(senderName ? { senderName } : {}),
      senderRole,
      isBotMention: parsed.isBotMention,
      isInitialization: !project.initialized,
      text: parsed.cleanText,
      rawText: parsed.rawText,
      timestamp,
    };

    await this.onOrchestratorTurn(turn);
    return { kind: "routed_to_orchestrator", turn };
  }

  private async sendPreInitBlockerReply(
    projectId: string,
    replyToMessageId: string,
  ): Promise<{ replyMessageId?: string; threadId?: string } | undefined> {
    const client = this.getClient(projectId);
    if (!client) {
      return undefined;
    }

    const response = (await client.im.message.reply({
      path: { message_id: replyToMessageId },
      data: {
        msg_type: "text",
        reply_in_thread: true,
        content: JSON.stringify({ text: this.preInitBlockMessage }),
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
      throw new Error(
        `Failed to send pre-initialization reply for project "${projectId}": ${response.msg ?? String(response.code)}`,
      );
    }

    return {
      ...(response.data?.message_id ? { replyMessageId: response.data.message_id } : {}),
      ...(response.data?.thread_id ? { threadId: response.data.thread_id } : {}),
    };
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

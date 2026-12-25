import { execFile } from "node:child_process";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  createSpecovoPaths,
  resolveReposDir,
  SAFE_IDENTIFIER_PATTERN,
  type SpecovoPaths,
} from "../../storage/paths.js";
import { STREAMING_CARD_ACTIONS } from "../cards/streaming-card.js";
import { sanitizeFeishuErrorMessage } from "../safe-error.js";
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
import type { GroupRoleSynchronizer } from "./role-sync.js";

const execFileAsync = promisify(execFile);

export function formatBotMention(botName?: string): string {
  const trimmed = botName?.trim();
  return trimmed ? `@${trimmed}` : "@<bot-name>";
}

export function buildPreInitBlockReply(botName?: string): string {
  return `This project is awaiting initial Spec setup by a Project Maintainer. Once baseline specifications are initialized and approved, team members can submit requests by mentioning ${formatBotMention(botName)}.`;
}

export function buildUnboundRepoPathPrompt(botName?: string): string {
  const mention = formatBotMention(botName);
  return `To bind this Feishu/Lark group to a project, simply tell ${mention} a project name (to create a new repository) or a remote Git URL (https://..., ssh://..., or git@...).`;
}

export const DEFAULT_PRE_INIT_BLOCK_REPLY = buildPreInitBlockReply();

export const DEFAULT_UNBOUND_NON_MAINTAINER_REPLY =
  "Initializing a new SpecOvO project group requires a Feishu Group Owner or Group Admin.";

export const DEFAULT_UNBOUND_NON_ADMIN_REPLY = DEFAULT_UNBOUND_NON_MAINTAINER_REPLY;

export const DEFAULT_UNBOUND_REPO_PATH_PROMPT = buildUnboundRepoPathPrompt();

const GIT_URL_PREFIXES = ["https://", "http://", "ssh://", "git@"] as const;
const FORMAL_BRANCH_NAME_PATTERN = /^[a-zA-Z0-9._/-]+$/;

export interface DirectMessageEvent {
  projectId: string;
  chatId: string;
  messageId: string;
  createTimeMs?: number;
  senderId: string;
  text: string;
  timestamp: string;
}

export interface BindUnboundGroupProjectInput {
  readonly chatId: string;
  readonly messageId: string;
  readonly rootMessageId?: string;
  readonly threadId?: string;
  readonly eventId?: string;
  readonly senderId: string;
  readonly target: string;
  readonly projectId?: string;
  readonly originalText?: string;
  readonly rawText?: string;
  readonly timestamp?: string;
  /** When true, skips awaiting `onOrchestratorTurn` inline and returns `turn` for sequential handoff. */
  readonly deferOnboardingTurn?: boolean;
}

export type BindUnboundGroupProjectResult =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly repoPath: string;
      readonly currentBranch?: string;
      readonly turn: RoutedOrchestratorTurn;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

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
  preInitBlockMessage?: string;
  unboundNonAdminReplyMessage?: string;
  dedupMaxEntries?: number;
}

export type ParsedUnboundBindArgs =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly gitUrl?: string;
      readonly explicitId?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

interface ParsedMessageContent {
  rawText: string;
  cleanText: string;
  isBotMention: boolean;
}

export function normalizeRepoComparisonPath(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function doRepoPathsOverlap(repoPathA: string, repoPathB: string): boolean {
  const normA = normalizeRepoComparisonPath(repoPathA);
  const normB = normalizeRepoComparisonPath(repoPathB);
  if (normA === normB) {
    return true;
  }
  const prefixA = normA.endsWith(path.sep) ? normA : `${normA}${path.sep}`;
  const prefixB = normB.endsWith(path.sep) ? normB : `${normB}${path.sep}`;
  return normA.startsWith(prefixB) || normB.startsWith(prefixA);
}

function looksLikeHostFilesystemPath(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("~/") ||
    token === "~" ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("..")
  );
}

function deriveProjectIdFromGitUrl(gitUrl: string): string {
  const cleaned = gitUrl.trim().replace(/[/?#]+$/, "");
  const lastSegment = cleaned.split(/[/:]/).filter(Boolean).pop() ?? "project";
  return sanitizeDerivedProjectId(lastSegment);
}

function isFormalGitUrlToken(token: string): boolean {
  if (token.startsWith("-")) {
    return false;
  }
  for (const prefix of GIT_URL_PREFIXES) {
    if (token.startsWith(prefix) && token.length > prefix.length) {
      return true;
    }
  }
  return false;
}

function isValidGitBranchRef(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//")
  ) {
    return false;
  }
  return FORMAL_BRANCH_NAME_PATTERN.test(branch);
}

/**
 * Deterministically validates zero-path project binding arguments extracted from natural
 * language (rejecting host filesystem paths, `file://`, `..`, and CLI option injection):
 * - `target`: either a safe project identifier (`SAFE_IDENTIFIER_PATTERN`) or a remote Git URL (`https://`, `http://`, `ssh://`, `git@`)
 * - `projectId` (optional): explicit project name override
 */
export function validateUnboundBindTarget(input: {
  readonly target: string;
  readonly projectId?: string;
}): ParsedUnboundBindArgs {
  const target = input.target.trim();
  const explicitId = input.projectId?.trim() || undefined;

  if (!target) {
    return { ok: false, reason: "Missing project name or Git URL" };
  }
  if (target.startsWith("-")) {
    return { ok: false, reason: `Unsupported option-like target "${target}"` };
  }
  if (/\s/.test(target)) {
    return {
      ok: false,
      reason: "Project name or Git URL must not contain whitespace",
    };
  }

  if (explicitId !== undefined) {
    try {
      assertSafeIdentifier(explicitId, "project");
    } catch {
      return {
        ok: false,
        reason: `Invalid project name "${explicitId}": must match ${SAFE_IDENTIFIER_PATTERN.source}`,
      };
    }
  }

  if (isFormalGitUrlToken(target)) {
    const projectId = explicitId ?? deriveProjectIdFromGitUrl(target);
    return {
      ok: true,
      projectId,
      gitUrl: target,
      ...(explicitId !== undefined ? { explicitId } : {}),
    };
  }

  if (looksLikeHostFilesystemPath(target)) {
    return {
      ok: false,
      reason:
        "Server filesystem paths cannot be specified from Feishu/Lark chat; provide a project name (to create a new repo) or a remote Git URL instead",
    };
  }

  try {
    const validatedName = assertSafeIdentifier(target, "project");
    const projectId = explicitId ?? validatedName;
    return {
      ok: true,
      projectId,
      ...(explicitId !== undefined ? { explicitId } : {}),
    };
  } catch {
    return {
      ok: false,
      reason: `Invalid project name "${target}": must match ${SAFE_IDENTIFIER_PATTERN.source} (or provide a Git URL starting with https://, ssh://, or git@)`,
    };
  }
}

function resolveTildeLocalPath(rawLocalPath: string): string {
  const expanded = rawLocalPath.startsWith("~/")
    ? path.join(os.homedir(), rawLocalPath.slice(2))
    : rawLocalPath;
  return path.resolve(expanded);
}

function sanitizeDerivedProjectId(repoPath: string): string {
  const rawBase = path.basename(repoPath);
  const withoutGitSuffix =
    rawBase.endsWith(".git") && rawBase.length > 4 ? rawBase.slice(0, -4) : rawBase;
  const replaced = withoutGitSuffix
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/[-._]+$/, "");
  const candidate = (replaced.length > 0 ? replaced : "project").slice(0, 116);
  return assertSafeIdentifier(candidate, "projectId");
}

function allocateUniqueProjectId(baseId: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(baseId)) {
    return baseId;
  }
  let suffix = 2;
  while (existingIds.has(`${baseId}-${suffix}`)) {
    suffix += 1;
  }
  return assertSafeIdentifier(`${baseId}-${suffix}`, "projectId");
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

export interface ParsedFeishuMessageContent {
  rawText: string;
  cleanText: string;
  isBotMention: boolean;
}

export function parseFeishuMessageContent(
  input: {
    readonly messageType?: string;
    readonly content?: string;
    readonly mentions?: ReadonlyArray<{
      readonly key?: string;
      readonly id?: string | { readonly open_id?: string };
      readonly name?: string;
    }>;
  },
  botOpenId?: string,
): ParsedFeishuMessageContent {
  let rawText = "";
  const rawContent = input.content ?? "";
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (typeof parsed.text === "string") {
      rawText = parsed.text;
    } else if (input.messageType === "post") {
      rawText = extractPostPlainText(parsed);
    }
  } catch {
    rawText = rawContent;
  }

  // Strip ASCII NUL bytes while preserving normal whitespace/newlines.
  rawText = rawText.replace(/\0/g, "").trim();

  const mentions = input.mentions ?? [];
  const normalizedBotId = botOpenId?.trim();
  const matchedMentionKeys = new Set<string>();
  let isBotMention = false;

  for (const mention of mentions) {
    const mentionOpenId =
      typeof mention.id === "string"
        ? mention.id.trim()
        : mention.id?.open_id?.trim();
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

function parseIncomingMessage(
  event: FeishuIncomingMessageEvent,
  botOpenId?: string,
): ParsedFeishuMessageContent {
  return parseFeishuMessageContent(
    {
      messageType: event.message.message_type,
      content: event.message.content,
      mentions: event.message.mentions,
    },
    botOpenId,
  );
}

export function parseFeishuCreateTimeMs(
  createTime?: string,
  fallbackIso?: string,
  fallbackNowMs: number = Date.now(),
): number {
  if (createTime) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.floor(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
    }
  }
  if (fallbackIso) {
    const parsed = Date.parse(fallbackIso);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return Math.max(0, Math.floor(fallbackNowMs));
}

function toIsoTimestamp(createTime?: string): string {
  return new Date(parseFeishuCreateTimeMs(createTime)).toISOString();
}

function isGlobalAdmin(feishuConfig: FeishuBotConfig, senderId: string): boolean {
  return feishuConfig.globalAdmins.some((adminId) => adminId.trim() === senderId);
}

/**
 * Unified `@Bot` sub-thread (`thread_id`) intake, multi-group dispatcher & unbound-group
 * `globalAdmins` repository registration router.
 * - Ignores unmentioned main-group chatter without writing local JSONL files.
 * - Routes bound groups 1:1 by `project.jsonc` `chatId`.
 * - Rejects non-`globalAdmin` `@Bot` bind attempts in unbound groups without touching disk.
 * - Allows `globalAdmins` to register a local or clonable Git repository directly from an unbound group.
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
  private readonly preInitBlockMessage?: string;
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
    this.preInitBlockMessage = options.preInitBlockMessage;
    this.unboundNonAdminReplyMessage =
      options.unboundNonAdminReplyMessage ?? DEFAULT_UNBOUND_NON_ADMIN_REPLY;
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

  /**
   * Seed an unbound-group onboarding `threadId` (e.g. on service restart) so in-thread
   * replies resume durable unbound sessions seamlessly without requiring `@Bot`.
   */
  seedUnboundThread(chatId: string, threadId: string, rootMessageId?: string): void {
    const cleanChatId = chatId.trim();
    const cleanThreadId = threadId.trim();
    if (!cleanChatId || !cleanThreadId) {
      return;
    }
    const aliases = this.getUnboundAliasMap(cleanChatId);
    const roots = this.getUnboundRootMap(cleanChatId);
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

  /**
   * Bind a Feishu-assigned `thread_id` in an unbound group so follow-up replies inside
   * that onboarding thread route naturally without re-mentioning `@Bot`.
   */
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

  /**
   * Resolves any Feishu `thread_id` or `message_id` alias back to the canonical thread ID
   * tracked for `projectId` (or returns `threadOrAliasId` trimmed when already canonical).
   */
  resolveCanonicalThreadId(projectId: string, threadOrAliasId: string): string | undefined {
    const clean = threadOrAliasId.trim();
    if (!clean) {
      return undefined;
    }
    return this.getAliasMap(projectId).get(clean) ?? clean;
  }

  /**
   * Routes `STREAMING_CARD_ACTIONS.STOP` (`stream.stop`) callbacks with live RBAC verification
   * (any bound-group Member/Maintainer in bound groups, Global Admin in DM, Group Maintainer
   * in unbound groups) and canonical thread resolution.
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
      if (!feishuConfig || !isGlobalAdmin(feishuConfig, operatorId)) {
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

    // `unbound_group`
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
    const unboundCanonical = rawChatId && rawThreadId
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

  /**
   * Handles streaming card callbacks dispatched through the thread router.
   */
  async handleCardAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse | undefined> {
    const action = typeof event.action?.value?.action === "string" ? event.action.value.action : "";
    if (action === STREAMING_CARD_ACTIONS.STOP) {
      return this.handleStreamingStopAction(event);
    }
    return undefined;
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

  /**
   * Dispatch an incoming `im.message.receive_v1` event received on the single global Feishu Bot:
   * - `p2p` direct messages invoke `onDirectMessage` (`projectId: ""`)
   * - bound project groups route to `handleIncomingMessage(project.id, event)`
   * - unbound groups handle `globalAdmins`-gated repository binding on `@Bot` mentions
   */
  async handleIncomingEvent(event: FeishuIncomingMessageEvent): Promise<MessageRouteOutcome> {
    const messageId = event.message?.message_id?.trim() ?? "";
    if (!messageId) {
      return { kind: "ignored_duplicate", messageId: "" };
    }

    const feishuConfig = await this.store.readFeishuConfig();
    const botOpenId = await this.resolveBotOpenId(feishuConfig);
    const senderId = event.sender?.sender_id?.open_id?.trim() ?? "";
    if (
      !senderId ||
      event.sender?.sender_type === "app" ||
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
      const parsed = parseIncomingMessage(event, botOpenId);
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

    // Unbound Feishu group (`chatId` not present in any `projects/*/project.jsonc`).
    if (this.checkAndRecordDedup(`unbound:${chatId}`, event.event_id, messageId)) {
      return { kind: "ignored_duplicate", messageId };
    }

    const parsed = parseIncomingMessage(event, botOpenId);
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

    // Strict fail-closed live Group Maintainer check (Owner / Group Admin via `im.v1.chat.get`)
    // BEFORE exposing initialization conversation or touching disk.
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

    const unboundRoots = this.getUnboundRootMap(chatId);
    let canonicalThreadId: string;
    let rootMessageId: string;
    if (existingUnboundThreadId) {
      canonicalThreadId = existingUnboundThreadId;
      rootMessageId = unboundRoots.get(canonicalThreadId) ?? rawRootId ?? canonicalThreadId;
      if (rawThreadId) unboundAliases.set(rawThreadId, canonicalThreadId);
      if (rawRootId) unboundAliases.set(rawRootId, canonicalThreadId);
    } else {
      rootMessageId = rawRootId ?? messageId;
      canonicalThreadId = rawThreadId ?? `thread_${rootMessageId}`;
      unboundAliases.set(canonicalThreadId, canonicalThreadId);
      unboundAliases.set(rootMessageId, canonicalThreadId);
      unboundAliases.set(messageId, canonicalThreadId);
      unboundRoots.set(canonicalThreadId, rootMessageId);
    }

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

  /**
   * Handle an incoming Feishu `im.message.receive_v1` event for a specific bound project.
   */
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
    if (
      !senderId ||
      event.sender?.sender_type === "app" ||
      (botOpenId && senderId === botOpenId)
    ) {
      return { kind: "ignored_self_or_bot", messageId };
    }

    const parsed = parseIncomingMessage(event, botOpenId);
    const createTimeMs = parseFeishuCreateTimeMs(event.message.create_time);
    const timestamp = new Date(createTimeMs).toISOString();
    const chatId = event.message.chat_id?.trim() ?? "";

    // Route P2P direct messages separately from project group chat.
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

    // Strict 1:1 group isolation: ignore events from any group other than `project.chatId`.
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

    // 1. If this message is neither inside an active SpecOvO thread nor mentions `@Bot`,
    //    ignore unmentioned main-group chatter without writing local JSONL files.
    if (!existingCanonicalThreadId && !parsed.isBotMention) {
      return { kind: "logged_main_group_chatter", messageId };
    }

    // 2. Verify sender's live group role (`Maintainer` vs `Member`).
    //    All bound-group members (`Maintainer` and `Member`) are trusted developers with equal
    //    `@<actual-bot-name>` sub-thread access (zero `initialized: false` lockout).
    const senderRole: ProjectRole | null = await this.roleSync.resolveUserRole(projectId, senderId);
    if (!senderRole) {
      return { kind: "ignored_non_member", messageId, senderId };
    }

    // 3. Establish or reuse canonical sub-thread (`thread_id`) and link any Feishu `thread_id`/`root_id` aliases.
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
      ...(rawThreadId ? { feishuThreadId: rawThreadId } : {}),
      rootMessageId,
      messageId,
      createTimeMs,
      senderId,
      ...(senderName ? { senderName } : {}),
      senderRole,
      isBotMention: parsed.isBotMention,
      isInitialization: false,
      isNewThread: !existingCanonicalThreadId,
      text: parsed.cleanText,
      rawText: parsed.rawText,
      timestamp,
    };

    await this.onOrchestratorTurn(turn);
    return { kind: "routed_to_orchestrator", turn };
  }

  /**
   * Deterministically binds an unbound Feishu group to a zero-path managed project
   * repository (`<reposDir>/<projectId>`), re-verifying live Group `Maintainer`
   * authority (`im.v1.chat.get` `owner_id` / `chat_managers`), rejecting host filesystem
   * paths, initializing/cloning Git, persisting `project.jsonc` (`initialized: true`),
   * syncing roles, pinning the Linear-grade Dashboard Card + top `chat_tab` Board Doc,
   * and promoting the active thread into the bound project.
   */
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

    let reposDir: string;
    let resolvedRepoPath: string;
    try {
      reposDir = resolveReposDir(feishuConfig.reposDir, this.store.homeDir);
      resolvedRepoPath = assertPathWithinBoundary(
        reposDir,
        path.join(reposDir, parsedArgs.projectId),
      );
    } catch (err) {
      return {
        ok: false,
        reason:
          err instanceof Error
            ? sanitizeFeishuErrorMessage(err)
            : "Managed workspace root configuration is invalid",
      };
    }

    const existingProjects = await this.store.listProjects();
    if (existingProjects.some((existing) => existing.name === parsedArgs.projectId)) {
      return {
        ok: false,
        reason: `Project "${parsedArgs.projectId}" is already registered to another group; pick a different project name.`,
      };
    }
    for (const existing of existingProjects) {
      if (doRepoPathsOverlap(resolvedRepoPath, existing.repoPath)) {
        return {
          ok: false,
          reason: `Project "${parsedArgs.projectId}" overlaps existing project "${existing.name}".`,
        };
      }
    }

    // Resolve or provision `<reposDir>/<project>` strictly inside the managed workspace root.
    let targetExists = false;
    try {
      const st = await fsp.stat(resolvedRepoPath);
      if (!st.isDirectory()) {
        return {
          ok: false,
          reason: `Managed entry for "${parsedArgs.projectId}" exists and is not a directory.`,
        };
      }
      targetExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return {
          ok: false,
          reason: `Unable to access managed workspace for "${parsedArgs.projectId}".`,
        };
      }
    }

    if (!targetExists) {
      await fsp.mkdir(reposDir, { recursive: true });
      if (parsedArgs.gitUrl) {
        try {
          await execFileAsync("git", ["clone", parsedArgs.gitUrl, resolvedRepoPath]);
        } catch {
          return {
            ok: false,
            reason: `Failed to clone Git repository for project "${parsedArgs.projectId}".`,
          };
        }
      } else {
        await fsp.mkdir(resolvedRepoPath, { recursive: true });
        try {
          await execFileAsync("git", ["-C", resolvedRepoPath, "init", "-b", "main"]);
        } catch {
          return {
            ok: false,
            reason: `Failed to initialize Git repository for project "${parsedArgs.projectId}".`,
          };
        }
      }
    } else if (parsedArgs.gitUrl) {
      return {
        ok: false,
        reason: `Managed workspace directory for "${parsedArgs.projectId}" already exists; omit the Git URL to bind the existing repository or choose a different project name.`,
      };
    } else {
      const entries = await fsp.readdir(resolvedRepoPath);
      if (entries.length === 0) {
        try {
          await execFileAsync("git", ["-C", resolvedRepoPath, "init", "-b", "main"]);
        } catch {
          return {
            ok: false,
            reason: `Failed to initialize Git repository for project "${parsedArgs.projectId}".`,
          };
        }
      }
    }

    // Re-verify isolation after resolving symlinks on the target directory.
    if (this.store.homeDir) {
      try {
        const realTarget = await fsp.realpath(resolvedRepoPath);
        assertTargetRepoIsolated(this.store.homeDir, realTarget);
        const realReposDir = await fsp.realpath(reposDir);
        assertPathWithinBoundary(realReposDir, realTarget);
      } catch (err) {
        return {
          ok: false,
          reason:
            err instanceof Error
              ? sanitizeFeishuErrorMessage(err)
              : "Target repository escapes managed workspace boundary",
        };
      }
    }
    for (const existing of existingProjects) {
      if (doRepoPathsOverlap(resolvedRepoPath, existing.repoPath)) {
        return {
          ok: false,
          reason: `Project "${parsedArgs.projectId}" overlaps existing project "${existing.name}".`,
        };
      }
    }

    // Verify `<resolvedRepoPath>` is a valid Git worktree.
    try {
      const { stdout } = await execFileAsync("git", [
        "-C",
        resolvedRepoPath,
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      if (stdout.trim() !== "true") {
        return {
          ok: false,
          reason: `Managed workspace for "${parsedArgs.projectId}" is not a Git worktree.`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Managed workspace for "${parsedArgs.projectId}" is not a valid Git repository.`,
      };
    }

    // Detect current checked-out branch purely as informational output (never persisted statically).
    let currentBranch: string | undefined;
    try {
      const { stdout } = await execFileAsync("git", [
        "-C",
        resolvedRepoPath,
        "symbolic-ref",
        "--short",
        "HEAD",
      ]);
      const detected = stdout.trim();
      if (detected && isValidGitBranchRef(detected)) {
        currentBranch = detected;
      }
    } catch {
      // Unborn or detached HEAD.
    }

    const projectId = parsedArgs.projectId;
    if (!this.store.writeProjectConfig) {
      throw new Error("FeishuProjectStoreAdapter does not implement writeProjectConfig");
    }

    const initialBinding: FeishuProjectBinding = {
      name: projectId,
      repoPath: resolvedRepoPath,
      chatId: input.chatId,
      maintainers: [input.senderId],
      members: [],
      initialized: true,
    };

    const createdProject = await this.store.writeProjectConfig(initialBinding);

    // Sync group roles from Feishu OpenAPI, preserving `senderId` in `maintainers`.
    if (this.getClient(projectId)) {
      await this.roleSync.syncProjectRoles(projectId, {
        fallbackMaintainers: [input.senderId],
      });
    }

    const latestProject = (await this.store.getProject(projectId)) ?? createdProject;
    await this.onProjectRegistered?.(latestProject);

    // Clear unbound-group temporary thread aliases and promote into the bound project.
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
      repoPath: resolvedRepoPath,
      ...(currentBranch ? { currentBranch } : {}),
      turn,
    };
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
    const maybePaths = (this.store as { paths?: SpecovoPaths }).paths;
    if (maybePaths) {
      return maybePaths;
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
    const paths = this.resolveStorePaths();
    if (!paths) {
      return undefined;
    }
    for (const candidate of this.buildThreadLookupCandidates(rawThreadId, rawRootId)) {
      try {
        const encodedKey = Buffer.from(`${chatId}:${candidate}`, "utf8").toString("base64url");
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
    const paths = this.resolveStorePaths();
    if (!paths) {
      return undefined;
    }
    let durableRoot: string;
    try {
      durableRoot = paths.durableDir(projectId);
    } catch {
      return undefined;
    }
    for (const candidate of this.buildThreadLookupCandidates(rawThreadId, rawRootId)) {
      try {
        const encodedThread = Buffer.from(candidate, "utf8").toString("base64url");
        const threadDir = assertPathWithinBoundary(
          durableRoot,
          path.join(durableRoot, encodedThread),
        );
        const mainJsonl = path.join(threadDir, "main.jsonl");
        if (fs.existsSync(mainJsonl)) {
          return candidate;
        }
      } catch {
        // Ignore invalid durable keys or boundary errors and continue probing.
      }
    }
    return undefined;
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

  /**
   * Checks whether `messageId` was already processed for `scopeKey` (`projectId` or `"p2p"`).
   */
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

  /**
   * Marks `messageId` as processed for `scopeKey` (`projectId` or `"p2p"`) so any delayed
   * duplicate `WSClient` event is ignored after startup offline catch-up.
   */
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

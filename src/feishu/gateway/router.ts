import { execFile } from "node:child_process";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  SAFE_IDENTIFIER_PATTERN,
} from "../../storage/paths.js";
import type {
  FeishuBotConfig,
  FeishuIncomingMessageEvent,
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  MessageRouteOutcome,
  ProjectRole,
  RoutedOrchestratorTurn,
} from "../types.js";
import type { GroupRoleSynchronizer } from "./role-sync.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_PRE_INIT_BLOCK_REPLY =
  "This project is awaiting initial Spec setup by a Project Maintainer. Once baseline specifications are initialized and approved, team members can submit requests via @Bot.";

export const DEFAULT_UNBOUND_NON_ADMIN_REPLY =
  "This Feishu group is not bound to a SpecOvO project yet. Binding a new repository requires a Global Admin (configured in feishu.jsonc globalAdmins) or running `specovo init` on the host.";

export const DEFAULT_UNBOUND_REPO_PATH_PROMPT =
  "To bind this Feishu group to a Git repository, supply a valid local repository path (for example `@Bot bind /abs/path/to/repo`) or a Git clone URL with a target path (`@Bot bind <git-url> /abs/target/path`). Optional flags: `--id <project-id>`, `--branch <base-branch>`.";

const GIT_URL_PREFIXES = ["https://", "http://", "ssh://", "git@", "file://"] as const;
const FORMAL_BRANCH_NAME_PATTERN = /^[a-zA-Z0-9._/-]+$/;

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
  getClient: (projectId?: string) => FeishuSdkClient | undefined;
  getBotOpenId?: () => string | undefined | Promise<string | undefined>;
  onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  onProjectRegistered?: (project: FeishuProjectBinding) => void | Promise<void>;
  preInitBlockMessage?: string;
  unboundNonAdminReplyMessage?: string;
  dedupMaxEntries?: number;
}

export type ParsedUnboundBindArgs =
  | {
      readonly ok: true;
      readonly localPath: string;
      readonly gitUrl?: string;
      readonly explicitId?: string;
      readonly explicitBranch?: string;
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

function isFormalLocalPathToken(token: string): boolean {
  return token.startsWith("/") || token.startsWith("~/");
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

function tokenizeWhitespaceArgs(input: string): { ok: true; tokens: string[] } | { ok: false; reason: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quoteChar: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quoteChar !== null) {
      if (ch === "\\" && quoteChar === '"' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quoteChar) {
        quoteChar = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      inToken = true;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quoteChar !== null) {
    return { ok: false, reason: "Unclosed quote in bind arguments" };
  }

  if (inToken) {
    tokens.push(current);
  }

  return { ok: true, tokens };
}

/**
 * Deterministically parses formal path/URL bind arguments from `cleanText` via
 * whitespace tokenization (zero natural-language regex heuristics):
 * - optional leading token `bind` or `init`
 * - optional `--id <id>` / `--id=<id>`
 * - optional `--branch <branch>` / `--branch=<branch>`
 * - `<localPath>` (`/...` or `~/...`) OR `<gitUrl> <targetLocalPath>`
 */
export function parseUnboundBindArguments(cleanText: string): ParsedUnboundBindArgs {
  const tokenized = tokenizeWhitespaceArgs(cleanText);
  if (!tokenized.ok) {
    return tokenized;
  }

  const tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return { ok: false, reason: "Missing repository path" };
  }

  let index = 0;
  if (tokens[0] === "bind" || tokens[0] === "init") {
    index = 1;
  }

  let explicitId: string | undefined;
  let explicitBranch: string | undefined;
  const positional: string[] = [];

  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "--id") {
      const next = tokens[index + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, reason: "Missing project identifier after --id" };
      }
      explicitId = next.trim();
      index += 2;
      continue;
    }
    if (token.startsWith("--id=")) {
      const val = token.slice("--id=".length).trim();
      if (!val || val.startsWith("-")) {
        return { ok: false, reason: "Missing project identifier after --id=" };
      }
      explicitId = val;
      index += 1;
      continue;
    }
    if (token === "--branch") {
      const next = tokens[index + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, reason: "Missing branch name after --branch" };
      }
      explicitBranch = next.trim();
      index += 2;
      continue;
    }
    if (token.startsWith("--branch=")) {
      const val = token.slice("--branch=".length).trim();
      if (!val || val.startsWith("-")) {
        return { ok: false, reason: "Missing branch name after --branch=" };
      }
      explicitBranch = val;
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return { ok: false, reason: `Unsupported option "${token}"` };
    }
    positional.push(token);
    index += 1;
  }

  if (explicitId !== undefined) {
    try {
      assertSafeIdentifier(explicitId, "projectId");
    } catch {
      return {
        ok: false,
        reason: `Invalid --id "${explicitId}": must match ${SAFE_IDENTIFIER_PATTERN.source}`,
      };
    }
  }

  if (explicitBranch !== undefined && !isValidGitBranchRef(explicitBranch)) {
    return {
      ok: false,
      reason: `Invalid --branch "${explicitBranch}"`,
    };
  }

  if (positional.length === 0) {
    return { ok: false, reason: "Missing repository path" };
  }

  if (positional.length === 1) {
    const localPath = positional[0]!;
    if (!isFormalLocalPathToken(localPath)) {
      return {
        ok: false,
        reason: "Repository path must start with `/` or `~/` (or supply `<git-url> /abs/target/path`)",
      };
    }
    return {
      ok: true,
      localPath,
      ...(explicitId !== undefined ? { explicitId } : {}),
      ...(explicitBranch !== undefined ? { explicitBranch } : {}),
    };
  }

  if (positional.length === 2) {
    const [gitUrl, targetLocalPath] = positional as [string, string];
    if (!isFormalGitUrlToken(gitUrl)) {
      return {
        ok: false,
        reason: "Git clone URL must start with https://, http://, ssh://, git@, or file://",
      };
    }
    if (!isFormalLocalPathToken(targetLocalPath)) {
      return {
        ok: false,
        reason: "Target clone directory must start with `/` or `~/`",
      };
    }
    return {
      ok: true,
      gitUrl,
      localPath: targetLocalPath,
      ...(explicitId !== undefined ? { explicitId } : {}),
      ...(explicitBranch !== undefined ? { explicitBranch } : {}),
    };
  }

  return {
    ok: false,
    reason: "Unexpected extra positional arguments; supply `<local-path>` or `<git-url> <target-local-path>`",
  };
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
  private readonly onOrchestratorTurn: (turn: RoutedOrchestratorTurn) => void | Promise<void>;
  private readonly onDirectMessage?: (dm: DirectMessageEvent) => void | Promise<void>;
  private readonly onProjectRegistered?: (project: FeishuProjectBinding) => void | Promise<void>;
  private readonly preInitBlockMessage: string;
  private readonly unboundNonAdminReplyMessage: string;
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
    this.getBotOpenId = options.getBotOpenId;
    this.onOrchestratorTurn = options.onOrchestratorTurn;
    this.onDirectMessage = options.onDirectMessage;
    this.onProjectRegistered = options.onProjectRegistered;
    this.preInitBlockMessage = options.preInitBlockMessage ?? DEFAULT_PRE_INIT_BLOCK_REPLY;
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
    const timestamp = toIsoTimestamp(event.message.create_time);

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
          senderId,
          text: parsed.cleanText || parsed.rawText,
          timestamp,
        });
      }
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const boundProject = await this.findProjectByChatId(chatId);
    if (boundProject) {
      return this.handleIncomingMessage(boundProject.id, event);
    }

    // Unbound Feishu group (`chatId` not present in any `projects/*/project.jsonc`).
    if (this.checkAndRecordDedup(`unbound:${chatId}`, event.event_id, messageId)) {
      return { kind: "ignored_duplicate", messageId };
    }

    const parsed = parseIncomingMessage(event, botOpenId);
    if (!parsed.isBotMention) {
      return { kind: "ignored_unbound_chat", messageId, chatId };
    }

    const replyTargetId = event.message.root_id?.trim() || messageId;

    // Strict fail-closed Global Admin check BEFORE inspecting or touching any filesystem path.
    if (!isGlobalAdmin(feishuConfig, senderId)) {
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

    return this.handleUnboundGlobalAdminRegistration({
      event,
      parsed,
      chatId,
      messageId,
      replyTargetId,
      senderId,
      timestamp,
    });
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
    const timestamp = toIsoTimestamp(event.message.create_time);
    const chatId = event.message.chat_id?.trim() ?? "";

    // Route P2P direct messages separately from project group chat.
    if (event.message.chat_type === "p2p" && chatId !== project.chatId.trim()) {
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

    // Strict 1:1 group isolation: ignore events from any group other than `project.chatId`.
    if (chatId !== project.chatId.trim()) {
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

    // 1. If this message is neither inside an active SpecOvO thread nor mentions `@Bot`,
    //    ignore unmentioned main-group chatter without writing local JSONL files.
    if (!existingCanonicalThreadId && !parsed.isBotMention) {
      return { kind: "logged_main_group_chatter", messageId };
    }

    // 2. Verify sender's live group role (`Maintainer` vs `Member`).
    //    While `project.initialized === false`, also treat `feishuConfig.globalAdmins` as `Maintainer`
    //    so a Global Admin who just registered the group can immediately drive onboarding.
    let senderRole: ProjectRole | null = await this.roleSync.resolveUserRole(projectId, senderId);
    if (!project.initialized && feishuConfig && isGlobalAdmin(feishuConfig, senderId)) {
      senderRole = "Maintainer";
    }
    if (!senderRole) {
      return { kind: "ignored_non_member", messageId, senderId };
    }

    // 3. Pre-initialization gate (`initialized === false`): restrict `@Bot` and init threads to `Maintainer`s.
    if (!project.initialized && senderRole !== "Maintainer") {
      if (parsed.isBotMention) {
        const replyTargetId = rawRootId ?? messageId;
        const replyRes = await this.sendThreadTextReply(
          projectId,
          replyTargetId,
          this.preInitBlockMessage,
        );
        return {
          kind: "blocked_pre_init_member",
          messageId,
          threadId: replyRes?.threadId ?? rawThreadId ?? replyTargetId,
          ...(replyRes?.replyMessageId ? { replyMessageId: replyRes.replyMessageId } : {}),
        };
      }
      return { kind: "logged_main_group_chatter", messageId };
    }

    // 4. Establish or reuse canonical sub-thread (`thread_id`) and link any Feishu `thread_id`/`root_id` aliases.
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

  private async handleUnboundGlobalAdminRegistration(params: {
    event: FeishuIncomingMessageEvent;
    parsed: ParsedMessageContent;
    chatId: string;
    messageId: string;
    replyTargetId: string;
    senderId: string;
    timestamp: string;
  }): Promise<MessageRouteOutcome> {
    const { event, parsed, chatId, messageId, replyTargetId, senderId, timestamp } = params;

    const promptInvalid = async (reason: string): Promise<MessageRouteOutcome> => {
      const replyText = `${reason}.\n${DEFAULT_UNBOUND_REPO_PATH_PROMPT}`;
      const replyRes = await this.sendThreadTextReply(undefined, replyTargetId, replyText);
      return {
        kind: "prompted_unbound_repo_path",
        messageId,
        chatId,
        senderId,
        reason,
        ...(replyRes?.replyMessageId ? { replyMessageId: replyRes.replyMessageId } : {}),
      };
    };

    const parsedArgs = parseUnboundBindArguments(parsed.cleanText);
    if (!parsedArgs.ok) {
      return promptInvalid(parsedArgs.reason);
    }

    const resolvedRepoPath = resolveTildeLocalPath(parsedArgs.localPath);
    if (resolvedRepoPath === path.parse(resolvedRepoPath).root) {
      return promptInvalid("Repository path must not point to filesystem root");
    }

    // Pre-validate SPECOVO_HOME boundary and existing repo overlaps BEFORE any git clone or disk write.
    if (this.store.homeDir) {
      try {
        assertTargetRepoIsolated(this.store.homeDir, resolvedRepoPath);
      } catch (err) {
        return promptInvalid(
          err instanceof Error ? err.message : "Target repository overlaps SPECOVO_HOME",
        );
      }
    }

    const existingProjects = await this.store.listProjects();
    for (const existing of existingProjects) {
      if (doRepoPathsOverlap(resolvedRepoPath, existing.repoPath)) {
        return promptInvalid(
          `Repository path "${resolvedRepoPath}" overlaps existing project "${existing.id}" (${existing.repoPath})`,
        );
      }
    }

    // Optional `git clone <gitUrl> <resolvedTarget>` when target directory does not exist yet.
    let targetExists = false;
    try {
      const st = await fsp.stat(resolvedRepoPath);
      if (!st.isDirectory()) {
        return promptInvalid(`Path "${resolvedRepoPath}" exists and is not a directory`);
      }
      targetExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return promptInvalid(`Unable to access repository path "${resolvedRepoPath}"`);
      }
    }

    if (!targetExists) {
      if (!parsedArgs.gitUrl) {
        return promptInvalid(`Directory "${resolvedRepoPath}" does not exist`);
      }
      try {
        await execFileAsync("git", ["clone", parsedArgs.gitUrl, resolvedRepoPath]);
      } catch {
        return promptInvalid(
          `Failed to clone Git repository into "${resolvedRepoPath}"`,
        );
      }
    }

    // Re-verify isolation after resolving symlinks on the existing directory.
    if (this.store.homeDir) {
      try {
        const realTarget = await fsp.realpath(resolvedRepoPath);
        assertTargetRepoIsolated(this.store.homeDir, realTarget);
      } catch (err) {
        return promptInvalid(
          err instanceof Error ? err.message : "Target repository overlaps SPECOVO_HOME",
        );
      }
    }
    for (const existing of existingProjects) {
      if (doRepoPathsOverlap(resolvedRepoPath, existing.repoPath)) {
        return promptInvalid(
          `Repository path "${resolvedRepoPath}" overlaps existing project "${existing.id}" (${existing.repoPath})`,
        );
      }
    }

    // Verify `<resolvedRepoPath>` is a valid Git worktree (`git -C <path> rev-parse --is-inside-work-tree`).
    try {
      const { stdout } = await execFileAsync("git", [
        "-C",
        resolvedRepoPath,
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      if (stdout.trim() !== "true") {
        return promptInvalid(`Directory "${resolvedRepoPath}" is not a Git worktree`);
      }
    } catch {
      return promptInvalid(`Directory "${resolvedRepoPath}" is not a valid Git repository`);
    }

    // Detect `baseBranch` (`--branch` or `git -C <path> symbolic-ref --short HEAD` fallback `"main"`).
    let baseBranch = parsedArgs.explicitBranch;
    if (!baseBranch) {
      try {
        const { stdout } = await execFileAsync("git", [
          "-C",
          resolvedRepoPath,
          "symbolic-ref",
          "--short",
          "HEAD",
        ]);
        const detected = stdout.trim();
        baseBranch = detected && isValidGitBranchRef(detected) ? detected : "main";
      } catch {
        baseBranch = "main";
      }
    }

    const existingIds = new Set(existingProjects.map((p) => p.id));
    const baseProjectId = parsedArgs.explicitId ?? sanitizeDerivedProjectId(resolvedRepoPath);
    const projectId = allocateUniqueProjectId(baseProjectId, existingIds);

    if (!this.store.writeProjectConfig) {
      throw new Error("FeishuProjectStoreAdapter does not implement writeProjectConfig");
    }

    const initialBinding: FeishuProjectBinding = {
      id: projectId,
      repoPath: resolvedRepoPath,
      baseBranch,
      chatId,
      maintainers: [senderId],
      members: [],
      initialized: false,
    };

    const createdProject = await this.store.writeProjectConfig(initialBinding);

    // Sync group roles from Feishu OpenAPI, preserving `senderId` in `maintainers` if chat API returns empty maintainers.
    if (this.getClient(projectId)) {
      await this.roleSync.syncProjectRoles(projectId, {
        fallbackMaintainers: [senderId],
      });
    }

    const latestProject = (await this.store.getProject(projectId)) ?? createdProject;
    await this.onProjectRegistered?.(latestProject);

    // Record project-scoped dedup keys so webhook retries after registration are deduplicated cleanly.
    this.checkAndRecordDedup(projectId, event.event_id, messageId);

    // Register sub-thread aliases for follow-up onboarding turns without `@Bot`.
    const rawThreadId = event.message.thread_id?.trim() || undefined;
    const rawRootId = event.message.root_id?.trim() || undefined;
    const rootMessageId = rawRootId ?? messageId;
    const canonicalThreadId = rawThreadId ?? `thread_${rootMessageId}`;
    const aliases = this.getAliasMap(projectId);
    const roots = this.getRootMap(projectId);
    aliases.set(canonicalThreadId, canonicalThreadId);
    aliases.set(rootMessageId, canonicalThreadId);
    aliases.set(messageId, canonicalThreadId);
    roots.set(canonicalThreadId, rootMessageId);

    const senderName = this.roleSync.getKnownMemberName(projectId, senderId);
    const turn: RoutedOrchestratorTurn = {
      projectId,
      chatId,
      threadId: canonicalThreadId,
      rootMessageId,
      messageId,
      senderId,
      ...(senderName ? { senderName } : {}),
      senderRole: "Maintainer",
      isBotMention: true,
      isInitialization: true,
      text: parsed.cleanText,
      rawText: parsed.rawText,
      timestamp,
    };

    await this.onOrchestratorTurn(turn);
    return {
      kind: "registered_new_project",
      messageId,
      chatId,
      projectId,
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

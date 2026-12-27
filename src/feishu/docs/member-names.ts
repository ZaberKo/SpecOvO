import type { WorkflowState } from "../../storage/schemas.js";
import type { FeishuSdkClient } from "../types.js";

/**
 * Matches raw Feishu user `open_id` identifiers (e.g. `ou_fcdd1220f53b91606fc08803973d579d`,
 * or synthetic test IDs like `ou_member_1`) so they are never printed verbatim in user-facing
 * Project Board snapshots or Dashboard Cards.
 */
export const FEISHU_OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;

export function isFeishuOpenId(value: string | undefined): boolean {
  return typeof value === "string" && FEISHU_OPEN_ID_PATTERN.test(value.trim());
}

/**
 * Formats an unresolvable Feishu `open_id` into a compact human-readable label
 * (`Member · …579d`) so raw 35-character internal IDs never leak into cards or boards.
 */
export function formatFallbackMemberName(openId: string): string {
  const trimmed = openId.trim();
  if (!isFeishuOpenId(trimmed)) {
    return trimmed || "Member";
  }
  const body = trimmed.slice(3);
  const suffix = body.length > 4 ? body.slice(-4) : body;
  return `Member · …${suffix}`;
}

/**
 * Seeds a `Map<openId, displayName>` from any workflows that already carry a human-readable
 * `requesterName`.
 */
export function seedMemberNamesFromWorkflows(
  tasks: readonly Pick<WorkflowState, "requesterId" | "requesterName">[],
  initial?: ReadonlyMap<string, string>,
): Map<string, string> {
  const map = new Map<string, string>(initial ?? []);
  for (const task of tasks) {
    const id = task.requesterId?.trim();
    const name = task.requesterName?.trim();
    if (id && name && !isFeishuOpenId(name) && !map.has(id)) {
      map.set(id, name);
    }
  }
  return map;
}

/**
 * Resolves a workflow's requester display name:
 * 1. Explicit non-OpenID `task.requesterName`.
 * 2. Cached / seeded `knownNames.get(task.requesterId)`.
 * 3. Compact fallback `Member · …xxxx` for any remaining raw `ou_...` OpenID.
 */
export function resolveRequesterDisplayName(
  task: Pick<WorkflowState, "requesterId" | "requesterName">,
  knownNames?: ReadonlyMap<string, string>,
): string {
  const explicit = task.requesterName?.trim();
  if (explicit && !isFeishuOpenId(explicit)) {
    return explicit;
  }
  const reqId = task.requesterId?.trim() ?? "";
  const mapped = reqId ? knownNames?.get(reqId)?.trim() : undefined;
  if (mapped && !isFeishuOpenId(mapped)) {
    return mapped;
  }
  if (isFeishuOpenId(reqId)) {
    return formatFallbackMemberName(reqId);
  }
  return reqId || "Member";
}

interface RawChatMemberItem {
  member_id?: string;
  name?: string;
}

interface RawChatMembersResponse {
  code?: number;
  msg?: string;
  data?: {
    items?: RawChatMemberItem[];
    has_more?: boolean;
    page_token?: string;
  };
}

/**
 * In-memory per-chat cache for Feishu group member display names resolved via
 * `im.v1.chatMembers.get`. Best-effort: missing scopes, offline environments, or
 * departed users never throw and never trigger repeated failing API calls.
 */
export class FeishuChatMemberNameCache {
  private readonly namesByChat = new Map<string, Map<string, string>>();
  private readonly attemptedMissingByChat = new Map<string, Set<string>>();

  /** Returns the currently cached `open_id -> name` map for `chatId` without network I/O. */
  public getCachedNames(chatId: string | undefined): ReadonlyMap<string, string> | undefined {
    const key = chatId?.trim();
    return key ? this.namesByChat.get(key) : undefined;
  }

  /**
   * Resolves human display names for all workflows in a project, querying
   * `client.im.chatMembers.get` at most once per unseen `ou_...` requester in `chatId`.
   */
  public async resolveForWorkflows(params: {
    readonly chatId?: string;
    readonly tasks: readonly Pick<WorkflowState, "requesterId" | "requesterName">[];
    readonly client?: FeishuSdkClient;
  }): Promise<Map<string, string>> {
    const chatKey = params.chatId?.trim() ?? "";
    const cachedChatMap = chatKey ? this.namesByChat.get(chatKey) : undefined;
    const merged = seedMemberNamesFromWorkflows(params.tasks, cachedChatMap);

    // Collect unresolved `ou_...` requesterIds not already satisfied by workflow/cached names.
    const unresolvedIds: string[] = [];
    for (const task of params.tasks) {
      const explicit = task.requesterName?.trim();
      if (explicit && !isFeishuOpenId(explicit)) {
        continue;
      }
      const reqId = task.requesterId?.trim() ?? "";
      if (reqId && isFeishuOpenId(reqId) && !merged.has(reqId)) {
        unresolvedIds.push(reqId);
      }
    }

    if (
      unresolvedIds.length === 0 ||
      !chatKey ||
      typeof params.client?.im?.chatMembers?.get !== "function"
    ) {
      return merged;
    }

    let attempted = this.attemptedMissingByChat.get(chatKey);
    if (!attempted) {
      attempted = new Set<string>();
      this.attemptedMissingByChat.set(chatKey, attempted);
    }

    const needsFetch = unresolvedIds.some((id) => !attempted.has(id));
    if (!needsFetch) {
      return merged;
    }

    // Record attempted IDs up front so transient errors or departed users do not loop.
    for (const id of unresolvedIds) {
      attempted.add(id);
    }

    try {
      let chatMap = this.namesByChat.get(chatKey);
      if (!chatMap) {
        chatMap = new Map<string, string>();
        this.namesByChat.set(chatKey, chatMap);
      }

      let pageToken: string | undefined;
      let guardPages = 0;

      do {
        guardPages += 1;
        if (guardPages > 100) {
          break;
        }
        const res = (await params.client.im.chatMembers.get({
          path: { chat_id: chatKey },
          params: {
            member_id_type: "open_id",
            page_size: 100,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        })) as RawChatMembersResponse;

        if (!res || (res.code !== undefined && res.code !== 0)) {
          break;
        }

        for (const item of res.data?.items ?? []) {
          const memberId = item.member_id?.trim();
          const name = item.name?.trim();
          if (memberId && name && !isFeishuOpenId(name)) {
            chatMap.set(memberId, name);
            merged.set(memberId, name);
          }
        }

        pageToken =
          res.data?.has_more && res.data.page_token?.trim()
            ? res.data.page_token.trim()
            : undefined;
      } while (pageToken);
    } catch {
      // Best-effort lookup: fall back cleanly to anonymized `Member · …xxxx` labels.
    }

    return merged;
  }
}

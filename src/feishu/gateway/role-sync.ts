import type {
  FeishuProjectBinding,
  FeishuProjectStoreAdapter,
  FeishuSdkClient,
  ProjectRole,
  ProjectRoleRoster,
} from "../types.js";

export interface ChatGetResponseData {
  owner_id?: string;
  user_manager_id_list?: string[];
  chat_managers?: string[];
}

export interface ChatMemberItem {
  member_id?: string;
  member_id_type?: string;
  name?: string;
  tenant_key?: string;
}

export interface FeishuChatEventPayload {
  event_id?: string;
  chat_id?: string;
  after_change?: {
    owner_id?: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
  };
  moderator_list?: {
    added_member_list?: Array<{
      user_id?: {
        open_id?: string;
        user_id?: string;
        union_id?: string;
      };
    }>;
    removed_member_list?: Array<{
      user_id?: {
        open_id?: string;
        user_id?: string;
        union_id?: string;
      };
    }>;
  };
  users?: Array<{
    name?: string;
    tenant_key?: string;
    user_id?: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
  }>;
  /** Optional direct manager list in custom manager-change events. */
  added_managers?: string[];
  removed_managers?: string[];
}

export interface RoleSyncUpdateListener {
  (projectId: string, roster: ProjectRoleRoster): void | Promise<void>;
}

export interface SyncProjectRolesOptions {
  /**
   * Optional fallback maintainer IDs preserved when Feishu chat metadata returns
   * an empty maintainer set (e.g. immediately after unbound-group registration).
   */
  readonly fallbackMaintainers?: readonly string[];
}

export interface GroupRoleSynchronizerOptions {
  store: FeishuProjectStoreAdapter;
  getClient: (projectId?: string) => FeishuSdkClient | undefined;
  getBotOpenId?: () => string | undefined | Promise<string | undefined>;
  onRolesUpdated?: RoleSyncUpdateListener;
}

function normalizeIdList(ids: Iterable<string | undefined>): string[] {
  const unique = new Set<string>();
  for (const raw of ids) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort();
}

function snapshotFingerprint(ownerId: string, managers: string[], allMembers: string[]): string {
  return JSON.stringify({
    ownerId,
    managers: [...managers].sort(),
    allMembers: [...allMembers].sort(),
  });
}

function buildRoster(params: {
  ownerId: string;
  chatManagers: Iterable<string | undefined>;
  allMemberIds: Iterable<string | undefined>;
  botOpenId?: string;
}): ProjectRoleRoster {
  const ownerId = params.ownerId.trim();
  const botId = params.botOpenId?.trim();
  const chatManagers = normalizeIdList(params.chatManagers).filter((id) => id !== botId);
  const maintainers = normalizeIdList([ownerId || undefined, ...chatManagers]).filter(
    (id) => id !== botId,
  );
  const maintainerSet = new Set(maintainers);
  const members = normalizeIdList(params.allMemberIds).filter(
    (id) => id !== botId && !maintainerSet.has(id),
  );
  return {
    ownerId: ownerId === botId ? "" : ownerId,
    chatManagers,
    maintainers,
    members,
  };
}

function applyFallbackMaintainers(
  roster: ProjectRoleRoster,
  fallbackMaintainers: readonly string[] | undefined,
  botOpenId?: string,
): ProjectRoleRoster {
  if (roster.maintainers.length > 0 || !fallbackMaintainers || fallbackMaintainers.length === 0) {
    return roster;
  }
  const botId = botOpenId?.trim();
  const preserved = normalizeIdList(fallbackMaintainers).filter((id) => id !== botId);
  if (preserved.length === 0) {
    return roster;
  }
  const preservedSet = new Set(preserved);
  return {
    ownerId: roster.ownerId,
    chatManagers: roster.chatManagers,
    maintainers: preserved,
    members: roster.members.filter((id) => !preservedSet.has(id)),
  };
}

/**
 * Live 1:1 Feishu group role synchronizer using the single global Feishu Bot client.
 * Maps `owner_id` union `chat_managers` (`user_manager_id_list`) -> `Maintainer`,
 * and all other human group members -> `Member`, persisting exclusively to
 * `projects/<id>/project.jsonc` without touching `config.jsonc`.
 */
export class GroupRoleSynchronizer {
  private readonly store: FeishuProjectStoreAdapter;
  private readonly getClient: (projectId?: string) => FeishuSdkClient | undefined;
  private readonly getBotOpenId?: () => string | undefined | Promise<string | undefined>;
  private readonly onRolesUpdated?: RoleSyncUpdateListener;
  private readonly rosters = new Map<string, ProjectRoleRoster>();
  private readonly lastApiFingerprints = new Map<string, string>();
  private readonly memberNames = new Map<string, Map<string, string>>();

  constructor(options: GroupRoleSynchronizerOptions) {
    this.store = options.store;
    this.getClient = options.getClient;
    this.getBotOpenId = options.getBotOpenId;
    this.onRolesUpdated = options.onRolesUpdated;
  }

  /**
   * Queries Feishu OpenAPI (`im.v1.chat.get`) live to determine whether `senderId` is a
   * Group Owner (`owner_id`) or Group Admin (`user_manager_id_list` / `chat_managers`)
   * of `chatId` (including unbound groups that do not yet have a `project.jsonc`).
   * Fail-closed: returns `false` when IDs are missing, the SDK client is unavailable,
   * or the OpenAPI lookup fails.
   */
  async isChatMaintainerLive(chatId: string, senderId: string): Promise<boolean> {
    const cleanChatId = chatId.trim();
    const cleanSenderId = senderId.trim();
    if (!cleanChatId || !cleanSenderId) {
      return false;
    }

    const client = this.getClient();
    if (!client?.im?.chat?.get) {
      return false;
    }

    const botOpenId = await this.resolveBotOpenId();
    if (botOpenId && cleanSenderId === botOpenId) {
      return false;
    }

    try {
      const chatRes = (await client.im.chat.get({
        path: { chat_id: cleanChatId },
        params: { user_id_type: "open_id" },
      })) as {
        code?: number;
        msg?: string;
        data?: ChatGetResponseData;
      };

      if (chatRes.code !== undefined && chatRes.code !== 0) {
        return false;
      }

      const ownerId = chatRes.data?.owner_id?.trim() ?? "";
      const managers = normalizeIdList([
        ownerId || undefined,
        ...(chatRes.data?.user_manager_id_list ?? []),
        ...(chatRes.data?.chat_managers ?? []),
      ]).filter((id) => id !== botOpenId);

      return managers.includes(cleanSenderId);
    } catch {
      return false;
    }
  }

  /**
   * Fetch authoritative group metadata and full paginated member roster from Feishu OpenAPI,
   * persist to `projects/<id>/project.jsonc`, and invoke registered role-update listeners.
   */
  async syncProjectRoles(
    projectId: string,
    options?: SyncProjectRolesOptions,
  ): Promise<ProjectRoleRoster> {
    const project = await this.requireProject(projectId);
    const client = this.requireClient(projectId);
    const botOpenId = await this.resolveBotOpenId();
    const fetched = await this.fetchFromFeishuApi(client, project, botOpenId);
    const effectiveRoster = applyFallbackMaintainers(
      fetched.roster,
      options?.fallbackMaintainers,
      botOpenId,
    );

    this.lastApiFingerprints.set(projectId, fetched.fingerprint);
    await this.commitRoster(projectId, effectiveRoster);
    return effectiveRoster;
  }

  /**
   * Reactively process Feishu chat owner, manager (`chat_managers`), and member change events.
   */
  async handleChatEvent(
    projectId: string,
    eventType:
      | "im.chat.updated_v1"
      | "im.chat.member.user.added_v1"
      | "im.chat.member.user.deleted_v1"
      | "im.chat.member.user.withdrawn_v1"
      | "im.chat.managers.updated",
    payload: FeishuChatEventPayload,
  ): Promise<ProjectRoleRoster | null> {
    const project = await this.requireProject(projectId);
    if (payload.chat_id && payload.chat_id.trim() !== project.chatId.trim()) {
      return null;
    }

    const botOpenId = await this.resolveBotOpenId();
    const client = this.getClient(projectId);
    let baseOwnerId = this.rosters.get(projectId)?.ownerId ?? project.maintainers[0] ?? "";
    let baseManagers = new Set<string>(
      this.rosters.get(projectId)?.chatManagers ?? project.maintainers,
    );
    let baseAllMembers = new Set<string>([
      ...(this.rosters.get(projectId)?.maintainers ?? project.maintainers),
      ...(this.rosters.get(projectId)?.members ?? project.members),
    ]);

    if (client) {
      try {
        const fetched = await this.fetchFromFeishuApi(client, project, botOpenId);
        const previousFingerprint = this.lastApiFingerprints.get(projectId);
        if (previousFingerprint === undefined || fetched.fingerprint !== previousFingerprint) {
          this.lastApiFingerprints.set(projectId, fetched.fingerprint);
          baseOwnerId = fetched.roster.ownerId;
          baseManagers = new Set(fetched.roster.chatManagers);
          baseAllMembers = new Set([...fetched.roster.maintainers, ...fetched.roster.members]);
        }
      } catch {
        // Fall back to deterministic in-memory + stored `.jsonc` delta application if transient API read fails.
      }
    }

    // Overlay explicit event deltas deterministically so promotions/removals take effect immediately
    // even under Feishu read-after-write eventual consistency.
    if (eventType === "im.chat.updated_v1") {
      const nextOwner = payload.after_change?.owner_id?.open_id?.trim();
      if (nextOwner) {
        baseOwnerId = nextOwner;
        baseAllMembers.add(nextOwner);
      }
      for (const added of payload.moderator_list?.added_member_list ?? []) {
        const id = added.user_id?.open_id?.trim();
        if (id) {
          baseManagers.add(id);
          baseAllMembers.add(id);
        }
      }
      for (const removed of payload.moderator_list?.removed_member_list ?? []) {
        const id = removed.user_id?.open_id?.trim();
        if (id) {
          baseManagers.delete(id);
        }
      }
    } else if (eventType === "im.chat.managers.updated") {
      for (const rawId of payload.added_managers ?? []) {
        const id = rawId.trim();
        if (id) {
          baseManagers.add(id);
          baseAllMembers.add(id);
        }
      }
      for (const rawId of payload.removed_managers ?? []) {
        const id = rawId.trim();
        if (id) {
          baseManagers.delete(id);
        }
      }
    } else if (eventType === "im.chat.member.user.added_v1") {
      const projectNames = this.getOrCreateNameMap(projectId);
      for (const user of payload.users ?? []) {
        const id = user.user_id?.open_id?.trim();
        if (id) {
          baseAllMembers.add(id);
          if (user.name?.trim()) {
            projectNames.set(id, user.name.trim());
          }
        }
      }
    } else if (
      eventType === "im.chat.member.user.deleted_v1" ||
      eventType === "im.chat.member.user.withdrawn_v1"
    ) {
      for (const user of payload.users ?? []) {
        const id = user.user_id?.open_id?.trim();
        if (id) {
          baseAllMembers.delete(id);
          baseManagers.delete(id);
          if (baseOwnerId === id) {
            baseOwnerId = "";
          }
        }
      }
    }

    const nextRoster = buildRoster({
      ownerId: baseOwnerId,
      chatManagers: baseManagers,
      allMemberIds: baseAllMembers,
      botOpenId,
    });

    await this.commitRoster(projectId, nextRoster);
    return nextRoster;
  }

  /**
   * Resolve a Feishu user's live project role (`Maintainer` | `Member` | `null`).
   * Fail-closed: returns `null` when user ID is missing or not in the bound group.
   */
  async resolveUserRole(projectId: string, userOpenId: string): Promise<ProjectRole | null> {
    const normalizedId = userOpenId.trim();
    if (!normalizedId) {
      return null;
    }

    const cached = this.rosters.get(projectId);
    if (cached) {
      if (cached.maintainers.includes(normalizedId)) {
        return "Maintainer";
      }
      if (cached.members.includes(normalizedId)) {
        return "Member";
      }
      return null;
    }

    const project = await this.store.getProject(projectId);
    if (!project) {
      return null;
    }
    if (project.maintainers.includes(normalizedId)) {
      return "Maintainer";
    }
    if (project.members.includes(normalizedId)) {
      return "Member";
    }
    return null;
  }

  /**
   * Synchronous check against cached or provided project binding (for deterministic callbacks).
   */
  resolveUserRoleSync(
    projectId: string,
    userOpenId: string,
    fallbackProject?: Pick<FeishuProjectBinding, "maintainers" | "members">,
  ): ProjectRole | null {
    const normalizedId = userOpenId.trim();
    if (!normalizedId) {
      return null;
    }
    const cached = this.rosters.get(projectId);
    const maintainers = cached?.maintainers ?? fallbackProject?.maintainers ?? [];
    const members = cached?.members ?? fallbackProject?.members ?? [];
    if (maintainers.includes(normalizedId)) {
      return "Maintainer";
    }
    if (members.includes(normalizedId)) {
      return "Member";
    }
    return null;
  }

  getCachedRoster(projectId: string): ProjectRoleRoster | undefined {
    return this.rosters.get(projectId);
  }

  getKnownMemberName(projectId: string, userOpenId: string): string | undefined {
    return this.memberNames.get(projectId)?.get(userOpenId.trim());
  }

  private async resolveBotOpenId(): Promise<string | undefined> {
    const fromCallback = (await this.getBotOpenId?.())?.trim();
    if (fromCallback) {
      return fromCallback;
    }
    try {
      const feishuConfig = await this.store.readFeishuConfig();
      return feishuConfig.botOpenId?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private getOrCreateNameMap(projectId: string): Map<string, string> {
    let map = this.memberNames.get(projectId);
    if (!map) {
      map = new Map<string, string>();
      this.memberNames.set(projectId, map);
    }
    return map;
  }

  private async commitRoster(projectId: string, roster: ProjectRoleRoster): Promise<void> {
    this.rosters.set(projectId, roster);
    await this.store.updateProjectRoles(projectId, {
      maintainers: roster.maintainers,
      members: roster.members,
    });
    if (this.onRolesUpdated) {
      await this.onRolesUpdated(projectId, roster);
    }
  }

  private async fetchFromFeishuApi(
    client: FeishuSdkClient,
    project: FeishuProjectBinding,
    botOpenId?: string,
  ): Promise<{ roster: ProjectRoleRoster; fingerprint: string }> {
    const chatRes = (await client.im.chat.get({
      path: { chat_id: project.chatId },
      params: { user_id_type: "open_id" },
    })) as {
      code?: number;
      msg?: string;
      data?: ChatGetResponseData;
    };

    if (chatRes.code !== undefined && chatRes.code !== 0) {
      throw new Error(
        `Failed to fetch Feishu chat metadata for project "${project.name}": ${chatRes.msg ?? String(chatRes.code)}`,
      );
    }

    const ownerId = chatRes.data?.owner_id?.trim() ?? "";
    const managers = normalizeIdList([
      ...(chatRes.data?.user_manager_id_list ?? []),
      ...(chatRes.data?.chat_managers ?? []),
    ]);

    const allMemberIds: string[] = [];
    const nameMap = this.getOrCreateNameMap(project.name);
    let pageToken: string | undefined;
    let guardPages = 0;

    do {
      guardPages += 1;
      if (guardPages > 100) {
        break;
      }
      const membersRes = (await client.im.chatMembers.get({
        path: { chat_id: project.chatId },
        params: {
          member_id_type: "open_id",
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      })) as {
        code?: number;
        msg?: string;
        data?: {
          items?: ChatMemberItem[];
          has_more?: boolean;
          page_token?: string;
        };
      };

      if (membersRes.code !== undefined && membersRes.code !== 0) {
        throw new Error(
          `Failed to fetch Feishu chat members for project "${project.name}": ${membersRes.msg ?? String(membersRes.code)}`,
        );
      }

      for (const item of membersRes.data?.items ?? []) {
        const id = item.member_id?.trim();
        if (id) {
          allMemberIds.push(id);
          if (item.name?.trim()) {
            nameMap.set(id, item.name.trim());
          }
        }
      }

      pageToken =
        membersRes.data?.has_more && membersRes.data.page_token?.trim()
          ? membersRes.data.page_token.trim()
          : undefined;
    } while (pageToken);

    const roster = buildRoster({
      ownerId,
      chatManagers: managers,
      allMemberIds,
      botOpenId,
    });

    return {
      roster,
      fingerprint: snapshotFingerprint(ownerId, managers, allMemberIds),
    };
  }

  private async requireProject(projectId: string): Promise<FeishuProjectBinding> {
    const project = await this.store.getProject(projectId);
    if (!project) {
      throw new Error(`Unknown Feishu project "${projectId}"`);
    }
    return project;
  }

  private requireClient(projectId: string): FeishuSdkClient {
    const client = this.getClient(projectId);
    if (!client) {
      throw new Error(`Feishu SDK client is not registered for project "${projectId}"`);
    }
    return client;
  }
}

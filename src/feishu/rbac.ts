import {
  isProjectMemberOrMaintainer,
  isVerifiedMaintainer,
} from "../execution/auth-guard.js";
import type { ExecutionProjectConfig } from "../execution/types.js";
import type { FeishuBotConfig } from "./types.js";

export { isProjectMemberOrMaintainer, isVerifiedMaintainer };

export type FeishuConfigSource =
  | Pick<FeishuBotConfig, "globalAdmins">
  | undefined
  | null
  | (() => Pick<FeishuBotConfig, "globalAdmins"> | undefined | null);

function resolveFeishuConfigSync(
  source: FeishuConfigSource,
): Pick<FeishuBotConfig, "globalAdmins"> | undefined {
  if (!source) {
    return undefined;
  }
  if (typeof source === "function") {
    try {
      return source() ?? undefined;
    } catch {
      return undefined;
    }
  }
  return source;
}

/**
 * Checks whether `operatorId` is listed in `feishu.jsonc` `globalAdmins`.
 * Fails closed on empty, missing, or unreadable config inputs.
 */
export function isGlobalAdmin(
  source: FeishuConfigSource,
  operatorId: string | undefined | null,
): operatorId is string {
  const cleanId = typeof operatorId === "string" ? operatorId.trim() : "";
  if (!cleanId) {
    return false;
  }
  const config = resolveFeishuConfigSync(source);
  if (!config || !Array.isArray(config.globalAdmins)) {
    return false;
  }
  return config.globalAdmins.some((id) => typeof id === "string" && id.trim() === cleanId);
}

/**
 * Async variant of `isGlobalAdmin` for store adapters whose `readFeishuConfig` may return a Promise.
 */
export async function isGlobalAdminAsync(
  readConfig: () =>
    | Pick<FeishuBotConfig, "globalAdmins">
    | undefined
    | null
    | Promise<Pick<FeishuBotConfig, "globalAdmins"> | undefined | null>,
  operatorId: string | undefined | null,
): Promise<boolean> {
  const cleanId = typeof operatorId === "string" ? operatorId.trim() : "";
  if (!cleanId) {
    return false;
  }
  try {
    const config = await readConfig();
    return isGlobalAdmin(config, cleanId);
  } catch {
    return false;
  }
}

export interface ProjectRbacCheckOptions {
  readonly allowGlobalAdmin?: boolean;
  readonly allowGlobalAdminWhenUninitialized?: boolean;
  readonly feishuConfig?: FeishuConfigSource;
  readonly initialized?: boolean;
}

/**
 * Verifies whether `operatorId` is an authorized Project Maintainer (`project.maintainers`),
 * optionally permitting `globalAdmins` (either unconditionally or while `!initialized`).
 */
export function isAuthorizedProjectMaintainer(
  project: ExecutionProjectConfig | undefined | null,
  operatorId: string | undefined | null,
  options?: ProjectRbacCheckOptions,
): boolean {
  const cleanId = typeof operatorId === "string" ? operatorId.trim() : "";
  if (!cleanId) {
    return false;
  }
  if (project && isVerifiedMaintainer(project, cleanId)) {
    return true;
  }
  if (options?.allowGlobalAdmin && isGlobalAdmin(options.feishuConfig, cleanId)) {
    return true;
  }
  if (
    options?.allowGlobalAdminWhenUninitialized &&
    options.initialized === false &&
    isGlobalAdmin(options.feishuConfig, cleanId)
  ) {
    return true;
  }
  return false;
}

/**
 * Verifies whether `operatorId` is an authorized member of the bound project group
 * (`Maintainer` or `Member` via `isProjectMemberOrMaintainer`), optionally permitting `globalAdmins`.
 */
export function isAuthorizedProjectMember(
  project: ExecutionProjectConfig | undefined | null,
  operatorId: string | undefined | null,
  options?: Pick<ProjectRbacCheckOptions, "allowGlobalAdmin" | "feishuConfig">,
): boolean {
  const cleanId = typeof operatorId === "string" ? operatorId.trim() : "";
  if (!cleanId) {
    return false;
  }
  if (project && isProjectMemberOrMaintainer(project, cleanId)) {
    return true;
  }
  if (options?.allowGlobalAdmin && isGlobalAdmin(options.feishuConfig, cleanId)) {
    return true;
  }
  return false;
}

export interface CallbackMemberResolvers {
  /** Authoritative membership predicate; when provided and `checkMaintainersFirst` is false, its result is final. */
  readonly isAuthorizedMember?: (openId: string) => boolean | Promise<boolean>;
  /** When true, checks `preloadedMaintainers`/`getMaintainers` before consulting `isAuthorizedMember`. */
  readonly checkMaintainersFirst?: boolean;
  readonly getProjectMembers?: () => readonly string[] | Promise<readonly string[]>;
  readonly getMaintainers?: () =>
    | readonly (string | { readonly openId: string })[]
    | Promise<readonly (string | { readonly openId: string })[]>;
  readonly preloadedMaintainers?: readonly (string | { readonly openId: string })[];
  readonly requesterId?: string;
}

/**
 * Evaluates callback-driven group membership checks used by detached card controllers
 * (`ApprovalCardsController`, `ThreadProgressCardController`). Fails closed on empty IDs.
 */
export async function isAuthorizedCallbackMember(
  operatorId: string | undefined | null,
  resolvers: CallbackMemberResolvers,
): Promise<boolean> {
  const cleanId = typeof operatorId === "string" ? operatorId.trim() : "";
  if (!cleanId) {
    return false;
  }

  if (!resolvers.checkMaintainersFirst && resolvers.isAuthorizedMember) {
    return Boolean(await resolvers.isAuthorizedMember(cleanId));
  }

  const maintainers =
    resolvers.preloadedMaintainers ?? (await resolvers.getMaintainers?.()) ?? [];
  const isMaintainer = maintainers.some((entry) =>
    typeof entry === "string" ? entry.trim() === cleanId : entry.openId.trim() === cleanId,
  );
  if (isMaintainer) {
    return true;
  }

  if (resolvers.checkMaintainersFirst && resolvers.isAuthorizedMember) {
    return Boolean(await resolvers.isAuthorizedMember(cleanId));
  }

  if (resolvers.getProjectMembers) {
    const members = await resolvers.getProjectMembers();
    if (members.some((id) => id.trim() === cleanId)) {
      return true;
    }
  }

  if (resolvers.requesterId && cleanId === resolvers.requesterId.trim()) {
    return true;
  }

  return false;
}

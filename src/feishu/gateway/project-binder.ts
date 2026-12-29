import { execFile } from "node:child_process";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  assertPathWithinBoundary,
  assertSafeIdentifier,
  assertTargetRepoIsolated,
  doPathsOverlap,
  resolveReposDir,
  SAFE_IDENTIFIER_PATTERN,
} from "../../storage/paths.js";
import { sanitizeFeishuErrorMessage } from "../safe-error.js";
import type {
  FeishuBotConfig,
  FeishuProjectBinding,
  RoutedOrchestratorTurn,
} from "../types.js";

const execFileAsync = promisify(execFile);

const GIT_URL_PREFIXES = ["https://", "http://", "ssh://", "git@"] as const;
const FORMAL_BRANCH_NAME_PATTERN = /^[a-zA-Z0-9._/-]+$/;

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

export function normalizeRepoComparisonPath(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function doRepoPathsOverlap(repoPathA: string, repoPathB: string): boolean {
  return doPathsOverlap(repoPathA, repoPathB);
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

export type ProvisionManagedRepoResult =
  | {
      readonly ok: true;
      readonly repoPath: string;
      readonly currentBranch?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/**
 * Resolves, provisions (`git clone` or `git init -b main`), and boundary-verifies
 * `<reposDir>/<projectId>` for an unbound Feishu group binding request.
 */
export async function provisionManagedProjectRepository(params: {
  readonly parsedArgs: Extract<ParsedUnboundBindArgs, { readonly ok: true }>;
  readonly feishuConfig: FeishuBotConfig;
  readonly existingProjects: readonly FeishuProjectBinding[];
  readonly specovoHome?: string;
}): Promise<ProvisionManagedRepoResult> {
  const { parsedArgs, feishuConfig, existingProjects, specovoHome } = params;

  let reposDir: string;
  let resolvedRepoPath: string;
  try {
    reposDir = resolveReposDir(feishuConfig.reposDir, specovoHome);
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
        await execFileAsync("git", ["clone", parsedArgs.gitUrl, resolvedRepoPath], {
          timeout: 120_000,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
          },
        });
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

  if (specovoHome) {
    try {
      const realTarget = await fsp.realpath(resolvedRepoPath);
      assertTargetRepoIsolated(specovoHome, realTarget);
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

  return {
    ok: true,
    repoPath: resolvedRepoPath,
    ...(currentBranch ? { currentBranch } : {}),
  };
}

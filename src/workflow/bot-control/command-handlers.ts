import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isVerifiedMaintainer } from '../../execution/auth-guard.js';
import { getSymbolicHeadBranch, isGitRepository } from '../../execution/git.js';
import type {
  ConfigPanelController,
  ProjectDashboardController,
} from '../../feishu/cards/index.js';
import {
  parseReviewMarkdown,
  type ApprovalPhase,
  type ReviewSubmission,
} from '../../feishu/docs/review-renderer.js';
import type {
  BindUnboundGroupProjectInput,
  BindUnboundGroupProjectResult,
} from '../../feishu/gateway/router.js';
import { sanitizeFeishuErrorMessage } from '../../feishu/safe-error.js';
import { resolveFeishuWebOrigin } from '../../feishu/types.js';
import {
  RESERVED_WORKFLOW_SLUGS,
  SAFE_IDENTIFIER_PATTERN,
  isActiveChangeStage,
  isPathEqualOrInside,
  resolveEffectiveConfigFromLayers,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowState,
} from '../../storage/index.js';
import type {
  ApprovalCardSubmissionInput,
  ApprovalCardSubmissionResult,
  WorkflowLogger,
} from '../types.js';
import {
  SEMANTIC_WORKFLOW_SLUG_PATTERN,
  WORKFLOW_STAGE_VERB_TO_LIFECYCLE,
  formatSpecovoBotUsage,
  isHelpFlag,
  parseFlagOption,
  parseStageArgs,
  type BotControlExecResult,
  type BotTurnTokenPayload,
  type WorkflowAbandonRequest,
  type WorkflowAbandonResult,
  type WorkflowFinishRequest,
  type WorkflowFinishResult,
  type WorkflowStageRequest,
  type WorkflowStageResult,
  type WorkflowStartRequest,
  type WorkflowStartResult,
} from './protocol.js';

const REMOTE_GIT_URL_PREFIXES = ['https://', 'http://', 'ssh://', 'git@'] as const;

export interface BotControlWorkflowHandlers {
  submitApprovalCard?: (
    input: ApprovalCardSubmissionInput,
  ) => Promise<ApprovalCardSubmissionResult>;
  bindUnboundGroupProject?: (
    input: BindUnboundGroupProjectInput,
  ) => Promise<BindUnboundGroupProjectResult>;
  startBoundWorkflow?: (
    request: WorkflowStartRequest,
  ) => Promise<WorkflowStartResult>;
  setWorkflowStage?: (
    request: WorkflowStageRequest,
  ) => Promise<WorkflowStageResult | void> | WorkflowStageResult | void;
  finishBoundWorkflow?: (
    request: WorkflowFinishRequest,
  ) => Promise<WorkflowFinishResult>;
  abandonBoundWorkflow?: (
    request: WorkflowAbandonRequest,
  ) => Promise<WorkflowAbandonResult>;
}

export interface BotControlCommandContext {
  readonly store: SpecovoStore;
  readonly configPanel: ConfigPanelController;
  readonly dashboard: ProjectDashboardController;
  readonly handlers: Readonly<BotControlWorkflowHandlers>;
  readonly logger?: WorkflowLogger;
}

function isGlobalAdmin(store: SpecovoStore, openId: string): boolean {
  const clean = openId.trim();
  if (!clean) {
    return false;
  }
  try {
    return store.readFeishuConfig().globalAdmins.some((id) => id.trim() === clean);
  } catch {
    return false;
  }
}

function resolveProjectMembership(
  project: ProjectConfig,
  openId: string,
): 'Maintainer' | 'Member' | null {
  const clean = openId.trim();
  if (!clean) {
    return null;
  }
  if (isVerifiedMaintainer(project, clean)) {
    return 'Maintainer';
  }
  if (Array.isArray(project.members) && project.members.includes(clean)) {
    return 'Member';
  }
  return null;
}

function resolveWebOrigin(store: SpecovoStore): string {
  try {
    return resolveFeishuWebOrigin(store.readFeishuConfig());
  } catch {
    return 'https://feishu.cn';
  }
}

function summarizeEffectiveRoles(store: SpecovoStore, projectId?: string): Record<string, unknown> {
  const effective = resolveEffectiveConfigFromLayers({
    globalConfig: store.readGlobalConfig(),
    ...(projectId ? { projectOverrideConfig: store.readProjectOverrideConfig(projectId) } : {}),
  });
  const devStr = (role: typeof effective.development.coder): string =>
    [
      role.harness,
      role.model,
      role.thinkingLevel ? `thinking=${role.thinkingLevel}` : undefined,
      role.permission,
    ]
      .filter(Boolean)
      .join(' / ');
  const wfStr = (role: typeof effective.workflow.orchestrator): string =>
    [
      `${role.provider}/${role.model}`,
      role.thinkingLevel ? `thinking=${role.thinkingLevel}` : undefined,
    ]
      .filter(Boolean)
      .join(' ');
  return {
    orchestrator: wfStr(effective.workflow.orchestrator),
    subagent: wfStr(effective.workflow.subagent),
    coder: devStr(effective.development.coder),
    reviewer: devStr(effective.development.reviewer),
    idleTimeoutMinutes: effective.workflow.idleTimeoutMinutes,
    herdrIdleTimeoutMinutes: effective.development.herdrIdleTimeoutMinutes,
  };
}

function summarizeWorkflowItem(_store: SpecovoStore, wf: WorkflowState): Record<string, unknown> {
  return {
    slug: wf.slug,
    stage: wf.stage,
    ...(wf.branch ? { branch: wf.branch } : {}),
    ...(wf.codeBaseRef ? { codeBaseRef: wf.codeBaseRef } : {}),
    ...(wf.codeTargetBranch ? { codeTargetBranch: wf.codeTargetBranch } : {}),
    ...(wf.riskTier ? { riskTier: wf.riskTier } : {}),
    ...(wf.revisionRound > 0 ? { revisionRound: wf.revisionRound } : {}),
    ...(wf.coder ? { coderOverride: wf.coder } : {}),
    ...(wf.reviewer ? { reviewerOverride: wf.reviewer } : {}),
    updatedAt: wf.updatedAt,
  };
}

function summarizeWorkflowDetail(_store: SpecovoStore, wf: WorkflowState): Record<string, unknown> {
  return {
    slug: wf.slug,
    project: wf.project,
    stage: wf.stage,
    ...(wf.branch ? { branch: wf.branch } : {}),
    ...(wf.codeBaseRef ? { codeBaseRef: wf.codeBaseRef } : {}),
    ...(wf.codeBaseSha ? { codeBaseSha: wf.codeBaseSha } : {}),
    ...(wf.codeTargetBranch ? { codeTargetBranch: wf.codeTargetBranch } : {}),
    ...(wf.codeBranch ? { codeBranch: wf.codeBranch } : {}),
    ...(wf.riskTier ? { riskTier: wf.riskTier } : {}),
    requesterId: wf.requesterId,
    ...(wf.requesterName ? { requesterName: wf.requesterName } : {}),
    revisionRound: wf.revisionRound,
    ...(wf.coder ? { coderOverride: wf.coder } : {}),
    ...(wf.reviewer ? { reviewerOverride: wf.reviewer } : {}),
    ...(wf.codeCommitSha ? { codeCommitSha: wf.codeCommitSha } : {}),
    createdAt: wf.createdAt,
    updatedAt: wf.updatedAt,
  };
}

async function summarizeProjectForCaller(
  store: SpecovoStore,
  project: ProjectConfig,
  role: 'Global Admin' | 'Maintainer' | 'Member',
  currentThreadId?: string,
): Promise<Record<string, unknown>> {
  const workflows = store
    .listWorkflowSlugs(project.name)
    .map((slug) => {
      try {
        return store.readWorkflowState(project.name, slug);
      } catch {
        return undefined;
      }
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const activeWorkflows = workflows
    .filter((w) => isActiveChangeStage(w.stage))
    .map((w) => summarizeWorkflowItem(store, w));

  const currentThreadWorkflow =
    currentThreadId !== undefined
      ? (workflows.find(
          (w) => w.threadId === currentThreadId && isActiveChangeStage(w.stage),
        )?.slug ?? null)
      : undefined;

  const recentHistory = workflows
    .filter((w) => !isActiveChangeStage(w.stage))
    .slice(0, 10)
    .map((w) => ({
      slug: w.slug,
      stage: w.stage,
      updatedAt: w.updatedAt,
    }));

  let currentBranch: string | undefined;
  try {
    if (await isGitRepository(project.repoPath)) {
      currentBranch = (await getSymbolicHeadBranch(project.repoPath)) ?? undefined;
    }
  } catch {
    // Non-fatal if repo is temporarily unreachable.
  }

  return {
    project: project.name,
    ...(project.chatId ? { chatId: project.chatId } : {}),
    yourRole: role,
    initialized: project.initialized,
    ...(currentBranch ? { currentBranch } : {}),
    ...(currentThreadWorkflow !== undefined ? { currentThreadWorkflow } : {}),
    activeWorkflows,
    recentHistory,
    totalWorkflows: workflows.length,
    effectiveConfig: summarizeEffectiveRoles(store, project.name),
  };
}

function isFormalRemoteGitUrl(value: string): boolean {
  if (!value || /\s/.test(value) || value.startsWith('-')) {
    return false;
  }
  return REMOTE_GIT_URL_PREFIXES.some(
    (prefix) => value.startsWith(prefix) && value.length > prefix.length,
  );
}

function isStrictlyInsideDir(candidatePath: string, boundaryDir: string): boolean {
  const resolvedBoundary = path.resolve(boundaryDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate !== resolvedBoundary && isPathEqualOrInside(resolvedCandidate, resolvedBoundary);
}

async function resolveRealDirList(dirs: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const dir of dirs) {
    if (!dir.trim()) {
      continue;
    }
    const real = await fs.realpath(path.resolve(dir)).catch(() => path.resolve(dir));
    resolved.push(real);
  }
  return resolved;
}

/**
 * Shared realpath boundary guard enforcing that any candidate file or screenshot inside
 * `SPECOVO_HOME` resides strictly within the caller's allowed project/workflow artifact or worktree
 * directories (blocking symlink and relative-path escapes into sibling projects or global secrets).
 */
export async function isPathAllowedAgainstSpecovoHome(params: {
  readonly lexicalCandidate: string;
  readonly realCandidate: string;
  readonly specovoHome: string;
  readonly allowedSpecovoHomeRoots: readonly string[];
}): Promise<boolean> {
  const realHome = await fs
    .realpath(path.resolve(params.specovoHome))
    .catch(() => path.resolve(params.specovoHome));
  const touchesHome =
    isStrictlyInsideDir(params.lexicalCandidate, realHome) ||
    isStrictlyInsideDir(params.realCandidate, realHome);
  if (!touchesHome) {
    return true;
  }
  const realAllowedRoots = await resolveRealDirList(params.allowedSpecovoHomeRoots);
  return realAllowedRoots.some(
    (allowedRoot) =>
      isStrictlyInsideDir(params.lexicalCandidate, allowedRoot) &&
      isStrictlyInsideDir(params.realCandidate, allowedRoot),
  );
}

/**
 * Verifies that every screenshot referenced by a `ReviewSubmission` stays outside `SPECOVO_HOME`
 * unless it resolves strictly within `allowedSpecovoDirs` (both lexically and via `fs.realpath`).
 */
export async function assertNoSpecovoHomeScreenshotEscape(params: {
  readonly specovoHome: string;
  readonly submission: ReviewSubmission;
  readonly allowedSpecovoDirs: string | readonly string[];
}): Promise<void> {
  const dirList =
    typeof params.allowedSpecovoDirs === 'string'
      ? [params.allowedSpecovoDirs]
      : params.allowedSpecovoDirs;
  const realAllowedDirs = await resolveRealDirList(dirList);
  const primaryArtifactsDir =
    realAllowedDirs[0] ??
    path.resolve(
      typeof params.allowedSpecovoDirs === 'string'
        ? params.allowedSpecovoDirs
        : (dirList[0] ?? '.'),
    );

  for (const item of params.submission.items) {
    for (const shot of item.screenshots ?? []) {
      const rawPath = (shot.filePath ?? '').trim();
      if (!rawPath) {
        continue;
      }
      const candidate = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(primaryArtifactsDir, rawPath);
      const realCandidate = await fs.realpath(candidate).catch(() => candidate);
      const allowed = await isPathAllowedAgainstSpecovoHome({
        lexicalCandidate: candidate,
        realCandidate,
        specovoHome: params.specovoHome,
        allowedSpecovoHomeRoots: realAllowedDirs,
      });
      if (!allowed) {
        throw new Error(`Screenshot path "${rawPath}" escapes allowed sandbox directory`);
      }
    }
  }
}

export async function readSafeReviewSubmissionFile(params: {
  readonly filePath: string;
  readonly allowedRoots: readonly string[];
  readonly specovoHome?: string;
  readonly allowedSpecovoHomeRoots?: readonly string[];
}): Promise<ReviewSubmission> {
  const rawPath = params.filePath.trim();
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid review Markdown file path.');
  }

  let resolvedRealFile: string | undefined;
  let matchedLexicalCandidate: string | undefined;
  for (const root of params.allowedRoots) {
    if (!root.trim()) {
      continue;
    }
    let realRoot: string;
    try {
      realRoot = await fs.realpath(path.resolve(root));
    } catch {
      continue;
    }
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(realRoot, rawPath);
    if (!isStrictlyInsideDir(candidate, realRoot)) {
      continue;
    }
    try {
      const realCandidate = await fs.realpath(candidate);
      if (isStrictlyInsideDir(realCandidate, realRoot)) {
        resolvedRealFile = realCandidate;
        matchedLexicalCandidate = candidate;
        break;
      }
    } catch {
      continue;
    }
  }

  if (resolvedRealFile && matchedLexicalCandidate && params.specovoHome) {
    const allowed = await isPathAllowedAgainstSpecovoHome({
      lexicalCandidate: matchedLexicalCandidate,
      realCandidate: resolvedRealFile,
      specovoHome: params.specovoHome,
      allowedSpecovoHomeRoots: params.allowedSpecovoHomeRoots ?? [],
    });
    if (!allowed) {
      resolvedRealFile = undefined;
    }
  }

  if (!resolvedRealFile) {
    throw new Error(
      'Review Markdown file must exist inside the project artifacts directory (projects/<project>/artifacts/), the workflow worktree, or /tmp.',
    );
  }

  const stat = await fs.stat(resolvedRealFile);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 2 * 1024 * 1024) {
    throw new Error('Review Markdown file must be a non-empty regular file (<= 2 MiB).');
  }

  const text = await fs.readFile(resolvedRealFile, 'utf8');
  const parsed = parseReviewMarkdown(text, { allowResolvedImageKeys: false });
  const reviewFileDir = path.dirname(resolvedRealFile);

  // Resolve relative `![caption](./shot.png)` paths relative to the review Markdown file's directory
  // when the file exists there, so `./shot.png` next to `review-acceptance.md` works anywhere under `artifacts/`.
  const resolvedItems = await Promise.all(
    parsed.items.map(async (item) => {
      if (!item.screenshots || item.screenshots.length === 0) {
        return item;
      }
      const nextShots = await Promise.all(
        item.screenshots.map(async (shot) => {
          if (!shot.filePath || path.isAbsolute(shot.filePath)) {
            return shot;
          }
          const siblingCandidate = path.resolve(reviewFileDir, shot.filePath);
          const existsNextToMd = await fs
            .stat(siblingCandidate)
            .then((s) => s.isFile())
            .catch(() => false);
          return existsNextToMd ? { ...shot, filePath: siblingCandidate } : shot;
        }),
      );
      return {
        ...item,
        screenshots: nextShots,
      };
    }),
  );

  return {
    ...parsed,
    items: resolvedItems,
  };
}

function formatRejectedGroupProjectFlagError(claims: BotTurnTokenPayload): string {
  if (claims.scope === 'bound_group') {
    const bound = claims.projectId?.trim() || 'this group\'s bound project';
    return `\`--project\` is only available in Global Admin Direct Messages; this group is fixed to project "${bound}".`;
  }
  return '`--project` is only available in Global Admin Direct Messages; initialize this group first with `specovo-bot init <project> [--repo <git-url>]`.';
}

function resolveAccessibleProject(
  store: SpecovoStore,
  claims: BotTurnTokenPayload,
  requestedProject?: string,
):
  | { ok: true; project: ProjectConfig; role: 'Global Admin' | 'Maintainer' | 'Member' }
  | { ok: false; reason: string } {
  if (claims.scope === 'bound_group') {
    const currentProjectId = claims.projectId?.trim();
    if (!currentProjectId) {
      return { ok: false, reason: 'Missing project context for this group.' };
    }
    if (requestedProject !== undefined) {
      return {
        ok: false,
        reason: formatRejectedGroupProjectFlagError(claims),
      };
    }
    const project = store.getProject(currentProjectId);
    if (!project) {
      return { ok: false, reason: `Project "${currentProjectId}" was not found.` };
    }
    const role = resolveProjectMembership(project, claims.senderId) ?? 'Member';
    return { ok: true, project, role };
  }

  if (claims.scope === 'dm') {
    if (!isGlobalAdmin(store, claims.senderId)) {
      return {
        ok: false,
        reason: 'Permission denied: Direct messages are reserved for Global Admins.',
      };
    }
    if (!requestedProject) {
      return {
        ok: false,
        reason: 'Specify --project <project> when targeting a specific project from DM.',
      };
    }
    const project = store.getProject(requestedProject);
    if (!project) {
      return {
        ok: false,
        reason: `Project "${requestedProject}" was not found.`,
      };
    }
    const role = resolveProjectMembership(project, claims.senderId) ?? 'Global Admin';
    return { ok: true, project, role };
  }

  return {
    ok: false,
    reason: 'This group is not initialized to any project yet.',
  };
}

async function handleStatus(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  let requestedProject: string | undefined;
  let requestedWorkflow: string | undefined;
  for (let i = 0; i < args.length; ) {
    const projFlag = parseFlagOption(args, i, '--project');
    if (projFlag) {
      if ('error' in projFlag) return { ok: false, stdout: '', stderr: projFlag.error };
      requestedProject = projFlag.value;
      i = projFlag.nextIndex;
      continue;
    }
    const wfFlag = parseFlagOption(args, i, '--workflow');
    if (wfFlag) {
      if ('error' in wfFlag) return { ok: false, stdout: '', stderr: wfFlag.error };
      requestedWorkflow = wfFlag.value;
      i = wfFlag.nextIndex;
      continue;
    }
    return {
      ok: false,
      stdout: '',
      stderr: `Unexpected argument "${args[i]}". Usage: specovo-bot status [--project <project>] [--workflow <slug>]`,
    };
  }

  if (claims.scope === 'unbound_group') {
    if (requestedProject !== undefined) {
      return { ok: false, stdout: '', stderr: formatRejectedGroupProjectFlagError(claims) };
    }
    const boundNow = ctx.store.findProjectByChatId(claims.chatId);
    if (boundNow) {
      const role = resolveProjectMembership(boundNow, claims.senderId) ?? 'Maintainer';
      return {
        ok: true,
        stdout: JSON.stringify({
          scope: 'bound_group',
          initialized: boundNow.initialized,
          project: await summarizeProjectForCaller(ctx.store, boundNow, role, claims.threadId),
        }),
      };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        scope: 'unbound_group',
        initialized: false,
      }),
    };
  }

  if (requestedWorkflow) {
    const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
    if (!resolved.ok) {
      return { ok: false, stdout: '', stderr: resolved.reason };
    }
    const wf = ctx.store.getWorkflowState(resolved.project.name, requestedWorkflow);
    if (!wf) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${requestedWorkflow}" not found in project "${resolved.project.name}".`,
      };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        scope: claims.scope,
        yourRole: resolved.role,
        workflow: summarizeWorkflowDetail(ctx.store, wf),
      }),
    };
  }

  if (claims.scope === 'bound_group') {
    const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
    if (!resolved.ok) {
      return { ok: false, stdout: '', stderr: resolved.reason };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        scope: 'bound_group',
        project: await summarizeProjectForCaller(
          ctx.store,
          resolved.project,
          resolved.role,
          claims.threadId,
        ),
      }),
    };
  }

  if (!isGlobalAdmin(ctx.store, claims.senderId)) {
    return {
      ok: false,
      stdout: '',
      stderr: 'Permission denied: Direct messages are reserved for Global Admins.',
    };
  }

  const projects: Array<Record<string, unknown>> = [];
  for (const projectId of ctx.store.listProjectIds()) {
    if (requestedProject && projectId !== requestedProject) {
      continue;
    }
    try {
      const project = ctx.store.readProjectConfig(projectId);
      const role = resolveProjectMembership(project, claims.senderId) ?? 'Global Admin';
      projects.push(await summarizeProjectForCaller(ctx.store, project, role));
    } catch {
      // Skip invalid project record.
    }
  }

  if (requestedProject && projects.length === 0) {
    return {
      ok: false,
      stdout: '',
      stderr: `Project "${requestedProject}" was not found.`,
    };
  }

  return {
    ok: true,
    stdout: JSON.stringify({
      scope: 'dm',
      isGlobalAdmin: true,
      globalDefaults: summarizeEffectiveRoles(ctx.store),
      projects,
    }),
  };
}

async function handleCard(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  const [kind, ...rest] = args;

  if (kind === 'config') {
    let requestedProject: string | undefined;
    for (let i = 0; i < rest.length; ) {
      const projFlag = parseFlagOption(rest, i, '--project');
      if (projFlag) {
        if ('error' in projFlag) return { ok: false, stdout: '', stderr: projFlag.error };
        requestedProject = projFlag.value;
        i = projFlag.nextIndex;
        continue;
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unexpected argument "${rest[i]}". Usage: specovo-bot card config [--project <project>]`,
      };
    }

    if (claims.scope === 'dm') {
      if (!requestedProject) {
        const res = await ctx.configPanel.sendGlobalConfigCardDm(claims.senderId);
        if (!res.ok) {
          return { ok: false, stdout: '', stderr: res.reason };
        }
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, card: 'global_config', cardId: res.cardId }),
        };
      }
      const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      const sent = await ctx.configPanel.sendProjectConfigCardDm(
        resolved.project.name,
        claims.senderId,
      );
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          card: 'project_config',
          project: resolved.project.name,
          cardId: sent.cardId,
        }),
      };
    }

    if (claims.scope === 'bound_group') {
      const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      const sent = await ctx.configPanel.sendProjectConfigCardToGroup(
        resolved.project.name,
        claims.rootMessageId,
        claims.senderId,
      );
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          card: 'project_config',
          project: resolved.project.name,
          cardId: sent.cardId,
        }),
      };
    }

    return {
      ok: false,
      stdout: '',
      stderr: 'Config cards can only be opened from Global Admin DM or a bound project group.',
    };
  }

  if (kind === 'dashboard') {
    let requestedProject: string | undefined;
    for (let i = 0; i < rest.length; ) {
      const projFlag = parseFlagOption(rest, i, '--project');
      if (projFlag) {
        if ('error' in projFlag) return { ok: false, stdout: '', stderr: projFlag.error };
        requestedProject = projFlag.value;
        i = projFlag.nextIndex;
        continue;
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unexpected argument "${rest[i]}". Usage: specovo-bot card dashboard [--project <project>]`,
      };
    }

    const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
    if (!resolved.ok) {
      return { ok: false, stdout: '', stderr: resolved.reason };
    }
    if (claims.scope === 'dm') {
      const sent = await ctx.dashboard.sendDashboardCardDm(
        resolved.project.name,
        claims.senderId,
      );
      await ctx.dashboard.refreshProjectDashboard(resolved.project.name).catch(() => undefined);
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          card: 'project_dashboard',
          project: resolved.project.name,
          cardId: sent.cardId,
        }),
      };
    }
    const ensured = await ctx.dashboard.ensureProjectDashboard(resolved.project.name);
    const boardDocUrl =
      ensured.boardDocUrl ??
      ctx.dashboard.getBoardDocSynchronizer?.()?.getBoardDocUrl(resolved.project.name);
    return {
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        card: 'project_dashboard',
        project: resolved.project.name,
        pinnedInMainChat: true,
        ...(ensured.cardId ? { cardId: ensured.cardId } : {}),
        ...(boardDocUrl ? { boardDocUrl } : {}),
      }),
    };
  }

  if (kind === 'approval') {
    if (claims.scope !== 'bound_group' || !claims.projectId) {
      return {
        ok: false,
        stdout: '',
        stderr:
          '`specovo-bot card approval --phase <plan|acceptance> --file <md-path>` can only be run inside a bound project group workflow thread.',
      };
    }

    let rawPhase: string | undefined;
    let filePath: string | undefined;
    let requestedWorkflow: string | undefined;
    for (let i = 0; i < rest.length; ) {
      const phaseFlag = parseFlagOption(rest, i, '--phase');
      if (phaseFlag) {
        if ('error' in phaseFlag) return { ok: false, stdout: '', stderr: phaseFlag.error };
        rawPhase = phaseFlag.value;
        i = phaseFlag.nextIndex;
        continue;
      }
      const fileFlag = parseFlagOption(rest, i, '--file');
      if (fileFlag) {
        if ('error' in fileFlag) return { ok: false, stdout: '', stderr: fileFlag.error };
        filePath = fileFlag.value;
        i = fileFlag.nextIndex;
        continue;
      }
      const wfFlag = parseFlagOption(rest, i, '--workflow');
      if (wfFlag) {
        if ('error' in wfFlag) return { ok: false, stdout: '', stderr: wfFlag.error };
        requestedWorkflow = wfFlag.value;
        i = wfFlag.nextIndex;
        continue;
      }
      const projFlag = parseFlagOption(rest, i, '--project');
      if (projFlag) {
        return {
          ok: false,
          stdout: '',
          stderr: formatRejectedGroupProjectFlagError(claims),
        };
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unexpected argument "${rest[i]}". Usage: specovo-bot card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]`,
      };
    }

    if (rawPhase !== 'plan' && rawPhase !== 'acceptance') {
      return {
        ok: false,
        stdout: '',
        stderr:
          'Missing or invalid `--phase`: expected `plan` or `acceptance`. Usage: specovo-bot card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
      };
    }
    if (!filePath) {
      return {
        ok: false,
        stdout: '',
        stderr:
          'Missing `--file <md-path>`. Usage: specovo-bot card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
      };
    }
    if (!ctx.handlers.submitApprovalCard) {
      return {
        ok: false,
        stdout: '',
        stderr: 'Approval card publisher is unavailable.',
      };
    }

    const projectId = claims.projectId.trim();
    const workflows = ctx.store.listWorkflows(projectId);
    const activeThreadWf = workflows.find(
      (wf) => wf.threadId === claims.threadId && isActiveChangeStage(wf.stage),
    );
    const targetWf = requestedWorkflow
      ? ctx.store.getWorkflowState(projectId, requestedWorkflow)
      : activeThreadWf;

    if (!targetWf) {
      return {
        ok: false,
        stdout: '',
        stderr: requestedWorkflow
          ? `Workflow "${requestedWorkflow}" was not found in project "${projectId}".`
          : 'No active workflow is attached to this thread yet. Run `specovo-bot start <workflow-slug> [--base <ref>]` first (approval cards only apply to the current thread\'s active workflow).',
      };
    }
    if (targetWf.threadId !== claims.threadId) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${targetWf.slug}" belongs to a different thread; approval cards can only be posted inside the workflow's own thread.`,
      };
    }
    if (!isActiveChangeStage(targetWf.stage)) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${targetWf.slug}" is already "${targetWf.stage}"; approval cards can only be posted for an active workflow.`,
      };
    }

    const { artifactsDir: artifactsRootDir } = ctx.store.ensureProjectArtifactsDirs(projectId);
    const allowedSpecovoHomeRoots = [
      ctx.store.paths.workflowArtifactsDir(projectId, targetWf.slug),
      artifactsRootDir,
      ctx.store.paths.worktreeDir(projectId, targetWf.slug),
    ];
    const allowedRoots = [...allowedSpecovoHomeRoots, '/tmp', os.tmpdir()];
    const submission = await readSafeReviewSubmissionFile({
      filePath,
      allowedRoots,
      specovoHome: ctx.store.homeDir,
      allowedSpecovoHomeRoots,
    });

    const phase: ApprovalPhase = rawPhase;
    const submitted = await ctx.handlers.submitApprovalCard({
      projectId,
      slug: targetWf.slug,
      phase,
      submission,
      replyToMessageId: claims.rootMessageId,
      threadId: claims.threadId,
    });

    return {
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        card: 'approval',
        phase: submitted.phase,
        project: submitted.projectId,
        workflow: submitted.slug,
        round: submitted.round,
        riskTier: submitted.riskTier,
        approvalCardId: submitted.approvalCardId,
        ...(submitted.approvalCardMessageId
          ? { approvalCardMessageId: submitted.approvalCardMessageId }
          : {}),
      }),
    };
  }

  return {
    ok: false,
    stdout: '',
    stderr:
      'Usage: specovo-bot card <config | dashboard | approval --phase <plan|acceptance> --file <md-path>>',
  };
}

async function handleInit(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  if (claims.scope !== 'unbound_group') {
    return {
      ok: false,
      stdout: '',
      stderr: '`specovo-bot init` can only be run inside an unbound Feishu group.',
    };
  }
  if (!ctx.handlers.bindUnboundGroupProject) {
    return { ok: false, stdout: '', stderr: 'Project initialization is unavailable.' };
  }

  let project: string | undefined;
  let repoUrl: string | undefined;
  for (let i = 0; i < args.length; ) {
    const repoFlag = parseFlagOption(args, i, '--repo');
    if (repoFlag) {
      if ('error' in repoFlag) return { ok: false, stdout: '', stderr: repoFlag.error };
      repoUrl = repoFlag.value;
      i = repoFlag.nextIndex;
      continue;
    }
    const tok = args[i]!;
    if (tok.startsWith('-')) {
      return {
        ok: false,
        stdout: '',
        stderr: `Unsupported option "${tok}". Usage: specovo-bot init <project> [--repo <git-url>]`,
      };
    }
    if (!project) {
      project = tok.trim();
      i += 1;
      continue;
    }
    return { ok: false, stdout: '', stderr: `Unexpected extra argument "${tok}".` };
  }

  if (!project) {
    return {
      ok: false,
      stdout: '',
      stderr: 'Usage: specovo-bot init <project> [--repo <git-url>]',
    };
  }
  if (!SAFE_IDENTIFIER_PATTERN.test(project)) {
    return {
      ok: false,
      stdout: '',
      stderr: `Invalid project name "${project}": use a simple folder name matching ${SAFE_IDENTIFIER_PATTERN.source} (no host paths or URLs; pass remote URLs via --repo <git-url>).`,
    };
  }
  if (repoUrl !== undefined && !isFormalRemoteGitUrl(repoUrl)) {
    return {
      ok: false,
      stdout: '',
      stderr:
        'Invalid `--repo` value: must be a remote Git URL starting with https://, http://, ssh://, or git@ (local host filesystem paths are not allowed).',
    };
  }

  const res = await ctx.handlers.bindUnboundGroupProject({
    chatId: claims.chatId,
    messageId: claims.messageId,
    rootMessageId: claims.rootMessageId,
    threadId: claims.threadId,
    ...(claims.eventId ? { eventId: claims.eventId } : {}),
    senderId: claims.senderId,
    target: repoUrl ?? project,
    projectId: project,
    deferOnboardingTurn: true,
  });
  if (!res.ok) {
    return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
  }
  ctx.store.ensureProjectMemoryFile(res.projectId);
  return {
    ok: true,
    stdout: JSON.stringify({
      ok: true,
      project: res.projectId,
      ...(res.currentBranch ? { currentBranch: res.currentBranch } : {}),
    }),
  };
}

async function handleStart(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  if (claims.scope !== 'bound_group' || !claims.projectId) {
    return {
      ok: false,
      stdout: '',
      stderr:
        '`specovo-bot start <workflow-slug> [--base <ref>]` can only be run inside a bound project group.',
    };
  }
  if (!ctx.handlers.startBoundWorkflow) {
    return { ok: false, stdout: '', stderr: 'Workflow launcher is unavailable.' };
  }

  let slug: string | undefined;
  let baseRef: string | undefined;
  for (let i = 0; i < args.length; ) {
    const baseFlag = parseFlagOption(args, i, '--base');
    if (baseFlag) {
      if ('error' in baseFlag) return { ok: false, stdout: '', stderr: baseFlag.error };
      baseRef = baseFlag.value;
      i = baseFlag.nextIndex;
      continue;
    }
    const projFlag = parseFlagOption(args, i, '--project');
    if (projFlag) {
      return {
        ok: false,
        stdout: '',
        stderr: formatRejectedGroupProjectFlagError(claims),
      };
    }
    const tok = args[i]!;
    if (tok.startsWith('-')) {
      return {
        ok: false,
        stdout: '',
        stderr: `Unsupported option "${tok}". Usage: specovo-bot start <workflow-slug> [--base <ref>]`,
      };
    }
    if (!slug) {
      slug = tok.trim();
      i += 1;
      continue;
    }
    return {
      ok: false,
      stdout: '',
      stderr: `Unexpected extra argument "${tok}". Usage: specovo-bot start <workflow-slug> [--base <ref>]`,
    };
  }

  if (!slug || !SEMANTIC_WORKFLOW_SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      stdout: '',
      stderr:
        'A semantic ASCII kebab-case <workflow-slug> is required (matching ^[a-z0-9][a-z0-9-]{1,47}$, e.g. `specovo-bot start add-oauth-login`).',
    };
  }
  if (RESERVED_WORKFLOW_SLUGS.has(slug)) {
    return {
      ok: false,
      stdout: '',
      stderr:
        `Workflow slug "${slug}" is reserved under \`projects/<project>/artifacts/\` ("tmp" and "attachments" cannot be used as workflow slugs). Choose a descriptive kebab-case slug (e.g. \`specovo-bot start fix-${slug}-handling\`).`,
    };
  }

  const res = await ctx.handlers.startBoundWorkflow({
    projectId: claims.projectId,
    chatId: claims.chatId,
    threadId: claims.threadId,
    rootMessageId: claims.rootMessageId,
    messageId: claims.messageId,
    senderId: claims.senderId,
    slug,
    ...(baseRef ? { baseRef } : {}),
  });
  if (!res.ok) {
    return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
  }
  return {
    ok: true,
    stdout: JSON.stringify({
      ok: true,
      workflow: res.slug,
      ...(res.branch ? { branch: res.branch } : {}),
      ...(res.codeBaseRef ? { baseRef: res.codeBaseRef } : {}),
      ...(res.codeTargetBranch ? { targetBranch: res.codeTargetBranch } : {}),
    }),
  };
}

async function handleStage(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  if (claims.scope !== 'bound_group' || !claims.projectId) {
    return {
      ok: false,
      stdout: '',
      stderr:
        '`specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"] [--workflow <slug>]` can only be run inside a bound project group workflow thread.',
    };
  }

  const parsed = parseStageArgs(args);
  if (!parsed.ok) {
    return { ok: false, stdout: '', stderr: parsed.error };
  }
  const { stage: stageVerb, note, workflow: requestedWorkflow } = parsed;

  const projectId = claims.projectId.trim();
  const workflows = ctx.store.listWorkflows(projectId);
  const activeThreadWf = workflows.find(
    (wf) => wf.threadId === claims.threadId && isActiveChangeStage(wf.stage),
  );
  let targetWf: WorkflowState | undefined;
  if (requestedWorkflow !== undefined) {
    if (!SAFE_IDENTIFIER_PATTERN.test(requestedWorkflow)) {
      return {
        ok: false,
        stdout: '',
        stderr: `Invalid workflow slug "${requestedWorkflow}".`,
      };
    }
    targetWf = ctx.store.getWorkflowState(projectId, requestedWorkflow);
    if (!targetWf) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${requestedWorkflow}" was not found in project "${projectId}".`,
      };
    }
    if (targetWf.threadId !== claims.threadId) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${targetWf.slug}" belongs to a different thread; stage transitions can only run inside that workflow's own thread.`,
      };
    }
    if (!isActiveChangeStage(targetWf.stage)) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${targetWf.slug}" is already "${targetWf.stage}" and cannot transition stages.`,
      };
    }
  } else {
    targetWf = activeThreadWf;
    if (!targetWf) {
      return {
        ok: false,
        stdout: '',
        stderr:
          'No active workflow is attached to this thread. Run `specovo-bot start <workflow-slug> [--base <ref>]` first (stage transitions only apply to the current thread\'s active workflow).',
      };
    }
  }

  const workflowStage = WORKFLOW_STAGE_VERB_TO_LIFECYCLE[stageVerb];
  const handlerRes = ctx.handlers.setWorkflowStage
    ? await ctx.handlers.setWorkflowStage({
        projectId,
        slug: targetWf.slug,
        chatId: claims.chatId,
        senderId: claims.senderId,
        threadId: claims.threadId,
        rootMessageId: claims.rootMessageId,
        stageVerb,
        workflowStage,
        ...(note !== undefined ? { note } : {}),
      })
    : undefined;

  if (handlerRes && handlerRes.ok === false) {
    return {
      ok: false,
      stdout: '',
      stderr: sanitizeFeishuErrorMessage(handlerRes.reason),
    };
  }

  if (!ctx.handlers.setWorkflowStage) {
    try {
      ctx.store.updateWorkflowState(projectId, targetWf.slug, (cur) => ({
        ...cur,
        stage: workflowStage,
        updatedAt: new Date().toISOString(),
      }));
    } catch {
      // Best-effort fallback when no stage handler is wired yet.
    }
  }

  const message =
    (handlerRes && handlerRes.ok && handlerRes.message) ||
    `Updated workflow "${targetWf.slug}" stage to ${stageVerb} (${workflowStage})${note ? `: ${note}` : ''}.`;

  return {
    ok: true,
    stdout: JSON.stringify({
      ok: true,
      workflow: targetWf.slug,
      stageVerb,
      workflowStage,
      ...(note !== undefined ? { note } : {}),
      message,
    }),
  };
}

async function handleFinish(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  args: readonly string[],
): Promise<BotControlExecResult> {
  let isAbandon = false;
  let noMerge = false;
  let targetBranch: string | undefined;
  let commitSha: string | undefined;
  let requestedProject: string | undefined;
  let explicitWorkflowFlag: string | undefined;
  let positionalSlug: string | undefined;

  for (let i = 0; i < args.length; ) {
    const token = args[i]!;
    if (token === '--abandon') {
      isAbandon = true;
      i += 1;
      continue;
    }
    if (token === '--no-merge') {
      noMerge = true;
      i += 1;
      continue;
    }
    const branchFlag = parseFlagOption(args, i, '--branch');
    if (branchFlag) {
      if ('error' in branchFlag) return { ok: false, stdout: '', stderr: branchFlag.error };
      targetBranch = branchFlag.value;
      i = branchFlag.nextIndex;
      continue;
    }
    const commitFlag = parseFlagOption(args, i, '--commit');
    if (commitFlag) {
      if ('error' in commitFlag) return { ok: false, stdout: '', stderr: commitFlag.error };
      commitSha = commitFlag.value;
      i = commitFlag.nextIndex;
      continue;
    }
    const wfFlag = parseFlagOption(args, i, '--workflow');
    if (wfFlag) {
      if ('error' in wfFlag) return { ok: false, stdout: '', stderr: wfFlag.error };
      explicitWorkflowFlag = wfFlag.value;
      i = wfFlag.nextIndex;
      continue;
    }
    const projectFlag = parseFlagOption(args, i, '--project');
    if (projectFlag) {
      if ('error' in projectFlag) return { ok: false, stdout: '', stderr: projectFlag.error };
      requestedProject = projectFlag.value;
      i = projectFlag.nextIndex;
      continue;
    }
    if (token.startsWith('-')) {
      return {
        ok: false,
        stdout: '',
        stderr: `Unsupported option "${token}". Usage: specovo-bot finish [--branch <target-branch> | --no-merge | --abandon] [--workflow <slug>]`,
      };
    }
    if (!positionalSlug) {
      positionalSlug = token.trim();
      i += 1;
      continue;
    }
    return {
      ok: false,
      stdout: '',
      stderr: `Unexpected extra argument "${token}". Usage: specovo-bot finish [--branch <target-branch> | --no-merge | --abandon] [--workflow <slug>]`,
    };
  }

  if (
    explicitWorkflowFlag !== undefined &&
    positionalSlug !== undefined &&
    explicitWorkflowFlag !== positionalSlug
  ) {
    return {
      ok: false,
      stdout: '',
      stderr: `Conflicting workflow slugs: --workflow "${explicitWorkflowFlag}" vs positional "${positionalSlug}". Pass --workflow <slug> once.`,
    };
  }
  const requestedSlug = explicitWorkflowFlag ?? positionalSlug;

  if (isAbandon && noMerge) {
    return {
      ok: false,
      stdout: '',
      stderr:
        '`--abandon` and `--no-merge` are mutually exclusive. Use `--abandon` to discard work and delete the branch, or `--no-merge` to finish while preserving branch `specovo/<slug>`.',
    };
  }

  if (noMerge && (targetBranch !== undefined || commitSha !== undefined)) {
    return {
      ok: false,
      stdout: '',
      stderr:
        '`--no-merge` cannot be combined with `--branch` or `--commit` (it closes the worktree while preserving `specovo/<slug>` unmerged).',
    };
  }

  if (isAbandon && (targetBranch !== undefined || commitSha !== undefined)) {
    return {
      ok: false,
      stdout: '',
      stderr:
        '`--abandon` cannot be combined with `--branch` or `--commit`. Usage: specovo-bot finish --abandon [--workflow <slug>]',
    };
  }

  if (claims.scope === 'unbound_group') {
    if (requestedProject !== undefined) {
      return { ok: false, stdout: '', stderr: formatRejectedGroupProjectFlagError(claims) };
    }
    return {
      ok: false,
      stdout: '',
      stderr:
        '`specovo-bot finish` cannot run in an unbound Feishu group. Initialize the group first with `specovo-bot init <project> [--repo <git-url>]`.',
    };
  }

  const resolved = resolveAccessibleProject(ctx.store, claims, requestedProject);
  if (!resolved.ok) {
    return { ok: false, stdout: '', stderr: resolved.reason };
  }
  const { project } = resolved;

  const callerIsGlobalAdmin = isGlobalAdmin(ctx.store, claims.senderId);
  const callerMembership = resolveProjectMembership(project, claims.senderId);
  const allowed = callerMembership !== null || callerIsGlobalAdmin;

  if (!isAbandon) {
    if (!ctx.handlers.finishBoundWorkflow) {
      return { ok: false, stdout: '', stderr: 'Workflow finalizer is unavailable.' };
    }

    let targetWf: WorkflowState | undefined;
    if (requestedSlug !== undefined) {
      if (!SAFE_IDENTIFIER_PATTERN.test(requestedSlug)) {
        return {
          ok: false,
          stdout: '',
          stderr: `Invalid workflow slug "${requestedSlug}".`,
        };
      }
      targetWf = ctx.store.getWorkflowState(project.name, requestedSlug);
      if (!targetWf) {
        return {
          ok: false,
          stdout: '',
          stderr: `Workflow "${requestedSlug}" was not found in project "${project.name}".`,
        };
      }
    } else {
      if (claims.scope !== 'bound_group') {
        return {
          ok: false,
          stdout: '',
          stderr:
            'Direct Messages have no active thread workflow. Pass both `--project <project>` and `--workflow <slug>` (e.g. `specovo-bot finish [--no-merge | --branch <target-branch>] --project <project> --workflow <slug>`; run `specovo-bot status` to inspect workflows).',
        };
      }
      const allWfs = ctx.store.listWorkflows(project.name);
      targetWf = allWfs.find(
        (wf) => wf.threadId === claims.threadId && isActiveChangeStage(wf.stage),
      );
      if (!targetWf) {
        const recentFinishedInThread = [...allWfs]
          .filter((wf) => wf.threadId === claims.threadId && wf.stage === 'finished')
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
        const hint = recentFinishedInThread
          ? ` Hint: this thread's previous workflow "${recentFinishedInThread.slug}" is in "finished" (branch preserved) — pass \`--workflow ${recentFinishedInThread.slug}\` if you merged it and want to mark it merged.`
          : '';
        return {
          ok: false,
          stdout: '',
          stderr: `No active workflow is attached to this thread. Pass \`--workflow <slug>\` to finish a specific workflow (run \`specovo-bot status\` to inspect workflows).${hint}`,
        };
      }
    }

    if (!allowed) {
      return {
        ok: false,
        stdout: '',
        stderr: `Permission denied: only project group members or a Global Admin can finish workflow "${targetWf.slug}".`,
      };
    }

    const crossThread =
      claims.scope !== 'bound_group' || targetWf.threadId !== claims.threadId;
    const res = await ctx.handlers.finishBoundWorkflow({
      projectId: project.name,
      slug: targetWf.slug,
      chatId: project.chatId || claims.chatId,
      threadId: targetWf.threadId,
      senderId: claims.senderId,
      ...(targetBranch ? { targetBranch } : {}),
      ...(commitSha ? { commitSha } : {}),
      ...(noMerge ? { noMerge: true } : {}),
      ...(callerIsGlobalAdmin ? { allowGlobalAdmin: true } : {}),
    });
    if (!res.ok) {
      return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        ...(crossThread ? { project: project.name } : {}),
        workflow: res.slug,
        stage: res.stage,
        ...(res.stage === 'finished' && res.branch ? { branch: res.branch } : {}),
        ...(res.stage !== 'finished' && res.targetBranch ? { targetBranch: res.targetBranch } : {}),
        ...(res.commitSha ? { commitSha: res.commitSha } : {}),
        ...(crossThread ? { crossThread: true } : {}),
      }),
    };
  }

  let targetWf: WorkflowState | undefined;
  if (requestedSlug !== undefined) {
    if (!SAFE_IDENTIFIER_PATTERN.test(requestedSlug)) {
      return {
        ok: false,
        stdout: '',
        stderr: `Invalid workflow slug "${requestedSlug}".`,
      };
    }
    targetWf = ctx.store.getWorkflowState(project.name, requestedSlug);
    if (!targetWf) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${requestedSlug}" was not found in project "${project.name}".`,
      };
    }
    if (!isActiveChangeStage(targetWf.stage)) {
      return {
        ok: false,
        stdout: '',
        stderr: `Workflow "${targetWf.slug}" is already "${targetWf.stage}" and cannot be abandoned.`,
      };
    }
  } else {
    if (claims.scope !== 'bound_group') {
      return {
        ok: false,
        stdout: '',
        stderr:
          'Direct Messages have no active thread workflow. Pass both `--project <project>` and `--workflow <slug>` (e.g. `specovo-bot finish --abandon --project <project> --workflow <slug>`; run `specovo-bot status` to list projects and active workflows).',
      };
    }
    targetWf = ctx.store
      .listWorkflows(project.name)
      .find((wf) => wf.threadId === claims.threadId && isActiveChangeStage(wf.stage));
    if (!targetWf) {
      return {
        ok: false,
        stdout: '',
        stderr:
          'No active workflow is attached to this thread. Pass `--workflow <slug>` to abandon a specific unfinished workflow in this project (run `specovo-bot status` to list active workflows).',
      };
    }
  }

  if (!allowed) {
    return {
      ok: false,
      stdout: '',
      stderr: `Permission denied: only project group members or a Global Admin can abandon workflow "${targetWf.slug}".`,
    };
  }

  if (!ctx.handlers.abandonBoundWorkflow) {
    return { ok: false, stdout: '', stderr: 'Workflow abandon handler is unavailable.' };
  }

  const crossThread =
    claims.scope !== 'bound_group' || targetWf.threadId !== claims.threadId;
  const res = await ctx.handlers.abandonBoundWorkflow({
    projectId: project.name,
    slug: targetWf.slug,
    chatId: claims.chatId,
    ...(claims.scope === 'bound_group' ? { callerThreadId: claims.threadId } : {}),
    senderId: claims.senderId,
    ...(callerIsGlobalAdmin ? { allowGlobalAdmin: true } : {}),
  });
  if (!res.ok) {
    return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
  }
  return {
    ok: true,
    stdout: JSON.stringify({
      ok: true,
      project: project.name,
      workflow: targetWf.slug,
      stage: 'abandoned',
      crossThread,
    }),
  };
}

export async function executeBotControlCommand(
  ctx: BotControlCommandContext,
  claims: BotTurnTokenPayload,
  argv: readonly string[],
): Promise<BotControlExecResult> {
  const [cmd, ...rest] = argv;
  if (!cmd || isHelpFlag(cmd) || rest.some((arg) => arg === '--help' || arg === '-h')) {
    return { ok: true, stdout: formatSpecovoBotUsage(claims.scope) };
  }
  try {
    if (cmd === 'status') {
      return await handleStatus(ctx, claims, rest);
    }
    if (cmd === 'card') {
      return await handleCard(ctx, claims, rest);
    }
    if (cmd === 'init') {
      return await handleInit(ctx, claims, rest);
    }
    if (cmd === 'start') {
      return await handleStart(ctx, claims, rest);
    }
    if (cmd === 'stage') {
      return await handleStage(ctx, claims, rest);
    }
    if (cmd === 'finish') {
      return await handleFinish(ctx, claims, rest);
    }
    return {
      ok: false,
      stdout: '',
      stderr: `Unknown command "${cmd}". Run \`specovo-bot --help\` for usage.`,
    };
  } catch (error) {
    ctx.logger?.warn('specovo-bot control command failed', {
      cmd,
      scope: claims.scope,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      stdout: '',
      stderr: sanitizeFeishuErrorMessage(error),
    };
  }
}

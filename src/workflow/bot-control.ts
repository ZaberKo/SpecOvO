import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isVerifiedMaintainer } from '../execution/auth-guard.js';
import { getSymbolicHeadBranch, isGitRepository } from '../execution/git.js';
import type {
  ConfigPanelController,
  ProjectDashboardController,
} from '../feishu/cards/index.js';
import {
  validateReviewSubmission,
  type ApprovalPhase,
  type ReviewSubmission,
} from '../feishu/docs/review-renderer.js';
import type {
  BindUnboundGroupProjectInput,
  BindUnboundGroupProjectResult,
} from '../feishu/gateway/router.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import {
  resolveFeishuWebOrigin,
  type ChangeLifecycleStage,
  type WorkflowStageVerb,
} from '../feishu/types.js';
import {
  RESERVED_WORKFLOW_SLUGS,
  SAFE_IDENTIFIER_PATTERN,
  assertPathWithinBoundary,
  resolveEffectiveConfigFromLayers,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import type {
  ApprovalCardSubmissionInput,
  ApprovalCardSubmissionResult,
  WorkflowLogger,
} from './types.js';

export type BotTurnScope = 'dm' | 'unbound_group' | 'bound_group';

export interface BotTurnTokenPayload {
  readonly scope: BotTurnScope;
  readonly senderId: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly messageId: string;
  readonly eventId?: string;
  readonly projectId?: string;
  readonly exp: number;
}

export interface BotControlExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr?: string;
}

export interface WorkflowStartRequest {
  readonly projectId: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly slug: string;
  readonly baseRef?: string;
}

export type WorkflowStartResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly worktreePath: string;
      readonly branch?: string;
      readonly codeBaseRef?: string;
      readonly codeTargetBranch?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface WorkflowFinishRequest {
  readonly projectId: string;
  readonly slug: string;
  readonly chatId: string;
  readonly threadId: string;
  readonly senderId: string;
  readonly targetBranch?: string;
  readonly commitSha?: string;
}

export type WorkflowFinishResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly stage: 'merged';
      readonly targetBranch?: string;
      readonly commitSha?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface WorkflowAbandonRequest {
  readonly projectId: string;
  readonly slug: string;
  readonly chatId: string;
  readonly callerThreadId?: string;
  readonly senderId: string;
  readonly allowGlobalAdmin?: boolean;
}

export type WorkflowAbandonResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly stage: 'abandoned';
    }
  | { readonly ok: false; readonly reason: string };

export const WORKFLOW_STAGE_VERBS = ['grill', 'plan', 'apply', 'verify', 'sync'] as const;

export const WORKFLOW_STAGE_VERB_TO_LIFECYCLE: Readonly<
  Record<WorkflowStageVerb, ChangeLifecycleStage>
> = {
  grill: 'intake',
  plan: 'plan_review',
  apply: 'coding',
  verify: 'verifying',
  sync: 'merging',
};

export interface WorkflowStageRequest {
  readonly projectId: string;
  readonly slug?: string;
  readonly chatId?: string;
  readonly senderId: string;
  readonly threadId: string;
  readonly rootMessageId: string;
  readonly stageVerb: WorkflowStageVerb;
  readonly workflowStage: ChangeLifecycleStage;
  readonly note?: string;
}

export type WorkflowStageResult =
  | {
      readonly ok: true;
      readonly slug?: string;
      readonly stageVerb?: WorkflowStageVerb;
      readonly workflowStage?: ChangeLifecycleStage;
      readonly message?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface BotControlServerOptions {
  readonly store: SpecovoStore;
  readonly configPanel: ConfigPanelController;
  readonly dashboard: ProjectDashboardController;
  readonly submitApprovalCard?: (
    input: ApprovalCardSubmissionInput,
  ) => Promise<ApprovalCardSubmissionResult>;
  readonly bindUnboundGroupProject?: (
    input: BindUnboundGroupProjectInput,
  ) => Promise<BindUnboundGroupProjectResult>;
  readonly startBoundWorkflow?: (
    request: WorkflowStartRequest,
  ) => Promise<WorkflowStartResult>;
  readonly setWorkflowStage?: (
    request: WorkflowStageRequest,
  ) => Promise<WorkflowStageResult | void> | WorkflowStageResult | void;
  readonly finishBoundWorkflow?: (
    request: WorkflowFinishRequest,
  ) => Promise<WorkflowFinishResult>;
  readonly abandonBoundWorkflow?: (
    request: WorkflowAbandonRequest,
  ) => Promise<WorkflowAbandonResult>;
  readonly logger?: WorkflowLogger;
}

export type BotControlHandlers = BotControlServerOptions;

/**
 * Semantic ASCII `kebab-case` workflow slug required by `specovo-bot start <workflow-slug>`
 * (mirrors Spec-as-Source `<repo>/spec/changes/<slug>/` naming rules).
 */
export const SEMANTIC_WORKFLOW_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;

const TURN_TOKEN_TTL_MS = 15 * 60_000;
const SUN_PATH_SAFE_MAX_BYTES = 100;
const TERMINAL_WORKFLOW_STAGES = new Set(['merged', 'abandoned', 'reverted']);
const REMOTE_GIT_URL_PREFIXES = ['https://', 'http://', 'ssh://', 'git@'] as const;

const SPECOVO_BOT_HELP = [
  'Usage: specovo-bot <command> [options]',
  '',
  'Commands:',
  '  status [--project <project>] [--workflow <slug>]',
  '      Inspect accessible projects, current repo branch, active workflows, recent history, or a single workflow.',
  '  card config [--project <project>]',
  '      Send Global Config Card (Global Admin DM without --project) or Project Config Card (in-thread in bound groups).',
  '  card dashboard [--project <project>]',
  '      Ensure and refresh the single pinned Project Board in main chat + chat_tab Board Doc (or send Project Dashboard Card in Global Admin DM).',
  '  card approval --phase <plan|acceptance> --file <json-path>',
  '      Validate ReviewSubmission JSON, publish the single-page folded Review Cloud Doc, supersede any prior pending card, and post a new in-thread Approval Card.',
  '  init <project> [--repo <git-url>]',
  '      Initialize/connect a project repository for this unbound group (Group Owner / Group Admin only).',
  '  start <workflow-slug> [--base <ref>]',
  '      Start a new workflow in this bound group thread with a semantic ASCII kebab-case slug and optional Git base ref (branch, tag, or commit; defaults to current HEAD).',
  '  stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
  '      Explicitly transition the active workflow stage, refresh tasks.md progress, and update the in-thread Workflow Card + Project Board.',
  '  finish [--branch <target-branch>]',
  '      Finalize an approved, merged workflow in this bound group thread (auto-detecting target branch and commit SHA from Git): sync Cloud Docs spec mirror, tear down worktree, detach thread, Unpin Workflow Card, refresh Project Board, and broadcast Merged delivery.',
  '  finish --abandon [<workflow-slug>] [--project <project>]',
  '      Abandon an unfinished workflow (this thread when <workflow-slug> is omitted, another thread in this project by <workflow-slug>, or with --project <project> in Global Admin DM): stop subagents/Herdr, delete worktree, detach thread, Unpin Workflow Card as Abandoned, and refresh Project Board.',
].join('\n');

export function resolveInternalSpecovoBotBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'scripts');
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

function resolveReviewDocUrl(store: SpecovoStore, wf: WorkflowState): string | undefined {
  const token =
    wf.acceptanceDocToken?.trim() ||
    wf.gate2DocToken?.trim() ||
    wf.reviewDocToken?.trim() ||
    wf.planDocToken?.trim() ||
    wf.gate1DocToken?.trim();
  if (!token) {
    return undefined;
  }
  if (/^https?:\/\//i.test(token)) {
    return token;
  }
  return `${resolveWebOrigin(store)}/docx/${encodeURIComponent(token)}`;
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

function summarizeWorkflowItem(store: SpecovoStore, wf: WorkflowState): Record<string, unknown> {
  const reviewDocUrl = resolveReviewDocUrl(store, wf);
  return {
    slug: wf.slug,
    stage: wf.stage,
    ...(wf.branch ? { branch: wf.branch } : {}),
    ...(wf.codeBaseRef ? { codeBaseRef: wf.codeBaseRef } : {}),
    ...(wf.codeTargetBranch ? { codeTargetBranch: wf.codeTargetBranch } : {}),
    ...(wf.riskTier ? { riskTier: wf.riskTier } : {}),
    ...(wf.revisionRound > 0 ? { revisionRound: wf.revisionRound } : {}),
    ...(reviewDocUrl ? { reviewDocUrl } : {}),
    ...(wf.coder ? { coderOverride: wf.coder } : {}),
    ...(wf.reviewer ? { reviewerOverride: wf.reviewer } : {}),
    updatedAt: wf.updatedAt,
  };
}

function summarizeWorkflowDetail(store: SpecovoStore, wf: WorkflowState): Record<string, unknown> {
  const reviewDocUrl = resolveReviewDocUrl(store, wf);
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
    ...(reviewDocUrl ? { reviewDocUrl } : {}),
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
    .filter((w) => !TERMINAL_WORKFLOW_STAGES.has(w.stage))
    .map((w) => summarizeWorkflowItem(store, w));

  const recentHistory = workflows
    .filter((w) => TERMINAL_WORKFLOW_STAGES.has(w.stage))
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
    activeWorkflows,
    recentHistory,
    totalWorkflows: workflows.length,
    effectiveConfig: summarizeEffectiveRoles(store, project.name),
  };
}

function isHelpFlag(token: string | undefined): boolean {
  return token === '--help' || token === '-h' || token === 'help';
}

function parseFlagOption(
  args: readonly string[],
  startIndex: number,
  flagName: string,
): { value: string; nextIndex: number } | { error: string } | undefined {
  const token = args[startIndex];
  if (token === flagName) {
    const val = args[startIndex + 1]?.trim();
    if (!val || val.startsWith('-')) {
      return { error: `Missing value for ${flagName}` };
    }
    return { value: val, nextIndex: startIndex + 2 };
  }
  if (token?.startsWith(`${flagName}=`)) {
    const val = token.slice(flagName.length + 1).trim();
    if (!val || val.startsWith('-')) {
      return { error: `Missing value for ${flagName}=` };
    }
    return { value: val, nextIndex: startIndex + 1 };
  }
  return undefined;
}

function isFormalRemoteGitUrl(value: string): boolean {
  if (!value || /\s/.test(value) || value.startsWith('-')) {
    return false;
  }
  return REMOTE_GIT_URL_PREFIXES.some(
    (prefix) => value.startsWith(prefix) && value.length > prefix.length,
  );
}

async function readSafeReviewSubmissionFile(params: {
  readonly filePath: string;
  readonly allowedRoots: readonly string[];
  readonly specovoHome?: string;
  readonly allowedSpecovoHomeRoots?: readonly string[];
}): Promise<ReviewSubmission> {
  const rawPath = params.filePath.trim();
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('Invalid review JSON file path.');
  }

  let resolvedRealFile: string | undefined;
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
    const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (!candidate.startsWith(prefix)) {
      continue;
    }
    try {
      const realCandidate = await fs.realpath(candidate);
      if (realCandidate.startsWith(prefix)) {
        resolvedRealFile = realCandidate;
        break;
      }
    } catch {
      continue;
    }
  }

  if (resolvedRealFile && params.specovoHome) {
    const resolvedHome = await fs
      .realpath(path.resolve(params.specovoHome))
      .catch(() => path.resolve(params.specovoHome!));
    const homePrefix = resolvedHome.endsWith(path.sep)
      ? resolvedHome
      : `${resolvedHome}${path.sep}`;
    if (resolvedRealFile.startsWith(homePrefix)) {
      const allowedHomePrefixes: string[] = [];
      for (const dir of params.allowedSpecovoHomeRoots ?? []) {
        if (!dir.trim()) continue;
        const realAllowed = await fs.realpath(path.resolve(dir)).catch(() => path.resolve(dir));
        allowedHomePrefixes.push(
          realAllowed.endsWith(path.sep) ? realAllowed : `${realAllowed}${path.sep}`,
        );
      }
      if (!allowedHomePrefixes.some((prefix) => resolvedRealFile!.startsWith(prefix))) {
        resolvedRealFile = undefined;
      }
    }
  }

  if (!resolvedRealFile) {
    throw new Error(
      'Review JSON file must exist inside the project artifacts directory (artifacts/<slug>/ or artifacts/tmp/), the workflow worktree, or /tmp.',
    );
  }

  const stat = await fs.stat(resolvedRealFile);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 2 * 1024 * 1024) {
    throw new Error('Review JSON file must be a non-empty regular file (<= 2 MiB).');
  }

  const text = await fs.readFile(resolvedRealFile, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Review JSON file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateReviewSubmission(parsed);
}

/**
 * Host-side control plane for the private internal `specovo-bot` CLI.
 * Listens on a `0600` local Unix socket and verifies a host-signed ephemeral HMAC
 * `SPECOVO_BOT_TOKEN` on every invocation so `Orchestrator` can run `status`, `card`,
 * `init`, and `start` without exposing secrets, host paths, or arbitrary CLI commands.
 */
export class BotControlServer {
  private readonly store: SpecovoStore;
  private readonly configPanel: ConfigPanelController;
  private readonly dashboard: ProjectDashboardController;
  private readonly submitApprovalCard?: BotControlServerOptions['submitApprovalCard'];
  private readonly bindUnboundGroupProject?: BotControlServerOptions['bindUnboundGroupProject'];
  private readonly startBoundWorkflow?: BotControlServerOptions['startBoundWorkflow'];
  private readonly setWorkflowStage?: BotControlServerOptions['setWorkflowStage'];
  private readonly finishBoundWorkflow?: BotControlServerOptions['finishBoundWorkflow'];
  private readonly abandonBoundWorkflow?: BotControlServerOptions['abandonBoundWorkflow'];
  private readonly logger?: WorkflowLogger;

  private readonly secretKey: Buffer = crypto.randomBytes(32);
  private readonly socketPath: string;
  private readonly fallbackSocketDir: string | undefined;
  private server: net.Server | undefined;

  public constructor(options: BotControlServerOptions) {
    this.store = options.store;
    this.configPanel = options.configPanel;
    this.dashboard = options.dashboard;
    this.submitApprovalCard = options.submitApprovalCard;
    this.bindUnboundGroupProject = options.bindUnboundGroupProject;
    this.startBoundWorkflow = options.startBoundWorkflow;
    this.setWorkflowStage = options.setWorkflowStage;
    this.finishBoundWorkflow = options.finishBoundWorkflow;
    this.abandonBoundWorkflow = options.abandonBoundWorkflow;
    this.logger = options.logger;

    const suffix = crypto.randomBytes(6).toString('hex');
    const primaryRunSock = path.join(
      this.store.paths.runDir,
      `bot-${process.pid}-${suffix}.sock`,
    );
    if (Buffer.byteLength(primaryRunSock, 'utf8') <= SUN_PATH_SAFE_MAX_BYTES) {
      this.socketPath = primaryRunSock;
      this.fallbackSocketDir = undefined;
    } else {
      const fallbackDir = path.join(os.tmpdir(), `spv-run-${process.pid}-${suffix}`);
      this.fallbackSocketDir = fallbackDir;
      this.socketPath = path.join(fallbackDir, 'b.sock');
    }
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  private async pruneDeadPidBotSockets(): Promise<void> {
    const runDir = this.store.paths.runDir;
    let entries: Array<{ name: string }>;
    try {
      entries = await fs.readdir(runDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const match = /^bot-(\d+)-[0-9a-f]+\.sock$/.exec(entry.name);
      if (!match) {
        continue;
      }
      const recordedPid = Number.parseInt(match[1]!, 10);
      if (!Number.isInteger(recordedPid) || recordedPid <= 0 || recordedPid === process.pid) {
        continue;
      }
      let processAlive = true;
      try {
        process.kill(recordedPid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') {
          processAlive = false;
        }
      }
      if (processAlive) {
        continue;
      }
      try {
        const candidate = assertPathWithinBoundary(runDir, path.join(runDir, entry.name));
        await fs.unlink(candidate);
      } catch {
        // Best-effort cleanup of stale socket file from crashed daemon.
      }
    }
  }

  public async start(): Promise<string> {
    if (this.server) {
      return this.socketPath;
    }

    await fs.mkdir(this.store.paths.runDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.store.paths.runDir, 0o700).catch(() => undefined);
    await this.pruneDeadPidBotSockets();
    if (this.fallbackSocketDir) {
      await fs.mkdir(this.fallbackSocketDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.fallbackSocketDir, 0o700).catch(() => undefined);
    }

    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        if (nl === -1) {
          if (buffer.length > 65_536) {
            socket.end(`${JSON.stringify({ ok: false, stderr: 'Request too large.' })}\n`);
          }
          return;
        }
        const line = buffer.slice(0, nl);
        buffer = '';
        void this.handleRawRequest(line)
          .then((res) => {
            socket.end(`${JSON.stringify(res)}\n`);
          })
          .catch((err) => {
            socket.end(
              `${JSON.stringify({
                ok: false,
                stderr: sanitizeFeishuErrorMessage(err),
              })}\n`,
            );
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    await fs.chmod(this.socketPath, 0o600);
    this.server = server;
    return this.socketPath;
  }

  public async close(): Promise<void> {
    const active = this.server;
    this.server = undefined;
    if (!active) {
      return;
    }
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
    });
    await fs.unlink(this.socketPath).catch(() => undefined);
    if (this.fallbackSocketDir) {
      await fs.rmdir(this.fallbackSocketDir).catch(() => undefined);
    }
  }

  public signTurnToken(payload: Omit<BotTurnTokenPayload, 'exp'>): string {
    const full: BotTurnTokenPayload = {
      ...payload,
      exp: Date.now() + TURN_TOKEN_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.secretKey)
      .update(encoded)
      .digest('hex');
    return `${encoded}.${sig}`;
  }

  public verifyTurnToken(token: string): BotTurnTokenPayload | undefined {
    const dot = token.indexOf('.');
    if (dot <= 0 || dot >= token.length - 1) {
      return undefined;
    }
    const encoded = token.slice(0, dot);
    const sigHex = token.slice(dot + 1);
    const expectedHex = crypto
      .createHmac('sha256', this.secretKey)
      .update(encoded)
      .digest('hex');
    if (sigHex.length !== expectedHex.length) {
      return undefined;
    }
    const a = Buffer.from(sigHex, 'utf8');
    const b = Buffer.from(expectedHex, 'utf8');
    if (!crypto.timingSafeEqual(a, b)) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as BotTurnTokenPayload;
      if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
        return undefined;
      }
      if (!parsed.senderId || !parsed.chatId || !parsed.scope) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  public buildOrchestratorTurnEnv(
    payload: Omit<BotTurnTokenPayload, 'exp'>,
    basePath?: string,
  ): Record<string, string> {
    const binDir = resolveInternalSpecovoBotBinDir();
    const currentPath = basePath ?? process.env.PATH ?? '';
    const entries = currentPath
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    const nextPath = entries.includes(binDir)
      ? entries.join(path.delimiter)
      : [binDir, ...entries].join(path.delimiter);
    return {
      SPECOVO_BOT_SOCK: this.socketPath,
      SPECOVO_BOT_TOKEN: this.signTurnToken(payload),
      PATH: nextPath,
    };
  }

  private async handleRawRequest(line: string): Promise<BotControlExecResult> {
    let parsed: {
      token?: unknown;
      argv?: unknown;
      command?: unknown;
      stage?: unknown;
      note?: unknown;
    };
    try {
      parsed = JSON.parse(line) as {
        token?: unknown;
        argv?: unknown;
        command?: unknown;
        stage?: unknown;
        note?: unknown;
      };
    } catch {
      return { ok: false, stdout: '', stderr: 'Malformed control request.' };
    }
    if (typeof parsed.token !== 'string') {
      return { ok: false, stdout: '', stderr: 'Missing turn token or arguments.' };
    }
    const claims = this.verifyTurnToken(parsed.token);
    if (!claims) {
      return { ok: false, stdout: '', stderr: 'Invalid or expired turn token.' };
    }
    if (parsed.command === 'stage') {
      const stageArgs: string[] = [];
      if (typeof parsed.stage === 'string' && parsed.stage.trim()) {
        stageArgs.push(parsed.stage.trim());
      }
      if (typeof parsed.note === 'string' && parsed.note.trim()) {
        stageArgs.push('--note', parsed.note.trim());
      }
      return this.executeArgs(claims, ['stage', ...stageArgs]);
    }
    if (!Array.isArray(parsed.argv)) {
      return { ok: false, stdout: '', stderr: 'Missing turn token or arguments.' };
    }
    const argv = parsed.argv.map((item) => String(item));
    return this.executeArgs(claims, argv);
  }

  /**
   * Executes one of the 6 flat symmetric `specovo-bot` commands (`status`, `card`, `init`, `start`, `stage`, `finish`)
   * with strict scope and deterministic `senderId` RBAC enforcement.
   */
  public async executeArgs(
    claims: BotTurnTokenPayload,
    argv: readonly string[],
  ): Promise<BotControlExecResult> {
    const [cmd, ...rest] = argv;
    if (!cmd || isHelpFlag(cmd) || rest.some((arg) => arg === '--help' || arg === '-h')) {
      return { ok: true, stdout: SPECOVO_BOT_HELP };
    }
    try {
      if (cmd === 'status') {
        return await this.handleStatus(claims, rest);
      }
      if (cmd === 'card') {
        return await this.handleCard(claims, rest);
      }
      if (cmd === 'init') {
        return await this.handleInit(claims, rest);
      }
      if (cmd === 'start') {
        return await this.handleStart(claims, rest);
      }
      if (cmd === 'stage') {
        return await this.handleStage(claims, rest);
      }
      if (cmd === 'finish') {
        return await this.handleFinish(claims, rest);
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unknown command "${cmd}". Run \`specovo-bot --help\` for usage.`,
      };
    } catch (error) {
      this.logger?.warn('specovo-bot control command failed', {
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

  private resolveAccessibleProject(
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
      if (requestedProject && requestedProject !== currentProjectId) {
        return {
          ok: false,
          reason: `Cross-project access is not allowed from this group (bound to "${currentProjectId}").`,
        };
      }
      const project = this.store.getProject(currentProjectId);
      if (!project) {
        return { ok: false, reason: `Project "${currentProjectId}" was not found.` };
      }
      const role = resolveProjectMembership(project, claims.senderId) ?? 'Member';
      return { ok: true, project, role };
    }

    if (claims.scope === 'dm') {
      if (!isGlobalAdmin(this.store, claims.senderId)) {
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
      const project = this.store.getProject(requestedProject);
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

  private async handleStatus(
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
      const boundNow = this.store.findProjectByChatId(claims.chatId);
      if (boundNow) {
        const role = resolveProjectMembership(boundNow, claims.senderId) ?? 'Maintainer';
        return {
          ok: true,
          stdout: JSON.stringify({
            scope: 'bound_group',
            initialized: boundNow.initialized,
            project: await summarizeProjectForCaller(this.store, boundNow, role),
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
      const resolved = this.resolveAccessibleProject(claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      const wf = this.store.getWorkflowState(resolved.project.name, requestedWorkflow);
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
          workflow: summarizeWorkflowDetail(this.store, wf),
        }),
      };
    }

    if (claims.scope === 'bound_group') {
      const resolved = this.resolveAccessibleProject(claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          scope: 'bound_group',
          project: await summarizeProjectForCaller(this.store, resolved.project, resolved.role),
        }),
      };
    }

    // DM scope: strictly Global Admin only; returns global defaults + all registered projects.
    if (!isGlobalAdmin(this.store, claims.senderId)) {
      return {
        ok: false,
        stdout: '',
        stderr: 'Permission denied: Direct messages are reserved for Global Admins.',
      };
    }

    const projects: Array<Record<string, unknown>> = [];
    for (const projectId of this.store.listProjectIds()) {
      if (requestedProject && projectId !== requestedProject) {
        continue;
      }
      try {
        const project = this.store.readProjectConfig(projectId);
        const role = resolveProjectMembership(project, claims.senderId) ?? 'Global Admin';
        projects.push(await summarizeProjectForCaller(this.store, project, role));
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
        globalDefaults: summarizeEffectiveRoles(this.store),
        projects,
      }),
    };
  }

  private async handleCard(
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
          const res = await this.configPanel.sendGlobalConfigCardDm(claims.senderId);
          if (!res.ok) {
            return { ok: false, stdout: '', stderr: res.reason };
          }
          return {
            ok: true,
            stdout: JSON.stringify({ ok: true, card: 'global_config', cardId: res.cardId }),
          };
        }
        const resolved = this.resolveAccessibleProject(claims, requestedProject);
        if (!resolved.ok) {
          return { ok: false, stdout: '', stderr: resolved.reason };
        }
        const sent = await this.configPanel.sendProjectConfigCardDm(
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
        const resolved = this.resolveAccessibleProject(claims, requestedProject);
        if (!resolved.ok) {
          return { ok: false, stdout: '', stderr: resolved.reason };
        }
        const sent = await this.configPanel.sendProjectConfigCardToGroup(
          resolved.project.name,
          claims.rootMessageId,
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

      const resolved = this.resolveAccessibleProject(claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      if (claims.scope === 'dm') {
        const sent = await this.dashboard.sendDashboardCardDm(
          resolved.project.name,
          claims.senderId,
        );
        await this.dashboard.refreshProjectDashboard(resolved.project.name).catch(() => undefined);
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
      const ensured = await this.dashboard.ensureProjectDashboard(resolved.project.name);
      const boardDocUrl =
        ensured.boardDocUrl ??
        this.dashboard.getBoardDocSynchronizer?.()?.getBoardDocUrl(resolved.project.name);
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
            '`specovo-bot card approval --phase <plan|acceptance> --file <json-path>` can only be run inside a bound project group workflow thread.',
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
        return {
          ok: false,
          stdout: '',
          stderr: `Unexpected argument "${rest[i]}". Usage: specovo-bot card approval --phase <plan|acceptance> --file <json-path>`,
        };
      }

      if (rawPhase !== 'plan' && rawPhase !== 'acceptance') {
        return {
          ok: false,
          stdout: '',
          stderr:
            'Missing or invalid `--phase`: expected `plan` or `acceptance`. Usage: specovo-bot card approval --phase <plan|acceptance> --file <json-path>',
        };
      }
      if (!filePath) {
        return {
          ok: false,
          stdout: '',
          stderr:
            'Missing `--file <json-path>`. Usage: specovo-bot card approval --phase <plan|acceptance> --file <json-path>',
        };
      }
      if (!this.submitApprovalCard) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Approval card publisher is unavailable.',
        };
      }

      const projectId = claims.projectId.trim();
      const workflows = this.store.listWorkflows(projectId);
      const activeThreadWf = workflows.find(
        (wf) =>
          wf.threadId === claims.threadId &&
          !TERMINAL_WORKFLOW_STAGES.has(wf.stage),
      );
      const targetWf = requestedWorkflow
        ? this.store.getWorkflowState(projectId, requestedWorkflow)
        : activeThreadWf;

      if (!targetWf) {
        return {
          ok: false,
          stdout: '',
          stderr: requestedWorkflow
            ? `Workflow "${requestedWorkflow}" was not found in project "${projectId}".`
            : 'No active workflow is attached to this thread yet. Run `specovo-bot start <workflow-slug>` first.',
        };
      }
      if (targetWf.threadId !== claims.threadId) {
        return {
          ok: false,
          stdout: '',
          stderr: `Workflow "${targetWf.slug}" belongs to a different thread; approval cards can only be posted inside the workflow's own thread.`,
        };
      }

      const scratchTmpDir = this.store.ensureProjectScratchTmpDir(projectId);
      const allowedSpecovoHomeRoots = [
        this.store.paths.workflowArtifactsDir(projectId, targetWf.slug),
        scratchTmpDir,
        this.store.paths.artifactsRootDir(projectId),
        this.store.paths.worktreeDir(projectId, targetWf.slug),
      ];
      const allowedRoots = [...allowedSpecovoHomeRoots, '/tmp', os.tmpdir()];
      const submission = await readSafeReviewSubmissionFile({
        filePath,
        allowedRoots,
        specovoHome: this.store.homeDir,
        allowedSpecovoHomeRoots,
      });

      const phase: ApprovalPhase = rawPhase;
      const submitted = await this.submitApprovalCard({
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
          reviewDocToken: submitted.reviewDocToken,
          reviewDocUrl: submitted.reviewDocUrl,
        }),
      };
    }

    return {
      ok: false,
      stdout: '',
      stderr:
        'Usage: specovo-bot card <config | dashboard | approval --phase <plan|acceptance> --file <json-path>>',
    };
  }

  private async handleInit(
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
    if (!this.bindUnboundGroupProject) {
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

    const res = await this.bindUnboundGroupProject({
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
    this.store.ensureProjectMemoryFile(res.projectId);
    // Never leak host `repoPath` back into Feishu conversation context!
    return {
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        project: res.projectId,
        ...(res.currentBranch ? { currentBranch: res.currentBranch } : {}),
      }),
    };
  }

  private async handleStart(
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
    if (!this.startBoundWorkflow) {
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
          'Workflow slug "tmp" is reserved for the shared project scratch directory (`artifacts/tmp/`). Choose a descriptive kebab-case slug (e.g. `specovo-bot start fix-tmp-handling`).',
      };
    }

    const res = await this.startBoundWorkflow({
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

  private async handleStage(
    claims: BotTurnTokenPayload,
    args: readonly string[],
  ): Promise<BotControlExecResult> {
    if (claims.scope !== 'bound_group' || !claims.projectId) {
      return {
        ok: false,
        stdout: '',
        stderr:
          '`specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]` can only be run inside a bound project group workflow thread.',
      };
    }

    let stageVerb: WorkflowStageVerb | undefined;
    let note: string | undefined;
    for (let i = 0; i < args.length; ) {
      const token = args[i]!;
      if (token === '--note') {
        const val = args[i + 1]?.trim();
        if (!val) {
          return { ok: false, stdout: '', stderr: 'Missing value for --note' };
        }
        note = val;
        i += 2;
        continue;
      }
      if (token.startsWith('--note=')) {
        const val = token.slice('--note='.length).trim();
        if (!val) {
          return { ok: false, stdout: '', stderr: 'Missing value for --note=' };
        }
        note = val;
        i += 1;
        continue;
      }
      if (token.startsWith('-')) {
        return {
          ok: false,
          stdout: '',
          stderr: `Unsupported option "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
        };
      }
      if (!stageVerb) {
        const normalized = token.trim().toLowerCase();
        if (!(WORKFLOW_STAGE_VERBS as readonly string[]).includes(normalized)) {
          return {
            ok: false,
            stdout: '',
            stderr: `Invalid stage "${token}". Expected one of: ${WORKFLOW_STAGE_VERBS.join(', ')}. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
          };
        }
        stageVerb = normalized as WorkflowStageVerb;
        i += 1;
        continue;
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unexpected extra argument "${token}". Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]`,
      };
    }

    if (!stageVerb) {
      return {
        ok: false,
        stdout: '',
        stderr:
          'Missing <stage>. Expected one of: grill, plan, apply, verify, sync. Usage: specovo-bot stage <grill|plan|apply|verify|sync> [--note "<short-status>"]',
      };
    }

    const projectId = claims.projectId.trim();
    const activeThreadWf = this.store
      .listWorkflows(projectId)
      .find(
        (wf) =>
          wf.threadId === claims.threadId &&
          !TERMINAL_WORKFLOW_STAGES.has(wf.stage),
      );
    if (!activeThreadWf) {
      return {
        ok: false,
        stdout: '',
        stderr:
          'No active workflow is attached to this thread. Run `specovo-bot start <workflow-slug>` first.',
      };
    }

    const workflowStage = WORKFLOW_STAGE_VERB_TO_LIFECYCLE[stageVerb];
    const handlerRes = this.setWorkflowStage
      ? await this.setWorkflowStage({
          projectId,
          slug: activeThreadWf.slug,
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

    if (!this.setWorkflowStage) {
      try {
        this.store.updateWorkflowState(projectId, activeThreadWf.slug, (cur) => ({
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
      `Updated workflow "${activeThreadWf.slug}" stage to ${stageVerb} (${workflowStage})${note ? `: ${note}` : ''}.`;

    return {
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        workflow: activeThreadWf.slug,
        stageVerb,
        workflowStage,
        ...(note !== undefined ? { note } : {}),
        message,
      }),
    };
  }

  private async handleFinish(
    claims: BotTurnTokenPayload,
    args: readonly string[],
  ): Promise<BotControlExecResult> {
    let isAbandon = false;
    let targetBranch: string | undefined;
    let commitSha: string | undefined;
    let requestedProject: string | undefined;
    let positionalSlug: string | undefined;

    for (let i = 0; i < args.length; ) {
      const token = args[i]!;
      if (token === '--abandon') {
        isAbandon = true;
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
          stderr: `Unsupported option "${token}". Usage: specovo-bot finish [--branch <target-branch>] or specovo-bot finish --abandon [<workflow-slug>] [--project <project>]`,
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
        stderr: `Unexpected extra argument "${token}". Usage: specovo-bot finish [--branch <target-branch>] or specovo-bot finish --abandon [<workflow-slug>] [--project <project>]`,
      };
    }

    if (!isAbandon) {
      if (requestedProject !== undefined || positionalSlug !== undefined) {
        return {
          ok: false,
          stdout: '',
          stderr:
            'Usage: specovo-bot finish [--branch <target-branch>] or specovo-bot finish --abandon [<workflow-slug>]',
        };
      }
      if (claims.scope !== 'bound_group' || !claims.projectId) {
        return {
          ok: false,
          stdout: '',
          stderr:
            '`specovo-bot finish [--branch <target-branch>]` can only be run inside a bound project group workflow thread. Use `specovo-bot finish --abandon <workflow-slug> --project <project>` to abandon an unfinished workflow from Global Admin DM.',
        };
      }
      if (!this.finishBoundWorkflow) {
        return { ok: false, stdout: '', stderr: 'Workflow finalizer is unavailable.' };
      }

      const projectId = claims.projectId.trim();
      const activeThreadWf = this.store
        .listWorkflows(projectId)
        .find(
          (wf) =>
            wf.threadId === claims.threadId &&
            !TERMINAL_WORKFLOW_STAGES.has(wf.stage),
        );
      if (!activeThreadWf) {
        return {
          ok: false,
          stdout: '',
          stderr:
            'No active workflow is attached to this thread. Nothing to finish.',
        };
      }

      const res = await this.finishBoundWorkflow({
        projectId,
        slug: activeThreadWf.slug,
        chatId: claims.chatId,
        threadId: claims.threadId,
        senderId: claims.senderId,
        ...(targetBranch ? { targetBranch } : {}),
        ...(commitSha ? { commitSha } : {}),
      });
      if (!res.ok) {
        return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          workflow: res.slug,
          stage: res.stage,
          ...(res.targetBranch ? { targetBranch: res.targetBranch } : {}),
          ...(res.commitSha ? { commitSha: res.commitSha } : {}),
        }),
      };
    }

    // Abandon mode (`specovo-bot finish --abandon [<workflow-slug>] [--project <project>]`)
    if (targetBranch !== undefined || commitSha !== undefined) {
      return {
        ok: false,
        stdout: '',
        stderr:
          '`--abandon` cannot be combined with `--branch` or `--commit`. Usage: specovo-bot finish --abandon [<workflow-slug>] [--project <project>]',
      };
    }

    const resolved = this.resolveAccessibleProject(claims, requestedProject);
    if (!resolved.ok) {
      return { ok: false, stdout: '', stderr: resolved.reason };
    }
    const { project } = resolved;

    let targetWf: WorkflowState | undefined;
    if (positionalSlug !== undefined) {
      if (!SAFE_IDENTIFIER_PATTERN.test(positionalSlug)) {
        return {
          ok: false,
          stdout: '',
          stderr: `Invalid workflow slug "${positionalSlug}".`,
        };
      }
      targetWf = this.store.getWorkflowState(project.name, positionalSlug);
      if (!targetWf) {
        return {
          ok: false,
          stdout: '',
          stderr: `Workflow "${positionalSlug}" was not found in project "${project.name}".`,
        };
      }
      if (TERMINAL_WORKFLOW_STAGES.has(targetWf.stage)) {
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
            'Specify `<workflow-slug> --project <project>` when running `specovo-bot finish --abandon` from DM.',
        };
      }
      targetWf = this.store
        .listWorkflows(project.name)
        .find(
          (wf) =>
            wf.threadId === claims.threadId &&
            !TERMINAL_WORKFLOW_STAGES.has(wf.stage),
        );
      if (!targetWf) {
        return {
          ok: false,
          stdout: '',
          stderr:
            "No active workflow is attached to this thread. Pass <workflow-slug> to abandon another thread's unfinished workflow.",
        };
      }
    }

    const callerIsGlobalAdmin = isGlobalAdmin(this.store, claims.senderId);
    const callerMembership = resolveProjectMembership(project, claims.senderId);
    const allowed = callerMembership !== null || callerIsGlobalAdmin;
    if (!allowed) {
      return {
        ok: false,
        stdout: '',
        stderr: `Permission denied: only project group members or a Global Admin can abandon workflow "${targetWf.slug}".`,
      };
    }

    if (!this.abandonBoundWorkflow) {
      return { ok: false, stdout: '', stderr: 'Workflow abandon handler is unavailable.' };
    }

    const crossThread =
      claims.scope !== 'bound_group' || targetWf.threadId !== claims.threadId;
    const res = await this.abandonBoundWorkflow({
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
}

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
import type {
  BindUnboundGroupProjectInput,
  BindUnboundGroupProjectResult,
} from '../feishu/gateway/router.js';
import { sanitizeFeishuErrorMessage } from '../feishu/safe-error.js';
import { resolveFeishuWebOrigin, type RoutedOrchestratorTurn } from '../feishu/types.js';
import {
  SAFE_IDENTIFIER_PATTERN,
  resolveEffectiveConfigFromLayers,
  type ProjectConfig,
  type SpecovoStore,
  type WorkflowState,
} from '../storage/index.js';
import type { WorkflowLogger } from './types.js';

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
      readonly specWorktreePath: string;
      readonly codeBaseRef?: string;
      readonly codeTargetBranch?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface BotControlServerOptions {
  readonly store: SpecovoStore;
  readonly configPanel: ConfigPanelController;
  readonly dashboard: ProjectDashboardController;
  readonly sendApprovalCard?: (
    projectId: string,
    slug: string,
    operatorId: string,
  ) => Promise<
    | { readonly ok: true; readonly gate: 'gate_1' | 'gate_2'; readonly round: number }
    | { readonly ok: false; readonly reason: string }
  >;
  readonly bindUnboundGroupProject?: (
    input: BindUnboundGroupProjectInput,
  ) => Promise<BindUnboundGroupProjectResult>;
  readonly startBoundWorkflow?: (
    request: WorkflowStartRequest,
  ) => Promise<WorkflowStartResult>;
  readonly logger?: WorkflowLogger;
}

/**
 * Semantic ASCII `kebab-case` workflow slug required by `specovo-bot start <workflow-slug>`
 * (mirrors Spec-as-Source `spec/changes/<slug>/` naming rules).
 */
export const SEMANTIC_WORKFLOW_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;

const TURN_TOKEN_TTL_MS = 15 * 60_000;
const TERMINAL_WORKFLOW_STAGES = new Set(['merged', 'abandoned', 'reverted']);
const REMOTE_GIT_URL_PREFIXES = ['https://', 'http://', 'ssh://', 'git@'] as const;

const SPECOVO_BOT_HELP = [
  'Usage: specovo-bot <command> [options]',
  '',
  'Commands:',
  '  status [--project <project>] [--workflow <slug>]',
  '      Inspect accessible projects, current repo branch, active workflows, recent history, or a single workflow.',
  '  card config [--project <project>]',
  '      Send Global Config Card (DM without --project) or Project Config Card.',
  '  card dashboard [--project <project>]',
  '      Send the interactive Project Dashboard Card.',
  '  card approval --workflow <slug> [--project <project>]',
  '      Send a Maintainer anti-rubber-stamp DM approval card for a workflow.',
  '  init <project> [--repo <git-url>]',
  '      Initialize/connect a project repository for this unbound group (Global Admin only).',
  '  start <workflow-slug> [--base <ref>]',
  '      Start a new workflow in this bound group thread with a semantic ASCII kebab-case slug and optional Git base ref (branch, tag, or commit; defaults to current HEAD).',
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
    wf.gate2DocToken?.trim() || wf.reviewDocToken?.trim() || wf.gate1DocToken?.trim();
  if (!token) {
    return undefined;
  }
  if (/^https?:\/\//i.test(token)) {
    return token;
  }
  return `${resolveWebOrigin(store)}/docx/${encodeURIComponent(token)}`;
}

function summarizeEffectiveRoles(store: SpecovoStore, projectId?: string): Record<string, string> {
  const effective = resolveEffectiveConfigFromLayers({
    globalConfig: store.readGlobalConfig(),
    ...(projectId ? { projectOverrideConfig: store.readProjectOverrideConfig(projectId) } : {}),
  });
  const devStr = (role: typeof effective.development.coder): string =>
    [role.harness, role.model, role.thinkingLevel ? `thinking=${role.thinkingLevel}` : undefined, role.permission]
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
  };
}

function summarizeWorkflowItem(store: SpecovoStore, wf: WorkflowState): Record<string, unknown> {
  const reviewDocUrl = resolveReviewDocUrl(store, wf);
  return {
    slug: wf.slug,
    stage: wf.stage,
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
    ...(wf.specCommitSha ? { specCommitSha: wf.specCommitSha } : {}),
    ...(wf.codeCommitSha ? { codeCommitSha: wf.codeCommitSha } : {}),
    createdAt: wf.createdAt,
    updatedAt: wf.updatedAt,
  };
}

async function summarizeProjectForCaller(
  store: SpecovoStore,
  project: ProjectConfig,
  role: 'Maintainer' | 'Member',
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
  private readonly sendApprovalCard?: BotControlServerOptions['sendApprovalCard'];
  private readonly bindUnboundGroupProject?: BotControlServerOptions['bindUnboundGroupProject'];
  private readonly startBoundWorkflow?: BotControlServerOptions['startBoundWorkflow'];
  private readonly logger?: WorkflowLogger;

  private readonly secretKey: Buffer = crypto.randomBytes(32);
  private readonly socketPath: string;
  private readonly pendingOnboardingTurns = new Map<string, RoutedOrchestratorTurn>();
  private server: net.Server | undefined;

  public constructor(options: BotControlServerOptions) {
    this.store = options.store;
    this.configPanel = options.configPanel;
    this.dashboard = options.dashboard;
    this.sendApprovalCard = options.sendApprovalCard;
    this.bindUnboundGroupProject = options.bindUnboundGroupProject;
    this.startBoundWorkflow = options.startBoundWorkflow;
    this.logger = options.logger;

    const suffix = crypto.randomBytes(6).toString('hex');
    this.socketPath = path.join(os.tmpdir(), `spv-bot-${process.pid}-${suffix}.sock`);
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public takePendingOnboardingTurn(chatId: string): RoutedOrchestratorTurn | undefined {
    const turn = this.pendingOnboardingTurns.get(chatId);
    if (turn) {
      this.pendingOnboardingTurns.delete(chatId);
    }
    return turn;
  }

  public async start(): Promise<string> {
    if (this.server) {
      return this.socketPath;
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
    let parsed: { token?: unknown; argv?: unknown };
    try {
      parsed = JSON.parse(line) as { token?: unknown; argv?: unknown };
    } catch {
      return { ok: false, stdout: '', stderr: 'Malformed control request.' };
    }
    if (typeof parsed.token !== 'string' || !Array.isArray(parsed.argv)) {
      return { ok: false, stdout: '', stderr: 'Missing turn token or arguments.' };
    }
    const claims = this.verifyTurnToken(parsed.token);
    if (!claims) {
      return { ok: false, stdout: '', stderr: 'Invalid or expired turn token.' };
    }
    const argv = parsed.argv.map((item) => String(item));
    return this.executeArgs(claims, argv);
  }

  /**
   * Executes one of the 4 flat symmetric `specovo-bot` commands (`status`, `card`, `init`, `start`)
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
    | { ok: true; project: ProjectConfig; role: 'Maintainer' | 'Member' }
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
          reason: `Permission denied or project "${requestedProject}" not found among your Feishu project groups.`,
        };
      }
      const role = resolveProjectMembership(project, claims.senderId);
      if (!role) {
        return {
          ok: false,
          reason: `Permission denied or project "${requestedProject}" not found among your Feishu project groups.`,
        };
      }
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
          isGlobalAdmin: isGlobalAdmin(this.store, claims.senderId),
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

    // DM scope: strictly filter projects to those where senderId is Maintainer or Member!
    const callerIsGlobalAdmin = isGlobalAdmin(this.store, claims.senderId);
    const accessibleProjects: Array<Record<string, unknown>> = [];
    for (const projectId of this.store.listProjectIds()) {
      try {
        const project = this.store.readProjectConfig(projectId);
        const role = resolveProjectMembership(project, claims.senderId);
        if (!role) {
          continue;
        }
        if (requestedProject && project.name !== requestedProject) {
          continue;
        }
        accessibleProjects.push(await summarizeProjectForCaller(this.store, project, role));
      } catch {
        // Skip invalid project record.
      }
    }

    if (requestedProject && accessibleProjects.length === 0) {
      return {
        ok: false,
        stdout: '',
        stderr: `Permission denied or project "${requestedProject}" not found among your Feishu project groups.`,
      };
    }

    return {
      ok: true,
      stdout: JSON.stringify({
        scope: 'dm',
        isGlobalAdmin: callerIsGlobalAdmin,
        ...(callerIsGlobalAdmin ? { globalDefaults: summarizeEffectiveRoles(this.store) } : {}),
        projects: accessibleProjects,
      }),
    };
  }

  private async handleCard(
    claims: BotTurnTokenPayload,
    args: readonly string[],
  ): Promise<BotControlExecResult> {
    const [kind, ...rest] = args;

    let requestedProject: string | undefined;
    let requestedWorkflow: string | undefined;
    for (let i = 0; i < rest.length; ) {
      const projFlag = parseFlagOption(rest, i, '--project');
      if (projFlag) {
        if ('error' in projFlag) return { ok: false, stdout: '', stderr: projFlag.error };
        requestedProject = projFlag.value;
        i = projFlag.nextIndex;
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
        stderr: `Unexpected argument "${rest[i]}". Usage: specovo-bot card <config | dashboard | approval> [--project <project>] [--workflow <slug>]`,
      };
    }

    if (kind === 'config') {
      if (requestedWorkflow) {
        return {
          ok: false,
          stdout: '',
          stderr: '`--workflow` is not supported on `specovo-bot card config`.',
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
        stderr: 'Config cards can only be opened from DM or a bound project group.',
      };
    }

    if (kind === 'dashboard') {
      if (requestedWorkflow) {
        return {
          ok: false,
          stdout: '',
          stderr: '`--workflow` is not supported on `specovo-bot card dashboard`.',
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
      const sent = await this.dashboard.sendDashboardCardToGroup(
        resolved.project.name,
        claims.rootMessageId,
      );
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

    if (kind === 'approval') {
      if (!requestedWorkflow) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Usage: specovo-bot card approval --workflow <slug> [--project <project>]',
        };
      }
      const resolved = this.resolveAccessibleProject(claims, requestedProject);
      if (!resolved.ok) {
        return { ok: false, stdout: '', stderr: resolved.reason };
      }
      if (!isVerifiedMaintainer(resolved.project, claims.senderId)) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Permission denied: Only Project Maintainers may request approval cards.',
        };
      }
      if (!this.sendApprovalCard) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Approval card dispatcher is unavailable.',
        };
      }
      const res = await this.sendApprovalCard(
        resolved.project.name,
        requestedWorkflow,
        claims.senderId,
      );
      if (!res.ok) {
        return { ok: false, stdout: '', stderr: sanitizeFeishuErrorMessage(res.reason) };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          card: 'approval',
          project: resolved.project.name,
          workflow: requestedWorkflow,
          gate: res.gate,
          round: res.round,
        }),
      };
    }

    return {
      ok: false,
      stdout: '',
      stderr:
        'Usage: specovo-bot card <config | dashboard | approval> [--project <project>] [--workflow <slug>]',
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
    if (res.turn) {
      this.pendingOnboardingTurns.set(claims.chatId, res.turn);
    }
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
        stderr: '`specovo-bot start <workflow-slug> [--base <ref>]` can only be run inside a bound project group.',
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
        ...(res.codeBaseRef ? { baseRef: res.codeBaseRef } : {}),
        ...(res.codeTargetBranch ? { targetBranch: res.codeTargetBranch } : {}),
      }),
    };
  }
}

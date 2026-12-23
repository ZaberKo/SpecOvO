import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isVerifiedMaintainer } from '../execution/auth-guard.js';
import type {
  ConfigPanelController,
  ProjectDashboardController,
} from '../feishu/cards/index.js';
import type {
  BindUnboundGroupProjectInput,
  BindUnboundGroupProjectResult,
} from '../feishu/gateway/router.js';
import {
  resolveEffectiveConfigFromLayers,
  type ProjectConfig,
  type SpecovoStore,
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
  readonly title?: string;
}

export type WorkflowStartResult =
  | { readonly ok: true; readonly slug: string; readonly specWorktreePath: string }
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
 * Semantic ASCII `kebab-case` slug required by `specovo-bot workflow start <slug>`
 * (mirrors Spec-as-Source `spec/changes/<change-slug>/` naming rules).
 */
export const SEMANTIC_CHANGE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;

const TURN_TOKEN_TTL_MS = 15 * 60_000;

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

function summarizeProjectForCaller(
  store: SpecovoStore,
  project: ProjectConfig,
  role: 'Maintainer' | 'Member',
): Record<string, unknown> {
  const changes = store
    .listChangeSlugs(project.id)
    .map((slug) => {
      try {
        return store.readChangeState(project.id, slug);
      } catch {
        return undefined;
      }
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const active = changes
    .filter((c) => c.stage !== 'merged' && c.stage !== 'abandoned' && c.stage !== 'reverted')
    .map((c) => ({
      slug: c.slug,
      ...(c.title ? { title: c.title } : {}),
      stage: c.stage,
      ...(c.riskTier ? { riskTier: c.riskTier } : {}),
    }));

  return {
    id: project.id,
    ...(project.name ? { name: project.name } : {}),
    yourRole: role,
    initialized: project.initialized,
    baseBranch: project.baseBranch,
    activeChanges: active,
    totalChanges: changes.length,
    effectiveConfig: summarizeEffectiveRoles(store, project.id),
  };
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

/**
 * Host-side control plane for the private internal `specovo-bot` CLI.
 * Listens on a `0600` local Unix socket and verifies a host-signed ephemeral HMAC
 * `SPECOVO_BOT_TOKEN` on every invocation so `Orchestrator` can run `status`, `card`,
 * and `workflow` without exposing secrets, host paths, or arbitrary CLI commands.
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
                stderr: err instanceof Error ? err.message : String(err),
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
   * Executes one of the 3 orthogonal `specovo-bot` commands (`status`, `card`, `workflow`)
   * with strict scope and deterministic `senderId` RBAC enforcement.
   */
  public async executeArgs(
    claims: BotTurnTokenPayload,
    argv: readonly string[],
  ): Promise<BotControlExecResult> {
    const [cmd, ...rest] = argv;
    try {
      if (cmd === 'status') {
        return this.handleStatus(claims, rest);
      }
      if (cmd === 'card') {
        return await this.handleCard(claims, rest);
      }
      if (cmd === 'workflow') {
        return await this.handleWorkflow(claims, rest);
      }
      return {
        ok: false,
        stdout: '',
        stderr:
          'Unknown command. Usage: specovo-bot <status | card <config|dashboard|approval> | workflow <bind|start>>',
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
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private handleStatus(
    claims: BotTurnTokenPayload,
    args: readonly string[],
  ): BotControlExecResult {
    let requestedProject: string | undefined;
    for (let i = 0; i < args.length; ) {
      const parsed = parseFlagOption(args, i, '--project');
      if (parsed) {
        if ('error' in parsed) {
          return { ok: false, stdout: '', stderr: parsed.error };
        }
        requestedProject = parsed.value;
        i = parsed.nextIndex;
        continue;
      }
      return {
        ok: false,
        stdout: '',
        stderr: `Unexpected argument "${args[i]}". Usage: specovo-bot status [--project <id>]`,
      };
    }

    if (claims.scope === 'unbound_group') {
      return {
        ok: true,
        stdout: JSON.stringify({
          scope: 'unbound_group',
          bound: false,
          isGlobalAdmin: isGlobalAdmin(this.store, claims.senderId),
        }),
      };
    }

    if (claims.scope === 'bound_group') {
      const currentProjectId = claims.projectId?.trim();
      if (!currentProjectId) {
        return { ok: false, stdout: '', stderr: 'Missing project context.' };
      }
      if (requestedProject && requestedProject !== currentProjectId) {
        return {
          ok: false,
          stdout: '',
          stderr: `Cross-project queries are not allowed from this group (bound to "${currentProjectId}").`,
        };
      }
      const project = this.store.readProjectConfig(currentProjectId);
      const role = resolveProjectMembership(project, claims.senderId) ?? 'Member';
      return {
        ok: true,
        stdout: JSON.stringify({
          scope: 'bound_group',
          project: summarizeProjectForCaller(this.store, project, role),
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
        if (requestedProject && project.id !== requestedProject) {
          continue;
        }
        accessibleProjects.push(summarizeProjectForCaller(this.store, project, role));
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

    if (kind === 'config') {
      if (claims.scope === 'dm') {
        const res = await this.configPanel.sendGlobalConfigCardDm(claims.senderId);
        if (!res.ok) {
          return { ok: false, stdout: '', stderr: res.reason };
        }
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, card: 'global_config', cardId: res.cardId }),
        };
      }
      if (claims.scope === 'bound_group' && claims.projectId) {
        const sent = await this.configPanel.sendProjectConfigCardToGroup(
          claims.projectId,
          claims.rootMessageId,
        );
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, card: 'project_config', cardId: sent.cardId }),
        };
      }
      return {
        ok: false,
        stdout: '',
        stderr: 'Config cards can only be opened from DM (Global Config) or a bound project group.',
      };
    }

    if (kind === 'dashboard') {
      if (claims.scope !== 'bound_group' || !claims.projectId) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Project Changes Dashboard Card can only be sent inside a bound project group.',
        };
      }
      const sent = await this.dashboard.sendDashboardCardToGroup(
        claims.projectId,
        claims.rootMessageId,
      );
      return {
        ok: true,
        stdout: JSON.stringify({ ok: true, card: 'project_dashboard', cardId: sent.cardId }),
      };
    }

    if (kind === 'approval') {
      let slug: string | undefined;
      let explicitProject: string | undefined;
      for (let i = 0; i < rest.length; ) {
        const projFlag = parseFlagOption(rest, i, '--project');
        if (projFlag) {
          if ('error' in projFlag) {
            return { ok: false, stdout: '', stderr: projFlag.error };
          }
          explicitProject = projFlag.value;
          i = projFlag.nextIndex;
          continue;
        }
        const tok = rest[i]!;
        if (tok.startsWith('-')) {
          return { ok: false, stdout: '', stderr: `Unsupported option "${tok}".` };
        }
        if (!slug) {
          slug = tok.trim();
          i += 1;
          continue;
        }
        return { ok: false, stdout: '', stderr: `Unexpected extra argument "${tok}".` };
      }

      if (!slug) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Usage: specovo-bot card approval <slug> [--project <id>]',
        };
      }

      const targetProjectId =
        claims.scope === 'bound_group' ? claims.projectId : explicitProject;
      if (!targetProjectId) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Specify --project <id> when requesting an approval card from DM.',
        };
      }
      if (claims.scope === 'bound_group' && explicitProject && explicitProject !== claims.projectId) {
        return {
          ok: false,
          stdout: '',
          stderr: `Cannot request approvals for another project from this group.`,
        };
      }

      const project = this.store.getProject(targetProjectId);
      if (!project || !isVerifiedMaintainer(project, claims.senderId)) {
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
      const res = await this.sendApprovalCard(targetProjectId, slug, claims.senderId);
      if (!res.ok) {
        return { ok: false, stdout: '', stderr: res.reason };
      }
      return {
        ok: true,
        stdout: JSON.stringify({ ok: true, card: 'approval', gate: res.gate, round: res.round }),
      };
    }

    return {
      ok: false,
      stdout: '',
      stderr: 'Usage: specovo-bot card <config | dashboard | approval <slug> [--project <id>]>',
    };
  }

  private async handleWorkflow(
    claims: BotTurnTokenPayload,
    args: readonly string[],
  ): Promise<BotControlExecResult> {
    const [sub, ...rest] = args;

    if (sub === 'bind') {
      if (claims.scope !== 'unbound_group') {
        return {
          ok: false,
          stdout: '',
          stderr: '`specovo-bot workflow bind` can only be run inside an unbound Feishu group.',
        };
      }
      if (!this.bindUnboundGroupProject) {
        return { ok: false, stdout: '', stderr: 'Project binding is unavailable.' };
      }

      let target: string | undefined;
      let projectId: string | undefined;
      let baseBranch: string | undefined;
      for (let i = 0; i < rest.length; ) {
        const idFlag = parseFlagOption(rest, i, '--id');
        if (idFlag) {
          if ('error' in idFlag) return { ok: false, stdout: '', stderr: idFlag.error };
          projectId = idFlag.value;
          i = idFlag.nextIndex;
          continue;
        }
        const branchFlag = parseFlagOption(rest, i, '--branch');
        if (branchFlag) {
          if ('error' in branchFlag) return { ok: false, stdout: '', stderr: branchFlag.error };
          baseBranch = branchFlag.value;
          i = branchFlag.nextIndex;
          continue;
        }
        const tok = rest[i]!;
        if (tok.startsWith('-')) {
          return { ok: false, stdout: '', stderr: `Unsupported option "${tok}".` };
        }
        if (!target) {
          target = tok.trim();
          i += 1;
          continue;
        }
        return { ok: false, stdout: '', stderr: `Unexpected extra argument "${tok}".` };
      }

      if (!target) {
        return {
          ok: false,
          stdout: '',
          stderr:
            'Usage: specovo-bot workflow bind <project-name | git-url> [--id <id>] [--branch <branch>]',
        };
      }

      const res = await this.bindUnboundGroupProject({
        chatId: claims.chatId,
        messageId: claims.messageId,
        rootMessageId: claims.rootMessageId,
        threadId: claims.threadId,
        ...(claims.eventId ? { eventId: claims.eventId } : {}),
        senderId: claims.senderId,
        target,
        ...(projectId ? { projectId } : {}),
        ...(baseBranch ? { baseBranch } : {}),
      });
      if (!res.ok) {
        return { ok: false, stdout: '', stderr: res.reason };
      }
      // Never leak host `repoPath` back into Feishu conversation context!
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          projectId: res.projectId,
          baseBranch: res.baseBranch,
        }),
      };
    }

    if (sub === 'start') {
      if (claims.scope !== 'bound_group' || !claims.projectId) {
        return {
          ok: false,
          stdout: '',
          stderr: '`specovo-bot workflow start <slug>` can only be run inside a bound project group.',
        };
      }
      if (!this.startBoundWorkflow) {
        return { ok: false, stdout: '', stderr: 'Change workflow launcher is unavailable.' };
      }

      let slug: string | undefined;
      let title: string | undefined;
      for (let i = 0; i < rest.length; ) {
        const titleFlag = parseFlagOption(rest, i, '--title');
        if (titleFlag) {
          if ('error' in titleFlag) return { ok: false, stdout: '', stderr: titleFlag.error };
          title = titleFlag.value;
          i = titleFlag.nextIndex;
          continue;
        }
        const tok = rest[i]!;
        if (tok.startsWith('-')) {
          return { ok: false, stdout: '', stderr: `Unsupported option "${tok}".` };
        }
        if (!slug) {
          slug = tok.trim();
          i += 1;
          continue;
        }
        return { ok: false, stdout: '', stderr: `Unexpected extra argument "${tok}".` };
      }

      if (!slug || !SEMANTIC_CHANGE_SLUG_PATTERN.test(slug)) {
        return {
          ok: false,
          stdout: '',
          stderr:
            'A semantic ASCII kebab-case <slug> is required (matching ^[a-z0-9][a-z0-9-]{1,47}$, e.g. `specovo-bot workflow start add-oauth-login --title "Add OAuth Login"`).',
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
        ...(title ? { title } : {}),
      });
      if (!res.ok) {
        return { ok: false, stdout: '', stderr: res.reason };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          slug: res.slug,
          specWorktreePath: res.specWorktreePath,
        }),
      };
    }

    return {
      ok: false,
      stdout: '',
      stderr:
        'Usage: specovo-bot workflow <bind <name|git-url> [--id <id>] [--branch <branch>] | start <slug> [--title <title>]>',
    };
  }
}

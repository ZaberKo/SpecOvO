import type {
  ConfigPanelController,
  ProjectDashboardController,
} from '../feishu/cards/index.js';
import type {
  FeishuCardActionResponse,
  FeishuCardActionTriggerEvent,
} from '../feishu/types.js';
import type { SpecovoStore } from '../storage/index.js';
import {
  executeBotControlCommand,
  type BotControlWorkflowHandlers,
} from './bot-control/command-handlers.js';
import type {
  BotControlExecResult,
  BotTurnTokenPayload,
} from './bot-control/protocol.js';
import { BotControlSocketTransport } from './bot-control/socket-transport.js';
import type { AuxStreamingStopHandler } from './thread-messaging.js';
import type { WorkflowLogger } from './types.js';

export * from './bot-control/protocol.js';
export {
  BotControlSocketTransport,
  pruneDeadPidBotSockets,
  resolveInternalSpecovoBotBinDir,
} from './bot-control/socket-transport.js';
export {
  assertNoSpecovoHomeScreenshotEscape,
  executeBotControlCommand,
  isPathAllowedAgainstSpecovoHome,
  readSafeReviewSubmissionFile,
  type BotControlCommandContext,
  type BotControlWorkflowHandlers,
} from './bot-control/command-handlers.js';

export interface BotControlServerOptions extends BotControlWorkflowHandlers {
  readonly store: SpecovoStore;
  readonly configPanel: ConfigPanelController;
  readonly dashboard: ProjectDashboardController;
  readonly logger?: WorkflowLogger;
}

export type BotControlHandlers = BotControlServerOptions;

/**
 * Host-side control plane for the private internal `specovo-bot` CLI.
 * Listens on a `0600` local Unix socket and verifies a host-signed ephemeral HMAC
 * `SPECOVO_BOT_TOKEN` on every invocation so `Orchestrator` can run `status`, `card`,
 * `init`, `start`, `stage`, and `finish` without exposing secrets, host paths, or arbitrary CLI commands.
 */
export class BotControlServer {
  private readonly store: SpecovoStore;
  private readonly configPanel: ConfigPanelController;
  private readonly dashboard: ProjectDashboardController;
  private readonly handlers: BotControlWorkflowHandlers;
  private readonly logger?: WorkflowLogger;
  private readonly transport: BotControlSocketTransport;
  private readonly auxStopHandlers = new Set<AuxStreamingStopHandler>();

  public constructor(options: BotControlServerOptions) {
    this.store = options.store;
    this.configPanel = options.configPanel;
    this.dashboard = options.dashboard;
    this.handlers = {
      ...(options.submitApprovalCard ? { submitApprovalCard: options.submitApprovalCard } : {}),
      ...(options.bindUnboundGroupProject
        ? { bindUnboundGroupProject: options.bindUnboundGroupProject }
        : {}),
      ...(options.startBoundWorkflow ? { startBoundWorkflow: options.startBoundWorkflow } : {}),
      ...(options.setWorkflowStage ? { setWorkflowStage: options.setWorkflowStage } : {}),
      ...(options.finishBoundWorkflow ? { finishBoundWorkflow: options.finishBoundWorkflow } : {}),
      ...(options.abandonBoundWorkflow
        ? { abandonBoundWorkflow: options.abandonBoundWorkflow }
        : {}),
    };
    this.logger = options.logger;
    this.transport = new BotControlSocketTransport(this.store.paths.runDir);
  }

  /**
   * Attaches or backfills late-bound workflow lifecycle handlers (`setWorkflowStage`,
   * `abandonBoundWorkflow`, etc.) without unsafe private-field casts.
   */
  public attachWorkflowHandlers(
    handlers: Partial<BotControlWorkflowHandlers>,
    options?: { readonly preserveExisting?: boolean },
  ): void {
    const preserve = options?.preserveExisting === true;
    const keys: Array<keyof BotControlWorkflowHandlers> = [
      'submitApprovalCard',
      'bindUnboundGroupProject',
      'startBoundWorkflow',
      'setWorkflowStage',
      'finishBoundWorkflow',
      'abandonBoundWorkflow',
    ];
    for (const key of keys) {
      const candidate = handlers[key];
      if (candidate !== undefined && (!preserve || this.handlers[key] === undefined)) {
        (this.handlers as Record<string, unknown>)[key] = candidate;
      }
    }
  }

  /**
   * Registers an instance-scoped auxiliary `stream.stop` handler (e.g. `FeishuBotSessionManager`
   * for DM / unbound-group streaming cards) without module-global state.
   */
  public registerAuxStopHandler(handler: AuxStreamingStopHandler): () => void {
    this.auxStopHandlers.add(handler);
    return () => {
      this.auxStopHandlers.delete(handler);
    };
  }

  public async dispatchAuxStopAction(
    event: FeishuCardActionTriggerEvent,
  ): Promise<FeishuCardActionResponse | undefined> {
    for (const handler of [...this.auxStopHandlers]) {
      const res = await handler(event);
      if (res !== undefined) {
        return res;
      }
    }
    return undefined;
  }

  public getSocketPath(): string {
    return this.transport.getSocketPath();
  }

  public async start(): Promise<string> {
    return this.transport.start((line) => this.handleRawRequest(line));
  }

  public async close(): Promise<void> {
    await this.transport.close();
  }

  public signTurnToken(payload: Omit<BotTurnTokenPayload, 'exp'>): string {
    return this.transport.signTurnToken(payload);
  }

  public verifyTurnToken(token: string): BotTurnTokenPayload | undefined {
    return this.transport.verifyTurnToken(token);
  }

  public buildOrchestratorTurnEnv(
    payload: Omit<BotTurnTokenPayload, 'exp'>,
    basePath?: string,
  ): Record<string, string> {
    return this.transport.buildOrchestratorTurnEnv(payload, basePath);
  }

  private async handleRawRequest(line: string): Promise<BotControlExecResult> {
    let parsed: {
      token?: unknown;
      argv?: unknown;
      command?: unknown;
      stage?: unknown;
      note?: unknown;
      workflow?: unknown;
    };
    try {
      parsed = JSON.parse(line) as {
        token?: unknown;
        argv?: unknown;
        command?: unknown;
        stage?: unknown;
        note?: unknown;
        workflow?: unknown;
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
    if (parsed.command === 'stage' && !Array.isArray(parsed.argv)) {
      const stageArgs: string[] = [];
      if (typeof parsed.stage === 'string' && parsed.stage.trim()) {
        stageArgs.push(parsed.stage.trim());
      }
      if (typeof parsed.note === 'string' && parsed.note.trim()) {
        stageArgs.push('--note', parsed.note.trim());
      }
      if (typeof parsed.workflow === 'string' && parsed.workflow.trim()) {
        stageArgs.push('--workflow', parsed.workflow.trim());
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
    return executeBotControlCommand(
      {
        store: this.store,
        configPanel: this.configPanel,
        dashboard: this.dashboard,
        handlers: this.handlers,
        logger: this.logger,
      },
      claims,
      argv,
    );
  }
}

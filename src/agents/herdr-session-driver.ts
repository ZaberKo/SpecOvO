import crypto from 'node:crypto';
import {
  assertValidHerdrAgentName,
  buildUniqueHerdrAgentName,
  parseAgentInfoRecord,
  sanitizeInteractiveHarnessArgs,
  type HerdrAgentSessionHandle,
  type HerdrAgentSnapshot,
  type HerdrAgentStatus,
  type RunHerdrTurnOptions,
  type RunHerdrTurnResult,
  type StartHerdrAgentSessionOptions,
} from './herdr-naming.js';
import {
  ALLOWED_CODING_HARNESSES,
  AgentRuntimeError,
  assertSafeSegment,
  shellQuote,
} from './types.js';

export interface HerdrSessionDriverHost {
  readonly projectId: string;
  readonly changeSlug: string;
  readonly worktreePath: string;
  ensureStarted(signal?: AbortSignal): Promise<{
    socketPath: string;
    runtimeDir: string;
    sessionName: string;
    workspaceId?: string;
  }>;
  ensureWorkspace(
    signal?: AbortSignal,
    initialEnv?: Readonly<Record<string, string>>,
  ): Promise<{ workspaceId: string; primaryPaneId: string; primaryTabId?: string }>;
  hasCachedPrimaryWorkspace(): boolean;
  claimPrimaryPane(): boolean;
  getClientEnv(): Readonly<Record<string, string>>;
  buildExecEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv;
  withActivityTracking<T>(fn: () => Promise<T>): Promise<T>;
  runHerdrCommand(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly omitSessionFlag?: boolean;
    },
  ): Promise<{ stdout: string; stderr: string }>;
  runHerdrJsonCommand<TResult = Record<string, unknown>>(
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly omitSessionFlag?: boolean;
    },
  ): Promise<TResult>;
}

/**
 * Imperative `Herdr` agent/pane session driver isolated from the core workspace controller.
 */
export class HerdrSessionDriver {
  private readonly host: HerdrSessionDriverHost;
  private reviewerSequence = 0;
  private readonly sessionHandles = new Map<string, HerdrAgentSessionHandle>();
  private readonly sessionAliases = new Map<string, HerdrAgentSessionHandle>();

  public constructor(host: HerdrSessionDriverHost) {
    this.host = host;
  }

  public resetHandles(): void {
    this.sessionHandles.clear();
    this.sessionAliases.clear();
  }

  private resolveTarget(target: string): {
    readonly liveTarget: string;
    readonly handle?: HerdrAgentSessionHandle;
  } {
    const byHandle = this.sessionHandles.get(target);
    if (byHandle) {
      return { liveTarget: byHandle.paneId || byHandle.sessionName, handle: byHandle };
    }
    const byAlias = this.sessionAliases.get(target);
    if (byAlias) {
      return { liveTarget: byAlias.paneId || byAlias.sessionName, handle: byAlias };
    }
    return { liveTarget: target };
  }

  private async waitForShellReady(paneId: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const result = await this.host.runHerdrJsonCommand<{
          process_info?: { shell_pid?: number };
        }>(['pane', 'process-info', '--pane', paneId], {
          timeoutMs: 2_000,
          signal,
        });
        if ((result.process_info?.shell_pid ?? 0) > 0) {
          return;
        }
      } catch {
        // Shell initializing.
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  private async exportEnvInIdleShellPane(
    paneId: string,
    envVars: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const entries = Object.entries(envVars).filter(
      ([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string',
    );
    if (entries.length === 0) {
      return;
    }
    const token = crypto.randomBytes(4).toString('hex');
    const exportsCmd = entries
      .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
      .join('; ');
    const fullCmd = `${exportsCmd}; printf '__SPV_ENV_%s__\\n' ${shellQuote(token)}`;
    await this.host.runHerdrCommand(['pane', 'send-text', paneId, fullCmd], {
      timeoutMs: 10_000,
      signal,
    });
    await this.host.runHerdrCommand(['pane', 'send-keys', paneId, 'enter'], {
      timeoutMs: 10_000,
      signal,
    });
    await this.host
      .runHerdrCommand(
        [
          'pane',
          'wait-output',
          '--match',
          `__SPV_ENV_${token}__`,
          '--timeout',
          '3000',
          paneId,
        ],
        {
          timeoutMs: 5_000,
          signal,
        },
      )
      .catch(() => undefined);
  }

  public async startAgentSession(
    options: StartHerdrAgentSessionOptions,
  ): Promise<HerdrAgentSessionHandle> {
    return this.host.withActivityTracking(async () => {
      await this.host.ensureStarted(options.signal);

      const slot = options.slot;
      const harness = options.harness ?? options.roleConfig?.harness;
      if (!harness || !ALLOWED_CODING_HARNESSES.includes(harness)) {
        throw new AgentRuntimeError(
          'DISALLOWED_CLI_ENGINE',
          `Unsupported coding harness "${String(harness)}"; allowed harnesses: ${ALLOWED_CODING_HARNESSES.join(', ')}`,
        );
      }

      const logicalAlias =
        slot === 'coder'
          ? assertValidHerdrAgentName(options.agentName ?? 'coder')
          : undefined;

      if (slot === 'coder' && logicalAlias && this.sessionAliases.has(logicalAlias)) {
        throw new AgentRuntimeError(
          'INVALID_IDENTIFIER',
          `Herdr session "${logicalAlias}" already exists; send prompts to it or close it before starting a duplicate`,
        );
      }

      const reviewerRound = slot === 'reviewer' ? (this.reviewerSequence += 1) : undefined;
      let uniqueAgentName = buildUniqueHerdrAgentName({
        projectId: this.host.projectId,
        changeSlug: this.host.changeSlug,
        slot,
        ...(reviewerRound !== undefined ? { reviewerRound } : {}),
        ...(slot === 'coder' && options.agentName ? { customName: options.agentName } : {}),
      });
      if (this.sessionHandles.has(uniqueAgentName)) {
        uniqueAgentName = buildUniqueHerdrAgentName({
          projectId: this.host.projectId,
          changeSlug: this.host.changeSlug,
          slot,
          ...(reviewerRound !== undefined ? { reviewerRound } : {}),
          ...(slot === 'coder' && options.agentName ? { customName: options.agentName } : {}),
          disambiguator: crypto.randomBytes(2).toString('hex'),
        });
      }

      const cliSessionId =
        slot === 'reviewer' || options.cliSessionId === undefined
          ? crypto.randomUUID()
          : assertSafeSegment(options.cliSessionId, 'cliSessionId');
      const freshBlankSession = slot === 'reviewer' || options.cliSessionId === undefined;
      const cliArgs = sanitizeInteractiveHarnessArgs(
        options.cliArgs ?? options.roleConfig?.args,
        slot,
      );

      const execEnv = this.host.buildExecEnv();
      const workspacePathEnv = execEnv.PATH ?? '/usr/bin:/bin';

      const combinedPaneEnv: Record<string, string> = {
        ...this.host.getClientEnv(),
        PATH: workspacePathEnv,
        SPECOVO_CLI_SLOT: slot,
        SPECOVO_CLI_HARNESS: harness,
        SPECOVO_CLI_SESSION_ID: cliSessionId,
        ...(options.extraEnv ?? {}),
      };

      let workspaceId: string;
      let paneId: string;
      let tabId: string | undefined;

      if (slot === 'coder') {
        const hadWorkspace = this.host.hasCachedPrimaryWorkspace();
        const ws = await this.host.ensureWorkspace(options.signal, combinedPaneEnv);
        workspaceId = ws.workspaceId;

        if (this.host.claimPrimaryPane()) {
          paneId = ws.primaryPaneId;
          tabId = ws.primaryTabId;
          await this.waitForShellReady(paneId, options.signal);
          if (hadWorkspace) {
            await this.exportEnvInIdleShellPane(paneId, combinedPaneEnv, options.signal);
          }
        } else {
          const tabCreateArgs = [
            'tab',
            'create',
            '--workspace',
            workspaceId,
            '--label',
            logicalAlias ?? 'coder',
            '--cwd',
            this.host.worktreePath,
            '--no-focus',
          ];
          for (const [key, value] of Object.entries(combinedPaneEnv)) {
            tabCreateArgs.push('--env', `${key}=${value}`);
          }
          const createdTab = await this.host.runHerdrJsonCommand<{
            tab?: { tab_id: string };
            root_pane: { pane_id: string; tab_id?: string };
          }>(tabCreateArgs, {
            timeoutMs: 10_000,
            signal: options.signal,
          });
          paneId = createdTab.root_pane.pane_id;
          tabId = createdTab.tab?.tab_id ?? createdTab.root_pane.tab_id;
          await this.waitForShellReady(paneId, options.signal);
        }
      } else {
        const ws = await this.host.ensureWorkspace(options.signal);
        workspaceId = ws.workspaceId;
        const tabLabel = `reviewer-r${reviewerRound}`;
        const tabCreateArgs = [
          'tab',
          'create',
          '--workspace',
          workspaceId,
          '--label',
          tabLabel,
          '--cwd',
          this.host.worktreePath,
          '--no-focus',
        ];
        for (const [key, value] of Object.entries(combinedPaneEnv)) {
          tabCreateArgs.push('--env', `${key}=${value}`);
        }
        const createdTab = await this.host.runHerdrJsonCommand<{
          tab?: { tab_id: string };
          root_pane: { pane_id: string; tab_id?: string };
        }>(tabCreateArgs, {
          timeoutMs: 10_000,
          signal: options.signal,
        });
        paneId = createdTab.root_pane.pane_id;
        tabId = createdTab.tab?.tab_id ?? createdTab.root_pane.tab_id;
        await this.waitForShellReady(paneId, options.signal);
      }

      const startArgs = [
        'agent',
        'start',
        uniqueAgentName,
        '--kind',
        harness,
        '--pane',
        paneId,
        '--timeout',
        String(options.startupTimeoutMs ?? 30_000),
        ...(cliArgs.length > 0 ? ['--', ...cliArgs] : []),
      ];

      let snapshot: HerdrAgentSnapshot;
      try {
        const started = await this.host.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(
          startArgs,
          {
            timeoutMs: (options.startupTimeoutMs ?? 30_000) + 5_000,
            signal: options.signal,
          },
        );
        snapshot = parseAgentInfoRecord(started.agent);
      } catch (error) {
        const errCode = (error as { herdrErrorCode?: string }).herdrErrorCode;
        if (errCode === 'agent_not_ready') {
          snapshot = await this.getSessionRaw(paneId, options.signal);
        } else {
          throw error;
        }
      }

      if (
        options.initialPrompt &&
        (snapshot.status === 'idle' || snapshot.status === 'done')
      ) {
        snapshot = await this.promptSessionRaw(paneId, options.initialPrompt, {
          wait: options.waitForInitialPrompt ?? false,
          timeoutMs: options.promptTimeoutMs,
          signal: options.signal,
        });
      }

      const handle: HerdrAgentSessionHandle = {
        sessionName: uniqueAgentName,
        ...(logicalAlias ? { alias: logicalAlias } : {}),
        slot,
        harness,
        engine: harness,
        cliSessionId,
        freshBlankSession,
        workspaceId,
        ...(tabId ? { tabId } : {}),
        paneId,
        cliArgs,
        initialSnapshot: snapshot,
      };
      this.sessionHandles.set(uniqueAgentName, handle);
      this.sessionAliases.set(uniqueAgentName, handle);
      this.sessionAliases.set(paneId, handle);
      if (logicalAlias) {
        this.sessionAliases.set(logicalAlias, handle);
      }
      if (slot === 'reviewer' && reviewerRound !== undefined) {
        this.sessionAliases.set(`reviewer-r${reviewerRound}`, handle);
      }
      return handle;
    });
  }

  public async runTurn(options: RunHerdrTurnOptions): Promise<RunHerdrTurnResult> {
    return this.host.withActivityTracking(async () => {
      await this.host.ensureStarted(options.signal);

      if (options.slot === 'coder') {
        const targetName = assertValidHerdrAgentName(options.agentName ?? 'coder');
        const existing = this.resolveTarget(targetName).handle;
        if (existing) {
          const snapshot = await this.sendToSessionRaw(
            existing.paneId || existing.sessionName,
            options.prompt,
            {
              wait: true,
              timeoutMs: options.timeoutMs,
              signal: options.signal,
            },
          );
          return { handle: existing, snapshot };
        }
      }

      const handle = await this.startAgentSession({
        slot: options.slot,
        ...(options.agentName ? { agentName: options.agentName } : {}),
        ...(options.harness ? { harness: options.harness } : {}),
        ...(options.roleConfig ? { roleConfig: options.roleConfig } : {}),
        ...(options.cliArgs ? { cliArgs: options.cliArgs } : {}),
        ...(options.startupTimeoutMs ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
        ...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
        initialPrompt: options.prompt,
        waitForInitialPrompt: true,
        promptTimeoutMs: options.timeoutMs,
        signal: options.signal,
      });

      const snapshot = await this.getSessionRaw(
        handle.paneId || handle.sessionName,
        options.signal,
      );
      return { handle, snapshot };
    });
  }

  public getSessionHandle(target: string): HerdrAgentSessionHandle | undefined {
    return this.sessionHandles.get(target) ?? this.sessionAliases.get(target);
  }

  public async getSessionRaw(target: string, signal?: AbortSignal): Promise<HerdrAgentSnapshot> {
    const resolved = this.resolveTarget(target).liveTarget;
    const res = await this.host.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(
      ['agent', 'get', resolved],
      { timeoutMs: 10_000, signal },
    );
    return parseAgentInfoRecord(res.agent);
  }

  public async listSessionsRaw(signal?: AbortSignal): Promise<readonly HerdrAgentSnapshot[]> {
    const res = await this.host.runHerdrJsonCommand<{ agents?: Array<Record<string, unknown>> }>(
      ['agent', 'list'],
      { timeoutMs: 10_000, signal },
    );
    return (res.agents ?? []).map((item) => parseAgentInfoRecord(item));
  }

  private async promptSessionRaw(
    target: string,
    promptText: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    if (typeof promptText !== 'string' || promptText.trim().length === 0) {
      throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'Herdr promptText must be non-empty');
    }
    const resolved = this.resolveTarget(target).liveTarget;
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'prompt', resolved, promptText];
    if (options?.wait ?? true) {
      args.push('--wait', '--timeout', String(timeoutMs));
    }
    const res = await this.host.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
  }

  public async promptSession(
    target: string,
    promptText: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.host.withActivityTracking(() => this.promptSessionRaw(target, promptText, options));
  }

  private async waitSessionRaw(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    const resolved = this.resolveTarget(target).liveTarget;
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const args = ['agent', 'wait', resolved, '--timeout', String(timeoutMs)];
    for (const status of options?.until ?? []) {
      args.push('--until', status);
    }
    const res = await this.host.runHerdrJsonCommand<{ agent: Record<string, unknown> }>(args, {
      timeoutMs: timeoutMs + 10_000,
      signal: options?.signal,
    });
    return parseAgentInfoRecord(res.agent);
  }

  public async waitSession(
    target: string,
    options?: {
      readonly until?: readonly HerdrAgentStatus[];
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.host.withActivityTracking(() => this.waitSessionRaw(target, options));
  }

  private async sendToSessionRaw(
    target: string,
    text: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new AgentRuntimeError('UNSAFE_CLI_ARGUMENT', 'Herdr input text must be non-empty');
    }
    const { liveTarget, handle } = this.resolveTarget(target);
    const current = await this.getSessionRaw(liveTarget, options?.signal);
    if (current.status === 'blocked') {
      const paneId = current.paneId || handle?.paneId;
      if (!paneId) {
        throw new Error(`Cannot resolve paneId for blocked Herdr agent "${target}"`);
      }
      await this.host.runHerdrCommand(['pane', 'send-text', paneId, text], {
        timeoutMs: 10_000,
        signal: options?.signal,
      });
      await this.host.runHerdrCommand(['pane', 'send-keys', paneId, 'enter'], {
        timeoutMs: 10_000,
        signal: options?.signal,
      });
      if (options?.wait ?? true) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return this.waitSessionRaw(liveTarget, {
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
      }
      return this.getSessionRaw(liveTarget, options?.signal);
    }

    return this.promptSessionRaw(liveTarget, text, options);
  }

  public async sendToSession(
    target: string,
    text: string,
    options?: {
      readonly wait?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<HerdrAgentSnapshot> {
    return this.host.withActivityTracking(() => this.sendToSessionRaw(target, text, options));
  }

  public async sendKeysToSession(
    target: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    const resolved = this.resolveTarget(target).liveTarget;
    await this.host.withActivityTracking(async () => {
      await this.host.runHerdrCommand(['agent', 'send-keys', resolved, ...keys], {
        timeoutMs: 10_000,
        signal,
      });
    });
  }

  public async readPaneOutput(
    paneIdOrTarget: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.host.withActivityTracking(async () => {
      const resolved = this.resolveTarget(paneIdOrTarget);
      const paneId = resolved.handle?.paneId ?? paneIdOrTarget;
      const lines = String(options?.lines ?? 140);
      const source = options?.source ?? 'recent-unwrapped';
      const { stdout } = await this.host.runHerdrCommand(
        ['pane', 'read', paneId, '--source', source, '--lines', lines],
        {
          timeoutMs: 15_000,
          signal: options?.signal,
        },
      );
      return stdout;
    });
  }

  public async readSession(
    target: string,
    options?: {
      readonly lines?: number;
      readonly source?: 'visible' | 'recent' | 'recent-unwrapped' | 'detection';
      readonly signal?: AbortSignal;
    },
  ): Promise<string> {
    return this.host.withActivityTracking(async () => {
      const { liveTarget, handle } = this.resolveTarget(target);
      const lines = String(options?.lines ?? 140);
      const source = options?.source ?? 'recent-unwrapped';
      try {
        const { stdout } = await this.host.runHerdrCommand(
          ['agent', 'read', liveTarget, '--source', source, '--lines', lines],
          {
            timeoutMs: 15_000,
            signal: options?.signal,
          },
        );
        return stdout;
      } catch (error) {
        if (handle && source !== 'detection') {
          const { stdout } = await this.host.runHerdrCommand(
            ['pane', 'read', handle.paneId, '--source', source, '--lines', lines],
            {
              timeoutMs: 15_000,
              signal: options?.signal,
            },
          );
          return stdout;
        }
        throw error;
      }
    });
  }

  public async closeSession(target: string): Promise<void> {
    await this.host.withActivityTracking(async () => {
      const { handle } = this.resolveTarget(target);
      if (handle) {
        this.sessionHandles.delete(handle.sessionName);
        for (const [aliasKey, mapped] of [...this.sessionAliases.entries()]) {
          if (mapped === handle) {
            this.sessionAliases.delete(aliasKey);
          }
        }
        if (handle.tabId) {
          await this.host.runHerdrCommand(['tab', 'close', handle.tabId]).catch(() => undefined);
          return;
        }
        await this.host.runHerdrCommand(['pane', 'close', handle.paneId]).catch(() => undefined);
        return;
      }
      const snapshot = await this.getSessionRaw(target).catch(() => undefined);
      if (snapshot?.tabId) {
        await this.host.runHerdrCommand(['tab', 'close', snapshot.tabId]).catch(() => undefined);
      } else if (snapshot?.paneId) {
        await this.host.runHerdrCommand(['pane', 'close', snapshot.paneId]).catch(() => undefined);
      }
    });
  }
}

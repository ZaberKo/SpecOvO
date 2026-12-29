import fsSync from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai';
import {
  defineTool,
  type Conversation,
  type ModelRef,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';
import { Type } from 'typebox';
import {
  getRefSha,
  isGitRepository,
  runGit,
} from '../execution/index.js';
import type {
  ResolvedEffectiveConfig,
  RuntimeDevelopmentOverrides,
} from '../storage/index.js';
import type { StreamingTurnEventHandler } from '../storage/turn-events.js';
import { createUnifiedBwrapBashTool } from './durable-env.js';
import type { TaskHerdrSessionController } from './herdr-runtime.js';
import { SendMessageParametersSchema } from './mailbox-registry.js';
import {
  resolveWorkflowRoleRuntimeOptions,
  withRoleBaseUrlModels,
} from './model-routing.js';
import {
  type StagedPlatformSkillDirs,
  type SubagentRuntimeLaunchContext,
  type ThreadSubagentController,
} from './subagents.js';
import type {
  AsyncSubagentCompletionEvent,
  MailboxDelivery,
  MailboxWakeEvent,
  ProjectAgentConfig,
  SandboxedBashExecutor,
  SubagentRecord,
} from './types.js';

export interface OrchestratorToolSessionState {
  readonly key: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly conversation: Conversation;
  readonly subagents: ThreadSubagentController;
  readonly pendingSteeredSubmissions: Array<Awaited<ReturnType<Conversation['submit']>>>;
  acceptingSteers: boolean;
  activeForegroundTurns: number;
  currentWorktreePath?: string;
  currentArtifactsDirPath?: string;
  currentChangeSlug?: string;
  currentTargetRepoPath: string;
  currentProjectConfig: ProjectAgentConfig;
  currentRuntimeOverrides?: RuntimeDevelopmentOverrides;
  currentExtraBashEnv?: Readonly<Record<string, string>>;
  turnRepliedSubagent: boolean;
  turnSteeredSubagent: boolean;
  turnSpawnedAsyncSubagentId?: string;
  turnUpdatedSpecCommitSha?: string;
}

export interface CreateOrchestratorToolsDeps {
  readonly specovoHome: string;
  readonly threadId: string;
  readonly fallbackProjectConfig: ProjectAgentConfig;
  readonly stagedSkillDirs: StagedPlatformSkillDirs;
  readonly bashExecutor: SandboxedBashExecutor;
  readonly imageProcessor?: ImageProcessor;
  readonly getSession: () => OrchestratorToolSessionState | undefined;
  readonly getLiveSession: () => OrchestratorToolSessionState | undefined;
  readonly getModels: () => Models;
  readonly resolveEffectiveEnv: () => NodeJS.ProcessEnv;
  readonly resolveEffectiveConfig: (
    projectId: string,
    changeSlug?: string,
    extraOverrides?: RuntimeDevelopmentOverrides,
  ) => ResolvedEffectiveConfig;
  readonly getTaskHerdrController: (
    projectId: string,
    threadId: string,
  ) => TaskHerdrSessionController | undefined;
  readonly getTurnEventObserver: (
    projectId: string,
    threadId: string,
  ) => StreamingTurnEventHandler | undefined;
  readonly getMailboxDeliveryHandler: () =>
    | ((event: MailboxWakeEvent) => void | Promise<void>)
    | undefined;
  readonly getAsyncSubagentCompletionHandler: () =>
    | ((event: AsyncSubagentCompletionEvent) => void | Promise<void>)
    | undefined;
  readonly onSubagentActivityChanged: (session: OrchestratorToolSessionState) => void;
  readonly cancelIdleHibernation: (session: OrchestratorToolSessionState) => void;
  readonly now: () => number;
}

export async function commitBotSpecRevisionIfDirty(
  active: OrchestratorToolSessionState,
  reasonLabel: string,
): Promise<string | undefined> {
  const worktree = active.currentWorktreePath;
  if (!worktree || !(await isGitRepository(worktree))) {
    return undefined;
  }
  const slug = active.currentChangeSlug;
  const specRel = fsSync.existsSync(path.join(worktree, 'spec'))
    ? 'spec'
    : slug && fsSync.existsSync(path.join(worktree, 'changes', slug))
      ? path.posix.join('changes', slug)
      : undefined;
  if (!specRel) {
    return undefined;
  }

  const statusRes = await runGit(worktree, ['status', '--porcelain', '--', specRel], {
    allowFailure: true,
  });
  if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
    await runGit(worktree, ['add', '-A', '--', specRel]);
    const stagedRes = await runGit(
      worktree,
      ['diff', '--cached', '--name-only', '--', specRel],
      { allowFailure: true },
    );
    if (stagedRes.exitCode === 0 && stagedRes.stdout.trim().length > 0) {
      const commitMsg = slug ? `plan(${slug}): ${reasonLabel}` : `spec: ${reasonLabel}`;
      await runGit(worktree, ['commit', '-m', commitMsg]);
    }
  }
  const headSha = (await getRefSha(worktree, 'HEAD')) ?? undefined;
  if (headSha) {
    active.turnUpdatedSpecCommitSha = headSha;
  }
  return headSha;
}

/**
 * Stateless factory producing the exact 7 `Orchestrator` tools (`read`, `write`, `edit`,
 * `bash`, `subagent_spawn`, `send_message`, `subagent_status`).
 */
export function createOrchestratorTools(
  deps: CreateOrchestratorToolsDeps,
): ToolRegistration<any>[] {
  const {
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  } = deps.stagedSkillDirs;

  const buildSubagentLaunchContext = (
    active: OrchestratorToolSessionState,
  ): SubagentRuntimeLaunchContext => {
    const activeProj = active.currentProjectConfig;
    const effectiveCfg = deps.resolveEffectiveConfig(
      activeProj.name,
      active.currentChangeSlug,
      active.currentRuntimeOverrides,
    );
    const subagentRole = effectiveCfg.workflow.subagent;
    const subagentRuntimeOpts = resolveWorkflowRoleRuntimeOptions(subagentRole);
    const subagentModelRef: ModelRef = {
      provider: subagentRole.provider,
      modelId: subagentRole.model,
    };
    const subagentModels = withRoleBaseUrlModels(
      deps.getModels(),
      subagentRole,
      deps.resolveEffectiveEnv,
    );
    const targetCwd = active.currentWorktreePath ?? activeProj.repoPath;
    const activeHerdr = deps.getTaskHerdrController(activeProj.name, deps.threadId);

    return {
      projectId: activeProj.name,
      ...(activeProj.chatId ? { chatId: activeProj.chatId } : {}),
      repoPath: activeProj.repoPath,
      cwd: targetCwd,
      ...(active.currentWorktreePath ? { worktreePath: active.currentWorktreePath } : {}),
      ...(active.currentArtifactsDirPath
        ? { artifactsDirPath: active.currentArtifactsDirPath }
        : {}),
      ...(active.currentChangeSlug ? { changeSlug: active.currentChangeSlug } : {}),
      models: subagentModels,
      model: subagentModelRef,
      ...(subagentRuntimeOpts.thinkingLevel
        ? { thinkingLevel: subagentRuntimeOpts.thinkingLevel }
        : {}),
      ...(subagentRuntimeOpts.compaction
        ? { compaction: subagentRuntimeOpts.compaction }
        : {}),
      ...(subagentRuntimeOpts.harnessSettings
        ? { harnessSettings: subagentRuntimeOpts.harnessSettings }
        : {}),
      ...(subagentRuntimeOpts.maxTurns !== undefined
        ? { maxTurns: subagentRuntimeOpts.maxTurns }
        : {}),
      bashExecutor: deps.bashExecutor,
      ...(deps.imageProcessor ? { imageProcessor: deps.imageProcessor } : {}),
      specovoHome: deps.specovoHome,
      workflowSkillsDirPath: workflowSkillsDir,
      subagentSkillsDirPath: subagentSkillsDir,
      developmentSkillsDirPath: developmentSkillsDir,
      effectiveDevelopment: effectiveCfg.development,
      webConfig: effectiveCfg.workflow.web,
      resolveWebConfig: () =>
        deps.resolveEffectiveConfig(
          activeProj.name,
          active.currentChangeSlug,
          active.currentRuntimeOverrides,
        ).workflow.web,
      activeRoleConfig: subagentRole,
      resolveEffectiveEnv: deps.resolveEffectiveEnv,
      ...(activeHerdr ? { herdrController: activeHerdr } : {}),
      getTurnEventObserver: () =>
        deps.getTurnEventObserver(activeProj.name, deps.threadId),
      deliverToOrchestrator: async (
        delivery: MailboxDelivery,
        record: SubagentRecord,
        acknowledge: () => void,
        rawResult?: string,
        options?: { readonly waitForWakeTurn?: boolean },
      ): Promise<'delivered' | 'scheduled' | 'queued'> => {
        const liveSession = deps.getLiveSession();
        if (
          liveSession &&
          liveSession.activeForegroundTurns > 0 &&
          liveSession.acceptingSteers
        ) {
          try {
            const steeredSub = await liveSession.conversation.submit(
              {
                type: 'input',
                content: delivery.content,
                whenBusy: 'steer',
                whenIdle: 'reject',
                entry: {
                  kind: 'specovo.subagent.mailbox',
                  data: {
                    deliveryId: delivery.id,
                    from: delivery.from,
                    to: delivery.to,
                    kind: delivery.kind,
                    description: delivery.description,
                  },
                },
              },
              BACKGROUND_CONTEXT,
            );
            liveSession.pendingSteeredSubmissions.push(steeredSub);
            acknowledge();
            return 'delivered';
          } catch {
            // Race: Orchestrator turn finished right before steer landed; fall through to idle wake.
          }
        }

        const mailboxDeliveryHandler = deps.getMailboxDeliveryHandler();
        const asyncSubagentCompletionHandler = deps.getAsyncSubagentCompletionHandler();
        if (!mailboxDeliveryHandler && !asyncSubagentCompletionHandler) {
          return 'queued';
        }

        const runWakeDispatch = async (): Promise<void> => {
          let deferredByHandler = false;
          let callbackAcked = false;
          const markAcked = (): void => {
            callbackAcked = true;
            acknowledge();
          };
          const elapsedMs = Math.max(0, deps.now() - record.startedAt);
          const resolvedSlug = delivery.changeSlug ?? liveSession?.currentChangeSlug;
          try {
            if (mailboxDeliveryHandler) {
              await mailboxDeliveryHandler({
                projectId: activeProj.name,
                threadId: deps.threadId,
                rootId: active.subagents.rootId,
                ...(resolvedSlug ? { changeSlug: resolvedSlug } : {}),
                delivery,
                subagentStatus: record.status,
                elapsedMs,
                deferAcknowledge: () => {
                  deferredByHandler = true;
                },
                acknowledge: markAcked,
              });
            }
            if (!deferredByHandler) {
              markAcked();
            }
            if (asyncSubagentCompletionHandler) {
              await asyncSubagentCompletionHandler({
                projectId: activeProj.name,
                threadId: deps.threadId,
                ...(resolvedSlug ? { changeSlug: resolvedSlug } : {}),
                subagentId: delivery.from,
                label: delivery.description,
                description: delivery.description,
                deliveryId: delivery.id,
                deliveryKind: delivery.kind,
                deliveryContent: delivery.content,
                status: record.status === 'failed' ? 'error' : 'completed',
                answerText: rawResult ?? delivery.content,
                ...(record.status === 'failed'
                  ? { errorMessage: rawResult ?? delivery.content }
                  : {}),
                elapsedMs,
              });
            }
            if (deferredByHandler && !callbackAcked) {
              active.subagents.mailbox.releaseDelivery(delivery.id);
            }
          } catch (err) {
            if (!callbackAcked) {
              active.subagents.mailbox.releaseDelivery(delivery.id);
            }
            throw err;
          }
        };

        if (options?.waitForWakeTurn === false) {
          void runWakeDispatch()
            .catch(() => undefined)
            .finally(() => {
              active.subagents.noteScheduledWakeCallbackSettled();
              const currentLive = deps.getLiveSession();
              if (currentLive) {
                deps.onSubagentActivityChanged(currentLive);
              }
            });
          return 'scheduled';
        }

        await runWakeDispatch();
        return 'queued';
      },
      onStateChanged: () => {
        const liveSession = deps.getLiveSession();
        if (liveSession) {
          deps.onSubagentActivityChanged(liveSession);
        }
      },
    };
  };

  const unifiedBashTool = createUnifiedBwrapBashTool({
    bashExecutor: deps.bashExecutor,
    getExecutionTarget: () => {
      const active = deps.getSession();
      const activeWorktree = active?.currentWorktreePath;
      return {
        projectId: active?.currentProjectConfig.name ?? deps.fallbackProjectConfig.name,
        callerRole: 'orchestrator',
        cwd:
          activeWorktree ??
          active?.currentTargetRepoPath ??
          deps.fallbackProjectConfig.repoPath,
        changeSlug: active?.currentChangeSlug,
        ...(activeWorktree ? { worktreePath: activeWorktree } : {}),
        ...(active?.currentExtraBashEnv ? { env: active.currentExtraBashEnv } : {}),
      };
    },
  });

  const subagentSpawnTool = defineTool({
    name: 'subagent_spawn',
    description:
      'Start one asynchronous persistent subagent in your working directory. Results and messages arrive automatically.',
    parameters: Type.Object(
      {
        description: Type.String({
          pattern: '\\S',
          description: 'Short title for this task.',
        }),
        task: Type.String({
          pattern: '\\S',
          description: 'Instructions, scope, context and expected result.',
        }),
      },
      { additionalProperties: false },
    ),
    replay: 'unsafe',
    async execute(rawArgs, api) {
      const args = rawArgs as {
        description: string;
        task: string;
      };
      const active = deps.getSession();
      if (!active) {
        return {
          output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
          isError: true,
        };
      }
      try {
        await commitBotSpecRevisionIfDirty(active, 'commit spec before spawning subagent');
        const activeHerdr = deps.getTaskHerdrController(
          active.currentProjectConfig.name,
          deps.threadId,
        );
        if (activeHerdr && typeof activeHerdr.ensureStarted === 'function') {
          await activeHerdr.ensureStarted();
        }
        const record = await active.subagents.spawn({
          description: args.description,
          task: args.task,
          parentToolCallId: api.callId,
          runtime: buildSubagentLaunchContext(active),
        });
        active.turnSpawnedAsyncSubagentId = record.id;
        deps.cancelIdleHibernation(active);
        return {
          output: [
            {
              type: 'text',
              text: JSON.stringify({ id: record.id, status: 'running' }),
            },
          ],
          details: {
            id: record.id,
            description: record.description,
            status: 'running',
          },
        };
      } catch (err) {
        return {
          output: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    },
  });

  const sendMessageTool = defineTool({
    name: 'send_message',
    description:
      'Send a message to a direct subagent. A running subagent receives it via steer after its current step. An idle, failed, or interrupted subagent resumes its persistent conversation. Stopped subagents cannot resume.',
    parameters: SendMessageParametersSchema,
    replay: 'unsafe',
    async execute(rawArgs, api) {
      const args = rawArgs as {
        id: string;
        message: string;
      };
      const active = deps.getSession();
      if (!active) {
        return {
          output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
          isError: true,
        };
      }
      try {
        const [target] = active.subagents.status(args.id);
        if (!target) {
          throw new Error(
            `Not a direct subagent: ${args.id}. Call subagent_status without an ID to list your direct subagents.`,
          );
        }
        if (target.status === 'stopped') {
          throw new Error('Cannot message a stopped subagent.');
        }
        await commitBotSpecRevisionIfDirty(active, 'commit spec before messaging subagent');
        const activeHerdr = deps.getTaskHerdrController(
          active.currentProjectConfig.name,
          deps.threadId,
        );
        if (activeHerdr && typeof activeHerdr.ensureStarted === 'function') {
          await activeHerdr.ensureStarted();
        }
        const { record, mode } = await active.subagents.sendToChild({
          id: args.id,
          message: args.message,
          parentToolCallId: api.callId,
          runtime: buildSubagentLaunchContext(active),
        });
        if (mode === 'steered') {
          active.turnSteeredSubagent = true;
        } else {
          active.turnRepliedSubagent = true;
        }
        deps.cancelIdleHibernation(active);
        return {
          output: [{ type: 'text', text: `Message sent to ${args.id}.` }],
          details: {
            id: args.id,
            to: args.id,
            description: record.description,
            status: 'running',
          },
        };
      } catch (err) {
        return {
          output: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    },
  });

  const subagentStatusTool = defineTool({
    name: 'subagent_status',
    description:
      'List direct subagents or inspect one by ID, including its latest result.',
    parameters: Type.Object(
      {
        id: Type.Optional(
          Type.String({
            pattern: '^[a-z0-9]{6}$',
            description: 'Six-character agent ID.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: 'safe',
    async execute(rawArgs) {
      const args = rawArgs as { id?: string };
      const active = deps.getSession();
      if (!active) {
        return {
          output: [{ type: 'text', text: 'Orchestrator session is not active.' }],
          isError: true,
        };
      }
      try {
        const children = active.subagents.status(args.id);
        if (!args.id) {
          return {
            output: [
              {
                type: 'text',
                text: JSON.stringify(
                  children.map(({ id, status, description }) => ({
                    id,
                    status,
                    description,
                  })),
                ),
              },
            ],
          };
        }
        const c = children[0]!;
        const lines = [
          `ID: ${c.id}`,
          `Status: ${c.status}`,
          `Description: ${c.description}`,
        ];
        if (c.result) {
          lines.push('Result:', '<result>', c.result, '</result>');
        }
        return {
          output: [{ type: 'text', text: lines.join('\n') }],
          details: {
            id: c.id,
            status: c.status,
            description: c.description,
          },
        };
      } catch (err) {
        return {
          output: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        };
      }
    },
  });

  return [
    createReadTool(deps.imageProcessor ? { images: deps.imageProcessor } : undefined),
    createWriteTool(),
    createEditTool(),
    unifiedBashTool,
    subagentSpawnTool,
    sendMessageTool,
    subagentStatusTool,
  ];
}

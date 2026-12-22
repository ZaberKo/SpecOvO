import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as Lark from '@larksuiteoapi/node-sdk';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import type { ModelRef } from '@earendil-works/pi-durable';
import { describe, expect, it } from 'vitest';
import type {
  LegacySpecBootstrapSkillHook,
  SandboxedBashExecutor,
  SandboxedBashRequest,
} from '../../src/agents/index.js';
import {
  SpecovoDaemon,
  collectStatus,
  runDoctor,
  runSpecovoCli,
  type DaemonLogger,
  type SignalTarget,
} from '../../src/cli/index.js';
import {
  getRefSha,
  hasAnyCommits,
  isGitRepository,
  runGit,
} from '../../src/execution/index.js';
import {
  BitableProvisioner,
  CHANGES_FLOW_FIELDS,
  CONFIG_TABLE_FIELDS as ROLE_CONFIG_FIELDS,
  InMemoryBitableApiClient,
  type InboundEventResult,
} from '../../src/feishu/bitable/index.js';
import {
  APPROVAL_CARD_ACTIONS,
  PROGRESS_CARD_ACTIONS,
} from '../../src/feishu/cards/index.js';
import type { FeishuWsClientLike, MultiProjectFeishuGateway } from '../../src/feishu/gateway/index.js';
import {
  DocxBlockType,
  type CardKitV2Card,
  type FeishuCardActionResponse,
  type FeishuCardActionTriggerEvent,
  type FeishuIncomingMessageEvent,
  type FeishuSdkClient,
} from '../../src/feishu/types.js';
import { SpecovoStore } from '../../src/storage/index.js';
import {
  INITIALIZATION_TASK_SLUG,
  type SpecovoWorkflowRuntime,
} from '../../src/workflow/index.js';
import { FakeHostProbe, MemoryStream } from '../cli/helpers.js';
import {
  createFakeFeishuEnvironment,
  writeChangeFilesInWorktree,
  type FakeFeishuEnvironment,
} from '../workflow/helpers.js';

const execFileAsync = promisify(execFile);

class SilentDaemonLogger implements DaemonLogger {
  public readonly entries: string[] = [];
  public info(message: string): void {
    this.entries.push(`INFO ${message}`);
  }
  public warn(message: string): void {
    this.entries.push(`WARN ${message}`);
  }
  public error(message: string): void {
    this.entries.push(`ERROR ${message}`);
  }
}

interface ChatRosterConfig {
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
}

interface GlobalBotHarness {
  readonly botOpenId: string;
  readonly feishu: FakeFeishuEnvironment;
  readonly wsClient: FeishuWsClientLike & { started: number; closed: number };
  readonly rostersByChatId: Map<string, ChatRosterConfig>;
}

function createGlobalBotHarness(params: {
  botOpenId: string;
  rosters: Record<string, ChatRosterConfig>;
}): GlobalBotHarness {
  const feishu = createFakeFeishuEnvironment();
  const baseRequest = feishu.client.request.bind(feishu.client);
  const rostersByChatId = new Map<string, ChatRosterConfig>(Object.entries(params.rosters));

  const harness: GlobalBotHarness = {
    botOpenId: params.botOpenId,
    feishu,
    rostersByChatId,
    wsClient: {
      started: 0,
      closed: 0,
      async start() {
        this.started += 1;
      },
      close() {
        this.closed += 1;
      },
    },
  };

  const clientRecord = feishu.client as unknown as Record<string, unknown>;
  clientRecord.request = async (req: {
    method: string;
    url: string;
    params?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }) => {
    if (req.url === '/open-apis/bot/v3/info') {
      return { code: 0, bot: { open_id: harness.botOpenId } };
    }
    return baseRequest(req);
  };

  const existingIm = feishu.client.im as unknown as {
    message: FeishuSdkClient['im']['message'];
    chat?: unknown;
    chatMembers?: unknown;
  };
  existingIm.chat = {
    get: async (req?: { path?: { chat_id?: string } }) => {
      const chatId = req?.path?.chat_id ?? '';
      const roster = rostersByChatId.get(chatId);
      if (!roster) {
        throw new Error(`Unknown test chat_id "${chatId}"`);
      }
      return {
        code: 0,
        data: {
          owner_id: roster.ownerId,
          user_manager_id_list: [...roster.managers],
        },
      };
    },
  };
  existingIm.chatMembers = {
    get: async (req?: { path?: { chat_id?: string } }) => {
      const chatId = req?.path?.chat_id ?? '';
      const roster = rostersByChatId.get(chatId);
      if (!roster) {
        throw new Error(`Unknown test chat_id "${chatId}"`);
      }
      return {
        code: 0,
        data: {
          items: [...roster.members],
          has_more: false,
        },
      };
    },
  };

  return harness;
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

let cardActionEventSeq = 0;

async function invokeGatewayCardAction(
  gateway: MultiProjectFeishuGateway,
  projectId: string,
  event: FeishuCardActionTriggerEvent,
): Promise<FeishuCardActionResponse | undefined> {
  const conn = gateway.getConnection(projectId);
  if (!conn) {
    throw new Error(`Missing active gateway connection for "${projectId}"`);
  }
  const result = await conn.eventDispatcher.invoke(
    {
      schema: '2.0',
      header: {
        event_id: `evt_card_${++cardActionEventSeq}`,
        event_type: 'card.action.trigger',
      },
      event,
    },
    { needCheck: false },
  );
  return result as FeishuCardActionResponse | undefined;
}

function extractApprovalSessionIdFromCard(card: CardKitV2Card | undefined): string {
  const match = /"approvalSessionId"\s*:\s*"([^"]+)"/.exec(JSON.stringify(card ?? {}));
  if (!match?.[1]) {
    throw new Error('Could not locate approvalSessionId in rendered CardKit 2.0 DM card');
  }
  return match[1];
}

function buildGroupMentionEvent(params: {
  eventId: string;
  messageId: string;
  chatId: string;
  senderId: string;
  botOpenId: string;
  text: string;
  threadId?: string;
  rootId?: string;
}): FeishuIncomingMessageEvent {
  return {
    event_id: params.eventId,
    sender: {
      sender_type: 'user',
      sender_id: { open_id: params.senderId },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: 'group',
      message_type: 'text',
      create_time: String(Date.now()),
      ...(params.threadId ? { thread_id: params.threadId } : {}),
      ...(params.rootId ? { root_id: params.rootId, parent_id: params.rootId } : {}),
      content: JSON.stringify({ text: `@_user_1 ${params.text}` }),
      mentions: [
        {
          key: '@_user_1',
          id: { open_id: params.botOpenId },
          name: 'SpecOvO',
        },
      ],
    },
  };
}

function buildGroupPlainEvent(params: {
  eventId: string;
  messageId: string;
  chatId: string;
  senderId: string;
  text: string;
  threadId?: string;
  rootId?: string;
}): FeishuIncomingMessageEvent {
  return {
    event_id: params.eventId,
    sender: {
      sender_type: 'user',
      sender_id: { open_id: params.senderId },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: 'group',
      message_type: 'text',
      create_time: String(Date.now()),
      ...(params.threadId ? { thread_id: params.threadId } : {}),
      ...(params.rootId ? { root_id: params.rootId, parent_id: params.rootId } : {}),
      content: JSON.stringify({ text: params.text }),
    },
  };
}

describe('Comprehensive End-to-End Single-Global-Bot & Symmetric Config Lifecycle Suite', () => {
  it(
    'exercises single global Bot multi-group routing, Global Admin @Bot unbound-group registration, pre-init Member block, empty & legacy Maintainer onboarding, Gate-1 inline comment Round-2 folding + yellow checker lock, Coder+Reviewer rework + mid-flight Q&A + Bot-steered Spec revision, concurrent Spec-first merge reconciliation, symmetric 4-row Bitable sync + task overrides + paired revert, and .env-backed CLI/daemon restart recovery',
    async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-e2e-full-'));
      const specovoHome = path.join(tempRoot, 'specovo-home');
      const flagsRepoPath = path.join(tempRoot, 'repos', 'greenfield-flags');
      const exportRepoPath = path.join(tempRoot, 'repos', 'legacy-export');
      const billingRepoPath = path.join(tempRoot, 'repos', 'billing-svc');

      // Project 1: Empty Target Code Repo on non-main branch `develop`.
      await fs.mkdir(flagsRepoPath, { recursive: true });
      await runGit(flagsRepoPath, ['init', '--initial-branch=develop']);

      // Project 2: Pre-existing legacy Target Code Repo on non-main branch `release`.
      await fs.mkdir(path.join(exportRepoPath, 'src'), { recursive: true });
      await runGit(exportRepoPath, ['init', '--initial-branch=release']);
      await fs.writeFile(
        path.join(exportRepoPath, 'src', 'export.ts'),
        [
          'export function exportCsv(rows: string[][]): string {',
          '  return rows.map((r) => r.join(",")).join("\\n");',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      await runGit(exportRepoPath, ['add', '.']);
      await runGit(exportRepoPath, ['commit', '-m', 'Initial legacy export service on release']);
      const initialExportTrackedFiles = (await runGit(exportRepoPath, ['ls-files'])).stdout;

      // Project 3: Unbound repository that will be registered directly from Feishu chat by `ou_global_admin`!
      await fs.mkdir(billingRepoPath, { recursive: true });
      await runGit(billingRepoPath, ['init', '--initial-branch=main']);

      // Note: secrets are NOT in `env` — they live exclusively in `0600` `~/.specovo/.env`!
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: tempRoot,
        SPECOVO_HOME: specovoHome,
      };

      const GLOBAL_BOT_OPEN_ID = 'ou_global_bot';
      const store = new SpecovoStore({ homeDir: specovoHome, env });
      store.initializeSync(
        {
          workflow: {
            orchestrator: {
              provider: 'faux-orch',
              model: 'faux-orch-v1',
              apiKeyEnvVar: 'FAUX_ORCH_API_KEY',
              baseUrl: 'https://faux-orch.local/v1',
            },
            subagent: {
              thinkingLevel: 'low',
            },
          },
          development: {
            coder: {
              harness: 'claude',
              model: 'claude-sonnet-4-6',
              permission: 'auto',
              args: [],
            },
            reviewer: {
              harness: 'codex',
              model: 'gpt-5-codex',
            },
          },
        },
        {
          appId: 'cli_global_specovo_bot',
          appSecretEnvVar: 'FEISHU_APP_SECRET',
          botOpenId: GLOBAL_BOT_OPEN_ID,
          domain: 'feishu',
          reposDir: path.join(tempRoot, 'repos'),
          globalAdmins: ['ou_global_admin'],
        },
      );
      store.upsertDotEnv({
        FEISHU_APP_SECRET: 'global-feishu-bot-secret-in-dotenv-only',
        FAUX_ORCH_API_KEY: 'faux-orch-key-in-dotenv-only',
      });

      // Both pre-registered projects start uninitialized (`initialized: false`) with decoupled `project.jsonc`.
      store.writeProjectConfig({
        id: 'greenfield-flags',
        name: 'Greenfield Feature Flags',
        repoPath: flagsRepoPath,
        baseBranch: 'develop',
        chatId: 'oc_flags_group',
        maintainers: [],
        members: [],
        initialized: false,
      });

      store.writeProjectConfig({
        id: 'legacy-export',
        name: 'Legacy Export Service',
        repoPath: exportRepoPath,
        baseBranch: 'release',
        chatId: 'oc_export_group',
        maintainers: [],
        members: [],
        initialized: false,
      });

      const globalBot = createGlobalBotHarness({
        botOpenId: GLOBAL_BOT_OPEN_ID,
        rosters: {
          oc_flags_group: {
            ownerId: 'ou_flags_owner',
            managers: [],
            members: [
              { member_id: 'ou_flags_owner', name: 'Flags Owner' },
              { member_id: 'ou_flags_member', name: 'Flags Member' },
              { member_id: GLOBAL_BOT_OPEN_ID, name: 'SpecOvO' },
            ],
          },
          oc_export_group: {
            ownerId: 'ou_maint_a',
            managers: ['ou_maint_b'],
            members: [
              { member_id: 'ou_maint_a', name: 'Maintainer Alice' },
              { member_id: 'ou_maint_b', name: 'Maintainer Bob' },
              { member_id: 'ou_member_1', name: 'Dev One' },
              { member_id: 'ou_member_2', name: 'Dev Two' },
              { member_id: GLOBAL_BOT_OPEN_ID, name: 'SpecOvO' },
            ],
          },
          oc_billing_group: {
            ownerId: 'ou_global_admin',
            managers: [],
            members: [
              { member_id: 'ou_global_admin', name: 'Global Admin' },
              { member_id: 'ou_member_1', name: 'Dev One' },
              { member_id: GLOBAL_BOT_OPEN_ID, name: 'SpecOvO' },
            ],
          },
        },
      });

      const fauxOrch = fauxProvider({
        provider: 'faux-orch',
        models: [{ id: 'faux-orch-v1' }],
      });
      const fauxAuditor = fauxProvider({
        provider: 'faux-auditor',
        models: [{ id: 'faux-auditor-v1' }],
      });
      const models = createModels();
      models.setProvider(fauxOrch.provider);
      models.setProvider(fauxAuditor.provider);
      const auditorModel: ModelRef = {
        provider: 'faux-auditor',
        modelId: 'faux-auditor-v1',
      };
      fauxAuditor.setResponses(
        Array.from({ length: 128 }, () =>
          fauxAssistantMessage('Independent fresh-context pre-review complete.'),
        ),
      );

      const legacyProbedPaths: string[] = [];
      let legacyInterviewStep = 0;
      const legacyBootstrapSkill: LegacySpecBootstrapSkillHook = {
        async probeRepository(repoPath) {
          legacyProbedPaths.push(repoPath);
          return {
            modules: ['src/export.ts'],
            detectedStack: ['TypeScript', 'ESM'],
            entrypoints: ['src/export.ts'],
          };
        },
        async handleInterviewTurn(input) {
          legacyInterviewStep += 1;
          if (legacyInterviewStep === 1) {
            expect(input.probeSummary.modules).toEqual(['src/export.ts']);
            return {
              replyText:
                'Probed existing module `src/export.ts`.\n\n❓ **CSV Encoding Baseline**: Must all exported CSV payloads remain strict UTF-8?',
              converged: false,
              updatedGrillMarkdown: '# Legacy Export Grill\n- Probed `src/export.ts`.\n',
            };
          }
          return {
            replyText: 'Confirmed UTF-8 CSV baseline; initial Spec draft is converged.',
            converged: true,
            updatedGrillMarkdown:
              '# Legacy Export Grill\n- Settled: All CSV payloads are strict UTF-8.\n',
          };
        },
      };

      const recordedBashRequests: SandboxedBashRequest[] = [];
      const coderRoundBySlug = new Map<string, number>();
      const reviewerRoundBySlug = new Map<string, number>();
      let holdFirstRunOfTaskA = true;
      let taskAFirstCoderStartedResolve!: () => void;
      const taskAFirstCoderStarted = new Promise<void>((resolve) => {
        taskAFirstCoderStartedResolve = resolve;
      });
      let releaseTaskAFirstCoderResolve!: () => void;
      const releaseTaskAFirstCoder = new Promise<void>((resolve) => {
        releaseTaskAFirstCoderResolve = resolve;
      });
      let holdRestartTask = false;
      let restartTaskCoderStartedResolve!: () => void;
      const restartTaskCoderStarted = new Promise<void>((resolve) => {
        restartTaskCoderStartedResolve = resolve;
      });

      let reconciliationCoderRan = false;
      let reconciliationReviewerRan = false;

      const bashExecutor: SandboxedBashExecutor = async (req) => {
        recordedBashRequests.push(req);
        const slug = req.changeSlug ?? 'unknown';
        const isReviewer = req.command.includes(
          'Perform an independent, fresh-context Gate-2 verification',
        );
        const isCoder = req.command.includes('Execute spec-apply for approved change');

        if (isCoder && req.codeWorktreePath && req.specWorktreePath) {
          if (slug === 'task-a-bom' && holdFirstRunOfTaskA) {
            holdFirstRunOfTaskA = false;
            taskAFirstCoderStartedResolve();
            await releaseTaskAFirstCoder;
          }

          if (slug === 'add-rollout-rule' && holdRestartTask) {
            restartTaskCoderStartedResolve();
            return new Promise((resolve) => {
              const onAbort = () =>
                resolve({ exitCode: 130, stdout: '', stderr: 'cancelled', cancelled: true });
              if (req.signal?.aborted) {
                onAbort();
                return;
              }
              req.signal?.addEventListener('abort', onAbort, { once: true });
            });
          }

          if (req.command.includes('Post-advance Spec-first merge reconciliation')) {
            reconciliationCoderRan = true;
            const syncedOverview = await fs.readFile(
              path.join(req.specWorktreePath, 'OVERVIEW.md'),
              'utf8',
            );
            expect(syncedOverview).toContain('audit/log.md');
            const syncedCsvSpec = await fs.readFile(
              path.join(req.specWorktreePath, 'specs', 'export', 'csv.md'),
              'utf8',
            );
            expect(syncedCsvSpec).toContain('10,000 rows');

            await fs.writeFile(
              path.join(req.codeWorktreePath, 'src', 'export.ts'),
              [
                'export const UTF8_BOM = "\\uFEFF";',
                'export const MAX_BATCH_ROWS = 10_000;',
                'export function exportCsv(rows: string[][]): string {',
                '  if (rows.length > MAX_BATCH_ROWS) throw new RangeError("Batch limit exceeded");',
                '  const body = rows.map((r) => r.map((c) => `"${c}"`).join(",")).join("\\r\\n");',
                '  return `${UTF8_BOM}${body}`;',
                '}',
                '',
              ].join('\n'),
              'utf8',
            );
            return { exitCode: 0, stdout: 'Reconciled Task A + Task B cleanly.\n', stderr: '' };
          }

          const round = (coderRoundBySlug.get(slug) ?? 0) + 1;
          coderRoundBySlug.set(slug, round);
          const exportTs = path.join(req.codeWorktreePath, 'src', 'export.ts');

          if (slug === 'task-a-bom') {
            const isMustFixRework = (reviewerRoundBySlug.get('task-a-bom') ?? 0) >= 1;
            const code = !isMustFixRework
              ? [
                  'export const UTF8_BOM = "\\uFEFF";',
                  'export function exportCsv(rows: string[][]): string {',
                  '  return `${UTF8_BOM}${rows.map((r) => r.join(",")).join("\\r\\n")}`;',
                  '}',
                  '',
                ].join('\n')
              : [
                  'export const UTF8_BOM = "\\uFEFF";',
                  'export const MAX_BATCH_ROWS = 10_000;',
                  'export function exportCsv(rows: string[][]): string {',
                  '  if (rows.length > MAX_BATCH_ROWS) throw new RangeError("Batch limit exceeded");',
                  '  return `${UTF8_BOM}${rows.map((r) => r.join(",")).join("\\r\\n")}`;',
                  '}',
                  '',
                ].join('\n');
            await fs.writeFile(exportTs, code, 'utf8');
          } else if (slug === 'task-b-quoting') {
            await fs.writeFile(
              exportTs,
              [
                'export function exportCsv(rows: string[][]): string {',
                '  return rows.map((r) => r.map((c) => `"${c}"`).join(",")).join("\\r\\n");',
                '}',
                '',
              ].join('\n'),
              'utf8',
            );
          } else {
            const outFile = path.join(req.codeWorktreePath, 'src', `${slug}.ts`);
            await fs.mkdir(path.dirname(outFile), { recursive: true });
            await fs.writeFile(outFile, `export const ready = ${round};\n`, 'utf8');
          }

          await runGit(req.codeWorktreePath, ['add', '-A']);
          const status = await runGit(req.codeWorktreePath, ['status', '--porcelain']);
          if (status.stdout.trim().length > 0) {
            await runGit(req.codeWorktreePath, [
              'commit',
              '-m',
              `Implement ${slug} (round ${round})`,
            ]);
          }

          const tasksPath = path.join(req.specWorktreePath, 'changes', slug, 'tasks.md');
          try {
            const rawTasks = await fs.readFile(tasksPath, 'utf8');
            await fs.writeFile(
              tasksPath,
              rawTasks.replace(/^-\s*\[\s\]\s+/gm, '- [x] '),
              'utf8',
            );
          } catch {
            // Optional tasks.md on zero-code changes.
          }
          return { exitCode: 0, stdout: `Coder round ${round} complete.\n`, stderr: '' };
        }

        if (isReviewer && req.codeWorktreePath && req.specWorktreePath) {
          const revRound = (reviewerRoundBySlug.get(slug) ?? 0) + 1;
          reviewerRoundBySlug.set(slug, revRound);

          const exportPath = path.join(req.codeWorktreePath, 'src', 'export.ts');
          let currentCode = '';
          try {
            currentCode = await fs.readFile(exportPath, 'utf8');
          } catch {
            currentCode = '';
          }

          if (
            slug === 'task-b-quoting' &&
            currentCode.includes('UTF8_BOM') &&
            currentCode.includes('MAX_BATCH_ROWS') &&
            currentCode.includes('map((c) => `"${c}"`)')
          ) {
            reconciliationReviewerRan = true;
          }

          if (slug === 'task-a-bom' && revRound === 1) {
            return {
              exitCode: 0,
              stdout: `\`\`\`json\n${JSON.stringify(
                {
                  mustFix: [
                    {
                      section: 'spec_and_ledger',
                      summary: 'Missing 10,000-row batch ceiling RangeError guard in exportCsv.',
                      file: 'src/export.ts',
                    },
                  ],
                  notes: [],
                  notVerifiedBoundaries: [],
                  implicitDecisions: [],
                },
                null,
                2,
              )}\n\`\`\`\n`,
              stderr: '',
            };
          }

          const payload =
            slug === 'task-a-bom'
              ? {
                  mustFix: [],
                  notes: [
                    {
                      section: 'code_and_test_quality',
                      summary: 'Verified 10,000-row RangeError guard and UTF-8 BOM prefix.',
                    },
                  ],
                  notVerifiedBoundaries: [],
                  implicitDecisions: [
                    {
                      headline: 'Threw synchronous RangeError when rows exceed 10,000',
                      rationale:
                        'Approved Spec required rejecting >10,000 rows without naming error class; chose RangeError.',
                      file: 'src/export.ts',
                    },
                  ],
                }
              : {
                  mustFix: [],
                  notes: [{ section: 'code_and_test_quality', summary: 'All checks passed.' }],
                  notVerifiedBoundaries: [],
                  implicitDecisions: [],
                };

          return {
            exitCode: 0,
            stdout: `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`,
            stderr: '',
          };
        }

        if (req.command.includes('lark-cli im +chat-messages-list')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              messages: [
                {
                  message_id: 'om_chatter_1',
                  sender_id: 'ou_member_2',
                  text: 'Excel on Windows garbles UTF-8 CSV exports unless we prepend a UTF-8 BOM!',
                },
              ],
            }),
            stderr: '',
          };
        }

        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      };

      const bitableApi = new InMemoryBitableApiClient();
      const provisioner = new BitableProvisioner({ store, api: bitableApi });
      const signals1 = new EventEmitter() as EventEmitter & SignalTarget;
      const logger1 = new SilentDaemonLogger();
      let activeRuntime!: SpecovoWorkflowRuntime;

      const resolveMemberName = (_projectId: string, openId: string): string => {
        const names: Record<string, string> = {
          ou_global_admin: 'Global Admin',
          ou_flags_owner: 'Flags Owner',
          ou_flags_member: 'Flags Member',
          ou_maint_a: 'Maintainer Alice',
          ou_maint_b: 'Maintainer Bob',
          ou_member_1: 'Dev One',
          ou_member_2: 'Dev Two',
        };
        return names[openId] ?? openId;
      };

      const daemon1 = new SpecovoDaemon({
        homeDir: specovoHome,
        env,
        store,
        logger: logger1,
        signals: signals1,
        allowNode24: true,
        gatewayOverrides: {
          syncRolesOnStart: true,
          createSdkClient: () => globalBot.feishu.client,
          createWsClient: () => globalBot.wsClient,
          createEventDispatcher: () =>
            new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
        },
        bitable: {
          createApi: () => bitableApi,
          debounceMs: 25,
        },
        workflow: {
          models,
          auditorModel,
          provisioner,
          bashExecutor,
          orchestrateLifecycleViaBot: false,
          legacyBootstrapSkill,
          resolveMemberName,
          heartbeatIntervalMs: 30,
          progressHeartbeatIntervalMs: 40,
          onRuntimeCreated: (rt) => {
            activeRuntime = rt;
          },
        },
      });

      await daemon1.start();
      const gateway1 = daemon1.getGateway() as unknown as MultiProjectFeishuGateway;
      const syncEngine1 = daemon1.getSyncEngine() as unknown as import('../../src/feishu/bitable/index.js').BitableSyncEngine;

      try {
        // =====================================================================
        // 1. SINGLE GLOBAL BOT STARTUP, UNBOUND GROUP REGISTRATION & PRE-INIT
        // =====================================================================
        // Strictly ONE global WSClient opened across all bound groups!
        expect(globalBot.wsClient.started).toBe(1);
        expect(store.readProjectConfig('greenfield-flags').maintainers).toEqual([
          'ou_flags_owner',
        ]);
        expect(store.readProjectConfig('greenfield-flags').members).toEqual(['ou_flags_member']);
        expect(store.readProjectConfig('legacy-export').maintainers).toEqual([
          'ou_maint_a',
          'ou_maint_b',
        ]);
        expect(store.readProjectConfig('legacy-export').members).toEqual([
          'ou_member_1',
          'ou_member_2',
        ]);

        // Unbound Feishu group `oc_billing_group`:
        // 1A. Non-Global-Admin (`ou_member_1`) mentioning `@Bot` is denied without creating `projects/billing-svc/`!
        const nonAdminBind = await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_unbound_nonadmin',
            messageId: 'om_unbound_nonadmin',
            chatId: 'oc_billing_group',
            senderId: 'ou_member_1',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'bind billing-svc',
          }),
        );
        expect(nonAdminBind.kind).toBe('denied_unbound_non_admin');
        expect(store.getProject('billing-svc')).toBeUndefined();

        // 1B. Global Admin (`ou_global_admin`) posts zero-path `@Bot bind billing-svc` -> registers `billing-svc` under `reposDir`!
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Registered `billing-svc` and started foundational Spec interview.\n\n❓ **Billing Currency**: Will invoices be denominated strictly in integer cents?',
          ),
        ]);
        const adminBind = await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_unbound_admin',
            messageId: 'om_unbound_admin',
            chatId: 'oc_billing_group',
            senderId: 'ou_global_admin',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'bind billing-svc',
          }),
        );
        expect(adminBind.kind).toBe('registered_new_project');
        expect(store.readProjectConfig('billing-svc')).toMatchObject({
          id: 'billing-svc',
          repoPath: billingRepoPath,
          chatId: 'oc_billing_group',
          maintainers: ['ou_global_admin'],
          members: ['ou_member_1'],
          initialized: false,
        });

        // Pre-init regular Member `@Bot` attempts on uninitialized projects are politely blocked!
        const memberBlockFlags = await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_preinit_flags',
            messageId: 'om_preinit_flags',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_member',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'Add percentage rollout rule',
          }),
        );
        expect(memberBlockFlags.kind).toBe('blocked_pre_init_member');

        const memberBlockExport = await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_preinit_export',
            messageId: 'om_preinit_export',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'Add UTF-8 BOM prefix',
          }),
        );
        expect(memberBlockExport.kind).toBe('blocked_pre_init_member');
        expect(globalBot.feishu.threadReplies.at(-1)?.text).toContain('Project Maintainer');
        expect(await isGitRepository(store.paths.specRepoDir('greenfield-flags'))).toBe(false);
        expect(await isGitRepository(store.paths.specRepoDir('legacy-export'))).toBe(false);

        // =====================================================================
        // 2. MAINTAINER FIRST-TIME @BOT ONBOARDING (EMPTY REPO & LEGACY HOOK)
        // =====================================================================
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Starting foundational Spec interview for `greenfield-flags`.\n\n❓ **Evaluation Scope**: Will feature flags evaluate strictly in-process without external database calls?',
          ),
          fauxAssistantMessage(
            'Confirmed deterministic in-process evaluation; foundational baseline Spec is converged.',
          ),
        ]);

        await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_init_flags_1',
            messageId: 'om_init_flags_root',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_owner',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'Initialize SpecOvO for greenfield-flags',
          }),
        );
        const initFlagsThreadId =
          activeRuntime.onboarding.getActiveInitializationThreadId('greenfield-flags')!;
        expect(initFlagsThreadId).toBeTruthy();

        await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_init_flags_2',
            messageId: 'om_init_flags_2',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_owner',
            threadId: initFlagsThreadId,
            rootId: 'om_init_flags_root',
            text: 'Yes, 100% deterministic in-process evaluation.',
          }),
        );

        const flagsBaselineSub = await activeRuntime.onboarding.submitBaselineForApproval(
          'greenfield-flags',
          {
            title: 'Foundational Spec for Greenfield Flags',
            why: 'Establish OVERVIEW.md and CONSTITUTION.md for deterministic feature flags.',
            overviewSections: {
              missionAndPositioning: 'Deterministic in-process feature-flag evaluation library.',
            },
            constitutionSections: {
              techStackAndDependencies: '- Strict TypeScript ESM on Node.js 26 LTS.',
            },
          },
        );
        expect(flagsBaselineSub.riskTier).toBe('yellow');
        const flagsInitDecisionId = store.readTaskState(
          'greenfield-flags',
          INITIALIZATION_TASK_SLUG,
        ).flaggedDecisions[0]!;

        await invokeGatewayCardAction(gateway1, 'greenfield-flags', {
          operator: { open_id: 'ou_flags_owner', name: 'Flags Owner' },
          action: {
            checked: true,
            value: {
              approvalSessionId: flagsBaselineSub.approvalSessionId,
              projectId: 'greenfield-flags',
              taskSlug: INITIALIZATION_TASK_SLUG,
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
              decisionId: flagsInitDecisionId,
            },
          },
        });
        const flagsInitApprove = await invokeGatewayCardAction(gateway1, 'greenfield-flags', {
          operator: { open_id: 'ou_flags_owner', name: 'Flags Owner' },
          action: {
            value: {
              approvalSessionId: flagsBaselineSub.approvalSessionId,
              projectId: 'greenfield-flags',
              taskSlug: INITIALIZATION_TASK_SLUG,
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        expect(flagsInitApprove?.toast?.type).toBe('success');
        await activeRuntime.gate.whenIdle();

        expect(store.readProjectConfig('greenfield-flags').initialized).toBe(true);
        expect(await hasAnyCommits(flagsRepoPath)).toBe(false);

        // 2B. Legacy Repo (`legacy-export`) -> `LegacySpecBootstrapSkillHook` -> baseline merge -> `initialized: true`.
        await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_init_export_1',
            messageId: 'om_init_export_root',
            chatId: 'oc_export_group',
            senderId: 'ou_maint_a',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'Bootstrap SpecOvO on our legacy export service',
          }),
        );
        expect(legacyProbedPaths).toEqual([exportRepoPath]);
        const initExportThreadId =
          activeRuntime.onboarding.getActiveInitializationThreadId('legacy-export')!;

        await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_init_export_2',
            messageId: 'om_init_export_2',
            chatId: 'oc_export_group',
            senderId: 'ou_maint_a',
            threadId: initExportThreadId,
            rootId: 'om_init_export_root',
            text: 'Yes, keep all CSV outputs strict UTF-8.',
          }),
        );

        const exportBaselineSub = await activeRuntime.onboarding.submitBaselineForApproval(
          'legacy-export',
          {
            title: 'Bootstrap Legacy Export Baseline Spec',
            why: 'Capture foundational OVERVIEW.md, CONSTITUTION.md, and baseline CSV export spec.',
            overviewSections: {
              missionAndPositioning: 'Internal UTF-8 CSV export service.',
            },
            constitutionSections: {
              techStackAndDependencies: '- Strict TypeScript ESM on Node.js 26 LTS.',
            },
            capabilities: {
              'export/csv.md': [
                '# CSV Export',
                '',
                '## Purpose & Scope',
                'Owns UTF-8 CSV formatting.',
                '',
                '## Requirements & Scenarios',
                '',
                '### UTF-8 Output',
                'Exports MUST emit valid UTF-8 text.',
                '',
              ].join('\n'),
            },
          },
        );
        const exportInitFlagged = store.readTaskState(
          'legacy-export',
          INITIALIZATION_TASK_SLUG,
        ).flaggedDecisions;
        for (const decisionId of exportInitFlagged) {
          await invokeGatewayCardAction(gateway1, 'legacy-export', {
            operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
            action: {
              checked: true,
              value: {
                approvalSessionId: exportBaselineSub.approvalSessionId,
                projectId: 'legacy-export',
                taskSlug: INITIALIZATION_TASK_SLUG,
                gate: 'gate_1',
                revisionRound: 1,
                action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
                decisionId,
              },
            },
          });
        }
        await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: exportBaselineSub.approvalSessionId,
              projectId: 'legacy-export',
              taskSlug: INITIALIZATION_TASK_SLUG,
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        await activeRuntime.gate.whenIdle();
        await syncEngine1.reconcileAll();

        const flagsConfigAfterInit = store.readProjectConfig('greenfield-flags');
        const exportConfigAfterInit = store.readProjectConfig('legacy-export');
        expect(exportConfigAfterInit.initialized).toBe(true);
        expect(flagsConfigAfterInit.controlBaseToken).toBeTruthy();
        expect(exportConfigAfterInit.controlBaseToken).toBeTruthy();
        expect(flagsConfigAfterInit.controlBaseToken).not.toBe(
          exportConfigAfterInit.controlBaseToken,
        );
        expect(bitableApi.subscribedAppTokens.has(flagsConfigAfterInit.controlBaseToken!)).toBe(
          true,
        );
        expect(bitableApi.subscribedAppTokens.has(exportConfigAfterInit.controlBaseToken!)).toBe(
          true,
        );
        expect((await runGit(exportRepoPath, ['ls-files'])).stdout).toBe(initialExportTrackedFiles);

        // Live Feishu group admin promotion (`im.chat.updated_v1`) updates `project.jsonc` & Base roles WITHOUT touching `projects/greenfield-flags/config.jsonc` comments!
        const flagsOverridePath = store.paths.projectOverrideConfigPath('greenfield-flags');
        const flagsOverrideWithComment = [
          '// Preserve this team comment across Feishu group role sync',
          '{',
          '  "$schema": "../../schemas/config.schema.json",',
          '  "development": { "coder": { "thinkingLevel": "high" } }',
          '}',
          '',
        ].join('\n');
        await fs.writeFile(flagsOverridePath, flagsOverrideWithComment, 'utf8');

        globalBot.rostersByChatId.get('oc_flags_group')!.managers.push('ou_flags_member');
        await gateway1.getConnection('greenfield-flags')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_promote_flags_member',
              event_type: 'im.chat.updated_v1',
            },
            event: {
              chat_id: 'oc_flags_group',
              moderator_list: {
                added_member_list: [{ user_id: { open_id: 'ou_flags_member' } }],
              },
            },
          },
          { needCheck: false },
        );
        expect(store.readProjectConfig('greenfield-flags').maintainers).toEqual([
          'ou_flags_member',
          'ou_flags_owner',
        ]);
        expect(await fs.readFile(flagsOverridePath, 'utf8')).toContain(
          '// Preserve this team comment across Feishu group role sync',
        );
        const flagsPermsAfterPromo = bitableApi.inspectAppPermissions(
          flagsConfigAfterInit.controlBaseToken!,
        );
        const maintRole = flagsPermsAfterPromo.customRoles.find((r) =>
          r.roleName.toLowerCase().includes('maintainer'),
        )!;
        expect(maintRole.memberOpenIds).toEqual(
          expect.arrayContaining(['ou_flags_owner', 'ou_flags_member']),
        );

        globalBot.rostersByChatId.get('oc_flags_group')!.managers = [];
        await gateway1.getConnection('greenfield-flags')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_demote_flags_member',
              event_type: 'im.chat.updated_v1',
            },
            event: {
              chat_id: 'oc_flags_group',
              moderator_list: {
                removed_member_list: [{ user_id: { open_id: 'ou_flags_member' } }],
              },
            },
          },
          { needCheck: false },
        );
        expect(store.readProjectConfig('greenfield-flags').maintainers).toEqual(['ou_flags_owner']);
        expect(store.readProjectConfig('greenfield-flags').members).toEqual(['ou_flags_member']);

        // =====================================================================
        // 3. PASSIVE CHAT-LOG, @BOT THREAD INTAKE, AGENTIC SEARCH, INLINE
        //    COMMENT BATCH REVISION -> ROUND-2 FOLDING & YELLOW CHECKER LOCK
        // =====================================================================
        const repliesBeforeChatter = globalBot.feishu.threadReplies.length;
        const passiveOutcome = await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_chatter_1',
            messageId: 'om_chatter_1',
            chatId: 'oc_export_group',
            senderId: 'ou_member_2',
            text: 'Excel on Windows garbles UTF-8 CSV exports unless we prepend a UTF-8 BOM!',
          }),
        );
        expect(passiveOutcome.kind).toBe('logged_main_group_chatter');
        expect(globalBot.feishu.threadReplies.length).toBe(repliesBeforeChatter);

        let capturedSearchToolOutput = '';
        fauxOrch.setResponses([
          fauxAssistantMessage(
            [
              fauxToolCall('bash', {
                command: 'lark-cli im +chat-messages-list --chat-id oc_export_group --query BOM',
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          (ctx) => {
            capturedSearchToolOutput = JSON.stringify(ctx.messages);
            return fauxAssistantMessage(
              'Found the earlier Excel UTF-8 BOM report in group chat.\n\n❓ **Batch Row Cap**: Should we cap single CSV exports at 5,000 rows initially?',
            );
          },
          fauxAssistantMessage(
            'Confirmed UTF-8 BOM + batch row cap + download audit log; compiling Gate-1 Spec package.',
          ),
        ]);

        const intakeOutcome = await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_task_a_1',
            messageId: 'om_task_a_root',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'task-a-bom',
          }),
        );
        expect(intakeOutcome.kind).toBe('routed_to_orchestrator');
        expect(capturedSearchToolOutput).toContain('Excel on Windows garbles UTF-8 CSV exports');

        const taskAAfterIntake = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskAAfterIntake.stage).toBe('intake');
        expect(taskAAfterIntake.specWorktreePath).toBeTruthy();
        expect(taskAAfterIntake.codeWorktreePath).toBeUndefined();

        expect(globalBot.feishu.streamedElements.length).toBeGreaterThanOrEqual(1);
        expect(
          gateway1.router.isManagedThread('legacy-export', 'omt_for_om_task_a_root'),
        ).toBe(true);

        const aliasFollowupOutcome = await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_task_a_2',
            messageId: 'om_task_a_followup',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            threadId: 'omt_for_om_task_a_root',
            text: 'Yes, 5,000 rows initially and include download audit logging.',
          }),
        );
        expect(aliasFollowupOutcome.kind).toBe('routed_to_orchestrator');

        const taskAChangeDir = await writeChangeFilesInWorktree({
          specWorktreePath: taskAAfterIntake.specWorktreePath!,
          slug: 'task-a-bom',
          proposalMd: [
            '# Change Proposal: UTF-8 BOM Prefix, Batch Limit & Audit Log',
            '',
            '## Why',
            'Prepend UTF-8 BOM for Excel compatibility, cap exports at 5,000 rows, and log downloads.',
            '',
            '## Affected Capabilities',
            '- `export/csv.md` (modified)',
            '- `audit/log.md` (new)',
            '',
            '## Out of Scope',
            '- Binary `.xlsx` workbook generation',
            '',
            '## Global Updates',
            '',
            '### `spec/OVERVIEW.md`',
            '',
            '#### `## 2. Glossary`',
            '- **BOM CSV**: UTF-8 byte-order-mark prefixed CSV download.',
            '',
          ].join('\n'),
          tasksMd: [
            '- [ ] 1.1 Prepend UTF-8 BOM and enforce batch row cap',
            '- [ ] 1.2 Verify export formatting',
            '',
          ].join('\n'),
          deltaSpecs: {
            'export/csv.md': [
              '# CSV Export Delta',
              '',
              '## ADDED Requirements',
              '',
              '### UTF-8 BOM & Batch Row Cap',
              'Every CSV payload MUST start with UTF-8 BOM (`\\uFEFF`) and cap batches at 5,000 rows.',
              '',
              '- **Scenario: Batch exceeds limit**',
              '  - **WHEN** caller passes more than 5,000 rows',
              '  - **THEN** `exportCsv` throws an error.',
              '',
            ].join('\n'),
            'audit/log.md': [
              '# Export Audit Log',
              '',
              '## Purpose & Scope',
              'Owns immutable download audit records.',
              '',
              '## Requirements & Scenarios',
              '',
              '### Immutable Operator Timestamp',
              'Every completed download MUST record an immutable operator timestamp entry.',
              '',
            ].join('\n'),
          },
        });

        const gate1Round1 = await activeRuntime.gate.submitGate1ForReview(
          'legacy-export',
          'task-a-bom',
        );
        expect(gate1Round1.round).toBe(1);
        expect(gate1Round1.riskTier).toBe('yellow');
        expect(gate1Round1.dispatchedMaintainers).toEqual(['ou_maint_a', 'ou_maint_b']);

        const round1Doc = globalBot.feishu.docs.get(gate1Round1.reviewDocId)!;
        const round1Plain = globalBot.feishu.extractDocPlainText(gate1Round1.reviewDocId);
        expect(round1Plain).toContain('Binary `.xlsx` workbook generation');
        const round1L2Headings = round1Doc.blocks.filter(
          (b) => b.block_type === DocxBlockType.Heading2,
        );
        const round1L3Headings = round1Doc.blocks.filter(
          (b) => b.block_type === DocxBlockType.Heading3,
        );
        expect(round1L2Headings.some((b) => b.heading2?.style?.folded === false)).toBe(true);
        expect(round1L2Headings.some((b) => b.heading2?.style?.folded === true)).toBe(true);
        expect(round1L3Headings.every((b) => b.heading3?.style?.folded === true)).toBe(true);

        globalBot.feishu.seedDocComments(gate1Round1.reviewDocId, [
          {
            commentId: 'cmt_e2e_1',
            userId: 'ou_maint_a',
            isWhole: false,
            isSolved: false,
            quote: 'cap exports at 5,000 rows',
            replies: [{ replyId: 'rep_1', text: 'Raise the batch cap in proposal.md to 10,000 rows.' }],
          },
          {
            commentId: 'cmt_e2e_2',
            userId: 'ou_maint_a',
            isWhole: false,
            isSolved: false,
            quote:
              'Every CSV payload MUST start with UTF-8 BOM (`\\uFEFF`) and cap batches at 5,000 rows.',
            replies: [{ replyId: 'rep_2', text: 'Raise the CSV delta clause cap to 10,000 rows.' }],
          },
        ]);

        const revisedProposal = [
          '# Change Proposal: UTF-8 BOM Prefix, Batch Limit & Audit Log',
          '',
          '## Why',
          'Prepend UTF-8 BOM for Excel compatibility, cap exports at 10,000 rows, and log downloads.',
          '',
          '## Affected Capabilities',
          '- `export/csv.md` (modified)',
          '- `audit/log.md` (new)',
          '',
          '## Out of Scope',
          '- Binary `.xlsx` workbook generation',
          '',
          '## Global Updates',
          '',
          '### `spec/OVERVIEW.md`',
          '',
          '#### `## 2. Glossary`',
          '- **BOM CSV**: UTF-8 byte-order-mark prefixed CSV download.',
          '',
        ].join('\n');

        const revisedCsvDelta = [
          '# CSV Export Delta',
          '',
          '## ADDED Requirements',
          '',
          '### UTF-8 BOM & Batch Row Cap',
          'Every CSV payload MUST start with UTF-8 BOM (`\\uFEFF`) and cap batches at 10,000 rows.',
          '',
          '- **Scenario: Batch exceeds limit**',
          '  - **WHEN** caller passes more than 10,000 rows',
          '  - **THEN** `exportCsv` throws an error.',
          '',
        ].join('\n');

        fauxOrch.setResponses([
          fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: path.join(taskAChangeDir, 'proposal.md'),
                content: revisedProposal,
              }),
              fauxToolCall('write', {
                path: path.join(taskAChangeDir, 'specs', 'export', 'csv.md'),
                content: revisedCsvDelta,
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage(
            [
              'Raised batch cap to 10,000 rows across proposal.md and specs/export/csv.md.',
              '',
              '```json',
              JSON.stringify(
                {
                  resolutions: {
                    cmt_e2e_1: 'Updated proposal.md batch cap to 10,000 rows.',
                    cmt_e2e_2: 'Updated specs/export/csv.md clause to 10,000 rows.',
                  },
                },
                null,
                2,
              ),
              '```',
            ].join('\n'),
          ),
        ]);

        await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: gate1Round1.approvalSessionId,
              projectId: 'legacy-export',
              taskSlug: 'task-a-bom',
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.REQUEST_CHANGES,
            },
          },
        });
        await activeRuntime.gate.whenIdle();

        expect(globalBot.feishu.solvedCommentIds.map((c) => c.commentId)).toEqual([
          'cmt_e2e_1',
          'cmt_e2e_2',
        ]);
        const taskARound2 = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskARound2.stage).toBe('plan_review');
        expect(taskARound2.revisionRound).toBe(2);

        const round2Doc = globalBot.feishu.docs.get(taskARound2.gate1DocToken!)!;
        const round2Plain = globalBot.feishu.extractDocPlainText(taskARound2.gate1DocToken!);
        expect(round2Plain).toContain('Revision Delta vs. Last Review (Round 2)');
        expect(round2Plain).toContain('Updated specs/export/csv.md clause to 10,000 rows.');
        const untouchedAuditL1 = round2Doc.blocks
          .filter((b) => b.block_type === DocxBlockType.Heading1)
          .find((b) =>
            (b.heading1?.elements.map((e) => e.text_run?.content ?? '').join('') ?? '').includes(
              'immutable operator timestamp entry',
            ),
          );
        expect(untouchedAuditL1?.heading1?.style?.folded).toBe(true);

        const gate1Round2Controller = activeRuntime.gate.getActiveApprovalSession(
          'legacy-export',
          'task-a-bom',
          'gate_1',
        )!;
        const aliceRound2CardId = gate1Round2Controller
          .getDispatchedCards()
          .get('ou_maint_a')!.cardId;
        const gate1Round2SessionId = extractApprovalSessionIdFromCard(
          globalBot.feishu.cards.get(aliceRound2CardId),
        );

        const untickedApprove = await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: gate1Round2SessionId,
              projectId: 'legacy-export',
              taskSlug: 'task-a-bom',
              gate: 'gate_1',
              revisionRound: 2,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        expect(untickedApprove?.toast?.type).toBe('warning');
        expect(store.readTaskState('legacy-export', 'task-a-bom').stage).toBe('plan_review');

        for (const decisionId of store.readTaskState('legacy-export', 'task-a-bom')
          .flaggedDecisions) {
          await invokeGatewayCardAction(gateway1, 'legacy-export', {
            operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
            action: {
              checked: true,
              value: {
                approvalSessionId: gate1Round2SessionId,
                projectId: 'legacy-export',
                taskSlug: 'task-a-bom',
                gate: 'gate_1',
                revisionRound: 2,
                action: APPROVAL_CARD_ACTIONS.TOGGLE_CHECKER,
                decisionId,
              },
            },
          });
        }

        const tickedApprove = await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: gate1Round2SessionId,
              projectId: 'legacy-export',
              taskSlug: 'task-a-bom',
              gate: 'gate_1',
              revisionRound: 2,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        expect(tickedApprove?.toast?.type).toBe('success');

        const bobRound2CardId = gate1Round2Controller
          .getDispatchedCards()
          .get('ou_maint_b')!.cardId;
        expect(JSON.stringify(globalBot.feishu.cards.get(bobRound2CardId))).toContain(
          'Handled by Maintainer Alice: Approved',
        );

        // =====================================================================
        // 4. MID-FLIGHT CASUAL Q&A, SILENT HEARTBEATS & BOT-STEERED LIVE SPEC
        //    REVISION (ZERO CODE WORKTREE ROLLBACK), THEN MUST-FIX AUTO-REWORK
        // =====================================================================
        await taskAFirstCoderStarted;
        expect(activeRuntime.gate.isExecutionRunning('legacy-export', 'task-a-bom')).toBe(true);
        const runningTaskA = store.readTaskState('legacy-export', 'task-a-bom');
        const firstCodeWorktreePath = runningTaskA.codeWorktreePath!;
        expect(firstCodeWorktreePath).toBeTruthy();
        expect(runningTaskA.gate1ApprovedSpecCommitSha).toMatch(/^[0-9a-f]{40}$/);

        const progressControllerA = activeRuntime.gate.getProgressCard(
          'legacy-export',
          'task-a-bom',
        )!;
        const progressCardIdA = progressControllerA.getCardId()!;
        const updatesBeforeHeartbeat =
          globalBot.feishu.cardUpdateCounts.get(progressCardIdA) ?? 0;
        const threadRepliesBeforeHeartbeat = globalBot.feishu.threadReplies.length;
        await waitForCondition(
          () =>
            (globalBot.feishu.cardUpdateCounts.get(progressCardIdA) ?? 0) >
            updatesBeforeHeartbeat,
        );
        expect(globalBot.feishu.threadReplies.length).toBe(threadRepliesBeforeHeartbeat);

        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Coder harness is actively running step 1.1 inside the isolated Code worktree.',
          ),
        ]);
        await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_qa_midflight',
            messageId: 'om_qa_midflight',
            chatId: 'oc_export_group',
            senderId: 'ou_member_2',
            threadId: runningTaskA.threadId,
            rootId: 'om_task_a_root',
            text: 'Which step is running right now?',
          }),
        );
        expect(activeRuntime.gate.isExecutionRunning('legacy-export', 'task-a-bom')).toBe(true);

        const unauthAbandon = await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_member_2', name: 'Dev Two' },
          action: {
            value: {
              projectId: 'legacy-export',
              taskSlug: 'task-a-bom',
              action: PROGRESS_CARD_ACTIONS.ABANDON_AND_CLOSE,
            },
          },
        });
        expect(unauthAbandon?.toast?.type).toBe('error');
        expect(activeRuntime.gate.isExecutionRunning('legacy-export', 'task-a-bom')).toBe(true);

        const taskAAuditSpecPath = path.join(
          runningTaskA.specWorktreePath!,
          'changes',
          'task-a-bom',
          'specs',
          'audit',
          'log.md',
        );
        const currentAuditSpec = await fs.readFile(taskAAuditSpecPath, 'utf8');
        fauxOrch.setResponses([
          fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: taskAAuditSpecPath,
                content: `${currentAuditSpec.trimEnd()}\n- Exported row count SHALL be recorded alongside the immutable operator timestamp entry.\n`,
              }),
              fauxToolCall('steer_subagent', {
                guidance:
                  'Record exported row count per updated changes/task-a-bom/specs/audit/log.md.',
              }),
            ],
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage(
            'Updated changes/task-a-bom/specs/audit/log.md and steered active Coder in-place.',
          ),
        ]);
        await gateway1.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_steer_midflight',
            messageId: 'om_steer_midflight',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            threadId: runningTaskA.threadId,
            rootId: 'om_task_a_root',
            text: 'Also record the exported row count in audit/log.md.',
          }),
        );
        expect(activeRuntime.gate.isExecutionRunning('legacy-export', 'task-a-bom')).toBe(true);

        releaseTaskAFirstCoderResolve();
        await activeRuntime.gate.whenIdle();

        expect(coderRoundBySlug.get('task-a-bom')).toBe(3);
        expect(reviewerRoundBySlug.get('task-a-bom')).toBe(2);
        const taskACliSessions = recordedBashRequests
          .filter((r) => r.changeSlug === 'task-a-bom' && r.env?.SPECOVO_CLI_SESSION_ID)
          .map((r) => r.env!.SPECOVO_CLI_SESSION_ID!);
        expect(new Set(taskACliSessions).size).toBe(taskACliSessions.length);

        const taskAAtGate2 = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskAAtGate2.stage).toBe('outcome_review');
        expect(taskAAtGate2.codeWorktreePath).toBe(firstCodeWorktreePath);
        expect(taskAAtGate2.riskTier).toBe('yellow');
        const taskAGate2DocPlain = globalBot.feishu.extractDocPlainText(taskAAtGate2.gate2DocToken!);
        expect(taskAGate2DocPlain).toContain('Spec Delta Since Gate 1');
        expect(taskAGate2DocPlain).toContain('changes/task-a-bom/specs/audit/log.md');

        // =====================================================================
        // 5. CONCURRENT TWO-TASK SPEC-FIRST SERIALIZED MERGE & NATURAL-LANGUAGE
        //    TASK CODER/REVIEWER OVERRIDE PERSISTENCE
        // =====================================================================
        const overlapNotice = await activeRuntime.worktreeManager.scanSiblingCapabilityOverlaps(
          store.readProjectConfig('legacy-export'),
          'task-b-quoting',
          ['export/csv.md'],
        );
        expect(overlapNotice.some((o) => o.siblingSlug === 'task-a-bom')).toBe(true);

        const taskB = await activeRuntime.gate.startTaskIntake({
          projectId: 'legacy-export',
          slug: 'task-b-quoting',
          threadId: 'omt_task_b',
          rootMessageId: 'om_task_b_root',
          requesterId: 'ou_member_2',
          requesterName: 'Dev Two',
          title: 'Quote CSV Cells with CRLF',
          plannedCapabilities: ['export/quoting.md'],
        });

        // Persist user natural-language `coder` (`pi / openai-codex/gpt-5 / high`) & `reviewer` (`codex`) override on Task B!
        store.updateTaskState('legacy-export', 'task-b-quoting', (cur) => ({
          ...cur,
          coder: { harness: 'pi', model: 'openai-codex/gpt-5', thinkingLevel: 'high' },
          reviewer: { harness: 'codex' },
        }));

        await writeChangeFilesInWorktree({
          specWorktreePath: taskB.specWorktreePath!,
          slug: 'task-b-quoting',
          proposalMd: [
            '# Change Proposal: Quote CSV Cells with CRLF',
            '',
            '## Why',
            'Wrap every CSV cell in RFC 4180 double quotes.',
            '',
            '## Affected Capabilities',
            '- `export/quoting.md` (new)',
            '',
            '## Out of Scope',
            '- Custom delimiter characters',
            '',
          ].join('\n'),
          tasksMd: '- [ ] 1.1 Quote CSV cells with CRLF\n',
          deltaSpecs: {
            'export/quoting.md': [
              '# CSV Cell Quoting',
              '',
              '## Purpose & Scope',
              'Owns RFC 4180 cell quoting.',
              '',
              '## Requirements & Scenarios',
              '',
              '### Double-Quoted Cells',
              'Every cell SHALL be wrapped in double quotes with CRLF row endings.',
              '',
            ].join('\n'),
          },
        });

        const gate1B = await activeRuntime.gate.submitGate1ForReview(
          'legacy-export',
          'task-b-quoting',
        );
        expect(gate1B.riskTier).toBe('green');
        await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_a', name: 'Maintainer Alice' },
          action: {
            value: {
              approvalSessionId: gate1B.approvalSessionId,
              projectId: 'legacy-export',
              taskSlug: 'task-b-quoting',
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        await activeRuntime.gate.whenIdle();
        expect(store.readTaskState('legacy-export', 'task-b-quoting').stage).toBe('outcome_review');

        // Verify Task B's natural-language `pi` coder override reached the execution harness (`SPECOVO_CLI_HARNESS=pi`)!
        const taskBCoderRequests = recordedBashRequests.filter(
          (r) =>
            r.changeSlug === 'task-b-quoting' &&
            r.command.includes('Execute spec-apply for approved change'),
        );
        expect(taskBCoderRequests.length).toBeGreaterThanOrEqual(1);
        expect(taskBCoderRequests[0]?.env?.SPECOVO_CLI_HARNESS).toBe('pi');
        expect(taskBCoderRequests[0]?.command).toContain("'pi' '--model' 'openai-codex/gpt-5'");

        await syncEngine1.reconcileAll();
        const exportBase = provisioner.getProjectBinding('legacy-export')!;
        const flowRows1 = await bitableApi.listRecords(
          exportBase.appToken,
          exportBase.changesFlowTableId,
        );
        const taskAFlowRow = flowRows1.find(
          (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === 'task-a-bom',
        )!;
        const taskBFlowRowInitial = flowRows1.find(
          (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === 'task-b-quoting',
        )!;
        // Task B's natural-language override is mirrored cleanly into `Changes Flow Table`!
        expect(taskBFlowRowInitial.fields[CHANGES_FLOW_FIELDS.coder]).toBe(
          'pi / openai-codex/gpt-5 / high',
        );

        // Regular Member (`ou_member_2`) attempting Bitable approval is rejected, reverted, and DM-notified!
        const dmsBeforeBitableGuards = globalBot.feishu.dmMessages.length;
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskAFlowRow.recordId,
          fields: {
            [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
            [CHANGES_FLOW_FIELDS.approvalRemark]: 'Member trying to self-approve',
          },
        });
        await gateway1.getConnection('legacy-export')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_bitable_member_try',
              event_type: 'drive.file.bitable_record_changed_v1',
            },
            event: {
              event_id: 'evt_bitable_member_try',
              file_type: 'bitable',
              file_token: exportBase.appToken,
              table_id: exportBase.changesFlowTableId,
              operator_id: { open_id: 'ou_member_2' },
              action_list: [{ record_id: taskAFlowRow.recordId, action: 'record_edited' }],
            },
          },
          { needCheck: false },
        );
        expect(store.readTaskState('legacy-export', 'task-a-bom').stage).toBe('outcome_review');
        expect(
          globalBot.feishu.dmMessages
            .slice(dmsBeforeBitableGuards)
            .some((dm) => dm.receiveId === 'ou_member_2' && (dm.text ?? '').includes('Unauthorized')),
        ).toBe(true);

        // Maintainer Alice attempts Bitable `Approve` on `🟡` Task A with empty remark -> blocked!
        const dmsBeforeEmptyRemark = globalBot.feishu.dmMessages.length;
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskAFlowRow.recordId,
          fields: {
            [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
            [CHANGES_FLOW_FIELDS.approvalRemark]: '   ',
          },
        });
        await gateway1.getConnection('legacy-export')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_bitable_empty_remark',
              event_type: 'drive.file.bitable_record_changed_v1',
            },
            event: {
              event_id: 'evt_bitable_empty_remark',
              file_type: 'bitable',
              file_token: exportBase.appToken,
              table_id: exportBase.changesFlowTableId,
              operator_id: { open_id: 'ou_maint_a' },
              action_list: [{ record_id: taskAFlowRow.recordId, action: 'record_edited' }],
            },
          },
          { needCheck: false },
        );
        expect(store.readTaskState('legacy-export', 'task-a-bom').stage).toBe('outcome_review');
        expect(
          globalBot.feishu.dmMessages
            .slice(dmsBeforeEmptyRemark)
            .some(
              (dm) =>
                dm.receiveId === 'ou_maint_a' &&
                (dm.text ?? '').includes('Unconfirmed checklist items:'),
            ),
        ).toBe(true);

        // Maintainer Alice supplies explicit confirmation remark -> approves Gate 2 on Task A!
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskAFlowRow.recordId,
          fields: {
            [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
            [CHANGES_FLOW_FIELDS.approvalRemark]: 'Confirmed RangeError on >10,000 rows',
          },
        });
        await gateway1.getConnection('legacy-export')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_bitable_approve_task_a',
              event_type: 'drive.file.bitable_record_changed_v1',
            },
            event: {
              event_id: 'evt_bitable_approve_task_a',
              file_type: 'bitable',
              file_token: exportBase.appToken,
              table_id: exportBase.changesFlowTableId,
              operator_id: { open_id: 'ou_maint_a' },
              action_list: [{ record_id: taskAFlowRow.recordId, action: 'record_edited' }],
            },
          },
          { needCheck: false },
        );
        await activeRuntime.gate.whenIdle();

        const mergedTaskA = store.readTaskState('legacy-export', 'task-a-bom');
        expect(mergedTaskA.stage).toBe('merged');
        expect(mergedTaskA.specCommitSha).toBeTruthy();
        expect(mergedTaskA.codeCommitSha).toBeTruthy();
        const archivedCardAJson = JSON.stringify(globalBot.feishu.cards.get(progressCardIdA));
        expect(archivedCardAJson).toContain('Merged');
        expect(archivedCardAJson).not.toContain('Revert');

        // Approve Gate 2 on concurrent Task B -> Spec-first sync + Coder & fresh Reviewer reconciliation!
        const gate2BController = activeRuntime.gate.getActiveApprovalSession(
          'legacy-export',
          'task-b-quoting',
          'gate_2',
        )!;
        const bobGate2BCardId = gate2BController.getDispatchedCards().get('ou_maint_b')!.cardId;
        const gate2BSessionId = extractApprovalSessionIdFromCard(
          globalBot.feishu.cards.get(bobGate2BCardId),
        );
        await invokeGatewayCardAction(gateway1, 'legacy-export', {
          operator: { open_id: 'ou_maint_b', name: 'Maintainer Bob' },
          action: {
            value: {
              approvalSessionId: gate2BSessionId,
              projectId: 'legacy-export',
              taskSlug: 'task-b-quoting',
              gate: 'gate_2',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        await activeRuntime.gate.whenIdle();

        expect(reconciliationCoderRan).toBe(true);
        expect(reconciliationReviewerRan).toBe(true);

        const mergedTaskB = store.readTaskState('legacy-export', 'task-b-quoting');
        expect(mergedTaskB.stage).toBe('merged');
        expect(mergedTaskB.specCommitSha).toBeTruthy();
        expect(mergedTaskB.codeCommitSha).toBeTruthy();
        expect(await getRefSha(exportRepoPath, 'refs/heads/release')).toBe(
          mergedTaskB.codeCommitSha,
        );

        const reconciledExportTs = await fs.readFile(
          path.join(exportRepoPath, 'src', 'export.ts'),
          'utf8',
        );
        expect(reconciledExportTs).toContain('UTF8_BOM');
        expect(reconciledExportTs).toContain('MAX_BATCH_ROWS = 10_000');
        expect(reconciledExportTs).toContain('map((c) => `"${c}"`)');
        expect(reconciledExportTs).not.toContain('<<<<<<<');

        // =====================================================================
        // 6. SYMMETRIC 4-ROW BITABLE <-> .JSONC SYNC & PAIRED GIT REVERT
        // =====================================================================
        const globalBase = syncEngine1.provisioner.getGlobalBinding()!;
        expect(globalBase).toBeTruthy();
        const globalTables = await bitableApi.listTables(globalBase.appToken);
        expect(globalTables).toHaveLength(1);
        // `globalConfigBaseToken` persisted in `feishu.jsonc` (NOT `config.jsonc`)!
        expect(store.readFeishuConfig().globalConfigBaseToken).toBe(globalBase.appToken);

        // Bot DM `/config` shortcut is allowed for `globalAdmins` and denied for non-admins!
        await gateway1.router.handleIncomingEvent({
          event_id: 'evt_dm_nonadmin',
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_maint_a' } },
          message: {
            message_id: 'om_dm_1',
            chat_id: 'oc_p2p_maint_a',
            chat_type: 'p2p',
            message_type: 'text',
            create_time: String(Date.now()),
            content: JSON.stringify({ text: '/config' }),
          },
        });
        await gateway1.router.handleIncomingEvent({
          event_id: 'evt_dm_admin',
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_global_admin' } },
          message: {
            message_id: 'om_dm_2',
            chat_id: 'oc_p2p_admin',
            chat_type: 'p2p',
            message_type: 'text',
            create_time: String(Date.now()),
            content: JSON.stringify({ text: '/config' }),
          },
        });

        // 6A. Symmetric 4 pinned rows (`orchestrator`, `subagent`, `coder`, `reviewer`) in `SpecOvO Global Config`:
        const globalRows = await bitableApi.listRecords(
          globalBase.appToken,
          globalBase.globalConfigTableId,
        );
        expect(globalRows.map((r) => r.fields[ROLE_CONFIG_FIELDS.role])).toEqual([
          'orchestrator',
          'subagent',
          'coder',
          'reviewer',
        ]);

        // Attempting to rename any pinned role row (`subagent`) is rejected and restored!
        const subagentRow = globalRows[1]!;
        bitableApi.simulateUserUiEdit({
          appToken: globalBase.appToken,
          tableId: globalBase.globalConfigTableId,
          recordId: subagentRow.recordId,
          fields: {
            [ROLE_CONFIG_FIELDS.role]: 'renamed-subagent',
          },
        });
        const pinnedGuardRes = await syncEngine1.handleInboundEvent({
          action: 'record_edited',
          appToken: globalBase.appToken,
          tableId: globalBase.globalConfigTableId,
          recordId: subagentRow.recordId,
          operatorId: 'ou_global_admin',
          fields: {
            [ROLE_CONFIG_FIELDS.role]: 'renamed-subagent',
          },
        });
        expect(pinnedGuardRes.status).toBe('rejected_pinned_row');
        const restoredGlobalRows = await bitableApi.listRecords(
          globalBase.appToken,
          globalBase.globalConfigTableId,
        );
        expect(restoredGlobalRows.map((r) => r.fields[ROLE_CONFIG_FIELDS.role])).toEqual([
          'orchestrator',
          'subagent',
          'coder',
          'reviewer',
        ]);

        // 6B. Maintainer sets a per-project `coder` override (`pi` / `openai-codex/gpt-5`) in `Project Config Table`!
        const exportProjRows = await bitableApi.listRecords(
          exportBase.appToken,
          exportBase.projectConfigTableId,
        );
        expect(exportProjRows.map((r) => r.fields[ROLE_CONFIG_FIELDS.role])).toEqual([
          'orchestrator',
          'subagent',
          'coder',
          'reviewer',
        ]);
        const exportCoderRow = exportProjRows.find(
          (r) => r.fields[ROLE_CONFIG_FIELDS.role] === 'coder',
        )!;
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.projectConfigTableId,
          recordId: exportCoderRow.recordId,
          fields: {
            [ROLE_CONFIG_FIELDS.providerOrHarness]: 'pi',
            [ROLE_CONFIG_FIELDS.model]: 'openai-codex/gpt-5',
            [ROLE_CONFIG_FIELDS.thinkingLevel]: 'high',
          },
        });
        const projEditRes = await syncEngine1.handleInboundEvent({
          action: 'record_edited',
          appToken: exportBase.appToken,
          tableId: exportBase.projectConfigTableId,
          recordId: exportCoderRow.recordId,
          operatorId: 'ou_maint_a',
          fields: {
            [ROLE_CONFIG_FIELDS.role]: 'coder',
            [ROLE_CONFIG_FIELDS.providerOrHarness]: 'pi',
            [ROLE_CONFIG_FIELDS.model]: 'openai-codex/gpt-5',
            [ROLE_CONFIG_FIELDS.thinkingLevel]: 'high',
          },
        });
        expect(projEditRes.status).toBe('applied');
        expect(store.readProjectOverrideConfig('legacy-export')?.development?.coder).toEqual({
          harness: 'pi',
          model: 'openai-codex/gpt-5',
          thinkingLevel: 'high',
        });

        // 6C. Direct local edit to `projects/legacy-export/config.jsonc` (with comments) -> `fs.watch` pushes once & suppresses echo loop!
        const echoEvents: InboundEventResult[] = [];
        bitableApi.setOutboundWebhookEchoSimulator(async (echo) => {
          const res = await syncEngine1.handleInboundEvent({
            action: 'record_edited',
            appToken: echo.appToken,
            tableId: echo.tableId,
            recordId: echo.recordId,
            operatorId: 'ou_maint_a',
            fields: echo.fields,
            revision: echo.revision,
          });
          echoEvents.push(res);
        });

        const exportOverridePath = store.paths.projectOverrideConfigPath('legacy-export');
        const editedOverrideJsonc = [
          '// Local operator override referencing https://open.feishu.cn/*keep-inside-string*/',
          '{',
          '  "$schema": "../../schemas/config.schema.json",',
          '  "development": {',
          '    "coder": { "harness": "claude", "model": "claude-opus-4-6" },',
          '    "reviewer": { "harness": "agy" }',
          '  }',
          '}',
          '',
        ].join('\n');
        await fs.writeFile(exportOverridePath, editedOverrideJsonc, 'utf8');

        await waitForCondition(async () => {
          const rows = await bitableApi.listRecords(
            exportBase.appToken,
            exportBase.projectConfigTableId,
          );
          const reviewerRow = rows.find((r) => r.fields[ROLE_CONFIG_FIELDS.role] === 'reviewer');
          return reviewerRow?.fields[ROLE_CONFIG_FIELDS.providerOrHarness] === 'agy';
        });
        expect(echoEvents.length).toBeGreaterThanOrEqual(1);
        expect(echoEvents.every((e) => e.status === 'suppressed_echo')).toBe(true);
        bitableApi.setOutboundWebhookEchoSimulator(undefined);

        // 6D. Maintainer-only paired `git revert` from `Changes Flow Table` reverts Task B cleanly while preserving Task A!
        await syncEngine1.syncTaskOutbound('legacy-export', 'task-b-quoting');
        const flowRowsAfterMerge = await bitableApi.listRecords(
          exportBase.appToken,
          exportBase.changesFlowTableId,
        );
        const taskBFlowRow = flowRowsAfterMerge.find(
          (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === 'task-b-quoting',
        )!;

        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskBFlowRow.recordId,
          fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: 'Revert' },
        });
        const unauthRevert = await syncEngine1.handleInboundEvent({
          action: 'record_edited',
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskBFlowRow.recordId,
          operatorId: 'ou_member_1',
          fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: 'Revert' },
        });
        expect(unauthRevert.status).toBe('rejected_permission');

        const dmsBeforeRevert = globalBot.feishu.dmMessages.length;
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskBFlowRow.recordId,
          fields: { [CHANGES_FLOW_FIELDS.oneClickRevert]: 'Revert' },
        });
        await gateway1.getConnection('legacy-export')!.eventDispatcher.invoke(
          {
            schema: '2.0',
            header: {
              event_id: 'evt_bitable_revert_task_b',
              event_type: 'drive.file.bitable_record_changed_v1',
            },
            event: {
              event_id: 'evt_bitable_revert_task_b',
              file_type: 'bitable',
              file_token: exportBase.appToken,
              table_id: exportBase.changesFlowTableId,
              operator_id: { open_id: 'ou_maint_a' },
              action_list: [{ record_id: taskBFlowRow.recordId, action: 'record_edited' }],
            },
          },
          { needCheck: false },
        );
        expect(
          globalBot.feishu.dmMessages
            .slice(dmsBeforeRevert)
            .some((dm) => dm.receiveId === 'ou_maint_a' && (dm.text ?? '').includes('Revert')),
        ).toBe(true);

        const revertedTaskB = store.readTaskState('legacy-export', 'task-b-quoting');
        expect(revertedTaskB.stage).toBe('reverted');
        expect(revertedTaskB.revertSpecCommitSha).toBeTruthy();
        expect(revertedTaskB.revertCodeCommitSha).toBeTruthy();

        const codeAfterRevertB = await fs.readFile(
          path.join(exportRepoPath, 'src', 'export.ts'),
          'utf8',
        );
        expect(codeAfterRevertB).toContain('UTF8_BOM');
        expect(codeAfterRevertB).not.toContain('map((c) => `"${c}"`)');

        const specRepoExportPath = activeRuntime.worktreeManager.getSpecRepoPath('legacy-export');
        await expect(
          fs.access(path.join(specRepoExportPath, 'specs', 'export', 'quoting.md')),
        ).rejects.toThrow();

        // =====================================================================
        // 7. SPECOVO DOCTOR / STATUS (INCLUDING BUILT BIN.JS) & DAEMON RESTART
        // =====================================================================
        holdRestartTask = true;
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Captured percentage rollout rule requirement for `greenfield-flags`.',
          ),
        ]);
        await gateway1.router.handleIncomingEvent(
          buildGroupMentionEvent({
            eventId: 'evt_flags_feature_1',
            messageId: 'om_flags_feature_root',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_member',
            botOpenId: GLOBAL_BOT_OPEN_ID,
            text: 'add rollout rule',
          }),
        );

        const rolloutTask = store.readTaskState('greenfield-flags', 'add-rollout-rule');
        await writeChangeFilesInWorktree({
          specWorktreePath: rolloutTask.specWorktreePath!,
          slug: 'add-rollout-rule',
          proposalMd: [
            '# Change Proposal: Add Percentage Rollout Rule',
            '',
            '## Why',
            'Support deterministic percentage bucket evaluation.',
            '',
            '## Affected Capabilities',
            '- `flags/rollout.md` (new)',
            '',
            '## Out of Scope',
            '- Remote streaming push',
            '',
          ].join('\n'),
          tasksMd: '- [ ] 1.1 Implement percentage rollout evaluator\n',
          deltaSpecs: {
            'flags/rollout.md': [
              '# Percentage Rollout',
              '',
              '## Purpose & Scope',
              'Evaluates deterministic percentage cohorts.',
              '',
              '## Requirements & Scenarios',
              '',
              '### Deterministic Cohort Hash',
              'Rollout evaluation MUST return identical boolean results for the same subject key.',
              '',
            ].join('\n'),
          },
        });

        const rolloutG1 = await activeRuntime.gate.submitGate1ForReview(
          'greenfield-flags',
          'add-rollout-rule',
        );
        await invokeGatewayCardAction(gateway1, 'greenfield-flags', {
          operator: { open_id: 'ou_flags_owner', name: 'Flags Owner' },
          action: {
            value: {
              approvalSessionId: rolloutG1.approvalSessionId,
              projectId: 'greenfield-flags',
              taskSlug: 'add-rollout-rule',
              gate: 'gate_1',
              revisionRound: 1,
              action: APPROVAL_CARD_ACTIONS.APPROVE,
            },
          },
        });
        await restartTaskCoderStarted;
        expect(store.readTaskState('greenfield-flags', 'add-rollout-rule').stage).toBe('coding');

        // 7A. Verify `specovo doctor` and `specovo status` (both programmatic & real built `dist/cli/bin.js`)!
        const doctorOut = new MemoryStream();
        const doctorExit = await runSpecovoCli(
          ['doctor', '--home', specovoHome, '--json', '--allow-node24'],
          {
            env,
            probe: new FakeHostProbe({ nodeVersion: process.versions.node }),
            stdout: doctorOut,
            stderr: new MemoryStream(),
          },
        );
        expect(doctorExit).toBe(0);
        const doctorJson = JSON.parse(doctorOut.text) as Awaited<ReturnType<typeof runDoctor>>;
        expect(doctorJson.ok).toBe(true);
        expect(doctorOut.text).not.toContain('global-feishu-bot-secret-in-dotenv-only');
        expect(doctorOut.text).not.toContain('faux-orch-key-in-dotenv-only');

        const statusSnapshot = collectStatus({ homeDir: specovoHome, env });
        expect(statusSnapshot.daemon.state).toBe('running');
        expect(statusSnapshot.feishuBot.configured).toBe(true);
        expect(statusSnapshot.projects.map((p) => p.id)).toEqual([
          'billing-svc',
          'greenfield-flags',
          'legacy-export',
        ]);
        const exportStatus = statusSnapshot.projects.find((p) => p.id === 'legacy-export')!;
        expect(exportStatus.defaults?.coder).toBe('claude/claude-opus-4-6');
        expect(exportStatus.defaults?.reviewer).toBe('agy');

        const builtBinPath = path.resolve(process.cwd(), 'dist', 'cli', 'bin.js');
        const binStatusResult = await execFileAsync(
          process.execPath,
          [builtBinPath, 'status', '--home', specovoHome, '--json'],
          { env },
        );
        const binStatusJson = JSON.parse(binStatusResult.stdout) as {
          daemon: { state: string };
          projects: Array<{ id: string; initialized: boolean }>;
        };
        expect(binStatusJson.daemon.state).toBe('running');
        expect(binStatusJson.projects).toEqual([
          expect.objectContaining({ id: 'billing-svc', initialized: false }),
          expect.objectContaining({ id: 'greenfield-flags', initialized: true }),
          expect.objectContaining({ id: 'legacy-export', initialized: true }),
        ]);

        // Verify zero SpecOvO metadata pollution inside all 3 Target Code Repositories!
        for (const repoDir of [flagsRepoPath, exportRepoPath, billingRepoPath]) {
          const entries = await fs.readdir(repoDir);
          expect(entries).not.toContain('.specovo');
          expect(entries).not.toContain('spec');
          expect(entries).not.toContain('project.jsonc');
          expect(entries).not.toContain('config.jsonc');
          expect(entries).not.toContain('.env');
        }
      } finally {
        signals1.emit('SIGTERM', 'SIGTERM');
        const stopSummary1 = await daemon1.waitUntilStopped();
        expect(stopSummary1.errors).toEqual([]);
        expect(globalBot.wsClient.closed).toBe(1);
      }

      // 7C. Restart second `SpecovoDaemon` -> recovers `pi-durable` thread session & active progress-card heartbeat!
      holdRestartTask = false;
      const signals2 = new EventEmitter() as EventEmitter & SignalTarget;
      let recoveredRuntime!: SpecovoWorkflowRuntime;

      const daemon2 = new SpecovoDaemon({
        homeDir: specovoHome,
        env,
        logger: new SilentDaemonLogger(),
        signals: signals2,
        allowNode24: true,
        gatewayOverrides: {
          syncRolesOnStart: false,
          createSdkClient: () => globalBot.feishu.client,
          createWsClient: () => globalBot.wsClient,
          createEventDispatcher: () =>
            new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.error }),
        },
        bitable: {
          createApi: () => bitableApi,
          debounceMs: 25,
        },
        workflow: {
          models,
          auditorModel,
          provisioner,
          bashExecutor,
          orchestrateLifecycleViaBot: false,
          legacyBootstrapSkill,
          resolveMemberName,
          progressHeartbeatIntervalMs: 40,
          onRuntimeCreated: (rt) => {
            recoveredRuntime = rt;
          },
        },
      });

      await daemon2.start();
      try {
        expect(daemon2.getRecoveredSessions()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              projectId: 'greenfield-flags',
              slug: 'add-rollout-rule',
              outcome: 'resumed',
            }),
          ]),
        );
        expect(daemon2.getRecoveredHeartbeats()).toEqual([
          {
            projectId: 'greenfield-flags',
            slug: 'add-rollout-rule',
            outcome: 'resumed',
          },
        ]);

        let seenRestartHistory = '';
        fauxOrch.setResponses([
          (ctx) => {
            seenRestartHistory = JSON.stringify(ctx.messages);
            return fauxAssistantMessage(
              'Resumed percentage rollout thread cleanly after daemon restart.',
            );
          },
        ]);

        const persistedRollout = store.readTaskState('greenfield-flags', 'add-rollout-rule');
        const gateway2 = daemon2.getGateway() as unknown as MultiProjectFeishuGateway;
        await gateway2.router.handleIncomingEvent(
          buildGroupPlainEvent({
            eventId: 'evt_after_restart_1',
            messageId: 'om_after_restart_1',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_owner',
            threadId: persistedRollout.threadId,
            rootId: 'om_flags_feature_root',
            text: 'Confirming session state after daemon restart.',
          }),
        );

        expect(seenRestartHistory).toContain('add rollout rule');
        expect(
          recoveredRuntime.orchestrator.isThreadActiveInMemory(
            'greenfield-flags',
            persistedRollout.threadId,
          ),
        ).toBe(true);
      } finally {
        signals2.emit('SIGINT', 'SIGINT');
        const stopSummary2 = await daemon2.waitUntilStopped();
        expect(stopSummary2.errors).toEqual([]);
      }
    },
    30_000,
  );
});

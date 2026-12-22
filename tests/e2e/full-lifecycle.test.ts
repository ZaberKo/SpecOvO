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
  branchExists,
  getRefSha,
  hasAnyCommits,
  isGitRepository,
  runGit,
} from '../../src/execution/index.js';
import {
  BitableProvisioner,
  CHANGES_FLOW_FIELDS,
  GLOBAL_AGENT_FIELDS,
  INHERIT_PROJECT_DEFAULT_OPTION,
  InMemoryBitableApiClient,
  PROJECT_CONFIG_FIELDS,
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
import { SpecovoStore, createDefaultGlobalConfig } from '../../src/storage/index.js';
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

interface ProjectBotHarness {
  readonly projectId: string;
  readonly botOpenId: string;
  readonly chatId: string;
  readonly feishu: FakeFeishuEnvironment;
  readonly wsClient: FeishuWsClientLike & { started: number; closed: number };
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
}

function createProjectBotHarness(params: {
  projectId: string;
  botOpenId: string;
  chatId: string;
  ownerId: string;
  managers: string[];
  members: Array<{ member_id: string; name: string }>;
}): ProjectBotHarness {
  const feishu = createFakeFeishuEnvironment();
  const baseRequest = feishu.client.request.bind(feishu.client);

  const harness: ProjectBotHarness = {
    projectId: params.projectId,
    botOpenId: params.botOpenId,
    chatId: params.chatId,
    feishu,
    ownerId: params.ownerId,
    managers: [...params.managers],
    members: [...params.members],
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

  // Augment FakeFeishuEnvironment client with bot info and chat role endpoints used by MultiProjectFeishuGateway.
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
    get: async () => ({
      code: 0,
      data: {
        owner_id: harness.ownerId,
        user_manager_id_list: [...harness.managers],
      },
    }),
  };
  existingIm.chatMembers = {
    get: async () => ({
      code: 0,
      data: {
        items: [...harness.members],
        has_more: false,
      },
    }),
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

describe('Task 7.2: Comprehensive End-to-End Multi-Project Lifecycle Suite', () => {
  it(
    'exercises multi-project isolation, pre-init Member block, empty & legacy Maintainer onboarding, Gate-1 inline comment Round-2 folding + yellow checker lock, Coder+Reviewer Must-Fix rework + mid-flight Q&A + Bot-steered live Spec revision, concurrent Spec-first merge reconciliation, 3-tier Bitable sync + paired revert, and CLI/daemon restart recovery',
    async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-e2e-full-'));
      const specovoHome = path.join(tempRoot, 'specovo-home');
      const flagsRepoPath = path.join(tempRoot, 'repos', 'greenfield-flags');
      const exportRepoPath = path.join(tempRoot, 'repos', 'legacy-export');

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

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        SPECOVO_HOME: specovoHome,
        FEISHU_FLAGS_SECRET: 'flags-bot-secret-env-only',
        FEISHU_EXPORT_SECRET: 'export-bot-secret-env-only',
        FAUX_ORCH_API_KEY: 'faux-orch-key-env-only',
      };

      const store = new SpecovoStore({ homeDir: specovoHome, env });
      const baseGlobal = createDefaultGlobalConfig();
      store.initializeSync({
        ...baseGlobal,
        globalAdmins: ['ou_global_admin'],
        orchestrator: {
          provider: 'faux-orch',
          model: 'faux-orch-v1',
          apiKeyEnvVar: 'FAUX_ORCH_API_KEY',
          baseUrl: 'https://faux-orch.local/v1',
          maxReworkRounds: 3,
        },
        agents: {
          cc: { cli: 'claude', model: 'claude-sonnet-4-6', args: [] },
          'cc-opus': { cli: 'claude', model: 'claude-opus-4-6', args: ['--effort', 'high'] },
          codex: { cli: 'codex', model: 'gpt-5-codex', args: [] },
          agy: { cli: 'agy', model: 'gemini-2.5-pro', args: [] },
        },
      });

      // Both projects start uninitialized (`initialized: false`) with empty rosters synced on startup from Feishu.
      store.writeProjectConfig({
        id: 'greenfield-flags',
        name: 'Greenfield Feature Flags',
        repoPath: flagsRepoPath,
        baseBranch: 'develop',
        appId: 'cli_flags_app',
        appSecretEnvVar: 'FEISHU_FLAGS_SECRET',
        botOpenId: 'ou_flags_bot',
        chatId: 'oc_flags_group',
        maintainers: [],
        members: [],
        initialized: false,
        defaults: { coder: 'cc', reviewer: 'codex' },
      });

      store.writeProjectConfig({
        id: 'legacy-export',
        name: 'Legacy Export Service',
        repoPath: exportRepoPath,
        baseBranch: 'release',
        appId: 'cli_export_app',
        appSecretEnvVar: 'FEISHU_EXPORT_SECRET',
        botOpenId: 'ou_export_bot',
        chatId: 'oc_export_group',
        maintainers: [],
        members: [],
        initialized: false,
        defaults: { coder: 'cc', reviewer: 'cc' },
      });

      const flagsBot = createProjectBotHarness({
        projectId: 'greenfield-flags',
        botOpenId: 'ou_flags_bot',
        chatId: 'oc_flags_group',
        ownerId: 'ou_flags_owner',
        managers: [],
        members: [
          { member_id: 'ou_flags_owner', name: 'Flags Owner' },
          { member_id: 'ou_flags_member', name: 'Flags Member' },
          { member_id: 'ou_flags_bot', name: 'Flags Bot' },
        ],
      });

      const exportBot = createProjectBotHarness({
        projectId: 'legacy-export',
        botOpenId: 'ou_export_bot',
        chatId: 'oc_export_group',
        ownerId: 'ou_maint_a',
        managers: ['ou_maint_b'],
        members: [
          { member_id: 'ou_maint_a', name: 'Maintainer Alice' },
          { member_id: 'ou_maint_b', name: 'Maintainer Bob' },
          { member_id: 'ou_member_1', name: 'Dev One' },
          { member_id: 'ou_member_2', name: 'Dev Two' },
          { member_id: 'ou_export_bot', name: 'Export Bot' },
        ],
      });

      const botsByProject = new Map<string, ProjectBotHarness>([
        ['greenfield-flags', flagsBot],
        ['legacy-export', exportBot],
      ]);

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

      // Pluggable Legacy Spec Bootstrap Skill hook for non-empty repositories.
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

      // Configurable bash executor driving mid-flight Q&A + live steer_subagent, bounded Must-Fix rework, and Spec-first reconciliation.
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
          // Case A: Mid-flight Q&A + live `steer_subagent` Spec update on Task A's initial post-Gate-1 run.
          if (slug === 'task-a-bom' && holdFirstRunOfTaskA) {
            holdFirstRunOfTaskA = false;
            taskAFirstCoderStartedResolve();
            await releaseTaskAFirstCoder;
          }

          // Case B: Hold background CLI run on `greenfield-flags` so daemon restart recovers active coding state.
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

          // Case C: Post-advance Spec-first merge reconciliation on Task B after Task A advances `release`.
          if (req.command.includes('Post-advance Spec-first merge reconciliation')) {
            reconciliationCoderRan = true;
            // Verify Spec-first invariant: Task A's capabilities (`export/csv.md` & `audit/log.md`) are ALREADY synced into living `spec/`!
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

          // Normal / Auto-rework Coder pass.
          const round = (coderRoundBySlug.get(slug) ?? 0) + 1;
          coderRoundBySlug.set(slug, round);
          const exportTs = path.join(req.codeWorktreePath, 'src', 'export.ts');

          if (slug === 'task-a-bom') {
            // Initial + steered Coder passes omit RangeError check (triggering Reviewer Round-1 Must-Fix); auto-rework after Reviewer Round 1 fixes it!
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

          // Task A Round 1 Reviewer reports 1 blocking `Must Fix` defect -> triggers bounded auto-rework!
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

          // Task A Round 2 Reviewer reports 0 Must Fix + 1 coding-time implicit decision (graded `yellow` at Gate 2).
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
          ou_flags_owner: 'Flags Owner',
          ou_flags_member: 'Flags Member',
          ou_maint_a: 'Maintainer Alice',
          ou_maint_b: 'Maintainer Bob',
          ou_member_1: 'Dev One',
          ou_member_2: 'Dev Two',
        };
        return names[openId] ?? openId;
      };

      // Boot real `SpecovoDaemon` with `workflow` wired end-to-end!
      const daemon1 = new SpecovoDaemon({
        homeDir: specovoHome,
        env,
        store,
        logger: logger1,
        signals: signals1,
        allowNode24: true,
        gatewayOverrides: {
          syncRolesOnStart: true,
          createSdkClient: ({ projectId }) => botsByProject.get(projectId)!.feishu.client,
          createWsClient: ({ projectId }) => botsByProject.get(projectId)!.wsClient,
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
          // Intentionally omit `bitableNotifier` so `SpecovoDaemon` exercises its default Feishu DM `BitableNotifier`!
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
        // 1. MULTI-PROJECT STARTUP ROLE SYNC, ISOLATION & PRE-INIT MEMBER BLOCK
        // =====================================================================
        expect(flagsBot.wsClient.started).toBe(1);
        expect(exportBot.wsClient.started).toBe(1);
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

        // Cross-project chatId isolation: message from `oc_flags_group` sent to `legacy-export` Bot is ignored.
        const wrongChatOutcome = await gateway1.router.handleIncomingMessage(
          'legacy-export',
          buildGroupMentionEvent({
            eventId: 'evt_cross_1',
            messageId: 'om_cross_1',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_owner',
            botOpenId: 'ou_export_bot',
            text: 'Wrong group test',
          }),
        );
        expect(wrongChatOutcome.kind).toBe('ignored_unbound_chat');

        // Pre-init regular Member `@Bot` attempts on BOTH uninitialized projects are politely blocked!
        const memberBlockFlags = await gateway1.router.handleIncomingMessage(
          'greenfield-flags',
          buildGroupMentionEvent({
            eventId: 'evt_preinit_flags',
            messageId: 'om_preinit_flags',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_member',
            botOpenId: 'ou_flags_bot',
            text: 'Add percentage rollout rule',
          }),
        );
        expect(memberBlockFlags.kind).toBe('blocked_pre_init_member');

        const memberBlockExport = await gateway1.router.handleIncomingMessage(
          'legacy-export',
          buildGroupMentionEvent({
            eventId: 'evt_preinit_export',
            messageId: 'om_preinit_export',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            botOpenId: 'ou_export_bot',
            text: 'Add UTF-8 BOM prefix',
          }),
        );
        expect(memberBlockExport.kind).toBe('blocked_pre_init_member');
        expect(flagsBot.feishu.threadReplies.at(-1)?.text).toContain('Project Maintainer');
        expect(exportBot.feishu.threadReplies.at(-1)?.text).toContain('Project Maintainer');
        expect(await isGitRepository(store.paths.specRepoDir('greenfield-flags'))).toBe(false);
        expect(await isGitRepository(store.paths.specRepoDir('legacy-export'))).toBe(false);

        // =====================================================================
        // 2. MAINTAINER FIRST-TIME @BOT ONBOARDING (EMPTY REPO & LEGACY HOOK)
        // =====================================================================
        // 2A. Empty Repo (`greenfield-flags`) -> foundational `spec-grill` (1 question per turn) -> baseline merge -> `initialized: true`.
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Starting foundational Spec interview for `greenfield-flags`.\n\n❓ **Evaluation Scope**: Will feature flags evaluate strictly in-process without external database calls?',
          ),
          fauxAssistantMessage(
            'Confirmed deterministic in-process evaluation; foundational baseline Spec is converged.',
          ),
        ]);

        await gateway1.router.handleIncomingMessage(
          'greenfield-flags',
          buildGroupMentionEvent({
            eventId: 'evt_init_flags_1',
            messageId: 'om_init_flags_root',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_owner',
            botOpenId: 'ou_flags_bot',
            text: 'Initialize SpecOvO for greenfield-flags',
          }),
        );
        // In-thread follow-up reply WITHOUT `@Bot` routes automatically to the same initialization thread!
        const initFlagsThreadId =
          activeRuntime.onboarding.getActiveInitializationThreadId('greenfield-flags')!;
        expect(initFlagsThreadId).toBeTruthy();

        await gateway1.router.handleIncomingMessage(
          'greenfield-flags',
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
        expect(await hasAnyCommits(flagsRepoPath)).toBe(false); // Empty Target Code Repo untouched!

        // 2B. Legacy Repo (`legacy-export`) -> `LegacySpecBootstrapSkillHook` -> baseline merge -> `initialized: true`.
        await gateway1.router.handleIncomingMessage(
          'legacy-export',
          buildGroupMentionEvent({
            eventId: 'evt_init_export_1',
            messageId: 'om_init_export_root',
            chatId: 'oc_export_group',
            senderId: 'ou_maint_a',
            botOpenId: 'ou_export_bot',
            text: 'Bootstrap SpecOvO on our legacy export service',
          }),
        );
        expect(legacyProbedPaths).toEqual([exportRepoPath]);
        const initExportThreadId =
          activeRuntime.onboarding.getActiveInitializationThreadId('legacy-export')!;

        await gateway1.router.handleIncomingMessage(
          'legacy-export',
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
        // Isolated 2-sheet Project Control Bases with distinct tokens across projects, subscribed via `drive.file.subscribe`!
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
        // Legacy Target Code Repo remains 100% unpolluted.
        expect((await runGit(exportRepoPath, ['ls-files'])).stdout).toBe(initialExportTrackedFiles);

        // Live Feishu group admin promotion event (`im.chat.updated_v1`) through `SpecovoDaemon`:
        // Verify promoting `ou_flags_member` to `chat_managers` preserves `ou_flags_owner` AND updates Base custom roles!
        flagsBot.managers.push('ou_flags_member');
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
        expect(store.readProjectConfig('greenfield-flags').members).toEqual([]);
        const flagsPermsAfterPromo = bitableApi.inspectAppPermissions(
          flagsConfigAfterInit.controlBaseToken!,
        );
        const maintRole = flagsPermsAfterPromo.customRoles.find((r) =>
          r.roleName.toLowerCase().includes('maintainer'),
        )!;
        expect(maintRole.memberOpenIds).toEqual(
          expect.arrayContaining(['ou_flags_owner', 'ou_flags_member']),
        );
        // Demote `ou_flags_member` back to regular Member for subsequent Member feature intake checks
        flagsBot.managers = [];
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
        // Passive main-group chatter (no `@Bot`) logs to `chat-log/` without invoking Orchestrator.
        const repliesBeforeChatter = exportBot.feishu.threadReplies.length;
        const passiveOutcome = await gateway1.router.handleIncomingMessage(
          'legacy-export',
          buildGroupPlainEvent({
            eventId: 'evt_chatter_1',
            messageId: 'om_chatter_1',
            chatId: 'oc_export_group',
            senderId: 'ou_member_2',
            text: 'Excel on Windows garbles UTF-8 CSV exports unless we prepend a UTF-8 BOM!',
          }),
        );
        expect(passiveOutcome.kind).toBe('logged_main_group_chatter');
        expect(exportBot.feishu.threadReplies.length).toBe(repliesBeforeChatter);

        // Member `ou_member_1` opens Task A (`task-a-bom`) via `@Bot` and Orchestrator queries group IM history via sandboxed `bash` (`lark-cli im`)!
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

        const intakeOutcome = await gateway1.router.handleIncomingMessage(
          'legacy-export',
          buildGroupMentionEvent({
            eventId: 'evt_task_a_1',
            messageId: 'om_task_a_root',
            chatId: 'oc_export_group',
            senderId: 'ou_member_1',
            botOpenId: 'ou_export_bot',
            text: 'task-a-bom',
          }),
        );
        expect(intakeOutcome.kind).toBe('routed_to_orchestrator');
        expect(capturedSearchToolOutput).toContain('Excel on Windows garbles UTF-8 CSV exports');

        const taskAAfterIntake = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskAAfterIntake.stage).toBe('intake');
        expect(taskAAfterIntake.specWorktreePath).toBeTruthy();
        expect(taskAAfterIntake.codeWorktreePath).toBeUndefined(); // Locked before Gate 1!

        // Verify Orchestrator turn rendered as a CardKit JSON 2.0 streaming card & registered Feishu's `omt_for_om_task_a_root` thread alias!
        expect(exportBot.feishu.streamedElements.length).toBeGreaterThanOrEqual(1);
        expect(
          gateway1.router.isManagedThread('legacy-export', 'omt_for_om_task_a_root'),
        ).toBe(true);

        // In-thread follow-up WITHOUT `@Bot` AND carrying ONLY Feishu's assigned `omt_for_om_task_a_root` `thread_id` routes cleanly via registered alias!
        const aliasFollowupOutcome = await gateway1.router.handleIncomingMessage(
          'legacy-export',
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

        // Submit Gate-1 Round 1 -> independent pre-review grades `yellow` (Global Updates) & renders 3-layer folded Cloud Doc!
        const gate1Round1 = await activeRuntime.gate.submitGate1ForReview(
          'legacy-export',
          'task-a-bom',
        );
        expect(gate1Round1.round).toBe(1);
        expect(gate1Round1.riskTier).toBe('yellow');
        expect(gate1Round1.dispatchedMaintainers).toEqual(['ou_maint_a', 'ou_maint_b']);

        const round1Doc = exportBot.feishu.docs.get(gate1Round1.reviewDocId)!;
        const round1Plain = exportBot.feishu.extractDocPlainText(gate1Round1.reviewDocId);
        expect(round1Plain).toContain('Binary `.xlsx` workbook generation');
        const round1L2Headings = round1Doc.blocks.filter(
          (b) => b.block_type === DocxBlockType.Heading2,
        );
        const round1L3Headings = round1Doc.blocks.filter(
          (b) => b.block_type === DocxBlockType.Heading3,
        );
        expect(round1L2Headings.some((b) => b.heading2?.style?.folded === false)).toBe(true); // Yellow L2 expanded!
        expect(round1L2Headings.some((b) => b.heading2?.style?.folded === true)).toBe(true); // Green L2 collapsed!
        expect(round1L3Headings.every((b) => b.heading3?.style?.folded === true)).toBe(true); // All L3 verbatim collapsed!

        // Maintainer Alice adds 2 inline selection comments (`quote` + `reply_list`) touching `proposal.md`
        // and `specs/export/csv.md`, leaving `specs/audit/log.md` untouched, then taps `[ Request Changes ]`!
        exportBot.feishu.seedDocComments(gate1Round1.reviewDocId, [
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

        // Both comments replied to & marked `is_solved=true`, and Round 2 published with `Revision Delta` + untouched `audit/log.md` folded!
        expect(exportBot.feishu.solvedCommentIds.map((c) => c.commentId)).toEqual([
          'cmt_e2e_1',
          'cmt_e2e_2',
        ]);
        const taskARound2 = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskARound2.stage).toBe('plan_review');
        expect(taskARound2.revisionRound).toBe(2);

        const round2Doc = exportBot.feishu.docs.get(taskARound2.gate1DocToken!)!;
        const round2Plain = exportBot.feishu.extractDocPlainText(taskARound2.gate1DocToken!);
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

        // Round-2 `🟡` DM card: unticked `[ Approve ]` is blocked; ticking all `checker` items unlocks & locks sibling Bob's DM card!
        const gate1Round2Controller = activeRuntime.gate.getActiveApprovalSession(
          'legacy-export',
          'task-a-bom',
          'gate_1',
        )!;
        const aliceRound2CardId = gate1Round2Controller
          .getDispatchedCards()
          .get('ou_maint_a')!.cardId;
        const gate1Round2SessionId = extractApprovalSessionIdFromCard(
          exportBot.feishu.cards.get(aliceRound2CardId),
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
        expect(JSON.stringify(exportBot.feishu.cards.get(bobRound2CardId))).toContain(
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

        // Wait briefly to observe silent in-place progress-card heartbeat updates (zero chat message spam!).
        const progressControllerA = activeRuntime.gate.getProgressCard(
          'legacy-export',
          'task-a-bom',
        )!;
        const progressCardIdA = progressControllerA.getCardId()!;
        const updatesBeforeHeartbeat =
          exportBot.feishu.cardUpdateCounts.get(progressCardIdA) ?? 0;
        const threadRepliesBeforeHeartbeat = exportBot.feishu.threadReplies.length;
        await waitForCondition(
          () =>
            (exportBot.feishu.cardUpdateCounts.get(progressCardIdA) ?? 0) >
            updatesBeforeHeartbeat,
        );
        expect(exportBot.feishu.threadReplies.length).toBe(threadRepliesBeforeHeartbeat);

        // Casual in-thread question from `ou_member_2` -> answered immediately without disturbing running Subagent!
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Coder CLI is actively running step 1.1 inside the isolated Code worktree.',
          ),
        ]);
        await gateway1.router.handleIncomingMessage(
          'legacy-export',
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

        // Unrelated Member (`ou_member_2`) tries `[ Abandon & Close ]` -> denied!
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

        // Requester (`ou_member_1`) refines requirements mid-execution -> Bot updates `changes/task-a-bom/specs/audit/log.md`
        // and calls `steer_subagent` in-place WITHOUT rolling back `Code worktree` or bouncing back to Gate 1!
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
        await gateway1.router.handleIncomingMessage(
          'legacy-export',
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

        // Initial Coder pass (1) + Steered Coder pass (2) + Reviewer Round 1 (1 Must Fix)
        // + Bounded auto-rework Coder pass (3) + Reviewer Round 2 (0 Must Fix + 1 yellow implicit decision)!
        expect(coderRoundBySlug.get('task-a-bom')).toBe(3);
        expect(reviewerRoundBySlug.get('task-a-bom')).toBe(2);
        // Every Coder & Reviewer CLI run received a unique fresh session ID even though both slots use preset `cc`!
        const taskACliSessions = recordedBashRequests
          .filter((r) => r.changeSlug === 'task-a-bom' && r.env?.SPECOVO_CLI_SESSION_ID)
          .map((r) => r.env!.SPECOVO_CLI_SESSION_ID!);
        expect(new Set(taskACliSessions).size).toBe(taskACliSessions.length);

        const taskAAtGate2 = store.readTaskState('legacy-export', 'task-a-bom');
        expect(taskAAtGate2.stage).toBe('outcome_review');
        expect(taskAAtGate2.codeWorktreePath).toBe(firstCodeWorktreePath);
        expect(taskAAtGate2.riskTier).toBe('yellow'); // Implicit RangeError decision + post-Gate-1 Spec delta flagged!
        const taskAGate2DocPlain = exportBot.feishu.extractDocPlainText(taskAAtGate2.gate2DocToken!);
        expect(taskAGate2DocPlain).toContain('Spec Delta Since Gate 1');
        expect(taskAGate2DocPlain).toContain('changes/task-a-bom/specs/audit/log.md');

        // =====================================================================
        // 5. CONCURRENT TWO-TASK SPEC-FIRST SERIALIZED MERGE & RECONCILIATION
        // =====================================================================
        // Start sibling Task B (`task-b-quoting`) touching overlapping capability `export/csv.md` while Task A is in flight!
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

        // Both Task A and Task B built against the same initial `release` base commit!
        // Approve Task A Gate 2 via Bitable `Changes Flow Table`:
        // First verify Bitable `🟡` anti-rubber-stamp guard blocks empty confirmation remark!
        await syncEngine1.reconcileAll();
        const exportBase = provisioner.getProjectBinding('legacy-export')!;
        const flowRows1 = await bitableApi.listRecords(
          exportBase.appToken,
          exportBase.changesFlowTableId,
        );
        const taskAFlowRow = flowRows1.find(
          (r) => r.fields[CHANGES_FLOW_FIELDS.changeSlug] === 'task-a-bom',
        )!;

        // Regular Member (`ou_member_2`) attempting Bitable approval via live `drive.file.bitable_record_changed_v1` WebSocket event is rejected, reverted, and DM-notified!
        const dmsBeforeBitableGuards = exportBot.feishu.dmMessages.length;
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
          exportBot.feishu.dmMessages
            .slice(dmsBeforeBitableGuards)
            .some((dm) => dm.receiveId === 'ou_member_2' && (dm.text ?? '').includes('Unauthorized')),
        ).toBe(true);

        // Maintainer Alice attempts Bitable `Approve` on `🟡` Task A with empty remark over `drive.file.bitable_record_changed_v1`
        // -> blocked by anti-rubber-stamp guard & default Feishu DM `bitableNotifier` sends checklist prompt DM!
        const dmsBeforeEmptyRemark = exportBot.feishu.dmMessages.length;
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
          exportBot.feishu.dmMessages
            .slice(dmsBeforeEmptyRemark)
            .some(
              (dm) =>
                dm.receiveId === 'ou_maint_a' &&
                (dm.text ?? '').includes('Unconfirmed checklist items:'),
            ),
        ).toBe(true);

        // Maintainer Alice supplies explicit confirmation remark in Bitable over `drive.file.bitable_record_changed_v1`
        // -> approves Gate 2 on Task A & locks sibling DM cards!
        const taskAGate2Remark = 'Confirmed RangeError on >10,000 rows';
        bitableApi.simulateUserUiEdit({
          appToken: exportBase.appToken,
          tableId: exportBase.changesFlowTableId,
          recordId: taskAFlowRow.recordId,
          fields: {
            [CHANGES_FLOW_FIELDS.approvalAction]: 'Approve',
            [CHANGES_FLOW_FIELDS.approvalRemark]: taskAGate2Remark,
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
        // Archived progress card has `Merged` state and ZERO exposed `[ Revert ]` button in chat!
        const archivedCardAJson = JSON.stringify(exportBot.feishu.cards.get(progressCardIdA));
        expect(archivedCardAJson).toContain('Merged');
        expect(archivedCardAJson).not.toContain('Revert');

        // Now approve Gate 2 on concurrent Task B -> Spec-first sync + Coder & fresh Reviewer reconciliation!
        const gate2BController = activeRuntime.gate.getActiveApprovalSession(
          'legacy-export',
          'task-b-quoting',
          'gate_2',
        )!;
        const bobGate2BCardId = gate2BController.getDispatchedCards().get('ou_maint_b')!.cardId;
        const gate2BSessionId = extractApprovalSessionIdFromCard(
          exportBot.feishu.cards.get(bobGate2BCardId),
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
        // 6. 3-TIER BITABLE <-> .JSONC BIDIRECTIONAL SYNC & PAIRED GIT REVERT
        // =====================================================================
        const globalBase = syncEngine1.provisioner.getGlobalBinding()!;
        expect(globalBase).toBeTruthy();
        const globalTables = await bitableApi.listTables(globalBase.appToken);
        expect(globalTables).toHaveLength(1); // Strictly 1 sheet (`Global Agent Config`)!

        // Bot DM `/config` shortcut is allowed for `globalAdmins` and denied for non-admins!
        await gateway1.router.handleIncomingMessage('legacy-export', {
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
        await gateway1.router.handleIncomingMessage('legacy-export', {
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

        // 6A. Pinned row 1 (`orchestrator`) guard: renaming or deleting row 1 is rejected and restored!
        const globalRows = await bitableApi.listRecords(
          globalBase.appToken,
          globalBase.globalAgentConfigTableId,
        );
        const orchestratorRow = globalRows[0]!;
        expect(orchestratorRow.fields[GLOBAL_AGENT_FIELDS.presetId]).toBe('orchestrator');

        bitableApi.simulateUserUiEdit({
          appToken: globalBase.appToken,
          tableId: globalBase.globalAgentConfigTableId,
          recordId: orchestratorRow.recordId,
          fields: {
            [GLOBAL_AGENT_FIELDS.presetId]: 'renamed-orchestrator',
          },
        });
        const pinnedGuardRes = await syncEngine1.handleInboundEvent({
          action: 'record_edited',
          appToken: globalBase.appToken,
          tableId: globalBase.globalAgentConfigTableId,
          recordId: orchestratorRow.recordId,
          operatorId: 'ou_global_admin',
          fields: {
            [GLOBAL_AGENT_FIELDS.presetId]: 'renamed-orchestrator',
          },
        });
        expect(pinnedGuardRes.status).toBe('rejected_pinned_row');
        const restoredGlobalRows = await bitableApi.listRecords(
          globalBase.appToken,
          globalBase.globalAgentConfigTableId,
        );
        expect(restoredGlobalRows[0]?.fields[GLOBAL_AGENT_FIELDS.presetId]).toBe('orchestrator');

        // 6B. Adding a new CLI preset row (`cc-sonnet`) persists to `config.jsonc` and propagates dropdowns across BOTH projects!
        const newPresetRow = bitableApi.simulateUserUiCreateRow({
          appToken: globalBase.appToken,
          tableId: globalBase.globalAgentConfigTableId,
          fields: {
            [GLOBAL_AGENT_FIELDS.presetId]: 'cc-sonnet',
            [GLOBAL_AGENT_FIELDS.engineOrProvider]: 'claude',
            [GLOBAL_AGENT_FIELDS.model]: 'claude-sonnet-4-6',
            [GLOBAL_AGENT_FIELDS.parametersOrArgs]: '--effort high',
          },
        });
        const addPresetRes = await syncEngine1.handleInboundEvent({
          action: 'record_created',
          appToken: globalBase.appToken,
          tableId: globalBase.globalAgentConfigTableId,
          recordId: newPresetRow.recordId,
          operatorId: 'ou_global_admin',
          fields: newPresetRow.fields,
        });
        expect(addPresetRes.status).toBe('applied');
        expect(store.readGlobalConfig().agents['cc-sonnet']).toEqual({
          cli: 'claude',
          model: 'claude-sonnet-4-6',
          args: ['--effort', 'high'],
        });

        const flagsBase = syncEngine1.provisioner.getProjectBinding('greenfield-flags')!;
        for (const projBase of [flagsBase, exportBase]) {
          const projFields = await bitableApi.listFields(
            projBase.appToken,
            projBase.projectConfigTableId,
          );
          expect(
            projFields
              .find((f) => f.fieldName === PROJECT_CONFIG_FIELDS.defaultCoder)!
              .options!.map((o) => o.name),
          ).toContain('cc-sonnet');

          const flowFields = await bitableApi.listFields(
            projBase.appToken,
            projBase.changesFlowTableId,
          );
          expect(
            flowFields
              .find((f) => f.fieldName === CHANGES_FLOW_FIELDS.reviewer)!
              .options!.map((o) => o.name),
          ).toEqual([
            INHERIT_PROJECT_DEFAULT_OPTION,
            'cc',
            'cc-opus',
            'codex',
            'agy',
            'cc-sonnet',
          ]);
        }

        // 6C. Direct local `.jsonc` edit on disk (with comments & URL literal) -> `fs.watch` pushes once & suppresses echo loop!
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

        const exportProjPath = store.paths.projectConfigPath('legacy-export');
        const currentExportProj = store.readProjectConfig('legacy-export');
        const editedJsoncWithComments = [
          '// Local operator edit referencing https://open.feishu.cn/*keep-inside-string*/',
          '/* Block comment before payload */',
          JSON.stringify(
            {
              ...currentExportProj,
              defaults: { coder: 'cc-sonnet', reviewer: 'codex' },
            },
            null,
            2,
          ),
          '',
        ].join('\n');
        await fs.writeFile(exportProjPath, editedJsoncWithComments, 'utf8');

        await waitForCondition(async () => {
          const rows = await bitableApi.listRecords(
            exportBase.appToken,
            exportBase.projectConfigTableId,
          );
          return rows[0]?.fields[PROJECT_CONFIG_FIELDS.defaultCoder] === 'cc-sonnet';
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

        // Regular Member (`ou_member_1`) attempting one-click revert is blocked!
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

        // Maintainer Alice triggers one-click paired `git revert` over live `drive.file.bitable_record_changed_v1`
        // -> reverts both Code & Spec commits and sends completion DM via default `bitableNotifier`!
        const dmsBeforeRevert = exportBot.feishu.dmMessages.length;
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
          exportBot.feishu.dmMessages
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
        expect(codeAfterRevertB).toContain('UTF8_BOM'); // Task A preserved!
        expect(codeAfterRevertB).not.toContain('map((c) => `"${c}"`)'); // Task B reverted!

        const specRepoExportPath = activeRuntime.worktreeManager.getSpecRepoPath('legacy-export');
        await expect(
          fs.access(path.join(specRepoExportPath, 'specs', 'export', 'quoting.md')),
        ).rejects.toThrow();

        // =====================================================================
        // 7. SPECOVO DOCTOR / STATUS (INCLUDING BUILT BIN.JS) & DAEMON RESTART
        // =====================================================================
        // Open an active coding task on Project 1 (`greenfield-flags`) before restarting the daemon!
        holdRestartTask = true;
        fauxOrch.setResponses([
          fauxAssistantMessage(
            'Captured percentage rollout rule requirement for `greenfield-flags`.',
          ),
        ]);
        await gateway1.router.handleIncomingMessage(
          'greenfield-flags',
          buildGroupMentionEvent({
            eventId: 'evt_flags_feature_1',
            messageId: 'om_flags_feature_root',
            chatId: 'oc_flags_group',
            senderId: 'ou_flags_member',
            botOpenId: 'ou_flags_bot',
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
        expect(doctorOut.text).not.toContain('flags-bot-secret-env-only');
        expect(doctorOut.text).not.toContain('export-bot-secret-env-only');

        const statusSnapshot = collectStatus({ homeDir: specovoHome, env });
        expect(statusSnapshot.daemon.state).toBe('running');
        expect(statusSnapshot.projects.map((p) => p.id)).toEqual([
          'greenfield-flags',
          'legacy-export',
        ]);
        const exportStatus = statusSnapshot.projects.find((p) => p.id === 'legacy-export')!;
        expect(exportStatus.defaults?.coder).toBe('cc-sonnet');
        expect(exportStatus.defaults?.reviewer).toBe('codex');

        // Also invoke the real compiled `dist/cli/bin.js` binary directly as a child process!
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
          expect.objectContaining({ id: 'greenfield-flags', initialized: true }),
          expect.objectContaining({ id: 'legacy-export', initialized: true }),
        ]);

        // Verify zero SpecOvO metadata pollution inside either Target Code Repository!
        for (const repoDir of [flagsRepoPath, exportRepoPath]) {
          const entries = await fs.readdir(repoDir);
          expect(entries).not.toContain('.specovo');
          expect(entries).not.toContain('spec');
          expect(entries).not.toContain('project.jsonc');
          expect(entries).not.toContain('config.jsonc');
        }
      } finally {
        // 7B. Graceful SIGTERM shutdown of `daemon1`!
        signals1.emit('SIGTERM', 'SIGTERM');
        const stopSummary1 = await daemon1.waitUntilStopped();
        expect(stopSummary1.errors).toEqual([]);
        expect(flagsBot.wsClient.closed).toBe(1);
        expect(exportBot.wsClient.closed).toBe(1);
      }

      // 7C. Start a second `SpecovoDaemon` instance against the same `SPECOVO_HOME` ->
      // verifies automatic discovery & recovery of the persisted `pi-durable` Orchestrator
      // thread session AND the active progress-card heartbeat!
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
          createSdkClient: ({ projectId }) => botsByProject.get(projectId)!.feishu.client,
          createWsClient: ({ projectId }) => botsByProject.get(projectId)!.wsClient,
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

        // Verify the recovered `pi-durable` Orchestrator session retained full pre-restart conversation history!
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
        await gateway2.router.handleIncomingMessage(
          'greenfield-flags',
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

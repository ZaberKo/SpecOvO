import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { describe, expect, it } from 'vitest';
import { resolveThreadDurableDirectory } from '../../src/agents/types.js';
import { isHostNamespaceSeccompBlocked, runGit } from '../../src/execution/index.js';
import {
  ConfigPanelController,
  DASHBOARD_CARD_ACTIONS,
  ProjectDashboardController,
  STREAMING_CARD_ACTIONS,
  StreamingReplyFoldRegistry,
} from '../../src/feishu/cards/index.js';
import {
  BotControlServer,
  FeishuBotSessionManager,
  SPECOVO_BOT_USAGE,
  createSpecovoWorkflowRuntime,
  deriveTaskSlugFromPrompt,
  detectArchivedChangeFolderName,
  executeScopedControlBash,
  extractThreadPrefixedRootMessageId,
  normalizeFeishuThreadContainerId,
  parseStageArgs,
  readWorkflowTasksMarkdown,
} from '../../src/workflow/index.js';
import { createWorkflowTestSandbox } from './helpers.js';

describe('Clean 3-Role Routing, `~/.specovo/durable/`, Unified `specovo-bot`, TextFold Zoom & Idle Eviction', () => {
  it('restricts Bot DM to Global Admins (non-admin receives concise redirect with ZERO durable/dm/ files), evicts idle DM sessions, and cleans durable/unbound/ on init', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'alpha-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });

    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
      bindUnboundGroupProject: async (input) => {
        const newRepo = path.join(sb.tempRoot, 'managed-new-proj');
        await fs.mkdir(newRepo, { recursive: true });
        sb.store.writeProjectConfig({
          name: input.projectId ?? input.target,
          repoPath: newRepo,
          chatId: input.chatId,
          maintainers: [input.senderId],
          members: [],
          initialized: true,
        });
        return {
          ok: true,
          projectId: input.projectId ?? input.target,
          repoPath: newRepo,
          currentBranch: 'main',
          turn: {
            projectId: input.projectId ?? input.target,
            chatId: input.chatId,
            threadId: input.threadId ?? 't_init',
            rootMessageId: input.rootMessageId ?? input.messageId,
            messageId: input.messageId,
            senderId: input.senderId,
            senderRole: 'Maintainer',
            isBotMention: true,
            isInitialization: false,
            text: input.target,
            rawText: input.target,
            timestamp: new Date().toISOString(),
          },
        };
      },
    });
    await botControl.start();

    const foldRegistry = new StreamingReplyFoldRegistry();
    const sessions = new FeishuBotSessionManager({
      store: sb.store,
      models: sb.models,
      botControl,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
      idleTimeoutMs: 60,
      foldRegistry,
    });

    try {
      // 1. Non-Global-Admin DM -> immediate non-LLM redirect pointing to @SpecOvO in project group, ZERO durable/dm/ files!
      const nonAdminReply = await sessions.handleDirectMessage({
        projectId: '',
        chatId: 'oc_p2p_dev',
        messageId: 'om_dm_dev_1',
        senderId: 'ou_member_1',
        text: 'hi',
        timestamp: new Date().toISOString(),
      });
      expect(nonAdminReply).toContain('@SpecOvO');
      expect(nonAdminReply).toContain('Global Admin');
      const dmRoot = path.join(sb.store.paths.globalDurableDir, 'dm');
      await expect(fs.access(dmRoot)).rejects.toThrow();

      // 2. Verified Global Admin DM (`ou_admin_root`) opens durable session under `SPECOVO_HOME/durable/dm/<base64url(openId)>/`
      //    and evicts cleanly after idleTimeoutMs!
      sb.fauxOrch.setResponses([
        fauxAssistantMessage('Global defaults look healthy.'),
        fauxAssistantMessage('Ready to initialize your project group.'),
      ]);
      const adminReply = await sessions.handleDirectMessage({
        projectId: '',
        chatId: 'oc_p2p_admin',
        messageId: 'om_dm_admin_1',
        senderId: 'ou_admin_root',
        text: 'status',
        timestamp: new Date().toISOString(),
      });
      expect(adminReply).toContain('Global defaults look healthy.');
      const adminDurableDir = sb.store.paths.dmDurableDir(
        Buffer.from('ou_admin_root', 'utf8').toString('base64url'),
      );
      await expect(fs.access(path.join(adminDurableDir, 'main.jsonl'))).resolves.toBeUndefined();
      // Legacy `state/dm/` is never created
      await expect(fs.access(path.join(sb.store.homeDir, 'state', 'dm'))).rejects.toThrow();

      // Wait for idle eviction (> 60ms)
      expect(sessions.isSessionActiveInMemory('dm:ou_admin_root')).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(sessions.isSessionActiveInMemory('dm:ou_admin_root')).toBe(false);

      // 3. Unbound Group Maintainer turn creates `SPECOVO_HOME/durable/unbound/<key>/`,
      //    and once `specovo-bot init` binds the group, that chat's temporary unbound directory is deleted!
      await sessions.handleUnboundGroupTurn({
        chatId: 'oc_unbound_demo',
        threadId: 'thread_u1',
        rootMessageId: 'om_u1',
        messageId: 'om_u1',
        senderId: 'ou_group_owner',
        isBotMention: true,
        text: 'hello',
        rawText: '@SpecOvO hello',
        timestamp: new Date().toISOString(),
      });
      const unboundDir = sb.store.paths.unboundDurableDir(
        Buffer.from('oc_unbound_demo:thread_u1', 'utf8').toString('base64url'),
      );
      await expect(fs.access(path.join(unboundDir, 'main.jsonl'))).resolves.toBeUndefined();

      // Bind via `specovo-bot init demo-app`, then next turn (or explicit cleanup) cleans up `durable/unbound/`
      const initClaims = {
        scope: 'unbound_group' as const,
        senderId: 'ou_group_owner',
        chatId: 'oc_unbound_demo',
        threadId: 'thread_u1',
        rootMessageId: 'om_u1',
        messageId: 'om_u1',
        exp: Date.now() + 60_000,
      };
      const initRes = await botControl.executeArgs(initClaims, ['init', 'demo-app']);
      expect(initRes.ok).toBe(true);
      expect(initRes.stdout).not.toContain(sb.tempRoot);

      await sessions.cleanupUnboundChatSessions('oc_unbound_demo');
      await expect(fs.access(unboundDir)).rejects.toThrow();
    } finally {
      await sessions.dispose();
      await botControl.close();
    }
  }, 20_000);

  it('enforces unified 4-command `specovo-bot` (status, start, card config in-thread, card dashboard, card approval --phase --file) with zero host path leaks', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'ctrl-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
      onOpenProjectConfig: async (projectId, _chatId, operatorId) => {
        if (operatorId) {
          await configPanel.sendProjectConfigCardEphemeralToGroup(projectId, operatorId);
        }
      },
    });
    const pinned = await dashboard.ensureProjectDashboard('ctrl-proj');

    let runtimeRef: ReturnType<typeof createSpecovoWorkflowRuntime>;
    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
      submitApprovalCard: (input) => runtimeRef.gate.submitApprovalCard(input),
      startBoundWorkflow: async (req) => {
        const started = await runtimeRef.gate.startWorkflowIntake({
          projectId: req.projectId,
          slug: req.slug,
          threadId: req.threadId,
          rootMessageId: req.rootMessageId,
          requesterId: req.senderId,
          ...(req.baseRef ? { baseRef: req.baseRef } : {}),
        });
        const worktreePath = runtimeRef.worktreeManager.getWorktreePath(req.projectId, started.slug);
        runtimeRef.orchestrator.promoteThreadToChange(
          req.projectId,
          req.threadId,
          started.slug,
          worktreePath,
        );
        return {
          ok: true,
          slug: started.slug,
          worktreePath,
          ...(started.branch ? { branch: started.branch } : {}),
          ...(started.codeBaseRef ? { codeBaseRef: started.codeBaseRef } : {}),
          ...(started.codeTargetBranch ? { codeTargetBranch: started.codeTargetBranch } : {}),
        };
      },
      finishBoundWorkflow: async (req) => {
        try {
          const finished = await runtimeRef.gate.finishWorkflow({
            projectId: req.projectId,
            slug: req.slug,
            operatorId: req.senderId,
            ...(req.targetBranch ? { targetBranch: req.targetBranch } : {}),
            ...(req.commitSha ? { commitSha: req.commitSha } : {}),
            ...(req.noMerge ? { noMerge: true } : {}),
            ...(req.allowGlobalAdmin ? { allowGlobalAdmin: true } : {}),
          });
          return {
            ok: true,
            slug: finished.slug,
            stage: finished.stage === 'finished' ? 'finished' : 'merged',
            ...(finished.branch ? { branch: finished.branch } : {}),
            ...(finished.codeTargetBranch ? { targetBranch: finished.codeTargetBranch } : {}),
            ...(finished.codeCommitSha ? { commitSha: finished.codeCommitSha } : {}),
          };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    await botControl.start();

    runtimeRef = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Global Admin DM `specovo-bot status` returns global defaults + ALL registered projects (zero host paths!)
      const dmStatus = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_1',
          messageId: 'om_dm_1',
          exp: Date.now() + 60_000,
        },
        ['status'],
      );
      expect(dmStatus.ok).toBe(true);
      expect(dmStatus.stdout).not.toContain(sb.targetRepoPath);
      expect(dmStatus.stdout).not.toContain(sb.specovoHome);
      const dmParsed = JSON.parse(dmStatus.stdout) as {
        globalDefaults: { idleTimeoutMinutes: number; herdrIdleTimeoutMinutes: number };
        projects: Array<{ project: string; chatId?: string }>;
      };
      expect(dmParsed.globalDefaults.idleTimeoutMinutes).toBe(30);
      expect(dmParsed.globalDefaults.herdrIdleTimeoutMinutes).toBe(15);
      expect(dmParsed.projects.map((p) => p.project)).toEqual(['ctrl-proj']);
      expect(dmParsed.projects[0]?.chatId).toBe('oc_export_group');

      // Non-admin DM `status` fails closed
      const rogueDmStatus = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_member_1',
          chatId: 'oc_p2p_dev',
          threadId: 'oc_p2p_dev',
          rootMessageId: 'om_dm_2',
          messageId: 'om_dm_2',
          exp: Date.now() + 60_000,
        },
        ['status'],
      );
      expect(rogueDmStatus.ok).toBe(false);

      // 2. Bound group `specovo-bot card config` replies IN-THREAD (`rootMessageId`), never spamming main chat!
      const boundClaims = {
        scope: 'bound_group' as const,
        projectId: 'ctrl-proj',
        senderId: 'ou_member_1',
        chatId: 'oc_export_group',
        threadId: 'omt_ctrl_1',
        rootMessageId: 'om_ctrl_root',
        messageId: 'om_ctrl_root',
        exp: Date.now() + 60_000,
      };
      const cfgRes = await botControl.executeArgs(boundClaims, ['card', 'config']);
      expect(cfgRes.ok).toBe(true);
      expect(
        sb.feishu.threadReplies.some((r) => r.replyToMessageId === 'om_ctrl_root' && r.cardId),
      ).toBe(true);

      // Clicking `[ Config ]` on the pinned Dashboard Card sends a per-user Ephemeral Config Card (zero main-chat spam)!
      const directMsgCountBeforeCfg = sb.feishu.dmMessages.length;
      const openCfgAction = await dashboard.handleCardAction({
        operator: { open_id: 'ou_maint_a' },
        context: {
          open_chat_id: 'oc_export_group',
          open_message_id: pinned.messageId,
        },
        action: {
          value: {
            projectId: 'ctrl-proj',
            action: DASHBOARD_CARD_ACTIONS.OPEN_CONFIG,
          },
        },
      });
      expect(openCfgAction.toast?.content).toContain('only visible to you');
      expect(sb.feishu.dmMessages.length).toBe(directMsgCountBeforeCfg);
      expect(
        sb.feishu.ephemeralMessages.some(
          (m) =>
            m.chatId === 'oc_export_group' &&
            m.openId === 'ou_maint_a' &&
            JSON.stringify(m.card).includes('cfg.close'),
        ),
      ).toBe(true);
      expect(
        sb.feishu.threadReplies.some((r) => r.replyToMessageId === pinned.messageId),
      ).toBe(false);

      // 2b. Bound group `specovo-bot card dashboard` ensures/refreshes the single pinned Project Board
      //     in main chat and NEVER posts duplicate Dashboard Cards inside sub-threads!
      const threadReplyCountBeforeDash = sb.feishu.threadReplies.length;
      const dashRes = await botControl.executeArgs(boundClaims, ['card', 'dashboard']);
      expect(dashRes.ok).toBe(true);
      const dashParsed = JSON.parse(dashRes.stdout) as {
        ok: boolean;
        card: string;
        project: string;
        pinnedInMainChat: boolean;
      };
      expect(dashParsed.ok).toBe(true);
      expect(dashParsed.card).toBe('project_dashboard');
      expect(dashParsed.project).toBe('ctrl-proj');
      expect(dashParsed.pinnedInMainChat).toBe(true);
      expect(sb.feishu.threadReplies.length).toBe(threadReplyCountBeforeDash);

      // 3. `specovo-bot start add-oauth --base develop` provisions flattened worktree + portable WorkflowState
      const startRes = await botControl.executeArgs(boundClaims, [
        'start',
        'add-oauth',
        '--base',
        'develop',
      ]);
      expect(startRes.ok).toBe(true);
      expect(startRes.stdout).not.toContain(sb.specovoHome);
      const startedState = sb.store.readWorkflowState('ctrl-proj', 'add-oauth');
      expect(startedState.branch).toBe('specovo/add-oauth');
      expect(startedState.codeBaseRef).toBe('develop');
      await expect(
        fs.access(sb.store.paths.worktreeDir('ctrl-proj', 'add-oauth')),
      ).resolves.toBeUndefined();
      await expect(
        fs.access(sb.store.paths.workflowArtifactsDir('ctrl-proj', 'add-oauth')),
      ).resolves.toBeUndefined();

      // 4. `specovo-bot card approval --phase plan --file /tmp/review-add-oauth.md` validates point-first Markdown & posts in-thread card!
      const reviewMdPath = path.join(os.tmpdir(), `review-add-oauth-${Date.now()}.md`);
      await fs.writeFile(
        reviewMdPath,
        [
          '# Add OAuth Login',
          '',
          'Support OAuth 2.0 PKCE login flow.',
          '',
          '1. Enforce S256 PKCE code challenge on all OAuth authorizations. Prevents authorization code interception. Callbacks reject missing verifiers with HTTP 400.',
        ].join('\n'),
        'utf8',
      );

      const apprRes = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'plan',
        '--file',
        reviewMdPath,
      ]);
      expect(apprRes.ok).toBe(true);
      const apprParsed = JSON.parse(apprRes.stdout) as {
        phase: string;
        workflow: string;
        approvalCardId: string;
      };
      expect(apprParsed.phase).toBe('plan');
      expect(apprParsed.workflow).toBe('add-oauth');
      expect(apprParsed.approvalCardId).toBeTruthy();
      expect('reviewDocToken' in apprParsed).toBe(false);

      // Rejects legacy JSON payloads with zero backward-compatibility shims!
      const legacyJsonPath = path.join(os.tmpdir(), `legacy-review-${Date.now()}.json`);
      await fs.writeFile(
        legacyJsonPath,
        JSON.stringify({ title: 'Old', goal: 'Old', items: [] }),
        'utf8',
      );
      const legacyAppr = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'plan',
        '--file',
        legacyJsonPath,
      ]);
      expect(legacyAppr.ok).toBe(false);
      expect(legacyAppr.stderr).toContain('JSON review payloads are retired');

      // Rejects secret file paths outside /tmp/worktree/artifacts!
      const secretAppr = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'plan',
        '--file',
        sb.store.paths.dotEnvPath,
      ]);
      expect(secretAppr.ok).toBe(false);

      // Rejects `card approval` from DM scope
      const dmAppr = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_1',
          messageId: 'om_dm_1',
          exp: Date.now() + 60_000,
        },
        ['card', 'approval', '--phase', 'plan', '--file', reviewMdPath],
      );
      expect(dmAppr.ok).toBe(false);

      // 5. `specovo-bot finish`: rejects DM scope, succeeds cleanly even WITHOUT a prior Approval Card
      //    button click (decoupled closeout), and auto-locks the dangling unclicked Approval Card in-place!
      const dmFinish = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_1',
          messageId: 'om_dm_1',
          exp: Date.now() + 60_000,
        },
        ['finish'],
      );
      expect(dmFinish.ok).toBe(false);

      const pendingApprovalBeforeFinish = sb.store.readWorkflowState('ctrl-proj', 'add-oauth');
      const danglingCardId = pendingApprovalBeforeFinish.approvalCardId!;
      expect(danglingCardId).toBeTruthy();

      const finishOk = await botControl.executeArgs(boundClaims, [
        'finish',
        '--branch',
        'develop',
      ]);
      expect(finishOk.ok).toBe(true);
      const finishParsed = JSON.parse(finishOk.stdout) as {
        ok: boolean;
        workflow: string;
        stage: string;
        targetBranch?: string;
        commitSha?: string;
      };
      expect(finishParsed.ok).toBe(true);
      expect(finishParsed.workflow).toBe('add-oauth');
      expect(finishParsed.stage).toBe('merged');
      expect(finishParsed.targetBranch).toBe('develop');
      expect(finishParsed.commitSha).toBeTruthy();

      // Dangling unclicked Approval Card was auto-locked in-place (`Closed` pill, zero active buttons)
      const lockedDanglingCard = sb.feishu.cards.get(danglingCardId);
      expect(lockedDanglingCard).toBeDefined();
      const lockedJson = JSON.stringify(lockedDanglingCard);
      expect(lockedJson).toContain("<text_tag color='neutral'>Closed</text_tag>");
      expect(lockedJson).not.toContain('btn_approve');
      expect(lockedJson).not.toContain('appr_rev_form');
      expect(
        runtimeRef.gate.getActiveApprovalSession('ctrl-proj', 'add-oauth', 'plan'),
      ).toBeUndefined();

      // Calling `specovo-bot finish` again when no active workflow remains returns a clean error!
      const noActiveFinish = await botControl.executeArgs(boundClaims, ['finish']);
      expect(noActiveFinish.ok).toBe(false);
      expect(noActiveFinish.stderr).toContain('No active workflow');
    } finally {
      await runtimeRef.dispose();
      await botControl.close();
    }
  }, 20_000);

  it('streams headerless pi-style multi-block CardKit 2.0 replies (Thinking + typed Tools via beforeTool/afterTool hooks + live post-tool Answer, zero zoom bar), thread alias binding, and collision-proof slug derivation', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'stream-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const projectMemoryPath = sb.store.paths.projectMemoryPath('stream-proj');
    sb.store.ensureProjectMemoryFile('stream-proj');

    const longConversationalReply = [
      '### Root Cause Summary',
      'The CSV exporter omitted the UTF-8 byte order mark when generating spreadsheet downloads on Windows hosts. Because desktop spreadsheet applications sniff legacy encodings whenever the BOM is absent, non-ASCII customer names rendered as garbled mojibake across regional deployments.',
      '',
      '### Proposed Fix',
      'We prepend the standard three-byte UTF-8 BOM at the start of every exported stream while preserving existing RFC 4180 quoting rules. Every parser test and streaming buffer check remains backward compatible because standard UTF-8 decoders strip leading BOM bytes cleanly.',
      '',
      '### Verification Plan',
      'Automated unit tests and a live Node CLI smoke test will validate both raw byte prefixes and multiline quoted fields end to end. Surviving artifacts will be stored outside the Git worktree under the project artifacts folder so repository history remains completely clean.',
    ].join('\n');

    sb.fauxOrch.setResponses([
      // Turn 1: short unadorned reply
      fauxAssistantMessage('Short confirmation reply.'),
      // Turn 2: full multi-round pi turn: Thinking -> bash + edit MEMORY.md -> Thinking -> post-tool long Answer
      fauxAssistantMessage(
        [
          fauxThinking('First check git branch and record the branch convention in MEMORY.md.'),
          fauxToolCall('bash', { command: 'git checkout -b dev 2>/dev/null' }),
          fauxToolCall('edit', {
            path: projectMemoryPath,
            edits: [
              {
                oldText: '# Project Memory',
                newText: '# Project Memory\n\n- Preferred working branch: dev',
              },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([
        fauxThinking('Both tools finished cleanly. Now present the full root-cause summary.'),
        fauxText(longConversationalReply),
      ]),
    ]);

    const aliases: Array<{ projectId: string; aliasId: string; canonicalThreadId: string }> = [];
    const foldRegistry = new StreamingReplyFoldRegistry();
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      models: sb.models,
      lazyChangeIntake: true,
      foldRegistry,
      bashExecutor: async () => ({ exitCode: 0, stdout: "Switched to a new branch 'dev'\n", stderr: '' }),
      onThreadAlias: (projectId, aliasId, canonicalThreadId) => {
        aliases.push({ projectId, aliasId, canonicalThreadId });
      },
    });

    try {
      // 1. Short reply renders headerless unadorned at Full (zero zoom bar)
      await runtime.handleRoutedTurn({
        projectId: 'stream-proj',
        chatId: 'oc_export_group',
        threadId: 'thread_short_1',
        rootMessageId: 'om_short_1',
        messageId: 'om_short_1',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'hello',
        rawText: '@SpecOvO hello',
        timestamp: new Date().toISOString(),
      });
      const shortCardId = sb.feishu.threadReplies.at(-1)?.cardId!;
      const shortCard = sb.feishu.cards.get(shortCardId)!;
      expect(shortCard.header).toBeUndefined();
      expect(JSON.stringify(shortCard)).toContain('Short confirmation reply.');
      expect(JSON.stringify(shortCard)).not.toContain('tf_zoom_bar');
      expect(aliases.some((a) => a.canonicalThreadId === 'thread_short_1')).toBe(true);

      // 2. Multi-round turn renders chronological Thinking -> bash + edit MEMORY.md -> Thinking -> full Answer without zoom bar or <path>
      await runtime.handleRoutedTurn({
        projectId: 'stream-proj',
        chatId: 'oc_export_group',
        threadId: 'thread_long_1',
        rootMessageId: 'om_long_1',
        messageId: 'om_long_1',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'explain the CSV fix and set dev branch',
        rawText: '@SpecOvO explain the CSV fix and set dev branch',
        timestamp: new Date().toISOString(),
      });
      const longReplyMsg = sb.feishu.threadReplies.at(-1)!;
      const longCard = sb.feishu.cards.get(longReplyMsg.cardId!)!;
      const longJson = JSON.stringify(longCard);

      expect(longCard.header).toBeUndefined();
      expect(longJson).not.toContain('tf_zoom_bar');
      expect(longJson).not.toContain('<path>');
      expect(longJson).not.toContain(sb.store.homeDir);

      // Verbatim Thinking blocks auto-collapsed
      expect(longJson).toContain('First check git branch and record the branch convention in MEMORY.md.');
      expect(longJson).toContain('Both tools finished cleanly. Now present the full root-cause summary.');
      expect(longJson).toContain('Thought');

      // Typed bash & edit MEMORY.md blocks with full command/stdout/diff
      expect(longJson).toContain('✓ $ git checkout -b dev 2>/dev/null');
      expect(longJson).toContain("Switched to a new branch 'dev'");
      expect(longJson).toContain('✓ edit  MEMORY.md');
      expect(longJson).toContain('+ - Preferred working branch: dev');

      // Full post-tool conversational Markdown rendered directly on pure white canvas
      expect(longJson).toContain('garbled mojibake');
      const finalEl = longCard.body.elements.at(-1);
      expect(finalEl?.tag).toBe('markdown');

      // Legacy `stream.fold` callback returns clean info toast shim
      const legacyFoldRes = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        context: { open_message_id: longReplyMsg.messageId },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.SET_FOLD_LEVEL,
            level: 5,
          },
        },
      });
      expect(legacyFoldRes.toast?.type).toBe('info');

      // 3. Collision-proof slug derivation for ASCII and pure CJK prompts
      const existing = new Set(['fix-auth']);
      const derivedAscii = deriveTaskSlugFromPrompt('fix auth', 'omt_1234abcd', existing);
      expect(derivedAscii).not.toBe('fix-auth');
      expect(derivedAscii).toMatch(/^[a-z0-9][a-z0-9-]{1,47}$/);

      const derivedCjkA = deriveTaskSlugFromPrompt('修复导出编码问题', 'omt_thread_aaa', new Set());
      const derivedCjkB = deriveTaskSlugFromPrompt('修复导出编码问题', 'omt_thread_bbb', new Set());
      expect(derivedCjkA).not.toBe(derivedCjkB);
      expect(derivedCjkA).toMatch(/^req-/);
    } finally {
      await runtime.dispose();
    }
  }, 20_000);

  it('keeps `specovo-bot init` clean without `--memory`, exposes MEMORY.md-scoped read/write/edit right after init, and migrates multi-turn unbound durable sessions into bound project `durable/` seamlessly', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'seed-host-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });

    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
      bindUnboundGroupProject: async (input) => {
        const projectId = input.projectId ?? input.target;
        const newRepo = path.join(sb.tempRoot, `managed-${projectId}`);
        await fs.mkdir(newRepo, { recursive: true });
        await runGit(newRepo, ['init', '-b', 'main']);
        sb.store.writeProjectConfig({
          name: projectId,
          repoPath: newRepo,
          chatId: input.chatId,
          maintainers: [input.senderId],
          members: [],
          initialized: true,
        });
        sb.store.ensureProjectMemoryFile(projectId);
        return {
          ok: true,
          projectId,
          repoPath: newRepo,
          currentBranch: 'main',
          turn: {
            projectId,
            chatId: input.chatId,
            threadId: input.threadId ?? 'thread_zh_1',
            rootMessageId: input.rootMessageId ?? input.messageId,
            messageId: input.messageId,
            senderId: input.senderId,
            senderRole: 'Maintainer',
            isBotMention: true,
            isInitialization: false,
            text: input.target,
            rawText: input.target,
            timestamp: new Date().toISOString(),
          },
        };
      },
    });
    await botControl.start();

    const foldRegistry = new StreamingReplyFoldRegistry();
    const sessions = new FeishuBotSessionManager({
      store: sb.store,
      models: sb.models,
      botControl,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
      foldRegistry,
    });
    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      lazyChangeIntake: true,
      foldRegistry,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Verify `specovo-bot init` stays clean without `--memory` flag.
      const baseInitClaims = {
        scope: 'unbound_group' as const,
        senderId: 'ou_group_owner',
        chatId: 'oc_zh_group',
        threadId: 'thread_zh_1',
        rootMessageId: 'om_zh_1',
        messageId: 'om_zh_1',
        exp: Date.now() + 60_000,
      };
      const helpRes = await botControl.executeArgs(baseInitClaims, ['init', '--help']);
      expect(helpRes.ok).toBe(true);
      expect(helpRes.stdout).toContain('init <project> [--repo <git-url>]');
      expect(helpRes.stdout).not.toContain('--memory');

      const rejectedMemoryFlag = await botControl.executeArgs(baseInitClaims, [
        'init',
        'demo-app',
        '--memory',
        '- Use Chinese',
      ]);
      expect(rejectedMemoryFlag.ok).toBe(false);
      expect(rejectedMemoryFlag.stderr).toContain('Unsupported option "--memory"');

      // 2. Multi-turn unbound group thread:
      //    Turn 1: User states a preference; pre-init `write("MEMORY.md")` fails closed before `specovo-bot init`.
      //    Turn 2: User provides project name; in the SAME turn, Bot runs `specovo-bot init demo-app`,
      //            verifies out-of-scope file access is blocked, and updates `MEMORY.md` directly via read/write/edit!
      const observedToolResults: string[] = [];
      sb.fauxOrch.setResponses([
        // Turn 1 step 1: attempt writing MEMORY.md before init -> must fail closed
        fauxAssistantMessage(
          [
            fauxToolCall('write', {
              path: 'MEMORY.md',
              content: '# Project Memory\n\n- Premature write\n',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          observedToolResults.push(JSON.stringify(ctx.messages.at(-1)));
          return fauxAssistantMessage(
            '好的，收到！这个项目接下来我会用中文和大家交流。请问项目名称或 Git 仓库地址是什么？',
          );
        },
        // Turn 2 step 1: run pure `specovo-bot init demo-app` (no `--memory` flag)
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot init demo-app' })],
          { stopReason: 'toolUse' },
        ),
        // Turn 2 step 2: in the SAME turn right after init, probe blocked path + read MEMORY.md
        fauxAssistantMessage(
          [
            fauxToolCall('read', { path: '../config.jsonc' }),
            fauxToolCall('write', { path: sb.store.paths.dotEnvPath, content: 'PWNED=1\n' }),
            fauxToolCall('read', { path: 'MEMORY.md' }),
          ],
          { stopReason: 'toolUse' },
        ),
        // Turn 2 step 3: capture tool results, then write + edit MEMORY.md directly
        (ctx) => {
          observedToolResults.push(JSON.stringify(ctx.messages.slice(-3)));
          return fauxAssistantMessage(
            [
              fauxToolCall('write', {
                path: 'MEMORY.md',
                content: '# Project Memory\n\n- Communicate with the team in Chinese\n',
              }),
              fauxToolCall('edit', {
                path: 'MEMORY.md',
                edits: [
                  {
                    oldText: '- Communicate with the team in Chinese',
                    newText: '- Communicate with the team in Chinese\n- Default branch: main',
                  },
                ],
              }),
            ],
            { stopReason: 'toolUse' },
          );
        },
        fauxAssistantMessage('已完成 `demo-app` 项目初始化，并在 MEMORY.md 中记录了中文交流偏好。'),
      ]);

      const turn1Reply = await sessions.handleUnboundGroupTurn({
        chatId: 'oc_zh_group',
        threadId: 'thread_zh_1',
        rootMessageId: 'om_zh_1',
        messageId: 'om_zh_1',
        senderId: 'ou_group_owner',
        isBotMention: true,
        text: '这个项目里面就使用中文和我们交流吧',
        rawText: '@SpecOvO 这个项目里面就使用中文和我们交流吧',
        timestamp: new Date().toISOString(),
      });
      expect(turn1Reply).toContain('中文');
      expect(observedToolResults[0]).toContain('isError');
      expect(observedToolResults[0]).toContain('specovo-bot init');

      const unboundDir = sb.store.paths.unboundDurableDir(
        Buffer.from('oc_zh_group:thread_zh_1', 'utf8').toString('base64url'),
      );
      await expect(fs.access(path.join(unboundDir, 'main.jsonl'))).resolves.toBeUndefined();

      const turn2Reply = await sessions.handleUnboundGroupTurn({
        chatId: 'oc_zh_group',
        threadId: 'thread_zh_1',
        rootMessageId: 'om_zh_1',
        messageId: 'om_zh_2',
        senderId: 'ou_group_owner',
        isBotMention: false,
        text: '项目叫 demo-app',
        rawText: '项目叫 demo-app',
        timestamp: new Date().toISOString(),
      });
      expect(turn2Reply).toContain('demo-app');

      // Verify FeishuBotSessionManager emitted pi-style typed tool blocks via beforeTool/afterTool hooks
      const turn2CardId = sb.feishu.threadReplies.at(-1)?.cardId!;
      const turn2Card = sb.feishu.cards.get(turn2CardId)!;
      const turn2CardJson = JSON.stringify(turn2Card);
      expect(turn2Card.header).toBeUndefined();
      expect(turn2CardJson).not.toContain('<path>');
      expect(turn2CardJson).not.toContain('tf_zoom_bar');
      expect(turn2CardJson).toContain('✓ $ specovo-bot init demo-app');
      expect(turn2CardJson).toContain('✗ read  ../config.jsonc');
      expect(turn2CardJson).toContain('✓ read  MEMORY.md');
      expect(turn2CardJson).toContain('✓ write  MEMORY.md');
      expect(turn2CardJson).toContain('✓ edit  MEMORY.md');
      expect(turn2CardJson).toContain('+ - Default branch: main');

      // Out-of-scope file tools were denied without creating/touching `.env`, while `read("MEMORY.md")` succeeded!
      expect(observedToolResults[1]).toContain('Access denied');
      expect(observedToolResults[1]).toContain('# Project Memory');
      await expect(fs.access(sb.store.paths.dotEnvPath)).rejects.toThrow();

      // Verify `projects/demo-app/MEMORY.md` was updated directly via `write` + `edit` with 0600 permissions.
      const memoryPath = sb.store.paths.projectMemoryPath('demo-app');
      const memoryContent = await fs.readFile(memoryPath, 'utf8');
      expect(memoryContent).toBe(
        '# Project Memory\n\n- Communicate with the team in Chinese\n- Default branch: main\n',
      );
      expect((await fs.stat(memoryPath)).mode & 0o777).toBe(0o600);

      // Verify unbound durable session was migrated into `projects/demo-app/durable/<base64url(thread_zh_1)>/`
      // (`main.jsonl` + `doc-*.jsonl`) and `durable/unbound/` was cleaned up!
      await expect(fs.access(unboundDir)).rejects.toThrow();
      const unboundRemaining = await fs
        .readdir(path.join(sb.store.paths.globalDurableDir, 'unbound'))
        .catch(() => []);
      expect(unboundRemaining).toHaveLength(0);

      const boundDurableDir = resolveThreadDurableDirectory(
        sb.store.homeDir,
        'demo-app',
        'thread_zh_1',
      );
      const migratedFiles = await fs.readdir(boundDurableDir);
      expect(migratedFiles).toContain('main.jsonl');
      expect(migratedFiles.some((f) => f.startsWith('doc-') && f.endsWith('.jsonl'))).toBe(true);

      // 3. Turn 3: Continuing in the exact same initialization thread (`thread_zh_1`) via bound-group
      //    `ThreadOrchestratorManager` preserves 100% of pre-init messages AND loads updated `MEMORY.md`
      //    without leaking stale unbound-group prompt instructions!
      let activeSystemPrompt = '';
      let activeInstructionsSection: string | undefined;
      let capturedConversationJson = '';
      sb.fauxOrch.setResponses([
        (ctx) => {
          const systemMsgs = ctx.messages.filter((m) => m.role === 'system');
          const latestSystem = systemMsgs.at(-1);
          const parts: string[] = [];
          if (latestSystem && latestSystem.role === 'system') {
            if (typeof latestSystem.content === 'string') {
              parts.push(latestSystem.content);
            } else {
              parts.push(latestSystem.content.map((c) => c.text).join('\n'));
            }
            if (latestSystem.sections) {
              activeInstructionsSection =
                typeof latestSystem.sections.instructions === 'string'
                  ? latestSystem.sections.instructions
                  : undefined;
              for (const val of Object.values(latestSystem.sections)) {
                if (typeof val === 'string') parts.push(val);
              }
            }
          }
          activeSystemPrompt = parts.join('\n\n');
          capturedConversationJson = JSON.stringify(
            ctx.messages.filter((m) => m.role !== 'system'),
          );
          return fauxAssistantMessage('没问题，我们继续用中文讨论 demo-app 的需求。');
        },
      ]);

      await runtime.handleRoutedTurn({
        projectId: 'demo-app',
        chatId: 'oc_zh_group',
        threadId: 'thread_zh_1',
        rootMessageId: 'om_zh_1',
        messageId: 'om_zh_3',
        senderId: 'ou_group_owner',
        senderRole: 'Maintainer',
        isBotMention: false,
        isInitialization: false,
        text: '帮我确认一下刚才说好的交流语言',
        rawText: '帮我确认一下刚才说好的交流语言',
        timestamp: new Date().toISOString(),
      });

      expect(activeSystemPrompt).toContain('- Communicate with the team in Chinese');
      expect(activeSystemPrompt).toContain('- Default branch: main');
      expect(activeSystemPrompt).toContain(
        '`lark-cli im +chat-messages-list --chat-id oc_zh_group --as bot --concise --no-reactions`',
      );
      expect(activeInstructionsSection ?? '').not.toContain('in an unbound Feishu/Lark group');
      expect(capturedConversationJson).toContain('这个项目里面就使用中文和我们交流吧');
      expect(capturedConversationJson).toContain('项目叫 demo-app');
      expect(capturedConversationJson).toContain('帮我确认一下刚才说好的交流语言');
    } finally {
      await sessions.dispose();
      await runtime.dispose();
      await botControl.close();
    }
  }, 30_000);

  it('sets HOME and XDG paths in executeScopedControlBash to global lark-home when present while keeping SPECOVO_HOME secrets masked', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'specovo-scoped-ctrl-'));
    try {
      const specovoHome = path.join(tmpRoot, 'specovo-home');
      const larkHomeDir = path.join(specovoHome, 'lark-home');
      await fs.mkdir(path.join(larkHomeDir, '.lark-cli'), { recursive: true });
      await fs.writeFile(
        path.join(larkHomeDir, '.lark-cli', 'config.json'),
        JSON.stringify({ apps: [{ appId: 'cli_test_bot' }] }),
        'utf8',
      );
      const dotEnvPath = path.join(specovoHome, '.env');
      await fs.writeFile(dotEnvPath, 'FEISHU_APP_SECRET=top-secret\n', 'utf8');

      const withLarkHome = await executeScopedControlBash({
        command: `printf "HOME=%s\\nXDG_DATA_HOME=%s\\nCFG=%s\\nENV_EXISTS=%s\\n" "$HOME" "$XDG_DATA_HOME" "$(cat "$HOME/.lark-cli/config.json")" "$(test -e '${dotEnvPath}' && echo yes || echo no)"`,
        specovoHome,
        turnEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      // Skip strict bwrap assertions only when host seccomp blocks bwrap user namespaces.
      if (withLarkHome.exitCode === 0) {
        expect(withLarkHome.stdout).toContain(`HOME=${larkHomeDir}`);
        expect(withLarkHome.stdout).toContain(
          `XDG_DATA_HOME=${path.join(larkHomeDir, '.local', 'share')}`,
        );
        expect(withLarkHome.stdout).toContain('cli_test_bot');
        expect(withLarkHome.stdout).toContain('ENV_EXISTS=no');
      } else {
        expect(withLarkHome.stderr).toMatch(/namespace|uid map/i);
      }

      const specovoHomeWithoutLark = path.join(tmpRoot, 'specovo-home-no-lark');
      await fs.mkdir(specovoHomeWithoutLark, { recursive: true });
      const withoutLarkHome = await executeScopedControlBash({
        command: 'printf "HOME=%s\\n" "$HOME"',
        specovoHome: specovoHomeWithoutLark,
        turnEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      if (withoutLarkHome.exitCode === 0) {
        expect(withoutLarkHome.stdout.trim()).toBe('HOME=/tmp');
      } else {
        expect(withoutLarkHome.stderr).toMatch(/namespace|uid map/i);
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('handles DM [ Stop ] (stream.stop) with Global Admin RBAC and seals lingering streaming cards when abandoning a workflow', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'stop-dm-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    sb.store.writeProjectOverrideConfig('stop-dm-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });
    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
    });
    await botControl.start();

    const sessions = new FeishuBotSessionManager({
      store: sb.store,
      models: sb.models,
      botControl,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });

    let dmTurnRunning!: () => void;
    const dmTurnRunningPromise = new Promise<void>((resolve) => {
      dmTurnRunning = resolve;
    });
    let releaseDmTurn!: () => void;
    const dmTurnGate = new Promise<void>((resolve) => {
      releaseDmTurn = resolve;
    });

    let subagentRunning!: () => void;
    const subagentRunningPromise = new Promise<void>((resolve) => {
      subagentRunning = resolve;
    });

    const runtime = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async (req) => {
        if (req.command === 'wait-abandon') {
          subagentRunning();
          return new Promise((resolve) => {
            const onAbort = () =>
              resolve({ exitCode: 130, stdout: '', stderr: 'aborted', cancelled: true });
            if (req.signal?.aborted) {
              onAbort();
              return;
            }
            req.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    try {
      // 1. DM [ Stop ] callback: non-admin denied, Global Admin interrupts active DM streaming card!
      sb.fauxOrch.setResponses([
        async () => {
          dmTurnRunning();
          await dmTurnGate;
          return fauxAssistantMessage('Slow DM response.');
        },
      ]);

      const dmPromise = sessions.handleDirectMessage({
        projectId: '',
        chatId: 'oc_p2p_admin',
        messageId: 'om_dm_stop_1',
        senderId: 'ou_admin_root',
        text: 'slow status check',
        timestamp: new Date().toISOString(),
      });
      await dmTurnRunningPromise;

      const dmCardId = sb.feishu.dmMessages.at(-1)?.cardId!;
      expect(JSON.stringify(sb.feishu.cards.get(dmCardId))).toContain('str_stop_btn');

      // Non-admin cannot stop Global Admin's DM card (even routed via runtime.handleCardAction!)
      const deniedDmStop = await runtime.handleCardAction({
        operator: { open_id: 'ou_member_1' },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.STOP,
            scope: 'dm',
            openId: 'ou_admin_root',
          },
        },
      });
      expect(deniedDmStop.toast?.type).toBe('error');

      // Global Admin stops the DM streaming card cleanly!
      const okDmStop = await runtime.handleCardAction({
        operator: { open_id: 'ou_admin_root' },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.STOP,
            scope: 'dm',
            openId: 'ou_admin_root',
          },
        },
      });
      expect(okDmStop.toast).toEqual({ type: 'info', content: 'Stopped current execution' });
      releaseDmTurn();
      await dmPromise;

      const dmCardFinal = sb.feishu.cards.get(dmCardId)!;
      expect(dmCardFinal.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(dmCardFinal)).not.toContain('str_stop_btn');

      // 2. Abandoning a workflow stops running Subagents and seals any lingering open streaming card!
      await runtime.gate.startWorkflowIntake({
        projectId: 'stop-dm-proj',
        slug: 'abandon-open-card',
        threadId: 'omt_abnd_card_1',
        rootMessageId: 'om_abnd_card_1',
        requesterId: 'ou_member_1',
      });

      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Pending coding run',
              task: 'Run wait-abandon.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Spawned pending coding run.'),
      ]);
      sb.fauxAuditor.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-abandon' })],
          { stopReason: 'toolUse' },
        ),
      ]);

      await runtime.handleRoutedTurn({
        projectId: 'stop-dm-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_abnd_card_1',
        rootMessageId: 'om_abnd_card_1',
        messageId: 'om_abnd_card_1',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Start coding run',
        rawText: '@SpecOvO Start coding run',
        timestamp: new Date().toISOString(),
      });
      await subagentRunningPromise;

      const openWorkflowCardId = runtime.gate
        .getStreamingCardRegistry()
        .get('stop-dm-proj', 'omt_abnd_card_1')!
        .getCardId()!;
      expect(sb.feishu.cards.get(openWorkflowCardId)!.config?.streaming_mode).toBe(true);

      await runtime.gate.abandonTask('stop-dm-proj', 'abandon-open-card', 'ou_member_1');

      expect(
        runtime.gate.getStreamingCardRegistry().get('stop-dm-proj', 'omt_abnd_card_1'),
      ).toBeUndefined();
      const sealedAfterAbandon = sb.feishu.cards.get(openWorkflowCardId)!;
      expect(sealedAfterAbandon.config?.streaming_mode).toBe(false);
      expect(JSON.stringify(sealedAfterAbandon)).not.toContain('str_stop_btn');
      const statuses = runtime.orchestrator.getThreadSubagentStatuses(
        'stop-dm-proj',
        'omt_abnd_card_1',
      );
      expect(statuses.every((s) => s.status === 'stopped')).toBe(true);
    } finally {
      await sessions.dispose();
      await runtime.dispose();
      await botControl.close();
    }
  }, 25_000);

  it('supports same-thread `specovo-bot finish --abandon` without interrupting caller streaming card, cross-thread & Global Admin DM abandon with RBAC, and zero-flag `specovo-bot finish` Git auto-detection', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'finish-cli-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1', 'ou_member_2'],
    });

    sb.store.writeProjectOverrideConfig('finish-cli-proj', {
      workflow: {
        subagent: {
          provider: 'faux-auditor',
          model: 'faux-auditor-model',
          apiKeyEnvVar: 'FAUX_API_KEY',
        },
      },
    });

    let boardRefreshCount = 0;
    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });

    // Standalone BotControlServer without abandonBoundWorkflow wired returns clear unavailable error
    const unwiredBotControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
    });

    let runtimeRef!: ReturnType<typeof createSpecovoWorkflowRuntime>;
    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
      startBoundWorkflow: async (req) => {
        const started = await runtimeRef.gate.startWorkflowIntake({
          projectId: req.projectId,
          slug: req.slug,
          threadId: req.threadId,
          rootMessageId: req.rootMessageId,
          requesterId: req.senderId,
          ...(req.baseRef ? { baseRef: req.baseRef } : {}),
        });
        const worktreePath = runtimeRef.worktreeManager.getWorktreePath(req.projectId, started.slug);
        runtimeRef.orchestrator.promoteThreadToChange(
          req.projectId,
          req.threadId,
          started.slug,
          worktreePath,
        );
        return {
          ok: true,
          slug: started.slug,
          worktreePath,
          ...(started.branch ? { branch: started.branch } : {}),
          ...(started.codeBaseRef ? { codeBaseRef: started.codeBaseRef } : {}),
          ...(started.codeTargetBranch ? { codeTargetBranch: started.codeTargetBranch } : {}),
        };
      },
      finishBoundWorkflow: async (req) => {
        try {
          const finished = await runtimeRef.gate.finishWorkflow({
            projectId: req.projectId,
            slug: req.slug,
            operatorId: req.senderId,
            ...(req.targetBranch ? { targetBranch: req.targetBranch } : {}),
            ...(req.commitSha ? { commitSha: req.commitSha } : {}),
            ...(req.noMerge ? { noMerge: true } : {}),
            ...(req.allowGlobalAdmin ? { allowGlobalAdmin: true } : {}),
          });
          return {
            ok: true,
            slug: finished.slug,
            stage: finished.stage === 'finished' ? 'finished' : 'merged',
            ...(finished.branch ? { branch: finished.branch } : {}),
            ...(finished.codeTargetBranch ? { targetBranch: finished.codeTargetBranch } : {}),
            ...(finished.codeCommitSha ? { commitSha: finished.codeCommitSha } : {}),
          };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
      // Leave `abandonBoundWorkflow` unset here to also verify `createSpecovoWorkflowRuntime` auto-wires it!
    });
    await botControl.start();

    let streamingCardWasOpenDuringSameThreadAbandon = false;
    let resolveSubagentWaitingA!: () => void;
    const subagentWaitingAPromise = new Promise<void>((resolve) => {
      resolveSubagentWaitingA = resolve;
    });

    runtimeRef = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard: {
        ensureProjectDashboard: async () => undefined,
        refreshProjectDashboard: async () => {
          boardRefreshCount += 1;
        },
      },
      botControl,
      models: sb.models,
      lazyChangeIntake: true,
      bashExecutor: async (input) => {
        if (input.command.includes('wait-cross-thread')) {
          resolveSubagentWaitingA();
          return new Promise((resolve) => {
            input.signal?.addEventListener(
              'abort',
              () => resolve({ exitCode: 130, stdout: '', stderr: 'aborted' }),
              { once: true },
            );
          });
        }
        if (input.command.trim().startsWith('specovo-bot ')) {
          const token = input.env?.SPECOVO_BOT_TOKEN;
          const claims = token ? botControl.verifyTurnToken(token) : undefined;
          if (!claims) {
            return { exitCode: 1, stdout: '', stderr: 'Invalid turn token' };
          }
          const argv = input.command.trim().split(/\s+/).slice(1);
          const res = await botControl.executeArgs(claims, argv);
          if (argv[0] === 'finish' && argv.includes('--abandon') && argv.length === 2) {
            const activeCard = runtimeRef.gate
              .getStreamingCardRegistry()
              .get('finish-cli-proj', claims.threadId);
            const activeCardId = activeCard?.getCardId();
            streamingCardWasOpenDuringSameThreadAbandon = Boolean(
              activeCard &&
                activeCardId &&
                sb.feishu.cards.get(activeCardId)?.config?.streaming_mode === true,
            );
          }
          return {
            exitCode: res.ok ? 0 : 1,
            stdout: res.stdout,
            stderr: res.stderr ?? '',
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    try {
      // Help text lists both clean forms and omits `--commit`
      const helpRes = await botControl.executeArgs(
        {
          scope: 'bound_group',
          projectId: 'finish-cli-proj',
          senderId: 'ou_member_1',
          chatId: 'oc_export_group',
          threadId: 'omt_help',
          rootMessageId: 'om_help',
          messageId: 'om_help',
          exp: Date.now() + 60_000,
        },
        ['finish', '--help'],
      );
      expect(helpRes.ok).toBe(true);
      expect(helpRes.stdout).toContain('finish [--branch <target-branch>] [--workflow <slug>]');
      expect(helpRes.stdout).toContain('finish --no-merge [--workflow <slug>]');
      expect(helpRes.stdout).toContain('finish --abandon [--workflow <slug>]');
      expect(helpRes.stdout).not.toContain('--project <project>');
      expect(helpRes.stdout).not.toContain('init <project>');
      expect(helpRes.stdout).not.toContain('--commit');

      const dmHelpRes = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_help',
          messageId: 'om_dm_help',
          exp: Date.now() + 60_000,
        },
        ['--help'],
      );
      expect(dmHelpRes.ok).toBe(true);
      expect(dmHelpRes.stdout).toContain('--project <project>');
      expect(dmHelpRes.stdout).not.toContain('init <project>');
      expect(dmHelpRes.stdout).not.toContain('start <workflow-slug>');

      // Long-running turn token TTL (> 15 minutes): newly signed tokens remain valid well past 15m
      const signedLongTurnToken = botControl.signTurnToken({
        scope: 'bound_group',
        projectId: 'finish-cli-proj',
        senderId: 'ou_member_1',
        chatId: 'oc_export_group',
        threadId: 'omt_help',
        rootMessageId: 'om_help',
        messageId: 'om_help',
      });
      const verifiedClaims = botControl.verifyTurnToken(signedLongTurnToken);
      expect(verifiedClaims).toBeDefined();
      expect(verifiedClaims!.exp - Date.now()).toBeGreaterThan(60 * 60_000);

      // ---------------------------------------------------------------------
      // (a) Same-thread `specovo-bot finish --abandon` executed mid-turn by Orchestrator:
      //     - Deletes worktree + branch
      //     - Detaches thread (so a new `specovo-bot start` works immediately in same thread)
      //     - Tombstones + Unpins Workflow Card, refreshes Project Board
      //     - Does NOT post Merged broadcast
      //     - Does NOT interrupt caller thread's active streaming reply card!
      // ---------------------------------------------------------------------
      const threadAClaims = {
        scope: 'bound_group' as const,
        projectId: 'finish-cli-proj',
        senderId: 'ou_member_1',
        chatId: 'oc_export_group',
        threadId: 'omt_same_1',
        rootMessageId: 'om_same_root_1',
        messageId: 'om_same_root_1',
        exp: Date.now() + 60_000,
      };
      const startSame = await botControl.executeArgs(threadAClaims, ['start', 'same-thread-wf']);
      expect(startSame.ok).toBe(true);
      const sameWfBefore = sb.store.readWorkflowState('finish-cli-proj', 'same-thread-wf');
      expect(sameWfBefore.progressCardId).toBeTruthy();
      expect(sameWfBefore.progressMessageId).toBeTruthy();
      await expect(
        fs.access(sb.store.paths.worktreeDir('finish-cli-proj', 'same-thread-wf')),
      ).resolves.toBeUndefined();

      // Verify standalone unwired BotControlServer returns unavailable error on abandon
      const unwiredRes = await unwiredBotControl.executeArgs(threadAClaims, [
        'finish',
        '--abandon',
      ]);
      expect(unwiredRes.ok).toBe(false);
      expect(unwiredRes.stderr).toContain('Workflow abandon handler is unavailable.');

      const refreshesBeforeSame = boardRefreshCount;
      const dmCountBeforeSame = sb.feishu.dmMessages.length;

      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'specovo-bot finish --abandon' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Workflow `same-thread-wf` has been abandoned cleanly.'),
      ]);

      await runtimeRef.handleRoutedTurn({
        projectId: 'finish-cli-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_same_1',
        rootMessageId: 'om_same_root_1',
        messageId: 'om_same_msg_2',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Please abandon this workflow.',
        rawText: '@SpecOvO Please abandon this workflow.',
        timestamp: new Date().toISOString(),
      });

      // Caller streaming card stayed open mid-turn and delivered the post-tool reply cleanly!
      expect(streamingCardWasOpenDuringSameThreadAbandon).toBe(true);
      const replyCardsForSame = sb.feishu.threadReplies
        .filter((r) => r.replyToMessageId === 'om_same_msg_2' && r.cardId)
        .map((r) => JSON.stringify(sb.feishu.cards.get(r.cardId!)));
      expect(
        replyCardsForSame.some((raw) =>
          raw.includes('Workflow `same-thread-wf` has been abandoned cleanly.'),
        ),
      ).toBe(true);

      // Worktree & temporary branch deleted
      await expect(
        fs.access(sb.store.paths.worktreeDir('finish-cli-proj', 'same-thread-wf')),
      ).rejects.toThrow();
      const branchesAfterSame = await runGit(sb.targetRepoPath, [
        'branch',
        '--list',
        'specovo/same-thread-wf',
      ]);
      expect(branchesAfterSame.stdout.trim()).toBe('');

      // WorkflowState updated to `abandoned`, Workflow Card tombstoned & unpinned, Project Board refreshed
      expect(sb.store.readWorkflowState('finish-cli-proj', 'same-thread-wf').stage).toBe(
        'abandoned',
      );
      const sameProgressCard = sb.feishu.cards.get(sameWfBefore.progressCardId!)!;
      expect(sameProgressCard.body.elements).toHaveLength(2);
      expect(JSON.stringify(sameProgressCard)).toContain('Worktree deleted');
      expect(sb.feishu.unpinnedMessageIds).toContain(sameWfBefore.progressMessageId);
      expect(boardRefreshCount).toBeGreaterThan(refreshesBeforeSame);

      // Zero Merged delivery broadcast posted to main chat!
      expect(sb.feishu.dmMessages.slice(dmCountBeforeSame)).toHaveLength(0);

      // No active workflow remains on thread -> same-thread `finish --abandon` now tells user to pass `--workflow <slug>`
      const emptySameAbandon = await botControl.executeArgs(threadAClaims, ['finish', '--abandon']);
      expect(emptySameAbandon.ok).toBe(false);
      expect(emptySameAbandon.stderr).toBe(
        'No active workflow is attached to this thread. Pass `--workflow <slug>` to abandon a specific unfinished workflow in this project (run `specovo-bot status` to list active workflows).',
      );

      // Thread is detached -> immediately starting a brand-new workflow in the SAME thread succeeds!
      const startFollowup = await botControl.executeArgs(threadAClaims, [
        'start',
        'same-thread-followup',
      ]);
      expect(startFollowup.ok).toBe(true);
      await expect(
        fs.access(sb.store.paths.worktreeDir('finish-cli-proj', 'same-thread-followup')),
      ).resolves.toBeUndefined();

      // ---------------------------------------------------------------------
      // (b) Cross-thread `specovo-bot finish --abandon <other-slug>` from Thread B
      //     + RBAC (non-requester Member denied; requester, Maintainer, Global Admin DM allowed)
      //     + Interrupts Thread A's live subagent & open streaming card
      // ---------------------------------------------------------------------
      // Spawn a running subagent on Thread A (`same-thread-followup`) so an open streaming card exists
      sb.fauxOrch.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('subagent_spawn', {
              description: 'Long running task on Thread A',
              task: 'Run wait-cross-thread',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('Spawned Thread A subagent.'),
      ]);
      sb.fauxAuditor.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'wait-cross-thread' })],
          { stopReason: 'toolUse' },
        ),
      ]);

      await runtimeRef.handleRoutedTurn({
        projectId: 'finish-cli-proj',
        chatId: 'oc_export_group',
        threadId: 'omt_same_1',
        rootMessageId: 'om_same_root_1',
        messageId: 'om_same_msg_3',
        senderId: 'ou_member_1',
        senderRole: 'Member',
        isBotMention: true,
        isInitialization: false,
        text: 'Start coding in Thread A',
        rawText: '@SpecOvO Start coding in Thread A',
        timestamp: new Date().toISOString(),
      });
      await subagentWaitingAPromise;

      const openThreadACardId = runtimeRef.gate
        .getStreamingCardRegistry()
        .get('finish-cli-proj', 'omt_same_1')!
        .getCardId()!;
      expect(sb.feishu.cards.get(openThreadACardId)!.config?.streaming_mode).toBe(true);

      // CLI validation guards
      const badCombo = await botControl.executeArgs(threadAClaims, [
        'finish',
        '--abandon',
        '--branch',
        'develop',
      ]);
      expect(badCombo.ok).toBe(false);
      expect(badCombo.stderr).toContain('--abandon');

      const badNoMergeCombo = await botControl.executeArgs(threadAClaims, [
        'finish',
        '--no-merge',
        '--branch',
        'develop',
      ]);
      expect(badNoMergeCombo.ok).toBe(false);
      expect(badNoMergeCombo.stderr).toContain('--no-merge');

      const badAbandonNoMergeCombo = await botControl.executeArgs(threadAClaims, [
        'finish',
        '--abandon',
        '--no-merge',
      ]);
      expect(badAbandonNoMergeCombo.ok).toBe(false);
      expect(badAbandonNoMergeCombo.stderr).toContain('mutually exclusive');
      // Passing `--project` inside `bound_group` is rejected across commands (even when passing the same project name)
      const badSameProjectInGroup = await botControl.executeArgs(threadAClaims, [
        'status',
        '--project',
        'finish-cli-proj',
      ]);
      expect(badSameProjectInGroup.ok).toBe(false);
      expect(badSameProjectInGroup.stderr).toContain('Global Admin Direct Messages');

      const badCrossProject = await botControl.executeArgs(threadAClaims, [
        'finish',
        '--abandon',
        'same-thread-followup',
        '--project',
        'other-proj',
      ]);
      expect(badCrossProject.ok).toBe(false);
      expect(badCrossProject.stderr).toContain('Global Admin Direct Messages');

      // `specovo-bot status` in bound group highlights `currentThreadWorkflow` for this thread vs idle threads
      const statusInThreadA = await botControl.executeArgs(threadAClaims, ['status']);
      expect(statusInThreadA.ok).toBe(true);
      expect(
        (JSON.parse(statusInThreadA.stdout) as { project: { currentThreadWorkflow: string | null } })
          .project.currentThreadWorkflow,
      ).toBe('same-thread-followup');

      // Non-group outsider in Thread B is DENIED
      const threadBOutsiderClaims = {
        scope: 'bound_group' as const,
        projectId: 'finish-cli-proj',
        senderId: 'ou_outsider',
        chatId: 'oc_export_group',
        threadId: 'omt_thread_b',
        rootMessageId: 'om_b_root',
        messageId: 'om_b_root',
        exp: Date.now() + 60_000,
      };
      const deniedOutsiderAbandon = await botControl.executeArgs(threadBOutsiderClaims, [
        'finish',
        '--abandon',
        'same-thread-followup',
      ]);
      expect(deniedOutsiderAbandon.ok).toBe(false);
      expect(deniedOutsiderAbandon.stderr).toContain('Permission denied');

      // Non-admin DM is DENIED
      const nonAdminDmAbandon = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_member_1',
          chatId: 'oc_p2p_member',
          threadId: 'oc_p2p_member',
          rootMessageId: 'om_dm_m1',
          messageId: 'om_dm_m1',
          exp: Date.now() + 60_000,
        },
        ['finish', '--abandon', 'same-thread-followup', '--project', 'finish-cli-proj'],
      );
      expect(nonAdminDmAbandon.ok).toBe(false);
      expect(nonAdminDmAbandon.stderr).toContain('Global Admin');

      // Global Admin DM without <workflow-slug> asks for `<workflow-slug> --project <project>`
      const dmMissingSlug = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_a1',
          messageId: 'om_dm_a1',
          exp: Date.now() + 60_000,
        },
        ['finish', '--abandon', '--project', 'finish-cli-proj'],
      );
      expect(dmMissingSlug.ok).toBe(false);
      expect(dmMissingSlug.stderr).toContain('--workflow <slug>');

      // Bound-group Member (`ou_member_2`, NOT the original requester) succeeds cross-thread,
      // interrupting Thread A's running subagent & streaming card!
      const followupBefore = sb.store.readWorkflowState('finish-cli-proj', 'same-thread-followup');
      const crossThreadReqRes = await botControl.executeArgs(
        { ...threadBOutsiderClaims, senderId: 'ou_member_2' },
        ['finish', '--abandon', 'same-thread-followup'],
      );
      expect(crossThreadReqRes.ok).toBe(true);
      expect(JSON.parse(crossThreadReqRes.stdout)).toEqual({
        ok: true,
        project: 'finish-cli-proj',
        workflow: 'same-thread-followup',
        stage: 'abandoned',
        crossThread: true,
      });

      // Thread A's streaming card is sealed & its subagent is stopped!
      expect(
        runtimeRef.gate.getStreamingCardRegistry().get('finish-cli-proj', 'omt_same_1'),
      ).toBeUndefined();
      expect(sb.feishu.cards.get(openThreadACardId)!.config?.streaming_mode).toBe(false);
      expect(
        runtimeRef.orchestrator
          .getThreadSubagentStatuses('finish-cli-proj', 'omt_same_1')
          .every((s) => s.status === 'stopped'),
      ).toBe(true);
      await expect(
        fs.access(sb.store.paths.worktreeDir('finish-cli-proj', 'same-thread-followup')),
      ).rejects.toThrow();
      expect(sb.feishu.unpinnedMessageIds).toContain(followupBefore.progressMessageId);
      expect(sb.feishu.cards.get(followupBefore.progressCardId!)!.body.elements).toHaveLength(2);

      // Already-abandoned workflow cannot be abandoned again
      const terminalAgain = await botControl.executeArgs(
        { ...threadBOutsiderClaims, senderId: 'ou_maint_a' },
        ['finish', '--abandon', 'same-thread-followup'],
      );
      expect(terminalAgain.ok).toBe(false);
      expect(terminalAgain.stderr).toContain('already "abandoned"');

      // Project Maintainer can abandon another member's workflow (even from `merging` stage!) cross-thread
      await botControl.executeArgs(threadAClaims, ['start', 'maint-abandon-merging']);
      sb.store.updateWorkflowState('finish-cli-proj', 'maint-abandon-merging', (cur) => ({
        ...cur,
        stage: 'merging',
      }));
      const maintCrossRes = await botControl.executeArgs(
        { ...threadBOutsiderClaims, senderId: 'ou_maint_a' },
        ['finish', '--abandon', 'maint-abandon-merging'],
      );
      expect(maintCrossRes.ok).toBe(true);
      expect(JSON.parse(maintCrossRes.stdout)).toEqual({
        ok: true,
        project: 'finish-cli-proj',
        workflow: 'maint-abandon-merging',
        stage: 'abandoned',
        crossThread: true,
      });
      expect(sb.store.readWorkflowState('finish-cli-proj', 'maint-abandon-merging').stage).toBe(
        'abandoned',
      );

      // Global Admin DM (`ou_admin_root`, neither requester nor Project Maintainer) can abandon with `--project`!
      await botControl.executeArgs(threadAClaims, ['start', 'admin-dm-abandon']);
      const adminDmRes = await botControl.executeArgs(
        {
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_p2p_admin',
          threadId: 'oc_p2p_admin',
          rootMessageId: 'om_dm_a2',
          messageId: 'om_dm_a2',
          exp: Date.now() + 60_000,
        },
        ['finish', '--abandon', 'admin-dm-abandon', '--project', 'finish-cli-proj'],
      );
      expect(adminDmRes.ok).toBe(true);
      expect(JSON.parse(adminDmRes.stdout)).toEqual({
        ok: true,
        project: 'finish-cli-proj',
        workflow: 'admin-dm-abandon',
        stage: 'abandoned',
        crossThread: true,
      });
      expect(sb.store.readWorkflowState('finish-cli-proj', 'admin-dm-abandon').stage).toBe(
        'abandoned',
      );

      // ---------------------------------------------------------------------
      // (c) Normal `specovo-bot finish` (ZERO flags!) auto-detects target branch & commit SHA from Git
      // ---------------------------------------------------------------------
      const expectedHeadSha = (
        await runGit(sb.targetRepoPath, ['rev-parse', 'HEAD'])
      ).stdout.trim();

      const startNormal = await botControl.executeArgs(threadAClaims, ['start', 'zero-flag-merge']);
      expect(startNormal.ok).toBe(true);
      sb.store.updateWorkflowState('finish-cli-proj', 'zero-flag-merge', (cur) => ({
        ...cur,
        stage: 'merging',
        approvalState: {
          ...cur.approvalState,
          gate1: {
            status: 'approved',
            approved: true,
            approvedBy: 'ou_maint_a',
            approvedByName: 'Maint A',
            approvedAt: new Date().toISOString(),
          },
        },
      }));

      const zeroFlagFinish = await botControl.executeArgs(threadAClaims, ['finish']);
      expect(zeroFlagFinish.ok).toBe(true);
      const zeroFlagParsed = JSON.parse(zeroFlagFinish.stdout) as {
        ok: boolean;
        workflow: string;
        stage: string;
        targetBranch?: string;
        commitSha?: string;
      };
      expect(zeroFlagParsed).toEqual({
        ok: true,
        workflow: 'zero-flag-merge',
        stage: 'merged',
        targetBranch: 'develop',
        commitSha: expectedHeadSha,
      });
      const mergedFinalState = sb.store.readWorkflowState('finish-cli-proj', 'zero-flag-merge');
      expect(mergedFinalState.stage).toBe('merged');
      expect(mergedFinalState.codeTargetBranch).toBe('develop');
      expect(mergedFinalState.codeCommitSha).toBe(expectedHeadSha);

      // Backward-compat: `--commit <sha>` is still silently accepted when `--abandon` is NOT set
      const startCompat = await botControl.executeArgs(threadAClaims, ['start', 'compat-commit-wf']);
      expect(startCompat.ok).toBe(true);
      sb.store.updateWorkflowState('finish-cli-proj', 'compat-commit-wf', (cur) => ({
        ...cur,
        stage: 'merging',
        approvalState: {
          ...cur.approvalState,
          gate1: {
            status: 'approved',
            approved: true,
            approvedBy: 'ou_maint_a',
            approvedByName: 'Maint A',
            approvedAt: new Date().toISOString(),
          },
        },
      }));
      const compatFinish = await botControl.executeArgs(threadAClaims, [
        'finish',
        '--commit',
        expectedHeadSha,
      ]);
      expect(compatFinish.ok).toBe(true);

      // ---------------------------------------------------------------------
      // (d) Concurrent cross-thread `(projectId, slug)` start race guard,
      //     unmerged `finish` fail-closed ancestry check, `--no-merge` `Finished`
      //     (preserving `specovo/<slug>`), idle-thread missing `--workflow` hint,
      //     and cross-thread `finished -> merged` upgrade!
      // ---------------------------------------------------------------------
      const threadC1Claims = {
        ...threadAClaims,
        threadId: 'omt_race_c1',
        rootMessageId: 'om_race_c1',
        messageId: 'om_race_c1',
      };
      const threadC2Claims = {
        ...threadAClaims,
        threadId: 'omt_race_c2',
        rootMessageId: 'om_race_c2',
        messageId: 'om_race_c2',
      };
      const [race1, race2] = await Promise.all([
        botControl.executeArgs(threadC1Claims, ['start', 'concurrent-race-slug']),
        botControl.executeArgs(threadC2Claims, ['start', 'concurrent-race-slug']),
      ]);
      expect([race1.ok, race2.ok].sort()).toEqual([false, true]);
      const raceWinnerClaims = race1.ok ? threadC1Claims : threadC2Claims;
      const raceLoserClaims = race1.ok ? threadC2Claims : threadC1Claims;

      // Author an unmerged commit inside `worktrees/concurrent-race-slug/`
      const raceWtPath = sb.store.paths.worktreeDir('finish-cli-proj', 'concurrent-race-slug');
      await fs.writeFile(path.join(raceWtPath, 'feature.txt'), 'unmerged-work\n', 'utf8');
      await runGit(raceWtPath, ['add', 'feature.txt']);
      await runGit(raceWtPath, ['commit', '-m', 'sync(concurrent-race-slug): synced on branch']);
      const raceBranchSha = (await runGit(raceWtPath, ['rev-parse', 'HEAD'])).stdout.trim();

      // Calling `specovo-bot finish` BEFORE merging into `develop` MUST fail closed without deleting worktree or branch!
      const prematureFinish = await botControl.executeArgs(raceWinnerClaims, [
        'finish',
        '--branch',
        'develop',
      ]);
      expect(prematureFinish.ok).toBe(false);
      expect(prematureFinish.stderr).toContain('has not been merged into "develop" yet');
      expect(prematureFinish.stderr).toContain('--no-merge');
      await expect(fs.access(raceWtPath)).resolves.toBeUndefined();

      // Calling `specovo-bot finish --no-merge` deletes `<worktree>`, preserves `specovo/concurrent-race-slug`,
      // transitions to `stage: "finished"`, and broadcasts turquoise `Finished`!
      const broadcastsBeforeNoMerge = sb.feishu.dmMessages.length;
      const noMergeFinish = await botControl.executeArgs(raceWinnerClaims, [
        'finish',
        '--no-merge',
      ]);
      expect(noMergeFinish.ok).toBe(true);
      expect(JSON.parse(noMergeFinish.stdout)).toEqual({
        ok: true,
        workflow: 'concurrent-race-slug',
        stage: 'finished',
        branch: 'specovo/concurrent-race-slug',
        commitSha: raceBranchSha,
      });
      await expect(fs.access(raceWtPath)).rejects.toThrow();
      expect(
        (
          await runGit(sb.targetRepoPath, [
            'rev-parse',
            'refs/heads/specovo/concurrent-race-slug',
          ])
        ).stdout.trim(),
      ).toBe(raceBranchSha);
      expect(
        sb.store.readWorkflowState('finish-cli-proj', 'concurrent-race-slug').stage,
      ).toBe('finished');
      expect(sb.feishu.dmMessages.length).toBe(broadcastsBeforeNoMerge + 1);
      const finishedBroadcastCard = sb.feishu.cards.get(
        sb.feishu.dmMessages.at(-1)!.cardId,
      );
      expect(JSON.stringify(finishedBroadcastCard)).toContain('Finished');
      expect(JSON.stringify(finishedBroadcastCard)).toContain('specovo/concurrent-race-slug');

      // Calling `specovo-bot finish` without `--workflow` in the now-idle thread fails closed and hints `--workflow concurrent-race-slug`
      const missingWfAfterNoMerge = await botControl.executeArgs(raceWinnerClaims, [
        'finish',
        '--branch',
        'develop',
      ]);
      expect(missingWfAfterNoMerge.ok).toBe(false);
      expect(missingWfAfterNoMerge.stderr).toContain('--workflow <slug>');
      expect(missingWfAfterNoMerge.stderr).toContain('--workflow concurrent-race-slug');

      // Now merge `specovo/concurrent-race-slug` into `develop` in Git and upgrade `finished -> merged` from another thread!
      await runGit(sb.targetRepoPath, ['checkout', 'develop']);
      await runGit(sb.targetRepoPath, [
        'merge',
        '--no-ff',
        '-m',
        'Merge specovo/concurrent-race-slug',
        'specovo/concurrent-race-slug',
      ]);
      const landedMergeSha = (await runGit(sb.targetRepoPath, ['rev-parse', 'HEAD'])).stdout.trim();

      const upgradeToMerged = await botControl.executeArgs(raceLoserClaims, [
        'finish',
        '--workflow',
        'concurrent-race-slug',
        '--branch',
        'develop',
      ]);
      expect(upgradeToMerged.ok).toBe(true);
      expect(JSON.parse(upgradeToMerged.stdout)).toEqual({
        ok: true,
        project: 'finish-cli-proj',
        workflow: 'concurrent-race-slug',
        stage: 'merged',
        targetBranch: 'develop',
        commitSha: landedMergeSha,
        crossThread: true,
      });
      expect(
        sb.store.readWorkflowState('finish-cli-proj', 'concurrent-race-slug').stage,
      ).toBe('merged');
      const branchCheckAfterUpgrade = await runGit(
        sb.targetRepoPath,
        ['rev-parse', '--verify', 'refs/heads/specovo/concurrent-race-slug'],
        { allowFailure: true },
      );
      expect(branchCheckAfterUpgrade.exitCode).not.toBe(0);
      expect(JSON.parse(compatFinish.stdout)).toMatchObject({
        ok: true,
        workflow: 'compat-commit-wf',
        stage: 'merged',
        targetBranch: 'develop',
        commitSha: expectedHeadSha,
      });
    } finally {
      await runtimeRef.dispose();
      await botControl.close();
      await unwiredBotControl.close();
    }
  }, 30_000);

  it('places BotControlServer socket under SPECOVO_HOME/run/ (with dead-PID cleanup, sun_path fallback, and bwrap DM control access), rejects reserved slug "tmp", and allows card approval --file & screenshots from artifacts/tmp/', async () => {
    const sb = await createWorkflowTestSandbox({
      projectId: 'run-sock-proj',
      baseBranch: 'develop',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });

    // Seed a stale dead-PID socket file in `run/` and active-streams sibling to verify startup cleanup & masking
    await fs.mkdir(sb.store.paths.runDir, { recursive: true, mode: 0o700 });
    const staleDeadSock = path.join(sb.store.paths.runDir, 'bot-2147483640-deadbeefcafe.sock');
    await fs.writeFile(staleDeadSock, '', 'utf8');
    await fs.writeFile(sb.store.paths.activeStreamsPath, '{"streams":[]}\n', { mode: 0o600 });

    const configPanel = new ConfigPanelController({
      store: sb.store,
      getClient: () => sb.feishu.client,
    });
    const dashboard = new ProjectDashboardController({
      store: sb.store,
      getClient: () => sb.feishu.client,
      getBotName: () => 'SpecOvO',
    });

    let runtimeRef!: ReturnType<typeof createSpecovoWorkflowRuntime>;
    const botControl = new BotControlServer({
      store: sb.store,
      configPanel,
      dashboard,
      submitApprovalCard: (input) => runtimeRef.gate.submitApprovalCard(input),
      startBoundWorkflow: async (req) => {
        const started = await runtimeRef.gate.startWorkflowIntake({
          projectId: req.projectId,
          slug: req.slug,
          threadId: req.threadId,
          rootMessageId: req.rootMessageId,
          requesterId: req.senderId,
        });
        return {
          ok: true,
          slug: started.slug,
          worktreePath: runtimeRef.worktreeManager.getWorktreePath(req.projectId, started.slug),
        };
      },
    });

    const sockPath = await botControl.start();
    runtimeRef = createSpecovoWorkflowRuntime({
      store: sb.store,
      getClient: () => sb.feishu.client,
      dashboard,
      botControl,
      models: sb.models,
      lazyChangeIntake: true,
    });

    try {
      // 1. Socket lives inside `SPECOVO_HOME/run/` with `0600` permissions (never directly in world-shared `/tmp`), and dead-PID socket was pruned
      expect(sockPath.startsWith(`${sb.store.paths.runDir}${path.sep}`)).toBe(true);
      const sockStat = await fs.stat(sockPath);
      expect(sockStat.mode & 0o777).toBe(0o600);
      await expect(fs.access(staleDeadSock)).rejects.toThrow();

      // 2. Long `SPECOVO_HOME` exceeding 100-byte `sun_path` safely falls back to a `0700` short dir and cleans up on `close()`
      const deepHome = path.join(
        sb.tempRoot,
        'deep-nest-segment-alpha-0123456789',
        'deep-nest-segment-beta-0123456789',
        'deep-nest-segment-gamma-0123456789',
      );
      const deepStore = new (sb.store.constructor as typeof import('../../src/storage/index.js').SpecovoStore)({
        homeDir: deepHome,
      });
      await deepStore.initialize();
      const fallbackControl = new BotControlServer({
        store: deepStore,
        configPanel,
        dashboard,
      });
      const fallbackSock = await fallbackControl.start();
      expect(Buffer.byteLength(fallbackSock, 'utf8')).toBeLessThanOrEqual(100);
      expect((await fs.stat(path.dirname(fallbackSock))).mode & 0o777).toBe(0o700);
      await fallbackControl.close();
      await expect(fs.access(fallbackSock)).rejects.toThrow();
      await expect(fs.access(path.dirname(fallbackSock))).rejects.toThrow();

      // 3. `executeScopedControlBash` reaches `SPECOVO_HOME/run/bot-*.sock` inside bwrap while `active-streams.json` and `.env` stay masked
      const dmEnv = {
        SPECOVO_BOT_SOCK: sockPath,
        SPECOVO_BOT_TOKEN: botControl.signTurnToken({
          scope: 'dm',
          senderId: 'ou_admin_root',
          chatId: 'oc_dm_sock',
          threadId: 'dm_sock_1',
          rootMessageId: 'om_dm_1',
          messageId: 'om_dm_1',
        }),
      };
      const dmStatus = await executeScopedControlBash({
        specovoHome: sb.specovoHome,
        turnEnv: dmEnv,
        command: `test -S "$SPECOVO_BOT_SOCK" && ! test -e ${JSON.stringify(sb.store.paths.activeStreamsPath)} && ! test -e ${JSON.stringify(sb.store.paths.dotEnvPath)} && echo "RUN_SOCK_ISOLATED"`,
      });
      if (!isHostNamespaceSeccompBlocked(dmStatus.stderr, dmStatus.exitCode)) {
        expect(dmStatus.exitCode).toBe(0);
        expect(dmStatus.stdout.trim()).toBe('RUN_SOCK_ISOLATED');
      }

      // 4. `specovo-bot start tmp` and `specovo-bot start attachments` are rejected cleanly as reserved slugs
      const projectChatId = sb.store.readProjectConfig('run-sock-proj').chatId!;
      const boundClaims = {
        scope: 'bound_group' as const,
        projectId: 'run-sock-proj',
        senderId: 'ou_member_1',
        chatId: projectChatId,
        threadId: 'omt_tmp_guard_1',
        rootMessageId: 'om_tmp_guard_1',
        messageId: 'om_tmp_guard_1',
        exp: Date.now() + 60_000,
      };
      for (const reservedSlug of ['tmp', 'attachments'] as const) {
        const reservedRes = await botControl.executeArgs(boundClaims, ['start', reservedSlug]);
        expect(reservedRes.ok).toBe(false);
        expect(reservedRes.stderr).toContain('reserved');
        expect(reservedRes.stderr).toContain('"tmp"');
        expect(reservedRes.stderr).toContain('"attachments"');
      }

      // 5. `specovo-bot card approval --file` accepts Markdown and screenshots anywhere inside `projects/<project>/artifacts/` (`artifacts/`, `artifacts/attachments/`, `artifacts/tmp/`) while rejecting sibling project escapes
      const startedRes = await botControl.executeArgs(boundClaims, ['start', 'feat-scratch-card']);
      expect(startedRes.ok).toBe(true);

      const { artifactsDir, attachmentsDir, tmpDir: scratchTmpDir } =
        sb.store.ensureProjectArtifactsDirs('run-sock-proj');
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      const scratchShotPath = path.join(scratchTmpDir, 'scratch-proof.png');
      const attachmentShotPath = path.join(attachmentsDir, 'img-a1b2c3d4.png');
      await fs.writeFile(scratchShotPath, pngBytes);
      await fs.writeFile(attachmentShotPath, pngBytes);

      const rootReviewMdPath = path.join(artifactsDir, 'review-feat-scratch-card.md');
      await fs.writeFile(
        rootReviewMdPath,
        [
          '# Unified Artifacts Review Card',
          '',
          'Verify review Markdown and screenshots load cleanly from anywhere under projects/<project>/artifacts/.',
          '',
          '1. Unified artifacts proofs uploaded. Verified via artifacts/tmp/ and artifacts/attachments/. Executed check and captured screenshots.',
          `   ![Scratch proof](${scratchShotPath})`,
          `   ![Attachment proof](${attachmentShotPath})`,
        ].join('\n'),
        'utf8',
      );

      const approvalOk = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'acceptance',
        '--file',
        rootReviewMdPath,
      ]);
      expect(approvalOk.ok).toBe(true);
      expect(JSON.parse(approvalOk.stdout)).toMatchObject({
        ok: true,
        card: 'approval',
        phase: 'acceptance',
        workflow: 'feat-scratch-card',
      });

      // Sibling project `artifacts/tmp/` screenshot escape MUST still be rejected!
      const siblingShotPath = path.join(
        sb.specovoHome,
        'projects',
        'other-proj',
        'artifacts',
        'tmp',
        'stolen.png',
      );
      await fs.mkdir(path.dirname(siblingShotPath), { recursive: true });
      await fs.writeFile(siblingShotPath, pngBytes);
      const badMdPath = path.join(scratchTmpDir, 'review-escape.md');
      await fs.writeFile(
        badMdPath,
        [
          '# Bad Escape',
          '',
          'Attempt cross-project screenshot escape.',
          '',
          `1. Escape attempt.`,
          `   ![Stolen](${siblingShotPath})`,
        ].join('\n'),
        'utf8',
      );
      const approvalEscape = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'acceptance',
        '--file',
        badMdPath,
      ]);
      expect(approvalEscape.ok).toBe(false);
      expect(approvalEscape.stderr).toContain('escapes allowed sandbox directory');

      // Sibling project `--file` Markdown path inside `SPECOVO_HOME` MUST ALSO be rejected even when `SPECOVO_HOME` resides under `/tmp`!
      const siblingMdPath = path.join(
        sb.specovoHome,
        'projects',
        'other-proj',
        'artifacts',
        'tmp',
        'review-other.md',
      );
      await fs.writeFile(
        siblingMdPath,
        '# Sibling Markdown Escape\n\nAttempt cross-project review read.\n\n1. Escape.\n',
        'utf8',
      );
      const siblingFileEscape = await botControl.executeArgs(boundClaims, [
        'card',
        'approval',
        '--phase',
        'plan',
        '--file',
        siblingMdPath,
      ]);
      expect(siblingFileEscape.ok).toBe(false);
      expect(siblingFileEscape.stderr).toContain('Review Markdown file must exist inside');
    } finally {
      await runtimeRef.dispose();
      await botControl.close();
    }
    await expect(fs.access(sockPath)).rejects.toThrow();
  }, 25_000);

  it('isolates instance-scoped auxStopHandler across concurrent runtimes, prunes per-workflow maps on terminal closeout, and shares specovo-bot protocol helpers', async () => {
    expect(SPECOVO_BOT_USAGE).toContain(
      'card approval --phase <plan|acceptance> --file <md-path> [--workflow <slug>]',
    );
    expect(parseStageArgs(['apply', '--note', 'Implementing tasks'])).toEqual({
      ok: true,
      stage: 'apply',
      note: 'Implementing tasks',
    });
    expect(parseStageArgs(['invalid-stage']).ok).toBe(false);
    expect(normalizeFeishuThreadContainerId('thread_om_root_1')).toBe('om_root_1');
    expect(normalizeFeishuThreadContainerId('omt_123')).toBe('omt_123');
    expect(extractThreadPrefixedRootMessageId('thread_om_root_1')).toBe('om_root_1');
    expect(extractThreadPrefixedRootMessageId('omt_123')).toBeUndefined();

    const sbA = await createWorkflowTestSandbox({
      projectId: 'iso-a',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_a'],
      members: ['ou_member_1'],
    });
    const sbB = await createWorkflowTestSandbox({
      projectId: 'iso-b',
      baseBranch: 'main',
      initialized: true,
      maintainers: ['ou_maint_b'],
      members: [],
    });

    let auxCallsA = 0;
    let auxCallsB = 0;
    const runtimeA = createSpecovoWorkflowRuntime({
      store: sbA.store,
      getClient: () => sbA.feishu.client,
      models: sbA.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      auxStopHandler: async () => {
        auxCallsA += 1;
        return { toast: { type: 'info', content: 'Stopped on runtime A' } };
      },
    });
    const runtimeB = createSpecovoWorkflowRuntime({
      store: sbB.store,
      getClient: () => sbB.feishu.client,
      models: sbB.models,
      bashExecutor: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      auxStopHandler: async () => {
        auxCallsB += 1;
        return { toast: { type: 'info', content: 'Stopped on runtime B' } };
      },
    });

    try {
      // 1. `stream.stop` on runtimeA invokes ONLY runtimeA's injected auxStopHandler (zero global Set cross-talk).
      const stopResA = await runtimeA.handleCardAction({
        operator: { open_id: 'ou_admin_root' },
        action: {
          value: {
            action: STREAMING_CARD_ACTIONS.STOP,
            scope: 'dm',
            openId: 'ou_admin_root',
          },
        },
      });
      expect(stopResA.toast?.content).toBe('Stopped on runtime A');
      expect(auxCallsA).toBe(1);
      expect(auxCallsB).toBe(0);

      // 2. Archive tasks.md helpers in `change-package.ts` resolve archived folders cleanly.
      const archiveDir = path.join(
        sbA.targetRepoPath,
        'spec',
        'changes',
        'archive',
        '2026-12-26-prune-check',
      );
      await fs.mkdir(archiveDir, { recursive: true });
      await fs.writeFile(path.join(archiveDir, 'tasks.md'), '- [x] 1.1 Done\n', 'utf8');
      expect(await detectArchivedChangeFolderName(sbA.targetRepoPath, 'prune-check')).toBe(
        '2026-12-26-prune-check',
      );
      const archivedMd = await readWorkflowTasksMarkdown(
        sbA.targetRepoPath,
        path.join(sbA.tempRoot, 'nonexistent-wt'),
        'prune-check',
      );
      expect(archivedMd).toEqual({ found: true, content: '- [x] 1.1 Done\n' });

      // 3. Terminal closeout (`abandonTask` and `finishWorkflow`) prunes `progressCards` and `threadAnchors`.
      await runtimeA.gate.startWorkflowIntake({
        projectId: 'iso-a',
        slug: 'abandon-prune',
        threadId: 'omt_prune_1',
        rootMessageId: 'om_prune_root_1',
        requesterId: 'ou_maint_a',
      });
      expect(runtimeA.gate.getProgressCard('iso-a', 'abandon-prune')).toBeDefined();
      expect(runtimeA.gate.getThreadAnchor('iso-a', 'abandon-prune')).toBe('om_prune_root_1');

      await runtimeA.gate.abandonTask('iso-a', 'abandon-prune', 'ou_maint_a');
      expect(runtimeA.gate.getProgressCard('iso-a', 'abandon-prune')).toBeUndefined();
      expect(runtimeA.gate.getThreadAnchor('iso-a', 'abandon-prune')).toBeUndefined();

      await runtimeA.gate.startWorkflowIntake({
        projectId: 'iso-a',
        slug: 'merge-prune',
        threadId: 'omt_prune_2',
        rootMessageId: 'om_prune_root_2',
        requesterId: 'ou_maint_a',
      });
      expect(runtimeA.gate.getProgressCard('iso-a', 'merge-prune')).toBeDefined();
      expect(runtimeA.gate.getThreadAnchor('iso-a', 'merge-prune')).toBe('om_prune_root_2');

      await runtimeA.gate.finishWorkflow({
        projectId: 'iso-a',
        slug: 'merge-prune',
        operatorId: 'ou_maint_a',
      });
      expect(runtimeA.gate.getProgressCard('iso-a', 'merge-prune')).toBeUndefined();
      expect(runtimeA.gate.getThreadAnchor('iso-a', 'merge-prune')).toBeUndefined();
    } finally {
      await runtimeA.dispose();
      await runtimeB.dispose();
    }
  });
});

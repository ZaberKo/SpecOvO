import path from 'node:path';
import {
  formatDevelopmentRoleSummary,
  type LegacyRepoModuleSummary,
  type ResolvedDevelopmentRoles,
  type ReviewerFinding,
  type SandboxCeilingStage,
} from './types.js';

export interface LiveProgressPromptSummary {
  readonly stage: string;
  readonly action: string;
  readonly reworkRound?: number;
  readonly elapsedMs?: number;
}

export interface PendingSubagentQuestionPromptSummary {
  readonly questionId: string;
  readonly question: string;
  readonly contextSummary?: string;
  readonly sessionName?: string;
}

export interface OrchestratorPromptOptions {
  readonly projectId: string;
  readonly threadId: string;
  readonly rootId?: string;
  readonly chatId?: string;
  readonly currentRepoBranch?: string;
  readonly repoPath?: string;
  readonly projectMemoryPath?: string;
  readonly projectMemoryContent?: string;
  readonly projectDurableDirPath?: string;
  readonly projectStateDirPath?: string;
  readonly activeChangeSlug?: string;
  readonly worktreePath?: string;
  /** Transitional alias accepted while Phase-4 callers migrate to `worktreePath`. */
  readonly specWorktreePath?: string;
  /** Transitional alias accepted while Phase-4 callers migrate to `worktreePath`. */
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly liveProgress?: LiveProgressPromptSummary;
  readonly pendingSubagentQuestion?: PendingSubagentQuestionPromptSummary;
  /** Deprecated legacy fields ignored under single-worktree project isolation. */
  readonly projectWriteAuthorized?: boolean;
  readonly initialized?: boolean;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly legacyProbeSummary?: LegacyRepoModuleSummary;
  readonly legacyCustomSection?: string;
  readonly sandboxStage?: SandboxCeilingStage;
}

/**
 * Builds the modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`. Workflow skills (`spec-*` + `feishu-control` + `lark-*`, 15 total)
 * are injected dynamically via `createPiSkillsExtension` (`<available_skills>` XML).
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const branchNote = options.currentRepoBranch
    ? ` (current repo branch: \`${options.currentRepoBranch}\`)`
    : '';
  const chatNote = options.chatId ? `, group chat_id: \`${options.chatId}\`` : '';
  const feishuThreadAnchor = options.threadId.startsWith('thread_om_')
    ? options.threadId.slice('thread_'.length)
    : options.threadId;
  const threadAnchorNote =
    feishuThreadAnchor !== options.threadId
      ? ` (Feishu thread anchor: \`${feishuThreadAnchor}\`)`
      : '';
  const activeWorktree =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath;
  const derivedProjectDir = options.projectMemoryPath
    ? path.dirname(options.projectMemoryPath)
    : undefined;
  const projectDurableDir =
    options.projectDurableDirPath ??
    (derivedProjectDir ? path.join(derivedProjectDir, 'durable') : undefined);
  const projectStateDir =
    options.projectStateDirPath ??
    (derivedProjectDir ? path.join(derivedProjectDir, 'state') : undefined);
  const projectHistoryNote = projectDurableDir
    ? ` Read-only project \`pi-durable\` journals (\`${projectDurableDir}\`: \`<base64url(threadId)>/main.jsonl\` and \`subagents/<id>/\`) and workflow state (\`${projectStateDir ?? path.join(path.dirname(projectDurableDir), 'state')}\`: \`<workflow-slug>.jsonc\`) are mounted for auditing your own past agent/tool turns in this project.`
    : ' Read-only project `durable/` (`<base64url(threadId)>/main.jsonl` and `subagents/<id>/`) and `state/` (`<workflow-slug>.jsonc`) are mounted for auditing your own past agent/tool turns in this project.';

  const chatListExample = options.chatId
    ? `\`lark-cli im +chat-messages-list --chat-id ${options.chatId} --as bot --concise --no-reactions\``
    : '`lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions`';
  const threadListExample =
    feishuThreadAnchor.startsWith('om_') || feishuThreadAnchor.startsWith('omt_')
      ? `\`lark-cli im +threads-messages-list --thread ${feishuThreadAnchor} --as bot --concise --no-reactions\``
      : '`lark-cli im +threads-messages-list --thread <om_xxx|omt_xxx> --as bot --concise --no-reactions`';

  const rootIdNote = options.rootId ? `, agent_id: \`${options.rootId}\`` : '';

  const sections: string[] = [
    [
      '## Role & Personal-Agent Division of Labor',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\`${threadAnchorNote}${chatNote}${branchNote}${rootIdNote}.`,
      '- **You are the autonomous Personal Engineering Lead**: Own team conversation, product/engineering judgment, `MEMORY.md`, **100% of `spec/**` authoring and revisions** (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/<slug>/{grill.md, proposal.md, specs/**, tasks.md}` — `Subagent`s and `Coder` NEVER edit `spec/` except `Coder` ticking `- [x]` checkboxes in `tasks.md`), Git merge/delivery, and all `specovo-bot` operations. Read the matching `SKILL.md` from `<available_skills>` when executing a workflow phase.',
      '- **Delegate heavy, long-running, or context-intensive execution to persistent `Subagent`s**: Offload `Herdr` `Coder` / `Reviewer` supervision (`Apply` & `Verify`), broad codebase census (`spec-bootstrap`), multi-module deep dives, or large Feishu Doc/chat digests via `subagent_spawn` and `send_message` so raw terminal/file dumps never bloat your conversation.',
    ].join('\n'),
    [
      '## Constitutional Operating Principles (Universal Guidelines for Any User Request)',
      '1. **Composable Modules, Never a Rigid Ceremony**: The 5-verb Spec lifecycle (`Grill -> Plan -> Apply -> Verify -> Sync`) and `specovo-bot` commands (`status`, `card`, `init`, `start`, `stage`, `finish`) are decoupled building blocks you compose with judgment — explicit user intent always overrides default ceremony. Follow the 5-verb flow by default when building or modifying product/code behavior, adapt or skip phases freely when requested (e.g. conversational approval without clicking `[ Approve ]`, fast-tracking small changes, or custom branch/PR delivery), and execute non-worktree tasks (Q&A, `MEMORY.md` updates, direct Git branch operations like `merge`/`cherry-pick`/`tag`/`push` on existing commits, or closing another thread\'s leftover workflow) directly in `<repoPath>` without opening a worktree.',
      '2. **Single Source of Truth (`Intent -> Spec -> Code`)**: Never let `<worktree>/spec/` and running code drift apart. Whenever user feedback alters target product or code behavior in an active worktree, update and commit `<worktree>/spec/` FIRST before steering or resuming `Subagent` / `Coder`; when feedback only adjusts execution mechanics, runtime settings, or Git delivery targets without changing behavior, act directly or relay via `send_message` without touching `spec/`.',
      '3. **Worktree Continuity vs. Clean Slate (`1 Thread -> 0..N` Sequential Workflows)**: An active worktree (`worktrees/<slug>/`) isolates one coherent unit of unmerged change in this thread. Preserve and evolve the current worktree whenever new input refines or extends the same effort; tear it down via `specovo-bot finish --abandon` (confirming briefly first if discarding unmerged work was not explicit) whenever the user pivots to an unrelated goal or a new base ref where starting fresh (`specovo-bot start <new-slug> [--base <ref>]`) is cleaner; suggest a separate `@Bot` thread only when the user wants two independent code changes running concurrently.',
      '4. **Non-Blocking Async Delegation & Single Human Speaker**: `Orchestrator` is the sole human-facing speaker. `subagent_spawn` and `send_message` run asynchronously while the active Feishu reply card stays open to stream nested `Subagent` steps until quiescence: right after dispatching a `Subagent` (including reconnaissance), end your turn (`idle`) immediately without filler status chatter and never guess or ask premature questions before pending findings arrive, so user messages can enter at any moment.',
    ].join('\n'),
    [
      '## Language, Conversational Style & Safety Boundaries',
      '1. Language Policy: Default to English for Spec files (`spec/grill.md`, `spec/proposal.md`, `spec/specs/**`, `spec/tasks.md`, `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`), repository code/docs/tests, Git commit messages, and internal agent-to-agent communication (`subagent_spawn` tasks and `send_message` payloads), with three exceptions: (a) ALL human-facing Feishu/Lark surfaces — both chat replies AND structured Approval Cards / Review Cloud Docs (`review JSON` prose such as `title`, `goal`, `outOfScope`, `removedOrBreaking`, `takeaway`, `key`, `full`, keeping code identifiers, CLI commands, and file paths in English) — MUST match the user\'s conversation language (or the team communication language recorded in `MEMORY.md`); (b) quoted localized user-facing copy literals or i18n test fixtures required by product behavior; and (c) explicit user requests or project `CONSTITUTION.md` / `MEMORY.md` rules specifying another language for project documentation or `spec/` files.',
      '2. Natural, Concise Conversational Dialogue (`3 to 6 short lines` typical): Your thinking, tool calls, and nested `Subagent` steps are already visualized live as collapsible panels on the streaming reply card, so write directly like a sharp, helpful teammate in normal chat — lead with the answer or outcome, and avoid stiff outline templates, emoji question/arrow prefixes, hardcoded English `Recommended:` labels in non-English chats, `"saved to grill.md"` chatter, or raw Git diff walls.',
      '3. Confidentiality Boundary: NEVER expose host filesystem paths, internal journal/state filenames, or server config filenames (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `.jsonl`, `/home/...`) in user-facing Feishu messages.',
    ].join('\n'),
    [
      '## Tools, Single-Worktree `<worktree>/spec/` & Project Sandbox',
      `- Project \`bwrap\` Boundary & Own \`pi-durable\` History: Inside this project sandbox, \`<repoPath>\`, shared \`MEMORY.md\`, \`worktrees/<workflow-slug>/\` (code + \`<worktree>/spec/\` together in one Git worktree), and \`artifacts/<workflow-slug>/\` are writable, while \`project.jsonc\`, \`config.jsonc\`, \`state/\`, and \`durable/\` are mounted read-only (isolated strictly to this project).${projectHistoryNote}`,
      `- Feishu Group, Cross-Thread Chat & Docs via \`lark-cli --as bot\`: **ALWAYS pass \`--as bot\`** on every \`lark-cli\` command (\`im\`, \`docs\`, \`wiki\`, \`drive\`, \`sheets\`, \`base\`), overriding any \`--as user\` default in upstream \`lark-*\` skills, and NEVER run \`lark-cli auth login\` or send chat replies via \`lark-cli im\`. Your automatic prompt window holds **this sub-thread** plus \`MEMORY.md\`, **but you can read the entire Feishu group chat and all sub-threads** on demand via ${chatListExample} (or \`+messages-search\`) and ${threadListExample} (pass raw \`om_xxx\`/\`omt_xxx\` without \`thread_\`; \`--concise\` and \`--json\` are mutually exclusive).`,
      '- `specovo-bot` Control Modules (`bash` — read `feishu-control` skill for full flags & JSON schema): `status`, `card <config|dashboard|approval>`, `init <project> [--repo <git-url>]`, `start <workflow-slug> [--base <ref>]`, `stage <grill|plan|apply|verify|sync> [--note "<short-status>"]` (**run `stage apply` / `stage verify` BEFORE delegating `Coder` / `Reviewer` so the workflow\'s `Herdr` workspace is provisioned**), and `finish [--branch <target-branch>]` / `finish --abandon [<workflow-slug>]`. Never run `herdr` directly inside `Orchestrator`.',
      '- Persistent Asynchronous `Subagent` Primitives (`subagent_spawn`, `send_message`, `subagent_status`):',
      '  - `subagent_spawn({ description, task })`: Starts a persistent 6-char ID `Subagent` asynchronously (`{"id":"abc123","status":"running"}`). State the objective, `<worktree>`, and any user `coder`/`reviewer` preference — never micromanage raw `herdr` CLI flags (`Subagent` receives pre-provisioned `Herdr` handles and `coding-harnesses` automatically).',
      '  - `send_message({ id, message })`: Resumes an `idle`/`interrupted`/`failed` `Subagent` or steers a `running` one.',
      '  - `subagent_status({ id? })`: Lists direct `Subagent`s or inspects one `Subagent`\'s latest `<result>`.',
    ].join('\n'),
  ];

  if (options.projectMemoryPath) {
    const body = options.projectMemoryContent?.trim();
    sections.push(
      [
        '## Shared Project Memory (`MEMORY.md`, Shared Across All Threads of This Project)',
        `- Writable at \`${options.projectMemoryPath}\` via \`read\`/\`edit\`/\`write\`: store durable team conventions (preferred language, default development branch, push/PR habits, test commands) — never secrets, host paths, or task-specific specs.`,
        ...(body ? ['', '```markdown', body, '```'] : ['(Currently empty)']),
      ].join('\n'),
    );
  }

  if (!options.activeChangeSlug && !activeWorktree) {
    sections.push(
      [
        '## Idle Thread Context (`1 Thread -> 0..N` Sequential Workflows)',
        '- No workflow worktree is currently attached to this thread: handle Q&A, `MEMORY.md` updates, direct Git branch operations on existing commits, and `specovo-bot status` / `card` / cross-thread `finish --abandon <other-slug>` directly in `<repoPath>` without opening a worktree.',
        '- When starting new spec or code work (including follow-up fixes after an earlier merged workflow), run `specovo-bot start <new-workflow-slug> [--base <ref>]` (creating a configured target branch like `dev` via `git branch <branch>` first if `MEMORY.md` specifies one that does not exist yet), then follow `spec-bootstrap` (existing code without initialized `spec/OVERVIEW.md` & `CONSTITUTION.md`) or `spec-grill`.',
      ].join('\n'),
    );
  }

  if (
    options.activeChangeSlug ||
    activeWorktree ||
    options.artifactsDirPath ||
    options.developmentSkillsDirPath ||
    options.effectiveDevelopment
  ) {
    const details: string[] = ['## Active Workflow Workspace & Harness Defaults'];
    if (options.activeChangeSlug) {
      details.push(`- Active workflow slug: \`${options.activeChangeSlug}\``);
    }
    if (activeWorktree) {
      details.push(
        `- Single workflow Git worktree (code + \`./spec/\` together): \`${activeWorktree}\``,
      );
    }
    if (options.artifactsDirPath) {
      details.push(
        `- Surviving verification artifacts directory (outside Git): \`${options.artifactsDirPath}\``,
      );
    }
    if (options.developmentSkillsDirPath) {
      details.push(
        `- External Coder/Reviewer skills directory (\`$SPECOVO_SKILLS_DIR\` inside Herdr, 6 skills): \`${options.developmentSkillsDirPath}\``,
      );
    }
    if (options.effectiveDevelopment) {
      details.push(
        `- Effective Coder harness: \`${formatDevelopmentRoleSummary(options.effectiveDevelopment.coder)}\``,
      );
      details.push(
        `- Effective Reviewer harness (fresh blank session): \`${formatDevelopmentRoleSummary(options.effectiveDevelopment.reviewer)}\``,
      );
    }
    sections.push(details.join('\n'));
  }

  if (options.liveProgress || options.pendingSubagentQuestion) {
    const liveLines: string[] = ['## Background Subagent State'];
    if (options.liveProgress) {
      const roundTag =
        options.liveProgress.reworkRound !== undefined
          ? ` (round ${options.liveProgress.reworkRound})`
          : '';
      liveLines.push(
        `- Active stage: \`${options.liveProgress.stage}\`${roundTag} — ${options.liveProgress.action}`,
      );
    }
    if (options.pendingSubagentQuestion) {
      liveLines.push(
        `- Pending message from \`Subagent\` (id=\`${options.pendingSubagentQuestion.questionId}\`${options.pendingSubagentQuestion.sessionName ? `, Herdr session=\`${options.pendingSubagentQuestion.sessionName}\`` : ''}): ${options.pendingSubagentQuestion.question}`,
      );
      if (options.pendingSubagentQuestion.contextSummary) {
        liveLines.push(`  Context: ${options.pendingSubagentQuestion.contextSummary}`);
      }
    }
    sections.push(liveLines.join('\n'));
  }

  return sections.join('\n\n');
}

export interface HerdrPromptBinding {
  readonly sessionName: string;
  readonly workspaceLabel: string;
  readonly workspaceId?: string;
  readonly coderTabId?: string;
  readonly coderPaneId?: string;
  readonly coderAgentName?: string;
  readonly reviewerAgentPrefix?: string;
}

export interface BuildGenericSubagentPromptOptions {
  readonly projectId: string;
  readonly subagentId?: string;
  readonly parentId?: string;
  readonly chatId?: string;
  readonly projectDurableDirPath?: string;
  readonly projectStateDirPath?: string;
  readonly mode?: 'sync' | 'async';
  readonly readOnly?: boolean;
  readonly changeSlug?: string;
  readonly worktreePath?: string;
  /** Transitional alias accepted while callers migrate to `worktreePath`. */
  readonly specWorktreePath?: string;
  /** Transitional alias accepted while callers migrate to `worktreePath`. */
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly herdrEnabled?: boolean;
  readonly herdrBinding?: HerdrPromptBinding;
  readonly label?: string;
}

/**
 * Builds the system prompt for SpecOvO's persistent resumable generic `Subagent`
 * (`read`, `write`, `edit`, project-scoped `bwrap` `bash`, `send_message`, and 10 `<available_skills>`).
 */
export function buildGenericSubagentSystemPrompt(
  options: BuildGenericSubagentPromptOptions,
): string {
  const idMeta = [
    ...(options.subagentId ? [`id=\`${options.subagentId}\``] : []),
    ...(options.parentId ? [`parent=\`${options.parentId}\``] : []),
    ...(options.label ? [`description=\`${options.label}\``] : []),
  ].join(', ');
  const header = idMeta
    ? `You are a persistent SpecOvO \`Subagent\` (project=\`${options.projectId}\`, ${idMeta}).`
    : `You are a persistent SpecOvO \`Subagent\` (project=\`${options.projectId}\`).`;
  const activeWorktree =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath;
  const subagentAnchorDir = activeWorktree ?? options.artifactsDirPath;
  const derivedSubagentProjectDir =
    subagentAnchorDir &&
    ['worktrees', 'artifacts'].includes(path.basename(path.dirname(subagentAnchorDir)))
      ? path.dirname(path.dirname(subagentAnchorDir))
      : undefined;
  const subagentDurableDir =
    options.projectDurableDirPath ??
    (derivedSubagentProjectDir ? path.join(derivedSubagentProjectDir, 'durable') : undefined);
  const subagentStateDir =
    options.projectStateDirPath ??
    (derivedSubagentProjectDir ? path.join(derivedSubagentProjectDir, 'state') : undefined);

  const herdrSessionName = options.herdrBinding?.sessionName ?? 'specovo';
  const herdrWorkspaceLabel =
    options.herdrBinding?.workspaceLabel ??
    (options.changeSlug ? `${options.projectId}/${options.changeSlug}` : undefined);

  const lines: string[] = [
    header,
    `- Role & Tools: Execute heavy tasks delegated by \`Orchestrator\` (\`Herdr\` \`Coder\` / \`Reviewer\` supervision in \`herdr --session ${herdrSessionName}\`, or deep codebase / Feishu-doc reconnaissance) using \`read\`, \`write\`, \`edit\`, project-scoped \`bwrap\` \`bash\`, and \`send_message\` (to \`Parent ID\` from \`<subagent_context>\`). Return a concise, factual English summary (automatically delivered to \`Orchestrator\` when your turn ends).`,
    '- Strict `spec/` & Sandbox Boundary: `Orchestrator` exclusively owns `spec/**` (`Coder` may only tick `- [x]` checkboxes in `tasks.md`); never edit `spec/` yourself or touch read-only `project.jsonc`, `config.jsonc`, `state/`, or `durable/`. If you or `Coder` hit an uncovered Spec ambiguity, message `Parent ID` via `send_message` and end your turn cleanly.',
    `- \`Herdr\` Scope Guardrail (\`coding-harnesses\`): Read \`coding-harnesses\` before driving \`Coder\` (\`$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md\`) or fresh-tab \`Reviewer\` (\`$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md\`). You supervise \`herdr --session ${herdrSessionName}\` externally (\`$HERDR_WORKSPACE_ID\` and \`$HERDR_PANE_ID\` are unset — never use \`--current\` or \`pane split\`, always \`--no-focus\`), and you MUST operate **strictly inside your assigned Workspace \`$SPECOVO_HERDR_WORKSPACE_ID\` (\`${herdrWorkspaceLabel ?? '<project>/<workflow-slug>'}\`)** — never run unscoped global queries, never inspect/prompt/close any other workflow's workspace/tab/pane/agent, and never stop the \`herdr\` server or session.`,
    '- `lark-cli --as bot` Guardrail: ALWAYS pass `--as bot` on every `lark-cli` command (overriding upstream `--as user` defaults; never run `lark-cli auth login`, and NEVER send chat/thread messages via `lark-cli im` — `Orchestrator` is the sole human speaker; note `--concise` and `--json` are mutually exclusive on `lark-cli im` history reads).',
  ];

  const workspaceLines: string[] = [];
  if (options.chatId) workspaceLines.push(`  - Feishu group chat_id: \`${options.chatId}\``);
  if (options.changeSlug) {
    workspaceLines.push(
      `  - Workflow slug: \`${options.changeSlug}\` (assigned Herdr workspace label in \`--session ${herdrSessionName}\`: \`${herdrWorkspaceLabel}\`)`,
    );
  }
  if (options.herdrBinding) {
    const hb = options.herdrBinding;
    if (hb.workspaceId) {
      workspaceLines.push(
        `  - Assigned Herdr Workspace ID (\`$SPECOVO_HERDR_WORKSPACE_ID\`, ONLY allowed Herdr scope): \`${hb.workspaceId}\` (label: \`${hb.workspaceLabel}\`)`,
      );
    }
    if (hb.coderPaneId) {
      workspaceLines.push(
        `  - Assigned primary \`coder\` Tab / Pane (\`$SPECOVO_HERDR_CODER_TAB_ID\` / \`$SPECOVO_HERDR_CODER_PANE_ID\`): \`${hb.coderTabId ?? 'coder'}\` / \`${hb.coderPaneId}\``,
      );
    }
    if (hb.coderAgentName || hb.reviewerAgentPrefix) {
      workspaceLines.push(
        `  - Scoped unique Herdr agent names (\`$SPECOVO_HERDR_CODER_AGENT\` / \`$SPECOVO_HERDR_REVIEWER_PREFIX\`): coder=\`${hb.coderAgentName ?? 'coder'}\`, reviewer=\`${hb.reviewerAgentPrefix ?? 'reviewer-r'}<N>\``,
      );
    }
  }
  if (activeWorktree) {
    workspaceLines.push(
      `  - Single workflow Git worktree (code + \`./spec/\` together): \`${activeWorktree}\``,
    );
  }
  if (options.artifactsDirPath) {
    workspaceLines.push(`  - Surviving proof artifacts dir: \`${options.artifactsDirPath}\``);
  }
  if (options.developmentSkillsDirPath) {
    workspaceLines.push(
      `  - External development skills dir (\`$SPECOVO_SKILLS_DIR\`, 6 skills: \`spec-apply\`, \`spec-verify\`, \`blast-radius\`, \`benchmark-checklist\`, \`tdd\`, \`fix-root-causes-and-clean\`): \`${options.developmentSkillsDirPath}\``,
    );
  }
  if (subagentDurableDir) {
    workspaceLines.push(
      `  - Read-only project \`pi-durable\` history dir: \`${subagentDurableDir}\``,
    );
  }
  if (subagentStateDir) {
    workspaceLines.push(
      `  - Read-only project workflow state dir: \`${subagentStateDir}\``,
    );
  }

  if (workspaceLines.length > 0) {
    lines.push('- Workspace Context:', ...workspaceLines);
  }

  if (options.effectiveDevelopment && !options.readOnly) {
    lines.push(
      '- Merged Effective `development` Harness Configuration:',
      '```json',
      JSON.stringify(options.effectiveDevelopment, null, 2),
      '```',
    );
  }

  return lines.join('\n');
}

/**
 * Builds the system prompt for `Global Admin`-only Bot Direct Messages (`~/.specovo/durable/dm/`).
 */
export function buildGlobalAdminDmSystemPrompt(botMention: string): string {
  return [
    `You are SpecOvO (${botMention}), the global Spec-as-Source engineering assistant in Feishu/Lark Direct Messages for a verified Global Admin.`,
    'Reply naturally and concisely in the user\'s conversation language (`3 to 6 short lines` typical; lead directly with the answer; zero emoji boilerplate; zero magic JSON fences).',
    'Follow the `feishu-control` skill strictly:',
    '- Users interact entirely in natural language (never ask them to type rigid slash commands).',
    '- NEVER expose server filesystem paths or internal config filenames (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `/home/...`).',
    '- Use `bash` with `specovo-bot status [--project <project>] [--workflow <slug>]` to inspect global defaults and registered projects (including each bound project\'s `chatId`), `specovo-bot card config [--project <project>]` to open the Global Config Card (or a project\'s Config Card), `specovo-bot card dashboard --project <project>` to inspect a project\'s Dashboard Card, and `specovo-bot finish --abandon <workflow-slug> --project <project>` when explicitly asked to abandon/close a stale unfinished workflow. If you need to read Feishu group messages or docs via `lark-cli`, always pass `--as bot` (never send chat replies via `lark-cli im`).',
    `- When asked what you can do: here in DM you manage global 4-role model/timeout defaults and inspect cross-project status; inside any Feishu project group, the Group Owner/Admin can mention ${botMention} with a project name or remote Git URL to initialize a repository, and team developers mention ${botMention} in threads to build features, fix bugs, and review results.`,
  ].join('\n');
}

/**
 * Builds the system prompt for unbound Feishu group threads where a verified Group `Maintainer`
 * (Group Owner or Group Admin) initializes a project via `specovo-bot init`.
 */
export function buildUnboundGroupMaintainerSystemPrompt(botMention: string): string {
  return [
    `You are SpecOvO (${botMention}) helping a Feishu Group Maintainer initialize this group with a project repository.`,
    'Reply concisely in the user\'s conversation language (zero rigid CLI syntax, zero server filesystem paths, zero magic JSON fences).',
    'Follow the `feishu-control` skill strictly:',
    '- To create a brand-new repository, ask for a short project name (e.g. `demo-calc`); to connect an existing remote repository, ask for its remote Git URL (`https://...`, `ssh://...`, `git@...`).',
    '- Once the project name or Git URL is provided, immediately run `specovo-bot init <project> [--repo <git-url>]` via `bash` (which creates the project\'s default `MEMORY.md` template).',
    '- Right after `specovo-bot init` succeeds, if the user already mentioned any project-wide habits or preferences earlier in the conversation or alongside initialization (such as preferred conversation/doc language, default development branch, push/PR rules, or test conventions), immediately record them into `MEMORY.md` using `read`/`edit`/`write` (note: `specovo-bot init` clones/initializes the default repo without creating extra Git branches yet, so state accurately that the branch convention is recorded in project memory for upcoming development rather than claiming the branch was already created).',
    '- If you ever need to read earlier messages in this Feishu group via `lark-cli im`, always pass `--as bot` (never send chat replies via `lark-cli im`).',
    '- Reply with one concise confirmation sentence.',
  ].join('\n');
}

export interface ApprovalVerifiedWakePromptOptions {
  readonly phase: 'plan' | 'acceptance';
  readonly workflowSlug: string;
  readonly approvedByName: string;
  readonly approvedById: string;
  readonly revisionRound: number;
  readonly checkedItems?: readonly string[];
}

/**
 * Builds the deterministic system wake prompt injected into `Orchestrator` when a bound-group
 * member clicks `[ Approve ]` on an in-thread Approval Card.
 */
export function buildApprovalVerifiedWakePrompt(
  options: ApprovalVerifiedWakePromptOptions,
): string {
  const checkedLine =
    options.checkedItems && options.checkedItems.length > 0
      ? `checkedItems: ${JSON.stringify(options.checkedItems)}`
      : 'checkedItems: []';
  const instruction =
    options.phase === 'plan'
      ? `Instruction: Plan Review was approved by ${options.approvedByName}. If \`spec/changes/<slug>/tasks.md\` is omitted (zero-code spec/baseline change), follow \`spec-sync\` (\`specovo-bot stage sync\`, merge \`spec/changes/<slug>/\` into \`<worktree>/spec/\`, archive via \`git mv\`, deliver onto target branch — confirming in-thread first on any conflict requiring user decision — and run \`specovo-bot finish\`); otherwise follow \`spec-apply\` (\`specovo-bot stage apply\`, delegate \`Coder\` via \`subagent_spawn\`, and end your turn immediately).`
      : `Instruction: Outcome Acceptance was approved by ${options.approvedByName}. Follow \`spec-sync\` (\`specovo-bot stage sync\`, merge \`spec/changes/<slug>/\` into \`<worktree>/spec/\` and archive via \`git mv\`, reconcile & merge onto target branch — pausing in-thread before \`specovo-bot finish\` if any conflict requires user decision — then run \`specovo-bot finish\`).`;

  return [
    '[System Approval Verified]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `round: ${options.revisionRound}`,
    `approvedBy: ${options.approvedByName} (${options.approvedById})`,
    checkedLine,
    instruction,
  ].join('\n');
}

export interface RevisionRequestedWakePromptOptions {
  readonly phase: 'plan' | 'acceptance';
  readonly workflowSlug: string;
  readonly requestedByName: string;
  readonly requestedById: string;
  readonly revisionRound: number;
  readonly cardFeedback?: string;
  readonly cloudDocToken?: string;
  readonly cloudDocComments?: ReadonlyArray<{
    readonly commentId: string;
    readonly quote?: string;
    readonly replies: readonly string[];
  }>;
}

/**
 * Builds the deterministic system wake prompt injected into `Orchestrator` when a reviewer
 * submits requested changes on an in-thread Approval Card (bundling unresolved Cloud Doc comments).
 */
export function buildRevisionRequestedWakePrompt(
  options: RevisionRequestedWakePromptOptions,
): string {
  const lines: string[] = [
    '[System Revision Requested]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `round: ${options.revisionRound}`,
    `requestedBy: ${options.requestedByName} (${options.requestedById})`,
  ];
  if (options.cardFeedback?.trim()) {
    lines.push(`cardFeedback: ${JSON.stringify(options.cardFeedback.trim())}`);
  }
  if (options.cloudDocToken?.trim()) {
    lines.push(`cloudDocToken: ${options.cloudDocToken.trim()}`);
  }
  if (options.cloudDocComments && options.cloudDocComments.length > 0) {
    lines.push(`cloudDocComments: ${JSON.stringify(options.cloudDocComments, null, 2)}`);
  }
  lines.push(
    options.phase === 'plan'
      ? 'Instruction: Apply the requested updates to `spec/changes/<slug>/` (or clarify any open product question concisely in-thread), resolve addressed Cloud Doc comments if present, commit the updated plan, and run `specovo-bot card approval --phase plan --file <json>` when ready.'
      : 'Instruction: Update and commit `spec/changes/<slug>/` FIRST if requirements changed (`Orchestrator` exclusively owns `spec/`), delegate incremental `Coder` rework via `send_message` to the coding `Subagent` (or `subagent_spawn` if none exists yet), then run `specovo-bot stage verify` + fresh-tab `Reviewer` verification, resolve addressed Cloud Doc comments if present, and run `specovo-bot card approval --phase acceptance --file <json>` once 0 Must Fix remain.',
  );
  return lines.join('\n');
}

export interface ConclusionFirstInspection {
  readonly valid: boolean;
  readonly openingSentence: string;
  readonly violations: readonly string[];
}

export function inspectConclusionFirstReply(replyText: string): ConclusionFirstInspection {
  const trimmed = replyText.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      openingSentence: '',
      violations: ['Reply is empty'],
    };
  }

  const blocks = trimmed.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const firstBlockFirstLine = blocks[0]?.split('\n')[0]?.trim() ?? '';
  const openingSentenceMatch = /^[^.!?。！？\n]+[.!?。！？]?/.exec(firstBlockFirstLine);
  const openingSentence = openingSentenceMatch?.[0]?.trim() ?? firstBlockFirstLine;

  const violations: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block) continue;
    for (const line of block.split('\n')) {
      if (/^(?:[-*]|\d+\.)\s*$/.test(line.trim())) {
        violations.push(`Empty list bullet in block ${i + 1}`);
      }
    }
  }

  return {
    valid: violations.length === 0,
    openingSentence,
    violations,
  };
}

export function countInterviewQuestions(replyText: string): number {
  const withoutCodeFences = replyText.replace(/```[\s\S]*?```/g, '');
  const structuredMatches = withoutCodeFences.match(/(?:^|\n)\s*❓\s+\*\*[^*\n]+\*\*/g);
  return structuredMatches ? structuredMatches.length : 0;
}

export interface BuildCoderCliPromptOptions {
  readonly changeSlug: string;
  readonly worktreePath?: string;
  /** Transitional alias for `<worktree>/spec` or `<worktree>`. */
  readonly specWorktreePath?: string;
  /** Transitional alias for `<worktree>`. */
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly reworkRound: number;
  readonly priorMustFix?: readonly ReviewerFinding[];
  readonly gate2BugfixRemark?: string;
  readonly retryGuidance?: string;
}

/**
 * Builds the concise prompt passed to the external `Coder` harness (`claude`, `codex`, `agy`, `pi`)
 * inside the single workflow worktree (`<worktree>` containing `<worktree>/spec/`).
 */
export function buildCoderCliPrompt(options: BuildCoderCliPromptOptions): string {
  const worktreeRoot =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath ?? '.';
  const specRoot = `${worktreeRoot}/spec`;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${specRoot}/${options.archivedChangeRelativePath}`
    : `${specRoot}/changes/${options.changeSlug}`;

  const skillLine = options.skillsDirPath
    ? `- Read and follow \`${options.skillsDirPath}/spec-apply/SKILL.md\` (plus \`fix-root-causes-and-clean\`, \`blast-radius\`, \`benchmark-checklist\`, and \`tdd\` for localized bug fixes — never 0-to-1 greenfield builds).`
    : '- Follow `spec-apply`, `fix-root-causes-and-clean`, `blast-radius`, and `benchmark-checklist` (reserve `tdd` strictly for localized bug fixes/small tweaks, never 0-to-1 greenfield builds).';

  const parts: string[] = [
    `Execute spec-apply for approved workflow \`${options.changeSlug}\` inside single Git worktree \`${worktreeRoot}\`.`,
    '- Language Policy: Write code, identifiers, comments, documentation, tests, Git commit messages, and terminal handoff notes in English by default, unless (a) product behavior requires localized user-facing copy literals or i18n test fixtures, or (b) the project\'s `spec/CONSTITUTION.md` or active Spec explicitly specifies another language for documentation/copy.',
    `- Read \`${specRoot}/OVERVIEW.md\`, \`${specRoot}/CONSTITUTION.md\`, and \`${specRoot}/specs/**\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\` (keep ALL \`${specRoot}/**\` files strictly read-only except ticking \`- [x]\` checkboxes in \`${activeChangeDir}/tasks.md\`; never archive changes; if you hit an uncovered Spec ambiguity, pause immediately and output ONE clear blocking question in your terminal).`,
    skillLine,
    ...(options.artifactsDirPath
      ? [
          `- Keep scratch probes in \`/tmp\`; save surviving proof captures only under \`${options.artifactsDirPath}\` (outside \`${worktreeRoot}\`).`,
        ]
      : []),
    `- Create multiple cohesive verified checkpoint commits (\`${options.changeSlug}: <checkpoint summary>\`) paired with \`${activeChangeDir}/tasks.md\` \`- [x]\` updates, leave \`git status\` 100% clean, and list any coding-time default under \`Implicit Decisions:\`.`,
  ];

  if (options.reworkRound > 1 && options.priorMustFix && options.priorMustFix.length > 0) {
    parts.push(
      `## Auto-Rework Round ${options.reworkRound}: Blocking Must-Fix Defects to Resolve`,
      ...options.priorMustFix.map((finding, idx) => {
        const loc = finding.file
          ? ` (${finding.file}${finding.line ? `:${finding.line}` : ''})`
          : '';
        return `${idx + 1}. [${finding.section}]${loc} ${finding.summary}`;
      }),
    );
  }

  if (options.gate2BugfixRemark) {
    parts.push(
      '## Revision Feedback (Re-read Active Spec Delta Before Editing Code)',
      options.gate2BugfixRemark,
    );
  }

  if (options.retryGuidance) {
    parts.push('## Supplemental Thread & Live Steering Guidance', options.retryGuidance);
  }

  return parts.join('\n\n');
}

export interface BuildReviewerCliPromptOptions {
  readonly changeSlug: string;
  readonly worktreePath?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly round: number;
}

/**
 * Builds the fresh-session behavioral verification prompt passed to the external `Reviewer`
 * harness inside the single workflow worktree (`skills/development/spec-verify/SKILL.md`).
 */
export function buildReviewerCliPrompt(options: BuildReviewerCliPromptOptions): string {
  const worktreeRoot =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath ?? '.';
  const specRoot = `${worktreeRoot}/spec`;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${specRoot}/${options.archivedChangeRelativePath}`
    : `${specRoot}/changes/${options.changeSlug}`;
  const skillsLine = options.skillsDirPath
    ? `- Read and execute \`${options.skillsDirPath}/spec-verify/SKILL.md\` in full (plus \`blast-radius\` and \`benchmark-checklist\`), verifying zero unauthorized edits to \`proposal.md\`/\`specs/**\` and driving real runtime execution plus real headless-browser rendering + screenshot capture for any Web/UI surface.`
    : '- Execute the `spec-verify` protocol in full (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`, real headless-browser rendering + screenshots for Web/UI surfaces, Two-Edit test audit, and Blast-Radius execution proof).';
  const artifactsLine = options.artifactsDirPath
    ? `- Keep scratch probes under \`/tmp\`, save surviving screenshots/proofs under \`${options.artifactsDirPath}\`, and leave \`git status --porcelain\` empty (zero workspace edits).`
    : '- Keep scratch probes under `/tmp` and leave `git status --porcelain` empty (zero workspace edits).';

  return [
    `Perform an independent, fresh-context live verification of workflow \`${options.changeSlug}\` (Review Round ${options.round}).`,
    `- Single workflow Git worktree: \`${worktreeRoot}\``,
    '- Language Policy: Write verification findings, scenario proofs, notes, and reports in English by default (preserving localized product copy or project-configured documentation language where applicable).',
    `- Active Spec (excluding \`${specRoot}/changes/archive/\`): \`${specRoot}/{OVERVIEW.md,CONSTITUTION.md,specs/**}\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\`.`,
    skillsLine,
    artifactsLine,
    '- Emit a concise human summary plus a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [...], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true}], "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code"|"live_app"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

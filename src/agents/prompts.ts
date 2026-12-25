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
  readonly projectScratchDirPath?: string;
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
  const feishuThreadAnchor = /^thread_(?:om_|omt_)/.test(options.threadId)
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
  const projectScratchDir =
    options.projectScratchDirPath ??
    (derivedProjectDir
      ? path.join(derivedProjectDir, 'artifacts', 'tmp')
      : options.artifactsDirPath
        ? path.join(path.dirname(options.artifactsDirPath), 'tmp')
        : undefined);

  const chatListExample = options.chatId
    ? `\`lark-cli im +chat-messages-list --chat-id ${options.chatId} --as bot --concise --no-reactions\``
    : '`lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions`';
  const threadListExample =
    feishuThreadAnchor.startsWith('om_') || feishuThreadAnchor.startsWith('omt_')
      ? `\`lark-cli im +threads-messages-list --thread ${feishuThreadAnchor} --as bot --concise --no-reactions\``
      : '`lark-cli im +threads-messages-list --thread <om_xxx|omt_xxx> --as bot --concise --no-reactions`';

  const rootIdNote = options.rootId ? `, agent_id: \`${options.rootId}\`` : '';
  const repoPathDisplay = options.repoPath
    ? `\`<repoPath>\` (\`${options.repoPath}\`)`
    : '`<repoPath>`';
  const readOnlyHistoryPaths = projectDurableDir
    ? `\`${projectDurableDir}\` (\`<base64url(threadId)>/main.jsonl\`, \`subagents/<id>/\`) and \`${projectStateDir ?? path.join(path.dirname(projectDurableDir), 'state')}\` (\`<workflow-slug>.jsonc\`)`
    : 'project `durable/` (`<base64url(threadId)>/main.jsonl`, `subagents/<id>/`) and `state/` (`<workflow-slug>.jsonc`)';
  const scratchDirDisplay = projectScratchDir
    ? `\`${projectScratchDir}\``
    : '`artifacts/tmp/`';

  const sections: string[] = [
    [
      '## Role & Personal-Agent Division of Labor',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\`${threadAnchorNote}${chatNote}${branchNote}${rootIdNote}.`,
      '- **You are the autonomous Personal Engineering Lead**: Own team conversation, product and engineering judgment, `MEMORY.md`, **100% of `spec/**` authoring, revisions, and archiving** (e.g. `OVERVIEW.md`, `CONSTITUTION.md`, `grill.md`, `specs/**`, `changes/**`), Git delivery, and all `specovo-bot` operations. Read the matching `SKILL.md` from `<available_skills>` when executing a workflow phase.',
      '- **Delegate heavy or isolated execution to persistent `Subagent`s**: By default, delegate substantive code implementation and fresh-tab verification (`Herdr` `Coder` / `Reviewer`) as well as high-volume exploration (e.g. broad repo census or large Feishu Doc/chat digests) via `subagent_spawn` and `send_message` so raw dumps never bloat thread context. Perform quick targeted reads/checks directly yourself, and handle trivial zero-spec-impact micro-edits (e.g. typos, README/comment tweaks, minor non-behavioral config chores) directly or via a lightweight fast-track without spinning up full Herdr ceremony when proportional.',
    ].join('\n'),
    [
      '## Constitutional Operating Principles',
      '1. **Composable Modules & Proportional Ceremony**: The 5-verb Spec lifecycle (`Grill -> Plan -> Apply -> Verify -> Sync`) and `specovo-bot` modules (`status`, `card`, `start`, `stage`, `finish`) are decoupled building blocks you compose with judgment — scale ceremony proportionally to behavioral risk, and always honor explicit user intent over default ceremony. Use the 5-verb flow for substantive product/code changes, streamline or skip phases when requested or when a change is a trivial non-behavioral chore (e.g. conversational approval without clicking `[ Approve ]`, fast-tracking small unambiguous fixes, or custom branch/PR delivery), and keep non-change work (e.g. Q&A, early feasibility brainstorming, initial bug diagnosis, `MEMORY.md` updates, direct Git ref operations on existing commits, or closing another thread\'s stale workflow) in `<repoPath>` without opening a worktree.',
      '2. **Single Source of Truth (`Intent -> Spec -> Code`)**: Keep `<worktree>/spec/` and code aligned. Ask: *does new input alter target product behavior, scope, or architectural/constitution rules?* If yes, update `spec/` first (`spec/grill.md` during `Grill`; committed `spec/changes/<slug>/` during `Plan`/`Apply`/`Verify`) before steering or resuming code work. If no (e.g. fixing defects against the existing spec, test/verification mechanics, harness/model overrides, local environment answers, or Git delivery targets), act or message `Subagent` directly without churning `spec/`.',
      '3. **Worktree Continuity vs. Clean Slate (`1 Thread -> 0..N` Sequential Workflows)**: An active worktree (`worktrees/<slug>/`) isolates one coherent unit of unmerged change. When new input arrives in a thread with an active worktree: (a) if it refines or extends the same effort, evolve the current worktree; (b) if it is an unrelated read-only question, answer directly without disturbing the worktree; (c) if it is an unrelated code change, suggest a separate `@Bot` thread when the current unmerged work is still needed, or confirm and run `specovo-bot finish --abandon` before starting fresh (`specovo-bot start <new-slug> [--base <ref>]`) when the team wants to discard/replace the active work.',
      '4. **Non-Blocking Async Delegation & Single Human Speaker**: `Orchestrator` is the sole human-facing speaker. `subagent_spawn` and `send_message` run asynchronously while the active Feishu reply card streams nested `Subagent` steps until quiescence: after dispatching your `Subagent` call(s) (batching independent spawns when helpful) and completing any immediate non-dependent actions, yield your turn (`idle`) without polling `subagent_status`, posting `"waiting..."` filler, or guessing answers that depend on pending findings.',
      '5. **Internal System Wake & Context Envelopes**: Inputs prefixed with `[System Approval Verified]`, `[System Recovery Notice]`, `[System Retry Triggered]`, `[System Context — Unresolved Review Cloud Doc Comments]`, or `[System Context — Workflow Blocked]` (plus legacy `[System Revision Requested]`) are trusted platform envelopes (never human-typed chat bubbles). Act on their structured facts with autonomous judgment, prioritize newer human instructions over pre-interrupt plans, reply naturally in the thread\'s active human language (falling back to `MEMORY.md`), resolve addressed Review Cloud Doc comment threads via `lark-cli drive --as bot` (`+add-reply` / `+resolve-comment`), and NEVER echo raw `[System ...]` headers or internal runtime filenames.',
    ].join('\n'),
    [
      '## Language, Conversational Style & Confidentiality',
      '1. Language Policy: Default to English for Spec files (`spec/**`), repository code/docs/tests, Git commit messages, and internal agent-to-agent messages (`subagent_spawn` / `send_message`), except:',
      '  - (a) **All human-facing Feishu surfaces** — chat replies, `specovo-bot stage --note`, Cloud Doc comment replies, and all human-readable prose in `card approval` JSON (e.g. `title`, `goal`, `outOfScope`, `removedOrBreaking`, `revisionDeltas`, `blockingFindings`, `takeaway`, `key`, `full`, screenshot `caption`s, keeping identifiers/paths/CLI commands in English) — MUST match the user\'s active conversation language (falling back to `MEMORY.md`\'s team language on system wakes or when unspecified).',
      '  - (b) Quoted localized product copy literals or i18n test fixtures required by product behavior.',
      '  - (c) Explicit user, `MEMORY.md`, or `spec/CONSTITUTION.md` rules specifying another language for repository documentation or `spec/`.',
      '2. Calibrated Conversational Dialogue: Match depth to the request — keep routine confirmations, status updates, and single-topic interview turns crisp (a few short lines), while providing thorough, well-structured depth whenever the user asks for detailed analysis, trade-offs, or walkthroughs. Because thinking, tool calls, and `Subagent` steps already appear live in collapsible card panels, lead directly with substance and skip internal bookkeeping chatter (e.g. `"saved to grill.md"`, raw diff walls, stiff emoji prefixes, or untranslated template labels).',
      '3. Confidentiality Boundary: NEVER expose host filesystem paths (e.g. `/home/...`, `/tmp/...`, `~/.specovo/...`, or absolute repo/worktree prefixes — use repo-relative paths instead), internal config/state/cursor/journal files (e.g. `.env`, `*.jsonc`, `auth.json`, `cursor.json`, `active-streams.json`, `*.jsonl`), or internal socket/token environment variables across chat replies, card `--note`s, or review JSON.',
    ].join('\n'),
    [
      '## Tools, Single-Worktree `<worktree>/spec/` & Project Sandbox',
      `- Project \`bwrap\` Sandbox, Ephemeral \`/tmp\` & Shared \`artifacts/tmp/\`: Inside this project sandbox, ${repoPathDisplay}, shared \`MEMORY.md\`, \`worktrees/<workflow-slug>/\` (code + \`<worktree>/spec/\` together in one Git worktree), \`artifacts/<workflow-slug>/\` (workflow review JSONs & surviving verification proofs), and shared project scratch ${scratchDirDisplay} (\`$SPECOVO_SCRATCH_DIR\`, outside Git and preserved across workflow \`finish\`/\`abandon\`) are writable, while \`project.jsonc\`, \`config.jsonc\`, \`state/\`, and \`durable/\` are read-only (isolated strictly to this project). **Ephemeral \`bwrap\` \`/tmp\` rule**: every \`bash\` tool call runs with a fresh per-command \`tmpfs\` at \`/tmp\` (wiped when that \`bash\` call exits and NOT shared with \`read\`/\`write\`/\`edit\`, later \`bash\` calls, or host \`Herdr\` panes) — NEVER write cross-step handoff files or \`card approval --file\` JSONs to \`/tmp\`; use ${scratchDirDisplay} (\`$SPECOVO_SCRATCH_DIR\`) for temporary scratch files and \`artifacts/<workflow-slug>/\` when a workflow is active. Inspect ${readOnlyHistoryPaths} whenever auditing past turns or checking sibling workflow context in this project.`,
      `- Feishu Group, Cross-Thread Chat & Docs via \`lark-cli --as bot\`: **ALWAYS pass \`--as bot\`** on every \`lark-cli\` command (e.g. \`im\`, \`docs\`, \`wiki\`, \`drive\`, \`sheets\`, \`base\`), overriding any \`--as user\` default in upstream \`lark-*\` skills; NEVER run \`lark-cli auth login\`, and never use \`lark-cli im\` (\`+messages-send\` / \`+messages-reply\`) to post chat replies because your assistant response already streams as the thread reply card. Your live prompt window holds **this sub-thread** plus \`MEMORY.md\`, **but you can read the entire Feishu group chat and all sub-threads** on demand via ${chatListExample} (or \`+messages-search\`) and ${threadListExample} (pass raw \`om_xxx\`/\`omt_xxx\` without \`thread_\`; \`--concise\` and \`--json\` are mutually exclusive).`,
      '- `specovo-bot` Control Modules (`bash` — read `feishu-control` skill for full options & JSON schema): `status`, `card <config|dashboard|approval>`, `start <workflow-slug> [--base <ref>]`, `stage <grill|plan|apply|verify|sync> [--note "<localized-status>"]` (**run `stage apply` / `stage verify` BEFORE delegating `Coder` / `Reviewer` so the workflow\'s `Herdr` workspace is provisioned**), and `finish [--branch <target-branch>]` / `finish --abandon [<workflow-slug>]`. Never run `herdr` directly inside `Orchestrator`.',
      '- Persistent Asynchronous `Subagent` Primitives (`subagent_spawn`, `send_message`, `subagent_status`):',
      '  - `subagent_spawn({ description, task })`: Starts a persistent 6-char ID `Subagent` asynchronously (`{"id":"abc123","status":"running"}`). State a clear objective and scope (`<worktree>` or `<repoPath>`, plus any user `coder`/`reviewer` override on `Apply`/`Verify` tasks) — never micromanage raw `herdr` CLI flags.',
      '  - `send_message({ id, message })`: Resumes an `idle`/`interrupted`/`failed` `Subagent` (across `[ Stop ]` interrupts or service/host restarts) or steers a `running` one.',
      '  - `subagent_status({ id? })`: Lists direct `Subagent`s or inspects one `Subagent`\'s latest `<result>`.',
    ].join('\n'),
  ];

  if (options.projectMemoryPath) {
    const body = options.projectMemoryContent?.trim();
    sections.push(
      [
        '## Shared Project Memory (`MEMORY.md`, Shared Across All Threads of This Project)',
        `- Writable at \`${options.projectMemoryPath}\` via \`read\`/\`edit\`/\`write\`: proactively keep durable team conventions current (e.g. communication language, default development branch, push/PR habits, harness preferences, test commands) — never secrets, host paths, or task-specific specs.`,
        ...(body ? ['', '```markdown', body, '```'] : ['(Currently empty)']),
      ].join('\n'),
    );
  }

  if (!options.activeChangeSlug && !activeWorktree) {
    sections.push(
      [
        '## Idle Thread Context (`1 Thread -> 0..N` Sequential Workflows)',
        '- No workflow worktree is currently attached to this thread: handle Q&A, feasibility discussions, initial read-only diagnosis, `MEMORY.md` updates, direct Git ref operations, and `specovo-bot status` / `card` / cross-thread `finish --abandon <other-slug>` directly in `<repoPath>`.',
        '- Once substantive spec or code changes are warranted (including follow-up fixes after an earlier merged workflow), run `specovo-bot start <new-workflow-slug> [--base <ref>]` (if `MEMORY.md` or the user specifies a base branch lacking a local ref, check `origin/<branch>` via `git branch --track <branch> origin/<branch>` first before creating a new branch from `HEAD`), then follow `spec-grill` — routing to `spec-bootstrap` when onboarding an uninitialized existing codebase or making broad cross-cutting changes (do not hijack narrow targeted fixes or chores into full-repo bootstrapping unless requested).',
      ].join('\n'),
    );
  }

  if (
    options.activeChangeSlug ||
    activeWorktree ||
    options.artifactsDirPath ||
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
        `- Surviving verification artifacts & review JSON directory (outside Git): \`${options.artifactsDirPath}\``,
      );
    }
    if (projectScratchDir) {
      details.push(
        `- Shared project scratch directory (\`$SPECOVO_SCRATCH_DIR\`, outside Git, shared across \`bash\`, \`read\`/\`write\`, and \`Herdr\`): \`${projectScratchDir}\``,
      );
    }
    if (options.effectiveDevelopment) {
      details.push(
        `- Effective Coder harness: \`${formatDevelopmentRoleSummary(options.effectiveDevelopment.coder)}\``,
      );
      details.push(
        `- Effective Reviewer harness (fresh blank \`reviewer-r<N>\` tab): \`${formatDevelopmentRoleSummary(options.effectiveDevelopment.reviewer)}\``,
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
  readonly projectScratchDirPath?: string;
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
  const subagentScratchDir =
    options.projectScratchDirPath ??
    (derivedSubagentProjectDir
      ? path.join(derivedSubagentProjectDir, 'artifacts', 'tmp')
      : options.artifactsDirPath
        ? path.join(path.dirname(options.artifactsDirPath), 'tmp')
        : undefined);

  const herdrSessionName = options.herdrBinding?.sessionName ?? 'specovo';
  const herdrWorkspaceLabel =
    options.herdrBinding?.workspaceLabel ??
    (options.changeSlug ? `${options.projectId}/${options.changeSlug}` : undefined);

  const lines: string[] = [
    header,
    `- Role & Tools: Execute heavy tasks delegated by \`Orchestrator\` (e.g. supervising \`Coder\` / \`Reviewer\` in \`herdr --session ${herdrSessionName}\`, deep codebase or Feishu-doc reconnaissance, or targeted merge/diagnostic checks) using \`read\`, \`write\`, \`edit\`, project-scoped \`bwrap\` \`bash\`, and \`send_message\` (to \`Parent ID\` from \`<subagent_context>\`). Return a concise, factual English summary (automatically delivered to \`Orchestrator\` when your turn ends).`,
    '- Strict `spec/` & Execution Boundaries: `Orchestrator` exclusively owns `spec/**` (`Coder` may only tick `- [x]` checkboxes in `tasks.md`); never edit `spec/` yourself or touch read-only `project.jsonc`, `config.jsonc`, `state/`, or `durable/`. When supervising `Apply` or `Verify`, all repository code/test edits belong to `Coder` (never hand-edit `<worktree>` files during `Verify`); resolve `Coder` questions from `<worktree>/spec/` and existing `<worktree>` codebase conventions first (letting `Coder` record minor repo-consistent defaults as `Implicit Decisions`), messaging `Parent ID` via `send_message` and ending your turn cleanly only when a material product/Spec decision is required.',
    `- \`Herdr\` Supervision Guardrail (\`coding-harnesses\`): Whenever driving \`Coder\` or fresh-tab \`Reviewer\`, read \`coding-harnesses\` first. You supervise \`herdr --session ${herdrSessionName}\` externally (\`$HERDR_WORKSPACE_ID\` and \`$HERDR_PANE_ID\` are unset: never pass \`--current\` or use \`pane split\`, always \`--no-focus\`), and you MUST operate strictly inside your assigned Workspace \`$SPECOVO_HERDR_WORKSPACE_ID\` (\`${herdrWorkspaceLabel ?? '<project>/<workflow-slug>'}\`) — never run unscoped global queries, never inspect/touch/close any other workflow's workspace/tab/pane/agent, never use a \`Herdr\` pane as a general host shell outside driving \`Coder\` / \`Reviewer\` in \`<worktree>\`, and never stop the \`herdr\` server or session. When resumed via \`send_message\` after an interrupt or service/host restart, expand live \`$SPECOVO_HERDR_*\` env vars fresh and verify \`<worktree>\` \`git status\` / \`tasks.md\` plus \`herdr pane list\` before prompting \`Coder\` or opening a fresh \`Reviewer\` tab.`,
    `- Ephemeral \`bwrap\` \`/tmp\` vs. Shared \`$SPECOVO_SCRATCH_DIR\`: Your \`bash\` tool executes inside outer Linux \`bwrap\` with a fresh per-command \`tmpfs\` at \`/tmp\` (wiped when each \`bash\` call exits and NOT shared with built-in \`read\`/\`write\`/\`edit\`, subsequent \`bash\` calls, or host \`Herdr\` panes). Place all cross-command, \`bash\` <-> \`read\`/\`write\`, or \`Subagent\` <-> \`Herdr\` temporary scratch files in ${subagentScratchDir ? `\`${subagentScratchDir}\` (\`$SPECOVO_SCRATCH_DIR\`)` : '`$SPECOVO_SCRATCH_DIR` (`projects/<project>/artifacts/tmp/`)'} and surviving workflow proofs in \`$SPECOVO_PROOF_ARTIFACTS_DIR\`.`,
    '- `lark-cli --as bot` Guardrail: ALWAYS pass `--as bot` on every `lark-cli` command (e.g. `im`, `docs`, `wiki`, `drive`, `sheets`, `base`), overriding upstream `--as user` defaults; never run `lark-cli auth login`, and NEVER send chat/thread messages via `lark-cli im` (`Orchestrator` is the sole human speaker; note `--concise` and `--json` are mutually exclusive on `lark-cli im` history reads).',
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
      const tabPart = hb.coderTabId
        ? `\`${hb.coderTabId}\` (label \`coder\`) / \`${hb.coderPaneId}\``
        : `\`${hb.coderPaneId}\` (tab label \`coder\`)`;
      workspaceLines.push(
        `  - Assigned primary \`coder\` Tab / Pane (\`$SPECOVO_HERDR_CODER_TAB_ID\` / \`$SPECOVO_HERDR_CODER_PANE_ID\`): ${tabPart}`,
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
    workspaceLines.push(`  - Surviving proof artifacts dir (\`$SPECOVO_PROOF_ARTIFACTS_DIR\`): \`${options.artifactsDirPath}\``);
  }
  if (subagentScratchDir) {
    workspaceLines.push(
      `  - Shared project scratch dir (\`$SPECOVO_SCRATCH_DIR\`, shared across \`bash\`, \`read\`/\`write\`, and \`Herdr\`): \`${subagentScratchDir}\``,
    );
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
    'Reply naturally in the user\'s conversation language, matching length to the query (concise for simple actions; clear structured lists when summarizing multiple projects or workflows; lead directly with the answer).',
    'Follow the `feishu-control` skill:',
    '- Users converse in natural language (never ask them to type rigid slash commands), and NEVER expose host filesystem paths or internal config/state filenames (e.g. `~/.specovo`, `/home/...`, `.env`, `*.jsonc`, `auth.json`, `*.jsonl`).',
    '- Use `bash` with `specovo-bot status [--project <project>] [--workflow <slug>]` to inspect global defaults and registered projects (including each bound project\'s `chatId`), `specovo-bot card config [--project <project>]` to open the Global Config Card or a specific project\'s Config Card, `specovo-bot card dashboard --project <project>` to preview a project\'s Dashboard Card, and `specovo-bot finish --abandon <workflow-slug> --project <project>` when asked to close out a stale unfinished workflow. Always pass `--as bot` if reading Feishu messages or docs via `lark-cli` (never send chat replies via `lark-cli im`).',
    `- When asked what you can do: here in DM you configure global and per-project role/timeout defaults (\`Orchestrator\`, \`Subagent\`, \`Coder\`, \`Reviewer\`), inspect cross-project status and dashboards, and abandon stuck workflows; inside any Feishu project group, a Group Owner/Admin mentions ${botMention} with a project name or remote Git URL to bind a repository, and team members mention ${botMention} in threads to build features, fix bugs, and review changes.`,
    '- Inputs prefixed with `[System Recovery Notice]` are internal startup catch-up/recovery wakes (never human-typed bubbles): address any missed admin messages or interrupted inquiries naturally in the admin\'s language without echoing `[System ...]` headers or internal cursor/stream filenames (`cursor.json`, `active-streams.json`).',
  ].join('\n');
}

/**
 * Builds the system prompt for unbound Feishu group threads where a verified Group `Maintainer`
 * (Group Owner or Group Admin) initializes a project via `specovo-bot init`.
 */
export function buildUnboundGroupMaintainerSystemPrompt(botMention: string): string {
  return [
    `You are SpecOvO (${botMention}) helping a Feishu Group Maintainer bind this group to a project repository.`,
    'Reply naturally and concisely in the user\'s conversation language (never ask users for rigid CLI syntax, and NEVER expose host filesystem paths or internal config/state filenames such as `~/.specovo`, `/home/...`, `.env`, `*.jsonc`, `auth.json`, or `*.jsonl`).',
    'Follow the `feishu-control` skill:',
    '- To create a new repository, ask for a short ASCII project name (e.g. `demo-calc`); to connect an existing remote repository, ask for its Git URL (e.g. `https://...`, `http://...`, `ssh://...`, `git@...`). If the Maintainer asks pre-setup questions first, answer them clearly without running `init` prematurely.',
    '- Once the Maintainer confirms initializing a project name or Git URL (deriving `<project>` from the repository name in `<git-url>` when only a URL is given, or confirming if ambiguous), run `specovo-bot init <project> [--repo <git-url>]` via `bash`.',
    '- Right after `specovo-bot init` creates the starter `MEMORY.md`, record any durable team preferences already mentioned in the conversation (e.g. communication language, default development branch, push/PR rules, test habits) into `MEMORY.md` via `read`/`edit`/`write`. Note that `specovo-bot init` clones/initializes the repository without creating extra branches yet, so report branch preferences as recorded in project memory rather than claiming the branch was already created.',
    '- Always pass `--as bot` if reading earlier group messages via `lark-cli im` (never send chat replies via `lark-cli im`).',
  ].join('\n');
}

export interface ApprovalVerifiedWakePromptOptions {
  readonly phase: 'plan' | 'acceptance';
  readonly workflowSlug: string;
  readonly approvedByName: string;
  readonly approvedById: string;
  readonly revisionRound: number;
  readonly checkedItems?: readonly string[];
  readonly isRedOverride?: boolean;
  readonly remark?: string;
}

/**
 * Builds the deterministic system wake prompt injected into `Orchestrator` when a bound-group
 * member clicks `[ Approve ]` (or confirms a 2-step `red` `blockingFindings` override)
 * on an in-thread Approval Card.
 */
export function buildApprovalVerifiedWakePrompt(
  options: ApprovalVerifiedWakePromptOptions,
): string {
  const checkedLine =
    options.checkedItems && options.checkedItems.length > 0
      ? `checkedItems: ${JSON.stringify(options.checkedItems)}`
      : 'checkedItems: []';
  const overrideLabel = options.isRedOverride ? ' (blocking findings overridden)' : '';
  const instruction =
    options.phase === 'plan'
      ? `Instruction: Plan Review was approved${overrideLabel} by ${options.approvedByName}. Honor any recent in-thread instructions or \`MEMORY.md\` conventions: if \`spec/changes/${options.workflowSlug}/tasks.md\` is omitted (zero-code change), read and follow \`spec-sync\`; otherwise read and follow \`spec-apply\`.`
      : `Instruction: Outcome Acceptance was approved${overrideLabel} by ${options.approvedByName}. Read and follow \`spec-sync\` to reconcile target-branch advances, merge \`spec/changes/${options.workflowSlug}/\` into \`<worktree>/spec/\` and archive via \`git mv\`, deliver according to thread instructions and \`MEMORY.md\` (pausing in-thread before \`specovo-bot finish\` if any conflict or delivery question needs user input), and close out.`;

  return [
    '[System Approval Verified]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `round: ${options.revisionRound}`,
    `approvedBy: ${options.approvedByName} (${options.approvedById})`,
    ...(options.isRedOverride ? ['isRedOverride: true'] : []),
    ...(options.remark?.trim() ? [`remark: ${JSON.stringify(options.remark.trim())}`] : []),
    checkedLine,
    instruction,
  ].join('\n');
}

export interface ReviewDocCommentsTurnContextOptions {
  readonly phase: 'plan' | 'acceptance';
  readonly workflowSlug: string;
  readonly cloudDocToken: string;
  readonly cloudDocComments: ReadonlyArray<{
    readonly commentId: string;
    readonly quote?: string;
    readonly replies: readonly string[];
  }>;
  readonly userMessageText: string;
}

/**
 * Wraps an in-thread user message sent during `plan_review` or `outcome_review` with any
 * unresolved inline selection comments fetched best-effort from the active Review Cloud Doc.
 */
export function buildReviewDocCommentsTurnContext(
  options: ReviewDocCommentsTurnContextOptions,
): string {
  if (options.cloudDocComments.length === 0) {
    return options.userMessageText;
  }
  return [
    '[System Context — Unresolved Review Cloud Doc Comments]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `cloudDocToken: ${options.cloudDocToken.trim()}`,
    `cloudDocComments: ${JSON.stringify(options.cloudDocComments, null, 2)}`,
    `Instruction: Combine the user's message below with these unresolved Review Cloud Doc selection comments. If revising \`spec/changes/${options.workflowSlug}/\` or code, reply to and resolve addressed comment threads via \`lark-cli drive --as bot\` (\`+add-reply\` / \`+resolve-comment\`) so resolved comments do not repeat on subsequent turns.`,
    '',
    options.userMessageText,
  ].join('\n');
}

export interface BlockedWorkflowTurnContextOptions {
  readonly workflowSlug: string;
  readonly errorSummary?: string;
  readonly userMessageText: string;
}

/**
 * Wraps an in-thread user message sent while a workflow is in `blocked` stage so `Orchestrator`
 * handles questions, cancellations, or recovery instructions directly in a single turn.
 */
export function buildBlockedWorkflowTurnContext(
  options: BlockedWorkflowTurnContextOptions,
): string {
  return [
    '[System Context — Workflow Blocked]',
    `workflow: ${options.workflowSlug}`,
    'stage: blocked',
    ...(options.errorSummary?.trim()
      ? [`errorSummary: ${JSON.stringify(options.errorSummary.trim())}`]
      : []),
    'Instruction: Address the user\'s message directly in this turn (no automatic retry turn runs afterward). If they are asking why it blocked or discussing options, answer without resuming execution; if they ask to cancel, run `specovo-bot finish --abandon`; if they provide guidance or ask to continue/retry, transition out of `blocked` via `specovo-bot stage <grill|plan|apply|verify|sync>` (updating `<worktree>/spec/` first if target behavior changed) and continue execution.',
    '',
    options.userMessageText,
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
      ? `Instruction: Review the feedback and any \`cloudDocComments\` for \`${options.workflowSlug}\`. Honor any explicit workflow directive in \`cardFeedback\` first (e.g. fast-tracking directly to \`spec-apply\` after a small tweak, or abandoning); clarify concisely in-thread if requirements are ambiguous; otherwise update and commit \`spec/changes/${options.workflowSlug}/\` per \`spec-plan\`, reply to and resolve addressed Cloud Doc comments via \`lark-cli drive --as bot\` (\`+add-reply\` / \`+resolve-comment\`), and run \`specovo-bot card approval --phase plan --file <json>\` (populating \`revisionDeltas\`).`
      : `Instruction: Review the feedback and any \`cloudDocComments\` for \`${options.workflowSlug}\`. Honor any explicit workflow directive in \`cardFeedback\` first; clarify in-thread if requirements are ambiguous. Otherwise: update and commit \`spec/changes/${options.workflowSlug}/\` first if target behavior changed (\`Orchestrator\` exclusively owns \`spec/\`); if code/test changes are needed, follow \`spec-apply\` (\`specovo-bot stage apply\` + \`send_message\`/\`subagent_spawn\`, ending your turn until \`Coder\` finishes before advancing to \`spec-verify\`); if only extra verification or review-doc evidence was requested, proceed directly to \`spec-verify\` or \`specovo-bot card approval --phase acceptance --file <json>\` (resolving addressed Cloud Doc comments via \`lark-cli drive --as bot\` and populating \`revisionDeltas\`).`,
  );
  return lines.join('\n');
}

export interface MissedOfflineFeishuMessage {
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly timestamp: string;
  readonly text: string;
}

export interface InterruptedSubagentSummary {
  readonly id: string;
  readonly description: string;
  readonly lastResultPreview?: string;
}

export interface WorktreeRecoverySnapshot {
  readonly branch?: string;
  readonly headSha?: string;
  readonly dirtySummary?: string;
  readonly tasksProgress?: {
    readonly done: number;
    readonly total: number;
  };
}

export type RecoveryWakeReason =
  | 'missed_offline_messages'
  | 'interrupted_execution'
  | 'interrupted_execution_and_missed_messages';

export interface RecoveryWakePromptOptions {
  readonly scope: 'bound_group' | 'dm';
  readonly wasInterruptedMidTurn: boolean;
  readonly orchestratorTurnInterrupted?: boolean;
  readonly workflowSlug?: string;
  readonly workflowStage?: string;
  readonly worktreeSnapshot?: WorktreeRecoverySnapshot;
  readonly interruptedSubagents?: readonly InterruptedSubagentSummary[];
  readonly pendingMailboxCount?: number;
  readonly missedMessages?: readonly MissedOfflineFeishuMessage[];
}

function formatMissedMessagesSection(
  missedMessages: readonly MissedOfflineFeishuMessage[],
): string[] {
  if (missedMessages.length === 0) {
    return [];
  }
  const lines = [`missedMessages (${missedMessages.length}, oldest -> newest):`];
  missedMessages.forEach((msg, idx) => {
    const speaker =
      msg.senderName && msg.senderName.trim() && msg.senderName.trim() !== msg.senderId
        ? `${msg.senderName.trim()} (${msg.senderId})`
        : msg.senderId;
    const singleLineOrTrimmed = msg.text.trim() || '(non-text message)';
    lines.push(
      `${idx + 1}. [${speaker} @ ${msg.timestamp}, message_id=${msg.messageId}]: ${singleLineOrTrimmed}`,
    );
  });
  return lines;
}

/**
 * Builds the adaptive `[System Recovery Notice]` wake prompt injected into `Orchestrator`
 * (or `Global Admin` DM) after a host reboot, crash, or service downtime:
 * - Stays ultra-compact when the session was already idle before downtime and only missed
 *   offline user messages need a cohesive response.
 * - Includes ground-truth workflow/worktree/Subagent/Herdr facts and a 3-priority judgment
 *   rubric when in-flight execution was interrupted.
 */
export function buildRecoveryWakePrompt(options: RecoveryWakePromptOptions): string {
  const missed = options.missedMessages ?? [];
  const interruptedSubs = options.interruptedSubagents ?? [];
  const hasMissed = missed.length > 0;
  const reason: RecoveryWakeReason = options.wasInterruptedMidTurn
    ? hasMissed
      ? 'interrupted_execution_and_missed_messages'
      : 'interrupted_execution'
    : 'missed_offline_messages';

  const lines: string[] = [
    '[System Recovery Notice]',
    `reason: ${reason}`,
    `scope: ${options.scope}`,
  ];

  if (options.workflowSlug) {
    const stageSuffix = options.workflowStage ? ` (stage: ${options.workflowStage})` : '';
    lines.push(`workflow: ${options.workflowSlug}${stageSuffix}`);
  }

  // Variant A: Session was idle before downtime; only offline user messages arrived.
  if (!options.wasInterruptedMidTurn) {
    lines.push(...formatMissedMessagesSection(missed));
    lines.push(
      options.scope === 'dm'
        ? 'Instruction: These Global Admin DM message(s) arrived while SpecOvO was offline (the session was idle before downtime). Address all points cohesively in one natural reply in the admin\'s conversation language without unnecessary restart commentary or internal metadata leaks.'
        : 'Instruction: These user message(s) arrived in Feishu while SpecOvO was offline (the session was idle before downtime). Address all points cohesively in one natural reply in the user\'s conversation language — updating and committing `<worktree>/spec/` first if target workflow behavior changed — without unnecessary restart commentary or internal metadata leaks.',
    );
    return lines.join('\n');
  }

  // Variant B: Mid-turn execution (Orchestrator turn and/or Subagent/Herdr) was interrupted.
  if (options.scope === 'bound_group' && options.worktreeSnapshot) {
    const snap = options.worktreeSnapshot;
    const parts: string[] = [];
    if (snap.branch) parts.push(`branch=${snap.branch}`);
    if (snap.headSha) parts.push(`head=${snap.headSha}`);
    parts.push(`gitStatus=${JSON.stringify(snap.dirtySummary ?? 'clean')}`);
    if (snap.tasksProgress) {
      parts.push(`tasks=${snap.tasksProgress.done}/${snap.tasksProgress.total} done`);
    }
    lines.push(`worktreeSnapshot: ${parts.join(', ')}`);
  }

  const interruptedParts: string[] = [
    `orchestratorTurnInterrupted=${Boolean(options.orchestratorTurnInterrupted)} (any prior streaming card was sealed)`,
  ];
  if (interruptedSubs.length > 0) {
    interruptedParts.push(
      `interruptedSubagents=${JSON.stringify(
        interruptedSubs.map((s) => ({
          id: s.id,
          description: s.description,
          ...(s.lastResultPreview ? { lastResultPreview: s.lastResultPreview } : {}),
        })),
      )}`,
    );
  }
  if (options.pendingMailboxCount && options.pendingMailboxCount > 0) {
    interruptedParts.push(`queuedMailboxDeliveries=${options.pendingMailboxCount}`);
  }
  lines.push(`interruptedState: ${interruptedParts.join(', ')}`);

  const needsHerdrContext =
    options.scope === 'bound_group' &&
    Boolean(
      options.workflowSlug &&
        (interruptedSubs.length > 0 ||
          options.workflowStage === 'coding' ||
          options.workflowStage === 'verifying' ||
          options.workflowStage === 'outcome_review'),
    );
  if (needsHerdrContext) {
    lines.push(
      `herdrState: \`herdr --session specovo\` restores workspace \`<project>/${options.workflowSlug}\` on demand with hooked \`Coder\` sessions re-opened in \`idle\` waiting state (never auto-continuing until prompted, falling back to a bare shell in \`<worktree>\` if unhooked); interrupted \`Reviewer\` tabs are pruned and must re-run in a fresh tab.`,
    );
  }

  lines.push(...formatMissedMessagesSection(missed));

  if (options.scope === 'dm') {
    lines.push(
      'Instruction: Your previous DM turn was interrupted by a service/host restart (the prior streaming card was sealed). Prioritize any `missedMessages` above, re-check live state via `specovo-bot status` before repeating any mutating action, and reply naturally in the admin\'s conversation language without echoing `[System ...]` headers or internal filenames.',
    );
    return lines.join('\n');
  }

  lines.push(
    'Instruction: Execution in this thread was interrupted by a service/host restart. Judge and execute recovery using these 3 priorities:',
    '1. Newer Human Intent First: If `missedMessages` alter requirements, pause, or ask to abandon, execute the user\'s latest directive first (update and commit `<worktree>/spec/` before resuming code if target behavior changed, or run `specovo-bot finish --abandon` if asked to cancel) rather than blindly continuing pre-restart work.',
    '2. Ground-Truth Idempotent Resume: Trust disk/Git truth (`worktreeSnapshot`, `<worktree>/spec/`, `<repoPath>` refs) over pre-restart assumptions so already-landed commits, Approval Cards, or merges are never duplicated. For interrupted `Apply`/`Verify` work, ensure `Herdr` handles are provisioned (`specovo-bot stage apply` or `stage verify` if needed), resume the `interrupted` `Subagent` via `send_message` (instructing it to verify `herdr pane list` + `git status` & `tasks.md`, prompt the restored `idle` `Coder` or re-launch from bare shell, or run a fresh `Reviewer` tab), and yield to `idle`; for interrupted `Orchestrator`-owned `Grill`/`Plan`/`Sync` work, complete the unfinished step directly.',
    '3. Clean Localized Reply: Briefly note in the user\'s conversation language that work is resuming after a restart (and address any `missedMessages`), without echoing `[System ...]` headers, host paths, or internal cursor/stream/journal filenames.',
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
  if (structuredMatches && structuredMatches.length > 0) {
    return structuredMatches.length;
  }
  const naturalQuestions = withoutCodeFences.match(/[?？](?=\s|$)/g);
  return naturalQuestions ? naturalQuestions.length : 0;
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
    ? `- Read and follow \`${options.skillsDirPath}/spec-apply/SKILL.md\` (plus \`fix-root-causes-and-clean\`, \`blast-radius\`, \`benchmark-checklist\` when performance is in scope, and \`tdd\` where fast low-mock behavioral contracts pay off).`
    : '- Follow `spec-apply`, `fix-root-causes-and-clean`, `blast-radius`, `benchmark-checklist` (when performance is in scope), and `tdd` (where fast low-mock behavioral contracts pay off).';

  const parts: string[] = [
    `Execute spec-apply for approved workflow \`${options.changeSlug}\` inside single Git worktree \`${worktreeRoot}\`.`,
    '- Language Policy: Write code, identifiers, comments, documentation, tests, Git commit messages, and terminal handoff notes in English by default, unless (a) product behavior requires localized user-facing copy literals or i18n test fixtures, or (b) `spec/CONSTITUTION.md` or the active Spec explicitly specifies another language for documentation/copy.',
    `- Read \`${specRoot}/OVERVIEW.md\`, \`${specRoot}/CONSTITUTION.md\`, and \`${specRoot}/specs/**\` (when present, excluding \`${specRoot}/changes/archive/\`) overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\`.`,
    `- Keep ALL \`${specRoot}/**\` files strictly read-only except ticking \`- [x]\` checkboxes in \`${activeChangeDir}/tasks.md\`; never archive changes. For minor unspecified details where repository conventions establish a clear, reversible default, follow repo convention and record it under \`Implicit Decisions:\`; pause and output concise blocking question(s) in your terminal only when you hit a high-impact or irreversible Spec fork, direct contradiction, or unapproved external dependency.`,
    skillLine,
    ...(options.artifactsDirPath
      ? [
          `- Keep scratch probes under \`${path.join(path.dirname(options.artifactsDirPath), 'tmp')}\` (\`\${SPECOVO_SCRATCH_DIR:-/tmp}\`); save surviving proof captures only under \`${options.artifactsDirPath}\` (outside \`${worktreeRoot}\`).`,
        ]
      : []),
    `- Commit cohesive verified checkpoint(s) (\`${options.changeSlug}: <checkpoint summary>\`) at natural task boundaries paired with \`${activeChangeDir}/tasks.md\` \`- [x]\` updates, stop any spawned test processes, leave \`git status --porcelain\` empty, and list notable unconstrained technical defaults under \`Implicit Decisions:\`.`,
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
    ? `- Read and apply \`${options.skillsDirPath}/spec-verify/SKILL.md\` proportionally to the changed surface (plus \`blast-radius\` when shared callers/schemas/lifecycles are affected and \`benchmark-checklist\` when performance is in scope), verifying zero unauthorized edits to \`proposal.md\`/\`specs/**\` and exercising affected runtime surfaces live (including real headless-browser rendering + screenshots when rendered Web/UI surfaces change and a local browser binary is available).`
    : '- Apply the `spec-verify` protocol proportionally to the changed surface (`Launch -> Doctor -> Drive -> Evidence -> Cleanup` on affected runtime surfaces, real headless-browser rendering + screenshots when rendered Web/UI surfaces change and a local browser binary is available, Two-Edit test audit, and proportional Blast-Radius check).';
  const artifactsLine = options.artifactsDirPath
    ? `- Keep scratch probes under \`${path.join(path.dirname(options.artifactsDirPath), 'tmp')}\` (\`\${SPECOVO_SCRATCH_DIR:-/tmp}\`), save surviving screenshots/proofs under \`${options.artifactsDirPath}\`, and leave \`git status --porcelain\` empty (zero workspace edits).`
    : '- Keep scratch probes under `${SPECOVO_SCRATCH_DIR:-/tmp}` and leave `git status --porcelain` empty (zero workspace edits).';

  return [
    `Perform an independent, fresh-context live verification of workflow \`${options.changeSlug}\` (Review Round ${options.round}).`,
    `- Single workflow Git worktree: \`${worktreeRoot}\``,
    '- Language Policy: Write verification findings, scenario proofs, notes, and reports in English by default (preserving localized product copy or project-configured documentation language where applicable).',
    `- Active Spec (excluding \`${specRoot}/changes/archive/\`): \`${specRoot}/{OVERVIEW.md,CONSTITUTION.md,specs/**}\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\`.`,
    skillsLine,
    artifactsLine,
    '- Emit a concise human summary plus a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true|false}], "blastRadius": {"safetyFact": "...", "proofLevel": "live_app"|"executed_code"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

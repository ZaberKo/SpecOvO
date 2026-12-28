import path from 'node:path';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { UserInput } from '@earendil-works/pi-durable';
import { encodeDurableSessionKey } from '../storage/paths.js';
import {
  formatDevelopmentRoleSummary,
  type ResolvedDevelopmentRoles,
} from './types.js';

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
  readonly threadDurableDirPath?: string;
  readonly projectStateDirPath?: string;
  readonly projectArtifactsDirPath?: string;
  readonly projectScratchDirPath?: string;
  readonly activeChangeSlug?: string;
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly webEnabled?: boolean;
}

function stripFeishuThreadPrefix(threadId: string): string {
  return /^thread_(?:om_|omt_)/.test(threadId)
    ? threadId.slice('thread_'.length)
    : threadId;
}

function resolveFallbackProjectDir(input: {
  readonly projectMemoryPath?: string;
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
}): string | undefined {
  if (input.projectMemoryPath) {
    return path.dirname(input.projectMemoryPath);
  }
  const anchorDir = input.worktreePath ?? input.artifactsDirPath;
  if (
    anchorDir &&
    ['worktrees', 'artifacts'].includes(path.basename(path.dirname(anchorDir)))
  ) {
    return path.dirname(path.dirname(anchorDir));
  }
  return undefined;
}

/**
 * Builds the modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`. Workflow skills (`spec-*` + `feishu-control` + `doc-reader` + `lark-*`, 16 total)
 * are injected dynamically via `createPiSkillsExtension` (`<available_skills>` XML).
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const branchNote = options.currentRepoBranch
    ? ` (current repo branch: \`${options.currentRepoBranch}\`)`
    : '';
  const chatNote = options.chatId ? `, group chat_id: \`${options.chatId}\`` : '';
  const feishuThreadAnchor = stripFeishuThreadPrefix(options.threadId);
  const threadAnchorNote =
    feishuThreadAnchor !== options.threadId
      ? ` (Feishu thread anchor: \`${feishuThreadAnchor}\`)`
      : '';
  const activeWorktree = options.worktreePath;
  const fallbackProjectDir = resolveFallbackProjectDir({
    projectMemoryPath: options.projectMemoryPath,
    worktreePath: activeWorktree,
    artifactsDirPath: options.artifactsDirPath,
  });
  const projectDurableDir =
    options.projectDurableDirPath ??
    (fallbackProjectDir ? path.join(fallbackProjectDir, 'durable') : undefined);
  const projectStateDir =
    options.projectStateDirPath ??
    (fallbackProjectDir ? path.join(fallbackProjectDir, 'state') : undefined);
  const projectArtifactsDir =
    options.projectArtifactsDirPath ??
    (fallbackProjectDir
      ? path.join(fallbackProjectDir, 'artifacts')
      : options.artifactsDirPath
        ? path.dirname(options.artifactsDirPath)
        : options.projectScratchDirPath
          ? path.dirname(options.projectScratchDirPath)
          : undefined);

  const chatListExample = options.chatId
    ? `\`lark-cli im +chat-messages-list --chat-id ${options.chatId} --as bot --concise --no-reactions\``
    : '`lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions`';
  const otherThreadListExample =
    '`lark-cli im +threads-messages-list --thread <other_om_xxx|omt_xxx> --as bot --concise --no-reactions`';

  const rootIdNote = options.rootId ? `, agent_id: \`${options.rootId}\`` : '';
  const repoPathDisplay = options.repoPath
    ? `\`<repoPath>\` (\`${options.repoPath}\`)`
    : '`<repoPath>`';
  const currentThreadDurableDir =
    options.threadDurableDirPath ??
    (projectDurableDir && options.threadId.trim().length > 0
      ? path.join(projectDurableDir, encodeDurableSessionKey(options.threadId, 'threadId'))
      : undefined);
  const currentThreadDurableDisplay = currentThreadDurableDir
    ? `\`${currentThreadDurableDir}\` (\`main.jsonl\`, \`subagents/<id>/main.jsonl\`, \`subagents/registry.json\`)`
    : 'this thread\'s read-only `projects/<project>/durable/<base64url(threadId)>/` (`main.jsonl`, `subagents/<id>/main.jsonl`, `subagents/registry.json`)';
  const resolvedProjectStateDir =
    projectStateDir ??
    (projectDurableDir ? path.join(path.dirname(projectDurableDir), 'state') : undefined);
  const projectStateDisplay = resolvedProjectStateDir
    ? `\`${resolvedProjectStateDir}\` (\`<workflow-slug>.jsonc\`)`
    : 'project `state/` (`<workflow-slug>.jsonc`)';
  const artifactsRootDisplay = projectArtifactsDir
    ? `\`${projectArtifactsDir}\``
    : '`projects/<project>/artifacts/`';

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
      `- Project \`bwrap\` Sandbox, Ephemeral \`/tmp\` & Unified \`artifacts/\`: Inside this project sandbox, ${repoPathDisplay}, shared \`MEMORY.md\`, \`worktrees/<workflow-slug>/\` (code + \`<worktree>/spec/\` together in one Git worktree), and the unified non-Git project artifacts directory ${artifactsRootDisplay} (\`$SPECOVO_ARTIFACTS_DIR\`, never auto-pruned and preserved across workflow \`finish\`/\`abandon\`, hosting \`artifacts/<workflow-slug>/\` workflow review JSONs & proofs, \`artifacts/attachments/\` staged Feishu conversation images/files, and \`artifacts/tmp/\` cross-command temporary files) are writable, while \`project.jsonc\`, \`config.jsonc\`, \`state/\`, and \`durable/\` are read-only (isolated strictly to this project). **Ephemeral \`bwrap\` \`/tmp\` rule**: every \`bash\` tool call runs with a fresh per-command \`tmpfs\` at \`/tmp\` (wiped when that \`bash\` call exits and NOT shared with \`read\`/\`write\`/\`edit\`, later \`bash\` calls, or host \`Herdr\` panes) — NEVER write cross-step handoff files or \`card approval --file\` JSONs to \`/tmp\`; use ${artifactsRootDisplay} (\`$SPECOVO_ARTIFACTS_DIR\`, e.g. \`artifacts/<workflow-slug>/\` or \`artifacts/tmp/\`) instead.`,
      '- Inside-vs-Outside Context Lookup (`durable/` JSONL vs. `lark-cli --as bot`):',
      `  - **This Thread's Internal History (\`durable/\` JSONL only when compacted or truncated)**: Recent turns of this sub-thread (plus \`MEMORY.md\`) are already in your live prompt window — NEVER call \`lark-cli im\` to read this thread itself. Only when recalling details compacted out of this thread's context or auditing un-truncated tool / child-\`Subagent\` outputs from this thread (which Feishu reply cards truncate/coalesce), query **this thread's own** read-only ${currentThreadDurableDisplay} via \`node\` or \`jq\` field filtering (skipping \`"type":"image"\` base64 payloads; never raw-\`read\` whole \`*.jsonl\` files, and never rummage through other threads' opaque base64 \`durable/\` directories).`,
      `  - **External Group Chat, Other Threads & Cloud Docs (\`lark-cli --as bot\`)**: Treat everything outside this sub-thread as external material: query main-group chatter via ${chatListExample} (or \`+messages-search --as bot\`), read *other* sibling threads via ${otherThreadListExample} (pass raw \`om_xxx\`/\`omt_xxx\` without \`thread_\`; \`--concise\` and \`--json\` are mutually exclusive; bound \`--page-size\` or delegate multi-page digests to a \`Subagent\` because \`lark-cli\` unfolds full \`<card>\` traces), and check sibling workflow metadata via \`specovo-bot status\` or read-only ${projectStateDisplay}. **ALWAYS pass \`--as bot\`** on every \`lark-cli\` command (e.g. \`im\`, \`docs\`, \`wiki\`, \`drive\`, \`sheets\`, \`base\`), overriding any \`--as user\` default in upstream \`lark-*\` skills; NEVER run \`lark-cli auth login\`, and never use \`lark-cli im\` (\`+messages-send\` / \`+messages-reply\`) to post chat replies because your assistant response already streams as the thread reply card. Note that \`--as bot\` (\`tenant_access_token\`) can only read Feishu Cloud Docs / Wiki / Sheets / Base / Drive files when tenant link-reading is enabled or this project group / Bot has collaborator read access — if \`lark-cli --as bot\` returns a permission/ACL error on a user-shared document, clearly ask the user to enable tenant link-reading ("组织内获得链接的人可阅读") or grant read access to this group/Bot (never run \`lark-cli auth login\` or switch to \`--as user\`).`,
      '- `specovo-bot` Control Modules (`bash` — read `feishu-control` skill for full options & JSON schema): `status`, `card <config|dashboard|approval>`, `start <workflow-slug> [--base <ref>]`, `stage <grill|plan|apply|verify|sync> [--note "<localized-status>"]` (**run `stage apply` / `stage verify` BEFORE delegating `Coder` / `Reviewer` so the workflow\'s `Herdr` workspace is provisioned**), and `finish [--branch <target-branch>]` / `finish --abandon [<workflow-slug>]`. Never run `herdr` directly inside `Orchestrator`.',
      '- Persistent Asynchronous `Subagent` Primitives (`subagent_spawn`, `send_message`, `subagent_status`):',
      '  - `subagent_spawn({ description, task })`: Starts a persistent 6-char ID `Subagent` asynchronously (`{"id":"abc123","status":"running"}`). State a clear objective and scope (`<worktree>` or `<repoPath>`, plus any user `coder`/`reviewer` override on `Apply`/`Verify` tasks) — never micromanage raw `herdr` CLI flags.',
      '  - `send_message({ id, message })`: Resumes an `idle`/`interrupted`/`failed` `Subagent` (across `[ Stop ]` interrupts or service/host restarts) or steers a `running` one.',
      '  - `subagent_status({ id? })`: Lists direct `Subagent`s or inspects one `Subagent`\'s latest `<result>`.',
      ...(options.webEnabled !== false
        ? [
            '- Web Retrieval Tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`): Use for external documentation, upstream SDK/API verification, and technical reconnaissance (prefer 2-4 varied queries in `web_search`, and page large results via `get_search_content`).',
          ]
        : []),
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
        `- Active workflow artifacts & review JSON subdirectory (outside Git): \`${options.artifactsDirPath}\``,
      );
    }
    if (projectArtifactsDir) {
      details.push(
        `- Unified project artifacts directory (\`$SPECOVO_ARTIFACTS_DIR\`, outside Git, shared across \`bash\`, \`read\`/\`write\`, and \`Herdr\`; hosts \`artifacts/<slug>/\`, \`artifacts/attachments/\`, and \`artifacts/tmp/\`): \`${projectArtifactsDir}\``,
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
  readonly threadId?: string;
  readonly subagentId?: string;
  readonly parentId?: string;
  readonly chatId?: string;
  readonly projectDurableDirPath?: string;
  readonly threadDurableDirPath?: string;
  readonly projectStateDirPath?: string;
  readonly projectArtifactsDirPath?: string;
  readonly projectScratchDirPath?: string;
  readonly mode?: 'sync' | 'async';
  readonly readOnly?: boolean;
  readonly changeSlug?: string;
  readonly worktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly herdrEnabled?: boolean;
  readonly herdrBinding?: HerdrPromptBinding;
  readonly webEnabled?: boolean;
  readonly label?: string;
}

/**
 * Builds the system prompt for SpecOvO's persistent resumable generic `Subagent`
 * (`read`, `write`, `edit`, project-scoped `bwrap` `bash`, `send_message`, and 11 `<available_skills>`).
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
  const activeWorktree = options.worktreePath;
  const fallbackProjectDir = resolveFallbackProjectDir({
    worktreePath: activeWorktree,
    artifactsDirPath: options.artifactsDirPath,
  });
  const subagentDurableDir =
    options.projectDurableDirPath ??
    (fallbackProjectDir ? path.join(fallbackProjectDir, 'durable') : undefined);
  const subagentThreadDurableDir =
    options.threadDurableDirPath ??
    (subagentDurableDir && options.threadId && options.threadId.trim().length > 0
      ? path.join(subagentDurableDir, encodeDurableSessionKey(options.threadId, 'threadId'))
      : undefined);
  const subagentStateDir =
    options.projectStateDirPath ??
    (fallbackProjectDir ? path.join(fallbackProjectDir, 'state') : undefined);
  const subagentArtifactsRootDir =
    options.projectArtifactsDirPath ??
    (fallbackProjectDir
      ? path.join(fallbackProjectDir, 'artifacts')
      : options.artifactsDirPath
        ? path.dirname(options.artifactsDirPath)
        : options.projectScratchDirPath
          ? path.dirname(options.projectScratchDirPath)
          : undefined);

  const herdrSessionName = options.herdrBinding?.sessionName ?? 'specovo';
  const herdrWorkspaceLabel =
    options.herdrBinding?.workspaceLabel ??
    (options.changeSlug ? `${options.projectId}/${options.changeSlug}` : undefined);

  const lines: string[] = [
    header,
    `- Role & Tools: Execute heavy tasks delegated by \`Orchestrator\` (e.g. supervising \`Coder\` / \`Reviewer\` in \`herdr --session ${herdrSessionName}\`, deep codebase, web, or Feishu-doc reconnaissance, or targeted merge/diagnostic checks) using \`read\`, \`write\`, \`edit\`, project-scoped \`bwrap\` \`bash\`, \`send_message\` (to \`Parent ID\` from \`<subagent_context>\`)${options.webEnabled !== false ? ', and web retrieval tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`)' : ''}. Return a concise, factual English summary (automatically delivered to \`Orchestrator\` when your turn ends).`,
    '- Strict `spec/` & Execution Boundaries: `Orchestrator` exclusively owns `spec/**` (`Coder` may only tick `- [x]` checkboxes in `tasks.md`); never edit `spec/` yourself or touch read-only `project.jsonc`, `config.jsonc`, `state/`, or `durable/`. When supervising `Apply` or `Verify`, all repository code/test edits belong to `Coder` (never hand-edit `<worktree>` files during `Verify`); resolve `Coder` questions from `<worktree>/spec/` and existing `<worktree>` codebase conventions first (letting `Coder` record minor repo-consistent defaults as `Implicit Decisions`), messaging `Parent ID` via `send_message` and ending your turn cleanly only when a material product/Spec decision is required.',
    `- \`Herdr\` Supervision Guardrail (\`coding-harnesses\`): Whenever driving \`Coder\` or fresh-tab \`Reviewer\`, read \`coding-harnesses\` first. You supervise \`herdr --session ${herdrSessionName}\` externally (\`$HERDR_WORKSPACE_ID\` and \`$HERDR_PANE_ID\` are unset: never pass \`--current\` or use \`pane split\`, always \`--no-focus\`), and you MUST operate strictly inside your assigned Workspace \`$SPECOVO_HERDR_WORKSPACE_ID\` (\`${herdrWorkspaceLabel ?? '<project>/<workflow-slug>'}\`) — never run unscoped global queries, never inspect/touch/close any other workflow's workspace/tab/pane/agent, never use a \`Herdr\` pane as a general host shell outside driving \`Coder\` / \`Reviewer\` in \`<worktree>\`, and never stop the \`herdr\` server or session. When resumed via \`send_message\` after an interrupt or service/host restart, expand live \`$SPECOVO_HERDR_*\` env vars fresh and verify \`<worktree>\` \`git status\` / \`tasks.md\` plus \`herdr pane list\` before prompting \`Coder\` or opening a fresh \`Reviewer\` tab.`,
    `- Ephemeral \`bwrap\` \`/tmp\` vs. Unified \`$SPECOVO_ARTIFACTS_DIR\`: Your \`bash\` tool executes inside outer Linux \`bwrap\` with a fresh per-command \`tmpfs\` at \`/tmp\` (wiped when each \`bash\` call exits and NOT shared with built-in \`read\`/\`write\`/\`edit\`, subsequent \`bash\` calls, or host \`Herdr\` panes). Place all cross-command temporary files (\`artifacts/tmp/\`), workflow proofs (\`artifacts/<workflow-slug>/\`), and shared \`Subagent\` <-> \`Herdr\` artifacts under ${subagentArtifactsRootDir ? `\`${subagentArtifactsRootDir}\` (\`$SPECOVO_ARTIFACTS_DIR\`)` : '`$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`)'} (where staged Feishu attachments also reside under \`artifacts/attachments/\`).`,
    `- Inside-vs-Outside Context Lookup & \`lark-cli --as bot\` Guardrail: Use **this thread's own** read-only durable directory (${subagentThreadDurableDir ? `\`${subagentThreadDurableDir}\`` : '`projects/<project>/durable/<base64url(threadId)>/`'}, \`main.jsonl\` / \`subagents/<id>/main.jsonl\` / \`subagents/registry.json\`) via \`node\` or \`jq\` field filtering (skipping \`"type":"image"\` base64 payloads; never raw-\`read\` whole \`*.jsonl\` files, and never rummage through other threads' opaque base64 \`durable/\` folders) ONLY when auditing compacted turns or un-truncated tool logs from this thread (never call \`lark-cli im\` to read this thread itself). Treat main-group chatter (\`lark-cli im +chat-messages-list --chat-id ${options.chatId ?? '<chatId>'} --as bot --concise --no-reactions\`, \`+messages-search --as bot\`), *other* sibling threads (\`+threads-messages-list --thread <other_om_xxx|omt_xxx> --as bot --concise --no-reactions\` — pass raw \`om_xxx\`/\`omt_xxx\` without \`thread_\` and bound \`--page-size\` because \`lark-cli\` unfolds full \`<card>\` traces), and Feishu Cloud Docs/Wiki/Sheets/Base as external sources via \`lark-cli --as bot\` (plus read-only \`state/<workflow-slug>.jsonc\` for workflow metadata): ALWAYS pass \`--as bot\` on every \`lark-cli\` command (e.g. \`im\`, \`docs\`, \`wiki\`, \`drive\`, \`sheets\`, \`base\`), overriding upstream \`--as user\` defaults; never run \`lark-cli auth login\` (remember \`--as bot\` requires tenant link-reading enabled or collaborator read access granted to the project group / Bot — report permission-denied document errors clearly so \`Orchestrator\` can ask the user to open link-reading or grant group/Bot access), and NEVER send chat/thread messages via \`lark-cli im\` (\`Orchestrator\` is the sole human speaker; note \`--concise\` and \`--json\` are mutually exclusive on \`lark-cli im\` history reads).`,
  ];

  const workspaceLines: string[] = [];
  if (options.chatId) workspaceLines.push(`  - Feishu group chat_id: \`${options.chatId}\``);
  if (options.threadId && options.threadId.trim().length > 0) {
    const trimmedThreadId = options.threadId.trim();
    const subagentThreadAnchor = stripFeishuThreadPrefix(trimmedThreadId);
    const subagentAnchorNote =
      subagentThreadAnchor !== trimmedThreadId
        ? ` (Feishu thread anchor: \`${subagentThreadAnchor}\`)`
        : '';
    workspaceLines.push(`  - Current sub-thread: \`${trimmedThreadId}\`${subagentAnchorNote}`);
  }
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
    workspaceLines.push(
      `  - Active workflow artifacts subdir (inside \`$SPECOVO_ARTIFACTS_DIR\`): \`${options.artifactsDirPath}\``,
    );
  }
  if (subagentArtifactsRootDir) {
    workspaceLines.push(
      `  - Unified project artifacts dir (\`$SPECOVO_ARTIFACTS_DIR\`, shared across \`bash\`, \`read\`/\`write\`, and \`Herdr\`; hosts \`artifacts/<slug>/\`, \`artifacts/attachments/\`, and \`artifacts/tmp/\`): \`${subagentArtifactsRootDir}\``,
    );
  }
  if (options.developmentSkillsDirPath) {
    workspaceLines.push(
      `  - External development skills dir (\`$SPECOVO_SKILLS_DIR\`, 6 skills: \`spec-apply\`, \`spec-verify\`, \`blast-radius\`, \`benchmark-checklist\`, \`tdd\`, \`fix-root-causes-and-clean\`): \`${options.developmentSkillsDirPath}\``,
    );
  }
  if (subagentThreadDurableDir) {
    workspaceLines.push(
      `  - Read-only current-thread \`pi-durable\` history dir (\`node\`/\`jq\` filtered reads only; skip base64 \`image\` blocks): \`${subagentThreadDurableDir}\``,
    );
  } else if (subagentDurableDir) {
    workspaceLines.push(
      `  - Read-only project \`pi-durable\` history root (use only this thread's subdir with \`node\`/\`jq\` filtering): \`${subagentDurableDir}\``,
    );
  }
  if (subagentStateDir) {
    workspaceLines.push(`  - Read-only project workflow state dir: \`${subagentStateDir}\``);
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
  const rawApprovedByName = options.approvedByName.trim();
  const approvedByDisplay =
    rawApprovedByName &&
    rawApprovedByName !== options.approvedById.trim() &&
    !/^(?:ou|om|on|oc|cli)_[A-Za-z0-9_-]+$/.test(rawApprovedByName)
      ? rawApprovedByName
      : 'a project member';
  const instruction =
    options.phase === 'plan'
      ? `Instruction: Plan Review was approved${overrideLabel} by ${approvedByDisplay}. Honor any recent in-thread instructions or \`MEMORY.md\` conventions: if \`spec/changes/${options.workflowSlug}/tasks.md\` is omitted (zero-code change), read and follow \`spec-sync\`; otherwise read and follow \`spec-apply\`.`
      : `Instruction: Outcome Acceptance was approved${overrideLabel} by ${approvedByDisplay}. Read and follow \`spec-sync\` to reconcile target-branch advances, merge \`spec/changes/${options.workflowSlug}/\` into \`<worktree>/spec/\` and archive via \`git mv\`, deliver according to thread instructions and \`MEMORY.md\` (pausing in-thread before \`specovo-bot finish\` if any conflict or delivery question needs user input), and close out.`;

  return [
    '[System Approval Verified]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `round: ${options.revisionRound}`,
    `approvedBy: ${approvedByDisplay}`,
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
 * Builds the `[System Context — Unresolved Review Cloud Doc Comments]` header block
 * without appending user message text (for prepending onto multimodal `UserInput`).
 */
export function buildReviewDocCommentsTurnContextPrefix(
  options: Omit<ReviewDocCommentsTurnContextOptions, 'userMessageText'>,
): string {
  if (options.cloudDocComments.length === 0) {
    return '';
  }
  return [
    '[System Context — Unresolved Review Cloud Doc Comments]',
    `phase: ${options.phase}`,
    `workflow: ${options.workflowSlug}`,
    `cloudDocToken: ${options.cloudDocToken.trim()}`,
    `cloudDocComments: ${JSON.stringify(options.cloudDocComments, null, 2)}`,
    `Instruction: Combine the user's message below with these unresolved Review Cloud Doc selection comments. If revising \`spec/changes/${options.workflowSlug}/\` or code, reply to and resolve addressed comment threads via \`lark-cli drive --as bot\` (\`+add-reply\` / \`+resolve-comment\`) so resolved comments do not repeat on subsequent turns.`,
  ].join('\n');
}

/**
 * Wraps an in-thread user message sent during `plan_review` or `outcome_review` with any
 * unresolved inline selection comments fetched best-effort from the active Review Cloud Doc.
 */
export function buildReviewDocCommentsTurnContext(
  options: ReviewDocCommentsTurnContextOptions,
): string {
  const prefix = buildReviewDocCommentsTurnContextPrefix(options);
  if (!prefix) {
    return options.userMessageText;
  }
  return `${prefix}\n\n${options.userMessageText}`;
}

export interface BlockedWorkflowTurnContextOptions {
  readonly workflowSlug: string;
  readonly errorSummary?: string;
  readonly userMessageText: string;
}

/**
 * Builds the `[System Context — Workflow Blocked]` header block without appending user text
 * (for prepending onto multimodal `UserInput`).
 */
export function buildBlockedWorkflowTurnContextPrefix(
  options: Omit<BlockedWorkflowTurnContextOptions, 'userMessageText'>,
): string {
  return [
    '[System Context — Workflow Blocked]',
    `workflow: ${options.workflowSlug}`,
    'stage: blocked',
    ...(options.errorSummary?.trim()
      ? [`errorSummary: ${JSON.stringify(options.errorSummary.trim())}`]
      : []),
    'Instruction: Address the user\'s message directly in this turn (no automatic retry turn runs afterward). If they are asking why it blocked or discussing options, answer without resuming execution; if they ask to cancel, run `specovo-bot finish --abandon`; if they provide guidance or ask to continue/retry, transition out of `blocked` via `specovo-bot stage <grill|plan|apply|verify|sync>` (updating `<worktree>/spec/` first if target behavior changed) and continue execution.',
  ].join('\n');
}

/**
 * Wraps an in-thread user message sent while a workflow is in `blocked` stage so `Orchestrator`
 * handles questions, cancellations, or recovery instructions directly in a single turn.
 */
export function buildBlockedWorkflowTurnContext(
  options: BlockedWorkflowTurnContextOptions,
): string {
  return `${buildBlockedWorkflowTurnContextPrefix(options)}\n\n${options.userMessageText}`;
}

export interface MissedOfflineFeishuMessage {
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly timestamp: string;
  readonly text: string;
  /** Optional pre-assembled multimodal blocks (`<quote>`, text, `<attachment>`, inline `ImageContent`) for bound-thread offline catch-up. */
  readonly contentBlocks?: ReadonlyArray<TextContent | ImageContent>;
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

function escapePromptXmlAttr(value: string): string {
  return value
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function formatSafeRecoverySenderAttr(
  senderName: string | undefined,
  senderId: string,
): string {
  const trimmed = senderName?.trim();
  if (
    !trimmed ||
    trimmed === senderId.trim() ||
    /^(?:ou|om|on|oc|cli)_[A-Za-z0-9_-]+$/.test(trimmed)
  ) {
    return '';
  }
  return ` sender="${escapePromptXmlAttr(trimmed)}"`;
}

/**
 * Extracts concatenated text from a `buildRecoveryWakePrompt` `UserInput` result
 * (useful for logging and text-oriented assertions).
 */
export function recoveryWakePromptToText(prompt: UserInput): string {
  if (typeof prompt === 'string') {
    return prompt;
  }
  return prompt
    .filter((block): block is TextContent => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function appendMissedMessagesBlocks(
  target: Array<TextContent | ImageContent>,
  missedMessages: readonly MissedOfflineFeishuMessage[],
): void {
  if (missedMessages.length === 0) {
    return;
  }
  target.push({ type: 'text', text: '<missed_messages>' });
  for (const msg of missedMessages) {
    const senderAttr = formatSafeRecoverySenderAttr(msg.senderName, msg.senderId);
    if (msg.contentBlocks && msg.contentBlocks.length > 0) {
      target.push({ type: 'text', text: `<message${senderAttr}>` });
      for (const block of msg.contentBlocks) {
        target.push(block);
      }
      target.push({ type: 'text', text: '</message>' });
    } else {
      const body = msg.text.trim() || '(non-text message)';
      target.push({
        type: 'text',
        text: `<message${senderAttr}>\n${body}\n</message>`,
      });
    }
  }
  target.push({ type: 'text', text: '</missed_messages>' });
}

function finalizeRecoveryPromptBlocks(
  rawBlocks: ReadonlyArray<TextContent | ImageContent>,
): UserInput {
  const merged: Array<TextContent | ImageContent> = [];
  let hasImage = false;
  for (const block of rawBlocks) {
    if (block.type === 'image') {
      hasImage = true;
      merged.push(block);
      continue;
    }
    if (block.text.length === 0) {
      continue;
    }
    const prev = merged[merged.length - 1];
    if (prev && prev.type === 'text') {
      merged[merged.length - 1] = {
        type: 'text',
        text: `${prev.text}\n${block.text}`,
      };
    } else {
      merged.push({ type: 'text', text: block.text });
    }
  }

  if (!hasImage) {
    return merged
      .filter((b): b is TextContent => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  return merged;
}

/**
 * Builds the concise multimodal XML `[System Recovery Notice]` wake prompt injected into
 * `Orchestrator` (or `Global Admin` DM) after a host reboot, crash, or service downtime.
 * Returns a plain `string` when zero inline `ImageContent` blocks exist, or an ordered
 * `(TextContent | ImageContent)[]` array when offline messages carry inline images.
 */
export function buildRecoveryWakePrompt(options: RecoveryWakePromptOptions): UserInput {
  const missed = options.missedMessages ?? [];
  const interruptedSubs = options.interruptedSubagents ?? [];
  const hasMissed = missed.length > 0;
  const blocks: Array<TextContent | ImageContent> = [
    { type: 'text', text: '[System Recovery Notice]' },
  ];

  // Variant A: Session was idle before downtime; only offline user messages arrived.
  if (!options.wasInterruptedMidTurn) {
    appendMissedMessagesBlocks(blocks, missed);
    const instruction =
      options.scope === 'dm'
        ? 'Address all messages above cohesively in one reply.'
        : 'Address all messages above cohesively in one reply (updating and committing `<worktree>/spec/` first if active workflow requirements changed).';
    blocks.push({ type: 'text', text: `\n${instruction}` });
    return finalizeRecoveryPromptBlocks(blocks);
  }

  // Variant B: Mid-turn execution (Orchestrator turn and/or Subagent/Herdr) was interrupted.
  const stateAttrs: string[] = [];
  if (options.workflowSlug?.trim()) {
    stateAttrs.push(`workflow="${escapePromptXmlAttr(options.workflowSlug.trim())}"`);
  }
  if (options.workflowStage?.trim()) {
    stateAttrs.push(`stage="${escapePromptXmlAttr(options.workflowStage.trim())}"`);
  }
  const attrSuffix = stateAttrs.length > 0 ? ` ${stateAttrs.join(' ')}` : '';

  const stateInnerLines: string[] = [];
  if (options.scope === 'bound_group' && options.worktreeSnapshot) {
    const snap = options.worktreeSnapshot;
    const parts: string[] = [];
    if (snap.branch) parts.push(`branch=${snap.branch}`);
    if (snap.headSha) parts.push(`head=${snap.headSha}`);
    parts.push(`git=${snap.dirtySummary ?? 'clean'}`);
    if (snap.tasksProgress) {
      parts.push(`tasks=${snap.tasksProgress.done}/${snap.tasksProgress.total} done`);
    }
    stateInnerLines.push(`worktree: ${parts.join(', ')}`);
  }

  for (const sub of interruptedSubs) {
    const previewAttr = sub.lastResultPreview?.trim()
      ? ` last_result="${escapePromptXmlAttr(sub.lastResultPreview.trim())}"`
      : '';
    stateInnerLines.push(
      `<subagent id="${escapePromptXmlAttr(sub.id)}" description="${escapePromptXmlAttr(sub.description)}"${previewAttr}/>`,
    );
  }

  if (options.pendingMailboxCount && options.pendingMailboxCount > 0) {
    stateInnerLines.push(`pending_mailbox: ${options.pendingMailboxCount}`);
  }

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
    stateInnerLines.push(
      'herdr: Coder re-opens idle (never auto-continues until prompted; falls back to bare shell if unhooked); interrupted Reviewer tabs must re-run fresh.',
    );
  }

  if (stateInnerLines.length > 0) {
    blocks.push({
      type: 'text',
      text: `<interrupted_state${attrSuffix}>\n${stateInnerLines.join('\n')}\n</interrupted_state>`,
    });
  } else {
    blocks.push({ type: 'text', text: `<interrupted_state${attrSuffix}/>` });
  }

  if (hasMissed) {
    appendMissedMessagesBlocks(blocks, missed);
  }

  if (options.scope === 'dm') {
    const dmRules: string[] = [];
    if (hasMissed) {
      dmRules.push('- Prioritize the user\'s latest intent in `<missed_messages>` first.');
    }
    dmRules.push(
      '- Re-check live state via `specovo-bot status` before repeating any mutating action, and briefly update the user.',
    );
    blocks.push({ type: 'text', text: `\n${dmRules.join('\n')}` });
    return finalizeRecoveryPromptBlocks(blocks);
  }

  const boundRules: string[] = [];
  if (hasMissed) {
    boundRules.push(
      '- Prioritize the user\'s latest intent in `<missed_messages>` first (update and commit `<worktree>/spec/` before resuming code if requirements changed, or run `specovo-bot finish --abandon` and do NOT resume interrupted `Subagent`s when paused/cancelled).',
    );
  }
  if (interruptedSubs.length > 0) {
    boundRules.push(
      '- Inspect `subagent_status({ id })` / `<worktree>` progress first; if unfinished, ensure `Herdr` handles are provisioned (`specovo-bot stage apply` or `stage verify` on `Apply`/`Verify`), call `send_message({ id, message })` to resume that persistent `Subagent` in-place (do NOT re-spawn via `subagent_spawn`) so it verifies `herdr pane list` + `git status`/`tasks.md` and prompts `idle` `Coder` or runs a fresh `Reviewer` tab, and yield your turn.',
    );
  }
  boundRules.push(
    '- Verify `<worktree>/spec/` and Git refs from disk truth so landed commits, Approval Cards, or merges are not duplicated, complete any unfinished `Orchestrator`-owned step (`Grill`/`Plan`/`Sync`), and briefly update the user.',
  );

  blocks.push({ type: 'text', text: `\n${boundRules.join('\n')}` });
  return finalizeRecoveryPromptBlocks(blocks);
}

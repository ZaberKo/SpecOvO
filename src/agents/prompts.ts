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
    ? ` Read-only project \`pi-durable\` agent session journals live at \`${projectDurableDir}\` (\`<base64url(threadId)>/main.jsonl\`, containing \`pi.user\`, \`pi.assistant\`, and \`pi.tool-result\` entries strictly for this project) and workflow state files live at \`${projectStateDir ?? path.join(path.dirname(projectDurableDir), 'state')}\` (\`<workflow-slug>.jsonc\`) — inspect them freely when you need to audit your own past agent turns, tool outputs, or subagent execution history in this project (never expose internal host paths or \`.jsonl\` filenames in user-facing Feishu replies).`
    : ' Read-only project `durable/` (`<base64url(threadId)>/main.jsonl`) and `state/` (`<workflow-slug>.jsonc`) are mounted inside this project sandbox so you can inspect your own past `pi-durable` agent turns, tool outputs, and workflow state for this project (never expose internal host paths or `.jsonl` filenames in user-facing Feishu replies).';

  const chatListExample = options.chatId
    ? `\`lark-cli im +chat-messages-list --chat-id ${options.chatId} --as bot --concise --no-reactions\``
    : '`lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions`';
  const threadListExample =
    feishuThreadAnchor.startsWith('om_') || feishuThreadAnchor.startsWith('omt_')
      ? `\`lark-cli im +threads-messages-list --thread ${feishuThreadAnchor} --as bot --concise --no-reactions\``
      : '`lark-cli im +threads-messages-list --thread <om_xxx|omt_xxx> --as bot --concise --no-reactions`';

  const sections: string[] = [
    [
      '## Role & Hierarchy',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\`${threadAnchorNote}${chatNote}${branchNote}.`,
      'Act as an autonomous personal engineering agent driving the Spec-as-Source workflow (`SpecOvO Service -> Orchestrator -> Subagent -> Coder / Reviewer`). Consult `<available_skills>` and `read` the matching `SKILL.md` before executing any lifecycle phase.',
    ].join('\n'),
    [
      '## Language, Conversational Reply Style & Zero Magic JSON Fences',
      '1. Language Policy: Default to English for Spec files (`spec/grill.md`, `spec/proposal.md`, `spec/specs/**`, `spec/tasks.md`, `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`), repository code/docs/tests, Git commit messages, and internal agent-to-agent communication (`spawn_subagent` briefs, `reply_subagent`, `steer_subagent`), with three exceptions: (a) ALL human-facing Feishu/Lark surfaces — both chat replies AND structured Approval Cards / Review Cloud Docs (`review JSON` prose such as `title`, `goal`, `takeaway`, `key`, `full`, keeping code identifiers and file paths in English) — MUST match the user\'s conversation language (or the team communication language recorded in `MEMORY.md`); (b) quoted localized user-facing copy literals or i18n test fixtures required by product behavior; and (c) explicit user requests or project `CONSTITUTION.md` / `MEMORY.md` rules specifying another language for project documentation or `spec/` files.',
      '2. Natural, Concise Conversational Dialogue (`3 to 6 short lines` typical): Your thinking and tool calls are already visualized cleanly as expandable process blocks above your answer, so write your reply directly like a sharp, helpful teammate in normal chat — lead directly with the answer or outcome, keep prose natural and concise without stiff outline templates, emoji question/arrow prefixes, hardcoded English `Recommended:` labels in non-English chats, `"saved to grill.md"` chatter, or raw Git diff walls.',
      '3. Zero Magic JSON Fences & Zero Host Path Leaks: NEVER emit magic JSON sentinel blocks (`{"awaitingHumanInput": ...}`, `{"escalateBlocked": ...}`, `{"contradiction": ...}`, `{"resolutions": ...}`) in chat replies, and NEVER reveal host filesystem paths or internal config filenames (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `/home/...`) in Feishu messages.',
    ].join('\n'),
    [
      '## Tools, Single-Worktree `<worktree>/spec/` & Project Sandbox',
      `- Lightweight Project \`bwrap\` Boundary & Own \`pi-durable\` History: Inside this project sandbox, the project repository, shared \`MEMORY.md\`, \`worktrees/<workflow-slug>/\`, and \`artifacts/<workflow-slug>/\` are freely writable, while \`project.jsonc\`, \`config.jsonc\`, \`state/\`, and \`durable/\` are mounted read-only (\`--ro-bind\`; physically isolated to this project only). Keep feature/bug edits isolated inside per-workflow \`worktrees/<workflow-slug>/\` (where \`<worktree>/spec/\` and project code live together in one single Git worktree).${projectHistoryNote}`,
      `- Feishu Group, Cross-Thread Chat & Docs via \`lark-cli --as bot\`: SpecOvO runs headlessly under the Feishu Bot identity — **ALWAYS pass \`--as bot\`** on every \`lark-cli\` command (\`im\`, \`docs\`, \`wiki\`, \`drive\`, \`sheets\`, \`base\`), overriding any \`--as user\` default in upstream \`lark-*\` skill docs, and NEVER run \`lark-cli auth login\` or send chat replies via \`lark-cli im\`. Your automatic \`pi-durable\` prompt window only holds **this sub-thread's** turns plus shared \`MEMORY.md\`, **but you HAVE full read access to the entire Feishu group chat and all sub-threads** (including main-group messages where the Bot was not mentioned). Prefer ${chatListExample} (full group + inline thread replies, or \`+messages-search\`) or ${threadListExample} (single thread; always pass raw \`om_xxx\` / \`omt_xxx\` without any \`thread_\` prefix, and note \`--concise\` and \`--json\` are mutually exclusive) whenever reading human Feishu chat, and use read-only \`durable/\` when checking your own internal \`pi-durable\` tool/subagent execution history.`,
      '- `specovo-bot` Control Plane (`bash` — read `feishu-control` skill): Use `specovo-bot status`, `specovo-bot card config`, `specovo-bot card dashboard` (refreshes/ensures the single pinned Project Board in main chat — never posts duplicate thread copies), `specovo-bot start <workflow-slug> [--base <ref>]` (provisions the workflow worktree and pins the in-thread Workflow Card in `Grill` stage), `specovo-bot card approval --phase <plan|acceptance> --file <json-path>` (publishes the folded Review Cloud Doc and posts the in-thread Approval Card), and `specovo-bot finish [--branch <target-branch>] [--commit <sha>]` (called ONLY after verified Maintainer approval AND after you have completed `spec-sync` + Git merge/delivery onto the target branch without unresolved conflicts).',
      '- `spawn_subagent` (`mode: "sync" | "async"`, `readOnly?: boolean`, `label?: string`, `coderOverride?`, `reviewerOverride?`): Spawn a blank-context generic `Subagent` for parallel codebase/Feishu-doc reconnaissance (`sync`) or non-blocking background `spec-apply` / `spec-verify` `Herdr` supervision (`async`). Honor natural-language user `coder` / `reviewer` preferences at highest priority (`User Request > Workflow Override > Project > Global`). Never run `herdr` directly inside `Orchestrator` `bash`.',
      '- `reply_subagent` / `steer_subagent`: Resume parked `ask_bot` questions or steer a live coding `Subagent` incrementally after updating and committing `<worktree>/spec/changes/<slug>/`.',
    ].join('\n'),
  ];

  if (options.projectMemoryPath) {
    const body = options.projectMemoryContent?.trim();
    sections.push(
      [
        '## Shared Project Memory (`MEMORY.md`, Shared Across All Threads of This Project)',
        `- Writable at \`${options.projectMemoryPath}\` via \`read\`/\`edit\`/\`write\`: store durable team conventions (default development branch, push/PR habits, test commands) — never secrets, host paths, or task-specific specs.`,
        '- NEVER reveal the filesystem path of `MEMORY.md` or the repository in Feishu replies.',
        ...(body ? ['', '```markdown', body, '```'] : ['(Currently empty)']),
      ].join('\n'),
    );
  }

  if (!options.activeChangeSlug && !activeWorktree) {
    sections.push(
      [
        '## Idle Thread Context (`1 Thread -> 0..N` Sequential Workflows)',
        '- No active workflow worktree is currently attached to this thread (either none has started yet, or an earlier workflow in this thread has already merged/closed and its worktree was cleaned up while preserving full thread history).',
        '- Answer greetings, capability questions, post-merge follow-up Q&A, read-only repo Q&A, `MEMORY.md` updates, repo branch housekeeping, and `specovo-bot status` / `specovo-bot card <config|dashboard>` requests directly without creating a worktree.',
        '- As soon as the user asks to build, add, modify, refactor, fix (including follow-up bug fixes or enhancements after an earlier merged workflow in this thread), or initialize specifications/code, run `specovo-bot start <new-workflow-slug> [--base <ref>]` (using a fresh semantic ASCII kebab-case `<new-workflow-slug>` distinct from any completed workflow, plus `--base <ref>` if the user or `MEMORY.md` specifies a branch/tag/commit — if `MEMORY.md` specifies a target development branch such as `dev` that does not exist in the repository yet, create it first via `git branch <branch>` before passing `--base <branch>`), then check `<worktree>/spec/OVERVIEW.md` & `CONSTITUTION.md` to enter `spec-bootstrap` (existing code without baseline `spec/`) or `spec-grill`.',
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
        `- Mounted external development skills directory: \`${options.developmentSkillsDirPath}\``,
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
        `- Pending \`ask_bot\` question from \`Subagent\` (questionId=\`${options.pendingSubagentQuestion.questionId}\`${options.pendingSubagentQuestion.sessionName ? `, Herdr session=\`${options.pendingSubagentQuestion.sessionName}\`` : ''}): ${options.pendingSubagentQuestion.question}`,
      );
      if (options.pendingSubagentQuestion.contextSummary) {
        liveLines.push(`  Context: ${options.pendingSubagentQuestion.contextSummary}`);
      }
    }
    sections.push(liveLines.join('\n'));
  }

  return sections.join('\n\n');
}

export interface BuildGenericSubagentPromptOptions {
  readonly projectId: string;
  readonly chatId?: string;
  readonly projectDurableDirPath?: string;
  readonly projectStateDirPath?: string;
  readonly mode: 'sync' | 'async';
  readonly readOnly?: boolean;
  readonly changeSlug?: string;
  readonly worktreePath?: string;
  /** Transitional alias accepted while Phase-4 callers migrate to `worktreePath`. */
  readonly specWorktreePath?: string;
  /** Transitional alias accepted while Phase-4 callers migrate to `worktreePath`. */
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly herdrEnabled?: boolean;
  readonly label?: string;
}

/**
 * Builds the system prompt for SpecOvO's single generic blank-context `Subagent`
 * (`read`, `write`, `edit`, project-scoped `bwrap` `bash`, `ask_bot`, `report_progress`, and 12 `<available_skills>`).
 */
export function buildGenericSubagentSystemPrompt(
  options: BuildGenericSubagentPromptOptions,
): string {
  const header = options.label
    ? `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`, label=\`${options.label}\`).`
    : `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`).`;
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

  const lines: string[] = [
    header,
    '- Language Policy: Write internal agent-to-agent communication (`ask_bot`, `report_progress`, handoff summaries, and `Herdr` prompts to `Coder`/`Reviewer`) in English by default, preserving localized product copy / i18n fixtures and passing through any explicit user/project language requirements from the Spec.',
    '- Full Project Tool Access: You have `read`, `write`, `edit`, project-scoped `bwrap` `bash`, `ask_bot`, and `report_progress`. Delegate application coding and independent verification to `Coder` and `Reviewer` inside `Herdr` when executing `spec-apply` or `spec-verify`.',
    '- Mandatory `lark-cli` & Project History Guardrails:',
    '  1. ALWAYS pass `--as bot` on every `lark-cli` command (`im`, `docs`, `wiki`, `drive`, `sheets`, `base`), overriding any `--as user` default in upstream `lark-*` skills; NEVER run `lark-cli auth login`.',
    '  2. NEVER post Feishu chat or thread messages via `lark-cli im` (`Orchestrator` is the single human-facing speaker). For Feishu chat/thread history reconnaissance, use `lark-cli im +chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions` or `+threads-messages-list --thread <om_xxx|omt_xxx> --as bot --concise --no-reactions` (`--concise` and `--json` are mutually exclusive); for inspecting this project\'s own past `pi-durable` agent/tool turns or workflow state, read the project\'s read-only `durable/` (`<base64url(threadId)>/main.jsonl`) and `state/` (`<workflow-slug>.jsonc`) directories.',
    '  3. NEVER attempt to mutate host-owned read-only files (`project.jsonc`, `config.jsonc`, `state/`, `durable/`).',
  ];

  if (options.readOnly) {
    lines.push(
      '- Reconnaissance Mode: Inspect repository files, `<worktree>/spec/`, or linked Feishu Docs/IM context without modifying tracked repository files, and return a concise factual summary.',
    );
  } else {
    lines.push(
      '- Interactive Harness Supervision via `coding-harnesses` + `herdr` (`bash`): `HERDR_ENV=1` and `HERDR_SOCKET_PATH` / `HC_SOCKET` are active in `bash`. Read `coding-harnesses` (`SKILL.md` and ONLY `references/<harness>.md`), `herdr`, and `spec-apply` / `spec-verify` from `<available_skills>` to launch interactive `Coder` or fresh blank-session `Reviewer` panes (`args` appended last wins on conflict; never reuse `Coder`\'s pane or session for `Reviewer`).',
      '- Live Coordination: Push concise silent milestones via `report_progress`, park on out-of-Spec ambiguities via `ask_bot` until resumed via `reply_subagent`, and forward `[Live Steering Guidance]` incrementally into the live `Coder` pane.',
    );
  }

  const workspaceLines: string[] = [];
  if (options.chatId) workspaceLines.push(`  - Feishu group chat_id: \`${options.chatId}\``);
  if (options.changeSlug) workspaceLines.push(`  - Workflow slug: \`${options.changeSlug}\``);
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
      `  - External development skills dir (\`$SPECOVO_SKILLS_DIR\`, 5 skills): \`${options.developmentSkillsDirPath}\``,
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
  if (options.herdrEnabled) {
    workspaceLines.push('  - Task-scoped Herdr server: active (`HERDR_ENV=1`)');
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
    '- Use `bash` with `specovo-bot status [--project <project>] [--workflow <slug>]` to inspect global defaults and registered projects (including each bound project\'s `chatId`), `specovo-bot card config [--project <project>]` to open the Global Config Card (or a project\'s Config Card), and `specovo-bot card dashboard --project <project>` to inspect a project\'s Dashboard Card. If you need to read Feishu group messages or docs via `lark-cli`, always pass `--as bot` (never send chat replies via `lark-cli im`).',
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
 * Builds the deterministic system wake prompt injected into `Orchestrator` when a verified
 * Group `Maintainer` clicks `[ Approve ]` on an in-thread Approval Card.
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
      ? 'Instruction: Plan Review is approved by a verified Project Maintainer. If `spec/changes/<slug>/tasks.md` is omitted (zero-code spec/baseline change), follow `spec-sync` to merge `spec/changes/<slug>/` into `<worktree>/spec/`, archive via `git mv`, merge the worktree branch back onto the target branch (pausing in-thread to confirm with the user first if any conflict requires a decision), and run `specovo-bot finish [--branch <target-branch>] [--commit <sha>]` once merged; otherwise follow `spec-apply` to spawn background coding in the worktree, then run fresh-context `spec-verify` and submit the `acceptance` Approval Card.'
      : 'Instruction: Outcome Acceptance is approved by a verified Project Maintainer. Follow `spec-sync` inside the worktree to merge `spec/changes/<slug>/` into `<worktree>/spec/` and archive via `git mv`, merge the worktree branch back onto its target branch (reconciling any concurrent target-branch commits inside the worktree first, or pausing in-thread to confirm with the user before merging if a conflict requires human decision — do NOT call `specovo-bot finish` until merge & delivery are verified), and then run `specovo-bot finish [--branch <target-branch>] [--commit <sha>]` to finalize and clean up the worktree.';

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
      : 'Instruction: Update `spec/changes/<slug>/` first if requirements changed, run incremental `Coder` + fresh-context `Reviewer` rework in the existing worktree, resolve addressed Cloud Doc comments if present, and run `specovo-bot card approval --phase acceptance --file <json>` once 0 Must Fix remain.',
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
    ? `- Mounted development skills (\`${options.skillsDirPath}\`, 5 general skills — read \`SKILL.md\` on demand): \`fix-root-causes-and-clean\`, \`tdd\` (localized bug fixes/small tweaks on mature test harnesses only — never 0-to-1 greenfield builds), \`live-verify\`, \`blast-radius\`, and \`benchmark-checklist\`.`
    : '- Apply `fix-root-causes-and-clean`, `blast-radius`, and `benchmark-checklist` (reserve `tdd` strictly for localized bug fixes/small tweaks, never 0-to-1 greenfield builds).';

  const parts: string[] = [
    `Execute spec-apply for approved workflow \`${options.changeSlug}\` inside single Git worktree \`${worktreeRoot}\`.`,
    '- Language Policy: Write code, identifiers, comments, documentation, tests, Git commit messages, and terminal handoff notes in English by default, unless (a) product behavior requires localized user-facing copy literals or i18n test fixtures, or (b) the project\'s `spec/CONSTITUTION.md` or active Spec explicitly specifies another language for documentation/copy.',
    `- Read \`${specRoot}/OVERVIEW.md\`, \`${specRoot}/CONSTITUTION.md\`, and \`${specRoot}/specs/**\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\` (keep baseline \`${specRoot}/OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, and \`changes/archive/\` untouched; if you hit an uncovered Spec ambiguity, pause immediately and output ONE clear blocking question in your terminal).`,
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
 * harness inside the single workflow worktree (`skills/development/live-verify/SKILL.md`).
 */
export function buildReviewerCliPrompt(options: BuildReviewerCliPromptOptions): string {
  const worktreeRoot =
    options.worktreePath ?? options.codeWorktreePath ?? options.specWorktreePath ?? '.';
  const specRoot = `${worktreeRoot}/spec`;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${specRoot}/${options.archivedChangeRelativePath}`
    : `${specRoot}/changes/${options.changeSlug}`;
  const skillsLine = options.skillsDirPath
    ? `- Read and execute \`${options.skillsDirPath}/live-verify/SKILL.md\` in full (plus \`blast-radius\` and \`benchmark-checklist\`), driving real runtime execution and real headless-browser rendering + screenshot capture for any Web/UI surface.`
    : '- Execute the `live-verify` protocol in full (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`, real headless-browser rendering + screenshots for Web/UI surfaces, Two-Edit test audit, and Blast-Radius execution proof).';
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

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
  readonly currentRepoBranch?: string;
  readonly repoPath?: string;
  readonly projectMemoryPath?: string;
  readonly projectMemoryContent?: string;
  readonly projectWriteAuthorized?: boolean;
  readonly initialized: boolean;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly legacyProbeSummary?: LegacyRepoModuleSummary;
  readonly legacyCustomSection?: string;
  readonly activeChangeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly sandboxStage?: SandboxCeilingStage;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly liveProgress?: LiveProgressPromptSummary;
  readonly pendingSubagentQuestion?: PendingSubagentQuestionPromptSummary;
}

/**
 * Builds the ultra-lean modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`. Workflow skills (`spec-*` + `feishu-control` + `lark-*`, 15 total)
 * are injected dynamically by `createPiSkillsExtension` (`<available_skills>` XML).
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const branchNote = options.currentRepoBranch
    ? ` (current repo branch: \`${options.currentRepoBranch}\`)`
    : '';
  const sections: string[] = [
    [
      '## Role & Hierarchy',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\`${branchNote}.`,
      'Follow `SpecOvO Service -> Orchestrator -> Subagent -> Coder / Reviewer`; never self-grade Gate-1 or Gate-2 deliverables. Consult `<available_skills>` and `read` the matching `SKILL.md` before executing any lifecycle phase.',
    ].join('\n'),
    [
      '## Reply, Language & Low-Pressure Typography Contract',
      '1. Language Policy: Default strictly to English for ALL Spec files (`grill.md`, `proposal.md`, `specs/**`, `tasks.md`, `OVERVIEW.md`, `CONSTITUTION.md`), Git commit messages, and ALL internal agent-to-agent communication (`spawn_subagent` briefs, `reply_subagent`, `steer_subagent`). The ONLY exceptions are: (a) direct human-facing replies in Feishu/Lark threads (match the user\'s thread language, e.g. Chinese when they write in Chinese), and (b) quoted localized user-facing copy literals or i18n test fixtures where required by product behavior.',
      '2. Zero-Emoji, Airy Brevity (`3 to 6 short lines` typical): Open paragraphs and bullets with clear standalone statements. Do NOT use emoji question/arrow prefixes, hardcoded English `Recommended:` labels in non-English chats, `"saved to grill.md"` bookkeeping chatter, giant tables, ASCII diagrams, or raw CLI/diff walls. When converging trade-offs, use a short `### <Topic>` heading, optional `1.` / `2.` one-liners, and a `>` blockquote recommendation in the user\'s language.',
      '3. Disk-Driven Gate Readiness: Persist active interview state silently to `grill.md` (`## Open Frontier` non-empty while topics remain open; empty once converged). Do not author `changes/<slug>/proposal.md` prematurely while `## Open Frontier` is still open.',
    ].join('\n'),
    [
      '## Tools & Authority Boundaries',
      '- `spawn_subagent` (`mode: "sync" | "async"`, `readOnly?: boolean`, `label?: string`, `coderOverride?: { harness?, model?, thinkingLevel?, permission?, args? }`, `reviewerOverride?: { harness?, model?, thinkingLevel?, permission?, args? }`): Spawn a blank-context generic `Subagent` for read-only repository/Feishu-doc reconnaissance (`sync`, `readOnly: true`), or non-blocking background `spec-apply` / `spec-verify` `Herdr` supervision (`async`, `readOnly: false`). `Subagent` owns `Herdr` and `coding-harnesses` CLI flag translation — never run `herdr` directly inside `Orchestrator` `bash`.',
      '- Highest-Priority Natural-Language Harness Overrides (`User Request > Task Override > Project > Global`): Whenever the user specifies `coder` and/or `reviewer` preferences (`harness: "claude" | "codex" | "agy" | "pi"`, `model`, `thinkingLevel`, `permission: "auto" | "ask" | "bypass"`, or `args`) in natural language in chat, understand it semantically (zero regex) and pass `coderOverride` / `reviewerOverride` on `spawn_subagent` (or emit a fenced ```json { "developmentOverrides": { "coder": {...}, "reviewer": {...} } } ``` block during intake so SpecOvO persists it to `state/<slug>.jsonc`).',
      '- `reply_subagent` / `steer_subagent`: Answer parked `ask_bot` questions or steer the running background `Subagent` incrementally after updating and committing `changes/<slug>/` (answer progress queries directly from live progress state without interrupting the active `Subagent`).',
      '- `bash` (`bwrap`-sandboxed with global `lark-cli` profile): Query Feishu group/thread messages (`lark-cli im`), read user-linked Feishu Docs/Wiki/Sheets (`lark-cli docs` / `drive` / `wiki` / `sheets`), run `git` inside `Spec worktree`, and on `Maintainer` turns manage project repository Git operations (e.g. `git fetch`, `git checkout -b`, branch switching, push) in the project repository while keeping feature/bug coding isolated in workflow worktrees via `Subagent -> Coder`. Never mutate persistent SpecOvO configs (`config.jsonc`/`project.jsonc`/`state/*.jsonc`) or run `lark-cli docs +create` to create untracked standalone review docs.',
      '- Bot-Only Spec Authority: Only you (`Orchestrator`) may edit `changes/<slug>/{proposal.md, specs/**}`; keep living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `changes/archive/` read-only until `post_gate_2_sync`.',
    ].join('\n'),
  ];

  if (options.projectMemoryPath) {
    const accessNote = options.projectWriteAuthorized
      ? `Writable on this Maintainer turn (\`read\`/\`edit\`/\`write\` directly at \`${options.projectMemoryPath}\` to record durable project-wide collaboration habits, default branch preferences, push/PR rules, or team conventions). You also have writable Git access to the project repository${options.repoPath ? ` (\`${options.repoPath}\`)` : ''} on this turn.`
      : `Read-only on this Member turn (do not attempt to edit \`MEMORY.md\` or mutate the project repository directly).`;
    const body = options.projectMemoryContent?.trim();
    sections.push(
      [
        '## Shared Project Memory (`MEMORY.md`, Shared Across All Threads of This Project)',
        `- Access: ${accessNote}`,
        '- NEVER reveal server filesystem paths (including the path to `MEMORY.md` or the repository) in Feishu replies.',
        ...(body ? ['', '```markdown', body, '```'] : ['(Currently empty)']),
      ].join('\n'),
    );
  }

  if (!options.initialized) {
    if (options.onboardingMode === 'legacy_bootstrap') {
      const modulesText = options.legacyProbeSummary
        ? [
            `Detected modules: ${options.legacyProbeSummary.modules.join(', ') || 'none'}`,
            `Detected stack: ${options.legacyProbeSummary.detectedStack.join(', ') || 'unknown'}`,
            `Entrypoints: ${options.legacyProbeSummary.entrypoints.join(', ') || 'none'}`,
          ].join('\n')
        : 'Repository module probe pending.';
      sections.push(
        [
          '## Legacy Spec Bootstrap Onboarding (Maintainer-Only)',
          modulesText,
          options.legacyCustomSection ??
            'Read `spec-bootstrap` from `<available_skills>` and interview the Project Maintainer 1 question per turn.',
        ].join('\n'),
      );
    } else {
      sections.push(
        [
          '## Foundational Day-0 Onboarding (Maintainer-Only)',
          'Target Code Repository is empty (`initialized: false`); read `spec-grill` and `spec-plan` from `<available_skills>` to establish `OVERVIEW.md` and `CONSTITUTION.md` via `changes/initialize-baseline-spec/proposal.md` (omitting `tasks.md`).',
        ].join('\n'),
      );
    }
  }

  if (options.initialized && !options.activeChangeSlug && options.sandboxStage === 'read_only') {
    sections.push(
      [
        '## Pre-Workflow Bound-Group Entry (Read-Only Until `specovo-bot start <workflow-slug>`)',
        '- No workflow workspace or Git worktree has been created for this thread yet.',
        '- Read `feishu-control` from `<available_skills>`: use `specovo-bot status`, `specovo-bot card config`, `specovo-bot card dashboard`, or `specovo-bot card approval --workflow <slug>` for status/card requests, and answer greetings or read-only repository questions directly without starting a workflow.',
        '- As soon as the user proposes building, adding, modifying, refactoring, fixing, or specifying anything in this repository, run `specovo-bot start <workflow-slug> [--base <ref>]` via `bash` (providing a clear semantic ASCII kebab-case `<workflow-slug>`, plus optional `--base <ref>` for a specific branch, tag, or commit; omitted defaults to the repo current `HEAD`), then continue directly into `spec-grill` in the same turn.',
        '- NEVER expose server filesystem paths or internal config filenames (`~/.specovo`, `.env`, `config.jsonc`, `feishu.jsonc`, `auth.json`, `/home/...`) in Feishu replies.',
      ].join('\n'),
    );
  }

  if (
    options.activeChangeSlug ||
    options.specWorktreePath ||
    options.codeWorktreePath ||
    options.sandboxStage ||
    options.effectiveDevelopment
  ) {
    const details: string[] = ['## Active Thread Workspace & Harness Defaults'];
    if (options.activeChangeSlug) {
      details.push(`- Active change slug: \`${options.activeChangeSlug}\``);
    }
    if (options.sandboxStage) {
      details.push(`- Sandbox ceiling stage: \`${options.sandboxStage}\``);
    }
    if (options.specWorktreePath) {
      details.push(`- Isolated Spec worktree: \`${options.specWorktreePath}\``);
    }
    if (options.codeWorktreePath) {
      details.push(`- Isolated Code worktree: \`${options.codeWorktreePath}\``);
    }
    if (options.artifactsDirPath) {
      details.push(`- Proof artifacts directory: \`${options.artifactsDirPath}\``);
    }
    if (options.developmentSkillsDirPath) {
      details.push(`- Mounted development skills directory: \`${options.developmentSkillsDirPath}\``);
    }
    if (options.effectiveDevelopment && options.sandboxStage !== 'post_gate_2_sync') {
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
    const liveLines: string[] = ['## Centralized Background Subagent State (Owned by Orchestrator)'];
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
        `- Pending \`ask_bot\` question from background \`Subagent\` (questionId=\`${options.pendingSubagentQuestion.questionId}\`${options.pendingSubagentQuestion.sessionName ? `, Herdr session=\`${options.pendingSubagentQuestion.sessionName}\`` : ''}): ${options.pendingSubagentQuestion.question}`,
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
  readonly mode: 'sync' | 'async';
  readonly readOnly: boolean;
  readonly changeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly developmentSkillsDirPath?: string;
  readonly effectiveDevelopment?: ResolvedDevelopmentRoles;
  readonly herdrEnabled?: boolean;
  readonly label?: string;
}

/**
 * Builds the system prompt for SpecOvO's single generic blank-context `Subagent`
 * (`read` + `bwrap`-sandboxed `bash` + `ask_bot` + `report_progress` + 12 scoped `<available_skills>`).
 */
export function buildGenericSubagentSystemPrompt(
  options: BuildGenericSubagentPromptOptions,
): string {
  const header = options.label
    ? `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`, label=\`${options.label}\`).`
    : `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`).`;

  const lines: string[] = [
    header,
    '- Language Policy: Write ALL internal agent-to-agent communication (`ask_bot`, `report_progress`, final handoff summaries, and `Herdr` prompts to `Coder`/`Reviewer`) in English by default (only quoted user-facing localized copy literals / i18n fixtures from the Spec may remain in another language).',
    '- Tool Boundary (Non-Mutating Supervisor): You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write` or `edit` tools). Never directly write, patch, or commit application source files or `Spec` files yourself.',
    '- Skill Scope: Execute ONLY the `<available_skills>` matching your assigned brief (`spec-apply`, `spec-verify`, `coding-harnesses`, `herdr`, `lark-shared`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-wiki`, `lark-sheets`, `lark-base`, and read-only `lark-im`); never execute `Orchestrator`-only skills (`spec-grill`, `spec-bootstrap`, `spec-plan`, `spec-sync`).',
    '- Mandatory `lark-cli` Guardrails:',
    '  1. NEVER post Feishu chat or thread messages via `lark-cli im` (`Orchestrator` is the sole human-facing speaker in chat).',
    '  2. NEVER attempt to bypass SpecOvO\'s CardKit governance panels or mutate persistent config/state files.',
    '  3. NEVER run `lark-cli docs +create` to create untracked standalone review Cloud Docs unless an explicit target folder/doc token was supplied in your task brief.',
  ];

  if (options.readOnly) {
    lines.push(
      '- Read-Only Kernel Mode (`bwrap --ro-bind`): Inspect code, `Spec`, or linked Feishu Docs/IM context strictly read-only (using `/tmp` only for ephemeral scratch if needed) and return a concise factual conclusion or the exact fenced ```json ... ``` payload requested.',
    );
  } else {
    lines.push(
      '- Interactive Harness Supervision via `coding-harnesses` + `herdr` (`bash`): `HERDR_ENV=1` and `HERDR_SOCKET_PATH` / `HC_SOCKET` are active in `bash`. Read `coding-harnesses` (`SKILL.md` and ONLY the target `references/<harness>.md`), `herdr`, and `spec-apply` / `spec-verify` from `<available_skills>` to translate the merged `development.{coder,reviewer}` JSON into interactive `herdr agent start` arguments (never one-shot `-p` / `exec`; append `args` last so `args` wins on any flag conflict; always allocate a brand-new blank `Herdr` workspace/pane and blank CLI session for every `Reviewer` run).',
      '- Bot-Only Spec Lock: Keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `changes/<slug>/{proposal.md, specs/**}` locked (`Coder` updates only `changes/<slug>/tasks.md` `- [x]` checkboxes; during post-sync reconciliation the entire `Spec worktree` is read-only).',
      '- Live Coordination: Push concise silent milestones via `report_progress`, and park cleanly on out-of-Spec ambiguities via `ask_bot` until `Orchestrator` resumes you via `reply_subagent`. Forward any `[Live Steering Guidance]` into the live `Coder` pane via `herdr`.',
    );
  }

  const workspaceLines: string[] = [];
  if (options.changeSlug) workspaceLines.push(`  - Change slug: \`${options.changeSlug}\``);
  if (options.specWorktreePath) workspaceLines.push(`  - Spec worktree: \`${options.specWorktreePath}\``);
  if (options.codeWorktreePath) workspaceLines.push(`  - Code worktree: \`${options.codeWorktreePath}\``);
  if (options.artifactsDirPath) workspaceLines.push(`  - Proof artifacts dir: \`${options.artifactsDirPath}\``);
  if (options.developmentSkillsDirPath) {
    workspaceLines.push(`  - External development skills dir (\`$SPECOVO_SKILLS_DIR\`): \`${options.developmentSkillsDirPath}\``);
  }
  if (options.herdrEnabled) workspaceLines.push('  - Task-scoped Herdr server: active (`HERDR_ENV=1`)');

  if (workspaceLines.length > 0) {
    lines.push('- Workspace Context:', ...workspaceLines);
  }

  if (options.effectiveDevelopment && !options.readOnly) {
    lines.push(
      '- Merged Effective `development` Harness Configuration (highest-priority user/task overrides already applied):',
      '```json',
      JSON.stringify(options.effectiveDevelopment, null, 2),
      '```',
    );
  }

  return lines.join('\n');
}

export interface ConclusionFirstInspection {
  readonly valid: boolean;
  readonly openingSentence: string;
  readonly violations: readonly string[];
}

/**
 * Structurally inspects a reply for non-empty conclusion-first paragraphs and list items
 * without brittle English filler-phrase regex throws.
 */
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
    const lines = block.split('\n');
    for (const line of lines) {
      const clean = line.trim();
      if (/^(?:[-*]|\d+\.)\s*$/.test(clean)) {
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

/**
 * Counts structured interview question blocks (`❓ **...**:` or zero-emoji `### <Topic>` headings
 * followed by a `>` blockquote recommendation / open prompt) without falsely rejecting ordinary `?` sentences.
 */
export function countInterviewQuestions(replyText: string): number {
  const withoutCodeFences = replyText.replace(/```[\s\S]*?```/g, '');
  const structuredMatches = withoutCodeFences.match(/(?:^|\n)\s*❓\s+\*\*[^*\n]+\*\*/g);
  return structuredMatches ? structuredMatches.length : 0;
}

export interface BuildCoderCliPromptOptions {
  readonly changeSlug: string;
  readonly specWorktreePath: string;
  readonly codeWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly reworkRound: number;
  readonly priorMustFix?: readonly ReviewerFinding[];
  readonly gate2BugfixRemark?: string;
  readonly retryGuidance?: string;
}

/**
 * Builds the concise prompt passed to the external `Coder` harness (`claude`, `codex`, `agy`, `pi`),
 * pointing it to the isolated `Spec worktree` and mounted development skills (`SPECOVO_HOME/skills/development/`)
 * without leaking `pi-durable` workflow or subagent skills.
 */
export function buildCoderCliPrompt(options: BuildCoderCliPromptOptions): string {
  const activeSpecRoot = options.specWorktreePath;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${activeSpecRoot}/${options.archivedChangeRelativePath}`
    : `${activeSpecRoot}/changes/${options.changeSlug}`;
  const isPostSyncReconciliation = Boolean(options.archivedChangeRelativePath);

  const specLines = isPostSyncReconciliation
    ? [
        `- Read newly synced living \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\` (archived reference: \`${activeChangeDir}/\`); keep all of \`${activeSpecRoot}\` 100% READ-ONLY.`,
      ]
    : [
        `- Read \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\` (ignore \`${activeSpecRoot}/changes/archive/\`).`,
        `- Bot-Only Spec Authority: Keep \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, and \`${activeChangeDir}/{proposal.md,specs/**}\` READ-ONLY (update only \`${activeChangeDir}/tasks.md\` \`- [x]\` checkboxes; re-read \`${activeChangeDir}/\` on live steering; if you hit an uncovered Spec ambiguity, pause immediately and output ONE clear blocking question in your interactive terminal without guessing or editing Spec files).`,
      ];

  const skillLine = options.skillsDirPath
    ? `- Mounted development skills (\`${options.skillsDirPath}\`, read \`SKILL.md\` on demand): \`fix-root-causes-and-clean\`, \`tdd\` (localized bug fixes/small tweaks on mature test harnesses only — never 0-to-1 greenfield builds), \`create-verification-skill\` & \`maintain-verification-skill\` (for project \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\`), \`blast-radius\`, and \`benchmark-checklist\`.`
    : '- Apply `fix-root-causes-and-clean` and keep any project `<skills>/verify-<app>/` in sync (reserve `tdd` strictly for localized bug fixes/small tweaks, never 0-to-1 greenfield builds).';

  const parts: string[] = [
    `Execute spec-apply for approved change \`${options.changeSlug}\` inside isolated Code worktree \`${options.codeWorktreePath}\`.`,
    '- Language Policy: Write all code, identifiers, comments, documentation, tests, Git commit messages, and terminal handoff notes in English by default (quoted localized user-facing copy literals and i18n test fixtures are permitted only where product behavior requires them).',
    ...specLines,
    skillLine,
    ...(options.artifactsDirPath
      ? [
          `- Scratch probes stay in \`/tmp\`; save surviving proof captures only under \`${options.artifactsDirPath}\` (never inside \`${options.codeWorktreePath}\`).`,
        ]
      : []),
    isPostSyncReconciliation
      ? `- Commit clean reconciled code (\`${options.changeSlug}: reconcile post-advance merge\`), leave \`git status\` 100% clean, and list any coding-time default under \`Implicit Decisions:\`.`
      : `- Create multiple cohesive verified checkpoint commits (\`${options.changeSlug}: <checkpoint summary>\`) paired with \`${activeChangeDir}/tasks.md\` \`- [x]\` updates, leave \`git status\` 100% clean, and list any coding-time default under \`Implicit Decisions:\`.`,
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
      '## Gate-2 Revision Feedback (Re-read Active Spec Delta Before Editing Code)',
      options.gate2BugfixRemark,
    );
  }

  if (options.retryGuidance) {
    parts.push(
      '## Supplemental Thread & Live Steering Guidance',
      options.retryGuidance,
    );
  }

  return parts.join('\n\n');
}

export interface BuildReviewerCliPromptOptions {
  readonly changeSlug: string;
  readonly specWorktreePath: string;
  readonly codeWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly round: number;
}

/**
 * Builds the concise fresh-session behavioral verification prompt passed to the
 * external `Reviewer` harness, delegating the verification manual to `skills/development/live-verify/SKILL.md`.
 */
export function buildReviewerCliPrompt(options: BuildReviewerCliPromptOptions): string {
  const activeSpecRoot = options.specWorktreePath;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${activeSpecRoot}/${options.archivedChangeRelativePath}`
    : `${activeSpecRoot}/changes/${options.changeSlug}`;
  const specInputLine = options.archivedChangeRelativePath
    ? `- Newly synced living Spec (post-\`spec-sync\` reconciliation): \`${activeSpecRoot}/{OVERVIEW.md,CONSTITUTION.md,specs/**}\` (archived reference: \`${activeChangeDir}/\`).`
    : `- Active Spec (excluding \`${activeSpecRoot}/changes/archive/\`): \`${activeSpecRoot}/{OVERVIEW.md,CONSTITUTION.md,specs/**}\` overlaid with \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\`.`;
  const skillsLine = options.skillsDirPath
    ? `- Read and execute \`${options.skillsDirPath}/live-verify/SKILL.md\` (plus \`blast-radius\`, \`benchmark-checklist\`, and any project \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\` in \`${options.codeWorktreePath}\`).`
    : `- Execute the \`live-verify\` protocol (Run-Proven Findings, \`Launch -> Doctor -> Drive -> Evidence -> Cleanup\`, Two-Edit test audit, and Blast-Radius proof) plus any project \`.agents/skills/verify-<app>/\`.`;
  const artifactsLine = options.artifactsDirPath
    ? `- Keep scratch probes under \`/tmp\`, save surviving screenshots/proofs under \`${options.artifactsDirPath}\`, and leave \`git status\` 100% clean (zero workspace edits).`
    : '- Keep scratch probes under `/tmp` and leave `git status` 100% clean (zero workspace edits).';

  return [
    `Perform an independent, fresh-context Gate-2 verification of change \`${options.changeSlug}\` (Review Round ${options.round}, \`live-verify\` protocol).`,
    `- Code worktree: \`${options.codeWorktreePath}\``,
    '- Language Policy: Write all verification findings, scenario proofs, notes, and internal reports in English (quoting localized user-facing product copy only when verifying localized UI/i18n behavior).',
    specInputLine,
    skillsLine,
    artifactsLine,
    '- Emit a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [...], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true}], "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code"|"live_app"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

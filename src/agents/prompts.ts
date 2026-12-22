import type {
  LegacyRepoModuleSummary,
  ReviewerFinding,
  SandboxCeilingStage,
} from './types.js';

export interface LiveProgressPromptSummary {
  readonly stage: string;
  readonly action: string;
  readonly reworkRound?: number;
  readonly maxReworkRounds?: number;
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
  readonly baseBranch: string;
  readonly initialized: boolean;
  readonly onboardingMode?: 'empty_repo_grill' | 'legacy_bootstrap';
  readonly legacyProbeSummary?: LegacyRepoModuleSummary;
  readonly legacyCustomSection?: string;
  readonly activeChangeSlug?: string;
  readonly specWorktreePath?: string;
  readonly codeWorktreePath?: string;
  readonly artifactsDirPath?: string;
  readonly cliSkillsDirPath?: string;
  readonly sandboxStage?: SandboxCeilingStage;
  readonly coderLaunchHint?: string;
  readonly reviewerLaunchHint?: string;
  readonly maxReworkRounds?: number;
  readonly liveProgress?: LiveProgressPromptSummary;
  readonly pendingSubagentQuestion?: PendingSubagentQuestionPromptSummary;
}

/**
 * Builds the ultra-lean modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`. Workflow skills (`spec-*`, `herdr`, `lark-*`)
 * are injected dynamically by `createPiSkillsExtension` (`<available_skills>` XML).
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const sections: string[] = [
    [
      '## Role & Hierarchy',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\` (base branch: \`${options.baseBranch}\`).`,
      'Follow `SpecOvO Service -> Orchestrator -> Subagent -> Coder / Reviewer`; never self-grade Gate-1 or Gate-2 deliverables. Consult `<available_skills>` and `read` the matching `SKILL.md` before executing any lifecycle phase.',
    ].join('\n'),
    [
      '## Reply, Language & Low-Pressure Typography Contract',
      '1. Language Policy: Converse with humans in their thread language (e.g. Chinese when they write in Chinese), while writing all canonical `Spec` repository files (`grill.md`, `proposal.md`, `specs/**`, `tasks.md`, `OVERVIEW.md`, `CONSTITUTION.md`) and Git commit messages in American English.',
      '2. Zero-Emoji, Airy Brevity (`3 to 6 short lines` typical): Open paragraphs and bullets with clear standalone statements. Do NOT use emoji question/arrow prefixes, hardcoded English `Recommended:` labels in non-English chats, `"saved to grill.md"` bookkeeping chatter, giant tables, ASCII diagrams, or raw CLI/diff walls. When converging trade-offs, use a short `### <Topic>` heading, optional `1.` / `2.` one-liners, and a `>` blockquote recommendation in the user\'s language.',
      '3. Disk-Driven Gate Readiness: Persist active interview state silently to `grill.md` (`## Open Frontier` non-empty while topics remain open; empty once converged). Do not author `changes/<slug>/proposal.md` prematurely while `## Open Frontier` is still open.',
    ].join('\n'),
    [
      '## Tools & Authority Boundaries',
      '- `spawn_subagent` (`mode: "sync" | "async"`, `readOnly?: boolean`, `label?: string`): Spawn a blank-context generic `Subagent` for read-only repository/Feishu-doc reconnaissance and pre-commit `Spec` self-checks (`sync`, `readOnly: true`), or non-blocking background `spec-apply` / `spec-verify` `Herdr` CLI supervision (`async`, `readOnly: false`). Never run `herdr` directly inside `Orchestrator` `bash` (`HERDR_ENV` is bound only inside async `Subagent`s).',
      '- `reply_subagent` / `steer_subagent`: Answer parked `ask_bot` questions or steer the running background `Subagent` incrementally after updating and committing `changes/<slug>/` (answer progress queries directly from live progress state without interrupting the active `Subagent`).',
      '- `bash` (`bwrap`-sandboxed with per-project `lark-cli` profile): Query Feishu group/thread messages (`lark-cli im`), read user-linked Feishu Docs/Wiki/Sheets (`lark-cli docs` / `drive` / `wiki` / `sheets`), and run `git` inside `Spec worktree`. Never mutate Control Base approval/config columns via `lark-cli base`, and never run `lark-cli docs +create` to create untracked standalone review docs (SpecOvO host publishes the canonical `TextStyle.folded` Gate-1/Gate-2 review Cloud Docs and dispatches Maintainer DM approval cards automatically).',
      '- Bot-Only Spec Authority: Only you (`Orchestrator`) may edit `changes/<slug>/{proposal.md, specs/**}`; keep living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/archive/`, and `Target Code Repo` read-only until `post_gate_2_sync`.',
    ].join('\n'),
  ];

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

  if (
    options.activeChangeSlug ||
    options.specWorktreePath ||
    options.codeWorktreePath ||
    options.sandboxStage
  ) {
    const details: string[] = ['## Active Thread Workspace'];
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
    if (options.cliSkillsDirPath) {
      details.push(`- Mounted external CLI skills: \`${options.cliSkillsDirPath}\``);
    }
    if (options.sandboxStage === 'post_gate_1') {
      if (options.coderLaunchHint) {
        details.push(`- Resolved Coder CLI launch (inside an existing Herdr shell pane): \`${options.coderLaunchHint}\``);
      }
      if (options.reviewerLaunchHint) {
        details.push(`- Resolved Reviewer CLI launch (brand-new blank Herdr shell pane): \`${options.reviewerLaunchHint}\``);
      }
      if (options.maxReworkRounds !== undefined) {
        details.push(`- Max verification rework rounds: \`${options.maxReworkRounds}\``);
      }
    }
    sections.push(details.join('\n'));
  }

  if (options.liveProgress || options.pendingSubagentQuestion) {
    const liveLines: string[] = ['## Centralized Background Subagent State (Owned by Orchestrator)'];
    if (options.liveProgress) {
      const roundTag =
        options.liveProgress.reworkRound !== undefined &&
        options.liveProgress.maxReworkRounds !== undefined
          ? ` (round ${options.liveProgress.reworkRound}/${options.liveProgress.maxReworkRounds})`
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
  readonly cliSkillsDirPath?: string;
  readonly herdrEnabled?: boolean;
  readonly label?: string;
}

/**
 * Builds the system prompt for SpecOvO's single generic blank-context `Subagent`
 * (`read` + `bwrap`-sandboxed `bash` + `ask_bot` + `report_progress` + `<available_skills>`).
 */
export function buildGenericSubagentSystemPrompt(
  options: BuildGenericSubagentPromptOptions,
): string {
  const header = options.label
    ? `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`, label=\`${options.label}\`).`
    : `You are a blank-context SpecOvO generic \`Subagent\` (project=\`${options.projectId}\`, mode=\`${options.mode}\`).`;

  const lines: string[] = [
    header,
    '- Tool Boundary (Non-Mutating Supervisor): You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write` or `edit` tools). Never directly write, patch, or commit application source files or `Spec` files yourself.',
    '- Skill Scope: Execute ONLY the `<available_skills>` matching your assigned brief (`herdr`, `spec-apply`, `spec-verify`, `lark-shared`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-wiki`, `lark-sheets`, and read-only `lark-im`); never execute `Orchestrator`-only skills (`spec-grill`, `spec-bootstrap`, `spec-plan`, `spec-sync`, `lark-base`).',
    '- Mandatory `lark-cli` Guardrails:',
    '  1. NEVER post Feishu chat or thread messages via `lark-cli im` (`Orchestrator` is the sole human-facing speaker in chat).',
    '  2. NEVER mutate Project Control Base or Global Config Base approval or configuration columns via `lark-cli base`.',
    '  3. NEVER run `lark-cli docs +create` to create untracked standalone review Cloud Docs unless an explicit target folder/doc token was supplied in your task brief.',
  ];

  if (options.readOnly) {
    lines.push(
      '- Read-Only Kernel Mode (`bwrap --ro-bind`): Inspect code, `Spec`, or linked Feishu Docs/IM context strictly read-only (using `/tmp` only for ephemeral scratch if needed) and return a concise factual conclusion or the exact fenced ```json ... ``` payload requested.',
    );
  } else {
    lines.push(
      '- Interactive CLI Supervision via Native `herdr` (`bash`): `HERDR_ENV=1` and `HERDR_SOCKET_PATH` / `HC_SOCKET` are active in `bash`. Consult `<available_skills>` (`herdr`, `spec-apply`, `spec-verify`, `lark-doc`) and drive `Coder` or a brand-new blank-pane `Reviewer` via native `herdr` CLI commands in `bash`.',
      '- Bot-Only Spec Lock: Keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `changes/<slug>/{proposal.md, specs/**}` locked (`Coder` updates only `changes/<slug>/tasks.md` `- [x]` checkboxes; during post-sync reconciliation the entire `Spec worktree` is read-only).',
      '- Live Coordination: Push concise silent milestones via `report_progress`, and park cleanly on out-of-Spec ambiguities via `ask_bot` until `Orchestrator` resumes you via `reply_subagent`. Forward any `[Live Steering Guidance]` into the live `Coder` pane via `herdr`.',
    );
  }

  const workspaceLines: string[] = [];
  if (options.changeSlug) workspaceLines.push(`  - Change slug: \`${options.changeSlug}\``);
  if (options.specWorktreePath) workspaceLines.push(`  - Spec worktree: \`${options.specWorktreePath}\``);
  if (options.codeWorktreePath) workspaceLines.push(`  - Code worktree: \`${options.codeWorktreePath}\``);
  if (options.artifactsDirPath) workspaceLines.push(`  - Proof artifacts dir: \`${options.artifactsDirPath}\``);
  if (options.cliSkillsDirPath) workspaceLines.push(`  - External CLI skills dir: \`${options.cliSkillsDirPath}\``);
  if (options.herdrEnabled) workspaceLines.push('  - Task-scoped Herdr server: active (`HERDR_ENV=1`)');

  if (workspaceLines.length > 0) {
    lines.push('- Workspace Context:', ...workspaceLines);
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
 * Counts structured `❓ **...**:` interview question blocks in a reply so
 * 1-question-at-a-time discipline never falsely rejects ordinary sentences containing `?`.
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
 * Builds the concise prompt passed to the external `Coder` CLI (`codex`, `claude`, `agy`),
 * pointing it to the isolated `Spec worktree` and mounted CLI skills (`SPECOVO_HOME/skills/cli/`)
 * without leaking `pi-durable` workflow skills.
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
    ? `- Mounted CLI skills (\`${options.skillsDirPath}\`, read \`SKILL.md\` on demand): \`fix-root-causes-and-clean\`, \`tdd\` (localized bug fixes/small tweaks on mature test harnesses only — never 0-to-1 greenfield builds), \`create-verification-skill\` & \`maintain-verification-skill\` (for project \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\`), \`blast-radius\`, and \`benchmark-checklist\`.`
    : '- Apply `fix-root-causes-and-clean` and keep any project `<skills>/verify-<app>/` in sync (reserve `tdd` strictly for localized bug fixes/small tweaks, never 0-to-1 greenfield builds).';

  const parts: string[] = [
    `Execute spec-apply for approved change \`${options.changeSlug}\` inside isolated Code worktree \`${options.codeWorktreePath}\`.`,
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
 * external `Reviewer` CLI, delegating the verification manual to `skills/cli/live-verify/SKILL.md`.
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
    specInputLine,
    skillsLine,
    artifactsLine,
    '- Emit a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [...], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true}], "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code"|"live_app"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

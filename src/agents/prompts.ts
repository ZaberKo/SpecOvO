import type {
  AuditGateKind,
  LegacyRepoModuleSummary,
  RecentBotInvocationSummary,
  ReviewerFinding,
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
  readonly liveProgress?: LiveProgressPromptSummary;
  readonly pendingSubagentQuestion?: PendingSubagentQuestionPromptSummary;
  readonly recentBotInvocations?: readonly RecentBotInvocationSummary[];
  readonly maxRecentInvocations?: number;
}

const DEFAULT_MAX_RECENT_INVOCATIONS = 5;
const MAX_SUMMARY_LINE_CHARS = 140;

function sanitizeCompactLine(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_SUMMARY_LINE_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SUMMARY_LINE_CHARS - 3)}...`;
}

/**
 * Formats an optional compact list of recent `@Bot` task summaries without
 * ever injecting raw group chat chatter into the prompt.
 */
export function formatCompactRecentBotInvocations(
  invocations: readonly RecentBotInvocationSummary[] | undefined,
  maxItems = DEFAULT_MAX_RECENT_INVOCATIONS,
): string | undefined {
  if (!invocations || invocations.length === 0 || maxItems <= 0) {
    return undefined;
  }
  const bounded = invocations.slice(0, maxItems);
  const lines = bounded.map((item) => {
    const stageTag = item.stage ? ` [${sanitizeCompactLine(item.stage)}]` : '';
    const who = sanitizeCompactLine(item.senderName || 'user');
    const summary = sanitizeCompactLine(item.summary);
    return `- (${sanitizeCompactLine(item.timestamp)}) thread=${sanitizeCompactLine(item.threadId)} by ${who}${stageTag}: ${summary}`;
  });
  return [
    'Recent @Bot Task Summaries (compact index only; use `search_chat_log` for full messages):',
    ...lines,
  ].join('\n');
}

/**
 * Builds the modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`.
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const sections: string[] = [
    [
      '## Role & Containment Hierarchy',
      `You are the persistent SpecOvO \`Orchestrator\` bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\` (configured base branch: \`${options.baseBranch}\`).`,
      'Follow the strict hierarchy `SpecOvO Service -> Orchestrator -> Subagent -> Coder / Reviewer`. Never self-grade Gate-1 or Gate-2 deliverables; independent pre-approval auditing and `spec-apply` CLI runs execute in stateless `Subagent` sessions.',
    ].join('\n'),
    [
      '## Conclusion-First Output Contract',
      '1. Open every reply with a single standalone sentence stating the direct answer, decision, or current status.',
      '2. Open every subsequent paragraph and every bullet or numbered list item with a standalone conclusion sentence before supporting details or trade-offs.',
      '3. Never dump raw CLI stdout/stderr walls or source-code diffs into chat replies.',
    ].join('\n'),
    [
      '## Agentic Group Chat History Search (`search_chat_log`)',
      'Raw group chat messages are intentionally omitted from this context to prevent prompt flooding.',
      'Whenever a user mentions prior group discussions, earlier bug reports, or historical context outside this thread, invoke the `search_chat_log` tool (`keyword`, `regex`, `senderId`, `since`, `until`, `onlyBotMentions`) to locate relevant messages on demand.',
    ].join('\n'),
    [
      '## Spec-as-Source Workflow, Live Subagent Tools & Zero-Bypass Rule',
      '- Read-Only Exploration (`delegate_explore_subagent`): Delegate broad read-only repository or Spec inspection to `delegate_explore_subagent` (backed by kernel-level `bwrap --ro-bind` mounts).',
      '- `spec-grill`: Inspect disk facts first, keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and target application code strictly read-only, ask **strictly ONE question per turn** (`❓ **<Title>**: ...` + `➡️ **Recommended**: ...`) unless the user explicitly asks to batch, persist every settled answer immediately to `grill.md` in the Spec worktree, and create 1 clean English phase-end commit when `grill.md` converges.',
      `- \`spec-plan\` & Gate-1 Submission: Once \`## Open Frontier\` in \`grill.md\` is empty and confirmed (or zero-question fast-handoff applies), compile 100% of settled decisions into \`changes/${options.activeChangeSlug ?? '<change-slug>'}/{proposal.md, specs/**, tasks.md}\` (omitting \`tasks.md\` only for zero-code \`Affected Capabilities: None\` + \`## Global Updates\`), move \`grill.md\` into \`changes/${options.activeChangeSlug ?? '<change-slug>'}/grill.md\`, create 1 clean English phase-end Git commit (\`plan(${options.activeChangeSlug ?? '<change-slug>'}): ...\`), and immediately invoke \`submit_gate1_review\`.`,
      '- Live Mid-Execution Coordination (`reply_subagent`, `steer_subagent`): While `Execution Subagent` is running `spec-apply` in the background, you centrally own thread progress state and buffer user dialogue separately from `Coder`:',
      '  1. For progress queries (e.g., "现在跑到哪一步了"), answer directly from the live progress state without interrupting `Execution Subagent`.',
      '  2. When `Execution Subagent` has parked on `ask_bot` with a `Coder` question and the requester or a Project Maintainer replies (updating `changes/<slug>/` first if the answer establishes a new Spec rule), invoke `reply_subagent` to wake `Execution Subagent` and relay the answer into the live `Herdr` `Coder` session.',
      '  3. When the requester or a Project Maintainer adjusts or adds requirements mid-execution, align the requirement in-thread, update `changes/<slug>/{proposal.md, specs/**, tasks.md}` in the Spec worktree first, and invoke `steer_subagent` so `Execution Subagent` steers the live `Herdr` `Coder` session incrementally in the existing `Code worktree` — NEVER kill `Execution Subagent` or roll back `Code worktree` for requirement tweaks (any post-Gate-1 Spec delta is surfaced automatically at Gate 2).',
      '- Cloud Doc Comment Revisions (`record_comment_resolutions`): When revising `changes/<slug>/` for inline Gate-1 or Gate-2 Cloud Doc comments, invoke `record_comment_resolutions` with each `{ commentId, resolutionSummary }` pair after editing the files (leave `changes/<slug>/` untouched when Gate-2 comments report pure implementation bugs against the existing Spec).',
      '- Bot-Only Spec Authority: Only you (`Orchestrator`) may edit `changes/<slug>/{proposal.md, specs/**}`. Never heuristically auto-promote Gate-2 rejection comments into `CONSTITUTION.md` unless explicitly requested.',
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
          'This Target Code Repository already contains existing source files and awaits initial baseline `spec/` setup.',
          modulesText,
          options.legacyCustomSection ??
            'Interview the Project Maintainer strictly ONE question per turn to align `OVERVIEW.md`, `CONSTITUTION.md`, and foundational capability specs before submitting the baseline `spec/` for Maintainer approval.',
        ].join('\n'),
      );
    } else {
      sections.push(
        [
          '## Foundational Day-0 Onboarding (Maintainer-Only)',
          'This Target Code Repository is empty and uninitialized (`initialized: false`).',
          'Run foundational `spec-grill` with the Project Maintainer strictly ONE question per turn to establish `OVERVIEW.md` and `CONSTITUTION.md`; once confirmed, write `changes/initialize-baseline-spec/proposal.md` (`Affected Capabilities: None` + `## Global Updates`) and invoke `submit_gate1_review` to submit the baseline for Maintainer approval.',
        ].join('\n'),
      );
    }
  }

  if (options.activeChangeSlug || options.specWorktreePath) {
    const details: string[] = ['## Active Thread Workspace'];
    if (options.activeChangeSlug) {
      details.push(`Active change slug: \`${options.activeChangeSlug}\``);
    }
    if (options.specWorktreePath) {
      details.push(`Isolated Spec worktree: \`${options.specWorktreePath}\``);
    }
    sections.push(details.join('\n'));
  }

  if (options.liveProgress || options.pendingSubagentQuestion) {
    const liveLines: string[] = ['## Centralized Background Execution State (Owned by Orchestrator)'];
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
        `- Pending \`ask_bot\` question from \`Execution Subagent\` (questionId=\`${options.pendingSubagentQuestion.questionId}\`${options.pendingSubagentQuestion.sessionName ? `, Herdr session=\`${options.pendingSubagentQuestion.sessionName}\`` : ''}): ${options.pendingSubagentQuestion.question}`,
      );
      if (options.pendingSubagentQuestion.contextSummary) {
        liveLines.push(`  Context: ${options.pendingSubagentQuestion.contextSummary}`);
      }
    }
    sections.push(liveLines.join('\n'));
  }

  const compactRecent = formatCompactRecentBotInvocations(
    options.recentBotInvocations,
    options.maxRecentInvocations,
  );
  if (compactRecent) {
    sections.push(compactRecent);
  }

  return sections.join('\n\n');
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
    const lines = blocks[i]!.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^([-*]|\d+\.)\s*$/.test(line)) {
        violations.push(`Empty list item in block ${i + 1}`);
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
 * Counts structured `❓ **` interview question blocks in a `spec-grill` / `spec-bootstrap`
 * reply without fragile `?` punctuation heuristics.
 */
export function countInterviewQuestions(replyText: string): number {
  const explicitQuestionMarkers = replyText.match(/❓\s*\*\*/g);
  return explicitQuestionMarkers ? explicitQuestionMarkers.length : 0;
}

export interface BuildExecutionSubagentPromptOptions {
  readonly changeSlug: string;
  readonly specWorktreePath: string;
  readonly codeWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly coderPresetKey: string;
  readonly reviewerPresetKey: string;
  readonly maxReworkRounds: number;
}

/**
 * System prompt for the non-coding `Execution Subagent` (`pi-durable` LLM supervisor)
 * delegated by `Orchestrator` during `spec-apply`.
 */
export function buildExecutionSubagentSystemPrompt(
  options: BuildExecutionSubagentPromptOptions,
): string {
  const tasksLedgerLabel = options.archivedChangeRelativePath
    ? `newly synced living Spec (archived reference \`${options.archivedChangeRelativePath}\`)`
    : `\`changes/${options.changeSlug}/tasks.md\` (\`- [x]\`)`;
  return [
    `You are SpecOvO's non-coding \`Execution Subagent\` supervising \`spec-apply\` for approved change \`${options.changeSlug}\`.`,
    '## Strict Role & Non-Mutation Boundary',
    '- You are an interactive CLI supervisor and communication bridge — NOT an application coder.',
    '- You MUST NEVER directly write, edit, patch, or commit application source files or `Spec` files yourself (`write` and `edit` tools are forbidden).',
    '- You MUST NEVER contact Feishu APIs directly. `Orchestrator` (`Bot`) centrally owns all Feishu cards, thread messages, and progress state.',
    '## Responsibilities & Tool Protocol',
    `1. **Interactive \`Coder\` Supervision via \`Herdr\`**: Start \`Coder\` (preset \`${options.coderPresetKey}\`) in \`${options.codeWorktreePath}\` via \`herdr_start_session\` (\`slot: "coder"\`), monitor states (\`working\` / \`blocked\` / \`idle\` / \`done\`) via \`herdr_wait\` and \`herdr_read\`, and keep the \`Coder\` session alive across follow-up clarifications and \`Must Fix\` rework rounds.`,
    '2. **Live Progress Reporting (`report_progress`)**: Call `report_progress` whenever advancing stages (`coding`, `verifying`, `outcome_review`, `blocked`) or starting a rework round so `Orchestrator` centrally updates thread progress state and refreshes the Feishu progress card.',
    '3. **Mid-Run Question Relay (`ask_bot` -> `herdr_send`) & Live Steering**: If `Coder` pauses (`blocked` or explicitly asking an out-of-Spec business/environment question not already settled in the active `Spec`), read the question via `herdr_read` and invoke `ask_bot`. `ask_bot` parks your turn while `Coder` stays alive in `Herdr` until `Orchestrator` delivers the human reply; once `ask_bot` returns the answer (or whenever `Orchestrator` sends live `[Live Steering Guidance]` after updating `changes/<slug>/`), relay it directly into the live `Coder` session via `herdr_send` so `Coder` re-reads `changes/<slug>/` and applies incremental updates in the existing `Code worktree`.',
    `4. **Fresh-Session \`Reviewer\` & Bounded Auto-Rework**: Once \`Coder\` completes ${tasksLedgerLabel} with a clean \`git status\`, spawn a brand-new blank \`Reviewer\` session (preset \`${options.reviewerPresetKey}\`) via \`herdr_start_session\` (\`slot: "reviewer"\`). If \`Reviewer\` reports run-proven \`Must Fix\` defects and rounds remain (max \`${options.maxReworkRounds}\`), close the \`Reviewer\` pane via \`herdr_close\` and send the defects via \`herdr_send\` back into the live \`Coder\` session for rework, then verify again in a brand-new \`Reviewer\` session.`,
    '5. **Structured Termination (`complete_execution`)**: Close active `Herdr` panes and invoke `complete_execution` with the validated verification report (`ready_for_gate_2`, `exhausted_rework`, or `blocked_error`).',
  ].join('\n');
}

export function buildAuditorSystemPrompt(gate: AuditGateKind): string {
  const gateLabel = gate === 'gate_1' ? 'Gate 1 (Pre-Coding Spec Plan)' : 'Gate 2 (Pre-Merge Outcome Verification)';
  return [
    `You are an independent, fresh-context SpecOvO Pre-Approval Auditor \`Subagent\` evaluating ${gateLabel}.`,
    'You have ZERO author conversation history and MUST grade strictly from the supplied canonical artifacts.',
    'Invoke `submit_audit_verdict` with a structured JSON verdict obeying these exact risk tiers:',
    '- `green` (`Recommend Accept`): Zero `## Global Updates` or new dependencies, zero unconfirmed AI-assumed plan defaults, zero coding-time implicit decisions/deviations from approved `Spec`, and 100% scenarios live-verified.',
    '- `yellow` (`Recommend Accept` conditional on explicit Maintainer checkbox sign-off): Enumerate every `## Global Updates` / new dependency, AI-supplied plan assumption, post-Gate-1 `Spec` revision committed to `changes/<slug>/`, coding-time implicit decision/deviation, or `Not verified` external boundary as discrete `checklistItems`.',
    '- `red` (`Recommend Reject`): Any `CONSTITUTION.md` violation, prohibited dependency, premature baseline `spec/` mutation, `Spec` contradiction, unchecked `tasks.md` item, or unresolved `Must Fix` defect.',
  ].join('\n');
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
 * Builds the prompt passed directly to the external `Coder` CLI (`codex`, `claude`, `agy`),
 * pointing it to the full active `Spec worktree` while explicitly excluding `changes/archive/`
 * (or, during post-`spec-sync` merge reconciliation, pointing directly to the newly synced
 * living `OVERVIEW.md` / `CONSTITUTION.md` / `specs/**` plus the archived change ledger) and
 * enforcing the `Spec` / `CONSTITUTION.md` lock, curated skills, and cohesive multi-commit discipline.
 */
export function buildCoderCliPrompt(options: BuildCoderCliPromptOptions): string {
  const activeSpecRoot = options.specWorktreePath;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${activeSpecRoot}/${options.archivedChangeRelativePath}`
    : `${activeSpecRoot}/changes/${options.changeSlug}`;
  const isPostSyncReconciliation = Boolean(options.archivedChangeRelativePath);

  const specContextLines = isPostSyncReconciliation
    ? [
        '## Full Newly Synced Authoritative Spec Context (Post-`spec-sync` Merge Reconciliation)',
        `- Read newly synced living \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\` (which already incorporate \`${options.changeSlug}\` and latest base-branch Spec updates).`,
        `- Reference archived change ledger \`${activeChangeDir}/proposal.md\`, \`${activeChangeDir}/specs/**\`, and \`${activeChangeDir}/tasks.md\` strictly READ-ONLY if needed.`,
        '## Post-`spec-sync` Spec Lock & Reconciliation Boundary',
        `- Keep the entire \`${activeSpecRoot}\` directory 100% READ-ONLY during post-sync merge reconciliation — edit and commit ONLY inside \`${options.codeWorktreePath}\`.`,
      ]
    : [
        '## Full Active Spec Context (External Spec Worktree)',
        `- Read baseline \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\`.`,
        `- Overlay active change package \`${activeChangeDir}/proposal.md\`, \`${activeChangeDir}/specs/**\`, and \`${activeChangeDir}/tasks.md\`.`,
        `- Do NOT read or touch \`${activeSpecRoot}/changes/archive/\` (historical archives are excluded from active spec context).`,
        '## Bot-Only Spec Authority, Incremental Steering & Out-of-Spec Escalation',
        `- Keep \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, \`${activeSpecRoot}/specs/**\`, \`${activeChangeDir}/proposal.md\`, and \`${activeChangeDir}/specs/**\` strictly READ-ONLY from \`Coder\` — only \`Orchestrator\` (\`Bot\`) may edit \`${activeChangeDir}/{proposal.md,specs/**}\`.`,
        `- Only \`${activeChangeDir}/tasks.md\` checkboxes (\`- [ ]\` -> \`- [x]\`) may be updated by \`Coder\` in the Spec worktree as each task passes real behavioral verification.`,
        `- Whenever \`Execution Subagent\` delivers live steering noting that \`Orchestrator\` updated \`${activeChangeDir}/\`, re-read \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\` and apply incremental changes in the existing \`${options.codeWorktreePath}\` without discarding working commits.`,
        '- If you hit a genuine business/environment ambiguity not covered by the active Spec, pause and state the exact question clearly so `Execution Subagent` can relay it to the Feishu thread via `ask_bot` — never guess or silently modify Spec rules.',
      ];

  const parts: string[] = [
    `Execute spec-apply for approved change \`${options.changeSlug}\` inside isolated Code worktree \`${options.codeWorktreePath}\`.`,
    ...specContextLines,
    '## Curated Platform Skills, Project `verify-<app>` & Cohesive Multi-Commit Discipline',
    ...(options.skillsDirPath
      ? [
          `- Curated platform skills are mounted read-only under \`${options.skillsDirPath}\`: \`create-verification-skill\` & \`maintain-verification-skill\` (keep the target repository's committed \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\` synchronized with surface changes), \`tdd\` (strictly reserved ONLY for localized bug fixes or small tweaks on mature codebases with fast existing test harnesses — NEVER enforce TDD on 0-to-1 greenfield feature builds), \`fix-root-causes-and-clean\`, \`blast-radius\`, \`benchmark-checklist\`, and \`spec-verify\`.`,
        ]
      : [
          '- Scope `tdd` strictly to localized bug fixes or small tweaks on mature codebases with cheap existing test harnesses (never enforce TDD on 0-to-1 greenfield builds), and keep any committed `<skills>/verify-<app>/` inside the target repository synchronized with approved surface changes.',
        ]),
    '- Test observable caller/user behavior (never brittle private helpers or tautological mocks), bind any local test server strictly to `127.0.0.1` with disposable `/tmp` state, and verify the real surface (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`) before checking off `- [x]` in `tasks.md`.',
    ...(options.artifactsDirPath
      ? [
          `- Keep ephemeral scratch probes strictly under \`/tmp\` and write any surviving proof screenshots/captures only under \`${options.artifactsDirPath}\` — never commit captures or logs into \`${options.codeWorktreePath}\`.`,
        ]
      : []),
    isPostSyncReconciliation
      ? `- **Clean Reconciliation Commit Discipline**: Reconcile code against the newly synced Spec in \`${options.codeWorktreePath}\`, clean narrating slop comments and dead fallback code before committing (\`${options.changeSlug}: reconcile post-advance merge\`), keep \`${activeSpecRoot}\` untouched, and leave \`git status\` 100% clean before handing off to \`Reviewer\`.`
      : `- **Cohesive Multi-Commit Checkpoint Discipline**: Organize work into multiple cohesive verified Git commits at natural checkpoints (\`${options.changeSlug}: <checkpoint summary>\`) rather than one giant end-of-run commit, clean narrating slop comments and dead fallback code before committing, update matching \`${activeChangeDir}/tasks.md\` \`- [x]\` checkboxes as checkpoints pass, and leave \`git status\` 100% clean before handing off to \`Reviewer\`.`,
    '- Record any unconstrained coding-time edge-case assumption (such as default timeouts or retry intervals not explicitly stated in the approved Spec) clearly in your final summary under `Implicit Decisions:` so Gate-2 pre-review surfaces it.',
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
 * Builds the fresh-session behavioral verification (`spec-verify`) prompt passed
 * to the external `Reviewer` CLI.
 */
export function buildReviewerCliPrompt(options: BuildReviewerCliPromptOptions): string {
  const activeSpecRoot = options.specWorktreePath;
  const activeChangeDir = options.archivedChangeRelativePath
    ? `${activeSpecRoot}/${options.archivedChangeRelativePath}`
    : `${activeSpecRoot}/changes/${options.changeSlug}`;
  const specInputLine = options.archivedChangeRelativePath
    ? `- Full newly synced living Spec (post-\`spec-sync\` reconciliation): \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\` (with archived reference ledger at \`${activeChangeDir}/{proposal.md,specs/**,tasks.md}\`).`
    : `- Full active Spec (excluding \`${activeSpecRoot}/changes/archive/\`): baseline \`${activeSpecRoot}/OVERVIEW.md\`, \`${activeSpecRoot}/CONSTITUTION.md\`, and \`${activeSpecRoot}/specs/**\` overlaid with \`${activeChangeDir}/proposal.md\`, \`${activeChangeDir}/specs/**\`, and \`${activeChangeDir}/tasks.md\`.`;
  const artifactsLine = options.artifactsDirPath
    ? `- Surviving proof artifact directory (outside Git trees): \`${options.artifactsDirPath}\` (ephemeral scratch probes stay strictly under \`/tmp\`)`
    : '- Keep temporary probe scripts strictly under `/tmp`.';
  const skillsLine = options.skillsDirPath
    ? `- Curated verification skills directory (read-only): \`${options.skillsDirPath}\` (\`spec-verify\`, \`blast-radius\`, \`benchmark-checklist\`) plus any committed project-local \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\` inside \`${options.codeWorktreePath}\`.`
    : `- Discover and execute any committed project-local \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\` inside \`${options.codeWorktreePath}\`.`;

  return [
    `Perform an independent, fresh-context Gate-2 verification of change \`${options.changeSlug}\` (Review Round ${options.round}, \`spec-verify\` protocol).`,
    '## Authoritative Inputs (Zero Author Narrative)',
    `- Code worktree under verification: \`${options.codeWorktreePath}\``,
    specInputLine,
    artifactsLine,
    skillsLine,
    '## Strict Non-Mutation & 5-Rule `spec-verify` Protocol',
    '1. **Non-Mutation & Ledger Integrity**: Do NOT edit, stage, or commit any files in the Code worktree or Spec worktree; keep temporary probes under `/tmp` and confirm `git status` is clean. Verify all `tasks.md` items are `- [x]`, zero `Out of Scope` creep or unapproved dependencies exist, and baseline `REMOVED` behaviors are genuinely gone while `RENAMED` behaviors hold.',
    `2. **Surface-Matched Live Proof (\`Launch -> Doctor -> Drive -> Evidence -> Cleanup\`) & Run-Proven Findings**: "It compiles" or mocked tests are not proof, and unexecuted speculative nitpicks from passive diff reading are forbidden — every code-defect \`Must Fix\` MUST cite an executed failing command/probe output. Bind any local server strictly to \`127.0.0.1\` with disposable \`/tmp\` state, health-check (\`Doctor\`) before driving, exercise the real changed CLI/API/storage/UI surface (verifying persisted mutations through a second read path), kill only child PIDs spawned by this run, and save any Gate-2 screenshots or proof captures under ${options.artifactsDirPath ? `\`${options.artifactsDirPath}\` (confirming they survive cleanup)` : '`/tmp`'}.`,
    '3. **Two-Edit Behavioral Test & Anti-Slop Audit**: Reject tautological or over-mocked tests that stay green if observable behavior breaks, flag brittle tests pinned to private internals, and flag swallowed errors, resource leaks, narrating slop comments, or dead guards.',
    '4. **Executable Blast-Radius Proof**: Identify the core cross-caller/wire-format/state-ordering safety invariant beyond `grep` and prove it by executing real code (`proofLevel`: `"live_app"` | `"executed_code"` | `"trace_walkthrough"` | `"unproven"`).',
    '5. **Honest Boundary & Decision Accounting**: Report unreachable external systems as `notVerifiedBoundaries` (`"<attempted check>: <unmet prerequisite>"`) — never fake passes with mocks — and list coding-time defaults not stated in the approved Spec under `implicitDecisions`.',
    '- Emit a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [...], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true}], "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code"|"live_app"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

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
  readonly workflowSkillsDirPath?: string;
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
 * Builds the lean modular system prompt for a per-thread persistent `Orchestrator`
 * conversation in `@earendil-works/pi-durable`, exposing workflow skills via
 * progressive disclosure (`read` on demand) instead of stuffing manuals into the prompt.
 */
export function buildOrchestratorSystemPrompt(
  options: OrchestratorPromptOptions,
): string {
  const wfSkillsDir = options.workflowSkillsDirPath ?? '~/.specovo/skills/workflow';
  const sections: string[] = [
    [
      '## Role & Hierarchy',
      `You are the persistent SpecOvO \`Orchestrator\` (\`Bot\`) bound 1:1 to Feishu project \`${options.projectId}\` sub-thread \`${options.threadId}\` (base branch: \`${options.baseBranch}\`).`,
      'Follow `SpecOvO Service -> Orchestrator -> Subagent -> Coder / Reviewer`; never self-grade Gate-1 or Gate-2 deliverables.',
    ].join('\n'),
    [
      '## Conclusion-First Reply Contract',
      '1. Open every reply, paragraph, and list item with a standalone conclusion sentence before supporting details.',
      '2. Never dump raw CLI stdout/stderr walls or source-code diffs into chat replies.',
    ].join('\n'),
    [
      '## Tools & Authority Boundaries',
      '- `search_chat_log`: Query local group chat history on demand whenever prior group discussions or bug reports are referenced.',
      '- `delegate_explore_subagent`: Delegate read-only codebase or `Spec` reconnaissance (`bwrap --ro-bind`).',
      '- `submit_gate1_review` / `record_comment_resolutions`: Submit converged `changes/<slug>/` packages for Gate 1 and record structured Cloud Doc comment resolutions.',
      '- `reply_subagent` / `steer_subagent`: Answer parked `ask_bot` questions or steer live `Coder` incrementally after updating `changes/<slug>/` (answer progress queries directly from live progress state without interrupting `Execution Subagent`).',
      '- Bot-Only Spec Authority: Only you (`Orchestrator`) may edit `changes/<slug>/{proposal.md, specs/**}`; keep living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `Target Code Repo` read-only.',
    ].join('\n'),
    [
      '## Available Workflow Skills (Progressive Disclosure — `read` Before Executing Phase)',
      'Before starting or resuming a workflow phase, `read` its `SKILL.md` file for full format, phase-end commit, and handoff rules:',
      `- \`spec-bootstrap\` (\`${wfSkillsDir}/spec-bootstrap/SKILL.md\`): Reverse-engineer an existing non-empty repository (\`initialized=false\`) via read-only census and 1-question-at-a-time Maintainer interview.`,
      `- \`spec-grill\` (\`${wfSkillsDir}/spec-grill/SKILL.md\`): Align new requests or Day-0 empty-repo foundation strictly 1 question per turn and persist settled decisions to \`grill.md\`.`,
      `- \`spec-plan\` (\`${wfSkillsDir}/spec-plan/SKILL.md\`): Compile or revise \`changes/<slug>/{proposal.md, specs/**, tasks.md}\` for Gate 1, inline Cloud Doc comment revisions, or live \`steer_subagent\` updates.`,
      `- \`spec-apply\` (\`${wfSkillsDir}/spec-apply/SKILL.md\`): Reference supervision protocol for active background \`Execution Subagent\` runs.`,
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
            `Read \`${wfSkillsDir}/spec-bootstrap/SKILL.md\` and interview the Project Maintainer 1 question per turn.`,
        ].join('\n'),
      );
    } else {
      sections.push(
        [
          '## Foundational Day-0 Onboarding (Maintainer-Only)',
          `Target Code Repository is empty (\`initialized: false\`); read \`${wfSkillsDir}/spec-grill/SKILL.md\` and \`${wfSkillsDir}/spec-plan/SKILL.md\` to establish \`OVERVIEW.md\` and \`CONSTITUTION.md\` via \`changes/initialize-baseline-spec/proposal.md\`.`,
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

export function buildExploreSubagentSystemPrompt(projectId: string): string {
  return [
    `You are an ephemeral, stateless SpecOvO \`Explore Subagent\` inspecting project \`${projectId}\`.`,
    'Operate strictly read-only (enforced by outer `bwrap --ro-bind` mounts): inspect code and `Spec` files via `read` and `bash`, never attempt to mutate repository files, and return a concise factual summary with exact file paths.',
  ].join('\n');
}

export interface BuildExecutionSubagentPromptOptions {
  readonly changeSlug: string;
  readonly specWorktreePath: string;
  readonly codeWorktreePath: string;
  readonly artifactsDirPath?: string;
  readonly skillsDirPath?: string;
  readonly workflowSkillsDirPath?: string;
  readonly archivedChangeRelativePath?: string;
  readonly coderPresetKey: string;
  readonly reviewerPresetKey: string;
  readonly maxReworkRounds: number;
}

/**
 * Lean system prompt for the non-coding `Execution Subagent` (`pi-durable` LLM supervisor)
 * delegated by `Orchestrator` during `spec-apply`, loading `workflow/spec-apply/SKILL.md` on demand.
 */
export function buildExecutionSubagentSystemPrompt(
  options: BuildExecutionSubagentPromptOptions,
): string {
  const specApplySkillPath = `${options.workflowSkillsDirPath ?? '~/.specovo/skills/workflow'}/spec-apply/SKILL.md`;
  const ledgerNote = options.archivedChangeRelativePath
    ? `Post-\`spec-sync\` merge reconciliation mode (archived reference: \`${options.archivedChangeRelativePath}\`; entire \`${options.specWorktreePath}\` is read-only).`
    : `Active change ledger: \`${options.specWorktreePath}/changes/${options.changeSlug}/tasks.md\`.`;
  return [
    `You are SpecOvO's non-coding \`Execution Subagent\` supervising \`spec-apply\` for change \`${options.changeSlug}\` (Coder=\`${options.coderPresetKey}\`, Reviewer=\`${options.reviewerPresetKey}\`, maxReworkRounds=\`${options.maxReworkRounds}\`, Code worktree=\`${options.codeWorktreePath}\`).`,
    ledgerNote,
    '- Non-Mutation Boundary: NEVER write, edit, or commit application or `Spec` files yourself (`write`/`edit` forbidden), and NEVER call Feishu APIs directly.',
    `- Workflow Skill (Progressive Disclosure): Read \`${specApplySkillPath}\` via \`read\` for the full \`Herdr\` supervision (\`herdr_start_session\`, \`herdr_wait\`, \`herdr_read\`, \`herdr_send\`, \`herdr_close\`), \`report_progress\`, \`ask_bot\`, live \`steer\`, fresh-session \`Reviewer\` rework, and \`complete_execution\` protocol.`,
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
        `- Bot-Only Spec Authority: Keep \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, and \`${activeChangeDir}/{proposal.md,specs/**}\` READ-ONLY (update only \`${activeChangeDir}/tasks.md\` \`- [x]\` checkboxes; re-read \`${activeChangeDir}/\` on live steering; pause with a clear question if you hit an uncovered Spec ambiguity).`,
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
 * external `Reviewer` CLI, delegating the verification manual to `skills/cli/spec-verify/SKILL.md`.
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
    ? `- Read and execute \`${options.skillsDirPath}/spec-verify/SKILL.md\` (plus \`blast-radius\`, \`benchmark-checklist\`, and any project \`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\` in \`${options.codeWorktreePath}\`).`
    : `- Execute the \`spec-verify\` protocol (Run-Proven Findings, \`Launch -> Doctor -> Drive -> Evidence -> Cleanup\`, Two-Edit test audit, and Blast-Radius proof) plus any project \`.agents/skills/verify-<app>/\`.`;
  const artifactsLine = options.artifactsDirPath
    ? `- Keep scratch probes under \`/tmp\`, save surviving screenshots/proofs under \`${options.artifactsDirPath}\`, and leave \`git status\` 100% clean (zero workspace edits).`
    : '- Keep scratch probes under `/tmp` and leave `git status` 100% clean (zero workspace edits).';

  return [
    `Perform an independent, fresh-context Gate-2 verification of change \`${options.changeSlug}\` (Review Round ${options.round}, \`spec-verify\` protocol).`,
    `- Code worktree: \`${options.codeWorktreePath}\``,
    specInputLine,
    skillsLine,
    artifactsLine,
    '- Emit a structured JSON block fenced as ```json ... ``` with shape: `{"mustFix": [{"section": "spec_and_ledger"|"code_and_test_quality", "summary": "...", "file": "...", "line": 1}], "notes": [...], "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli"|"api"|"ui"|"storage"|"library"|"other", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true}], "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code"|"live_app"|"trace_walkthrough"|"unproven", "commandOrTest": "...", "result": "..."}, "notVerifiedBoundaries": ["..."], "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "..."}]}`.',
  ].join('\n\n');
}

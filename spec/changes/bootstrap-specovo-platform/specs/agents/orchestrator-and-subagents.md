# Pi Durable `Orchestrator`, `Subagent`s & External CLI Execution

## Purpose & Scope

Owns the internal `@earendil-works/pi-durable` agent hierarchy (`Orchestrator` and role-scoped `Subagent`s: `Explore Subagent`, `Pre-Approval Auditor Subagent`, and `Execution Subagent`), per-thread session persistence and hibernation, `config.jsonc` `orchestrator.apiKeyEnvVar` / ambient / `~/.pi` model credential bridging, agentic group chat history search, Maintainer-only first-time `@Bot` onboarding (`spec-bootstrap`), the Spec-as-Source lifecycle (`spec-bootstrap` / `spec-grill` -> `spec-plan` -> automatic Gate-1 submission -> `spec-apply` -> `spec-verify` -> `spec-sync`) driven via progressive on-demand skill loading (`SPECOVO_HOME/skills/workflow/`) over lean system prompts with explicit phase-end and cohesive checkpoint Git commit discipline, independent pre-approval risk auditing, live paired tool-call communication (`report_progress`, `ask_bot`, `reply_subagent`, `steer_subagent`), interactive `Coder`/`Reviewer` CLI orchestration via **`Herdr`** (`herdr` / `hc`), actor-isolated external CLI skills (`SPECOVO_HOME/skills/cli/`), and `Bot`-owned incremental `changes/<slug>/` revision steering.

## Concepts & State

- **Strict 3-Layer Containment Hierarchy**:
  `SpecOvO Service` -> `Orchestrator` (`Bot`: 1 persistent `pi-durable` session per Feishu `thread_id` centrally owning `Spec` workflow, thread communication, and progress state) -> `Subagent` (`pi-durable` child session) -> Interactive External Coding CLIs (`codex`, `claude`, `agy` running inside task-scoped `Herdr` panes bound to `Coder` and `Reviewer` slots). Neither `Worker` nor a peer `Host` agent role exists.
- **`Subagent` Roles**:
  - **`Explore Subagent` (`delegate_explore_subagent`)**: Stateless read-only codebase and `Spec` exploration during `spec-bootstrap` / `spec-grill` / `spec-plan` (no web search, zero file mutation).
  - **`Pre-Approval Auditor Subagent`**: Fresh blank-context `Subagent` grading Gate 1 or Gate 2 into `green` (`🟢 Routine`), `yellow` (`🟡 Decision / Risk Confirmation Required` + checklist items), or `red` (`🔴 Blocking Issue`).
  - **`Execution Subagent`**: Background `pi-durable` LLM supervisor delegated by `Orchestrator` when advancing into `spec-apply`. Strictly prohibited from modifying code or `Spec` files directly (no `write`/`edit` tools + `beforeTool` mutation guard) and isolated from Feishu APIs: drives interactive `Coder` and fresh-session `Reviewer` CLI panes via `Herdr`, monitors status, and communicates live with `Orchestrator` via paired tool calls (`report_progress`, `ask_bot`).

## Requirements & Scenarios

### Per-Thread Persistent `Orchestrator` & Agentic Group Chat Search

Each Feishu project sub-thread (`thread_id`) MUST bind 1:1 to an isolated persistent `@earendil-works/pi-durable` `Orchestrator` session stored under `projects/<id>/durable/` that hibernates on disk when idle and resumes on thread replies, card callbacks, or Cloud Doc revision triggers. `Orchestrator` MUST NOT be flooded with raw group chat messages upfront; instead, its system prompt SHALL instruct it how to agentically query the project's local `chat-log/` tool when prior group context is relevant (optionally receiving a compact summary list of recent `@Bot` tasks).

- **Scenario: Idle thread hibernation and agentic group history lookup**
  - **WHEN** a user opens an `@Bot` thread mentioning "fix the export issue discussed in the group earlier" and later replies in the thread hours after idle hibernation
  - **THEN** `Orchestrator` queries `chat-log/` agentically to locate the relevant group discussion without raw chat flooding, and resumes full durable state cleanly from disk after hibernation.

### Maintainer-Only First-Time `@Bot` Project Initialization

When a project has `initialized: false` (no baseline `spec/` merged yet), `@Bot` invocations MUST be restricted strictly to Project `Maintainer`s (`owner_id` + `chat_managers`). On the first `Maintainer` `@Bot`, SpecOvO SHALL auto-provision the standalone `Spec Repo`, `Project Control Base`, and `spec/` Cloud Docs directory, then branch by `Target Code Repo` state:
- **Empty repository**: `Orchestrator` runs foundational `spec-grill` (one question per turn) to establish `OVERVIEW.md` and `CONSTITUTION.md`.
- **Existing codebase (`spec-bootstrap`)**: `Orchestrator` runs the built-in **`spec-bootstrap`** Legacy Spec Bootstrap Skill (overridable via `LegacySpecBootstrapSkillHook`) to perform an evidence-first read-only repository census (manifests, competing/deprecated dependencies, domains/entrypoints, build/test/verification levers, and code-only ambiguities), present a concise census brief, and interview the `Maintainer` strictly one question at a time inside the initialization sub-thread on governance boundaries code cannot answer alone (active capabilities vs. frozen/out-of-scope legacy zones, canonical allowlist vs. legacy dependencies banned for new code, architectural/verification invariants, and behavioral ambiguities—tagging any unconfirmed inferred spec rule with `[AI-Assumption]`).
Once `Orchestrator` compiles the baseline `spec/changes/initialize-baseline-spec/` package, it automatically submits the baseline through Gate-1 pre-review, folded Cloud Doc publication, and `Maintainer` DM approval; upon merge into `Spec Repo` `baseBranch`, `initialized` flips to `true` and regular `Member` `@Bot` intake unlocks.

- **Scenario: Regular `Member` `@Bot` blocked before initialization**
  - **WHEN** a non-`Maintainer` group member mentions `@Bot` while `initialized` is `false`
  - **THEN** SpecOvO replies politely in-thread that the project awaits initial `Spec` setup by a Project `Maintainer` and does not start an initialization or feature session.
- **Scenario: Existing codebase initialization via built-in `spec-bootstrap` census and interview**
  - **WHEN** a `Maintainer` mentions `@Bot` for the first time on a non-empty `Target Code Repo` without a custom hook override
  - **THEN** SpecOvO provisions the local `Spec Repo` and Feishu workspace, probes manifests/domains/verification scripts/competing dependencies read-only, interviews the `Maintainer` one question per turn on scope and constitution invariants, compiles `initialize-baseline-spec` (flagging any `[AI-Assumption]` items for `🟡` sign-off), auto-submits Gate 1, and unlocks `Member` intake upon merge.

### Automatic Gate-1 Submission Tool & Multi-Source `Orchestrator` Model Auth

`Orchestrator` MUST expose a `submit_gate1_review` tool (backed by a deterministic post-turn change-package readiness safeguard for `intake` / `initializing` stages) that validates 1:1 `proposal.md` `Affected Capabilities` <-> `specs/**`, moves any converged `grill.md` (empty `Open Frontier`) into `changes/<slug>/grill.md`, commits the `Spec worktree` change package, and triggers `GateWorkflowEngine.submitGate1ForReview` automatically during live Feishu conversations. Runtime `Models` resolution MUST bridge `config.jsonc` `orchestrator.apiKeyEnvVar` dynamically alongside ambient provider environment variables and local `~/.pi/agent/auth.json` credentials, and `specovo doctor` MUST verify effective `Orchestrator` provider/model auth readiness.

- **Scenario: Live Feishu plan completion auto-dispatches Gate-1 Cloud Doc and DM cards**
  - **WHEN** a user confirms settled `spec-grill` decisions in Feishu chat and `Orchestrator` writes `spec/changes/<slug>/{proposal.md, specs/**, tasks.md}` and invokes `submit_gate1_review` (or completes a valid change package with an empty `Open Frontier`)
  - **THEN** SpecOvO commits the `Spec worktree` package, runs the fresh-context Gate-1 pre-approval auditor, publishes the single-page folded review Cloud Doc, updates the thread progress card, and dispatches DM approval cards to all `Maintainer`s without manual API calls.
- **Scenario: Custom `orchestrator.apiKeyEnvVar` bridged into `pi-ai` provider auth**
  - **WHEN** `config.jsonc` sets `orchestrator: { provider: "google", model: "gemini-2.5-pro", apiKeyEnvVar: "SPECOVO_GEMINI_KEY" }` and only `SPECOVO_GEMINI_KEY` is exported in the daemon environment
  - **THEN** `Models.getAuth("google")` and `specovo doctor` resolve `SPECOVO_GEMINI_KEY` cleanly without requiring raw keys in `.jsonc`.

### Centralized `Orchestrator` Progress Management, Live Paired Subagent Tools & Steer-Based Incremental `changes/<slug>/` Revision

While `Execution Subagent` runs `spec-apply` in the background, `Orchestrator` (`Bot`) MUST remain the single owner of thread progress state, `changes/<slug>/` Spec revisions, Feishu progress card updates, and user dialogue (never killing active runs or rolling back `Code worktree` on mid-run requirement adjustments):
1. **`report_progress` (`Execution Subagent` -> `Orchestrator`)**: `Execution Subagent` never calls Feishu APIs directly; it invokes `report_progress` to record live `Herdr` progress into `Orchestrator`'s workflow/transcript state so `Orchestrator` always knows the exact active step when queried in chat and centrally refreshes the 3-line Feishu progress card without triggering an extra `Orchestrator` LLM turn.
2. **`ask_bot` & `reply_subagent` (Live Question Relay)**: When `Coder` pauses in `Herdr` with an ambiguity or blocker not already answered by the active `Spec`, `Execution Subagent` invokes `ask_bot`—waking `Orchestrator` to ask the user in the Feishu thread while `Execution Subagent` parks in-place (`pi-durable` `ToolPark`/`Signal`) with `Coder`'s `Herdr` session kept alive. When the requester or a `Maintainer` replies, `Orchestrator` (updating `changes/<slug>/` first if the answer establishes a new Spec rule) invokes `reply_subagent` so `Execution Subagent` wakes and relays the reply directly into the live `Coder` `Herdr` session.
3. **`Bot`-Buffered Incremental Spec Revision + `steer_subagent` (Zero Interruption / Zero Rollback)**: Because `Orchestrator` buffers user dialogue separately from `Coder`, whenever the requester or a `Maintainer` adjusts or adds requirements mid-execution, `Orchestrator` aligns the change in-thread, writes and commits the updated `changes/<slug>/{proposal.md, specs/**, tasks.md}` (`plan(<slug>): revise ...`) in `Spec worktree`, refreshes the approved `Spec` commit baseline for `Execution Subagent`, and invokes `steer_subagent` (`Execution Subagent` -> `Herdr` `send`) instructing the live `Coder` session to re-read `changes/<slug>/` and apply the incremental update in the existing `Code worktree` (staying in `coding` without bouncing back to Gate 1). Only `[ Abandon & Close ]` terminates the task and discards its worktrees.

- **Scenario: Chinese progress query and live `Coder` clarification relay**
  - **WHEN** `Coder` pauses in `Herdr` asking whether to use port `5432` for local integration tests (`Execution Subagent` calls `ask_bot`), a user first asks `"现在跑到哪一步了"` (no `?`) and then replies `"用本地 5432 测试端口就行"`
  - **THEN** `Orchestrator` answers the progress question from its centralized progress state, relays the port clarification via `reply_subagent` -> `Execution Subagent` -> `Herdr` `send` into the live `Coder` session, and records any coding-time default under `Implicit Decisions`.
- **Scenario: Mid-execution requirement addition updates `changes/<slug>/` and steers live `Coder` without rollback**
  - **WHEN** the requester or a `Maintainer` says `"导出还需要加一列手机号"` while `Execution Subagent` is running
  - **THEN** `Orchestrator` updates and commits `changes/<slug>/{proposal.md, specs/**, tasks.md}` in `Spec worktree` and invokes `steer_subagent` (enforcing requester/`Maintainer` authorization), keeping `Execution Subagent` and `Code worktree` intact so `Coder` incrementally implements the new column and Gate 2 later highlights the post-Gate-1 Spec delta for `Maintainer` confirmation.

### Independent Fresh-Context Pre-Approval Auditor `Subagent`

Before pushing Gate-1 (`Spec` plan) or Gate-2 (final verification outcome) approvals to `Maintainer`s, `Orchestrator` MUST spawn an independent fresh-context `Subagent` (never grading its own output) that audits reasonableness and emits a structured verdict:
- `green` (`Recommend Accept`): Zero `Global Updates`/new dependencies, zero unconfirmed AI-invented defaults or coding-time deviations from approved `Spec`, and 100% scenarios live-verified.
- `yellow` (`Recommend Accept` conditional on explicit decision sign-off): Enumerates every `Global Updates`/new dependency, AI-filled assumption during `plan`, post-Gate-1 `Spec` delta committed to `changes/<slug>/` during `apply` or Gate-2 rework, implicit decision/deviation introduced during `coding`, or `Not verified` external boundary as discrete checklist items.
- `red` (`Recommend Reject`): Identifies `CONSTITUTION.md` violations, `Spec` contradictions, or unresolved verification defects with concise rejection rationale.

- **Scenario: Coding-time implicit edge-case decision surfaced as `yellow` checklist item**
  - **WHEN** `Coder` implements a 30-second retry timeout that was not explicitly stated in the Gate-1 approved `Spec`
  - **THEN** the independent Gate-2 pre-review `Subagent` classifies the gate as `yellow` and adds the 30-second retry assumption as an explicit decision item requiring `Maintainer` checkbox confirmation.

### Interactive `Herdr` CLI Orchestration, Actor-Split Platform Skills (`workflow/` vs. `cli/`), Progressive Loading & Commit Timing Discipline

System prompts for `Orchestrator`, `Execution Subagent`, `Coder`, and `Reviewer` MUST remain lean role/tool/boundary contracts paired with progressive skill discovery rather than stuffing full workflow manuals into system prompts, and platform skills MUST be split across two isolated directories under `SPECOVO_HOME/skills/` (sourced from pure-Markdown files under repository `skills/`):
1. **`pi-durable` Workflow Skills (`SPECOVO_HOME/skills/workflow/` — Never Mounted Into External CLIs)**:
   - `spec-bootstrap`, `spec-grill`, and `spec-plan` for `Orchestrator` (`Bot`), plus `spec-apply` for `Execution Subagent` / `Orchestrator` supervision.
   - `Orchestrator` and `Execution Subagent` expose `SPECOVO_HOME/skills/workflow` in their read-only `readableRoots` (`read` tool) and receive a compact `Available Workflow Skills` catalog (`name`, 1-line trigger condition, `SKILL.md` path) in their system prompt so they read the relevant `SKILL.md` on demand without bloating every turn's prompt or leaking `spec-grill`/`spec-plan` triggers into external coding CLIs.
2. **Interactive `Coder` & Fresh-Session `Reviewer` via `Herdr` + Isolated CLI Skills (`SPECOVO_HOME/skills/cli/`)**:
   - `Execution Subagent` (strictly forbidden from editing application code or `Spec` files directly) launches `Coder` (`codex`, `claude`, or `agy`) inside `Code worktree` with `--add-dir` access to the flattened external `Spec worktree` (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/**` overlaid with `changes/<slug>/`, excluding `changes/archive/`), `artifacts/`, and **`SPECOVO_HOME/skills/cli/`** (never `skills/workflow/`), monitoring `Herdr` agent states (`working` / `blocked` / `idle` / `done`) via `wait`/`read` and steering multi-turn follow-ups or `Must Fix` rework via `send` in the live `Coder` session. Every `Reviewer` verification round MUST launch in a **brand-new blank `Herdr` pane/session** distinct from `Coder` (even when sharing a preset).
   - SpecOvO stages 7 zero-conflict pure-Markdown CLI skills under `SPECOVO_HOME/skills/cli/`:
     - `create-verification-skill` & `maintain-verification-skill`: Generate and keep up to date the target project's own `<skills>/verify-<app>/` (`SKILL.md` `Launch -> Doctor -> Drive -> Evidence -> Cleanup` + `features/*.md` map) **committed directly inside the target project repository** (`.agents/skills/verify-<app>/` or `.claude/skills/verify-<app>/`) as a shared engineering asset.
     - `blast-radius` & `benchmark-checklist`: Executable safety-fact proof ladder and 7-question performance measurement audit.
     - `spec-verify`: Direction-aware `ADDED`/`MODIFIED`/inverted `REMOVED`/`RENAMED` ledger check, Two-Edit behavioral test audit, **run-proven findings rule** (code defect `Must Fix` items must cite an executed failing command/output; unexecuted speculative nitpicks are dropped), ephemeral probes in `/tmp` vs. surviving Gate-2 screenshots/proofs in `worktrees/<slug>/artifacts/`, and honest `Not verified` boundary accounting.
     - `tdd` & `fix-root-causes-and-clean`: **Scope `tdd` strictly to localized bug fixes or small well-bounded tweaks on mature codebases with cheap existing test harnesses (never enforce TDD on 0-to-1 greenfield feature builds)**; enforce root-cause fixes without speculative belt-and-suspenders dead code.
3. **Phase-End & Cohesive Checkpoint Git Commit Discipline**: `Orchestrator` creates 1 clean English commit in `Spec worktree` when `spec-grill`/`spec-bootstrap` converges and 1 phase-end `plan(<slug>): ...` commit when `spec-plan` compiles or revises `changes/<slug>/`; during `spec-apply`, `Coder` creates multiple cohesive verified checkpoint commits (`<slug>: <checkpoint summary>`) paired with `tasks.md` `- [x]` updates and leaves `git status` clean before `Reviewer` runs.

- **Scenario: Live `Coder` rework in persistent `Herdr` session paired with fresh-session `Reviewer` and project `verify-<app>`**
  - **WHEN** `Execution Subagent` drives `Coder` in `Herdr`, spawns a fresh `Reviewer` `Herdr` session that runs `<skills>/verify-<app>/` + `spec-verify` and reports 1 run-proven `Must Fix` defect, and relays that defect via `Herdr` `send` back into the live `Coder` session
  - **THEN** `Coder` fixes and commits a clean verified checkpoint without losing session context, a brand-new `Reviewer` `Herdr` session re-verifies live behavior and saves Gate-2 screenshots under `worktrees/<slug>/artifacts/`, and `Execution Subagent` closes all `Herdr` sessions cleanly before Gate-2 publication.

### Unified Incremental Gate-2 `[ Request Changes ]`, `Bot`-Only `Spec` Authority & Zero Natural-Language Regex Branching

Agents MUST NOT heuristically auto-promote Gate-2 rejection comments into `CONSTITUTION.md`, MUST NOT use natural-language keyword/punctuation regexes for semantic workflow branching, and MUST restrict `changes/<slug>/{proposal.md, specs/**}` writes strictly to `Orchestrator` (`Bot`):
- **Zero Natural-Language Regex Branching**: Semantic branching, comment-resolution extraction, reviewer report submission, and slug naming MUST use `typebox`-validated structured LLM tool calls, structured `package.json` inspection, and kernel-level `bwrap --ro-bind` read-only mounts for `Explore Subagent`—never brittle English keyword regexes, `?` counting, shell-command string regexes, or `RESOLVED <id>:` line scraping.
- **Unified Incremental Gate-2 `[ Request Changes ]` (Preserving `Code worktree`)**: When a `Maintainer` requests changes at Gate 2 (via DM card, `Changes Flow Table`, or inline Cloud Doc comments), `Orchestrator` inspects the feedback, updates and commits `changes/<slug>/{proposal.md, specs/**, tasks.md}` first whenever requirements or `Global Updates` changed (leaving `changes/<slug>/` unchanged for pure implementation bugs, and never auto-promoting remarks into `CONSTITUTION.md` unless explicitly requested), and runs incremental `Coder` + fresh-session `Reviewer` directly in the **existing `Code worktree`** (`coding -> verifying -> outcome_review`) before publishing the next Gate-2 round (pinning both `Revision Delta vs. Last Review` and any `Spec Delta Since Gate 1`).

- **Scenario: Gate-2 `[ Request Changes ]` adjusting a requirement updates `changes/<slug>/` and reworks existing `Code worktree` incrementally**
  - **WHEN** a `Maintainer` requests changes at Gate 2 asking to change pagination from page numbers to cursors
  - **THEN** `Orchestrator` updates and commits `changes/<slug>/{proposal.md, specs/**, tasks.md}` (without touching `CONSTITUTION.md` unless explicitly requested), runs `Coder` + fresh-session `Reviewer` incrementally in the existing `Code worktree` without destroying prior commits, and publishes Gate-2 Round 2 with the post-Gate-1 Spec delta flagged for `Maintainer` `🟡` confirmation.

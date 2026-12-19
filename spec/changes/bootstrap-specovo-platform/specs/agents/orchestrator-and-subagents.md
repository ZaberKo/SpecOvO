# Pi Durable `Orchestrator`, `Subagent`s & External CLI Execution

## Purpose & Scope

Owns the internal `@earendil-works/pi-durable` agent hierarchy (`Orchestrator` and generic stateless `Subagent`), per-thread session persistence and hibernation, `config.jsonc` `orchestrator.apiKeyEnvVar` / ambient / `~/.pi` model credential bridging, agentic group chat history search, Maintainer-only first-time `@Bot` onboarding (including the built-in **`spec-bootstrap`** Legacy Spec Bootstrap Skill and pluggable override hook), the Spec-as-Source lifecycle (`spec-bootstrap` / `spec-grill` -> `spec-plan` -> automatic Gate-1 submission -> `spec-apply` -> `spec-verify` -> `spec-sync`), independent pre-approval risk auditing, external CLI `Coder`/`Reviewer` invocation via `bash`, transactional mid-task interruption, and the zero-bypass `Spec`/`CONSTITUTION.md` rule.

## Concepts & State

- **Strict 3-Layer Containment Hierarchy**:
  `SpecOvO Service` -> `Orchestrator` (1 persistent `pi-durable` session per Feishu `thread_id`) -> `Subagent` (ephemeral stateless `pi-durable` child session) -> External Coding CLIs (`codex`, `claude`, `agy` bound to `Coder` and `Reviewer` slots). Neither `Worker` nor a peer `Host` agent role exists.
- **`Subagent` Invocations**:
  - *Research run*: Read-only exploration of `Target Code Repo` and `Spec Repo` during `spec-grill` / `spec-plan`.
  - *Pre-approval audit run*: Fresh blank-context `Subagent` grading Gate 1 or Gate 2 into `green` (`🟢 Routine`), `yellow` (`🟡 Decision / Risk Confirmation Required` + checklist items), or `red` (`🔴 Blocking Issue`).
  - *Execution (`spec-apply`) run*: Background `Subagent` orchestrating `Coder` CLI implementation and fresh-session `Reviewer` CLI verification with bounded `Must Fix` auto-rework.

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

`Orchestrator` MUST expose a `submit_gate1_review` tool (backed by a deterministic post-turn change-package readiness safeguard for `intake` / `initializing` / `paused` stages) that validates 1:1 `proposal.md` `Affected Capabilities` <-> `specs/**`, moves any converged `spec/grill.md` (empty `Open Frontier`) into `spec/changes/<slug>/grill.md`, commits the `Spec worktree` change package, and triggers `GateWorkflowEngine.submitGate1ForReview` automatically during live Feishu conversations. Runtime `Models` resolution MUST bridge `config.jsonc` `orchestrator.apiKeyEnvVar` dynamically alongside ambient provider environment variables and local `~/.pi/agent/auth.json` credentials, and `specovo doctor` MUST verify effective `Orchestrator` provider/model auth readiness.

- **Scenario: Live Feishu plan completion auto-dispatches Gate-1 Cloud Doc and DM cards**
  - **WHEN** a user confirms settled `spec-grill` decisions in Feishu chat and `Orchestrator` writes `spec/changes/<slug>/{proposal.md, specs/**, tasks.md}` and invokes `submit_gate1_review` (or completes a valid change package with an empty `Open Frontier`)
  - **THEN** SpecOvO commits the `Spec worktree` package, runs the fresh-context Gate-1 pre-approval auditor, publishes the single-page folded review Cloud Doc, updates the thread progress card, and dispatches DM approval cards to all `Maintainer`s without manual API calls.
- **Scenario: Custom `orchestrator.apiKeyEnvVar` bridged into `pi-ai` provider auth**
  - **WHEN** `config.jsonc` sets `orchestrator: { provider: "google", model: "gemini-2.5-pro", apiKeyEnvVar: "SPECOVO_GEMINI_KEY" }` and only `SPECOVO_GEMINI_KEY` is exported in the daemon environment
  - **THEN** `Models.getAuth("google")` and `specovo doctor` resolve `SPECOVO_GEMINI_KEY` cleanly without requiring raw keys in `.jsonc`.

### Non-Blocking `Orchestrator` Q&A & Transactional Mid-Task Cancellation

While a background `Subagent` executes `spec-apply`, `Orchestrator` MUST remain non-blocking to answer casual in-thread questions (e.g., progress checks or read-only clarifications) directly without interrupting or steering the running `Subagent`. Whenever the requester or a `Maintainer` alters requirements mid-execution or clicks `[ Pause & Revise Requirement ]`, `Orchestrator` MUST cancel the entire active `Subagent` via `pi-durable`, trigger whole `Code worktree` rollback, update `changes/<slug>/` in `Spec worktree`, re-submit through Gate 1, and spawn a fresh `Subagent` upon re-approval.

- **Scenario: Casual progress question vs. mid-flight requirement pivot**
  - **WHEN** `Coder` is running in the background and a user first asks "which step is running now?" and next says "also add a phone number column to the export"
  - **THEN** the first message receives an immediate reply without disturbing the `Subagent`, whereas the second message cancels the `Subagent`, rolls back the `Code worktree`, updates the `Spec` delta, and routes back through Gate-1 approval.

### Independent Fresh-Context Pre-Approval Auditor `Subagent`

Before pushing Gate-1 (`Spec` plan) or Gate-2 (final verification outcome) approvals to `Maintainer`s, `Orchestrator` MUST spawn an independent fresh-context `Subagent` (never grading its own output) that audits reasonableness and emits a structured verdict:
- `green` (`Recommend Accept`): Zero `Global Updates`/new dependencies, zero unconfirmed AI-invented defaults or coding-time deviations from approved `Spec`, and 100% scenarios live-verified.
- `yellow` (`Recommend Accept` conditional on explicit decision sign-off): Enumerates every `Global Updates`/new dependency, AI-filled assumption during `plan`, implicit decision/deviation introduced during `coding`, or `Not verified` external boundary as discrete checklist items.
- `red` (`Recommend Reject`): Identifies `CONSTITUTION.md` violations, `Spec` contradictions, or unresolved verification defects with concise rejection rationale.

- **Scenario: Coding-time implicit edge-case decision surfaced as `yellow` checklist item**
  - **WHEN** `Coder` implements a 30-second retry timeout that was not explicitly stated in the Gate-1 approved `Spec`
  - **THEN** the independent Gate-2 pre-review `Subagent` classifies the gate as `yellow` and adds the 30-second retry assumption as an explicit decision item requiring `Maintainer` checkbox confirmation.

### Direct `bash` CLI Dispatch for `Coder` & Fresh-Session `Reviewer` (`spec-verify`) Loop

During `spec-apply`, the execution `Subagent` MUST invoke external CLIs (`codex`, `claude`, `agy`) directly via the `bwrap`-wrapped `bash` tool (zero `acpx` and zero custom TypeScript CLI wrapper), passing the external `Spec worktree` path in the prompt so the CLI reads the **full active `spec/`** (baseline `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**` overlaid with `changes/<slug>/`, excluding `changes/archive/`) alongside each CLI's native `--sandbox` and allowed directory flags. After `Coder` completes `tasks.md`, the `Subagent` MUST launch a **fresh blank CLI session** using the resolved `Reviewer` preset (even when `coder` and `reviewer` resolve to the same preset) executing the **`spec-verify`** behavioral verification protocol:
1. **Surface-Matched Live Proof (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`)**: Exercise the real changed surface (CLI commands, isolated `127.0.0.1` endpoints + second-path storage read-back, parser replays, or UI harness flows), clean up spawned processes, and store surviving proof artifacts/screenshots under `projects/<id>/worktrees/<slug>/artifacts/` (outside target Git trees).
2. **Two-Edit Behavioral Test & Anti-Slop Audit**: Reject tautological/over-mocked tests that stay green when behavior breaks, brittle tests pinned to private internals, swallowed errors, and narrating slop/dead guards.
3. **Executable Blast-Radius Safety Proof**: Identify the core cross-caller/state safety invariant beyond `grep` and prove it by running real code/probes rather than prose claims.
4. **Structured Proof & Honest Boundary Accounting**: Emit structured `mustFix`, `notes`, `scenarioProofs` (command, observed result, I/O sample, surviving artifact/screenshot paths), `blastRadius`, `notVerifiedBoundaries` (`<attempted check + unmet prerequisite>`), and `implicitDecisions`. Any blocking `Must Fix` defects trigger bounded automatic `Coder` rework + fresh `Reviewer` re-verification (default max 3 rounds) before surfacing Gate 2.

- **Scenario: Same preset configured for both `Coder` and `Reviewer` with auto-rework and surviving proof artifacts**
  - **WHEN** both `coder` and `reviewer` resolve to `cc`, round 1 `Reviewer` flags 1 `Must Fix` tautological mocked test, and round 2 `Reviewer` verifies live behavior and writes a screenshot into `worktrees/<slug>/artifacts/export.png`
  - **THEN** `Reviewer` runs in a brand-new blank `claude` CLI process on every round, triggers `Coder` rework after round 1, preserves `export.png` outside `Code worktree` across `bwrap` teardown on round 2, and surfaces per-scenario proofs + screenshot into Gate 2.

### Zero Bypass for `Spec` & `CONSTITUTION.md` Updates

Agents MUST NOT heuristically auto-promote Gate-2 rejection comments into `CONSTITUTION.md` and MUST keep `Spec` locked after Gate 1: Gate-2 rejections addressing implementation bugs run incremental `Coder` + `Reviewer` fixes on `Code worktree` against the unchanged approved `Spec`, whereas any requirement change or `CONSTITUTION.md` rule addition MUST roll back `Code worktree` (if in coding/outcome review) and route strictly through the standard Gate-1 `Spec` approval workflow (including zero-code `Global Updates` proposals).

- **Scenario: Gate-2 rejection requesting a new business rule**
  - **WHEN** a `Maintainer` rejects Gate 2 asking to change pagination from page numbers to cursors
  - **THEN** `Orchestrator` does not patch code out-of-band; it rolls back the `Code worktree`, updates the `Spec` delta (and `Global Updates` only if explicitly requested), and re-submits Gate 1.

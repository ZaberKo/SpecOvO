# Pi Durable `Orchestrator`, Generic `Subagent` & External CLI Execution

## Purpose & Scope

Owns the internal `@earendil-works/pi-durable` agent hierarchy (`Orchestrator` and a single generic `Subagent`), per-thread session persistence and hibernation, `config.jsonc` `orchestrator.apiKeyEnvVar` / ambient / `~/.pi` model credential bridging, the zero-extra-dependency Pi `agentskills.io` `<available_skills>` `SkillsExtension`, Maintainer-only first-time `@Bot` onboarding (`spec-bootstrap`), the full 6-skill Spec-as-Source lifecycle (`spec-bootstrap` / `spec-grill` -> `spec-plan` -> `spec-apply` -> `spec-verify` -> `spec-sync`) orchestrated by `Orchestrator` (`Bot`), the minimal **5-primitive inter-agent custom tool surface** (`spawn_subagent`, `reply_subagent`, `steer_subagent` on `Orchestrator`; `ask_bot`, `report_progress` on generic `Subagent`), native CLI-driven Feishu (`lark-cli`) and interactive coding agent (`herdr` / `hc`) operation via `bwrap`-sandboxed `bash`, actor-isolated external CLI skills (`SPECOVO_HOME/skills/cli/`), and `Bot`-owned incremental `changes/<slug>/` revision steering.

## Concepts & State

- **Strict 3-Layer Containment Hierarchy**:
  `SpecOvO Service` -> `Orchestrator` (`Bot`: 1 persistent `pi-durable` session per Feishu `thread_id` centrally owning `Spec` workflow, thread communication, and progress state) -> Generic `Subagent` (`pi-durable` blank-context child session spawned via `spawn_subagent` in `'sync'` or `'async'` mode) -> Interactive External Coding CLIs (`codex`, `claude`, `agy` running inside task-scoped `Herdr` panes bound to `Coder` and `Reviewer` slots). Neither `Worker`, nor a peer `Host` role, nor hardcoded `Explore` / `Auditor` / `Execution` Subagent classes exist.
- **Minimal 5-Primitive Custom Tool Surface (Zero Hardcoded Workflow/Wrapper Tools)**:
  - `Orchestrator` (`Bot`): Built-in `read`, `write`, `edit`, `bwrap`-wrapped `bash` (with per-project `lark-cli` profile), plus **only 3 custom tools**: `spawn_subagent` (`sync` | `async`), `reply_subagent`, and `steer_subagent`.
  - Generic `Subagent`: Built-in `read` and `bwrap`-wrapped `bash` (with per-project `lark-cli` profile and, in `post_gate_1` / `post_gate_2_sync`, `HERDR_ENV=1` + `HERDR_SOCKET_PATH`; `write` and `edit` omitted), plus **only 2 custom tools**: `ask_bot` (`pi-durable` `ToolPark`/`Signal`) and `report_progress`.
  - Zero `search_chat_log`, `delegate_explore_subagent`, `submit_gate1_review`, `record_comment_resolutions`, `herdr_*`, `complete_execution`, or `submit_audit_verdict` tools exist.

## Requirements & Scenarios

### Per-Thread Persistent `Orchestrator` & `lark-cli` Context Lookup

Each Feishu project sub-thread (`thread_id`) MUST bind 1:1 to an isolated persistent `@earendil-works/pi-durable` `Orchestrator` session stored under `projects/<id>/durable/` that hibernates on disk when idle and resumes on thread replies, card callbacks, async `Subagent` completions, or gate decision wakes. `Orchestrator` MUST NOT be flooded with raw group chat messages upfront or rely on redundant local `chat-log/*.jsonl` files; instead, `Orchestrator` (or a read-only `Subagent` spawned via `spawn_subagent`) SHALL query group/thread messages and user-linked Feishu Docs, Wiki nodes, or Sheets on demand via `lark-cli` (`lark-im`, `lark-doc`, `lark-wiki`, `lark-sheets`).

- **Scenario: Idle thread hibernation and `lark-cli` group/doc context lookup via `spawn_subagent`**
  - **WHEN** a user opens an `@Bot` thread referencing a prior group discussion and a Feishu product doc URL, and replies again after idle hibernation
  - **THEN** `Orchestrator` delegates heavy reading to a read-only `spawn_subagent` using `lark-cli` so raw document text does not bloat the main conversation, and resumes full durable state cleanly from disk after hibernation.

### Maintainer-Only First-Time `@Bot` Project Initialization

When a project has `initialized: false` (no baseline `spec/` merged yet), `@Bot` invocations MUST be restricted strictly to Project `Maintainer`s (`owner_id` + `chat_managers`). On the first `Maintainer` `@Bot`, SpecOvO SHALL auto-provision the standalone `Spec Repo`, `Project Control Base`, and `spec/` Cloud Docs directory, then branch by `Target Code Repo` state:
- **Empty repository**: `Orchestrator` reads `workflow/spec-grill/SKILL.md` and `workflow/spec-plan/SKILL.md` (3-layer adaptive, zero-emoji, one-topic-at-a-time interview) to establish `OVERVIEW.md` and `CONSTITUTION.md` via `changes/initialize-baseline-spec/proposal.md` (omitting `tasks.md`).
- **Existing codebase (`spec-bootstrap`)**: `Orchestrator` reads `workflow/spec-bootstrap/SKILL.md` (overridable via `LegacySpecBootstrapSkillHook`) to perform an evidence-first read-only repository census (`spawn_subagent`), present a compact 3 to 5 line census snapshot, and align with the `Maintainer` one focused topic at a time across 3 adaptive zero-emoji layers (overall positioning/scope -> behavioral contradictions -> stack allowlist & architectural boundaries), compiling `changes/initialize-baseline-spec/{proposal.md, specs/**}` (omitting `tasks.md`).
Once `Orchestrator` commits the converged `changes/initialize-baseline-spec/` package with zero open questions, host post-turn readiness inspection dispatches Gate-1 Maintainer approval; upon approval, `spec-sync` merges the baseline into `Spec Repo` `baseBranch`, flips `initialized: true`, and unlocks regular `Member` `@Bot` intake.

- **Scenario: Regular `Member` `@Bot` blocked before initialization**
  - **WHEN** a non-`Maintainer` group member mentions `@Bot` while `initialized` is `false`
  - **THEN** SpecOvO replies politely in-thread that the project awaits initial `Spec` setup by a Project `Maintainer` and does not start an initialization or feature session.
- **Scenario: Existing codebase initialization with omitted `tasks.md`**
  - **WHEN** a `Maintainer` completes the `spec-bootstrap` interview on a non-empty `Target Code Repo` and `Orchestrator` writes `changes/initialize-baseline-spec/{proposal.md, specs/**}` without `tasks.md`
  - **THEN** Gate-1 readiness, fresh-context pre-review (`🟡` sign-off), and post-approval `spec-sync` merge succeed cleanly without requiring synthetic `tasks.md` items, unlocking `Member` intake.

### Post-Turn Disk Readiness Gate Dispatch & Multi-Source `Orchestrator` Model Auth

Without requiring bespoke `submit_gate1_review` or `submit_gate2_review` tools, SpecOvO SHALL inspect canonical `Spec worktree` artifacts at the end of `Orchestrator` turns (when `interviewQuestionCount === 0` and no async `Subagent` is still running):
- In `intake` / `initializing`: when `changes/<slug>/proposal.md` <-> `specs/**` match 1:1, `grill.md` has an empty `Open Frontier`, and `tasks.md` has `>= 1` checklist items (or is legitimately omitted for zero-code `Global Updates` / `initialize-baseline-spec`), SpecOvO archives converged `grill.md` into `changes/<slug>/grill.md`, commits `Spec worktree`, runs independent blank-context Gate-1 pre-review (`runFreshGateReviewSubagent`), publishes the canonical 3-layer `TextStyle.folded` Gate-1 review Cloud Doc, and dispatches `Maintainer` Gate-1 DM approval cards (without creating duplicate untracked orphan Cloud Docs).
- Runtime `Models` resolution MUST bridge `config.jsonc` `orchestrator.apiKeyEnvVar` dynamically alongside ambient provider environment variables and local `~/.pi/agent/auth.json` credentials, and `specovo doctor` MUST verify effective `Orchestrator` provider/model auth readiness.

- **Scenario: Converged `spec-plan` commit auto-dispatches Gate-1 approval without a custom submission tool**
  - **WHEN** `Orchestrator` finishes `spec-plan` (with `grill.md` `## Open Frontier` empty), optionally runs a read-only `sync` `Subagent` pre-check on `changes/<slug>/`, commits `plan(<slug>): ...`, and replies concisely
  - **THEN** SpecOvO automatically transitions the task to `plan_review`, runs independent blank-context Gate-1 pre-review, publishes the canonical folded Gate-1 review Cloud Doc, and dispatches the `🟢`/`🟡`/`🔴` `Maintainer` DM approval cards.
- **Scenario: Custom `orchestrator.apiKeyEnvVar` bridged into `pi-ai` provider auth**
  - **WHEN** `config.jsonc` sets `orchestrator: { provider: "google", model: "gemini-2.5-pro", apiKeyEnvVar: "SPECOVO_GEMINI_KEY" }` and only `SPECOVO_GEMINI_KEY` is exported in the daemon environment
  - **THEN** `Models.getAuth("google")` and `specovo doctor` resolve `SPECOVO_GEMINI_KEY` cleanly without requiring raw keys in `.jsonc`.

### Non-Blocking `Orchestrator` Lifecycle Orchestration (`spec-apply` -> `spec-verify` -> `spec-sync`) & Live Paired `Subagent` Communication

`Orchestrator` (`Bot`) MUST orchestrate all post-Gate-1 and post-Gate-2 workflow phases asynchronously so Feishu thread dialogue never blocks during multi-minute CLI runs:
1. **Gate 1 Approved -> `spec-apply` (`spawn_subagent` `mode: "async"`)**: Upon verified `Maintainer` Gate-1 approval, host provisions `Code worktree`, starts task-scoped headless `Herdr`, and wakes `Orchestrator`; `Orchestrator` reads `workflow/spec-apply/SKILL.md`, spawns an async generic `Subagent` to launch and monitor `Coder` CLI in `Herdr` via `bash` (`herdr --skill`), and ends its turn immediately.
2. **Coding Completed -> `spec-verify` (`spawn_subagent` `mode: "async"` Fresh Context)**: When the coding `Subagent` finishes, its completion callback wakes `Orchestrator`; `Orchestrator` reads `workflow/spec-verify/SKILL.md` and spawns a **fresh blank-context** async `Subagent` to launch `Reviewer` CLI in a **brand-new blank `Herdr` pane** (`cli/live-verify/SKILL.md`), capture surviving proofs under `SPECOVO_PROOF_ARTIFACTS_DIR`, and return the structured fenced JSON verification report. If `Must Fix` defects remain within `maxReworkRounds`, `Orchestrator` dispatches rework back to `Coder` (or pauses with 1 zero-emoji question in-thread if an uncovered `Spec` ambiguity surfaced); once `0 Must Fix` remain, host runs fresh-context Gate-2 risk pre-review, publishes the canonical 3-layer `TextStyle.folded` Gate-2 review Cloud Doc (uploading `SPECOVO_PROOF_ARTIFACTS_DIR` screenshots), and dispatches Gate-2 `Maintainer` approval cards.
3. **Live Mid-Run Communication (`report_progress`, `ask_bot` <-> `reply_subagent`, `steer_subagent`) & `lark-cli` Guardrails**:
   - Generic `Subagent`s NEVER post chat messages via `lark-cli im` (`Orchestrator` is the single human-facing speaker) and NEVER mutate Control Base approval/config columns via `lark-cli base`.
   - `Subagent` pushes silent progress updates via `report_progress` into `Orchestrator`'s centralized state & 30s thread card, and parks on `Coder` ambiguities via `ask_bot` until `Orchestrator` delivers `reply_subagent`.
   - On mid-run requirement adjustments, `Orchestrator` commits updated `changes/<slug>/{proposal.md, specs/**, tasks.md}` (`plan(<slug>): revise ...`) and invokes `steer_subagent` so `Subagent` relays incremental guidance via `herdr` into the live `Coder` pane without killing `Herdr` or rolling back `Code worktree`.
4. **Gate 2 Approved -> Semantic `spec-sync` by `Orchestrator` + Deterministic Host Merge**: Upon verified `Maintainer` Gate-2 approval, host acquires the project merge lock, pulls latest `Spec` `baseBranch`, unlocks `post_gate_2_sync`, and wakes `Orchestrator` to execute `workflow/spec-sync/SKILL.md` (semantically merging `changes/<slug>/` into `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` without duplicate prose appends, pausing unarchived with a zero-emoji arbitration prompt + `{"contradiction": true}` JSON fence on genuine rule contradictions, or archiving via `git mv` + commit), followed by deterministic backend completeness checks, paired `baseBranch` Git merge, and 1:1 Feishu Cloud Docs tree synchronization/archival.

- **Scenario: Async `spec-apply` -> fresh `spec-verify` handoff and mid-run `steer_subagent` without blocking thread chat**
  - **WHEN** Gate 1 is approved, `Orchestrator` spawns an async coding `Subagent`, a user asks `"现在跑到哪一步了"` and adds `"导出再加一列手机号"` mid-run, and coding then finishes
  - **THEN** `Orchestrator` answers progress immediately, updates `changes/<slug>/` and steers live `Coder` via `steer_subagent`, and upon coding completion wakes to spawn a fresh async `Subagent` running `Reviewer` in a new `Herdr` pane before advancing to Gate 2 with `Spec Delta Since Gate 1` flagged `🟡`.
- **Scenario: Post-Gate-2 semantic `spec-sync` updates refined prose cleanly without duplicate paragraph appends**
  - **WHEN** a `Maintainer` approves Gate 2 on a change refining an existing `CONSTITUTION.md` rule and modifying `specs/orders/list.md`
  - **THEN** `Orchestrator` merges the refined rule in-place via `workflow/spec-sync/SKILL.md` (leaving zero stale duplicate paragraphs), archives `changes/<slug>/` via `git mv`, and backend TypeScript verifies post-sync integrity and advances both `Spec` and `Code` `baseBranch`es atomically.

### Pi `agentskills.io` `<available_skills>` Extension, Official `herdr`/`lark-cli` Skills & Actor-Isolated CLI Skills

`Orchestrator` and generic `Subagent` MUST discover skills dynamically through a zero-extra-dependency `pi-durable` `SkillsExtension` (`section("skills", ...)`) scanning `SPECOVO_HOME/skills/workflow/` YAML frontmatter (`name`, `description`, `disable-model-invocation`) and formatting standard `agentskills.io` `<available_skills>` XML blocks for progressive `read` loading:
1. **`SPECOVO_HOME/skills/workflow/` (`pi-durable` Only — Never Mounted Into External CLIs)**:
   - All **6** `spec-*` workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`), official `herdr` (`herdr --skill`), and the 8 curated official `lark-cli` skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`).
2. **`SPECOVO_HOME/skills/cli/` (External `Coder` & Fresh-Session `Reviewer` CLIs via `--add-dir`, Zero `spec-*` Skills)**:
   - **7** pure engineering and verification skills: `live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd` (strictly scoped to localized bug fixes or small tweaks on mature codebases with cheap harnesses — never 0-to-1 greenfield builds), and `fix-root-causes-and-clean`.

- **Scenario: Dynamic `<available_skills>` discovery and external CLI skill isolation**
  - **WHEN** `Orchestrator` and generic `Subagent` start turns while `Coder` and `Reviewer` run inside `Herdr` panes
  - **THEN** `Orchestrator` and `Subagent` receive `<available_skills>` XML indexing the 6 `spec-*` skills + `herdr` + 8 `lark-*` skills, while `Herdr` panes mount only `SPECOVO_HOME/skills/cli/` (`live-verify`, etc.) with zero visibility into `skills/workflow/` or `lark-cli` credentials.

### Unified Incremental Gate-2 `[ Request Changes ]`, `Bot`-Only `Spec` Authority & Zero Natural-Language Regex Branching

Agents MUST NOT heuristically auto-promote Gate-2 rejection comments into `CONSTITUTION.md`, MUST NOT use natural-language keyword/punctuation regexes for semantic workflow branching or contradiction detection, and MUST restrict `changes/<slug>/{proposal.md, specs/**}` writes strictly to `Orchestrator` (`Bot`):
- **Unified Incremental Gate-2 `[ Request Changes ]` (Preserving `Code worktree`)**: When a `Maintainer` requests changes at Gate 2 (via DM card, `Changes Flow Table`, or inline Cloud Doc comments), `Orchestrator` fetches unresolved Cloud Doc comments via `lark-cli drive +list-comments`, updates and commits `changes/<slug>/{proposal.md, specs/**, tasks.md}` first whenever requirements or `Global Updates` changed (leaving `changes/<slug>/` unchanged for pure implementation bugs), replies/resolves inline comments via `lark-cli drive +add-reply / +resolve-comment`, and delegates incremental `Coder` + fresh-session `Reviewer` rework directly in the **existing `Code worktree`** before publishing the next Gate-2 round.

- **Scenario: Gate-2 `[ Request Changes ]` adjusting a requirement updates `changes/<slug>/` and reworks existing `Code worktree` incrementally**
  - **WHEN** a `Maintainer` requests changes at Gate 2 asking to change pagination from page numbers to cursors
  - **THEN** `Orchestrator` updates and commits `changes/<slug>/{proposal.md, specs/**, tasks.md}`, runs incremental `Coder` + fresh `Reviewer` rework in the existing `Code worktree` without destroying prior commits, and publishes Gate-2 Round 2 with `Spec Delta Since Gate 1` flagged `🟡`.


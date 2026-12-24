# Proposal: Simplify In-Repo Spec, Lightweight Project Isolation & Linear-Grade TextFold UX

## Why

SpecOvO accumulated ~15,000 lines of rigid dual-repository Git plumbing, 4-stage `bwrap` mount ceilings, post-turn disk-sniffing state machines, magic JSON chat reply fences, and clunky white-box Feishu cards that hindered personal-agent autonomy without improving real governance. Moving `spec/` natively into the target project repository (`<repo>/spec/`) with flattened single `worktrees/<workflow-slug>/`, unshackling `Orchestrator` and `Subagent` tools inside a clean per-project `bwrap` boundary (with read-only project metadata/history mounts, configurable true-idle reclamation, and self-healing cross-server migration), retiring leftover `verify-<app>` generators, and redesigning all 5 Feishu CardKit 2.0 cards to Linear-grade visual craft with authentic TextFold progressive disclosure, in-thread `Maintainer` Approval Cards, and a top `chat_tab` full-screen Project Board Cloud Doc delivers a far simpler, faster, and more trustworthy engineering workflow.

## Affected Capabilities

- `storage/config-and-state.md` (modified)
- `execution/worktree-and-sandbox.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `feishu/bot-and-thread-cards.md` (modified)
- `feishu/cardkit-control-panels.md` (modified)
- `feishu/review-docs-and-approvals.md` (modified)

## Out of Scope

- Self-hosted HTTP/H5 web servers or custom browser portals outside native Feishu CardKit 2.0 and Cloud Docs.
- Main-group continuous chat sessions (per-mention sub-threads sharing `MEMORY.md` and `<repo>/spec/` remain canonical).
- Prompt-based RBAC (all permission gates remain deterministic backend TypeScript checks).
- New third-party npm dependencies outside `spec/CONSTITUTION.md`.

## Global Updates

### `spec/OVERVIEW.md`

- **1. Mission & Positioning**:
  - Clarify that `Orchestrator` and `Subagent`s act as personal-agent operators driving the Spec-as-Source workflow (`<repo>/spec/` living natively inside each target code repository) and interacting with users through Linear-grade Feishu CardKit 2.0 cards, authentic TextFold progressive disclosure, and native Cloud Docs (`chat_tab` full-screen project board + folded review docs).
  - Update group initialization authority from `globalAdmins` to each Feishu group's **Group Owner / Group Admins (`Maintainer`)**, while restricting Bot DM to `/claim <token>` and `Global Admin` global management.
- **2. Glossary**:
  - **Target Repository (`Target Code Repo`)**: Stores `<repo>/spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, `changes/`, `changes/archive/`) natively alongside project source code in a single Git tree while keeping SpecOvO runtime metadata (`project.jsonc`, `config.jsonc`, `MEMORY.md`, `durable/`, `state/`, `worktrees/`, `artifacts/`) strictly outside under `SPECOVO_HOME/projects/<project>/` (retiring generated `<skills>/verify-<app>/` repo folders and the standalone `Spec Repo` glossary entry).
  - **Project Maintainer (`Maintainer`)**: Mapped live from Feishu Group Owner (`owner_id`) + Group Admins (`chat_managers`) (including unbound groups); exclusively authorized via deterministic backend `operator.open_id` checks to initialize/bind a group (`specovo-bot init`), save/reset `Project Config Card`, click `[ Approve ]` on in-thread Approval Cards, and trigger Dashboard `[ Revert ]`.
  - **Project Member (`Member`)**: Trusted project developer with equal day-to-day capability in bound group sub-threads to chat, start workflows, and iterate with the Bot.
  - **Global Machine Admin (`Global Admin`)**: Configured in `feishu.jsonc` `globalAdmins`; owns Bot DM (`/claim <token>`, `Global Config Card`, global multi-project status overview).
  - **`Orchestrator` & `Subagent`**: Both receive full unshackled `read`, `write`, `edit`, and project-scoped `bwrap` `bash` tools (`Subagent` keeps `ask_bot` + `report_progress` and omits `specovo-bot`), evict cleanly on true-idle timeout (`workflow.idleTimeoutMinutes`), and NEVER emit magic JSON sentinel blocks in chat replies.
  - **`Coder` & `Reviewer` Slots**: Mount `SPECOVO_HOME/skills/development/` (**`5`** pure general skills: `live-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`, with `Herdr` daemons reclaimed after `development.herdrIdleTimeoutMinutes`).
  - **Plan Review & Outcome Acceptance Checkpoints**: Triggered explicitly by `Orchestrator` via `specovo-bot card approval --phase <plan|acceptance> --file <json>` (posting separate Linear-grade TextFold-zoomable Approval Card instances directly in the project Thread plus a single-page folded Review Cloud Doc, waking `Orchestrator` with structured system events on `[ Approve ]` or inline revision submit).
- **3. Capability Map**:
  - Update one-line summaries for all 6 capabilities to reflect native `<repo>/spec/`, flattened single `worktrees/<slug>/`, lightweight project-only `bwrap` isolation, `~/.specovo/durable/`, configurable true-idle reclamation, startup `git worktree repair` (`Git >= 2.30`), 5-skill `skills/development/`, Linear-grade 5-card design, authentic TextFold zoom, in-thread Approval Cards, and the `chat_tab` full-screen Project Board Cloud Doc.

### `spec/CONSTITUTION.md`

- **1. Tech Stack & Dependency Allowlist**:
  - Specify **`git` (`>= 2.30`, required for `git worktree repair`)** on the Linux host, validated by `specovo doctor` and documented in setup docs.
- **2. Architectural & Security Boundaries**:
  - **Decoupled `SPECOVO_HOME` Runtime & Native In-Repo `<repo>/spec/`**: Retire `projects/<project>/spec/`, `state/dm/`, `state/unbound/`, and `<skills>/verify-<app>/`. Store non-project durable conversations under `~/.specovo/durable/`; store `<repo>/spec/` natively inside `~/specovo-repos/<project>/` (or custom `repoPath`); flatten per-workflow worktrees directly to `projects/<project>/worktrees/<workflow-slug>/` with sibling `projects/<project>/artifacts/<workflow-slug>/`; omit hardcoded worktree paths from `state/<slug>.jsonc`; add `workflow.idleTimeoutMinutes` and `development.herdrIdleTimeoutMinutes` to symmetric `config.jsonc`; dynamically update `pi-durable` `cwd` on wake and run `git -C <repoPath> worktree repair` on startup for seamless server-to-server migration.
  - **Clean 3-Role Deterministic RBAC**: `Global Admin` owns Bot DM; Group `Maintainer` (queried live even in unbound groups) owns group `init`, Project Config mutations, Approval Card `[ Approve ]`, and Dashboard `[ Revert ]` via deterministic backend `operator.open_id` verification; all bound-group members are trusted developers with equal thread capability (zero prompt-injected RBAC).
  - **Lightweight Per-Project `bwrap` Isolation (Zero Stage Mount Handcuffs)**: Retire the 4-stage write ceilings (`read_only` / `pre_gate_1` / `post_gate_1` / `post_gate_2_sync`), per-sender mount toggling, and `pre-sync-guard` Git-diff file restoration. `bwrap` exposes only `~/specovo-repos/<project>/` and `~/.specovo/projects/<project>/` to project agents (`Orchestrator`, `Subagent`, `Herdr`), mounting `projects/<project>/{project.jsonc, config.jsonc, state/, durable/}` **read-only (`--ro-bind`)** so agents can inspect history/state without tampering with RBAC/configs, keeping `<repo>`, `MEMORY.md`, `worktrees/`, and `artifacts/` writable, and masking global `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `~/.specovo/durable/`, and all other projects (external `Herdr` harnesses remain isolated from `lark-home/` and `specovo-bot`).
  - **Unshackled `Subagent` & Zero Magic JSON Fences**: Restore `write` and `edit` tools to generic `Subagent`; prohibit magic JSON sentinel blocks inside chat replies and post-turn disk-sniffing stage transitions, driving formal cards exclusively via `specovo-bot`.
- **3. Conventions & Taste**:
  - **Linear-Grade Headerless Pure-White CardKit 2.0 Visual Craft & `chat_tab` Full-Screen Project Board**: Omit pastel gradient Feishu `header` banners across all 5 cards in favor of a pure-white headerless canvas (`body` only) with a crisp 1-row `column_set` top bar (left bold title + low-saturation `text_tag` pill; right-aligned bordered `type: "default"`, `size: "tiny"` icon utility buttons with `ud_icon` — zero naked borderless `type: "text"` `Refresh` buttons, zero duplicate count subtitles or redundant footers), `interactive_container` rounded bordered cards (`8px`), deliver Project Config Cards inside sub-threads, and pair the pinned Dashboard Card with a live-synced full-screen **Project Board Cloud Doc** mounted on the group's top `chat_tab`.
  - **`pi`-Style Multi-Block Turn Visualization & Structured Approval TextFold**: Conversational chat replies (`StreamingReplyCard`) render an ordered `pi`-style chronological block timeline — grey `collapsible_panel` **`Thinking` blocks** (streaming the complete verbatim chain-of-thought live and auto-collapsing to `Thought · <duration>` on completion), per-tool-type **`Tool` blocks** (`bash`, `read`, `edit`, `write`, `subagent` showing full command/path/diff + tool output + duration/status via native `pi-durable` `beforeTool`/`afterTool` hooks, normalizing host prefixes to workspace-relative paths without `<path>` redaction noise, auto-collapsing on success and staying expanded on error), and natural conversational **`Answer` blocks** streaming live across all rounds on the pure white main canvas (with **zero TextFold zoom bar on conversational reply cards**). Approval Cards (posted directly in-thread as separate timeline instances for `plan` and `acceptance`) and single-page Review Cloud Docs render from one structured TextFold JSON file (`specovo-bot card approval --phase <plan|acceptance> --file <json>`), supporting built-in card TextFold zoom (`[ Points | Brief | Full ]`), `[ Approve ]` wake events, inline revision feedback + Cloud Doc comments, and automatic stale-card superseding on follow-up thread discussion.
  - **3-Namespace Actor-Scoped Skills (`15` / `12` / `5`)**: Retire `create-verification-skill` and `maintain-verification-skill` (`verify-<app>`) from `skills/development/`, keeping 5 focused general skills (`live-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`) with mandatory live runtime and headless-browser visual/console verification + screenshots for Web/UI changes.

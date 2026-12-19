# Change Proposal: Bootstrap SpecOvO Platform

## Why

Engineering teams need an internal Feishu-native **Spec-as-Source** software factory where project members submit requests or bugs in group chat and Project Maintainers govern strictly at the specification, taste, and black-box outcome level—with zero manual code authoring or human code-diff review. This change establishes SpecOvO's foundational overview, constitution, and complete capability blueprint across 3-tier local `.jsonc` storage, dual-worktree Git and nested `bwrap` sandboxing, Pi Durable `Orchestrator`/`Subagent` coordination over external `Coder`/`Reviewer` CLIs, and native Feishu cards, multi-level folded Cloud Docs reviews, and bidirectional Bitable control surfaces.

## Affected Capabilities

- `storage/config-and-state.md` (new)
- `execution/worktree-and-sandbox.md` (new)
- `agents/orchestrator-and-subagents.md` (new)
- `feishu/bot-and-thread-cards.md` (new)
- `feishu/review-docs-and-approvals.md` (new)
- `feishu/bitable-control-and-sync.md` (new)

## Out of Scope

- Automated deployment or hosting of live preview web servers for target applications during final acceptance.
- Custom standalone Web frontend, OAuth portal, public HTTPS server, external database server, MCP wrapper, or standalone vector RAG service.

## Global Updates

### `spec/OVERVIEW.md`

#### `## 1. Mission & Positioning`

**SpecOvO** is an internal Linux-hosted, Feishu-integrated **Spec-as-Source** software factory that routes and manages software delivery across multiple target code repositories. Each target repository binds 1:1 to a dedicated Feishu project group and a dedicated Feishu Bot (`Mode B`): Project Members submit feature requests and bug reports via `@Bot` threads, internal Pi Durable agents (`Orchestrator` and `Subagent`) drive specification authoring, pre-approval risk auditing, and external CLI execution (`codex`, `claude`, `agy`), and Project Maintainers govern exclusively through specifications, product taste, and black-box verification outcomes—never writing application code or reviewing raw code diffs. SpecOvO deliberately excludes custom web portals, external database servers, hosted live-preview deployment engines, and target-repository file pollution.

#### `## 2. Glossary`

- **SpecOvO Service**: The Linux Node.js process providing multi-project Feishu WebSocket bridging, deterministic 3-tier `.jsonc` <-> Feishu Base synchronization, `bwrap` filesystem sandboxing, and Maintainer-verified stage/merge locks. (Do **not** invent a peer `Host` agent role.)
- **Target Repository (`Target Code Repo`)**: An external Git repository managed by SpecOvO. Remains 100% unpolluted by SpecOvO metadata, `spec/` files, or worktrees, with its primary checkout pinned read-only on its configured base branch.
- **Spec Repository (`Spec Repo`)**: A standalone Git repository under `~/.specovo/projects/<project-id>/spec-repo/` storing the authoritative `spec/` tree (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`, `changes/<change-slug>/`, and `changes/archive/`) for one Target Repository.
- **Feishu Bot**: The dedicated Feishu Open Platform bot account (`appId`, `Mode B`) bound 1:1 to a single Target Repository and its dedicated Feishu project group.
- **Project Maintainer (`Maintainer`)**: Per-project governance role mapped 1:1 from the bound Feishu group's **Group Owner (`owner_id`) and Group Admins (`chat_managers`)**. Authorized to trigger first-time project initialization, approve/reject Gate 1 and Gate 2, edit project configuration, and trigger paired `git revert`.
- **Project Member (`Member`)**: Per-project participant role mapped 1:1 from normal members of the bound Feishu group. Authorized to submit `@Bot` requests after initialization, participate in sub-thread discussions, read project Base tables and Cloud Docs, and cancel/pause only their own submitted requests.
- **Global Machine Admin**: Operator Feishu IDs configured in global `~/.specovo/config.jsonc` who are exclusively authorized to edit the standalone single-sheet `SpecOvO Global Config` Feishu Base.
- **`Orchestrator`**: Persistent `@earendil-works/pi-durable` primary agent conversation bound 1:1 to a Feishu sub-thread (`thread_id`). Directly owns legacy codebase baseline bootstrapping (`spec-bootstrap`), `Spec` interviewing (`spec-grill`), planning (`spec-plan`), automatic Gate-1 submission (`submit_gate1_review`), Cloud Docs synchronization, comment-driven revisions, `spec-sync`, and end-to-end workflow coordination.
- **`Subagent`**: Ephemeral stateless `@earendil-works/pi-durable` child conversation spawned by `Orchestrator` for read-only codebase research/census, independent fresh-context pre-approval auditing, or background `spec-apply` + `spec-verify` CLI coordination. (Do **not** use the term `Worker`.)
- **`Coder` & `Reviewer` Slots**: Separate execution slots resolved across global presets, project defaults, and per-task overrides that invoke external local coding CLIs (`codex`, `claude`, `agy`) directly via `bash`. `Reviewer` always runs in a fresh blank CLI session even when configured with the same preset as `Coder`.
- **Gate 1 (Spec Approval)** & **Gate 2 (Final Outcome Acceptance)**: The two deterministic `Maintainer`-verified checkpoints gating transition from `spec-plan` into `spec-apply` coding (Gate 1) and from verified `Code worktree` output into `spec-sync` + paired base-branch merge (Gate 2).

### `spec/CONSTITUTION.md`

#### `## 1. Tech Stack & Dependency Allowlist`

- **Target OS & System Binaries**: Linux host providing `git`, `bwrap` (`bubblewrap` with unprivileged user/mount namespaces), `bash`, and configured local coding CLIs (`codex`, `claude`, `agy`).
- **Runtime & Package Manager**: **Node.js 26 LTS** (`>=26.0.0`, native ESM), strict **TypeScript**, **`pnpm`**, and **`vitest`**.
- **Approved Production Dependencies**:
  - `@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/chord` (internal `Orchestrator` and `Subagent` durable runtime).
  - `typebox` (runtime JSON Schema validation paired with native `node:assert`, plus `.jsonc` `$schema` generation; **`zod` is strictly prohibited**).
  - `@larksuiteoapi/node-sdk` (Feishu `WSClient` event transport and OpenAPI client) and `@larksuite/cli` (`lark-cli` with official `SKILL.md` skills; **zero MCP servers**).
- **Approved Development Dependencies**: `typescript`, `@types/node`, `vitest`.
- **Prohibited Infrastructure & Wrappers**: Zero external database servers (no Postgres/Redis/SQLite daemon), zero standalone vector RAG engines, zero `acpx` or custom TypeScript CLI wrappers around `codex`/`claude`/`agy`, and zero unapproved third-party npm packages.

#### `## 2. Architectural & Security Boundaries`

- **Zero Target-Repo Pollution & Local-First `.jsonc` Truth**: All SpecOvO state MUST reside under `SPECOVO_HOME` (default `~/.specovo/`): `config.jsonc` (Tier 1 global), `projects/<id>/project.jsonc` (Tier 2 project), `projects/<id>/tasks/<slug>.jsonc` (Tier 3 task), `spec-repo/`, `worktrees/`, `chat-log/`, and `durable/`. Runtime configuration reads MUST come 100% from local `.jsonc` files, synced bidirectionally with Feishu Base surfaces by deterministic TypeScript code (never via LLM mediation). Local CLIs reuse native host login sessions; Feishu `appSecret` credentials stay in startup environment variables and are never exposed in Feishu UI.
- **1:1 Feishu Group Role Authority & Dual-Lock Permissions**: Per-project roles derive directly from the dedicated Feishu group (`owner_id` + `chat_managers` = `Maintainer`; normal members = `Member`). First-time project initialization via `@Bot`, Gate 1/2 approvals, project settings, and paired reverts are restricted to `Maintainer`s, enforced both via automated Feishu Base permission rules and deterministic backend TypeScript operator ID checks.
- **Unified Outer `bwrap` Sandbox with Nested CLI Sandboxes**: Every `pi-durable` agent (`Orchestrator` and `Subagent`) executes shell commands through a single unified `bash` tool wrapped in outer Linux `bwrap` (`--ro-bind / /`, `--tmpfs` masking other projects and SpecOvO internals, `--bind /proc /proc` without `unshare`-blocking `seccomp`) so `codex`/`claude`/`agy` invoke directly in `bash` with their native `--sandbox` nested inside.
- **Whole-Worktree Write Granularity & Deterministic Gate Locks**: Primary checkouts of both `Spec Repo` and `Target Code Repo` stay pinned read-only on their configured base branch (never hardcode `main`). `bwrap` scopes write access at whole-`worktree` granularity (mounting writable `.git/objects`, `.git/worktrees/<wt>`, and task branch ref while keeping base-branch refs read-only): pre-Gate-1 mounts only the task's `Spec worktree` writable (`Target Code` read-only, enforcing baseline `OVERVIEW.md`/`CONSTITUTION.md`/`specs/**` immutability via deterministic `git diff`); post-Gate-1 unlocks the task's `Code worktree` writable for `Coder` and fresh-session `Reviewer` runs; post-Gate-2 runs `spec-sync` and non-force paired merges in backend TypeScript, recording paired commit SHAs for one-click `git revert`.
- **Transactional Mid-Task Interruption & Zero `Spec` Bypass**: Casual in-thread questions are answered by non-blocking `Orchestrator` without disturbing running `Subagent`s. Mid-execution requirement edits or `[ Pause & Revise Requirement ]` cancel the active `Subagent` via `pi-durable`, roll back the `Code worktree` as a whole, revise `Spec`, and re-pass Gate 1. Gate 2 rejections never mutate `Spec` or auto-guess `CONSTITUTION.md` promotions; any `Spec`/`CONSTITUTION.md` change routes strictly through Gate 1.
- **Lock-Free Parallelism & `Spec`-First Serialized Merge**: Active tasks run in parallel across isolated worktrees without a pre-coding module lock scheduler. Final merges serialize per project: pull latest `Spec` base branch and run `spec-sync` first (pausing for `Maintainer` arbitration only on genuine rule contradiction), then merge `Code` base branch—reconciling code conflicts or post-advance test failures against the newly synced authoritative `spec/` + latest code and re-verifying green before atomically advancing both base branches.

#### `## 3. Conventions & Taste`

- **100% Native Feishu Surfaces First**: Build exclusively on native Feishu CardKit JSON 2.0, Feishu Base (Bitable), and Feishu Cloud Docs (`docx`) over WebSocket (`WSClient`), keeping state/transport decoupled so Bitable plugins or Web views can attach later without rewrites.
- **Responsive Non-Spamming Thread UX**: Short replies use Feishu `streaming_mode` cards with auto-collapsing status headers and conclusion-first `collapsible_panel` folding. Long background runs detach immediately and update **1 single compact progress card** in-place (~3 lines, granular steps folded, ~30s silent heartbeat, cooldown-throttled `[ Remind Maintainer ]`, split `[ Pause & Revise Requirement ]` vs. `[ Abandon & Close ]`, and clean `Merged` archive without exposed chat revert buttons), sending new chat alerts only upon completion or blocking error.
- **Independent Pre-Review & Risk-Asymmetric Multi-Level Folding (Anti-Rubber-Stamping)**: Before Gate 1 and Gate 2, an independent fresh-context `Subagent` grades the change (`🟢 Routine`, `🟡 Decision / Risk Confirmation Required`, `🔴 Blocking Issue`). `🟡` DM cards require ticking explicit Card 2.0 `checker` checkboxes for every flagged decision/unverified boundary before `[ Approve ]` unlocks (and Bitable `🟡`/`🔴` approvals require non-empty confirmation remarks); `🔴` highlights `[ Reject with Reason ]` (never nest `form` inside `collapsible_panel`). Gate review Cloud Docs inline all delta clauses/verification proofs into 1 single-page `docx` using conclusion-first headings and native `TextStyle.folded` 3-layer risk-asymmetric folding (pinned unfolded boundary/revision-delta callout; L1 decision headlines; L2 `🟡` `folded: false` / `🟢` `folded: true`; L3 `folded: true` verbatim `Spec` clauses or test proofs/screenshots), supporting batch inline comment revisions (`quote` + `reply_list`).
- **Surface-Matched Behavioral Verification (`spec-verify`) & Surviving Proof Artifacts**: Verification never accepts `"it compiles"` or mocked self-reports as proof. Fresh-session `Reviewer` runs follow `Launch -> Doctor -> Drive -> Evidence -> Cleanup` on isolated local instances (`127.0.0.1` + disposable state), audit tests via the two-edit behavioral litmus test (`break behavior` fails; `change internals` stays green), prove non-obvious blast-radius safety invariants by executing code, store surviving proof artifacts/screenshots under `SPECOVO_HOME/projects/<id>/worktrees/<slug>/artifacts/` (zero target-repo pollution), and report unreachable external systems honestly as `Not verified (<attempted check + unmet prerequisite>)`.

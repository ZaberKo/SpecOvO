# Delta: Single-Repository Flattened Worktrees, Startup `git worktree repair` & Lightweight Per-Project `bwrap` Isolation

## Purpose & Scope

Owns lifecycle management of each project's flattened single-repository Git worktrees (`projects/<project>/worktrees/<workflow-slug>/`, carrying `<worktree>/spec/` and project code together), startup `git worktree repair` cross-server self-healing (`Git >= 2.30`), the lightweight per-project outer Linux `bwrap` (`bubblewrap`) sandbox wrapping all `pi-durable` agents and task-scoped `Herdr` (`herdr-core` / `hc`) interactive coding harnesses without internal stage/role write handcuffs, lock-free parallel workflow execution with single-repository serialized branch merging, and `Maintainer`-only single-repository `git revert`.

## Concepts & State

- **Single-Repository In-Repo `<repo>/spec/` & Flattened Worktrees**:
  - `project.repoPath` (`~/specovo-repos/<project>/` or custom path) holds both project source code and `<repo>/spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, `changes/`, `changes/archive/`) in the same Git tree (standalone `projects/<project>/spec/` is retired).
  - `projects/<project>/worktrees/<workflow-slug>/` is **directly** the single Git worktree root on branch `specovo/<workflow-slug>`, provisioned on demand by `specovo-bot start <workflow-slug> [--base <ref>]` (where `--base <ref>` accepts any valid branch, tag, or commit SHA and defaults to current `HEAD`).
  - `projects/<project>/artifacts/<workflow-slug>/` holds surviving `Coder` / `Reviewer` verification screenshots and proof captures outside the Git worktree so `git status` inside `worktrees/<workflow-slug>/` remains clean.
  - `Global Herdr session ("specovo")`: Single named host `Herdr` session (`herdr --session specovo`, attachable anytime via `herdr session attach specovo` for full-fleet terminal monitoring) organizing each active workflow into its own Herdr `Workspace` (`--label "<project>/<workflow-slug>"`, `--cwd "<worktree>"`), hosting `Coder` and fresh `Reviewer` tabs/panes addressed by unique `pane_id`, closing a workflow's Herdr `Workspace` only upon `specovo-bot finish` or `[ Abandon ]` (leaving it alive across `[ Stop ]` interrupts), and automatically stopping the `specovo` Herdr server once all workspaces remain idle for `development.herdrIdleTimeoutMinutes`.
- **Lightweight Per-Project `bwrap` Boundary (Zero Internal Stage Ceilings)**:
  - Retires the 4-stage write ceilings (`read_only`, `pre_gate_1`, `post_gate_1`, `post_gate_2_sync`), per-sender `projectWriteAuthorized` mount toggling, and `pre-sync-guard` Git-diff file restoration.
  - Exposes ONLY `project.repoPath` (writable `--bind`) and `SPECOVO_HOME/projects/<project>/` mounted **read-only (`--ro-bind`)** (exposing `project.jsonc`, `config.jsonc`, `state/`, and `durable/` read-only and preventing creation of absent `config.jsonc`), overlaid with writable `--bind` mounts on `MEMORY.md`, `worktrees/`, and `artifacts/` so agents can inspect their own `durable/` conversation history and workflow state while remaining kernel-blocked from forging `Maintainer` RBAC, creating or overriding persistent `config.jsonc`, or corrupting JSONL ledgers.
  - Masks global `SPECOVO_HOME` secrets/configs (`.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `durable/`, `run/`) and all sibling projects/repositories via `--tmpfs`.

## MODIFIED Requirements

### Single-Repository Flattened `worktrees/<workflow-slug>/` Lifecycle & Startup `git worktree repair`
Replaces: ### Dual Worktree Lifecycle Without Static Target `baseBranch`

When `specovo-bot start <workflow-slug> [--base <ref>]` runs for a project, the execution layer MUST provision **one** flattened Git worktree directly at `projects/<project>/worktrees/<workflow-slug>/` (plus sibling `projects/<project>/artifacts/<workflow-slug>/`) on branch `specovo/<workflow-slug>` starting from `--base <ref>` (branch, tag, or commit SHA; defaulting to current `project.repoPath` `HEAD`, auto-initializing an empty commit if the target repository is unborn/empty), recording `branch`, `codeBaseRef`, `codeBaseSha`, and optional `codeTargetBranch` (when `--base` resolves to a local branch) in `projects/<project>/state/<workflow-slug>.jsonc`, and scanning sibling active `projects/<project>/worktrees/*/spec/changes/*` for overlapping `Affected Capabilities` without blocking parallel work.

On daemon startup (`specovo start`) and workspace initialization, SpecOvO MUST run `git -C <project.repoPath> worktree repair <existingWorktreeDirs...>` across any existing `projects/<project>/worktrees/*` directories so双向 `.git` pointers self-heal automatically after migrating `~/.specovo/` and `~/specovo-repos/` to a new server. `specovo doctor` MUST verify that host `git` is installed at version **`>= 2.30`** (and report a clear diagnostic if older).

- **Scenario: `specovo-bot start` creates a single flattened worktree containing `<worktree>/spec/` and code from `--base dev`**
  - **WHEN** `project.repoPath` has primary checkout on `main` and branch `dev` containing `spec/OVERVIEW.md`, and `specovo-bot start add-oauth --base dev` executes
  - **THEN** SpecOvO creates a single Git worktree directly at `projects/<project>/worktrees/add-oauth/` on branch `specovo/add-oauth` checked out at `dev` (with `worktrees/add-oauth/spec/OVERVIEW.md` present immediately and sibling `projects/<project>/artifacts/add-oauth/` created outside Git), without creating any nested `worktrees/add-oauth/{spec,code}` directories.
- **Scenario: Migrated repository and worktree directories self-heal via `git worktree repair`**
  - **WHEN** both `SPECOVO_HOME` and `reposDir` are moved to a new directory prefix on another server (`project.jsonc` `repoPath` updated to the new repo location) and SpecOvO boots
  - **THEN** startup `git -C <repoPath> worktree repair <worktrees/*>` repairs both `<repo>/.git/worktrees/*/gitdir` and `<worktree>/.git` pointers automatically so `git status` and commits inside `worktrees/<slug>/` succeed immediately.

### Lightweight Per-Project `bwrap` Sandbox with Read-Only Project Metadata & Task-Scoped `Herdr`
Replaces: ### Unified Outer `bwrap` Sandbox with Role-Scoped `MEMORY.md`, Project-Level `Orchestrator` Git Access & Task-Scoped `Herdr`

Every `pi-durable` agent (`Orchestrator` and generic `Subagent`) and task-scoped `Herdr` server MUST execute inside outer Linux `bwrap` configured with `--ro-bind / /`, `--bind /proc /proc`, `--dev /dev`, writable `/tmp` scratch tmpfs, and `--tmpfs` masking `SPECOVO_HOME` (hiding `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `SPECOVO_HOME/durable/`, `run/`, and all other `projects/*`), sibling repositories under `reposDir`, and host `$HOME/.lark-cli` / `$HOME/.local/share/lark-cli`:
- **Project Workspace Scope (Shared Across Project `Orchestrator`, `Subagent`, and `Herdr` Harnesses)**: Mount the current project's `project.repoPath` writable (`--bind`) and `SPECOVO_HOME/projects/<project>/` **strictly read-only (`--ro-bind`)** (exposing `project.jsonc`, `config.jsonc`, `state/`, and `durable/` read-only and preventing creation of absent `config.jsonc`), with writable `--bind` overlays on `projects/<project>/MEMORY.md`, `projects/<project>/worktrees/`, and `projects/<project>/artifacts/` so agents can work freely in `<repo>`, `MEMORY.md`, `worktrees/<slug>/`, and `artifacts/<slug>/` and read their own conversation history and workflow state without mutating RBAC rosters, creating or overriding `config.jsonc`, or corrupting approval ledgers or raw session logs.
- **Actor Credential & Skill Scoping**:
  - `Orchestrator` (`callerRole: "orchestrator"`): Mounts `SPECOVO_HOME/skills/workflow` read-only, binds global `SPECOVO_HOME/lark-home/` and the turn-signed `specovo-bot` Unix socket (`SPECOVO_BOT_SOCK` + `SPECOVO_BOT_TOKEN`). (In `Global Admin` DM or pre-init unbound group turns where no project exists yet, `bwrap` mounts no `project.repoPath` or `projects/*` directories, exposing only read-only `skills/workflow`, `lark-home/`, `/tmp`, and the turn-signed `specovo-bot` socket.)
  - Generic `Subagent` (`callerRole: "subagent_internal"`): Mounts `SPECOVO_HOME/skills/subagent` (plus `SPECOVO_HOME/skills/workflow` for shared `lark-*` skills) read-only, binds `SPECOVO_HOME/lark-home/` and the global `herdr --session specovo` session socket directory so `herdr --session specovo ...` commands reach the shared `specovo` Herdr session, and strips `SPECOVO_BOT_SOCK` / `SPECOVO_BOT_TOKEN`.
  - External `Herdr` harnesses (`claude`, `codex`, `agy`, `pi` inside `herdr --session specovo` workflow workspaces `<project>/<workflow-slug>`): Launched with `--cwd <worktree>` and per-pane environment `SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development`) + `SPECOVO_PROOF_ARTIFACTS_DIR` (`projects/<project>/artifacts/<slug>`), isolated from `lark-home/`, `specovo-bot`, and `.env` secrets.
- **Configurable Global `Herdr` (`--session specovo`) Idle Process Reclamation**: When all panes across all workspaces inside `herdr --session specovo` remain idle (`idle` / `done`, with zero active `working` / `blocked` run) for `development.herdrIdleTimeoutMinutes` (default `15` minutes when `> 0`), SpecOvO SHALL automatically stop the idle `specovo` `Herdr` server to release host memory, transparently restarting it when a workflow next runs `Herdr` commands.

- **Scenario: Project agents write freely to `<repo>`, `MEMORY.md`, `worktrees/`, and `artifacts/` while reading `durable/` read-only and staying isolated from `.env` and sibling projects**
  - **WHEN** `Orchestrator` or `Subagent` runs inside project `alpha`'s `bwrap` sandbox
  - **THEN** reading `projects/alpha/durable/...` and `projects/alpha/state/...` succeeds, writing to `~/specovo-repos/alpha/`, `projects/alpha/MEMORY.md`, `projects/alpha/worktrees/<slug>/`, and `projects/alpha/artifacts/<slug>/` succeeds, writing to `projects/alpha/project.jsonc` or `projects/alpha/durable/...` fails with `EROFS`, and accessing `SPECOVO_HOME/.env` or project `beta` fails with `ENOENT`.

### Flattened Worktree Teardown on `[ Abandon & Close ]` (Preserving Worktree Across Incremental Revisions)
Replaces: ### Whole-Worktree Teardown on `[ Abandon & Close ]` (Preserving `Code worktree` Across Incremental Revisions)

Mid-execution requirement adjustments (`send_message`), `[ Stop ]` streaming-card interrupts (`interrupted`), and Approval Card revision requests MUST preserve `projects/<project>/worktrees/<workflow-slug>/`, existing commits, and the workflow's `Herdr` workspace for incremental updates. Only when the requester or a `Maintainer` triggers **`[ Abandon & Close ]`** (or after `specovo-bot finish`) SHALL backend TypeScript transition the workflow's `Subagent`s to `stopped`, close that workflow's `Herdr` workspace (`<project>/<workflow-slug>`), and tear down `projects/<project>/worktrees/<workflow-slug>/` (plus branch `specovo/<workflow-slug>` when merged or abandoned, preserving `specovo/<workflow-slug>` only on completed detached-ref workflows where `codeTargetBranch` is omitted).

- **Scenario: Abandoning an active workflow tears down its single flattened worktree cleanly**
  - **WHEN** `Coder` has committed changes in `projects/alpha/worktrees/add-export/` and the requester confirms `[ Abandon & Close ]`
  - **THEN** active `Subagent`/`Herdr` processes stop, `projects/alpha/worktrees/add-export/` and `specovo/add-export` are removed cleanly, `state/add-export.jsonc` becomes `abandoned`, and target branches remain untouched.

### Lock-Free Parallel Execution, Single-Repository Serialized Merge & `git revert`
Replaces: ### Lock-Free Parallel Execution, `Spec`-First Serialized Merge & Paired `git revert`

Workflows MUST run in parallel across isolated worktrees and serialize final target-branch merges per project after backend TypeScript deterministically verifies a `Maintainer`'s `[ Approve ]` click on the Outcome Acceptance Approval Card:
1. Acquire the per-project merge lock and wake `Orchestrator` with `[System Approval Verified]` (`phase: "acceptance"`) to execute `spec-sync` inside `projects/<project>/worktrees/<workflow-slug>/` (merging `spec/changes/<slug>/` into `<worktree>/spec/{OVERVIEW.md, CONSTITUTION.md, specs/**}` and archiving via `git mv` + commit) and reconcile any concurrent target-branch commits into the single worktree.
2. Advance `codeTargetBranch` in `project.repoPath` via non-force `--no-ff` merge commit (merging directly when the primary checkout is on `codeTargetBranch` and tracked-clean, or via a temporary merge worktree when the primary checkout is on another branch; preserving `specovo/<slug>` when `codeTargetBranch` is omitted for detached refs), recording `codeCommitSha` in `state/<slug>.jsonc`, syncing the `<repo>/spec/` Cloud Docs mirror and full-screen Project Board Cloud Doc, and tearing down `worktrees/<slug>/`.
3. `Maintainer`-only 2-step `[ Revert ]` from the **Project Workflows Dashboard Card** MUST run non-force `git revert -m 1 <codeCommitSha>` on `codeTargetBranch` (via direct checkout or temporary revert worktree), reverting both code and `<repo>/spec/` atomically in one single-repository Git commit (or aborting cleanly on conflict).

- **Scenario: Single-repository merge and 2-step `git revert` keep code and `<repo>/spec/` atomic across branches**
  - **WHEN** `project.repoPath` primary checkout is on `main`, workflow `feat-x` targeting `dev` is approved at Outcome Acceptance, and later a `Maintainer` confirms `[ Revert ]` on the Dashboard Card
  - **THEN** the merge advances `dev` (including both code and `spec/` archive) via a temporary merge worktree without switching primary checkout off `main`, records `codeCommitSha`, and `[ Revert ]` reverts both code and `spec/` atomically in a single `git revert` commit on `dev` (aborting cleanly if later commits conflict).

## REMOVED Requirements

### Whole-Worktree Write Granularity & Single-Source Git `diff` `Spec` Guard

Retired together with `pre-sync-guard` and multi-stage `bwrap` ceilings so `Orchestrator`, `Subagent`, and `Coder` can operate freely inside the single project worktree without host Git-diff file reversion traps.

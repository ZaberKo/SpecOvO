# Dual Worktree Management, Nested `bwrap` Sandbox & Reversible Merge

## Purpose & Scope

Owns lifecycle management of each project's flattened standalone `Spec Repo` (`projects/<id>/spec/`) and external `Target Code Repo` Git worktrees, the unified outer Linux `bwrap` (`bubblewrap`) `bash` sandbox wrapping all `pi-durable` agents while hosting task-scoped `Herdr` (`herdr-core` / `hc`) interactive agent sessions and nested native CLI sandboxes, deterministic backend `Maintainer`-gated stage write ceilings, single-source Git `diff` pre-sync `Spec` immutability checks (without redundant SHA-256 file-walk hashing), lock-free parallel development with `Spec`-first serialized base-branch merging, and `Maintainer`-only paired `git revert`.

## Concepts & State

- **Primary Checkout Invariant**: Both `projects/<id>/spec/` (holding `OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, and `changes/` directly at repository root) and `project.repoPath` keep their primary working directories pinned read-only on their configured `baseBranch` (never assuming `main`).
- **Task Worktree, Runtime Socket & Artifact Layout**:
  - `Spec worktree`: `projects/<id>/worktrees/<slug>/spec` on branch `specovo/spec/<slug>` (directly exposing `OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, and `changes/<slug>/` at its root), provisioned at task intake.
  - `Code worktree`: `projects/<id>/worktrees/<slug>/code` on branch `specovo/code/<slug>`, provisioned strictly after Gate-1 `Maintainer` approval.
  - `Verification artifacts`: `projects/<id>/worktrees/<slug>/artifacts`, mounted writable during `post_gate_1` so key `Coder`/`Reviewer` Gate-2 screenshots and proof captures survive `bwrap` teardown outside Git trees (while ephemeral probes and disposable test DBs use `/tmp`).
  - `Task Herdr runtime`: Task-scoped `Herdr` socket (`HERDR_SOCKET_PATH` / `HC_SOCKET`) hosted inside a task-lifetime outer `bwrap` daemon during `post_gate_1` so interactive `Coder` and `Reviewer` panes persist across generic `Subagent` tool turns and terminate atomically without orphan processes when the task finishes or is cancelled.
- **Sandbox Write Ceiling Stages**:
  1. `read_only` (read-only generic `Subagent` runs): `Spec worktree`, `Spec Repo`, and `Target Code Repo` mounted strictly read-only (`--ro-bind`), with only `/tmp` scratch tmpfs writable—enforcing read-only exploration at the Linux kernel mount layer without brittle shell-command regex filtering.
  2. `pre_gate_1` (`intake` / `plan_review`): `Spec worktree` writable (plus its `.git/objects`, `.git/worktrees/<wt>`, and `refs/heads/specovo/spec/<slug>`); `Target Code Repo` primary checkout read-only; all primary checkouts and `refs/heads/<baseBranch>` read-only.
  3. `post_gate_1` (`coding` / `verifying` / `outcome_review`): `Code worktree` writable (plus its `.git/objects`, `.git/worktrees/<wt>`, and `refs/heads/specovo/code/<slug>`), `Spec worktree` (`tasks.md` checkpoint updates only for external harnesses while `Orchestrator` may commit aligned `changes/<slug>/` updates; baseline `spec/` immutable), and task `artifacts/` directory writable; no extra read-only sandbox layer is imposed on `Reviewer` runs inside the isolated `Code worktree`.
  4. `post_gate_2_sync` (`merging`): `Spec worktree` unlocked for `spec-sync` updates to `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `changes/archive/**`, followed by backend TypeScript paired non-force base-branch merge.

## Requirements & Scenarios

### Configured Base-Branch Pinning & Dual Worktree Isolation

The execution layer MUST read each repository's configured `baseBranch` from `project.jsonc` (never hardcoding `main`), keep primary checkouts clean and read-only on `baseBranch`, create an isolated `Spec worktree` + branch at thread intake (scanning sibling active `Spec` worktrees under `projects/<id>/worktrees/*/spec` to detect overlapping `Affected Capabilities`), and create an isolated `Code worktree` + branch only after backend TypeScript verifies a `Maintainer`'s Gate-1 approval.

- **Scenario: Non-`main` base branch worktree creation and sibling overlap scan**
  - **WHEN** `project.jsonc` configures `baseBranch: "develop"` and a second active thread plans changes touching `specs/auth/login.md` while sibling task `refactor-login` also targets `specs/auth/login.md`
  - **THEN** the new `Spec worktree` branches off `develop` without touching the primary checkout and returns an overlap notice referencing `refactor-login` for Gate-1 visibility without blocking parallel execution.
- **Scenario: Premature `Code worktree` provisioning blocked before Gate 1**
  - **WHEN** a task is still in `intake` or `plan_review` without a verified `Maintainer` Gate-1 approval record
  - **THEN** `Code worktree` provisioning and writable code mounts are refused by backend TypeScript regardless of prompt instructions.

### Unified Outer `bwrap` Sandbox Hosting Task-Scoped `Herdr` & Nested CLI Sandboxes

Every `pi-durable` agent (`Orchestrator` and generic `Subagent`) MUST execute shell commands through one unified `bash` tool wrapped in outer Linux `bwrap` configured with `--ro-bind / /`, `--bind /proc /proc` (preserving full `/proc` hierarchy without `unshare`-blocking `seccomp` filters), `--dev /dev` (PTY support), writable `/tmp` scratch tmpfs, `--tmpfs` + `--remount-ro` masking all of `SPECOVO_HOME` (hiding `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `projects/*/config.jsonc`, `projects/*/project.jsonc`, `projects/*/state/`, `durable/`, and sibling worktrees) as well as unrelated project repositories and host `$HOME/.lark-cli` / `$HOME/.local/share/lark-cli`, and stripping `FEISHU_APP_SECRET` plus all secret patterns from external harness environments:
- **Internal `pi-durable` callers (`callerRole: "orchestrator" | "subagent_internal"`)**: Mount `SPECOVO_HOME/skills/workflow` (and `SPECOVO_HOME/skills/subagent` for `subagent_internal`) read-only, and bind the single global `SPECOVO_HOME/lark-home/` profile into `$HOME/.lark-cli` and `$HOME/.local/share/lark-cli` (or synthetic `/tmp/spv-home-*` when host directories are absent).
- **External `Herdr` harnesses (`callerRole: "subagent_cli"` / `Herdr` server hosting `claude`, `codex`, `agy`, `pi`)**: Mount **only** `SPECOVO_HOME/skills/development` read-only (`SPECOVO_SKILLS_DIR`), with zero visibility into `skills/workflow/`, `skills/subagent/`, `lark-home/`, or `.env`.
During `post_gate_1` / `post_gate_2_sync`, the sandbox layer SHALL bind the task-scoped `Herdr` (`herdr-core` / `hc`) socket (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HC_SOCKET`) into both the task-lifetime outer `bwrap` `Herdr` daemon (`--die-with-parent`) and `subagent_internal` `bash` invocations so generic `Subagent`s drive interactive `claude`, `codex`, `agy`, and `pi` sessions directly via native `herdr` CLI commands (`herdr --skill`) and terminate atomically when the task ends or cancels.

- **Scenario: External `Herdr` harness sees only `skills/development` while `.env` and `lark-home` stay masked**
  - **WHEN** `Herdr` runs `claude`, `codex`, `agy`, or `pi` inside outer `post_gate_1` `bwrap`
  - **THEN** `SPECOVO_HOME/skills/development` is readable inside the sandbox, while `SPECOVO_HOME/.env`, `SPECOVO_HOME/feishu.jsonc`, `SPECOVO_HOME/skills/workflow`, `SPECOVO_HOME/skills/subagent`, and `SPECOVO_HOME/lark-home` are inaccessible (`ENOENT`/`EROFS`) and `FEISHU_APP_SECRET` is absent from `env`.
- **Scenario: Interactive CLI session inside task-scoped `Herdr` and outer `bwrap` ceiling**
  - **WHEN** a `post_gate_1` background generic `Subagent` starts and drives an interactive `claude` / `codex` / `agy` / `pi` session via `Herdr` (`HERDR_SOCKET_PATH` / `HC_SOCKET`) across multiple tool calls and then cancels the task
  - **THEN** the CLI session remains alive across turns inside `Code worktree`, any write attempt to `projects/<id>/state/<slug>.jsonc`, another project, or `baseBranch` fails with `EROFS`/`ENOENT`, and tearing down the task's outer `bwrap` holder terminates the `Herdr` server and all child CLI processes cleanly.

### Whole-Worktree Write Granularity & Single-Source Git `diff` `Spec` Guard

`bwrap` MUST mount writable access at whole-`worktree` directory granularity (avoiding fragile single-file bind mounts that break atomic temp-file `rename` and `git mv`), pairing each writable worktree with writable mounts for its repository `.git/objects`, `.git/worktrees/<wt-name>`, and dedicated `refs/heads/specovo/*/<slug>` directory while keeping primary checkouts, `.git/HEAD`, and `refs/heads/<baseBranch>` read-only. Prior to `post_gate_2_sync`, backend TypeScript MUST enforce `Spec` immutability solely via a deterministic `git diff` guard (`pre-sync-guard`, without redundant recursive SHA-256 directory hashing) rejecting and restoring any unauthorized mutation to `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/archive/**`, or `Coder`-side unauthorized edits to `changes/<slug>/{proposal.md,specs/**}` relative to `Orchestrator`'s latest committed `Spec worktree` revision (allowing `Coder` to update only `changes/<slug>/tasks.md` checkboxes during `post_gate_1`, while `Orchestrator` alone may commit user/Maintainer-aligned `changes/<slug>/` revisions).

- **Scenario: Atomic file writes and `git commit` inside `worktree` cannot touch base branch**
  - **WHEN** an agent inside `bwrap` atomically writes files via temp-file `rename`, runs `git mv`, and runs `git commit` in its `Spec` or `Code` worktree
  - **THEN** the commit succeeds on the task's dedicated branch, while `git checkout <baseBranch>` or writing `refs/heads/<baseBranch>` fails due to read-only base-branch ref mounts.
- **Scenario: Pre-sync mutation of living or Gate-1-locked `Spec` detected and blocked by `git diff`**
  - **WHEN** an agent modifies `CONSTITUTION.md`, `specs/foo/bar.md`, or post-Gate-1 `changes/<slug>/proposal.md` inside `Spec worktree` prior to Gate-2 acceptance
  - **THEN** the deterministic `git diff` guard blocks stage progression and restores locked `Spec` paths from `baseBranch` / the approved Gate-1 commit.

### Whole-Worktree Teardown on `[ Abandon & Close ]` (Preserving `Code worktree` Across Incremental Revisions)

Mid-execution requirement adjustments (`steer_subagent`) and Gate-2 `[ Request Changes ]` feedback MUST preserve the task's `Code worktree` and existing commits for incremental `Coder` updates rather than rolling back working code. Only when the requester or a `Maintainer` triggers **`[ Abandon & Close ]`** SHALL backend TypeScript cancel any active background `Subagent` / `Herdr` session and tear down the task's `Code worktree`, `Spec worktree`, and task branches cleanly while leaving primary repositories untouched.

- **Scenario: Abandoning an active task cleanly discards isolated worktrees without touching base branch**
  - **WHEN** `Coder` has committed 2 of 5 tasks in `Code worktree` and the requester confirms `[ Abandon & Close ]`
  - **THEN** the running `Subagent` and `Herdr` server are terminated, the task's worktrees and `specovo/*/<slug>` branches are removed cleanly, `state/<slug>.jsonc` transitions to `abandoned`, and zero partial commits remain on `baseBranch`.

### Lock-Free Parallel Execution, `Spec`-First Serialized Merge & Paired `git revert`

Tasks MUST run in parallel without a pre-coding module-queue scheduler and serialize strictly at final Gate-2 merge under a per-project mutex executed only after backend TypeScript verifies a `Maintainer`'s Feishu ID:
1. Pull the latest `Spec` `baseBranch` into `Spec worktree`, unlock `post_gate_2_sync`, and wake `Orchestrator` (`Bot`) to execute `workflow/spec-sync/SKILL.md`—semantically merging `changes/<slug>/` deltas and `## Global Updates` into living `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` without duplicate prose clutter, pausing for `Maintainer` arbitration if a concurrent change introduced a genuine business-rule contradiction, archiving `changes/<slug>/` to `changes/archive/` via `git mv` + commit, and verifying post-sync ledger completeness (`tasks.md` all `- [x]`, 1:1 non-retired capability files present, `changes/<slug>/` archived) in deterministic backend TypeScript.
2. Merge the latest `Code` `baseBranch` into `Code worktree`; if `Code` `baseBranch` advanced since branching or Git conflicts occur, invoke `Coder` + fresh `Reviewer` guided by the newly synced authoritative `spec/` and latest code until all tests and checks pass.
3. Advance both `Spec` and `Code` `baseBranch` refs via non-force merge commits in a single paired transaction, recording `specCommitSha` and `codeCommitSha` in `state/<slug>.jsonc` to support `Maintainer`-only one-click paired `git revert`.

- **Scenario: Concurrent task merges cleanly via `Spec`-first reconciliation**
  - **WHEN** Task A advances `baseBranch` while Task B is in flight, and a `Maintainer` approves Gate 2 on Task B
  - **THEN** SpecOvO acquires the project merge lock, syncs Task B's `changes/<slug>/` onto the latest `Spec` baseline (including Task A's spec), reconciles and re-verifies `Code worktree` against the newly synced `spec/` + Task A's code, and merges both base branches atomically with paired commit SHAs recorded.
- **Scenario: Paired one-click `git revert` aborts safely on subsequent conflict**
  - **WHEN** a verified `Maintainer` triggers one-click revert from `Project Control Base` on a merged task
  - **THEN** backend TypeScript runs non-force `git revert` on both `codeCommitSha` and `specCommitSha` if clean, or aborts both reverts untouched and alerts the `Maintainer` if later commits conflict.

# Dual Worktree Management, Nested `bwrap` Sandbox & Reversible Merge

## Purpose & Scope

Owns lifecycle management of each project's standalone `Spec Repo` and external `Target Code Repo` Git worktrees, the unified outer Linux `bwrap` (`bubblewrap`) `bash` sandbox wrapping all `pi-durable` agents while permitting nested native CLI sandboxes, deterministic backend `Maintainer`-gated stage write ceilings, pre-sync baseline `spec/` immutability checks, lock-free parallel development with `Spec`-first serialized base-branch merging, and `Maintainer`-only paired `git revert`.

## Concepts & State

- **Primary Checkout Invariant**: Both `projects/<id>/spec-repo/` and `project.repoPath` keep their primary working directories pinned read-only on their configured `baseBranch` (never assuming `main`).
- **Task Worktree & Artifact Layout**:
  - `Spec worktree`: `projects/<id>/worktrees/<slug>/spec` on branch `specovo/spec/<slug>`, provisioned at task intake.
  - `Code worktree`: `projects/<id>/worktrees/<slug>/code` on branch `specovo/code/<slug>`, provisioned strictly after Gate-1 `Maintainer` approval.
  - `Verification artifacts`: `projects/<id>/worktrees/<slug>/artifacts`, mounted writable during `post_gate_1` so `Coder`/`Reviewer` proof captures and screenshots survive `bwrap` teardown without polluting `Code worktree` or `Spec worktree`.
- **Sandbox Write Ceiling Stages**:
  1. `pre_gate_1` (`intake` / `plan_review`): `Spec worktree` writable (plus its `.git/objects`, `.git/worktrees/<wt>`, and `refs/heads/specovo/spec/<slug>`); `Target Code Repo` primary checkout read-only; all primary checkouts and `refs/heads/<baseBranch>` read-only.
  2. `post_gate_1` (`coding` / `verifying` / `outcome_review`): `Code worktree` writable (plus its `.git/objects`, `.git/worktrees/<wt>`, and `refs/heads/specovo/code/<slug>`), `Spec worktree` (`tasks.md` checkpoint updates only; baseline `spec/` immutable), and task `artifacts/` directory writable; no extra read-only sandbox layer is imposed on `Reviewer` runs inside the isolated `Code worktree`.
  3. `post_gate_2_sync` (`merging`): `Spec worktree` unlocked for `spec-sync` updates to `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `changes/archive/**`, followed by backend TypeScript paired non-force base-branch merge.

## Requirements & Scenarios

### Configured Base-Branch Pinning & Dual Worktree Isolation

The execution layer MUST read each repository's configured `baseBranch` from `project.jsonc` (never hardcoding `main`), keep primary checkouts clean and read-only on `baseBranch`, create an isolated `Spec worktree` + branch at thread intake (scanning sibling active `Spec` worktrees under `projects/<id>/worktrees/*/spec` to detect overlapping `Affected Capabilities`), and create an isolated `Code worktree` + branch only after backend TypeScript verifies a `Maintainer`'s Gate-1 approval.

- **Scenario: Non-`main` base branch worktree creation and sibling overlap scan**
  - **WHEN** `project.jsonc` configures `baseBranch: "develop"` and a second active thread plans changes touching `specs/auth/login.md` while sibling task `refactor-login` also targets `specs/auth/login.md`
  - **THEN** the new `Spec worktree` branches off `develop` without touching the primary checkout and returns an overlap notice referencing `refactor-login` for Gate-1 visibility without blocking parallel execution.
- **Scenario: Premature `Code worktree` provisioning blocked before Gate 1**
  - **WHEN** a task is still in `intake` or `plan_review` without a verified `Maintainer` Gate-1 approval record
  - **THEN** `Code worktree` provisioning and writable code mounts are refused by backend TypeScript regardless of prompt instructions.

### Unified Outer `bwrap` Sandbox Permitting Nested CLI Sandboxes

Every `pi-durable` agent (`Orchestrator` and `Subagent`) MUST execute shell commands through one unified `bash` tool wrapped in outer Linux `bwrap` configured with `--ro-bind / /`, `--bind /proc /proc` (preserving full `/proc` hierarchy without masking subpaths and without `unshare`-blocking `seccomp` filters), writable `/tmp` scratch tmpfs, and `--tmpfs` masks hiding `SPECOVO_HOME` internals, other projects, and sibling task worktrees—so `codex`, `claude`, and `agy` invoked directly in `bash` can start their own native `--sandbox` nested inside while remaining strictly bounded by the outer `bwrap` mount ceiling.

- **Scenario: Nested CLI sandbox succeeds inside outer `bwrap` ceiling**
  - **WHEN** a `post_gate_1` `Subagent` runs `claude` / `codex` / `agy` with its native sandbox flags inside the unified `bash` tool
  - **THEN** inner namespace creation succeeds without `mount_too_revealing` errors, writes inside the task's `Code worktree` succeed, and any write attempt to another project directory, `SPECOVO_HOME/config.jsonc`, or the primary `baseBranch` checkout fails with `EROFS` or `ENOENT`.

### Whole-Worktree Write Granularity & Pre-Sync Baseline `spec/` Guard

`bwrap` MUST mount writable access at whole-`worktree` directory granularity (avoiding fragile single-file bind mounts that break atomic temp-file `rename` and `git mv`), pairing each writable worktree with writable mounts for its repository `.git/objects`, `.git/worktrees/<wt-name>`, and dedicated `refs/heads/specovo/*/<slug>` directory while keeping primary checkouts, `.git/HEAD`, and `refs/heads/<baseBranch>` read-only. Prior to `post_gate_2_sync`, backend TypeScript MUST run a deterministic `git diff` guard rejecting and reverting any mutation to `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, or `spec/changes/archive/**`.

- **Scenario: Atomic file writes and `git commit` inside `worktree` cannot touch base branch**
  - **WHEN** an agent inside `bwrap` atomically writes files via temp-file `rename`, runs `git mv`, and runs `git commit` in its `Spec` or `Code` worktree
  - **THEN** the commit succeeds on the task's dedicated branch, while `git checkout <baseBranch>` or writing `refs/heads/<baseBranch>` fails due to read-only base-branch ref mounts.
- **Scenario: Pre-sync mutation of living `spec/` detected and blocked**
  - **WHEN** an agent modifies `spec/CONSTITUTION.md` or `spec/specs/foo/bar.md` inside `Spec worktree` prior to Gate-2 acceptance
  - **THEN** the deterministic `git diff` guard blocks stage progression and restores baseline `spec/` paths from `baseBranch`.

### Whole-Worktree Transactional Rollback on Interruption

When a user triggers `[ Pause & Revise Requirement ]`, changes requirements mid-build, or abandons a task, backend TypeScript MUST tear down and discard/reset the task's `Code worktree` and code branch as a single transactional unit while leaving the primary `Target Code Repo` untouched.

- **Scenario: Mid-coding requirement revision cleanly discards partial code**
  - **WHEN** `Coder` has committed 2 of 5 tasks in `Code worktree` and the requester pauses to revise requirements
  - **THEN** the running `Subagent` is cancelled, the `Code worktree` and `specovo/code/<slug>` branch are discarded cleanly as a whole, and zero partial commits remain on `baseBranch`.

### Lock-Free Parallel Execution, `Spec`-First Serialized Merge & Paired `git revert`

Tasks MUST run in parallel without a pre-coding module-queue scheduler and serialize strictly at final Gate-2 merge under a per-project mutex executed only after backend TypeScript verifies a `Maintainer`'s Feishu ID:
1. Pull the latest `Spec` `baseBranch` into `Spec worktree` and run `spec-sync` to merge `changes/<slug>/` deltas into the latest living `spec/` and move `changes/<slug>/` to `changes/archive/` (pausing for `Maintainer` arbitration only if a concurrent change introduced a contradictory rule).
2. Merge the latest `Code` `baseBranch` into `Code worktree`; if `Code` `baseBranch` advanced since branching or Git conflicts occur, invoke `Coder` + fresh `Reviewer` guided by the newly synced authoritative `spec/` and latest code until all tests and checks pass.
3. Advance both `Spec` and `Code` `baseBranch` refs via non-force merge commits in a single paired transaction, recording `specCommitSha` and `codeCommitSha` in `tasks/<slug>.jsonc` to support `Maintainer`-only one-click paired `git revert`.

- **Scenario: Concurrent task merges cleanly via `Spec`-first reconciliation**
  - **WHEN** Task A advances `baseBranch` while Task B is in flight, and a `Maintainer` approves Gate 2 on Task B
  - **THEN** SpecOvO acquires the project merge lock, syncs Task B's `changes/<slug>/` onto the latest `Spec` baseline (including Task A's spec), reconciles and re-verifies `Code worktree` against the newly synced `spec/` + Task A's code, and merges both base branches atomically with paired commit SHAs recorded.
- **Scenario: Paired one-click `git revert` aborts safely on subsequent conflict**
  - **WHEN** a verified `Maintainer` triggers one-click revert from `Project Control Base` on a merged task
  - **THEN** backend TypeScript runs non-force `git revert` on both `codeCommitSha` and `specCommitSha` if clean, or aborts both reverts untouched and alerts the `Maintainer` if later commits conflict.

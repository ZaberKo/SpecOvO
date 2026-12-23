# Delta: Flexible Per-Workflow `--base <ref>`, Project-Level `Orchestrator` Git Authority, Shared `MEMORY.md` Mounts & Single-Trunk `Spec Repo` Merging

## MODIFIED Requirements

### Dual Worktree Lifecycle Without Static Target `baseBranch`

`Spec Repo` (`projects/<project>/spec/`) MUST remain a single-trunk `main` Git repository pinned cleanly on `main` (1:1 mirrored to Feishu Cloud Docs) with zero static `baseBranch` field in `project.jsonc`. `Target Code Repo` primary checkouts MUST NOT be forced to stay pinned on a static configured `baseBranch`:
- **`Spec worktree`**: Branches `specovo/spec/<slug>` off `Spec Repo` `main`.
- **`Code worktree`**: Upon verified `Maintainer` Gate-1 approval, provisions `specovo/code/<slug>` under `projects/<project>/worktrees/<slug>/code` starting from the workflow's recorded `codeBaseRef` (branch, tag, or commit SHA supplied via `specovo-bot start <workflow-slug> [--base <ref>]`, or dynamically resolved from `Target Code Repo` `HEAD` when omitted), recording `codeBaseRef`, `codeBaseSha`, and optional `codeTargetBranch` (when the base ref names a local branch) in `state/<slug>.jsonc`.

- **Scenario: Workflow started with `--base <ref>` branches from a non-default branch or commit SHA**
  - **WHEN** a project's primary checkout is on `main`, a workflow is started with `--base dev` (or `--base <commit-sha>`), and a `Maintainer` approves Gate 1
  - **THEN** `DualWorktreeManager` provisions `specovo/code/<slug>` directly from `dev` (or `<commit-sha>`) without erroring on primary-checkout branch mismatch and records `codeBaseRef`, `codeBaseSha`, and `codeTargetBranch` (`"dev"` for branch, omitted for detached commit/tag).

### Outer Linux `bwrap` Sandbox with Role-Scoped `MEMORY.md` & Project-Level `Orchestrator` Git Access

Outer Linux `bwrap` MUST keep `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `projects/<project>/config.jsonc`, `projects/<project>/project.jsonc`, `projects/<project>/state/`, `durable/`, sibling projects, and `Spec Repo` primary checkout strictly masked or read-only across all agents, while granting role-appropriate project access:
- **`Orchestrator` on `Maintainer` (or pre-init `Global Admin`) turns (`projectWriteAuthorized: true`)**: Mounts `projects/<project>/MEMORY.md` writable (`--bind`) and `Target Code Repo` writable (`--bind`) so `Orchestrator` can maintain shared project memory and perform normal repository-level Git operations (`git fetch`, `git checkout -b`, branch switching, push) directly, while keeping `Spec Repo` primary checkout read-only (`--ro-bind`).
- **`Orchestrator` on `Member` turns (`projectWriteAuthorized: false`)**: Mounts `projects/<project>/MEMORY.md` and `Target Code Repo` strictly read-only (`--ro-bind`).
- **`Subagent`, `Coder`, and `Reviewer` (`subagent_internal` / `subagent_cli`)**: Keep `Target Code Repo` primary checkout strictly read-only (`--ro-bind`), keep `MEMORY.md` masked inside `SPECOVO_HOME`, and confine writes strictly to their per-workflow worktrees and `.git/worktrees/<wt>` + dedicated `specovo/code/<slug>` ref.

- **Scenario: Maintainer `Orchestrator` updates shared `MEMORY.md` and switches branches while `Member` and `Subagent` remain read-only**
  - **WHEN** `BwrapSandbox` constructs mounts for `Orchestrator` (`projectWriteAuthorized: true`) vs `Orchestrator` (`projectWriteAuthorized: false`) vs `Subagent`
  - **THEN** only `Maintainer`-authorized `Orchestrator` gets writable `--bind` mounts on `MEMORY.md` and `Target Code Repo` (while `.env`/`config.jsonc`/`project.jsonc`/`state/` remain masked), `Member` `Orchestrator` gets `--ro-bind`, and `Subagent` sees `Target Code Repo` read-only and `MEMORY.md` masked.

### Lock-Free Parallel Execution, `Spec`-First Serialized Merge & Paired `git revert`

Workflows MUST run in parallel without a pre-coding module-queue scheduler and serialize strictly at final Gate-2 merge under a per-project mutex executed only after backend TypeScript verifies a `Maintainer`'s Feishu ID:
1. Pull latest `Spec Repo` `main` into `Spec worktree`, unlock `post_gate_2_sync`, and wake `Orchestrator` (`Bot`) to execute `workflow/spec-sync/SKILL.md`—semantically merging `changes/<slug>/` deltas and `## Global Updates` into living `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` without duplicate prose clutter, pausing for `Maintainer` arbitration on genuine contradictions, archiving `changes/<slug>/` to `changes/archive/` via `git mv` + commit, and verifying post-sync ledger completeness in deterministic backend TypeScript.
2. When `Code worktree` exists and `codeTargetBranch` is set, merge the latest `refs/heads/<codeTargetBranch>` into `Code worktree`; if `codeTargetBranch` advanced since branching or Git conflicts occur, invoke `Coder` + fresh `Reviewer` guided by the newly synced authoritative `spec/` and latest code until all tests and checks pass.
3. Advance `Spec Repo` `main` via non-force `--no-ff` merge commit and advance `Target Code Repo` `codeTargetBranch` via non-force `--no-ff` merge commit in a single paired transaction — merging directly when the primary checkout is on `codeTargetBranch` (and tracked-clean) or through a temporary merge worktree when the primary checkout is on another branch — recording `specCommitSha` and `codeCommitSha` in `state/<slug>.jsonc`. When a workflow started from a detached commit/tag (`codeTargetBranch` omitted), record the verified `specovo/code/<slug>` tip as `codeCommitSha` and preserve the `specovo/code/<slug>` branch on worktree teardown.
4. `Maintainer`-only 2-step paired `git revert` from the **Project Workflows Dashboard Card** MUST revert `specCommitSha` on `Spec Repo` `main` and `codeCommitSha` on `codeTargetBranch` (using a temporary revert worktree when primary checkout is on another branch), aborting BOTH repos untouched on conflict.

- **Scenario: Gate-2 merge advances `dev` cleanly via temporary merge worktree while primary checkout stays on `main`**
  - **WHEN** `Target Code Repo` primary checkout is on `main`, a workflow targeting `codeTargetBranch = "dev"` passes Gate 2
  - **THEN** `SpecFirstMerger` merges `specovo/spec/<slug>` into `Spec Repo` `main` and `specovo/code/<slug>` into `Target Code Repo` `dev` via a temporary merge worktree without switching primary checkout away from `main`, cleans up the temporary worktree, and records paired `specCommitSha` and `codeCommitSha`.
- **Scenario: Paired `git revert` from Project Workflows Dashboard Card aborts safely on subsequent conflict**
  - **WHEN** a verified `Maintainer` triggers and confirms `[ Revert ]` in the `History` tab of the Project Workflows Dashboard Card on a merged workflow
  - **THEN** backend TypeScript runs non-force `git revert` on both `codeCommitSha` (on its recorded `codeTargetBranch`) and `specCommitSha` (on `Spec Repo` `main`) if clean, or aborts both reverts untouched and alerts the `Maintainer` if later commits conflict.

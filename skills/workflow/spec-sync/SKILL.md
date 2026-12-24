---
name: spec-sync
description: >-
  Reconcile upstream target-branch advances inside the workflow worktree,
  semantically merge spec/changes/<workflow-slug>/ into living spec/, archive via
  git mv, deliver commits onto the target branch(es), and close out via
  specovo-bot finish.
---

# Spec Sync & Delivery (`Sync` Phase)

Execute final Spec synchronization, Git merge/delivery, and workflow closeout once Outcome Acceptance (or zero-code Plan Review) is confirmed. **Never call `specovo-bot finish` while any merge conflict or delivery question still needs user confirmation.**

## Process

### 1. Enter `Sync` Stage & Reconcile Target Branch Inside `<worktree>`

1. Run `specovo-bot stage sync` (if not already in `Sync`) and determine `<target-branch>` (defaulting to the source branch `<worktree>` forked from in `specovo-bot status`, unless the user or `MEMORY.md` specified custom target branch(es) or a PR workflow).
2. If `<target-branch>` in `<repoPath>` has advanced since `<worktree>` branched, merge `<target-branch>` into `<worktree>` first (`git -C <worktree> merge --no-edit <target-branch>`):
   - **Ambiguous / product-impacting conflict**: Pause without finalizing and confirm the resolution options in-thread first.
   - **Mechanical conflict**: Resolve cleanly inside `<worktree>` (delegating non-trivial code resolution + verification to a `Subagent` if needed while keeping `Orchestrator` in charge of `spec/`) and verify tests/typecheck pass.
3. Verify pre-sync invariants: 1:1 `Affected Capabilities` <-> `spec/changes/<workflow-slug>/specs/**` parity, and all `tasks.md` items marked `- [x]` (when `tasks.md` exists).

### 2. Semantic In-Place Merge into `<worktree>/spec/` & Archive (`git mv`)

1. Check living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` for any newly merged business-rule contradiction (pausing to ask in-thread if one exists).
2. Merge accepted deltas so `<worktree>/spec/` reads as a clean, present-tense blueprint (zero delta labels or changelog prose):
   - **`spec/specs/<domain>/<capability>.md`**: Apply `ADDED`, `MODIFIED` (honoring `Replaces:`), and `REMOVED` (`git rm` for retired capability files — never `rm`).
   - **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**: Apply `## Global Updates` in-place (replacing `(Pending foundational setup)`) and keep `## 3. Capability Map` 1:1 with `spec/specs/**`.
3. Move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` (`<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... on collision) via **`git mv`**, confirm checks pass, and commit inside `<worktree>`:
   `sync(<workflow-slug>): merge spec deltas and archive change`.

### 3. Deliver to Target Branch(es) & Close Out (`specovo-bot finish`)

1. Land `specovo/<workflow-slug>` onto the requested target branch(es) in `<repoPath>` (using `flock <repoPath>/.git/specovo-merge.lock` when updating local refs in `<repoPath>`):
   - **Local branch merge (default `--no-ff`)**: Merge directly if `<repoPath>` is cleanly checked out on `<target-branch>`, or via a disposable temporary worktree on `<target-branch>` if `<repoPath>` is on another branch.
   - **Custom delivery (`MEMORY.md` or user request)**: Honor multi-branch merges, squash/rebase, `git push`, or PR branch workflows as requested.
2. Close out the workflow (auto-detects `<target-branch>` and landed commit SHA; pass `--branch` only if delivered to a different branch than `start --base`):
   ```bash
   specovo-bot finish [--branch <target-branch>]
   ```

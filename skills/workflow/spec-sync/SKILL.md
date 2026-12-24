---
name: spec-sync
description: >-
  Executed by Orchestrator after Outcome Acceptance (via `[System Approval Verified]`
  or direct user confirmation in-thread, or after Plan confirmation on a zero-code
  baseline/spec change): reconcile concurrent target-branch advances inside the
  workflow worktree, semantically merge spec/changes/<workflow-slug>/ into
  spec/OVERVIEW.md, spec/CONSTITUTION.md, and spec/specs/**, archive via git mv,
  merge/deliver the worktree branch onto the requested target branch(es) (pausing for
  user confirmation if conflicts require a decision), and finalize via specovo-bot finish.
---

# Spec Sync & Target-Branch Merge (SpecOvO `Orchestrator`)

Own final Spec synchronization **and** Git merge/delivery once Outcome Acceptance is confirmed (either via `[System Approval Verified]` or direct user confirmation in-thread — including when the user specifies an alternate or additional merge target branch in chat), then explicitly close out the workflow via `specovo-bot finish`. **Never call `specovo-bot finish` while any merge conflict or delivery question still needs user confirmation, and never emit magic JSON sentinel blocks in chat replies.**

## Process

### 1. Reconcile Upstream Target Branch Inside `<worktree>` First

1. Determine the workflow's target branch (`<target-branch>`): by default, merge back onto the **source branch this worktree was forked from** (`targetBranch` shown in `specovo-bot status`, e.g. `dev`), unless the user or `MEMORY.md` explicitly requested a different target branch or PR workflow.
2. Check whether `<target-branch>` in the main repository (`<repoPath>`) has advanced with newer commits from other threads since `<worktree>` branched (`git merge-base HEAD <target-branch>` vs `git rev-parse <target-branch>`):
   - If `<target-branch>` has advanced, merge `<target-branch>` into `<worktree>` **first** (`git -C <worktree> merge --no-edit <target-branch>`).
   - If code or `spec/` conflicts occur:
     - **Ambiguous / product-impacting conflict**: Abort or pause before finalizing, explain the conflict concisely in-thread (`1.` / `2.` options + `>` recommendation), and **stop here without calling `specovo-bot finish`** until the user confirms in-thread!
     - **Clear mechanical conflict**: Resolve cleanly inside `<worktree>` (delegating non-trivial code conflict resolution + fresh-tab `Reviewer` verification via `subagent_spawn` / `send_message` if needed while keeping `Orchestrator` in charge of `spec/`) and run the project's test/typecheck suite to verify everything passes.
3. Confirm pre-sync invariants inside `<worktree>`:
   - `proposal.md` `Affected Capabilities` matches `spec/changes/<workflow-slug>/specs/**` 1:1.
   - **Code-bearing change (`tasks.md` exists)**: `>= 1` `- [x]` items and **zero** `- [ ]` items.
   - **Zero-code spec-only change (`tasks.md` omitted)**: `proposal.md` contains `## Global Updates` and/or `specs/**` deltas.

### 2. Semantic In-Place Merge into `<worktree>/spec/` & Archive (`git mv`)

1. Compare `spec/changes/<workflow-slug>/` semantically against living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**`. If a concurrently merged change introduced a genuine business-rule contradiction requiring a human decision, **pause without archiving or calling `specovo-bot finish`**, ask the user concisely in-thread, and resume once answered.
2. Merge all accepted deltas in American English by default (or the `spec/` language explicitly established in `spec/CONSTITUTION.md` / `MEMORY.md`) so `<worktree>/spec/` stands as a self-contained, present-tense blueprint:
   - **`spec/specs/<domain>/<capability>.md`** (skip when `Affected Capabilities: None`): write clean present-tense specs without delta labels; apply `ADDED`, `MODIFIED` (replacing superseded prose in-place and honoring `Replaces:`), and `REMOVED` rules (`git rm` for retired capabilities — never bare `rm`), leaving zero changelog prose.
   - **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**: create or merge `## Global Updates` in-place (replacing `(Pending foundational setup)` placeholders) and keep `## 3. Capability Map` in `spec/OVERVIEW.md` 1:1 with `spec/specs/**`.
3. Compute `<target-name>` (`<workflow-slug>` if prefixed with `YYYY-MM-DD-`, else `<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... on collision), move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` via **`git mv`** (never `rm`), confirm tests/checks are green if code merged in Step 1, and commit inside `<worktree>`:
   `sync(<workflow-slug>): merge spec deltas and archive change`.

### 3. Merge Back to `<target-branch>` in Main Repository & Run `specovo-bot finish`

1. Land the verified `<worktree>` branch (`specovo/<workflow-slug>`) onto `<target-branch>` in `<repoPath>` (serializing main-repo Git ref updates with `flock <repoPath>/.git/specovo-merge.lock` so concurrent threads never hit `.git/index.lock`):
   - **Default (`--no-ff` merge onto `<target-branch>`)**:
     - If `<repoPath>` is currently checked out on `<target-branch>` with a clean working tree, run `git -C <repoPath> merge --no-ff specovo/<workflow-slug> -m "Merge workflow <workflow-slug>"`.
     - If `<repoPath>` is checked out on a *different* branch (or has unrelated local state), do **not** disturb `<repoPath>`'s checked-out branch — merge via a disposable temporary worktree on `<target-branch>` (cleaning up the temporary worktree right after) so `<target-branch>` advances cleanly!
   - **Custom Team Delivery (`MEMORY.md` or User Instruction)**: If the user or `MEMORY.md` explicitly requested `git push`, squash/rebase, or pushing a branch + opening a PR, execute that convention and verify it succeeded (if any credential/network/conflict issue arises, report it clearly in-thread before closing the workflow).
2. Finalize the workflow (SpecOvO automatically detects the target branch and landed commit SHA from Git; pass `--branch <target-branch>` only if you merged onto a different branch than `start --base`):
   ```bash
   specovo-bot finish
   ```
   *(This syncs Cloud Docs, locks any unclicked Approval Card, removes `worktrees/<workflow-slug>`, unpins and updates the Workflow Card to `Merged`, refreshes the `Project Board`, broadcasts the main-chat `Merged` card, and detaches the workflow so this thread stays ready for follow-up conversation or additional Git branch merges.)*
3. Reply concisely in 2 to 3 lines confirming the synced `spec/` paths and `<target-branch>` delivery.

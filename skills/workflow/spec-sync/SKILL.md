---
name: spec-sync
description: >-
  Reconcile upstream target-branch advances inside the workflow worktree,
  semantically merge spec/changes/<workflow-slug>/ into living spec/, archive via
  git mv, deliver commits onto the target branch(es) or PR branch, and close out
  via specovo-bot finish when merged.
---

# Spec Sync & Delivery (`Sync` Phase)

Execute final Spec synchronization, Git delivery, and workflow closeout once Outcome Acceptance (or zero-code Plan Review) is confirmed. **Never call `specovo-bot finish` while any merge conflict or delivery question awaits resolution (or while an unmerged PR remains open, unless `MEMORY.md` or the user specifies closing out upon PR creation).**

## Process

### 1. Enter `Sync` Stage & Reconcile Target Branch Inside `<worktree>`

1. Run `specovo-bot stage sync [--note "<concise localized sync status>"]` (if not already in `Sync`) and determine `<target-branch>` (defaulting to the source branch `<worktree>` forked from in `specovo-bot status`, unless the user or `MEMORY.md` specifies custom target branch(es) or a PR workflow).
2. When remote push/PR delivery is active, run `git -C <worktree> fetch origin <target-branch>` first so remote advances are visible. If `<target-branch>` (or fetched `origin/<target-branch>`) has advanced since `<worktree>` branched, reconcile inside `<worktree>` against that latest target ref (`git -C <worktree> merge --no-edit <target-or-origin-ref>` or `rebase` matching `MEMORY.md`, user instructions, and the repository's observable `git log` / `git config` history convention):
   - **Ambiguous / product-impacting conflict**: Pause before archiving and confirm resolution options in-thread.
   - **Mechanical conflict**: Resolve cleanly inside `<worktree>` (delegating non-trivial code resolution + test verification to a `Subagent` if helpful while keeping `Orchestrator` in charge of `spec/`) and verify project checks pass.
3. Verify pre-sync invariants: sweep any leftover root `spec/grill.md` from fast-track flows into `spec/changes/<workflow-slug>/grill.md`, confirm 1:1 `Affected Capabilities` <-> `spec/changes/<workflow-slug>/specs/**` parity, and confirm all `tasks.md` items are `- [x]` (when `tasks.md` exists).

### 2. Semantic In-Place Merge into `<worktree>/spec/` & Archive (`git mv`)

1. Check living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` for any newly landed business-rule contradiction (pausing in-thread if one exists).
2. Merge accepted deltas so `<worktree>/spec/` reads as a clean, present-tense blueprint (zero delta headings or changelog prose):
   - **`spec/specs/<domain>/<capability>.md`**: Apply `ADDED`, `MODIFIED` (honoring `Replaces:`), and `REMOVED` (`git rm` for retired capability files — never raw `rm`).
   - **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**: Apply `## Global Updates` in-place (replacing `(Pending foundational setup)`) and keep `OVERVIEW.md`'s capability map (e.g. `## 3. Capability Map`) 1:1 with `spec/specs/**`.
3. Move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` (`<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... on collision) via **`git mv`**, confirm checks pass, and commit inside `<worktree>`:
   `sync(<workflow-slug>): merge spec deltas and archive change`.

### 3. Deliver & Close Out (`specovo-bot finish`)

1. **Local Branch Merge (with optional `git push` per `MEMORY.md` / user request)**:
   - Acquire `flock <repoPath>/.git/specovo-merge.lock` when updating local refs in `<repoPath>`:
     - If `<repoPath>` is checked out on `<target-branch>` with a clean working tree, merge matching `MEMORY.md`, user instructions, and the repository's history convention (e.g. `--no-ff`, fast-forward on linear-history repos, or `--squash`; if `<repoPath>` has dirty uncommitted edits on `<target-branch>`, pause and ask before touching them).
     - If `<repoPath>` is checked out on a different branch, use a disposable worktree under `"$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"` (`artifacts/tmp/merge-<workflow-slug>`, persisting across `bwrap` `bash` calls unlike ephemeral `/tmp`) on `<target-branch>` to merge, then clean it up via `git -C <repoPath> worktree remove --force "$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"`.
   - Once `<target-branch>` is merged in `<repoPath>` (and pushed if requested), run:
     ```bash
     specovo-bot finish [--branch <target-branch>]
     ```
2. **PR-Branch Delivery (When `<target-branch>` Is Not Merged Locally Yet)**:
   - Push the synced feature/PR branch (and open or update the PR if tooling is configured), report the branch/PR in-thread, and **hold off on `specovo-bot finish`** until the PR lands onto `<target-branch>` (unless `MEMORY.md` or the user specifies closing out upon PR creation).

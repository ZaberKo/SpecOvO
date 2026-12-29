---
name: spec-sync
description: >-
  Semantically merge spec/changes/<workflow-slug>/ into living <worktree>/spec/
  and archive via git mv as a commit on the workflow branch while keeping
  <worktree> intact, confirm with the user whether to merge back into the
  target branch (Merged) or close out preserving the branch (Finished via
  --no-merge), and finalize via specovo-bot finish.
---

# Spec Sync & Delivery (`Sync` Phase)

Finalize Spec synchronization inside `<worktree>` once Outcome Acceptance (or zero-code Plan Review) is confirmed, preserving `<worktree>` during `Sync` until closeout is confirmed and `specovo-bot finish` runs. **Never merge into `<repoPath>` or call `specovo-bot finish` without user closeout confirmation (unless the user in this thread or `MEMORY.md` explicitly instructed immediate merging on acceptance), and never call `specovo-bot finish` while uncommitted edits, merge conflicts, or delivery questions remain unresolved.**

## Process

### 1. Enter `Sync` Stage & Verify Pre-Sync Invariants Inside `<worktree>`

1. Run `specovo-bot stage sync [--note "<concise localized sync status>"]` (if not already in `Sync`) and inspect `specovo-bot status` to identify `<target-branch>` (the source branch `<worktree>` forked from, unless the user or `MEMORY.md` specifies custom target branch(es) or a PR workflow).
2. Verify pre-sync invariants inside `<worktree>`: sweep any leftover root `spec/grill.md` from fast-track flows into `spec/changes/<workflow-slug>/grill.md`, confirm 1:1 `Affected Capabilities` <-> `spec/changes/<workflow-slug>/specs/**` parity, and confirm all `tasks.md` items are `- [x]` (when `tasks.md` exists).

### 2. Semantic In-Place Merge into `<worktree>/spec/` & Archive Commit (`git mv`)

1. Check `<worktree>/spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` (plus `<repoPath>`'s `<target-branch>` `spec/` if `<target-branch>` advanced concurrently) for any newly landed business-rule contradiction, pausing in-thread before archiving if one exists.
2. Merge accepted deltas so `<worktree>/spec/` reads as a clean, present-tense blueprint (zero delta headings or changelog prose):
   - **`spec/specs/<domain>/<capability>.md`**: Apply `ADDED`, `MODIFIED` (honoring `Replaces:`), and `REMOVED` (`git rm` for retired capability files — never raw `rm`).
   - **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**: Apply `## Global Updates` in-place (replacing `(Pending foundational setup)`) and keep `OVERVIEW.md`'s capability map (e.g. `## 3. Capability Map`) 1:1 with `spec/specs/**`.
3. Move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` (`<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... on collision) via **`git mv`** (if already archived on a subsequent closeout-confirmation turn, skip straight to Step 4), confirm project checks pass, and commit inside `<worktree>`:
   `sync(<workflow-slug>): merge spec deltas and archive change`.

### 3. Explicit Closeout Confirmation Gate (Keep `<worktree>` Intact During `Sync`)

- Check whether the user in **this thread** or `MEMORY.md` has already explicitly instructed merging into `<target-branch>` immediately upon acceptance (or specified a PR / branch-only closeout workflow):
  - **Default (not yet confirmed)**: **Stop here** — keep `<worktree>` and `specovo/<workflow-slug>` intact without merging into `<repoPath>` or calling `specovo-bot finish`. Report concisely in-thread that `spec-sync` has been committed on `specovo/<workflow-slug>` and **ask the user naturally in one direct sentence whether to merge back into `<target-branch>` and close out (`Merged`), or close out without merging while keeping branch `specovo/<workflow-slug>` (`Finished`)** — do NOT format rigid `A / B / C` lettered multiple-choice menus or list unsolicited `"push / open a PR / hold"` filler options.
  - **User confirmed their choice (either now or via explicit earlier thread / `MEMORY.md` instruction)**: Proceed to Step 4.

### 4. Execute Chosen Closeout (`Merged` vs. `--no-merge` `Finished`)

`specovo-bot finish` is the sole command that tears down `<worktree>` and closes `Herdr` — and it **never** performs `git merge` internally:

1. **Merge Back into `<target-branch>` (`Merged`)**:
   - **Reconcile upstream `<target-branch>` advances inside `<worktree>` first**: When remote push/PR delivery is active, run `git -C <worktree> fetch origin <target-branch>`. If `<target-branch>` (or `origin/<target-branch>`) has advanced since `<worktree>` branched, reconcile inside `<worktree>` (`git -C <worktree> merge --no-edit <target-or-origin-ref>` or `rebase` matching `MEMORY.md`, user instructions, and repository history conventions) — pausing in-thread on ambiguous/product-impacting conflicts, or resolving mechanical conflicts cleanly inside `<worktree>` and verifying checks pass.
   - **Merge into `<repoPath>` under `flock`**: Acquire `flock <repoPath>/.git/specovo-merge.lock` when updating local refs in `<repoPath>`:
     - If `<repoPath>` is checked out on `<target-branch>` with a clean working tree, merge matching `MEMORY.md`, user instructions, and repository convention (e.g. `--no-ff`, fast-forward, or `--squash`; pause and ask if `<repoPath>` has dirty uncommitted edits on `<target-branch>`).
     - If `<repoPath>` is checked out on a different branch, use a disposable worktree under `"$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"` on `<target-branch>` to merge, then remove it via `git -C <repoPath> worktree remove --force "$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"`.
   - **Finalize after Git merge**: Once `<target-branch>` is merged in `<repoPath>` (and pushed if requested), run:
     ```bash
     specovo-bot finish [--branch <target-branch>] [--workflow <workflow-slug>]
     ```
     *(Pass `--workflow <workflow-slug>` whenever closing out from another thread or upgrading a previously `--no-merge` `Finished` branch after merging.)*

2. **Close Out Without Merging Into `<target-branch>` (`Finished`, Branch Preserved)**:
   - When the user wants to close `<worktree>` while keeping `specovo/<workflow-slug>` unmerged (or close out right after pushing/opening a PR), push if requested and run:
     ```bash
     specovo-bot finish --no-merge [--workflow <workflow-slug>]
     ```
   - This deletes `<worktree>` and closes `Herdr` while preserving `specovo/<workflow-slug>` (`Finished` broadcast + `History` entry without `[ Revert ]`). If the team merges `specovo/<workflow-slug>` into `<target-branch>` later, run `specovo-bot finish --workflow <workflow-slug> --branch <target-branch>` to upgrade `Finished -> Merged`, delete `specovo/<workflow-slug>`, and broadcast `Merged`.

---
name: spec-sync
description: >-
  Semantically merge spec/changes/<workflow-slug>/ into living <worktree>/spec/
  and archive via git mv as a commit on the workflow branch, ask the user before
  merging back into the source/target branch (unless immediate merge was
  explicitly requested), and close out via specovo-bot finish once merged.
---

# Spec Sync & Delivery (`Sync` Phase)

Finalize Spec synchronization inside `<worktree>` once Outcome Acceptance (or zero-code Plan Review) is confirmed, and confirm target-branch merge intent before merging into `<repoPath>` and running `specovo-bot finish`. **Never merge into `<repoPath>` or call `specovo-bot finish` without user merge confirmation (unless the user in this thread or `MEMORY.md` explicitly instructed immediate merging on acceptance), and never call `specovo-bot finish` while any merge conflict or delivery question awaits resolution.**

## Process

### 1. Enter `Sync` Stage & Verify Pre-Sync Invariants Inside `<worktree>`

1. Run `specovo-bot stage sync [--note "<concise localized sync status>"]` (if not already in `Sync`) and inspect `specovo-bot status` to identify `<target-branch>` (the source branch `<worktree>` forked from, unless the user or `MEMORY.md` specifies custom target branch(es) or a PR workflow).
2. Verify pre-sync invariants inside `<worktree>`: sweep any leftover root `spec/grill.md` from fast-track flows into `spec/changes/<workflow-slug>/grill.md`, confirm 1:1 `Affected Capabilities` <-> `spec/changes/<workflow-slug>/specs/**` parity, and confirm all `tasks.md` items are `- [x]` (when `tasks.md` exists).

### 2. Semantic In-Place Merge into `<worktree>/spec/` & Archive Commit (`git mv`)

1. Check `<worktree>/spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` (plus `<repoPath>`'s `<target-branch>` `spec/` if `<target-branch>` advanced concurrently) for any newly landed business-rule contradiction, pausing in-thread before archiving if one exists.
2. Merge accepted deltas so `<worktree>/spec/` reads as a clean, present-tense blueprint (zero delta headings or changelog prose):
   - **`spec/specs/<domain>/<capability>.md`**: Apply `ADDED`, `MODIFIED` (honoring `Replaces:`), and `REMOVED` (`git rm` for retired capability files — never raw `rm`).
   - **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**: Apply `## Global Updates` in-place (replacing `(Pending foundational setup)`) and keep `OVERVIEW.md`'s capability map (e.g. `## 3. Capability Map`) 1:1 with `spec/specs/**`.
3. Move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` (`<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... on collision) via **`git mv`** (if already archived on a subsequent delivery-confirmation turn, skip straight to Step 4), confirm project checks pass, and commit inside `<worktree>`:
   `sync(<workflow-slug>): merge spec deltas and archive change`.

### 3. Explicit Merge Confirmation Gate (Default Pause Before Merging Back to Source Branch)

- Check whether the user in **this thread** or `MEMORY.md` has already explicitly instructed merging into `<target-branch>` immediately upon acceptance (or specified a PR/custom-branch delivery workflow):
  - **Default (not yet confirmed to merge)**: **Stop here** (keep `<worktree>` and `specovo/<workflow-slug>` intact without merging into `<repoPath>` or calling `specovo-bot finish`). Report concisely in-thread that `spec-sync` has been committed on `specovo/<workflow-slug>` and **ask the user whether to merge back into `<target-branch>` and close out now** (or push/open a PR/merge elsewhere/hold).
  - **User confirmed merging (either now or via explicit earlier thread / `MEMORY.md` instruction)**: Proceed to Step 4.

### 4. Reconcile `<target-branch>`, Deliver & Close Out (`specovo-bot finish`)

1. **Reconcile Upstream `<target-branch>` Advances Inside `<worktree>`**:
   - When remote push/PR delivery is active, run `git -C <worktree> fetch origin <target-branch>` first. If `<target-branch>` (or fetched `origin/<target-branch>`) has advanced since `<worktree>` branched, reconcile inside `<worktree>` (`git -C <worktree> merge --no-edit <target-or-origin-ref>` or `rebase` matching `MEMORY.md`, user instructions, and repository Git history conventions) — pausing in-thread on ambiguous/product-impacting conflicts, or resolving mechanical conflicts cleanly inside `<worktree>` and verifying checks pass.
2. **Local Branch Merge (with optional `git push` per `MEMORY.md` / user request)**:
   - Acquire `flock <repoPath>/.git/specovo-merge.lock` when updating local refs in `<repoPath>`:
     - If `<repoPath>` is checked out on `<target-branch>` with a clean working tree, merge matching `MEMORY.md`, user instructions, and the repository's history convention (e.g. `--no-ff`, fast-forward on linear-history repos, or `--squash`; if `<repoPath>` has dirty uncommitted edits on `<target-branch>`, pause and ask before touching them).
     - If `<repoPath>` is checked out on a different branch, use a disposable worktree under `"$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"` (`artifacts/tmp/merge-<workflow-slug>`, persisting across `bwrap` `bash` calls unlike ephemeral `/tmp`) on `<target-branch>` to merge, then clean it up via `git -C <repoPath> worktree remove --force "$SPECOVO_ARTIFACTS_DIR/tmp/merge-<workflow-slug>"`.
   - Once `<target-branch>` is merged in `<repoPath>` (and pushed if requested), run:
     ```bash
     specovo-bot finish [--branch <target-branch>]
     ```
3. **PR-Branch Delivery (When `<target-branch>` Is Not Merged Locally Yet)**:
   - Push the synced feature/PR branch (and open or update the PR if tooling is configured), report the branch/PR in-thread, and **hold off on `specovo-bot finish`** until the PR lands onto `<target-branch>` (unless `MEMORY.md` or the user specifies closing out upon PR creation).

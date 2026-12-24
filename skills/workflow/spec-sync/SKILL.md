---
name: spec-sync
description: >-
  Executed by Orchestrator after verified Maintainer Outcome Acceptance (or Plan
  Approval on a zero-code baseline/spec change): merge latest target branch into
  the single workflow worktree, check for concurrent spec contradictions,
  semantically merge spec/changes/<workflow-slug>/ into spec/OVERVIEW.md,
  spec/CONSTITUTION.md, and spec/specs/**, archive via git mv, and deliver to
  the target branch.
---

# Spec Sync (SpecOvO `Orchestrator`)

Finalize an accepted change inside the single workflow worktree (`projects/<project>/worktrees/<workflow-slug>/`) once woken by `[System Approval Verified]` (`phase: "acceptance"`, or `phase: "plan"` when `tasks.md` was omitted for a zero-code spec/baseline change). Semantically merge `spec/changes/<workflow-slug>/` deltas into `<worktree>/spec/`, archive the change via `git mv`, and complete clean single-repository target-branch delivery. **Never emit magic JSON sentinel blocks in chat replies.**

## Process

### 1. Reconcile Target Branch & Verify Pre-Sync Invariants

1. Inside `<worktree>`, inspect `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present), affected `spec/specs/<domain>/<capability>.md` files, and `spec/changes/<workflow-slug>/{proposal.md, specs/**, tasks.md}` (and pull/merge any concurrent commits from the workflow's `codeTargetBranch` if it advanced while this workflow was running).
2. Confirm readiness:
   - `proposal.md` `Affected Capabilities` matches `spec/changes/<workflow-slug>/specs/**` 1:1.
   - **Code-bearing change (`tasks.md` exists)**: `>= 1` `- [x]` items and **zero** `- [ ]` items.
   - **Zero-code spec-only change (`tasks.md` omitted)**: `proposal.md` contains `## Global Updates` and/or `specs/**` deltas.
3. Compute archive path `spec/changes/archive/<target-name>` (`<workflow-slug>` if already prefixed with `YYYY-MM-DD-`, otherwise `<YYYY-MM-DD>-<workflow-slug>`, appending `-2`, `-3`, ... if that directory already exists).

### 2. Semantic Contradiction Check Against Concurrent Changes

1. Compare `spec/changes/<workflow-slug>/` semantically against current living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**`.
2. Reconcile additive or orthogonal concurrent edits seamlessly. If a concurrently merged change introduced a genuine business-rule contradiction that cannot be merged without a product decision, **pause without archiving**, present the two conflicting clauses concisely in-thread (`### <Conflict Topic>` + `1.` / `2.` options + `>` recommendation), and wait for human resolution.

### 3. Semantic In-Place Merge into `spec/specs/**`, `spec/OVERVIEW.md` & `spec/CONSTITUTION.md`

Merge all accepted deltas in American English by default (or the `spec/` language explicitly established in `spec/CONSTITUTION.md` / `MEMORY.md`) so `<worktree>/spec/` stands as a self-contained, present-tense blueprint:

1. **`spec/specs/<domain>/<capability>.md`** (skip when `Affected Capabilities: None`):
   - **New capability**: Write clean present-tense specification without delta labels.
   - **Modified capability**: Update overview sections and apply `ADDED`, `MODIFIED` (replacing superseded prose in-place without duplicate paragraph clutter and honoring `Replaces:`), and `REMOVED` requirements while preserving untouched rules verbatim. Leave zero relative changelog prose (`"same as before"`, `"see proposal"`).
   - **Retired capability**: Remove the living file via **`git rm`** (never bare `rm`).
2. **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**:
   - Create or semantically merge `## Global Updates` in-place (replacing any `(Pending foundational setup)` placeholders), and update `## 3. Capability Map` in `spec/OVERVIEW.md` to match `spec/specs/**` 1:1.

### 4. Non-Destructive Archive (`git mv`), Verification & Delivery

1. Move `spec/changes/<workflow-slug>` to `spec/changes/archive/<target-name>` via **`git mv`** (never `rm`).
2. If concurrent target-branch code was merged in Step 1, run the project's test/typecheck suite to confirm green status.
3. Stage `spec/` and commit cleanly: `sync(<workflow-slug>): merge spec deltas and archive change`.
4. Deliver per project conventions (host single-repo `--no-ff` merge onto `codeTargetBranch`, plus any remote `git push` / PR habit recorded in `MEMORY.md`) and reply concisely in 2 to 3 lines confirming the synced `spec/` paths and target branch delivery.

---
name: fix-root-causes-and-clean
description: >-
  Diagnose defects at their producer or boundary root cause rather than patching
  downstream symptoms, retire obsolete internal shims while protecting public
  contracts, and clean diffs before committing cohesive checkpoints.
---

# Fix Root Causes & Clean the Diff

## 1. Fix Root Causes, Not Downstream Symptoms

1. **Trace Backward to the Producer**:
   - When an invalid value, race condition, protocol mismatch, or corrupted state surfaces downstream, trace back to where the invariant was first violated and fix or validate it at that boundary.
   - Never mask root causes with silent catch blocks, arbitrary `sleep()` padding, brittle string-scraping workarounds, or redundant late fallback branches.
2. **Simplify Accreted Internal Premises (Within Active Spec Bounds)**:
   - Simplify convoluted internal abstractions freely while keeping all `spec/**` files untouched except `- [x]` checkboxes in `spec/changes/<workflow-slug>/tasks.md` (see [../spec-apply/SKILL.md](../spec-apply/SKILL.md)). If root-cause investigation exposes a genuine Spec contradiction or uncovered product question, pause immediately and output **one** clear blocking question in your terminal rather than guessing or editing `proposal.md` / `specs/**`.

## 2. Clean Internal Migrations vs. Protected Public Contracts

- **Retire dead internal shims completely**: When replacing an *internal* helper, type, or module path within approved Spec bounds, migrate every in-repo caller in the same checkpoint and delete the obsolete internal code path (no dead internal aliases such as `oldFn = newFn`, commented-out blocks, or unused parameters).
- **Preserve external & persisted contracts**: Do **not** delete public package/library exports, documented CLI flags, HTTP/RPC fields, or backward-compatible persisted data deserializers governed by baseline `spec/specs/**` unless `spec/changes/<workflow-slug>/` explicitly marks them `MODIFIED` or `REMOVED`.

## 3. Pre-Commit Diff Hygiene & Proportional Checkpoints

- Commit verified Git checkpoints (`<workflow-slug>: <checkpoint summary>`) paired with `tasks.md` `- [x]` updates — one atomic commit for a tight single-task fix, or incremental checkpoint commits across multi-task work (never an unverified end-of-run dump).
- Before each commit, inspect `git diff` and strip:
  - **Narrating comments**: Comments restating obvious syntax or transient task IDs (e.g. `// Task 3.2`, `// Check if null`); keep comments only for non-obvious *why* invariants.
  - **Speculative dead guards**: Defensive branches for states already ruled out by boundary validation or type invariants.
  - **Leftover artifacts**: Debug logging (e.g. stray `console.log` / `dbg!` / `print`), unused imports, scratch scripts, or test captures inside the Git working tree.

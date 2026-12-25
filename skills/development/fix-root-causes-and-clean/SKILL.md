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
   - Simplify convoluted internal abstractions freely while keeping all `spec/**` files untouched except `- [x]` checkboxes in `spec/changes/<workflow-slug>/tasks.md` (see [../spec-apply/SKILL.md](../spec-apply/SKILL.md)). If root-cause investigation exposes a material Spec contradiction or high-impact product fork, pause without editing `proposal.md` / `specs/**` and output concise blocking question(s) in your terminal (resolving minor repo-consistent technical defaults via `Implicit Decisions:`).

## 2. Proportional Internal Cleanup vs. Protected Public Contracts

- **Proportional internal cleanup (no lazy local shims, no ocean-boiling)**: When replacing an *internal* helper, type, or module path whose callers are local or modest in number, migrate those callers cleanly and delete the obsolete code path (never leave commented-out code, unused parameters, or lazy single-caller `oldFn = newFn` aliases). If migrating *every* in-repo caller would spill across many unrelated subsystems outside `proposal.md` scope, keep the diff surgical with a clean typed overload/adapter for untouched modules and note the deferred repo-wide migration under `Implicit Decisions:`.
- **Preserve external & persisted contracts**: Do **not** delete public package/library exports, documented CLI flags, HTTP/RPC fields, or backward-compatible persisted data deserializers governed by baseline `spec/specs/**` unless `spec/changes/<workflow-slug>/` explicitly marks them `MODIFIED` or `REMOVED`.

## 3. Pre-Commit Diff Hygiene & Proportional Checkpoints

- Commit verified Git checkpoints (`<workflow-slug>: <checkpoint summary>`) paired with `tasks.md` `- [x]` updates — one atomic commit for a tight single-task fix, or incremental checkpoint commits across multi-task work (never an unverified end-of-run dump).
- Before each commit, inspect `git diff` and strip:
  - **Narrating comments**: Comments restating obvious syntax or transient task IDs (e.g. `// Task 3.2`, `// Check if null`); keep comments only for non-obvious *why* invariants.
  - **Redundant fallback clutter**: Unreachable silent-fallback branches for states already enforced at the boundary (keep concise fail-fast assertions where runtime corruption or destructive side effects would be costly).
  - **Leftover artifacts**: Debug logging (e.g. stray `console.log` / `dbg!` / `print`), unused imports, scratch scripts, or test captures inside the Git working tree.

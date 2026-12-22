---
name: fix-root-causes-and-clean
description: >-
  Diagnose defects at their producer/boundary root cause rather than patching
  downstream symptoms, migrate all callers when retiring internal helpers, and
  strip AI slop before committing cohesive checkpoints.
---

# Fix Root Causes & Clean the Diff

Ship durable root-cause engineering and human-grade clean diffs at every checkpoint commit.

## 1. Fix Root Causes, Not Downstream Symptoms

1. **Trace Backward to the Producer**:
   - When an invalid value, race condition, socket overflow, or state mismatch appears downstream, trace backward to where the invariant was first violated and enforce/fix it at the boundary.
   - Never mask root causes with silent `try { ... } catch {}`, arbitrary `sleep()` padding, regex string-scraping workarounds, or redundant late fallback branches.
2. **Question Accreted Code Premises (Within Active Bot-Authored Spec Bounds)**:
   - If an internal abstraction or helper forces convoluted workarounds, simplify the internal design directly.
   - **Bot-Only Spec Authority & Incremental Steer**: `Coder` must NEVER directly edit `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, or `changes/<change-slug>/{proposal.md, specs/**}`. Only `Orchestrator` (`Bot`) updates `changes/<change-slug>/` upon user/Maintainer alignment and steers `Coder` to re-read `changes/<change-slug>/` and apply incremental changes in the existing `Code worktree`. If root-cause investigation reveals a genuine Spec contradiction or an uncovered product question, pause immediately and output **one** clear blocking question directly in your interactive terminal (so the supervising `Subagent` watching `Herdr` relays it to the thread) — never silently alter Spec requirements in code.

## 2. Complete Internal Caller Migration (Zero Dead Shims)

- When refactoring or replacing an internal helper, type, or module path within approved Spec bounds, update **every** caller in the repository in the same cohesive checkpoint and delete the obsolete code path completely.
- Do not leave dead compatibility aliases (`export const oldFn = newFn` with zero external consumers), commented-out blocks, or unused parameters behind.

## 3. Pre-Commit Diff Hygiene & Cohesive Multi-Commit Checkpoints

- Organize work into **multiple cohesive verified Git commits at natural checkpoints** (`<change-slug>: <checkpoint summary>`) paired with `- [x]` updates in `changes/<change-slug>/tasks.md`, rather than one giant end-of-run commit.
- Before creating each checkpoint commit, inspect `git diff` line-by-line and remove:
  - **Narrating comments**: Comments that restate obvious syntax or reference transient task IDs (`// Task 9.3`, `// Check if null`). Keep comments strictly for non-obvious *why* invariants (e.g., Linux `AF_UNIX` 108-byte `sun_path` kernel ceiling).
  - **Speculative dead guards**: Defensive branches handling types/states already ruled out by `typebox` boundary validation or `node:assert` checks.
  - **Leftover artifacts**: Debug `console.log` statements, unused imports, scratch scripts, or test captures inside the Git working tree.

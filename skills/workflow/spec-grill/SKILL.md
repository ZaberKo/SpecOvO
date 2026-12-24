---
name: spec-grill
description: >-
  Align unplanned feature, bugfix, refactoring, or greenfield requirements one
  focused topic at a time inside the active workflow worktree, grounding
  questions in disk facts and persisting settled decisions to spec/grill.md
  before compiling a change plan.
---

# Spec Grill (`Grill` Phase)

Align requirements by inspecting repository facts silently first, interviewing the user **one focused topic at a time** only where genuine decisions remain, and persisting settled decisions to `spec/grill.md` while keeping living baseline `spec/{OVERVIEW.md, CONSTITUTION.md, specs/**}` and repository source files untouched.

## Process

### 1. Orient from Disk Before Opening or Asking

Never ask the user for facts verifiable in the repository or Feishu context (`read` / `bash` for quick checks; `subagent_spawn` for broad multi-module or doc reconnaissance). If the user is only exploring feasibility or diagnosing whether a change is needed, inspect `<repoPath>` directly first; once concrete spec/code work is warranted and no worktree is open yet, run `specovo-bot start <workflow-slug> [--base <ref>]`:
- **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**:
  - Missing or still holding `(Pending foundational setup)` placeholders in a repository with **substantive existing implementation** -> switch to [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) (unless the user explicitly asked to defer baseline capture for an urgent targeted fix).
  - Empty or boilerplate-only starter repository -> treat as greenfield: align top-level mission and user flow first, then capture core glossary terms, stack/dependency allowlist, and architectural boundaries as `[GLOBAL]` decisions.
- **`spec/grill.md` & `spec/changes/<workflow-slug>/`**:
  - If `spec/changes/<workflow-slug>/proposal.md` already exists (and no open revision questions remain), or `spec/grill.md` already has an empty `## Open Frontier` that the user is confirming -> proceed directly to [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
  - If `spec/grill.md` matches the active effort, resume without repeating settled questions; if a leftover `spec/grill.md` from base branch is unrelated, ask whether to continue or replace it in this worktree (never create unarchived `spec/changes/parked-*/` folders).
- Check relevant `spec/specs/<domain>/<capability>.md` files and active sibling workflows (`specovo-bot status`) for rule or scope overlaps.

### 2. Adaptive Interview Layers (User's Live Focus Always Takes Priority)

- **Zero-question fast handoff**: When baseline `spec/` is initialized, zero conflicts exist, and no material product, UX, boundary, or dependency assumptions remain open, skip interviewing and proceed directly to [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
- Otherwise resolve open questions one topic at a time, leading naturally with an evidence-backed recommendation whenever disk facts favor a clear option:
  1. **Layer 1 — Outcome, Actors & User Flow**: Clarify target behavior, end-to-end flow, and explicit `Out of Scope` before low-level details.
  2. **Layer 2 — Edge Cases & Spec Conflicts**: Surface any contradiction with `spec/CONSTITUTION.md` or `spec/specs/` immediately so the user decides whether to adjust the request or propose an explicit `MODIFIED` / `[GLOBAL]` update.
  3. **Layer 3 — Non-Obvious Architecture Choices (Only When Material)**: Ask only when a real architectural trade-off, new external dependency, or `CONSTITUTION.md` boundary exists; skip silently when implementation follows established repository patterns.

### 3. Persist Decisions to `spec/grill.md` & Hand Off

Update `spec/grill.md` on each interview turn (`## Seed Intent`, `## Settled Decisions` using `[GLOBAL]` prefix for `OVERVIEW.md` / `CONSTITUTION.md` updates, and `## Open Frontier`). Once `## Open Frontier` is empty on an actionable change request, commit `spec/grill.md` (`git add spec/grill.md && git commit -m "grill: converge <workflow-slug> decisions"`) and proceed directly to [../spec-plan/SKILL.md](../spec-plan/SKILL.md) to compile the change package and post the Plan Approval Card (pausing before `spec-plan` only if the user explicitly asked to stop after brainstorming).

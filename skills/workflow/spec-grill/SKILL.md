---
name: spec-grill
description: >-
  Align unplanned feature, bugfix, refactoring, or greenfield requirements one
  focused topic at a time inside the active workflow worktree, grounding
  questions in disk facts and persisting settled decisions to spec/grill.md
  before compiling a change plan.
---

# Spec Grill (`Grill` Phase)

Align requirements inside the workflow worktree (`specovo-bot start <workflow-slug> [--base <ref>]` if none is open yet): inspect repository facts silently first, interview the user **one focused topic at a time**, and persist settled decisions to `spec/grill.md` while keeping `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, `spec/changes/**`, and application source files untouched during interviewing.

## Process

### 1. Orient from Disk First

 Never ask the user for facts verifiable in the repository or Feishu context (`read` / `bash` for quick checks; `subagent_spawn` for broad multi-module or doc reconnaissance):
- **`spec/OVERVIEW.md` & `spec/CONSTITUTION.md`**:
  - Missing or still holding `(Pending foundational setup)` placeholders in a non-empty codebase -> switch immediately to [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md).
  - Empty greenfield repository -> align top-level mission and user flow first, then establish core glossary terms, stack/dependency allowlist, and architectural boundaries as `[GLOBAL]` decisions.
- **`spec/grill.md` & `spec/changes/<workflow-slug>/`**:
  - If `spec/changes/<workflow-slug>/proposal.md` already exists, or `spec/grill.md` has an empty `## Open Frontier` that the user is confirming -> proceed directly to [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
  - If `spec/grill.md` matches the active topic, resume without repeating settled questions; if it holds an unrelated parked draft, ask whether to resume or park it under `spec/changes/parked-<topic-slug>/grill.md`.
- Check relevant `spec/specs/<domain>/<capability>.md` files and sibling changes for conflicts.

### 2. Three Adaptive Interview Layers (User's Live Focus Always Takes Priority)

- **Zero-question fast handoff**: When baseline `spec/` is initialized, zero conflicts exist, and no product/UX/boundary/dependency assumptions remain open, skip interviewing and go straight to [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
- Otherwise progress adaptively one topic at a time:
  1. **Layer 1 — Intent, Roles & User Flow**: Clarify target outcome, actors, end-to-end flow, and explicit `Out of Scope` before low-level details.
  2. **Layer 2 — Product Branches & Spec Conflicts**: Surface any contradiction with `spec/CONSTITUTION.md` or `spec/specs/` immediately, offering a grounded `>` blockquote recommendation when codebase facts support one.
  3. **Layer 3 — Architecture & Implementation Choices (Opt-In)**: If technical choices have not come up yet, ask once whether the user wants to align key technical decisions or leave implementation details to `Coder`.

### 3. Persist Decisions to `spec/grill.md` & Converge

Update `spec/grill.md` on each turn (`## Seed Intent`, `## Settled Decisions` with `[GLOBAL]` prefix for `OVERVIEW.md` / `CONSTITUTION.md` updates, and `## Open Frontier`). Once `## Open Frontier` is empty:
- Commit `spec/grill.md` (`git add spec/grill.md && git commit -m "grill: converge <workflow-slug> decisions"`), share a concise recap, and confirm compiling the change plan (or proceed straight to [../spec-plan/SKILL.md](../spec-plan/SKILL.md) when the user's message already confirmed convergence).

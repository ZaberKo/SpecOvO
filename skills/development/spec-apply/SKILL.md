---
name: spec-apply
description: >-
  Implement or revise code and tests for an approved Spec-as-Source change
  package under spec/changes/<workflow-slug>/ inside the workflow Git worktree.
  Derives active progress from disk (tasks.md checkboxes and git history),
  applies ADDED/MODIFIED/REMOVED/RENAMED delta semantics against baseline spec/,
  stages cohesive verified Git checkpoints paired with tasks.md [-x] updates,
  and keeps all other spec/ files strictly read-only.
---

# Spec Apply (Coder Execution Skill)

Implement an approved `spec/changes/<workflow-slug>/` package inside the workflow's single Git worktree against baseline `spec/` overlaid with `spec/changes/<workflow-slug>/`, deriving active progress directly from disk (`tasks.md` `- [ ]` / `- [x]` and `git status` / `git log`).

## Strict `spec/` Ownership & Artifact Boundaries

- **`spec/` Read-Only Contract (Except `tasks.md` Checkboxes)**:
  - Keep baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` strictly untouched.
  - Keep `spec/changes/<workflow-slug>/proposal.md`, `grill.md`, and `spec/changes/<workflow-slug>/specs/**` strictly read-only (`Orchestrator` owns all specification edits and `spec-sync` archiving — **never** edit `proposal.md` or `specs/**` yourself and **never** archive changes into `spec/changes/archive/`).
  - The **only** file under `spec/` you update is `spec/changes/<workflow-slug>/tasks.md`, strictly to tick `- [ ]` items to `- [x]` as each task is implemented and verified.
- **Pause on Out-of-Spec Ambiguities**:
  - If implementation hits an uncovered business rule ambiguity, a spec contradiction, or needs a third-party dependency outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, **stop immediately without guessing or editing `proposal.md` / `specs/**`** and state one clear blocking question in your output so `Orchestrator` can clarify and update `spec/` first.
- **`/tmp` vs. `SPECOVO_PROOF_ARTIFACTS_DIR`**:
  - Keep scratch probes, temporary databases, and disposable test server files under `/tmp`.
  - Write any surviving proof screenshots or captures under `$SPECOVO_PROOF_ARTIFACTS_DIR` (outside the Git worktree) so `git status` stays clean.

## Process

### 1. Read Authoritative Spec Overlay from Disk

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present) plus `spec/changes/<workflow-slug>/proposal.md` (treating any `## Global Updates` as active rules for this change), `spec/changes/<workflow-slug>/specs/**`, and `spec/changes/<workflow-slug>/tasks.md` (never rely on raw `grill.md` notes for uncompiled rules).
2. Read every baseline `spec/specs/<domain>/<capability>.md` affected by the change and apply the direction-aware delta rules:
   - **`ADDED Requirements`** (and brand-new capability files): Implement all `SHALL`/`MUST` clauses and `WHEN ... -> THEN ...` normal and error scenarios.
   - **`MODIFIED Requirements`** (and `Replaces: ### <Old Heading>`): Deliver the updated behavior in place of the superseded baseline requirement without breaking untouched baseline rules in that capability.
   - **`REMOVED Requirements`** (and `(retired)` capabilities): Remove the retired behavior and dead code paths cleanly rather than leaving dormant shims behind.
3. Inspect `git status` and run existing checks/tests once (when present) to orient on the current working tree. Decide unconstrained visual styling, UI layout, and internal code structure freely within `spec/CONSTITUTION.md` bounds.

### 2. Execute `tasks.md` Checkpoints with Cohesive Multi-Commit Discipline

Work through pending `- [ ]` items in `spec/changes/<workflow-slug>/tasks.md` in order:

1. **Implement & Verify Root Causes** (see [../fix-root-causes-and-clean/SKILL.md](../fix-root-causes-and-clean/SKILL.md), [../blast-radius/SKILL.md](../blast-radius/SKILL.md), and [../tdd/SKILL.md](../tdd/SKILL.md) for localized bug fixes):
   - Fix root causes cleanly, migrate internal callers without leaving dead compatibility shims, and write or update behavioral tests covering normal and error scenarios.
2. **Run Checks**:
   - Execute relevant unit/integration tests, typecheck, build, and lint commands (plus live smoke checks where appropriate; see [../benchmark-checklist/SKILL.md](../benchmark-checklist/SKILL.md)).
3. **Checkbox & Cohesive Checkpoint Commits**:
   - Mark a task `- [x]` in `spec/changes/<workflow-slug>/tasks.md` **only** after its implementation and verification pass — never for partial or deferred work.
   - Strip debug prints and transient comments, then commit at natural verified checkpoints (`<workflow-slug>: <concise English summary>`), staging the matching `tasks.md` `- [x]` updates in the same passing commit so disk checkboxes and Git history stay 1:1 aligned.
4. **Clean Handoff**:
   - Confirm all items in `spec/changes/<workflow-slug>/tasks.md` are `- [x]`, full checks pass, and `git status --porcelain` is empty.
   - Return a concise English summary of what changed, which verification commands ran, and any coding-time technical defaults noted under `Implicit Decisions:` (e.g. buffer sizes, retry intervals, timeout defaults).

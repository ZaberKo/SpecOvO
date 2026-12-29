---
name: spec-apply
description: >-
  Implement or revise code and tests for an approved Spec-as-Source change
  package under spec/changes/<workflow-slug>/ inside the workflow Git worktree.
  Derives active progress from disk (tasks.md checkboxes and git history),
  applies ADDED/MODIFIED/REMOVED/RENAMED delta semantics against baseline spec/,
  stages cohesive verified Git checkpoints paired with tasks.md - [x] updates,
  and keeps all other spec/ files strictly read-only.
---

# Spec Apply (Coder Execution Skill)

Implement or revise an approved `spec/changes/<workflow-slug>/` package inside the workflow's single Git worktree against baseline `spec/` overlaid with `spec/changes/<workflow-slug>/`, deriving active state directly from disk (`tasks.md` checkboxes and `git status` / `git log`).

## Strict `spec/` Ownership & Artifact Boundaries

- **`spec/` Read-Only Contract (Except `tasks.md` Checkboxes)**:
  - Keep baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` strictly untouched.
  - Keep `spec/changes/<workflow-slug>/proposal.md`, `grill.md`, and `spec/changes/<workflow-slug>/specs/**` strictly read-only — **never** edit `proposal.md` or `specs/**` yourself and **never** archive changes into `spec/changes/archive/`.
  - The **only** file under `spec/` you may update is `spec/changes/<workflow-slug>/tasks.md`, strictly to tick `- [ ]` items to `- [x]` as each task is implemented and verified.
- **Blocking Spec Forks vs. `Implicit Decisions`**:
  - **Pause only on high-impact contract forks**: If implementation hits a material product ambiguity, a direct `spec/` contradiction, an irreversible schema/public-API fork, or needs an unapproved third-party dependency outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, pause without editing `proposal.md` / `specs/**` and output concise blocking question(s) in your terminal (grouping tightly coupled blockers if more than one).
  - **Resolve minor omissions & internals via repo conventions**: Choose internal architecture, data structures, algorithms, diagnostics, and minor unspecified observable defaults (e.g. status codes, error wording, UI micro-states, or CLI formatting where existing repository conventions establish a clear, reversible pattern) within `spec/CONSTITUTION.md` bounds, recording notable defaults under `Implicit Decisions:` in your summary for human review.
- **Unified `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`) Boundary**:
  - Keep disposable scratch probes, temporary databases, and server runtime files under `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp` (falling back to `/tmp` when `$SPECOVO_ARTIFACTS_DIR` is unset).
  - Write any surviving proof screenshots or captures under `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/` (outside the Git worktree) so `git status` stays clean.

## Process

### 1. Read Authoritative Spec Overlay from Disk

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present) plus `spec/changes/<workflow-slug>/proposal.md` (treating `## Global Updates` as active rules), `spec/changes/<workflow-slug>/specs/**`, and `spec/changes/<workflow-slug>/tasks.md` (ignoring `spec/changes/archive/` and uncompiled raw `grill.md` notes).
2. Read each affected baseline `spec/specs/<domain>/<capability>.md` (when present) and apply direction-aware delta rules:
   - **`ADDED Requirements`** (and new capability files): Deliver all `SHALL`/`MUST` clauses and declared `WHEN ... -> THEN ...` scenarios (including applicable edge/error paths).
   - **`MODIFIED Requirements`** & **`RENAMED` (`Replaces: ### <Old Heading>`)**: Deliver the updated contract in place of the superseded heading without regressing untouched baseline rules in that capability.
   - **`REMOVED Requirements`** (and `(retired)` capabilities): Remove retired behavior and obsolete internal code paths cleanly without leaving dead shims.
3. Check `git status`, `git log -n 5`, and existing project checks/tests to orient on current progress.

### 2. Execute Tasks or Rework with Cohesive Checkpoint Commits

Work through pending `- [ ]` items in `spec/changes/<workflow-slug>/tasks.md` (or, on a post-verification rework / revision round where items are already `- [x]`, re-read any updated `spec/changes/<workflow-slug>/` deltas — plus any referenced `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` file directly — and resolve every reported defect at its root cause):

1. **Implement & Test Real Behavior** (see [../fix-root-causes-and-clean/SKILL.md](../fix-root-causes-and-clean/SKILL.md), [../blast-radius/SKILL.md](../blast-radius/SKILL.md), and [../tdd/SKILL.md](../tdd/SKILL.md)):
   - Fix root causes cleanly, migrate affected in-scope callers, and write or update proportional behavioral tests where runtime logic or contracts changed.
2. **Run Project-Native Checks**:
   - Run the verification commands appropriate to the stack and `spec/CONSTITUTION.md` (e.g. unit/integration tests, typecheck/compile, lint, build, and targeted smoke checks; see [../benchmark-checklist/SKILL.md](../benchmark-checklist/SKILL.md) when performance is in scope).
3. **Cohesive Checkpoint Commits**:
   - Tick `- [x]` in `spec/changes/<workflow-slug>/tasks.md` **only** after implementation and checks pass.
   - Strip debug output and transient comments, then commit at natural verified boundaries (`<workflow-slug>: <concise English summary>` — one atomic commit for a tight single-task fix or rework, or incremental checkpoint commits across multi-task builds) with matching `tasks.md` `- [x]` updates staged in the same commit.
4. **Clean Handoff**:
   - Terminate any background servers/processes spawned during smoke checks, remove scratch locks/files created under `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp`, confirm all `tasks.md` items are `- [x]`, confirm checks pass, and verify `git status --porcelain` is empty.
   - Return a concise English summary of changes, executed verification commands, and any `Implicit Decisions:`.

---
name: spec-plan
description: >-
  Compile or revise a structured Spec-as-Source change package under
  changes/<change-slug>/ (proposal.md, delta specs/**, and optional tasks.md) in
  the flattened Spec worktree. Use when grill.md converges and is confirmed,
  when zero-question fast-handoff applies, when resolving inline Gate-1/Gate-2
  Cloud Doc review comments, or when updating changes/<change-slug>/ prior to
  steering a live Execution Subagent.
---

# Spec Plan (SpecOvO `Orchestrator`)

Compile or revise settled decisions into a self-contained **Spec-as-Source** change package under `changes/<change-slug>/` at the root of the isolated `Spec worktree`. **Only `Orchestrator` (`Bot`) may edit `changes/<change-slug>/{proposal.md, specs/**}`; keep living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/archive/`, and `Target Code Repo` files strictly read-only.**

## Process

### 1. Verify Readiness & Consume `grill.md`

1. Read `OVERVIEW.md` and `CONSTITUTION.md` fresh from disk, plus `grill.md` (when present) or existing `changes/<change-slug>/{grill.md, proposal.md, specs/**, tasks.md}`.
   - If `grill.md` still has unresolved `## Open Frontier` items (and `allowBatchQuestions` is not active), return to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) first.
2. Use the thread's active `<change-slug>` (`initialize-baseline-spec` during Day-0 / `spec-bootstrap` initialization) and move any converged root `grill.md` into `changes/<change-slug>/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).

### 2. Author or Update `changes/<change-slug>/` Artifacts (American English Only)

Compile **100% of settled decisions** so zero required rules live solely in `grill.md` or Feishu chat history. Write only `proposal.md`, `specs/**`, optional `tasks.md`, and optional `grill.md` (never `design.md` or extra files):

#### (1) `proposal.md` — Change Summary
Keep the summary concise (`<= 25 lines`, referencing `specs/` rather than duplicating requirement clauses):
- `## Why`: Problem statement and intended outcome in 2 to 4 sentences.
- `## Affected Capabilities`: Exact 1:1 list of every `<domain>/<capability>.md` path being created `(new)`, `(modified)`, or `(retired)` — or `None` (for standalone Day-0 foundation setup or internal refactors with zero capability contract change).
- `## Out of Scope`: Explicit boundaries excluded from this change.
- `## Global Updates` *(optional — include ONLY when `OVERVIEW.md` or `CONSTITUTION.md` is initialized or amended; exempt from the 25-line cap)*: Exact proposed additions/edits under `### spec/OVERVIEW.md` and/or `### spec/CONSTITUTION.md`. **Never heuristically auto-promote Gate-2 rejection remarks into `CONSTITUTION.md` unless explicitly requested by a Maintainer.**

#### (2) `specs/<domain>/<capability>.md` — 1:1 Mirrored Behavioral Deltas
Maintain an exact **1:1 set match** between `Affected Capabilities` and `.md` files under `changes/<change-slug>/specs/` (`0` files when `Affected Capabilities` is `None`):
- **New capability**: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with normative `SHALL`/`MUST` clauses paired with observable `WHEN ... -> THEN ...` normal and error scenarios), and optional `## UX & Taste Constraints`.
- **Modified capability**: Read baseline `specs/<domain>/<capability>.md` in full first; include updated overview sections if changed plus `## ADDED Requirements`, `## MODIFIED Requirements`, and/or `## REMOVED Requirements` matching baseline `### <Requirement Name>` headings verbatim (using `Replaces: ### <Old Name>` for renames). Omit untouched rules.
- **Retired capability**: Mark `(retired)` in `proposal.md` and list retired rules under `## REMOVED Requirements`.
- **Intent vs. Freedom Boundary**: Capture all required logic, external contracts, and bug-fix expectations completely while leaving unconstrained UI styling and internal code structure free within `CONSTITUTION.md` bounds.

#### (3) `tasks.md` — Implementation Checklist
- **Code/test/tooling changes**: Required. Ordered `- [ ] 1.1 ...` items tracking incremental implementation and behavioral verification checkpoints (when revising an active change mid-run or at Gate 2, add or uncheck `- [ ]` items for newly added/changed work while keeping unaffected completed `- [x]` items intact).
- **Zero-code spec-only changes** (standalone Day-0 foundation setup or zero-code `spec-bootstrap` baseline capture): Omit `tasks.md` so Gate-1 approval merges directly via `spec-sync`.

### 3. Handoff & Commit by Lifecycle Context

1. **Initial Gate-1 Submission (or Pre-Gate-1 Plan Revision)**:
   - Verify 1:1 `Affected Capabilities` <-> `specs/**` match and valid `tasks.md` checkboxes.
   - Stage `changes/<change-slug>/` (and any moved `grill.md`) and create **one clean English phase-end Git commit** (`plan(<change-slug>): draft change package`), then invoke **`submit_gate1_review`** to dispatch independent pre-approval auditing, the folded review Cloud Doc, and Maintainer DM approval cards.
2. **Inline Gate-1 or Gate-2 Cloud Doc Comment Revisions**:
   - Apply all requirement/spec comments to canonical files under `changes/<change-slug>/` (for Gate-2 comments reporting pure implementation bugs against the existing Spec, leave `changes/<change-slug>/{proposal.md, specs/**}` untouched), then invoke **`record_comment_resolutions`** with `{ commentId, resolutionSummary }` for every comment.
3. **Mid-Execution Requirement Revision (`Bot`-Buffered Live Steer)**:
   - After updating `changes/<change-slug>/{proposal.md, specs/**, tasks.md}`, invoke **`steer_subagent`** with clear incremental guidance (`steer_subagent` automatically commits `plan(<change-slug>): ...`, updates `Execution Subagent`'s approved Spec commit baseline, and steers live `Coder` in the existing `Code worktree` without rollback; Gate 2 automatically surfaces `Spec Delta Since Gate 1`).

---
name: spec-plan
description: >-
  Compile or revise a structured Spec-as-Source change package under
  spec/changes/<workflow-slug>/ (proposal.md, delta specs/**, and optional
  tasks.md) inside the workflow worktree, and dispatch or update the Plan
  Approval Card when appropriate.
---

# Spec Plan (`Plan` Phase)

Compile or revise settled decisions into a self-contained **Spec-as-Source** change package under `spec/changes/<workflow-slug>/` inside `<worktree>`, keeping living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` untouched until `spec-sync`.

## Process

### 1. Prepare Change Folder

1. Read `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/grill.md` or existing `spec/changes/<workflow-slug>/{grill.md, proposal.md, specs/**, tasks.md}` (returning to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) if `## Open Frontier` still holds unresolved items).
2. If the workflow is still in `Grill`, run `specovo-bot stage plan`. Create `spec/changes/<workflow-slug>/` and move root `spec/grill.md` (when present) to `spec/changes/<workflow-slug>/grill.md` (`git mv` if tracked, `mv` if untracked).

### 2. Author or Revise `spec/changes/<workflow-slug>/` (Zero Extra Files)

1. **`proposal.md`** (concise, scannable prose — zero implementation code dumps):
   - `## Why`: 2 to 4 sentences stating the problem and intended outcome.
   - `## Affected Capabilities`: Exact 1:1 bullet list of `<domain>/<capability>.md` paths (`(new)`, `(modified)`, `(retired)`), or `None` for pure global/constitution updates.
   - `## Out of Scope`: Crisp explicit non-goals.
   - `## Global Updates` *(optional)*: Proposed updates under `### spec/OVERVIEW.md` and/or `### spec/CONSTITUTION.md`.
2. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`; omit `specs/` when `None`)**:
   - **New capability**: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` clauses and observable `WHEN ... -> THEN ...` scenarios covering key flows and any applicable edge/error conditions — omit contrived error scenarios on purely declarative or static rules), optional `## UX & Taste Constraints`.
   - **Modified capability**: Read baseline `spec/specs/<domain>/<capability>.md` in full first; emit `## ADDED Requirements`, `## MODIFIED Requirements` (**writing each modified `### <Requirement Name>` block in full**, including retained clauses/scenarios, ready for in-place replacement at `spec-sync`; add `Replaces: ### <Old Name>` immediately under the heading when renaming), and/or `## REMOVED Requirements`.
   - **Retired capability**: Mark `(retired)` in `proposal.md` and list retired headings under `## REMOVED Requirements`.
3. **`tasks.md` — Implementation Checklist**:
   - Required (`- [ ] 1.1 ...`) for all code/test/tooling changes (preserving completed `- [x]` items during incremental revisions); omit **only** for zero-code spec/baseline changes.

### 3. Commit & Handoff

1. Verify 1:1 `Affected Capabilities` <-> `specs/**` parity, stage `spec/changes/<workflow-slug>/`, and commit `plan(<workflow-slug>): draft change package` (or `revise <summary>`).
2. **Next Step by Context**:
   - **Mid-flight spec update for an active or interrupted `Subagent`**: Now that `spec/changes/<workflow-slug>/` is committed, message the `Subagent` via `send_message({ id, message })`.
   - **Fast-track (user requested skipping Plan Review, or already confirmed a small, unambiguous single-step fix in chat)**: Proceed directly to [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (or [../spec-sync/SKILL.md](../spec-sync/SKILL.md) if zero-code).
   - **Standard Plan Review**: Write point-first TextFold Markdown `<artifactsDir>/review-plan.md` (or `$SPECOVO_ARTIFACTS_DIR/review-<workflow-slug>.md` via `write` — never ephemeral `bwrap` `/tmp`; structure `# <Title>`, a natural 1–2 sentence opening overview, optional `Blocking:` only when blocked, and `1..N` numbered items written with **>= 3 separate `.`/`。`-terminated sentences per substantive item: 1st sentence = short 1-line standalone point without semicolons, 2nd sentence = reason/trade-off, 3rd+ sentences = concrete thresholds, edge cases, and behavior**, leading with high-attention decisions such as `## Global Updates`, breaking/`REMOVED` changes, new dependencies, or inferred defaults and never pasting raw `MUST`/`MUST NOT` spec dumps; see [../feishu-control/SKILL.md](../feishu-control/SKILL.md)) and run:
     ```bash
     specovo-bot card approval --phase plan --file <artifactsDir>/review-plan.md
     ```

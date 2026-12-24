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

1. Read `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/grill.md` or existing `spec/changes/<workflow-slug>/{grill.md, proposal.md, specs/**, tasks.md}` (returning to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) if `## Open Frontier` still has unresolved items).
2. If the workflow is still in `Grill`, run `specovo-bot stage plan`. Create `spec/changes/<workflow-slug>/` and move `spec/grill.md` (when present) to `spec/changes/<workflow-slug>/grill.md` (`git mv` if tracked, `mv` if untracked).

### 2. Author or Revise `spec/changes/<workflow-slug>/` (Zero Extra Files)

1. **`proposal.md`** (summary sections `<= 25 lines`):
   - `## Why`: 2 to 4 sentences stating problem and intended outcome.
   - `## Affected Capabilities`: Exact 1:1 list of `<domain>/<capability>.md` paths (`(new)`, `(modified)`, `(retired)`), or `None`.
   - `## Out of Scope`: Explicit non-goals.
   - `## Global Updates` *(optional, exempt from 25-line cap)*: Proposed updates under `### spec/OVERVIEW.md` and/or `### spec/CONSTITUTION.md`.
2. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - **New capability**: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` clauses and observable `WHEN ... -> THEN ...` normal/error scenarios), optional `## UX & Taste Constraints`.
   - **Modified capability**: Read baseline `spec/specs/<domain>/<capability>.md` in full first; emit `## ADDED Requirements`, `## MODIFIED Requirements`, and/or `## REMOVED Requirements` matching baseline `### <Requirement Name>` headings verbatim (`Replaces: ### <Old Name>` when renaming).
   - **Retired capability**: Mark `(retired)` in `proposal.md` and list retired rules under `## REMOVED Requirements`.
3. **`tasks.md` — Implementation Checklist**:
   - Required (`- [ ] 1.1 ...`) for all code/test/tooling changes (preserving completed `- [x]` items during incremental revisions); omit **only** for zero-code spec/baseline changes.

### 3. Commit & Handoff

1. Verify 1:1 `Affected Capabilities` <-> `specs/**` parity, stage `spec/changes/<workflow-slug>/`, and commit `plan(<workflow-slug>): draft change package` (or `revise <summary>`; when resolving Cloud Doc inline comments from `[System Revision Requested]`, reply to and resolve addressed comment threads via `lark-cli drive --as bot`).
2. **Next Step by Context**:
   - **Mid-flight spec update for an active/interrupted `Subagent`**: Now that `spec/changes/<workflow-slug>/` is committed, message the `Subagent` via `send_message({ id, message })`.
   - **User asked to fast-track without Plan Review**: Proceed directly to [../spec-apply/SKILL.md](../spec-apply/SKILL.md).
   - **Standard Plan Review**: Write `/tmp/review-<workflow-slug>.json` (flagging `## Global Updates`, new dependencies, or inferred defaults as `"tier": "yellow"` and routine items as `"tier": "green"` — see [../feishu-control/SKILL.md](../feishu-control/SKILL.md)) and run:
     ```bash
     specovo-bot card approval --phase plan --file /tmp/review-<workflow-slug>.json
     ```

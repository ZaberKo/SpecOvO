---
name: spec-plan
description: >-
  Compile or revise a structured Spec-as-Source change package under
  spec/changes/<workflow-slug>/ (proposal.md, delta specs/**, and optional
  tasks.md) inside the single workflow worktree, dispatch the in-thread Plan
  Approval Card via specovo-bot, or commit mid-run Spec updates before messaging
  a Subagent.
---

# Spec Plan (SpecOvO `Orchestrator`)

Compile or revise settled decisions into a self-contained **Spec-as-Source** change package under `spec/changes/<workflow-slug>/` inside the workflow's single Git worktree. **Keep living `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` untouched until `spec-sync`. Never emit magic JSON sentinel blocks in chat replies.**

## Process

### 1. Verify Readiness & Consume `spec/grill.md`

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present), plus `spec/grill.md` or existing `spec/changes/<workflow-slug>/{grill.md, proposal.md, specs/**, tasks.md}`.
   - Return to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) first if `spec/grill.md` still has unresolved `## Open Frontier` items, unaligned conflicts exist, or `spec/CONSTITUTION.md` is uninitialized and not covered by `[GLOBAL]` decisions.
2. Run `specovo-bot stage plan` (if the workflow is still in `Grill`), create `spec/changes/<workflow-slug>/`, and move `spec/grill.md` (when present) into `spec/changes/<workflow-slug>/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).

### 2. Author or Update `spec/changes/<workflow-slug>/` (English by Default; Honor Explicit Project Language Overrides)

Compile **100% of settled decisions** into `proposal.md`, `specs/**`, and optional `tasks.md` in American English by default (unless the user, `MEMORY.md`, or `spec/CONSTITUTION.md` explicitly specifies another language for `spec/` files; quoted localized UI copy literals are always permitted where required by product behavior; never create `design.md` or extra files):

1. **`proposal.md`** (summary sections `<= 25 lines`):
   - `## Why`: 2 to 4 sentences stating problem and intended outcome.
   - `## Affected Capabilities`: Exact 1:1 list of `<domain>/<capability>.md` paths (`(new)`, `(modified)`, `(retired)`), or `None`.
   - `## Out of Scope`: Explicit non-goals.
   - `## Global Updates` *(optional, exempt from 25-line cap)*: Exact proposed additions/edits under `### spec/OVERVIEW.md` and/or `### spec/CONSTITUTION.md`.
2. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - **New capability**: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` clauses and observable `WHEN ... -> THEN ...` normal/error scenarios), optional `## UX & Taste Constraints`.
   - **Modified capability**: Read `spec/specs/<domain>/<capability>.md` in full first; write updated overview sections if changed plus `## ADDED Requirements`, `## MODIFIED Requirements`, and/or `## REMOVED Requirements` matching baseline `### <Requirement Name>` headings verbatim (`Replaces: ### <Old Name>` when renaming).
   - **Retired capability**: Mark `(retired)` in `proposal.md` and list retired rules under `## REMOVED Requirements`.
3. **`tasks.md` — Implementation Checklist**:
   - Required (`- [ ] 1.1 ...`) for all code/test/tooling changes; preserve unaffected `- [x]` items and add/uncheck `- [ ]` items during revisions.
   - Omit `tasks.md` **only** for zero-code spec-only changes (Day-0 foundation or `spec-bootstrap` baseline capture).

### 3. Commit & Handoff by Lifecycle Context

1. **Plan Review Dispatch (Default Before Coding)**:
   - Verify 1:1 `Affected Capabilities` <-> `specs/**` match, stage `spec/changes/<workflow-slug>/` (and moved `spec/grill.md`), and commit: `plan(<workflow-slug>): draft change package` (or `revise change package`).
   - *(Fast-Track Exception: If a verified group `Maintainer` explicitly asked to skip plan review on a small self-contained change, proceed straight to [../spec-apply/SKILL.md](../spec-apply/SKILL.md) and present the combined plan + verification evidence at final Outcome Acceptance.)*
   - Otherwise write the structured TextFold JSON to `/tmp/review-<workflow-slug>.json` (writing human-facing review prose in the thread's conversation language while keeping identifiers/paths in English; flagging any `## Global Updates`, new dependencies, or inferred defaults as `"tier": "yellow"` and routine spec items as `"tier": "green"`) and run:
     ```bash
     specovo-bot card approval --phase plan --file /tmp/review-<workflow-slug>.json
     ```
     *(Publishing a new round automatically supersedes any earlier unapproved Approval Card in this thread.)*
   - Reply concisely in 2 to 4 lines and wait for `[System Approval Verified]` (`phase: "plan"`) or user revision feedback.

2. **Handling Revision Requests (`[System Revision Requested]` or Follow-Up Thread Discussion)**:
   - Apply all spec/requirement updates (including any quoted Cloud Doc inline comments; reply to and resolve addressed Cloud Doc comment threads via `lark-cli drive` when `docToken` / comment IDs are present) directly to `spec/changes/<workflow-slug>/`, commit `plan(<workflow-slug>): revise change package`, and either post the updated Plan Approval Card (`phase === "plan"`) or proceed into incremental [../spec-apply/SKILL.md](../spec-apply/SKILL.md) rework (`phase === "acceptance"`).

3. **Mid-Execution Requirement Update (While a Coding `Subagent` Is Active or Interrupted)**:
   - Update `spec/changes/<workflow-slug>/{proposal.md, specs/**, tasks.md}` FIRST (since `Orchestrator` exclusively owns `spec/`), commit `plan(<workflow-slug>): revise <summary>`, and call **`send_message({ id, message })`** so the persistent `Subagent` applies the update incrementally inside the existing worktree.

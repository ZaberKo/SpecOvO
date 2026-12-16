---
name: spec-plan
description: >-
  Use this skill after requirements have been aligned via spec-grill, or when
  the user explicitly invokes "spec-plan" or asks to draft a change proposal,
  spec deltas, and vertical-slice tasks under spec/changes/.
---

# Spec Plan

Synthesize settled decisions from the conversation into a reviewable three-part change package under `spec/changes/<change-slug>/`. **Do not re-interview the user (unless a critical behavioural gap surfaces), do not modify living specs under `spec/specs/`, and do not edit project code.**

## Process

### 1. Align Vocabulary and Change Slug

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md). All generated files MUST be written in **English**, using exact canonical terms from the glossary and respecting every constitution redline.
2. Choose an action-oriented `kebab-case` folder name at `spec/changes/<change-slug>/` (e.g., `add-feishu-ws-intake`, `fix-duplicate-card-callback`). If a change folder with that name already exists, ask whether to update it or create a distinct slug.

### 2. Write the Three Change Artifacts (Strictly Inside `spec/changes/<change-slug>/`)

Never create a `design.md` file. Every change consists solely of the three artifact types below:

#### (1) `proposal.md` — Concise Admin Triage Brief (25 Lines Max)
Keep it tight and non-repetitive (never copy requirement details from `specs/`):
- **Risk Tier**: Declare `L1 (Low)`, `L2 (Standard)`, or `L3 (Architectural / High Risk)`. Explicitly highlight any new third-party dependency, core state-machine mutation, or permission boundary change under `L3`.
- **Why**: Problem statement and intended outcome in 2 to 4 sentences.
- **Affected Capabilities**: List new or modified `<domain>/<capability>.md` paths (or state `None — internal refactor / tooling only` when external behaviour is unchanged).
- **Out of Scope**: Explicit boundaries excluded from this change.

#### (2) `specs/<domain>/<capability>.md` — 1:1 Mirrored Behavioural Deltas
Mirror the exact hierarchical path of `spec/specs/<domain>/<capability>.md` (one file per affected capability, named for a durable business capability rather than a ticket verb; omit ONLY for pure internal refactors with zero required behaviour change — any incremental user feedback or bug report MUST record its expected behaviour rule/scenario here so future builds from `spec/` never regress it):
- **New capability**: Draft the four standard sections:
  1. `## Purpose & Scope` (what it owns and does not own)
  2. `## Concepts & State` (optional: required state transitions, roles, permissions, and external contracts)
  3. `## Requirements & Scenarios` (normative `SHALL`/`MUST` behavioural rules, each paired with black-box `WHEN ... -> THEN ...` scenarios covering happy and failure paths)
  4. `## Taste & UX Constraints` (optional: copy tone, interaction restraint, Good/Bad examples)
- **Modified capability**: Read `spec/specs/<domain>/<capability>.md` in full first, then write ONLY `## ADDED Requirements`, `## MODIFIED Requirements`, or `## REMOVED Requirements` with complete updated requirement and scenario blocks. Leave untouched rules out of the delta.
- **Intent vs. Freedom Boundary**: Capture all required logic, constraints, and bug-fix expectations completely so any LLM building from `spec/` satisfies every user requirement, **without** over-specifying unconstrained visual design, UI layout, source file paths, or internal implementation choices that should remain free within `CONSTITUTION.md` taste rules.

#### (3) `tasks.md` — Tracer-Bullet Vertical Slices
Break implementation into numbered markdown checkboxes (`- [ ] 1.1 ...`):
- If a brief agent-facing note on public test seams is helpful, place at most 3 to 5 lines at the top of `tasks.md`.
- **Vertical slices only**: Every checkbox must cut a narrow, end-to-end verifiable path (input -> logic -> automated behavioural test at the agreed seam).
- **No horizontal layering**: Never group tasks as "1. Write all types -> 2. Write all services -> 3. Write all tests at the end".
- State the concrete verification check (test or command) inside each task line.

## Completion Criterion & Gate 1 Stop

Once all change files are written and verified on disk:

1. Share clickable file links, the risk tier, and a 3 to 5 line summary in the user's conversation language (calling out any `L3` approval items).
2. **Stop immediately.** Wait for explicit user approval in a subsequent message before starting `spec-apply`, even if the user's earlier prompt asked to build the feature.

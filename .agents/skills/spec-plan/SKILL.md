---
name: spec-plan
description: >-
  Change package planner for spec/changes/<change-slug>/. Use after spec-grill
  converges, for unambiguous L1 bug/copy plans, or when the user asks to draft
  or revise a change plan or invokes "spec-plan".
---

# Spec Plan

Synthesize or revise settled decisions into a coherent three-part change package under `spec/changes/<change-slug>/`. **Keep living specs under `spec/specs/`, `spec/CONSTITUTION.md`, and project source code untouched during planning.**

## Process

### 1. Check Readiness, Target Slug & Overlaps

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) fresh from disk, plus `spec/changes/<slug>/grill.md` whenever an interview log exists on disk (allowing `spec-plan` to run cleanly in a brand-new stateless session after `spec-grill`).
   - **Guard against unaligned fresh sessions**: If `CONSTITUTION.md` still has `(Pending foundational...)` placeholders, if `grill.md` still lists unresolved `## Open Frontier` items, or if the request carries unresolved conflicts/ambiguity with no `grill.md`, switch to `spec-grill` before writing plan files.
2. Inspect active directories under `spec/changes/` (excluding `archive/`):
   - **From `grill.md` or new change**: Reuse the existing `spec/changes/<draft-slug>/` folder from `grill.md` (renaming the folder slug cleanly if settled scope warrants a sharper action-oriented `kebab-case` name) or create `spec/changes/<change-slug>/` (e.g., `add-session-expiry`). Warn the user if another active change already targets the same `<domain>/<capability>.md`.
   - **Revising an existing plan**: Auto-select if only one active change exists (or ask if ambiguous), re-read its `grill.md` (if present), `proposal.md`, `specs/**`, and `tasks.md` from disk, and reconcile `proposal.md` <-> `specs/**` <-> `tasks.md` bidirectionally.

### 2. Write the Three Change Artifacts (Strictly Inside `spec/changes/<change-slug>/`)

Write solely these three plan artifact types in American English inside `spec/changes/<change-slug>/` (preserve `grill.md` if present; never create `design.md` or extra files):

#### (1) `proposal.md` — Concise Admin Triage Brief (25 Lines Max)
Keep it tight and non-repetitive (reference `specs/` rather than copying requirement clauses):
- **Risk Tier**: Declare `L1 (Low)`, `L2 (Standard)`, or `L3 (Architectural / High Risk)`. For `L3`, explicitly list any proposed `CONSTITUTION.md` amendments (exact package names for the Dependency Allowlist, or architectural/permission rule updates).
- **Why**: Problem statement and intended outcome in 2 to 4 sentences.
- **Affected Capabilities**: List every `<domain>/<capability>.md` path being created, modified, or `(retired)` — or state `None — internal refactor / tooling only` when zero required behavior changes.
- **Out of Scope**: Explicit boundaries excluded from this change.

#### (2) `specs/<domain>/<capability>.md` — 1:1 Mirrored Behavioral Deltas
Maintain an exact **1:1 set match** between paths listed in `Affected Capabilities` and `.md` files under `spec/changes/<change-slug>/specs/` (zero files when `Affected Capabilities` is `None`). Name files for durable business capabilities rather than ticket verbs, and record every incremental user requirement or bug-fix rule so future builds from `spec/` never regress it:
- **New capability**: Draft the standard sections, naming each rule with a stable `### <Requirement Name>` subheading:
  1. `## Purpose & Scope` (what it owns and excludes)
  2. `## Concepts & State` (optional: required state transitions, roles, permissions, external contracts)
  3. `## Requirements & Scenarios` (normative `SHALL`/`MUST` rules under `### <Requirement Name>`, each paired with black-box `WHEN ... -> THEN ...` scenarios covering happy and failure paths)
  4. `## Taste & UX Constraints` (optional: copy tone, interaction restraint, Good/Bad examples)
- **Modified capability**: Read `spec/specs/<domain>/<capability>.md` in full first. Include any updated `## Purpose & Scope`, `## Concepts & State`, or `## Taste & UX Constraints` sections if changed, plus `## ADDED Requirements`, `## MODIFIED Requirements`, and/or `## REMOVED Requirements` matching existing `### <Requirement Name>` headings verbatim (note `Replaces: ### <Old Name>` when renaming). Omit untouched rules.
- **Retired capability**: Mark `(retired)` in `proposal.md` and list all retired rules under `## REMOVED Requirements` so verification confirms their removal.
- **Intent vs. Freedom Boundary**: Capture all required logic, external contracts, and bug-fix expectations completely while leaving unconstrained visual design, UI layout, file paths, and internal implementation choices free within `CONSTITUTION.md` bounds.

#### (3) `tasks.md` — Tracer-Bullet Vertical Slices
Break implementation into numbered `- [ ]` checkboxes (`- [ ] 1.1 ...`, with at most 3 to 5 lines of optional public test-seam notes at the top):
- Every checkbox cuts an end-to-end vertical slice (`input -> logic -> automated behavioral test` at the public seam) and states its concrete verification check (e.g., `- [ ] 1.1 Reject expired auth tokens and verify via the auth-seam test suite`).

### 3. Agentic Self-Check Before Handoff

Verify directly on disk that: (a) only `proposal.md`, `specs/**`, and `tasks.md` (plus optional `grill.md`) exist in the change folder, (b) `Affected Capabilities` matches `specs/**` 1:1, (c) `tasks.md` contains `>= 1` `- [ ]` items using standard `[ ]`/`[x]` markers, and (d) all prose adheres to the English repository policy.

## Completion Criterion & Gate 1 Stop

1. Share clickable file links, the risk tier, and a 3 to 5 line summary in the user's conversation language (highlighting any `L3` items requiring dedicated approval).
2. **Stop immediately.** Wait for explicit user approval in a new turn before starting `spec-apply`, even if the user's earlier prompt asked to build the feature.

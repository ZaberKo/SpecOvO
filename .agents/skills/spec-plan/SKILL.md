---
name: spec-plan
description: >-
  Change package planner for spec/changes/<change-slug>/. Use after spec-grill
  converges (or chains via zero-question handoff), or when the user asks to
  draft or revise a change plan or invokes "spec-plan".
---

# Spec Plan

Compile settled decisions into a self-contained change package under `spec/changes/<change-slug>/`. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and project source code strictly untouched during planning.**

## Process

### 1. Check Readiness, Name `<change-slug>` & Consume `spec/grill.md`

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) fresh from disk, plus `spec/grill.md` whenever present (or `spec/changes/<slug>/grill.md` when revising an existing change), allowing `spec-plan` to run cleanly in a brand-new stateless session after `spec-grill`.
   - **Guard against unaligned sessions**: Switch to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) before writing plan files if: (a) `spec/grill.md` still lists unresolved `## Open Frontier` items, (b) the request carries unresolved conflicts or unstated assumptions without a completed `grill.md`, or (c) `CONSTITUTION.md` still has `(Pending foundational setup)` placeholders that are not settled in `grill.md`.
2. Create or select `spec/changes/<change-slug>/`:
   - **New change**: Now that scope is settled, choose a sharp, action-oriented `kebab-case` `<change-slug>` (e.g., `init-foundation`, `add-session-expiry`), create `spec/changes/<change-slug>/`, and **move `spec/grill.md` (when present) into `spec/changes/<change-slug>/grill.md`** (`git mv` if tracked, `mv` if untracked — never `rm`) so `spec/grill.md` is freed for future interviews and the Q&A record travels with the change. *(If the user explicitly splits one large `spec/grill.md` across multiple sequential changes, copy the relevant decisions into `spec/changes/<change-slug>/grill.md` and keep only the remaining unplanned scope in `spec/grill.md` until the last slice consumes it.)* Warn the user if another active change already targets the same `<domain>/<capability>.md`.
   - **Revising an existing plan**: Inspect active directories under `spec/changes/` (excluding `archive/`), auto-selecting if only one exists or asking if ambiguous; re-read its `grill.md` (if present), `proposal.md`, `specs/**`, and `tasks.md`, and reconcile them bidirectionally.

### 2. Compile All Decisions into `spec/changes/<change-slug>/`

Compile **100% of settled decisions** from `grill.md` so zero required rules or global updates remain solely inside `grill.md`. Write only these plan artifacts in American English inside `spec/changes/<change-slug>/` (preserve `grill.md` if present; never create `design.md` or extra files):

#### (1) `proposal.md` — Concise Admin Triage Brief
Keep the narrative summary tight (`<= 25 lines`, referencing `specs/` rather than duplicating requirement clauses):
- `## Why`: Problem statement and intended outcome in 2 to 4 sentences.
- `## Affected Capabilities`: List every `<domain>/<capability>.md` path being created, modified, or `(retired)` — or state `None` (when zero capability behavior changes, such as standalone foundational/constitution setup or pure internal refactors/tooling).
- `## Out of Scope`: Explicit boundaries excluded from this change.
- `## Global Updates` *(optional — include ONLY when `OVERVIEW.md` or `CONSTITUTION.md` is initialized or amended; exempt from the 25-line summary cap)*: Exact proposed additions or edits for `spec/OVERVIEW.md` (`Mission & Positioning`, `Ubiquitous Language` terms + `_Avoid_` synonyms) and/or `spec/CONSTITUTION.md` (`Tech Stack & Dependency Allowlist` packages, `Architectural & Security Redlines`, `Product Taste` rules).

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
- **For changes touching code, tests, or tooling**: Required. Break implementation into numbered `- [ ]` checkboxes (`- [ ] 1.1 ...`, with at most 3 to 5 lines of optional public test-seam notes at the top). Every checkbox cuts an end-to-end vertical slice (`input -> logic -> automated behavioral test` at the public seam) and states its concrete verification check.
- **For zero-code global updates** (`Affected Capabilities: None` and `## Global Updates` present with zero repository code changes, such as standalone Day-0 foundation setup): Omit `tasks.md` so Gate-1 approval routes straight to `spec-sync`.

### 3. Agentic Self-Check Before Handoff

Verify directly on disk that: (a) `spec/grill.md` was moved into `spec/changes/<change-slug>/grill.md` (unless holding remaining split scope) and only `proposal.md`, `specs/**`, optional `tasks.md`, and optional `grill.md` exist in the change folder; (b) `Affected Capabilities` matches `specs/**` 1:1; (c) every settled decision in `grill.md` is compiled into `proposal.md` or `specs/**`; (d) `tasks.md` contains `>= 1` `- [ ]` items (or is omitted solely for a zero-code global update); and (e) all prose adheres to the English repository policy.

## Completion Criterion & Gate 1 Stop

1. Share clickable file links and a 3 to 5 line summary in the user's conversation language (highlighting any `## Global Updates` proposed for `OVERVIEW.md` or `CONSTITUTION.md`).
2. **Stop immediately.** Wait for explicit user approval in a new turn before starting `spec-apply` (or `spec-sync` for zero-code global updates), even if the user's earlier prompt asked to build the feature.

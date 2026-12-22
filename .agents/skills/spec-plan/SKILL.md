---
name: spec-plan
description: >-
  Draft or revise a structured change plan under spec/changes/<change-slug>/
  (proposal.md, delta specs/, and tasks.md) before implementation. Use when the
  user confirms settled requirement/interview decisions from spec/grill.md, or
  asks to create, adjust, or revise a proposed change plan or task breakdown
  prior to coding.
---

# Spec Plan

Compile settled decisions into a self-contained **Spec-as-Source** change package under `spec/changes/<change-slug>/`, deriving state directly from disk so planning works seamlessly in fresh stateless sessions. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and project source code strictly read-only during planning.**

## Process

### 1. Check Readiness, Name `<change-slug>` & Consume `spec/grill.md`

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) fresh from disk, plus `spec/grill.md` whenever present (or `spec/changes/<slug>/grill.md` when revising an existing change).
   - **Guard against unaligned sessions**: Read and follow [../spec-grill/SKILL.md](../spec-grill/SKILL.md) before writing plan files if: (a) `spec/grill.md` still lists unresolved `## Open Frontier` items, (b) the request carries unresolved conflicts or unstated assumptions without a completed `grill.md`, or (c) `CONSTITUTION.md` still has `(Pending foundational setup)` placeholders that are not settled in `grill.md`.
2. Create or select `spec/changes/<change-slug>/`:
   - **New change**: Now that scope is settled, choose a clear, action-oriented `kebab-case` `<change-slug>` (e.g., `init-foundation`, `add-session-expiry`), create `spec/changes/<change-slug>/`, and **move `spec/grill.md` (when present) into `spec/changes/<change-slug>/grill.md`** (`git mv` if tracked, `mv` if untracked — never `rm`) so `spec/grill.md` is freed for future interviews and the Q&A record stays with the change. *(If the user explicitly splits one large `spec/grill.md` across multiple sequential changes, copy the relevant decisions into `spec/changes/<change-slug>/grill.md` and keep only the remaining unplanned scope in `spec/grill.md` until the last slice consumes it.)* Warn the user if another active planned change already targets the same `<domain>/<capability>.md`.
   - **Revising an existing plan**: Inspect active planned directories under `spec/changes/` (containing `proposal.md`, excluding `archive/` and any parked `grill.md`-only drafts), auto-selecting if only one exists or asking if ambiguous; re-read its `grill.md` (if present), `proposal.md`, `specs/**`, and `tasks.md`, and reconcile them bidirectionally.

### 2. Compile All Decisions into `spec/changes/<change-slug>/`

Compile **100% of settled decisions** from `grill.md` so zero required rules or global updates remain solely inside `grill.md` or chat history. Write only these plan artifacts in American English inside `spec/changes/<change-slug>/` (preserve `grill.md` if present; never create `design.md` or extra files):

#### (1) `proposal.md` — Change Summary
Keep the summary concise (`<= 25 lines`, referencing `specs/` rather than duplicating requirement clauses):
- `## Why`: Problem statement and intended outcome in 2 to 4 sentences.
- `## Affected Capabilities`: List every `<domain>/<capability>.md` path being created, modified, or `(retired)` — or state `None` (when zero capability behavior changes, such as standalone foundational/constitution setup or internal refactors/tooling).
- `## Out of Scope`: Explicit boundaries excluded from this change.
- `## Global Updates` *(optional — include ONLY when `OVERVIEW.md` or `CONSTITUTION.md` is initialized or amended; exempt from the 25-line summary cap)*: Exact proposed additions or edits for `spec/OVERVIEW.md` (`Mission & Positioning`, `Glossary`) and/or `spec/CONSTITUTION.md` (`Tech Stack & Dependency Allowlist`, `Architectural & Security Boundaries`, `Conventions & Taste`). **Never modify `CONSTITUTION.md` or introduce dependencies outside its allowlist without listing them here for explicit user approval.**

#### (2) `specs/<domain>/<capability>.md` — 1:1 Mirrored Behavioral Deltas
Maintain an exact **1:1 set match** between paths listed in `Affected Capabilities` and `.md` files under `spec/changes/<change-slug>/specs/` (zero files when `Affected Capabilities` is `None`). Name files for durable business capabilities rather than ticket verbs, and record every incremental user requirement or bug-fix rule so any LLM building from `spec/` satisfies all required behavior without regressing past feedback:
- **New capability**: Draft the standard sections, naming each rule with a stable `### <Requirement Name>` subheading:
  1. `## Purpose & Scope` (what it owns and excludes)
  2. `## Concepts & State` (optional: required state transitions, roles, permissions, external contracts)
  3. `## Requirements & Scenarios` (normative `SHALL`/`MUST` rules under `### <Requirement Name>`, each paired with observable `WHEN ... -> THEN ...` scenarios covering normal and error paths)
  4. `## UX & Taste Constraints` (optional: required copy, interaction constraints)
- **Modified capability**: Read `spec/specs/<domain>/<capability>.md` in full first. Include any updated `## Purpose & Scope`, `## Concepts & State`, or `## UX & Taste Constraints` sections if changed, plus `## ADDED Requirements`, `## MODIFIED Requirements`, and/or `## REMOVED Requirements` matching existing `### <Requirement Name>` headings verbatim (note `Replaces: ### <Old Name>` when renaming). Omit untouched rules.
- **Retired capability**: Mark `(retired)` in `proposal.md` and list all retired rules under `## REMOVED Requirements` so verification confirms their removal.
- **Intent vs. Freedom Boundary**: Capture all required logic, external contracts, user-confirmed technical constraints, and bug-fix expectations completely while leaving unconstrained visual design, UI layout, file paths, and internal implementation choices free within `CONSTITUTION.md` bounds.

#### (3) `tasks.md` — Implementation Checklist
- **For changes touching code, tests, or tooling**: Required. Break the work into ordered `- [ ]` checkboxes (`- [ ] 1.1 ...`) representing clear incremental implementation and verification steps so any stateless session can track progress cleanly from disk.
- **For zero-code spec-only changes** (zero repository code, test, or tooling edits needed — such as standalone Day-0 foundation setup, existing-codebase baseline spec capture, or pure spec/constitution alignment): Omit `tasks.md` so plan approval routes straight to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).

### 3. Self-Check & Commit Before Handoff

1. Verify on disk that: (a) `spec/grill.md` was moved into `spec/changes/<change-slug>/grill.md` (unless holding remaining split scope) and only `proposal.md`, `specs/**`, optional `tasks.md`, and optional `grill.md` exist in the change folder; (b) `Affected Capabilities` matches `specs/**` 1:1; (c) every settled decision in `grill.md` is compiled into `proposal.md` or `specs/**`; (d) `tasks.md` contains `>= 1` `- [ ]` items (or is omitted solely for a zero-code spec-only change); and (e) all prose uses American English.
2. **Create a phase-end Git commit**: Stage only the planning artifacts (`spec/changes/<change-slug>/` and any moved/updated `spec/grill.md`) and create **one clean English Git commit** (e.g., `plan(<change-slug>): draft change package` or `plan(<change-slug>): revise change package`) so the approved plan baseline is cleanly separated in Git history from subsequent `spec-apply` code commits.

## Completion Criterion

1. Share clickable file links and a 3 to 5 line summary in the user's conversation language (highlighting any `## Global Updates` proposed for `OVERVIEW.md` or `CONSTITUTION.md`).
2. **Stop immediately** and ask the user to approve the plan before implementation (or before syncing to `spec/` for a zero-code spec-only change), even if the user's earlier prompt asked to build the feature.

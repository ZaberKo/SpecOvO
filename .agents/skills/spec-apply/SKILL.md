---
name: spec-apply
description: >-
  Implement and verify an approved spec/changes/<change-slug>/ plan. Use when
  the user approves a plan with pending `- [ ]` tasks, requests revisions on an
  active change, or invokes "spec-apply".
---

# Spec Apply

Implement an approved `spec/changes/<change-slug>/` package against baseline `spec/` overlaid with `spec/changes/<change-slug>/`. **Leave `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` strictly untouched until `spec-sync`.**

## Process

### 1. Stateless Change Selection & Disk Read

1. **Select the change**: If not explicitly named, inspect active directories under `spec/changes/` (excluding `archive/`):
   - Auto-select if only one active change exists (announce `Using change: <change-slug>`).
   - If multiple active changes exist, list them (most recently modified first, with `done/total` task counts) and ask the user to choose.
   - If zero planned changes exist (e.g., only an unplanned `spec/grill.md` draft exists), stop and route to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) or [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
2. **Read fresh from disk & verify plan integrity** (never rely on conversation memory or raw `grill.md` notes for uncompiled rules):
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), and the change's `proposal.md` (treating any approved `## Global Updates` as active rules for this change), `specs/**`, and `tasks.md`.
   - If the folder contains only `grill.md` without `proposal.md`, stop and tell the user it is still a parked `spec-grill` draft.
   - If `proposal.md` is an approved **zero-code global update** (`tasks.md` omitted, `Affected Capabilities: None`, `## Global Updates` present), no code build applies — route directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
   - Otherwise confirm `proposal.md`'s `Affected Capabilities` matches `specs/**` 1:1 and `tasks.md` contains `>= 1` valid `- [ ]` or `- [x]` items.
   - Inspect `git status` and run existing checks/tests once (when present) to orient on the current working tree. If unexpected unrelated dirty files conflict with the work, pause and ask the user rather than resetting worktree state.
3. **Coherent Revisions vs. Design Freedom**:
   - **Boundary check**: If implementation hits a requirement ambiguity/conflict, or needs a dependency/rule exception outside **both** `spec/CONSTITUTION.md` **and** `proposal.md` `## Global Updates`, **pause and ask the user** before introducing it.
   - **Capture feedback on disk first**: Whenever the user supplies mid-flight clarifications, bug reports, dependency approvals, or revision requests, update `proposal.md` (including `## Global Updates` when approved) <-> `specs/**` <-> `tasks.md` inside `spec/changes/<change-slug>/` **FIRST** (updating the spec delta and adding or unchecking affected `- [ ]` tasks) before editing code.
   - **Design freedom**: Decide unconstrained visual layout, UI styling, and internal structure directly in code within constitution bounds, without padding `specs/**`.

### 2. Execute `tasks.md` Checkpoints

Loop through pending `- [ ]` tasks in `tasks.md` in order (when `0` `- [ ]` tasks remain out of `>= 1` `- [x]` items, proceed directly to Step 3):

1. **Implement & Verify**: Implement the task and write/update automated tests or checks covering its required behavior (implementation-first or test-first as appropriate for the task).
2. **Run Checks**: Run the relevant tests, typecheck, and linter to confirm passing status.
3. **Checkbox & Commit Discipline**: Mark a task `- [x]` in `tasks.md` **ONLY** when its implementation and verification pass — never for partial or deferred work. Create a clean atomic Git commit after each completed task (`<change-slug>: <task summary>`) so any future stateless session resumes from a clean checkpoint.

### 3. Final Spec & Ledger Verification

Once every item in `tasks.md` is `- [x]`:

1. Run the full test, typecheck, and lint suite (plus any relevant CLI/runtime verification) to confirm zero regressions.
2. Walk through `proposal.md` and `specs/**` line by line:
   - Confirm every new, `ADDED`, and `MODIFIED` requirement/scenario is implemented and verified, and every `REMOVED` requirement is genuinely removed.
   - Confirm every enforced user rule or mid-flight bug fix is recorded in `specs/**` (or `proposal.md` `## Global Updates`), and no settled decision from `grill.md` (if present) was accidentally omitted.
   - Confirm all dependencies appear in `spec/CONSTITUTION.md` or `proposal.md` `## Global Updates`, repository text adheres to American English, and `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` remain untouched prior to `spec-sync`.

## Completion Criterion

Report concisely in the user's conversation language:
1. Summary of completed changes and how the spec scenarios were verified (plus any external boundary that requires manual checking, if applicable).
2. **Stop immediately** and wait for user acceptance before running `spec-sync`.

---
name: spec-apply
description: >-
  Vertical-slice TDD builder and two-axis black-box verifier for an approved
  spec/changes/<change-slug>/ plan. Use when the user approves a plan with
  pending `- [ ]` tasks, requests in-flight or Gate-2 revisions on an active
  change, or invokes "spec-apply".
---

# Spec Apply

Execute an approved `spec/changes/<change-slug>/` package via vertical-slice TDD and verify the current live repository state through fresh-context referee subagents. **Leave living specs under `spec/specs/`, `spec/CONSTITUTION.md`, and `spec/changes/archive/` untouched until `spec-sync`.**

## Process

### 1. Stateless Change Selection & Disk Read

1. **Select the change**: If not explicitly named, inspect active directories under `spec/changes/` (excluding `archive/`):
   - Auto-select if only one active change exists (announce `Using change: <change-slug>`).
   - If multiple active changes exist, list them (most recently modified first, with `done/total` task counts) and ask the user to choose.
2. **Read fresh from disk & verify plan integrity** (never rely on conversation memory):
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), the change's `proposal.md`, `specs/**`, `tasks.md`, and [references/engineering-discipline.md](./references/engineering-discipline.md).
   - If the change folder contains only `grill.md` without `proposal.md` and `tasks.md`, stop and tell the user the change is still an unplanned `spec-grill` draft (route to `spec-grill` or `spec-plan`). Otherwise confirm `proposal.md`'s `Affected Capabilities` matches `specs/**` 1:1 and `tasks.md` contains `>= 1` valid `- [ ]` or `- [x]` items.
   - Inspect `git status` and run existing tests/checks once (when a test runner exists) to orient on the current working tree. If unexpected unrelated dirty files conflict with the work, pause and ask the user rather than resetting worktree state.
3. **Coherent Revisions vs. Design Freedom**:
   - **Redline check**: If implementation hits a requirement ambiguity/conflict, or needs a dependency/redline exception outside **both** `CONSTITUTION.md` **and** the Gate-1-approved `L3` items declared in `proposal.md`, **pause and ask the user** (escalate new `L3` requests for explicit approval).
   - **Capture feedback on disk first**: Whenever the user supplies mid-flight clarifications, bug reports, or Gate-2 revision requests, reconcile `proposal.md` <-> `specs/**` <-> `tasks.md` on disk **FIRST** (updating the spec delta and adding or unchecking affected `- [ ]` tasks) before editing code.
   - **Design freedom**: Decide unconstrained visual layout, UI styling, and internal structure directly in code within `CONSTITUTION.md` bounds, without padding `specs/**`.

### 2. Drive Vertical-Slice Red -> Green Cycles

Loop through pending `- [ ]` tasks in `tasks.md` in order (when `0` `- [ ]` tasks remain out of `>= 1` `- [x]` items, proceed directly to Step 3):

1. **Red -> Green**: Write a failing behavioral test at the agreed public seam first, then write the minimal implementation required to pass it.
2. **Deterministic Checks**: Run the relevant tests, typecheck, and linter after each slice to confirm green status.
3. **Strict Checkbox & Commit Discipline**: Mark a task `- [x]` in `tasks.md` **ONLY** when its full specified behavior and verification pass — never for partial or deferred work. Create a clean atomic Git commit after each completed slice (`<change-slug>: <slice summary>`) so any future stateless session resumes from a clean checkpoint.

### 3. Athlete / Referee Separation: Live-State Verification

Once every item in `tasks.md` is `- [x]` and the full test/typecheck/lint suite is green:

- For **`L2` and `L3` changes** (or any `L1` change touching user-visible logic): Read [references/verification-axes.md](./references/verification-axes.md) in full and dispatch **Referee A** and **Referee B** in parallel via `invoke_subagent` (`TypeName: "self"`, fresh context windows, zero implementation narrative passed).
- For **trivial `L1` copy/internal-cleanup changes**: Either dispatch a single fresh-context referee (`TypeName: "self"`) covering both axes from [references/verification-axes.md](./references/verification-axes.md), or run both axes if any doubt exists.

If any referee reports a Spec/Regression/Scope failure or a Referee B **Hard Violation**, fix it, run deterministic checks, commit, and re-verify both axes with fresh referee runs whenever production source changed, until zero failures and zero Hard Violations remain.

## Completion Criterion & Gate 2 Stop

Present a **concise, zero-code-diff acceptance brief** to the user (in the user's conversation language):

1. **Spec Scenario Evidence**: Plain-language summary of how each core requirement was black-box verified on the live codebase, with real command outputs or a one-command way for the user to try it.
2. **Two-Axis Referee Verdict**: Separate status for the Spec/Black-Box axis (including regression checks) and the Constitution/Standards axis (plus any non-blocking Judgment Calls worth noting).
3. **Residual Manual Boundaries**: Honest disclosure of any external boundary that could not be exercised locally (or "None").

**Stop immediately** and wait for the user's decision (`spec-sync` on acceptance, `spec-apply` for minor scope/bug tweaks, or `spec-reflect` if the user flags an agent mistake or taste breach).

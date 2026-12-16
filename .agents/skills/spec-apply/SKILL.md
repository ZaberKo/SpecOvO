---
name: spec-apply
description: >-
  Implement, resume, or revise code and tests for an approved change plan in
  spec/changes/<change-slug>/. Use when the user approves a proposed plan to
  start coding, asks to continue unfinished tasks in tasks.md, or reports bugs,
  test failures, or revision feedback on an active unarchived change before
  final acceptance.
---

# Spec Apply

Implement an approved `spec/changes/<change-slug>/` package against baseline `spec/` overlaid with `spec/changes/<change-slug>/`, deriving active progress directly from disk (`tasks.md` `- [ ]`/`- [x]` and `git status`/`git log`) rather than prior chat memory. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` strictly read-only until `spec-sync`.**

## Process

### 1. Stateless Change Selection & Disk Read

1. **Select the change**: If not explicitly named, inspect active directories under `spec/changes/` (excluding `archive/`):
   - Auto-select if only one active change exists (announce `Using change: <change-slug>`).
   - If multiple active changes exist, list them (most recently modified first, with `done/total` task counts) and ask the user to choose.
   - If zero planned changes exist, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) (if `spec/grill.md` is already converged and confirmed) or [../spec-grill/SKILL.md](../spec-grill/SKILL.md) (for new/unfinished requests).
2. **Read fresh from disk & verify plan integrity** (never rely on raw `grill.md` notes for uncompiled rules):
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), and the change's `proposal.md` (treating any approved `## Global Updates` as active rules for this change), `specs/**`, and `tasks.md`.
   - If the folder contains only `grill.md` without `proposal.md`, stop and tell the user it is still a parked `spec-grill` draft.
   - If `proposal.md` is an approved **zero-code global update** (`tasks.md` omitted, `Affected Capabilities: None`, `## Global Updates` present), read and execute [../spec-sync/SKILL.md](../spec-sync/SKILL.md) immediately.
   - Otherwise confirm `proposal.md`'s `Affected Capabilities` matches `specs/**` 1:1 and `tasks.md` contains `>= 1` valid `- [ ]` or `- [x]` items.
   - Inspect `git status` and run existing checks/tests once (when present) to orient on the current working tree. If unexpected unrelated dirty files conflict with the work, pause and ask the user rather than resetting worktree state.
3. **Coherent Revisions vs. Design Freedom**:
   - **Boundary check**: If implementation hits a requirement ambiguity/conflict, or needs a dependency/rule exception outside **both** `spec/CONSTITUTION.md` **and** `proposal.md` `## Global Updates`, **pause and ask the user** before introducing it.
   - **Capture feedback on disk first (Spec-as-Source Completeness)**: Whenever the user supplies mid-flight clarifications, bug reports, dependency approvals, or revision requests, update `proposal.md` (including `## Global Updates` when approved) <-> `specs/**` <-> `tasks.md` inside `spec/changes/<change-slug>/` **FIRST** (updating the spec delta and adding or unchecking affected `- [ ]` tasks) before editing code, so zero required logic ever lives solely in code or chat history.
   - **Design freedom**: Decide unconstrained visual layout, UI styling, and internal structure directly in code within constitution bounds, without padding `specs/**`.

### 2. Execute `tasks.md` Checkpoints

Loop through pending `- [ ]` tasks in `tasks.md` in order (when `0` `- [ ]` tasks remain out of `>= 1` `- [x]` items, proceed directly to Step 3):

1. **Implement & Verify**: Implement the task and write/update automated tests or checks covering its required behavior (implementation-first or test-first as appropriate for the task).
2. **Run Checks**: Run the relevant tests, typecheck, and linter to confirm passing status.
3. **Checkbox & Commit Discipline**: Mark a task `- [x]` in `tasks.md` **ONLY** when its implementation and verification pass — never for partial or deferred work. Create a clean atomic Git commit after each completed task (`<change-slug>: <task summary>`) so any future stateless session resumes from a clean checkpoint.

### 3. Independent Subagent Verification

Once every item in `tasks.md` is `- [x]` and deterministic checks pass, launch **one** fresh-context verifier subagent via `invoke_subagent` (`TypeName: "self"`). Pass **only** file pointers (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/changes/<change-slug>/`, affected `spec/specs/**`) and the change's `git diff`/`git log` range — zero implementation narrative — along with these rules:

- **Non-mutation**: Do NOT edit, stage, or commit any workspace files; keep temporary probe scripts/data strictly under `/tmp` and clean up background processes before returning.
- **Two-part report** (separating blocking **`Must Fix`** findings from non-blocking **`Notes`** in each section):
  1. **`## 1. Spec & Ledger Verification`**:
     - **Live scenario proof**: Run tests/checks and exercise the real changed surface (CLI/API/UI/module) against `specs/**` normal and error scenarios; check baseline `spec/specs/**` to confirm `REMOVED` behaviors are genuinely gone; mark external boundaries that cannot run locally as `Not verified (<reason>)` rather than passing.
     - **Compliance & completeness**: Verify zero `Out of Scope` creep, zero dependencies outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, zero premature edits to `spec/OVERVIEW.md`, `CONSTITUTION.md`, or `spec/specs/**`, and confirm every enforced business rule, mid-flight fix, or settled `grill.md` decision is recorded in `specs/**` or `proposal.md` (without penalizing unconstrained UI/visual or internal implementation choices).
  2. **`## 2. Code & Test Quality`**:
     - **Hidden defects**: Swallowed errors, unhandled boundary inputs, or resource/process leaks missed by happy-path tests.
     - **Test validity**: Flag tautological assertions or over-mocked tests that only test mocks rather than real behavior.
     - **Anti-slop & coherence**: Flag duplicated logic where existing repo utilities apply, dead code or debug leftovers, and speculative abstractions not needed by the current spec.

Wait for the subagent's report. Fix every **`Must Fix`** finding, re-run checks, and commit cleanly (re-running verification if substantive source code changed) before reporting to the user.

## Completion Criterion

Report concisely in the user's conversation language:
1. Summary of completed changes and the independent subagent verification verdict.
2. Any `Not verified` external boundaries requiring manual check (and any notable non-blocking `Notes`, if present).
3. **Stop immediately** and ask the user to confirm acceptance before syncing `spec/` and archiving the change.

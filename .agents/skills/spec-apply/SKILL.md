---
name: spec-apply
description: >-
  Use this skill when the user approves a change plan under spec/changes/ and
  asks to build, execute, or apply it, or invokes "spec-apply". Drives
  vertical-slice TDD against tasks.md, then dispatches independent fresh-context
  subagents for two-axis black-box verification before reporting evidence.
---

# Spec Apply

Execute an approved `spec/changes/<change-slug>/` package via vertical-slice TDD and verify the current live repository state through independent fresh-context referee subagents. **Never mutate living specs under `spec/specs/` or archive the change before explicit user acceptance.**

## Process

### 1. Stateless Change Selection & Disk Read

1. **Select the change**: If not explicitly named by the user, run `python3 .agents/scripts/spec_check.py status`:
   - Auto-select if only one active change exists under `spec/changes/` (announce `Using change: <change-slug>`).
   - If multiple active changes exist, present them (most recently modified first, with `done/total` task progress) and ask the user to choose.
2. **Validate plan & read fresh from disk** (never rely on conversation memory; files may have been edited since an earlier run):
   - Run `python3 .agents/scripts/spec_check.py gate <change-slug> --phase apply` (pause and repair/report if required plan files are incomplete).
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), the change's `proposal.md`, `specs/**`, `tasks.md`, and [references/engineering-discipline.md](./references/engineering-discipline.md).
   - Inspect `git status` and run existing tests/checks once to orient on the current working tree before making edits (if unexpected unrelated dirty files conflict with the work, pause and ask the user; never run destructive Git resets).
3. **Coherent Mid-Flight Updates vs. Design Freedom**:
   - If implementation hits a dependency need outside `CONSTITUTION.md` or a requirement conflict/ambiguity, **pause and ask the user**.
   - Whenever the user provides mid-flight clarifications, bug reports, or revision feedback, reconcile `proposal.md` <-> `specs/**` <-> `tasks.md` on disk **FIRST** (updating the spec delta and adding/unchecking affected `- [ ]` tasks) before editing code, so user feedback is never trapped solely in code or chat.
   - For unconstrained details (e.g., visual layout, UI styling, internal structure) not restricted by `specs/**` or `CONSTITUTION.md`, exercise good judgement directly without padding `specs/**`.

### 2. Drive Vertical-Slice Red -> Green Cycles

Loop through pending `- [ ]` tasks in `tasks.md` in order (if `0` pending tasks remain, proceed directly to Step 3):

1. **Red -> Green**: Write a failing behavioural test at the agreed public seam first, then write the minimal implementation required to pass it. Avoid speculative code.
2. **Deterministic Checks**: Run the relevant tests, typecheck, and linter after each slice to ensure everything stays green.
3. **Strict Checkbox & Commit Discipline**: Mark a task `- [x]` in `tasks.md` **ONLY** when its full specified behaviour and verification pass — never mark `- [x]` for partial or deferred work. Create a clean atomic Git commit after each completed slice (`<change-slug>: <slice summary>`) so any future stateless agent starts from a clean checkpoint.

### 3. Athlete / Referee Separation: Live-State Two-Axis Verification

Once `python3 .agents/scripts/spec_check.py gate <change-slug> --phase sync` confirms `0` pending tasks and the full test/typecheck/lint suite is green, read [references/verification-axes.md](./references/verification-axes.md) and call `invoke_subagent` to launch **two parallel referee subagents, each with a fresh context window**, evaluating the **current repository state**:

- **Context Hygiene**: Pass ONLY file pointers (`spec/CONSTITUTION.md`, `spec/OVERVIEW.md`, `spec/changes/<change-slug>/`, `spec/specs/`). Never pass your implementation narrative or excuses.
- **Referee A — Spec & Adversarial Black-Box Axis**: Exercises every `ADDED`/`MODIFIED` scenario live by **actually running commands, scripts, or black-box checks**, confirms `REMOVED` behaviours are genuinely gone, and checks `Out of Scope`, feedback capture, and regressions — while respecting unconstrained UI/implementation freedom.
- **Referee B — Constitution & Engineering Standards Axis**: Audits the current codebase and touched modules/dependencies against `CONSTITUTION.md`, `OVERVIEW.md` glossary, English-only policy, and code/test smell baselines.

If either referee reports verified defects, fix them, commit, and re-run a fresh referee check until zero critical issues remain.

## Completion Criterion & Gate 2 Stop

Present a **concise, zero-code-diff acceptance brief** to the user (in the user's conversation language):

1. **Spec Scenario Evidence**: Plain-language summary of how each core requirement was black-box verified on the live codebase, with real command outputs or a one-command way for the user to try it.
2. **Two-Axis Referee Verdict**: Separate status for the Spec/Black-Box axis (including regression checks) and the Constitution/Standards axis.
3. **Residual Manual Boundaries**: Honest disclosure of any external boundary that could not be exercised locally (or "None").

**Stop immediately** and wait for the user's acceptance decision (to trigger `spec-sync` or `spec-reflect`).

---
name: spec-apply
description: >-
  Use this skill when the user approves a change plan under spec/changes/ and
  asks to build, execute, or apply it, or invokes "spec-apply". Drives
  vertical-slice TDD against tasks.md, then dispatches independent fresh-context
  subagents for two-axis black-box verification before reporting evidence.
---

# Spec Apply

Execute an approved `spec/changes/<change-slug>/` package via vertical-slice TDD and verify the result through independent fresh-context referee subagents. **Never mutate living specs under `spec/specs/` or archive the change before explicit user acceptance.**

## Process

### 1. Stateless Pickup, Contract & Guardrails

1. Resolve the target `spec/changes/<change-slug>/` (ask the user if multiple active changes exist and the target is ambiguous).
2. Read in full from disk (never rely on prior chat memory):
   - [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) (enforce canonical domain vocabulary in types, modules, and fields)
   - [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) (enforce dependency allowlist, architectural redlines, and taste standards)
   - The change's `proposal.md`, `specs/**`, and `tasks.md`
   - [references/engineering-discipline.md](./references/engineering-discipline.md) (deep modules, seams, and TDD anti-patterns)
3. **Reconcile Mid-Flight State (Shift-Worker Handoff)**: Inspect `git status`, `git log -n 5`, `tasks.md`, and run existing checks before editing:
   - If the working tree is clean and checks pass, resume directly at the first unchecked `- [ ]` item.
   - If a prior stateless run stopped mid-slice (uncommitted edits, failing test, or an indented `> Handoff:` note under the active `- [ ]`), inspect `git diff` against that slice's goal and complete or fix it cleanly (never run destructive Git history/worktree resets).
4. **Capture Incremental Feedback, Exercise Freedom Elsewhere**:
   - If implementation hits a dependency need outside `CONSTITUTION.md` or a genuine requirement conflict/ambiguity, **pause and ask the user**. Whenever the user gives mid-flight requirement clarifications or bug/behaviour feedback, **record that required rule in `spec/changes/<change-slug>/specs/**` FIRST** before coding so user feedback is never trapped solely in code or chat.
   - For unconstrained details (e.g., visual layout, UI styling, internal structure) not restricted by `specs/**` or `CONSTITUTION.md`, exercise good judgement directly without padding `specs/**`.

### 2. Drive Vertical-Slice Red -> Green Cycles

Work through `tasks.md` from the first unchecked item (`- [ ]`) in dependency order:

1. **Red -> Green**: Write a failing behavioural test at the agreed public seam first, then write the minimal implementation required to pass it. Avoid speculative code.
2. **Deterministic Checks**: Run the relevant tests, typecheck, and linter after each slice to ensure everything stays green.
3. **Atomic Slice Checkpoint**: Immediately after a slice passes verification, mark it `- [x]` in `tasks.md` (removing any resolved `> Handoff:` note) and create an **atomic Git commit** (`<change-slug>: <slice summary>`) so every `[x]` on disk maps to a clean, green commit.
4. **Handoff on Pause**: Whenever you must pause mid-slice (blocked on human input or external constraint), write a concise indented `> Handoff: <what was tried and what blocks next>` line directly under that `- [ ]` item in `tasks.md`.

### 3. Athlete / Referee Separation: Independent Two-Axis Verification

Once every checkbox in `tasks.md` is `- [x]` and the full test/typecheck/lint suite is green, read [references/verification-axes.md](./references/verification-axes.md) and call `invoke_subagent` to launch **two parallel referee subagents, each with a fresh context window**:

- **Context Hygiene**: Pass ONLY file pointers (`spec/CONSTITUTION.md`, `spec/OVERVIEW.md`, `spec/changes/<change-slug>/`, `spec/specs/`, and the Git diff/working tree scope). Never pass your implementation narrative or excuses.
- **Referee A — Spec & Adversarial Black-Box Axis**: Exercises every `WHEN -> THEN` scenario and probes edge cases by **actually running commands, scripts, or black-box checks** (findings or approvals without live execution output do not count). Checks for missing/broken requirements, `Out of Scope` violations, unrecorded user feedback, and regressions — while respecting the agent's freedom on unconstrained UI/implementation choices.
- **Referee B — Constitution & Engineering Standards Axis**: Audits the diff against `CONSTITUTION.md` (dependency allowlist, architectural redlines, taste rules, glossary naming) and code/test smell baselines.

If either referee reports verified defects, fix them and re-run a fresh referee check until zero critical issues remain. Once both pass, append a compact `## Verification` section at the bottom of `tasks.md` (recording the verified `HEAD` commit SHA, commands executed, and Referee A/B pass summary) and commit it so any subsequent stateless session has on-disk verification proof.

## Completion Criterion & Gate 2 Stop

Present a **concise, zero-code-diff acceptance brief** to the user (in the user's conversation language):

1. **Spec Scenario Evidence**: Plain-language summary of how each core requirement was black-box verified, with real command outputs or a one-command way for the user to try it.
2. **Two-Axis Referee Verdict**: Separate status for the Spec/Black-Box axis (including regression checks) and the Constitution/Standards axis.
3. **Residual Manual Boundaries**: Honest disclosure of any external boundary that could not be exercised locally (or "None").

**Stop immediately** and wait for the user's acceptance decision (to trigger `spec-sync` or `spec-reflect`).

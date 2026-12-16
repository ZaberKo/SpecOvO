---
name: implement
description: >-
  Use this skill when the user approves a change under spec/changes/ and asks
  to build, execute, or implement it. Drives vertical-slice TDD implementation
  against tasks.md, then dispatches independent fresh-context subagents for
  two-axis black-box verification before presenting human-readable evidence.
---

# Implement

Execute an approved `spec/changes/<change-slug>/` package via vertical-slice TDD and verify the result through independent fresh-context referee subagents. **Never mutate living specs under `spec/specs/` or archive the change before explicit user acceptance.**

## Process

### 1. Load Contract & Guardrails

1. Resolve the target `spec/changes/<change-slug>/` (ask the user if multiple active changes exist and the target is ambiguous).
2. Read in full:
   - [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) (enforce canonical domain vocabulary in types, modules, and fields)
   - [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) (enforce dependency allowlist, architectural redlines, and taste standards)
   - The change's `proposal.md`, `specs/**`, `tasks.md` (and `design.md` if present)
   - [references/engineering-discipline.md](./references/engineering-discipline.md) (deep modules, seams, and TDD anti-patterns)
3. **Hard Stop on Redline Breaches**: If implementation reveals a need for a dependency outside `CONSTITUTION.md` or forces observable behaviour to diverge from `specs/**`, **pause immediately and ask the user** rather than improvising around the spec.

### 2. Drive Vertical-Slice Red -> Green Cycles

Work through `tasks.md` from the first unchecked item (`- [ ]`) in dependency order:

1. **Red -> Green**: Write a failing behavioural test at the agreed public seam first, then write the minimal implementation required to pass it. Avoid speculative code.
2. **Deterministic Checks**: Run the relevant tests, typecheck, and linter after each slice to ensure everything stays green.
3. **Live Progress Tracking**: Mark the completed item `- [x]` in `tasks.md` immediately after verification passes so `tasks.md` always reflects real progress.

### 3. Athlete / Referee Separation: Independent Two-Axis Verification

Once every checkbox in `tasks.md` is `- [x]` and the full test/typecheck/lint suite is green, read [references/verification-axes.md](./references/verification-axes.md) and call `invoke_subagent` to launch **two parallel referee subagents, each with a fresh context window**:

- **Context Hygiene**: Pass ONLY file pointers (`spec/CONSTITUTION.md`, `spec/OVERVIEW.md`, `spec/changes/<change-slug>/`, `spec/specs/`, and the Git diff/working tree scope). Never pass your implementation narrative or excuses.
- **Referee A — Spec & Adversarial Black-Box Axis**: Exercises every `WHEN -> THEN` scenario and probes edge cases by **actually running commands, scripts, or black-box checks** (findings or approvals without live execution output do not count). Checks for missing/broken requirements, unauthorized scope creep, and regressions.
- **Referee B — Constitution & Engineering Standards Axis**: Audits the diff against `CONSTITUTION.md` (dependency allowlist, architectural redlines, taste rules, glossary naming) and code/test smell baselines.

If either referee reports verified defects, fix them and re-run a fresh referee check until zero critical issues remain.

## Completion Criterion & Gate 2 Stop

Present a **concise, zero-code-diff acceptance brief** to the user (in the user's conversation language):

1. **Spec Scenario Evidence**: Plain-language summary of how each core requirement was black-box verified, with real command outputs or a one-command way for the user to try it.
2. **Two-Axis Referee Verdict**: Separate status for the Spec/Black-Box axis (including regression checks) and the Constitution/Standards axis.
3. **Residual Manual Boundaries**: Honest disclosure of any external boundary that could not be exercised locally (or "None").

**Stop immediately** and wait for the user's acceptance decision (to trigger `archive` or `correct`).

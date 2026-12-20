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
   - If `proposal.md` is an approved **zero-code global update** (`tasks.md` omitted, `Affected Capabilities: None`, `## Global Updates` present) or an approved **`spec-bootstrap` baseline capture** (`initialize-baseline-spec` with all `- [x]` baseline checks and zero code tasks), read and execute [../spec-sync/SKILL.md](../spec-sync/SKILL.md) immediately.
   - Otherwise confirm `proposal.md`'s `Affected Capabilities` matches `specs/**` 1:1 and `tasks.md` contains `>= 1` valid `- [ ]` or `- [x]` items.
   - Inspect `git status` and run existing checks/tests once (when present) to orient on the current working tree. If unexpected unrelated dirty files conflict with the work, pause and ask the user rather than resetting worktree state.
3. **Coherent Revisions vs. Design Freedom**:
   - **Boundary check**: If implementation hits a requirement ambiguity/conflict, or needs a dependency/rule exception outside **both** `spec/CONSTITUTION.md` **and** `proposal.md` `## Global Updates`, **pause and ask the user** before introducing it.
   - **Capture feedback on disk first (Spec-as-Source Completeness)**: Whenever the user supplies mid-flight clarifications, bug reports, dependency approvals, or revision requests, update `proposal.md` (including `## Global Updates` when approved) <-> `specs/**` <-> `tasks.md` inside `spec/changes/<change-slug>/` **FIRST** (updating the spec delta and adding or unchecking affected `- [ ]` tasks) before editing code, so zero required logic ever lives solely in code or chat history.
   - **Design freedom**: Decide unconstrained visual layout, UI styling, and internal structure directly in code within constitution bounds, without padding `specs/**`.

### 2. Execute `tasks.md` Checkpoints

Work through pending `- [ ]` tasks in `tasks.md` in order (when `0` `- [ ]` tasks remain out of `>= 1` `- [x]` items and `git status` is clean, proceed directly to Step 3):

1. **Implement & Verify**: Implement the work at the root-cause boundary (migrating all internal callers without leaving dead compatibility shims) and write/update automated tests or checks covering its required behavior (implementation-first or test-first as appropriate).
2. **Run Checks**: Run the relevant tests, typecheck, and linter to confirm passing status.
3. **Checkbox & Multi-Commit Discipline**: Mark a task `- [x]` in `tasks.md` **ONLY** when its implementation and verification pass — never for partial or deferred work. Clean the diff before committing (strip debug leftovers and narrating task comments such as `// Task 1.2`). Organize `spec-apply` into **multiple cohesive Git commits at natural, verified checkpoints** (rather than one giant end-of-run commit or rigid micro-commits for trivial sub-steps): group tightly coupled small tasks when appropriate, give substantial tasks, mid-flight spec revisions, and post-verification fixes their own dedicated commits, and always stage the matching `tasks.md` `- [x]` updates in the same passing commit (`<change-slug>: <checkpoint summary>`) so disk checkboxes and Git history stay aligned for stateless handoffs. Ensure `git status` is clean before launching Step 3.

### 3. Independent Subagent Verification (`spec-verify`)

Once every item in `tasks.md` is `- [x]` and deterministic checks pass, launch **one** fresh-context verifier subagent via `invoke_subagent` (`TypeName: "self"`). Pass **only** file pointers (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/changes/<change-slug>/`, affected `spec/specs/**`, and [../spec-verify/SKILL.md](../spec-verify/SKILL.md)) plus the change's `git diff`/`git log` range — zero implementation narrative — and instruct the subagent to read and execute [../spec-verify/SKILL.md](../spec-verify/SKILL.md) in full:

- **Non-mutation & clean tree**: Do NOT edit, stage, or commit workspace files; keep temporary probe scripts and any captured proof outputs strictly under `/tmp/<change-slug>-verify-$RUN_ID/` (outside Git), bind any local test server strictly to `127.0.0.1`, and clean up spawned child processes before returning.
- **Full `spec-verify` protocol**:
  1. **`## 1. Spec & Ledger Verification`**: Direction-aware `ADDED`/`MODIFIED`/`REMOVED`/`RENAMED` coverage, surface-matched live execution (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`), executable blast-radius safety-fact proof, `Implicit Decisions`, and honest `Not verified (<attempted check + unmet prerequisite>)` boundaries.
  2. **`## 2. Code & Test Quality`**: Two-edit behavioral test audit (`break behavior` fails loud; `change internals` stays green), hidden boundary/resource defects, and anti-slop coherence.

Wait for the subagent's report. Fix every **`Must Fix`** finding — and proactively resolve any clear, in-scope, low-risk **`Notes`** (such as duplicated helpers, stale copy, dead code, or missing direct assertions) rather than leaving minor cleanup tails for the user — then re-run checks and commit cleanly. Re-run `spec-verify` in a fresh subagent whenever substantive production logic changed, surfacing a `Note` to the user only when addressing it would expand scope or require a product/design trade-off decision.

## Completion Criterion

Report concisely in the user's conversation language:
1. Summary of completed changes and the independent subagent verification verdict.
2. Any `Not verified` external boundaries requiring manual check, plus any notable `Implicit Decisions` or trade-off `Notes` requiring user input.
3. **Stop immediately** and ask the user to confirm acceptance before syncing `spec/` and archiving the change.

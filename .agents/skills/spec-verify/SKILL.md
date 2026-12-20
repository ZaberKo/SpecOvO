---
name: spec-verify
description: >-
  Independently verify a completed Spec-as-Source implementation in a fresh
  subagent context before user acceptance or spec-sync: check spec ledger and
  REMOVED/RENAMED rules, exercise the real changed surface live, and audit code
  and test quality.
---

# Spec Verify

Act as an independent, fresh-context verifier judging an implementation strictly against the authoritative **Spec-as-Source** ledger ([spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), and `spec/specs/**` overlaid with `spec/changes/<change-slug>/`, excluding `spec/changes/archive/`). **"It compiles" or "mocked unit tests pass" is never sufficient proof.** Never edit, stage, or commit repository files during verification.

## Fresh-Context Isolation

An agent that wrote the code checks what it meant to build, not what it actually shipped:
- Always execute inside **one fresh-context verifier subagent** (`invoke_subagent`, `TypeName: "self"`) receiving **only** disk file pointers and the `git diff`/`git log` range — zero author narrative. (If invoked directly by the user in an author session, delegate the check to a fresh `self` subagent.)
- Keep any temporary probe scripts, scratch data, or disposable runtime state strictly under `/tmp` (binding any local test server strictly to `127.0.0.1`), terminate only child processes spawned by this run, and remove scratch residue so `git status` stays 100% clean.

## Process

### 1. Spec Ledger, Boundary & Delta Coverage Check

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), `spec/changes/<change-slug>/proposal.md` (treating approved `## Global Updates` as active rules), `spec/changes/<change-slug>/specs/**`, and `spec/changes/<change-slug>/tasks.md` (plus `grill.md` if present).
2. **Completeness & Boundary Guards** (any violation is **`Must Fix`**):
   - Every item in `tasks.md` is `- [x]`, `git status` is clean, and `proposal.md` `Affected Capabilities` matches `spec/changes/<change-slug>/specs/**` 1:1.
   - Zero `Out of Scope` feature creep, zero third-party dependencies outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, and zero premature edits to baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, or `spec/changes/archive/`.
   - Every enforced business rule, mid-flight revision, or settled `grill.md` decision is recorded in `specs/**` or `proposal.md` (do not penalize unconstrained UI/visual styling or internal implementation choices within constitution bounds).
3. **Direction-Aware Requirement Checks**:
   - **`ADDED` / `MODIFIED` (and new capabilities)**: Locate real implementation and behavioral test coverage for every `SHALL`/`MUST` clause and `WHEN ... -> THEN ...` normal and error scenario.
   - **`REMOVED` (Inverted Check)**: Read the baseline requirement and scenarios in `spec/specs/<domain>/<capability>.md` first (never search by title alone) and confirm no active code path still delivers the removed behavior.
   - **`RENAMED` (`Replaces:`)**: Confirm observable behavior from the baseline rule still holds under the renamed heading without requiring gratuitous internal identifier renames.
   - **`Affected Capabilities: None` (internal refactor / tooling)**: Verify the stated `proposal.md` outcome works and existing `spec/specs/**` behaviors show zero regressions.

### 2. Live Surface & Blast-Radius Verification

1. **Exercise the Real Surface**: Run the test/typecheck/lint suite AND exercise the real changed surface directly (run the real CLI command, hit the local `127.0.0.1` endpoint and verify persisted state via an independent read, replay real parser/storage inputs, or walk the UI flow against isolated `/tmp` state).
2. **Verify Cross-Caller & Data Safety**: When shared functions, types, wire payloads, or persisted formats changed, execute real code (an integration test or a disposable `/tmp` probe importing the real module) to confirm adjacent callers and existing persisted data remain intact.
3. **Run-Proven Findings & Honest External Boundaries**:
   - Back every code-defect **`Must Fix`** with an executed failing command, live probe, or reproduction output observed during this run (or a concrete `file:line` spec/boundary violation). Never raise speculative "what-if" blockers from passive diff reading alone — probe it in `/tmp` first, and drop it if the code handles it cleanly.
   - Whenever an external boundary cannot execute locally (live third-party credentials, remote webhooks, unavailable hardware/OS capabilities), report `Not verified (<attempted check + exact unmet prerequisite>)` rather than faking a pass with mocks.

### 3. Code & Behavioral Test Quality Audit

1. **Test Validity**: Flag tautological assertions or over-mocked tests that would still pass if the required behavior broke, as well as brittle tests coupled to private helpers instead of observable behavior.
2. **Defects & Anti-Slop**: Flag swallowed errors, unchecked boundary inputs, timer/socket/process leaks, duplicated logic where existing repo utilities apply, dead compatibility code, debug leftovers, and speculative abstractions not needed by the spec.

## Output Format

Return a concise, evidence-backed report separating blocking **`Must Fix`** defects from non-blocking **`Notes`**:

1. **`## 1. Spec & Ledger Verification`**:
   - **`Must Fix`**: Any task, ledger, boundary, or requirement/scenario failures (citing `file:line` and command output).
   - **`Live Proofs & External Boundaries`**: Concrete commands/scenarios verified (including cross-caller safety checks) and any `Not verified (<reason>)` external boundaries.
   - **`Notes`**: Non-blocking spec/ledger observations.
2. **`## 2. Code & Test Quality`**:
   - **`Must Fix`**: Run-proven defects, invalid/tautological tests, security boundary flaws, or resource leaks (citing `file:line` + command output).
   - **`Notes`**: Minor test tightening or cleanup opportunities.

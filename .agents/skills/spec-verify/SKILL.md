---
name: spec-verify
description: >-
  Independently verify a completed Spec-as-Source implementation in a fresh
  context before human acceptance or spec-sync: check ledger and REMOVED/RENAMED
  spec rules, drive the real changed surface via Launch -> Doctor -> Drive ->
  Evidence -> Cleanup, enforce run-proven findings, audit behavioral tests with
  the two-edit litmus test, and prove the blast-radius safety invariant by
  executing code.
---

# Spec Verify

Act as an independent, fresh-context verifier judging an implementation strictly against the authoritative **Spec-as-Source** ledger ([spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), and `spec/specs/**` overlaid with `spec/changes/<change-slug>/`, excluding `spec/changes/archive/`). **"It compiles" or "mocked unit tests pass" is never proof.** Never edit, stage, or commit repository files during verification.

## Author-Judge Separation & Artifact Boundary

An agent that wrote the code checks what it meant to build, not what it actually shipped:
- When invoked from [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (or directly by the user), run inside **one fresh-context verifier subagent** (`invoke_subagent`, `TypeName: "self"`), passing **only** disk file pointers and the `git diff`/`git log` range — zero author narrative.
- **Scratch & Proof Artifact Isolation**:
  - Keep ephemeral probe scripts, scratch DB/fixture files, and disposable server runtime state strictly under `/tmp/<change-slug>-verify-$RUN_ID/`.
  - Write any surviving screenshots or I/O proof captures strictly under `/tmp/<change-slug>-verify-$RUN_ID/artifacts/` (outside the Git working tree) — never inside the repository.
- Leave `git status` 100% clean before and after verification.

## Process

### 1. Spec Ledger, Lock & Delta Coverage Check

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md), [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md), `spec/changes/<change-slug>/proposal.md` (treating approved `## Global Updates` as active rules), `spec/changes/<change-slug>/specs/**`, and `spec/changes/<change-slug>/tasks.md` (plus `grill.md` if present).
2. **Completeness & Boundary Guards** (any violation is **`Must Fix`**):
   - Every item in `tasks.md` is `- [x]`, `git status` is clean, and `proposal.md` `Affected Capabilities` matches `spec/changes/<change-slug>/specs/**` 1:1.
   - Zero `Out of Scope` feature creep, zero third-party dependencies outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, and zero premature edits to baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, or `spec/changes/archive/`.
   - Every enforced business rule, mid-flight revision, or settled `grill.md` decision is recorded in `specs/**` or `proposal.md` (do not penalize unconstrained internal layout or visual styling within constitution bounds; record notable coding-time defaults such as retry intervals or buffer caps under **`Implicit Decisions`**).
3. **Direction-Aware Requirement Checks**:
   - **`ADDED` / `MODIFIED`**: Locate real implementation and behavioral test coverage for every `SHALL`/`MUST` clause and `WHEN ... -> THEN ...` normal and error scenario.
   - **`REMOVED` (Inverted Check)**: Read the baseline requirement and scenarios in `spec/specs/<domain>/<capability>.md` first (never search by title alone) and confirm no active code path still delivers the removed behavior.
   - **`RENAMED` (`Replaces:`)**: Confirm observable behavior from the baseline rule still holds under the renamed heading without requiring gratuitous internal identifier renames.

### 2. Surface-Matched Live Execution (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`)

Verify the real artifact the way a caller or user touches it, discovering any existing project verification harness/skill and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) verification commands first:

1. **Launch & Isolate**: Build/start against a disposable state directory (`/tmp/<change-slug>-verify-$RUN_ID/`) and bind any local server strictly to `127.0.0.1` (never `0.0.0.0`). Never double-drive a shared user instance.
2. **Doctor**: Run a read-only readiness check before driving (correct build revision, port owned by this run, migrations/seed complete) and re-check after any unexpected failure.
3. **Drive & Capture Evidence by Surface**:
   - **CLI / Tooling**: Execute the real binary/command with concrete normal and error inputs; capture exact command, exit code, `stdout`, and `stderr`.
   - **HTTP / RPC / Service**: Drive real requests against `127.0.0.1` and verify side effects through a **second independent read path** (persisted file/row/state).
   - **Storage / Parser / Migration**: Write and read back real bytes or replay concrete fixture payloads.
   - **UI / Interactive Flow**: Drive the real UI harness (ARIA roles/stable handles), capturing both the action and resulting state plus screenshots into `/tmp/<change-slug>-verify-$RUN_ID/artifacts/` outside Git.
   - **Bug Fix**: Confirm the discriminating broken symptom fails without the fix (or via a minimal behavioral test that fails for the intended reason) and is absent on the patched build.
4. **Cleanup & Artifact Survival**: Terminate **only** child PIDs started by this verification run (never kill generically by process name), clean scratch runtime residue, confirm `git status` is clean, and confirm any captured proof artifacts under `/tmp/<change-slug>-verify-$RUN_ID/artifacts/` still exist *after* cleanup.
5. **Run-Proven Findings Rule (Zero Unexecuted Speculation)**:
   - Every code-defect **`Must Fix`** MUST cite an executed failing command, live probe, or reproduction output observed during this verification run (or a concrete `file:line` Spec-ledger / security-boundary violation).
   - Never raise speculative "what-if" blocking defects from passive diff reading alone: write a disposable probe under `/tmp/<change-slug>-verify-$RUN_ID/` and run it; if the code handles it cleanly, drop the nitpick.
6. **Honest External Boundary Accounting**: Whenever an external boundary cannot execute locally (live cloud credentials, third-party webhooks, outer container/kernel bounds), report `Not verified (<attempted check + exact unmet prerequisite>)` — never fake a pass with mocks or claim coverage via an unrelated entry point.

### 3. Two-Edit Behavioral Test Audit & Anti-Slop Scan

1. **Two-Edit Litmus Test (`Test Behavior, Not Implementation`)**:
   - *Imagined Edit A — Break the observable behavior* (wrong return value, skipped side effect, bypassed auth check): If the test would still pass (tautological assertion, over-mocked test asserting its own mock, or expected value computed by the code under test), flag as **`Must Fix`**.
   - *Imagined Edit B — Refactor internals while keeping all observable outputs identical*: Flag tests brittlely pinned to private helpers or internal call order.
2. **Hidden Defects & Anti-Slop**:
   - Flag swallowed errors, unchecked path/command boundaries, timer/socket/process leaks, duplicated utilities, narrating slop comments, dead compatibility branches, and speculative abstractions not required by the spec.

### 4. Executable Blast-Radius Proof (`Run Code, Don't Argue`)

Beyond `grep` caller lists, identify the **single core safety invariant** that prevents this change from breaking adjacent modules, wire formats, persisted schemas, or concurrent state transitions:
- Prove that invariant by **executing real code** (running an integration test or a disposable `/tmp/<change-slug>-verify-$RUN_ID/` probe script importing the real production module) rather than writing a plausible paragraph.
- Record the proof level actually reached across the certainty ladder: `live_app` (exercised in the running app/binary), `executed_code` (proven by executed test/probe against real module), `trace_walkthrough` (code-path trace only when an external blocker prevents execution), or `unproven` (could not prove — highlight for human sign-off).

## Output Format

Return a concise, evidence-backed report separating blocking **`Must Fix`** defects from non-blocking **`Notes`**:

1. **`## 1. Spec & Ledger Verification`**:
   - **`Must Fix`**: Incomplete tasks, dirty working tree, missing/divergent `SHALL`/`MUST` or `WHEN`/`THEN` scenarios, `REMOVED` behaviors still active, `Out of Scope` creep, unapproved dependencies, or locked `spec/` mutations (each citing `file:line`).
   - **`Scenario & Blast-Radius Proofs`**: Concrete commands run, exit codes / I/O samples, surviving proof artifact paths (if any), and the proven (or `unproven`) blast-radius safety fact + level.
   - **`Implicit Decisions`** & **`Not verified` Boundaries**: Coding-time defaults not stated in the spec, and external checks skipped with exact reasons.
   - **`Notes`**: Non-blocking ledger observations.
2. **`## 2. Code & Test Quality`**:
   - **`Must Fix`**: Run-proven runtime defects, tautological/over-mocked tests failing Edit A, swallowed errors, security boundary flaws, or resource leaks (citing `file:line` + command output).
   - **`Notes`**: Minor behavioral test tightening or anti-slop cleanup opportunities.

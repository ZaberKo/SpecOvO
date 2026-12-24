---
name: spec-verify
description: >-
  Independently verify a completed Spec-as-Source implementation in a fresh
  blank Reviewer CLI session inside the single workflow worktree before Outcome
  Acceptance: check spec/ ledger and REMOVED/RENAMED rules, drive the real
  changed surface via Launch -> Doctor -> Drive -> Evidence -> Cleanup (with
  mandatory headless-browser rendering & screenshots for Web/UI changes),
  enforce run-proven findings, audit behavioral tests with the two-edit litmus
  test, and prove the blast-radius safety invariant by executing code.
---

# Spec Verify (Fresh-Session Reviewer Execution Skill)

Act as an independent, fresh-context verifier judging an implementation strictly against the authoritative **Spec-as-Source** ledger (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` overlaid with `spec/changes/<workflow-slug>/`, excluding `spec/changes/archive/`) inside the workflow's single Git worktree. **"It compiles", "bundle builds", or "mocked unit tests pass" is never proof — human reviewers rely on your live execution evidence rather than reading raw code.** Never edit, stage, or commit repository files during verification.

## Author-Judge Separation & Artifact Boundary

- Run inside **one brand-new blank `Reviewer` CLI session**, judging strictly from disk files and Git history — zero author narrative.
- **`/tmp` vs. Surviving Proof `artifacts/` Boundary**:
  - Keep ephemeral probe scripts, scratch DB/fixture files, and disposable server runtime state strictly under `/tmp/<workflow-slug>-verify-$RUN_ID/`.
  - Write surviving visual screenshots and I/O proof captures strictly under `SPECOVO_PROOF_ARTIFACTS_DIR` (`projects/<project>/artifacts/<workflow-slug>/`, outside the Git worktree) — never inside the repository.
- Leave `git status --porcelain` 100% empty before and after verification.

## Process

### 1. Spec Ledger & Delta Coverage Check

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present), `spec/changes/<workflow-slug>/proposal.md` (treating `## Global Updates` as active rules), `spec/changes/<workflow-slug>/specs/**`, and `spec/changes/<workflow-slug>/tasks.md`.
2. **Completeness & Boundary Guards** (any violation is **`Must Fix`**):
   - Every item in `tasks.md` is `- [x]`, `git status` is clean, and `proposal.md` `Affected Capabilities` matches `spec/changes/<workflow-slug>/specs/**` 1:1.
   - Zero `Out of Scope` creep, zero unapproved dependencies outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, zero unauthorized `Coder` edits to `spec/changes/<workflow-slug>/{proposal.md, grill.md, specs/**}`, and zero premature edits to baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, or `spec/changes/archive/`.
   - Every enforced business rule in the diff is recorded in `spec/changes/<workflow-slug>/` (record notable coding-time defaults such as retry intervals or buffer sizes under **`Implicit Decisions`**).
3. **Direction-Aware Requirement Checks**:
   - **`ADDED` / `MODIFIED`**: Verify real implementation and behavioral test coverage for every `SHALL`/`MUST` clause and `WHEN ... -> THEN ...` normal and error scenario.
   - **`REMOVED` (Inverted Check)**: Read baseline `spec/specs/<domain>/<capability>.md` first and confirm no active code path still delivers the removed behavior.
   - **`RENAMED` (`Replaces:`)**: Confirm observable behavior still holds under the renamed heading.

### 2. Surface-Matched Live Execution (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`)

Verify the real software the way an actual user or caller touches it, consulting `spec/CONSTITUTION.md`, `package.json` / build manifests, and existing test/dev entrypoints first:

1. **Launch & Isolate**: Build and start against disposable `/tmp/<workflow-slug>-verify-$RUN_ID/` state, binding any local server strictly to `127.0.0.1` (never `0.0.0.0`) and recording its PID in `/tmp/<workflow-slug>-verify-$RUN_ID/server.pid`.
2. **Doctor**: Verify the process is alive, listening on the expected `127.0.0.1:<port>`, and running the current build before driving scenarios.
3. **Drive & Capture Evidence by Surface**:
   - **Web / Frontend / Interactive UI (Mandatory Real Browser Rendering)**: Never accept `npm run build` or raw HTML `curl` as UI verification. Drive the running app in a real headless browser (Playwright / Puppeteer / headless Chromium), assert zero uncaught page/console errors, exercise interactive user flows (normal + validation/error states), and save clean full-window screenshots into `SPECOVO_PROOF_ARTIFACTS_DIR` (`<slug>-<scenario>.png`).
   - **HTTP / RPC / Service**: Send real requests against `127.0.0.1` (normal + invalid/unauthorized inputs) and verify persisted side effects through a **second independent read path**.
   - **CLI / Tooling / Storage**: Execute the real binary or parser/store with concrete normal and error inputs, capturing exact command, exit code, `stdout`, and `stderr`.
   - **Bug Fix**: Confirm the discriminating failure reproduces without the fix (or via a minimal behavioral test failing for the intended reason) and passes cleanly on the patched build.
4. **Cleanup & Artifact Survival**: Terminate **only** PIDs started by this run (`kill "$(cat .../server.pid)"`, never `pkill` by generic binary name), remove `/tmp/<workflow-slug>-verify-$RUN_ID/` scratch state, confirm `git status --porcelain` is empty, and confirm screenshots/captures in `SPECOVO_PROOF_ARTIFACTS_DIR` still exist after cleanup.
5. **Run-Proven Findings & Honest External Boundaries**:
   - Cite an executed failing command, browser/runtime reproduction, or `file:line` spec/boundary violation for every **`Must Fix`**. Never raise speculative nitpicks from passive diff reading alone — probe it in `/tmp` first.
   - Report unreachable external boundaries honestly as `Not verified (<attempted check + exact unmet prerequisite>)` — never fake a pass with mocks.

### 3. Two-Edit Behavioral Test Audit & Blast-Radius Execution Proof

1. **Two-Edit Litmus Test**: Flag as **`Must Fix`** any tautological or over-mocked test that would still pass if observable behavior broke, and flag brittle tests coupled to private internals. Check for swallowed errors, unchecked inputs, timer/socket/process leaks, dead shims, and AI slop.
2. **Executable Blast-Radius Proof** (see [../blast-radius/SKILL.md](../blast-radius/SKILL.md)): Identify the single core cross-caller/schema/concurrency safety invariant and prove it by **executing real code** (`live_app` or `executed_code`).

## Output Format

Return a concise, evidence-backed report (`## 1. Spec & Ledger Verification` and `## 2. Code & Test Quality`) separating blocking **`Must Fix`** defects from non-blocking **`Notes`**, listing concrete scenario proofs (commands, observed outputs, and `SPECOVO_PROOF_ARTIFACTS_DIR` screenshot filenames), blast-radius proof, `Implicit Decisions`, and `Not verified` boundaries so `Subagent` and `Orchestrator` can either dispatch targeted rework or compile the Outcome Acceptance TextFold JSON.

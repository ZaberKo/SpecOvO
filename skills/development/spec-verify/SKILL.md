---
name: spec-verify
description: >-
  Independently verify a completed Spec-as-Source implementation in a fresh
  blank Reviewer CLI session inside the single workflow worktree: audit spec/
  ledger and ADDED/MODIFIED/REMOVED/RENAMED coverage, exercise the real built
  surface via Launch -> Doctor -> Drive -> Evidence -> Cleanup across any stack,
  audit behavioral tests with the two-edit litmus test, and prove the blast-radius
  safety invariant by executing real code.
---

# Spec Verify (Fresh-Session Reviewer Execution Skill)

Act as an independent, fresh-context verifier judging an implementation against the authoritative **Spec-as-Source** ledger (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` overlaid with `spec/changes/<workflow-slug>/`, excluding `spec/changes/archive/`) inside the workflow's single Git worktree. **Match verification proof to what actually changed: for runtime behavior, "it compiles" or "mocked unit tests pass" is not proof — exercise the real changed surface and capture concrete execution evidence.** Never edit, stage, stash, checkout, or commit repository files during verification.

## Author-Judge Separation & Artifact Boundary

- Judge strictly from disk files, Git history, and real execution inside **one brand-new blank `Reviewer` session** — zero author narrative.
- **Unified `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`) Boundary**:
  - Keep ephemeral probe scripts, scratch fixtures/databases, copied bug-repro trees, and disposable runtime state strictly under `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/` (initializing e.g. `SCRATCH_ROOT="${SPECOVO_ARTIFACTS_DIR:+${SPECOVO_ARTIFACTS_DIR}/tmp}"` or `SCRATCH_ROOT="${SCRATCH_ROOT:-/tmp}"` and `RUN_ID="$$"`, falling back to `/tmp` only when `$SPECOVO_ARTIFACTS_DIR` is unset or when a local Unix `.sock` path would exceed ~100 bytes).
  - Write surviving screenshots and I/O proof captures strictly under `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/` (outside the Git worktree) — never inside the repository.
- Leave `git status --porcelain` 100% empty before, during, and after verification.

## Process

### 1. Spec Ledger & Delta Coverage Check

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (when present), `spec/changes/<workflow-slug>/proposal.md` (treating `## Global Updates` as active rules), `spec/changes/<workflow-slug>/specs/**`, and `spec/changes/<workflow-slug>/tasks.md`.
2. **Completeness & Boundary Guards** (violations are **`Must Fix`**):
   - Every item in `tasks.md` is `- [x]`, `git status --porcelain` is empty, and `proposal.md` `Affected Capabilities` matches `spec/changes/<workflow-slug>/specs/**` 1:1.
   - Zero `Out of Scope` creep, zero unapproved dependencies outside `spec/CONSTITUTION.md` + `proposal.md` `## Global Updates`, zero unauthorized edits to `spec/changes/<workflow-slug>/{proposal.md, grill.md, specs/**}`, and zero premature edits to baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, or `spec/changes/archive/`.
   - Flag unapproved feature/scope creep or behavior that contradicts `spec/` as **`Must Fix`**; treat reasonable, reversible, repo-consistent defaults where `spec/` left minor observable details unspecified (alongside internal engineering defaults like buffer sizes or retry intervals) as non-blocking `implicitDecisions` for human sign-off.
3. **Direction-Aware Requirement Checks**:
   - **`ADDED` / `MODIFIED`**: Verify real implementation of every `SHALL`/`MUST` clause and declared scenario, with behavioral tests covering meaningful logic, state transitions, and error/regression paths (without demanding tautological constant-echoing tests for trivial static copy, styling, or config).
   - **`REMOVED` (Inverted Check)**: Read baseline `spec/specs/<domain>/<capability>.md` first and confirm no active code path still exposes the retired behavior.
   - **`RENAMED` (`Replaces:`)**: Confirm observable behavior holds under the renamed heading.

### 2. Surface-Matched Live Execution (`Launch -> Doctor -> Drive -> Evidence -> Cleanup`)

Exercise the software the way a real user or caller invokes it, consulting `spec/CONSTITUTION.md` and the repository's native build/test manifests (e.g. `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Makefile`):

1. **Launch & Isolate (Adapted to Target Surface)**: Build against disposable `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/` state. *Whenever* starting background servers or daemons, bind network listeners strictly to `127.0.0.1` on an ephemeral free port (never `0.0.0.0`, or use `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/*.sock`, falling back to `/tmp/<workflow-slug>-verify-$RUN_ID/*.sock` if `sun_path` exceeds ~100 bytes) and record **every** spawned PID in `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/*.pid`.
2. **Doctor**: Confirm your harness resolves the freshly built `<worktree>` binary/module/bundle (never a stale global `$PATH` binary or cached build) and, for long-running processes, verify PID liveness and readiness before driving scenarios.
3. **Drive & Capture Evidence by Surface**:
   - **Web / Frontend / Interactive UI (When Rendered UI Actually Changed)**: Skip browser spin-up if a change in a web repo only touches non-UI backend, CLI, type, build, or doc files. When rendered UI behavior or layout changed, drive the running UI in a real headless browser (e.g. Playwright, Puppeteer, or headless Chromium), assert zero uncaught page/console errors, exercise normal and validation/error flows, and save clean full-window screenshots to `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/` (`<slug>-<scenario>.png`). If no local browser binary is installed in the sandbox, never download browsers mid-verification — verify to the highest locally available level and record the missing browser binary under `notVerifiedBoundaries`.
   - **HTTP / RPC / IPC / Stdio Services**: Send real requests/frames over `127.0.0.1`, Unix socket, or stdio (normal + malformed/unauthorized inputs) and verify persisted side effects through a **second independent read path**.
   - **Libraries / SDKs / Packages**: Import or link the **built public entrypoint** from a disposable `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/` consumer script/program and verify normal, edge, and error contracts.
   - **CLI / TUI / Workers / Pipelines / Storage**: Run the real binary, PTY terminal session, job runner, compiler, or store against concrete normal, edge, and invalid inputs, capturing exact commands, exit codes, `stdout`/`stderr`, terminal snapshots, or persisted outputs.
   - **Extensions / Desktop / Mobile / Specialized Hardware Targets**: Exercise to the highest locally reachable runtime (e.g. Chromium `--load-extension`, headless display, simulator); report genuinely unreachable host hardware or external third-party boundaries under `notVerifiedBoundaries` (`Not verified: <attempted check + exact unmet prerequisite>`) rather than faking passes with mocks.
   - **Bug Fixes**: Confirm regression test discrimination (verify the test genuinely exercises the fixed failure path — using an isolated copy/archive in `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/` only when empirical unpatched execution is needed to confirm a subtle test isn't passing vacuously, **never** `git stash`/`checkout` inside `<worktree>`).
4. **Cleanup & Artifact Survival**: Terminate **only** PIDs recorded in `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/*.pid` (never `pkill` by generic binary name), remove `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/<workflow-slug>-verify-$RUN_ID/`, confirm `git status --porcelain` is empty, and verify proof files in `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/` survive cleanup.
5. **Run-Proven Findings**: Cite an executed failing command, browser/runtime reproduction, or exact `file:line` spec/boundary violation for every **`Must Fix`** — never raise speculative nitpicks from passive diff reading without probing in `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp` first.

### 3. Two-Edit Behavioral Test Audit & Blast-Radius Proof

1. **Two-Edit Litmus Test**: Flag as **`Must Fix`** any tautological or over-mocked test that fails either half of the two-edit check: *(a) if observable production behavior breaks, the test must fail; (b) if private internals refactor with identical public behavior, the test must still pass*. Also check for swallowed errors, unchecked boundary inputs, timer/FD/process leaks, lazy dead local shims, and debug leftovers.
2. **Proportional Blast-Radius Proof** (see [../blast-radius/SKILL.md](../blast-radius/SKILL.md)): When the diff modifies shared contracts/callers, persisted state/schemas, wire formats, or concurrency/resource lifecycles, formulate the single highest-risk safety invariant and prove it via real execution (`live_app` or `executed_code` via existing integration tests or `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp`; reserve `trace_walkthrough` for externally blocked boundaries, and flag locally testable `unproven` risks as **`Must Fix`**). For isolated leaf, copy, styling, type-only, or doc/config changes with no cross-caller or persisted-state blast radius, record that plainly in `blastRadius` referencing the standard check — never invent contrived scratch probes.

## Output Format

Emit a concise, evidence-backed human summary (`## 1. Spec & Ledger Verification` and `## 2. Code & Test Quality`) followed by a trailing fenced ` ```json ... ``` ` block with exact shape (and whenever `$SPECOVO_ARTIFACTS_DIR` is set, also write this complete report — both human sections and the trailing JSON block — directly to `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md`, using the round number `<N>` from your prompt or `1` by default, before ending your turn so downstream readers inspect the exact un-clipped report):

```json
{
  "mustFix": [{"section": "spec_and_ledger", "summary": "...", "file": "path/to/file", "line": 1}],
  "notes": [{"section": "code_and_test_quality", "summary": "...", "file": "path/to/file", "line": 1}],
  "scenarioProofs": [{"scenario": "...", "capability": "...", "surface": "cli", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["screen.png"], "verified": true}],
  "blastRadius": {"safetyFact": "...", "proofLevel": "executed_code", "commandOrTest": "...", "result": "..."},
  "notVerifiedBoundaries": [],
  "implicitDecisions": [{"headline": "...", "rationale": "...", "file": "path/to/file"}]
}
```
*(Valid `section`: `"spec_and_ledger"` | `"code_and_test_quality"`; valid `surface`: `"cli"` | `"api"` | `"ui"` | `"storage"` | `"library"` | `"other"`; valid `proofLevel`: `"live_app"` | `"executed_code"` | `"trace_walkthrough"` | `"unproven"`.)*

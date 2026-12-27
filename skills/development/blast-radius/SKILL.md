---
name: blast-radius
description: >-
  Identify the single core cross-caller, public-API, schema, wire-format, or
  concurrency safety invariant of a code change and prove it by executing real
  code across an explicit certainty ladder.
---

# Blast-Radius Proof (`Run Code, Don't Argue`)

A `grep` list of callers is reconnaissance, not a proof. Whenever a change modifies shared functions/types, public exports, persisted schemas or on-disk formats, wire/IPC contracts, configuration boundaries, or concurrency/resource lifecycles, prove that adjacent callers and existing persisted data remain safe by **running real code**.

## Process

### 1. Map Exposure Vectors

Inspect the diff across four blast-radius vectors:
1. **Callers & Public Contracts**: Internal callers and external package/API consumers depending on argument defaults, error types, or return shapes.
2. **Persisted State & Backward Compatibility**: Existing files, database rows, logs, or snapshots written before this change that must still load cleanly without silent data loss.
3. **Wire, CLI & Serialization Boundaries**: CLI flags, HTTP/RPC/IPC payloads, event/UI schemas, or serialized formats shared across components.
4. **Ordering, Concurrency & Resource Lifecycles**: Lock serialization, idempotent retries, cancellation/teardown isolation, and process/socket/file-descriptor cleanup.

### 2. Formulate the Single Core Safety Invariant (or Short-Circuit If Unexposed)

- **Short-circuit when no vector is exposed**: If the change is a self-contained leaf, copy, styling, type-only, or doc/config update with zero shared-caller, persisted-state, wire, or lifecycle blast radius, state that plainly as `safetyFact` and point `commandOrTest` to the standard project check — never invent theatrical safety invariants or scratch probe scripts.
- **Otherwise distill the highest-risk exposure into one falsifiable safety fact** (for brand-new isolated modules with no pre-existing callers or persisted data, state the highest-risk boundary invariant of the new slice itself, such as atomic cleanup on malformed input or idempotency):
  - Bad: *"Checked all callers of `UserStore` and they look fine."*
  - Good: *"User-profile records persisted before adding `mfaEnabled` load with `mfaEnabled: false` and preserve saved OAuth refresh tokens intact across `loadProfile` -> `saveProfile` round-trips."*

### 3. Climb the Proof Certainty Ladder

Prove the safety fact at the highest reachable level (never over-claim a level):
1. **`live_app`** *(Highest)*: Exercised end-to-end through the real built entry surface (running app, UI, service, CLI, or packaged artifact) against real state and I/O.
2. **`executed_code`**: Proven by running an existing real-boundary integration test in the project suite, or a disposable `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/blast-probe-$RUN_ID` harness (initializing e.g. `RUN_ID="$$"`, falling back to `/tmp` when `$SPECOVO_ARTIFACTS_DIR` is unset) importing or linking the real production module when project tests do not already cover the boundary (zero mocks on the boundary under proof).
3. **`trace_walkthrough`**: Concrete code trace **only** when an unreachable external system prevents local execution (state the exact external blocker).
4. **`unproven`**: Not verified — fix before completion if locally testable, or surface explicitly as an unverified risk requiring human sign-off.

Keep any disposable probe strictly under `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp/blast-probe-$RUN_ID` (leaving the Git working tree untouched), clean it up when finished, and record `{ safetyFact, proofLevel, commandOrTest, result }`.

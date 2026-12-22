---
name: blast-radius
description: >-
  Identify the single core cross-caller, wire-format, schema, or concurrency
  safety invariant of a code change and prove it by executing real code across
  an explicit certainty ladder.
---

# Blast-Radius Proof (`Run Code, Don't Argue`)

A `grep` list of callers is reconnaissance, not a proof. Whenever a change touches shared functions, exported types, persisted `.jsonc`/DB schemas, serialized payloads, sandbox mounts, or state-machine ordering, prove that adjacent callers and existing persisted data remain safe by **running real code**.

## Process

### 1. Map Exposure Vectors

Inspect the diff across four concrete blast-radius vectors:
1. **Callers & Return Contracts**: Every internal/external caller depending on argument defaults, error types, or return shapes.
2. **Persisted State & Backward Compatibility**: Existing files, rows, durable journals, or snapshots written before this change that must still load cleanly without migration loss.
3. **Wire & IPC Boundaries**: CLI flags, JSON RPC / HTTP payloads, Feishu Card/Doc schemas, or Unix socket protocols shared across components.
4. **Ordering, Concurrency & Resource Lifecycles**: Lock serialization, idempotent retries, teardown isolation, and child-process/FD cleanup.

### 2. Formulate the Single Core Safety Invariant

Distill the highest-risk exposure into **one falsifiable safety fact** (not vague reassurance):
- Bad: *"Checked all callers of `SpecovoStore` and they look fine."*
- Good: *"Existing Tier-3 `state/<slug>.jsonc` files persisted without `reworkRound` or `gate1ApprovedSpecCommitSha` fields validate cleanly and preserve paired merge SHAs across `readTaskState` -> `writeTaskState` round-trips."*

### 3. Climb the Proof Certainty Ladder

Prove the safety fact at the highest reachable level (never over-claim a level):
1. **`live_app`** *(Highest)*: Exercised end-to-end through the real compiled CLI/service binary against real files/sockets.
2. **`executed_code`**: Proven by executing an integration test or a disposable `/tmp/blast-probe-$RUN_ID` script importing the real production module (zero mocks on the boundary under proof).
3. **`trace_walkthrough`**: Line-by-line code trace **only** when an unreachable external system prevents local execution (state the exact external blocker).
4. **`unproven`**: Could not verify — must be surfaced explicitly for human `Maintainer` sign-off (`🟡` checklist) or fixed before merge.

Clean up any `/tmp` probe script/state when done and record `{ safetyFact, proofLevel, commandOrTest, result }` in your verification output.

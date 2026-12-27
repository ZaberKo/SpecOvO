---
name: benchmark-checklist
description: >-
  Audit performance claims and hot-path changes against a 7-question measurement
  validity checklist and back-of-envelope physical bounds.
---

# Benchmark & Performance Measurement Checklist

Apply this checklist **only** when a change claims or targets performance improvements (latency, throughput, memory, bundle/payload size, startup, or I/O) or alters a critical hot path — never invent gratuitous benchmark suites for ordinary feature or bug work, and keep ad-hoc benchmark harnesses in `${SPECOVO_ARTIFACTS_DIR:-/tmp}/tmp` (`artifacts/tmp/`, falling back to `/tmp` when `$SPECOVO_ARTIFACTS_DIR` is unset) unless `spec/` asks to commit them.

## The 7-Question Measurement Audit

1. **Equal Work & Release Build Parity**: Are baseline and candidate doing the exact same logical work on identical inputs, validations, durability guarantees, and **production/release build or runtime modes** (where applicable to the stack) under comparable machine load (no skipped checks, memoized shortcuts, or debug-vs-release skew)?
2. **Realistic Shape & Cardinality**: Do input sizes, concurrency, payload shapes, and data distributions reflect real workloads rather than tiny toy fixtures where fixed overhead dominates or hides `O(n^2)` / `N+1` scaling?
3. **Cold vs. Warm Separation**: Are one-time startup, compile/JIT, connection, or cache-priming costs separated from steady-state iterations (reporting both when callers experience both)?
4. **Distribution Over Single Samples (For Variance-Sensitive Metrics)**: For wall-time, throughput, or live RSS measurements, run enough trials to report **median, `p95`, and min-max spread** instead of cherry-picking one noisy sample (deterministic metrics like bundle bytes or query counts need exact before/after counts, not multi-trial distributions).
5. **Full Resource Accounting**: Beyond wall time, check secondary dimensions relevant to the stack (e.g. peak RSS memory, allocations, CPU time, DB/RPC query round-trips, payload/bundle bytes, open descriptors, or disk writes) for regressions.
6. **Correctness Asserted Inside the Harness**: Does the benchmark verify output integrity so a fast broken no-op cannot masquerade as a speedup?
7. **Explain the Number (Physical & System Bounds)**:
   - Sanity-check results against hardware/system floors (e.g. process spawn ~1-5 ms, local socket RTT ~10-50 us, SSD `fsync` ~0.1-2 ms, network/DB RTT, or parser/serialization bandwidth).
   - If a number beats physical floors (e.g. "1,000 process spawns in 4 ms" or "zero-latency remote query"), the harness is measuring a cache hit, unawaited async call, or dead-code elimination — fix the measurement before claiming the win.

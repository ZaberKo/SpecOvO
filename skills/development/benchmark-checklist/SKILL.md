---
name: benchmark-checklist
description: >-
  Audit performance changes and hot-path measurements against a 7-question
  validity checklist and a back-of-envelope physical bounds check.
---

# Benchmark & Performance Measurement Checklist

Whenever a change claims latency, throughput, memory, startup, or I/O improvements — or modifies a hot path — verify the measurement against all **7 validity checks** before trusting or reporting any number.

## The 7-Question Measurement Audit

1. **Equal Work**: Are baseline and candidate performing the exact same logical work on identical inputs, schema validations, and durability guarantees (no accidentally skipped checks, memoized outputs, or mocked I/O)?
2. **Realistic Shape & Cardinality**: Do input sizes, concurrency, directory depth, and data distributions reflect real workloads rather than a 3-item toy fixture where fixed overhead dominates or hides `O(n^2)` growth?
3. **Cold vs. Warm Separation**: Are one-time startup/JIT/cache-priming costs separated from steady-state iterations (reporting both cold-start and warm steady-state numbers when callers experience both)?
4. **Distribution Over Single Samples**: Did you run enough trials to report **median, `p95`, and min-max spread** instead of cherry-picking a single noisy wall-clock run?
5. **Full Resource Accounting**: Beyond wall time, did peak RSS memory, allocations, open file descriptors, process spawns, or disk writes regress?
6. **Correctness Asserted Inside the Harness**: Does the benchmark verify output integrity so a fast broken no-op can never masquerade as a speedup?
7. **Explain the Number (Back-of-Envelope Physical Bounds)**:
   - Compare the measured latency/throughput against known hardware and OS floors (e.g., process fork/exec ~1-5 ms, local Unix socket RTT ~10-50 us, SSD fsync ~0.1-2 ms, JSON parse ~100-500 MB/s).
   - If a result beats physical floors (e.g., "1,000 sandboxed process spawns in 4 ms"), the benchmark is measuring a bug, cache hit, or unawaited promise — fix the harness before claiming the win.

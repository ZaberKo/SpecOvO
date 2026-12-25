---
name: tdd
description: >-
  Calibrated Red-Green-Refactor workflow for changes with crisp contracts and
  fast low-mock test loops (reproducible bug fixes, regressions, edge cases, and
  self-contained contract modules), avoiding brittle mock-heavy upfront tests on
  exploratory scaffolding.
---

# Calibrated Test-Driven Development (`tdd`)

Use test-first `Red -> Green -> Refactor` where fast behavioral feedback genuinely sharpens implementation, without forcing mock-heavy upfront rituals onto exploratory scaffolding. Always honor explicit testing rules in `spec/CONSTITUTION.md` or `tasks.md` first.

## 1. When to Use `Red -> Green -> Refactor` vs. Slice-First

- **Prefer Test-First (`Red -> Green -> Refactor`) when**:
  - Fixing a reproducible bug, regression, or edge case on an existing public surface.
  - Implementing or extending a self-contained module with a crisp input/output contract (e.g. parser, validator, compiler pass, state machine, codec, query/rule engine) and a fast (`< few seconds`) test runner requiring minimal or zero mocking.
- **Prefer Slice-First -> Behavioral Tests + Live Verification when**:
  - Scaffolding exploratory UI layouts, multi-component wiring, or new service/daemon pipelines where interfaces and component boundaries are still taking shape and upfront tests would require brittle mocks.
  - *(Build the cohesive slice against `spec/`, add behavioral tests on the public surface where automated regression coverage pays off, and verify live before committing.)*

## 2. Focused `Red -> Green -> Refactor` Loop

1. **Red — Reproduce or Specify on the Public Surface**:
   - Write a minimal behavioral test exercising the public caller-facing surface (e.g. module export, HTTP/RPC endpoint, CLI command, UI interaction, or state transition) — zero self-mocking, testing public behavior rather than coupling to private implementation details (direct unit tests on an isolated pure algorithmic helper are fine when combinatorial edge cases would be slow or awkward to drive solely end-to-end).
   - Run the test and confirm it **fails for the intended behavioral reason** (not a syntax, import, or fixture setup error).
2. **Green — Minimal Root-Cause Implementation**:
   - Implement the clean root-cause fix or contract logic (see [../fix-root-causes-and-clean/SKILL.md](../fix-root-causes-and-clean/SKILL.md)) so the new test and surrounding suite pass.
3. **Refactor — Tighten Without Drift**:
   - Clean up duplication or temporary scaffolding while keeping behavioral tests green and `git diff` minimal and clear.

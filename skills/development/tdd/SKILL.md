---
name: tdd
description: >-
  Scoped Red-Green-Refactor loop strictly reserved for localized bug fixes and
  small, well-bounded tweaks on mature codebases with fast existing test
  harnesses — never enforced on 0-to-1 greenfield feature or module builds.
---

# Scoped Test-Driven Development (`tdd`)

Apply test-first `Red -> Green -> Refactor` **only where it genuinely pays off**, and never force dogmatic upfront test-first rituals onto 0-to-1 greenfield construction.

## 1. Strict Applicability Gate (Read First)

- **USE `tdd` ONLY WHEN BOTH HOLD**:
  1. **Localized Target**: You are fixing a specific reproducible bug, regression, parser/validator edge case, or making a small, well-bounded behavioral tweak to an existing module whose public interface is already settled.
  2. **Cheap Existing Harness**: The repository already has a fast (`< few seconds`), low-friction automated test runner covering that module boundary.
- **DO NOT USE `tdd` WHEN**:
  - Building **0-to-1 greenfield features**, new subsystems, new CLI/daemon pipelines, or multi-module architectures where types, boundaries, and wiring are still taking shape.
  - Setting up a test harness upfront would require brittle mocks before the real components exist.
  - *(For 0-to-1 greenfield slices: build the cohesive implementation slice against the approved `Spec` first, then write behavioral tests exercising the real public surface + verify live via `Launch -> Doctor -> Drive` before committing the checkpoint.)*

## 2. Focused `Red -> Green -> Refactor` Loop (When Applicable)

1. **Red — Reproduce the Exact Symptom on the Public Surface**:
   - Write **one** minimal test exercising the caller-facing API/CLI input described in the bug report or Spec scenario (zero private-helper assertions, zero self-mocking).
   - Run the test and confirm it **fails for the exact expected behavioral reason** (not a compile, import, or fixture typo).
2. **Green — Minimal Root-Cause Fix**:
   - Fix the underlying root cause (see [../fix-root-causes-and-clean/SKILL.md](../fix-root-causes-and-clean/SKILL.md)) with the smallest clean code change that makes the new test and surrounding suite pass.
3. **Refactor — Tighten Without Behavioral Drift**:
   - Remove duplication or temporary scaffolding while keeping every behavioral test green and `git diff` clean.

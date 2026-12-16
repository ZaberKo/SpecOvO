---
name: spec-reflect
description: >-
  Mistake remediation and repository hardening flywheel. Use when the user
  rejects agent output for a mistake, constitution/architecture breach, test
  smell, or taste mismatch, or invokes "spec-reflect".
---

# Spec Reflect

When the user rejects work, flags a repeated mistake, or asks to reflect on a run, remediate the issue within the active workflow gate AND harden the repository so future agent runs cannot repeat the same class of mistake.

## Process

### 1. Remediate Within the Active Phase Gate & Classify

1. **Respect active `spec/` state**:
   - If fixing an active change in **Gate 2 / `spec-apply`**: update `spec/changes/<change-slug>/specs/**` (or `proposal.md` `## Global Updates`) and `tasks.md` first whenever expected behavior, dependencies, or UX rules changed, fix the code/tests via Red -> Green, commit, and **re-run affected referee checks** ([verification-axes.md](../spec-apply/references/verification-axes.md)) so Gate-2 evidence stays valid.
   - If fixing an unapproved plan at **Gate 1 / `spec-plan`**: reconcile `proposal.md` <-> `specs/**` <-> `tasks.md` inside `spec/changes/<change-slug>/` and hold at Gate 1.
   - If fixing an active interview in **`spec-grill`**: update `spec/grill.md` and continue asking one question at a time.
   - Otherwise, fix the rejected artifact directly and verify.
2. **Classify the mistake**:
   - **Mechanical / Structural**: Unauthorized dependencies, illegal state shapes, wrong module imports, missing boundary validation, or deterministic rule breaches.
   - **Judgment / Taste**: UX restraint, copy tone, communication conventions, or architectural trade-off preferences that static tooling alone cannot express.

### 2. Encode at the Highest Enforceable Level

Prefer deterministic enforcement over adding more prose to docs. Climb from Level 1 downward and pick the highest level that works:

1. **Level 1 — Architecture**: Restructure module exports, state ownership, or interfaces so the wrong path cannot be called; delete dead patterns agents might copy.
2. **Level 2 — Types, Lint, or CI Check**: Make the illegal state unrepresentable in the static type system (e.g., discriminated unions / newtypes), or add a lint/check rule whose failure message names the exact fix.
3. **Level 3 — Behavioral Regression Test**: Add a test at the public seam that goes red if the broken behavior ever returns.
4. **Level 4 — Constitution Rule with Good/Bad Examples (Judgment & Taste Only)**: When Levels 1 to 3 cannot enforce it, distill a tight, executable rule paired with `Good` and `Bad` examples (in American English) for [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md).
   - **Respect Admin Authority**: Write to `CONSTITUTION.md` immediately ONLY when the user explicitly instructed that rule/policy change; otherwise propose the exact 2 to 3 line `Good/Bad` rule and ask for user confirmation before editing `CONSTITUTION.md`.
   - If `CONSTITUTION.md` already had prose covering this mistake and the agent still violated it, promote the rule to Levels 1 to 3 in the same change or replace vague prose with concrete examples while pruning stale text.

## Completion Criterion

Reply concisely in the user's conversation language:
1. How the immediate issue was remediated and verified (including updated Gate-2 referee status if an active build changed);
2. Which level (1 to 4) now enforces the lesson (or the proposed Level-4 `CONSTITUTION.md` rule awaiting sign-off), with clickable file links.

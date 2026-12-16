---
name: spec-reflect
description: >-
  Use this skill whenever the user rejects an output, points out a repeated
  mistake, architecture violation, or taste mismatch, or explicitly invokes
  "spec-reflect" to capture lessons so future runs never repeat the mistake.
---

# Spec Reflect

When the user rejects work, flags a mistake, or asks to reflect on a run, fix the immediate problem AND harden the repository so future agent runs cannot repeat the same class of mistake.

## Process

### 1. Fix First, Then Classify

1. Fix the rejected code, copy, or spec artifact right away and verify the fix.
2. Classify the lesson:
   - **Mechanical / Structural**: Unauthorized dependencies, illegal state shapes, wrong module imports, missing boundary validation, or deterministic rule violations.
   - **Judgement / Taste**: UX restraint, copy tone, language conventions, or architectural trade-off preferences that static tooling alone cannot express.

### 2. Encode at the Highest Enforceable Level

Never default to dumping more prose into docs when a deterministic check can prevent the mistake. Climb from level 1 downward and pick the highest level that works:

1. **Level 1 — Architecture**: Restructure module exports, ownership, or interfaces so the wrong path cannot be called; delete dead patterns agents might copy.
2. **Level 2 — Types, Lint, or Script Guard**: Make the illegal state unrepresentable in TypeScript, or add a lint/check rule (including extending [.agents/scripts/spec_check.py](../../scripts/spec_check.py) for repository/spec invariants) whose failure message names the exact fix.
3. **Level 3 — Behavioural Regression Test**: Add a test at the public seam that goes red if the broken behaviour ever returns.
4. **Level 4 — Constitution Rule with Good/Bad Examples (Judgement & Taste Only)**: When levels 1 to 3 cannot enforce it, distil a tight, executable rule paired with `Good` and `Bad` examples (in English) into [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md).
   - If `CONSTITUTION.md` already had prose covering this mistake and the agent still violated it, prose failed: promote the rule to levels 1 to 3 in this same change, or replace vague prose with concrete examples while pruning stale text.

## Completion Criterion

Reply to the user (in their conversation language) in 3 lines or fewer:
1. How the immediate issue was fixed and verified;
2. Which level (1 to 4) now enforces the lesson, with a clickable file link.

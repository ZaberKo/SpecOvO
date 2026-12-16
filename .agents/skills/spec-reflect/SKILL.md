---
name: spec-reflect
description: >-
  Remediate rejected outputs and record missing rules in spec/ or tests. Use
  when the user rejects agent output for a mistake, boundary breach, or taste
  mismatch, or invokes "spec-reflect".
---

# Spec Reflect

When the user rejects work, corrects a misunderstanding, or flags a boundary/taste mismatch, fix the immediate issue in the active workflow phase and capture the expectation on disk so future stateless sessions do not repeat it.

## Process

### 1. Fix Within the Active Phase

- **During `spec-apply`**: Update `spec/changes/<change-slug>/specs/**` (or `proposal.md` `## Global Updates`) and `tasks.md` first whenever required behavior, dependencies, or constraints changed; then fix the code/tests, re-run verification checks, and commit.
- **During `spec-plan`**: Reconcile `proposal.md` <-> `specs/**` <-> `tasks.md` inside `spec/changes/<change-slug>/` and wait for user approval.
- **During `spec-grill`**: Update `spec/grill.md` and continue asking one question at a time.
- **Otherwise**: Fix the rejected artifact directly and verify.

### 2. Persist the Lesson in `spec/` or Checks

Ensure the underlying expectation is never left solely in chat history:

- **Capability or Bug Expectation**: Make sure the clarified rule or edge-case scenario is recorded in the change's `specs/<domain>/<capability>.md` (and covered by an automated check/test when applicable).
- **Project-Wide Rule or Taste Preference**: If the correction establishes a repository-wide convention, architectural boundary, or communication/taste preference:
  - Enforce it via project types/lint/tests when deterministic; and/or
  - Record a concise rule in [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md). **Write to `CONSTITUTION.md` immediately ONLY when the user explicitly asked for that rule**; otherwise propose the exact rule text and ask for user confirmation before editing `CONSTITUTION.md`.

## Completion Criterion

Reply concisely in the user's conversation language with what was fixed and where the rule or test was recorded (with clickable file links).

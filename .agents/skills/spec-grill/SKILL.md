---
name: spec-grill
description: >-
  Requirement interview and conflict check before planning. Use when the user
  proposes an unplanned feature, scope change, ambiguous bug report, or
  foundational OVERVIEW/CONSTITUTION setup, or invokes "spec-grill".
---

# Spec Grill

Interview the user relentlessly to reach shared understanding and eliminate silent assumptions. **Read-and-interview phase: write only user-approved global updates to `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`; leave `spec/changes/`, `spec/specs/`, and project code untouched.**

## Process

### 1. Look Up Facts First (Facts Are Yours, Decisions Are the User's)

Inspect the repository silently before asking anything. Never ask the user to supply facts you can verify yourself:

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) for the domain glossary, architectural redlines, and capability map.
   - **Day-0 check**: If either file still holds `(Pending foundational...)` placeholders, include mission, core tech stack/dependency allowlist, and foundational redlines in Round 1 so downstream builds never run against an uninitialized constitution.
2. List active directories under `spec/changes/` (excluding `archive/`) and read relevant `spec/specs/<domain>/<capability>.md` files to check for conflicts or overlapping work.
3. Verify codebase or environment facts directly (dispatch a read-only `research` subagent with a fresh context window when broad exploration is needed).

### 2. Surface Conflicts and Fuzzy Language Immediately

- **Spec or Constitution Conflicts**: When the user's request contradicts `CONSTITUTION.md`, an existing rule in `spec/specs/`, or an active change in `spec/changes/`, surface the exact conflict in Round 1 and ask the user which rule wins.
- **Glossary Discipline**: When the user uses a term listed under `_Avoid_` in `OVERVIEW.md`, or introduces an overloaded/vague noun, call it out and propose a precise canonical term.

### 3. Work the Decision Tree Frontier in Rounds

Model open decisions as a dependency tree:

- **Zero-question fast exit**: If all facts are verified, zero conflicts exist, and no material product, boundary, or taste ambiguity remains, skip filler questions and proceed directly to the Completion Criterion recap.
- **Ask only the current frontier**: Otherwise, ask 1 to 4 numbered questions per round whose prerequisites are already settled. Hold downstream questions that depend on open answers for later rounds.
- **Pair every question with a grounded recommendation**: Format each question in the user's conversation language so a simple "1 yes, 2 option B" advances the tree quickly:

```markdown
❓ **Q1 - <Question title>**: <Concise context, edge case, or option trade-offs>
➡️ **Recommended**: <Your recommended choice and one-sentence rationale>

---

❓ **Q2 - <Question title>**: <...>
➡️ **Recommended**: <...>
```

- Recompute the frontier after each reply until every material branch, failure mode, and taste choice is settled.

### 4. Capture Global Glossary or Constitution Updates Inline (Global Scope Only)

- During foundational setup, or whenever a new global domain term or constitution rule is explicitly settled and approved by the user, update `spec/OVERVIEW.md` (replacing `(Pending...)` placeholders and `> Status:` once initialized) or `spec/CONSTITUTION.md` in English.
- Keep feature-specific requirement decisions in the conversation record until `spec-plan`.

## Completion Criterion & Phase Boundary

Once the decision tree frontier is empty, finish according to the session's outcome:

1. **Foundational Setup / Global Rules Only**: Summarize the written updates to `OVERVIEW.md` and `CONSTITUTION.md` (commit them if the user confirmed the foundational baseline) and stop, ready for the first feature request — do not ask to create a `spec/changes/` folder unless feature work was also scoped.
2. **Dropped or Already-Satisfied Idea**: Confirm nothing needs to be changed and stop cleanly with zero files written.
3. **Converged Feature, Change, or Bug Scope**: Present a tight bulleted recap of all confirmed decisions (in the user's conversation language), then stop and ask explicitly whether to proceed to `spec-plan` to draft the change package. Wait for confirmation in a new turn.

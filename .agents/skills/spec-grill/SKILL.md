---
name: spec-grill
description: >-
  Use this skill when the user proposes a new feature, idea, requirement change,
  bug report, or foundational constitution setup, or explicitly invokes
  "spec-grill" to align intent before planning. Interviews the user round-by-round
  along a decision tree while checking conflicts against existing specs.
---

# Spec Grill

Interview the user relentlessly to reach shared understanding and eliminate silent assumptions. **This phase is strictly read-and-interview: do not create `spec/changes/` folders, do not modify `spec/specs/` capability files, and do not write project code.**

## Process

### 1. Look Up Facts First (Facts Are Yours, Decisions Are the User's)

Before asking anything, inspect the repository silently. Never ask the user to supply facts you can verify yourself:

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) for the domain glossary, architectural redlines, and capability map.
2. Read relevant `spec/specs/<domain>/<capability>.md` files and check `spec/changes/` for related in-flight work.
3. Verify codebase or environment facts directly (dispatch a read-only `research` subagent with a fresh context window when broad exploration is needed).

### 2. Surface Conflicts and Fuzzy Language Immediately

- **Spec or Constitution Conflicts**: When the user's request contradicts `CONSTITUTION.md` or an existing rule in `spec/specs/`, surface the exact conflict in Round 1 and ask the user which rule wins.
- **Glossary Discipline**: When the user uses a term listed under `_Avoid_` in `OVERVIEW.md`, or introduces an overloaded/vague noun, call it out and propose a precise canonical term.

### 3. Work the Decision Tree Frontier in Rounds

Model open decisions as a dependency tree:

- **Ask only the current frontier**: Each round asks 1 to 4 numbered questions whose prerequisites are already settled. Hold downstream questions that depend on open answers for later rounds.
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

- When conducting a foundational setup interview, or when a new global domain term or constitution rule is explicitly settled and approved by the user, update `spec/OVERVIEW.md` (Mission / Glossary) or `spec/CONSTITUTION.md` in English.
- Keep feature-specific requirement decisions in the conversation record until `spec-plan`. **Stateless pause exception**: if the user explicitly asks to pause/save an unfinished interview across sessions, write a brief checkpoint (`Status: Grilling`, confirmed decisions, and next open frontier questions) to `spec/changes/<draft-slug>/proposal.md` so a fresh agent session can resume the interview without losing context.

## Completion Criterion & Phase Boundary

The interview finishes only when the decision tree frontier is empty and nothing material remains silently assumed:

1. Present a tight bulleted recap of all confirmed decisions (in the user's conversation language).
2. Stop and ask explicitly whether to proceed to `spec-plan` to generate the change proposal, spec deltas, and task breakdown. Wait for the user's confirmation in a new turn before writing change artifacts.

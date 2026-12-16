---
name: spec-grill
description: >-
  Requirement interview and conflict check before planning. Use when the user
  proposes an unplanned feature, scope change, ambiguous bug report, or
  foundational OVERVIEW/CONSTITUTION setup, or invokes "spec-grill".
---

# Spec Grill

Interview the user relentlessly — **strictly one question at a time** — to reach shared understanding while persisting every settled decision to disk immediately so nothing is ever lost to context compression or session restarts. **Leave `proposal.md`, `tasks.md`, `spec/specs/`, and project code untouched during this phase.**

## Process

### 1. Look Up Facts & Resume Disk State First

Inspect the repository silently before asking anything. Never ask the user to supply facts you can verify yourself:

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) for the domain glossary, architectural redlines, and capability map.
   - **Day-0 check**: If either file still holds `(Pending foundational...)` placeholders, prioritize foundational mission, tech stack/dependency allowlist, and core redlines first so downstream builds never run against an uninitialized constitution.
2. Check active directories under `spec/changes/` (excluding `archive/`):
   - If resuming an unfinished interview (`spec/changes/<slug>/grill.md` exists without `tasks.md`), read `grill.md` to restore all previously settled decisions and pick up directly at the next open frontier question without repeating answered questions.
   - Read relevant `spec/specs/<domain>/<capability>.md` files to check for conflicts or overlapping work.
3. Verify codebase or environment facts directly (dispatch a read-only `research` subagent with a fresh context window when broad exploration is needed).

### 2. Surface Conflicts and Fuzzy Language Immediately

- **Spec or Constitution Conflicts**: When the user's request contradicts `CONSTITUTION.md`, an existing rule in `spec/specs/`, or an active change in `spec/changes/`, make resolving that exact conflict your very first question.
- **Glossary Discipline**: When the user uses a term listed under `_Avoid_` in `OVERVIEW.md`, or introduces an overloaded/vague noun, call it out and propose a precise canonical term.

### 3. Ask Strictly ONE Question per Turn

Human attention is finite. Model open decisions as a dependency tree, but **ask only ONE single question per message** (batch multiple questions ONLY if the user explicitly asks you to batch):

- **Zero-question fast exit**: If all facts are verified, zero conflicts exist, and no material product, boundary, or taste ambiguity remains, skip filler questions and proceed directly to the Completion Criterion recap.
- **Pick the single highest-leverage frontier node**: Choose the one open decision that unlocks the most downstream branches (or resolves the biggest conflict/risk first).
- **Pair it with a grounded recommendation**: Keep it crisp in the user's conversation language so a simple "同意" / "选 B" answers it in seconds:

```markdown
❓ **<Question title>**: <Concise context, edge case, or option trade-offs>

➡️ **Recommended**: <Your recommended choice and one-sentence rationale>
```

### 4. Persist Every Answer to Disk Immediately (Anti-Compression Memory)

Long interviews get compacted or split across sessions. **After EVERY user answer (and upon initializing a feature interview), write the updated state to disk in American English before asking the next question**:

- **For Foundational Setup / Global Rules**: Immediately write each confirmed mission, glossary term, tech-stack choice, architectural redline, or taste rule into `spec/OVERVIEW.md` or `spec/CONSTITUTION.md` (replacing `(Pending...)` placeholders and `> Status:` as sections settle).
- **For Feature, Bug, or Scope Changes**: Maintain a lightweight interview checkpoint at `spec/changes/<draft-slug>/grill.md` containing three concise sections:
  1. `## Seed Intent` (1 to 2 sentences capturing the goal)
  2. `## Settled Decisions` (append each confirmed decision cleanly as it is answered; update an entry if the user pivots)
  3. `## Open Frontier` (short bullet list of remaining open decision branches still to ask — remove items as they are answered and add newly unlocked child branches)

## Completion Criterion & Phase Boundary

Once `## Open Frontier` (or all foundational `(Pending...)` sections) is empty, finish according to the session's outcome:

1. **Foundational Setup / Global Rules Only**: Summarize the completed `OVERVIEW.md` and `CONSTITUTION.md` updates (commit them if the user confirms the baseline) and stop, ready for the first feature request — do not create a `spec/changes/` folder unless feature work was also scoped.
2. **Dropped or Already-Satisfied Idea**: If no `grill.md` was created, stop cleanly with zero files written; if a `grill.md` draft exists and the user drops the idea, record `Status: Dropped (<reason>)` in `grill.md` and archive the folder to `spec/changes/archive/<YYYY-MM-DD>-<draft-slug>-dropped` so the rejection rationale is preserved.
3. **Converged Feature, Change, or Bug Scope**: Ensure the final answer is saved in `spec/changes/<draft-slug>/grill.md`, present a tight bulleted recap of settled decisions in the user's conversation language, and ask explicitly whether to proceed to `spec-plan` (in this session or a fresh session). Wait for confirmation in a new turn.

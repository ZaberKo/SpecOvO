---
name: spec-grill
description: >-
  Mandatory requirement interview and conflict check for every new unplanned
  request (features, bugs, scope changes, or foundational setup), or when the
  user invokes "spec-grill".
---

# Spec Grill

Act as the single entry gate for new unplanned requests: inspect repository facts first, then interview the user relentlessly — **strictly one question at a time** — while persisting every settled decision immediately to `spec/grill.md` so nothing is lost to context compression or session restarts. **Leave `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, `spec/changes/**`, and project code strictly untouched during interviewing.**

## Process

### 1. Look Up Facts & Resume Disk State First

Inspect the repository silently before asking anything. Never ask the user to supply facts you can verify yourself:

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) for the domain glossary, architectural redlines, and capability map.
   - **Day-0 check**: If either file still holds `(Pending foundational setup)` placeholders, prioritize foundational mission, core glossary terms, tech stack/dependency allowlist, and architectural redlines first so downstream builds never run against an uninitialized constitution.
2. Check `spec/grill.md` and active directories under `spec/changes/` (excluding `archive/`):
   - If `spec/grill.md` exists on disk and matches the current topic, restore all previously settled decisions from it and resume directly at the next `## Open Frontier` question without repeating answered questions (or jump to the Completion Criterion recap if `## Open Frontier` is already empty).
   - If `spec/grill.md` holds an unfinished interview on an unrelated topic, do not overwrite it silently — ask whether to resume it or park it first at `spec/changes/parked-<topic-slug>/grill.md`.
   - Read relevant `spec/specs/<domain>/<capability>.md` files and active `spec/changes/` folders to check for conflicts or overlapping work.
3. Verify codebase or environment facts directly (dispatch a read-only `research` subagent with a fresh context window when broad exploration is needed).

### 2. Surface Conflicts and Fuzzy Language Immediately

- **Spec or Constitution Conflicts**: When the user's request contradicts `CONSTITUTION.md`, an existing rule in `spec/specs/`, or an active change in `spec/changes/`, make resolving that exact conflict your very first question.
- **Glossary Discipline**: When the user uses a term listed under `_Avoid_` in `OVERVIEW.md`, or introduces an overloaded/vague noun, call it out and propose a precise canonical term.

### 3. Ask Strictly ONE Question per Turn (or Fast-Handoff When Zero Ambiguity Exists)

Human attention is finite. Model open decisions as a dependency tree, and **ask only ONE single question per message** (batch multiple questions ONLY if the user explicitly asks you to batch):

- **Zero-question fast handoff**: If `spec/grill.md` was not started yet, `CONSTITUTION.md` has no `(Pending foundational setup)` placeholders, **zero** conflicts exist, and **zero** unstated product, UX, boundary, or dependency assumptions are required, skip filler questions — read [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately, draft the change package, and stop at Gate 1.
- **Pick the single highest-leverage frontier node**: Choose the one open decision that unlocks the most downstream branches (or resolves the biggest conflict/risk first).
- **Pair it with a grounded recommendation**: Keep it crisp in the user's conversation language so a simple "同意" / "选 B" answers it in seconds:

```markdown
❓ **<Question title>**: <Concise context, edge case, or option trade-offs>

➡️ **Recommended**: <Your recommended choice and one-sentence rationale>
```

### 4. Persist Every Answer Immediately to `spec/grill.md` (Anti-Compression Memory)

Long interviews get compacted or split across sessions, and scope is not yet firm enough to pick a `<change-slug>`. **Upon asking the first question and after EVERY user answer, write the updated interview state to `spec/grill.md` in American English before asking the next question**:

1. `## Seed Intent` (1 to 2 sentences capturing the goal)
2. `## Settled Decisions` (append each confirmed decision cleanly as it is answered; update an entry if the user pivots; prefix decisions that initialize or amend `OVERVIEW.md` or `CONSTITUTION.md` with `[GLOBAL]` so `spec-plan` compiles them into `proposal.md` `## Global Updates`)
3. `## Open Frontier` (short bullet list of remaining open decision branches — remove items as they are answered and add newly unlocked child branches)

## Completion Criterion & Phase Boundary

Once `## Open Frontier` in `spec/grill.md` is empty:

1. **Dropped or Already-Satisfied Idea**: If no `spec/grill.md` was created, stop cleanly with zero files written; if `spec/grill.md` exists and the user drops the idea, record `Status: Dropped (<reason>)` in `spec/grill.md` and move it to `spec/changes/archive/<YYYY-MM-DD>-<topic-slug>-dropped/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. **Converged Scope**: Ensure the final answer is saved in `spec/grill.md`, present a tight bulleted recap of settled decisions in the user's conversation language (calling out any `[GLOBAL]` updates for `OVERVIEW.md` or `CONSTITUTION.md`), and ask explicitly whether to proceed to `spec-plan` (in this session or a fresh session). Wait for confirmation in a new turn.

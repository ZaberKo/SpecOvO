---
name: spec-grill
description: >-
  CRITICAL: Use FIRST before planning or writing any code whenever the user
  proposes or asks to build, add, modify, refactor, or fix any feature, bug,
  requirement, dependency, or initialize a project — or when continuing an
  active spec/grill.md discussion. Checks spec/ conflicts and aligns
  requirements one question at a time. Do NOT use for pure read-only codebase
  questions, or when approving, implementing, or accepting an existing plan in
  spec/changes/.
---

# Spec Grill

Act as the single entry point for new unplanned changes in this **Spec-as-Source** repository: derive state directly from disk (never prior chat memory), inspect repository facts first, and interview the user — **strictly one question at a time** — while saving every settled answer immediately to `spec/grill.md`. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, `spec/changes/**`, and project source code strictly read-only during interviewing.**

## Process

### 1. Orient from Disk & Check Phase Handoffs First

Inspect the repository silently before asking anything. Never ask the user to supply facts you can verify yourself:

1. Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) for the project mission, glossary, dependency allowlist, architectural boundaries, and capability map.
   - **Day-0 vs. Existing-Codebase check**: If either file still holds `(Pending foundational setup)` placeholders:
     - When the repository already contains existing project source code (including resuming an active `spec/grill.md` bootstrap session), read and follow [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) immediately.
     - When the repository is empty (greenfield), prioritize foundational mission, core glossary terms, tech stack/dependency allowlist, and architectural boundaries first so downstream work never runs against an uninitialized constitution.
2. Check `spec/grill.md` and active directories under `spec/changes/` (excluding `archive/`):
   - **Phase handoff check**:
     - If `spec/grill.md` exists with an empty `## Open Frontier` and the user is confirming those settled decisions, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately.
     - If an active planned change (`spec/changes/<change-slug>/proposal.md`) already exists and the user's message is revising its unimplemented plan, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md); if approving its plan, resuming its `tasks.md`, or reporting bugs/revisions on its active build, read and follow [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (or [../spec-sync/SKILL.md](../spec-sync/SKILL.md) if accepting completed work or approving a zero-code spec proposal).
   - If `spec/grill.md` exists on disk and matches the current topic, restore all settled decisions from it and resume directly at the next `## Open Frontier` question without repeating answered questions.
   - If `spec/grill.md` holds an unfinished interview on an unrelated topic, do not overwrite it silently — ask whether to resume it or park it first at `spec/changes/parked-<topic-slug>/grill.md`.
   - Read relevant `spec/specs/<domain>/<capability>.md` files and active `spec/changes/` folders to check for conflicts or overlapping work.
3. Verify relevant codebase or environment facts directly before forming questions.

### 2. Surface Conflicts, Ambiguous Terms & Interview Boundaries

- **Spec or Constitution Conflicts**: When the user's request contradicts `CONSTITUTION.md`, an existing rule in `spec/specs/`, or an active change in `spec/changes/`, make resolving that exact conflict your very first question.
- **Terminology Consistency**: Align with terms defined in `OVERVIEW.md` (`## 2. Glossary`); call out ambiguous or conflicting nouns and agree on a clear term.
- **Intent Only (No Implementation Micromanagement)**: Ask strictly about user-visible workflows, product/domain boundaries, external contracts, error/permission expectations, and global stack or architectural rules. Do NOT grill the user on internal implementation details or file layouts that can be decided freely within `CONSTITUTION.md` bounds.

### 3. Ask Strictly ONE Question per Turn (or Fast-Handoff When Zero Ambiguity Exists)

**Ask only ONE single question per message** (batch multiple questions ONLY if the user explicitly asks you to batch):

- **Zero-question fast handoff**: If `spec/grill.md` was not started yet, `CONSTITUTION.md` has no `(Pending foundational setup)` placeholders, **zero** conflicts exist, and **zero** unstated product, UX, boundary, or dependency assumptions are required, skip filler questions — read [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately, draft the change package, and stop for user approval.
- **Pick the highest-leverage open question**: Choose the one decision that unlocks the most downstream choices (or resolves the biggest conflict first), paired with one clear recommended answer in the user's conversation language:

```markdown
❓ **<Question title>**: <Concise context, edge case, or option trade-offs>

➡️ **Recommended**: <Your recommended choice and one-sentence rationale>
```

### 4. Persist Every Answer Immediately to `spec/grill.md` (Anti-Compression Memory)

Long interviews get compacted or split across stateless sessions, and scope is not yet firm enough to pick a `<change-slug>`. **Upon asking the first question and after EVERY user answer, write the updated interview state to `spec/grill.md` in American English before asking the next question** (save to disk only during active Q&A turns — wait until the interview concludes to create a single Git commit):

1. `## Seed Intent` (1 to 2 sentences capturing the goal)
2. `## Settled Decisions` (append **only decisions explicitly confirmed by the user** — never sneak unasked assumptions or internal implementation details here; update an entry if the user pivots; prefix decisions that initialize or amend `OVERVIEW.md` or `CONSTITUTION.md` with `[GLOBAL]` so planning compiles them into `proposal.md` `## Global Updates`)
3. `## Open Frontier` (short bullet list of remaining open decision branches — remove items as they are answered and add newly unlocked child branches)

## Completion Criterion

Once `## Open Frontier` in `spec/grill.md` is empty:

1. **Dropped or Already-Satisfied Idea**: If no `spec/grill.md` was created, stop cleanly with zero files written; if `spec/grill.md` exists and the user drops the idea, record `Status: Dropped (<reason>)` in `spec/grill.md`, move it to `spec/changes/archive/<YYYY-MM-DD>-<topic-slug>-dropped/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`), stage both the archive path and the `spec/grill.md` removal, and create one clean English Git commit.
2. **Converged Scope**: Ensure the final answer is saved in `spec/grill.md`, stage `spec/grill.md` alone and create **one clean English Git commit** recording the converged interview checkpoint, then present a tight bulleted recap of settled decisions in the user's conversation language (calling out any `[GLOBAL]` updates for `OVERVIEW.md` or `CONSTITUTION.md`) and ask the user to confirm so you can generate the change plan. Wait for confirmation in a new turn.

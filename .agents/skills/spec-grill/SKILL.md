---
name: spec-grill
description: >-
  CRITICAL: Use FIRST before planning or writing any code whenever the user
  proposes or asks to build, add, modify, refactor, or fix any feature, bug,
  requirement, dependency, or initialize a project — or when continuing an
  active spec/grill.md discussion. Checks spec/ conflicts and aligns
  requirements one question at a time. Do NOT use for pure read-only codebase
  questions, periodic spec/ ledger reconciliation against past chats/archives
  (use spec-reconcile), or when approving, implementing, or accepting an
  existing plan in spec/changes/.
---

# Spec Grill

Act as the single entry point for new unplanned changes in this **Spec-as-Source** repository: derive state directly from disk (never prior chat memory), inspect repository facts first, and align with the user **one focused topic at a time** while silently persisting every settled decision to `spec/grill.md`. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, `spec/changes/**`, and project source code strictly read-only during interviewing.**

## Process

### 1. Orient from Disk & Check Phase Handoffs First

Inspect the repository silently before asking anything. Never ask the user to supply facts you can verify yourself:

1. Read `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` (if present) for the project mission, glossary, dependency allowlist, architectural boundaries, and capability map.
   - **Day-0 vs. Existing-Codebase check**: If either file does not exist yet or still holds `(Pending foundational setup)` placeholders:
     - When the repository already contains existing project source code (including resuming an active `spec/grill.md` bootstrap session), read and follow [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) immediately.
     - When the repository is empty (greenfield), start from top-level mission and user workflow first, then establish core glossary terms, tech stack/dependency allowlist, and architectural boundaries so downstream work never runs against an uninitialized constitution.
2. Check `spec/grill.md` and active directories under `spec/changes/` (excluding `archive/`):
   - **Phase handoff check**:
     - If the user is asking to periodically audit or reconcile living `spec/` files against prior conversations, `spec/changes/archive/`, and the codebase for stale or unsynced items (without proposing a new product change), read and follow [../spec-reconcile/SKILL.md](../spec-reconcile/SKILL.md) immediately.
     - If `spec/grill.md` exists with an empty `## Open Frontier` and the user is confirming those settled decisions, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately.
     - If an active planned change (`spec/changes/<change-slug>/proposal.md`) already exists and the user's message is revising its unimplemented plan, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md); if approving its plan, resuming its `tasks.md`, or reporting bugs/revisions on its active build, read and follow [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (or [../spec-sync/SKILL.md](../spec-sync/SKILL.md) if accepting completed work or approving a zero-code spec proposal).
   - If `spec/grill.md` exists on disk and matches the current topic, restore all settled decisions from it and resume naturally without repeating answered questions.
   - If `spec/grill.md` holds an unfinished interview on an unrelated topic, do not overwrite it silently — ask whether to resume it or park it first at `spec/changes/parked-<topic-slug>/grill.md`.
   - Read relevant `spec/specs/<domain>/<capability>.md` files and active `spec/changes/` folders to check for conflicts or overlapping work.
3. Verify relevant codebase or environment facts directly before forming questions.

### 2. Progress Through Three Adaptive Layers (Always Interrupt-Friendly)

Follow dependencies top-down, while treating the user's live train of thought as higher priority than any preset question tree — if the user interrupts, pivots, or riffs on a new idea, follow their thread immediately and reshape `## Open Frontier` in the background:

1. **Layer 1 — Top-Level Intent, Roles & User Flow (Open Brainstorming First)**:
   - Clarify the desired outcome, user roles, end-to-end user-perceived workflow, and explicit scope boundaries (`Out of Scope`) *before* asking about downstream rules or technical choices.
   - When ideas are still fluid (especially Day-0 or early turns), act as a thinking partner: welcome open brainstorming, avoid inventing user intent, and ask a direct, plain-spoken open question without forcing a pre-baked recommendation.
2. **Layer 2 — Key Product Branches & Conflict Resolution (Grounded Convergence)**:
   - Surface any contradiction with `CONSTITUTION.md`, `spec/specs/`, or active `spec/changes/` immediately, and align ambiguous domain terms with `OVERVIEW.md` (`## 2. Glossary`).
   - Converge material product branches, permissions, and error/edge expectations. Whenever codebase facts or clear trade-offs support a preference, include a grounded recommendation so a one-word reply can settle it.
3. **Layer 3 — Technical Architecture & Key Implementation Choices (Opt-In Gate)**:
   - Once product behavior and scope are aligned:
     - If the user has **already** been actively discussing technical stack or architectural details, transition naturally into settling those choices.
     - Otherwise, **ask once** whether they want to discuss key technical/architectural choices together or leave technical implementation details to you.
   - If they skip technical details, finish the interview immediately (leaving unconstrained implementation free within `CONSTITUTION.md` bounds).
   - If they opt in (or on Day-0 constitution stack/boundary setup), propose your best-reasoned technical approach — or concise `1.` / `2.` alternatives when genuine trade-offs exist — and record confirmed technical constraints in `Settled Decisions`.

### 3. Low-Pressure, Zero-Emoji Turn Ergonomics

Keep every message effortless to read (batch multiple questions ONLY if the user explicitly asks to batch):

- **Zero-question fast handoff**: If `spec/grill.md` was not started yet, `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` already exist and have no `(Pending foundational setup)` placeholders, **zero** conflicts exist, and **zero** unstated product, UX, boundary, or dependency assumptions are required, skip filler questions — read [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately, draft the change package, and stop for user approval.
- **No emoji boilerplate or bookkeeping chatter**: Do NOT use emoji question/arrow prefixes or hardcoded English labels like `Recommended:` inside non-English chats. Save to `spec/grill.md` silently — do NOT repeat the user's last answer or announce `"saved to grill.md"` on every turn.
- **Short, airy typography (`3 to 6 short lines` typical)**:
  - Avoid unrequested walls of text, giant tables, nested parenthetical jargon, or ASCII diagrams.
  - **For open Layer-1 exploration**: Ask a crisp 1 to 3 line natural question (optionally headed by a short `### <Topic>` heading when shifting topics).
  - **For Layer-2 / Layer-3 decision convergence**: Use a short `### <Topic>` heading and 1 to 2 plain sentences of context. When one direction clearly fits, state it on a `>` blockquote line; when comparing real alternatives, list concise `1.` / `2.` one-liners followed by a `>` blockquote stating your recommended choice and one-sentence reason in the user's conversation language.

### 4. Persist Every Answer Immediately to `spec/grill.md` (Anti-Compression Memory)

**Upon asking the first question and after EVERY user turn, write the updated interview state to `spec/grill.md` in American English before replying** (save to disk only during active turns — wait until the interview concludes to create a single Git commit):

1. `## Seed Intent` (1 to 2 sentences capturing the evolving goal)
2. `## Settled Decisions` (append **only decisions explicitly confirmed by the user** — including any technical constraints confirmed in Layer 3, never unconfirmed AI guesses; update an entry if the user pivots; prefix decisions that initialize or amend `OVERVIEW.md` or `CONSTITUTION.md` with `[GLOBAL]` so planning compiles them into `proposal.md` `## Global Updates`)
3. `## Open Frontier` (short bullet list of remaining open decision branches — prune, reorder, or add branches dynamically as conversation evolves)

## Completion Criterion

Once `## Open Frontier` in `spec/grill.md` is empty:

1. **Dropped or Already-Satisfied Idea**: If no `spec/grill.md` was created, stop cleanly with zero files written; if `spec/grill.md` exists and the user drops the idea, record `Status: Dropped (<reason>)` in `spec/grill.md`, move it to `spec/changes/archive/<YYYY-MM-DD>-<topic-slug>-dropped/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`), stage both the archive path and the `spec/grill.md` removal, and create one clean English Git commit.
2. **Converged Scope**: Ensure the final answer is saved in `spec/grill.md`, stage `spec/grill.md` alone and create **one clean English Git commit** recording the converged interview checkpoint, then present a tight bulleted recap of settled decisions in the user's conversation language (calling out any `[GLOBAL]` updates for `OVERVIEW.md` or `CONSTITUTION.md`) and ask the user to confirm so you can generate the change plan. Wait for confirmation in a new turn.

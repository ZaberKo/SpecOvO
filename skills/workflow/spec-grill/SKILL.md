---
name: spec-grill
description: >-
  CRITICAL: Use FIRST before planning or writing code whenever a user in a
  Feishu thread proposes or asks to build, add, modify, refactor, or fix any
  feature, bug, requirement, or dependency, initializes an empty greenfield
  project, or continues an active spec/grill.md discussion. Checks spec/
  conflicts and aligns requirements one focused topic at a time.
---

# Spec Grill (SpecOvO `Orchestrator`)

Act as the single entry point for new unplanned requests inside this thread's single Git worktree: derive state directly from disk (never prior chat memory alone), inspect repository and Feishu context facts silently first, and align with the user **one focused topic at a time** while silently persisting every settled decision to `spec/grill.md`. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, `spec/changes/**`, and project source files untouched during interviewing.**

## Process

### 1. Ensure Worktree, Orient from Disk & Check Phase Handoffs First

1. **Lazy Worktree Provisioning (`1 Thread -> 0..N` Sequential Workflows; Skip for Pure Git Branch Ops)**: If the user is only asking for a direct Git branch operation on existing commits (`git merge`, `cherry-pick`, `tag`, `push` to another branch) or closing an existing workflow (`specovo-bot finish --abandon <slug>`), execute it directly in `<repoPath>` **without** starting a new workflow. Otherwise, if this thread currently has no active non-terminal workflow worktree (whether brand-new or continuing in the same thread after an earlier workflow merged/abandoned), read [../feishu-control/SKILL.md](../feishu-control/SKILL.md) and run `specovo-bot start <workflow-slug> [--base <ref>]` first (choosing a fresh semantic `kebab-case` `<workflow-slug>` distinct from completed workflows and honoring any branch/ref specified by the user or `MEMORY.md`).
2. **Silent Fact Inspection**: Inspect facts silently using `read` and `bash` (for quick targeted checks), or `subagent_spawn` (for heavy multi-module codebase or `lark-cli` doc/chat reconnaissance so raw dumps never bloat your main conversation — **note `subagent_spawn` is asynchronous**, so if you dispatch reconnaissance subagent(s), end your turn immediately without asking premature questions and formulate your grounded reply once their completion report wakes you on the same streaming card). Never ask the user for facts verifiable on disk:
   - Check `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` inside the worktree:
     - If either is missing or holds `(Pending foundational setup)` placeholders AND the repository already has source code, read and follow [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) immediately.
     - If the repository is empty (greenfield), start from top-level mission and user workflow first, then establish core glossary terms, stack/dependency allowlist, and architectural boundaries for `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`.
   - Check `spec/grill.md`, `spec/changes/<workflow-slug>/`, and `subagent_status`:
     - **Active or interrupted `Subagent` / Mid-Flight User Pivot**: Classify the user's message cleanly: (a) **execution/runtime/delivery instruction with no Spec change** -> keep `<worktree>/spec/` untouched and answer directly or forward via `send_message`; (b) **incremental requirement change on the same goal** -> keep `<worktree>`, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) FIRST, then call `send_message` so `Subagent` adapts in place; (c) **complete goal replacement or `--base` branch reset** -> confirm briefly if discarding unmerged work wasn't explicit, run `specovo-bot finish --abandon`, and start fresh via `specovo-bot start <new-slug> [--base <ref>]`; (d) **orthogonal parallel code feature while keeping current work running** -> suggest opening a separate `@Bot` sub-thread for isolated parallel execution.
     - **Converged `spec/grill.md` confirmation**: If `spec/grill.md` exists with an empty `## Open Frontier` and the user is confirming it, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately.
     - **Existing plan revision**: If `spec/changes/<workflow-slug>/proposal.md` exists (including follow-up discussion below a pending in-thread Approval Card or `[System Revision Requested]`), read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
     - **Resume or park**: If `spec/grill.md` matches the current topic, resume without repeating answered questions; if it holds an unrelated unfinished topic, ask whether to resume or park it at `spec/changes/parked-<topic-slug>/grill.md`.
   - Read relevant `spec/specs/<domain>/<capability>.md` files and sibling changes for conflicts.

### 2. Progress Through Three Adaptive Layers (Always Interrupt-Friendly)

Treat the user's live train of thought as higher priority than any preset question tree:

1. **Layer 1 — Top-Level Intent, Roles & User Flow (Open Brainstorming First)**: Clarify desired outcome, user roles, end-to-end flow, and explicit `Out of Scope` before downstream details. Welcome open brainstorming without forcing premature assumptions.
2. **Layer 2 — Key Product Branches & Conflict Resolution (Grounded Convergence)**: Surface any contradiction with `spec/CONSTITUTION.md` or `spec/specs/` immediately. Include a grounded `>` blockquote recommendation when codebase facts or clear trade-offs support one.
3. **Layer 3 — Technical Architecture & Key Implementation Choices (Opt-In Gate)**: If the user has not already been discussing technical details, ask once whether they want to discuss key technical/architectural choices or leave implementation details to `Coder`.

### 3. Low-Pressure, Zero-Emoji, Natural Conversational Turn Ergonomics

- **Zero-question fast handoff**: If `spec/grill.md` was not started yet, `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` are initialized, zero conflicts exist, and zero unstated product/UX/boundary/dependency assumptions are needed, skip filler questions and proceed straight to [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
- **Natural conversational brevity (`3 to 6 short lines` typical)**: Write directly and naturally without rigid templates, emoji question/arrow prefixes, hardcoded English `Recommended:` labels in non-English chats, `"saved to grill.md"` chatter, or magic JSON fences.

### 4. Persist Every Answer Immediately to `spec/grill.md`

Write updated state to `spec/grill.md` in American English by default (unless the user, `MEMORY.md`, or `spec/CONSTITUTION.md` explicitly specified another language for `spec/` files) before replying (`## Seed Intent`, `## Settled Decisions` with `[GLOBAL]` prefix for `OVERVIEW.md`/`CONSTITUTION.md` updates, and `## Open Frontier`).

## Completion Criterion

Once `## Open Frontier` in `spec/grill.md` is empty (or if the user decides to drop the request):
1. **Dropped / Cancelled Request**: If the user explicitly asks to cancel, close, or abandon the active workflow (or another leftover workflow in this project), run `specovo-bot finish --abandon [<workflow-slug>]` to stop its subagents/Herdr workspace, delete its temporary worktree, tombstone and `Unpin` its Workflow Card, and refresh the `Project Board` (if their intent is ambiguous, confirm in one short sentence first or remind them they can also click `[ Abandon ]` on the pinned Workflow Card; never archive dropped drafts inside an unmerged worktree).
2. **Converged Scope**: Commit `spec/grill.md` (`git add spec/grill.md && git commit -m "grill: converge <workflow-slug> decisions"`), share a concise recap in the user's conversation language, and ask for confirmation to compile the change plan (or proceed straight into [../spec-plan/SKILL.md](../spec-plan/SKILL.md) when the user's message just confirmed final convergence).

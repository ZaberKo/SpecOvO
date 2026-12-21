---
name: spec-grill
description: >-
  Use FIRST before planning whenever a user in a Feishu thread proposes to
  build, add, modify, refactor, or fix a feature, bug, requirement, or
  dependency, initializes an empty Day-0 project, or continues an active
  grill.md interview. Checks Spec/Constitution conflicts and aligns requirements
  strictly one question at a time.
---

# Spec Grill (SpecOvO `Orchestrator`)

Act as the single entry point for new unplanned requests inside this thread's isolated flattened `Spec worktree`: derive state directly from disk (never prior chat memory alone), inspect repository and Feishu context facts first, and interview the user — **strictly one question at a time** — while saving every settled answer immediately to `grill.md`. **Keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, `changes/**`, and `Target Code Repo` files strictly read-only during interviewing.**

## Process

### 1. Orient from Disk, Feishu Context & Phase Handoffs First

Inspect facts silently before asking anything using `read`, `bash`, and read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`). Whenever the user references prior group/thread discussions or links Feishu Docs, Wiki nodes, or Sheets, query them on demand via `lark-cli` (`lark-im`, `lark-doc`, `lark-wiki`, `lark-sheets`) directly or inside a read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`) so raw document text does not bloat your main conversation:

1. Read `OVERVIEW.md` and `CONSTITUTION.md` at the `Spec worktree` root for project mission, glossary, dependency allowlist, architectural boundaries, and capability map.
   - **Uninitialized project check (`initialized=false` or `(Pending foundational setup)` placeholders)**:
     - When `Target Code Repo` already contains existing source files, read and follow [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) immediately.
     - When `Target Code Repo` is empty (Day-0 greenfield), interview the Project `Maintainer` one question per turn on foundational mission, glossary, tech stack/dependency allowlist, and architectural boundaries first.
2. Check `grill.md`, active directories under `changes/` (excluding `archive/`), and any live background `Subagent` execution status:
   - **Active background `spec-apply` or `spec-verify` run**:
     - For progress questions, answer directly from centralized progress state without disturbing the running `Subagent`.
     - For answers to a parked `ask_bot` question, invoke `reply_subagent` (updating and committing `changes/<slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) first if the answer establishes a new Spec rule).
     - For mid-execution requirement additions or changes from the requester or a `Maintainer`, align any ambiguity, then read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) to update and commit `changes/<slug>/` and invoke `steer_subagent`.
   - **Converged `grill.md` confirmation**: If `grill.md` exists with an empty `## Open Frontier` and the user confirms those settled decisions, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately.
   - **Existing unimplemented plan revision**: If `changes/<change-slug>/proposal.md` already exists in `intake` / `plan_review` and the user is revising it, read and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md).
   - **Resume active interview**: If `grill.md` exists and matches the current request, restore its settled decisions and resume directly at the next `## Open Frontier` item without repeating answered questions.
3. Read relevant `specs/<domain>/<capability>.md` files and verify `Target Code Repo` facts via read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`) before forming questions.

### 2. Surface Conflicts, Ambiguous Terms & Interview Boundaries

- **Spec or Constitution Conflicts**: When a request contradicts `CONSTITUTION.md` or an existing rule in `specs/`, make resolving that exact conflict your very first question.
- **Terminology Consistency**: Use terms defined in `OVERVIEW.md` (`## 2. Glossary`); flag ambiguous nouns early and align on a clear term.
- **Intent Only (No Implementation Micromanagement)**: Ask strictly about user-visible workflows, domain/product boundaries, external contracts, permission/error expectations, and global stack rules. Never grill users on internal file layouts or implementation details that `Coder` can decide freely within `CONSTITUTION.md` bounds.

### 3. Ask Strictly ONE Question per Turn (or Fast-Handoff When Zero Ambiguity Exists)

**Ask only ONE single question per message** (batch multiple questions ONLY if the user explicitly asks to batch):

- **Zero-question fast handoff**: If `grill.md` was not started yet, `CONSTITUTION.md` is initialized, **zero** conflicts exist, and **zero** unstated product, UX, boundary, or dependency assumptions are required, skip filler questions — read and execute [../spec-plan/SKILL.md](../spec-plan/SKILL.md) immediately to compile `changes/<change-slug>/`, run fresh-context Gate-1 pre-review, commit `plan(<change-slug>): ...`, and let host readiness dispatch Gate-1 approval.
- **Highest-leverage question format** (opening every paragraph/bullet with a standalone conclusion sentence in the user's conversation language):

```markdown
❓ **<Question title>**: <Concise context, edge case, or option trade-offs>

➡️ **Recommended**: <Your recommended choice and one-sentence rationale>
```

### 4. Persist Every Answer Immediately to `grill.md` (Anti-Compression Memory)

Upon asking the first question and after EVERY user answer, write the updated interview state to `grill.md` at the `Spec worktree` root in American English before replying (write to disk during active Q&A turns without per-turn Git commits until convergence):

1. `## Seed Intent` (1 to 2 sentences capturing the goal)
2. `## Settled Decisions` (append **only user-confirmed decisions** — never sneak unasked assumptions here; update an entry if the user pivots; prefix decisions that initialize or amend `OVERVIEW.md` or `CONSTITUTION.md` with `[GLOBAL]`)
3. `## Open Frontier` (remaining open decision branches — remove items as answered; leave empty or write `- None (converged).` once converged)

## Completion Criterion

Once `## Open Frontier` in `grill.md` is empty:
1. Ensure the final answer is saved in `grill.md`, stage `grill.md` alone via `bash` (`git add grill.md && git commit -m "grill: converge <topic> decisions"`), and create **one clean English phase-end Git commit** in the `Spec worktree`.
2. Present a concise bulleted recap of settled decisions in the user's conversation language (calling out any `[GLOBAL]` updates for `OVERVIEW.md` or `CONSTITUTION.md`) and ask the user to confirm compiling the Gate-1 plan (or proceed straight into [../spec-plan/SKILL.md](../spec-plan/SKILL.md) when the user's message just confirmed final convergence).

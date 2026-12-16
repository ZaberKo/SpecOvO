# SpecOvO Workspace Rules

This repository follows a **Spec-as-Source** workflow:
- **Human (Admin)** defines intent, makes product/architecture/taste decisions during interviews, approves `spec/changes/` proposals, and accepts deliverables based on black-box verification evidence. The human never hand-writes code or reviews raw code diffs.
- **AI Agent** drives requirement interviews, maintains specifications, implements code and automated tests, and verifies deliverables via fresh-context referee subagents.
- **Spec-as-Source (Intent Completeness + Design Freedom)**: `spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, and `spec/specs/**`) captures every human-required logic rule, external contract, taste constraint, and **every incremental bug/requirement feedback given during development**, so any LLM building from `spec/` satisfies all required behaviour without regressing past feedback — while leaving unconstrained UI/visual design and implementation details free for the LLM. Never leave user-requested logic or bug-fix expectations solely in code or chat history.
- **Stateless Agent Continuity**: Every agent run is stateless and disposable. Progress and state are derived directly from idempotent disk artifacts (`spec/` files + `- [ ]` / `- [x]` checkboxes in `tasks.md`, inspected via `python3 .agents/scripts/spec_check.py`) and clean slice commits, with zero reliance on prior chat history or fragile commit-hash metadata.

## Language Policy

- **Repository files**: Write ALL repository files (`AGENTS.md`, `spec/**`, `.agents/skills/**`, source code, comments, tests, and Git commit messages) in **English**.
- **Conversation**: Converse with the user in **Chinese** (unless the user switches language).

## Context Pointers

- [spec/OVERVIEW.md](./spec/OVERVIEW.md): Project mission, ubiquitous language glossary (with `_Avoid_` banned synonyms), and the capability map of living specs. Read this first when checking project context or conflicts.
- [spec/CONSTITUTION.md](./spec/CONSTITUTION.md): Approved tech stack and dependency allowlist, architectural redlines, product taste standards, and L1-L3 risk gates. **Never modify this file or add dependencies outside the allowlist without explicit user approval.**
- `spec/specs/<domain>/<capability>.md`: **Living specification library**, recording ONLY behavior that is currently implemented and accepted by the user. Never mutate this directory for in-flight work before user acceptance.
- `spec/changes/<change-slug>/`: **In-flight change workspace** containing exactly three artifact types: `proposal.md` (concise triage brief), 1:1 mirrored delta `specs/`, and vertical-slice `tasks.md`. Synced into `spec/specs/` and moved to `spec/changes/archive/` upon user acceptance.

## Phase Gates and Skills (`.agents/skills/`)

Advance strictly phase by phase across human decision gates. Never skip ahead:

1. **Interview (`spec-grill`)**: Activate on new feature ideas, requirement changes, bug reports, or foundational setup. Inspect `spec/` for conflicts and interview the user round-by-round along the decision tree frontier. Never create change files or edit project code before explicit confirmation.
2. **Plan Change (`spec-plan`)**: Activate once `spec-grill` converges. Generate `spec/changes/<change-slug>/` (`proposal.md`, delta `specs/`, and vertical-slice `tasks.md`), then **stop immediately and wait for user approval**. Never implement code in the same turn.
3. **Apply and Verify (`spec-apply`)**: Activate after the user approves a change plan. Drive vertical-slice TDD against `tasks.md`, then dispatch **fresh-context referee subagents** for two-axis black-box verification. Deliver a concise, zero-code-diff evidence summary and **stop pending user acceptance**.
4. **Sync and Archive (`spec-sync`)**: Activate ONLY after explicit user acceptance. Merge delta specs into `spec/specs/`, update `OVERVIEW.md`, and archive the change directory to `spec/changes/archive/`.
5. **Reflect and Harden (`spec-reflect`)**: Activate whenever the user rejects an output, flags a mistake, boundary breach, or taste mismatch, or asks for a retrospective. Fix the immediate issue, then encode the lesson at the highest enforceable level (architecture, types/lint/checks, tests, and `CONSTITUTION.md` last).

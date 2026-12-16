# Spec-as-Source Workspace Rules

This repository follows a **Spec-as-Source** workflow:
- **Human (Admin)** defines intent, makes product/architecture/taste decisions, approves `spec/changes/` plans, and accepts deliverables from black-box evidence. The human never hand-writes code or reviews raw code diffs.
- **AI Agent** interviews for clarity, maintains specifications, builds code and behavioral tests, and verifies deliverables through fresh-context referee subagents.
- **Intent Completeness + Design Freedom**: `spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, and `spec/specs/**`) captures every human-required logic rule, external contract, taste constraint, and **every incremental bug or requirement feedback given during development**, so any LLM building from `spec/` satisfies all required behavior without regressing past feedback — while leaving unconstrained UI/visual design and internal implementation choices free for the LLM. Never leave user-requested logic or bug-fix expectations solely in code or chat history.
- **Stateless Agent Continuity**: Every agent run is stateless and disposable. Derive active state directly by reading disk artifacts (`spec/` files, `- [ ]` / `- [x]` checkboxes in `tasks.md`, and `git status` / `git log`) rather than relying on prior chat memory.

## Language Policy

- **Repository files**: Write all repository prose, identifiers, specs, skills, comments, tests, and Git commit messages in **English** (American spelling). Quoted user-facing localized copy literals (e.g., localized UI/message strings) and i18n test fixtures are permitted where required by product behavior.
- **Conversation**: Converse with the user in **Chinese** (unless the user switches language).

## Context Pointers

- [spec/OVERVIEW.md](./spec/OVERVIEW.md): Project mission, ubiquitous language glossary (with `_Avoid_` banned synonyms), and the capability map of accepted living specs. Read first when checking context or conflicts.
- [spec/CONSTITUTION.md](./spec/CONSTITUTION.md): Approved tech stack and dependency allowlist, architectural redlines, product taste rules, and L1–L3 risk gates. **Never modify this file or add dependencies outside the allowlist without explicit user approval.**
- `spec/specs/<domain>/<capability>.md`: **Living specification library**, recording ONLY behavior currently implemented and accepted by the user. Leave untouched during in-flight work until `spec-sync`.
- `spec/changes/<change-slug>/`: **In-flight change workspace** holding optional `grill.md` (incremental interview decision log), `proposal.md`, 1:1 mirrored delta `specs/`, and vertical-slice `tasks.md`. Synced into `spec/specs/` and archived to `spec/changes/archive/` upon user acceptance.

## Phase Gates & Workflow Routing (`.agents/skills/`)

Advance across human decision gates without skipping ahead:

1. **Interview (`spec-grill`)**: For unplanned features, scope changes, ambiguous bug reports, or Day-0 `OVERVIEW.md`/`CONSTITUTION.md` setup. Asks **one question at a time** and persists each settled answer to disk immediately (`OVERVIEW.md`/`CONSTITUTION.md` for global setup, or `spec/changes/<slug>/grill.md` for feature changes) so long interviews survive context compression and session handoffs. Unambiguous `L1` fixes with zero conflicts may proceed straight to `spec-plan`.
2. **Plan (`spec-plan` -> Gate 1 Approval)**: Synthesize or revise `spec/changes/<change-slug>/` (`proposal.md`, delta `specs/`, `tasks.md`), then **stop for user sign-off**.
3. **Apply & Verify (`spec-apply` -> Gate 2 Acceptance)**: Execute pending `- [ ]` slices via TDD (and reconcile disk specs/tasks first on any mid-flight or Gate-2 revision feedback), verify live state with independent referees, and **stop with a zero-code-diff evidence brief**.
4. **Sync & Archive (`spec-sync`)**: Run **only after explicit Gate-2 user acceptance**. Idempotently merge deltas into `spec/specs/` (and any accepted `L3` amendments into `CONSTITUTION.md`), update `OVERVIEW.md`, and archive the change folder.
5. **Reflect & Harden (`spec-reflect`)**: When the user rejects an output for a mistake, boundary breach, or taste mismatch, remediate within the active phase gate and encode the lesson at the highest enforceable level (architecture -> types/lint -> tests -> user-approved `CONSTITUTION.md` rule).

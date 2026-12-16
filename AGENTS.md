# Spec-as-Source Workspace Rules

This repository follows a **Spec-as-Source** workflow:
- **Intent Completeness + Design Freedom**: `spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, and `spec/specs/**`) defines every required behavior, external contract, project constraint, and **every incremental requirement or bug-fix expectation added during development**, so any LLM building from `spec/` satisfies all required behavior without regressing past feedback — while leaving unconstrained UI/visual design and internal implementation choices free. Never leave user-requested logic or bug-fix rules solely in code, `grill.md`, or chat history.
- **Stateless Agent Continuity**: Every agent session is stateless and disposable. Derive active state directly from disk (`spec/` files, `- [ ]` / `- [x]` checkboxes in `tasks.md`, and `git status` / `git log`) rather than relying on prior chat memory.

## Language Policy

- **Repository files**: Write all repository prose, identifiers, specs, skills, comments, tests, and Git commit messages in **English** (American spelling). Quoted user-facing localized copy literals and i18n test fixtures are permitted where required by product behavior.
- **Conversation**: Converse with the user in **Chinese** (unless the user switches language).

## Context Pointers & Ledger Boundaries

- [spec/OVERVIEW.md](./spec/OVERVIEW.md): Accepted project mission, domain glossary, and capability map of accepted living specs. Read first when checking context or conflicts.
- [spec/CONSTITUTION.md](./spec/CONSTITUTION.md): Accepted tech stack and dependency allowlist, architectural boundaries, and project conventions/taste rules. **Never modify this file or add dependencies outside the allowlist without explicit user approval.**
- `spec/specs/<domain>/<capability>.md`: **Accepted living specification library**, recording ONLY behavior currently implemented and accepted by the user.
- **Main Ledger Immutability**: Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` strictly read-only during `spec-grill`, `spec-plan`, and `spec-apply`. Update them atomically in `spec-sync` after user acceptance (except user-approved `spec-reflect` rule updates).
- `spec/grill.md`: **Active pre-change interview scratchpad** (no `<slug>` required while scope is still fluid). Moved into `spec/changes/<change-slug>/grill.md` once `spec-plan` names the change.
- `spec/changes/<change-slug>/`: **In-flight change folder** holding `proposal.md` (including optional `## Global Updates` for `OVERVIEW.md`/`CONSTITUTION.md`), 1:1 mirrored delta `specs/`, `tasks.md`, and optional `grill.md`. Synced into `spec/` and archived to `spec/changes/archive/` upon user acceptance.

## Workflow Phases (`.agents/skills/`)

Never edit production code directly from an unplanned prompt. Load and follow the matching skill across user checkpoints without skipping ahead:

1. **Interview (`spec-grill`)**: Mandatory single entry point for every new unplanned request (features, bugs, scope changes, or Day-0 foundation setup). Checks existing `spec/` and codebase facts first: if any conflict or open decision exists, asks **strictly one question at a time** and saves each answer immediately to `spec/grill.md`; if zero conflicts and zero unstated assumptions exist on an initialized constitution, chains directly into `spec-plan`.
2. **Plan (`spec-plan`)**: Names `<change-slug>`, moves `spec/grill.md` into `spec/changes/<change-slug>/grill.md`, compiles 100% of settled decisions into `proposal.md`, delta `specs/`, and `tasks.md` (omitting `tasks.md` only for zero-code global `OVERVIEW.md`/`CONSTITUTION.md` updates), then **stops for user approval**.
3. **Apply (`spec-apply`)**: Executes pending `- [ ]` tasks against baseline `spec/` overlaid with `spec/changes/<change-slug>/` (updating disk specs/tasks first on any mid-flight feedback), verifies tests and spec scenarios pass, and **stops for user acceptance**. (Zero-code global updates skip `spec-apply` after plan approval and go straight to `spec-sync`.)
4. **Sync (`spec-sync`)**: Runs **only after explicit user acceptance**. Idempotently merges `specs/**` and `proposal.md` `## Global Updates` into `spec/specs/`, `spec/OVERVIEW.md`, and `spec/CONSTITUTION.md`, and archives the change folder.
5. **Reflect (`spec-reflect`)**: When the user rejects an output or corrects a mistake/taste mismatch, fixes the active phase artifact/code and records missing behavioral expectations in `specs/**` or user-approved project rules in `CONSTITUTION.md`.

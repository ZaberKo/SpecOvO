# Spec-as-Source Workspace Rules

This repository follows a **Spec-as-Source** workflow:
- **Human (Admin)** defines intent, makes product/architecture/taste decisions, approves `spec/changes/` plans, and accepts deliverables from black-box evidence. The human never hand-writes code or reviews raw code diffs.
- **AI Agent** interviews for clarity, maintains specifications, builds code and behavioral tests, and verifies deliverables through fresh-context referee subagents.
- **Intent Completeness + Design Freedom**: `spec/` (`OVERVIEW.md`, `CONSTITUTION.md`, and `spec/specs/**`) captures every human-required logic rule, external contract, taste constraint, and **every incremental bug or requirement feedback given during development**, so any LLM building from `spec/` satisfies all required behavior without regressing past feedback — while leaving unconstrained UI/visual design and internal implementation choices free for the LLM. Never leave user-requested logic or bug-fix expectations solely in code, `grill.md`, or chat history.
- **Stateless Agent Continuity**: Every agent run is stateless and disposable. Derive active state directly by reading disk artifacts (`spec/` files, `- [ ]` / `- [x]` checkboxes in `tasks.md`, and `git status` / `git log`) rather than relying on prior chat memory.

## Language Policy

- **Repository files**: Write all repository prose, identifiers, specs, skills, comments, tests, and Git commit messages in **English** (American spelling). Quoted user-facing localized copy literals (e.g., localized UI/message strings) and i18n test fixtures are permitted where required by product behavior.
- **Conversation**: Converse with the user in **Chinese** (unless the user switches language).

## Context Pointers & Ledger Boundaries

- [spec/OVERVIEW.md](./spec/OVERVIEW.md): Accepted project mission, ubiquitous language glossary (with `_Avoid_` banned synonyms), and the capability map of accepted living specs. Read first when checking context or conflicts.
- [spec/CONSTITUTION.md](./spec/CONSTITUTION.md): Accepted tech stack and dependency allowlist, architectural redlines, and product taste rules. **Never modify this file or add dependencies outside the allowlist without explicit user approval.**
- `spec/specs/<domain>/<capability>.md`: **Accepted living specification library**, recording ONLY behavior currently implemented and accepted by the user.
- **Main Ledger Immutability**: Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` strictly read-only during `spec-grill`, `spec-plan`, and `spec-apply`. Update them atomically in `spec-sync` after user acceptance (the sole exception is a user-approved `spec-reflect` taste rule).
- `spec/grill.md`: **Active pre-change interview scratchpad** (no `<slug>` required while scope is still fluid). Moved into `spec/changes/<change-slug>/grill.md` once `spec-plan` names the change.
- `spec/changes/<change-slug>/`: **In-flight change transaction** holding `proposal.md` (including optional `## Global Updates` for `OVERVIEW.md`/`CONSTITUTION.md`), 1:1 mirrored delta `specs/`, vertical-slice `tasks.md`, and optional `grill.md`. Synced into `spec/` and archived to `spec/changes/archive/` upon user acceptance.

## Phase Gates & Workflow Routing (`.agents/skills/`)

Never edit production code directly from a raw prompt. Always load and follow the matching skill across human decision gates without skipping ahead:

1. **Interview (`spec-grill`)**: Mandatory single entry point for every new unplanned request (features, bug reports, scope changes, or Day-0 foundation setup). Checks existing `spec/` and codebase facts first: if any conflict or open decision exists, asks **strictly one question at a time** and saves each answer immediately to `spec/grill.md`; if zero conflicts and zero unstated assumptions exist on an already-initialized constitution, chains directly into `spec-plan`.
2. **Plan (`spec-plan` -> Gate 1 Approval)**: Names `<change-slug>`, moves `spec/grill.md` into `spec/changes/<change-slug>/grill.md`, compiles 100% of settled decisions into `proposal.md`, delta `specs/`, and `tasks.md` (omitting `tasks.md` only for zero-code global `OVERVIEW.md`/`CONSTITUTION.md` updates), then **stops for user sign-off**.
3. **Apply & Verify (`spec-apply` -> Gate 2 Acceptance)**: Executes pending `- [ ]` slices via TDD against baseline `spec/` overlaid with `spec/changes/<change-slug>/` (reconciling disk specs/tasks first on any mid-flight feedback), runs parallel fresh-context referees, and **stops with a zero-code-diff evidence brief**. (Zero-code global updates skip `spec-apply` after Gate-1 approval and go straight to `spec-sync`.)
4. **Sync & Archive (`spec-sync`)**: Runs **only after explicit user acceptance** (Gate 2 for code changes, or Gate 1 for zero-code global updates). Idempotently merges `specs/**` and `proposal.md` `## Global Updates` into `spec/specs/`, `spec/OVERVIEW.md`, and `spec/CONSTITUTION.md`, and archives the change folder.
5. **Reflect & Harden (`spec-reflect`)**: When the user rejects an output for a mistake, boundary breach, or taste mismatch, remediates within the active phase gate and encodes the lesson at the highest enforceable level (architecture -> types/lint -> tests -> user-approved `CONSTITUTION.md` rule).

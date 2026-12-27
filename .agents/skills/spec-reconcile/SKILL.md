---
name: spec-reconcile
description: >-
  Periodic out-of-band Spec-as-Source ledger reconciliation. Use when the user
  asks to reconcile, audit, or check living spec/ files against prior
  conversations, spec/changes/archive/, and the current codebase to catch
  stale/superseded content or confirmed decisions that were never persisted to
  spec/. Do NOT use for merging an active change upon acceptance (use spec-sync)
  or starting a new feature/bug change (use spec-grill).
---

# Spec Reconcile

Periodically reconcile the living **Spec-as-Source** main ledger (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**`) against conversation history, archived changes, and current repository reality so nothing confirmed is lost and nothing obsolete lingers. **Keep `spec/` and project source code strictly read-only during diagnosis, never touch application source code during reconciliation, and modify `spec/` only after explicit user confirmation.**

## Process

### 1. Preconditions & In-Flight Isolation

1. Check `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`:
   - If `spec/` has not been initialized yet, hand off to [../spec-bootstrap/SKILL.md](../spec-bootstrap/SKILL.md) (for existing codebases) or [../spec-grill/SKILL.md](../spec-grill/SKILL.md) (for empty repositories).
2. Check `spec/grill.md` and active unarchived directories under `spec/changes/` (excluding `archive/`):
   - Treat active unarchived changes as **in-flight work**: do NOT prematurely merge unfinished in-flight deltas into main `spec/`. (If the user is actually signing off on a completed active change in `spec/changes/<change-slug>/`, hand off to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).)

### 2. Gather Evidence Across Universal Sources (Read-Only)

Cross-reference the current living `spec/` files against three complementary trails (using parallel read-only `research` subagents when `spec/specs/` or `spec/changes/archive/` is large):

1. **Conversation History (Agent-Agnostic)**:
   - Review the **current conversation context** and any prior session transcripts, notes, or references supplied by the user.
   - When running in a fresh session, if your current coding-agent environment natively provides tools, skills, or accessible local session history for this workspace, inspect recent project conversations to extract **explicitly user-confirmed decisions** (ignoring unconfirmed brainstorming or rejected options).
   - Never assume or hardcode a specific coding agent's storage path or log format, and never guess at unseen chats — when raw past conversations are unavailable, rely on the durable repository trails below (asking the user concisely only if a specific external discussion context is needed).
2. **Archived Change Trail (`spec/changes/archive/`)**:
   - Inspect archived change packages chronologically (focusing on `grill.md`, `proposal.md`, and delta `specs/**`).
   - Check both directions: (a) whether every confirmed decision and `## Global Updates` entry from archived changes actually landed in `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**`, and (b) whether later archived changes evolved or retired concepts that are still referenced as outdated assumptions in *other* `spec/specs/` files, `OVERVIEW.md` (`Glossary` / `Capability Map`), or `CONSTITUTION.md`.
3. **Git History & Live Codebase Reality**:
   - Inspect `git log` (especially commits modifying code, dependencies, or configuration outside `spec-sync` commits) and verify live entrypoints/manifests against `spec/`.
   - Distinguish **confirmed ad-hoc changes** (e.g., direct user-requested tweaks committed in code that were never written back to `spec/`) from **ambiguous code-vs-spec divergences** (which might be accidental regressions rather than intentional spec changes).

### 3. Present a Concise Reconciliation Report & Confirm

If `spec/` is already 100% aligned, report a clean status concisely and stop with zero edits. Otherwise, present a compact, low-pressure summary in the user's conversation language grouped only into non-empty categories (citing concrete file paths and sources):

1. **Unsynced Confirmed Decisions (To Add / Update in `spec/`)**: Confirmed decisions from conversations, `spec/changes/archive/`, or intentional commits that are missing or incomplete in `spec/`.
2. **Stale or Superseded Content (To Prune / Refresh in `spec/`)**: Outdated rules, dead `Capability Map` links, retired glossary/dependency entries, or duplicated patchwork clauses accumulated across incremental syncs.
3. **Ambiguous Divergences (Needs User Decision)**: Places where live code and `spec/` conflict without clear confirmation in conversation or archive history — never silently overwrite `spec/` to legitimize a potential code bug; state one clear recommended call (`update spec/ to match code` vs. `keep spec/ and open a bug-fix change`) for confirmation.

**Stop and wait for explicit user confirmation** before editing any `spec/` files.

### 4. Apply Confirmed Realignments & Commit

Once the user confirms which items to apply:

1. Update `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and/or `spec/specs/<domain>/<capability>.md` in American English:
   - **Self-Contained Blueprint Rule**: Keep every file in `spec/` clean, present-tense, and self-contained so any LLM can build from `spec/` without reading `changes/archive/` or `git log` (leave zero changelog clutter or relative phrasing like "previously" or "updated during reconciliation").
   - If retiring an obsolete capability spec file completely, remove it via **`git rm`** (never bare `rm`) and update `## 3. Capability Map` in `spec/OVERVIEW.md`.
   - Do **not** modify application source code during `spec-reconcile` (route any newly identified code work or bug fix to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) or [../spec-plan/SKILL.md](../spec-plan/SKILL.md) after committing the reconciled `spec/` ledger).
2. Stage only the reconciled `spec/` files, confirm `git status` has no unintended edits, and create **one clean English Git commit** (e.g., `docs(spec): reconcile living spec ledger`).
3. Report the updated `spec/` file links concisely in the user's conversation language.

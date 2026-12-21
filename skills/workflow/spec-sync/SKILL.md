---
name: spec-sync
description: >-
  Executed by Orchestrator after Maintainer Gate-2 approval unlocks
  post_gate_2_sync on the latest Spec baseBranch: check for genuine concurrent
  business-rule contradictions, semantically merge changes/<change-slug>/ into
  OVERVIEW.md, CONSTITUTION.md, and living specs/**, archive via git mv, commit,
  and mirror updated living spec/ to Feishu Cloud Docs via lark-cli.
---

# Spec Sync (SpecOvO `Orchestrator`)

Finalize an accepted change inside `Spec worktree` after verified `Maintainer` Gate-2 approval (or Gate-1 approval for a zero-code spec-only change such as Day-0 foundation or `initialize-baseline-spec`) unlocks `post_gate_2_sync` on the latest `Spec` `baseBranch`. Semantically merge deltas into clean, self-contained living specifications, archive the change non-destructively via `git mv`, create 1 clean archive commit, and mirror living `spec/` to Feishu Cloud Docs via `lark-cli`.

## Process

### 1. Orient Fresh on Latest `Spec` `baseBranch` & Verify Readiness

1. Read `OVERVIEW.md`, `CONSTITUTION.md`, affected living `specs/<domain>/<capability>.md` files, and `changes/<change-slug>/{proposal.md, specs/**, tasks.md}` directly from disk in `Spec worktree`.
2. Verify pre-sync invariants:
   - `proposal.md` `Affected Capabilities` matches `changes/<change-slug>/specs/**` 1:1.
   - **Code-bearing change (`tasks.md` exists)**: Confirm `>= 1` `- [x]` items and **zero** unchecked `- [ ]` items.
   - **Zero-code spec-only change (`tasks.md` omitted)**: Confirm `proposal.md` includes `## Global Updates` and/or `changes/<change-slug>/specs/**` deltas.
3. Compute the archive destination `changes/archive/<target-name>`:
   - Use `<change-slug>` as-is if already prefixed with `YYYY-MM-DD-`; otherwise `<YYYY-MM-DD>-<change-slug>`.
   - If that directory already exists under `changes/archive/`, append `-2` (or `-3`, etc.) so `git mv` never silently nests folders.

### 2. Semantic Contradiction Check Against Concurrent Changes

Because active SpecOvO tasks execute lock-free in parallel, sibling changes may have merged into `Spec` `baseBranch` while this change was in flight:

1. Compare `changes/<change-slug>/` (`## Global Updates` and every `specs/<domain>/<capability>.md` delta) semantically against the current living `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**`.
2. **Non-conflicting concurrent edits**: Reconcile additive or orthogonal updates from both changes seamlessly during Step 3.
3. **Genuine business-rule contradiction**: If a concurrently merged change mandates an incompatible contract, invariant, or lifecycle rule that cannot be faithfully reconciled without a product decision:
   - **DO NOT archive `changes/<change-slug>/` or force-overwrite the concurrent rule.**
   - Leave `Spec worktree` unarchived, present the exact conflicting living clause vs. incoming delta clause concisely in-thread with one clear recommended resolution, and **pause cleanly to request Project `Maintainer` arbitration**.

### 3. Semantic In-Place Merge into Living `specs/**`, `OVERVIEW.md` & `CONSTITUTION.md`

Merge every accepted delta cleanly in American English so living `spec/` reads as one authoritative, present-tense blueprint:

1. **Living `specs/<domain>/<capability>.md` (skip when `Affected Capabilities: None`)**:
   - **New capability**: Create `specs/<domain>/<capability>.md` as a clean, present-tense specification (strip delta-only headings/labels).
   - **Modified capability**: Read the living file in full and **semantically merge in-place**:
     - Update `## Purpose & Scope`, `## Concepts & State`, and `## UX & Taste Constraints` in-place when changed.
     - Apply `## ADDED Requirements`, `## MODIFIED Requirements` (replacing outdated or reworded clauses cleanly in-place instead of blindly appending duplicate paragraphs, and honoring `Replaces: ### <Old Name>` renames), and `## REMOVED Requirements` (deleting retired rules completely) while preserving untouched rules verbatim.
     - Leave zero changelog prose or relative references (`"same as before"`, `"see proposal"`) — every living spec must stand completely on its own without reading `changes/archive/` or `src/`.
   - **Retired capability**: When `proposal.md` marks `<domain>/<capability>.md (retired)` and zero requirements remain, remove the living file with **`git rm`** (never bare `rm`).

2. **`OVERVIEW.md` & `CONSTITUTION.md`**:
   - **`## Global Updates` (when present in `proposal.md`)**: Semantically merge accepted updates in-place into `OVERVIEW.md` (`## 1. Mission & Positioning`, `## 2. Glossary`, replacing `(Pending foundational setup)` placeholders and updating `> Status:` on initial bootstrap) and/or `CONSTITUTION.md` (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, `## 3. Conventions & Taste`) — updating refined rules in-place with zero stale duplicate paragraphs.
   - **`OVERVIEW.md` `## 3. Capability Map`**: Whenever capabilities were added, reshaped, or retired, replace `(No accepted capabilities yet)` on first sync and add, update, or remove capability links and one-line summaries so `Capability Map` matches `specs/**` 1:1.

### 4. Non-Destructive Archive (`git mv`), Clean Commit & Cloud Docs Mirror (`lark-cli`)

1. Confirm `changes/archive/<target-name>` does not exist, then move `changes/<change-slug>` to `changes/archive/<target-name>` via **`git mv`** (never `rm`).
2. Verify `git status` in `Spec worktree` contains only the synced living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and the `changes/archive/<target-name>` move, then create **one clean English archive Git commit**:
   - `sync(<change-slug>): merge spec deltas and archive change`
3. Mirror the updated living `OVERVIEW.md`, `CONSTITUTION.md`, and affected `specs/<domain>/<capability>.md` documents to the project's 1:1 Feishu Cloud Docs tree and move the change's Cloud Docs folder under `changes/archive/` via `lark-cli` (`lark-doc`, `lark-drive`).

## Completion Criterion

Reply concisely in the user's conversation language confirming the updated living `spec/` paths, the `changes/archive/<target-name>` archive path, and the Feishu Cloud Docs mirror status with **zero open questions** so SpecOvO's backend TypeScript can complete deterministic post-sync completeness checks and execute the paired non-force `baseBranch` Git merge.

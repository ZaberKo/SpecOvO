---
name: spec-sync
description: >-
  Executed by Orchestrator after Maintainer Gate-2 approval unlocks
  post_gate_2_sync on the latest Spec Repo main trunk: check for genuine concurrent
  business-rule contradictions, semantically merge changes/<change-slug>/ into
  OVERVIEW.md, CONSTITUTION.md, and living specs/** in-place, archive via git mv,
  and create one clean archive commit before paired merge.
---

# Spec Sync (SpecOvO `Orchestrator`)

Finalize an accepted change inside `Spec worktree` after verified `Maintainer` Gate-2 approval (or Gate-1 approval for a zero-code spec-only change such as Day-0 foundation or `initialize-baseline-spec`) pulls the latest `Spec Repo` `main` trunk and unlocks `post_gate_2_sync`. Semantically merge deltas into clean, self-contained living specifications without duplicate paragraph appends, archive the change non-destructively via `git mv`, and create 1 clean archive commit so SpecOvO host deterministically verifies post-sync completeness, executes the paired merge (`Spec Repo` `main` + workflow `codeTargetBranch` or detached branch preservation), and updates the 1:1 Feishu Cloud Docs tree.

## Process

### 1. Orient Fresh on Latest `Spec Repo` `main` & Verify Readiness

1. Read `OVERVIEW.md` and `CONSTITUTION.md` (when present), affected living `specs/<domain>/<capability>.md` files, and `changes/<change-slug>/{proposal.md, specs/**, tasks.md}` directly from disk in `Spec worktree`.
2. Verify pre-sync invariants:
   - `proposal.md` `Affected Capabilities` matches `changes/<change-slug>/specs/**` 1:1.
   - **Code-bearing change (`tasks.md` exists)**: Confirm `>= 1` `- [x]` items and **zero** unchecked `- [ ]` items.
   - **Zero-code spec-only change (`tasks.md` omitted)**: Confirm `proposal.md` includes `## Global Updates` and/or `changes/<change-slug>/specs/**` deltas.
3. Compute the archive destination `changes/archive/<target-name>`:
   - Use `<change-slug>` as-is if already prefixed with `YYYY-MM-DD-`; otherwise `<YYYY-MM-DD>-<change-slug>`.
   - If that directory already exists under `changes/archive/`, append `-2` (or `-3`, etc.) so `git mv` never silently nests folders.

### 2. Semantic Contradiction Check Against Concurrent Changes

Because active SpecOvO workflows execute lock-free in parallel, sibling changes may have merged into `Spec Repo` `main` while this change was in flight:

1. Compare `changes/<change-slug>/` (`## Global Updates` and every `specs/<domain>/<capability>.md` delta) semantically against the current living `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**`.
2. **Non-conflicting concurrent edits**: Reconcile additive or orthogonal updates from both changes seamlessly during Step 3.
3. **Genuine business-rule contradiction**: If a concurrently merged change mandates an incompatible contract, invariant, or lifecycle rule that cannot be faithfully reconciled without a product decision:
   - **DO NOT archive `changes/<change-slug>/` or force-overwrite the concurrent rule.**
   - Leave `changes/<change-slug>/` unarchived in `Spec worktree`, present the conflicting living clause vs. incoming delta clause concisely in-thread using zero-emoji typography (`### <Conflict Topic>`, concise `1.` / `2.` options, and a `>` blockquote recommendation in the user's conversation language), and include a fenced ```` ```json { "contradiction": true, "reason": "<one-sentence conflict summary>" } ``` ```` block so SpecOvO pauses the merge cleanly without touching `main`.

### 3. Semantic In-Place Merge into Living `specs/**`, `OVERVIEW.md` & `CONSTITUTION.md`

Merge every accepted delta cleanly in American English so living `spec/` reads as one authoritative, present-tense blueprint:

1. **Living `specs/<domain>/<capability>.md` (skip when `Affected Capabilities: None`)**:
   - **New capability**: Create `specs/<domain>/<capability>.md` as a clean, present-tense specification (strip delta-only headings/labels and any approved `[AI-Assumption]:` prefix so living `specs/**` contains zero transient tags).
   - **Modified capability**: Read the living file in full and **semantically merge in-place**:
     - Update `## Purpose & Scope`, `## Concepts & State`, and `## UX & Taste Constraints` in-place when changed.
     - Apply `## ADDED Requirements`, `## MODIFIED Requirements` (replacing outdated or reworded clauses cleanly in-place instead of blindly appending duplicate paragraphs, and honoring `Replaces: ### <Old Name>` renames), and `## REMOVED Requirements` (deleting retired rules completely) while preserving untouched rules verbatim.
     - Leave zero changelog prose or relative references (`"same as before"`, `"see proposal"`) — every living spec must stand completely on its own without reading `changes/archive/` or `src/`.
   - **Retired capability**: When `proposal.md` marks `<domain>/<capability>.md (retired)` and zero requirements remain, remove the living file with **`git rm`** (never bare `rm`).

2. **`OVERVIEW.md` & `CONSTITUTION.md`**:
   - **`## Global Updates` (when present in `proposal.md`)**: Create `OVERVIEW.md` (`# System Overview` with `## 1. Mission & Positioning`, `## 2. Glossary`, and `## 3. Capability Map`) and/or `CONSTITUTION.md` (`# Project Constitution` with `## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, and `## 3. Conventions & Taste`) if they do not exist yet, or semantically merge accepted updates in-place into the existing files (replacing any `(Pending foundational setup)` placeholders and updating `> Status:` on initial bootstrap) — updating refined rules in-place with zero stale duplicate paragraphs.
   - **`OVERVIEW.md` `## 3. Capability Map`**: Whenever capabilities were added, reshaped, or retired, add, update, or remove capability links and one-line summaries so `## 3. Capability Map` matches `specs/**` 1:1 (or state `(No accepted capabilities yet)` if `specs/` is still empty).

### 4. Non-Destructive Archive (`git mv`) & Clean Commit

1. Confirm `changes/archive/<target-name>` does not exist, then move `changes/<change-slug>` to `changes/archive/<target-name>` via **`git mv`** (never `rm`).
2. Verify `git status` in `Spec worktree` contains only the synced living `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and the `changes/archive/<target-name>` move (never run `lark-cli docs +create` to create untracked standalone docs), then create **one clean English archive Git commit**:
   - `sync(<change-slug>): merge spec deltas and archive change`

## Completion Criterion

Reply concisely in the user's conversation language confirming the updated living `spec/` paths and the `changes/archive/<target-name>` archive path with zero open questions so SpecOvO's backend TypeScript completes deterministic post-sync completeness checks, executes the paired non-force Git merge, and synchronizes/archives the project's 1:1 Feishu Cloud Docs tree.

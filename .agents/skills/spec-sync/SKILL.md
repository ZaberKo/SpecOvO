---
name: spec-sync
description: >-
  Finalize an accepted change by merging spec/changes/<change-slug>/ deltas into
  spec/specs/, spec/OVERVIEW.md, and spec/CONSTITUTION.md, then archiving the
  change folder. Use ONLY when the user explicitly accepts or signs off on
  completed implementation work, or approves a zero-code spec/constitution
  proposal (such as Day-0 foundation or spec-bootstrap baseline capture).
---

# Spec Sync

Atomically update the **Spec-as-Source** main ledger (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**`) once a change is accepted by the user, idempotently merging `spec/changes/<change-slug>/` deltas and archiving the change folder.

## Process

### 1. Stateless Selection & Pre-Sync Checks

1. **Select the change**: If not explicitly named, inspect active planned directories under `spec/changes/` (containing `proposal.md`, excluding `archive/` and any parked `grill.md`-only drafts), auto-selecting if only one exists or asking if ambiguous. Confirm the user has explicitly accepted the change (after `spec-apply` completion, or upon approving a zero-code spec-only proposal; never auto-chain into `spec-sync` without a user turn).
2. **Verify disk readiness**:
   - Confirm `proposal.md` `Affected Capabilities` matches `spec/changes/<change-slug>/specs/**` 1:1.
   - **Code-bearing change (`tasks.md` exists)**: If any `- [ ]` item remains unchecked, do not sync — read and follow [../spec-apply/SKILL.md](../spec-apply/SKILL.md) first. Otherwise confirm `tasks.md` contains `>= 1` `- [x]` items and **zero** `- [ ]` items.
   - **Zero-code spec-only change (`tasks.md` omitted)**: Confirm `proposal.md` contains `## Global Updates` and/or `spec/changes/<change-slug>/specs/**` deltas, and zero uncommitted source edits are sitting dirty.
   - Compute the archive destination `spec/changes/archive/<target-name>` (use `<change-slug>` as-is if already prefixed with `YYYY-MM-DD-`, otherwise `<YYYY-MM-DD>-<change-slug>`). If that destination directory already exists, append `-2` (or `-3`, etc.) so `git mv` / `mv` never silently nests directories.

### 2. Idempotent 1:1 Sync into `spec/specs/`

If `proposal.md` declares `Affected Capabilities: None` (and `spec/changes/<change-slug>/specs/` has zero files), skip Step 2. Otherwise, for every delta file at `spec/changes/<change-slug>/specs/<domain>/<capability>.md`, compare against `spec/specs/<domain>/<capability>.md` and merge idempotently in American English:

- **New capability (living file does not exist yet)**: Create `spec/specs/<domain>/<capability>.md` as a clean, present-tense specification (strip any delta-only labels so it reads as the authoritative current specification).
- **Modified capability (living file exists)**: Read the living file in full, compare against the delta, and apply any not-yet-synced updates to `## Purpose & Scope`, `## Concepts & State`, `## UX & Taste Constraints`, and `ADDED`, `MODIFIED`, or `REMOVED` `### <Requirement Name>` blocks (honoring `Replaces:` renames) while preserving untouched rules and scenarios verbatim. Leave zero changelog clutter inside living specs.
- **Self-Contained Blueprint Rule**: Every living spec under `spec/specs/` MUST stand completely on its own so any LLM can build that capability from `spec/` without reading `changes/archive/` or `src/` (never leave relative phrasing such as "same as previous behavior" or "see proposal").
- **Retired capability**: When `proposal.md` explicitly marks `<domain>/<capability>.md (retired)` and zero requirements remain, remove the living file using **`git rm`** (never bare `rm`).

### 3. Idempotent Sync into `OVERVIEW.md` & `CONSTITUTION.md`

1. **Apply `## Global Updates` (when present in `proposal.md`)**:
   - Create `spec/OVERVIEW.md` (`# System Overview` with `## 1. Mission & Positioning`, `## 2. Glossary`, and `## 3. Capability Map`) and/or `spec/CONSTITUTION.md` (`# Project Constitution` with `## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, and `## 3. Conventions & Taste`) if they do not exist yet, or idempotently merge accepted updates into the existing files (replacing any `(Pending foundational setup)` placeholders).
2. **Update `## 3. Capability Map` in `spec/OVERVIEW.md`**:
   - Whenever `spec/changes/<change-slug>/specs/**` introduced, retired, or reshaped capabilities, add, rename, or remove capability links and one-line summaries so `## 3. Capability Map` matches `spec/specs/**` (or state `(No accepted capabilities yet)` if `spec/specs/` is still empty).

### 4. Non-Destructive Archive & Commit

1. Verify the destination path `spec/changes/archive/<target-name>` does not exist, then move `spec/changes/<change-slug>` there (`git mv` for tracked paths, or `mv` if untracked — never `rm`).
2. Confirm `git status` contains only the synced `spec/` updates and archived change move, run the test suite (when present) to verify green status, and create a clear English Git commit recording the sync and archive.
3. Report the updated `spec/` file links and archive path concisely in the user's conversation language.

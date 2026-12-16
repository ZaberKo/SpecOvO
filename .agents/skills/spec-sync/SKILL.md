---
name: spec-sync
description: >-
  Post-acceptance spec sync and change archiver. Use ONLY after the user
  accepts delivered Gate-2 results for a completed (`0` pending `- [ ]`) change
  or explicitly invokes "spec-sync".
---

# Spec Sync

Finalize a user-accepted change by idempotently syncing its behavioral deltas into `spec/specs/` (and any accepted `L3` amendments into `spec/CONSTITUTION.md`), updating `spec/OVERVIEW.md`, and archiving the change folder.

## Process

### 1. Stateless Selection & Pre-Sync Checks

1. **Select the change**: If not explicitly named, inspect active directories under `spec/changes/` (excluding `archive/`), auto-selecting if only one exists or asking if ambiguous. Confirm the user has accepted the delivered result (explicitly invoking `spec-sync` or approving after a Gate-2 brief counts as acceptance; never auto-chain `spec-apply` directly into `spec-sync` without a user turn).
2. **Verify disk readiness**:
   - Confirm `tasks.md` contains `>= 1` `- [x]` items and **zero** unfinished `- [ ]` items, and `proposal.md` `Affected Capabilities` matches `changes/<slug>/specs/**` 1:1.
   - Compute the archive destination `spec/changes/archive/<target-name>` (use `<change-slug>` as-is if already prefixed with `YYYY-MM-DD-`, otherwise `<YYYY-MM-DD>-<change-slug>`). If that destination directory already exists, append `-2` (or `-3`, etc.) so `git mv` never silently nests directories.

### 2. Idempotent 1:1 Sync into `spec/specs/`

If `proposal.md` declares `Affected Capabilities: None` (and `changes/<slug>/specs/` has zero files), skip Steps 2 and 3. Otherwise, for every delta file at `spec/changes/<change-slug>/specs/<domain>/<capability>.md`, compare against `spec/specs/<domain>/<capability>.md` and merge idempotently in American English:

- **New capability (living file does not exist yet)**: Create `spec/specs/<domain>/<capability>.md` as a clean, present-tense specification (strip any delta-only labels so it reads as the authoritative current specification).
- **Modified capability (living file exists)**: Read the living file in full, compare against the delta, and apply any not-yet-synced updates to `## Purpose & Scope`, `## Concepts & State`, `## Taste & UX Constraints`, and `ADDED`, `MODIFIED`, or `REMOVED` `### <Requirement Name>` blocks (honoring `Replaces:` renames) while preserving untouched rules and scenarios verbatim. Leave zero changelog clutter inside living specs.
- **Self-Contained Blueprint Rule**: Every living spec under `spec/specs/` MUST stand completely on its own so a fresh LLM can build that capability without reading `changes/archive/` or `src/` (never leave relative phrasing such as "same as previous behavior" or "see proposal").
- **Retired capability**: When `proposal.md` explicitly marks `<domain>/<capability>.md (retired)` and zero requirements remain, remove the living file using **`git rm`** (never bare `rm`).

### 3. Sync `OVERVIEW.md` & Accepted `L3` Constitution Amendments

1. Inspect `## 3. Capability Map` in [spec/OVERVIEW.md](../../../spec/OVERVIEW.md): replace `(No accepted capabilities yet)` on first sync, and add, rename, or remove capability links and one-line summaries whenever capabilities were introduced, retired, or reshaped.
2. If `proposal.md` declared Gate-1-approved **`L3` amendments** (e.g., newly approved packages for the Dependency Allowlist or updated architectural redlines), idempotently sync those accepted items into [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md).

### 4. Non-Destructive Archive & Commit

1. Verify the destination path `spec/changes/archive/<target-name>` does not exist, then move `spec/changes/<change-slug>` there via `git mv`.
2. Confirm `git status` contains only the synced `spec/` updates and archived change move, run the test suite (when present) to verify green status, and create a clear English Git commit recording the sync and archive.
3. Report the updated living spec links (plus any `CONSTITUTION.md` `L3` sync) and archive path concisely in the user's conversation language.

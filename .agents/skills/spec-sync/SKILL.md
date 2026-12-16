---
name: spec-sync
description: >-
  Use this skill ONLY after the user explicitly accepts and approves the
  delivered results from spec-apply, or invokes "spec-sync" to finalize a
  completed change. Syncs delta specs into living spec/specs/, updates
  OVERVIEW.md, and archives the change folder.
---

# Spec Sync

Finalize a user-accepted change by syncing its behavioural deltas into `spec/specs/` so the living specification library remains 100% faithful to shipped code, then archiving the change folder.

## Process

### 1. Verify Preconditions (Stateless-Safe)

1. Confirm the user has explicitly accepted the delivered result for `spec/changes/<change-slug>/` (and ensure `proposal.md` is not an unfinished `Status: Grilling` draft).
2. Verify all tracked items in `tasks.md` are marked `- [x]`, `tasks.md` carries a passing `## Verification` section with `Verified-Code-Commit: <sha>`, and `git diff <sha>..HEAD` has **zero changes outside `spec/changes/<change-slug>/tasks.md`** (surface any unverified code edits or dirty working-tree files to the user before proceeding).

### 2. Sync 1:1 Mirrored Deltas into `spec/specs/`

For every delta file at `spec/changes/<change-slug>/specs/<domain>/<capability>.md`, update the corresponding living spec at `spec/specs/<domain>/<capability>.md` (all in English):

- **New capability (living file does not exist yet)**: Create `spec/specs/<domain>/<capability>.md` as a clean, present-tense specification (strip delta headers like `ADDED Requirements` so it reads as the authoritative current specification).
- **Modified capability (living file exists)**: Read the living file in full, then apply `ADDED`, `MODIFIED`, and `REMOVED` requirement blocks cleanly into their sections while preserving untouched requirements and scenarios verbatim. Leave no historical changelog clutter inside the living spec.
- **Self-Contained Blueprint Rule**: Every living spec under `spec/specs/` MUST stand completely on its own so a fresh LLM could re-synthesize that capability without reading `changes/archive/` or `src/` (never leave relative references like "same as previous behaviour" or "see proposal").
- **Retired capability**: Remove a living capability file ONLY when `proposal.md` explicitly retires that capability and zero requirements remain.

### 3. Update the Overview Capability Map

Inspect `## 3. Capability Map` in [spec/OVERVIEW.md](../../../spec/OVERVIEW.md):
- Add, rename, or remove capability links and one-line summaries whenever capabilities were introduced, retired, or reshaped.

### 4. Non-Destructive Archive & Commit

1. Move `spec/changes/<change-slug>` to `spec/changes/archive/<YYYY-MM-DD>-<change-slug>` using `git mv` (if the archive target already exists, stop and report rather than overwriting or deleting history).
2. Run a quick status and test check to confirm a clean working tree, then create a clear English Git commit recording the synced specs and archived change.
3. Report the updated living spec links and archive path concisely to the user in their conversation language.

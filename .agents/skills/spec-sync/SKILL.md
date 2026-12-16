---
name: spec-sync
description: >-
  Use this skill ONLY after the user explicitly accepts and approves the
  delivered results from spec-apply, or invokes "spec-sync" to finalize a
  completed change. Syncs delta specs into living spec/specs/, updates
  OVERVIEW.md, and archives the change folder.
---

# Spec Sync

Finalize a user-accepted change by idempotently syncing its behavioural deltas into `spec/specs/` so the living specification library remains 100% faithful to shipped code, then archiving the change folder.

## Process

### 1. Stateless Selection & Pre-Sync Gate

1. **Select the change**: If not explicitly named, run `python3 .agents/scripts/spec_check.py status` (auto-select sole active change or ask if ambiguous), and confirm the user has explicitly accepted its delivered result.
2. **Deterministic Gate**: Run `python3 .agents/scripts/spec_check.py gate <change-slug> --phase sync`. If incomplete `- [ ]` tasks, missing files, language violations, or archive target collisions are reported, surface them and stop before mutating `spec/specs/`.

### 2. Idempotent 1:1 Sync into `spec/specs/`

For every delta file at `spec/changes/<change-slug>/specs/<domain>/<capability>.md`, compare it against `spec/specs/<domain>/<capability>.md` and merge idempotently (so even an interrupted sync resumes cleanly without duplicating requirements):

- **New capability (living file does not exist yet)**: Create `spec/specs/<domain>/<capability>.md` as a clean, present-tense specification (strip delta headers like `ADDED Requirements` so it reads as the authoritative current specification).
- **Modified capability (living file exists)**: Read the living file in full, compare against the delta, and apply any not-yet-synced `ADDED`, `MODIFIED`, and `REMOVED` requirement blocks cleanly while preserving untouched requirements and scenarios verbatim. Leave no historical changelog clutter inside the living spec.
- **Self-Contained Blueprint Rule**: Every living spec under `spec/specs/` MUST stand completely on its own so a fresh LLM could re-synthesize that capability without reading `changes/archive/` or `src/` (never leave relative references like "same as previous behaviour" or "see proposal").
- **Retired capability**: Remove a living capability file ONLY when `proposal.md` explicitly retires that capability and zero requirements remain.

After merging all deltas, run `python3 .agents/scripts/spec_check.py gate <change-slug> --phase sync --post-merge` to verify every expected living spec file is in place and English-only.

### 3. Update the Overview Capability Map

Inspect `## 3. Capability Map` in [spec/OVERVIEW.md](../../../spec/OVERVIEW.md):
- Add, rename, or remove capability links and one-line summaries whenever capabilities were introduced, retired, or reshaped.

### 4. Non-Destructive Archive & Commit

1. Move `spec/changes/<change-slug>` to `spec/changes/archive/<YYYY-MM-DD>-<change-slug>` (or keep `<change-slug>` as-is if already prefixed with `YYYY-MM-DD-`) using `git mv`.
2. Run a quick status and test check to confirm a clean working tree, then create a clear English Git commit recording the synced specs and archived change.
3. Report the updated living spec links and archive path concisely to the user in their conversation language.

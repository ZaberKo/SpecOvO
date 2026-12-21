---
name: maintain-verification-skill
description: >-
  Keep a target project's committed <skills>/verify-<app>/SKILL.md and
  features/*.md synchronized with approved Spec deltas without papering over
  regressions.
---

# Maintain Verification Skill (`<skills>/verify-<app>/`)

Keep the target repository's committed `<skills>/verify-<app>/` (`.agents/skills/verify-<app>/` or `.claude/skills/verify-<app>/`) accurate whenever an approved change modifies how the software is launched, health-checked, or driven.

## When to Run

Check `<skills>/verify-<app>/` during implementation before handing off to fresh-session `Reviewer` whenever the active `changes/<change-slug>/specs/**` delta:
- **`ADDED`**: Introduces a new CLI subcommand, API route, UI workflow, background job, or required startup variable.
- **`MODIFIED` / `RENAMED`**: Changes flags, request/response schemas, ports, storage paths, or observable outputs of an existing surface.
- **`REMOVED`**: Retires an entrypoint, route, or capability documented in `<skills>/verify-<app>/features/*.md`.

## Rules

1. **Never Paper Over Regressions**:
   - Update `<skills>/verify-<app>/` **only** where the active `Bot`-authored `Spec` in `changes/<change-slug>/` (including live-steered or Gate-2 rework revisions) intentionally changed observable behavior.
   - If an existing `verify-<app>` recipe fails on a capability the active `Spec` did **not** change, you found a real regression — fix the application code instead of weakening or deleting the verification recipe.
2. **Isolate & Protect Repo Cleanliness**:
   - Keep all servers bound strictly to `127.0.0.1` with disposable `/tmp/<app>-verify-$RUN_ID` state.
   - Write surviving screenshots/proofs strictly to `SPECOVO_PROOF_ARTIFACTS_DIR` outside Git, and terminate only PIDs spawned by your run.
3. **Prune Dead Recipes & Re-Prove Live**:
   - Remove obsolete recipes for `REMOVED` capabilities so stale instructions never mislead future `Reviewer` runs.
   - Execute every touched `Launch -> Doctor -> Drive -> Evidence -> Cleanup` recipe end-to-end and confirm `git status` is clean after committing the checkpoint.

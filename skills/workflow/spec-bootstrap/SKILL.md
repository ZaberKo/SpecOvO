---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) codebase into a foundational
  Spec-as-Source baseline (spec/OVERVIEW.md, spec/CONSTITUTION.md, and initial
  spec/specs/<domain>/<capability>.md files) inside the workflow worktree
  through an evidence-first repository census and a one-topic-at-a-time
  interview. Use when spec/OVERVIEW.md or spec/CONSTITUTION.md is uninitialized.
---

# Spec Bootstrap (Legacy Codebase Baseline Capture)

Establish a clean **Spec-as-Source** baseline (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/<domain>/<capability>.md`) without freezing accidental bugs or legacy tech debt as permanent rules. Keep living `spec/` files and application source code untouched throughout bootstrapping — compile the baseline as a zero-code package under `spec/changes/<workflow-slug>/` first.

## Intent vs. Accidental Implementation

- **Model durable capabilities, not internal file layout**: Organize specs around observable capabilities (`<domain>/<capability>.md`) and external user/caller contracts rather than private helpers.
- **Surface quirks instead of blessing them**: Flag doc-vs-code contradictions, questionable auth/error behaviors, or deprecated modules during the interview (moving dead legacy zones to `Out of Scope` and marking minor inferred defaults `"tier": "yellow"` on the Plan Review card).

## Process

### 1. Silent Repository Census

Ensure a workflow worktree is open (`specovo-bot start <workflow-slug> [--base <ref>]`, e.g. `bootstrap-baseline-specs`), verify `spec/OVERVIEW.md` or `spec/CONSTITUTION.md` still needs initialization (otherwise hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md)), and inspect the codebase (`read`/`bash` for manifests; `subagent_spawn` for multi-directory or Feishu doc census):
1. **Stack, Dependencies & Tooling**: Manifests, build/test scripts, CI configs, and overlapping dependencies needing allowlist decisions.
2. **Candidate Capability Map**: Real entrypoints (CLIs, APIs, UI flows, jobs, exports) grouped into `<domain>/<capability>.md`, plus candidate `Out of Scope` legacy areas.
3. **Contradictions & Team Conventions**: Doc-vs-code mismatches and team branch/push/test habits (recording durable habits in `MEMORY.md`).

### 2. Top-Down Interview (`spec/grill.md`)

1. **Layer 1 — Positioning & Capability Scope**: Share a 3 to 5 line census snapshot (stack, proposed `<domain>/<capability>.md` map, legacy zones) and align mission plus active scope vs. `Out of Scope`.
2. **Layer 2 — Contradictions & Product Boundaries**: Resolve high-impact behavioral ambiguities (`>` blockquote recommendation when disk evidence supports one).
3. **Layer 3 — Constitution Boundaries**: Confirm `[GLOBAL]` `spec/CONSTITUTION.md` rules (dependency allowlist, architectural/security invariants, verification commands).
4. Persist state to `spec/grill.md` (`## Seed Intent`, `## Repository Census`, `## Settled Decisions`, `## Open Frontier`). Once `## Open Frontier` is empty, commit `spec/grill.md` (`git add spec/grill.md && git commit -m "grill: converge baseline spec census"`) and confirm compiling the baseline package.

### 3. Compile Zero-Code Baseline Package & Dispatch Plan Review

1. Move `spec/grill.md` to `spec/changes/<workflow-slug>/grill.md` (`git mv` if tracked, `mv` if untracked).
2. Write `proposal.md` (`## Why`, `## Affected Capabilities`, `## Out of Scope`, and `## Global Updates` for `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`) plus 1:1 `specs/<domain>/<capability>.md` files, **omitting `tasks.md`**.
3. Commit `plan(<workflow-slug>): draft baseline spec package`, write `/tmp/review-<workflow-slug>.json` (marking `[GLOBAL]` constitution boundaries and inferred defaults `"tier": "yellow"`), and run:
   ```bash
   specovo-bot card approval --phase plan --file /tmp/review-<workflow-slug>.json
   ```
4. Once approved (via `[System Approval Verified]` or user chat confirmation), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).

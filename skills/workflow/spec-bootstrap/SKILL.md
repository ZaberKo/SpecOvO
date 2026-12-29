---
name: spec-bootstrap
description: >-
  Reverse-engineer a codebase with substantive existing implementation into a
  foundational Spec-as-Source baseline (spec/OVERVIEW.md, spec/CONSTITUTION.md,
  and initial spec/specs/<domain>/<capability>.md files) inside the workflow
  worktree through an evidence-first census and concise, recommendation-led
  alignment.
---

# Spec Bootstrap (Existing Codebase Baseline Capture)

Establish a clean **Spec-as-Source** baseline (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and initial `spec/specs/<domain>/<capability>.md` files) without freezing accidental bugs or legacy tech debt as permanent rules. Keep living `spec/` files and application source code untouched during bootstrapping — compile the baseline as a zero-code package under `spec/changes/<workflow-slug>/` first.

## Principles

- **Model durable capabilities, not internal file layout**: Organize specs around observable external capabilities (`<domain>/<capability>.md`) and caller/user contracts rather than private helpers.
- **Scale scope to repository size**: On small-to-medium repositories, cover active capabilities end-to-end; on large codebases or monorepos, establish `OVERVIEW.md` + `CONSTITUTION.md` plus core or currently touched capabilities first, recording deferred subsystems in `OVERVIEW.md` / `Out of Scope` for progressive capture rather than stalling on a massive all-at-once dump.
- **Surface quirks instead of blessing them**: Flag doc-vs-code contradictions, questionable auth/error behaviors, or deprecated modules during the interview (moving dead legacy zones to `Out of Scope` and highlighting inferred defaults clearly in the Plan Review items).

## Process

### 1. Silent Repository Census

Ensure a workflow worktree is open (`specovo-bot start <workflow-slug> [--base <ref>]`, e.g. `bootstrap-baseline-specs`; if redirected here from a user's feature/bugfix request before any commits were made, note their original request so you can open a follow-up workflow for it right after baseline sync, or confirm scope if they prefer a focused partial baseline). Verify `spec/OVERVIEW.md` or `spec/CONSTITUTION.md` still needs initialization (otherwise hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md)), and inspect the codebase (`read`/`bash` for manifests; `subagent_spawn` for multi-directory or Feishu doc census):
1. **Stack, Dependencies & Verification Tooling**: Build/test manifests, CI checks, and overlapping dependencies needing allowlist decisions.
2. **Candidate Capability Map**: Real entrypoints (e.g. CLIs, APIs, UI flows, libraries/exports, workers) grouped into `<domain>/<capability>.md`, plus candidate `Out of Scope` legacy areas.
3. **Contradictions & Team Conventions**: Doc-vs-code mismatches and durable team branch/push/test habits (recording confirmed habits in `MEMORY.md`).

### 2. Recommendation-Led Alignment (`spec/grill.md`)

Present a consolidated census snapshot with proposed defaults (stack, proposed `<domain>/<capability>.md` map, candidate `Out of Scope` legacy zones, and inferred `[GLOBAL]` `spec/CONSTITUTION.md` rules such as dependency allowlist, architectural/security invariants, and verification commands) alongside only the genuine doc-vs-code contradictions or scope trade-offs that disk facts cannot settle — allowing confirmation in 1–2 turns rather than a slow layer-by-layer interrogation:
1. **Positioning & Capability Scope**: Confirm mission and active baseline scope vs. deferred/legacy `Out of Scope`.
2. **Contradictions & Behavioral Boundaries**: Resolve high-impact behavioral ambiguities with evidence-backed recommendations.
3. **Constitution Boundaries**: Confirm `[GLOBAL]` `spec/CONSTITUTION.md` rules (e.g. dependency allowlist, architectural/security invariants, verification commands).
4. Persist state to `spec/grill.md` (`## Seed Intent`, `## Repository Census`, `## Settled Decisions`, `## Open Frontier`) across multi-turn alignment, folding `grill.md` directly into Step 3's plan commit once `## Open Frontier` is empty.

### 3. Compile Zero-Code Baseline Package & Dispatch Plan Review

1. Run `specovo-bot stage plan` and follow [../spec-plan/SKILL.md](../spec-plan/SKILL.md) to move `spec/grill.md` into `spec/changes/<workflow-slug>/grill.md` and author `proposal.md` (`## Why`, `## Affected Capabilities`, `## Out of Scope`, and `## Global Updates` for `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`) plus 1:1 `specs/<domain>/<capability>.md` files — **omitting `tasks.md`**.
2. Commit `plan(<workflow-slug>): draft baseline spec package`, write point-first TextFold Markdown `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/review-plan.md` (`<artifactsDir>/review-plan.md` via `write`) following the **Point-First 3-Sentence Rule** in [../feishu-control/SKILL.md](../feishu-control/SKILL.md) (highlighting `[GLOBAL]` constitution boundaries and inferred defaults clearly in `1..N` items with zero raw `MUST`/`MUST NOT` dumps), and run `specovo-bot card approval --phase plan --file <artifactsDir>/review-plan.md`.
3. Once approved (via `[System Approval Verified]` or user chat confirmation), execute [../spec-sync/SKILL.md](../spec-sync/SKILL.md) — and if the user originally arrived with a feature/bugfix request, immediately continue into a fresh workflow for that change.

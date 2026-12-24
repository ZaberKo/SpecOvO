---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) codebase into a foundational
  Spec-as-Source baseline (spec/OVERVIEW.md, spec/CONSTITUTION.md, and initial
  spec/specs/<domain>/<capability>.md files) inside the workflow worktree
  through an evidence-first repository census and a one-topic-at-a-time user
  interview. Use when initializing Spec-as-Source governance on a pre-existing
  repository whose spec/OVERVIEW.md or spec/CONSTITUTION.md is not initialized yet.
---

# Spec Bootstrap (SpecOvO `Orchestrator`)

Establish a clean **Spec-as-Source** baseline inside the workflow's single Git worktree (`spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/<domain>/<capability>.md`) without freezing accidental bugs, migration residue, or legacy tech debt as permanent rules. Derive observable facts from disk first, align with the user **one focused topic at a time** on top-level scope and governance choices code alone cannot settle, and compile a zero-code baseline change package under `spec/changes/<workflow-slug>/` for `Maintainer` Plan Review before touching living `spec/` files. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and application source code untouched throughout bootstrapping.**

## Core Guardrail: Intent vs. Accidental Implementation

- **Model durable capabilities, not internal code structure**: Organize specs around observable business capabilities (`<domain>/<capability>.md`) and external user/caller contracts — never transcribe private helpers, file layouts, or unrequested internal mechanics into `SHALL`/`MUST` rules.
- **Never silently bless suspected bugs or ambiguous quirks**: Surface genuine code contradictions or questionable behaviors during the interview (or exclude deprecated legacy modules into `Out of Scope`). When a minor inferred default is left for `Maintainer` confirmation, mark its review item `"tier": "yellow"` when submitting the Plan Review card.

## Process

### 1. Silent Repository Census (Zero Questions Before Disk Inspection)

Ensure a workflow worktree is active (`specovo-bot start <workflow-slug> [--base <ref>]`, e.g. `bootstrap-baseline-specs`), then inspect the worktree silently using `read` and `bash` for quick manifest checks, offloading heavy multi-directory census or large Feishu Docs/Wiki/IM digests to `subagent_spawn` so raw file dumps stay out of your main conversation (**remember `subagent_spawn` is asynchronous**: if you spawn reconnaissance subagent(s), end your turn immediately without asking premature user questions, and synthesize the census question once their completion reports arrive on the same streaming card):

1. **Precondition & Resume Check**:
   - Check `spec/OVERVIEW.md` and `spec/CONSTITUTION.md` inside the worktree. If both already exist without `(Pending foundational setup)` placeholders and `spec/specs/` is populated, hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md).
   - If `spec/grill.md` already holds an active `spec-bootstrap` session, restore `## Repository Census` and `## Settled Decisions` and resume at the next open topic (or proceed to Step 3 if `## Open Frontier` is empty and the user just confirmed).
2. **Stack, Dependencies & Tooling**: Read manifests, build/test scripts, and CI configs; flag competing/overlapping dependencies needing allowlist clarification for `spec/CONSTITUTION.md`.
3. **Domain Surfaces & Candidate Capability Map**: Group real entrypoints (CLIs, APIs/services, UI flows, jobs, library exports) into a concise `<domain>/<capability>.md` map and spot deprecated/legacy zones for `Out of Scope`.
4. **Contradictions & Risk Hotspots**: Note doc-vs-code contradictions or inconsistent auth/error behaviors requiring human alignment (also ask early about default development branch / push conventions and record durable habits in shared `MEMORY.md`).

### 2. Top-Down Low-Pressure Interview (`spec/grill.md`)

Follow a natural, low-pressure, zero-emoji conversational style (`3 to 6 short lines` typical, silent persistence to `spec/grill.md`, never repeating the user's last answer or announcing file saves):

1. **Layer 1 — Positioning & Capability Scope**: Share a compact 3 to 5 line census snapshot (detected stack, proposed `<domain>/<capability>.md` map, spotted legacy zones), then ask **one** top-level question to align on mission/positioning and active `spec/specs/` vs. `Out of Scope`.
2. **Layer 2 — Product Contradictions & Boundaries**: Resolve high-impact contradictions (`1.` / `2.` one-liners + a `>` blockquote recommendation in the user's language when disk evidence supports one).
3. **Layer 3 — Stack Allowlist & Architectural Boundaries**: Confirm `[GLOBAL]` `spec/CONSTITUTION.md` rules (dependencies, architectural/security boundaries, verification commands).
4. **Persist Every Turn to `spec/grill.md`** in American English by default (unless the user or `MEMORY.md` explicitly requested another language for `spec/` files; sections: `## Seed Intent`, `## Repository Census`, `## Settled Decisions`, `## Open Frontier`). Once `## Open Frontier` is empty, commit `spec/grill.md` (`git add spec/grill.md && git commit -m "grill: converge baseline spec census"`), present a concise recap, and ask for confirmation to compile the baseline package.

### 3. Compile Zero-Code Baseline Package & Dispatch Plan Approval Card

Once confirmed, compile the baseline under `spec/changes/<workflow-slug>/` in American English by default (or the user-specified `spec/` language):

1. Move `spec/grill.md` into `spec/changes/<workflow-slug>/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. Write `proposal.md` (`## Why`, `## Affected Capabilities`, `## Out of Scope`, and complete `## Global Updates` for `spec/OVERVIEW.md` and `spec/CONSTITUTION.md`) and 1:1 `specs/<domain>/<capability>.md` files.
3. **Omit `tasks.md`** (zero source code edits during baseline capture).
4. Stage `spec/changes/<workflow-slug>/` (and moved `spec/grill.md`) and commit: `plan(<workflow-slug>): draft baseline spec package`.
5. Write the structured TextFold review JSON to `/tmp/review-<workflow-slug>.json` (in the thread's conversation language, marking `[GLOBAL]` constitution boundaries and any inferred assumptions as `"tier": "yellow"`) and run:
   ```bash
   specovo-bot card approval --phase plan --file /tmp/review-<workflow-slug>.json
   ```
6. Reply in 2 to 4 concise lines pointing to the in-thread Approval Card. When woken by `[System Approval Verified]` (`phase: "plan"`), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md) (since `tasks.md` is omitted) to merge the baseline into `<worktree>/spec/`, merge the worktree branch onto the target branch, and finalize via `specovo-bot finish`.

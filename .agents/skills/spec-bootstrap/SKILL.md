---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) codebase into a foundational
  Spec-as-Source baseline (spec/OVERVIEW.md, spec/CONSTITUTION.md, and initial
  spec/specs/<domain>/<capability>.md files) through an evidence-first
  repository census and a one-question-at-a-time user interview. Use when
  initializing Spec-as-Source governance on a pre-existing project whose
  OVERVIEW.md or CONSTITUTION.md is still uninitialized.
---

# Spec Bootstrap

Establish a clean **Spec-as-Source** baseline for an existing codebase without freezing accidental bugs, migration residue, or legacy tech debt as permanent rules. Derive observable facts from disk first, interview the user **strictly one question at a time** on governance and scope choices code alone cannot settle, and compile a zero-code baseline change package under `spec/changes/<change-slug>/` for review before touching living `spec/` files. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and project source code strictly read-only throughout bootstrapping.**

## Core Guardrail: Intent vs. Accidental Implementation

Existing codebases mix intentional product contracts with historical workarounds, half-finished migrations, and latent bugs:
- **Model durable capabilities, not internal code structure**: Organize specs around observable business capabilities (`<domain>/<capability>.md`) and external user/caller contracts — never transcribe private helpers, file layouts, or internal implementation details into `SHALL`/`MUST` rules.
- **Never silently bless suspected bugs or ambiguous quirks**: Surface genuine code contradictions or questionable behaviors during the interview (or explicitly exclude legacy/deprecated areas into `Out of Scope`) rather than encoding accidental bugs as required behavior.

## Process

### 1. Silent Read-Only Repository Census (Zero Questions Before Disk Inspection)

Inspect the repository silently first (using parallel read-only `research` subagents on large codebases; cross-check `README` claims against actual source files):

1. **Precondition & Resume Check**:
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md). If both are already initialized and `spec/specs/` is populated, hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) for normal incremental changes.
   - If `spec/grill.md` already holds an active `spec-bootstrap` session, restore its `## Repository Census` and `## Settled Decisions` and resume directly at the next `## Open Frontier` question (or proceed to Step 3 if `## Open Frontier` is empty and the user just confirmed).
2. **Stack, Dependencies & Tooling**:
   - Read project build/dependency manifests, configuration, test/check scripts, and CI definitions.
   - Flag **competing or overlapping dependencies** (e.g., duplicate libraries serving the same role) that require allowlist vs. legacy-only clarification for `CONSTITUTION.md`.
3. **Domain Surfaces & Candidate Capability Map**:
   - Map real entrypoints (CLIs, APIs/services, UI flows, background jobs, exported library interfaces) into a concise `<domain>/<capability>.md` taxonomy grouped by durable business capability (never 1-to-1 per source file).
   - Spot deprecated, experimental, or legacy modules that may belong in `Out of Scope` rather than active `spec/specs/`.
4. **Contradictions & Risk Hotspots**:
   - Note high-impact `TODO`/`FIXME` workarounds, doc-vs-code contradictions, or inconsistent auth/error handling that need user clarification.

### 2. Compact Census Brief + One-Question-at-a-Time Interview (`spec/grill.md`)

1. **Turn-1 Census Brief + First Question**: On the first turn, present a tight 5 to 8 line census summary (detected stack, proposed `<domain>/<capability>.md` capability map, detected test/check commands, and any competing dependencies or legacy zones) — proving you read the repo so the user never repeats disk facts — followed immediately by **strictly ONE** highest-leverage question:

```markdown
❓ **<Question title>**: <Concise trade-off or code ambiguity citing real paths/modules>

➡️ **Recommended**: <Clear recommended choice and one-sentence rationale>
```

2. **High-Leverage Interview Frontier (Ask Only What Code Cannot Settle)**:
   - `[GLOBAL]` **Mission, Active Capability Scope & Excluded Legacy Areas (`OVERVIEW.md`)**: Confirm the 1 to 2 sentence positioning and which capabilities enter `spec/specs/<domain>/<capability>.md` vs. `Out of Scope`.
   - `[GLOBAL]` **Allowlisted Stack vs. Deprecated Dependencies (`CONSTITUTION.md`)**: Confirm which libraries are approved for ongoing work vs. legacy debt not to expand.
   - `[GLOBAL]` **Architectural Boundaries & Conventions (`CONSTITUTION.md`)**: Confirm non-negotiable module, security, data, and taste rules.
   - **High-Impact Behavioral Ambiguities**: Resolve genuine code contradictions (intended contract vs. bug to leave out of the baseline spec).

3. **Persist Every Turn Immediately to `spec/grill.md`** in American English (saving to disk without per-turn commits until `## Open Frontier` is empty):
   - `## Seed Intent`
   - `## Repository Census` (stack, candidate `<domain>/<capability>.md` map, check commands, competing deps/ambiguities)
   - `## Settled Decisions` (append **only user-confirmed decisions**, prefixing `OVERVIEW.md` / `CONSTITUTION.md` rules with `[GLOBAL]`)
   - `## Open Frontier` (remaining open governance/domain questions — remove items as answered)

Once `## Open Frontier` is empty, stage and create **one clean English Git commit** for `spec/grill.md`, present a concise bulleted recap of settled baseline decisions in the user's conversation language, and ask for confirmation to compile the baseline spec package.

### 3. Compile Zero-Code Baseline Package (`spec/changes/<change-slug>/`)

Once confirmed, choose a clear slug (such as `bootstrap-baseline-specs`), create `spec/changes/<change-slug>/`, and compile 100% of the settled baseline in American English:

1. **Move Interview Record**: Move `spec/grill.md` into `spec/changes/<change-slug>/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. **`proposal.md`**:
   - `## Why`: 2 to 4 sentences stating the baseline Spec-as-Source capture goal and scope.
   - `## Affected Capabilities`: Exact 1:1 list of every initial `<domain>/<capability>.md` file created under `specs/`.
   - `## Out of Scope`: Excluded/deprecated legacy modules, any source code modifications during baseline capture, and explicit non-goals.
   - `## Global Updates`: Complete initial text for [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) (`## 1. Mission & Positioning`, `## 2. Glossary`) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, `## 3. Conventions & Taste`).
3. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - Extract each approved capability from real code and tests (using parallel read-only `research` subagents per domain on large codebases) following the standard living-spec structure: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` rules and observable `WHEN ... -> THEN ...` normal and error scenarios), and optional `## UX & Taste Constraints`.
4. **Omit `tasks.md`**: Because baseline capture makes zero repository code changes, omit `tasks.md` so user approval routes straight to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).

## Completion Criterion

1. Verify `Affected Capabilities` matches `spec/changes/<change-slug>/specs/**` 1:1, `tasks.md` is omitted, and `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and project source code remain untouched.
2. Stage `spec/changes/<change-slug>/` and the moved `spec/grill.md` path, and create **one clean English Git commit** (e.g., `plan(<change-slug>): draft baseline spec package`).
3. Share clickable file links and a 3 to 5 line summary in the user's conversation language (highlighting `## Global Updates` and captured capabilities), then **stop immediately** and ask for user approval before running [../spec-sync/SKILL.md](../spec-sync/SKILL.md).

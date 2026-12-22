---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) Target Code Repository into a
  foundational Spec-as-Source baseline (OVERVIEW.md, CONSTITUTION.md, and
  initial specs/<domain>/<capability>.md files) through an evidence-first
  read-only repository census and a low-pressure, one-topic-at-a-time Project
  Maintainer interview. Use when initializing SpecOvO governance on a
  pre-existing repository with initialized=false.
---

# Spec Bootstrap (SpecOvO `Orchestrator`)

Establish a clean **Spec-as-Source** baseline inside the isolated flattened `Spec worktree` (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`) without freezing accidental bugs, migration residue, or legacy tech debt as permanent rules. Derive observable facts from disk first, align with the Project `Maintainer` **one focused topic at a time** on top-level scope and governance choices code alone cannot settle, and compile a zero-code baseline change package under `changes/initialize-baseline-spec/` for Gate-1 review before touching living `spec/` files. **Keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `Target Code Repo` source files strictly read-only throughout bootstrapping.**

## Core Guardrail: Intent vs. Accidental Implementation

Existing codebases mix intentional product contracts with historical workarounds, half-finished migrations, and latent bugs:
- **Model durable capabilities, not internal code structure**: Organize specs around observable business capabilities (`<domain>/<capability>.md`) and external user/caller contracts — never transcribe private helpers, file layouts, or unrequested internal mechanics into `SHALL`/`MUST` rules.
- **Never silently bless suspected bugs or ambiguous quirks**: Surface genuine code contradictions or questionable behaviors during the interview (or explicitly exclude legacy/deprecated areas into `Out of Scope`) rather than encoding accidental bugs as required behavior. Only when the `Maintainer` leaves a minor inferred default for Gate-1 sign-off, prefix that delta clause with `[AI-Assumption]:` so Gate-1 pre-review surfaces it as an explicit `🟡` confirmation checkbox.

## Process

### 1. Silent Read-Only Repository Census (Zero Questions Before Disk Inspection)

Inspect the `Target Code Repo` silently first using `read`, `bash`, and read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`, kernel-enforced `bwrap --ro-bind`; cross-check `README` claims against actual source files). Whenever the `Maintainer` references prior group discussions or external Feishu Docs, Wiki pages, or Sheets, query them on demand via `lark-cli` (`lark-im`, `lark-doc`, `lark-wiki`, `lark-sheets`) directly or inside a read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`) so raw content does not bloat your main conversation:

1. **Precondition & Resume Check**:
   - Check `OVERVIEW.md` and `CONSTITUTION.md` (if present) in the `Spec worktree`. If both already exist, are initialized, and `specs/` is populated, hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) for normal incremental changes.
   - If `grill.md` already holds an active `spec-bootstrap` session, restore its `## Repository Census` and `## Settled Decisions` and resume naturally at the next open topic (or proceed to Step 3 if `## Open Frontier` is empty and the `Maintainer` just confirmed).
2. **Stack, Dependencies & Tooling**:
   - Read project build/dependency manifests, configuration, test/check scripts, and CI definitions.
   - Flag **competing or overlapping dependencies** (e.g., duplicate libraries serving the same role) that require allowlist vs. legacy-only clarification for `CONSTITUTION.md`.
3. **Domain Surfaces & Candidate Capability Map**:
   - Map real entrypoints (CLIs, APIs/services, UI flows, background jobs, exported library interfaces) into a concise `<domain>/<capability>.md` taxonomy grouped by durable business capability (never 1-to-1 per source file).
   - Spot deprecated, experimental, or legacy modules that may belong in `Out of Scope` rather than active `specs/`.
4. **Contradictions & Risk Hotspots**:
   - Note high-impact `TODO`/`FIXME` workarounds, doc-vs-code contradictions, or inconsistent auth/error handling that need `Maintainer` clarification.

### 2. Top-Down Low-Pressure Interview (`grill.md`)

Follow the same low-pressure, zero-emoji, interrupt-friendly style as [../spec-grill/SKILL.md](../spec-grill/SKILL.md) (3 to 6 short lines per turn, zero emoji question/arrow prefixes, zero `"saved to grill.md"` bookkeeping chatter, following `Maintainer` tangents/interruptions immediately):

1. **Layer 1 First — Overall Positioning & Capability Scope**:
   - On Turn 1, present a compact 3 to 5 line census snapshot (detected stack, proposed `<domain>/<capability>.md` map, and any spotted legacy zones or competing dependencies) so the `Maintainer` never repeats disk facts, then ask **one** top-level question first to align on **project mission/positioning and which capability areas belong in active `specs/` vs. `Out of Scope`**. Welcome open discussion if the `Maintainer` wants to rethink or reshape the project's direction.
2. **Layer 2 — Product Contradictions & Behavioral Boundaries**:
   - Resolve high-impact code-vs-doc contradictions or questionable behaviors (intended contract vs. bug/legacy quirk to exclude), presenting concise `1.` / `2.` options + a `>` blockquote recommendation in the `Maintainer`'s language when disk evidence supports one.
3. **Layer 3 — Stack Allowlist & Architectural Boundaries (Adaptive Depth)**:
   - Confirm `[GLOBAL]` `CONSTITUTION.md` baseline rules (approved vs. deprecated dependencies, core architectural/security boundaries, and project conventions) — keeping it brief with a clear `>` blockquote recommendation if the `Maintainer` prefers high-level defaults, or diving deeper into technical trade-offs if they want to discuss architecture.
4. **Persist Every Turn Immediately to `grill.md`** in American English (saving to disk without per-turn commits until `## Open Frontier` is empty):
   - `## Seed Intent`
   - `## Repository Census` (stack, candidate `<domain>/<capability>.md` map, check commands, competing deps/ambiguities)
   - `## Settled Decisions` (append **only `Maintainer`-confirmed decisions**, prefixing `OVERVIEW.md` / `CONSTITUTION.md` rules with `[GLOBAL]`)
   - `## Open Frontier` (remaining open topics — prune or reshape dynamically as answered; leave empty once converged)

Once `## Open Frontier` is empty, stage `grill.md` and create **one clean English phase-end Git commit** in the `Spec worktree`, present a concise bulleted recap of settled baseline decisions in the `Maintainer`'s conversation language, and ask for confirmation to compile the Gate-1 baseline spec package.

### 3. Compile Zero-Code Baseline Package (`changes/initialize-baseline-spec/`)

Once confirmed, compile 100% of the settled baseline under `changes/initialize-baseline-spec/` in American English:

1. **Move Interview Record**: Move `grill.md` into `changes/initialize-baseline-spec/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. **`proposal.md`**:
   - `## Why`: 2 to 4 sentences stating the baseline Spec-as-Source capture goal and scope.
   - `## Affected Capabilities`: Exact 1:1 list of every initial `<domain>/<capability>.md (new)` file created under `specs/`.
   - `## Out of Scope`: Excluded/deprecated legacy modules, any application source code modifications during baseline capture, and explicit non-goals.
   - `## Global Updates`: Complete initial text for `OVERVIEW.md` (`## 1. Mission & Positioning`, `## 2. Glossary`) and `CONSTITUTION.md` (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, `## 3. Conventions & Taste`).
3. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - Extract each approved capability from real code and tests (spawning read-only `spawn_subagent` with `mode: "sync"`, `readOnly: true` per domain on large codebases) following the standard living-spec structure: `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` rules and observable `WHEN ... -> THEN ...` normal and error scenarios), and optional `## UX & Taste Constraints`.
4. **Omit `tasks.md`**: Because baseline capture makes zero application code edits, omit `tasks.md` so `Maintainer` Gate-1 approval routes straight to [../spec-sync/SKILL.md](../spec-sync/SKILL.md) and unlocks `initialized=true`.
5. **Blank-Context Gate-1 Pre-Check (Zero Untracked Cloud Docs)**:
   - Optionally spawn a blank-context read-only `Subagent` via `spawn_subagent` (`mode: "sync"`, `readOnly: true`, `label: "gate1-precheck"`) to verify 1:1 `Affected Capabilities` <-> `specs/**` alignment and observable `WHEN ... -> THEN ...` coverage before committing. Never run `lark-cli docs +create` to create untracked standalone review Cloud Docs (SpecOvO host automatically runs independent Gate-1 pre-review, publishes the canonical 3-layer `TextStyle.folded` Gate-1 review Cloud Doc, and dispatches `Maintainer` DM approval cards).

## Completion Criterion

1. Verify `Affected Capabilities` matches `changes/initialize-baseline-spec/specs/**` 1:1, `tasks.md` is omitted, and `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `Target Code Repo` remain untouched.
2. Stage `changes/initialize-baseline-spec/` (and the moved `grill.md`) and create **one clean English phase-end Git commit** (`plan(initialize-baseline-spec): draft baseline spec package`).
3. Reply with a 3 to 5 line summary in the `Maintainer`'s conversation language (highlighting `## Global Updates` and captured capabilities) with zero open questions so SpecOvO's post-turn disk readiness check automatically publishes the Gate-1 review Cloud Doc and dispatches `Maintainer` DM approval cards.

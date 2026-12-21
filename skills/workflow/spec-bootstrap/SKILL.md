---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) Target Code Repository into a
  foundational Spec-as-Source baseline (OVERVIEW.md, CONSTITUTION.md, and
  initial specs/<domain>/<capability>.md files) through a silent read-only
  repository census and a one-question-at-a-time Project Maintainer interview.
  Use when initializing SpecOvO governance on a pre-existing repository with
  initialized=false.
---

# Spec Bootstrap (SpecOvO `Orchestrator`)

Establish a clean **Spec-as-Source** baseline inside the isolated flattened `Spec worktree` (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`) without freezing accidental bugs, migration residue, or legacy tech debt as permanent law. Derive every observable fact from disk first, interview the Project `Maintainer` **strictly one question at a time** on governance and scope choices code alone cannot settle, and compile a zero-code baseline change package under `changes/initialize-baseline-spec/` for Gate-1 review. **Keep `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `Target Code Repo` source files strictly read-only throughout bootstrapping.**

## Core Guardrail: Intent vs. Accidental Implementation

Existing codebases mix intentional product contracts with historical workarounds, half-finished migrations, and latent bugs:
- **Model durable capabilities, not internal code structure**: Organize specs around observable business capabilities (`<domain>/<capability>.md`) and external caller/user contracts — never transcribe private helpers, file layouts, or internal implementation details into `SHALL`/`MUST` rules.
- **Never silently bless suspected bugs or undocumented magic constants**: Resolve high-impact code contradictions during the interview (or exclude deprecated legacy areas into `Out of Scope`). If a minor inferred default remains unconfirmed, prefix that clause with `[AI-Assumption]: <concrete default and file citation>` so Gate-1 pre-review surfaces it as an explicit `🟡` Maintainer confirmation checkbox.

## Process

### 1. Silent Read-Only Repository Census (Zero Questions Before Disk Proof)

Inspect the `Target Code Repo` silently first using `read`, `bash`, and read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`, kernel-enforced `bwrap --ro-bind`). Whenever the `Maintainer` references prior group discussions or external Feishu Docs, Wiki pages, or Sheets, query them on demand via `lark-cli` (`lark-im`, `lark-doc`, `lark-wiki`, `lark-sheets`) directly or inside a read-only `spawn_subagent` (`mode: "sync"`, `readOnly: true`) so raw content does not bloat your main conversation. Always cross-check `README` claims against actual source files:

1. **Precondition & Resume Check**:
   - Read `OVERVIEW.md` and `CONSTITUTION.md` in the `Spec worktree`. If the project is already initialized and `specs/` is populated, hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) for normal incremental changes.
   - If `grill.md` already holds an active `spec-bootstrap` session, restore its `## Repository Census` and `## Settled Decisions` and resume directly at the next `## Open Frontier` question (or proceed to Step 3 if `## Open Frontier` is empty and the `Maintainer` just confirmed).
2. **Stack, Manifests & Competing Dependencies**:
   - Read build/dependency manifests (`package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, `Dockerfile`, CI workflows).
   - Flag **competing or overlapping dependencies** (e.g., duplicate validators, HTTP clients, ORMs, or test runners) requiring allowlist vs. legacy-only clarification in `CONSTITUTION.md`.
3. **Domain Surfaces & Candidate Capability Map**:
   - Map real entrypoints (CLIs, HTTP/RPC routers, UI flows, background workers, exported library APIs) into a concise `<domain>/<capability>.md` taxonomy grouped by durable business capability (never 1-to-1 per source file).
   - Spot deprecated, experimental, or `legacy/` modules that belong in `Out of Scope` rather than active `specs/`.
4. **Verification Levers & Ambiguity Hotspots**:
   - Identify real build, typecheck, lint, test, and local start commands (`127.0.0.1` / `/tmp` isolation) plus external services that cannot run offline (`Not verified` boundaries).
   - Note high-impact `TODO`/`FIXME` workarounds, doc-vs-code contradictions, or asymmetric auth/error handling.

### 2. Compact Census Brief + One-Question-at-a-Time Maintainer Interview (`grill.md`)

1. **Turn-1 Census Brief + First Question**: Open with conclusion-first paragraphs presenting a tight 5 to 8 line census summary (detected stack, proposed `<domain>/<capability>.md` map, detected check commands, and any competing dependencies or legacy zones), followed immediately by **strictly ONE** highest-leverage question:

```markdown
❓ **<Question title>**: <Concise trade-off or code ambiguity citing real paths/packages>

➡️ **Recommended**: <Clear recommended choice and one-sentence rationale>
```

2. **High-Leverage Interview Frontier (Ask Only What Code Cannot Settle)**:
   - `[GLOBAL]` **Mission, Active Capability Scope & Excluded Legacy Areas (`OVERVIEW.md`)**: Confirm the 1 to 2 sentence positioning and which capabilities enter `specs/<domain>/<capability>.md` vs. `Out of Scope`.
   - `[GLOBAL]` **Allowlisted Stack vs. Deprecated Dependencies (`CONSTITUTION.md`)**: Confirm which libraries stay allowlisted for new code vs. legacy debt not to expand.
   - `[GLOBAL]` **Architectural Boundaries & Verification Levers (`CONSTITUTION.md`)**: Confirm non-negotiable security/module rules and canonical local verification commands.
   - **High-Impact Behavioral Ambiguities**: Resolve genuine code contradictions (intended contract vs. bug/workaround); confirm whether minor defaults should carry `[AI-Assumption]`.

3. **Persist Every Turn Immediately to `grill.md`** in American English (saving to disk without per-turn commits until `## Open Frontier` is empty):
   - `## Seed Intent`
   - `## Repository Census`
   - `## Settled Decisions` (append **only `Maintainer`-confirmed decisions**, prefixing `OVERVIEW.md` / `CONSTITUTION.md` rules with `[GLOBAL]`)
   - `## Open Frontier` (remove items as answered; leave empty or write `- None (converged).` once converged)

Once `## Open Frontier` is empty, stage `grill.md` and create **one clean English phase-end Git commit** in the `Spec worktree`, present a concise recap of settled baseline decisions in the user's conversation language, and ask the `Maintainer` to confirm compiling the Gate-1 baseline package (or proceed immediately when just confirmed).

### 3. Compile Zero-Code Baseline Package (`changes/initialize-baseline-spec/`) & Gate-1 Pre-Review

Once confirmed, compile 100% of the settled baseline under `changes/initialize-baseline-spec/` in American English:

1. **Move Interview Record**: Move `grill.md` into `changes/initialize-baseline-spec/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. **`proposal.md`**:
   - `## Why`: 2 to 4 sentences stating the baseline Spec-as-Source onboarding goal and scope.
   - `## Affected Capabilities`: Exact 1:1 list of every initial `<domain>/<capability>.md (new)` file created under `specs/`.
   - `## Out of Scope`: Excluded/deprecated legacy modules, any application source code modifications during baseline capture, and explicit non-goals.
   - `## Global Updates`: Complete initial text for `OVERVIEW.md` (`## 1. Mission & Positioning`, `## 2. Glossary`) and `CONSTITUTION.md` (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, `## 3. Conventions & Taste`).
3. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - Extract each approved capability from real code and tests (spawning read-only `spawn_subagent` with `mode: "sync"`, `readOnly: true` per domain on large repos) with `## Purpose & Scope`, optional `## Concepts & State`, `## Requirements & Scenarios` (`### <Requirement Name>` with `SHALL`/`MUST` rules and observable `WHEN ... -> THEN ...` normal and error scenarios, tagging unconfirmed inferred defaults with `[AI-Assumption]: ...`), and optional `## UX & Taste Constraints`.
4. **Omit `tasks.md`**: Baseline capture makes zero application code edits, so omit `tasks.md` so `Maintainer` Gate-1 approval routes straight to [../spec-sync/SKILL.md](../spec-sync/SKILL.md) and unlocks `initialized=true`.
5. **Blank-Context Gate-1 Pre-Check (Zero Untracked Cloud Docs)**:
   - Optionally spawn a blank-context read-only `Subagent` via `spawn_subagent` (`mode: "sync"`, `readOnly: true`, `label: "gate1-precheck"`) to verify 1:1 `Affected Capabilities` <-> `specs/**` alignment, observable `WHEN ... -> THEN ...` coverage, and explicit `[AI-Assumption]` tagging before committing. Never run `lark-cli docs +create` to create untracked standalone review Cloud Docs (SpecOvO host automatically runs independent Gate-1 pre-review, publishes the canonical 3-layer `TextStyle.folded` Gate-1 review Cloud Doc, and dispatches `Maintainer` DM approval cards).

## Completion Criterion

1. Verify `Affected Capabilities` matches `changes/initialize-baseline-spec/specs/**` 1:1, `tasks.md` is omitted, and `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, and `Target Code Repo` remain untouched.
2. Stage `changes/initialize-baseline-spec/` (and the moved `grill.md`) and create **one clean English phase-end Git commit** (`plan(initialize-baseline-spec): draft baseline spec package`).
3. Reply concisely in the user's conversation language summarizing the baseline capability map, key `## Global Updates`, and any `[AI-Assumption]` items with **zero `❓ **...**` question blocks** so SpecOvO's post-turn disk readiness check automatically publishes the Gate-1 review Cloud Doc and dispatches `Maintainer` DM approval cards.

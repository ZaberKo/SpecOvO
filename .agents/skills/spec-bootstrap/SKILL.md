---
name: spec-bootstrap
description: >-
  Reverse-engineer an existing (non-empty) codebase into a foundational
  Spec-as-Source baseline (spec/OVERVIEW.md, spec/CONSTITUTION.md, and initial
  spec/specs/<domain>/<capability>.md files) through an evidence-first
  repository census and a one-question-at-a-time Maintainer interview. Use when
  initializing Spec-as-Source governance on a pre-existing project whose
  OVERVIEW.md or CONSTITUTION.md is still uninitialized.
---

# Spec Bootstrap

Establish a trustworthy **Spec-as-Source** baseline for an existing codebase without freezing accidental bugs, migration residue, or legacy tech debt as permanent law. Derive every observable fact from disk first, interview the human Maintainer **strictly one question at a time** on governance choices code alone cannot settle, and compile the baseline change package under `spec/changes/initialize-baseline-spec/` for review before touching living `spec/` files. **Keep `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and target application source code strictly read-only throughout bootstrapping.**

## Core Guardrail: Intent vs. Accidental Implementation

Existing codebases mix intentional product contracts with historical workarounds, half-finished migrations, magic numbers, and latent bugs:
- **Never transcribe private helpers, file layouts, or accidental quirks into `SHALL`/`MUST` rules.** Model durable business capabilities (`<domain>/<capability>.md`) and observable user/caller contracts.
- **Never silently bless suspected bugs or undocumented magic constants.** Either resolve high-impact ambiguities during the interview, or prefix the inferred clause with `[AI-Assumption]: <statement>` so pre-approval review forces explicit human confirmation before merge.

## Process

### 1. Silent Read-Only Evidence Census (Zero Questions Before Disk Proof)

Inspect the repository silently first (using parallel read-only subagents for large or multi-package repos; never trust stale `README.md` prose without cross-checking source files):

1. **Precondition & Resume Check**:
   - Read [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md). If both are already initialized and `spec/specs/` is populated, hand off to [../spec-grill/SKILL.md](../spec-grill/SKILL.md) for normal incremental changes.
   - If `spec/grill.md` already holds an active `spec-bootstrap` session, restore its `## Repository Census` and `## Settled Decisions` and resume directly at the next `## Open Frontier` question.
2. **Stack, Manifests & Competing Dependencies**:
   - Read build/dependency manifests (`package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, `Dockerfile`, `.github/workflows/*`).
   - Flag **competing or overlapping dependencies** (e.g., two validators, two HTTP clients, two ORMs, or two test runners) that require allowlist vs. legacy-only arbitration in `CONSTITUTION.md`.
3. **Domain Surfaces & Candidate Capability Map**:
   - Map real entrypoints (CLI binaries, HTTP/RPC routers, UI routes, background jobs, exported library APIs) and source domains into a concise `<domain>/<capability>.md` taxonomy grouped by durable business capability (never 1-to-1 per source file).
   - Spot deprecated, experimental, or `legacy/` / `v1/` paths that may belong in frozen `Out of Scope` rather than active `spec/specs/`.
4. **Verification Lever Census (`Launch / Isolate / Doctor / Drive / Cleanup`)**:
   - Identify exact build, typecheck, lint, test, and local start commands, existing E2E/CLI harnesses, isolation constraints (ports, data directories, env vars), and external services that cannot run offline (requiring `Not verified` reporting).
5. **Ambiguity & Drift Hotspots**:
   - Note high-impact `TODO`/`FIXME`/`HACK` workarounds, README-vs-code contradictions, or asymmetric error/auth handling across sibling endpoints.

### 2. Evidence Brief + One-Question-at-a-Time Maintainer Interview (`spec/grill.md`)

1. **Turn-1 Compact Evidence Brief**: On the first turn, present a tight 5 to 8 line census summary (detected stack, proposed `<domain>/<capability>.md` map, detected verification commands, and any spotted competing dependencies or legacy zones) — proving you read the repo so the Maintainer never repeats disk facts — followed immediately by **strictly ONE** highest-leverage question:

```markdown
❓ **<Question title>**: <Concise trade-off or code ambiguity citing real paths/packages>

➡️ **Recommended**: <Clear recommended choice and one-sentence rationale>
```

2. **High-Leverage Interview Frontier (Prune Anything Already Settled on Disk)**:
   Ask **only** decisions code cannot answer alone (typically 3 to 6 turns total):
   - `[GLOBAL]` **Mission, Active Capability Map & Frozen Legacy Scope (`OVERVIEW.md`)**: Confirm the 1 to 2 sentence positioning and approve/prune which modules enter `spec/specs/<domain>/<capability>.md` vs. frozen `Out of Scope` zones.
   - `[GLOBAL]` **Canonical Allowlist vs. Deprecated Dependencies (`CONSTITUTION.md`)**: Decide which competing libraries stay allowlisted for new code vs. banned legacy debt.
   - `[GLOBAL]` **Architectural/Security Invariants & Verification Lever (`CONSTITUTION.md`)**: Confirm non-negotiable boundaries (auth, tenancy, data/path safety) plus the canonical local verification commands (`Launch -> Doctor -> Drive -> Cleanup`) and offline `Not verified` boundaries.
   - **High-Impact Behavioral Ambiguities**: Resolve genuine code contradictions (intended contract vs. bug/workaround); confirm whether minor undocumented defaults should be tagged `[AI-Assumption]`.

3. **Persist Every Turn Immediately to `spec/grill.md`** in American English:
   - `## Seed Intent`
   - `## Repository Census` (stack, candidate `<domain>/<capability>.md` list, verification commands, competing deps/ambiguities)
   - `## Settled Decisions` (prefixing `OVERVIEW.md` / `CONSTITUTION.md` rules with `[GLOBAL]`)
   - `## Open Frontier` (remaining open governance/domain questions — remove items as answered)

Once `## Open Frontier` is empty, stage and create one clean English Git commit for `spec/grill.md`, present a concise bulleted recap of settled baseline decisions in the user's conversation language, and ask for confirmation to compile the baseline package (or proceed immediately when the user explicitly confirmed).

### 3. Compile Baseline Package (`spec/changes/initialize-baseline-spec/`)

Once confirmed, compile 100% of the census and settled decisions into `spec/changes/initialize-baseline-spec/` in American English:

1. **Archive Interview Record**: Move `spec/grill.md` to `spec/changes/initialize-baseline-spec/grill.md` (`git mv` if tracked, `mv` if untracked — never `rm`).
2. **`proposal.md`**:
   - `## Why`: 2 to 4 sentences stating the baseline Spec-as-Source onboarding goal and scope.
   - `## Affected Capabilities`: Exact 1:1 list of every initial `<domain>/<capability>.md (new)` file created under `specs/`.
   - `## Out of Scope`: Frozen/deprecated legacy modules, application source code modifications during baseline capture, and explicit non-goals.
   - `## Global Updates`: Complete initial text for [spec/OVERVIEW.md](../../../spec/OVERVIEW.md) (`## 1. Mission & Positioning`, `## 2. Glossary`) and [spec/CONSTITUTION.md](../../../spec/CONSTITUTION.md) (`## 1. Tech Stack & Dependency Allowlist`, `## 2. Architectural & Security Boundaries`, `## 3. Conventions & Taste` including the repository's `Launch / Isolate / Doctor / Drive / Cleanup` verification lever and `Not verified` external boundaries).
3. **`specs/<domain>/<capability>.md` (1:1 Match with `Affected Capabilities`)**:
   - Extract each approved domain capability from real code and behavioral tests (fanning out one read-only subagent per domain on large codebases):
     - `## Purpose & Scope`
     - `## Concepts & State` (domain entities, lifecycle states, roles, external wire contracts)
     - `## Requirements & Scenarios` (`### <Requirement Name>` with normative `SHALL`/`MUST` rules and observable `WHEN ... -> THEN ...` normal and error scenarios; tag any unconfirmed inferred default explicitly with `[AI-Assumption]: <concrete default and file citation>`).
4. **`tasks.md`**:
   - Record completed baseline extraction and verification checks (`- [x] 1.1 ...`) confirming 1:1 capability coverage and baseline test/build health check status.

## Completion Criterion

1. Verify `Affected Capabilities` matches `spec/changes/initialize-baseline-spec/specs/**` 1:1, `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and application code remain untouched, and every `[AI-Assumption]` is explicitly labeled.
2. Stage `spec/changes/initialize-baseline-spec/` (and any moved `spec/grill.md`) and create **one clean English Git commit** recording the baseline spec package.
3. In SpecOvO runtime threads, invoke `submit_gate1_review` immediately to trigger the independent Gate-1 pre-approval auditor (`🟡` checkboxes for `Global Updates` and `[AI-Assumption]` items), folded Feishu Cloud Doc, and Maintainer DM approval cards. In interactive local CLI sessions, share clickable file links + a 3 to 5 line summary (calling out `Global Updates` and any `[AI-Assumption]` items) and **stop for explicit user acceptance** before running [../spec-sync/SKILL.md](../spec-sync/SKILL.md).

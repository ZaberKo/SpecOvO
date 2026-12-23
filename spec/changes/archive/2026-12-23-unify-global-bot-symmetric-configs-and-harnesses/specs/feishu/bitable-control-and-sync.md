# Delta: Symmetric 4-Role Feishu Config Tables & Compact Per-Task `Coder`/`Reviewer` Sync

## Concepts & State

- **1:1 Symmetric Feishu Base Mapping**:
  1. **Global (`~/.specovo/config.jsonc`)** <-> **Standalone single-sheet `SpecOvO Global Config` Base** (`globalAdmins`-only; Base token persisted in `~/.specovo/feishu.jsonc`):
     - Fixed **4 pinned rows** (`Role`: `orchestrator`, `subagent`, `coder`, `reviewer`) with columns: `Role`, `Provider / Harness`, `Model`, `Thinking Level`, `Permission`, `Extra (Args / Options)`.
  2. **Project (`~/.specovo/projects/<id>/config.jsonc`)** <-> **`Project Config Table`** (Sheet B inside that project's isolated `Project Control Base`; `Maintainer` edit, `Member` read-only):
     - **Identical 4 pinned rows and 6 columns** as `SpecOvO Global Config`; empty cells inherit global `~/.specovo/config.jsonc` values (`projects/<id>/config.jsonc` stores only non-empty overrides).
  3. **Task (`~/.specovo/projects/<id>/state/<slug>.jsonc`)** <-> **`Changes Flow Table`** (Sheet A inside `Project Control Base`):
     - Retains compact `Coder` and `Reviewer` columns (empty by default to inherit project/global defaults; displays compact task overrides such as `claude / claude-opus-4-6 / high` when specified in Feishu chat or edited directly in the table by a `Maintainer`).

## MODIFIED Requirements

### Symmetric 4-Role Global & Project Config Tables + Compact Per-Task `Coder`/`Reviewer` Overrides
Replaces: ### Single-Sheet Global Config Base & Per-Project Isolated Dual-Sheet Base

SpecOvO MUST provision 1 standalone single-sheet `SpecOvO Global Config` Base (`globalAdmins`-only) and 1 isolated 2-sheet `Project Control Base` (`Changes Flow Table` + `Project Config Table`) per project using the single global Feishu Bot client. Both `SpecOvO Global Config` and every project's `Project Config Table` MUST enforce the exact same 4 pinned role rows (`orchestrator`, `subagent`, `coder`, `reviewer` — rejecting row deletion or `Role` renaming and restoring pinned rows from `.jsonc` with a DM notice) across 6 symmetric columns (`Role`, `Provider / Harness`, `Model`, `Thinking Level`, `Permission`, `Extra (Args / Options)`). Fixed-enum and catalog columns (`Provider / Harness` populated from built-in coding harnesses plus `@earendil-works/pi-ai` providers while preserving any custom provider options, `Model` dynamically populated as a `SingleSelect` dropdown from `"auto"` plus the `@earendil-works/pi-ai` model catalogs for the table's currently selected providers and any configured custom model IDs — refreshed whenever `Provider / Harness` changes, `Thinking Level` from `THINKING_LEVEL_VALUES`, and `Permission` from `DEVELOPMENT_PERMISSION_VALUES`) MUST use Feishu `SingleSelect` dropdown fields, while the primary index column `Role` and free-form `Extra (Args / Options)` column remain `Text`. Reconciling existing tables MUST upgrade legacy `Text` enum columns to `SingleSelect` without losing option IDs or custom options, outbound writes MUST normalize empty `SingleSelect` cells cleanly for Feishu OpenAPI (`null` on update, omitted on create), and inbound `drive.file.bitable_record_changed_v1` processing MUST resolve Feishu `SingleSelect` option IDs back to canonical option names. Clearing override cells in `Project Config Table` MUST remove those keys from `projects/<id>/config.jsonc` so the project cleanly inherits from global `config.jsonc`. In `Changes Flow Table`, `Coder` and `Reviewer` cells MUST bidirectionally sync compact per-task overrides (`harness` or `harness / model` or `harness / model / thinkingLevel`) with `state/<slug>.jsonc` without adding redundant per-field columns.

- **Scenario: Config table enum and catalog columns expose Feishu `SingleSelect` dropdowns**
  - **WHEN** SpecOvO provisions, reconciles, or updates `Provider / Harness` in `SpecOvO Global Config` or a project's `Project Config Table`
  - **THEN** `Provider / Harness`, `Model` (dynamically synced to `"auto"` + the active provider(s)' `@earendil-works/pi-ai` models + configured models), `Thinking Level`, and `Permission` are `BitableFieldType.SingleSelect` fields, and inbound Feishu edits carrying `SingleSelect` option IDs resolve cleanly to option names.

- **Scenario: Project Maintainer sets and later clears a `coder` override in `Project Config Table`**
  - **WHEN** a `Maintainer` edits the `coder` row in `Project Config Table` to `Provider / Harness = "pi"`, `Model = "openai-codex/gpt-5"`, `Thinking Level = "high"`, and later clears those cells
  - **THEN** deterministic TypeScript first writes `{ "development": { "coder": { "harness": "pi", "model": "openai-codex/gpt-5", "thinkingLevel": "high" } } }` to `projects/<id>/config.jsonc`, and upon clearing removes the `coder` override so the project inherits global `config.jsonc` again.
- **Scenario: Attempting to delete or rename one of the 4 pinned role rows**
  - **WHEN** an operator deletes the `subagent` row or renames `reviewer` in `SpecOvO Global Config` or `Project Config Table`
  - **THEN** backend TypeScript rejects the mutation, restores the 4 pinned rows from `.jsonc`, and sends a DM validation notice.

### Deterministic Bidirectional `.jsonc` <-> Feishu Base Sync with Loop Suppression

All synchronization between local `.jsonc` files and Feishu Base tables MUST run in deterministic TypeScript code (zero LLM calls) with content-hash / revision fingerprinting, watching `~/.specovo/config.jsonc`, `projects/*/config.jsonc`, `projects/*/project.jsonc`, and `projects/*/state/*.jsonc` via debounced `fs.watch`, while keeping `~/.specovo/.env` completely invisible to Feishu Base surfaces.

- **Scenario: Local edit to `projects/<id>/config.jsonc` syncs to `Project Config Table` without echo loop**
  - **WHEN** an operator edits `development.reviewer.harness` to `"codex"` in `projects/order-svc/config.jsonc` on disk
  - **THEN** `fs.watch` validates the file against `ConfigSchema`, updates the `reviewer` row in `order-svc`'s `Project Config Table` once, and suppresses the inbound Feishu webhook echo via hash fingerprinting.

# Local-First 3-Tier `.jsonc` Storage & State Management

## Purpose & Scope

Owns SpecOvO's local filesystem data root (`SPECOVO_HOME`, defaulting to `~/.specovo/`), string-aware `.jsonc` parsing and atomic serialization, `typebox` + `node:assert` schema validation and JSON Schema generation, 3-tier configuration/state persistence (`config.jsonc`, `project.jsonc`, `state/<slug>.jsonc`), actor-split platform & official binary skills staging (`skills/{workflow,cli}/`), per-project isolated `lark-cli` profile directory management (`projects/<id>/lark-home/`), and `Coder`/`Reviewer` preset inheritance resolution. Excludes Feishu OpenAPI calls, Bitable remote event transport, and Git/sandbox execution.

## Concepts & State

- **Data Root (`SPECOVO_HOME`)**: Isolated directory tree outside every Target Code Repository:
  - `config.jsonc`: Tier 1 global settings (`globalAdmins`, `orchestrator` provider/model config, `agents` named CLI preset dictionary, optional `globalConfigBaseToken`).
  - `schemas/*.schema.json`: Generated JSON Schema files referenced via `"$schema"` inside `.jsonc` files for editor autocomplete.
  - `skills/workflow/<skill-name>/SKILL.md`: All 6 pure-Markdown Spec workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`) synced from SpecOvO's packaged `skills/workflow/` directory, PLUS official `herdr` (`herdr --skill`) and 8 curated official `lark-cli` collaboration skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets` — excluding `lark-apps` and unrelated HR/OKR skills) auto-extracted from installed binaries for progressive `<available_skills>` `read` loading by internal `pi-durable` agents (`Orchestrator` and generic `Subagent`).
  - `skills/cli/<skill-name>/SKILL.md`: 7 pure-Markdown zero-conflict engineering and verification skills (`live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`) synced from SpecOvO's packaged `skills/cli/` directory exclusively for external `Coder` and `Reviewer` CLI `--add-dir` mounts (containing zero `spec-*` workflow skills).
  - `projects/<project-id>/project.jsonc`: Tier 2 per-project settings (`id`, `repoPath`, `baseBranch`, Feishu `appId`, `chatId`, synced `maintainers` and `members` rosters, `initialized` baseline flag, `controlBaseToken`, `cloudDocsRootToken`, default `coder` and `reviewer` preset keys).
  - `projects/<project-id>/state/<change-slug>.jsonc`: Tier 3 per-task backend runtime state and approval lock ledger (`slug`, `projectId`, `threadId`, `requesterId`, `stage`, optional `coder`/`reviewer` overrides, `specBranch`, `codeBranch`, `specWorktreePath`, `codeWorktreePath`, `gate1DocToken`, `gate2DocToken`, `revisionRound`, `riskTier`, `flaggedDecisions`, `checkedDecisions`, `approvalState`, `gate1ApprovedSpecCommitSha`, `latestApprovedSpecCommitSha`, `specCommitSha`, `codeCommitSha`, timestamps), kept strictly outside writable `spec/` worktrees so sandboxed agents cannot forge `Maintainer` approvals or dirty Git history.
  - `projects/<project-id>/spec/`: Flattened standalone Git repository root holding the project's authoritative `OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`, `changes/<change-slug>/`, and `changes/archive/` directly at root (no nested `spec-repo/spec/` wrapper).
  - `projects/<project-id>/worktrees/<change-slug>/{spec,code,artifacts}`: Active task Git worktrees (`spec/` directly containing `OVERVIEW.md`, `CONSTITUTION.md`, `specs/`, `changes/`) plus an isolated task-scoped verification proof artifact directory (`artifacts/`) outside both Git trees.
  - `projects/<project-id>/lark-home/`: Per-project `0700` isolated `HOME` holding encrypted `lark-cli` bot credentials (`.lark-cli/` and `.local/share/lark-cli/`), mounted inside `bwrap` strictly for internal `pi-durable` callers (`Orchestrator` and generic `Subagent`) and masked from external `Coder`/`Reviewer` CLIs.
  - `projects/<project-id>/durable/`: `@earendil-works/pi-durable` conversation persistence files.
- **Task Lifecycle Stages**: `initializing` | `intake` | `plan_review` | `coding` | `verifying` | `outcome_review` | `merging` | `merged` | `abandoned` | `reverted` | `blocked`.

## Requirements & Scenarios

### Zero Target-Repository Pollution

The storage layer MUST keep all SpecOvO platform configuration, flattened `projects/<id>/spec/` repositories, backend `projects/<id>/state/<slug>.jsonc` ledgers, active `worktrees/`, `skills/`, per-project `lark-home/` profiles, and durable sessions strictly inside `SPECOVO_HOME` (default `~/.specovo/`, overridable via `SPECOVO_HOME` environment variable) without duplicating Feishu group chat logs into local `chat-log/*.jsonl` files, and MUST NEVER create SpecOvO platform metadata files inside any Target Code Repository (while allowing project-owned `<skills>/verify-<app>/` verification skills authored in `Code worktree` to live natively in the target repository).

- **Scenario: Default and custom data root initialization**
  - **WHEN** SpecOvO boots with `SPECOVO_HOME` unset (or set to `/var/lib/specovo`)
  - **THEN** it initializes `config.jsonc`, `schemas/`, `skills/`, and `projects/` (using flattened `projects/<id>/spec/` and `projects/<id>/state/`) under `~/.specovo/` (or `/var/lib/specovo`) and creates zero SpecOvO metadata files inside configured `repoPath` directories.

### Native `.jsonc` Parsing, `typebox` Validation & Atomic Persistence

The storage layer SHALL parse `.jsonc` files containing single-line (`//`) and block (`/* ... */`) comments without mutating `/` or `/*` sequences inside quoted JSON string literals, validate all 3 configuration tiers at runtime using `typebox` schemas paired with `node:assert` (without installing `zod`), emit corresponding JSON Schema files under `schemas/` for `"$schema"` editor support, and persist writes atomically via same-directory temporary files followed by `rename`.

- **Scenario: Valid `.jsonc` with comments and URLs inside strings**
  - **WHEN** `config.jsonc` or `project.jsonc` contains `//` and `/* */` comments alongside string values like `"https://open.feishu.cn"`
  - **THEN** the parser strips only real comments, validates the payload against its `typebox` schema, and loads the typed configuration cleanly.
- **Scenario: Invalid schema payload rejected before disk mutation**
  - **WHEN** a caller or sync handler attempts to write a `.jsonc` object with an unknown CLI engine or missing required field
  - **THEN** `typebox` validation fails with a structured field-path diagnostic and the existing `.jsonc` file on disk remains untouched.

### Local-First Read & 3-Tier `Coder`/`Reviewer` Slot Resolution

All runtime reads for `Orchestrator` model settings, CLI presets, project defaults, and per-task overrides MUST resolve synchronously/locally from on-disk `.jsonc` files with zero runtime dependency on Feishu API availability. Effective `coder` and `reviewer` presets SHALL resolve via `task.<slot> ?? project.defaults.<slot>`, verifying that the resolved key exists in global `config.jsonc` `agents`.

- **Scenario: Per-task slot override inherits and overrides cleanly**
  - **WHEN** `config.jsonc` defines presets `cc`, `cc-opus`, and `codex`, `project.jsonc` sets `defaults: { coder: "cc", reviewer: "codex" }`, and `state/fix-auth.jsonc` sets `coder: "cc-opus"` with `reviewer` omitted
  - **THEN** slot resolution returns preset `cc-opus` for `Coder` and preset `codex` for `Reviewer` purely from local disk even if Feishu network connectivity is offline.
- **Scenario: Dangling preset reference rejected**
  - **WHEN** a project or task references a preset key `"unknown-agent"` not registered in `config.jsonc` `agents`
  - **THEN** validation rejects the reference with an explicit unknown-preset error naming the allowed preset keys.

### Environment-Only Credentials Isolation

Feishu Bot `appSecret` values and any optional LLM provider API keys MUST be read exclusively from startup process environment variables (while local coding CLIs reuse native host login sessions) and MUST NEVER be persisted into `config.jsonc`, `project.jsonc`, `state/<slug>.jsonc`, or echoed to Feishu UI surfaces.

- **Scenario: Serializing global and project `.jsonc` files**
  - **WHEN** SpecOvO writes or updates `config.jsonc` or `project.jsonc`
  - **THEN** only non-secret identifiers (such as `appId`, `appSecretEnvVar` name, model IDs, and CLI flags) are written to disk, and raw secret values never appear in `.jsonc` or logs.

### Official `herdr` & Curated `lark-cli` Binary Skill Extraction

During skill staging (`emitCuratedSkills`), the storage layer SHALL sync the 6 packaged `skills/workflow/` (`spec-*`) and 7 packaged `skills/cli/` (`live-verify`, etc.) Markdown skills into `SPECOVO_HOME/skills/{workflow,cli}/`, and whenever `herdr` and/or `lark-cli` binaries are resolvable on the host, automatically extract `herdr --skill` -> `skills/workflow/herdr/SKILL.md` and the 8 curated Feishu collaboration skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`, plus embedded `references/` files) -> `skills/workflow/<skill>/` while explicitly excluding `lark-apps` and unrelated HR/OKR skills.

- **Scenario: Startup skill staging extracts official `herdr` and curated `lark-cli` skills without `lark-apps`**
  - **WHEN** SpecOvO stages platform skills on a host with `herdr` and `@larksuite/cli` installed
  - **THEN** `SPECOVO_HOME/skills/workflow/` contains all 6 `spec-*` skills, `herdr/SKILL.md`, and the 8 curated `lark-*` skills (with `lark-apps` absent), while `SPECOVO_HOME/skills/cli/` contains only the 7 external CLI engineering skills (`live-verify`, etc.) and zero `spec-*` skills.

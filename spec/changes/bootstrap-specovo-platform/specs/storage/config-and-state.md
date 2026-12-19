# Local-First 3-Tier `.jsonc` Storage & State Management

## Purpose & Scope

Owns SpecOvO's local filesystem data root (`SPECOVO_HOME`, defaulting to `~/.specovo/`), string-aware `.jsonc` parsing and atomic serialization, `typebox` + `node:assert` schema validation and JSON Schema generation, 3-tier configuration/state persistence (`config.jsonc`, `project.jsonc`, `tasks/<slug>.jsonc`), `Coder`/`Reviewer` preset inheritance resolution, and append-only JSONL project group chat logging. Excludes Feishu OpenAPI calls, Bitable remote event transport, and Git/sandbox execution.

## Concepts & State

- **Data Root (`SPECOVO_HOME`)**: Isolated directory tree outside every Target Code Repository:
  - `config.jsonc`: Tier 1 global settings (`globalAdmins`, `orchestrator` provider/model config, `agents` named CLI preset dictionary, optional `globalConfigBaseToken`).
  - `schemas/*.schema.json`: Generated JSON Schema files referenced via `"$schema"` inside `.jsonc` files for editor autocomplete.
  - `projects/<project-id>/project.jsonc`: Tier 2 per-project settings (`id`, `repoPath`, `baseBranch`, Feishu `appId`, `chatId`, synced `maintainers` and `members` rosters, `initialized` baseline flag, `controlBaseToken`, `cloudDocsRootToken`, default `coder` and `reviewer` preset keys).
  - `projects/<project-id>/tasks/<change-slug>.jsonc`: Tier 3 per-task state (`slug`, `projectId`, `threadId`, `requesterId`, `stage`, optional `coder`/`reviewer` overrides, `specBranch`, `codeBranch`, `specWorktreePath`, `codeWorktreePath`, `reviewDocToken`, `revisionRound`, `riskTier`, `flaggedDecisions`, `checkedDecisions`, `approvalState`, `specCommitSha`, `codeCommitSha`, timestamps).
  - `projects/<project-id>/spec-repo/`: Standalone Git repository holding the project's authoritative `spec/`.
  - `projects/<project-id>/worktrees/<change-slug>/{spec,code,artifacts}`: Active task Git worktrees plus an isolated task-scoped verification proof artifact directory (`artifacts/`) outside both Git trees.
  - `projects/<project-id>/chat-log/YYYY-MM-DD.jsonl`: Append-only group message records for agentic search.
  - `projects/<project-id>/durable/`: `@earendil-works/pi-durable` conversation persistence files.
- **Task Lifecycle Stages**: `initializing` | `intake` | `plan_review` | `coding` | `verifying` | `outcome_review` | `merging` | `merged` | `paused` | `abandoned` | `reverted` | `blocked`.

## Requirements & Scenarios

### Zero Target-Repository Pollution

The storage layer MUST keep all SpecOvO configuration, `spec-repo/` repositories, active `worktrees/`, durable sessions, and chat logs strictly inside `SPECOVO_HOME` (default `~/.specovo/`, overridable via `SPECOVO_HOME` environment variable) and MUST NEVER create SpecOvO metadata files or subdirectories inside any Target Code Repository.

- **Scenario: Default and custom data root initialization**
  - **WHEN** SpecOvO boots with `SPECOVO_HOME` unset (or set to `/var/lib/specovo`)
  - **THEN** it initializes `config.jsonc`, `schemas/`, and `projects/` under `~/.specovo/` (or `/var/lib/specovo`) and creates zero files inside configured `repoPath` directories.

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
  - **WHEN** `config.jsonc` defines presets `cc`, `cc-opus`, and `codex`, `project.jsonc` sets `defaults: { coder: "cc", reviewer: "codex" }`, and `tasks/fix-auth.jsonc` sets `coder: "cc-opus"` with `reviewer` omitted
  - **THEN** slot resolution returns preset `cc-opus` for `Coder` and preset `codex` for `Reviewer` purely from local disk even if Feishu network connectivity is offline.
- **Scenario: Dangling preset reference rejected**
  - **WHEN** a project or task references a preset key `"unknown-agent"` not registered in `config.jsonc` `agents`
  - **THEN** validation rejects the reference with an explicit unknown-preset error naming the allowed preset keys.

### Environment-Only Credentials Isolation

Feishu Bot `appSecret` values and any optional LLM provider API keys MUST be read exclusively from startup process environment variables (while local coding CLIs reuse native host login sessions) and MUST NEVER be persisted into `config.jsonc`, `project.jsonc`, `tasks/<slug>.jsonc`, or echoed to Feishu UI surfaces.

- **Scenario: Serializing global and project `.jsonc` files**
  - **WHEN** SpecOvO writes or updates `config.jsonc` or `project.jsonc`
  - **THEN** only non-secret identifiers (such as `appId`, `appSecretEnvVar` name, model IDs, and CLI flags) are written to disk, and raw secret values never appear in `.jsonc` or logs.

### Append-Only Group Chat Log & Agentic Search Helper

The storage layer SHALL append every project-group message event (`messageId`, `threadId`, `senderId`, `senderName`, `isBotMention`, `text`, `timestamp`) into `projects/<project-id>/chat-log/YYYY-MM-DD.jsonl` and expose a local search helper supporting keyword/regex, time-window, sender, and `@Bot`-invocation queries without an external database or vector RAG service.

- **Scenario: Querying recent `@Bot` invocations and historical context**
  - **WHEN** group messages are recorded across main-group chatter and `@Bot` threads and an agent queries `chat-log/` by keyword or `onlyBotMentions: true`
  - **THEN** the helper returns matching chronological entries and recent `@Bot` thread summaries directly from local `.jsonl` files.

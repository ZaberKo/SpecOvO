# Local-First Decoupled Storage, Symmetric `config.jsonc` & 3-Namespace Skills

## Purpose & Scope

Owns SpecOvO's local filesystem data root (`SPECOVO_HOME`, defaulting to `~/.specovo/`), string-aware `.jsonc` parsing and atomic serialization, `typebox` + `node:assert` schema validation and JSON Schema generation, automatic `postinstall` skeleton bootstrap and interactive setup wizard, local `0600` `.env` secret persistence and `specovo login` OAuth credential management, decoupled platform/project binding files (`feishu.jsonc`, `projects/<project>/project.jsonc`), shared per-project `projects/<project>/MEMORY.md`, 100% schema-identical global and project `config.jsonc` (`workflow` + `development`) validation and inheritance, per-workflow `WorkflowState` ledgers and persistent DM/unbound sessions, 3-namespace skill staging (`skills/{workflow,subagent,development}/`), global `lark-home/` profile initialization, and `specovo init` project registration. Excludes Feishu OpenAPI calls and Git/sandbox execution.

## Concepts & State

- **Decoupled `SPECOVO_HOME` File Responsibilities (Bitable-Free)**:
  - `.env` (`0600`, local-only): Stores sensitive secrets (`FEISHU_APP_SECRET`, optional LLM provider API keys). Loaded automatically at CLI/daemon startup without overriding pre-existing `process.env` variables; never synced to Feishu and masked inside `bwrap`.
  - `auth.json` (`0600`, local-only, alongside optional `~/.pi/agent/auth.json` fallback): Stores `@earendil-works/pi-ai` OAuth / API credentials written by `specovo login [provider]`.
  - `feishu.jsonc`: Global Feishu Bot connection and governance metadata (`appId`, `appSecretEnvVar` defaulting to `"FEISHU_APP_SECRET"`, `domain?: "feishu" | "lark"`, `feishuDomain?: string`, `reposDir?: string` defaulting to `~/specovo-repos` outside `SPECOVO_HOME` for zero-path Feishu project initialization, `globalAdmins: string[]`).
  - `schemas/*.schema.json`: Generated JSON Schema files referenced via `"$schema"` inside `.jsonc` files for editor autocomplete.
  - `config.jsonc` & `projects/<project>/config.jsonc`: **100% identical `ConfigSchema` (`schemas/config.schema.json`)** holding default fallback settings (`projects/<project>/config.jsonc` fields are optional overrides over `~/.specovo/config.jsonc`):
    - `workflow`: `{ orchestrator, subagent? }` (`subagent` inherits unset fields from effective `orchestrator`) supporting full `pi-durable` / `pi-ai` settings (`provider`, `model`, `thinkingLevel`, `baseUrl`, `apiKeyEnvVar`, `maxTurns`, `stream`, `retry`, `compaction`).
    - `development`: `{ coder, reviewer? }` (`reviewer` inherits unset fields from effective `coder` while always running in a fresh blank session) with `{ harness: "claude" | "codex" | "agy" | "pi", model?: string, thinkingLevel?: ..., permission?: "auto" | "ask" | "bypass", args?: string[] }` (zero `maxReworkRounds` field).
  - `projects/<project>/project.jsonc`: Per-project repository and Feishu group binding (`name`, `repoPath`, `chatId`, `initialized`, synced `maintainers` & `members`, `cloudDocsRootToken?`, and optional `dashboardCardId?` / `dashboardMessageId?` for the auto-maintained pinned **Project Workflows Dashboard Card**). Uses a single canonical `name` field (`SafeIdentifierSchema`, matching directory `projects/<project>/`) with zero `id`, static `baseBranch`, or Bitable token fields. Automatic Feishu roster and pinned-dashboard card ID updates mutate only `feishu.jsonc` or `project.jsonc`, never overwriting comments or formatting in `config.jsonc`.
  - `projects/<project>/MEMORY.md`: Shared per-project Markdown memory file storing durable project-wide collaboration habits and branch/workflow preferences shared across all thread `Orchestrator`s of `<project>` (writable on `Maintainer`/pre-init `Global Admin` turns, read-only on `Member` turns, hidden from `Subagent`/`Coder`/`Reviewer`).
  - `projects/<project>/state/<workflow-slug>.jsonc`: Tier-3 per-workflow ledger (`WorkflowState` / `WorkflowStage`) storing `project`, workflow lifecycle state, gate approvals, Git anchors (`specBranch`, `codeBranch`, `codeBaseRef?`, `codeBaseSha?`, `codeTargetBranch?`, `specWorktreePath`, `codeWorktreePath`, `gate1DocToken`, `gate2DocToken`, `revisionRound`, `riskTier`, `flaggedDecisions`, `checkedDecisions`, `approvalState`, `gate1ApprovedSpecCommitSha`, `latestApprovedSpecCommitSha`, `specCommitSha`, `codeCommitSha`, timestamps), and optional per-workflow `coder` / `reviewer` partial overrides (`{ harness?, model?, thinkingLevel?, permission?, args? }`) set via Feishu natural-language requests, kept strictly outside writable `spec/` worktrees so sandboxed agents cannot forge `Maintainer` approvals or dirty Git history.
  - `state/dm/<base64url(openId)>/` and `state/unbound/<base64url(chatId:threadId)>/`: Persistent `pi-durable` JSONL sessions for Bot DM (1 per user) and unbound-group onboarding threads.
  - `projects/<project>/spec/`: Flattened standalone single-trunk `main` Git repository root holding the project's authoritative `OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`, `changes/<change-slug>/`, and `changes/archive/` directly at root (no nested `spec-repo/spec/` wrapper).
  - `projects/<project>/worktrees/<workflow-slug>/{spec,code,artifacts}`: Active workflow Git worktrees plus an isolated workflow-scoped verification proof artifact directory (`artifacts/`) outside both Git trees.
  - `projects/<project>/durable/`: `@earendil-works/pi-durable` conversation persistence files.
  - `lark-home/`: Single global `0700` isolated `HOME` holding encrypted `lark-cli` credentials for the global Feishu Bot.
  - `skills/{workflow,subagent,development}/`: 3 actor-scoped skill directories (including `skills/workflow/feishu-control/SKILL.md` for `Orchestrator`).
- **Workflow Lifecycle Stages (`WorkflowStage`)**: `initializing` | `intake` | `plan_review` | `coding` | `verifying` | `outcome_review` | `merging` | `merged` | `abandoned` | `reverted` | `blocked`.

## Requirements & Scenarios

### Zero Target-Repository Pollution

The storage layer MUST keep all SpecOvO platform configuration, flattened `projects/<project>/spec/` repositories, shared `projects/<project>/MEMORY.md`, backend `projects/<project>/state/<slug>.jsonc` ledgers, `state/dm/` and `state/unbound/` sessions, active `worktrees/`, `skills/`, global `lark-home/` profile, and durable sessions strictly inside `SPECOVO_HOME` (default `~/.specovo/`, overridable via `SPECOVO_HOME` environment variable) without duplicating Feishu group chat logs into local `chat-log/*.jsonl` files, and MUST NEVER create SpecOvO platform metadata files inside any Target Code Repository (while allowing project-owned `<skills>/verify-<app>/` verification skills authored in `Code worktree` to live natively in the target repository).

- **Scenario: Default and custom data root initialization**
  - **WHEN** SpecOvO boots with `SPECOVO_HOME` unset (or set to `/var/lib/specovo`)
  - **THEN** it initializes `feishu.jsonc`, `config.jsonc`, `schemas/`, `skills/`, and `projects/` (using flattened `projects/<project>/spec/` and `projects/<project>/state/`) under `~/.specovo/` (or `/var/lib/specovo`) and creates zero SpecOvO metadata files inside configured `repoPath` directories.

### Native `.jsonc` Parsing, `typebox` Validation & Atomic Persistence

The storage layer SHALL parse `.jsonc` files containing single-line (`//`) and block (`/* ... */`) comments without mutating `/` or `/*` sequences inside quoted JSON string literals, validate all configuration tiers at runtime using `typebox` schemas paired with `node:assert` (without installing `zod`), emit corresponding JSON Schema files under `schemas/` for `"$schema"` editor support, and persist writes atomically via same-directory temporary files followed by `rename`.

- **Scenario: Valid `.jsonc` with comments and URLs inside strings**
  - **WHEN** `config.jsonc` or `project.jsonc` contains `//` and `/* */` comments alongside string values like `"https://open.feishu.cn"`
  - **THEN** the parser strips only real comments, validates the payload against its `typebox` schema, and loads the typed configuration cleanly.
- **Scenario: Invalid schema payload rejected before disk mutation**
  - **WHEN** a caller or sync handler attempts to write a `.jsonc` object with an unknown harness or missing required field
  - **THEN** `typebox` validation fails with a structured field-path diagnostic and the existing `.jsonc` file on disk remains untouched.

### Decoupled Binding Files, Symmetric `workflow`/`development` `config.jsonc` & 3-Tier Default Inheritance

All runtime reads for `workflow` (`orchestrator`, `subagent`) and `development` (`coder`, `reviewer`) settings MUST resolve locally from on-disk `.jsonc` files with zero runtime dependency on Feishu API availability. `~/.specovo/config.jsonc` and `~/.specovo/projects/<project>/config.jsonc` MUST validate against the exact same `ConfigSchema` (`schemas/config.schema.json`, where global `config.jsonc` requires baseline `workflow.orchestrator.{provider,model}` and `development.coder.harness`, while all fields in `projects/<project>/config.jsonc` are optional overrides). Effective settings MUST merge field-by-field in strict precedence order:
1. `workflow.orchestrator`: `project.workflow.orchestrator` over `global.workflow.orchestrator`.
2. `workflow.subagent`: `project.workflow.subagent` over `global.workflow.subagent` over effective `workflow.orchestrator`.
3. `development.coder`: `workflow.coder` (user Feishu thread override) over `project.development.coder` over `global.development.coder`.
4. `development.reviewer`: `workflow.reviewer` over `project.development.reviewer` over `global.development.reviewer` over effective default `coder` (`project.development.coder ?? global.development.coder`).

Machine-driven Feishu roster and pinned-dashboard card ID updates MUST write exclusively to `feishu.jsonc` and `projects/<project>/project.jsonc`, leaving user comments and formatting in `~/.specovo/config.jsonc` and `projects/<project>/config.jsonc` untouched. `ProjectConfigSchema` MUST use a single canonical `name` field (`SafeIdentifierSchema`, matching directory `projects/<project>/`) with zero `id`, static `baseBranch`, or Bitable token fields, and `WorkflowStateSchema` MUST record `project` alongside optional per-workflow `codeBaseRef`, `codeBaseSha`, and `codeTargetBranch` anchors.

- **Scenario: Clean `project.jsonc` and shared `MEMORY.md` layout under `projects/<project>/`**
  - **WHEN** a project named `demo-app` is initialized via `specovo-bot init` or `specovo init`
  - **THEN** `SpecovoStore` persists `projects/demo-app/project.jsonc` with `name: "demo-app"` (no `id`, no `baseBranch`), ensures `projects/demo-app/MEMORY.md` exists for shared thread memory, and validates `WorkflowState` ledgers with `project: "demo-app"` and optional `codeBaseRef` / `codeBaseSha` / `codeTargetBranch`.
- **Scenario: Per-project `config.jsonc` and workflow override merge field-by-field without touching comments**
  - **WHEN** global `config.jsonc` sets `workflow.orchestrator` (`anthropic/claude-sonnet-4-6`, `thinkingLevel: "medium"`) and `development.coder` (`harness: "claude"`, `model: "claude-sonnet-4-6"`, `permission: "auto"`), `projects/api/config.jsonc` (containing `// team comment`) sets `{ "development": { "coder": { "thinkingLevel": "high" } } }`, Feishu group role sync updates `projects/api/project.jsonc`, and workflow `state/add-auth.jsonc` sets `coder: { harness: "pi", model: "openai-codex/gpt-5" }`
  - **THEN** effective `coder` resolves to `{ harness: "pi", model: "openai-codex/gpt-5", thinkingLevel: "high", permission: "auto" }`, effective `subagent` inherits `anthropic/claude-sonnet-4-6`, and `// team comment` in `projects/api/config.jsonc` remains intact after group role sync.
- **Scenario: Invalid harness or schema field rejected before disk write**
  - **WHEN** a caller attempts to write `development.coder.harness: "unknown-cli"` or legacy `maxReworkRounds` into `config.jsonc`
  - **THEN** `typebox` validation rejects the write with a structured field-path error and preserves the existing file on disk.

### Local `0600` `.env` Secret Storage, Interactive Setup & `specovo login` OAuth

Non-interactive `postinstall` SHALL silently initialize the `~/.specovo/` directory skeleton (`0700`), default `config.jsonc`, `feishu.jsonc` skeleton, `schemas/*.schema.json`, and `skills/` without blocking non-TTY builds or tests. Interactive global setup (via `pnpm setup` / `specovo setup` and auto-triggered when `specovo start` runs interactively in a TTY before `feishu.jsonc` `appId` or Bot secret is configured) SHALL prompt for Feishu Bot (`appId`, `appSecret`, `domain`, `reposDir`, `globalAdmins`) and default `workflow`/`development` settings (with interactive search/selection for providers, models, and harnesses, plus inline OAuth sign-in when unauthenticated), writing non-secret metadata to `feishu.jsonc` and `config.jsonc` while persisting raw secrets (`FEISHU_APP_SECRET`, optional API keys) exclusively to `~/.specovo/.env` with `0600` permissions (loaded automatically at startup without overwriting explicit `process.env` values, and never synced or echoed to Feishu). `specovo login [provider]` SHALL run `@earendil-works/pi-ai` OAuth login flows (persisting `0600` credentials under `~/.specovo/auth.json` while continuing to support `~/.pi/agent/auth.json`), and `specovo init` SHALL scaffold or update per-project `projects/<project>/project.jsonc`, `projects/<project>/MEMORY.md`, and optional `projects/<project>/config.jsonc` for arbitrary host paths.

- **Scenario: Interactive setup writes `0600` `.env` alongside `feishu.jsonc` and `config.jsonc`**
  - **WHEN** an operator completes the interactive setup prompt entering `appId: "cli_abc"`, `appSecret: "sec_xyz"`, and `ANTHROPIC_API_KEY`
  - **THEN** `cli_abc` is written to `~/.specovo/feishu.jsonc`, `sec_xyz` and `ANTHROPIC_API_KEY` are written only to `0600` `~/.specovo/.env` (absent from all `.jsonc` files and logs), and subsequent `specovo doctor` / `specovo start` auto-load `~/.specovo/.env`.
- **Scenario: Non-TTY `postinstall` initializes `~/.specovo` without hanging**
  - **WHEN** `postinstall` runs under non-interactive `stdin` (e.g. CI or `pnpm install`) with `SPECOVO_HOME` pointing to an uninitialized path
  - **THEN** it creates the `0700` `SPECOVO_HOME` skeleton, `schemas/`, and `skills/` immediately and exits `0` without waiting on `stdin`.

### 3-Namespace Skill Staging (`workflow`, `subagent`, `development`) & Official `herdr`/`lark-cli` Extraction

During skill staging (`emitCuratedSkills`), the storage layer SHALL stage three actor-isolated directories under `SPECOVO_HOME/skills/` (pruning legacy `skills/cli/` and legacy `skills/workflow/herdr/`):
1. `skills/workflow/`: All 7 packaged workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`) plus the 8 curated official `lark-cli` skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`, excluding `lark-apps` and HR/OKR skills).
2. `skills/subagent/`: Packaged `coding-harnesses` (`SKILL.md` + `references/{claude,codex,agy,pi}.md`) plus official `herdr` (`herdr --skill` -> `skills/subagent/herdr/SKILL.md`).
3. `skills/development/`: All 7 packaged engineering and verification skills (`live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`), containing zero `spec-*`, `feishu-control`, `herdr`, `coding-harnesses`, or `lark-*` skills.

- **Scenario: Staging populates `workflow/`, `subagent/`, and `development/` cleanly**
  - **WHEN** `emitCuratedSkills` runs on a host with `herdr` and `@larksuite/cli` installed
  - **THEN** `SPECOVO_HOME/skills/workflow/` contains the 7 workflow (`6 spec-*` + `feishu-control`) + 8 `lark-*` skills (without `herdr`), `SPECOVO_HOME/skills/subagent/` contains `herdr` + `coding-harnesses` (with all 4 `references/{claude,codex,agy,pi}.md`), and `SPECOVO_HOME/skills/development/` contains only the 7 external development/verification skills.

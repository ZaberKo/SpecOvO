# Delta: Native In-Repo `<repo>/spec/`, Unified `~/.specovo/durable/`, Flattened Worktrees, Configurable Idle Timeouts & 5-Skill `development/`

## Purpose & Scope

Owns SpecOvO's local filesystem data root (`SPECOVO_HOME`, defaulting to `~/.specovo/`), string-aware `.jsonc` parsing and atomic serialization, `typebox` + `node:assert` schema validation and JSON Schema generation, automatic `postinstall` skeleton bootstrap and interactive setup wizard, local `0600` `.env` secret persistence and `specovo login` OAuth credential management, decoupled platform/project binding files (`feishu.jsonc`, `projects/<project>/project.jsonc`), shared per-project `projects/<project>/MEMORY.md`, 100% schema-identical global and project `config.jsonc` (`workflow` + `development`, including configurable true-idle timeouts) validation and inheritance, portable per-workflow `WorkflowState` ledgers (zero hardcoded host worktree paths), unified `~/.specovo/durable/` for non-project sessions, flattened `projects/<project>/worktrees/<workflow-slug>/` and `projects/<project>/artifacts/<workflow-slug>/` paths, 3-namespace skill staging (`skills/{workflow,subagent,development}/` with 5 general `development` skills), global `lark-home/` profile initialization, and `specovo init` project registration. Excludes Feishu OpenAPI calls and Git/sandbox execution.

## Concepts & State

- **Decoupled `SPECOVO_HOME` File Responsibilities & Native In-Repo `<repo>/spec/`**:
  - `.env` (`0600`, local-only) & `auth.json` (`0600`, local-only, alongside `~/.pi/agent/auth.json` fallback): Unchanged local secret and OAuth storage, masked inside `bwrap`.
  - `feishu.jsonc`: Global Feishu Bot connection and governance metadata (`appId`, `appSecretEnvVar` defaulting to `"FEISHU_APP_SECRET"`, `domain?: "feishu" | "lark"`, `feishuDomain?: string`, `reposDir?: string` defaulting to `~/specovo-repos` outside `SPECOVO_HOME`, `globalAdmins: string[]`).
  - `durable/`: Unified non-project `@earendil-works/pi-durable` conversation persistence root (`durable/dm/<base64url(openId)>/` for `Global Admin` DM sessions and ephemeral `durable/unbound/<base64url(chatId:threadId)>/` cleaned up upon group `init`), replacing legacy `~/.specovo/state/`.
  - `config.jsonc` & `projects/<project>/config.jsonc`: **100% identical `ConfigSchema` (`schemas/config.schema.json`)**:
    - `workflow`: `{ orchestrator, subagent?, idleTimeoutMinutes?: number }` (where `idleTimeoutMinutes` defaults to `30`, `0` disables eviction, controlling true-idle memory eviction of `pi-durable` sessions).
    - `development`: `{ coder, reviewer?, herdrIdleTimeoutMinutes?: number }` (where `herdrIdleTimeoutMinutes` defaults to `15`, `0` disables eviction, controlling automatic stop of idle `Herdr` daemon/pane child processes).
  - `projects/<project>/project.jsonc`: Per-project repository and Feishu group binding (`name`, `repoPath`, `chatId`, `initialized`, synced `maintainers` & `members`, `cloudDocsRootToken?`, `dashboardCardId?`, `dashboardMessageId?`, `boardDocToken?`, `boardChatTabId?`).
  - `projects/<project>/MEMORY.md`: Shared per-project Markdown memory file read fresh on every turn and writable inside project `bwrap`.
  - `projects/<project>/state/<workflow-slug>.jsonc`: Portable per-workflow ledger (`WorkflowState` / `WorkflowStage`) storing `project`, `slug`, `title?`, `threadId`, `requesterId`, `requesterName?`, `stage`, optional `coder`/`reviewer` overrides, single-repo Git anchors (`branch?`, `codeBaseRef?`, `codeBaseSha?`, `codeTargetBranch?`, `codeCommitSha?`, `revertCodeCommitSha?`), review/card tokens (`progressCardMessageId?`, `approvalCardId?`, `approvalCardMessageId?`, `reviewDocToken?`, `planDocToken?`, `acceptanceDocToken?`, `revisionRound`, `riskTier?`, `flaggedDecisions`, `checkedDecisions`, `approvalState`), and timestamps — with **zero hardcoded `specWorktreePath` / `codeWorktreePath` host paths** (all worktree and artifact paths derive dynamically from `SPECOVO_HOME` at runtime for cross-server portability).
  - `projects/<project>/worktrees/<workflow-slug>/`: Flattened single Git worktree root (directly checked out from `project.repoPath`, containing `<worktree>/spec/` and project code together; zero nested `spec/` or `code/` subdirectories).
  - `projects/<project>/artifacts/<workflow-slug>/`: Surviving verification screenshot and proof artifact directory outside the Git worktree so `git status` inside `worktrees/<workflow-slug>/` stays clean.
  - `projects/<project>/durable/<base64url(threadId)>/`: Per-thread `pi-durable` conversation persistence files (mounted read-only inside project `bwrap` so agents can inspect their own session history without corrupting active JSONL writes).
  - `<repo>/spec/` (inside `project.repoPath`): The project's authoritative Spec-as-Source ledger (`OVERVIEW.md`, `CONSTITUTION.md`, `specs/<domain>/<capability>.md`, `changes/<workflow-slug>/`, `changes/archive/`) versioned natively alongside project code in the same Git repository (standalone `projects/<project>/spec/` is retired).
  - `skills/{workflow,subagent,development}/`: 3 actor-scoped skill directories (`workflow`: 7 packaged + 8 `lark-*`; `subagent`: `coding-harnesses` + `herdr`; `development`: 5 general coding/verification skills).

## MODIFIED Requirements

### Decoupled Platform Runtime Storage & Native In-Repo `spec/`
Replaces: ### Zero Target-Repository Pollution

The storage layer MUST keep all SpecOvO platform runtime state (`feishu.jsonc`, `config.jsonc`, `.env`, `auth.json`, `durable/`, `projects/<project>/{project.jsonc, config.jsonc, MEMORY.md, state/, worktrees/, artifacts/, durable/}`, `skills/`, `schemas/`, and `lark-home/`) strictly inside `SPECOVO_HOME` (isolated from `reposDir` / `project.repoPath`), MUST store non-project `pi-durable` conversations under `SPECOVO_HOME/durable/` (retiring `SPECOVO_HOME/state/`), and MUST NOT create standalone `projects/<project>/spec/` repositories or nested `worktrees/<slug>/{spec,code}` folders — instead resolving `<repo>/spec/` natively inside `project.repoPath` (and `<worktree>/spec/` inside flattened `projects/<project>/worktrees/<slug>/`) with surviving verification artifacts at `projects/<project>/artifacts/<slug>/`.

- **Scenario: Clean single-worktree project and global `durable/` layout**
  - **WHEN** SpecOvO initializes `SPECOVO_HOME` and registers project `demo-app` (`repoPath: "~/specovo-repos/demo-app"`)
  - **THEN** non-project sessions resolve under `SPECOVO_HOME/durable/`, `projects/demo-app/` contains `project.jsonc` and `MEMORY.md` with zero `projects/demo-app/spec/` folder, workflow worktrees resolve directly to `projects/demo-app/worktrees/<slug>/` with sibling `projects/demo-app/artifacts/<slug>/`, and zero SpecOvO runtime metadata files are written into `~/specovo-repos/demo-app/`.

### Decoupled Binding Files, Symmetric `workflow`/`development` `config.jsonc` & 3-Tier Default Inheritance

All runtime reads for `workflow` (`orchestrator`, `subagent`, `idleTimeoutMinutes`) and `development` (`coder`, `reviewer`, `herdrIdleTimeoutMinutes`) settings MUST resolve locally from on-disk `.jsonc` files with zero runtime dependency on Feishu API availability. `~/.specovo/config.jsonc` and `~/.specovo/projects/<project>/config.jsonc` MUST validate against the exact same `ConfigSchema` (`schemas/config.schema.json`), supporting independent configurable idle reclamation timeouts for `pi-durable` sessions (`workflow.idleTimeoutMinutes`, default `30`, integer `>= 0` where `0` disables eviction) and `Herdr` child processes (`development.herdrIdleTimeoutMinutes`, default `15`, integer `>= 0` where `0` disables eviction), with project-level values overriding global defaults. Effective role settings MUST merge field-by-field in strict precedence order:
1. `workflow.orchestrator`: `project.workflow.orchestrator` over `global.workflow.orchestrator`.
2. `workflow.subagent`: `project.workflow.subagent` over `global.workflow.subagent` over effective `workflow.orchestrator`.
3. `workflow.idleTimeoutMinutes`: `project.workflow.idleTimeoutMinutes ?? global.workflow.idleTimeoutMinutes ?? 30`.
4. `development.coder`: `workflowState.coder` (user Feishu thread override) over `project.development.coder` over `global.development.coder`.
5. `development.reviewer`: `workflowState.reviewer` over `project.development.reviewer` over `global.development.reviewer` over effective default `coder`.
6. `development.herdrIdleTimeoutMinutes`: `project.development.herdrIdleTimeoutMinutes ?? global.development.herdrIdleTimeoutMinutes ?? 15`.

`ProjectConfigSchema` MUST support optional `boardDocToken` and `boardChatTabId` alongside `dashboardCardId` / `dashboardMessageId` and `cloudDocsRootToken`. `WorkflowStateSchema` MUST NOT persist hardcoded host `specWorktreePath` or `codeWorktreePath` fields (gracefully stripping legacy worktree path keys on load so upgraded or migrated `~/.specovo/` homes self-heal cleanly).

- **Scenario: Project overrides `workflow.idleTimeoutMinutes` and `development.herdrIdleTimeoutMinutes` while `WorkflowState` remains host-path-free**
  - **WHEN** global `config.jsonc` uses default idle timeouts (`30` / `15`), `projects/api/config.jsonc` sets `{ "workflow": { "idleTimeoutMinutes": 60 }, "development": { "herdrIdleTimeoutMinutes": 10 } }`, and workflow `add-oauth` is persisted to `projects/api/state/add-oauth.jsonc`
  - **THEN** effective idle timeouts for `api` resolve to `60` minutes (`pi-durable`) and `10` minutes (`Herdr`), while `projects/api/state/add-oauth.jsonc` contains zero hardcoded host filesystem paths.

### 3-Namespace Skill Staging (`workflow`, `subagent`, `development`) & Official `herdr`/`lark-cli` Extraction

During skill staging (`emitCuratedSkills`), the storage layer SHALL stage three actor-isolated directories under `SPECOVO_HOME/skills/` (pruning obsolete skills including `create-verification-skill` and `maintain-verification-skill` from previously staged `SPECOVO_HOME/skills/development/`):
1. `skills/workflow/`: All **7** packaged workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`) plus the **8** curated official `lark-cli` skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`).
2. `skills/subagent/`: Packaged `coding-harnesses` (`SKILL.md` + `references/{claude,codex,agy,pi}.md`) plus official `herdr` (`herdr --skill` -> `skills/subagent/herdr/SKILL.md`).
3. `skills/development/`: Exactly **5** packaged general engineering and verification skills (`live-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, and `fix-root-causes-and-clean`), containing zero `create-verification-skill` / `maintain-verification-skill` (`verify-<app>`) generators and zero `spec-*`, `feishu-control`, `herdr`, `coding-harnesses`, or `lark-*` skills.

- **Scenario: Staging prunes retired `verify-<app>` generators and stages the 5 general development skills**
  - **WHEN** `emitCuratedSkills` runs on an existing `SPECOVO_HOME` that previously contained `skills/development/create-verification-skill` and `skills/development/maintain-verification-skill`
  - **THEN** both retired skill directories are removed cleanly and `SPECOVO_HOME/skills/development/` contains only `live-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, and `fix-root-causes-and-clean`.

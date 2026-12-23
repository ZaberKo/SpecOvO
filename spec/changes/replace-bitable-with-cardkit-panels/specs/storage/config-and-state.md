# Delta: Remove Bitable Tokens from `.jsonc` Schemas & Persist Pinned Dashboard Card IDs

## Concepts & State

- **Decoupled `SPECOVO_HOME` File Responsibilities (Bitable-Free)**:
  - `feishu.jsonc`: Global Feishu Bot connection and governance metadata (`appId`, `appSecretEnvVar`, `domain?: "feishu" | "lark"`, `feishuDomain?: string`, `reposDir?: string`, `globalAdmins: string[]`), with obsolete `globalConfigBaseToken` and `globalConfigTableId` fields removed.
  - `projects/<project-id>/project.jsonc`: Per-project repository and Feishu group binding (`id`, `name?`, `repoPath`, `baseBranch`, `chatId`, `initialized`, synced `maintainers` & `members`, `cloudDocsRootToken?`, and optional `dashboardCardId?` / `dashboardMessageId?` for the auto-maintained pinned **Project Changes Dashboard Card**), with obsolete `controlBaseToken`, `changesFlowTableId`, and `projectConfigTableId` fields removed.
  - `projects/<project-id>/state/<workflow-slug>.jsonc`: Tier-3 per-workflow ledger (`WorkflowState` / `WorkflowStage`) including optional per-workflow `coder` / `reviewer` partial overrides set via Feishu natural-language requests.
  - `state/dm/<base64url(openId)>/` and `state/unbound/<base64url(chatId:threadId)>/`: Persistent `pi-durable` JSONL sessions for Bot DM (1 per user) and unbound-group onboarding threads.
  - `skills/workflow/feishu-control/SKILL.md`: Bundled `Orchestrator`-only workflow skill (bringing bundled platform skills to 15 total: 7 workflow + 1 subagent `coding-harnesses` + 7 development; `Orchestrator` sees 15 skills = 7 workflow + 8 `lark-*`, while `Subagent` remains strictly 12 skills without `feishu-control`).

## MODIFIED Requirements

### Decoupled Binding Files, Symmetric `workflow`/`development` `config.jsonc` & 3-Tier Default Inheritance

All runtime reads for `workflow` (`orchestrator`, `subagent`) and `development` (`coder`, `reviewer`) settings MUST resolve locally from on-disk `.jsonc` files with zero runtime dependency on Feishu API availability. `~/.specovo/config.jsonc` and `~/.specovo/projects/<id>/config.jsonc` MUST validate against the exact same `ConfigSchema` (`schemas/config.schema.json`, where global `config.jsonc` requires baseline `workflow.orchestrator.{provider,model}` and `development.coder.harness`, while all fields in `projects/<id>/config.jsonc` are optional overrides). Effective settings MUST merge field-by-field in strict precedence order:
1. `workflow.orchestrator`: `project.workflow.orchestrator` over `global.workflow.orchestrator`.
2. `workflow.subagent`: `project.workflow.subagent` over `global.workflow.subagent` over effective `workflow.orchestrator`.
3. `development.coder`: `task.coder` (user Feishu thread override) over `project.development.coder` over `global.development.coder`.
4. `development.reviewer`: `task.reviewer` over `project.development.reviewer` over `global.development.reviewer` over effective default `coder` (`project.development.coder ?? global.development.coder`).

Machine-driven Feishu roster and pinned-dashboard card ID updates MUST write exclusively to `feishu.jsonc` and `projects/<id>/project.jsonc`, leaving user comments and formatting in `~/.specovo/config.jsonc` and `projects/<id>/config.jsonc` untouched. Obsolete Bitable token keys (`globalConfigBaseToken`, `globalConfigTableId`, `controlBaseToken`, `changesFlowTableId`, `projectConfigTableId`) SHALL be removed from `FeishuConfigSchema` and `ProjectBindingSchema` (and stripped cleanly during legacy file loading so upgrading existing `~/.specovo/` homes never fails).

- **Scenario: Existing `feishu.jsonc` with legacy Bitable tokens loads cleanly and drops obsolete keys on next write**
  - **WHEN** an upgraded host boots with a pre-existing `feishu.jsonc` containing `globalConfigBaseToken` and `globalConfigTableId`
  - **THEN** `SpecovoStore` loads the valid Bot credentials and `globalAdmins` cleanly without throwing a schema error and omits the obsolete Bitable token fields when persisting updates.

### 3-Namespace Skill Staging (`workflow`, `subagent`, `development`) & Official `herdr`/`lark-cli` Extraction

During skill staging (`emitCuratedSkills`), the storage layer SHALL stage three actor-isolated directories under `SPECOVO_HOME/skills/` (pruning legacy `skills/cli/` and legacy `skills/workflow/herdr/`):
1. `skills/workflow/`: All 7 packaged workflow skills (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`) plus the 8 curated official `lark-cli` skills (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`, excluding `lark-apps` and HR/OKR skills).
2. `skills/subagent/`: Packaged `coding-harnesses` (`SKILL.md` + `references/{claude,codex,agy,pi}.md`) plus official `herdr` (`herdr --skill` -> `skills/subagent/herdr/SKILL.md`).
3. `skills/development/`: All 7 packaged engineering and verification skills (`live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd`, and `fix-root-causes-and-clean`), containing zero `spec-*`, `feishu-control`, `herdr`, `coding-harnesses`, or `lark-*` skills.

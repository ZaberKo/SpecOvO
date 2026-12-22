# Proposal: Unify Global Feishu Bot, Decoupled Symmetric Configs & Skill-Driven Coding Harnesses

## Why

Requiring one separate Feishu App per project (`Mode B`), mixing auto-synced tokens/rosters into user config files, omitting independent `Subagent` model settings, and hardcoding CLI flags in `slots.ts` create high operational friction and brittle upgrades. Moving to a single global Feishu Bot routed by project group `chatId`, decoupling `feishu.jsonc` / `project.jsonc` / `.env` (`0600`) from 100% symmetric global and project `config.jsonc` (`workflow` + `development`), supporting `pi-ai` OAuth login (`specovo login`) and 4 coding harnesses (`claude`, `codex`, `agy`, `pi`) via a `Subagent`-only `coding-harnesses` skill, and honoring in-thread natural-language overrides makes setup and daily governance clean and resilient.

## Affected Capabilities

- `storage/config-and-state.md` (modified)
- `execution/worktree-and-sandbox.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `feishu/bot-and-thread-cards.md` (modified)
- `feishu/bitable-control-and-sync.md` (modified)

## Out of Scope

- Custom Google AI Ultra OAuth client registration inside SpecOvO (operators needing Gemini subscription login use `pi` CLI directly).
- Custom web dashboards, external database servers, or target-repository file pollution.
- Changes to Gate-1 / Gate-2 `TextStyle.folded` Cloud Doc rendering or 3-tier DM approval card anti-rubber-stamp UX (`feishu/review-docs-and-approvals.md`).

## Global Updates

### `spec/OVERVIEW.md`

- **1. Mission & Positioning**: Replace per-project dedicated Bot (`Mode B`) wording with **1 single global Feishu Bot** configured in `~/.specovo/feishu.jsonc` (with secrets in `~/.specovo/.env`) invited into dedicated per-project Feishu groups (`1 group chatId = 1 Target Repository`), supporting new-repository registration both from Feishu (`globalAdmins` `@Bot` in a new group) and locally via `specovo init`, and expanding external development harnesses to `claude`, `codex`, `agy`, and `pi`.
- **2. Glossary**:
  - **Feishu Bot**: The single global Feishu Open Platform bot account (`~/.specovo/feishu.jsonc` + `~/.specovo/.env` `FEISHU_APP_SECRET`) shared across all bound Feishu project groups, routing turns and isolating workspaces 1:1 by group `chatId`.
  - **`Orchestrator`**: Persistent `@earendil-works/pi-durable` primary conversation bound 1:1 to a Feishu `thread_id`, configured via `config.jsonc` `workflow.orchestrator` (exposing `14` skills: 6 `spec-*` + 8 `lark-*`), semantically honoring user natural-language `coder`/`reviewer` overrides and judging `spec-verify` rework progress without a `maxReworkRounds` config knob.
  - **`Subagent`**: Ephemeral blank-context generic `@earendil-works/pi-durable` child conversation configured via `config.jsonc` `workflow.subagent` (inheriting unset fields from `workflow.orchestrator`), exposing `12` skills (`spec-apply`, `spec-verify`, `herdr`, `coding-harnesses` with `references/{claude,codex,agy,pi}.md`, and 8 `lark-*` skills) to translate merged `development.{coder,reviewer}` JSON into interactive `Herdr` commands.
  - **`Coder` & `Reviewer` Slots**: Development roles configured via symmetric `config.jsonc` `development.{coder,reviewer}` (`{ harness: "claude" | "codex" | "agy" | "pi", model?, thinkingLevel?, permission?: "auto" | "ask" | "bypass", args?: string[] }`, overridden by user natural-language requests in Feishu threads) mounting `SPECOVO_HOME/skills/development/` (`7` engineering & verification skills) inside task-scoped `Herdr` + outer `bwrap`.

### `spec/CONSTITUTION.md`

- **1. Tech Stack & Dependency Allowlist**:
  - Expand supported local coding harnesses from `(`codex`, `claude`, `agy`)` to **`(`claude`, `codex`, `agy`, `pi`)`**, driven interactively in `Herdr` without hardcoded TypeScript CLI flag builders (`slots.ts` retired).
- **2. Architectural & Security Boundaries**:
  - **Decoupled Files & 100% Symmetric `config.jsonc` Truth**: Under `SPECOVO_HOME` (`~/.specovo/`): `~/.specovo/.env` (`0600` local-only secrets: `FEISHU_APP_SECRET` and optional API keys, auto-loaded with process `env` precedence, masked inside `bwrap`, never exposed to Feishu); `~/.specovo/feishu.jsonc` (single global Feishu Bot `appId`, `domain`, `feishuDomain`, `reposDir` managed workspace root for zero-path Feishu `@Bot bind`, `globalAdmins`, `globalConfigBaseToken`); `~/.specovo/lark-home/` (single global `0700` encrypted `lark-cli` Bot profile); `~/.specovo/projects/<id>/project.jsonc` (repo & group `chatId` binding, synced `maintainers`/`members`, and Cloud Docs/Base tokens); and 100% schema-identical `~/.specovo/config.jsonc` (global defaults) + `~/.specovo/projects/<id>/config.jsonc` (project overrides) containing `workflow.{orchestrator,subagent}` (full `pi-durable` settings + `specovo login` OAuth / `~/.pi/agent/auth.json` / `.env` auth) and `development.{coder,reviewer}` (overridden at highest priority by user natural-language requests in Feishu chat).
- **3. Conventions & Taste**:
  - **3-Namespace Actor-Scoped Skills (`skills/workflow/`, `skills/subagent/`, `skills/development/`)**: Rename `skills/cli/` to `skills/development/` (`7` skills for external harnesses), keep `6` `spec-*` + `8` `lark-*` skills in `skills/workflow/` (`Orchestrator` sees all `14`; `Subagent` sees `spec-apply`, `spec-verify`, and `8` `lark-*`), and stage `herdr` + `coding-harnesses` (`SKILL.md` + `references/{claude,codex,agy,pi}.md`, where `args` appends last and wins on conflict) in `skills/subagent/` exclusively for `Subagent` (`12` skills total; hidden from `Orchestrator`).

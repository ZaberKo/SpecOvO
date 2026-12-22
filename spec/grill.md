# Spec Grill: Global Feishu Bot, Decoupled Symmetric Configs & Skill-Driven Coding Agents

## Seed Intent

Redesign SpecOvO around a single global Feishu Bot connection, cleanly decoupled platform/project binding files vs. 100% symmetric global/project `config.jsonc` default model files, full `pi-durable` (`orchestrator` + `subagent`) model & OAuth login support, and skill-driven soft invocation for external coding agents (`claude`, `codex`, `agy`, `pi`) where in-thread natural-language user requests override `config.jsonc` defaults.

## Settled Decisions

- **[GLOBAL] Single Global Feishu Bot Account + Per-Project Feishu Group Routing (`OVERVIEW.md` & `CONSTITUTION.md` §2)**:
  - Retire `Mode B` (1 separate Feishu Open Platform Bot per project). Configure strictly **1 global Feishu Bot** (`appId`, `domain`, optional `feishuDomain`, `globalAdmins`, `globalConfigBaseToken`, and 1 shared encrypted `lark-home/` profile) in `~/.specovo/feishu.jsonc`.
  - Projects route and isolate 1:1 by **dedicated Feishu group (`chatId`)**: each project group still gets its own isolated `Orchestrator` thread sessions, `Spec Repo`, `bwrap` sandboxes, Cloud Docs tree, 2-sheet `Project Control Base`, and live group-role mapping (`owner_id` + `chat_managers` = `Maintainer`; others = `Member`).

- **[GLOBAL] Interactive Setup, `specovo login`, Local `0600` `.env` Secrets & Dual Project Onboarding (`OVERVIEW.md` & `CONSTITUTION.md` §1-§2)**:
  - Non-interactive `postinstall` silently initializes the `~/.specovo/` skeleton, `schemas/`, and `skills/`.
  - Interactive setup (invoked via install script / `pnpm setup` and auto-triggered as a fallback on first interactive `specovo start` when Bot settings are unconfigured) prompts for Feishu Bot and default model settings: non-secret Bot metadata writes to `~/.specovo/feishu.jsonc`, default model settings write to `~/.specovo/config.jsonc`, and raw secrets (`FEISHU_APP_SECRET`, optional LLM API keys) write exclusively to local `0600` `~/.specovo/.env` (auto-loaded at startup with process `env` precedence, 100% masked inside `bwrap`, and never synced or exposed to Feishu).
  - Add **`specovo login [provider]`** wrapping `@earendil-works/pi-ai` OAuth login (`openai-codex` / `openai` ChatGPT Plus/Pro, `anthropic` Claude Pro/Max, `github-copilot`, `kimi-coding`, `openrouter`, etc.) alongside `~/.pi/agent/auth.json` credential reuse (skipping custom `google-ai-ultra` OAuth client registration in SpecOvO since `pi` CLI manages its own login).
  - Support **both** ways to register a new project repository:
    1. **From Feishu**: Invite the global Bot into a new group and have a `globalAdmin` `@Bot` with the repository path / Git URL to create `projects/<id>/project.jsonc` and start onboarding.
    2. **From Host CLI**: Run `specovo init` locally on the server to register `projects/<id>/project.jsonc` (and optional `projects/<id>/config.jsonc`).
  - Explicitly remind operators in Prerequisites and `specovo doctor` hints to pre-authenticate chosen local coding CLIs (`claude`, `codex`, `agy`, `pi`) and pre-install target-project toolchains (`uv`, `cargo`, etc.) on the Linux host.

- **[GLOBAL] Fully Decoupled Binding Files vs. 100% Identical `config.jsonc` Schema (`OVERVIEW.md` & `CONSTITUTION.md` §2)**:
  - Separate platform/project bindings and machine-synced Feishu tokens/rosters from default model/agent configuration so automatic Feishu sync writes never touch or strip comments in `config.jsonc`:
    1. **`~/.specovo/.env`** (`0600`, local-only): `FEISHU_APP_SECRET` and optional API keys.
    2. **`~/.specovo/feishu.jsonc`**: Global Feishu Bot connection (`appId`, `domain`, `feishuDomain`), `globalAdmins`, and auto-written `globalConfigBaseToken` / table ID.
    3. **`~/.specovo/projects/<id>/project.jsonc`**: Per-project repository & group binding (`id`, `name`, `repoPath`, `baseBranch`, `chatId`, `initialized`) plus auto-synced `maintainers`, `members`, `controlBaseToken`, and `cloudDocsRootToken`.
    4. **`~/.specovo/config.jsonc` & `~/.specovo/projects/<id>/config.jsonc`**: Share **100% the exact same `ConfigSchema` (`schemas/config.schema.json`)** storing default fallback model/agent settings (`projects/<id>/config.jsonc` overrides `~/.specovo/config.jsonc` field-by-field):
       - **`pi`**: `{ orchestrator, subagent? }` (`subagent` inherits unset fields from `orchestrator`), supporting full `pi-durable` / `pi-ai` configuration (`provider`, `model`, `thinkingLevel`, `baseUrl`, `apiKeyEnvVar`, `maxTurns`, `stream`, `retry`, `compaction`).
       - **`coding`**: `{ coder, reviewer? }` (`reviewer` inherits unset fields from `coder` while always running in a fresh blank session), using generic semantic fields `{ agent: "claude" | "codex" | "agy" | "pi", model?: string, thinkingLevel?: ... }` with zero CLI `args` arrays and zero `maxReworkRounds` config field (`Orchestrator` judges `spec-verify` rework progress semantically and escalates when an uncovered Spec ambiguity surfaces or identical `Must Fix` defects repeat without progress).

- **[GLOBAL] Skill-Driven Soft Coding-Agent Invocation, Highest-Priority Feishu Natural-Language Override & 4-Role Bitable Mapping (`OVERVIEW.md` & `CONSTITUTION.md` §2-§3)**:
  - Retire `src/agents/slots.ts` hardcoded CLI flag builders and the `agents` preset dictionary. Document per-CLI interactive `Herdr` invocation syntax (`herdr agent start --kind <agent>` flags for model, thinking/effort level, `--add-dir` / `--skill`, and fresh blank Reviewer session enforcement) in **`skills/workflow/coding-agents/SKILL.md`** + **`references/{claude,codex,agy,pi}.md`**, read on demand by `Subagent` during `spec-apply` and `spec-verify`. Keep outer `bwrap` filesystem/secret isolation hard-enforced by the kernel.
  - **Precedence (`User Request > Project Default > Global Default`)**: `config.jsonc` stores only default fallback settings. Users may specify `coder` and/or `reviewer` (`agent`, `model`, `thinkingLevel`) directly in natural language in Feishu chat (parsed semantically by `Orchestrator` — zero regex heuristics — and persisted/reflected on the task's `state/<slug>.jsonc` & `Changes Flow Table`, or adjusted via `Changes Flow Table`), taking highest priority over `projects/<id>/config.jsonc` -> `~/.specovo/config.jsonc`.
  - **Feishu Bitable 4-Role Mapping**: Both `SpecOvO Global Config` Base and per-project `Project Config Table` map directly to the 4 fixed roles (`orchestrator`, `subagent`, `coder`, `reviewer` with `Provider / Agent`, `Model`, `Thinking Level`, and optional `Parameters`; empty cells in `Project Config Table` inherit global defaults), while `Changes Flow Table` exposes per-task `Coder` and `Reviewer` override columns.

## Open Frontier

*(None — all decisions converged.)*

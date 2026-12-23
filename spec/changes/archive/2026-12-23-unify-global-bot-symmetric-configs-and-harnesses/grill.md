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
       - **`workflow`**: `{ orchestrator, subagent? }` (`subagent` inherits unset fields from `orchestrator`), supporting full `pi-durable` / `pi-ai` configuration (`provider`, `model`, `thinkingLevel`, `baseUrl`, `apiKeyEnvVar`, `maxTurns`, `stream`, `retry`, `compaction`).
       - **`development`**: `{ coder, reviewer? }` (`reviewer` inherits unset fields from `coder` while always running in a fresh blank session), with fields `{ harness: "claude" | "codex" | "agy" | "pi", model?: string, thinkingLevel?: ..., permission?: "auto" | "ask" | "bypass", args?: string[] }` (zero `maxReworkRounds` config field; `Orchestrator` judges `spec-verify` rework progress semantically and escalates when an uncovered Spec ambiguity surfaces or identical `Must Fix` defects repeat without progress).

- **[GLOBAL] Skill-Driven Soft Harness Invocation (`coding-harnesses`), 3-Actor Skill Namespace Split & Highest-Priority Feishu Natural-Language Override (`OVERVIEW.md` & `CONSTITUTION.md` §2-§3)**:
  - Retire `src/agents/slots.ts` hardcoded CLI flag builders and the `agents` preset dictionary. TypeScript merges `global -> project (-> task)` defaults before injecting them (`Orchestrator` receives a concise summary; `Subagent` receives the merged effective JSON).
  - Rename `skills/cli/` -> **`skills/development/`** and enforce 3-actor skill visibility:
    - **`Orchestrator`** (`14` skills): 6 `spec-*` workflow skills + 8 curated `lark-*` skills (never sees `herdr`, `coding-harnesses`, or `skills/development/*`).
    - **`Subagent`** (`12` skills): `spec-apply`, `spec-verify`, extracted `herdr`, **`coding-harnesses`** (`skills/subagent/coding-harnesses/SKILL.md` + `references/{claude,codex,agy,pi}.md` translating `harness`/`model`/`thinkingLevel`/`permission` into interactive CLI flags, with `args` appended last and taking highest precedence on conflict), and 8 read-focused `lark-*` skills.
    - **External `Coder` / `Reviewer` Harnesses** (`7` skills): `skills/development/*` only (`live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`).
  - **Precedence (`User Request > Project Default > Global Default`)**: `config.jsonc` stores only default fallback settings. Users may specify `coder` and/or `reviewer` (`harness`, `model`, `thinkingLevel`) directly in natural language in Feishu chat (understood semantically by `Orchestrator` — zero regex heuristics — and reflected on the task's `state/<slug>.jsonc` & `Changes Flow Table`, or edited in `Changes Flow Table`), taking highest priority over `projects/<id>/config.jsonc` -> `~/.specovo/config.jsonc`.
  - **Symmetric 4-Row Feishu Bitable Layout**: Both `SpecOvO Global Config` Base (`~/.specovo/config.jsonc`) and per-project `Project Config Table` (`projects/<id>/config.jsonc`) use the exact same 4-row role schema (`orchestrator`, `subagent`, `coder`, `reviewer` with columns `Role`, `Provider / Harness`, `Model`, `Thinking Level`, `Permission`, `Extra (Args / Options)`; blank cells in `Project Config Table` inherit global defaults). `Changes Flow Table` retains compact `Coder` and `Reviewer` columns (blank by default, automatically displaying user natural-language overrides such as `claude / claude-opus-4-6` and supporting bidirectional Maintainer edits).

## Open Frontier

*(None — all decisions converged.)*

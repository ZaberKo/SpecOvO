# SpecOvO

**SpecOvO** is a Linux-hosted, Feishu/Lark-native **Spec-as-Source** software factory. One global Feishu Bot connects outbound via WebSocket (`WSClient`) and pairs each project group (`chatId`) 1:1 with a Git repository whose `spec/` lives natively alongside its code. Teams collaborate in Feishu threads through the 5-step **`Grill -> Plan -> Apply -> Verify -> Sync`** workflow, while `Orchestrator` and persistent `Subagent` sessions drive local coding agents (**`claude`**, **`codex`**, **`agy`**, **`pi`**) via **`Herdr`** inside isolated worktrees.

## Architecture

![SpecOvO Architecture](docs/assets/architecture.svg)

- **Spec-as-Source workflow with human checkpoints**: `Orchestrator` drives every change through `Grill -> Plan -> Apply -> Verify -> Sync` with structured TextFold **Plan Review** and **Acceptance** cards in-thread (1-click `[ Approve ]` or natural thread feedback), keeping `<repo>/spec/` as the living source of truth alongside your code.
- **Orchestrator, Subagents & Herdr coding harnesses**: Each Feishu thread runs a durable `Orchestrator` that manages specs, approvals, and merges, delegating implementation (`Coder`) and fresh blind verification (`Reviewer`) through `Subagent`s to local `claude` / `codex` / `agy` / `pi` sessions inside `herdr --session specovo` (`herdr session attach specovo` for live host monitoring).
- **Single global Bot & lightweight per-project isolation**: One outbound `WSClient` Bot serves all project groups (`Global Admin` DM, Group `Maintainer` init/config, equal developer authority for all bound-group members), keeping runtime state under `~/.specovo/` and per-project `bwrap` sandboxes completely outside target repositories.

> For deep dives into storage layout, `bwrap` isolation, 3-role RBAC, CardKit 2.0 surfaces, and operations, see [docs/architecture.md](docs/architecture.md).

---

## Prerequisites (Linux Host)

| Category | Requirement |
| --- | --- |
| **System & Runtime** | Linux with unprivileged user namespaces, **pnpm `>= 12`** (automatically manages **Node.js `>= 26.0.0`** LTS via `engines.runtime`; or Node.js 26 LTS on `PATH`), **`Git >= 2.30`** (required for automatic startup `git worktree repair` self-healing across server migrations) |
| **Sandbox & Terminal** | **`bubblewrap` (`bwrap`)** (`/usr/bin/bwrap`), **`herdr`** (`curl -fsSL https://releases.herdr.dev/app/install.sh \| sh`, on `PATH`), **`@larksuite/cli`** (installed automatically via `pnpm install`) |
| **Coding Harnesses (Pre-Login Required)** | Install and **sign in ahead of time** to at least one supported harness on `PATH`: **`claude`** (`claude login`), **`codex`** (`codex login`), **`agy`** (`agy` account sign-in), or **`pi`** (`pi` -> `/login`) |
| **Target Project Toolchains** | Pre-install build, runtime, and test tools required by your target repositories (e.g., `uv` / Python, `cargo` / Rust, Go, JDK, Playwright browsers for Web/UI live verification) on the host—`bwrap` mounts host `/` read-only so `Coder` and `Reviewer` run host toolchains directly |

---

## Quick Start

### 1. Install, Build & Run Interactive Global Setup

`pnpm install` runs a silent non-TTY `postinstall` to scaffold `~/.specovo/` (`0700`) and provisions Node.js 26 LTS via `engines.runtime`. Then run `pnpm setup` to configure the global Feishu Bot and default models interactively:

```bash
git clone <your-specovo-repo-url> SpecOvO
cd SpecOvO
pnpm install && pnpm build
pnpm setup               # writes feishu.jsonc, config.jsonc, and 0600 ~/.specovo/.env
# Optional: expose `specovo` globally on PATH via `pnpm link --global` (otherwise run `pnpm specovo <cmd>`)
```

- Raw secrets (`FEISHU_APP_SECRET` and optional LLM API keys) are stored **only** in `0600` `~/.specovo/.env` (auto-loaded at startup without overriding explicit `process.env`, masked inside `bwrap`, and never synced to Feishu).
- Full Feishu Open Platform scopes (including optional `chat_tab` permission) & Long Connection event setup: [docs/feishu-setup.md](docs/feishu-setup.md).

### 2. Optional: Standalone Provider Login (`pnpm specovo login`)

`pnpm setup` already detects existing credentials (including `~/.pi/agent/auth.json`) and can launch OAuth sign-in inline. Use `pnpm specovo login` later to add, switch, or sign out of `@earendil-works/pi-ai` OAuth providers:

```bash
pnpm specovo login --list
pnpm specovo login anthropic   # saves OAuth tokens to 0600 ~/.specovo/auth.json (also reads ~/.pi/agent/auth.json)
```

> Note: SpecOvO intentionally does not bundle a custom Google AI Ultra OAuth client. Use `GEMINI_API_KEY` in `~/.specovo/.env` for `workflow` models, or select the `pi` harness for Gemini subscription coding.

### 3. Tune Defaults (`~/.specovo/config.jsonc`)

Global `~/.specovo/config.jsonc` and per-project `~/.specovo/projects/<project>/config.jsonc` use the exact same schema (`subagent` inherits unset fields from `orchestrator`; `reviewer` inherits unset fields from `coder` and always runs in a fresh blank session):

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  "workflow": {
    "orchestrator": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-6",
      "thinkingLevel": "medium"
    },
    "subagent": {
      "model": "claude-haiku-4-5",
      "thinkingLevel": "low"
    },
    "idleTimeoutMinutes": 30        // true-idle pi-durable session eviction (0 disables)
  },
  "development": {
    "coder": {
      "harness": "claude",          // "claude" | "codex" | "agy" | "pi"
      "permission": "auto",         // "auto" | "ask" | "bypass"
      "args": []                    // appended last; wins on flag conflicts
    },
    "reviewer": {
      "harness": "codex"
    },
    "herdrIdleTimeoutMinutes": 15   // idle Herdr workspace/session reclamation (0 disables)
  }
}
```

In any Feishu thread, users can override defaults in plain natural language (for example, *"Use `pi` with `openai-codex/gpt-5` high for coding and `codex` for review"*). Full details: [docs/models-and-agents.md](docs/models-and-agents.md).

### 4. Verify & Start the Daemon

```bash
pnpm specovo doctor   # offline readiness check (Git >= 2.30, bwrap, herdr, models, harnesses; never prints secrets)
pnpm specovo start    # auto-runs `specovo setup` if unconfigured; prints a 15-min `/claim <token>` if `globalAdmins` is empty
```

### 5. Register a Project Repository (Two Ways)

- **From Feishu/Lark in natural language (Group `Maintainer`, zero server paths)**: Create a dedicated group, invite the global Bot, and have the **Group Owner or a Group Admin** mention `@<bot-name>` naturally with a project name or remote Git URL (created/cloned strictly inside the host's configured `reposDir`, default `~/specovo-repos`):
  ```text
  @<bot-name> Bind this group to a new project called my-app
  # or clone an existing repo:
  @<bot-name> Connect this group to https://github.com/org/my-app.git
  ```
- **From the Linux CLI (for custom host paths outside `reposDir`)**:
  ```bash
  pnpm specovo init --project my-app --repo /srv/repos/my-app --chat-id oc_xxxxxxxx --with-config
  ```

Once bound, **all group members** collaborate freely as equal trusted developers in `@<bot-name>` sub-threads. When onboarding an uninitialized existing codebase or making broad cross-cutting changes where `<repo>/spec/OVERVIEW.md` or `<repo>/spec/CONSTITUTION.md` is not initialized yet, `Orchestrator` guides `spec-bootstrap` (existing codebase) or `spec-grill` (empty greenfield repo) inside the workflow's single worktree without hijacking narrow targeted fixes or small chores into full-repo bootstrapping.

---

## Service CLI

| Command | Purpose |
| --- | --- |
| `specovo setup` | Interactive global wizard configuring `feishu.jsonc`, `config.jsonc`, and `0600` `~/.specovo/.env` |
| `specovo login [provider]` | `@earendil-works/pi-ai` OAuth login (`--list`, `--logout`) saving `0600` `~/.specovo/auth.json` |
| `specovo init` | Register or update `projects/<project>/project.jsonc` (and optional `projects/<project>/config.jsonc` overrides) |
| `specovo doctor` | Validate Node.js 26 LTS, **`Git >= 2.30`**, `bwrap`, `herdr`, `lark-cli`, `.env`/`auth.json` permissions, models, harnesses, and `<repo>/spec/` health |
| `specovo start` | Start the daemon, run startup `git worktree repair` on existing worktrees, and handle `SIGINT`/`SIGTERM` gracefully |
| `specovo status` | Offline snapshot of daemon state, global Bot, bound projects, effective roles, and active workflows |

## Docs

- [Feishu / Lark Setup Guide](docs/feishu-setup.md) — Single global Bot scopes (including optional `chat_tab`), 3-role governance, Long Connection events, in-group initialization, and Linear-grade CardKit 2.0 + `chat_tab` Board Doc setup.
- [Models & Coding Harnesses Guide](docs/models-and-agents.md) — `workflow.{orchestrator,subagent,idleTimeoutMinutes}`, `specovo login`, `development.{coder,reviewer,herdrIdleTimeoutMinutes}`, symmetric `subagent_spawn` / `send_message` / `subagent_status` mailbox tools, 3-actor skill visibility (`15` / `10` / `6`), and natural-language overrides.
- [Architecture, Sandbox & Operations Guide](docs/architecture.md) — In-repo `<repo>/spec/` layout, flattened worktrees, `herdr --session specovo` (`herdr session attach specovo`), 5-verb `Grill -> Plan -> Apply -> Verify -> Sync` flow, lightweight per-project `bwrap` isolation, hierarchical nested `StreamingReplyCard` with `[ Stop ]`, server migration, `systemd`, and troubleshooting.

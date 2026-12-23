# SpecOvO

**SpecOvO** is a Linux-hosted, Feishu/Lark-native **Spec-as-Source** software factory. One global Feishu Bot connects outbound via WebSocket (`WSClient`) and routes each dedicated Feishu project group (`chatId`) 1:1 to an isolated Target Repository: Members submit requests by mentioning the bot (`@<bot-name>`), `pi-durable` `Orchestrator` and `Subagent` sessions drive local coding harnesses (**`claude`**, **`codex`**, **`agy`**, **`pi`**) inside `Herdr` + `bwrap` sandboxes, and Maintainers approve **Specs (Gate 1)** and **verified live outcomes (Gate 2)** without reviewing raw code diffs.

## Architecture

![SpecOvO Architecture](docs/assets/architecture.svg)

- **Single global Bot, per-group isolation**: Configure one Feishu Bot in `~/.specovo/feishu.jsonc` (with secrets isolated in `0600` `~/.specovo/.env`); invite it to one group per repository.
- **100% symmetric configuration + chat overrides**: `~/.specovo/config.jsonc` (global defaults) and `~/.specovo/projects/<project>/config.jsonc` (project overrides) share the exact same `workflow` (`orchestrator`, `subagent`) + `development` (`coder`, `reviewer`) schema, while natural-language requests in Feishu chat override defaults per workflow.
- **Zero Target Repo pollution**: All `spec/` history, shared `MEMORY.md`, `.jsonc` state, dual worktrees, and verification proofs stay strictly under `~/.specovo/projects/<project>/`.

---

## Prerequisites (Linux Host)

| Category | Requirement |
| --- | --- |
| **System & Runtime** | Linux with unprivileged user namespaces, **pnpm `>= 12`** (automatically manages **Node.js `>= 26.0.0`** via `engines.runtime`; or Node.js `>= 26.0.0` on `PATH`), **git `>= 2.25`** |
| **Sandbox & Terminal** | **`bubblewrap` (`bwrap`)** (`/usr/bin/bwrap`), **`herdr`** (`curl -fsSL https://releases.herdr.dev/app/install.sh \| sh`, on `PATH`), **`@larksuite/cli`** (installed automatically via `pnpm install`) |
| **Coding Harnesses (Pre-Login Required)** | Install and **sign in ahead of time** to at least one supported harness on `PATH`: **`claude`** (`claude login`), **`codex`** (`codex login`), **`agy`** (`agy` account sign-in), or **`pi`** (`pi` -> `/login`) |
| **Target Project Toolchains** | Pre-install the build, runtime, and test tools required by your target repositories (e.g., `uv` / Python, `cargo` / Rust, Go, JDK, Playwright browsers) on the host—`bwrap` mounts host `/` read-only so `Coder` and `Reviewer` run host toolchains directly |

---

## Quick Start

### 1. Install, Build & Run Interactive Global Setup

`pnpm install` runs a silent non-TTY `postinstall` to scaffold `~/.specovo/` (`0700`) and provisions the pinned Node.js 26 runtime via `engines.runtime`. Then run `pnpm setup` to configure the global Feishu Bot and default models interactively:

```bash
git clone <your-specovo-repo-url> SpecOvO
cd SpecOvO
pnpm install && pnpm build
pnpm setup               # writes feishu.jsonc, config.jsonc, and 0600 ~/.specovo/.env
# Optional: expose `specovo` globally on PATH via `pnpm link --global` (otherwise run `pnpm specovo <cmd>`)
```

- Raw secrets (`FEISHU_APP_SECRET` and optional LLM API keys) are stored **only** in `0600` `~/.specovo/.env` (auto-loaded at startup without overriding explicit `process.env`, masked inside `bwrap`, and never synced to Feishu).
- Full Feishu Open Platform scopes & Long Connection event setup: [docs/feishu-setup.md](docs/feishu-setup.md).

### 2. Optional: Standalone Provider Login (`pnpm specovo login`)

`pnpm setup` already detects existing credentials (including `~/.pi/agent/auth.json`) and can launch OAuth sign-in inline for your chosen provider. Use `pnpm specovo login` whenever you want to add, switch, or sign out of `@earendil-works/pi-ai` OAuth providers later (e.g., for `workflow.subagent` or per-project overrides):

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
    }
  },
  "development": {
    "coder": {
      "harness": "claude",       // "claude" | "codex" | "agy" | "pi"
      "permission": "auto",      // "auto" | "ask" | "bypass"
      "args": []                 // appended last; wins on flag conflicts
    },
    "reviewer": {
      "harness": "codex"
    }
  }
}
```

In any Feishu thread, users can override defaults in plain natural language (for example, *"Use `pi` with `openai-codex/gpt-5` high for coding and `codex` for review"*). Full details: [docs/models-and-agents.md](docs/models-and-agents.md).

### 4. Verify & Start the Daemon

```bash
pnpm specovo doctor   # offline readiness check (orchestrator + subagent + harnesses; never prints secrets)
pnpm specovo start    # auto-runs `specovo setup` if unconfigured; prints a 15-min `/claim <token>` if `globalAdmins` is empty
```

### 5. Register a Project Repository (Two Ways)

- **From Feishu/Lark in natural language (zero server paths or rigid commands required)**: Create a dedicated group, invite the global Bot, and have a **Global Admin** (`feishu.jsonc` `globalAdmins`) mention `@<bot-name>` naturally with a project name or remote Git URL (created/cloned strictly inside the host's configured `reposDir`, default `~/specovo-repos`):
  ```text
  @<bot-name> Bind this group to a new project called my-app
  # or clone an existing repo:
  @<bot-name> Connect this group to https://github.com/org/my-app.git
  ```
- **From the Linux CLI (for custom host paths outside `reposDir`)**:
  ```bash
  pnpm specovo init --project my-app --repo /srv/repos/my-app --chat-id oc_xxxxxxxx --with-config
  ```

Once registered, a Project **Maintainer** (Feishu Group Owner or Group Admin) mentions `@<bot-name>` in the group to complete first-time Spec initialization (`spec-grill` for an empty repo, or `spec-bootstrap` for an existing codebase).

---

## Service CLI

| Command | Purpose |
| --- | --- |
| `specovo setup` | Interactive global wizard configuring `feishu.jsonc`, `config.jsonc`, and `0600` `~/.specovo/.env` |
| `specovo login [provider]` | `@earendil-works/pi-ai` OAuth login (`--list`, `--logout`) saving `0600` `~/.specovo/auth.json` |
| `specovo init` | Register or update `projects/<project>/project.jsonc` (and optional `projects/<project>/config.jsonc` overrides) |
| `specovo doctor` | Validate Node.js, `git`, `bwrap`, `herdr`, `lark-cli`, `.env`/`auth.json` permissions, models, and harnesses |
| `specovo start` | Start the SpecOvO service daemon (`SIGINT`/`SIGTERM` graceful shutdown & session recovery) |
| `specovo status` | Offline snapshot of daemon state, global Bot, bound projects, effective roles, and active tasks |

## Docs

- [Feishu / Lark Setup Guide](docs/feishu-setup.md) — Single global Bot scopes, Long Connection events, in-chat `@<bot-name>` repo registration, and native CardKit 2.0 Config & Dashboard panels.
- [Models & Coding Harnesses Guide](docs/models-and-agents.md) — `workflow.{orchestrator,subagent}`, `specovo login`, `development.{coder,reviewer}` (`claude`/`codex`/`agy`/`pi`), 3-actor skill scoping, and natural-language overrides.
- [Architecture, Sandbox & Operations Guide](docs/architecture.md) — Decoupled `~/.specovo/` layout, dual worktrees, `bwrap` mount matrix, `systemd`, and troubleshooting.

# SpecOvO

**SpecOvO** is a Linux-hosted, Feishu/Lark-native **Spec-as-Source** software factory. Each target repository binds 1:1 to a dedicated Feishu group and Bot (`Mode B`): Members submit requests via `@Bot`, `pi-durable` agents orchestrate local coding CLIs (`claude`, `codex`, `agy`) inside isolated `Herdr` + `bwrap` sandboxes, and Maintainers approve **Specs (Gate 1)** and **verified live outcomes (Gate 2)** without reviewing raw code diffs.

## Architecture

![SpecOvO Architecture](docs/assets/architecture.svg)

- **Zero Target Repo pollution**: All `spec/` history, `.jsonc` state, worktrees, and verification proofs stay under `~/.specovo/projects/<id>/`.
- **Two human gates**: **Gate 1** locks the Spec before coding begins; **Gate 2** verifies fresh-session proof before semantic `spec-sync` and paired Git merge.
- **No public webhook server**: Connects outbound via Feishu `WSClient` long connections; local `.jsonc` syncs bidirectionally with Feishu Bitable.

---

## Prerequisites (Linux Host)

| Category | Requirement |
| --- | --- |
| **System & Runtime** | Linux with unprivileged user namespaces, **Node.js `>= 26.0.0`**, **pnpm `>= 9`**, **git `>= 2.25`** |
| **Sandbox & Terminal** | **`bubblewrap` (`bwrap`)** (`/usr/bin/bwrap`), **`herdr`** ([herdr.dev](https://herdr.dev/), on `PATH`), **`@larksuite/cli`** (installed automatically via `pnpm install`) |
| **Coding Agent CLI(s)** | At least one of **`claude`**, **`codex`**, or **`agy`** installed on `PATH` and authenticated |
| **Target Project Toolchains** | Pre-install the build, runtime, and test tools required by your target repositories (e.g., `uv` / Python, `cargo` / Rust, Go, JDK, Playwright browsers) on the host—`bwrap` mounts host `/` read-only so `Coder` and `Reviewer` use host toolchains directly |

---

## Quick Start

### 1. Install & Build

```bash
git clone <your-specovo-repo-url> SpecOvO
cd SpecOvO
pnpm install && pnpm build
npm link   # optional: exposes `specovo` on PATH (otherwise use `node dist/cli/bin.js`)
```

### 2. Initialize `~/.specovo` & Scaffold a Project

```bash
specovo init \
  --project my-app \
  --repo /srv/repos/my-app \
  --base-branch main \
  --domain feishu   # or `lark` for larksuite.com
```

### 3. Configure `pi-durable` Model & Coding Agents (`~/.specovo/config.jsonc`)

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  "globalAdmins": ["ou_your_admin_open_id"],
  "orchestrator": {
    "provider": "anthropic",          // 43 built-in providers + custom baseUrl endpoints
    "model": "claude-sonnet-4-6",
    "apiKeyEnvVar": "ANTHROPIC_API_KEY",
    "thinkingLevel": "medium",
    "maxReworkRounds": 3
    // "baseUrl": "https://your-proxy-or-openai-compatible-host/v1"
  },
  "agents": {
    "cc": { "cli": "claude", "model": "claude-sonnet-4-6", "args": [] },
    "codex": { "cli": "codex", "args": [] }
  }
}
```

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```

- Supports **43 built-in `@earendil-works/pi-ai` providers** (`anthropic`, `openai`, `google`, `deepseek`, `openrouter`, `moonshotai-cn`, `minimax-cn`, `kimi-coding`, `qwen-token-plan-cn`, `zai`, etc.), **custom `baseUrl` proxies / Ollama / vLLM**, and host **`~/.pi/agent/auth.json`** OAuth/API credentials.
- Full model, `baseUrl`, `thinkingLevel`, `parameters`, and `claude`/`codex`/`agy` slot options: [docs/models-and-agents.md](docs/models-and-agents.md).

### 4. Bind Feishu / Lark Bot (`~/.specovo/projects/my-app/project.jsonc`)

1. Create a Feishu/Lark **Self-Build App** with **Bot** enabled, set Events & Callbacks to **Long Connection (WebSocket)**, and grant IM / Docs / Drive / Bitable scopes ([full checklist](docs/feishu-setup.md)).
2. Invite the Bot to a dedicated project group (Group Owner + Admins = `Maintainer`s; others = `Member`s).
3. Set `appId` (`cli_...`) and `chatId` (`oc_...`) in `~/.specovo/projects/my-app/project.jsonc`, then export the Bot secret:

```bash
export SPECOVO_FEISHU_APP_SECRET_MY_APP="your_feishu_app_secret"
```

### 5. Verify & Start

```bash
specovo doctor   # offline readiness check (never prints secrets)
specovo start    # start background daemon (WSClients + Bitable sync + session recovery)
```

In the Feishu project group, have a **Maintainer** `@Bot` once to run first-time onboarding (`spec-grill` for an empty repo, or `spec-bootstrap` for an existing repo). Once approved, Cloud Docs and the 2-sheet `Project Control Base` are provisioned automatically and Members can `@Bot` normally.

---

## Service CLI

All Spec workflows happen in Feishu via `@Bot`; the host `specovo` binary only manages the local Linux daemon:

| Command | Purpose |
| --- | --- |
| `specovo init` | Bootstrap `~/.specovo` (`config.jsonc`, `schemas/`, `skills/`) and optional `--project <id>` template |
| `specovo doctor` | Validate host binaries, `bwrap`, `herdr`, `lark-cli`, configs, Orchestrator model, and coding CLIs |
| `specovo start` | Run the SpecOvO service daemon (`SIGINT`/`SIGTERM` graceful shutdown) |
| `specovo status` | Show offline daemon PID/state, bound projects, and active tasks |

## Docs

- [Feishu / Lark Setup Guide](docs/feishu-setup.md) — Events, API permission scopes, group roles, Cloud Docs/Bitable auto-provisioning, and Lark / custom domains.
- [Models & Local Coding Agents Guide](docs/models-and-agents.md) — `pi-durable` providers, auth (`apiKeyEnvVar` / env / `~/.pi/agent/auth.json`), `baseUrl`, `thinkingLevel`, and `claude`/`codex`/`agy` presets.
- [Architecture, Sandbox & Operations Guide](docs/architecture.md) — `~/.specovo` layout, dual worktrees, `bwrap` mount matrix, Gate-1/2 flow, `systemd`, and troubleshooting.

# SpecOvO

**SpecOvO** is a Linux-hosted, Feishu/Lark-native **Spec-as-Source** software factory for managing software delivery across multiple Git repositories.

Each target repository binds 1:1 to a dedicated Feishu project group and dedicated Feishu Bot (`Mode B`):

- **Project Members** request features and report bugs by `@Bot` in the project group.
- **Internal Agents (`@earendil-works/pi-durable`)** run the 6-skill Spec-as-Source workflow (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`), drive interactive local coding CLIs (`claude`, `codex`, `agy`) inside isolated `Herdr` + `bubblewrap` (`bwrap`) sandboxes, and verify changes in a fresh blank Reviewer session.
- **Project Maintainers** (Feishu Group Owner + Group Admins) govern exclusively through **Specifications, product taste, and black-box verification proof** via Feishu Cloud Docs, DM approval cards, and Bitable control boards—without reviewing raw code diffs or polluting the target repository.

---

## Core Concepts & Architecture

```
+-------------------------------------------------------------------------+
|                           Feishu / Lark Tenant                          |
|  Project Group (@Bot threads, streaming replies, single progress card)  |
|  Cloud Docs (1:1 spec/ mirror + Gate-1/2 folded review docs + comments) |
|  DM Approval Cards (3-tier risk checklist) + Bitable Control Bases      |
+------------------------------------+------------------------------------+
                                     | WebSocket Long Connection (WSClient)
                                     | (No public IP / Webhook URL required)
+------------------------------------v------------------------------------+
|                    SpecOvO Linux Service (`specovo start`)              |
|  - Multi-project Gateway & live Feishu group role sync (Maintainer/Mem) |
|  - Deterministic 3-tier `.jsonc` <-> Feishu Bitable bidirectional sync  |
|  - Persistent per-thread `pi-durable` Orchestrator + generic Subagent   |
|  - Dual Git worktree manager & serialized Spec-first merge / revert     |
+------------------+-----------------------------------+------------------+
                   |                                   |
                   v                                   v
   +-------------------------------+   +----------------------------------+
   |   ~/.specovo (SPECOVO_HOME)   |   |  Outer Linux `bwrap` Sandbox     |
   |  - config.jsonc (Tier 1)      |   |  - Stage ceilings:               |
   |  - projects/<id>/project.jsonc|   |    read_only / pre_gate_1 /      |
   |  - projects/<id>/spec/ (Git)  |   |    post_gate_1 / post_gate_2_sync|
   |  - projects/<id>/worktrees/   |   |  - Task-scoped `herdr server`    |
   |  - projects/<id>/durable/     |   |    -> interactive Coder pane     |
   |  - projects/<id>/lark-home/   |   |    -> fresh blank Reviewer pane  |
   +-------------------------------+   |    (`claude` / `codex` / `agy`)  |
                                       +----------------------------------+
                                                       | (read-only main checkout;
                                                       |  writes isolated to worktree)
                                                       v
                                       +----------------------------------+
                                       |     Target Code Repository       |
                                       |  (100% free of SpecOvO metadata) |
                                       +----------------------------------+
```

**Key properties:**
- **Zero Target Repo pollution**: Specifications, task ledgers, worktrees, and verification artifacts live under `~/.specovo/projects/<project-id>/`.
- **Two Maintainer-verified gates**:
  1. **Gate 1 (Spec Approval)**: Locks `changes/<slug>/` before any application code worktree is created.
  2. **Gate 2 (Outcome Acceptance)**: Approves verified behavior + proof artifacts before semantic `spec-sync` and paired Git merge into `baseBranch`.
- **Two-layer permission & sandbox safety**: Feishu Base permissions + backend TypeScript operator verification + kernel-enforced Linux `bwrap` mount isolation.

---

## Prerequisites (Linux Host)

SpecOvO runs as a Linux host daemon under a dedicated non-root user.

| Dependency | Requirement | Notes |
| --- | --- | --- |
| **OS** | Linux with unprivileged user namespaces | Required for `bubblewrap` (`bwrap`). |
| **Node.js** | `>= 26.0.0` | Recommended via `fnm` or `nvm`. (`--allow-node24` is available as a dev fallback.) |
| **pnpm** | `>= 9` | Used to install dependencies and build TypeScript. |
| **git** | `>= 2.25` | Used for dual `Spec` / `Code` worktrees and paired merges. |
| **bubblewrap (`bwrap`)** | Installed at `/usr/bin/bwrap` | `sudo apt install bubblewrap` (Debian/Ubuntu) or `sudo dnf install bubblewrap`. |
| **Herdr (`herdr`)** | Installed on `PATH` (e.g., `~/.local/bin/herdr`) | Headless terminal multiplexer driving interactive coding CLIs. See [herdr.dev](https://herdr.dev/). |
| **Local Coding CLI(s)** | At least one of `claude`, `codex`, or `agy` | Installed on `PATH` and signed in for the service user. |
| **`@larksuite/cli`** | Installed automatically via `pnpm install` | Used inside `bwrap` with per-project isolated `lark-home/` profiles. |

---

## Quick Start Setup

### 1. Clone, Install, and Build

```bash
git clone <your-specovo-repo-url> SpecOvO
cd SpecOvO
pnpm install
pnpm build
```

You can run the CLI via `node dist/cli/bin.js <command>` or link `specovo` onto your `PATH`:

```bash
npm link   # exposes `specovo` globally on PATH
specovo --version
```

### 2. Initialize `SPECOVO_HOME` and Scaffold Your First Project

Run the non-blocking `specovo init` command to create `~/.specovo` (`config.jsonc`, JSON Schemas, bundled skills) and scaffold your first project binding:

```bash
specovo init \
  --project my-app \
  --repo /srv/repos/my-app \
  --base-branch main \
  --domain feishu
```

> Use `--domain lark` if your workspace uses international Lark (`larksuite.com`). Pass `--home /custom/path` or set `SPECOVO_HOME` to store state outside `~/.specovo`.

### 3. Configure the `pi-durable` Orchestrator Model & API Key

Edit `~/.specovo/config.jsonc`. The `orchestrator` block controls the LLM powering the Feishu `Orchestrator` and `Subagent` conversations via `@earendil-works/pi-durable` + `@earendil-works/pi-ai`:

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  // Feishu open_ids allowed to edit the global "SpecOvO Global Config" Bitable
  "globalAdmins": ["ou_your_admin_open_id"],
  "orchestrator": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "apiKeyEnvVar": "ANTHROPIC_API_KEY",
    "thinkingLevel": "medium",
    "maxReworkRounds": 3
  },
  "agents": {
    "cc": {
      "cli": "claude",
      "model": "claude-sonnet-4-6",
      "args": [],
      "description": "Claude Code default preset"
    },
    "codex": {
      "cli": "codex",
      "args": [],
      "description": "OpenAI Codex CLI preset"
    }
  }
}
```

Export the Orchestrator API key in your service environment (never write raw keys into `.jsonc` files):

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```

- Supports **43 built-in providers** (`anthropic`, `openai`, `google`, `deepseek`, `openrouter`, `moonshotai-cn`, `minimax-cn`, `kimi-coding`, `qwen-token-plan-cn`, `zai`, etc.).
- Supports **custom proxy `baseUrl`**, **custom OpenAI-compatible / Ollama / vLLM endpoints**, and reusing existing **`~/.pi/agent/auth.json`** OAuth/API credentials.
- See [docs/models-and-agents.md](docs/models-and-agents.md) for all model, `baseUrl`, `thinkingLevel`, and `parameters` options.

### 4. Set Up Local Coding Agents (`claude`, `codex`, `agy`)

Install and authenticate at least one coding CLI as the same Linux user running `specovo`:

```bash
# Example: Claude Code
claude --version
claude auth status   # or export ANTHROPIC_API_KEY

# Example: OpenAI Codex CLI
codex --version      # log in or export OPENAI_API_KEY

# Example: Antigravity CLI
agy --version
```

In `~/.specovo/projects/my-app/project.jsonc`, point `defaults.coder` and `defaults.reviewer` to presets defined in `config.jsonc` `agents` (they can use different engines or the same engine; `Reviewer` always runs in a brand-new blank `Herdr` session):

```jsonc
"defaults": {
  "coder": "cc",
  "reviewer": "codex"
}
```

> Any preset in `config.jsonc` that is **not** referenced by a project will only produce a `WARN` in `specovo doctor` if its CLI binary is absent; presets referenced by a project require the binary on `PATH`.

### 5. Create & Bind the Feishu / Lark Bot

1. In the [Feishu Open Platform](https://open.feishu.cn/app) (or [Lark Developer Console](https://open.larksuite.com/app)), create a **Custom App (Self-Build)** for the project and enable **Bot** capability.
2. Under **Events & Callbacks**, select **Long Connection (WebSocket)** delivery mode and subscribe to the required IM, Group, Bitable, and Card Action events.
3. Grant the required IM, Cloud Docs (`docx`), Drive, and Bitable API scopes and publish a version.
4. Create a dedicated Feishu project group, invite the Bot, and copy the group `chat_id` (`oc_...`).
5. Fill in `~/.specovo/projects/my-app/project.jsonc` (`appId`, `appSecretEnvVar`, `chatId`, `repoPath`, `baseBranch`) and export the Bot secret:

```bash
export SPECOVO_FEISHU_APP_SECRET_MY_APP="your_feishu_app_secret"
```

See [docs/feishu-setup.md](docs/feishu-setup.md) for the exact step-by-step checklist of events, API scopes, and ID lookup tips.

### 6. Verify Readiness & Start the Daemon

Run offline diagnostics first:

```bash
specovo doctor
```

Once all required checks pass, start the SpecOvO service:

```bash
specovo start
```

Check live status in another terminal at any time:

```bash
specovo status
```

### 7. First-Time Project Initialization in Feishu

When a newly added project starts, `initialized` is `false` and normal Members are blocked from submitting tasks until a **Project Maintainer** (the Feishu Group Owner or a Group Admin) `@Bot`s in the project group:

- **Empty repository**: `@Bot` starts a guided `spec-grill` onboarding interview to establish `OVERVIEW.md` and `CONSTITUTION.md`.
- **Existing repository**: `@Bot` runs `spec-bootstrap` (read-only repository census + adaptive one-question-at-a-time interview) to capture the foundational Spec baseline.

Once the Maintainer approves the initial Gate-1/baseline package, SpecOvO provisions the project's 1:1 Cloud Docs tree and isolated 2-sheet `Project Control Base`, flips `initialized: true`, and opens the group for normal Member `@Bot` requests.

---

## CLI Reference

| Command | Description |
| --- | --- |
| `specovo init [--home <dir>] [--project <id>] [--repo <path>] [--base-branch <name>] [--app-id <id>] [--chat-id <id>] [--domain feishu\|lark] [--json]` | Idempotently initializes `SPECOVO_HOME` (`config.jsonc`, `schemas/`, `skills/`) and optionally scaffolds `projects/<id>/project.jsonc`. |
| `specovo doctor [--home <dir>] [--json] [--allow-node24]` | Read-only host & config readiness check (Node.js, `git`, `bash`, `bwrap` userns probe, `herdr`, `lark-cli`, schemas, Orchestrator model & auth, project repos, coding CLIs, preset `envVars`). Never prints secret values. |
| `specovo start [--home <dir>] [--allow-node24]` | Starts the long-running service daemon (Feishu `WSClient`s, Bitable sync, `pi-durable` session & heartbeat recovery). Handles `SIGINT`/`SIGTERM` cleanly. |
| `specovo status [--home <dir>] [--json]` | Offline status summary of daemon PID/state, configured projects, and active tasks. |

---

## Documentation

- [Feishu / Lark Setup Guide](docs/feishu-setup.md) — Self-Build App creation, WebSocket events, exact API permissions, role sync, Cloud Docs/Bitable provisioning, and international Lark / enterprise custom domains.
- [Models & Local Coding Agents Guide](docs/models-and-agents.md) — `pi-durable` Orchestrator providers, API keys & `~/.pi/agent/auth.json`, custom `baseUrl` proxies / Ollama, `thinkingLevel` & `parameters`, and `claude`/`codex`/`agy` + `Herdr` configuration.
- [Architecture, Sandbox & Operations Guide](docs/architecture.md) — Directory layout, 3-tier `.jsonc` schemas, dual-worktree & `bwrap` isolation matrix, Gate-1/Gate-2 lifecycle, Bitable sync mechanics, and troubleshooting.

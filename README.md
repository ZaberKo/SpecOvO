# SpecOvO

**SpecOvO** is a collaborative software engineering platform built on **Spec-as-Source**. Humans focus on defining what to build, making key decisions, and reviewing real results. AI turns those discussions into **specs**, the living, versioned definitions of how a system should behave and what constraints it must obey. Coding agents then **"compile"** those specs into working code, independent reviewers verify the implementation, and SpecOvO keeps the specs updated alongside every merged change.

## Architecture

![SpecOvO Architecture](docs/assets/architecture.svg)

- **Spec-as-Source workflow**: `Orchestrator` drives every change through five stages:
  - **Grill**: Clarify requirements, edge cases, and trade-offs before planning.
  - **Plan**: Draft the delta spec and task list for human review before coding begins.
  - **Apply**: Implement the approved spec in an isolated Git worktree.
  - **Verify**: Run an independent `Reviewer` against the real behavior and present verification evidence for human acceptance.
  - **Sync**: Merge the branch and update the repository's living `spec/`.
- **Background execution and verification**: `Orchestrator` delegates coding and verification through `Subagents` and `Herdr` to local coding agents (e.g., `claude`, `codex`, `agy`, `pi`). Because `Coder` and `Reviewer` run in separate sessions in the background, implementation and testing stay automated while humans stay focused on specs and decisions.
- **Parallel team collaboration & multimodal document intake**: Each repository pairs with a shared project group holding one live `spec/` and Project Board. Every change runs in its own thread and Git worktree with native image, `.pdf`/`.docx`/`.xlsx`/`.pptx` (via bundled self-contained `doc-reader` Node libraries), and Feishu Cloud Doc (`lark-cli --as bot` + share-card URL extraction) support, so teammates can propose, steer, and review work in parallel.

See [docs/architecture.md](docs/architecture.md) for storage layout, sandboxing, permissions, and operations.

---

## Prerequisites (Linux Host)

| Category | Requirement |
| --- | --- |
| **System & Runtime** | Linux with unprivileged user namespaces, **pnpm `>= 12`** (manages **Node.js `>= 26.0.0`** LTS automatically, or Node.js 26 LTS on `PATH`), and **`Git >= 2.30`** |
| **Sandbox & Terminal** | **`bubblewrap` (`bwrap`)**, **`herdr`** (`curl -fsSL https://releases.herdr.dev/app/install.sh \| sh`), and **`@larksuite/cli`** (installed via `pnpm install`) |
| **Coding Agents** | Install and sign in ahead of time to at least one local coding agent on `PATH` (e.g., `claude`, `codex`, `agy`, or `pi`) |
| **Target Toolchains** | Pre-install the build, runtime, and test tools required by your target repositories (e.g., `uv`, `cargo`, Go, JDK, Playwright) on the host |

---

## Quick Start

### 1. Install, Build & Configure

```bash
git clone <your-specovo-repo-url> SpecOvO
cd SpecOvO
pnpm install && pnpm build
pnpm setup
```

- `pnpm setup` writes non-secret settings to `~/.specovo/feishu.jsonc` and `~/.specovo/config.jsonc`, and keeps secrets (`FEISHU_APP_SECRET` and optional API keys) local in `0600` `~/.specovo/.env`.
- For Feishu Open Platform permissions and Long Connection setup, see [docs/feishu-setup.md](docs/feishu-setup.md).

### 2. Optional: OAuth Provider Login

`pnpm setup` detects existing credentials and can launch OAuth login inline. To manage `@earendil-works/pi-ai` OAuth providers later:

```bash
pnpm specovo login --list
pnpm specovo login anthropic
```

### 3. Configure Default Models & Harnesses

Global `~/.specovo/config.jsonc` and per-project `~/.specovo/projects/<project>/config.jsonc` share the same schema (`subagent` inherits unset fields from `orchestrator`; `reviewer` inherits unset fields from `coder`):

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
    "idleTimeoutMinutes": 30
  },
  "development": {
    "coder": {
      "harness": "claude",
      "permission": "auto",
      "args": []
    },
    "reviewer": {
      "harness": "codex"
    },
    "herdrIdleTimeoutMinutes": 15
  }
}
```

Teammates can also override models or coding agents per workflow in natural language inside any thread. See [docs/models-and-agents.md](docs/models-and-agents.md) for full details, including `contextWindow` and `compaction` tuning (such as capping `1M`-context models like `deepseek-flash` or `glm-5.4` to `500k` for better cost and latency).

### 4. Verify & Start

```bash
pnpm specovo doctor   # check prerequisites, permissions, models, and coding agents
pnpm specovo start    # start the service (prints a 15-min `/claim <token>` if no admin is set)
```

### 5. Bind a Project Repository

- **From Feishu / Lark** (Group Owner or Admin): Invite the Bot to a project group and mention it naturally:
  ```text
  @<bot-name> Bind this group to a new project called my-app
  # or clone an existing repository:
  @<bot-name> Connect this group to https://github.com/org/my-app.git
  ```
- **From the CLI** (for custom local repository paths):
  ```bash
  pnpm specovo init --project my-app --repo /srv/repos/my-app --chat-id oc_xxxxxxxx --with-config
  ```

Once bound, any group member can mention `@<bot-name>` to start a workflow, align specs, and review outcomes.

---

## Service CLI

| Command | Purpose |
| --- | --- |
| `specovo setup` | Interactive setup wizard for Bot credentials, defaults, and `.env` |
| `specovo login [provider]` | Manage OAuth provider sign-ins (`--list`, `--logout`) |
| `specovo init` | Register or update a project repository binding and optional project config |
| `specovo doctor` | Run offline readiness checks across host tools, credentials, models, and `<repo>/spec/` |
| `specovo start` | Start the SpecOvO service |
| `specovo status` | Show a local snapshot of the service, bound projects, and active workflows |

## Docs

- [Feishu / Lark Setup Guide](docs/feishu-setup.md): App permissions, Long Connection events, role governance, and card surfaces.
- [Models & Coding Agents Guide](docs/models-and-agents.md): Model configuration, OAuth login, coding agent harnesses, and per-thread overrides.
- [Architecture, Sandbox & Operations Guide](docs/architecture.md): Storage layout, `bwrap` isolation, `Herdr` session management, server migration, and `systemd`.

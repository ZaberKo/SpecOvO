# Models (`workflow`) & Coding Harnesses (`development`) Guide

`~/.specovo/config.jsonc` (global fallback defaults) and `~/.specovo/projects/<project>/config.jsonc` (per-project overrides) share **100% identical `ConfigSchema`** (`schemas/config.schema.json`), split into two symmetric top-level sections:

1. **`workflow` (`orchestrator`, `subagent`, `idleTimeoutMinutes`)** — Internal `@earendil-works/pi-durable` + `@earendil-works/pi-ai` sessions driving Feishu threads, 5-verb `Grill -> Plan -> Apply -> Verify -> Sync` lifecycle orchestration (`specovo-bot stage <verb>`), and persistent `Subagent` mailbox supervision (`subagent_spawn` / `send_message` / `subagent_status`), with true-idle memory eviction.
2. **`development` (`coder`, `reviewer`, `herdrIdleTimeoutMinutes`)** — External local coding harnesses (**`claude`**, **`codex`**, **`agy`**, **`pi`**) launched interactively inside the unified global host **`herdr --session specovo`** (`herdr session attach specovo` for live host monitoring) bounded by per-project Linux `bwrap`, with idle workspace reclamation.

---

## Part 1: `workflow.{orchestrator,subagent,idleTimeoutMinutes}` (`pi-durable` + `pi-ai`)

### 1.1 Independent Roles, Inheritance & True-Idle Session Eviction

`workflow.subagent` supports the exact same `pi-durable` / `pi-ai` fields as `workflow.orchestrator` and **inherits any unset field from effective `workflow.orchestrator`**:

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  "workflow": {
    "orchestrator": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-6",
      "thinkingLevel": "medium",
      "maxTurns": 40,
      "stream": {
        "timeoutMs": 60000,
        "cacheRetention": "long"
      },
      "retry": {
        "enabled": true,
        "maxRetries": 3
      },
      "compaction": {
        "enabled": true,
        "reserveTokens": 24000
      }
    },
    "subagent": {
      // Inherits provider ("anthropic"), stream, retry, and compaction from orchestrator
      "model": "claude-haiku-4-5",
      "thinkingLevel": "low"
    },
    "idleTimeoutMinutes": 30        // default 30; integer >= 0 (0 disables eviction)
  },
  "development": {
    "coder": {
      "harness": "claude",
      "permission": "auto"
    },
    "herdrIdleTimeoutMinutes": 15   // default 15; integer >= 0 (0 disables reclamation)
  }
}
```

- **`workflow.idleTimeoutMinutes` (default `30`, `0` disables)**: Controls **true-idle** eviction of in-memory `pi-durable` sessions. The timer counts down **only** when a session has zero active foreground turns **and** zero running/parked async `Subagent` or background `Herdr` runs. JSONL history stays intact under `projects/<project>/durable/` (or `~/.specovo/durable/dm/` for `Global Admin` DM) and reloads transparently with dynamically re-anchored `cwd` on the next message.
- If `workflow.subagent` (or a project override) switches `provider` to a different provider than `orchestrator`, also specify `model` for that provider (`baseUrl` and `apiKeyEnvVar` reset cleanly on provider switches).

### 1.2 Built-in Providers & Credential Resolution (`specovo login` + `.env`)

SpecOvO embeds `@earendil-works/pi-ai`'s catalog (**43 built-in providers**, including `anthropic`, `openai`, `openai-codex`, `github-copilot`, `google`, `deepseek`, `openrouter`, `xai`, `moonshotai-cn`, `minimax-cn`, `kimi-coding`, `zai`, etc.) plus custom `baseUrl` endpoints.

Credentials resolve in strict order (raw secrets are **never** stored in `.jsonc`):

1. **Explicit `apiKeyEnvVar`** resolved from `process.env` -> `0600` `~/.specovo/.env` (e.g., `"apiKeyEnvVar": "ANTHROPIC_API_KEY"`).
2. **`pnpm specovo login [provider]` OAuth / API credentials** saved in `0600` `~/.specovo/auth.json`:
   ```bash
   pnpm specovo login --list
   pnpm specovo login anthropic
   pnpm specovo login openai-codex
   ```
3. **Host `pi` CLI fallback** (`~/.pi/agent/auth.json` or `$PI_CODING_AGENT_DIR/auth.json`).
4. **Ambient provider environment variables** (e.g., `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) in `process.env` or `~/.specovo/.env`.

> **Gemini subscription note**: SpecOvO intentionally does not register a custom Google AI Ultra OAuth client. For `workflow` roles, set `GEMINI_API_KEY` in `~/.specovo/.env`; for Gemini subscription coding, run `pi` as your `development` harness (pre-authenticated via `pi` -> `/login`).

### 1.3 Custom Proxy `baseUrl` & OpenAI-Compatible / Local Endpoints

Both `workflow.orchestrator.baseUrl` and `workflow.subagent.baseUrl` support built-in provider proxies and custom endpoints:

```jsonc
"orchestrator": {
  "provider": "litellm",
  "model": "qwen3-coder-plus",
  "apiKeyEnvVar": "LITELLM_API_KEY",
  "baseUrl": "https://litellm.internal.example.com/v1",
  "parameters": {
    "api": "openai-completions", // "openai-completions" | "openai-responses" | "anthropic-messages"
    "contextWindow": 131072,
    "maxTokens": 16384,
    "reasoning": true
  }
}
```

---

## Part 2: `development.{coder,reviewer,herdrIdleTimeoutMinutes}` Harnesses & Precedence

### 2.1 Supported Harnesses & Pre-Login Requirement

SpecOvO supports four interactive coding harnesses inside `Herdr`: **`claude`**, **`codex`**, **`agy`**, and **`pi`**.

Pre-authenticate every harness you plan to use on the Linux host:
- **`claude`**: `claude login` (`claude auth status`)
- **`codex`**: `codex login` (or `OPENAI_API_KEY`)
- **`agy`**: Sign in via `agy` on the host
- **`pi`**: Run `pi` and execute `/login` (or `specovo login`)

### 2.2 Unified `development` Fields & Global `herdr --session specovo` Reclamation

SpecOvO merges `development.{coder,reviewer}` in TypeScript and passes the resolved JSON to the persistent `Subagent`, which reads `skills/subagent/coding-harnesses/SKILL.md` (`references/<harness>.md`) and `herdr` to drive interactive panes in workspace `<project>/<workflow-slug>` inside the unified global host session **`herdr --session specovo`** (pointing into `projects/<project>/worktrees/<slug>/`, inspectable anytime via `herdr session attach specovo`):

| Field | Values / Type | Behavior |
| --- | --- | --- |
| `harness` | `"claude" \| "codex" \| "agy" \| "pi"` | Target interactive coding harness binary. |
| `model` | `string` *(optional)* | Model identifier passed to the harness (e.g., `"claude-opus-4-6"`, `"gpt-5-codex"`, `"openai-codex/gpt-5"`). |
| `thinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` *(optional)* | Translated by `Subagent` to each harness's native reasoning/effort flag. |
| `permission` | `"auto"` (default) \| `"ask"` \| `"bypass"` | Unified autonomy policy inside outer `bwrap` (`Subagent` translates to native permission flags). |
| `args` | `string[]` *(optional)* | Raw extra CLI flags appended **last**. **Wins on conflicts with `model`, `thinkingLevel`, or `permission`.** |
| `herdrIdleTimeoutMinutes` | `integer >= 0` (default `15`) | Top-level `development` setting: reclaims idle workspaces inside `herdr --session specovo` when no pane is actively running (`0` disables reclamation; transparently recreated if later rework runs). |

- **`reviewer` inheritance & fresh-tab guarantee**: Unset fields on `development.reviewer` inherit from the effective default `coder` (resetting `model` and `args` cleanly when `reviewer.harness` differs), and **every `Reviewer` run always launches in a brand-new blank `Herdr` Tab (`reviewer-r<N>`)** inside `herdr --session specovo` with zero continuation flags and zero `Coder` conversation history (closed once read).
- **Semantic rework evaluation**: After each fresh-tab `spec-verify` round (`specovo-bot stage verify`), `Orchestrator` evaluates run-proven `Must Fix` findings semantically—switching back via `specovo-bot stage apply` + `send_message` for targeted rework, asking clear questions in-thread on spec ambiguities, or running `specovo-bot card approval --phase acceptance --file <json>` once `0 Must Fix` remain.

### 2.3 Four-Layer Override Precedence (`User Request > Task > Project > Global`)

```text
1. User Natural-Language Request in Feishu Thread   (highest priority)
2. Per-Task Override (projects/<project>/state/<slug>.jsonc)
3. Per-Project Override (~/.specovo/projects/<project>/config.jsonc via Project Config Card)
4. Global Default (~/.specovo/config.jsonc via Global Config Card in Bot DM)
```

When a user writes in a Feishu thread—for example, *"Use `pi` with `openai-codex/gpt-5` high for coding and `codex` for review"*—`Orchestrator` records the task-scoped override in `state/<slug>.jsonc` (shown on the **Project Workflows Dashboard Card** and **Project Board Cloud Doc**) without modifying `config.jsonc`.

---

## Part 3: Three-Actor Skill Visibility (`15` / `10` / `6`) & Symmetric Mailbox Tools

SpecOvO enforces clean skill isolation across the three runtime actors while unshackling `read`, `write`, `edit`, and project-scoped `bwrap` `bash` on both `Orchestrator` and persistent `Subagent`s (`@zaberchann/pi-subagents` symmetric mailbox model, `maxDepth = 1`):

| Actor | Skills | Tools & Access |
| --- | --- | --- |
| **`Orchestrator`** (`workflow.orchestrator`) | **`15`**: **7** workflow (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`) + **8** curated `lark-*` (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`). | `read`, `write`, `edit`, `bash` + symmetric **`subagent_spawn`**, **`send_message`**, **`subagent_status`**, global `lark-home/`, and turn-signed `specovo-bot` (`status`, `card`, `init`, `start`, `stage <grill\|plan\|apply\|verify\|sync>`, `finish`). Exclusively owns `spec/**` authoring and formal card dispatch. |
| **Persistent `Subagent`** (`workflow.subagent`) | **`10`** (tool-only): **2** `skills/subagent/` (`coding-harnesses` + `references/{claude,codex,agy,pi}.md`, official `herdr`) + **8** curated `lark-*`. Zero `spec-*` workflow skills. | Full `read`, `write`, `edit`, `bash` + symmetric **`send_message`** (addressing `Parent ID`), global `lark-home/`, and unified `herdr --session specovo` access (`specovo-bot` omitted). Persists 6-char ID JSONL transcripts under `durable/<thread>/subagents/<id>/` so `send_message` resumes context across rework rounds or post-`[ Stop ]` steering. |
| **External `Coder` & `Reviewer`** (`claude` / `codex` / `agy` / `pi`) | **`6`** self-contained skills mounted read-only from `~/.specovo/skills/development/` (`SPECOVO_SKILLS_DIR`): **`spec-apply`**, **`spec-verify`**, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`. | Zero access to `workflow/`, `subagent/`, `lark-home/`, `specovo-bot`, or `.env`. Legacy `live-verify`, `create-verification-skill`, and `maintain-verification-skill` directories are automatically pruned on startup/upgrade; `development/spec-verify` requires headless-browser rendering, console-error checks, and screenshots saved to `projects/<project>/artifacts/<slug>/` for Web/UI changes. |

---

## Part 4: Hierarchical `StreamingReplyCard`, Authentic TextFold & Linear-Grade Cards

- **Hierarchical nested `StreamingReplyCard` with `[ Stop ]`**: A single open streaming card renders `Orchestrator` thinking/tool steps alongside nested collapsible `Subagent` execution panels (`thinking` + `tool` children) live until all delegated work reaches quiescence, exposing a non-destructive **`[ Stop ]`** button that interrupts active turns cleanly without disposing `herdr --session specovo` workspaces. Long replies meeting the `fold.ts` AST threshold (`>= 80` weighted reading words and `>= 25%` hidden) render an inline `[ Gist | Points | Brief | Full ]` zoom bar that switches deterministically in-place with zero extra LLM calls. Short replies stay clean at `Full`.
- **Structured Review Cloud Docs & In-Thread Approval Cards**: `specovo-bot card approval --phase <plan|acceptance> --file <json>` validates one `ReviewSubmissionSchema` payload (`title`, `goal`, `outOfScope?`, `removedOrBreaking?`, `revisionDeltas?`, `items: [{ id, tier, takeaway, key, full, screenshots? }]`) to render both the single-page `TextStyle.folded` Review Cloud Doc and the in-thread TextFold-zoomable (`[ Points | Brief | Full ]`, default risk-asymmetric `Brief`) Approval Card.
- **5 Linear-grade CardKit 2.0 cards**: `StreamingReplyCard`, `ConfigCard` (`Global` in Bot DM / `Project` in sub-threads), `ProjectDashboardCard` (with `[ Full Screen ↗ ]` linking the top `chat_tab` **Project Board Cloud Doc**), `ThreadProgressCard`, and in-thread `ApprovalCard`.

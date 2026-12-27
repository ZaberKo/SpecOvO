# Models (`workflow`) & Coding Harnesses (`development`) Guide

`~/.specovo/config.jsonc` (global fallback defaults) and `~/.specovo/projects/<project>/config.jsonc` (per-project overrides) share **100% identical `ConfigSchema`** (`schemas/config.schema.json`), split into two symmetric top-level sections:

1. **`workflow` (`orchestrator`, `subagent`, `idleTimeoutMinutes`, `web`)** — Internal `@earendil-works/pi-durable` + `@earendil-works/pi-ai` sessions driving Feishu threads, 5-verb `Grill -> Plan -> Apply -> Verify -> Sync` lifecycle orchestration (`specovo-bot stage <verb>`), persistent `Subagent` mailbox supervision (`subagent_spawn` / `send_message` / `subagent_status`), in-process `pi-web-access` web retrieval tools, and true-idle memory eviction.
2. **`development` (`coder`, `reviewer`, `herdrIdleTimeoutMinutes`)** — External local coding harnesses (**`claude`**, **`codex`**, **`agy`**, **`pi`**) launched interactively inside the unified global host **`herdr --session specovo`** (`herdr session attach specovo` for live host monitoring) under sanitized environments (`SPECOVO_ACTIVE_SPEC_ROOT`, `SPECOVO_SKILLS_DIR`, `SPECOVO_ARTIFACTS_DIR`) and each CLI's own native sandbox flags, with idle workspace reclamation.

---

## Part 1: `workflow.{orchestrator,subagent,idleTimeoutMinutes,web}` (`pi-durable` + `pi-ai`)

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
    "idleTimeoutMinutes": 30,       // default 30; integer >= 0 (0 disables eviction)
    "web": {
      "enabled": true               // default true; optional "provider": "exa" | ["openai", "tavily"]
    }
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
- **`workflow.web` (`enabled?: boolean`, default `true`; `provider?: string | string[]`)**: Controls built-in web retrieval tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`) on bound-project `Orchestrator` and `Subagent` sessions, powered in-process by `pi-web-access`'s host-neutral `WebToolCore`. When `provider` is omitted, upstream `pi-web-access` `auto` routing reuses active `pi-ai` model logins and `~/.specovo/.env` API keys automatically; advanced routing (`searchRouting`, custom search endpoints, `"$ENV_VAR"` references into `0600` `~/.specovo/.env`) can be placed in optional `0600` `~/.specovo/web-search.json` (raw API keys and `!command` strings are rejected).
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

### 1.4 Context Window Overrides & Compaction Tuning (1M-Context Cost/Performance Balance)

#### Context Window & Output Token Overrides (`parameters`)

`parameters.contextWindow` (`integer >= 1024`) and `parameters.maxTokens` (`integer >= 256`) work on **any** built-in or custom provider—not just custom proxy endpoints. When omitted, SpecOvO uses `@earendil-works/pi-ai`'s `builtinModels()` catalog values (or falls back to `128000` / `16384` for unknown custom endpoints). Changes in `config.jsonc` hot-reload automatically on the next turn without restarting `SpecovoDaemon`, and unset fields are inherited by `workflow.subagent` and per-project overrides.

#### Automatic Two-Watermark Compaction (`compaction`)

`pi-durable` manages long session histories with a two-watermark `compaction` policy (`compaction.{enabled, reserveTokens, backgroundTokens, keepRecentTokens, modelOverrides}`):

| Field | Default | Behavior |
| --- | --- | --- |
| `enabled` | `true` | Enables automatic context compaction for the role. |
| `reserveTokens` | `16384` | Sets the **hard blocking ceiling** at `contextWindow - reserveTokens`. Once crossed, the next model request pauses until compaction finishes, allocating `0.8 × reserveTokens` as the summary's own `maxTokens` budget. Provider context-overflow errors also trigger an automatic one-shot compaction retry inside the same streaming reply card. |
| `backgroundTokens` | `32768` | Sets the **background zero-latency pre-compaction trigger** at `contextWindow - reserveTokens - backgroundTokens`. Compaction runs asynchronously in the background and swaps seamlessly at the next turn boundary without stalling the active Feishu streaming reply card (`0` disables background pre-compaction). |
| `keepRecentTokens` | `20000` | Recent transcript and tool-output tokens preserved verbatim (un-summarized) after compaction. |
| `modelOverrides` | *(unset)* | Optional map keyed by `"<provider>/<modelId>"` overriding `{ enabled, reserveTokens, backgroundTokens, keepRecentTokens }` per model. |

#### Recommended `500k` Profile for `1M`-Context Models

Built-in `1M` (`1,000,000`-token) models such as `deepseek/deepseek-flash`, `deepseek/deepseek-v4-pro`, and `zai/glm-5.4` (or `glm-5.3`) will not start background compaction under default settings until `~951k` tokens (`1,000,000 - 16,384 - 32,768`). In long `Orchestrator` threads, letting context grow that large drives up per-turn prompt costs, increases time-to-first-token latency, and dilutes attention across earlier turns.

For a balanced mix of reasoning quality, responsiveness, and token cost, cap `parameters.contextWindow` to **`500000`** and pair it with scaled compaction watermarks:

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  "workflow": {
    "orchestrator": {
      "provider": "deepseek",
      "model": "deepseek-flash", // also works for deepseek-v4-pro, zai/glm-5.4, zai/glm-5.3
      "parameters": {
        "contextWindow": 500000
      },
      "compaction": {
        "enabled": true,
        "reserveTokens": 32768,      // hard ceiling at ~467k (~26k summary output budget)
        "backgroundTokens": 67232,   // non-blocking background compaction at 400k (80%)
        "keepRecentTokens": 64000    // keep the most recent 64k tokens verbatim
      }
    }
  }
}
```

- **Mixing small- and large-window models**: Because `workflow.subagent` (and per-project overrides) inherit `orchestrator.compaction` and `orchestrator.parameters`, use `compaction.modelOverrides` keyed by `"<provider>/<modelId>"` (for example, `"anthropic/claude-haiku-4-5": { "reserveTokens": 16384, "backgroundTokens": 32768, "keepRecentTokens": 20000 }`)—or set role-specific `compaction` and `parameters.contextWindow` values on `subagent`—so smaller-window models keep accurate window sizes and proportional thresholds.
- **Custom `deepseek` proxy for legacy `128k` models**: When routing a legacy `128k` model such as `deepseek-chat` through a custom `deepseek` `baseUrl` proxy, set `"parameters": { "contextWindow": 128000 }` explicitly so the role does not inherit a larger template window.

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

SpecOvO merges `development.{coder,reviewer}` in TypeScript and passes the resolved JSON to the persistent `Subagent`, which reads single-file `skills/subagent/coding-harnesses/SKILL.md` and `herdr` to drive interactive panes strictly inside its pre-provisioned workspace `$SPECOVO_HERDR_WORKSPACE_ID` (`<project>/<workflow-slug>`) in the unified global host session **`herdr --session specovo`** (pointing into `projects/<project>/worktrees/<slug>/`, inspectable anytime via `herdr session attach specovo`):

| Field | Values / Type | Behavior |
| --- | --- | --- |
| `harness` | `"claude" \| "codex" \| "agy" \| "pi"` | Target interactive coding harness binary. |
| `model` | `string` *(optional)* | Model identifier passed to the harness (e.g., `"claude-opus-4-6"`, `"gpt-5-codex"`, `"openai-codex/gpt-5"`). |
| `thinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` *(optional)* | Translated by `Subagent` to each harness's native reasoning/effort flag. |
| `permission` | `"auto"` (default) \| `"ask"` \| `"bypass"` | Unified autonomy policy on host `Herdr` panes (`Subagent` translates to each CLI's native permission and sandbox flags). |
| `args` | `string[]` *(optional)* | Raw extra CLI flags appended **last**. **Wins on conflicts with `model`, `thinkingLevel`, or `permission`.** |
| `herdrIdleTimeoutMinutes` | `integer >= 0` (default `15`) | Top-level `development` setting: stops the idle `herdr --session specovo` server once all panes across all open workspaces remain idle/done (`0` disables reclamation; transparently restarted and re-provisioned on subsequent `Apply` / `Verify` runs). |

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

SpecOvO enforces clean skill isolation across the three runtime actors while unshackling `read`, `write`, `edit`, and project-scoped `bwrap` `bash` on both `Orchestrator` and persistent `Subagent`s (native `pi-subagents`-style symmetric mailbox model, `maxDepth = 1`, zero extra dependencies):

| Actor | Skills | Tools & Access |
| --- | --- | --- |
| **`Orchestrator`** (`workflow.orchestrator`) | **`15`**: **7** workflow (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`, `feishu-control`) + **8** unmodified `lark-*` (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`). | Image-capable `read` (`createReadTool({ images })`), `write`, `edit`, `bash` + symmetric **`subagent_spawn`**, **`send_message`**, **`subagent_status`**, plus **`web_search`**, **`fetch_content`**, **`get_search_content`**, **`source_check`** (when `workflow.web.enabled !== false`), global `lark-home/`, unified `$SPECOVO_ARTIFACTS_DIR`, and turn-signed `specovo-bot` (`status`, `card`, `init`, `start`, `stage <grill\|plan\|apply\|verify\|sync>`, `finish` / `finish --abandon`). Exclusively owns `spec/**` authoring and formal card dispatch. |
| **Persistent `Subagent`** (`workflow.subagent`) | **`10`** (tool-only): **2** `skills/subagent/` (single-file self-contained `coding-harnesses/SKILL.md` + unmodified official `herdr`) + **8** unmodified `lark-*`. Zero `spec-*` workflow skills. | Full image-capable `read` (`createReadTool({ images })`), `write`, `edit`, `bash` + symmetric **`send_message`** (addressing `Parent ID`), plus **`web_search`**, **`fetch_content`**, **`get_search_content`**, **`source_check`** (when `workflow.web.enabled !== false`), global `lark-home/`, unified `$SPECOVO_ARTIFACTS_DIR`, and unified `herdr --session specovo` access (`specovo-bot` omitted). Persists 6-char ID JSONL transcripts under `durable/<thread>/subagents/<id>/` so `send_message` resumes context across rework rounds or post-`[ Stop ]` steering. |
| **External `Coder` & `Reviewer`** (`claude` / `codex` / `agy` / `pi`) | **`6`** self-contained skills mounted read-only from `~/.specovo/skills/development/` (`SPECOVO_SKILLS_DIR`): **`spec-apply`**, **`spec-verify`**, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`. | Zero access to `workflow/`, `subagent/`, `lark-home/`, `specovo-bot`, or `.env`; exposes `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`) via native CLI `--add-dir` / sandbox flags. Legacy `live-verify`, `create-verification-skill`, `maintain-verification-skill`, and `coding-harnesses/references/` directories are automatically pruned on startup/upgrade; `development/spec-verify` enforces surface-matched live execution across any stack (running headless-browser rendering, console-error checks, and `$SPECOVO_ARTIFACTS_DIR/<slug>/` screenshots when rendered Web/UI surfaces change). |

---

## Part 4: Hierarchical `StreamingReplyCard`, Structured TextFold & Linear-Grade Cards

- **Hierarchical nested `StreamingReplyCard` with `[ Stop ]`**: A single open streaming card renders `Orchestrator` thinking/tool steps alongside 1-level nested collapsible `Subagent` execution panels (`thinking` + `tool` children) live until all delegated work reaches quiescence, exposing a non-destructive **`[ Stop ]`** button that interrupts active turns cleanly without disposing `herdr --session specovo` workspaces, while rendering conversational `Answer` prose cleanly in full with zero chat zoom bar.
- **Structured Review Cloud Docs & In-Thread Approval Cards**: `specovo-bot card approval --phase <plan|acceptance> --file <json> [--workflow <slug>]` validates one `ReviewSubmissionSchema` payload (`title`, `goal`, `outOfScope?`, `removedOrBreaking?`, `revisionDeltas?`, `blockingFindings?`, `items: [{ id, tier, takeaway, key, full, sourcePath?, ioSampleCode?, screenshots?, touchedInCurrentRound? }]`) to render both the single-page `TextStyle.folded` Review Cloud Doc and the in-thread TextFold-zoomable (`[ Points | Brief | Full ]`, default risk-asymmetric `Brief`) Approval Card.
- **5 Headerless Linear-grade CardKit 2.0 cards**: `StreamingReplyCard`, `ConfigCard` (`Global` in Bot DM / dismissible `[ Close ]` `Project` card in main chat or in-thread), canonical pinned `ProjectDashboardCard` (with `[ Board ↗ ]` linking the top `chat_tab` **Project Board Cloud Doc**), auto-`Pin`/`Unpin` 5-verb `ThreadProgressCard`, and in-thread `ApprovalCard`.

# Models (`workflow`) & Coding Harnesses (`development`) Guide

`~/.specovo/config.jsonc` (global fallback defaults) and `~/.specovo/projects/<project>/config.jsonc` (per-project overrides) share **100% identical `ConfigSchema`** (`schemas/config.schema.json`), split cleanly into two top-level sections:

1. **`workflow` (`orchestrator` & `subagent`)** — Internal `@earendil-works/pi-durable` + `@earendil-works/pi-ai` conversations driving Feishu threads, `spec-*` lifecycle governance, and `Herdr` supervision.
2. **`development` (`coder` & `reviewer`)** — External local coding harnesses (**`claude`**, **`codex`**, **`agy`**, **`pi`**) launched interactively inside task-scoped `Herdr` terminal panes bounded by outer Linux `bwrap`.

---

## Part 1: `workflow.{orchestrator,subagent}` (`pi-durable` + `pi-ai`)

### 1.1 Independent `orchestrator` & `subagent` Roles with Inheritance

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
    }
  },
  "development": {
    "coder": {
      "harness": "claude",
      "permission": "auto"
    }
  }
}
```

> If `workflow.subagent` (or a project override) switches `provider` to a different provider than `orchestrator`, you must also specify `model` for that provider (`baseUrl` and `apiKeyEnvVar` reset cleanly on provider switches rather than leaking across providers).

### 1.2 Built-in Providers & Credential Resolution (`specovo login` + `.env`)

SpecOvO embeds `@earendil-works/pi-ai`'s catalog (**43 built-in providers**, including `anthropic`, `openai`, `openai-codex`, `github-copilot`, `google`, `deepseek`, `openrouter`, `xai`, `moonshotai-cn`, `minimax-cn`, `kimi-coding`, `zai`, etc.) plus custom `baseUrl` endpoints.

Credentials resolve in strict order (raw secrets are **never** stored in `.jsonc`):

1. **Explicit `apiKeyEnvVar`** resolved from `process.env` -> `0600` `~/.specovo/.env` (for example `"apiKeyEnvVar": "ANTHROPIC_API_KEY"`).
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

Both `workflow.orchestrator.baseUrl` and `workflow.subagent.baseUrl` support:

- **Built-in provider proxy / gateway**: Set `baseUrl` on `anthropic`, `openai`, etc. to route native wire protocols through an enterprise proxy (automatically synthesizing custom gateway model aliases).
- **Custom OpenAI-compatible / Anthropic-messages / Ollama / vLLM endpoint**:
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

## Part 2: `development.{coder,reviewer}` Harnesses & Precedence

### 2.1 Supported Harnesses & Pre-Login Requirement

SpecOvO supports four interactive coding harnesses inside `Herdr`: **`claude`**, **`codex`**, **`agy`**, and **`pi`**.

Pre-authenticate every harness you plan to use on the Linux host before starting tasks:
- **`claude`**: `claude login` (`claude auth status`)
- **`codex`**: `codex login` (or `OPENAI_API_KEY`)
- **`agy`**: Sign in via `agy` on the host
- **`pi`**: Run `pi` and execute `/login` (or `specovo login`)

### 2.2 Unified `development` Fields & Soft `coding-harnesses` Translation

Instead of hardcoding brittle CLI flags in TypeScript, SpecOvO merges `development.{coder,reviewer}` in TypeScript and injects the resolved JSON into the generic `Subagent`, which reads `skills/subagent/coding-harnesses/SKILL.md` and `references/<harness>.md` to launch the interactive `Herdr` pane:

| Field | Values / Type | Behavior |
| --- | --- | --- |
| `harness` | `"claude" \| "codex" \| "agy" \| "pi"` | Target interactive coding harness binary. |
| `model` | `string` *(optional)* | Model identifier passed to the harness (e.g., `"claude-opus-4-6"`, `"gpt-5-codex"`, `"openai-codex/gpt-5"`). |
| `thinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` *(optional)* | Translated by `Subagent` to each harness's native reasoning/effort flag. |
| `permission` | `"auto"` (default) \| `"ask"` \| `"bypass"` | Unified autonomy policy inside outer `bwrap` (`Subagent` translates to each harness's native permission flags). |
| `args` | `string[]` *(optional)* | Raw extra CLI flags appended **last**. **When `args` conflicts with `model`, `thinkingLevel`, or `permission`, `args` always takes highest precedence.** |

- **`reviewer` inheritance & fresh-session guarantee**: Unset fields on `development.reviewer` inherit from the effective default `coder` (resetting `model` and `args` cleanly if `reviewer.harness` differs from `coder.harness`), while **every `Reviewer` run always launches in a brand-new blank `Herdr` pane/session** with zero `Coder` conversation history.
- **Semantic rework evaluation (no `maxReworkRounds` knob)**: After each fresh-context `spec-verify` round, `Orchestrator` evaluates `Must Fix` findings semantically—pausing in-thread on uncovered Spec ambiguities, escalating to `blocked` if identical defects repeat without progress, or dispatching targeted rework to `Coder`.

### 2.3 Four-Layer Override Precedence (`User Request > Task > Project > Global`)

```text
1. User Natural-Language Request in Feishu Thread   (highest priority)
2. Per-Task Override (state/<slug>.jsonc)
3. Per-Project Override (`~/.specovo/projects/<project>/config.jsonc` via Project Config Card)
4. Global Default (`~/.specovo/config.jsonc` via Global Config Card in Bot DM)
```

When a user writes in a Feishu thread—for example, *"Use `pi` with `openai-codex/gpt-5` high for coding and `codex` for review"*—`Orchestrator` understands the request semantically (zero regex heuristics), persists the task-scoped override to `state/<slug>.jsonc` (shown on the **Project Changes Dashboard Card**), and instructs `Subagent` to run those exact harnesses without modifying `config.jsonc`.

---

## Part 3: Three-Actor Skill Visibility

SpecOvO enforces strict skill isolation across the three runtime actors:

| Actor | Count | Visible Skills |
| --- | --- | --- |
| **`Orchestrator`** (`workflow.orchestrator`) | **14** | **6** `spec-*` (`spec-bootstrap`, `spec-grill`, `spec-plan`, `spec-apply`, `spec-verify`, `spec-sync`) + **8** curated `lark-*` (`lark-shared`, `lark-im`, `lark-doc`, `lark-drive`, `lark-markdown`, `lark-base`, `lark-wiki`, `lark-sheets`). Never sees `herdr`, `coding-harnesses`, or `skills/development/*`. |
| **Generic `Subagent`** (`workflow.subagent`) | **12** | **2** supervision `spec-*` (`spec-apply`, `spec-verify`) + **2** `skills/subagent/` (`herdr`, `coding-harnesses` with `references/{claude,codex,agy,pi}.md`) + **8** `lark-*`. Never sees `spec-bootstrap`, `spec-grill`, `spec-plan`, or `spec-sync`. |
| **External `Coder` & `Reviewer`** (`claude` / `codex` / `agy` / `pi`) | **7** | Mounted read-only from `~/.specovo/skills/development/` (`SPECOVO_SKILLS_DIR`): `live-verify`, `create-verification-skill`, `maintain-verification-skill`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`. Zero access to `workflow/`, `subagent/`, `lark-home/`, or `.env`. |

# Models (`pi-durable`) & Local Coding Agents Guide

SpecOvO separates LLM responsibilities into two distinct layers:

1. **Orchestration Layer (`@earendil-works/pi-durable` + `@earendil-works/pi-ai`)** — Configured under `config.jsonc` -> `orchestrator`. Powers the persistent per-thread `Orchestrator` (Bot) and ephemeral `Subagent` conversations (requirements interview, planning, progress monitoring, fresh verification orchestration, and semantic `spec-sync`).
2. **Execution Layer (`Coder` & `Reviewer` Slots)** — Configured under `config.jsonc` -> `agents`. Drives local interactive coding CLIs (`claude`, `codex`, `agy`) inside task-scoped `Herdr` (`herdr`) terminal panes bounded by outer Linux `bwrap`.

---

## Part 1: `pi-durable` Orchestrator Model Configuration

### 1.1 Built-in Providers

SpecOvO embeds `@earendil-works/pi-ai`'s built-in catalog (**43 providers, 1,881 models**), including:

| Provider ID (`orchestrator.provider`) | Example Model IDs (`orchestrator.model`) | Default Ambient Env Var |
| --- | --- | --- |
| `anthropic` | `claude-sonnet-4-6`, `claude-opus-4-6` | `ANTHROPIC_API_KEY` |
| `openai` | `gpt-5`, `gpt-5-mini`, `gpt-4.1`, `gpt-4o` | `OPENAI_API_KEY` |
| `google` | `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-3.1-pro-preview` | `GEMINI_API_KEY` |
| `deepseek` | `deepseek-chat`, `deepseek-reasoner` | `DEEPSEEK_API_KEY` |
| `openrouter` | `anthropic/claude-sonnet-4.6`, `openai/gpt-5`, etc. | `OPENROUTER_API_KEY` |
| `moonshotai` / `moonshotai-cn` | Kimi / Moonshot catalog models | `MOONSHOT_API_KEY` |
| `minimax` / `minimax-cn` | MiniMax catalog models | `MINIMAX_API_KEY` |
| `kimi-coding` | Kimi Coding models | `KIMI_API_KEY` |
| `qwen-token-plan` / `qwen-token-plan-cn` | Qwen models | Provider API key |
| `zai` / `zai-coding-cn` | Z.ai / GLM models | `ZAI_API_KEY` |

Also included: `amazon-bedrock`, `azure`, `google-vertex`, `groq`, `mistral`, `xai`, `fireworks`, `together`, `cerebras`, `huggingface`, `nvidia`, `cloudflare-ai-gateway`, `vercel-ai-gateway`, `github-copilot`, `openai-codex`, and more.

To inspect the exact built-in model IDs for any provider on your machine:

```bash
node -e 'import("@earendil-works/pi-ai/providers/all").then(({ builtinModels }) => {
  const m = builtinModels();
  console.log(m.getModels("anthropic").map(x => x.id));
})'
```

### 1.2 Three Credential Resolution Methods

SpecOvO resolves Orchestrator credentials in the following priority order (secrets are **never** written into `.jsonc` files):

1. **Explicit `orchestrator.apiKeyEnvVar`** (recommended for servers):
   ```jsonc
   "orchestrator": {
     "provider": "anthropic",
     "model": "claude-sonnet-4-6",
     "apiKeyEnvVar": "SPECOVO_ANTHROPIC_KEY"
   }
   ```
   SpecOvO reads `process.env.SPECOVO_ANTHROPIC_KEY` exclusively in memory.

2. **Ambient provider environment variable**:
   Omit `apiKeyEnvVar` and export the provider's standard environment variable (e.g., `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`).

3. **Existing Pi CLI credentials (`~/.pi/agent/auth.json` or `$PI_CODING_AGENT_DIR/auth.json`)**:
   Omit `apiKeyEnvVar` when you have already signed into a provider with `pi` (including OAuth subscription logins for Anthropic Pro/Max, OpenAI ChatGPT, OpenRouter, etc.). SpecOvO reads `~/.pi/agent/auth.json` and serializes OAuth token refresh writes atomically per provider.

### 1.3 Custom Proxy `baseUrl` & Custom OpenAI-Compatible Endpoints

`orchestrator.baseUrl` works in two modes and is hot-reloaded on every turn when you edit `config.jsonc`:

#### Mode A: Override `baseUrl` on a Built-in Provider (Corporate Proxy / Relay)

```jsonc
"orchestrator": {
  "provider": "anthropic",
  "model": "claude-sonnet-4-6", // or a custom model alias served by your gateway
  "apiKeyEnvVar": "MY_PROXY_API_KEY",
  "baseUrl": "https://llm-gateway.internal.example.com"
}
```

SpecOvO rewrites the provider's `baseUrl` (preserving its native wire protocol such as `anthropic-messages` or `openai-responses`) and automatically synthesizes a model entry if your gateway uses a custom model alias.

#### Mode B: Custom Provider (OpenAI-Compatible Gateway, LiteLLM, SiliconFlow, Ollama, vLLM)

Use any custom `provider` name together with `baseUrl`:

```jsonc
// Example 1: Authenticated OpenAI-compatible gateway (LiteLLM / SiliconFlow / OneAPI)
"orchestrator": {
  "provider": "litellm",
  "model": "qwen3-235b-a22b",
  "apiKeyEnvVar": "LITELLM_API_KEY",
  "baseUrl": "https://litellm.internal.example.com/v1",
  "parameters": {
    "api": "openai-completions", // "openai-completions" (default) | "openai-responses" | "anthropic-messages"
    "contextWindow": 131072,
    "maxTokens": 16384,
    "reasoning": true
  }
}
```

```jsonc
// Example 2: Local keyless Ollama / vLLM server (omit apiKeyEnvVar)
"orchestrator": {
  "provider": "ollama",
  "model": "qwen3-coder:32b",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "parameters": {
    "contextWindow": 65536,
    "maxTokens": 8192
  }
}
```

### 1.4 `thinkingLevel`, `maxReworkRounds`, and `parameters`

| Field | Values / Type | Effect |
| --- | --- | --- |
| `orchestrator.thinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | Applied to both `Orchestrator` and spawned `Subagent` conversations (hot-reloaded per turn). |
| `orchestrator.maxReworkRounds` | Integer `1..10` (default `3`) | Maximum Coder -> Reviewer rework cycles before escalating to `blocked`. |
| `orchestrator.parameters.timeoutMs` | Positive integer | Per-request stream idle timeout (ms). |
| `orchestrator.parameters.maxRetries` | Integer `>= 0` | Provider SDK retry count per request attempt. |
| `orchestrator.parameters.maxRetryDelayMs` | Positive integer | Maximum backoff delay between retries (ms). |
| `orchestrator.parameters.cacheRetention` | `"none" \| "short" \| "long"` | Prompt cache retention hint for supporting providers. |
| `orchestrator.parameters.transport` | `"sse" \| "websocket" \| "websocket-cached" \| "auto"` | Wire transport preference for supporting providers. |
| `orchestrator.parameters.maxTurns` | Integer `>= 1` | Maximum tool rounds per Orchestrator turn. |
| `orchestrator.parameters.api` | `"openai-completions" \| "openai-responses" \| "anthropic-messages"` | Wire protocol for custom `baseUrl` providers (defaults to `"openai-completions"`). |
| `orchestrator.parameters.contextWindow` / `maxTokens` / `reasoning` | Integer / Integer / Boolean | Model metadata overrides for custom or aliased `baseUrl` models. |

> Run `specovo doctor` after changing `orchestrator` to verify that `(provider, model)`, `baseUrl`, and credentials resolve cleanly before starting the daemon.

---

## Part 2: Local Coding Agents (`claude`, `codex`, `agy`) & `Herdr`

### 2.1 Supported Engines & Interactive `Herdr` Launch

SpecOvO allowlists strictly three coding CLI engines: **`claude`**, **`codex`**, and **`agy`**.

Instead of non-interactive one-shot flags (`claude -p`, `codex exec`) or `tmux`, SpecOvO launches a task-scoped headless **`herdr server`** inside an outer Linux `bwrap` sandbox and drives persistent multi-turn interactive terminal panes via `herdr` CLI commands.

Each engine is launched with verified interactive flags and native CLI sandboxing enabled inside outer `bwrap`:

| Engine (`cli`) | Default Interactive Flags Injected by SpecOvO | Notes |
| --- | --- | --- |
| `claude` | `--session-id <uuid> --settings '{"sandbox":{"enabled":true}}' --permission-mode auto --add-dir <codeWt> --add-dir <specWt> --add-dir <artifacts> --add-dir <cliSkills>` | Plus `--model <preset.model>` and `preset.args`. |
| `codex` | `--no-alt-screen --no-daemon --sandbox workspace-write --ask-for-approval on-request -C <codeWt> --add-dir <specWt> --add-dir <artifacts> --add-dir <cliSkills>` | Plus `--model <preset.model>` and `preset.args`. |
| `agy` | `--no-server --sandbox --mode auto --add-dir <specWt> --add-dir <artifacts> --add-dir <cliSkills>` | Plus `--model <preset.model>` and `preset.args`. |

Non-interactive tokens (`-p`, `--print`, `exec`) are stripped automatically from `preset.args`. For every `Reviewer` run, session-continuation flags (`--resume`, `-r`, `--continue`, `-c`, `--session-id`, `--fork-session`, `--conversation`) are stripped and a brand-new blank `Herdr` pane + session UUID is created—even when `Coder` and `Reviewer` share the same preset.

### 2.2 Defining Presets in `config.jsonc`

```jsonc
"agents": {
  "cc": {
    "cli": "claude",
    "model": "claude-sonnet-4-6",
    "args": [],
    "description": "Claude Code balanced preset"
  },
  "cc-opus": {
    "cli": "claude",
    "model": "claude-opus-4-6",
    "args": ["--effort", "high"],
    "description": "Claude Code deep-reasoning preset"
  },
  "codex": {
    "cli": "codex",
    "model": "gpt-5-codex",
    "args": [],
    "envVars": ["OPENAI_API_KEY"],
    "description": "OpenAI Codex CLI preset"
  },
  "agy": {
    "cli": "agy",
    "args": [],
    "description": "Antigravity CLI preset"
  }
}
```

- **`envVars` (optional)**: Lists environment variable names required by that preset (for example `["OPENAI_API_KEY"]` or `["CLAUDE_CODE_USE_BEDROCK", "AWS_REGION"]`). `specovo doctor` verifies every declared `envVar` is set in the service environment without ever printing its value (`FAIL` if the preset is used by a project, `WARN` if unused).
- **Target project toolchains**: Because `bwrap` mounts the host filesystem `/` read-only, pre-install any language runtimes, package managers, or test binaries your target repositories need (`uv` / Python, `cargo` / Rust, Go, JDK, Playwright browsers, etc.) on the Linux host so `Coder` and `Reviewer` can run builds and live verifications inside `Herdr`.
- **Sandbox env sanitization**: `bwrap` strips Feishu secrets (`APP_SECRET`, `FEISHU_SECRET`, `LARK_SECRET`, `ENCRYPT_KEY`, `VERIFICATION_TOKEN`, and all configured `project.appSecretEnvVar`s) before spawning coding CLIs while preserving CLI login credentials and model API keys.

### 2.3 Three-Tier `Coder` & `Reviewer` Slot Inheritance

Effective execution slots resolve deterministically from local `.jsonc` truth:

```text
effectiveCoder    = task.coder    ?? project.defaults.coder
effectiveReviewer = task.reviewer ?? project.defaults.reviewer
```

1. **Tier 1 (`config.jsonc` `agents` / `SpecOvO Global Config` Base)** — Defines the pool of named presets (`cc`, `cc-opus`, `codex`, `agy`, etc.). Adding or renaming presets automatically updates dropdown options across every `Project Control Base`.
2. **Tier 2 (`projects/<id>/project.jsonc` `defaults` / `Project Config Table`)** — Sets per-project default `coder` and `reviewer` presets (editable by Project Maintainers).
3. **Tier 3 (`projects/<id>/state/<slug>.jsonc` / `Changes Flow Table`)** — Optional per-task `Coder` and `Reviewer` override for individual changes.

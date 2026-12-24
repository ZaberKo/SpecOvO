# Pi Coding Agent CLI (`harness: "pi"`)

## `Herdr` Launch Command

```bash
herdr --session specovo agent start <agentName> --kind pi --pane "<paneId>" -- \
  --no-mcp \
  <sessionFlags...> \
  <permissionFlags...> \
  --skill "$SPECOVO_SKILLS_DIR" \
  <modelFlags...> \
  <thinkingFlags...> \
  <args...>
```

## Field Translation

- **Session (`coder` vs. `reviewer`)**:
  - `coder`: default interactive session in `"$SPECOVO_HERDR_CODER_PANE_ID"` (`"$SPECOVO_HERDR_CODER_AGENT"`, or `--session-id <uuid>` when requested).
  - `reviewer`: **must** pass `--no-session` inside a brand-new blank Tab (`reviewer-r<N>`) in `"$SPECOVO_HERDR_WORKSPACE_ID"` (`"${SPECOVO_HERDR_REVIEWER_PREFIX}<N>"`) and omit `--continue`, `-c`, `--resume`, `-r`, `--session`, `--session-id`, and `--fork`.
- **`model`**:
  - When set: `--model "<model>"` (supports `"provider/id"` such as `"openai-codex/gpt-5"` or `"anthropic/claude-sonnet-4-6"`; omit if `args` already passes `--model` or `--provider`).
- **`thinkingLevel`** (omit if `args` already passes `--thinking` or embeds `:<thinking>` in `--model`):
  - Supported 1:1 values: `"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"` -> `--thinking <thinkingLevel>`.
- **`permission`** (omit if `args` already passes `--approve`, `-a`, `--no-approve`, or `-na`):
  - `"auto"` (default) | `"bypass"` -> `--approve`
  - `"ask"` -> `--no-approve`
- **`args`**:
  - Append directly at the end (stripping `-p` / `--print`; stripping continuation flags on `reviewer`). Explicit flags in `args` override any translated flag above.

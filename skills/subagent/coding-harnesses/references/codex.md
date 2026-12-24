# OpenAI Codex CLI (`harness: "codex"`)

## `Herdr` Launch Command

```bash
herdr --session specovo agent start <agentName> --kind codex --pane "<paneId>" -- \
  --no-alt-screen \
  <permissionFlags...> \
  -C "<worktree>" \
  --add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" \
  --add-dir "$SPECOVO_SKILLS_DIR" \
  <modelFlags...> \
  <thinkingFlags...> \
  <args...>
```

## Field Translation

- **Session (`coder` vs. `reviewer`)**:
  - Never pass `exec` (non-interactive). For `coder`, target `"$SPECOVO_HERDR_CODER_PANE_ID"` with agent name `"$SPECOVO_HERDR_CODER_AGENT"`. For `reviewer`, always create a brand-new blank Tab (`reviewer-r<N>`) inside `"$SPECOVO_HERDR_WORKSPACE_ID"`, target its `<reviewerPaneId>` with `"${SPECOVO_HERDR_REVIEWER_PREFIX}<N>"`, and omit `resume` / `--resume`.
- **`model`**:
  - When set: `--model "<model>"` (omit if `args` already passes `--model` or `-m`).
- **`thinkingLevel`** (omit if `args` already sets `model_reasoning_effort`):
  - `"minimal"` -> `-c 'model_reasoning_effort="minimal"'`
  - `"low"` -> `-c 'model_reasoning_effort="low"'`
  - `"medium"` -> `-c 'model_reasoning_effort="medium"'`
  - `"high"` | `"xhigh"` | `"max"` -> `-c 'model_reasoning_effort="high"'`
  - `"off"` or unset -> omit.
- **`permission`** (omit if `args` already passes `--sandbox`, `--ask-for-approval`, `--full-auto`, or `--dangerously-bypass-approvals-and-sandbox`):
  - `"auto"` (default) -> `--sandbox workspace-write --ask-for-approval never`
  - `"ask"` -> `--sandbox workspace-write --ask-for-approval on-request`
  - `"bypass"` -> `--dangerously-bypass-approvals-and-sandbox`
- **`args`**:
  - Append directly at the end (stripping `exec`; stripping continuation flags on `reviewer`). Explicit flags in `args` override any translated flag above.

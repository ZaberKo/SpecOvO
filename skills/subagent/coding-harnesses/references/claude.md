# Claude Code (`harness: "claude"`)

## `Herdr` Launch Command

```bash
herdr --session specovo agent start <agentName> --kind claude --pane "<paneId>" -- \
  <sessionFlags...> \
  <permissionFlags...> \
  --add-dir "<worktree>" \
  --add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" \
  --add-dir "$SPECOVO_SKILLS_DIR" \
  <modelFlags...> \
  <thinkingFlags...> \
  <args...>
```

## Field Translation

- **Session (`coder` vs. `reviewer`)**:
  - `coder`: target `"$SPECOVO_HERDR_CODER_PANE_ID"` with agent name `"$SPECOVO_HERDR_CODER_AGENT"` (optional `--session-id <uuid>` on initial start; omit on `reviewer`).
  - `reviewer`: **must** run in a brand-new blank Tab (`reviewer-r<N>`) inside `"$SPECOVO_HERDR_WORKSPACE_ID"` (`"${SPECOVO_HERDR_REVIEWER_PREFIX}<N>"`) with zero `--continue`, `-c`, `--resume`, `-r`, `--session-id`, or `--fork-session` flags.
- **`model`**:
  - When set: `--model "<model>"` (omit if `args` already passes `--model`).
- **`thinkingLevel`**:
  - `"minimal"` | `"low"` -> `--effort low`
  - `"medium"` -> `--effort medium`
  - `"high"` | `"xhigh"` | `"max"` -> `--effort high`
  - `"off"` or unset -> omit `--effort` (omit if `args` already passes `--effort`).
- **`permission`** (omit if `args` already passes `--permission-mode` or `--dangerously-skip-permissions`):
  - `"auto"` (default) -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode auto`
  - `"ask"` -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode default`
  - `"bypass"` -> `--dangerously-skip-permissions`
- **`args`**:
  - Append directly at the end (stripping `-p` / `--print`; stripping continuation flags on `reviewer`). Explicit flags in `args` override any translated flag above.

# Claude Code (`harness: "claude"`)

## `Herdr` Launch Command

```bash
herdr agent start <sessionName> --kind claude --pane "<paneId>" -- \
  <sessionFlags...> \
  <permissionFlags...> \
  --add-dir "<codeWorktree>" \
  --add-dir "<specWorktree>" \
  --add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" \
  --add-dir "$SPECOVO_SKILLS_DIR" \
  <modelFlags...> \
  <thinkingFlags...> \
  <args...>
```

## Field Translation

- **Session (`coder` vs. `reviewer`)**:
  - `coder`: optional `--session-id <uuid>` when starting a new tracked session; omit on `reviewer`.
  - `reviewer`: **must** run in a fresh blank pane with zero `--continue`, `-c`, `--resume`, `-r`, `--session-id`, or `--fork-session` flags.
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

# Antigravity CLI (`harness: "agy"`)

## `Herdr` Launch Command

```bash
herdr --session specovo agent start <agentName> --kind agy --pane "<paneId>" -- \
  --no-server \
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
  - Run with `cwd` set to `<worktree>`. For `coder`, target `"$SPECOVO_HERDR_CODER_PANE_ID"` with `"$SPECOVO_HERDR_CODER_AGENT"`. For `reviewer`, always create a brand-new blank Tab (`reviewer-r<N>`) inside `"$SPECOVO_HERDR_WORKSPACE_ID"` (`"${SPECOVO_HERDR_REVIEWER_PREFIX}<N>"`) and omit `--continue`, `-c`, `--resume`, `-r`, or `--conversation`.
- **`model`**:
  - When set: `--model "<model>"` (omit if `args` already passes `--model`).
- **`thinkingLevel`**:
  - When set and not `"off"`, append `--thinking "<thinkingLevel>"` only if supported by the installed `agy --help`; otherwise rely on `model` tier or `args`.
- **`permission`** (omit if `args` already passes `--mode` or `--sandbox`):
  - `"auto"` (default) -> `--sandbox --mode auto`
  - `"ask"` -> `--sandbox --mode ask`
  - `"bypass"` -> `--mode auto` (skipping inner `--sandbox` while outer Linux `bwrap` enforces kernel isolation)
- **`args`**:
  - Append directly at the end (stripping `-p` / `--print`; stripping continuation flags on `reviewer`). Explicit flags in `args` override any translated flag above.

---
name: coding-harnesses
description: >-
  Drive interactive Coder and fresh-tab Reviewer agents (codex, claude, agy, pi)
  inside this workflow's pre-provisioned Herdr workspace (`herdr --session
  specovo`), isolating strictly to `$SPECOVO_HERDR_WORKSPACE_ID` and applying
  SpecOvO-specific CLI caveats.
---

# Coding Harnesses (`Subagent` Playbook for `herdr --session specovo`)

Drive `Coder` and `Reviewer` inside your workflow's dedicated `Herdr` Workspace while translating `development.{coder,reviewer}` (plus any higher-priority user request from `Orchestrator`'s brief) into interactive CLI flags.

## 1. Pre-Provisioned Scope & Strict Non-Interference

> **External Supervisor Context (Overrides Upstream `herdr` Defaults)**: `$HERDR_ENV=1` and `$HERDR_SESSION=specovo` are set, while `$HERDR_WORKSPACE_ID` and `$HERDR_PANE_ID` are unset because you supervise from outside any Herdr pane. Always pass `--session "$HERDR_SESSION"` (`--session specovo`), **never** use `--current` or `pane split`, and **always** pass `--no-focus` when creating tabs.

Injected handles in your prompt and `bash` environment:
- `$SPECOVO_HERDR_WORKSPACE_ID` & `$SPECOVO_HERDR_WORKSPACE_LABEL` (`<project>/<workflow-slug>`) — **your ONLY allowed Workspace**.
- `$SPECOVO_HERDR_CODER_TAB_ID` (`coder`) & `$SPECOVO_HERDR_CODER_PANE_ID` — persistent primary `Coder` Tab and Pane.
- `$SPECOVO_HERDR_CODER_AGENT` & `${SPECOVO_HERDR_REVIEWER_PREFIX}<N>` — unique `<= 32`-char agent names across concurrent workflows.

**Boundaries**:
1. **Stay 100% Inside `$SPECOVO_HERDR_WORKSPACE_ID`**: `herdr --session specovo` is shared across all active projects and workflows. Always scope queries with `--workspace "$SPECOVO_HERDR_WORKSPACE_ID"` or your explicit `<paneId>` — never run unscoped global listings or touch/close any other workflow's workspace, tab, pane, or agent.
2. **Lifecycle Ownership**: Never run `herdr server stop`, `herdr session stop`, or `herdr workspace close` (SpecOvO closes your workspace automatically on `finish` / `abandon`).
3. **Fallback if `$SPECOVO_HERDR_WORKSPACE_ID` is Unset**: Check `herdr --session specovo status`; if the server is not running, ask `Orchestrator` via `send_message` to run `specovo-bot stage apply` first, otherwise run `herdr --session specovo workspace create --label "$SPECOVO_HERDR_WORKSPACE_LABEL" --cwd "<worktree>" --env "SPECOVO_PROOF_ARTIFACTS_DIR=$SPECOVO_PROOF_ARTIFACTS_DIR" --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" --no-focus`.

## 2. Two-Flow `Herdr` Playbook

### Flow A — `Coder` (Persistent `coder` Tab: `$SPECOVO_HERDR_CODER_PANE_ID`)

1. **Inspect `$SPECOVO_HERDR_CODER_PANE_ID`**:
   ```bash
   herdr --session specovo pane list --workspace "$SPECOVO_HERDR_WORKSPACE_ID"
   ```
   - **No `"agent"` (bare shell)**: `herdr --session specovo agent start "$SPECOVO_HERDR_CODER_AGENT" --kind <harness> --pane "$SPECOVO_HERDR_CODER_PANE_ID" -- <flags...>`
   - **`"idle"` / `"done"`**: Reuse live `Coder` directly so session context carries across rework rounds.
   - **`"working"`**: `herdr --session specovo agent wait "$SPECOVO_HERDR_CODER_PANE_ID" --timeout 300000` (never re-send a prompt on wait timeout while still `"working"`; if interrupting after user `[ Stop ]` or a Spec change, run `agent send-keys "$SPECOVO_HERDR_CODER_PANE_ID" esc` then `agent wait`).
   - **`"blocked"`** (`agent prompt` fails with `agent_blocked` at an interactive dialog): inspect `herdr --session specovo agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 80`, resolve from `<worktree>/spec/` (or ask `Orchestrator` via `send_message`), then answer via `pane send-text "$SPECOVO_HERDR_CODER_PANE_ID" "<answer>"` + `pane send-keys "$SPECOVO_HERDR_CODER_PANE_ID" enter` + `agent wait`.
2. **Prompt & Read (Keep `coder` Tab Open When Finished)**:
   ```bash
   herdr --session specovo agent prompt "$SPECOVO_HERDR_CODER_PANE_ID" "<prompt>" --wait --timeout 300000
   herdr --session specovo agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 140
   ```

### Flow B — `Reviewer` (Fresh Blank `reviewer-r<N>` Tab Inside `$SPECOVO_HERDR_WORKSPACE_ID`)

Run every `Verify` round `<N>` in a brand-new blank Tab inside `$SPECOVO_HERDR_WORKSPACE_ID` (never reuse `Coder`'s pane and never open a second Workspace):
```bash
herdr --session specovo tab create \
  --workspace "$SPECOVO_HERDR_WORKSPACE_ID" \
  --label "reviewer-r<N>" \
  --cwd "<worktree>" \
  --env "SPECOVO_PROOF_ARTIFACTS_DIR=$SPECOVO_PROOF_ARTIFACTS_DIR" \
  --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" \
  --no-focus
```
Start `${SPECOVO_HERDR_REVIEWER_PREFIX}<N>` on `.result.root_pane.pane_id` with **zero** session-continuation flags, run `agent prompt ... --wait --timeout 300000` and `agent read ... --source recent-unwrapped --lines 180`, then close **only** `.result.tab.tab_id` (`herdr --session specovo tab close "<reviewerTabId>"`).

## 3. Coding Agent Notes (SpecOvO-Specific Caveats Only)

1. **Shared Launch Rules (`args` Appended Last with Highest Conflict Precedence)**:
   - **Interactive TUI only**: Never pass one-shot non-interactive flags (`-p`, `--print`, `codex exec`).
   - **External directories**: Both `$SPECOVO_SKILLS_DIR` (`6` dev skills: `spec-apply`, `spec-verify`, etc.) and `$SPECOVO_PROOF_ARTIFACTS_DIR` (surviving screenshots/proofs) sit outside `<worktree>`, so expose them at launch.
   - **Fresh `Reviewer` isolation**: Strip all resume/continuation flags (`--continue`, `-c`, `--resume`, `-r`, `--session*`, `--fork*`, `--conversation`) on `Reviewer`.
   - **Precedence**: `User request > workflow override > project/global config.jsonc` (when switching `harness`, drop model IDs/flags belonging to another CLI). Translate `{ model, thinkingLevel, permission }` and append explicit `args` last so user `args` win on conflict.
2. **Per-Agent SpecOvO Caveats**:
   - **`codex` (`--kind codex`)**: Pass `--no-alt-screen` (required so `herdr agent read` captures full scrollback), `-C "<worktree>"`, and `--add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission`: `"auto"` -> `--sandbox workspace-write --ask-for-approval never`; `"ask"` -> `--sandbox workspace-write --ask-for-approval on-request`; `"bypass"` -> `--dangerously-bypass-approvals-and-sandbox`. `thinkingLevel`: `-c 'model_reasoning_effort="<minimal|low|medium|high>"'` (`xhigh`/`max` cap at `"high"`).
   - **`claude` (`--kind claude`)**: Pass `--add-dir "<worktree>" --add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission` inside `bwrap`: `"auto"` -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode auto`; `"ask"` -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode default`; `"bypass"` -> `--dangerously-skip-permissions`. `thinkingLevel`: `--effort <low|medium|high>` (`minimal` -> `low`; `xhigh`/`max` -> `high`).
   - **`agy` (`--kind agy`)**: Pass `--no-server` (headless CLI inside `bwrap`) and `--add-dir "<worktree>" --add-dir "$SPECOVO_PROOF_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission`: `"auto"` -> `--sandbox --mode auto`; `"ask"` -> `--sandbox --mode ask`; `"bypass"` -> `--mode auto` (outer `bwrap` enforces sandbox). Caveat: `agy` can report `idle` while internal background tasks/subagents are still running — inspect terminal output before concluding a turn finished.
   - **`pi` (`--kind pi`)**: Pass `--no-mcp` and `--skill "$SPECOVO_SKILLS_DIR"` (uses `--skill`, not `--add-dir`); on `Reviewer`, **must** pass `--no-session`. `permission`: `"auto"` | `"bypass"` -> `--approve`; `"ask"` -> `--no-approve`. `thinkingLevel`: 1:1 `--thinking <level>`.

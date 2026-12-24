---
name: coding-harnesses
description: >-
  Drive interactive Coder and fresh-tab Reviewer harnesses (claude, codex, agy,
  pi) inside this workflow's pre-provisioned Herdr workspace in `herdr --session
  specovo`, translating effective development.{coder,reviewer} configuration
  into exact CLI arguments while isolating strictly to `$SPECOVO_HERDR_WORKSPACE_ID`.
---

# Coding Harnesses (`Subagent` Playbook for `herdr --session specovo`)

Drive `Coder` and `Reviewer` inside your workflow's dedicated `Herdr` Workspace while translating `development.coder` / `development.reviewer` (plus any higher-priority user preference from `Orchestrator`'s task brief) into interactive CLI flags.

## 1. Pre-Provisioned Scope & Strict Neighbor Non-Interference

> **External Supervisor Override**: You supervise `herdr --session specovo` externally from outside any Herdr pane (`$HERDR_WORKSPACE_ID` and `$HERDR_PANE_ID` are unset). **Never** pass `--current`, **never** use `pane split` (each role uses its own full-width Tab), and **always** pass `--no-focus` when creating tabs.

SpecOvO pre-provisions your workflow's dedicated Workspace inside `herdr --session specovo` and injects its handles into your prompt and `bash` environment:

- `$HERDR_SESSION` (`specovo`) — pass `--session "$HERDR_SESSION"` (i.e. `--session specovo`) on every `herdr` command.
- `$SPECOVO_HERDR_WORKSPACE_ID` (e.g. `w1`) & `$SPECOVO_HERDR_WORKSPACE_LABEL` (`<project>/<workflow-slug>`) — **your ONLY allowed Workspace**.
- `$SPECOVO_HERDR_CODER_TAB_ID` (e.g. `w1:t1`, label `coder`) & `$SPECOVO_HERDR_CODER_PANE_ID` (e.g. `w1:p1`) — persistent primary `Coder` Tab and root Pane.
- `$SPECOVO_HERDR_CODER_AGENT` & `${SPECOVO_HERDR_REVIEWER_PREFIX}<N>` — globally unique `<= 32`-char agent names (`[a-z][a-z0-9_-]{0,31}`) that never collide across concurrent projects/workflows.

**Strict Non-Interference Rules**:
1. **Stay 100% Inside `$SPECOVO_HERDR_WORKSPACE_ID`**: `herdr --session specovo` is shared across multiple projects and workflows. Always scope inspection to `--workspace "$SPECOVO_HERDR_WORKSPACE_ID"` or your own `<paneId>`. **Never** run unscoped `herdr agent list` / `herdr pane list` / `herdr tab list` / `herdr workspace list` to browse other workflows, and **never** read, prompt, send keys to, focus, rename, or close any workspace, tab, pane, or agent outside `$SPECOVO_HERDR_WORKSPACE_ID`.
2. **Never Stop the Shared Session or Close Your Workspace**: Never run `herdr server stop`, `herdr session stop`, or `herdr workspace close` (SpecOvO closes your workspace automatically on `specovo-bot finish` or `[ Abandon ]`).
3. **Self-Healing Fallback**: Only if `$SPECOVO_HERDR_WORKSPACE_ID` is unset (e.g. `Orchestrator` forgot `specovo-bot stage apply`), check `herdr --session specovo status` — if the server is `not running`, message `Orchestrator` via `send_message` to run `specovo-bot stage apply` first; otherwise create your single workspace (`herdr --session specovo workspace create --label "$SPECOVO_HERDR_WORKSPACE_LABEL" --cwd "<worktree>" --env "SPECOVO_PROOF_ARTIFACTS_DIR=$SPECOVO_PROOF_ARTIFACTS_DIR" --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" --no-focus`) and use its returned `workspace_id` and `root_pane.pane_id`.

## 2. Minimal 2-Flow Execution Playbook

### Flow A — `Coder` (Persistent `coder` Tab: `$SPECOVO_HERDR_CODER_PANE_ID`)

1. **Check Your `coder` Pane State**:
   ```bash
   herdr --session specovo pane list --workspace "$SPECOVO_HERDR_WORKSPACE_ID"
   ```
   Locate `$SPECOVO_HERDR_CODER_PANE_ID` in `.result.panes`:
   - **No `"agent"` field (bare shell prompt — initial run or post-idle restart)**: Start `Coder` directly in `$SPECOVO_HERDR_CODER_PANE_ID`:
     ```bash
     herdr --session specovo agent start "$SPECOVO_HERDR_CODER_AGENT" \
       --kind <harness> \
       --pane "$SPECOVO_HERDR_CODER_PANE_ID" \
       -- <translated-flags...>
     ```
   - **`"agent_status"` is `"idle"` or `"done"`**: Reuse the live `Coder` pane directly so it retains full session context across rework rounds.
   - **`"agent_status"` is `"working"`**:
     - If waiting for the current task to finish: run `herdr --session specovo agent wait "$SPECOVO_HERDR_CODER_PANE_ID" --timeout 300000` (do **not** re-submit the prompt on a wait timeout while still `"working"`).
     - If redirecting `Coder` after a user `[ Stop ]` or changed Spec: send `herdr --session specovo agent send-keys "$SPECOVO_HERDR_CODER_PANE_ID" esc` (or `ctrl+c`) and `herdr --session specovo agent wait "$SPECOVO_HERDR_CODER_PANE_ID" --timeout 30000` until `"idle"`.
   - **`"agent_status"` is `"blocked"`**: Read terminal output (`herdr --session specovo agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 80`). Note that `agent prompt` rejects `blocked` panes with `agent_blocked`: once you have the answer (from `<worktree>/spec/` or after asking `Orchestrator` via `send_message`), deliver it via:
     ```bash
     herdr --session specovo pane send-text "$SPECOVO_HERDR_CODER_PANE_ID" "<answer>"
     herdr --session specovo pane send-keys "$SPECOVO_HERDR_CODER_PANE_ID" enter
     herdr --session specovo agent wait "$SPECOVO_HERDR_CODER_PANE_ID" --timeout 300000
     ```

2. **Prompt `Coder` & Read Result (Leave `coder` Tab Open When Done)**:
   ```bash
   herdr --session specovo agent prompt "$SPECOVO_HERDR_CODER_PANE_ID" "<prompt>" --wait --timeout 300000
   herdr --session specovo agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 140
   ```
   *(If `--timeout` expires while `agent get "$SPECOVO_HERDR_CODER_PANE_ID"` still shows `"working"`, loop `agent wait` — never re-send the prompt.)*

### Flow B — `Reviewer` (Fresh Blank `reviewer-r<N>` Tab Inside `$SPECOVO_HERDR_WORKSPACE_ID`)

Every `Verify` round `<N>` MUST run in a brand-new blank Tab inside `$SPECOVO_HERDR_WORKSPACE_ID` (never a separate Workspace, and never reusing `Coder`'s pane):

1. **Create Blank `reviewer-r<N>` Tab**:
   ```bash
   herdr --session specovo tab create \
     --workspace "$SPECOVO_HERDR_WORKSPACE_ID" \
     --label "reviewer-r<N>" \
     --cwd "<worktree>" \
     --env "SPECOVO_PROOF_ARTIFACTS_DIR=$SPECOVO_PROOF_ARTIFACTS_DIR" \
     --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" \
     --no-focus
   ```
   Parse `<reviewerTabId>` (`.result.tab.tab_id`) and `<reviewerPaneId>` (`.result.root_pane.pane_id`) from the JSON output.
2. **Start Fresh `Reviewer`, Prompt & Read**:
   ```bash
   herdr --session specovo agent start "${SPECOVO_HERDR_REVIEWER_PREFIX}<N>" \
     --kind <harness> \
     --pane "<reviewerPaneId>" \
     -- <translated-flags-with-zero-continuation...>
   herdr --session specovo agent prompt "<reviewerPaneId>" "<prompt>" --wait --timeout 300000
   herdr --session specovo agent read "<reviewerPaneId>" --source recent-unwrapped --lines 180
   ```
3. **Close ONLY `<reviewerTabId>` Once Read**:
   ```bash
   herdr --session specovo tab close "<reviewerTabId>"
   ```

## 3. Universal Harness Flag Translation Rules

1. **Precedence (`User Request > Workflow Override > Project config.jsonc > Global config.jsonc`)**:
   - Start from the effective `coder` or `reviewer` JSON in your system prompt; layer any natural-language user preference from `Orchestrator`'s brief on top (do not carry over model IDs or flags from a different harness when switching `harness`).
2. **Read Only the Single Matching Reference File**:
   - `claude` -> [references/claude.md](references/claude.md)
   - `codex` -> [references/codex.md](references/codex.md)
   - `agy` -> [references/agy.md](references/agy.md)
   - `pi` -> [references/pi.md](references/pi.md)
3. **Interactive Mode & Fresh `Reviewer` Session**:
   - Never pass non-interactive one-shot flags (`-p`, `--print`, `exec`).
   - On `Reviewer`, strip all continuation flags (`--continue`, `-c`, `--resume`, `-r`, `--session`, `--session-id`, `--fork`, `--fork-session`, `--conversation`) and pass `--no-session` for `pi`.
4. **Mount `$SPECOVO_SKILLS_DIR` (`6` Development Skills) & `args` Appended Last with Highest Conflict Precedence**:
   - Expose `$SPECOVO_SKILLS_DIR` (`--add-dir` or `--skill`) so `Coder` reads `spec-apply/SKILL.md` and `Reviewer` reads `spec-verify/SKILL.md`. Append user `args` verbatim at the end so explicit flags override translated defaults.

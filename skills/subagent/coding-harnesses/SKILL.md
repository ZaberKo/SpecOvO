---
name: coding-harnesses
description: >-
  Supervise interactive Coder and fresh-tab Reviewer sessions (codex, claude,
  agy, pi) inside this workflow's pre-provisioned Herdr workspace, enforcing
  strict `$SPECOVO_HERDR_WORKSPACE_ID` isolation and SpecOvO-specific CLI caveats.
---

# Coding Harnesses (`Subagent` Playbook for `Herdr`)

Supervise persistent `Coder` and fresh-tab `Reviewer` sessions inside your assigned `Herdr` workspace (`$SPECOVO_HERDR_WORKSPACE_ID`), translating effective `development.{coder,reviewer}` settings and any user overrides into interactive TUI launch flags.

## 1. Pre-Provisioned Scope & Strict Non-Interference

> **External Supervisor Context (Overrides Upstream `herdr` Defaults)**: `$HERDR_ENV=1` and `$HERDR_SESSION` (default `specovo`) are set in your environment, while `$HERDR_WORKSPACE_ID` and `$HERDR_PANE_ID` are unset because you supervise from outside any Herdr pane. Always pass `--session "$HERDR_SESSION"`, **never** use `--current` or `pane split`, and **always** pass `--no-focus` when creating tabs or workspaces.

Injected handles in your prompt and `bash` environment:
- `$SPECOVO_HERDR_WORKSPACE_ID` & `$SPECOVO_HERDR_WORKSPACE_LABEL` (`<project>/<workflow-slug>`) — **your ONLY allowed Workspace**.
- `$SPECOVO_HERDR_CODER_TAB_ID` (opaque tab ID, e.g. `w1:t1`, labeled `coder`) & `$SPECOVO_HERDR_CODER_PANE_ID` — persistent primary `Coder` Tab and root Pane.
- `$SPECOVO_HERDR_CODER_AGENT` & `${SPECOVO_HERDR_REVIEWER_PREFIX}<N>` (`<N>` = `1, 2, ...`) — unique `<= 32`-char agent names across concurrent workflows.
- `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`) — unified writable non-Git project artifacts directory visible to both `Subagent` (`read`/`write`/`bash`) and host `Herdr` panes, hosting `artifacts/<workflow-slug>/` (workflow proofs, review Markdowns & reviewer reports), `artifacts/attachments/` (staged Feishu conversation images & files), and `artifacts/tmp/` (cross-command temporary scratch files).

**Boundaries**:
1. **Expand Live Env Vars & Stay Inside `$SPECOVO_HERDR_WORKSPACE_ID`**: Always expand `"$SPECOVO_HERDR_WORKSPACE_ID"` and `"$SPECOVO_HERDR_CODER_PANE_ID"` from the live shell environment (never hardcode literal `w1:p1` remembered from an earlier turn, since `Herdr` reallocates IDs after idle reclamation). Always scope queries with `--workspace "$SPECOVO_HERDR_WORKSPACE_ID"` or your explicit `<paneId>` — never run unscoped global listings or inspect/touch/close any other workflow's workspace, tab, pane, or agent.
2. **Host `Herdr` vs. `Subagent` `bwrap` Boundary & Strict `<worktree>` Scope**: Your `bash` tool runs inside outer Linux `bwrap` with an ephemeral per-command `/tmp` `tmpfs`, whereas `herdr --session "$HERDR_SESSION"` panes run on the host under sanitized environments and each CLI's own native `--sandbox` flags (so `Herdr` commands require no extra `bwrap` wrapper or `/tmp` workaround). Consequently: (a) any file shared between `Subagent` and `Coder`/`Reviewer` MUST live in `<worktree>` or `$SPECOVO_ARTIFACTS_DIR` (`artifacts/<workflow-slug>/`, `artifacts/attachments/`, or `artifacts/tmp/`) — never `/tmp`; and (b) use `Herdr` panes **strictly** to launch and supervise interactive `Coder` / `Reviewer` sessions inside `<worktree>` — NEVER use a `Herdr` pane as a general-purpose host shell to bypass `Subagent`'s `bwrap` project boundaries.
3. **Lifecycle Ownership**: Never run `herdr server stop`, `herdr session stop`, or `herdr workspace close` (SpecOvO closes your workspace automatically on workflow `finish` / `abandon`).
4. **Self-Healing Fallback**: If `$SPECOVO_HERDR_WORKSPACE_ID` is unset, or `herdr --session "$HERDR_SESSION" status` shows the server is not running, ask `Orchestrator` via `send_message` to run `specovo-bot stage apply` (or `stage verify`) first so `Herdr` and all `$SPECOVO_HERDR_*` handles are provisioned, and end your turn. Only if `$SPECOVO_HERDR_WORKSPACE_ID` is set and the server is running, yet `herdr --session "$HERDR_SESSION" pane list --workspace "$SPECOVO_HERDR_WORKSPACE_ID"` reports the workspace missing (e.g. after idle reclamation), recreate it via `herdr --session "$HERDR_SESSION" workspace create --label "${SPECOVO_HERDR_WORKSPACE_LABEL:-<project>/<workflow-slug>}" --cwd "<worktree>" --env "SPECOVO_ACTIVE_SPEC_ROOT=${SPECOVO_ACTIVE_SPEC_ROOT:-<worktree>/spec}" --env "SPECOVO_ARTIFACTS_DIR=$SPECOVO_ARTIFACTS_DIR" --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" --no-focus` and use the returned `.result.workspace.workspace_id` and `.result.root_pane.pane_id`.

## 2. Two-Flow `Herdr` Playbook

Pass prompts via a single-quoted heredoc (`PROMPT=$(cat <<'EOF' ... EOF)`) so `bash` never evaluates Markdown backticks or `$VARS` inside the prompt text.

### Flow A — `Coder` (Persistent `coder` Tab: `$SPECOVO_HERDR_CODER_PANE_ID`)

1. **Inspect `$SPECOVO_HERDR_CODER_PANE_ID`**:
   ```bash
   herdr --session "$HERDR_SESSION" pane list --workspace "$SPECOVO_HERDR_WORKSPACE_ID"
   ```
   - **Post-Restart / Host-Reboot Restore (`resume_agents_on_restore = true`)**: After a service/host restart, `Herdr` restores the workspace and `coder` tab and auto-resumes hooked `Coder` CLIs into **`"idle"` waiting state** (never auto-continuing until you prompt it). Always expand fresh `$SPECOVO_HERDR_*` env vars and check `<worktree>` `git status` & `tasks.md` first: if `Coder` is still finishing startup/restore (`agent_not_ready`), wait briefly via `agent wait`; if `"idle"`, prompt `Coder` noting the restart interruption so it continues remaining tasks from current disk truth without redoing finished commits; if unhooked or `restore_error` left a bare shell, launch `Coder` via `agent start`.
   - **No `"agent"` (bare shell)**: If recovering mid-workflow, check `pane read` and `git status` first, then start `Coder` (if `agent start` returns `agent_not_ready` at a first-run startup dialog, resolve via `agent read` + `agent send-keys` + `agent wait` before prompting):
     `herdr --session "$HERDR_SESSION" agent start "$SPECOVO_HERDR_CODER_AGENT" --kind <harness> --pane "$SPECOVO_HERDR_CODER_PANE_ID" -- <flags...>`
   - **`"idle"` / `"done"`**: Reuse live `Coder` directly so context carries across rework rounds (if the user switched `coder.harness`, exit the old TUI cleanly before starting the new `<harness>`).
   - **`"working"` / `"unknown"`**: Inspect `agent get` / `agent read` and run `herdr --session "$HERDR_SESSION" agent wait "$SPECOVO_HERDR_CODER_PANE_ID" --timeout 300000` (never re-submit a prompt on wait timeout while still `"working"`; to interrupt after user `[ Stop ]` or a Spec change, run `agent send-keys "$SPECOVO_HERDR_CODER_PANE_ID" esc` then `agent wait`).
   - **`"blocked"`** (`agent prompt` rejects with `agent_blocked` at an interactive dialog): Read terminal output (`agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 100`). Use `agent send-keys` for key-driven TUI permission/menu selectors, or `pane send-text "$SPECOVO_HERDR_CODER_PANE_ID" "$ANSWER"` + `pane send-keys "$SPECOVO_HERDR_CODER_PANE_ID" enter` for free-text questions (answering from `<worktree>/spec/` and existing `<worktree>` conventions or instructing `Coder` to record minor repo-consistent defaults under `Implicit Decisions`, and asking `Orchestrator` via `send_message` only on material product/Spec forks or unapproved dependencies), followed by `agent wait`.
2. **Prompt Verbatim, Read & Verify Disk State (Keep `coder` Tab Open When Finished)**:
   ```bash
   PROMPT=$(cat <<'EOF'
   <coder task brief — on rework rounds, include Orchestrator's exact Must Fix / user feedback items and the $SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md path verbatim without paraphrasing>
   EOF
   )
   herdr --session "$HERDR_SESSION" agent prompt "$SPECOVO_HERDR_CODER_PANE_ID" "$PROMPT" --wait --timeout 300000
   herdr --session "$HERDR_SESSION" agent read "$SPECOVO_HERDR_CODER_PANE_ID" --source recent-unwrapped --lines 250
   ```
   Loop `agent wait` if `--timeout` expired while still `"working"`. Increase `--lines` if output was clipped, cross-check `tasks.md` + `git status --porcelain` (if `Coder` stopped in `"idle"` with a blocking prose question while `- [ ]` items remain, answer from `<worktree>/spec/` and existing `<worktree>` conventions or instruct `Coder` to apply a repo-consistent default under `Implicit Decisions`, escalating via `send_message` **with `Coder`'s exact blocking question verbatim** only on material product/Spec forks, then resume via `agent prompt`), and relay `Coder`'s commit SHAs, executed verification command results, and `Implicit Decisions:` **verbatim** to `Orchestrator` without lossy compression.

### Flow B — `Reviewer` (Fresh Blank `reviewer-r<N>` Tab Inside `$SPECOVO_HERDR_WORKSPACE_ID`)

Run every `Verify` round `<N>` (`1, 2, ...`) in a brand-new blank Tab inside `$SPECOVO_HERDR_WORKSPACE_ID` (never reuse `Coder`'s pane, never open a second Workspace, and never resume a half-run `Reviewer` after an interrupt/restart — if `herdr --session "$HERDR_SESSION" tab list --workspace "$SPECOVO_HERDR_WORKSPACE_ID"` shows any leftover `reviewer-r*` tab, close it via `tab close` first):
1. **Create Blank Tab**:
   ```bash
   herdr --session "$HERDR_SESSION" tab create \
     --workspace "$SPECOVO_HERDR_WORKSPACE_ID" \
     --label "reviewer-r<N>" \
     --cwd "<worktree>" \
     --env "SPECOVO_ACTIVE_SPEC_ROOT=$SPECOVO_ACTIVE_SPEC_ROOT" \
     --env "SPECOVO_ARTIFACTS_DIR=$SPECOVO_ARTIFACTS_DIR" \
     --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" \
     --no-focus
   ```
   Parse `<reviewerTabId>` (`.result.tab.tab_id`) and `<reviewerPaneId>` (`.result.root_pane.pane_id`) from JSON.
2. **Start Fresh `Reviewer` & Instruct Upfront Report File Persistence**: Run `herdr --session "$HERDR_SESSION" agent start "${SPECOVO_HERDR_REVIEWER_PREFIX}<N>" --kind <harness> --pane "<reviewerPaneId>" -- <flags...>` with **zero** session-continuation flags (resolving any startup `agent_not_ready` dialog via `agent send-keys` + `agent wait`), then submit `$PROMPT` via `herdr --session "$HERDR_SESSION" agent prompt "<reviewerPaneId>" "$PROMPT" --wait --timeout 300000` **explicitly instructing `Reviewer` upfront in `$PROMPT` to execute `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md` for Round `<N>` and write its complete structured report (including the trailing JSON block) to `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md`**. Never close the tab while `Reviewer` is still `"working"` or `"blocked"` — loop `herdr --session "$HERDR_SESSION" agent wait "<reviewerPaneId>" --timeout 300000` on timeouts, handle any TUI dialog if `"blocked"`, and fall back to `herdr --session "$HERDR_SESSION" pane read "<reviewerPaneId>"` if the agent process exited unexpectedly.
3. **Read Full Report from Disk & Relay Verbatim Before Closing Tab**: Read `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` via `read` (if `Reviewer` omitted the file, run `herdr --session "$HERDR_SESSION" agent read "<reviewerPaneId>" --source recent-unwrapped --lines 600` or prompt `Reviewer` before closing to write `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` so zero TUI scrollback lines are lost), run `herdr --session "$HERDR_SESSION" tab close "<reviewerTabId>"`, and return `Reviewer`'s verdict, **complete `Must Fix` / `Notes` / `notVerifiedBoundaries` / `implicitDecisions` items (preserving exact `file:line`, failing commands, and reproduction outputs) and the `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` path verbatim** to `Orchestrator` without paraphrasing or shortening findings.

## 3. Coding Agent Notes (SpecOvO-Specific Caveats Only)

1. **Shared Launch Rules (`args` Appended Last with Highest Conflict Precedence)**:
   - **Interactive TUI only**: Launch directly into the interactive session — never pass one-shot flags or subcommands (e.g. `-p`, `--print`, `codex exec`, `codex review`, or positional startup prompts).
   - **External directories**: `$SPECOVO_SKILLS_DIR` (`6` dev skills: `spec-apply`, `spec-verify`, etc.) and `$SPECOVO_ARTIFACTS_DIR` (`projects/<project>/artifacts/`, covering workflow proofs under `artifacts/<slug>/`, staged Feishu attachments under `artifacts/attachments/`, and temporary files under `artifacts/tmp/`) live outside `<worktree>`, so expose them at launch.
   - **Fresh `Reviewer` isolation**: Strip any resume/fork flags or subcommands (e.g. `--continue`, `-c`, `--resume`, `-r`, `--session*`, `--fork*`, `--conversation`, `codex resume|fork`, `claude --from-pr`) on `Reviewer`.
   - **Config precedence & CLI adaptability**: Precedence is `User request > workflow override > project/global config.jsonc` (when switching `harness`, drop flags or `provider/` model prefixes specific to another CLI — `pi` accepts `provider/model`, whereas `codex`/`claude`/`agy` take bare `--model <id>`). Translate `{ model, thinkingLevel, permission }`, append explicit `args` verbatim at the end so user flags win on conflict, and check `<harness> --help` once if an option is unfamiliar or rejected by a newer/older CLI release.
2. **Per-Agent SpecOvO Caveats**:
   - **`codex` (`--kind codex`)**: Pass `--no-alt-screen` (keeps inline scrollback readable by `herdr agent read`), `-C "<worktree>"`, and `--add-dir "$SPECOVO_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission`: `"auto"` -> `--sandbox workspace-write --ask-for-approval never`; `"ask"` -> `--sandbox workspace-write --ask-for-approval on-request`; `"bypass"` -> `--dangerously-bypass-approvals-and-sandbox`. `thinkingLevel`: `--config 'model_reasoning_effort="<none|minimal|low|medium|high|xhigh>"'` (use `--config` rather than `-c` so it never collides with `--continue`; map `max` -> `xhigh`, and omit or use `"none"` when `"off"`).
   - **`claude` (`--kind claude`)**: Pass `--add-dir "<worktree>" --add-dir "$SPECOVO_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission`: `"auto"` -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode auto`; `"ask"` -> `--settings '{"sandbox":{"enabled":true}}' --permission-mode manual` (or omit `--permission-mode`); `"bypass"` -> `--dangerously-skip-permissions`. `thinkingLevel`: `--effort <low|medium|high|xhigh|max>` (`minimal` -> `low`; omit when `"off"`).
   - **`agy` (`--kind agy`)**: Pass `--no-server` (embedded server mode) and `--add-dir "<worktree>" --add-dir "$SPECOVO_ARTIFACTS_DIR" --add-dir "$SPECOVO_SKILLS_DIR"`. `permission`: `"auto"` -> `--sandbox --mode auto`; `"ask"` -> `--sandbox` (default interactive prompts); `"bypass"` -> `--mode auto --dangerously-skip-permissions`. `thinkingLevel`: `--effort <none|low|medium|high|xhigh|max>` (`off` -> `none`, `minimal` -> `low`). Caveat: `agy` can report `idle` while internal background tasks or subagents are still running — inspect terminal output before concluding a turn finished.
   - **`pi` (`--kind pi`)**: Pass `--no-mcp` and `--skill "$SPECOVO_SKILLS_DIR"` (uses `--skill`, not `--add-dir`; `$SPECOVO_ARTIFACTS_DIR` is already accessible via its environment path). On `Reviewer`, **must** pass `--no-session`. Supports `provider/model` IDs natively, 1:1 `--thinking <off|minimal|low|medium|high|xhigh|max>`, and `--approve` (`"auto"`/`"bypass"`) vs `--no-approve` (`"ask"`, project-local `.pi` trust).

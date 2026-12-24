---
name: coding-harnesses
description: >-
  Translate SpecOvO's effective development.{coder,reviewer} configuration
  (harness, model, thinkingLevel, permission, args) into interactive Herdr CLI
  launch arguments inside the global `herdr --session specovo` session for
  claude, codex, agy, and pi. Read inside Subagent before starting a Coder or
  Reviewer pane via herdr.
---

# Coding Harnesses (`Subagent` Launch Translator for `herdr --session specovo`)

Translate the merged `development.coder` or `development.reviewer` JSON configuration (plus any higher-priority natural-language user preference passed in `Orchestrator`'s task brief) into exact interactive arguments inside the global **`herdr --session specovo`** session.

## Global `herdr --session specovo` Topology

1. **Always Target `--session specovo`**:
   - Pass `--session specovo` on every `herdr` command so all running projects and workflows appear together inside one unified host session (`herdr session attach specovo`).
2. **One `Workspace` per Workflow (`<project>/<workflow-slug>`)**:
   - Check `herdr --session specovo workspace list` first; if no workspace labeled `<project>/<workflow-slug>` exists yet, create one:
     ```bash
     herdr --session specovo workspace create \
       --label "<project>/<workflow-slug>" \
       --cwd "<worktree>" \
       --env "SPECOVO_PROOF_ARTIFACTS_DIR=<artifactsDir>" \
       --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" \
       --no-focus
     ```
   - Read `.result.workspace.workspace_id` (`w1`, `w2`, ...) and `.result.root_pane.pane_id` (`w1:p1`, ...) from the JSON response.
3. **`Coder` Tab vs. Brand-New Blank `Reviewer` Tab (Address by `pane_id`)**:
   - **`Coder`**: Run in the workflow workspace's primary `coder` pane (reusing it across incremental rework rounds when still alive).
   - **`Reviewer`**: Every verification round MUST create a **brand-new blank Tab** inside that workflow's workspace (`herdr --session specovo tab create --workspace "<workspaceId>" --label "reviewer-r<N>" --cwd "<worktree>" --env "SPECOVO_PROOF_ARTIFACTS_DIR=<artifactsDir>" --env "SPECOVO_SKILLS_DIR=$SPECOVO_SKILLS_DIR" --no-focus`), start `Reviewer` with zero session-continuation flags, read its output when finished, and close that temporary `reviewer-r<N>` tab (`herdr --session specovo tab close --tab "<tabId>"`).
   - Address live agents by their unique **`<paneId>`** (or a workflow-unique `<= 32`-char `<agentName>` such as `<slug>-coder` / `<slug>-rev-r1`) so parallel workflows in `specovo` never collide on agent names.

## Universal Flag Translation Rules

1. **Precedence (`User Request > Workflow Override > Project config.jsonc > Global config.jsonc`)**:
   - Start from the effective `coder` or `reviewer` JSON injected into your context (`{ "harness": "claude" | "codex" | "agy" | "pi", "model"?: "...", "thinkingLevel"?: "...", "permission": "auto" | "ask" | "bypass", "args": [...] }`).
   - Apply any explicit user override passed in `Orchestrator`'s task brief on top. When switching `harness` without specifying a new `model` or `args`, do **not** carry over a model ID or flags meant for the previous harness.
2. **Progressive Reference Loading**:
   - Read **only** the single reference file matching the effective `harness`:
     - `claude` -> [references/claude.md](references/claude.md)
     - `codex` -> [references/codex.md](references/codex.md)
     - `agy` -> [references/agy.md](references/agy.md)
     - `pi` -> [references/pi.md](references/pi.md)
3. **Interactive `Herdr` Mode Only**:
   - Never pass one-shot non-interactive flags (`-p`, `--print`, `exec`).
   - On `Reviewer`, always strip session-continuation flags (`--continue`, `-c`, `--resume`, `-r`, `--session`, `--session-id`, `--fork`, `--fork-session`, `--conversation`).
4. **Development Skills Mount (`$SPECOVO_SKILLS_DIR`, 6 Self-Contained Skills)**:
   - Expose `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`) to the harness (`--add-dir` or `--skill`) so `Coder` reads `spec-apply/SKILL.md` and `Reviewer` reads `spec-verify/SKILL.md` (alongside `blast-radius`, `benchmark-checklist`, `tdd`, and `fix-root-causes-and-clean`).
5. **`args` Appended Last with Highest Conflict Precedence**:
   - Append `args` verbatim at the end of the CLI arguments (after stripping forbidden non-interactive flags and stripping continuation flags on `Reviewer`). If `args` already specifies a flag (`--model`, `--permission-mode`, `--dangerously-skip-permissions`, `--sandbox`, `--ask-for-approval`, `--thinking`, `--effort`, `--mode`, `--approve`, `--no-approve`), omit the translated default for that flag.

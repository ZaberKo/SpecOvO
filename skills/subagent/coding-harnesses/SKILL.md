---
name: coding-harnesses
description: >-
  Translate SpecOvO's effective development.{coder,reviewer} configuration
  (harness, model, thinkingLevel, permission, args) into interactive Herdr CLI
  launch arguments for claude, codex, agy, and pi. Read ONLY inside Subagent
  before starting a Coder or Reviewer pane via herdr.
---

# Coding Harnesses (`Subagent` Launch Translator)

Translate the merged `development.coder` or `development.reviewer` JSON configuration (plus any higher-priority natural-language user override passed in `Orchestrator`'s task brief) into exact interactive arguments for `herdr agent start <sessionName> --kind <harness> --pane <paneId> -- ...`.

## Universal Translation Rules

1. **Precedence (`User Request > Task Override > Project config.jsonc > Global config.jsonc`)**:
   - Start from the TypeScript-merged effective `coder` or `reviewer` JSON injected into your context:
     `{ "harness": "claude" | "codex" | "agy" | "pi", "model"?: "...", "thinkingLevel"?: "...", "permission": "auto" | "ask" | "bypass", "args": [...] }`.
   - If `Orchestrator`'s task brief specifies an explicit user override (for example, switching `harness`, `model`, `thinkingLevel`, `permission`, or `args`), apply that override on top. If the override switches `harness` without specifying a new `model` or `args`, do **not** carry over a model ID or flags meant for the previous harness.
2. **Progressive Reference Loading**:
   - Read **only** the single reference file matching the effective `harness`:
     - `claude` -> [references/claude.md](references/claude.md)
     - `codex` -> [references/codex.md](references/codex.md)
     - `agy` -> [references/agy.md](references/agy.md)
     - `pi` -> [references/pi.md](references/pi.md)
3. **Interactive `Herdr` Mode Only**:
   - Never pass one-shot non-interactive flags (`-p`, `--print`, `exec`). Every harness runs interactively inside a `Herdr` terminal pane (`herdr workspace create` -> `herdr agent start` -> `herdr agent prompt`).
4. **Mandatory Fresh Blank Session for `Reviewer`**:
   - Every `Reviewer` run MUST allocate a brand-new `Herdr` workspace and pane (`reviewer-r<N>`) and MUST omit/strip any session-continuation flags (`--continue`, `-c`, `--resume`, `-r`, `--session`, `--session-id`, `--fork`, `--fork-session`, `--conversation`).
5. **Development Skills Mount (`SPECOVO_SKILLS_DIR`)**:
   - Expose `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`) to the harness (`--add-dir` or `--skill`) so `Coder` and `Reviewer` can read `live-verify`, `fix-root-causes-and-clean`, `tdd`, `blast-radius`, `benchmark-checklist`, `create-verification-skill`, and `maintain-verification-skill`.
6. **`args` Appended Last with Highest Conflict Precedence**:
   - Append `args` verbatim at the end of the CLI arguments (after stripping forbidden non-interactive `-p`/`--print`/`exec` tokens, and stripping continuation flags on `Reviewer`).
   - **Conflict rule**: Whenever `args` explicitly contains a flag that conflicts with a translated `model`, `thinkingLevel`, or `permission` flag (such as `--model`, `--permission-mode`, `--dangerously-skip-permissions`, `--sandbox`, `--ask-for-approval`, `--thinking`, `--effort`, `--mode`, `--approve`, `--no-approve`), **omit the translated default flag** so `args` takes highest precedence without duplicate-flag errors.

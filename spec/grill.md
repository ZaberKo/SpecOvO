# Grill: Shared Project `artifacts/tmp/` Scratch Guidance, Ephemeral `bwrap` `/tmp` & `run/` Control Socket

## Seed Intent

Keep `bwrap`'s clean per-command ephemeral `--tmpfs /tmp` without virtual `/tmp` path-mapping complexity, move `BotControlServer`'s Unix socket out of system `/tmp` into `SPECOVO_HOME/run/`, establish `projects/<project>/artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR`) as the shared project-level temporary directory across `Orchestrator`, `Subagent`, and `Herdr` coding harnesses (`claude`, `codex`, `agy`, `pi`), and explicitly document `bwrap`'s ephemeral `/tmp` semantics on the `bash` tool and agent prompts/skills.

## Settled Decisions

- **Keep Default Per-Command `--tmpfs /tmp` in `bwrap` (Zero Virtual `/tmp` Path Remapping)**: Do not bind host `/tmp` or introduce virtual `/tmp -> projects/<project>/tmp` path translation in `bwrap` / `SandboxedDurableExecutionEnv`. Keep `bwrap`'s native per-command `--tmpfs /tmp` isolation as-is.
- **[GLOBAL] Relocate `BotControlServer` Unix Socket to `SPECOVO_HOME/run/`**: Place `SPECOVO_BOT_SOCK` under `SPECOVO_HOME/run/` (`0600`, masked inside `bwrap` and single-file `--bind`-mounted strictly for `Orchestrator`, falling back to a `0700` short socket directory only if `SPECOVO_HOME` exceeds Unix `sun_path` length limits in deeply nested test paths) so core SpecOvO control sockets do not live in system `/tmp`.
- **[GLOBAL] Shared Per-Project `projects/<project>/artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR`)**: Auto-create `projects/<project>/artifacts/tmp/` (`0700`, outside Git and preserved across individual workflow `finish` / `Abandon`, with stale entries `> 24h` pruned on `SpecovoDaemon` startup). Because `projects/<project>/artifacts/` is already mounted writable across `Orchestrator` and `Subagent` (`bwrap` + `read`/`write`/`edit`), allow `artifacts/tmp/` (and `artifactsRootDir`) in `BotControlServer` (`specovo-bot card approval --file` & screenshot resolution) and expose `SPECOVO_SCRATCH_DIR=<projectDir>/artifacts/tmp` to `Herdr` workspaces/tabs (adding `--add-dir "$SPECOVO_SCRATCH_DIR"` in `coding-harnesses`).
- **Explicit `bwrap` Ephemeral-`/tmp` & `artifacts/tmp/` Prompt/Skill Guidance Across All 3 Actor Layers**:
  1. **`bash` Tool Description & `Orchestrator` / `Subagent` System Prompts (`durable-env.ts`, `prompts.ts`)**: Explicitly state that `bash` runs inside `bwrap` with an ephemeral per-command `tmpfs` at `/tmp` (wiped after each `bash` call and not shared with `read`/`write`/`edit` or subsequent commands), and instruct agents to place any cross-command or cross-tool temporary files in `<projectDir>/artifacts/tmp/` (and surviving workflow review JSONs / proofs in `artifacts/<workflow-slug>/`).
  2. **Workflow & Subagent Skills (`feishu-control`, `spec-plan`, `spec-bootstrap`, `workflow/spec-verify`, `spec-sync`, `coding-harnesses`)**: Replace `/tmp/review-*.json`, `/tmp/acceptance-*.json`, `/tmp/specovo-merge-*`, and `/tmp/<slug>-review-r<N>.md` examples with project `artifacts/<workflow-slug>/` and `artifacts/tmp/` (`$SPECOVO_PROOF_ARTIFACTS_DIR` / `$SPECOVO_SCRATCH_DIR`).
  3. **External `Herdr` Harness Development Skills (`skills/development/{spec-apply,spec-verify,blast-radius,benchmark-checklist}/SKILL.md`)**: Recommend `$SPECOVO_SCRATCH_DIR` (`artifacts/tmp/`, falling back to `/tmp` only when `$SPECOVO_SCRATCH_DIR` is unset outside SpecOvO) for scratch probes, disposable verification servers/PIDs, and temporary reports so host-executed `claude`/`codex`/`agy`/`pi` sessions also keep system `/tmp` clean.
- **[GLOBAL] Align `spec/` Wording for Host `herdr --session specovo` Execution**: Clarify in `spec/CONSTITUTION.md` and `spec/specs/execution/worktree-and-sandbox.md` that `Orchestrator` and `Subagent` run inside outer Linux `bwrap`, whereas the shared global `herdr --session specovo` server and its `Coder`/`Reviewer` CLI panes run on the host with sanitized environments and each CLI's own native sandbox flags.

## Open Frontier

- None.

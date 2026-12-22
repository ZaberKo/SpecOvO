# Delta: Outer `bwrap` Sandbox Mounts for Global `lark-home`, `.env` Masking & `skills/development`

## MODIFIED Requirements

### Unified Outer `bwrap` Sandbox Hosting Task-Scoped `Herdr` & Nested CLI Sandboxes

Every `pi-durable` agent (`Orchestrator` and generic `Subagent`) MUST execute shell commands through one unified `bash` tool wrapped in outer Linux `bwrap` configured with `--ro-bind / /`, `--bind /proc /proc` (preserving full `/proc` hierarchy without `unshare`-blocking `seccomp` filters), `--dev /dev`, writable `/tmp` scratch tmpfs, `--tmpfs` + `--remount-ro` masking all of `SPECOVO_HOME` (hiding `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `projects/*/config.jsonc`, `projects/*/project.jsonc`, `projects/*/state/`, `durable/`, and sibling worktrees) as well as unrelated project repositories and host `$HOME/.lark-cli` / `$HOME/.local/share/lark-cli`, and stripping `FEISHU_APP_SECRET` plus all secret patterns from external harness environments:
- **Internal `pi-durable` callers (`callerRole: "orchestrator" | "subagent_internal"`)**: Mount `SPECOVO_HOME/skills/workflow` (and `SPECOVO_HOME/skills/subagent` for `subagent_internal`) read-only, and bind the single global `SPECOVO_HOME/lark-home/` profile into `$HOME/.lark-cli` and `$HOME/.local/share/lark-cli` (or synthetic `/tmp/spv-home-*` when host directories are absent).
- **External `Herdr` harnesses (`callerRole: "subagent_cli"` / `Herdr` server hosting `claude`, `codex`, `agy`, `pi`)**: Mount **only** `SPECOVO_HOME/skills/development` read-only (`SPECOVO_SKILLS_DIR`), with zero visibility into `skills/workflow/`, `skills/subagent/`, `lark-home/`, or `.env`.

- **Scenario: External `Herdr` harness sees only `skills/development` while `.env` and `lark-home` stay masked**
  - **WHEN** `Herdr` runs `claude`, `codex`, `agy`, or `pi` inside outer `post_gate_1` `bwrap`
  - **THEN** `SPECOVO_HOME/skills/development` is readable inside the sandbox, while `SPECOVO_HOME/.env`, `SPECOVO_HOME/feishu.jsonc`, `SPECOVO_HOME/skills/workflow`, `SPECOVO_HOME/skills/subagent`, and `SPECOVO_HOME/lark-home` are inaccessible (`ENOENT`/`EROFS`) and `FEISHU_APP_SECRET` is absent from `env`.

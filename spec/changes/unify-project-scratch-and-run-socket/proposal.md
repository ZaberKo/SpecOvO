# Proposal: Unify Project Scratch Directory and Relocate Control Socket

## Why

Inside SpecOvO's outer Linux `bwrap` sandbox, `/tmp` is an ephemeral per-command `tmpfs`, so scratch files written to `/tmp` by a `bash` command vanish as soon as that command exits (breaking subsequent `read`/`write` or `specovo-bot card approval --file` calls), while `BotControlServer` previously placed its control Unix socket in system `/tmp`. This change preserves `bwrap`'s clean per-command `--tmpfs /tmp` without virtual path-remapping magic, relocates `BotControlServer`'s `0600` Unix socket to `SPECOVO_HOME/run/`, establishes `projects/<project>/artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR`, pruned past `24h` on startup and reserved from workflow slugs) as the shared project-level temporary directory across `Orchestrator`, `Subagent`, and host `Herdr` harnesses, and documents the `bwrap` vs. host-`Herdr` `/tmp` and sandbox boundaries across `bash` tool descriptions, prompts, and skills.

## Affected Capabilities

- `storage/config-and-state.md` (modified)
- `execution/worktree-and-sandbox.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `feishu/bot-and-thread-cards.md` (modified)
- `feishu/review-docs-and-approvals.md` (modified)

## Out of Scope

- Virtual `/tmp -> projects/<project>/tmp` path translation in `bwrap` or `SandboxedDurableExecutionEnv`, or bind-mounting host `/tmp` into `bwrap`.
- Changing the `15 / 10 / 6` skill namespace counts or modifying upstream extracted `herdr` or `lark-*` `SKILL.md` files.

## Global Updates

### spec/OVERVIEW.md

- **`## 2. Glossary`**:
  - Update **SpecOvO Service** and **Target Repository (`Target Code Repo`)** to note that `BotControlServer`'s turn-signed `0600` Unix socket resides under `SPECOVO_HOME/run/` and each project exposes a shared temporary scratch directory `projects/<project>/artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR`, pruned of entries older than `24h` on daemon startup).
  - Update **`Orchestrator`**, **`Subagent`**, and **`Coder` & `Reviewer` Slots** to note that `Orchestrator` and `Subagent` run inside outer Linux `bwrap` (with per-command ephemeral `--tmpfs /tmp` and shared project `artifacts/tmp/`), whereas `herdr --session specovo` and its `Coder`/`Reviewer` CLI panes execute on the Linux host under sanitized environments (`SPECOVO_ACTIVE_SPEC_ROOT`, `SPECOVO_SKILLS_DIR`, `SPECOVO_PROOF_ARTIFACTS_DIR`, `SPECOVO_SCRATCH_DIR`) and each CLI's own native sandbox flags.
- **`## 3. Capability Map`**:
  - Update `storage/config-and-state.md`, `execution/worktree-and-sandbox.md`, `agents/orchestrator-and-subagents.md`, `feishu/bot-and-thread-cards.md`, and `feishu/review-docs-and-approvals.md` blurbs to reflect `run/bot-*.sock`, shared `projects/<project>/artifacts/tmp/` (`$SPECOVO_SCRATCH_DIR`, `> 24h` startup pruning), and explicit `bwrap` vs. host `Herdr` scratch/sandbox boundaries.

### spec/CONSTITUTION.md

- **`## 2. Architectural & Security Boundaries` (`Decoupled SPECOVO_HOME Runtime...`)**:
  - Under `~/.specovo/run/`: include `BotControlServer`'s `0600` turn-signed Unix socket (`run/bot-<pid>-<rand>.sock`, masked by `SPECOVO_HOME` `tmpfs` and single-file `--bind`-mounted strictly for `Orchestrator` before `--remount-ro`, pruning dead-PID `bot-*.sock` files on startup and falling back to an owner-only `0700` `os.tmpdir()` subdirectory only when `SPECOVO_HOME` exceeds Unix `sun_path` length limits).
  - Under `projects/<project>/`: add `projects/<project>/artifacts/tmp/` (`0700` shared per-project scratch directory `$SPECOVO_SCRATCH_DIR` outside Git, reserved from workflow slugs, preserved across individual workflow `finish` / `Abandon`, and pruned of entries older than `24h` on `SpecovoDaemon` startup while leaving `projects/<project>/artifacts/<slug>/` untouched).
- **`## 2. Architectural & Security Boundaries` (`Lightweight Per-Project bwrap Isolation...`)**:
  - Clarify that internal `pi-durable` agents (`Orchestrator`, `Subagent`) execute inside outer Linux `bwrap` with native per-command ephemeral `--tmpfs /tmp` (zero virtual `/tmp` path remapping and zero host `/tmp` bind), whereas the shared global `herdr --session specovo` server and its interactive `Coder` / `Reviewer` CLI panes execute on the Linux host with sanitized environments (`SPECOVO_ACTIVE_SPEC_ROOT`, `SPECOVO_SKILLS_DIR`, `SPECOVO_PROOF_ARTIFACTS_DIR`, `SPECOVO_SCRATCH_DIR`) and each CLI's own native sandbox flags (`Subagent` uses `Herdr` strictly to drive `Coder` / `Reviewer` inside `<worktree>`, never as a general host shell to bypass `bwrap`).

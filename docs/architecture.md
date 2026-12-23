# Architecture, Sandbox & Operations Guide

## 1. Decoupled `SPECOVO_HOME` Directory Layout

All SpecOvO state lives under `SPECOVO_HOME` (default `~/.specovo`, mode `0700`). Target Code Repositories remain 100% untouched by SpecOvO platform files.

```text
~/.specovo/
├── .env                              # 0600 local-only secrets (FEISHU_APP_SECRET, API keys; never synced to Feishu)
├── auth.json                         # 0600 pi-ai OAuth credentials written by `specovo login`
├── feishu.jsonc                      # Global Feishu Bot connection, reposDir & globalAdmins
├── config.jsonc                      # Global default workflow.{orchestrator,subagent} & development.{coder,reviewer}
├── lark-home/                        # Single global 0700 encrypted `lark-cli` Bot profile
├── schemas/
│   ├── feishu.schema.json            # Generated JSON Schema Draft 2020-12
│   ├── config.schema.json            # Shared identically by global and per-project config.jsonc
│   ├── project.schema.json
│   └── task.schema.json
├── skills/
│   ├── workflow/                     # 7 workflow skills (6 `spec-*` + `feishu-control`) + 8 curated `lark-*` skills (Orchestrator sees all 15)
│   ├── subagent/                     # `herdr` + `coding-harnesses` (`references/{claude,codex,agy,pi}.md`)
│   └── development/                  # 7 engineering & verification skills mounted to `claude`/`codex`/`agy`/`pi`
├── run/
│   ├── specovo.pid                   # Exclusive daemon PID lock
│   └── daemon-status.json            # Live status snapshot read offline by `specovo status`
└── projects/
    └── <project>/
        ├── project.jsonc             # Project name, repo path, group chatId, synced maintainers/members, Cloud Docs & pinned Dashboard IDs
        ├── config.jsonc              # Optional per-project overrides (100% identical schema to ~/.specovo/config.jsonc)
        ├── MEMORY.md                 # Shared per-project team habits & branch conventions across all threads (Maintainer-writable, Member RO)
        ├── spec/                     # Single-trunk (`main`) standalone Git Spec Repo (OVERVIEW.md, CONSTITUTION.md, specs/, changes/)
        ├── state/
        │   └── <workflow-slug>.jsonc # Per-workflow ledger (stage, codeBaseRef/codeTargetBranch, coder/reviewer overrides, riskTier, approvals, SHAs)
        ├── durable/
        │   └── <base64url(threadId)>/main.jsonl   # Persistent per-thread pi-durable Orchestrator conversation
        └── worktrees/
            └── <change-slug>/
                ├── spec/             # Git worktree on branch `specovo/spec/<change-slug>`
                ├── code/             # Git worktree on branch `specovo/code/<change-slug>` (post-Gate-1 only)
                ├── artifacts/        # Surviving verification proofs (outside both Git trees)
                └── .runtime/         # Task-scoped `herdr` socket & state (bridged to short `/tmp/spv-<hash>`)
```

---

## 2. End-to-End Task Lifecycle

```text
  @<bot-name> in Feishu Project Group (or Global Admin mentioning `@<bot-name>` in a new group)
          │
          ▼
   [1. Intake & Spec]      Orchestrator runs `spec-grill` -> `spec-plan` in `worktrees/<slug>/spec/`
          │                (pre_gate_1 bwrap: Code worktree does NOT exist yet; Target Repo read-only)
          ▼
   [2. Gate 1 Approval]    Single-page folded Cloud Doc + Maintainer DM card (green / yellow / red risk audit)
          │                Maintainer highlights inline comments -> [Request Changes] -> Round 2+ folded diff
          │                Maintainer clicks [Approve] -> Spec commit SHA locked
          ▼
   [3. Spec-Apply]         Host provisions `worktrees/<slug>/code/` (`post_gate_1` bwrap + `herdr server`)
          │                Orchestrator honors any natural-language coder/reviewer request & spawns Subagent
          │                Subagent reads `coding-harnesses` -> drives interactive `claude`/`codex`/`agy`/`pi`
          │                Coder can pause via `ask_bot` -> Orchestrator asks human in Feishu -> replies/steers
          ▼
   [4. Spec-Verify]        Orchestrator spawns verification Subagent -> opens BRAND-NEW blank Reviewer pane
          │                Audits Spec ledger + runs live app/CLI verification + saves proofs to `artifacts/`
          │                If Must Fix > 0 -> Orchestrator semantically evaluates progress & dispatches rework
          ▼
   [5. Gate 2 Approval]    Outcome Cloud Doc (behavior summary, uploaded screenshots/proofs, review verdict)
          │                + Maintainer DM approval card
          ▼
   [6. Spec-Sync & Merge]  `post_gate_2_sync` bwrap: Orchestrator semantically merges delta specs into living
                           `spec/`, archives `changes/<slug>/`, then host executes serialized Spec-first merge
                           into both `Spec Repo` and `Target Code Repo` base branches, syncs Cloud Docs, and
                           cleans up worktrees (with Maintainer one-click paired `git revert` if needed).
```

---

## 3. Outer `bwrap` Sandbox Isolation Matrix

Every shell command executed by `Orchestrator`, `Subagent`, and task-scoped `Herdr` harnesses runs inside Linux `bubblewrap` (`--die-with-parent`, `--ro-bind / /`, full `/proc` preserved for nested harness sandboxes, entire `SPECOVO_HOME` masked with read-only `tmpfs` hiding `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `projects/*/project.jsonc`, `projects/*/state/`, and `durable/`, sibling repositories masked read-only, and `FEISHU_APP_SECRET` stripped).

| Stage | Target Repo Main Checkout | `worktrees/<slug>/spec/` | `worktrees/<slug>/code/` | `artifacts/` & `.runtime/` |
| --- | --- | --- | --- | --- |
| `read_only` | Read-only | Read-only | Read-only (if exists) | Not mounted |
| `pre_gate_1` | Read-only | Writable (`changes/<slug>/` guarded) | Does not exist | Not mounted |
| `post_gate_1` | Read-only | Writable (`changes/<slug>/tasks.md` & Bot revisions; living `spec/` & `CONSTITUTION.md` hard-guarded) | Writable | Writable |
| `post_gate_2_sync` | Read-only | Writable (full `spec-sync` allowed) | Writable (if exists) | Writable |

**Actor-scoped mounts (`callerRole`):**
- `orchestrator`: Read-only `SPECOVO_HOME/skills/workflow/` (`14` skills) + read-write global `SPECOVO_HOME/lark-home/`.
- `subagent_internal`: Read-only `SPECOVO_HOME/skills/workflow/` + `SPECOVO_HOME/skills/subagent/` (`12` visible skills via extension scoping) + read-write global `SPECOVO_HOME/lark-home/`.
- `subagent_cli` (external `claude` / `codex` / `agy` / `pi` inside `Herdr`): Read-only `SPECOVO_HOME/skills/development/` (`7` skills via `SPECOVO_SKILLS_DIR`); **zero** access to `skills/workflow/`, `skills/subagent/`, `lark-home/`, or `.env`.

---

## 4. Native CardKit 2.0 Control Panels & Local-First `.jsonc` Persistence

Local `.jsonc` files are always the authoritative source of truth. Machine-synced group rosters and pinned Dashboard Card IDs update only `feishu.jsonc` and `projects/<project>/project.jsonc`, preserving user comments in `config.jsonc`. Sandboxed AI agents remain kernel-isolated (`bwrap --tmpfs`) from persistent configs, while authenticated `card.action.trigger` callbacks in deterministic backend TypeScript power three native in-chat CardKit 2.0 panels:

1. **Global Config Card** (summoned naturally in Bot DM -> `~/.specovo/config.jsonc`, `globalAdmins`-only): Unified 4-role single-form editor (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) with one `[ Save ]` submit button, searchable `provider/model` dropdowns for `Orchestrator`/`Subagent` enumerated strictly from providers authenticated in `auth.json` (`~/.specovo/auth.json` + `~/.pi/agent/auth.json`), free-text `Model` + `Harness`/`Thinking Level`/`Permission`/`Args` for `Coder`/`Reviewer`, and bordered `[ Refresh ]`, `[ + Advanced ]`, and 1-click inheritance reset buttons.
2. **Project Config Card** (summoned naturally via `@<bot-name>` or Dashboard `[ Project Config ]` -> `projects/<project>/config.jsonc`, `Maintainer`-only): Identical unified 4-role single-form editor persisting only overridden roles while keeping untouched roles inherited, with 1-click `[ Reset to Global ]`.
3. **Project Workflows Dashboard Card** (auto-maintained pinned card per bound group + summoned naturally via `@<bot-name>`): `Active` / `Awaiting Approval` / `History` tabs with 5-item pagination, Review Cloud Doc links, `Maintainer`-only `[ Send Approval Card ]` (routing approvals through 3-tier anti-rubber-stamp DM cards), in-card confirmed `[ Abandon ]`, and `Maintainer`-only 2-step confirmed paired `git revert`.

---

## 5. Operations & Troubleshooting

### Running as a `systemd` User Service

Because SpecOvO automatically loads `0600` `~/.specovo/.env` at startup (with explicit `Environment` / `EnvironmentFile` values taking precedence), a `systemd` unit stays minimal:

```ini
# ~/.config/systemd/user/specovo.service
[Unit]
Description=SpecOvO Spec-as-Source Service
After=network-online.target

[Service]
Type=simple
ExecStart=/path/to/node /path/to/SpecOvO/dist/cli/bin.js start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now specovo.service
journalctl --user -u specovo.service -f
```

### Common `specovo doctor` Issues & Fixes

| Symptom | Cause | Fix |
| --- | --- | --- |
| `feishu.jsonc` or `Global Feishu Bot appSecret [FAIL]` | Global Bot not configured yet | Run `specovo setup` to write `feishu.jsonc` and `0600` `~/.specovo/.env`. |
| `Local secrets file (.env) [FAIL]` | `.env` or `auth.json` is group/world-readable | Run `chmod 600 ~/.specovo/.env ~/.specovo/auth.json`. |
| `bwrap: Creating new namespace failed` / AppArmor error on Ubuntu 24.04+ | `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged `bwrap` | Install an AppArmor profile for `/usr/bin/bwrap` or configure `sysctl`; re-run `specovo doctor`. |
| `Node.js runtime [FAIL]` | Host Node.js is `< 26.0.0` | Install Node.js 26+ (`fnm install 26 && fnm use 26`), or pass `--allow-node24` for Node 24/25 dev hosts. |
| `Orchestrator model` / `Subagent model [FAIL]` | Unknown `provider`/`model` or missing credentials | Run `specovo login <provider>`, save the API key in `~/.specovo/.env`, or set `baseUrl` for custom gateways. |
| `herdr` not found on `PATH` | `herdr` binary missing or `~/.local/bin` not on `PATH` | Run `curl -fsSL https://releases.herdr.dev/app/install.sh \| sh` and add `~/.local/bin` to `PATH`. |
| Coding harness (`claude`/`codex`/`agy`/`pi`) `[FAIL]` | Referenced harness binary is not on `PATH` | Install the CLI on `PATH` and sign in ahead of time (`claude login`, `codex login`, `agy`, `pi /login`). |

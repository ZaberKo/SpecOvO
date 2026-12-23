# Architecture, Sandbox & Operations Guide

## 1. Storage Layout: Native In-Repo `<repo>/spec/` & Decoupled `SPECOVO_HOME`

SpecOvO stores all platform runtime state under `SPECOVO_HOME` (default `~/.specovo`, mode `0700`), while **`<repo>/spec/` lives natively inside each target code repository** (`~/specovo-repos/<project>/spec/` or custom `repoPath`). Standalone `~/.specovo/projects/<project>/spec/` repos, legacy `~/.specovo/state/`, and nested dual worktrees are retired.

```text
~/specovo-repos/<project>/            # Target Code Repo (single Git tree)
├── spec/                             # Authoritative Spec-as-Source ledger (OVERVIEW.md, CONSTITUTION.md, specs/, changes/, changes/archive/)
└── <project source code...>          # Zero SpecOvO runtime metadata files

~/.specovo/                           # SPECOVO_HOME (0700)
├── .env                              # 0600 local-only secrets (FEISHU_APP_SECRET, API keys; never synced to Feishu)
├── auth.json                         # 0600 pi-ai OAuth credentials written by `specovo login`
├── feishu.jsonc                      # Global Feishu Bot connection, reposDir & globalAdmins
├── config.jsonc                      # Global default workflow & development settings (incl. idle timeouts)
├── lark-home/                        # Single global 0700 encrypted `lark-cli` Bot profile
├── durable/                          # Non-project pi-durable conversations (replaces legacy ~/.specovo/state/)
│   ├── dm/<base64url(openId)>/       # Global Admin Bot DM sessions
│   └── unbound/<base64url(chat:tid)>/# Ephemeral pre-init unbound-group scratch sessions (cleaned up on init)
├── schemas/
│   ├── feishu.schema.json            # Generated JSON Schema Draft 2020-12
│   ├── config.schema.json            # Shared identically by global and per-project config.jsonc
│   ├── project.schema.json
│   └── task.schema.json
├── skills/
│   ├── workflow/                     # 7 workflow skills + 8 curated `lark-*` skills (Orchestrator sees all 15)
│   ├── subagent/                     # `herdr` + `coding-harnesses` (`references/{claude,codex,agy,pi}.md`)
│   └── development/                  # 5 general engineering & verification skills mounted to Coder/Reviewer
├── run/
│   ├── specovo.pid                   # Exclusive daemon PID lock
│   └── daemon-status.json            # Live status snapshot read offline by `specovo status`
└── projects/
    └── <project>/
        ├── project.jsonc             # repoPath, chatId, synced maintainers/members, cloudDocsRootToken, dashboard & boardDocToken/boardChatTabId
        ├── config.jsonc              # Optional per-project overrides (identical schema to ~/.specovo/config.jsonc)
        ├── MEMORY.md                 # Shared per-project team habits & branch conventions across threads (writable inside project bwrap)
        ├── state/
        │   └── <workflow-slug>.jsonc # Portable per-workflow ledger (zero hardcoded host worktree paths)
        ├── durable/
        │   └── <base64url(threadId)>/# Per-thread pi-durable Orchestrator conversation (read-only inside project bwrap)
        ├── worktrees/
        │   └── <workflow-slug>/      # Flattened single Git worktree on branch `specovo/<workflow-slug>` (contains <worktree>/spec/ + code)
        └── artifacts/
            └── <workflow-slug>/      # Surviving verification screenshots & proofs (outside Git so `git status` stays clean)
```

---

## 2. End-to-End Workflow Lifecycle

Workflows are driven explicitly by `Orchestrator` through the 4 flat internal `specovo-bot` commands (`status`, `card <config|dashboard|approval>`, `init`, `start`) and structured system wake events—with **zero post-turn disk-sniffing** and **zero magic JSON sentinel blocks** in chat replies.

```text
  @<bot-name> in Feishu Project Group (or Group Maintainer mentioning `@<bot-name>` in an unbound group)
          │
          ▼
   [1. Start & Spec]       `specovo-bot start <slug> [--base <ref>]` provisions flattened
          │                `projects/<project>/worktrees/<slug>/` on `specovo/<slug>` + sibling `artifacts/<slug>/`.
          │                Orchestrator runs `spec-bootstrap`/`spec-grill` -> `spec-plan` in `<worktree>/spec/`.
          ▼
   [2. Plan Approval]      Orchestrator runs `specovo-bot card approval --phase plan --file <json>`
          │                -> publishes single-page folded Plan Review Cloud Doc + in-thread TextFold Approval Card.
          │                Maintainer ticks yellow items & clicks [ Approve ] -> wakes Orchestrator with
          │                `[System Approval Verified]` (or inline [ Submit Changes ] / thread chat -> next round supersedes).
          ▼
   [3. Spec-Apply]         Orchestrator spawns async Subagent driving interactive Coder (`claude`/`codex`/`agy`/`pi`)
          │                inside task-scoped `Herdr` pane in `worktrees/<slug>/` (1 live `ThreadProgressCard`).
          │                Coder can pause via `ask_bot`; mid-run tweaks steer live via `steer_subagent`.
          ▼
   [4. Spec-Verify]        Orchestrator spawns a brand-new blank-context Subagent -> fresh blank Reviewer pane
          │                using `live-verify` (real headless browser + console checks + screenshots for Web/UI)
          │                writing proofs to `artifacts/<slug>/`. Reworks incrementally if Must Fix > 0.
          ▼
   [5. Acceptance]         Orchestrator runs `specovo-bot card approval --phase acceptance --file <json>`
          │                -> single-page Acceptance Cloud Doc (with uploaded proofs) + in-thread Approval Card.
          ▼
   [6. Spec-Sync & Merge]  On `[System Approval Verified]` (`phase: "acceptance"`), Orchestrator runs `spec-sync`
                           in `<worktree>/spec/`, commits, and host performs a serialized single-repo `--no-ff` merge
                           onto `codeTargetBranch` (direct checkout or temp merge worktree; preserves `specovo/<slug>` if
                           detached), refreshes Cloud Docs + `chat_tab` Board Doc, and cleans up `worktrees/<slug>/`.
```

- **Mid-run preservation**: Incremental revisions and `steer_subagent` preserve `worktrees/<slug>/` and existing commits. Only `[ Abandon & Close ]` or final merge removes the worktree.
- **Single-repo atomic `git revert`**: `Maintainer`-only 2-step `[ Revert ]` on the Dashboard Card runs `git revert -m 1 <codeCommitSha>` on `codeTargetBranch`, reverting both code and `<repo>/spec/` in one commit (aborting cleanly on conflict).

---

## 3. Lightweight Per-Project `bwrap` Sandbox & Tool Surface

SpecOvO retires the old 4-stage write ceilings (`read_only` / `pre_gate_1` / `post_gate_1` / `post_gate_2_sync`), per-sender mount toggling, and `pre-sync-guard` Git-diff file restoration. Every `Orchestrator`, `Subagent`, and task-scoped `Herdr` process runs inside a single clean per-project Linux `bubblewrap` boundary (`--die-with-parent`, `--ro-bind / /`, full `/proc`, writable `/tmp`, global `SPECOVO_HOME` secrets/configs/`durable/`/`run/` and sibling projects/repos masked via `--tmpfs`, `FEISHU_APP_SECRET` stripped):

| Resource | Project `bwrap` Mount | Purpose |
| --- | --- | --- |
| `project.repoPath` | Read-write (`--bind`) | Target repo source code and `<repo>/spec/` |
| `projects/<project>/` | Read-write (`--bind`) | Free reads/writes to `MEMORY.md`, `worktrees/<slug>/`, and `artifacts/<slug>/` |
| `projects/<project>/{project.jsonc, config.jsonc, state/, durable/}` | **Read-only (`--ro-bind`)** | Agents inspect history, config, and workflow state without tampering with RBAC, overrides, or JSONL ledgers |
| Global `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `~/.specovo/durable/`, sibling projects | Masked (`--tmpfs`) | Strictly isolated across projects and hidden from agents |

Non-project turns (`Global Admin` DM or pre-init unbound groups) mount **no** project directories.

**Unshackled actor tools & credential scoping (`callerRole`):**
- `orchestrator` (**`15`** skills): Full `read`, `write`, `edit`, project-scoped `bwrap` `bash`, `spawn_subagent`, `reply_subagent`, `steer_subagent`, global `SPECOVO_HOME/lark-home/`, and turn-signed `specovo-bot` Unix socket.
- `subagent_internal` (**`12`** skills): Full `read`, `write`, `edit`, project-scoped `bwrap` `bash`, `ask_bot`, `report_progress`, global `SPECOVO_HOME/lark-home/`, and task-scoped `Herdr` socket (`specovo-bot` omitted).
- `subagent_cli` (**`5`** skills, external `claude` / `codex` / `agy` / `pi` inside `Herdr`): Mounts **only** read-only `SPECOVO_HOME/skills/development/` (`SPECOVO_SKILLS_DIR`), with zero access to `skills/workflow/`, `skills/subagent/`, `lark-home/`, `specovo-bot`, or `.env`.

**True-idle reclamation:**
- `workflow.idleTimeoutMinutes` (default `30`, `0` disables): Evicts idle `pi-durable` sessions from RAM only when zero foreground turns and zero async `Subagent`/`Herdr` runs are active; reloads seamlessly from `durable/` on the next reply.
- `development.herdrIdleTimeoutMinutes` (default `15`, `0` disables): Stops and disposes idle task-scoped `Herdr` daemon/pane processes to reclaim host memory; transparently restarts if later rework requires it.

---

## 4. 3-Role Governance, Linear-Grade 5 Cards & Authentic TextFold UX

All permission gates run as deterministic backend TypeScript `operator.open_id` checks (zero prompt-injected RBAC):

- **`Global Admin`** (`feishu.jsonc` `globalAdmins`): Bot DM (`/claim <token>`, `Global Config Card`, global status).
- **Group `Maintainer`** (Feishu Group Owner + Group Admins, queried live even in unbound groups): Unbound-group `init`, `Project Config Card` edits, Approval Card `[ Approve ]`, and Dashboard `[ Revert ]`.
- **Group `Member`**: Equal trusted developer in bound-group sub-threads.

**Five Linear-grade CardKit 2.0 cards (`"schema": "2.0"`, rounded bordered `interactive_container`, low-saturation `text_tag` pills, `ud_icon` icons, `column_set` alignment, `notation` metadata):**

1. **`StreamingReplyCard`**: Auto-collapsing thinking/tool step header plus authentic `fold.ts` Markdown AST folding. Replies with `>= 80` weighted reading words and `>= 25%` hidden expose `[ Gist | Points | Brief | Full ]` zoom callbacks in-place; short replies stay unadorned `Full`.
2. **`ConfigCard` (`Global` & `Project`)**: Unified 4-role single form (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) with `auth.json`-filtered `provider/model` dropdowns and expandable Advanced `idleTimeoutMinutes` / `herdrIdleTimeoutMinutes` inputs. `Global Config Card` runs in Bot DM (`Global Admin`-only -> `~/.specovo/config.jsonc`); `Project Config Card` replies in bound-group sub-threads (`reply_in_thread: true`, `Maintainer`-only -> `projects/<project>/config.jsonc`).
3. **`ProjectDashboardCard`**: Pinned per bound group + on-demand; rounded bordered workflow rows with `Active` / `Awaiting Approval` / `History` pills, `[ Full Screen ↗ ]` linking the auto-synced **Project Board Cloud Doc** mounted on the group's top **`chat_tab`** (`boardDocToken` / `boardChatTabId`), `[ Abandon ]`, and `Maintainer`-only 2-step single-repo `[ Revert ]`.
4. **`ThreadProgressCard`**: Single in-place status container with ~30s elapsed heartbeat, collapsible `tasks.md` checklist from `worktrees/<slug>/spec/changes/<slug>/tasks.md`, `[ Abandon & Close ]`, and `[ Retry ]`.
5. **`ApprovalCard` (in-thread)**: Separate in-thread timeline instances for `plan` and `acceptance`, driven alongside the single-page folded Review Cloud Doc from one `--file <json>` `ReviewSubmissionSchema` payload; built-in TextFold zoom (`[ Points | Brief | Full ]`, defaulting to risk-asymmetric `Brief` while preserving ticked `🟡` `checker` state), `Maintainer`-only `[ Approve ]` waking `Orchestrator` (`[System Approval Verified]`), inline feedback `input` + `[ Submit Changes ]` bundling Cloud Doc selection comments (`[System Revision Requested]`), and automatic in-place `Superseded by Round <N>` locking when a new round replaces an unapproved card.

---

## 5. Cross-Server Migration & Operations

### Migrating SpecOvO to Another Server

Because `state/<slug>.jsonc` stores zero hardcoded host worktree paths:

1. Copy `~/.specovo/` (`SPECOVO_HOME`) and `~/specovo-repos/` (`reposDir`) to the new Linux host (preserving `0600` on `.env` and `auth.json`).
2. If the host path to any repository changed, update `repoPath` in `projects/<project>/project.jsonc` (and `reposDir` in `feishu.jsonc` if applicable).
3. Start SpecOvO (`pnpm specovo start`). Startup automatically runs `git -C <repoPath> worktree repair <worktrees/*>` (`Git >= 2.30`) to heal bidirectional `.git` pointers, and `pi-durable` dynamically re-anchors `cwd` via `conversation.configure({ cwd })` when threads wake.

### Running as a `systemd` User Service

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
| `Git version [FAIL]` | Host `git` is `< 2.30` | Upgrade Git to `>= 2.30` so startup `git worktree repair` works across server migrations. |
| `feishu.jsonc` or `Global Feishu Bot appSecret [FAIL]` | Global Bot not configured yet | Run `specovo setup` to write `feishu.jsonc` and `0600` `~/.specovo/.env`. |
| `Local secrets file (.env) [FAIL]` | `.env` or `auth.json` is group/world-readable | Run `chmod 600 ~/.specovo/.env ~/.specovo/auth.json`. |
| `bwrap: Creating new namespace failed` / AppArmor error on Ubuntu 24.04+ | `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged `bwrap` | Install an AppArmor profile for `/usr/bin/bwrap` or configure `sysctl`; re-run `specovo doctor`. |
| `Node.js runtime [FAIL]` | Host Node.js is `< 26.0.0` | Install Node.js 26 LTS (`fnm install 26 && fnm use 26`), or let `pnpm >= 12` manage it automatically. |
| `Orchestrator model` / `Subagent model [FAIL]` | Unknown `provider`/`model` or missing credentials | Run `specovo login <provider>`, save the API key in `~/.specovo/.env`, or set `baseUrl` for custom gateways. |
| `herdr` not found on `PATH` | `herdr` binary missing or `~/.local/bin` not on `PATH` | Run `curl -fsSL https://releases.herdr.dev/app/install.sh \| sh` and add `~/.local/bin` to `PATH`. |
| Coding harness (`claude`/`codex`/`agy`/`pi`) `[FAIL]` | Referenced harness binary is not on `PATH` | Install the CLI on `PATH` and sign in ahead of time (`claude login`, `codex login`, `agy`, `pi /login`). |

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
│   ├── subagent/                     # `herdr` + `coding-harnesses` (`references/{claude,codex,agy,pi}.md`) (Subagent sees 10 tool-only skills with 8 `lark-*`)
│   └── development/                  # 6 self-contained Coder/Reviewer skills (`spec-apply`, `spec-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`)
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
        │   └── <base64url(threadId)>/# Per-thread pi-durable Orchestrator conversation + `subagents/{registry.json,<id>/}` (read-only inside project bwrap)
        ├── worktrees/
        │   └── <workflow-slug>/      # Flattened single Git worktree on branch `specovo/<workflow-slug>` (contains <worktree>/spec/ + code)
        └── artifacts/
            └── <workflow-slug>/      # Surviving verification screenshots & proofs (outside Git so `git status` stays clean)
```

---

## 2. End-to-End 5-Verb Workflow Lifecycle (`Grill -> Plan -> Apply -> Verify -> Sync`)

Workflows are driven explicitly by `Orchestrator` through the flat internal `specovo-bot` CLI (`status`, `card <config|dashboard|approval>`, `init`, `start`, `stage <grill|plan|apply|verify|sync>`, `finish`) and structured system wake events—with **zero post-turn disk-sniffing** and **zero magic JSON sentinel blocks** in chat replies.

```text
  @<bot-name> in Feishu Project Group (or Group Maintainer mentioning `@<bot-name>` in an unbound group)
          │
          ▼
   [1. Grill]              `specovo-bot start <slug> [--base <ref>]` provisions flattened
          │                `projects/<project>/worktrees/<slug>/` on `specovo/<slug>` + sibling `artifacts/<slug>/`.
          │                `Orchestrator` runs `specovo-bot stage grill` and aligns intent via `spec-bootstrap` / `spec-grill`.
          ▼
   [2. Plan]               `Orchestrator` runs `specovo-bot stage plan`, drafts `<worktree>/spec/changes/<slug>/`
          │                (`proposal.md`, `specs/**`, `tasks.md`), and runs `specovo-bot card approval --phase plan --file <json>`
          │                -> single-page folded Plan Review Cloud Doc + in-thread TextFold Approval Card.
          │                Maintainer ticks yellow items & clicks [ Approve ] -> wakes Orchestrator with
          │                `[System Approval Verified]` (or [ Submit Changes ] / thread chat -> next round supersedes).
          ▼
   [3. Apply]              `Orchestrator` runs `specovo-bot stage apply` and delegates via `subagent_spawn` (or `send_message`
          │                for rework) to a persistent 6-char `Subagent`, returning immediately to `idle` while the open
          │                `StreamingReplyCard` streams nested `Subagent` steps live with `[ Stop ]`.
          │                `Subagent` drives interactive `Coder` (`claude`/`codex`/`agy`/`pi`) in workspace
          │                `<project>/<slug>` inside global `herdr --session specovo` (`$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md`).
          │                Out-of-Spec questions route cleanly back to `Orchestrator` via symmetric `send_message`.
          ▼
   [4. Verify]             `Orchestrator` runs `specovo-bot stage verify` and delegates via `subagent_spawn` / `send_message`.
          │                `Subagent` opens a brand-new blank `Herdr` Tab (`reviewer-r<N>`) in `herdr --session specovo`
          │                with zero continuation flags; `Reviewer` executes `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md`
          │                (real headless browser + console checks + screenshots into `artifacts/<slug>/`), closes the tab,
          │                and returns run-proven findings. Reworks via `stage apply` + `send_message` if `Must Fix > 0`;
          │                otherwise `Orchestrator` dispatches `specovo-bot card approval --phase acceptance --file <json>`.
          ▼
   [5. Sync & Finish]      On `[System Approval Verified]` (`phase: "acceptance"`), `Orchestrator` runs `specovo-bot stage sync`,
                           merges deltas and archives via `git mv` inside `<worktree>/spec/`, merges onto target branch,
                           and calls `specovo-bot finish [--branch <target>] [--commit <sha>]` to refresh Cloud Docs +
                           `chat_tab` Board Doc, tear down `worktrees/<slug>/`, and broadcast Merged delivery.
```

- **Live host monitoring via `herdr --session specovo`**: All projects and active workflows share one named host `Herdr` session (`specovo`), organized by `<project>/<workflow-slug>` workspaces and per-role tabs (`coder`, `reviewer-r<N>`). Operators can inspect or watch live coding/review panes anytime from the Linux host by running:
  ```bash
  herdr session attach specovo
  ```
- **Mid-run preservation & non-destructive `[ Stop ]`**: Clicking `[ Stop ]` on a streaming card cleanly interrupts active `Orchestrator` / `Subagent` turns into `interrupted` state without disposing `Herdr` workspaces or `worktrees/<slug>/`, so follow-up messages resume in place via `send_message`. Only `[ Abandon & Close ]` or `specovo-bot finish` removes the worktree.
- **Single-repo atomic `git revert`**: `Maintainer`-only 2-step `[ Revert ]` on the Dashboard Card runs `git revert -m 1 <codeCommitSha>` on `codeTargetBranch`, reverting both code and `<repo>/spec/` in one commit (aborting cleanly on conflict).

---

## 3. Lightweight Per-Project `bwrap` Sandbox & Tool Surface

SpecOvO retires the old 4-stage write ceilings (`read_only` / `pre_gate_1` / `post_gate_1` / `post_gate_2_sync`), per-sender mount toggling, and `pre-sync-guard` Git-diff file restoration. Every `Orchestrator`, `Subagent`, and interactive harness pane spawned under the unified global host `herdr --session specovo` runs inside a single clean per-project Linux `bubblewrap` boundary (`--die-with-parent`, `--ro-bind / /`, full `/proc`, writable `/tmp`, global `SPECOVO_HOME` secrets/configs/`durable/`/`run/` and sibling projects/repos masked via `--tmpfs`, `FEISHU_APP_SECRET` stripped):

| Resource | Project `bwrap` Mount | Purpose |
| --- | --- | --- |
| `project.repoPath` | Read-write (`--bind`) | Target repo source code and `<repo>/spec/` |
| `projects/<project>/` | Read-write (`--bind`) | Free reads/writes to `MEMORY.md`, `worktrees/<slug>/`, and `artifacts/<slug>/` |
| `projects/<project>/{project.jsonc, config.jsonc, state/, durable/}` | **Read-only (`--ro-bind`)** | Agents inspect history, config, and workflow state without tampering with RBAC, overrides, or JSONL ledgers |
| Global `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `~/.specovo/durable/`, sibling projects | Masked (`--tmpfs`) | Strictly isolated across projects and hidden from agents |

Non-project turns (`Global Admin` DM or pre-init unbound groups) mount **no** project directories.

**Unshackled actor tools & credential scoping (`callerRole`):**
- `orchestrator` (**`15`** skills): Full `read`, `write`, `edit`, project-scoped `bwrap` `bash`, symmetric **`subagent_spawn`**, **`send_message`**, and **`subagent_status`** (`maxDepth = 1` mailbox runtime), global `SPECOVO_HOME/lark-home/`, and turn-signed `specovo-bot` Unix socket.
- `subagent_internal` (**`10`** tool-only skills): Full `read`, `write`, `edit`, project-scoped `bwrap` `bash`, symmetric **`send_message`** (addressing `Parent ID`), global `SPECOVO_HOME/lark-home/`, and access to the unified global `herdr --session specovo` socket (`specovo-bot` omitted; zero `spec-*` workflow skills).
- `subagent_cli` (**`6`** self-contained skills, external `claude` / `codex` / `agy` / `pi` inside `herdr --session specovo`): Mounts **only** read-only `SPECOVO_HOME/skills/development/` (`SPECOVO_SKILLS_DIR`: `spec-apply`, `spec-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`), with zero access to `skills/workflow/`, `skills/subagent/`, `lark-home/`, `specovo-bot`, or `.env`.

**True-idle reclamation:**
- `workflow.idleTimeoutMinutes` (default `30`, `0` disables): Evicts idle `pi-durable` sessions from RAM only when zero foreground turns and zero active `Subagent` runs are in flight; reloads seamlessly from `durable/` on the next reply.
- `development.herdrIdleTimeoutMinutes` (default `15`, `0` disables): Reclaims idle workspaces inside `herdr --session specovo` to free host memory; transparently recreated if later rework requires them.

---

## 4. 3-Role Governance, Linear-Grade 5 Cards & Authentic TextFold UX

All permission gates run as deterministic backend TypeScript `operator.open_id` checks (zero prompt-injected RBAC):

- **`Global Admin`** (`feishu.jsonc` `globalAdmins`): Bot DM (`/claim <token>`, `Global Config Card`, global status).
- **Group `Maintainer`** (Feishu Group Owner + Group Admins, queried live even in unbound groups): Unbound-group `init`, `Project Config Card` edits, Approval Card `[ Approve ]`, and Dashboard `[ Revert ]`.
- **Group `Member`**: Equal trusted developer in bound-group sub-threads.

**Five Linear-grade CardKit 2.0 cards (`"schema": "2.0"`, rounded bordered `interactive_container`, low-saturation `text_tag` pills, `ud_icon` icons, `column_set` alignment, `notation` metadata):**

1. **`StreamingReplyCard`**: Hierarchical live progress card with collapsible `Orchestrator` thinking/tool steps, nested `Subagent` panels (`thinking` + `tool` children streamed live until quiescence), a non-destructive **`[ Stop ]`** action button (interrupts active runs without closing `Herdr` workspaces), and authentic `fold.ts` Markdown AST folding. Replies with `>= 80` weighted reading words and `>= 25%` hidden expose `[ Gist | Points | Brief | Full ]` zoom callbacks in-place; short replies stay unadorned `Full`.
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

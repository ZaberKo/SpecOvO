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
├── config.jsonc                      # Global default workflow & development settings (incl. idle timeouts & workflow.web)
├── web-search.json                   # Optional 0600 pi-web-access routing config ("$ENV_VAR" refs only; raw keys forbidden)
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
│   ├── workflow/                     # 8 workflow skills (incl. self-contained `doc-reader`) + 8 unmodified `lark-*` skills (Orchestrator sees all 16)
│   ├── subagent/                     # unmodified `herdr` + single-file `coding-harnesses/SKILL.md` (Subagent sees 11 tool-only skills with `doc-reader` & 8 `lark-*`)
│   └── development/                  # 6 self-contained Coder/Reviewer skills (`spec-apply`, `spec-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`)
├── run/
│   ├── daemon.lock                   # Exclusive daemon PID lock (auto-recovers stale dead-PID locks)
│   ├── daemon-status.json            # Live status snapshot read offline by `specovo status`
│   ├── active-streams.json           # 0600 crash recovery ledger sealing pre-crash zombie streaming cards
│   ├── bot-<pid>-<rand>.sock         # 0600 turn-signed Unix socket for Orchestrator `specovo-bot` calls
│   ├── herdr/<session>/herdr.toml    # Managed global Herdr session config (`resume_agents_on_restore = true`)
│   └── web-access/web-search.json    # Sanitized 0600 runtime config materialized for WebToolCore
└── projects/
    └── <project>/
        ├── project.jsonc             # repoPath, chatId, synced maintainers/members, cloudDocsRootToken, dashboard & boardDocToken/boardChatTabId
        ├── config.jsonc              # Optional per-project overrides (identical schema to ~/.specovo/config.jsonc)
        ├── MEMORY.md                 # Shared per-project team habits & branch conventions across threads (writable inside project bwrap)
        ├── state/
        │   ├── <workflow-slug>.jsonc # Portable per-workflow ledger (zero hardcoded host worktree paths)
        │   └── bot-cards.json        # 0600 bounded CardKit 2.0 `messageId -> Markdown` index for lossless quote-replies
        ├── durable/
        │   └── <base64url(threadId)>/# Per-thread pi-durable Orchestrator conversation, co-located `cursor.json`, & `subagents/{registry.json,<id>/}` (read-only inside project bwrap)
        ├── worktrees/
        │   └── <workflow-slug>/      # Flattened single Git worktree on branch `specovo/<workflow-slug>` (contains <worktree>/spec/ + code)
        └── artifacts/                # Unified non-Git project artifacts root (`$SPECOVO_ARTIFACTS_DIR`, zero startup auto-pruning)
            ├── <workflow-slug>/      # Surviving verification screenshots, proofs, & review JSON snapshots (`"tmp"` and `"attachments"` reserved)
            ├── attachments/          # Streamed bound-group Feishu image & file attachments (`img-<8-hex>.<ext>`, `file-<8-hex>.<ext>`)
            └── tmp/                  # Ordinary subdirectory for cross-command temporary files & disposable probes
```

---

## 2. End-to-End 5-Verb Workflow Lifecycle (`Grill -> Plan -> Apply -> Verify -> Sync`)

Workflows are driven explicitly by `Orchestrator` through the flat internal `specovo-bot` CLI (`status`, `card <config|dashboard|approval>`, `init`, `start`, `stage <grill|plan|apply|verify|sync>`, `finish` / `finish --abandon`) and structured system wake events—scaling ceremony proportionally to behavioral risk, with **zero post-turn disk-sniffing** and **zero magic JSON sentinel blocks** in chat replies.

```text
  @<bot-name> in Feishu Project Group (or Group Maintainer mentioning `@<bot-name>` in an unbound group)
          │
          ▼
   [1. Grill]              Read-only Q&A, feasibility exploration, and initial diagnosis run in `<repoPath>`.
          │                Once spec/code changes are warranted, `specovo-bot start <slug> [--base <ref>]`
          │                provisions `projects/<project>/worktrees/<slug>/` + pinned `Grill` Workflow Card,
          │                and `Orchestrator` aligns intent via `spec-grill` (or `spec-bootstrap`).
          ▼
   [2. Plan]               `Orchestrator` runs `specovo-bot stage plan`, drafts `<worktree>/spec/changes/<slug>/`
          │                (`proposal.md`, `specs/**`, `tasks.md`), and runs `specovo-bot card approval --phase plan --file <json>`
          │                -> single-page folded Plan Review Cloud Doc + in-thread TextFold Approval Card.
          │                Any bound-group member clicks [ Approve ] (or confirms / requests changes in-thread)
          │                -> wakes Orchestrator with `[System Approval Verified]` (queued cleanly if thread is busy).
          ▼
   [3. Apply]              `Orchestrator` runs `specovo-bot stage apply` (pre-provisioning `$SPECOVO_HERDR_*` handles)
          │                and delegates via `subagent_spawn` / `send_message` to a persistent 6-char `Subagent`,
          │                returning immediately to `idle` while `StreamingReplyCard` streams nested `Subagent` steps + `[ Stop ]`.
          │                `Subagent` drives interactive `Coder` (`claude`/`codex`/`agy`/`pi`) strictly inside
          │                `$SPECOVO_HERDR_WORKSPACE_ID` (`herdr --session specovo`, `$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md`).
          │                Minor repo-consistent defaults record under `Implicit Decisions`; material forks route via `send_message`.
          ▼
   [4. Verify]             `Orchestrator` runs `specovo-bot stage verify` and messages the supervision `Subagent`.
          │                `Subagent` opens a brand-new blank `Herdr` Tab (`reviewer-r<N>`) in `$SPECOVO_HERDR_WORKSPACE_ID`
          │                with zero continuation flags; `Reviewer` executes `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md`
          │                (surface-matched live execution + headless browser/screenshots on rendered Web/UI changes),
          │                closes the tab, and returns run-proven findings. Reworks via `stage apply` + `send_message`
          │                while valid `Must Fix` defects progress; otherwise dispatches `--phase acceptance`.
          ▼
   [5. Sync & Finish]      On `[System Approval Verified]` (`phase: "acceptance"`) or conversational sign-off,
                           `Orchestrator` runs `specovo-bot stage sync`, merges deltas and archives via `git mv`
                           inside `<worktree>/spec/`, merges/delivers onto target branch, and calls
                           `specovo-bot finish [--branch <target>]` (or `finish --abandon [<slug>]` to discard)
                           to refresh Cloud Docs + `chat_tab` Board Doc, tear down `worktrees/<slug>/`,
                           Unpin the Merged Workflow Card, detach the thread, and broadcast Merged delivery.
```

- **Live host monitoring via `herdr --session specovo`**: All projects and active workflows share one named host `Herdr` session (`specovo`), organized by `<project>/<workflow-slug>` workspaces and per-role tabs (`coder`, `reviewer-r<N>`). Operators can inspect or watch live coding/review panes anytime from the Linux host by running:
  ```bash
  herdr session attach specovo
  ```
- **Mid-run preservation & non-destructive `[ Stop ]`**: Clicking `[ Stop ]` on a streaming card cleanly interrupts active `Orchestrator` / `Subagent` turns into `interrupted` state without disposing `Herdr` workspaces or `worktrees/<slug>/`, so follow-up messages resume in place via `send_message`. Only `[ Abandon ]` (`specovo-bot finish --abandon`) or `specovo-bot finish` removes the worktree.
- **Single-repo atomic `git revert`**: Bound-group member 2-step `[ Revert ]` on the Dashboard Card runs `git revert -m 1 <codeCommitSha>` on `codeTargetBranch`, reverting both code and `<repo>/spec/` in one commit (aborting cleanly on conflict).

---

## 3. Lightweight Per-Project `bwrap` Sandbox & Tool Surface

SpecOvO retires the old 4-stage write ceilings (`read_only` / `pre_gate_1` / `post_gate_1` / `post_gate_2_sync`), per-sender mount toggling, and `pre-sync-guard` Git-diff file restoration. Every internal `pi-durable` agent (`Orchestrator` and `Subagent`) executes `bash` inside a single clean per-project Linux `bubblewrap` boundary (`--die-with-parent`, `--ro-bind / /`, full `/proc`, **ephemeral per-command `--tmpfs /tmp`**, global `SPECOVO_HOME` secrets/configs/`durable/`/`run/` and sibling projects/repos masked via `--tmpfs`, `FEISHU_APP_SECRET` and ambient `HERDR_*` stripped, and unified writable `SPECOVO_ARTIFACTS_DIR=projects/<project>/artifacts`), whereas interactive `Coder` / `Reviewer` CLI panes under the shared global host **`herdr --session specovo`** run on the Linux host under sanitized environments (`SPECOVO_ACTIVE_SPEC_ROOT`, `SPECOVO_SKILLS_DIR`, `SPECOVO_ARTIFACTS_DIR`) and each CLI's own native sandbox flags (`--add-dir "$SPECOVO_ARTIFACTS_DIR"`):

| Resource | Project `bwrap` Mount | Purpose |
| --- | --- | --- |
| `project.repoPath` | Read-write (`--bind`) | Target repo source code and `<repo>/spec/` |
| `projects/<project>/` (base) | **Read-only (`--ro-bind`)** | Exposes `project.jsonc`, `config.jsonc`, `state/`, and `durable/` read-only while blocking creation of absent `config.jsonc` |
| `projects/<project>/{MEMORY.md, worktrees/, artifacts/}` | Read-write (`--bind` overlays) | Free reads/writes to shared `MEMORY.md`, `worktrees/<slug>/`, and unified `$SPECOVO_ARTIFACTS_DIR` (`artifacts/<slug>/`, `artifacts/attachments/`, `artifacts/tmp/`) |
| Global `.env`, `auth.json`, `feishu.jsonc`, `config.jsonc`, `~/.specovo/{durable,run}/`, sibling projects | Masked (`--tmpfs`) | Strictly isolated across projects and hidden from agents (secret & ambient `HERDR_*` env vars stripped; `run/bot-*.sock` single-file `--bind`-mounted strictly for `Orchestrator`) |

Non-project turns (`Global Admin` DM or pre-init unbound groups) mount **no** project directories.

**Unshackled actor tools & credential scoping (`callerRole`):**
- `orchestrator` (**`16`** skills): Full image-capable `read` (`createReadTool({ images })` backed by worker-thread WASM `createNodePiImages()`), `write`, `edit`, project-scoped `bwrap` `bash`, self-contained `doc-reader` Node ESM libraries (`unpdf`, `@napi-rs/canvas`, `exceljs`, `mammoth`, `jszip`, `fast-xml-parser`) for zero-host-dependency PDF/DOCX/XLSX/PPTX reading, native bound-group multimodal Feishu input (inline fitted images, `artifacts/attachments/` staged files, `post.files`, `interactive` share-card URL extraction, lossless `<quote>` resolution via `state/bot-cards.json`, and multimodal XML `<missed_messages>` recovery), symmetric **`subagent_spawn`**, **`send_message`**, and **`subagent_status`** (`maxDepth = 1` mailbox runtime), in-process `pi-web-access` retrieval tools (**`web_search`**, **`fetch_content`**, **`get_search_content`**, **`source_check`** when `workflow.web.enabled !== false`), global `SPECOVO_HOME/lark-home/`, and turn-signed `specovo-bot` Unix socket.
- `subagent_internal` (**`11`** tool-only skills): Full image-capable `read` (`createReadTool({ images })`), `write`, `edit`, project-scoped `bwrap` `bash`, shared self-contained `doc-reader`, symmetric **`send_message`** (addressing `Parent ID`), in-process `pi-web-access` retrieval tools (**`web_search`**, **`fetch_content`**, **`get_search_content`**, **`source_check`** when `workflow.web.enabled !== false`), global `SPECOVO_HOME/lark-home/`, and access to the unified global `herdr --session specovo` socket (`specovo-bot` omitted; zero `spec-*` workflow skills).
- `subagent_cli` (**`6`** self-contained skills, external `claude` / `codex` / `agy` / `pi` inside host `herdr --session specovo`): Mounts **only** read-only `SPECOVO_HOME/skills/development/` (`SPECOVO_SKILLS_DIR`: `spec-apply`, `spec-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`) and exposes `$SPECOVO_ARTIFACTS_DIR` via native CLI `--add-dir` / sandbox flags, with zero access to `skills/workflow/`, `skills/subagent/`, `lark-home/`, `specovo-bot`, or `.env`.

**True-idle reclamation:**
- `workflow.idleTimeoutMinutes` (default `30`, `0` disables): Evicts idle `pi-durable` sessions from RAM only when zero foreground turns and zero active `Subagent` runs are in flight; reloads seamlessly from `durable/` on the next reply.
- `development.herdrIdleTimeoutMinutes` (default `15`, `0` disables): Stops the idle `herdr --session specovo` server once all panes across all open workspaces remain idle/done to free host memory; transparently restarted and re-provisioned when a workflow enters or resumes `Apply` / `Verify`.

---

## 4. 3-Role Governance, Headerless Linear-Grade 5 Cards & TextFold UX

All permission gates run as deterministic backend TypeScript `operator.open_id` checks (zero prompt-injected RBAC):

- **`Global Admin`** (`feishu.jsonc` `globalAdmins`): Bot DM (`/claim <token>`, `Global Config Card`, DM `Project Config Card`, global status, DM `finish --abandon`).
- **Group `Maintainer`** (Feishu Group Owner + Group Admins, queried live even in unbound groups): Unbound-group `init` and `Project Config Card` save/reset (plus equal bound-group developer authority).
- **Group `Member`**: Equal trusted developer alongside `Maintainer`s across all bound-group sub-threads, 1-click Approval Card `[ Approve ]` / 2-step `🔴` override / thread-native feedback, `specovo-bot` workflow commands, `[ Abandon ]`, `[ Retry ]`, and 2-step `[ Revert ]`.

**Five headerless pure-white Linear-grade CardKit 2.0 cards (`"schema": "2.0"`, rounded bordered `interactive_container`, inline Markdown `<text_tag>` pills, `ud_icon` icons, `column_set` alignment, `notation` metadata):**

1. **`StreamingReplyCard`**: Hierarchical live progress card remaining open across `Orchestrator ⇄ Subagent` Mailbox turns until quiescence, rendering collapsible `Orchestrator` thinking/tool steps (all completed tool panels — both succeeded and failed — auto-collapsed, with failed panels retaining a red border and `✗` prefix), 1-level nested `Subagent` panels (`thinking` + `tool` children streamed live, with 5-stage `<= 200`-tag coalescing), a non-destructive **`[ Stop ]`** action button (interrupts active runs without closing `Herdr` workspaces), and natural unadorned conversational `Answer` prose (zero chat zoom bar).
2. **`ConfigCard` (`Global` & `Project`)**: Unified 4-role single form (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) with `auth.json`-filtered `provider/model` dropdowns and expandable Advanced `idleTimeoutMinutes` / `herdrIdleTimeoutMinutes` inputs. `Global Config Card` runs in Bot DM (`Global Admin`-only -> `~/.specovo/config.jsonc`); clicking `[ Config ]` on the pinned `Project Board` posts a dismissible (`[ Close ]`) `Project Config Card` directly in main group chat, while `specovo-bot card config` inside a thread replies in-thread (`Maintainer`-only save/reset -> `projects/<project>/config.jsonc`).
3. **`ProjectDashboardCard`**: Single canonical pinned board in main group chat per bound group (with `im.v1.pins` deduplication and persisted `dashboardTopNoticeMessageId` preventing repeat `"clipped content to top."` notices) + DM preview; rounded bordered workflow rows with `Active · N` / `Review · N` / `History · N` tabs, `[ Board ↗ ]` linking the auto-synced **Project Board Cloud Doc** mounted on the group's top **`chat_tab`** (`boardDocToken` / `boardChatTabId`), `[ Config ]`, `[ Refresh ]`, and bound-group member 2-step `[ Abandon ]` / 2-step single-repo `[ Revert ]`.
4. **`ThreadProgressCard` (Workflow Card)**: Single in-place vertical 5-verb stepper (`Grill`, `Plan`, `Apply`, `Verify`, `Sync`) auto-`Pin`ned on `Grill` and `Unpin`ned on `Merged` / `Abandoned`, with ~30s elapsed heartbeat, collapsible `tasks.md` checklist (snapshotted before teardown onto the green-bordered `Merged` card), `[ Review Doc ↗ ]`, `[ Retry ]`, and single-row 2-step `[ Abandon ]` -> `[ Confirm ]` / `[ Cancel ]` (paired with a main-chat **Merged Delivery broadcast card** on `specovo-bot finish`).
5. **`ApprovalCard` (in-thread)**: Separate in-thread timeline instances for `plan` and `acceptance`, driven alongside the single-page folded Review Cloud Doc from one `--file <json>` `ReviewSubmissionSchema` payload; built-in TextFold zoom (`[ Points | Brief | Full ]`, numbered `1..N` `🟡` items with zero checkboxes or card text inputs), bound-group member 1-click `[ Approve ]` or 2-step inline `🔴` `[ Override & Approve... ]` waking `Orchestrator` (`[System Approval Verified]`, queued cleanly behind any busy run until quiescence), natural thread feedback automatically attaching unresolved Review Cloud Doc comments, and automatic in-place `Superseded by Round <N>` / `Closed` locking.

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

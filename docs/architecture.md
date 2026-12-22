# Architecture, Sandbox & Operations Guide

## 1. `SPECOVO_HOME` Directory Layout

All SpecOvO state lives under `SPECOVO_HOME` (default `~/.specovo`, mode `0700`). Target Code Repositories remain untouched by SpecOvO platform files.

```text
~/.specovo/
├── config.jsonc                      # Tier-1 global config (globalAdmins, orchestrator, agents)
├── schemas/
│   ├── config.schema.json            # Generated JSON Schema Draft 2020-12
│   ├── project.schema.json
│   └── task.schema.json
├── skills/
│   ├── workflow/                     # Visible ONLY to internal pi-durable Orchestrator & Subagent
│   │   ├── spec-bootstrap/SKILL.md
│   │   ├── spec-grill/SKILL.md
│   │   ├── spec-plan/SKILL.md
│   │   ├── spec-apply/SKILL.md
│   │   ├── spec-verify/SKILL.md
│   │   ├── spec-sync/SKILL.md
│   │   ├── herdr/SKILL.md            # Auto-extracted from local `herdr` binary
│   │   └── lark-*/SKILL.md           # Auto-extracted from `@larksuite/cli`
│   └── cli/                          # Mounted read-only to external coding CLIs (`claude`/`codex`/`agy`)
│       ├── live-verify/SKILL.md
│       ├── create-verification-skill/SKILL.md
│       ├── maintain-verification-skill/SKILL.md
│       ├── blast-radius/SKILL.md
│       ├── benchmark-checklist/SKILL.md
│       ├── tdd/SKILL.md
│       └── fix-root-causes-and-clean/SKILL.md
├── run/
│   ├── specovo.pid                   # Exclusive daemon PID lock
│   └── daemon-status.json            # Live status snapshot read by `specovo status`
└── projects/
    └── <project-id>/
        ├── project.jsonc             # Tier-2 project binding (repoPath, appId, chatId, roster, defaults)
        ├── lark-home/                # Isolated 0700 per-project `lark-cli` profile
        ├── spec/                     # Standalone Git Spec Repo (OVERVIEW.md, CONSTITUTION.md, specs/, changes/)
        ├── state/
        │   └── <change-slug>.jsonc   # Tier-3 per-task ledger (stage, branches, riskTier, approvals, SHAs)
        ├── durable/
        │   └── <base64url(threadId)>/main.jsonl   # Persistent per-thread pi-durable conversation
        └── worktrees/
            └── <change-slug>/
                ├── spec/             # Git worktree on branch `specovo/spec/<change-slug>`
                ├── code/             # Git worktree on branch `specovo/code/<change-slug>` (post-Gate-1 only)
                ├── artifacts/        # Surviving verification proofs (outside both Git trees)
                └── .runtime/         # Task-scoped `herdr` socket & config (bridged to short `/tmp/spv-<hash>`)
```

---

## 2. End-to-End Task Lifecycle

```text
  @Bot in Feishu Group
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
          │                Orchestrator spawns async generic Subagent -> drives interactive Coder CLI pane
          │                Coder can pause with `ask_bot` -> Orchestrator asks human in Feishu -> replies/steers
          ▼
   [4. Spec-Verify]        Subagent opens a BRAND-NEW blank Reviewer CLI pane in `Herdr`
          │                Audits Spec ledger + runs live app/CLI verification + saves proofs to `artifacts/`
          │                If Must Fix > 0 -> feeds findings back to Coder (up to `maxReworkRounds`)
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

Every shell invocation from `Orchestrator`, `Subagent`, and task-scoped `Herdr` CLIs runs inside Linux `bubblewrap` (`--die-with-parent`, `--ro-bind / /`, full `/proc` preserved for nested CLI sandboxes, entire `SPECOVO_HOME` masked with read-only `tmpfs`, sibling project repositories masked read-only, host `~/.lark-cli` masked read-only).

| Stage | Target Repo Main Checkout | `worktrees/<slug>/spec/` | `worktrees/<slug>/code/` | `artifacts/` & `.runtime/` |
| --- | --- | --- | --- | --- |
| `read_only` | Read-only | Read-only | Read-only (if exists) | Not mounted |
| `pre_gate_1` | Read-only | Writable (`changes/<slug>/` guarded) | Does not exist | Not mounted |
| `post_gate_1` | Read-only | Writable (`changes/<slug>/tasks.md` & Bot revisions; living `spec/` & `CONSTITUTION.md` hard-guarded) | Writable | Writable |
| `post_gate_2_sync` | Read-only | Writable (full `spec-sync` allowed) | Writable (if exists) | Writable |

**Role-based visibility (`callerRole`):**
- `orchestrator` & `subagent_internal`: Read-only access to `SPECOVO_HOME/skills/` (including `workflow/spec-*`, `herdr`, `lark-*`) and read-write access to the project's isolated `lark-home/`.
- `subagent_cli` (external `claude` / `codex` / `agy` inside `Herdr`): Read-only access strictly to `SPECOVO_HOME/skills/cli/`; **zero** access to `skills/workflow/` or `lark-home/`.

---

## 4. Bidirectional `.jsonc` <-> Feishu Bitable Sync

Local `.jsonc` files are always the authoritative source of truth. The deterministic TypeScript `BitableSyncEngine` (zero LLM involvement) synchronizes three tiers:

1. **Tier 1 (`config.jsonc` <-> `SpecOvO Global Config`)**: Row 1 (`orchestrator`) is pinned and cannot be deleted or renamed; Rows 2..N mirror `agents` presets.
2. **Tier 2 (`project.jsonc` <-> `Project Config Table`)**: Default `Coder`/`Reviewer` presets and project metadata.
3. **Tier 3 (`state/<slug>.jsonc` <-> `Changes Flow Table`)**: Task stage, risk tier, Gate-1/2 approval controls, per-task preset overrides, and Maintainer-only paired `git revert`.

**Safeguards:**
- **Dual-Lock permissions**: Layer 1 sets Feishu Base custom roles (`Maintainer` vs `Member` vs `Global Admin`) and closes public link sharing; Layer 2 verifies the inbound event's `operatorId` in TypeScript and immediately reverts unauthorized edits.
- **Anti-rubber-stamp**: Approving `yellow` or `red` tasks in Bitable requires a non-empty confirmation remark; approving `yellow` tasks via DM card requires checking every flagged decision box.
- **Echo suppression**: Content-hash and revision fingerprinting prevent outbound-to-inbound and inbound-to-outbound sync loops.

---

## 5. Operations & Troubleshooting

### Running as a `systemd` User Service

Store secrets in an environment file with `chmod 600` (e.g., `~/.config/specovo/env`):

```ini
# ~/.config/systemd/user/specovo.service
[Unit]
Description=SpecOvO Spec-as-Source Service
After=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/specovo/env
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
| `bwrap: Creating new namespace failed` / AppArmor userns error on Ubuntu 24.04+ | `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged `bwrap` | Install an AppArmor profile for `/usr/bin/bwrap` or configure `sysctl` according to your distro's bubblewrap guidance; re-run `specovo doctor`. |
| `Node.js runtime [FAIL]` | Host Node.js is `< 26.0.0` | Install Node.js 26+ (e.g., `fnm install 26 && fnm use 26`), or pass `--allow-node24` for Node 24/25 dev environments. |
| `Orchestrator model [FAIL]` | Unknown `provider` or `model` ID in `config.jsonc` | Verify the provider/model against `@earendil-works/pi-ai` (see [docs/models-and-agents.md](models-and-agents.md)), or set `orchestrator.baseUrl` for custom endpoints. |
| `herdr` not found on `PATH` | `herdr` binary is not installed or `~/.local/bin` is not in service `PATH` | Install `herdr` from [herdr.dev](https://herdr.dev/) and ensure its directory is included in `PATH`. |
| `@larksuite/cli` native binary missing | Postinstall download was skipped (offline install) | Run `node node_modules/@larksuite/cli/scripts/install.js` with network access, or `pnpm install`. |
| Feishu Bot connected but ignores messages | App not published, missing `im.message.receive_v1` event subscription, or wrong `chatId` | Confirm Long Connection mode + `im.message.receive_v1` in Feishu console, publish a new app version, and verify `project.jsonc` `chatId`. |
| Bitable edits in Feishu UI do not sync back | Missing `drive.file.bitable_record_changed_v1` event or `drive:file` subscription permission | Subscribe to `drive.file.bitable_record_changed_v1` in Feishu console and restart `specovo start` so `drive.file.subscribe` runs. |

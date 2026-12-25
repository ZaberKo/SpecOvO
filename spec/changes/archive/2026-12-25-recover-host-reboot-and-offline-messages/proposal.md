# Proposal: Host Reboot & Offline Feishu Recovery

## Why

After a whole-machine reboot, crash, or service downtime, Feishu `WSClient` does not replay missed messages, pre-crash streaming cards remain stuck in `streaming_mode` with dead `[ Stop ]` buttons, and `SpecovoDaemon` shutdown previously closed `Herdr` workspaces (`resume_agents_on_restore = false`) instead of preserving recoverable session snapshots. SpecOvO needs unified crash/reboot and restart recovery that tracks per-session Feishu cursors, seals zombie streaming cards, couples `herdr --session specovo` snapshot stop/restore (`Coder` restored to `idle`), and wakes `Orchestrator` selectively with calibrated, high-signal prompts.

## Affected Capabilities

- `storage/config-and-state.md`
- `execution/worktree-and-sandbox.md`
- `agents/orchestrator-and-subagents.md`
- `feishu/bot-and-thread-cards.md`

## Out of Scope

- Scanning bound-project main-group chat history for brand-new `@Bot` threads created while SpecOvO was offline (catch-up applies strictly to existing durable bound-group sub-threads and existing `Global Admin` DM sessions).
- Retroactively scrubbing or rolling back `pi-durable` conversation history when a user recalls a Feishu message that was already consumed by the LLM prior to recall.
- OS-level boot autostart managers (`systemd` / supervisor unit installation commands in `specovo`).

## Global Updates

- **`spec/OVERVIEW.md` (`## 2. Glossary` — `SpecOvO Service`, `Orchestrator`, `Coder & Reviewer Slots`; `## 3. Capability Map`)**:
  - Note that `SpecOvO Service` seals pre-crash zombie streaming cards (`run/active-streams.json`), catches up missed offline Feishu messages for existing thread and `Global Admin` DM sessions via co-located `cursor.json` cursors, and couples `herdr --session specovo` snapshot stop (`herdr session stop`) and on-demand restore (`resume_agents_on_restore = true`, restoring `Coder` panes into `idle` state) across daemon restarts and host reboots.
  - Note that `Orchestrator` selectively wakes via `[System Recovery Notice]` only on interrupted mid-turn execution or missed offline user messages, autonomously judging recovery without auto-abandoning active workflows.
- **`spec/CONSTITUTION.md` (`## 2. Architectural & Security Boundaries` & `## 3. Conventions & Taste`)**:
  - Under `~/.specovo/run/`, include `run/active-streams.json` (`0600` in-flight streaming-card crash ledger, masked inside `bwrap`), and under `durable/dm/<base64url(openId)>/` and `projects/<project>/durable/<base64url(threadId)>/`, include co-located `0600` `cursor.json` Feishu read-watermarks (storing only cursor metadata, never duplicating message bodies, and mounted read-only / masked inside `bwrap`).
  - Under `Global herdr --session specovo`, specify that `run/herdr/<session>/herdr.toml` enables `[session] resume_agents_on_restore = true` and `SpecovoDaemon` graceful shutdown stops `herdr --session specovo` via `herdr session stop` (saving workspace/tab/agent session snapshots without calling `herdr workspace close`, which runs strictly on workflow `finish` or `Abandon`).

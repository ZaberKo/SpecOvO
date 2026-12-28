# Proposal — Replace Dogmatic Same-Thread `lark-cli` Prohibition with Natural Default Guidance

## Why

The previous prompt revision introduced an unrequested hard prohibition (`NEVER call lark-cli im to read this thread itself`), which prevents `Orchestrator` and `Subagent` from fetching live edited or recalled message state from Feishu when a user verbally notes that an earlier message in the active thread was edited. Replacing that dogmatic `NEVER` with clear default guidance — use the live prompt window and this thread's `durable/` JSONL by default for routine/compacted/un-truncated history, while using `lark-cli im +threads-messages-list` whenever live Feishu edits/recalls or external threads/group messages are needed — restores agent judgment without reintroducing self-thread CLI example bias.

## Affected Capabilities

- `agents/orchestrator-and-subagents.md`

## Out of Scope

- Adding background Feishu message-edit polling or `im.message.recalled_v1` event listeners.
- Changing `bwrap` sandbox mounts or `pi-durable` JSONL schemas.

# Proposal — Refine Thread Internal `durable/` vs. External `lark-cli` Context Lookup Prompts

## Why

`buildOrchestratorSystemPrompt` previously formatted its `lark-cli im +threads-messages-list` example with the current thread's own `feishuThreadAnchor` and referenced the project-wide `durable/` root generically, leading `Orchestrator` to query its own thread via `lark-cli` or conflate internal thread transcripts with sibling-thread history. Splitting context lookup cleanly between **same-thread read-only `durable/<base64url(threadId)>/` JSONL** (for pre-compaction turns and un-truncated tool / child-`Subagent` logs, filtered to exclude base64 image payloads) and **external `lark-cli --as bot`** (for main-group chatter, *other* sibling threads, and Cloud Docs) eliminates self-thread API waste and base64 context bloat.

## Affected Capabilities

- `agents/orchestrator-and-subagents.md`

## Out of Scope

- Changing `bwrap` filesystem mounts (`projects/<project>/durable/` remains read-only in project sandboxes, and `SPECOVO_HOME/durable/` remains `--tmpfs`-masked in `Global Admin` DM `bwrap`).
- Modifying `StreamingReplyCard` truncation thresholds, `lark-cli` binary behavior, or `pi-durable` JSONL storage schemas.

# Grill Decisions — `refine-thread-context-lookup-prompts`

## Settled Decisions

1. **Inside-vs-Outside Context Lookup Boundary (`durable/` JSONL vs. `lark-cli --as bot`)**:
   - **Current Thread (`Orchestrator` & `Subagent` in bound project threads)**:
     - Recent uncompacted turns of the active sub-thread are already present in the live conversation window — agents MUST NOT call `lark-cli im +threads-messages-list` to read the current thread itself.
     - Remove the misleading self-thread `feishuThreadAnchor` interpolation in `buildOrchestratorSystemPrompt`'s `+threads-messages-list` example (`--thread <other_om_xxx|omt_xxx>` MUST explicitly denote *other* threads).
     - Inject the current thread's exact read-only durable directory (`projects/<project>/durable/<base64url(threadId)>/`: `main.jsonl`, `subagents/<id>/main.jsonl`, `subagents/registry.json`) into `Orchestrator` and `Subagent` prompts, instructing agents to query **only this thread's own** durable directory via `node` or `jq` field filtering (skipping `"type":"image"` base64 blocks and never calling raw `read` on whole `*.jsonl` files) strictly when recalling pre-compaction turns or auditing un-truncated tool / child-`Subagent` traces that Feishu reply cards truncate or coalesce — never rummaging through other threads' opaque base64 `durable/` directories.
   - **External Context Outside the Current Thread**:
     - Treat main-group chatter, *other* sibling threads (`--thread <other_om_xxx|omt_xxx>`), forwarded/referenced chat discussions, and Feishu Cloud Docs / Wiki / Sheets / Base as external sources queried via `lark-cli --as bot` (`+chat-messages-list --chat-id <chatId> --as bot --concise --no-reactions`, `+messages-search --as bot`, `+threads-messages-list --thread <other_om_xxx|omt_xxx> --as bot --concise --no-reactions`, bounding `--page-size` or delegating multi-page history digests to a `Subagent` because `lark-cli` unfolds `<card>` traces), paired with `specovo-bot status` and read-only `state/<workflow-slug>.jsonc` for workflow metadata.
2. **`Global Admin` Bot DM Boundary**:
   - Keep `buildGlobalAdminDmSystemPrompt` free of `durable/` lookup instructions because DM `bwrap` (`executeScopedControlBash`) masks `SPECOVO_HOME/durable/` under `--tmpfs` and exposes no built-in `read` tool.

## Open Frontier

None (converged and confirmed by user with `"改"`).

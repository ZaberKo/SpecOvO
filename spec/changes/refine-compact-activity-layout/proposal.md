# Proposal: Move Compact Activity Ticker to Borderless Top Zone Above Subagents & Replies

## Why

When `workflow.showActivity` is `false`, `StreamingReplyCard` previously rendered `Orchestrator`'s 4-line rolling progress ticker at the bottom below `Subagent` panels and conversational reply prose, wrapped raw shell commands (including `cd . &&` chains and `--note "..."` prose flags) and `Subagent` IDs in high-contrast dark inline-code pills (`` `...` ``), and omitted `transparent: true` on the CardKit 2.0 spinner `{ tag: "img" }` (causing Feishu to paint an opaque background rectangle behind the rotating spinner). Adding an extra bordered box around the progress ticker also created box-on-box clutter against the card border and `Subagent` panels. Moving the borderless compact progress ticker to the top of the card (separated from `Subagent` panels and reply prose below by a single `<hr>` divider), rendering uniform pill-free muted `notation` step lines (`✓ <tool> · <concise summary>`) with smart `bash` command distillation and consecutive-`Thought` coalescing, and setting `transparent: true` on the spinner image produces a clean, readable top-to-bottom hierarchy.

## Affected Capabilities

- `feishu/bot-and-thread-cards.md` (modified)

## Out of Scope

- Changing `workflow.showActivity: true` (`pi`-style verbose `collapsible_panel` timeline) layout or behavior.
- Changing `config.jsonc` schema fields, `Subagent` lifecycle semantics, or `ApprovalCard` / `ThreadProgressCard` layouts.

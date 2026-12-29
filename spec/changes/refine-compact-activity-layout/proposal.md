# Proposal: Move Compact Activity Ticker to Top Inset Container Above Subagents & Replies

## Why

When `workflow.showActivity` is `false`, `StreamingReplyCard` previously rendered `Orchestrator`'s 4-line rolling progress ticker (`… N earlier step(s)`, recent 1-line steps, active spinner, and `[ Stop ]`) as unbordered bottom `footerElements` below `Subagent` panels and conversational reply prose. That inverted top-to-bottom reading order (`Subagent` and final reply appeared above earlier setup steps) and left gray telemetry text bleeding directly into normal white-canvas reply prose without a visual boundary. Moving the compact progress ticker to a subtle tinted-grey rounded inset container at the top of the card (and matching that inset container inside expanded `running` `Subagent` panels) restores chronological top-to-bottom hierarchy and crisp visual separation while still vanishing completely upon turn completion.

## Affected Capabilities

- `feishu/bot-and-thread-cards.md` (modified)

## Out of Scope

- Changing `workflow.showActivity: true` (`pi`-style verbose `collapsible_panel` timeline) layout or behavior.
- Changing `config.jsonc` schema fields, `Subagent` lifecycle semantics, or `ApprovalCard` / `ThreadProgressCard` layouts.

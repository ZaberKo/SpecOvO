## Why

`StreamingReplyCard` currently hard-truncates `Subagent` task prompts at 360 characters and `Subagent` completion previews at 240 characters, renders coalesced `Subagent` steps as an expanded multi-line Markdown dump rather than a 1-line collapsed row, folds active `running` `Subagent` steps before older completed `Orchestrator` blocks, and enforces only Feishu's 200-tag limit while ignoring Feishu's `30 KB` serialized card payload limit (`200860`). Additionally, teams using non-developer or demo groups need a symmetric `workflow.showActivity` toggle (default `true`, exposed on `ConfigCard`) to hide `Thinking` and `Tool` activity behind a clean animated spinning waiting bar while preserving conversational replies and `Subagent` dialogue, `workflow.web.provider` duplicates `SPECOVO_HOME/web-search.json` provider routing, and resolved (`Approved` / `Closed` / `Superseded`) TextFold Approval Cards currently discard interactive TextFold item folding and inline verification screenshots into a flat `Reviewed Items (N)` dump while falling back to raw `ou_...` IDs when `resolveMemberName` is unwired in `workflow-bridge.ts`.

## Affected Capabilities

- `storage/config-and-state.md`
- `agents/orchestrator-and-subagents.md`
- `feishu/cardkit-control-panels.md`
- `feishu/bot-and-thread-cards.md`
- `feishu/review-docs-and-approvals.md`

## Out of Scope

- Splitting `Subagent` runs into separate Feishu chat messages outside the parent `StreamingReplyCard`.
- Flattening `workflow.web: { enabled?: boolean }` into a top-level boolean or altering `SPECOVO_HOME/web-search.json` routing semantics.

## Global Updates

### `spec/OVERVIEW.md`

1. **`## 3. Capability Map`**:
   - `storage/config-and-state.md`: Update `symmetric config.jsonc` summary to include `workflow.showActivity` (`boolean`, default `true`) and note `workflow.web` as `{ enabled?: boolean }` (retiring `workflow.web.provider`).
   - `agents/orchestrator-and-subagents.md`: Note `pi-web-access` uses `SPECOVO_HOME/web-search.json` directly for search provider selection while `workflow.web.enabled` controls per-project availability.
   - `feishu/bot-and-thread-cards.md`: Update `StreamingReplyCard` summary to note untruncated `Subagent` prompts, reusable 1-line collapsed `Earlier steps (N)` `collapsible_panel`s, dual `<= 185`-tag & `<= 27 KB` JSON payload coalescing (folding completed root steps before active `running` `Subagent` steps), and `workflow.showActivity: false` animated spinning waiting-bar mode.
   - `feishu/cardkit-control-panels.md`: Note `Agent Activity` (`workflow.showActivity`) selector on `Global` and `Project Config Cards`.
   - `feishu/review-docs-and-approvals.md`: Note that `Approved` / `Closed` / `Superseded` Approval Cards preserve interactive TextFold `Points`/`Brief`/`Full` folding, per-item `.local-open` unfold, and inline verification screenshots (with resolved bound-group member display names on `Approved by <Name>`).

### `spec/CONSTITUTION.md`

1. **`## 2. Architectural & Security Boundaries`**:
   - Update `config.jsonc` `workflow` summary from `workflow.{orchestrator,subagent,idleTimeoutMinutes,web} (web: { enabled?: boolean, provider?: string | string[] })` to `workflow.{orchestrator,subagent,showActivity,idleTimeoutMinutes,web} (showActivity?: boolean defaulting to true; web?: { enabled?: boolean }, with search provider routing configured solely in SPECOVO_HOME/web-search.json)`.
2. **`## 3. Conventions & Taste`**:
   - Under **`pi`-Style Hierarchical Quiescent `StreamingReplyCard`, `[ Stop ]` Interrupt & Structured TextFold Approvals**: Specify that `StreamingReplyCard` renders `Subagent` prompts, `Thinking` (when `workflow.showActivity !== false`), and summaries untruncated by default, coalesces older steps at both root and `Subagent` levels into a reusable 1-line collapsed `collapsible_panel` (`Earlier steps (N)`, `expanded: false`) governed by both `<= 185` tagged nodes and `<= 27,000` UTF-8 bytes (folding completed root `Orchestrator` `Thinking`/`Tool` steps ahead of completed child steps inside an actively `running` `Subagent`), and when `workflow.showActivity === false` suppresses all `Thinking` and `Tool` panels in favor of an animated spinning waiting bar (rendered steadily at the bottom of the card inline with `[ Stop ]` while `phase === "streaming"`, and reused inside each `running` `Subagent` panel below its `prompt`, cleared upon completion) while preserving conversational text and `Subagent` `prompt`/`summary` dialogue.

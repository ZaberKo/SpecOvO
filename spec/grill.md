# Grill — `refine-streaming-trace-and-waiting-mode`

## Seed Intent

Remove the artificial 360-character truncation on `Subagent` prompts in `StreamingReplyCard` while enforcing both Feishu CardKit 2.0 limits (`<= 185` tags and `<= 27 KB` serialized JSON) with swapped Level 2/3 coalescing priority and a reusable 1-line collapsed `Earlier steps (N)` `collapsible_panel`, and add a symmetric `workflow.showActivity` boolean option (default `true`, exposed on `ConfigCard` and set to `false` on `evoclass_viewer`) that hides `Thinking` and `Tool` panels in chat reply cards behind an animated spinning waiting bar while preserving conversational text and `Subagent` dialogue (`prompt` + `summary`).

## Settled Decisions

- Keep `Subagent` panels embedded inside the single `StreamingReplyCard` per turn rather than splitting `Subagent` execution into separate Feishu messages.
- Remove `MAX_SUBAGENT_PROMPT_CHARS = 360` so `Subagent` `prompt`, `Thinking` (when `showActivity: true`), and `summary` render untruncated whenever the card fits within Feishu CardKit 2.0 limits.
- [GLOBAL] Unify coalesced older steps at both root (`Orchestrator`) and child (`Subagent`) levels into one reusable, collapsed-by-default (`expanded: false`) 1-line `collapsible_panel` (`Earlier steps (N)`), matching the visual height, border, and right chevron of `Thought` and `Tool` panels; enforce both CardKit 2.0 tag-node (`<= 185` tags) and byte-size (`<= 27,000` UTF-8 bytes) budgets across all `StreamingReplyCard` modes, swapping coalescing cascade Levels 2 and 3 so completed top-level `Orchestrator` `Thinking`/`Tool` steps fold *before* completed child steps of an actively `running` `Subagent` (and trimming folded `Earlier steps (N)` inner log bytes first before ever bounding `Subagent` dialogue or final reply prose).
- [GLOBAL] Add `workflow.showActivity?: boolean` to symmetric `config.jsonc` (default `true`, `project.workflow.showActivity ?? global.workflow.showActivity ?? true`, exposed directly on the main `ConfigCard` with `disabled: true` read-only support for ordinary `Member`s, and set to `false` on live `evoclass_viewer`): when `showActivity` is `false`, hide `Orchestrator` and `Subagent` `Thinking` and `Tool` panels — replacing active execution progress with an animated spinning waiting bar at root and inside `running` `Subagent` panels (cleared upon completion) — while still displaying `Orchestrator` conversational text blocks and `Subagent` panels containing their `prompt` and `summary` dialogue (also guarded by the `<= 185`-tag / `<= 27 KB` CardKit budget fallback).

## Open Frontier

None — ready for `spec-plan`.

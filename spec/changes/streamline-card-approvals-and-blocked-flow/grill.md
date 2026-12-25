# Grill: Streamline Card Approvals and Blocked-Workflow Thread Interaction

## Seed Intent

Streamline Feishu card and thread interactions across SpecOvO so approvals, change requests, blocker overrides, and blocked-workflow conversations rely on clean 1-click / 2-step card buttons paired with natural thread messages — eliminating clunky inline CardKit text-input forms, multi-click checkbox gates, plain-text alert spam, and duplicate automatic retry turns.

## Settled Decisions

- **Sequential Change Archival**: Synced and archived `spec/changes/unify-project-scratch-and-run-socket/` via `spec-sync` first (`7764ba4`) so this card and workflow interaction change plans and verifies cleanly against the updated `spec/` baseline.
- **[GLOBAL] Unified Minimal Approval Card (`Plan Review` & `Outcome Acceptance` — Zero Checkboxes, Zero Inline Feedback Input Form)**:
  1. Remove `yellow` `checker` checkboxes and `"Confirm all N flagged decisions to unlock Approve"` gating completely: render `yellow` items as numbered (`1.`, `2.`, ...) expanded decision/attention blocks in default `Brief` view (versus compact 1-line `green` bullets; `1. <takeaway>` in `Points`, and expanded `takeaway + key + full` for both `yellow` and `green` in `Full`) so `[ Approve ]` works in **1 click** and users can reference item numbers naturally in thread chat (e.g. `"1, 4 look good; adjust 3"`).
  2. Remove the bottom `Request changes...` text `<input>` + `[ Submit Changes ]` form completely: users request changes, confirm specific numbered items, or approve conversationally by sending normal messages in the thread. Whenever a user sends a thread message while a workflow is awaiting review (`plan_review` or `outcome_review` with an active Review Doc token), SpecOvO best-effort fetches any unresolved inline selection comments from that Review Cloud Doc and attaches them to the turn context for `Orchestrator` (non-fatally on API error).
- **[GLOBAL] Approval Card `red` (`blockingFindings`) 2-Step Inline Override (Zero `<input>` Form)**:
  - Replace the 3-step `Mandatory Override Reason` `<input>` form + popup modal on `red` Approval Cards with a clean 1-row 2-step inline button confirmation (`[ Override & Approve... ]` -> `Override blocking findings and approve?` + `[ Confirm Approve ]` / `[ Cancel ]`, matching `Abandon` and `Revert`), leaving free-text discussion to normal thread messages.
- **[GLOBAL] `Workflow Card` (`Blocked` Stage) Single-Turn Thread Reply & No Duplicate English Alert Bubble**:
  - Stop posting the redundant hardcoded English plain-text `Blocked on ...` chat message when entering `blocked` (the pinned `Workflow Card` already renders the red `Blocked` container + `[ Retry ]`).
  - Remove the automatic post-turn `tryContextualThreadRetry` second LLM turn on `blocked` thread replies so `Orchestrator` handles user questions, cancellations (`finish --abandon`), or recovery instructions (`specovo-bot stage ...`) directly in **one single turn / one streaming card**, reserving `[System Retry Triggered]` strictly for explicit `[ Retry ]` button clicks on the `Workflow Card`.

## Open Frontier

- None.

# Proposal: First-Principles Compact Live Progress Ticker & Natural `spec-sync` Closeout Prompt

## Why

1. **Compact Live Progress UX (`workflow.showActivity: false`)**: Even after moving the compact ticker to the top and removing extra boxes and inline-code pills, showing an unclickable `… N earlier step(s)` meta-line above `✓` action rows — along with completed `✓ Thought` rows and mixed raw `snake_case` RPC / `bash` tokens next to Title Case `Waiting for Subagent…` prose — created visual dissonance and wasted lines on non-actionable metadata. Rethinking `showActivity: false` from first principles as a pure 3+1 live action feed (up to 3 recent completed concrete actions + 1 active spinning status row with `transparent: true` spinner, zero `… N earlier step(s)` line, zero completed `✓ Thought` corpses, and one unified human-scannable English action vocabulary separated from `Subagent` panels and replies below by `<hr>`) makes live progress clean, aligned, and effortless to scan.
2. **`spec-sync` Closeout Prompt**: The trailing `(or push/open a PR/hold)` parenthetical in `skills/workflow/spec-sync/SKILL.md` caused models to output a stiff `A / B / C` multiple-choice menu with a pointless `C: 先 push / 开 PR 或暂不动` option on local repos. Asking naturally in one direct sentence between merging back into `<target-branch>` (`Merged`) vs. closing out while keeping `specovo/<workflow-slug>` (`Finished`) removes template noise while still honoring any custom delivery request if the user asks.

## Affected Capabilities

- `feishu/bot-and-thread-cards.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)

## Out of Scope

- Changing `workflow.showActivity: true` (`pi`-style verbose `collapsible_panel` timeline) layout or behavior.
- Changing `config.jsonc` schema fields, `Subagent` runtime lifecycle, or `specovo-bot finish` CLI flags.

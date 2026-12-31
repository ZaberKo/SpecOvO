# Proposal: First-Principles Compact Live Action Feed & Natural `spec-sync` Closeout Prompt

## Why

1. **Compact Live Action Feed (`workflow.showActivity: false`)**: Even after moving the compact ticker to the top and removing extra boxes and inline-code pills, showing an unclickable `… N earlier step(s)` meta-line above `✓` action rows — along with completed `✓ Thought` rows and mixed raw `snake_case` RPC / `bash` tokens next to Title Case `Waiting for Subagent…` prose — created visual dissonance and wasted lines on non-actionable metadata. Rethinking `showActivity: false` from first principles as a pure 3+1 borderless top live action feed (up to 3 recent completed concrete actions + 1 active spinning status row with `transparent: true` spinner, zero `… N earlier step(s)` line, zero completed `✓ Thought` or `subagent_spawn` corpses, and one unified human-scannable English action vocabulary — including multiline heredoc-aware `herdr` `Coder`/`Reviewer` actions — separated from `Subagent` panels and replies below by `<hr>`) makes live progress clean, aligned, and effortless to scan.
2. **`spec-sync` Closeout Prompt**: The trailing `(or push/open a PR/hold)` parenthetical and `Option A` / `Option B` labels in `skills/workflow/spec-sync/SKILL.md` caused models to output a stiff `A / B / C` multiple-choice menu with a pointless `C: 先 push / 开 PR 或暂不动` option on local repos. Asking naturally in one direct sentence between merging back into `<target-branch>` (`Merged`) vs. closing out while keeping `specovo/<workflow-slug>` (`Finished`) removes template noise while still honoring any custom delivery request if the user asks.

## Global Updates

- `spec/CONSTITUTION.md`: Under `## 3. Conventions & Taste` (`pi-Style Hierarchical Quiescent StreamingReplyCard`), update `Subagent` panel chrome so active `running` panels use `indigo`/`indigo-50` while completed `done` panels settle to quiet `grey`, wrap untruncated `Subagent` `prompt` inside a collapsed-by-default 1-line `Task prompt` `collapsible_panel` and label returned `summary` with `Result`, and replace the `workflow.showActivity === false` `4-line compact rolling live progress ticker` (`… N earlier steps` + `Thought` / `<tool> <args>` rows) description with the borderless top `3+1` live action feed (`16px`-aligned icon gutter across optional top `⋮  +<N> earlier` overflow spine + `<= 3` recent completed concrete actions + `1` active `transparent: true` spinning status row in unified pill-free English action phrasing, with `[ Stop ]` pinned stationary at the top-right corner of the progress block, separated from `Subagent` panels and reply prose below by `<hr>`, omitting completed `Thought`/`subagent_spawn` rows, and auto-clearing on completion).
- `spec/OVERVIEW.md`: Update the `feishu/bot-and-thread-cards.md` capability summary (`## 3. Capability Map`) to describe collapsed-by-default `Task prompt` + `Result`-labeled `Subagent` panels and `workflow.showActivity: false` as the borderless top `3+1` live action feed (`16px`-aligned left `⋮  +<N> earlier` spine + stationary top-right `[ Stop ]` + `transparent: true` animated spinner) auto-clearing on completion.

## Affected Capabilities

- `feishu/bot-and-thread-cards.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `execution/worktree-and-sandbox.md` (modified)
- `storage/config-and-state.md` (modified)

## Out of Scope

- Changing `workflow.showActivity: true` (`pi`-style verbose `collapsible_panel` timeline) layout or behavior.
- Changing `config.jsonc` schema fields, `Subagent` runtime lifecycle, or `specovo-bot finish` CLI flags.

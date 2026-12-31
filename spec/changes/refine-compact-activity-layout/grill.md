# Grill: First-Principles Compact Live Action Feed (`+N earlier`), Self-Explanatory `Subagent` Sections & Natural `spec-sync` Closeout Prompt

## Seed Intent

1. Rethink `StreamingReplyCard` (`workflow.showActivity: false` and `Subagent` panel internals) so live progress, `+N earlier` overflow count, `Subagent` task prompt vs. live activity vs. returned result, and completed `Subagent` visual weight are immediately self-explanatory and clean.
2. Clean up `skills/workflow/spec-sync/SKILL.md` closeout confirmation wording so `Orchestrator` asks naturally whether to merge back into `<target-branch>` (`Merged`) or close out keeping `specovo/<workflow-slug>` (`Finished`) without dumping a robotic `A / B / C` menu with a filler `"push / open a PR / hold"` option.

## Settled Decisions

- **[GLOBAL] Borderless top 3+1 live action feed with stationary top-right `[ Stop ]`, left vertical `⋮` `+N earlier` spine & `16px`-aligned icon gutter (`showActivity: false`)**:
  - Render the live progress feed flush at the **top** of `StreamingReplyCard` while `phase === "streaming"` (zero outer `interactive_container` box), separated from any `Subagent` panels and conversational `Text` blocks below by a single `{ tag: "hr", element_id: "str_act_hr" }` rule (omitted when no `Subagent` or `Text` exists below yet; removed completely when `phase === "completed"`).
  - Align every compact progress row (`⋮`, `✓`, `✗`, and `⟳`) in a shared 2-column CardKit 2.0 `column_set` grid (left `column` fixed `width: "16px"` with `horizontal_align: "center"` + `horizontal_spacing: "small"` + right `weighted` `notation` text column) so both the icon center axis and the text start edge align pixel-for-pixel across Desktop and Mobile without Unicode space-width guessing.
  - Keep up to `3` recent completed concrete tool action rows + `1` live spinning active row (omitting completed `Thinking` / `subagent_spawn` rows from the completed trail, while `Thinking…` / `Spawning Subagent…` still display live on the spinner row when active); whenever older completed concrete tool actions have rolled out of the 3-row completed trail (`hiddenCount > 0`), render a left-aligned timeline spine row at the top of the stack (`<font color='grey'>⋮</font>` in the `16px` icon column + `<font color='grey'>+<N> earlier</font>` in the right text column: `str_wait_ear` at root, `sa_we_<n>` inside expanded `running` `Subagent` panels).
  - Pin `[ Stop ]` (`str_stop_btn`) stationary at the **top-right corner** of the root progress block (`str_stop_row` outer 2-column `column_set` with `vertical_align: "top"` on the right `auto` column so `[ Stop ]` never floats awkwardly in the middle of the card and `sealZombieStreamingCard` replaces `str_stop_row` atomically on crash recovery).
  - Render every completed and active action row in one unified, pill-free English UI action vocabulary, sanitizing backticks to single quotes, and set `transparent: true` on CardKit 2.0 `{ tag: "img" }` spinner elements (`[255, 255, 255]` on GIF89a palette index 0).
- **[GLOBAL] Self-explanatory `Subagent` panel internals (`Task prompt` collapsed 1-line bar + `Result` subheading + calm completed `grey` chrome)**:
  - Render `block.prompt` inside a 1-line collapsed-by-default (`expanded: false`) inner `collapsible_panel` (`sa_tsk_<n>`, `border.color: "grey"`, `header.background_color: "grey"`, titled `Task prompt` or `Task prompt · +<N> follow-up(s)` when `↳ Follow-up:` instructions were appended) preserving 100% of the untruncated Markdown (`escapeCardMarkdownOutsideCode`) when clicked open without flooding the screen while `Subagent` runs or burying the returned report when finished.
  - Label `block.summary` with a subtle `<font color='grey'>Result</font>` subheading (separated by `{ tag: "hr" }` when middle trace panels precede it) so input task vs. output report are immediately distinguishable.
  - Reserve `indigo` / `indigo-50` highlight chrome strictly for actively `running` `Subagent` panels (`● Subagent <id> · <description> · Running…`), transitioning completed (`status === "done"`) `Subagent` panels to calm `grey` border + `grey` header (`✓ Subagent <id> · <description> · <duration>`).
- **Natural 2-choice `spec-sync` closeout question**:
  - Remove the `(or push/open a PR/hold)` parenthetical and `Option A` / `Option B` labels from `skills/workflow/spec-sync/SKILL.md` Step 3/4 (and mirror in `buildApprovalVerifiedWakePrompt`).

## Open Frontier

None — converged and confirmed by user (`Option A`).

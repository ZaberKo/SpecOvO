# Grill: Move Compact Activity Ticker Above Subagents/Replies with Distinct Inset Container Boundary

## Seed Intent

Fix the `workflow.showActivity: false` (`StreamingReplyCard`) visual hierarchy and boundary design so the live rolling progress ticker sits at the top of the card (above `Subagent` panels and streaming conversational reply text) inside a distinct inset container instead of floating borderlessly at the bottom below the reply prose.

## Settled Decisions

- **Top-to-bottom visual hierarchy (`showActivity: false`)**: Place the compact rolling live progress ticker at the **top** of `StreamingReplyCard` while `phase === "streaming"`, rendering all `Subagent` panels and streaming conversational reply `Text` blocks **below** it (and removing the top progress container completely once `phase === "completed"`).
- **Distinct container boundary**: Wrap the root compact rolling progress ticker (up to 3 recent completed 1-line steps + `… N earlier step(s)` overflow counter + active spinning row + right-aligned `[ Stop ]` button) inside a subtle rounded tinted-grey Linear `interactive_container` (`str_act_box`, `background_style: "grey-50"`, `border_color: "grey"`, `corner_radius: "8px"`), and wrap each expanded `running` `Subagent` panel's inner compact progress ticker in a matching subtle tinted-grey inset container (`sa_act_<n>`, `corner_radius: "6px"`) below `block.prompt` instead of a bare `<hr>` divider.
- **Visual communication preference**: User delegated visual styling details directly to implementation without prose Q&A.

## Open Frontier

(None — ready for planning and implementation.)

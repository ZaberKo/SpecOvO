# Grill: Move Compact Activity Ticker to Borderless Top Zone Above Subagents & Replies

## Seed Intent

Fix the `workflow.showActivity: false` (`StreamingReplyCard`) visual hierarchy, boundary, compact tool-call formatting, and spinner transparency so live progress sits cleanly at the top of the card above `Subagent` panels and streaming conversational replies without extra nested boxes or ugly inline-code pills.

## Settled Decisions

- **Top-to-bottom visual hierarchy with clean `<hr>` divider (no extra outer box)**: Render the compact 4-line rolling progress ticker flush at the **top** of `StreamingReplyCard` while `phase === "streaming"`, separated from any `Subagent` panels and conversational `Text` blocks below by a single subtle `{ tag: "hr" }` divider (`str_act_hr`, omitted when no content blocks exist below yet, and removed completely alongside the ticker when `phase === "completed"`). Inside expanded `running` `Subagent` panels, likewise keep the compact progress ticker borderless below `block.prompt` separated by `{ tag: "hr" }` rather than adding a nested box.
- **Calm, pill-free single-line step typography & `bash` command distillation**: Eliminate inline-code backticks (`` `...` ``) from compact progress rows and `Waiting for Subagent <id>…` status labels so every row renders in uniform muted `notation` `<font color='grey'>...</font>` (`✓ <tool> · <summary>` / `<font color='red'>✗ <tool> · <summary></font>`), coalesce consecutive completed `Thought` blocks into a single `✓ Thought` line, omit verbose message bodies on compact `send_message → <target>` lines, and distill `bash` commands (stripping trivial `cd` / `pwd` / `true` / `set -e` prefixes, stripping `--note` / `-m` / `--message` / `--summary` / `--title` / `--reason` / `--prompt` prose flags, heredoc tails, and stderr redirects, and collapsing remaining long quoted literals).
- **True transparent spinner GIF (`transparent: true` + white palette index 0)**: Set `transparent: true` on CardKit 2.0 `{ tag: "img" }` spinner elements (preventing Feishu's default opaque grey image background) and set GIF89a transparent palette index 0 RGB to `[255, 255, 255]` to avoid dark downscaling fringes.

## Open Frontier

(None — ready for implementation and verification.)

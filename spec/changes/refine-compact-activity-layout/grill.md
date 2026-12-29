# Grill: First-Principles Compact Live Action Feed (`+N earlier`) & Natural `spec-sync` Closeout Prompt

## Seed Intent

1. Rethink the `workflow.showActivity: false` (`StreamingReplyCard`) live progress UX so concrete recent actions, the active transparent spinner, and the rolled-off earlier-step count (`+N earlier`) read cleanly and harmoniously above `Subagent` panels and conversational replies.
2. Clean up `skills/workflow/spec-sync/SKILL.md` closeout confirmation wording so `Orchestrator` asks naturally whether to merge back into `<target-branch>` (`Merged`) or close out keeping `specovo/<workflow-slug>` (`Finished`) without dumping a robotic `A / B / C` menu with a filler `"push / open a PR / hold"` option.

## Settled Decisions

- **[GLOBAL] Borderless top 3+1 live action feed with quiet right-aligned `+N earlier` counter (`showActivity: false`)**:
  - Render the live progress feed flush at the **top** of `StreamingReplyCard` while `phase === "streaming"` (zero outer `interactive_container` box), separated from any `Subagent` panels and conversational `Text` blocks below by a single `{ tag: "hr", element_id: "str_act_hr" }` rule (omitted when no `Subagent` or `Text` exists below yet; removed completely when `phase === "completed"`).
  - Keep the left column strictly aligned on concrete actions: up to `3` recent completed concrete tool actions + `1` live spinning active row (omitting completed `Thinking` / `subagent_spawn` rows from the completed trail, while `Thinking…` / `Spawning Subagent…` still display live on the spinner row when active).
  - Whenever older completed concrete tool actions have rolled out of the 3-row completed trail (`hiddenCount > 0`), display a quiet, borderless, pill-free muted `notation` counter `<font color='grey'>+<N> earlier</font>` right-aligned on the active spinner row (immediately to the left of `[ Stop ]` at root via `str_wait_ear`, and right-aligned at the end of `sa_wt_<n>` inside expanded `running` `Subagent` panels via `sa_we_<n>`), preserving pure left-edge action alignment without spending a vertical row on a mismatched `… N earlier step(s)` line or adding a pill box next to `[ Stop ]`.
  - Render every completed and active action row in one unified, pill-free English UI action vocabulary (`Read <path>`, `Edit <path>`, `Write <path>`, `Search <query>`, `Fetch <url>`, `Switch stage → <Stage>`, `Start workflow <slug>`, `Send approval card`, `Finish workflow`, multiline-heredoc-aware `Herdr` `Coder`/`Reviewer` actions, `Read Feishu doc/messages/wiki`, `Message → Subagent <id>`, `Report → Orchestrator`, `Check Subagents`, `Run <cmd>`), sanitizing any backticks to single quotes.
  - Set `transparent: true` on CardKit 2.0 `{ tag: "img" }` spinner elements and `[255, 255, 255]` on GIF89a palette index 0.
- **Natural 2-choice `spec-sync` closeout question**:
  - Remove the `(or push/open a PR/hold)` parenthetical and `Option A` / `Option B` labels from `skills/workflow/spec-sync/SKILL.md` Step 3/4 (and mirror in `buildApprovalVerifiedWakePrompt`) so `Orchestrator` asks naturally in one direct sentence whether to merge back into `<target-branch>` (`Merged`) or close out keeping `specovo/<workflow-slug>` (`Finished`).

## Open Frontier

(None — ready for implementation and verification.)

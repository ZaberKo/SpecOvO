# Grill: First-Principles Compact Live Progress Ticker & Natural `spec-sync` Closeout Prompt

## Seed Intent

1. Rethink the `workflow.showActivity: false` (`StreamingReplyCard`) live progress UX from first principles so every row in the top progress zone looks cohesive and purposeful (eliminating the visually mismatched `… N earlier step(s)` row, completed `✓ Thought` clutter, extra boxes, backtick pills, and opaque spinner matte).
2. Clean up `skills/workflow/spec-sync/SKILL.md` closeout confirmation wording so `Orchestrator` asks naturally whether to merge back into `<target-branch>` (`Merged`) or close out keeping `specovo/<workflow-slug>` (`Finished`) without dumping a robotic `A / B / C` menu with a filler `"push / open a PR / hold"` option.

## Settled Decisions

- **Pure 3+1 live action ticker (`showActivity: false`, zero `… N earlier step(s)`, zero `✓ Thought` corpses)**:
  - Render the live progress ticker flush at the **top** of `StreamingReplyCard` while `phase === "streaming"` (zero outer `interactive_container` box), separated from any `Subagent` panels and conversational `Text` blocks below by a single `{ tag: "hr", element_id: "str_act_hr" }` rule (omitted when no `Subagent` or `Text` exists below yet; removed completely when `phase === "completed"`).
  - Show only **concrete actions** in the completed trail (up to `3` recent completed tool actions + `1` live spinning active row; older completed actions smoothly roll off the top with **zero** `… N earlier step(s)` meta-line, and completed `Thinking` / `subagent_spawn` steps leave zero history rows while `Thinking…` / `Spawning Subagent…` still show live on the spinner row when active).
  - Render every completed and active action row in one unified, pill-free English UI action vocabulary (`Read <path>`, `Edit <path>`, `Write <path>`, `Search <query>`, `Fetch <url>`, `Switch stage → <Stage>`, `Start workflow <slug>`, `Send approval card`, `Finish workflow`, `Dispatch to Coder/Reviewer`, `Coder/Reviewer turn completed`, `Read Feishu doc/messages`, `Message → Subagent <id>`, `Report → Orchestrator`, `Check Subagents`, `Run <cmd>`).
  - Set `transparent: true` on CardKit 2.0 `{ tag: "img" }` spinner elements and `[255, 255, 255]` on GIF89a palette index 0.
- **Natural 2-choice `spec-sync` closeout question**:
  - Remove the `(or push/open a PR/hold)` parenthetical from `skills/workflow/spec-sync/SKILL.md` Step 3 and instruct `Orchestrator` to ask concisely in natural prose whether to merge back into `<target-branch>` (`Merged`) or close out keeping `specovo/<workflow-slug>` (`Finished`), without listing rigid `A / B / C` lettered menus or unsolicited `"push / open a PR / hold"` filler options.

## Open Frontier

(None — ready for implementation and verification.)

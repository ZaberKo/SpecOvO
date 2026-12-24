---
name: spec-apply
description: >-
  Orchestrate non-blocking implementation and incremental rework for an approved
  spec/changes/<workflow-slug>/ package inside the single workflow worktree.
  Orchestrator exclusively owns spec/ and stage control (`specovo-bot stage apply`),
  delegating heavy interactive Coder execution inside `herdr --session specovo`
  to a persistent Subagent via `subagent_spawn` or `send_message`.
---

# Spec Apply (SpecOvO `Orchestrator`)

Deliver an approved `spec/changes/<workflow-slug>/` package inside the workflow's single Git worktree (`projects/<project>/worktrees/<workflow-slug>/`, where `./spec/` and project code live together) while keeping `Orchestrator` exclusively in charge of `spec/` authoring and stage transitions.

## Process

### 1. Stage Transition & Zero-Code Check

1. **Zero-Code Shortcut**: Check `<worktree>/spec/changes/<workflow-slug>/tasks.md`. If `tasks.md` is omitted (zero-code `Global Updates` or baseline bootstrap), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Set Workflow Stage to `Apply`**: If the workflow is not already in `Apply` (for example on a `Maintainer` fast-track skip of Plan Review, or when returning from `Verify` / `[System Revision Requested]` for rework), run:
   ```bash
   specovo-bot stage apply [--note "<concise rework or coding focus>"]
   ```

### 2. Delegate Heavy `Coder` Execution to a Persistent `Subagent`

Never run `herdr` directly inside `Orchestrator` `bash`. Delegate `Coder` supervision to a persistent `Subagent` (either spawning a new one via **`subagent_spawn`** on round 1, or resuming the existing coding `Subagent` via **`send_message`** on incremental rework / follow-up edits so it retains full session context):

1. **`subagent_spawn({ description, task })` (or `send_message({ id, message })` to reuse an existing coding `Subagent`)**:
   - Write the `task` / `message` brief in English, specifying:
     - Project & workflow identifier `<project>/<workflow-slug>` (used as the `Herdr` workspace `--label` inside `herdr --session specovo`), worktree path `<worktree>`, proof artifacts directory `SPECOVO_PROOF_ARTIFACTS_DIR` (`projects/<project>/artifacts/<workflow-slug>/`), and `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`).
     - Any natural-language user `coder` harness/model/thinking preference stated in the thread (`User Request > Project config.jsonc > Global config.jsonc`), plus exact run-proven `Must Fix` defects or revision instructions if this is a rework round.
     - Clear instructions for the `Subagent`: read `coding-harnesses` (`SKILL.md` + matching `references/<harness>.md`) and `herdr`, ensure workspace `<project>/<workflow-slug>` exists in `herdr --session specovo`, start or reuse the interactive `Coder` pane, prompt `Coder` to read and execute `$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md` against `<worktree>/spec/` (keeping all `spec/` files except `tasks.md` `- [x]` checkboxes strictly read-only; if `Coder` hits an out-of-Spec business ambiguity, `Subagent` immediately messages you via `send_message`), and return a concise completion summary once all `tasks.md` items are `- [x]` and `git status --porcelain` is clean.
2. **Return to `idle` Immediately**:
   - Once `subagent_spawn` or `send_message` is dispatched, finish your turn right away without filler chatter. The active Feishu reply card stays open automatically and streams the `Subagent`'s nested steps live until work reaches quiescence, while your `idle` state lets any mid-run user thread message enter immediately.

### 3. Mid-Run Questions, User Revisions & Handoff to `Verify`

- **`Subagent` Question (`Message from <id>`)**:
  - If `<worktree>/spec/` or `MEMORY.md` already settles the question, answer the `Subagent` directly via `send_message({ id, message })` and end your turn so the same streaming card continues seamlessly.
  - If a genuine product decision is needed from the user, ask **one** concise, natural question in-thread (the reply card seals cleanly while waiting for human input); once the user replies, **update and commit `<worktree>/spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) FIRST**, then resume the `Subagent` via `send_message({ id, message })`.
- **Mid-Run User Steering or Post-`[ Stop ]` Adjustment**:
  - Always update and commit `<worktree>/spec/changes/<workflow-slug>/` FIRST whenever requirements change (`Orchestrator` is the sole author of `spec/`), then call `send_message({ id, message })` to steer or resume the `Subagent` (`[ Stop ]` leaves the `Subagent` `interrupted` and the `Herdr` workspace intact so it resumes cleanly in place).
- **Completion -> `Verify`**:
  - When `Subagent <id> finished` arrives with all `tasks.md` items `- [x]`, immediately follow [../spec-verify/SKILL.md](../spec-verify/SKILL.md).

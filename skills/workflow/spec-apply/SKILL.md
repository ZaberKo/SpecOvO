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

Deliver an approved `spec/changes/<workflow-slug>/` package inside `<worktree>` (`projects/<project>/worktrees/<workflow-slug>/`, where `./spec/` and project code live together) while keeping `Orchestrator` exclusively in charge of `spec/` authoring and stage transitions.

## Process

### 1. Stage Transition (Provisions the Workflow's `Herdr` Workspace) & Zero-Code Check

1. **Zero-Code Shortcut**: Check `<worktree>/spec/changes/<workflow-slug>/tasks.md`. If `tasks.md` is omitted (zero-code `Global Updates` or baseline bootstrap), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Set Workflow Stage to `Apply` FIRST**: Whenever the workflow is not already in `Apply` (for example when the user approves a plan in chat without clicking `[ Approve ]`, asks to fast-track skip Plan Review, or returns from `Verify` / `Acceptance` for rework or follow-up fixes), **always run `specovo-bot stage apply` before spawning or messaging the coding `Subagent`** — this updates the pinned Workflow Card (auto-locking any unclicked Plan Approval Card) and ensures the workflow's dedicated `Herdr` workspace (`<project>/<workflow-slug>`) is provisioned:
   ```bash
   specovo-bot stage apply [--note "<concise rework or coding focus>"]
   ```

### 2. Delegate Heavy `Coder` Execution to a Persistent `Subagent`

Never run `herdr` directly inside `Orchestrator` `bash`. Delegate `Coder` supervision to a persistent `Subagent` (`subagent_spawn` on round 1, or `send_message` to reuse the existing coding `Subagent` on rework / follow-up edits):

1. **Keep the Brief High-Level & Objective (No Raw `herdr` CLI Flags)**:
   - The `Subagent` already receives its pre-provisioned `Herdr` Workspace ID, primary `coder` Tab/Pane IDs, `$SPECOVO_PROOF_ARTIFACTS_DIR`, `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`), effective `development` config, and `coding-harnesses` skill automatically.
   - In your English `task` / `message`, simply state:
     - Goal: drive `Coder` via `coding-harnesses` to execute `$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md` for workflow `<workflow-slug>` inside `<worktree>` (keeping all `spec/` files except `tasks.md` `- [x]` checkboxes strictly read-only, escalating any out-of-Spec product ambiguity via `send_message`, and returning a concise summary once all `tasks.md` items are `- [x]` and `git status --porcelain` is clean).
     - Any natural-language user `coder` harness/model/thinking override (`User Request > Project config.jsonc > Global config.jsonc`).
     - Exact run-proven `Must Fix` defects or revision instructions if this is an incremental rework round.
2. **Return to `idle` Immediately**:
   - Finish your turn right after dispatching `subagent_spawn` or `send_message` without filler status chatter. The active Feishu reply card stays open automatically to stream the `Subagent`'s nested steps until quiescence, while your `idle` state lets user thread messages enter immediately.

### 3. Mid-Run Questions, User Revisions & Handoff to `Verify`

- **`Subagent` Question (`Message from <id>`)**:
  - If `<worktree>/spec/` or `MEMORY.md` already settles it, answer directly via `send_message({ id, message })` and end your turn so the same streaming card continues seamlessly.
  - If a genuine product decision is needed from the user, ask **one** concise, natural question in-thread; once answered, **update and commit `<worktree>/spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) FIRST**, then resume the `Subagent` via `send_message({ id, message })`.
- **Mid-Run User Steering or Post-`[ Stop ]` Pivot (4-Case Triage)**:
  1. **Runtime / execution guidance only (zero Spec change)**: Relay directly via `send_message({ id, message })` without editing `spec/`.
  2. **Incremental requirement change on the same goal**: Keep `<worktree>`, **update and commit `<worktree>/spec/changes/<workflow-slug>/` FIRST** (`Orchestrator` is the sole author of `spec/`), then call `send_message({ id, message })` to steer or resume the `Subagent`.
  3. **Complete goal replacement or base-branch reset**: Confirm briefly if discarding unmerged work wasn't explicit, run `specovo-bot finish --abandon` to tear down the old worktree/Herdr workspace, and start a fresh workflow via `specovo-bot start <new-slug> [--base <ref>]`.
  4. **Separate parallel feature while keeping this workflow running**: Leave the current `Subagent` running and suggest opening a new `@Bot` thread for the parallel task.
- **Completion -> `Verify`**:
  - When `Subagent <id> finished` arrives with all `tasks.md` items `- [x]`, immediately follow [../spec-verify/SKILL.md](../spec-verify/SKILL.md).

---
name: spec-apply
description: >-
  Orchestrate implementation and incremental rework for spec/changes/<workflow-slug>/
  inside the workflow worktree: set `specovo-bot stage apply` and delegate
  interactive Coder execution inside `herdr --session specovo` to a persistent
  Subagent via `subagent_spawn` or `send_message`.
---

# Spec Apply (`Apply` Phase)

Deliver `spec/changes/<workflow-slug>/` inside `<worktree>`:

## Process

### 1. Zero-Code Check & Stage Transition

1. **Zero-Code Shortcut**: If `<worktree>/spec/changes/<workflow-slug>/tasks.md` is omitted, proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Enter `Apply` Stage First** (updates the pinned Workflow Card, locks any unclicked Plan Approval Card, and ensures the workflow's `Herdr` workspace is provisioned):
   ```bash
   specovo-bot stage apply [--note "<concise coding or rework focus>"]
   ```

### 2. Delegate `Coder` Execution to a Persistent `Subagent`

Use `subagent_spawn` on round 1, or `send_message` to reuse the existing coding `Subagent` on incremental rework / follow-up edits:
- Keep the brief high-level and objective (`Subagent` already receives its pre-provisioned `Herdr` Workspace/Tab/Pane IDs, `$SPECOVO_PROOF_ARTIFACTS_DIR`, `$SPECOVO_SKILLS_DIR` at `SPECOVO_HOME/skills/development/`, effective `development` config, and `coding-harnesses` skill):
  - Goal: drive `Coder` via `coding-harnesses` to execute `$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md` for `<workflow-slug>` inside `<worktree>` (keeping all `spec/` files except `tasks.md` `- [x]` checkboxes read-only, escalating any uncovered Spec ambiguity via `send_message`, and returning a concise summary once all `tasks.md` items are `- [x]` and `git status --porcelain` is clean).
  - Include any user `coder` harness/model/thinking override and exact run-proven `Must Fix` defects or revision instructions on rework rounds.

### 3. Ambiguity Escalations & Handoff to `Verify`

- **`Subagent` Ambiguity Question (`Message from <id>`)**: If `<worktree>/spec/` or `MEMORY.md` already answers it, reply directly via `send_message`; if a human product decision is required, ask **one** concise question in-thread, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) once answered, and resume via `send_message`.
- **Coding Complete -> `Verify`**: When `Subagent <id> finished` arrives with all `tasks.md` items `- [x]`, proceed immediately to [../spec-verify/SKILL.md](../spec-verify/SKILL.md).

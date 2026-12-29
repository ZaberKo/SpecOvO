---
name: spec-apply
description: >-
  Orchestrate implementation and incremental rework for spec/changes/<workflow-slug>/
  inside the workflow worktree: set `specovo-bot stage apply` and delegate
  interactive Coder execution inside `herdr --session specovo` to a persistent
  Subagent via `subagent_spawn` or `send_message`.
---

# Spec Apply (`Apply` Phase)

Deliver `spec/changes/<workflow-slug>/` inside `<worktree>`.

## Process

### 1. Zero-Code Check & Stage Transition

1. **Zero-Code Shortcut**: If `<worktree>/spec/changes/<workflow-slug>/tasks.md` is omitted, proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Enter `Apply` Stage First** (updates the pinned Workflow Card, locks any unclicked Plan Approval Card, and ensures the workflow's `Herdr` workspace in `herdr --session specovo` is provisioned):
   ```bash
   specovo-bot stage apply [--note "<concise localized coding or rework status>"]
   ```

### 2. Delegate `Coder` Execution to the Workflow's `Herdr` Supervision `Subagent`

Delegate to one `Herdr` supervision `Subagent` — spawn a fresh `Subagent` via `subagent_spawn` when no `Subagent` exists or when prior reconnaissance `Subagent`s carry bulky raw dumps, or reuse a clean, focused diagnostic `Subagent` via `send_message` when its context directly aids implementation — and reuse that supervision `Subagent` via `send_message` across `Verify` and incremental rework rounds:
- Keep the brief concise and objective (`Subagent` automatically receives its pre-provisioned `Herdr` Workspace/Tab/Pane IDs, `$SPECOVO_ARTIFACTS_DIR`, `$SPECOVO_SKILLS_DIR` (`skills/development`), effective `development` config, and `coding-harnesses`):
  - Target `<workflow-slug>` and `<worktree>`, instructing `Subagent` to drive `Coder` via `coding-harnesses` to execute `$SPECOVO_SKILLS_DIR/spec-apply/SKILL.md`.
  - Any user `coder` override (e.g. harness, model, thinking, permission, or CLI args); on rework rounds, pass **exact user revision wording or validated `Reviewer` `Must Fix` defects (`file:line` + failing commands/reproduction outputs + the `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` file path) verbatim** without lossy second-hand paraphrasing.

### 3. Ambiguity Escalations & Handoff to `Verify`

- **`Subagent` Question (`Message from <id>`)**: Check `<worktree>/spec/`, `<repoPath>`, and `MEMORY.md` (or relevant Feishu context) first. If already answered, reply directly via `send_message`. If a genuine human product/Spec decision is needed, ask concisely in-thread (leading with a recommended default and grouping tightly coupled points if more than one); once answered, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) *whenever the answer alters or adds Spec requirements* (relay pure runtime/environment answers directly), then resume via `send_message`. *(Do not advance to `Verify` on an interim `Subagent <id> finished` wake while an ambiguity question or unchecked `- [ ]` tasks remain open.)*
- **Coding Complete -> `Verify`**: Once `Subagent <id> finished` arrives with all `tasks.md` items marked `- [x]` and clean `git status`, proceed to [../spec-verify/SKILL.md](../spec-verify/SKILL.md) (unless the user explicitly requested skipping `Verify`).

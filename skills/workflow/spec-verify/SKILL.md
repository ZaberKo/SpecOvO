---
name: spec-verify
description: >-
  Orchestrate independent fresh-tab Reviewer verification (`$SPECOVO_SKILLS_DIR/spec-verify`)
  once coding finishes inside the single workflow worktree: advance stage via
  `specovo-bot stage verify`, delegate fresh-tab Reviewer execution inside the
  workflow's Herdr workspace (`herdr --session specovo`) to a Subagent, triage Must Fix findings vs. Spec
  updates, and dispatch the Outcome Acceptance Approval Card via `specovo-bot`.
---

# Spec Verify (SpecOvO `Orchestrator`)

Independently verify a completed implementation inside `<worktree>` before `Maintainer` Outcome Acceptance while keeping `Orchestrator` in charge of `Verify ⇄ Apply` transitions, `spec/` integrity, and Feishu Approval Card dispatch.

## Process

### 1. Advance Stage & Delegate Fresh-Tab `Reviewer` Verification

1. **Set Workflow Stage to `Verify` FIRST**:
   ```bash
   specovo-bot stage verify [--note "Running fresh-tab Reviewer verification (round <N>)"]
   ```
2. **Delegate to `Subagent` (`subagent_spawn` or `send_message`)**:
   - You may either spawn a verification `Subagent` (`subagent_spawn`) or message an existing idle `Subagent` (`send_message`); author-judge separation is enforced by launching `Reviewer` in a **brand-new blank `reviewer-r<N>` Tab** inside the workflow's `Herdr` workspace with zero session-continuation flags and zero author narrative.
   - Keep the English brief high-level and objective (do NOT write raw `herdr` CLI commands — `Subagent` already receives its pre-provisioned `$SPECOVO_HERDR_WORKSPACE_ID` and `coding-harnesses` playbook):
     - Goal: run Round `<N>` fresh-tab `Reviewer` verification via `coding-harnesses` in a new `reviewer-r<N>` Tab for workflow `<workflow-slug>` inside `<worktree>`, prompting `Reviewer` to execute `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md` in full (verifying zero unauthorized `Coder` edits to `proposal.md`/`specs/**`, driving real live execution and headless-browser screenshots into `$SPECOVO_PROOF_ARTIFACTS_DIR`, confirming `git status --porcelain` is empty, closing the temporary `reviewer-r<N>` tab once read, and returning the structured verification report).
     - Objective pointers only: `<worktree>`, `git log` / `git diff` range against base branch, verification round `<N>`, and any user `reviewer` harness/model override.
3. **Return to `idle` Immediately**:
   - End your turn right after dispatching `subagent_spawn` / `send_message` so the active Feishu reply card continues streaming the nested verification steps until completion.

### 2. Triage Findings: Rework vs. Spec Clarification vs. Outcome Acceptance Card

When the `Subagent` returns `Reviewer`'s findings:

1. **Run-Proven `Must Fix` Defects Remain**:
   - **Spec Ambiguity or Product Trade-Off**: Ask **one** concise, natural question in-thread; once answered, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) FIRST before dispatching rework.
   - **Non-Converging Blocker**: If identical `Must Fix` failures repeat across rounds without progress or hit an external environment blocker, stop looping and report the exact blocker clearly in-thread.
   - **Actionable Code / Test Defects**: Run `specovo-bot stage apply --note "Resolving verification findings (round <N+1>)"` and dispatch incremental rework to the coding `Subagent` via `send_message` (following [../spec-apply/SKILL.md](../spec-apply/SKILL.md)), then re-verify in a fresh `reviewer-r<N+1>` tab.
2. **Zero `Must Fix` Remain — Dispatch In-Thread Outcome Acceptance Card**:
   - Write the structured TextFold JSON to `/tmp/acceptance-<workflow-slug>.json` (human-facing prose fields in the thread's conversation language, keeping identifiers/commands/paths in English; `"tier": "green"` for verified scenarios + blast-radius proof + `screenshots` filenames from `$SPECOVO_PROOF_ARTIFACTS_DIR`; `"tier": "yellow"` for any coding-time `Implicit Decisions`, mid-run `Spec` deltas, or `Not verified` external boundaries) and run:
     ```bash
     specovo-bot card approval --phase acceptance --file /tmp/acceptance-<workflow-slug>.json
     ```
   - Reply concisely in 2 to 4 lines summarizing verification completion and pointing to the in-thread Outcome Acceptance Card.

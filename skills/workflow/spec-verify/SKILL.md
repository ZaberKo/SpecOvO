---
name: spec-verify
description: >-
  Orchestrate independent fresh-tab Reviewer verification (`$SPECOVO_SKILLS_DIR/spec-verify`)
  inside the workflow's `herdr --session specovo` workspace: advance stage via
  `specovo-bot stage verify`, delegate fresh-tab `reviewer-r<N>` execution to a
  Subagent, triage Must Fix findings, and dispatch the Outcome Acceptance card.
---

# Spec Verify (`Verify` Phase)

Independently verify a completed implementation inside `<worktree>` before Outcome Acceptance.

## Process

### 1. Enter `Verify` Stage & Delegate Fresh-Tab `Reviewer`

1. **Advance Stage**:
   ```bash
   specovo-bot stage verify [--note "Running fresh-tab Reviewer verification (round <N>)"]
   ```
2. **Delegate to `Subagent` (`subagent_spawn` or `send_message`)**:
   - Author-judge separation is enforced by launching `Reviewer` in a **brand-new blank `reviewer-r<N>` Tab** inside the workflow's `Herdr` workspace with zero session-continuation flags and zero author narrative.
   - Pass objective pointers (`<worktree>`, `git log` / `git diff` range against base branch, verification round `<N>`, and any user `reviewer` harness/model override) and instruct `Subagent` to run Round `<N>` fresh-tab verification via `coding-harnesses` + `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md` (verifying zero unauthorized `Coder` edits to `proposal.md`/`specs/**`, driving real live execution and headless-browser screenshots into `$SPECOVO_PROOF_ARTIFACTS_DIR`, confirming `git status --porcelain` is empty, closing the temporary `reviewer-r<N>` tab once read, and returning the structured report).

### 2. Triage Findings vs. Outcome Acceptance Dispatch

When `Subagent` returns `Reviewer`'s findings:
1. **Run-Proven `Must Fix` Defects Remain**:
   - **Spec Ambiguity / Product Trade-Off**: Ask **one** concise question in-thread; once answered, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - **Non-Converging Blocker**: If identical `Must Fix` failures repeat across rounds without progress or hit an external environment blocker, stop looping and report the exact blocker in-thread.
   - **Actionable Code / Test Defects**: Follow [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (`specovo-bot stage apply` + `send_message` to the coding `Subagent`), then re-verify in a fresh `reviewer-r<N+1>` tab.
2. **Zero `Must Fix` Remain — Publish Outcome Acceptance Card**:
   - Write `/tmp/acceptance-<workflow-slug>.json` (`"tier": "green"` for verified scenarios, blast-radius proof, and `$SPECOVO_PROOF_ARTIFACTS_DIR` `screenshots` filenames; `"tier": "yellow"` for coding-time `Implicit Decisions`, mid-run `Spec` deltas, or `Not verified` external boundaries — see [../feishu-control/SKILL.md](../feishu-control/SKILL.md)) and run:
     ```bash
     specovo-bot card approval --phase acceptance --file /tmp/acceptance-<workflow-slug>.json
     ```

---
name: spec-verify
description: >-
  Orchestrate independent fresh-tab Reviewer verification (`$SPECOVO_SKILLS_DIR/spec-verify`)
  inside the workflow's `herdr --session specovo` workspace: advance stage via
  `specovo-bot stage verify`, delegate fresh-tab `reviewer-r<N>` execution to the
  supervision Subagent, critically triage findings, and dispatch Outcome Acceptance.
---

# Spec Verify (`Verify` Phase)

Independently verify a completed implementation inside `<worktree>` before Outcome Acceptance.

## Process

### 1. Enter `Verify` Stage & Delegate Fresh-Tab `Reviewer`

1. **Advance Stage**:
   ```bash
   specovo-bot stage verify [--note "<concise localized verification status, round <N>>"]
   ```
2. **Delegate to the Workflow's `Herdr` Supervision `Subagent`**:
   - Reuse the post-`Apply` `Herdr` supervision `Subagent` via `send_message` (or `subagent_spawn` if none exists yet). Author-judge separation is enforced inside `herdr --session specovo` by launching `Reviewer` in a **brand-new blank `reviewer-r<N>` Tab** with zero session-continuation flags and zero author narrative.
   - Pass objective pointers (`<worktree>`, base-branch `git diff` / `git log` range, verification round `<N>`, and any user `reviewer` override such as harness, model, thinking, permission, or CLI args) and instruct `Subagent` to run Round `<N>` fresh-tab verification via `coding-harnesses` + `$SPECOVO_SKILLS_DIR/spec-verify/SKILL.md`, persist the full report to `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md`, and relay `Reviewer`'s structured findings **verbatim** once `reviewer-r<N>` is closed.

### 2. Critically Triage Findings vs. Outcome Acceptance Dispatch

When `Subagent` returns `Reviewer`'s report, read `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` (when present) alongside `Subagent`'s verbatim relay so zero `file:line`, reproduction detail, `Implicit Decisions`, or `Not verified` boundary is lost, and sanity-check any reported `Must Fix` item against `<worktree>/spec/` and its run-proven evidence (downgrading speculative or out-of-spec nitpicks rather than looping blindly):
1. **Valid, Run-Proven `Must Fix` Defects Remain**:
   - **Spec Ambiguity / Product Trade-Off**: Ask concisely in-thread (leading with a recommended default and grouping tightly related trade-offs in one turn); once answered, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - **Non-Converging Blocker**: If identical `Must Fix` failures repeat across rounds without progress or hit an unresolvable external environment blocker, stop looping and report the exact blocker in-thread (or, when the team wants formal 2-step card override, surface it via a `Blocking:` line in the `acceptance` review Markdown).
   - **Actionable Code / Test Defects**: Follow [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (`specovo-bot stage apply` + `send_message` to the supervision `Subagent`, passing the validated `Must Fix` items, reproduction outputs, and `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/reviewer-report-r<N>.md` path **verbatim**), then re-verify in a fresh `reviewer-r<N+1>` tab.
2. **Zero Valid `Must Fix` Remain — Publish Outcome Acceptance Card (or Fast-Track When Requested)**:
   - If the user explicitly asked to fast-track delivery/merge once verification passes without an Acceptance Card, report concise verification evidence in-thread and proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
   - Otherwise (standard Outcome Acceptance): write point-first TextFold Markdown `<artifactsDir>/review-acceptance.md` (or `$SPECOVO_ARTIFACTS_DIR/acceptance-<workflow-slug>.md` via `write` — never ephemeral `bwrap` `/tmp`; structure `# <Title>`, a natural 1–2 sentence opening summary, optional `Blocking:` only when an unresolvable blocker requires human override, and `1..N` numbered items written with **>= 3 separate `.`/`。`-terminated sentences per substantive item: 1st sentence = short 1-line verified outcome or decision without semicolons, 2nd sentence = rationale/blast-radius check, 3rd+ sentences = concrete executed verification evidence**, attaching `$SPECOVO_ARTIFACTS_DIR/<workflow-slug>/` screenshots via `![caption](./shot.png)` and surfacing coding-time `Implicit Decisions`, mid-run `Spec` deltas, or `Not verified` external boundaries clearly in natural human prose without raw `MUST`/`MUST NOT` dumps — see [../feishu-control/SKILL.md](../feishu-control/SKILL.md)), and run:
     ```bash
     specovo-bot card approval --phase acceptance --file <artifactsDir>/review-acceptance.md
     ```

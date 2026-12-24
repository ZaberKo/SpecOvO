---
name: spec-verify
description: >-
  Orchestrate independent fresh-context verification once coding finishes inside
  the single workflow worktree: Orchestrator spawns a blank-context async
  Subagent that launches Reviewer CLI in a brand-new blank Herdr pane using
  development/live-verify/SKILL.md, captures real execution proofs and UI
  screenshots under SPECOVO_PROOF_ARTIFACTS_DIR, loops incremental rework until
  0 Must Fix, and dispatches the Outcome Acceptance Approval Card via specovo-bot.
---

# Spec Verify (SpecOvO `Orchestrator` & Fresh-Context `Subagent`)

Independently verify a completed implementation inside the single workflow worktree (`<worktree>`, containing `./spec/` and project code) before `Maintainer` Outcome Acceptance. Enforce strict author-judge separation: never reuse `Coder`'s session, narrative, or `Herdr` pane, and **never emit magic JSON sentinel blocks in chat replies**.

## 1. `Orchestrator` Launch & Non-Blocking Handoff

Once the coding `Subagent` finishes (or after an incremental rework round):

1. **Spawn Fresh Blank-Context Async `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`, `label: "spec-verify"` — passing `reviewerOverride` whenever the user specified a `reviewer` preference in natural language: `User Request > Project config.jsonc > Global config.jsonc`) with **only** objective disk pointers and **zero author implementation narrative**:
   - Exact paths to `<worktree>` (`<worktree>/spec/OVERVIEW.md`, `CONSTITUTION.md`, `spec/changes/<workflow-slug>/`, affected `spec/specs/**`), `SPECOVO_PROOF_ARTIFACTS_DIR` (`projects/<project>/artifacts/<workflow-slug>/`), and `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`).
   - Current verification round number, `git log`/`git diff` range on the worktree branch, and any user `reviewer` override.
   - Instructions to read `subagent/coding-harnesses/SKILL.md` (plus `references/<harness>.md`), `subagent/herdr/SKILL.md`, and `workflow/spec-verify/SKILL.md`, launch `Reviewer` in a brand-new blank `Herdr` session, and return the structured verification findings and proofs.
2. **End Turn Immediately**: Stop calling tools so thread dialogue stays responsive while `Reviewer` runs live verification.

## 2. Fresh-Context Generic `Subagent`: Running Blank `Reviewer` in `Herdr`

Never edit repository source or `spec/` files during verification, and never post chat messages via `lark-cli im`:

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "verifying"`, current round).
2. **Launch `Reviewer` in a Brand-New Blank `Herdr` Pane (`Pane -> Start -> Prompt`)**:
   - Read `subagent/coding-harnesses/SKILL.md` (`references/<harness>.md`) and `subagent/herdr/SKILL.md`.
   - Create a brand-new shell pane: `herdr workspace create --name "reviewer-r<N>-ws" --cwd "<worktree>" --no-focus` (never reuse `Coder`'s workspace/pane, strip any `--continue`/`--resume` flags, and pass `--no-session` for `pi`).
   - Start `herdr agent start reviewer-r<N> --kind <harness> --pane <new_pane_id> -- <translatedCliArgs...>` and prompt `Reviewer` in English to read and execute `$SPECOVO_SKILLS_DIR/live-verify/SKILL.md` in full against `<worktree>/spec/` and `<worktree>`, keep scratch state in `/tmp`, save surviving screenshots/I/O captures under `SPECOVO_PROOF_ARTIFACTS_DIR`, leave `git status --porcelain` empty, and return run-proven `Must Fix` defects, `Notes`, per-scenario live proofs (`command`, `observedResult`, `ioSample`, `artifactPaths`), blast-radius execution proof, `Not verified` external boundaries, and coding-time `Implicit Decisions`.
3. **Verify Cleanliness & Close `Reviewer` Pane**: Read `Reviewer`'s output, confirm `<worktree>` `git status --porcelain` is empty and referenced `artifactPaths` exist under `SPECOVO_PROOF_ARTIFACTS_DIR`, close the temporary `Reviewer` pane, and return the full structured verification report to `Orchestrator`.

## 3. `Orchestrator` Semantic Rework vs. Outcome Acceptance Card Dispatch

When the verification `Subagent` completes and wakes `Orchestrator`:

1. **Run-Proven `Must Fix` Defects Remain**:
   - **Spec Ambiguity / Product Trade-Off**: Ask **one** concise, natural, zero-emoji question in-thread (including a `>` blockquote recommendation when grounded) without spawning rework yet; once answered, update/commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - **Repeated Non-Converging Blocker**: If identical `Must Fix` defects repeat across rounds without progress or hit an external environment blocker, stop looping and report the exact blocker clearly in-thread so the developer/`Maintainer` can guide or adjust.
   - **Actionable Implementation Defects**: Dispatch incremental rework back to `Coder` via [../spec-apply/SKILL.md](../spec-apply/SKILL.md) with the exact run-proven `Must Fix` findings (plus clear low-risk cleanup `Notes`), then re-verify in a **new fresh-context** `spec-verify` round.
2. **Zero `Must Fix` Remain — Dispatch In-Thread Outcome Acceptance Card**:
   - Write the structured TextFold JSON to `/tmp/acceptance-<workflow-slug>.json` (writing human-facing prose fields in the thread's conversation language while keeping code identifiers, CLI commands, and file paths in English; mapping verified scenarios and blast-radius proof to `"tier": "green"` items with `takeaway`, `key`, `full` command/output evidence, and `screenshots` filenames from `SPECOVO_PROOF_ARTIFACTS_DIR`, and mapping any coding-time `Implicit Decisions`, mid-run `Spec` deltas, or `Not verified` external boundaries to `"tier": "yellow"` items) and run:
     ```bash
     specovo-bot card approval --phase acceptance --file /tmp/acceptance-<workflow-slug>.json
     ```
   - Reply concisely in 2 to 4 lines summarizing verification completion and pointing to the in-thread Outcome Acceptance Card.

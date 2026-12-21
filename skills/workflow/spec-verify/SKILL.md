---
name: spec-verify
description: >-
  Orchestrate independent fresh-context Gate-2 verification once coding finishes:
  Orchestrator spawns a blank-context async Subagent that runs Reviewer CLI in a
  new blank Herdr pane using cli/live-verify/SKILL.md, uploads proof artifacts
  into the folded Gate-2 Cloud Doc via lark-cli docs, and returns a structured
  risk report for rework or Maintainer Gate-2 approval.
---

# Spec Verify (SpecOvO `Orchestrator` & Fresh-Context `Subagent`)

Independently verify a completed `Code worktree` implementation against the authoritative **Spec-as-Source** ledger (`OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` overlaid with `changes/<change-slug>/`) before `Maintainer` Gate-2 acceptance. Enforce strict author-judge separation: never reuse `Coder`'s session, narrative, or `Herdr` pane.

## 1. `Orchestrator` Launch & Non-Blocking Handoff

Once the coding `Subagent` finishes (or after a rework round / post-sync `Code` merge reconciliation):

1. **Spawn Fresh Blank-Context Async `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`) passing **only** objective disk pointers — **zero author implementation narrative**:
   - Paths to `Spec worktree` (`OVERVIEW.md`, `CONSTITUTION.md`, `changes/<change-slug>/`, affected `specs/**`), `Code worktree`, `git diff`/`git log` base commit range, and `SPECOVO_PROOF_ARTIFACTS_DIR`.
   - Any post-Gate-1 `Spec Delta Since Gate 1` commit range (if `Orchestrator` committed revisions to `changes/<change-slug>/` after Gate-1 approval) and current Gate-2 review round number / existing Gate-2 review Cloud Doc token (when Round >= 2).
   - Configured `Reviewer` CLI command (`slot: "reviewer"`), plus instructions to execute `workflow/spec-verify/SKILL.md` and `workflow/herdr/SKILL.md`.
2. **End Turn Immediately**: Do not block thread dialogue while `Reviewer` executes live verification.

## 2. Fresh-Context Generic `Subagent` Execution & Guardrails

When running as the fresh verification `Subagent`:

- **Mandatory Guardrails**:
  - You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write`/`edit` tools). Never edit repository code or `Spec` files.
  - **NEVER** post Feishu chat or thread messages via `lark-cli im` (`Orchestrator` is the sole speaker in chat).
  - **NEVER** mutate Project Control Base or Global Config Base approval/config columns via `lark-cli base`.

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "verifying"`, current verification round).
2. **Launch `Reviewer` CLI in a Brand-New Blank `Herdr` Pane (`bash`)**:
   - Read `workflow/herdr/SKILL.md` as needed (`HERDR_ENV=1` and `HERDR_SOCKET_PATH` / `HC_SOCKET` are active in `bash`).
   - Start the configured `Reviewer` CLI in a **brand-new blank `Herdr` pane** inside `Code worktree` (never reuse `Coder`'s pane or pass `--continue`).
   - Instruct `Reviewer` strictly to read and execute `cli/live-verify/SKILL.md` in full against the disk ledger and `Code worktree`, storing ephemeral scratch state in `/tmp` and writing surviving Gate-2 visual screenshots and I/O proofs strictly to `SPECOVO_PROOF_ARTIFACTS_DIR`, returning both its concise human report and its fenced ```` ```json ... ``` ```` summary block.
3. **Monitor, Capture & Clean Up `Reviewer` Pane**:
   - Monitor the `Reviewer` pane via native `herdr` wait/read commands in `bash` until completion.
   - Read `Reviewer`'s complete verification report and fenced JSON summary, confirm `Code worktree` `git status` is 100% clean, inspect surviving files in `SPECOVO_PROOF_ARTIFACTS_DIR`, and close the `Reviewer` `Herdr` pane cleanly via `herdr`.
4. **Publish or Update the Folded Gate-2 Review Cloud Doc via `lark-cli docs`**:
   - Author or update the single-page Gate-2 review Cloud Doc using `lark-cli docs` (`lark-doc`, `lark-drive`, `lark-markdown`), uploading surviving proof screenshots from `SPECOVO_PROOF_ARTIFACTS_DIR` (`<img path="..."/>`) and applying 3-layer risk-asymmetric folding:
     - **Pinned Unfolded Top `<callout>`**: 1-sentence verdict, `Out of Scope`, `Removed / Breaking Behaviors`, an unfolded **`Spec Delta Since Gate 1`** summary whenever post-Gate-1 `Spec` commits exist, and **`Revision Delta vs. Last Review`** on Gate-2 Round >= 2.
     - **L1 Decision/Outcome Headings**: Conclusion-first scenario and invariant outcomes prefixed with `🟢`, `🟡`, or `🔴`.
     - **L2 Trade-Offs, `Implicit Decisions` & `Not verified` Boundaries**: `🟡` items defaulted to unfolded (`folded: false`), `🟢` items folded (`folded: true`).
     - **L3 Verbatim Proofs (`folded: true`)**: Exact executed command outputs, I/O samples, executable blast-radius proof (`live_app` / `executed_code` / `trace_walkthrough` / `unproven`), and uploaded screenshots.
   - Assign the Gate-2 risk tier strictly:
     - `red` (`🔴 Blocking Issue`): Any run-proven `Must Fix` defect remains.
     - `yellow` (`🟡 Decision / Risk Confirmation Required`): Zero `Must Fix`, but one or more `Spec Delta Since Gate 1` changes, coding-time `Implicit Decisions`, `unproven` blast-radius items, or `Not verified` external boundaries require explicit `Maintainer` checkbox confirmation.
     - `green` (`🟢 Routine`): Zero `Must Fix` and zero `🟡` confirmation items.
5. **Return Structured Report to `Orchestrator`**: Return `riskTier`, `mustFix`, `notes`, `scenarioProofs`, `blastRadius`, `implicitDecisions`, `notVerifiedBoundaries`, `specDeltaSinceGate1`, `checklistItems`, and the Gate-2 `reviewDocUrl`.

## 3. `Orchestrator` Rework vs. Gate-2 Readiness Decision

When the verification `Subagent` completes and wakes `Orchestrator`:

1. **Run-Proven `Must Fix` Defects Remain (`reworkRound < maxReworkRounds`)**:
   - If a finding exposes an uncovered `Spec` ambiguity or product trade-off that requires human alignment, ask **one** clear question in-thread first; once answered, update and commit `changes/<change-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - Otherwise immediately dispatch incremental rework back to `Coder` via [../spec-apply/SKILL.md](../spec-apply/SKILL.md) with the exact run-proven `Must Fix` findings (plus any clear, in-scope, low-risk cleanup `Notes` such as duplicated helpers or dead shims), then verify again in a **new fresh-context** `spec-verify` round.
2. **Rework Budget Exhausted (`reworkRound >= maxReworkRounds` with `Must Fix` > 0)**:
   - Report the remaining `🔴` run-proven blockers and Gate-2 Cloud Doc link transparently in-thread for `Maintainer` direction — never hide or downplay failures.
3. **Zero `Must Fix` Remain (Ready for Gate-2 Acceptance)**:
   - Reply concisely in the user's conversation language summarizing the verified outcomes, Gate-2 Cloud Doc link, risk tier (`🟢`/`🟡`), any `Spec Delta Since Gate 1`, and any `Not verified` external boundaries with **zero open questions** so SpecOvO host automatically dispatches `Maintainer` Gate-2 DM approval cards.

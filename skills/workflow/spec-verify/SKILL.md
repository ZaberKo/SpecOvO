---
name: spec-verify
description: >-
  Orchestrate independent fresh-context Gate-2 verification once coding finishes:
  Orchestrator spawns a blank-context async Subagent that runs Reviewer CLI in a
  brand-new blank Herdr pane using cli/live-verify/SKILL.md, captures surviving
  proof artifacts under SPECOVO_PROOF_ARTIFACTS_DIR, and returns a structured
  fenced JSON verification report for rework or Maintainer Gate-2 approval.
---

# Spec Verify (SpecOvO `Orchestrator` & Fresh-Context `Subagent`)

Independently verify a completed `Code worktree` implementation against the authoritative **Spec-as-Source** ledger (`OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` overlaid with `changes/<change-slug>/`) before `Maintainer` Gate-2 acceptance. Enforce strict author-judge separation: never reuse `Coder`'s session, narrative, or `Herdr` pane.

## 1. `Orchestrator` Launch & Non-Blocking Handoff

Once the coding `Subagent` finishes (or after an incremental rework round):

1. **Spawn Fresh Blank-Context Async `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`, `label: "spec-verify"`) passing **only** objective disk pointers — **zero author implementation narrative**:
   - Absolute paths to `Spec worktree` (`OVERVIEW.md` and `CONSTITUTION.md` when present, `changes/<change-slug>/`, affected `specs/**`), `Code worktree`, `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_HOME/skills/cli/`.
   - Any post-Gate-1 `Spec` commit range (if `Orchestrator` committed revisions to `changes/<change-slug>/` after Gate-1 approval) and current verification round number.
   - The resolved `Herdr` `Reviewer` CLI launch command from `Active Thread Workspace`, plus explicit instructions to use `Herdr` (`workflow/herdr/SKILL.md` and `workflow/spec-verify/SKILL.md`) and return the fenced ```` ```json ... ``` ```` verification report block verbatim.
2. **End Turn Immediately**: Stop calling tools immediately so thread dialogue stays responsive while `Reviewer` executes live verification.

## 2. Fresh-Context Generic `Subagent` Execution & Guardrails

When running as the fresh verification `Subagent`:

- **Mandatory Guardrails**:
  - You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write`/`edit` tools). Never edit repository code or `Spec` files.
  - **NEVER** post Feishu chat or thread messages via `lark-cli im`, **NEVER** mutate Control Base approval/config columns via `lark-cli base`, and **NEVER** run `lark-cli docs +create` to create untracked standalone review Cloud Docs (SpecOvO host publishes the canonical `TextStyle.folded` Gate-2 review Cloud Doc and uploads `SPECOVO_PROOF_ARTIFACTS_DIR` screenshots automatically).

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "verifying"`, current verification round).
2. **Launch `Reviewer` CLI in a Brand-New Blank `Herdr` Pane (`3-Step Pane -> Start -> Prompt Flow`)**:
   - Read `workflow/herdr/SKILL.md` as needed (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, and `SPECOVO_PROOF_ARTIFACTS_DIR` are active in `bash`).
   - **Step A — Create a Brand-New Blank Shell Pane**: Run `herdr workspace create --name "reviewer-r<N>-ws" --cwd "<codeWorktree>" --no-focus` (never reuse `Coder`'s workspace/pane or pass `--continue` / `--resume`) and read `pane_id` from the JSON response.
   - **Step B — Start `Reviewer` Agent**: Run the resolved `herdr agent start reviewer-r<N> --kind <engine> --pane <new_pane_id> -- <cliArgs>` command.
   - **Step C — Deliver `live-verify` Prompt & Wait**: Run `herdr agent prompt reviewer-r<N> "<prompt>" --wait --timeout 300000`, instructing `Reviewer` strictly to read and execute `<cliSkillsDir>/live-verify/SKILL.md` in full against the disk ledger and `Code worktree`, keep scratch state in `/tmp`, save surviving screenshots/proofs strictly under `SPECOVO_PROOF_ARTIFACTS_DIR`, leave `git status` 100% clean, and emit its concise report plus the exact fenced ```` ```json ... ``` ```` verification report block.
3. **Read Output, Verify Cleanliness & Close `Reviewer` Pane**:
   - Read `Reviewer`'s full output via `herdr agent read reviewer-r<N> --source recent-unwrapped --lines 200`, confirm `Code worktree` `git status --porcelain` is empty, verify any referenced `artifactPaths` exist under `SPECOVO_PROOF_ARTIFACTS_DIR`, and close the temporary `Reviewer` workspace/pane cleanly via `herdr`.
4. **Return Verbatim Structured JSON Report to `Orchestrator`**:
   - Return a concise human summary followed by a fenced ```` ```json ... ``` ```` block with exact shape (preserving all `Reviewer` findings and proofs):
     ```json
     {
       "mustFix": [{ "section": "spec_and_ledger", "summary": "...", "file": "...", "line": 1 }],
       "notes": [{ "section": "code_and_test_quality", "summary": "...", "file": "...", "line": 1 }],
       "scenarioProofs": [{ "scenario": "...", "capability": "...", "surface": "cli", "command": "...", "observedResult": "...", "ioSample": "...", "artifactPaths": ["..."], "verified": true }],
       "blastRadius": { "safetyFact": "...", "proofLevel": "executed_code", "commandOrTest": "...", "result": "..." },
       "notVerifiedBoundaries": ["..."],
       "implicitDecisions": [{ "headline": "...", "rationale": "...", "file": "..." }]
     }
     ```

## 3. `Orchestrator` Rework vs. Gate-2 Readiness Decision

When the verification `Subagent` completes and wakes `Orchestrator`:

1. **Run-Proven `Must Fix` Defects Remain (`round < maxReworkRounds`)**:
   - If a finding exposes an uncovered `Spec` ambiguity or product trade-off requiring human alignment, record the open question in `changes/<change-slug>/grill.md` under `## Open Frontier` (or include ```` ```json { "awaitingHumanInput": true } ``` ````), and ask **one** low-pressure, zero-emoji question in-thread (`### <Topic>` + 1 to 2 plain sentences + a `>` blockquote recommendation when grounded) without spawning rework yet; once answered, update and commit `changes/<change-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - Otherwise immediately dispatch incremental `Herdr` rework back to `Coder` via [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (`label: "spec-apply"`) with the exact run-proven `Must Fix` findings (plus any clear, in-scope, low-risk cleanup `Notes`), then verify again in a **new fresh-context** `spec-verify` round.
2. **Rework Budget Exhausted (`round >= maxReworkRounds` with `Must Fix` > 0)**:
   - Do **NOT** spawn another `Subagent`; report the remaining run-proven `Must Fix` blockers transparently in-thread so SpecOvO marks the task `blocked` for `Maintainer` direction.
3. **Zero `Must Fix` Remain (Ready for Gate-2 Acceptance)**:
   - Reply concisely in the user's conversation language summarizing the verified outcomes, any `Spec Delta Since Gate 1`, and any `Not verified` external boundaries with zero open questions so SpecOvO host automatically publishes the canonical 3-layer `TextStyle.folded` Gate-2 review Cloud Doc (uploading `SPECOVO_PROOF_ARTIFACTS_DIR` screenshots) and dispatches `Maintainer` Gate-2 DM approval cards.

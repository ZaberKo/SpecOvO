---
name: spec-verify
description: >-
  Orchestrate independent fresh-context Gate-2 verification once coding finishes:
  Orchestrator spawns a blank-context async Subagent that translates effective
  development.reviewer settings via coding-harnesses, runs Reviewer CLI in a
  brand-new blank Herdr pane using development/live-verify/SKILL.md, captures
  surviving proof artifacts under SPECOVO_PROOF_ARTIFACTS_DIR, and returns a
  structured fenced JSON verification report for semantic rework evaluation or
  Maintainer Gate-2 approval.
---

# Spec Verify (SpecOvO `Orchestrator` & Fresh-Context `Subagent`)

Independently verify a completed `Code worktree` implementation against the authoritative **Spec-as-Source** ledger (`OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` overlaid with `changes/<change-slug>/`) before `Maintainer` Gate-2 acceptance. Enforce strict author-judge separation: never reuse `Coder`'s session, narrative, or `Herdr` pane.

## 1. `Orchestrator` Launch & Non-Blocking Handoff

Once the coding `Subagent` finishes (or after an incremental rework round):

1. **Spawn Fresh Blank-Context Async `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`, `label: "spec-verify"`) — passing structured `reviewerOverride` whenever the user specified a `reviewer` preference (`harness`, `model`, `thinkingLevel`, `permission`, or `args`) in natural language in the Feishu thread (`User Request > Project config.jsonc > Global config.jsonc`) — with **only** objective disk pointers and **zero author implementation narrative**:
   - Absolute paths to `Spec worktree` (`OVERVIEW.md` and `CONSTITUTION.md` when present, `changes/<change-slug>/`, affected `specs/**`), `Code worktree`, `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_HOME/skills/development/` (`$SPECOVO_SKILLS_DIR`).
   - Any post-Gate-1 `Spec` commit range (if `Orchestrator` committed revisions to `changes/<change-slug>/` after Gate-1 approval), current verification round number, and any natural-language user `reviewer` override.
   - Explicit instructions to read `subagent/coding-harnesses/SKILL.md` (plus the matching `references/<harness>.md`), `subagent/herdr/SKILL.md`, and `workflow/spec-verify/SKILL.md`, launch `Reviewer` in a brand-new blank `Herdr` session, and return the fenced ```` ```json ... ``` ```` verification report block verbatim.
2. **End Turn Immediately**: Stop calling tools immediately so thread dialogue stays responsive while `Reviewer` executes live verification.

## 2. Fresh-Context Generic `Subagent` Execution & Guardrails

When running as the fresh verification `Subagent`:

- **Mandatory Guardrails**:
  - You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write`/`edit` tools). Never edit repository code or `Spec` files.
  - **NEVER** post Feishu chat or thread messages via `lark-cli im`, **NEVER** mutate Control Base approval/config columns via `lark-cli base`, and **NEVER** run `lark-cli docs +create` to create untracked standalone review Cloud Docs (SpecOvO host publishes the canonical `TextStyle.folded` Gate-2 review Cloud Doc and uploads `SPECOVO_PROOF_ARTIFACTS_DIR` screenshots automatically).

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "verifying"`, current verification round).
2. **Translate `development.reviewer` & Launch `Reviewer` CLI in a Brand-New Blank `Herdr` Pane (`3-Step Pane -> Start -> Prompt Flow`)**:
   - Read `subagent/coding-harnesses/SKILL.md` (plus **only** `references/<harness>.md` for `claude`, `codex`, `agy`, or `pi`) and `subagent/herdr/SKILL.md` (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_SKILLS_DIR` are active in `bash`).
   - Resolve effective `reviewer` settings from the merged `development.reviewer` JSON injected in your workspace context, overlaid at highest priority with any natural-language user override passed by `Orchestrator` (appending `args` last so explicit `args` flags win on conflict, and stripping any session-continuation flags).
   - **Step A — Create a Brand-New Blank Shell Pane**: Run `herdr workspace create --name "reviewer-r<N>-ws" --cwd "<codeWorktree>" --no-focus` (never reuse `Coder`'s workspace/pane or pass `--continue` / `--resume`, and pass `--no-session` when `harness` is `pi`) and read `pane_id` from the JSON response.
   - **Step B — Start `Reviewer` Agent**: Run `herdr agent start reviewer-r<N> --kind <harness> --pane <new_pane_id> -- <translatedCliArgs...>`.
   - **Step C — Deliver `live-verify` Prompt & Wait**: Run `herdr agent prompt reviewer-r<N> "<prompt>" --wait --timeout 300000`, instructing `Reviewer` in English strictly to read and execute `$SPECOVO_SKILLS_DIR/live-verify/SKILL.md` in full against the disk ledger and `Code worktree`, write all verification findings, scenario proofs, and internal handoffs in English by default (quoting localized product copy only when verifying localized UI/i18n behavior), keep scratch state in `/tmp`, save surviving screenshots/proofs strictly under `SPECOVO_PROOF_ARTIFACTS_DIR`, leave `git status` 100% clean, and emit its concise report plus the exact fenced ```` ```json ... ``` ```` verification report block.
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

## 3. `Orchestrator` Semantic Rework vs. Gate-2 Readiness Decision

When the verification `Subagent` completes and wakes `Orchestrator`:

1. **Run-Proven `Must Fix` Defects Remain — Evaluate Progress Semantically**:
   - **Spec Ambiguity or Product Trade-Off**: If a finding exposes an uncovered `Spec` ambiguity or product trade-off requiring human alignment, record the open question in `changes/<change-slug>/grill.md` under `## Open Frontier` (or include ```` ```json { "awaitingHumanInput": true } ``` ````), and ask **one** low-pressure, zero-emoji question in-thread (`### <Topic>` + 1 to 2 plain sentences + a `>` blockquote recommendation when grounded) without spawning rework yet; once answered, update and commit `changes/<change-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) before dispatching rework.
   - **Repeated / Non-Converging Defects (Escalate to `blocked`)**: Compare the current `Must Fix` findings semantically against prior verification rounds. If identical `Must Fix` defects repeat across rounds without meaningful progress, or `Coder` hit an unrecoverable external/environment blocker it cannot fix autonomously, do **NOT** spawn another `Subagent` — report the remaining run-proven `Must Fix` blockers transparently in-thread (including ```` ```json { "escalateBlocked": true, "reason": "<one-sentence blocker summary>" } ``` ````) so SpecOvO marks the task `blocked` for `Maintainer` direction.
   - **Actionable Implementation Defects (Incremental Rework)**: Otherwise immediately dispatch incremental `Herdr` rework back to `Coder` via [../spec-apply/SKILL.md](../spec-apply/SKILL.md) (`label: "spec-apply"`) with the exact run-proven `Must Fix` findings (plus any clear, in-scope, low-risk cleanup `Notes`), then verify again in a **new fresh-context** `spec-verify` round.
2. **Zero `Must Fix` Remain (Ready for Gate-2 Acceptance)**:
   - Reply concisely in the user's conversation language summarizing the verified outcomes, any `Spec Delta Since Gate 1`, and any `Not verified` external boundaries with zero open questions so SpecOvO host automatically publishes the canonical 3-layer `TextStyle.folded` Gate-2 review Cloud Doc (uploading `SPECOVO_PROOF_ARTIFACTS_DIR` screenshots) and dispatches `Maintainer` Gate-2 DM approval cards.

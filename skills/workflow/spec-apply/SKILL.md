---
name: spec-apply
description: >-
  Supervise post-Gate-1 implementation and fresh-session behavioral verification
  for an approved changes/<change-slug>/ package via task-scoped Herdr panes.
  Used by SpecOvO's non-coding pi-durable Execution Subagent (and coordinated by
  Orchestrator via reply_subagent and steer_subagent).
---

# Spec Apply (SpecOvO `Execution Subagent` Supervisor)

Supervise external interactive `Coder` and fresh-session `Reviewer` CLIs (`claude`, `codex`, `agy`) inside task-scoped **`Herdr`** terminal panes to deliver an approved `changes/<change-slug>/` package in the isolated `Code worktree`.

## Strict Supervisor & Non-Mutation Boundaries

- **Non-Coding Supervisor**: You (`Execution Subagent`) are a process supervisor and communication bridge — NEVER directly write, edit, patch, or commit application source files or `Spec` files yourself (`write` and `edit` tools are prohibited).
- **Zero Direct Feishu Access**: Never contact Feishu APIs directly. `Orchestrator` (`Bot`) centrally owns Feishu cards, thread dialogue, and progress state.
- **Bot-Only Spec Lock**: Only `Orchestrator` may modify `changes/<change-slug>/{proposal.md, specs/**}`. `Coder` may update **only** `- [ ]` -> `- [x]` checkboxes in `changes/<change-slug>/tasks.md` (and during post-`spec-sync` merge reconciliation, the entire `Spec worktree` is 100% read-only).

## Supervision Process

### 1. Launch & Monitor Interactive `Coder` in `Herdr`

1. Report initial stage entry via **`report_progress`** (`stage: "coding"`, concise action summary).
2. Start the persistent interactive `Coder` session in `Code worktree` via **`herdr_start_session`** (`slot: "coder"`).
3. Monitor `Coder` across `working` / `blocked` / `idle` / `done` states using **`herdr_wait`** and **`herdr_read`**, keeping the `Coder` session alive across clarifications, live `steer` updates, and `Must Fix` rework rounds.

### 2. Relay Questions (`ask_bot`) & Apply Live `Bot` Steering Incrementally

1. **Out-of-Spec Ambiguities (`ask_bot` -> `herdr_send`)**:
   - If `Coder` pauses (`blocked` or asking a genuine business/environment question not answered by the active `Spec`), inspect the output via `herdr_read` and invoke **`ask_bot`** (`question`, `contextSummary`, `sessionName`).
   - `ask_bot` parks your turn in-place while `Coder` stays alive in `Herdr` until `Orchestrator` delivers the user/Maintainer reply via `reply_subagent`. Once `ask_bot` resumes, forward the answer directly into the live `Coder` session via **`herdr_send`**.
2. **Live Mid-Execution Requirement Steering (`[Live Steering Guidance]`)**:
   - Whenever `Orchestrator` updates `changes/<change-slug>/` and delivers `[Live Steering Guidance]` via `steer_subagent`, immediately relay that guidance into the live `Coder` session via **`herdr_send`** instructing `Coder` to re-read `changes/<change-slug>/{proposal.md, specs/**, tasks.md}` and apply incremental updates in the **existing `Code worktree`** without discarding working commits.

### 3. Fresh-Session `Reviewer` Verification & Bounded Auto-Rework

1. Once `Coder` completes all `changes/<change-slug>/tasks.md` items (`- [x]`) with cohesive checkpoint commits and a clean `git status`:
   - Call **`report_progress`** (`stage: "verifying"`, current round).
   - Spawn a **brand-new blank `Reviewer` session** via **`herdr_start_session`** (`slot: "reviewer"` — never reuse `Coder`'s session or pass `--continue`).
2. Read `Reviewer`'s structured verification output via **`herdr_read`**:
   - **If `Reviewer` reports run-proven `Must Fix` defects** (or clear, in-scope, low-risk cleanup `Notes` such as duplicated helpers or dead shims) and rework rounds remain (`round < maxReworkRounds`):
     - Close the finished `Reviewer` pane via **`herdr_close`**.
     - Call **`report_progress`** (`stage: "coding"`, `reworkRound: round + 1`).
     - Send the exact findings back into the **live `Coder` session** via **`herdr_send`**, wait for `Coder` to fix root causes and commit cleanly, then verify again in a **brand-new `Reviewer` session**.
   - **If `0` `Must Fix` defects remain** (or `maxReworkRounds` is exhausted):
     - Close remaining active `Herdr` sessions via **`herdr_close`**.
     - Invoke **`complete_execution`** (`status: "ready_for_gate_2"` | `"exhausted_rework"` | `"blocked_error"`) with the structured `mustFix`, `notes`, `scenarioProofs`, `blastRadius`, `notVerifiedBoundaries`, and `implicitDecisions` payload so Gate-2 pre-review and the folded Gate-2 Cloud Doc render complete evidence.

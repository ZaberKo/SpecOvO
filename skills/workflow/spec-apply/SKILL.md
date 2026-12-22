---
name: spec-apply
description: >-
  Orchestrate post-Gate-1 implementation and incremental rework for an approved
  changes/<change-slug>/ package. Orchestrator spawns an async generic Subagent
  that translates effective development.coder settings via coding-harnesses and
  drives interactive Coder CLI inside task-scoped Herdr via native herdr CLI
  commands in bash while relaying progress, ask_bot questions, and live
  steer_subagent revisions.
---

# Spec Apply (SpecOvO `Orchestrator` & Generic `Subagent`)

Deliver an approved `changes/<change-slug>/` package inside the isolated `Code worktree` asynchronously so Feishu thread conversation stays responsive throughout multi-minute coding runs.

## 1. `Orchestrator` Launch & Non-Blocking Coordination

When Maintainer Gate-1 approval (or a rework dispatch from `spec-verify` / Gate-2 `[ Request Changes ]`) wakes `Orchestrator`:

1. **Zero-Code Shortcut Check**: Read `changes/<change-slug>/proposal.md` and check for `tasks.md`. If `tasks.md` is legitimately omitted (zero-code `Global Updates` or `initialize-baseline-spec`), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Spawn Async Generic `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`, `label: "spec-apply"`) — passing structured `coderOverride` whenever the user specified a `coder` preference (`harness`, `model`, `thinkingLevel`, `permission`, or `args`) in natural language in the Feishu thread (`User Request > Project config.jsonc > Global config.jsonc`) — with a concise brief containing:
   - Absolute paths to `Code worktree`, `Spec worktree` (`OVERVIEW.md`, `CONSTITUTION.md`, `changes/<change-slug>/`), `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_HOME/skills/development/` (`$SPECOVO_SKILLS_DIR`).
   - Any natural-language user `coder` override (plus exact run-proven `Must Fix` findings or Gate-2 rework feedback if this is an incremental rework round).
   - Explicit instructions to read `subagent/coding-harnesses/SKILL.md` (plus the matching `references/<harness>.md`), `subagent/herdr/SKILL.md`, and `workflow/spec-apply/SKILL.md`, obey all `Subagent` guardrails, and return a concise completion summary once coding finishes.
3. **End Turn Immediately**: Reply briefly in 1 to 2 lines and stop calling tools so the thread stays non-blocking while the background `Subagent` runs.
4. **Live Mid-Run Handling**:
   - **Progress queries**: Answer users immediately from centralized progress state without interrupting the active `Subagent`.
   - **Parked `ask_bot` questions**: Answer directly from the active `Spec` if settled, or ask the requester/`Maintainer` in-thread first; if the answer introduces or alters a `Spec` rule, update and commit `changes/<change-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) first, then call **`reply_subagent`**.
   - **Mid-run requirement changes**: Align any ambiguity with the user/`Maintainer`, update and commit `changes/<change-slug>/{proposal.md, specs/**, tasks.md}` (`plan(<change-slug>): revise ...`) via [../spec-plan/SKILL.md](../spec-plan/SKILL.md), and call **`steer_subagent`** so the running `Subagent` steers the live `Coder` incrementally in the existing `Code worktree`.
5. **Handoff to Fresh `spec-verify`**: When the coding `Subagent` finishes, inspect its completion report and immediately read and follow [../spec-verify/SKILL.md](../spec-verify/SKILL.md) to launch a **brand-new blank-context** verification `Subagent`.

## 2. Generic `Subagent` Guardrails (Mandatory)

When running as the background generic `Subagent` spawned by `Orchestrator`:

- **Non-Coding Supervisor**: You have ONLY `read`, `bwrap`-sandboxed `bash`, `ask_bot`, and `report_progress` (zero `write`/`edit` tools). NEVER directly edit, patch, or commit application source files or `Spec` files yourself — delegate all coding to `Coder` inside `Herdr`.
- **`lark-cli` Single-Voice & Control Base Guardrails**:
  - **NEVER** post Feishu chat or thread messages via `lark-cli im` (`Orchestrator` is the single human-facing speaker).
  - **NEVER** mutate Project Control Base or Global Config Base approval/configuration columns via `lark-cli base`.
- **`Bot`-Only Spec Lock**: Only `Orchestrator` may modify `changes/<change-slug>/{proposal.md, specs/**}`. `Coder` may update **only** `- [ ]` -> `- [x]` checkboxes in `changes/<change-slug>/tasks.md` (and during post-sync merge reconciliation, the entire `Spec worktree` is read-only).

## 3. Supervising Interactive `Coder` via Native `herdr` CLI (`bash`)

Read `subagent/coding-harnesses/SKILL.md` (and **only** `references/<harness>.md` for the effective `harness`: `claude`, `codex`, `agy`, or `pi`) plus `subagent/herdr/SKILL.md` (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_SKILLS_DIR` are pre-bound inside `bash`):

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "coding"`, concise milestone summary).
2. **Translate `development.coder` & Launch `Coder` in Task-Scoped `Herdr` (`3-Step Pane -> Start -> Prompt Flow`)**:
   - Resolve effective `coder` settings from the merged `development.coder` JSON injected in your workspace context, overlaid at highest priority with any natural-language user override passed by `Orchestrator` (appending `args` last so explicit `args` flags override any conflicting translated `model`, `thinkingLevel`, or `permission` flag).
   - **Step A — Ensure an Available Shell Pane**: `herdr agent start` requires an existing available shell pane (`herdr agent list` to check if `coder` is already live during rework with the same harness; otherwise `herdr workspace create --name coder-ws --cwd "<codeWorktree>" --no-focus` and read `pane_id` from the JSON output).
   - **Step B — Start `Coder` Agent**: Run `herdr agent start coder --kind <harness> --pane <pane_id> -- <translatedCliArgs...>` translated via `subagent/coding-harnesses/references/<harness>.md` (exposing `$SPECOVO_SKILLS_DIR` = `SPECOVO_HOME/skills/development/`).
   - **Step C — Deliver Task Prompt & Monitor**: Send the coding brief in English via `herdr agent prompt coder "<prompt>" --wait --timeout 300000` (instructing `Coder` to read `OVERVIEW.md`, `CONSTITUTION.md`, `changes/<change-slug>/{proposal.md, specs/**, tasks.md}`, and mounted `skills/development/` guides — `fix-root-causes-and-clean`, `tdd` strictly for localized bug fixes/tweaks on mature harnesses, `create-verification-skill` / `maintain-verification-skill` when surfaces change — write all code, identifiers, comments, docs, tests, and Git commits in English by default except required localized product copy / i18n fixtures, commit cohesive verified checkpoints paired with `tasks.md` `- [x]` updates, list any coding-time defaults under `Implicit Decisions:`, and leave `git status` clean).
   - Keep all internal agent-to-agent messages (`report_progress`, `ask_bot`, handoffs, and `Herdr` prompts) in English by default.
   - Inspect state and output via `herdr agent get coder` and `herdr agent read coder --source recent-unwrapped --lines 160` across `working` / `blocked` / `idle` / `done` transitions, pushing concise silent milestones via **`report_progress`**.
3. **Relay Out-of-Spec Ambiguities (`ask_bot`)**:
   - When `Coder` blocks on a genuine business ambiguity or undocumented local prerequisite not answered by the active `Spec`, inspect pane output via `herdr` and call **`ask_bot`** with the exact question and concise context.
   - `ask_bot` parks your turn while `Coder` stays alive in `Herdr`. Once `Orchestrator` resumes you via `reply_subagent`, send the answer directly into the live `Coder` pane via `herdr`.
4. **Apply Live Mid-Run Steering (`[Live Steering Guidance]`)**:
   - Whenever `Orchestrator` delivers steering guidance via `steer_subagent` after committing updated `changes/<change-slug>/`, immediately forward that guidance into the live `Coder` pane via `herdr` instructing `Coder` to re-read `changes/<change-slug>/{proposal.md, specs/**, tasks.md}` and apply incremental updates in the **existing `Code worktree`** without discarding prior working commits.

## 4. Completion Criterion (`Subagent` -> `Orchestrator`)

Before returning your final summary to `Orchestrator`:
1. Confirm every item in `changes/<change-slug>/tasks.md` is `- [x]` (or report exact blocking error if `Coder` could not proceed), deterministic tests/checks passed, `git status` is clean in `Code worktree`, and zero unauthorized edits exist on `changes/<change-slug>/{proposal.md, specs/**}` or baseline `spec/`.
2. Report final coding status cleanly (commits created, checks executed, `tasks.md` completion state, and `Herdr` pane state) so `Orchestrator` proceeds straight to fresh-context [../spec-verify/SKILL.md](../spec-verify/SKILL.md).

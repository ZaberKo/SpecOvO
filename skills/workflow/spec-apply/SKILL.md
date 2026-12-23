---
name: spec-apply
description: >-
  Orchestrate non-blocking implementation and incremental rework for an approved
  spec/changes/<workflow-slug>/ package inside the single workflow worktree.
  Orchestrator spawns an async generic Subagent that translates effective
  development.coder settings via coding-harnesses and supervises interactive
  Coder CLI inside Herdr while relaying progress, ask_bot questions, and live
  steer_subagent revisions.
---

# Spec Apply (SpecOvO `Orchestrator` & Generic `Subagent`)

Deliver an approved `spec/changes/<workflow-slug>/` package inside the workflow's single Git worktree (`projects/<project>/worktrees/<workflow-slug>/`, where `./spec/` and project code live together) asynchronously so Feishu thread dialogue stays responsive throughout multi-minute coding runs.

## 1. `Orchestrator` Launch & Non-Blocking Coordination

When `[System Approval Verified]` (`phase: "plan"`), a `Maintainer` fast-track request, or a rework cycle from `spec-verify` / `[System Revision Requested]` triggers coding:

1. **Zero-Code Shortcut Check**: Check `spec/changes/<workflow-slug>/tasks.md`. If `tasks.md` is legitimately omitted (zero-code `Global Updates` or baseline bootstrap), proceed directly to [../spec-sync/SKILL.md](../spec-sync/SKILL.md).
2. **Spawn Async Generic `Subagent`**: Call `spawn_subagent` (`mode: "async"`, `readOnly: false`, `label: "spec-apply"` — passing `coderOverride` whenever the user specified a `coder` preference in natural language: `User Request > Project config.jsonc > Global config.jsonc`) with a concise English brief containing:
   - Exact paths to the single workflow worktree (`<worktree>`, containing `<worktree>/spec/`), `SPECOVO_PROOF_ARTIFACTS_DIR` (`projects/<project>/artifacts/<workflow-slug>/`), and `$SPECOVO_SKILLS_DIR` (`SPECOVO_HOME/skills/development/`).
   - Any natural-language user `coder` override, plus exact run-proven `Must Fix` findings or `[System Revision Requested]` feedback if this is an incremental rework round.
   - Instructions to read `subagent/coding-harnesses/SKILL.md` (plus `references/<harness>.md`), `subagent/herdr/SKILL.md`, and `workflow/spec-apply/SKILL.md`, supervise `Coder` inside `Herdr`, and return a concise completion summary once all `tasks.md` items are `- [x]`.
3. **End Turn Immediately**: Reply in 1 to 2 concise lines and stop calling tools so the thread stays non-blocking while the background `Subagent` updates the in-place `ThreadProgressCard`.
4. **Live Mid-Run Handling**:
   - **Progress queries**: Answer directly from live progress state without interrupting the active `Subagent`.
   - **Parked `ask_bot` questions**: Answer from `<worktree>/spec/` if settled, or ask in-thread first; if the answer adds/changes a Spec rule, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md) first, then call **`reply_subagent`**.
   - **Mid-run requirement edits**: Align any ambiguity, update and commit `spec/changes/<workflow-slug>/` via [../spec-plan/SKILL.md](../spec-plan/SKILL.md), and call **`steer_subagent`**.
5. **Handoff to Fresh `spec-verify`**: When the coding `Subagent` finishes, inspect its report and immediately follow [../spec-verify/SKILL.md](../spec-verify/SKILL.md) to launch a **brand-new blank-context** verification `Subagent`.

## 2. Generic `Subagent`: Supervising Interactive `Coder` via `herdr`

You have full `read`, `write`, `edit`, and project-scoped `bwrap` `bash` tools plus `ask_bot` and `report_progress` (never post chat messages via `lark-cli im`; delegate application coding to `Coder` inside `Herdr`):

1. **Report Stage Entry**: Call **`report_progress`** (`stage: "coding"`, concise milestone summary).
2. **Translate `development.coder` & Drive `Coder` (`Pane -> Start -> Prompt`)**:
   - Read `subagent/coding-harnesses/SKILL.md` (and **only** `references/<harness>.md` for `claude`, `codex`, `agy`, or `pi`) plus `subagent/herdr/SKILL.md` (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `SPECOVO_PROOF_ARTIFACTS_DIR`, and `SPECOVO_SKILLS_DIR` are pre-bound in `bash`).
   - Reuse an existing live `coder` pane during incremental rework with the same harness (`herdr agent list`), or create one via `herdr workspace create --name coder-ws --cwd "<worktree>" --no-focus` and start `herdr agent start coder --kind <harness> --pane <pane_id> -- <translatedCliArgs...>` (exposing `$SPECOVO_SKILLS_DIR` = the 5 `skills/development/` skills: `live-verify`, `fix-root-causes-and-clean`, `tdd`, `blast-radius`, `benchmark-checklist`).
   - Send the coding prompt in English (`herdr agent prompt coder "<prompt>" --wait --timeout 300000`), instructing `Coder` to read `<worktree>/spec/{OVERVIEW.md, CONSTITUTION.md, specs/**}` overlaid with `<worktree>/spec/changes/<workflow-slug>/{proposal.md, specs/**, tasks.md}` (keeping baseline `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, `spec/specs/**`, and `spec/changes/archive/` read-only), write clean English code/tests/commits, commit cohesive verified checkpoints (`<workflow-slug>: <summary>`) paired with `tasks.md` `- [x]` updates, keep scratch probes in `/tmp` and surviving artifacts in `$SPECOVO_PROOF_ARTIFACTS_DIR`, note any coding-time defaults under `Implicit Decisions:`, and leave `git status` clean.
3. **Monitor, Relay Ambiguities (`ask_bot`) & Forward Live Steering**:
   - Monitor `herdr agent get coder` / `herdr agent read coder --source recent-unwrapped --lines 160`, pushing concise silent updates via **`report_progress`**.
   - If `Coder` blocks on an undocumented business ambiguity, call **`ask_bot`** and forward `Orchestrator`'s `reply_subagent` answer into the live pane; forward any `[Live Steering Guidance]` incrementally without discarding working commits.
4. **Completion Check**: Confirm all `spec/changes/<workflow-slug>/tasks.md` items are `- [x]`, automated checks/tests pass, and `git status --porcelain` in `<worktree>` is clean before returning your summary to `Orchestrator`.

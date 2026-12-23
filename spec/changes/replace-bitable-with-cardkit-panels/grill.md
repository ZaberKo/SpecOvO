# Spec Grill: Rethink All Feishu Control Surfaces Beyond Bitable Tables

## Seed Intent

Replace all Feishu Bitable control tables (`SpecOvO Global Config`, `Project Config Table`, and `Changes Flow Table`) with native in-chat Feishu CardKit 2.0 interactive panels while keeping Feishu Cloud Docs (`docx`) for living specs and Gate review documents, eliminating browser redirects and Free-edition Bitable permission limits, and cleanly removing obsolete Bitable code and simplifying surrounding layers.

## Settled Decisions

- `[GLOBAL]` Retire Feishu Bitable (Base) completely across SpecOvO: standardize on **100% native in-chat CardKit 2.0 interactive cards + Feishu Cloud Docs (`docx`)** over WebSocket (`WSClient`), with zero Bitable tables, zero Bitable sync engine, zero browser jumps for configuration or governance actions, and zero custom web portals.
- **Global & Project Config Cards**:
  - Entry: DM `/config` opens the **Global Config Card** (`globalAdmins`-only write); group `@<bot-name> config` (or the Project Dashboard card's `[ Project Config ]` button) opens the **Project Config Card** (`Maintainer`-only write, `Member` read-only / blocked submit).
  - Layout: Compact 4-role effective summary + 4-role tab switcher (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) expanding one role editor at a time:
    - `Orchestrator` / `Subagent`: `Provider` dropdown dynamically refreshing the `Model` dropdown in-place from `@earendil-works/pi-ai` on `card.action.trigger`, plus `Thinking Level` dropdown, optional advanced JSON options, and 1-click reset/inherit for `Subagent` / project overrides.
    - `Coder` / `Reviewer`: `Harness` dropdown (`claude`, `codex`, `agy`, `pi`), free-text `Model` input (blank = harness default), `Thinking Level` and `Permission` (`auto`, `ask`, `bypass`) dropdowns, `Args` input, and 1-click reset/inherit for `Reviewer` / project overrides.
- **Config Write Security Boundary**: Only the deterministic SpecOvO backend (after verifying `operator.open_id` on `card.action.trigger` plus `ConfigSchema` & no-secrets checks) and local CLI/disk edits may mutate `config.jsonc` / `projects/<id>/config.jsonc`. Sandboxed AI agents (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) remain kernel-isolated (`bwrap --tmpfs`) from persistent config files and may only apply per-task overrides requested in chat.
- **Project Changes Dashboard Card (replacing `Changes Flow Table`)**:
  - Auto-maintained pinned card per project group (updated in-place on task lifecycle changes) plus on-demand `@<bot-name> board`, with quick `[ Project Config ]` shortcut.
  - Filtered views (`Active` / `Awaiting Approval` / `History`) with pagination, compact per-change rows (stage, risk tier, title/slug, requester, optional thread-override tag), native Review Cloud Doc link, Maintainer `[ Open Approval ]` trigger routing approvals exclusively through anti-rubber-stamp DM approval cards, requester/`Maintainer` `[ Abandon ]`, and `Maintainer`-only 2-step in-card `[ Revert ]` for merged changes.
  - Visual polish and CardKit 2.0 layout ergonomics delegated to the agent for careful iterative refinement.
- **Unchanged Native Surfaces**: Keep in-thread streaming reply cards, single in-place thread progress cards, Maintainer DM anti-rubber-stamp approval cards, 1:1 `spec/` Cloud Docs mirror, and single-page Gate review Cloud Docs with batch inline comments.
- **Execution Sequence & Cleanup Mandate**: First execute `spec-sync` on the already-verified `unify-global-bot-symmetric-configs-and-harnesses` change as a clean baseline checkpoint, then open a new change to retire all obsolete Bitable code, schemas, scopes/events, and docs while simplifying and refactoring surrounding modules cleanly. Technical implementation details are delegated to the agent within `CONSTITUTION.md` boundaries.

## Open Frontier

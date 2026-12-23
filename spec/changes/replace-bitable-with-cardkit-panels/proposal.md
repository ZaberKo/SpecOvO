# Proposal: Replace Feishu Bitable Tables with Native CardKit 2.0 Control Panels

## Why

Feishu Bitable tables are a poor carrier for both heterogeneous 4-role configuration (mixing workflow providers with development harnesses and triggering browser jumps out of the Feishu desktop client) and workflow lifecycle dashboards (wide horizontal grids and Free-edition `1254304` custom-role walls). Retiring Bitable completely and replacing `SpecOvO Global Config`, `Project Config Table`, and `Changes Flow Table` with polished, native in-chat CardKit 2.0 interactive cards keeps every configuration and governance action inline inside Feishu chat with instant `card.action.trigger` RBAC, `auth.json`-filtered searchable `provider/model` selection, zero host-filesystem-path leaks in Feishu UI, and zero Bitable sync complexity. Furthermore, because Feishu has no native slash-command UX, every in-chat interaction beyond the one-time host pairing token (`/claim <token>`) works through natural-language conversation rendered uniformly via CardKit 2.0 Markdown streaming reply cards across DM, unbound groups, and bound project groups, powered by a single unified `Orchestrator` reading `feishu-control` (`SKILL.md`), sharing a per-project `MEMORY.md` across all threads of that project, exercising project-level Git authority on `Maintainer` turns, and invoking a minimal private internal-only `specovo-bot` CLI (`status`, `card`, `init`, `start [--base <ref>]`) over a host-signed per-turn Unix socket — eliminating redundant `project.jsonc` `id` and static `baseBranch` locks so workflows can branch from any branch, tag, or commit while `Spec Repo` remains single-trunk `main`.

## Affected Capabilities

- `feishu/bitable-control-and-sync.md` (retired)
- `feishu/cardkit-control-panels.md` (created)
- `feishu/bot-and-thread-cards.md` (modified)
- `feishu/review-docs-and-approvals.md` (modified)
- `storage/config-and-state.md` (modified)
- `agents/orchestrator-and-subagents.md` (modified)
- `execution/worktree-and-sandbox.md` (modified)

## Out of Scope

- Custom web dashboards, Feishu Mini-App/H5 webviews, or public HTTP/HTTPS servers.
- Changes to the 6-skill Spec-as-Source lifecycle, `Herdr`/`bwrap` sandboxing, 1:1 `spec/` Cloud Docs mirror, or single-page folded Gate review Cloud Docs.
- Allowing sandboxed AI agents (`Orchestrator`, `Subagent`, `Coder`, `Reviewer`) to mutate persistent `config.jsonc` files.

## Global Updates

### `spec/OVERVIEW.md`

- **2. Glossary**:
  - **Target Repository (`Target Code Repo`)**: Remove static configured-base-branch pinning wording; `Orchestrator` (`Maintainer` turns) has normal project-level Git access (`git fetch`, branch creation/switching, push), while per-workflow code implementation runs in isolated `Code worktree`s branched from each workflow's `--base <ref>` (defaulting to current repo `HEAD`).
  - **Spec Repository (`Spec Repo`)**: Update path from `projects/<project-id>/spec/` to `projects/<project>/spec/` and note that it remains a single-trunk `main` Git repository mirrored 1:1 to Feishu Cloud Docs while `WorkflowState` records exact code branch/ref/SHA anchors.
  - **SpecOvO Service**: Replace `deterministic .jsonc <-> Feishu Base synchronization` with `interactive CardKit 2.0 control panels (Global/Project Config Cards and Project Workflows Dashboard Cards)`.
  - **Orchestrator (`Bot`)**: Update visible skills count from `14 skills: 6 spec-* + 8 lark-*` to `15 skills: 7 workflow (6 spec-* + feishu-control) + 8 lark-*` (with `Subagent` remaining strictly `12` skills without `feishu-control` or `specovo-bot`).
  - **Project Member (`Member`)**: Replace `read project Base tables and Cloud Docs` with `view project Dashboard/Config cards and Cloud Docs`.
  - **Global Machine Admin**: Replace `edit the standalone single-sheet SpecOvO Global Config Feishu Base` with `edit the Global Config Card in Bot DM and bind new repositories naturally from unbound Feishu groups`.
- **3. Capability Map**:
  - Remove `feishu/bitable-control-and-sync.md` and add `feishu/cardkit-control-panels.md` covering interactive Global/Project Config Cards and the Project Changes Dashboard Card.

### `spec/CONSTITUTION.md`

- **2. Architectural & Security Boundaries**:
  - Remove Bitable Base tokens (`globalConfigBaseToken`, `globalConfigTableId`, `controlBaseToken`, `changesFlowTableId`, `projectConfigTableId`) and bidirectional Bitable sync wording; simplify `projects/<project>/project.jsonc` to use canonical `name` (removing redundant `id` and static `baseBranch`) plus optional `dashboardCardId` / `dashboardMessageId`, add shared per-project `projects/<project>/MEMORY.md`, and record persistent per-user DM (`state/dm/`) and unbound-group (`state/unbound/`) `pi-durable` sessions.
  - Record that persistent `config.jsonc` / `projects/<project>/config.jsonc` mutations happen exclusively via authenticated deterministic backend `card.action.trigger` handlers or local CLI/disk edits while sandboxed AI agents (`Orchestrator`, DM/unbound `Orchestrator`, `Subagent`, `Coder`, `Reviewer`) remain kernel-isolated (`bwrap --tmpfs`) from persistent configs, `project.jsonc`, `state/`, and `.env` / `auth.json` secrets; only `Orchestrator` receives the host-signed turn-scoped `specovo-bot` Unix socket mount, shared `projects/<project>/MEMORY.md` (writable on `Maintainer`/pre-init `Global Admin` turns, read-only on `Member` turns), and writable project-level Git access to `Target Code Repo` on `Maintainer`/pre-init `Global Admin` turns (read-only on `Member` turns; `Subagent`/`Coder`/`Reviewer` remain strictly confined to their per-workflow worktrees with `Target Code Repo` primary checkout read-only).
  - Replace the static `Target Code Repo` `baseBranch` pinning invariant with: `Spec Repo` (`projects/<project>/spec/`) stays single-trunk `main` (pinned read-only for all agents, 1:1 Cloud Docs mirror), while `Target Code Repo` workflows branch from an optional `--base <ref>` (branch, tag, or commit SHA; defaulting to current repo `HEAD`) and merge cleanly onto their recorded `codeTargetBranch` (using a temporary merge worktree when the primary checkout is on another branch, or preserving `specovo/code/<slug>` when detached).
  - Update `Orchestrator` visible skills in `skills/workflow/` to include `feishu-control` (`15` total `Orchestrator` skills: 7 workflow + 8 official `lark-*`; `Subagent` remains strictly `12` skills without `feishu-control`).
  - Enforce group-role permissions via deterministic backend `operator.open_id` verification on `card.action.trigger` callbacks (removing Feishu Base custom-role dual-lock dependencies).
- **3. Conventions & Taste**:
  - Update **100% Native Feishu Surfaces First** to standardize exclusively on **Feishu CardKit JSON 2.0 interactive cards** and **Feishu Cloud Docs (`docx`)** over WebSocket (`WSClient`), with zero Feishu Bitable dependencies.
  - Remove Bitable anti-rubber-stamp remark references; gate approvals settle exclusively via 3-tier anti-rubber-stamp Maintainer DM approval cards (reachable from the Project Changes Dashboard Card).

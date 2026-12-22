# Delta: Single Global Feishu Bot Gateway, Multi-Group Routing & Chat-Driven Repo Registration

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), `globalAdmins`-authorized in-chat new-project binding in unbound groups, live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified `@Bot` sub-thread lifecycle, CardKit 2.0 streaming reply cards, and in-place thread progress cards.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group events, card actions, and Bitable record changes to the matching project by `chatId` / `controlBaseToken`.

## MODIFIED Requirements

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync
Replaces: ### Multi-Repo Dedicated Bot Routing & Live Group Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), route group messages and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<id>/project.jsonc` (without touching `projects/<id>/config.jsonc`), and refresh that project's `Project Control Base` permissions on role changes.

- **Scenario: Single global Bot routes concurrent turns across two isolated project groups**
  - **WHEN** the global Bot is in group `oc_alpha` (`projects/alpha/project.jsonc`) and group `oc_beta` (`projects/beta/project.jsonc`) and users `@Bot` in both groups simultaneously
  - **THEN** the single `WSClient` routes each turn strictly to its bound project's `Orchestrator`, `Spec Repo`, and `bwrap` workspace with per-group `Maintainer`/`Member` authority isolated by `chatId`.

### Unified `@Bot` Entry & Sub-Thread Routing

All operations in bound project groups MUST enter via `@Bot` sub-threads (`thread_id`), ignoring unmentioned main-group chatter. When `@Bot` is mentioned in an **unbound** Feishu group (`chatId` not present in any `projects/*/project.jsonc`):
- If the sender is **not** listed in `feishu.jsonc` `globalAdmins`, SpecOvO MUST reply concisely in-thread that binding a new project repository requires a Global Admin (or host `specovo init`).
- If the sender **is** in `globalAdmins` and supplies a valid repository path (or Git clone URL + target directory), SpecOvO SHALL register `projects/<id>/project.jsonc` bound to that group's `chatId`, sync group roles, and transition the thread directly into first-time project initialization (`spec-grill` / `spec-bootstrap`).

- **Scenario: Unauthorized user attempts to bind a repository in an unbound group**
  - **WHEN** a non-`globalAdmin` user invites the global Bot to an unbound group and posts `@Bot /srv/repos/secret-app`
  - **THEN** SpecOvO refuses to register the project or inspect `/srv/repos/secret-app` and replies with a concise Global Admin authorization notice.

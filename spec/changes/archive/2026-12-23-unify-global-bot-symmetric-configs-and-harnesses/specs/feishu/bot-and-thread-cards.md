# Delta: Single Global Feishu Bot Gateway, Multi-Group Routing & Chat-Driven Repo Registration

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), `globalAdmins`-authorized in-chat new-project binding in unbound groups, live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified `@Bot` sub-thread lifecycle, CardKit 2.0 streaming reply cards, and in-place thread progress cards.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group events, card actions, and Bitable record changes to the matching project by `chatId` / `controlBaseToken`.

## MODIFIED Requirements

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync
Replaces: ### Multi-Repo Dedicated Bot Routing & Live Group Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), probe `/open-apis/bot/v3/info` for the Bot's `open_id` and real display name (`app_name`) so runtime Feishu replies render `@<actual-bot-name>` (e.g., `@SpecOvO`, falling back to `@<bot-name>` when unavailable, while offline CLI hints and docs use `@<bot-name>` rather than hardcoding `@Bot`), route group messages and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<id>/project.jsonc` (without touching `projects/<id>/config.jsonc`), and refresh that project's `Project Control Base` permissions on role changes.

- **Scenario: Single global Bot routes concurrent turns across two isolated project groups**
  - **WHEN** the global Bot is in group `oc_alpha` (`projects/alpha/project.jsonc`) and group `oc_beta` (`projects/beta/project.jsonc`) and users `@Bot` in both groups simultaneously
  - **THEN** the single `WSClient` routes each turn strictly to its bound project's `Orchestrator`, `Spec Repo`, and `bwrap` workspace with per-group `Maintainer`/`Member` authority isolated by `chatId`.

### Unified `@Bot` Entry & Sub-Thread Routing

All operations in bound project groups MUST enter via `@Bot` sub-threads (`thread_id`), ignoring unmentioned main-group chatter. When `@Bot` is mentioned in an **unbound** Feishu group (`chatId` not present in any `projects/*/project.jsonc`):
- If the sender is **not** listed in `feishu.jsonc` `globalAdmins`, SpecOvO MUST reply concisely in-thread that binding a new project repository requires a Global Admin (or host `specovo init`).
- If the sender **is** in `globalAdmins`, Feishu chat MUST stay **host-path-free** — all repositories bound from Feishu SHALL resolve strictly inside the host-configured `reposDir` (`feishu.jsonc` `reposDir`, defaulting to `~/specovo-repos`, strictly isolated outside `SPECOVO_HOME`):
  - `@Bot bind <project-id> [--branch <branch>]`: Creates `<reposDir>/<project-id>` and runs `git init -b <branch>` (default `main`) if absent, or attaches directly if `<reposDir>/<project-id>` is already a valid Git repository (or empty directory).
  - `@Bot bind <git-url> [--id <project-id>] [--branch <branch>]`: Derives `<project-id>` from the remote repository URL (`https://`, `http://`, `ssh://`, or `git@`) (or uses `--id`) and clones into `<reposDir>/<project-id>` (refusing to overwrite an existing non-empty directory).
  - Arbitrary host filesystem paths (`/...`, `~/...`, `file://...`, or path-traversal segments such as `..`) MUST be rejected in Feishu chat with a concise notice directing operators to pass a project name / remote Git URL (or use local host CLI `specovo init --repo <path>` for repositories outside `reposDir`).
- Once `<reposDir>/<project-id>` is validated, SpecOvO SHALL register `projects/<id>/project.jsonc` bound to that group's `chatId`, sync group roles, and transition the thread directly into first-time project initialization (`spec-grill` / `spec-bootstrap`).

- **Scenario: Unauthorized user attempts to bind a repository in an unbound group**
  - **WHEN** a non-`globalAdmin` user invites the global Bot to an unbound group and posts `@Bot bind secret-app`
  - **THEN** SpecOvO refuses to register the project or inspect `<reposDir>/secret-app` and replies with a concise Global Admin authorization notice.
- **Scenario: Global Admin binds a new greenfield project or Git URL without knowing host paths**
  - **WHEN** a `globalAdmin` posts `@Bot bind billing-svc` (or `@Bot bind https://github.com/org/billing-svc.git`) in an unbound group
  - **THEN** SpecOvO initializes (or clones) `<reposDir>/billing-svc`, registers `projects/billing-svc/project.jsonc` bound to that group's `chatId`, syncs group roles, and starts onboarding in-thread.
- **Scenario: Host absolute path or `file://` URL rejected from Feishu chat**
  - **WHEN** a `globalAdmin` posts `@Bot bind /etc/secret`, `@Bot bind ~/other/repo`, or `@Bot bind file:///etc/passwd` in an unbound group
  - **THEN** SpecOvO rejects the request without probing that path and instructs the operator to use a project name / remote Git URL under `reposDir` or run `specovo init --repo <path>` locally on the host.

### CardKit 2.0 Wire-Format `element_id` Enforcement

All Feishu CardKit JSON 2.0 cards (`StreamingReplyCard`, `ThreadProgressCard`, `MaintainerApprovalCard`) MUST enforce Feishu's CardKit v1 wire constraint that every `element_id` matches `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (maximum 20 characters), validated at runtime by `assertValidCardV2Schema`, with interactive `checker` elements using the identical `element_id` / `name` identifier when synchronizing `form_value` submissions in `ApprovalCardsController`.

### Initial Global Admin Pairing via One-Time `/claim <token>` DM

When `specovo start` boots with an empty `feishu.jsonc` `globalAdmins` list (`[]`), the daemon SHALL generate an in-memory 128-bit CSPRNG one-time pairing token (`crypto.randomBytes(16).toString("hex")`, 32 lowercase hex characters, no prefix, never persisted to disk) with a 15-minute TTL and a 5-failed-attempt lockout, printing `/claim <token>` to the host startup log. When a user DMs `/claim <token>` to the Bot, SpecOvO MUST compare the `SHA-256` digest in constant time (`crypto.timingSafeEqual`); on match, it SHALL persist the sender's `open_id` to `feishu.jsonc` `globalAdmins`, invalidate the token immediately, refresh `SpecOvO Global Config` Base collaborator permissions, and reply in DM with the Global Config board URL. Once `globalAdmins` contains at least one entry, `/claim` MUST remain permanently disabled and no pairing token SHALL be generated on subsequent restarts.

- **Scenario: Operator claims first Global Admin via one-time DM token**
  - **WHEN** `specovo start` runs with `globalAdmins: []` and the host operator DMs `/claim <32-hex-token>` within 15 minutes
  - **THEN** SpecOvO records the sender's `open_id` in `~/.specovo/feishu.jsonc` `globalAdmins`, invalidates the token, grants collaborator access on `SpecOvO Global Config`, and replies in DM with the board URL; any later `/claim` attempt is rejected.
- **Scenario: Expired or brute-forced claim token fails closed**
  - **WHEN** 5 invalid `/claim` attempts occur or 15 minutes elapse before claiming
  - **THEN** the in-memory pairing token is invalidated immediately and subsequent `/claim` attempts (even with the original token) fail closed without modifying `feishu.jsonc`.

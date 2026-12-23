# Delta: Single Global Feishu Bot Gateway Without Bitable Events & Direct Card Panel Routing

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), initial `/claim <token>` Global Admin DM pairing (the ONLY literal slash command in Feishu), natural-language-only Bot DM conversation & Global Config Card dispatch, natural-language `globalAdmins`-authorized zero-path new-project binding in unbound groups, natural-language bound-group entry routing (conversational Q&A, Project Config Card / Project Changes Dashboard Card dispatch without creating stray worktrees, and spec-change thread launch), live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified bot-mention sub-thread lifecycle, CardKit JSON 2.0 streaming reply cards with conclusion-first folding, CardKit 2.0 wire-format `element_id` enforcement, and the single in-place live execution progress card inside project threads.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group messages, role events, and `card.action.trigger` callbacks strictly to the matching project by `chatId` / card action payload (zero Bitable event subscriptions).

## MODIFIED Requirements

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), probe `/open-apis/bot/v3/info` for the Bot's `open_id` and real display name (`app_name`) so runtime Feishu replies render `@<actual-bot-name>` (falling back to `@<bot-name>` when unavailable, while offline CLI hints and docs use `@<bot-name>`), route group messages, card actions, and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), and sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<id>/project.jsonc` (without touching `projects/<id>/config.jsonc` and without requiring Bitable permissions or `drive.file.bitable_record_changed_v1` event subscriptions).

- **Scenario: Group admin promotion immediately grants `Maintainer` authority on CardKit panels and approvals**
  - **WHEN** the Feishu Group Owner promotes user `ou_123` to Group Admin (`chat_managers`)
  - **THEN** SpecOvO updates `project.jsonc` `maintainers` upon the Feishu chat event and immediately authorizes `ou_123` on the Project Config Card, Project Changes Dashboard Card, and Gate-1/Gate-2 approvals.

### Unified Natural-Language Bot Interaction (Zero Rigid Commands Beyond `/claim`), Private `specovo-bot` Control Plane & Persistent DM Sessions

Outside the one-time host pairing token (`/claim <token>`), SpecOvO MUST NOT require users to memorize rigid slash commands or CLI-like flags (`/config`, `bind`, `config`, `board`) inside Feishu chat, and MUST NOT expose server filesystem paths (`~/.specovo/...`, `config.jsonc`, `feishu.jsonc`, `.env`, `/home/...`) in Feishu cards, toasts, or replies. Every other interaction — in Bot DM, unbound groups, and bound project groups — MUST run through a single unified `Orchestrator` powered by `workflow.orchestrator` (`pi-durable`), reading the `feishu-control` Markdown skill and invoking an internal-only `specovo-bot` CLI (never exposed in the user-facing `specovo` CLI or `package.json` `bin`, never mounted or tokenized for `Subagent`/`Coder`/`Reviewer`) over a `0600` local Unix socket authenticated with a host-signed per-turn HMAC token (`SPECOVO_BOT_TOKEN` locking `scope`, `senderId`, `chatId`, `threadId`, `rootMessageId`, and `projectId`):

- **Private Internal `specovo-bot` Subcommands (3 Orthogonal Commands, Deterministic Host RBAC)**:
  1. `specovo-bot status [--project <id>]`: Read-only non-secret overview. In DM, strictly filters visible projects to groups where `senderId` is a `Project Maintainer` or `Project Member` (plus global default summary if `senderId` is a `Global Admin`), rejecting unauthorized `--project <id>` queries. In a bound group, scopes strictly to the current project and rejects cross-project queries. Zero host paths or secrets are returned.
  2. `specovo-bot card <config | dashboard | approval <slug> [--project <id>]>`: Sends interactive Feishu CardKit 2.0 cards inline (never mutating config or approving gates directly):
     - `card config`: Global Config Card in DM (`globalAdmins`-only) or Project Config Card in a bound group.
     - `card dashboard`: Project Changes Dashboard Card in a bound group (where users perform confirmed `[ Abandon ]` / `[ Revert ]`).
     - `card approval <slug> [--project <id>]`: `Maintainer`-only (`isVerifiedMaintainer`); dispatches the full 3-tier anti-rubber-stamp DM approval card to `senderId`.
  3. `specovo-bot workflow <bind <name|git-url> [--id <id>] [--branch <branch>] | start <slug> [--title <title>]>`:
     - `workflow bind`: Unbound group ONLY + `globalAdmins` ONLY; rejects host filesystem paths (`/...`, `~/...`, `file://...`, `..`), creates a new empty Git repo (`git init`) or clones a remote Git URL strictly inside host `reposDir`, writes `project.jsonc`, syncs roles, pins the initial Dashboard Card, and transitions straight into Day-0 onboarding (`spec-grill` / `spec-bootstrap`).
     - `workflow start <slug> [--title <title>]`: Bound group ONLY (when the thread has no active change yet); `<slug>` is **required** and MUST be a valid semantic ASCII `kebab-case` identifier (`^[a-z0-9][a-z0-9-]{1,47}$`). Lazily creates `state/<slug>.jsonc` and isolated `Spec worktree` and promotes the running thread in-place into `spec-grill` — so greetings, read-only Q&A, and card requests create ZERO stray change states or Git worktrees.

- **Persistent Per-User DM `pi-durable` Sessions**:
  - Each DM user gets **1 persistent `pi-durable` JSONL session** under `SPECOVO_HOME/state/dm/<base64url(senderId)>/main.jsonl` using `workflow.orchestrator`'s configured compaction/retry/stream settings (surviving restarts and hibernating cleanly when idle, with no artificial hardcoded message count cap and no `chat clear` command that would desync from Feishu's visible DM history).
  - Unbound-group `globalAdmin` onboarding threads route follow-up replies inside the same sub-thread automatically without re-mentioning `@<bot-name>`, while non-`globalAdmin` mentions in unbound groups are rejected immediately without exposing binding tools.

- **Scenario: Natural-language Bot DM greeting, membership-scoped status, and Global Config Card**
  - **WHEN** a `globalAdmin` sends `"hi"` in Bot DM, asks about project status, and later asks `"帮我改一下全局模型配置"`
  - **THEN** SpecOvO replies naturally in a persistent per-user `pi-durable` session (surviving restarts, zero slash-command hints, zero host paths), answers status strictly scoped to projects the sender belongs to via `specovo-bot status`, and runs `specovo-bot card config` to deliver the Global Config Card inline in DM.
- **Scenario: Natural-language unbound-group binding via `specovo-bot workflow bind`**
  - **WHEN** a `globalAdmin` mentions `@SpecOvO` in an unbound group saying `"帮我新建一个叫 demo-sandbox 的项目"` (or multi-turn `"想建个新项目"` -> `"叫 demo-sandbox"`)
  - **THEN** `Orchestrator` invokes `specovo-bot workflow bind demo-sandbox` over the signed turn socket; host TypeScript enforces `globalAdmins` and zero-path `reposDir` isolation, runs `git init`, registers `project.jsonc`, pins the Dashboard Card, and starts Day-0 onboarding.
- **Scenario: Natural-language bound-group card/Q&A creates zero worktrees; change request starts lazily with required semantic `<slug>`**
  - **WHEN** a user in an initialized bound group posts `@SpecOvO 打开项目配置` or `@SpecOvO 看看进度看板`, and later posts `@SpecOvO 新增 OAuth 登录功能`
  - **THEN** the config and dashboard requests run `specovo-bot card config` / `specovo-bot card dashboard` with ZERO change state or Git worktree created, while the feature request runs `specovo-bot workflow start add-oauth-login` (with required semantic `<slug>`) to lazily provision `state/add-oauth-login.jsonc` and isolated `Spec worktree` in the same turn.

### Initial Global Admin Pairing via One-Time `/claim <token>` DM

When `specovo start` boots with an empty `feishu.jsonc` `globalAdmins` list (`[]`), the daemon SHALL generate an in-memory 128-bit CSPRNG one-time pairing token (`crypto.randomBytes(16).toString("hex")`, 32 lowercase hex characters, no prefix, never persisted to disk) with a 15-minute TTL and a 5-failed-attempt lockout, printing `/claim <token>` to the host startup log. When a user DMs `/claim <token>` to the Bot, SpecOvO MUST compare the `SHA-256` digest in constant time (`crypto.timingSafeEqual`); on match, it SHALL persist the sender's `open_id` to `feishu.jsonc` `globalAdmins`, invalidate the token immediately, reply in DM confirming Global Admin status (telling the user they can chat naturally here or mention `@<actual-bot-name>` in any group to bind a project), and immediately send the interactive **Global Config Card** in DM. Once `globalAdmins` contains at least one entry, `/claim` MUST remain permanently disabled and no pairing token SHALL be generated on subsequent restarts.

- **Scenario: Operator claims first Global Admin via one-time DM token and receives the Global Config Card**
  - **WHEN** `specovo start` runs with `globalAdmins: []` and the host operator DMs `/claim <32-hex-token>` within 15 minutes
  - **THEN** SpecOvO records the sender's `open_id` in `~/.specovo/feishu.jsonc` `globalAdmins`, invalidates the token, sends a confirmation reply plus the interactive Global Config Card in DM, and rejects any subsequent `/claim` attempts.

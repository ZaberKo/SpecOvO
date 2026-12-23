# Delta: Single Global Feishu Bot Gateway Without Bitable Events & Direct Card Panel Routing

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), `globalAdmins`-authorized zero-path in-chat new-project binding in unbound groups, initial `/claim <token>` Global Admin DM pairing, direct Bot DM `/config` and group `@<bot-name> config` / `@<bot-name> board` panel routing, live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified bot-mention sub-thread lifecycle, CardKit JSON 2.0 streaming reply cards with conclusion-first folding, CardKit 2.0 wire-format `element_id` enforcement, and the single in-place live execution progress card inside project threads.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group messages, role events, and `card.action.trigger` callbacks strictly to the matching project by `chatId` / card action payload (zero Bitable event subscriptions).

## MODIFIED Requirements

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), probe `/open-apis/bot/v3/info` for the Bot's `open_id` and real display name (`app_name`) so runtime Feishu replies render `@<actual-bot-name>` (falling back to `@<bot-name>` when unavailable, while offline CLI hints and docs use `@<bot-name>`), route group messages, card actions, and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), and sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<id>/project.jsonc` (without touching `projects/<id>/config.jsonc` and without requiring Bitable permissions or `drive.file.bitable_record_changed_v1` event subscriptions).

- **Scenario: Group admin promotion immediately grants `Maintainer` authority on CardKit panels and approvals**
  - **WHEN** the Feishu Group Owner promotes user `ou_123` to Group Admin (`chat_managers`)
  - **THEN** SpecOvO updates `project.jsonc` `maintainers` upon the Feishu chat event and immediately authorizes `ou_123` on the Project Config Card, Project Changes Dashboard Card, and Gate-1/Gate-2 approvals.

### Unified Bot-Mention Entry, Sub-Thread Routing & Zero-Path Unbound-Group Registration

All operations in bound project groups MUST enter via bot-mention sub-threads (`thread_id`), opening a dedicated sub-thread on main-group mentions, routing subsequent in-thread replies automatically without re-mentioning, and ignoring unmentioned main-group chatter without opening sessions or writing local `chat-log/*.jsonl` files. Two deterministic in-group utility mentions MUST bypass opening an `Orchestrator` task thread and respond immediately with native CardKit 2.0 panels:
- `@<bot-name> config`: Posts the interactive **Project Config Card** in the group.
- `@<bot-name> board` (or `@<bot-name> dashboard`): Posts the interactive **Project Changes Dashboard Card** in the group.
When the bot is mentioned in an **unbound** Feishu group (`chatId` not present in any `projects/*/project.jsonc`):
- If the sender is **not** listed in `feishu.jsonc` `globalAdmins`, SpecOvO MUST reply concisely in-thread that binding a new project repository requires a Global Admin (or host `specovo init`).
- If the sender **is** in `globalAdmins`, Feishu chat MUST stay **host-path-free** — all repositories bound from Feishu SHALL resolve strictly inside the host-configured `reposDir` (`feishu.jsonc` `reposDir`, defaulting to `~/specovo-repos`, strictly isolated outside `SPECOVO_HOME`), accepting `@<bot-name> bind <project-id> [--branch <branch>]` or `@<bot-name> bind <git-url> [--id <project-id>] [--branch <branch>]` (`https://`, `http://`, `ssh://`, `git@`) and rejecting host paths (`/...`, `~/...`, `file://...`, `..`).
- Once `<reposDir>/<project-id>` is validated, SpecOvO SHALL register `projects/<id>/project.jsonc` bound to that group's `chatId`, sync group roles, post/pin the project's initial **Project Changes Dashboard Card**, and transition the thread directly into first-time project initialization (`spec-grill` / `spec-bootstrap`).

- **Scenario: In-group `@<bot-name> config` and `@<bot-name> board` summon native cards without spawning an `Orchestrator` thread**
  - **WHEN** a user in a bound group posts `@SpecOvO config` or `@SpecOvO board`
  - **THEN** SpecOvO immediately posts the Project Config Card or Project Changes Dashboard Card without creating a task worktree or waking `Orchestrator`.

### Initial Global Admin Pairing via One-Time `/claim <token>` DM

When `specovo start` boots with an empty `feishu.jsonc` `globalAdmins` list (`[]`), the daemon SHALL generate an in-memory 128-bit CSPRNG one-time pairing token (`crypto.randomBytes(16).toString("hex")`, 32 lowercase hex characters, no prefix, never persisted to disk) with a 15-minute TTL and a 5-failed-attempt lockout, printing `/claim <token>` to the host startup log. When a user DMs `/claim <token>` to the Bot, SpecOvO MUST compare the `SHA-256` digest in constant time (`crypto.timingSafeEqual`); on match, it SHALL persist the sender's `open_id` to `feishu.jsonc` `globalAdmins`, invalidate the token immediately, reply in DM confirming Global Admin status (with `@<actual-bot-name> bind` instructions), and immediately send the interactive **Global Config Card** in DM (also summonable anytime via DM `/config`). Once `globalAdmins` contains at least one entry, `/claim` MUST remain permanently disabled and no pairing token SHALL be generated on subsequent restarts.

- **Scenario: Operator claims first Global Admin via one-time DM token and receives the Global Config Card**
  - **WHEN** `specovo start` runs with `globalAdmins: []` and the host operator DMs `/claim <32-hex-token>` within 15 minutes
  - **THEN** SpecOvO records the sender's `open_id` in `~/.specovo/feishu.jsonc` `globalAdmins`, invalidates the token, sends a confirmation reply plus the interactive Global Config Card in DM, and rejects any subsequent `/claim` attempts.

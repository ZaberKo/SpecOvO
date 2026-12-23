# Single Global Feishu Bot Gateway, Multi-Group Routing & In-Thread Card UX

## Purpose & Scope

Owns the single global Feishu `WSClient` long connection (`~/.specovo/feishu.jsonc` + `~/.specovo/.env`), 1:1 Feishu-Group-to-Target-Repository routing (`chatId`), `globalAdmins`-authorized zero-path in-chat new-project binding in unbound groups, initial `/claim <token>` Global Admin DM pairing, live 1:1 Feishu group role synchronization (`Maintainer` vs. `Member`), unified bot-mention sub-thread lifecycle, CardKit JSON 2.0 streaming reply cards with conclusion-first folding, CardKit 2.0 wire-format `element_id` enforcement, and the single in-place live execution progress card inside project threads.

## Concepts & State

- **Single Global Bot, Per-Group Project Isolation**: One SpecOvO daemon runs **one** Feishu `WSClient` and OpenAPI `Client` authenticated with the global Feishu Bot (`feishu.jsonc` `appId` + `.env` / env `FEISHU_APP_SECRET`), dispatching incoming group events, card actions, and Bitable record changes to the matching project by `chatId` / `controlBaseToken`.
- **Native Group Role Mapping**:
  - `Maintainer` = Feishu Group Owner (`owner_id`) + Group Admins (`chat_managers`).
  - `Member` = All other human members of the bound Feishu group.
- **Thread Card Types**:
  1. *Streaming Reply Card*: CardKit 2.0 `streaming_mode: true` card for live `Orchestrator` dialogue.
  2. *In-Place Execution Progress Card*: Single persistent CardKit 2.0 card per task thread refreshed in-place across waiting, coding, reviewing, blocked, and merged states.

## Requirements & Scenarios

### Single Global Feishu Bot Routing Across Per-Project Groups & Live Role Sync

SpecOvO MUST connect **one** global Feishu Bot via `@larksuiteoapi/node-sdk` `WSClient` using `~/.specovo/feishu.jsonc` (`appId`, `domain`, optional `feishuDomain`) and `FEISHU_APP_SECRET` (from `process.env` or `~/.specovo/.env`), probe `/open-apis/bot/v3/info` for the Bot's `open_id` and real display name (`app_name`) so runtime Feishu replies render `@<actual-bot-name>` (e.g., `@SpecOvO`, falling back to `@<bot-name>` when unavailable, while offline CLI hints and docs use `@<bot-name>` rather than hardcoding `@Bot`), route group messages and role events 1:1 to configured projects by `project.jsonc` `chatId` (enforcing uniqueness of `chatId` and non-overlapping `repoPath` across projects), sync each bound group's `Maintainer`s (`owner_id` union `chat_managers`) and `Member`s into `projects/<id>/project.jsonc` (without touching `projects/<id>/config.jsonc`), and refresh that project's `Project Control Base` permissions on role changes.

- **Scenario: Single global Bot routes concurrent turns across two isolated project groups**
  - **WHEN** the global Bot is in group `oc_alpha` (`projects/alpha/project.jsonc`) and group `oc_beta` (`projects/beta/project.jsonc`) and users mention the bot in both groups simultaneously
  - **THEN** the single `WSClient` routes each turn strictly to its bound project's `Orchestrator`, `Spec Repo`, and `bwrap` workspace with per-group `Maintainer`/`Member` authority isolated by `chatId`.
- **Scenario: Group admin promotion immediately grants `Maintainer` authority**
  - **WHEN** the Feishu Group Owner promotes user `ou_123` to Group Admin (`chat_managers`)
  - **THEN** SpecOvO updates `project.jsonc` `maintainers` upon the Feishu chat event, refreshes `Project Control Base` permissions, and accepts `ou_123` on Gate-1/Gate-2 approvals.

### Unified Bot-Mention Entry, Sub-Thread Routing & Zero-Path Unbound-Group Registration

All operations in bound project groups MUST enter via bot-mention sub-threads (`thread_id`), opening a dedicated sub-thread on main-group mentions, routing subsequent in-thread replies automatically without re-mentioning, and ignoring unmentioned main-group chatter without opening sessions or writing local `chat-log/*.jsonl` files. When the bot is mentioned in an **unbound** Feishu group (`chatId` not present in any `projects/*/project.jsonc`):
- If the sender is **not** listed in `feishu.jsonc` `globalAdmins`, SpecOvO MUST reply concisely in-thread that binding a new project repository requires a Global Admin (or host `specovo init`).
- If the sender **is** in `globalAdmins`, Feishu chat MUST stay **host-path-free** — all repositories bound from Feishu SHALL resolve strictly inside the host-configured `reposDir` (`feishu.jsonc` `reposDir`, defaulting to `~/specovo-repos`, strictly isolated outside `SPECOVO_HOME`):
  - `@<bot-name> bind <project-id> [--branch <branch>]`: Creates `<reposDir>/<project-id>` and runs `git init -b <branch>` (default `main`) if absent, or attaches directly if `<reposDir>/<project-id>` is already a valid Git repository (or empty directory).
  - `@<bot-name> bind <git-url> [--id <project-id>] [--branch <branch>]`: Derives `<project-id>` from the remote repository URL (`https://`, `http://`, `ssh://`, or `git@`) (or uses `--id`) and clones into `<reposDir>/<project-id>` (refusing to overwrite an existing non-empty directory).
  - Arbitrary host filesystem paths (`/...`, `~/...`, `file://...`, or path-traversal segments such as `..`) MUST be rejected in Feishu chat with a concise notice directing operators to pass a project name / remote Git URL (or use local host CLI `specovo init --repo <path>` for repositories outside `reposDir`).
- Once `<reposDir>/<project-id>` is validated, SpecOvO SHALL register `projects/<id>/project.jsonc` bound to that group's `chatId`, sync group roles, and transition the thread directly into first-time project initialization (`spec-grill` / `spec-bootstrap`).

- **Scenario: Unauthorized user attempts to bind a repository in an unbound group**
  - **WHEN** a non-`globalAdmin` user invites the global Bot to an unbound group and posts `@SpecOvO bind secret-app`
  - **THEN** SpecOvO refuses to register the project or inspect `<reposDir>/secret-app` and replies with a concise Global Admin authorization notice.
- **Scenario: Global Admin binds a new greenfield project or remote Git URL without knowing host paths**
  - **WHEN** a `globalAdmin` posts `@SpecOvO bind billing-svc` (or `@SpecOvO bind https://github.com/org/billing-svc.git`) in an unbound group
  - **THEN** SpecOvO initializes (or clones) `<reposDir>/billing-svc`, registers `projects/billing-svc/project.jsonc` bound to that group's `chatId`, syncs group roles, and starts onboarding in-thread.
- **Scenario: Host absolute path or `file://` URL rejected from Feishu chat**
  - **WHEN** a `globalAdmin` posts `@SpecOvO bind /etc/secret`, `@SpecOvO bind ~/other/repo`, or `@SpecOvO bind file:///etc/passwd` in an unbound group
  - **THEN** SpecOvO rejects the request without probing that path and instructs the operator to use a project name / remote Git URL under `reposDir` or run `specovo init --repo <path>` locally on the host.

### Initial Global Admin Pairing via One-Time `/claim <token>` DM

When `specovo start` boots with an empty `feishu.jsonc` `globalAdmins` list (`[]`), the daemon SHALL generate an in-memory 128-bit CSPRNG one-time pairing token (`crypto.randomBytes(16).toString("hex")`, 32 lowercase hex characters, no prefix, never persisted to disk) with a 15-minute TTL and a 5-failed-attempt lockout, printing `/claim <token>` to the host startup log. When a user DMs `/claim <token>` to the Bot, SpecOvO MUST compare the `SHA-256` digest in constant time (`crypto.timingSafeEqual`); on match, it SHALL persist the sender's `open_id` to `feishu.jsonc` `globalAdmins`, invalidate the token immediately, refresh `SpecOvO Global Config` Base collaborator permissions, and reply in DM with the Global Config board URL. Once `globalAdmins` contains at least one entry, `/claim` MUST remain permanently disabled and no pairing token SHALL be generated on subsequent restarts.

- **Scenario: Operator claims first Global Admin via one-time DM token**
  - **WHEN** `specovo start` runs with `globalAdmins: []` and the host operator DMs `/claim <32-hex-token>` within 15 minutes
  - **THEN** SpecOvO records the sender's `open_id` in `~/.specovo/feishu.jsonc` `globalAdmins`, invalidates the token, grants collaborator access on `SpecOvO Global Config`, and replies in DM with the board URL; any later `/claim` attempt is rejected.
- **Scenario: Expired or brute-forced claim token fails closed**
  - **WHEN** 5 invalid `/claim` attempts occur or 15 minutes elapse before claiming
  - **THEN** the in-memory pairing token is invalidated immediately and subsequent `/claim` attempts (even with the original token) fail closed without modifying `feishu.jsonc`.

### CardKit 2.0 Wire-Format `element_id` Enforcement

All Feishu CardKit JSON 2.0 cards (`StreamingReplyCard`, `ThreadProgressCard`, `MaintainerApprovalCard`) MUST enforce Feishu's CardKit v1 wire constraint that every `element_id` matches `^[a-zA-Z][a-zA-Z0-9_]{0,19}$` (maximum 20 characters), validated at runtime by `assertValidCardV2Schema`, with interactive `checker` elements using the identical `element_id` / `name` identifier when synchronizing `form_value` submissions in `ApprovalCardsController`.

### Streaming Reply Cards with Auto-Collapsing Status & Conclusion-First Folding

Short interactive `Orchestrator` turns MUST render as Feishu CardKit JSON 2.0 (`"schema": "2.0"`) streaming cards (`streaming_mode: true`), displaying live tool/thinking status in a compact top element that collapses automatically upon turn completion. Replies MUST follow conclusion-first sentence ordering (answer/decision in sentence 1 of the reply and sentence 1 of every paragraph/list item), folding extended reasoning or long listings inside a native `collapsible_panel` (or deterministic prefix fold) without invoking a secondary summarization LLM.

- **Scenario: Streaming reply finishes and folds verbose detail**
  - **WHEN** `Orchestrator` searches codebase files and answers an interview turn exceeding the compact word threshold
  - **THEN** the card streams live tool status during search, collapses the thinking header once done, keeps the leading conclusion visible on one mobile screen, and places detailed context inside an expandable `collapsible_panel`.

### Single In-Place Live Progress Card, Silent Heartbeat & Action Controls

When a task enters approval wait or multi-minute background execution, SpecOvO MUST detach immediately and maintain **1 single CardKit 2.0 progress card** inside the thread (updating in-place over its multi-day CardKit lifecycle without posting repeated chat messages, sending a new notification message only upon Gate completion or blocking error):
- **Compact Layout & Silent Heartbeat**: Keep the primary card body ~3 lines (current stage badge + Cloud Doc link, with granular `tasks.md` checkboxes tucked inside a collapsed `collapsible_panel`) and silently refresh a status heartbeat line roughly every 30 seconds during active CLI runs (showing elapsed duration, current action, or `Reviewer` rework round).
- **Polite Approval Nudge**: While awaiting Gate 1 or Gate 2, display waiting status and expose a cooldown-throttled **`[ Remind Maintainer ]`** button (e.g., max once per 30 minutes) that sends a polite DM reminder to project `Maintainer`s.
- **Authorized `[ Abandon & Close ]`**: Allow only the task requester or a `Maintainer` to click **`[ Abandon & Close ]`** (with confirmation dialog, permanently closing the task, halting any active `Subagent`/`Herdr` session, and tearing down active worktrees; requirement adjustments happen directly in-thread via `Bot` `steer` without a separate pause button); reject clicks from unrelated `Member`s.
- **Contextual Error Retry**: If semantic rework escalates or an execution error occurs, turn the card red, send 1 alert message, and allow recovery either via **`[ Retry ]`** (`Maintainer`) or by replying in-thread with supplemental guidance text.
- **Clean Completion Archive**: Upon Gate-2 merge, collapse process details into a clean `Merged` summary card with final Cloud Doc links and **no exposed `[ Revert ]` button** in chat.

- **Scenario: Silent heartbeat during long CLI build and unauthorized abandon attempt**
  - **WHEN** `Coder` runs for 4 minutes on task `add-export` and an unrelated group member (neither requester nor `Maintainer`) clicks `[ Abandon & Close ]`
  - **THEN** the card updates its elapsed-time heartbeat silently in-place every ~30s without chat notification spam, and the unauthorized click is rejected with an ephemeral permission notice leaving `Coder` running.

## UX & Taste Constraints

- Never stream raw CLI stdout/stderr walls or source-code diffs into Feishu threads.
- Keep default card height compact enough to fit within half a mobile phone screen (`schema: "2.0"`).
